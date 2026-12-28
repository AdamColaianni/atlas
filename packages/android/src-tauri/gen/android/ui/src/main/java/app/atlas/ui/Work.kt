package app.atlas.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.*
import androidx.compose.ui.unit.dp
import java.time.LocalDate

data class WindowChoice(val label: String, val kind: String, val value: String = "", val days: Int? = null)

internal fun windowsFor(format: Format, periods: Collection<Period>) = buildList {
    val today = LocalDate.parse(format.today)
    val monday = today.minusDays(today.dayOfWeek.value - 1L)
    add(WindowChoice("This week", "week", monday.toString()))
    add(WindowChoice("Next week", "week", monday.plusWeeks(1).toString()))
    for (i in 1..4) {
        val first = today.withDayOfMonth(1).plusMonths(i.toLong()).toString()
        add(WindowChoice(format.month(first), "month", first.take(7)))
    }
    periods.filter { it.archivedAt == null && it.endDate >= format.today }.sortedBy { it.startDate }.forEach {
        add(WindowChoice(it.title, "period", it.id))
    }
    add(WindowChoice("Someday", "someday"))
}

internal fun glyphFor(kind: String) = when (kind) {
    "file" -> Mark.Fact
    "secret_pointer" -> Mark.Lock
    else -> Mark.entries.find { it.name.equals(kind, ignoreCase = true) } ?: Mark.Folder
}

@Composable
internal fun WindowBadge(row: Row) {
    when {
        row.waiting != null -> Pill(row.waiting, icon = Mark.Open)
        row.window == null -> Unit
        row.slipped -> Pill("Slipped · ${row.window}", colors.warn, colors.warnBg, Mark.Slip)
        row.window == "Someday" -> Pill(row.window, icon = Mark.Date)
        else -> Pill(row.window, colors.plan, colors.planBg, Mark.Date)
    }
}

@Composable
internal fun YearlyMark(label: String = "Yearly") {
    Pill(label, colors.proj, colors.projBg, Mark.Repeat)
}

@Composable
internal fun EntryDetails(row: Row) {
    if (row.yearly) { Space(4); YearlyMark(yearlyLabel(row.kind)) }
    if (row.routine != null) {
        RoutineSummary(row.routine)
        Space(4)
        RoutineDue(row)
    }
}

@Composable
private fun RoutineSummary(routine: Routine) {
    Words("${routine.rhythm} · " + (routine.lastDone?.let { "Last done $it" } ?: "Never done"), 13, colors.mute)
}

@Composable
private fun RoutineDue(row: Row) {
    val date = row.deadline
    when {
        date == null -> Line(Modifier.heightIn(min = 24.dp)) { Words("No date set", 13, colors.mute) }
        row.overdue -> Pill("Overdue · Next due $date", colors.warn, colors.warnBg, Mark.Deadline)
        else -> Line(Modifier.heightIn(min = 24.dp), 4) {
            Glyph(Mark.Deadline, colors.acc, 15)
            Words("Next due $date", 12, weight = 650)
        }
    }
}

