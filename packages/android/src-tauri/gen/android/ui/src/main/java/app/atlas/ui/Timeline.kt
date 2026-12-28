package app.atlas.ui

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.semantics.*
import androidx.compose.ui.unit.dp
import java.time.YearMonth

data class PeriodLine(val id: String, val title: String, val dates: String, val counts: String, val archived: Boolean = false)
data class FlagLine(
    val id: String, val date: String, val title: String, val deadline: Boolean, val private: Boolean = false,
    val yearly: Boolean = false, val itemType: String? = null, val task: Row? = null,
)

internal sealed interface TimelineLine {
    val key: String
    data class Single(val row: Row) : TimelineLine { override val key = row.id }
    data class More(val rows: List<Row>) : TimelineLine { override val key = "more-finished" }
}

/** How many finished rows show one by one before the count. */
private const val FINISHED_LIMIT = 3

/** Only rows with a finish date count. Keep scheduled work and deadlines in place. */
private fun timelineLines(rows: List<Row>): List<TimelineLine> = buildList {
    val rest = mutableListOf<Row>()
    var finished = 0
    for (row in rows) {
        if (row.finished != null && ++finished > FINISHED_LIMIT) {
            rest.add(row)
            if (rest.size == 1) add(TimelineLine.More(rest))
        } else add(TimelineLine.Single(row))
    }
}

data class Month(
    val name: String, val work: List<Row>, val flags: List<FlagLine> = emptyList(),
    val periods: List<PeriodLine> = emptyList(), val calendar: YearMonth? = null,
) {
    // Keep the same row count for rendering and for "Where I left it".
    val deadlines = flags.filter { it.deadline }.associateBy { it.id }
    val marks = if (deadlines.isEmpty()) flags else {
        val scheduled = work.mapTo(hashSetOf()) { it.id }
        flags.filterNot { it.deadline && it.id in scheduled }
    }
    internal val lines = timelineLines(work)
    val size get() = periods.size + marks.size + lines.size
    // A month of just finishes already has its own "+" after the fifth row.
    internal val fold = size > SECTION_LIMIT && !(size == SECTION_LIMIT + 1 && lines.lastOrNull() is TimelineLine.More)

    // The toggle sits after the last visible entry, even while expanded.
    fun displayCount(all: Boolean) = if (!fold) size else 1 + if (all) size else SECTION_LIMIT
}
data class AreaPlan(val area: EntryLine, val rows: List<Row>) {
    internal val lines = timelineLines(rows)
}
data class TimelineState(
    val today: String, val overdue: List<Row>, val slipped: List<Row>, val months: List<Month>,
    val finished: List<Row>, val historyLabel: String, val historyOpen: Boolean = false,
    val past: List<Month> = emptyList(), val earlier: String? = null,
    val areas: List<AreaPlan> = emptyList(), val areaRange: String = "", val unscheduled: String = "",
) {
    internal val historyLines = timelineLines(finished)
}
data class PeriodsState(val groups: Map<String, List<PeriodLine>>)

@Composable
private fun TimelineRow(line: TimelineLine, open: (String) -> Unit, finish: (Row) -> Unit, deadlines: Map<String, FlagLine> = emptyMap()) {
    when (line) {
        is TimelineLine.Single -> {
            val row = line.row
            val due = deadlines[row.id]?.date?.substringAfter(", ")?.substringBefore(",")
            TaskRow(row, dueDate = due, open = { open(row.id) }, finish = { finish(row) })
        }
        is TimelineLine.More -> {
            var showing by remember { mutableStateOf(false) }
            val count = line.rows.size
            val label = if (count == 1) "+1 more finished item" else "+$count more finished items"
            Link(label, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(horizontal = 12.dp)) { showing = true }
            if (showing) Sheet({ showing = false }, top = 64.dp, choices = {
                LazyColumn(Modifier.fillMaxWidth()) {
                    items(line.rows, key = { it.id }) { row ->
                        TaskRow(row, open = { showing = false; open(row.id) }, finish = { finish(row) })
                    }
                }
            }) {
                SheetTitle("Finished items", { showing = false }, size = 48.dp)
            }
        }
    }
}

