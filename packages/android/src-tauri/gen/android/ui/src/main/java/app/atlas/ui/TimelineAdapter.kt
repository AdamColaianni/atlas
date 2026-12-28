package app.atlas.ui

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.Modifier
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import java.time.LocalDate
import java.time.YearMonth
import java.time.format.DateTimeFormatter
import java.util.Locale
import java.util.TreeMap
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.filterNot
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

/** A page under Timeline. Null is the timeline itself. */
internal sealed interface PlanPage {
    data object Periods : PlanPage
    data class Period(val id: String) : PlanPage
    data class Month(val month: YearMonth) : PlanPage
}

/** The place in Timeline, for coming back to it. */
internal class PlanSpot(val pages: List<PlanPage>, val selection: PeriodSelection)

/** `places`: the area of each thing shown that is no item, for opening it. */
internal class PlannedTimeline(val state: TimelineState, val places: Map<String, String>)
internal class PlannedMonth(val list: ListState, val nodes: Map<String, Node>)
internal class PlannedPeriods(val today: LocalDate, val state: PeriodsState, val periods: Map<String, Period>, val scheduled: Map<String, Int>, val lists: Map<String, ListState>, val nodes: Map<String, Node>, val places: Map<String, String>)

/** The period form while it is open: the period as it was then (null for a new one), and what the form holds. */
internal class PeriodForm(val period: Period?, val state: PeriodEditorState)

internal const val PERIOD_NAME = "title"
internal const val PERIOD_START = "startDate"
internal const val PERIOD_END = "endDate"

/** A period's form by the names of core's own fields. A date that is not chosen is "". */
internal fun periodValues(name: String, start: String?, end: String?) = mapOf(PERIOD_NAME to name, PERIOD_START to start.orEmpty(), PERIOD_END to end.orEmpty())
internal fun periodName(values: Map<String, String>) = values[PERIOD_NAME].orEmpty()
internal fun periodDays(values: Map<String, String>) = dayOrNull(values[PERIOD_START]) to dayOrNull(values[PERIOD_END])

internal fun said(failed: Outcome.Failed) = if (failed.uncertain) MAY_HAVE_APPLIED else failed.error.message

/**
 * Everything planned: the timeline, the periods and their lists, and what Do
 * next needs besides its rows. It outlives the screens, so a change goes on
 * while the user looks elsewhere. `change` runs a row's action and `report` shows a
 * problem, both in the frame. `bulk` does one thing with a selection.
 */