@Composable
internal fun TaskRow(
    row: Row, today: Boolean = false, home: Boolean = true, typeLabel: Boolean = false,
    open: (() -> Unit)? = null, finish: (() -> Unit)? = null, remove: (() -> Unit)? = null,
    plus: (() -> Unit)? = null, dueDate: String? = null, actions: (@Composable () -> Unit)? = null,
) {
    val routine = row.routine
    val finished = row.done || routine?.doneToday == true
    val nextBadge = row.onNext && !today
    val deadline = row.deadline?.takeIf { routine == null && dueDate == null && !row.done && row.waiting == null }
    Row(Modifier.fillMaxWidth().then(if (open != null) Modifier.clickable(onClick = open) else Modifier)
        .padding(start = 4.dp, end = if (remove != null) 9.dp else 11.dp, top = if (today) 6.dp else 10.dp, bottom = if (today) 11.dp else 12.dp)) {
        val canFinish = row.doable && finish != null && routine?.doneToday != true
        val label = if (routine != null) "Log today" else if (row.done) "Reopen" else "Finish"
        Box(Modifier.size(48.dp).clip(control).then(if (canFinish) Modifier.clickable(role = Role.Checkbox, onClick = finish!!)
            .semantics { contentDescription = "$label ${row.title}"; toggleableState = androidx.compose.ui.state.ToggleableState(finished) }
            else Modifier), contentAlignment = Alignment.Center) {
            if (finished) {
                Glyph(Mark.Task, colors.done, 21)
                Glyph(Mark.Check, colors.done, 21)
            } else Glyph(if (row.doable && routine == null) Mark.Task else glyphFor(row.kind), if (canFinish) colors.edge else colors.mute, 21)
        }
        Space(4)
        Column(Modifier.weight(1f)) {
            // Only the title shares its width with Done. The rhythm and the badges have the whole line.
            Line(gap = 6) {
                Column(Modifier.weight(1f).padding(top = 9.dp)) {
                    if (typeLabel) Words(row.kind.replace('_', ' ').replaceFirstChar { it.uppercase() }, 13, colors.mute, 500)
                    Line(gap = 4) {
                        row.locked?.let { Glyph(Mark.Lock, colors.mute, 15, it) }
                        Words(row.title, if (today) 17 else 16, if (row.done) colors.mute else colors.ink, if (today) 650 else 500,
                            modifier = Modifier.weight(1f, false), strike = row.done && row.finished == null)
                        if (dueDate != null) {
                            Glyph(Mark.Deadline, colors.acc, 15, "Due")
                            Words(dueDate, 13, colors.acc, 600)
                        }
                    }
                }
                if (routine != null && !today && finish != null) {
                    Box(Modifier.width(84.dp).heightIn(min = 48.dp), contentAlignment = Alignment.CenterEnd) {
                        if (finished) Pill("Done today", colors.acc, colors.tint)
                        else Button("Done", Modifier.heightIn(min = 48.dp), click = finish)
                    }
                }
            }
            if (routine != null) RoutineSummary(routine)
            val address = listOfNotNull(row.home.takeIf { home && it.isNotEmpty() }, row.progress)
            @Composable fun addressLine() {
                if (address.isNotEmpty()) { Space(2); Words(address.joinToString(" · "), 13, colors.mute) }
            }
            if (routine == null) addressLine()
            if (row.yearly) { Space(4); YearlyMark(yearlyLabel(row.kind)) }
            if (row.finished != null) { Space(2); Words("Finished ${row.finished}", 13, colors.done, 600) }
            else if (routine != null || row.repeats > 0 || row.window != null || deadline != null || row.waiting != null || row.pulledForward || nextBadge) {
                Space(4)
                Wrap {
                    if (routine != null) RoutineDue(row)
                    if (nextBadge) Pill("Do next", colors.acc, colors.tint, Mark.Next)
                    if (row.pulledForward) Pill("Pulled forward")
                    if (row.repeats > 0) Pill("×${row.repeats}", colors.proj, colors.projBg, Mark.Repeat)
                    WindowBadge(row)
                    if (deadline != null) {
                        if (row.overdue) Pill("Overdue · $deadline", colors.warn, colors.warnBg, Mark.Deadline)
                        else Line(gap = 4) { Glyph(Mark.Deadline, colors.acc, 15); Words("Due $deadline", 12, weight = 650) }
                    }
                }
            }
            if (routine != null) addressLine()
            if (actions != null) { Space(10); actions() }
        }
        if (plus != null) Box(Modifier.align(Alignment.CenterVertically).size(48.dp).clip(control)
            .border(1.dp, colors.acc, control).clickable(role = Role.Button, onClick = plus), contentAlignment = Alignment.Center) {
            Glyph(Mark.Plus, colors.acc, 24, "Add to Do next")
        }
        if (remove != null) TapIcon(Mark.Close, "Remove ${row.title} from Do next", size = 48.dp, click = remove)
    }
    row.routineOffer?.let { RoutineOffer(row.title, true, it) }
}

// Keep the last row clear of the tools without changing the viewport when feedback appears.
internal val pageTail = 104.dp
internal val pagePadding = PaddingValues(start = gutter, end = gutter, top = 18.dp, bottom = pageTail)