@Composable
internal fun TimelineScreen(
    state: TimelineState, manage: () -> Unit, period: (String) -> Unit,
    open: (String) -> Unit, finish: (Row) -> Unit,
    scroll: LazyListState = rememberLazyListState(),
    showing: MutableState<Boolean> = remember { mutableStateOf(state.historyOpen) },
    byArea: Boolean = false, chooseArea: (Boolean) -> Unit = {}, areaScroll: LazyListState = rememberLazyListState(),
    earlier: () -> Unit = {}, today: () -> Unit = {}, pan: (Int) -> Unit = {},
    sections: MutableState<Set<String>> = remember { mutableStateOf(emptySet()) },
    openMonth: (YearMonth) -> Unit = {},
) {
    var history by showing
    Column(Modifier.fillMaxSize().padding(horizontal = gutter)) {
        var expanded by androidx.compose.runtime.saveable.rememberSaveable { mutableStateOf<String?>(null) }
        LazyColumn(Modifier.weight(1f), state = if (byArea) areaScroll else scroll, contentPadding = PaddingValues(bottom = pageTail)) {
            item("tools") {
                Title("Timeline", modifier = Modifier.padding(top = 14.dp))
                Line(Modifier.padding(vertical = 8.dp)) {
                    Words(state.today, 13, colors.mute, modifier = Modifier.weight(1f))
                    Link("Manage periods", Mark.Settings, click = manage)
                }
                Segment(listOf("By month", "By area"), if (byArea) 1 else 0, 48.dp) { chooseArea(it == 1) }
                Space(10)
            }
            if (byArea) {
                item {
                    Words(state.areaRange, 15, weight = 600)
                    Line(Modifier.fillMaxWidth(), 16) {
                        val touch = Modifier.sizeIn(minWidth = 48.dp, minHeight = 48.dp)
                        Link("Earlier", modifier = touch) { pan(-1) }
                        Link("Today", modifier = touch, click = today)
                        Link("Later", modifier = touch) { pan(1) }
                    }
                    Words(state.unscheduled, 15)
                    Space(12)
                    if (state.areas.isEmpty()) Panel { Empty("Nothing scheduled.") }
                }
                state.areas.forEach { plan ->
                    val area = plan.area
                    val rows = plan.lines
                    val shown = expanded == area.id
                    item("area-${area.id}") {
                        Space(6)
                        Slice(true, !shown || rows.isEmpty()) {
                            Line(Modifier.fillMaxWidth().heightIn(min = 56.dp).semantics { selected = shown }
                                .clickable { expanded = if (shown) null else area.id }.padding(12.dp)) {
                                PrivacyMark(area.private)
                                Column(Modifier.weight(1f)) {
                                    Words(area.title, 16, weight = 650)
                                    Space(3)
                                    Words(area.meta, 13, colors.mute)
                                }
                                Glyph(if (shown) Mark.Down else Mark.Right, colors.mute, 17)
                            }
                        }
                    }
                    if (shown) itemsIndexed(rows, key = { _, line -> "area-row-${line.key}" }) { i, line ->
                        Slice(false, i == rows.lastIndex) {
                            TimelineRow(line, open, finish)
                        }
                    }
                }
                return@LazyColumn
            }
            fun section(month: Month, warning: Boolean = false, prefix: String = "") {
                val name = prefix + month.name
                val all = name in sections.value
                val parts = month.displayCount(all)
                if (parts == 0) return
                stickyHeader(key = "heading-$name") {
                    val dot = if (warning) colors.warn else colors.acc
                    val edge = colors.edge
                    val calendar = month.calendar
                    val link = if (calendar == null) Modifier else Modifier.clickable(role = Role.Button, onClickLabel = "View list") { openMonth(calendar) }
                    Line(Modifier.fillMaxWidth().semantics { heading() }.background(colors.bg).drawBehind {
                        val x = 3.dp.toPx()
                        drawLine(edge, Offset(x, 0f), Offset(x, size.height), 1.dp.toPx())
                        drawCircle(dot, 5.5.dp.toPx(), Offset(x, size.height / 2))
                    }.then(link).padding(start = 17.dp, top = 14.dp, bottom = 14.dp)) {
                        Words(month.name, 19, if (warning) colors.warn else if (calendar != null) colors.acc else colors.ink, 660, Modifier.weight(1f, fill = false))
                        if (calendar != null) Glyph(Mark.Right, colors.acc, 18)
                    }
                }
                val toggle = if (month.fold) parts - 1 else -1
                items(parts, key = { if (it == toggle) "$name/toggle/$it" else "$name-$it" }) { i ->
                    val edge = colors.edge
                    Column(Modifier.drawBehind {
                        val x = 3.dp.toPx()
                        drawLine(edge, Offset(x, 0f), Offset(x, size.height), 1.dp.toPx())
                    }.padding(start = 17.dp, bottom = if (i == parts - 1) 12.dp else 0.dp)) {
                        Slice(i == 0, i == parts - 1) {
                            val flagIndex = i - month.periods.size
                            when {
                                i == toggle -> SectionToggle(month.size, all) {
                                    if (all) {
                                        val start = state.indexOf(TimelinePlace(name, 0, 0), history, sections.value)?.first
                                        if (start != null && scroll.firstVisibleItemIndex > start) scroll.requestScrollToItem(start)
                                    }
                                    sections.value = if (all) sections.value - name else sections.value + name
                                }
                                i < month.periods.size -> {
                                    val p = month.periods[i]
                                    Column(Modifier.fillMaxWidth().background(colors.tint).clickable { period(p.id) }.padding(12.dp)) {
                                        Words(p.title, 15, colors.acc, 650)
                                        Space(4); Words(p.dates, 13); Words(p.counts, 13)
                                    }
                                }
                                flagIndex < month.marks.size -> {
                                    val flag = month.marks[flagIndex]
                                    val row = flag.task
                                    if (row != null) {
                                        TaskRow(row, dueDate = flag.date.substringAfter(", ").substringBefore(","),
                                            open = { open(row.id) }, finish = { finish(row) })
                                    } else Line(Modifier.fillMaxWidth().heightIn(min = 48.dp).background(colors.soft)
                                        .clickable { open(flag.id) }.padding(horizontal = 10.dp, vertical = 6.dp)) {
                                        Glyph(if (flag.deadline) Mark.Deadline else Mark.Flag, if (flag.deadline) colors.acc else colors.mark, 16)
                                        Words(if (flag.itemType == "routine") "Next due ${flag.date}" else flag.date, 13, colors.mark)
                                        PrivacyMark(flag.private)
                                        Column(Modifier.weight(1f)) {
                                            Words(flag.title, 13, weight = 500)
                                            if (flag.yearly) {
                                                Space(3)
                                                YearlyMark(yearlyLabel(flag.itemType))
                                            }
                                        }
                                    }
                                }
                                else -> {
                                    TimelineRow(month.lines[flagIndex - month.marks.size], open, finish, month.deadlines)
                                }
                            }
                        }
                    }
                }
            }
            section(Month("Overdue", state.overdue), true)
            section(Month("Slipped", state.slipped), true)
            state.months.forEach { section(it) }
            if (state.months.isEmpty()) item { Panel { Empty("Nothing scheduled.") } }
            if (state.finished.isNotEmpty()) stickyHeader {
                Box(Modifier.fillMaxWidth().background(colors.bg)) {
                    Link("${state.historyLabel} · ${state.finished.size}", if (history) Mark.Down else Mark.Right) { history = !history }
                }
            }
            if (history) itemsIndexed(state.historyLines, key = { _, line -> "finished-${line.key}" }) { i, line ->
                Slice(i == 0, i == state.historyLines.lastIndex) {
                    TimelineRow(line, open, finish)
                }
            }
            state.past.forEach { section(it, prefix = "past-") }
            state.earlier?.let { month ->
                item("earlier-$month") {
                    Line(Modifier.fillMaxWidth().heightIn(min = 52.dp)) {
                        Link("Earlier", Mark.Down, Modifier.heightIn(min = 48.dp), click = earlier)
                        Words(month, 13, colors.mute, modifier = Modifier.weight(1f))
                        Link("Today", modifier = Modifier.sizeIn(minWidth = 48.dp, minHeight = 48.dp), click = today)
                    }
                }
            }
        }
    }
}