@OptIn(ExperimentalCoroutinesApi::class)
internal class Planning(
    private val atlas: Atlas, val change: (String, suspend () -> Outcome) -> Unit, private val report: (String) -> Unit,
    private val bulk: (BulkAction, List<Node>, update: (Set<String>?) -> Unit) -> Unit,
) {
    private val reads = atlas.reads

    // --------------------------------------------------------------- pages

    private val pages = mutableStateListOf<PlanPage>()
    val page: PlanPage? get() = pages.lastOrNull()
    val history = mutableStateOf(false)

    /** How the timeline opens, as Settings has it: `today` or `last`. Null until it is read. */
    val opens: StateFlow<String?> = atlas.reads.watch(ReviewReads.preferences).map { it.data?.opens ?: if (it.error != null) "today" else null }.stateIn(atlas.scope, SharingStarted.Eagerly, null)

    /** The timeline was opened in this run of the app (`KeepPlace`). */
    var placed = false
    var selection by mutableStateOf(PeriodSelection(bulk))
        private set

    fun go(to: PlanPage) {
        pages += to
    }

    /** Out of a selection first, then a page up. */
    fun back() {
        if (selection.active) selection.select(false) else pages.removeLastOrNull()
    }

    fun home() {
        selection = PeriodSelection(bulk)
        pages.clear()
    }

    fun spot() = PlanSpot(pages.toList(), selection)

    fun restore(spot: PlanSpot) {
        pages.clear()
        pages += spot.pages
        selection = spot.selection
    }

    fun retry() = reads.retry()

    /** An item opens in its sheet, and anything else in its area. */
    fun open(id: String, places: Map<String, String>, area: VisitArea) {
        val areaId = places[id]
        if (areaId == null) atlas.show(Opened.Item(id)) else area(areaId, id.takeIf { it != areaId })
    }

    // --------------------------------------------------------------- reads

    /** Ready stays ready: while something new is read (another day, a period just made), what is shown stays. */
    private fun <T> Flow<View<T>>.held(): StateFlow<View<T>> {
        var last: View<T> = View.Loading
        return map { new -> (if (new is View.Loading) last else new).also { last = it } }
            .stateIn(atlas.scope, SharingStarted.WhileSubscribed(5000), View.Loading)
    }

    /** What is in each period, from the list core keeps for it. */
    private val entries: Flow<ReadState<Map<String, List<PeriodEntry>>>> = reads.watch(PlanQueries.lists).flatMapLatest { lists ->
        val ofPeriods = lists.data.orEmpty().filter { it.kind == "period" && it.periodId != null }
        if (ofPeriods.isEmpty()) flowOf(ReadState(lists.data?.let { emptyMap() }, lists.error))
        else combine(ofPeriods.map { reads.watch(PlanQueries.list(it.id)) }) { found ->
            ReadState(
                if (found.any { it.data == null }) null else ofPeriods.indices.associate { ofPeriods[it].periodId!! to found[it].data!!.entries },
                lists.error ?: found.firstNotNullOfOrNull { it.error },
            )
        }
    }

    // The agenda grows backwards. By area moves an eleven-month range one month at a time.
    val pastStart = MutableStateFlow<LocalDate?>(null)
    val areaStart = MutableStateFlow<LocalDate?>(null)
    var initialized = false
    fun shiftMonths(by: Int) {
        val day = (atlas.rows.value as? View.Ready)?.data?.format?.today ?: return
        val start = if (byArea) areaStart else pastStart
        val next = (start.value ?: historyFrom(day)).plusMonths(by.toLong())
        if (next.year >= 1 && next.plusMonths(11).minusDays(1).year <= 9999) start.value = next
    }

    var byArea by mutableStateOf(false)
    val areaScroll = LazyListState()
    private val today = atlas.rows.map { (it as? View.Ready)?.data?.format?.today }.distinctUntilChanged()
    private val dates = today.flatMapLatest { day ->
        if (day == null) flowOf(ReadState()) else reads.watch(PlanQueries.timeline(day))
    }
    private fun span(start: StateFlow<LocalDate?>, agenda: Boolean) = combine(today, start) { day, chosen ->
        day?.let {
            val normal = historyFrom(it)
            if (agenda) PlanQueries.range(minOf(chosen ?: normal, normal), normal.plusMonths(11).minusDays(1))
            else PlanQueries.range(chosen ?: normal)
        }
    }.flatMapLatest { query -> if (query == null) flowOf(ReadState()) else reads.watch(query) }

    private val overview = combine(combine(span(pastStart, true), span(areaStart, false), ::Pair),
        reads.watch(Queries.areas), reads.watch(PlanQueries.openTasks), ::Triple)

    val timeline: StateFlow<View<PlannedTimeline>> = combine(atlas.rows, dates, overview,
        combine(reads.watch(PlanQueries.slipped), reads.watch(Queries.overdue), ::Pair), entries) { rows, dates, overview, alerts, entries ->
        val (ranges, areas, tasks) = overview
        val (span, area) = ranges
        val (slipped, overdue) = alerts
        withRows(rows, dates, span, area, areas, tasks, slipped, overdue, entries) {
            timelineOf(it, dates.data!!, slipped.data!!, overdue.data!!, entries.data!!, span.data!!, area.data!!, areas.data!!, tasks.data!!)
        }
    }.held()

    val periods: StateFlow<View<PlannedPeriods>> = combine(atlas.rows, entries) { rows, entries ->
        withRows(rows, entries) { periodsOf(it, entries.data!!) }
    }.held()

    /** One month as the timeline lists it. A dated mark names its item and holds nothing else of it, so those are read too. */
    fun month(month: YearMonth): Flow<View<PlannedMonth>> {
        return combine(atlas.rows, reads.watch(PlanQueries.month(month)), reads.watch(ReviewReads.ofType("date")), reads.watch(ReviewReads.ofType("person"))) { rows, read, dates, people ->
            withRows(rows, read, dates, people) { monthOf(month, read.data!!, dates.data!! + people.data!!, it) }
        }.filterNot { it is View.Loading }
    }

    val beside: StateFlow<View<DoNextBeside>> = combine(atlas.rows, reads.watch(Queries.doNext), reads.watch(Queries.overdue), atlas.offers.open) { rows, next, overdue, offers ->
        // The offers never hold the rest up.
        withRows(rows, next, overdue) { besideOf(it, next.data!!, overdue.data!!, offers) }
    }.held()

    // ---------------------------------------------------------- the period form

    var form by mutableStateOf<PeriodForm?>(null)
        private set
    private var saving = false

    fun create() {
        val known = (periods.value as? View.Ready)?.data ?: return
        if (!saving) form = PeriodForm(null, PeriodEditorState(known.today)).withDraft()
    }

    fun edit(id: String) {
        val known = (periods.value as? View.Ready)?.data ?: return
        val period = known.periods[id] ?: return
        if (!saving) form = PeriodForm(period, PeriodEditorState(known.today, scheduled = known.scheduled[id] ?: 0, archived = period.archivedAt != null)).withDraft()
    }

    private val PeriodForm.key get() = if (period == null) FormKey.PERIOD else FormKey.period(period.id)
    private val PeriodForm.before get() = periodValues(period?.title.orEmpty(), period?.startDate, period?.endDate)

    /** The form as it was left, or as its period is. */
    private fun PeriodForm.withDraft(): PeriodForm {
        val draft = atlas.forms.of(key)
        val now = before + draft?.values.orEmpty()
        return PeriodForm(period, state.copy(review = atlas.forms.review(key, before), name = now.getValue(PERIOD_NAME), start = dayOrNull(now[PERIOD_START]), end = dayOrNull(now[PERIOD_END]), problem = draft?.problem,
            onDraft = { name, start, end -> keep(periodValues(name, start?.toString(), end?.toString())) }))
    }

    private fun PeriodForm.keep(now: Map<String, String>) = atlas.forms.keep(key, before) { it.copy(values = typedIn(before, now, it.sent)) }

    /** What was typed is there when it is opened again. */
    fun closeForm() {
        form = null
    }

    fun cancelForm() {
        form?.let { atlas.forms.drop(it.key) }
        closeForm()
    }

    /**
     * Sends what differs from the period as it was when the form opened: what was left alone may have changed elsewhere
     * since. What was sent in a save that failed may have been saved, so it is sent again.
     */
    fun save(name: String, start: LocalDate, end: LocalDate) {
        val form = form ?: return
        if (saving || form.state.review?.ready == false) return
        val was = form.period
        val now = periodValues(name, start.toString(), end.toString())
        val sent = atlas.forms.of(form.key)?.sent.orEmpty()
        val changed = now.filter { (field, text) -> was == null || field in sent || (if (field == PERIOD_NAME) text.trim() else text) != form.before[field] }
        if (changed.isEmpty()) return cancelForm()
        val typed = PeriodForm(was, form.state.copy(name = name, start = start, end = end, problem = null))
        val input = buildJsonObject {
            changed.forEach { (field, text) -> put(field, text) }
            if (was != null) put("periodId", was.id)
        }
        if (was == null) {
            typed.keep(now)
            settle(typed) { atlas.forms.making(typed.key, now) { atlas.run("createPeriod", input, it) } }
        } else {
            atlas.forms.keep(typed.key, form.before) { it.copy(values = typedIn(form.before, now, sent + changed.keys), sent = sent + changed.keys) }
            settle(typed) { atlas.run("editPeriod", input) }
        }
    }

    fun restorePeriod(id: String) = change(id) {
        atlas.run("restorePeriod", buildJsonObject { put("periodId", id) })
    }

    fun archive() {
        val form = form ?: return
        val period = form.period ?: return
        settle(PeriodForm(period, form.state.copy(problem = null))) { atlas.run("archivePeriod", buildJsonObject { put("periodId", period.id) }) }
    }

    /** The form closes when it is done. When it is refused, the form is there with what was typed, also if it had been closed. */
    private fun settle(typed: PeriodForm, work: suspend () -> Outcome) {
        if (saving) return
        saving = true
        form = typed
        atlas.scope.launch {
            try {
                val outcome = work()
                if (outcome is Outcome.Failed) {
                    if (typed.state.start != null && typed.state.end != null && atlas.forms.of(typed.key) == null) typed.keep(periodValues(typed.state.name, typed.state.start.toString(), typed.state.end.toString()))
                    atlas.forms.keep(typed.key) { it.copy(problem = said(outcome)) }
                    form = PeriodForm(typed.period, typed.state.copy(problem = said(outcome)))
                    if (page != PlanPage.Periods) report(said(outcome))
                } else {
                    atlas.forms.drop(typed.key)
                    form = null
                }
            } finally {
                saving = false
            }
        }
    }

    // ------------------------------------------------------------- today's order

    /** Each press waits for the one before it and goes by the order as it then is, so quick presses each move it one place. */
    private val turns = Mutex()

    fun shift(id: String, by: Int) = change("move ${ulid()}") {
        turns.withLock {
            val next = try {
                reads.answerOf(PlanQueries.nextOrder)
            } catch (error: EngineError) {
                return@withLock Outcome.Failed(error, uncertain = false)
            }
            val order = next.entries.map { it.entry.nodeId }
            val beside = order.getOrNull(order.indexOf(id) + by)
            if (id !in order || beside == null) return@withLock Outcome.Applied(null, "") // It is at the end already, or gone from the list.
            atlas.run("reorderListEntry", buildJsonObject {
                put("listId", next.list.id)
                put("nodeId", id)
                putJsonObject("place") { put(if (by < 0) "before" else "after", beside) }
            })
        }
    }

    // --------------------------------------------------------------- carry

    /** The sheet with every ended period that has slipped things in it is open. */
    var carrying by mutableStateOf(false)
        private set

    /** What went wrong, by the period it went wrong with. */
    var carryProblems by mutableStateOf(emptyMap<String, String>())
        private set

    /** What is on its way now, as it was shown when it was chosen: the group itself shrinks meanwhile. */
    var moving by mutableStateOf<CarryGroup?>(null)
        private set

    fun beginCarry() {
        carryProblems = emptyMap()
        carrying = true
    }

    fun closeCarry() {
        carrying = false
    }

    /** The groups as the sheet shows them: the one on its way stays as it was, where it was. */
    fun carryGroups(now: List<CarryGroup>): List<CarryGroup> {
        val moving = moving ?: return now
        return (now.filter { it.period.id != moving.period.id } + moving).sortedBy { (atlas.rows.value as? View.Ready)?.data?.periods?.get(it.period.id)?.startDate }
    }

    /** Fewer than two are left in every one, or none: there is nothing to carry together. What went wrong is still said. */
    fun carryEnded() {
        carrying = false
        carryProblems.values.firstOrNull()?.let(report)
    }

    /** Moves exactly the rows that were shown. The sheet stays while another period has something to carry. */
    fun carry(group: CarryGroup, to: WindowChoice) {
        if (moving != null) return
        val id = group.period.id
        moving = group
        carryProblems -= id
        atlas.scope.launch {
            try {
                when (val outcome = atlas.carry(group, to)) {
                    is Outcome.Applied -> if ((beside.value as? View.Ready)?.data?.groups.orEmpty().none { it.period.id != id }) carrying = false
                    is Outcome.Failed -> if (carrying) carryProblems += id to said(outcome) else report(said(outcome))
                }
            } finally {
                moving = null
            }
        }
    }
}