// Draw a continuous card around separately composed lazy rows, including very long queues.
@Composable
internal fun Slice(first: Boolean, last: Boolean, content: @Composable ColumnScope.() -> Unit) {
    val radius = 13.dp
    val top = if (first) radius else 0.dp
    val bottom = if (last) radius else 0.dp
    val shape = RoundedCornerShape(top, top, bottom, bottom)
    val line = colors.line
    Column(Modifier.fillMaxWidth().clip(shape).background(colors.panel).drawBehind {
        val px = 1.dp.toPx()
        val r = radius.toPx()
        val h = size.height
        val w = size.width
        val start = if (first) r else 0f
        val end = if (last) h - r else h
        for (x in listOf(px / 2, w - px / 2)) drawLine(line, Offset(x, start), Offset(x, end), px)
        fun cap(y: Float, angle: Float) {
            val d = 2 * r - px
            val arc = androidx.compose.ui.geometry.Size(d, d)
            val style = androidx.compose.ui.graphics.drawscope.Stroke(px)
            drawArc(line, angle, 90f, false, Offset(px / 2, y), arc, style = style)
            drawArc(line, angle + (if (angle == 180f) 90f else -90f), 90f, false, Offset(w - 2 * r + px / 2, y), arc, style = style)
        }
        if (first) cap(px / 2, 180f)
        if (last) {
            cap(h - 2 * r + px / 2, 90f)
            drawLine(line, Offset(r, h - px / 2), Offset(w - r, h - px / 2), px)
        }
        drawLine(line, Offset(start, px / 2), Offset(w - start, px / 2), px)
    }.padding(horizontal = 1.dp), content = content)
}

private val DoNextData.countLabel get() = "${entries.size} of $limit" + if (over > 0) " · over limit" else ""

@Composable
private fun Capacity(data: DoNextData, gap: Int) {
    if (data.limit in 1..7 && data.over == 0) Line(gap = gap) {
        repeat(data.limit) { n ->
            val shape = RoundedCornerShape(5.dp)
            Spacer(Modifier.size(15.dp, 7.dp).border(1.dp, colors.acc, shape)
                .background(if (n < data.entries.size) colors.acc else Color.Transparent, shape))
        }
    }
}

@Composable
private fun Today(data: DoNextData, ordering: Boolean, toggle: (() -> Unit)?) {
    Wrap(Modifier.fillMaxWidth().background(colors.tint).padding(horizontal = 16.dp, vertical = if (toggle == null) 14.dp else 5.dp), 10) {
        Words("Today", 20, colors.acc, 660)
        Capacity(data, 4)
        Words(data.countLabel, 14, colors.acc, 600)
        if (toggle != null) {
            Spacer(Modifier.weight(1f))
            Link(if (ordering) "Done" else "Reorder", click = toggle)
        }
    }
    Rule()
}

internal const val SECTION_LIMIT = 5

@Composable
internal fun SectionToggle(total: Int, expanded: Boolean, toggle: () -> Unit) {
    Link(if (expanded) "Show recent" else "Show all $total", if (expanded) Mark.Up else Mark.Down,
        Modifier.padding(horizontal = 12.dp).heightIn(min = 48.dp), click = toggle)
}

internal enum class TaskAction { Finish, Remove, Add, Now, Window, Someday, Archive }

@Composable
private fun WorkList(
    state: View<*>, scroll: LazyListState, retry: () -> Unit,
    overlay: @Composable () -> Unit = {}, rows: LazyListScope.() -> Unit,
) {
    Page(state, retry) {
        LazyColumn(state = scroll, contentPadding = pagePadding, content = rows)
        overlay()
    }
}