@Composable
internal fun PeriodsScreen(state: PeriodsState, back: () -> Unit, create: () -> Unit, edit: (String) -> Unit, restore: (String) -> Unit, view: (String) -> Unit) {
    LazyColumn(contentPadding = pagePadding) {
        item {
            Line { Link("Timeline", size = 13, click = back); Words("›  Periods", 13, colors.mute) }
            Line {
                Title("Periods", modifier = Modifier.weight(1f))
                Button("New period", filled = true, icon = Mark.Plus, click = create)
            }
            if (state.groups.isEmpty()) { Space(16); Panel { Empty("No named periods yet.") } }
        }
        state.groups.forEach { (label, rows) ->
            item { Section(label) }
            itemsIndexed(rows, key = { _, p -> p.id }) { i, p ->
                Slice(i == 0, i == rows.lastIndex) {
                    Wrap(Modifier.fillMaxWidth().padding(12.dp), 10) {
                        Column(Modifier.widthIn(min = 140.dp, max = 190.dp)) {
                            Words(p.title, weight = 650); Words(p.dates, 13, colors.mute); Words(p.counts, 13, colors.mute)
                        }
                        Line {
                            Link("View list", size = 13) { view(p.id) }
                            Button("Edit", icon = Mark.Pen, compact = true) { edit(p.id) }
                            if (p.archived) Link("Restore", modifier = Modifier.sizeIn(minWidth = 48.dp, minHeight = 48.dp)) { restore(p.id) }
                        }
                    }
                }
            }
        }
    }
}