// -------------------------------------------------------------- the shapes

/** The area of each of these that is no item. */
internal fun placesOf(nodes: Iterable<Node>): Map<String, String> = nodes.filter { it.kind != "item" }.associate { it.id to it.areaId }

private fun RowContext.finishedRow(one: Finishable): Row = finished(one.node, one.doneAt)

/** What of a period's list counts: archived things are out of it. */
private fun scheduled(entries: List<PeriodEntry>?) = entries.orEmpty().filter { it.bucket != "archived" }

/** Where a period stands today. Archived wins over the dates (`periodStatus` in `packages/web/src/views/periods.ts`). */
private fun statusOf(period: Period, today: String) = when {
    period.archivedAt != null -> "Archived"
    period.endDate < today -> "Past"
    period.startDate > today -> "Upcoming"
    else -> "Current"
}

/** "Mar 1 – May 30 · Current". */
internal fun RowContext.summary(period: Period) = "${format.range(period.startDate, period.endDate)} · ${statusOf(period, format.today)}"

private fun RowContext.line(period: Period, entries: List<PeriodEntry>?): PeriodLine {
    val all = scheduled(entries)
    val left = all.count { it.bucket == "left" && it.node.node.status != null }
    return PeriodLine(period.id, period.title, format.range(period.startDate, period.endDate),
        if (all.isEmpty()) "0 scheduled" else "${all.size} scheduled · $left left", period.archivedAt != null)
}