@Composable
internal fun DoNextScreen(
    state: View<DoNextData>, scroll: LazyListState, retry: () -> Unit, act: (Row, TaskAction) -> Unit,
    open: ((Row) -> Unit)? = null, carry: (() -> Unit)? = null,
    shift: ((String, Int) -> Unit)? = null,
    sections: MutableState<Set<String>> = remember(scroll) { mutableStateOf(setOf()) },
    offer: (@Composable () -> Unit)? = null,
) {
    val data = (state as? View.Ready)?.data
    val canOrder = shift != null && (data?.entries?.size ?: 0) > 1
    var ordering by remember(canOrder) { mutableStateOf(false) }
    BackHandler(ordering) { ordering = false }
    var expanded by sections
    // Something added past the fold opens the rest, so it is in sight.
    val known = remember { arrayOfNulls<Set<String>>(1) }
    if (data != null) {
        val ids = data.entries.map { it.id }
        val before = known[0]
        if (before != null && "Today" !in expanded && ids.drop(SECTION_LIMIT).any { it !in before }) expanded = expanded + "Today"
        SideEffect { known[0] = ids.toSet() }
    }
    fun toggle(name: String, start: Int) {
        val fold = name in expanded
        expanded = if (fold) expanded - name else expanded + name
        if (fold && scroll.firstVisibleItemIndex > start) scroll.requestScrollToItem(start)
    }
    WorkList(state, scroll, retry, overlay = {
        // The first lazy item holds the entire Today card. Drawing over the list
        // leaves the scroll offset and viewport unchanged as the card goes by.
        val pastToday by remember(scroll) { derivedStateOf { scroll.firstVisibleItemIndex > 0 } }
        if (pastToday && data != null) {
            Line(Modifier.fillMaxWidth().background(colors.tint).pointerInput(Unit) {
                // A tap here must never reach a partly hidden candidate.
                awaitPointerEventScope { while (true) awaitPointerEvent().changes.forEach { it.consume() } }
            }.padding(horizontal = 16.dp, vertical = 8.dp)) {
                Glyph(Mark.Next, colors.acc, 17)
                Words("Today · ${data.countLabel}", 14, colors.acc, 650, Modifier.weight(1f).semantics { liveRegion = LiveRegionMode.Polite })
                Capacity(data, 8)
            }
        }
    }) {
        item("head") {
            Line(Modifier.fillMaxWidth()) {
                Title("Do next")
                Spacer(Modifier.weight(1f))
                if (data != null) { Glyph(Mark.Date); Words(data.today, 14, colors.mute) }
            }
            Space(16)
            Loaded(state, retry) {
                Panel {
                    Today(it, ordering, if (canOrder) ({ ordering = !ordering }) else null)
                    if (it.entries.isEmpty()) {
                        val candidates = it.slipped.isNotEmpty() || it.open.isNotEmpty() || it.returning.isNotEmpty()
                        Empty(if (candidates) "Nothing picked yet. Choose from the candidates below."
                            else "Nothing picked yet. Open a task in Areas and tap “+\u00a0Do\u00a0next”.")
                    }
                    val all = "Today" in expanded
                    val visible = if (all) it.entries else it.entries.take(SECTION_LIMIT)
                    visible.forEachIndexed { i, row ->
                        if (i > 0) Rule()
                        if (ordering && shift != null) OrderLine(row.id, row.title, i, it.entries.size, { id, by ->
                            // A step past the fold opens the rest, so the row moved stays in sight. So does the step
                            // before it: a second quick tap comes before the first is drawn.
                            if (by > 0 && it.entries.size > SECTION_LIMIT && i >= SECTION_LIMIT - 2) expanded = expanded + "Today"
                            shift(id, by)
                        }, row)
                        else TaskRow(row, today = true, open = open?.let { { it(row) } },
                            finish = { act(row, TaskAction.Finish) }, remove = { act(row, TaskAction.Remove) })
                    }
                    if (it.entries.size > SECTION_LIMIT) {
                        Rule()
                        SectionToggle(it.entries.size, all) {
                            if (all && scroll.firstVisibleItemScrollOffset > 0) scroll.requestScrollToItem(0)
                            toggle("Today", 0)
                        }
                    }
                }
            }
        }
        if (data == null) return@WorkList
        var heading = 1
        fun group(name: String, icon: Mark, rows: List<Row>, warning: Boolean = false, count: Boolean = true) {
            val slipped = icon == Mark.Slip
            item(name) {
                Section(name, icon, if (count) rows.size else null, warning) {
                    if (slipped && carry == null) Space(44)
                    if (slipped && carry != null) Link("Carry all to…", click = carry)
                }
                if (rows.isEmpty()) Panel { Empty(if (slipped) "Nothing slipped." else "None.") }
            }
            val start = heading
            val more = rows.size > SECTION_LIMIT
            val all = name in expanded
            val visible = if (all) rows else rows.take(SECTION_LIMIT)
            itemsIndexed(visible, key = { _, row -> "$name/${row.id}" }) { i, row ->
                Slice(i == 0, !more && i == visible.lastIndex) {
                    TaskRow(row, open = open?.let { { it(row) } }, finish = { act(row, TaskAction.Finish) },
                        plus = if (!warning && row.doable && !row.done && !row.onNext && row.routine == null && row.waiting == null)
                            ({ act(row, TaskAction.Add) }) else null,
                        actions = if (!slipped) null else ({
                            data.slips[row.id]?.takeIf { it >= data.slipsBeforeAsking }?.let { count ->
                                Words("Slipped $count times. Still worth doing?", 15, colors.warn, 600)
                                Space(6)
                            }
                            Line {
                                Button("New window", Modifier.weight(1f)) { act(row, TaskAction.Window) }
                                Button("Do now", Modifier.weight(1f), accent = true) { act(row, TaskAction.Now) }
                            }
                            Space(8)
                            Line {
                                Button("Archive", Modifier.weight(1f)) { act(row, TaskAction.Archive) }
                                Button("Someday", Modifier.weight(1f)) { act(row, TaskAction.Someday) }
                            }
                        }))
                }
            }
            if (more) item("$name/toggle/${visible.size}") {
                Slice(false, true) { SectionToggle(rows.size, all) { toggle(name, start) } }
            }
            heading += 1 + visible.size + if (more) 1 else 0
        }
        if (data.overdue.isNotEmpty()) group("Overdue", Mark.Deadline, data.overdue, true, false)
        group("Slipped", Mark.Slip, data.slipped, true)
        group("Window open now", Mark.Open, data.open)
        if (data.routines.isNotEmpty()) group("Routines", Mark.Routine, data.routines)
        group("Keeps coming back", Mark.Repeat, data.returning, count = false)
        // Routine suggestions are a separate, later read. They mustn't move the candidates.
        if (offer != null) item("offer") { offer() }
    }
}