internal fun DateFlag.line(format: Format) = FlagLine(nodeId, format.date(date), title, kind == "deadline",
    private, repeats == "yearly", itemType)

/** Month by month, as the phone's list on the web (`agenda` in `packages/web/src/views/timeline.ts`): planned work by `plannedMonth`, and the rest in the month it starts in, or in this one when it has begun. */
private fun timelineOf(
    context: RowContext, read: TimelineDates, slipped: List<Node>, overdue: List<Node>, entries: Map<String, List<PeriodEntry>>,
    span: TimelineDates, area: TimelineDates, areas: List<AreaSummary>, tasks: List<Node>,
): PlannedTimeline {
    val format = context.format
    val today = format.today
    class Building {
        val work = mutableListOf<Row>()
        val flags = mutableListOf<FlagLine>()
        val periods = mutableListOf<PeriodLine>()
    }
    val months = TreeMap<String, Building>()
    fun month(start: String) = months.getOrPut(maxOf(start, today).take(7)) { Building() }
    val now = today.take(7)
    for (node in read.planned) plannedMonth(node, today)?.let { if (it >= now) month("$it-01").work += context.row(node) }
    val deadlines = (read.deadlines + span.deadlines).associateBy { it.id }
    fun line(flag: DateFlag): FlagLine {
        val node = deadlines[flag.nodeId]?.takeIf { flag.kind == "deadline" && it.status != null }
        return flag.line(format).copy(task = node?.let(context::row))
    }
    for (flag in read.flags) if (flag.date >= today) {
        month(flag.date).flags += line(flag)
    }
    for (period in context.periods.values.sortedBy { it.startDate }) {
        if (period.archivedAt == null && period.endDate >= today) month(period.startDate).periods += context.line(period, entries[period.id])
    }
    val recent = historyFrom(today)
    val since = recent.format(DateTimeFormatter.ofPattern("MMMM", Locale.US))
    val past = TreeMap<String, Building>(reverseOrder())
    fun before(date: String) = if (date.take(7) == today.take(7)) month(date) else past.getOrPut(date.take(7)) { Building() }
    val alerts = (slipped + overdue).mapTo(hashSetOf()) { it.id }
    for (node in span.planned) plannedMonth(node, today)?.let { if (it < now) before("$it-01").work += context.row(node) }
    for (flag in span.flags) if (flag.date < today && flag.nodeId !in alerts) before(flag.date).flags += line(flag)
    for (period in context.periods.values) {
        if (period.endDate >= span.from && period.endDate < today) before(period.endDate).periods += context.line(period, entries[period.id])
    }
    for (one in span.finished.asReversed()) {
        val at = one.doneAt ?: continue
        if (at.take(10) < recent.toString()) before(format.dayOf(at)).work += context.finishedRow(one)
    }
    val previous = LocalDate.parse(span.from).minusMonths(1)
    val unscheduled = tasks.count { it.windowKind == null && it.inheritedWindow == null }
    return PlannedTimeline(
        TimelineState(
            today = format.long(today),
            overdue = overdue.map(context::row),
            slipped = slipped.map(context::row),
            months = months.map { (key, month) -> Month(format.month("$key-01"), month.work, month.flags, month.periods, YearMonth.parse(key)) },
            finished = read.finished.filter { it.doneAt != null }.sortedByDescending { it.doneAt }.map(context::finishedRow),
            historyLabel = "Finished since $since",
            past = past.map { (key, month) -> Month(format.month("$key-01"), month.work, month.flags, month.periods, YearMonth.parse(key)) },
            earlier = if (previous.year >= 1) format.month(previous.toString()) else null,
            areaRange = "${format.month(area.from)} – ${format.month(area.to)}",
            areas = areaLines(areas, area.planned.filter { it.itemType != "routine" }, area, context),
            unscheduled = "$unscheduled ${if (unscheduled == 1) "task" else "tasks"} without a window",
        ),
        placesOf(read.planned + read.deadlines + slipped + overdue + read.finished.map { it.node } + span.planned + span.deadlines + span.finished.map { it.node } + area.planned + area.deadlines + area.finished.map { it.node }),
    )
}

/** As on Linux, inherited dates sit inside the project and a deadline by itself adds no scheduled work. */
private fun areaLines(areas: List<AreaSummary>, planned: List<Node>, span: TimelineDates, context: RowContext): List<AreaPlan> {
    val byArea = planned.groupBy { it.areaId }
    val finished = span.finished.filter { it.doneAt != null }.groupBy { it.node.areaId }
    val deadlines = span.deadlines.groupBy { it.areaId }
    return areas.mapNotNull { (area) ->
        val all = byArea[area.id].orEmpty()
        val done = finished[area.id].orEmpty()
        val due = deadlines[area.id].orEmpty()
        if (all.isEmpty() && done.isEmpty() && due.isEmpty()) return@mapNotNull null
        val own = all.filter { it.windowKind != null }
        val rows = (own.map(context::row) + done.asReversed().map(context::finishedRow) + due.map(context::row)).distinctBy { it.id }
        AreaPlan(EntryLine(area.id, area.title, "${own.size} scheduled · ${done.size} done", private = area.effectivePrivacy == "none"), rows)
    }
}

private fun periodsOf(context: RowContext, entries: Map<String, List<PeriodEntry>>): PlannedPeriods {
    val today = context.format.today
    val periods = context.periods.values.sortedBy { it.startDate }
    val (archived, kept) = periods.partition { it.archivedAt != null }
    val (past, ahead) = kept.partition { it.endDate < today }
    val (upcoming, current) = ahead.partition { it.startDate > today }
    val nodes = entries.values.flatten().map { it.node.node }
    val groups = listOf("Current" to current, "Upcoming" to upcoming, "Past" to past.reversed(), "Archived" to archived.reversed())
    return PlannedPeriods(
        LocalDate.parse(today),
        PeriodsState(groups.filter { it.second.isNotEmpty() }.associate { (label, some) -> label to some.map { context.line(it, entries[it.id]) } }),
        context.periods,
        periods.associate { it.id to scheduled(entries[it.id]).size },
        periods.associate { it.id to scheduleList(it.id, it.title, "Periods", context.summary(it), scheduled(entries[it.id]), context, it.archivedAt != null) },
        nodes.associateBy { it.id },
        placesOf(nodes),
    )
}