@Composable
internal fun InboxScreen(
    state: View<List<InboxEntry>>, scroll: LazyListState, retry: () -> Unit,
    place: (InboxEntry) -> Unit, trash: (InboxEntry) -> Unit, inspect: ((InboxEntry) -> Unit)? = null,
) {
    val entries = (state as? View.Ready)?.data.orEmpty()
    WorkList(state, scroll, retry) {
        item {
            Title("Inbox")
            Space(6)
            Words("Place each thought or move it to Trash.", color = colors.mute)
            Space(10)
            Loaded(state, retry) {
                Slice(true, it.isEmpty()) {
                    Line(Modifier.heightIn(min = 41.dp).padding(horizontal = 12.dp)) {
                        Title("Unsorted", 17, Modifier.weight(1f)); Words("${it.size}", 13, colors.mute, 500)
                    }
                    if (it.isEmpty()) { Rule(); Empty("Inbox zero.") }
                }
            }
        }
        itemsIndexed(entries, key = { _, entry -> entry.id }) { i, entry ->
            Slice(false, i == entries.lastIndex) {
                Column(Modifier.fillMaxWidth().then(if (inspect != null) Modifier.clickable { inspect(entry) } else Modifier)
                    .padding(horizontal = 16.dp, vertical = 14.dp)) {
                    Line(gap = 5) {
                        if (entry.private) Glyph(Mark.Lock, label = "Private", size = 16)
                        Words(if (entry.erased) "Scrubbed" else entry.text, weight = 500)
                    }
                    ThoughtNote(entry.note)
                    if (!entry.erased && entry.closest != null) {
                        Space(3)
                        Words("Closest · ${entry.closest}", 13, colors.mute)
                    }
                    Space(10)
                    Line(Modifier.fillMaxWidth(), 10) {
                        Words(entry.captured, 12, colors.mute, modifier = Modifier.weight(1f))
                        Button("Move to Trash", Modifier.heightIn(min = 48.dp), danger = true) { trash(entry) }
                        if (!entry.erased) Button("Place…", Modifier.heightIn(min = 48.dp), filled = true) { place(entry) }
                    }
                }
            }
        }
    }
}

@Composable
internal fun RoutineOffer(title: String, answer: (Boolean) -> Unit) = RoutineOffer(title, false, answer)

@Composable
private fun RoutineOffer(title: String, inline: Boolean, answer: (Boolean) -> Unit) {
    if (!inline) Space(12)
    Column(Modifier.fillMaxWidth().background(colors.tint, if (inline) androidx.compose.ui.graphics.RectangleShape else card).padding(14.dp)) {
        Title("Done three times", 15)
        Words("Make “$title” a routine?")
        Space(10)
        ActionRow {
            Button("Keep as task") { answer(false) }
            Button("Make routine", filled = !inline) { answer(true) }
        }
    }
}