/**
 * What the timeline lists under one month, each thing once (core's `timelineMonth`): planned in it, then what no month
 * lists by a window and is due, or has its date, in it. Finished by the day here, newest first. An overdue thing is above the months.
 */
private fun monthOf(month: YearMonth, read: TimelineDates, dated: List<Node>, context: RowContext): PlannedMonth {
    val today = context.format.today
    val key = month.toString()
    val left = LinkedHashMap<String, Node>()
    for (node in read.planned) if (plannedMonth(node, today) == key) left[node.id] = node
    val marked = (read.deadlines + dated).associateBy { it.id }
    for (flag in read.flags) {
        val node = marked[flag.nodeId] ?: continue
        if (flag.date.take(7) != key || node.status == "done" || plannedMonth(node, today) != null) continue
        if (flag.kind == "date" || !node.overdue) left[node.id] = node
    }
    val finished = read.finished.filter { it.doneAt != null && !it.node.isArchived && context.format.dayOf(it.doneAt).take(7) == key }
    val entries = left.values.map { PeriodEntry(Finishable(it, null), "left") } + finished.asReversed().map { PeriodEntry(it, "finished") }
    val start = month.atDay(1).toString()
    val end = month.atEndOfMonth().toString()
    val status = when { end < today -> "Past"; start > today -> "Upcoming"; else -> "Current" }
    val list = scheduleList(key, context.format.month(start), "Months", "${context.format.range(start, end)} · $status", entries, context) { it.status != null || it.dated != null }
    return PlannedMonth(list, entries.associate { it.node.node.id to it.node.node })
}

private fun scheduleList(id: String, title: String, location: String, summary: String, entries: List<PeriodEntry>, context: RowContext, archived: Boolean = false, toDo: (Node) -> Boolean = { it.status != null }): ListState {
    val (finished, open) = entries.partition { it.bucket == "finished" }
    val (left, kept) = open.partition { toDo(it.node.node) }
    fun row(entry: PeriodEntry) = context.row(entry.node.node).copy(progress = entry.progress?.words)
    return ListState(id, title, listOfNotNull(
        ListGroup("Left to do", left.map(::row), "Nothing left to do."),
        ListGroup("Finished", finished.map { context.finishedRow(it.node).copy(progress = it.progress?.words) }, "Nothing finished yet."),
        if (kept.isEmpty()) null else ListGroup("Lines kept as written", kept.map(::row), ""),
    ), location = location, archived = archived, period = true, periodSummary = summary)
}

// --------------------------------------------------------------- the pages

/** What each connected screen says while its data is on its way, or did not come. */
@Composable
private fun <T> Shown(title: String, view: View<T>, retry: () -> Unit, show: @Composable (T) -> Unit) {
    if (view is View.Ready) Page(view, retry) {
        show(view.data)
    } else Column(Modifier.fillMaxSize().padding(pagePadding)) {
        Title(title)
        Space(16)
        Loaded(view, retry) {}
    }
}

@Composable
private fun TimelinePage(planning: Planning, scroll: LazyListState, finish: (Row) -> Unit, area: VisitArea) {
    val opens by planning.opens.collectAsStateWithLifecycle()
    if (opens == null) {
        Shown<PlannedTimeline>("Timeline", View.Loading, planning::retry) {}
        return
    }
    RestoreRange(planning, opens == "last")
    val view by planning.timeline.collectAsStateWithLifecycle()
    Shown("Timeline", view, planning::retry) { shown ->
        val sections = remember { mutableStateOf(emptySet<String>()) }
        KeepPlace(planning, shown.state, scroll, sections)
        TimelineScreen(shown.state, { planning.go(PlanPage.Periods) }, { planning.go(PlanPage.Period(it)) },
            { planning.open(it, shown.places, area) }, finish, scroll, planning.history,
            planning.byArea, { planning.byArea = it }, planning.areaScroll,
            earlier = { planning.shiftMonths(-1) },
            today = {
                if (planning.byArea) planning.areaStart.value = null else {
                    planning.pastStart.value = null
                    scroll.requestScrollToItem(0)
                }
            }, pan = planning::shiftMonths, sections = sections, openMonth = { planning.go(PlanPage.Month(it)) })
    }
}

@Composable
private fun SchedulePage(planning: Planning, list: ListState, nodes: Map<String, Node>, places: Map<String, String>, finish: (Row) -> Unit, area: VisitArea) {
    val rows = list.groups.flatMap { it.rows }
    val picked = planning.selection.pickedOf(rows)
    ListPage(list.copy(selection = picked), ListActions(
        act = {}, view = {}, open = { planning.open(it, places, area) }, finish = finish, remove = {}, shift = { _, _ -> },
        selection = planning.selection.actions(rows, nodes),
    ), planning::home)
}

/** Timeline's destination in the frame: the timeline, Manage periods, or a period or month list. */
@Composable
internal fun TimelinePages(planning: Planning, scroll: LazyListState, finish: (Row) -> Unit, area: VisitArea) {
    val kept = rememberSaveableStateHolder()
    val here = LocalStation.current.here
    when (val page = asLeft(planning.page)) {
        null -> TimelinePage(planning, scroll, finish, area)
        PlanPage.Periods -> {
            val view by planning.periods.collectAsStateWithLifecycle()
            // Coming back from a period, the list is where it was left.
            kept.SaveableStateProvider("periods") {
                Shown("Periods", view, planning::retry) { shown ->
                    PeriodsScreen(shown.state, planning::home, planning::create, planning::edit, planning::restorePeriod) { planning.go(PlanPage.Period(it)) }
                }
            }
            if (here) planning.form?.let { PeriodEditor(it.state, planning::closeForm, planning::archive, planning::save, cancel = planning::cancelForm) }
        }
        is PlanPage.Month -> {
            val view by remember(planning, page) { planning.month(page.month) }.collectAsStateWithLifecycle(View.Loading)
            Shown("Months", view, planning::retry) { shown ->
                SchedulePage(planning, shown.list, shown.nodes, placesOf(shown.nodes.values), finish, area)
            }
        }
        is PlanPage.Period -> {
            val all by planning.periods.collectAsStateWithLifecycle()
            val view = when (val periods = all) {
                is View.Ready -> periods.data.lists[page.id]?.let { View.Ready(it to periods.data, periods.stale) } ?: View.Failed("That period is not among the periods.")
                is View.Failed -> periods
                View.Loading -> View.Loading
            }
            // It is gone (its making was undone, say): there is no page to stay on.
            if (here && (all as? View.Ready)?.data?.lists?.containsKey(page.id) == false) LaunchedEffect(page) { planning.home() }
            Shown("Periods", view, planning::retry) { (list, periods) ->
                SchedulePage(planning, list, periods.nodes, periods.places, finish, area)
            }
        }
    }
}
