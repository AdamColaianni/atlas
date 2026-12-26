package app.atlas.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.semantics.*
import androidx.compose.ui.unit.dp

data class PeriodLine(val id: String, val title: String, val dates: String, val counts: String, val archived: Boolean = false)
data class FlagLine(
    val id: String, val date: String, val title: String, val deadline: Boolean, val private: Boolean = false,
    val yearly: Boolean = false, val itemType: String? = null, val task: Row? = null,
)
data class Month(
    val name: String, val work: List<Row>, val flags: List<FlagLine> = emptyList(),
    val periods: List<PeriodLine> = emptyList(),
) {
    // Keep the same row count for rendering and for "Where I left it".
    val deadlines = flags.filter { it.deadline }.associateBy { it.id }
    val marks = if (deadlines.isEmpty()) flags else {
        val scheduled = work.mapTo(hashSetOf()) { it.id }
        flags.filterNot { it.deadline && it.id in scheduled }
    }
    val size get() = periods.size + marks.size + work.size
}
data class AreaPlan(val area: EntryLine, val rows: List<Row>)
data class TimelineState(
    val today: String, val overdue: List<Row>, val slipped: List<Row>, val months: List<Month>,
    val finished: List<Row>, val historyLabel: String, val full: Boolean = false, val historyOpen: Boolean = false,
    val past: List<Month> = emptyList(), val earlier: String? = null,
    val areas: List<AreaPlan> = emptyList(), val areaRange: String = "", val unscheduled: String = "",
)
data class PeriodsState(val groups: Map<String, List<PeriodLine>>)

@Composable
internal fun TimelineScreen(
    state: TimelineState, full: (Boolean) -> Unit, manage: () -> Unit, period: (String) -> Unit,
    open: (String) -> Unit, finish: (Row) -> Unit,
    scroll: LazyListState = rememberLazyListState(),
    showing: MutableState<Boolean> = remember { mutableStateOf(state.historyOpen) },
    byArea: Boolean = false, chooseArea: (Boolean) -> Unit = {}, areaScroll: LazyListState = rememberLazyListState(),
    earlier: () -> Unit = {}, today: () -> Unit = {}, pan: (Int) -> Unit = {},
) {
    BackHandler(state.full) { full(false) }
    var history by showing
    Column(Modifier.fillMaxSize().padding(horizontal = gutter)) {
        @Composable fun heading() {
            Line(Modifier.fillMaxWidth().padding(top = if (state.full) 2.dp else 14.dp)) {
                Title("Timeline", modifier = Modifier.weight(1f))
                Link(if (state.full) "Exit full screen" else "Full screen", if (state.full) Mark.Shrink else Mark.Expand) { full(!state.full) }
            }
        }
        if (state.full) heading()
        var expanded by androidx.compose.runtime.saveable.rememberSaveable { mutableStateOf<String?>(null) }
        LazyColumn(Modifier.weight(1f), state = if (byArea) areaScroll else scroll, contentPadding = PaddingValues(bottom = pageTail)) {
            item("tools") {
                if (!state.full) heading()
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
                state.areas.forEach { (area, rows) ->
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
                    if (shown) itemsIndexed(rows, key = { _, row -> "area-row-${row.id}" }) { i, row ->
                        Slice(false, i == rows.lastIndex) {
                            TaskRow(row, checkSize = 48.dp, open = { open(row.id) }, finish = { finish(row) })
                        }
                    }
                }
                return@LazyColumn
            }
            fun section(month: Month, warning: Boolean = false, prefix: String = "") {
                val parts = month.size
                if (parts == 0) return
                stickyHeader(key = "heading-$prefix${month.name}") {
                    val dot = if (warning) colors.warn else colors.acc
                    val edge = colors.edge
                    Words(month.name, 19, if (warning) colors.warn else colors.ink, 660,
                        Modifier.fillMaxWidth().semantics { this.heading() }.background(colors.bg).drawBehind {
                            val x = 3.dp.toPx()
                            drawLine(edge, Offset(x, 0f), Offset(x, size.height), 1.dp.toPx())
                            drawCircle(dot, 5.5.dp.toPx(), Offset(x, size.height / 2))
                        }.padding(start = 17.dp, top = 14.dp, bottom = 14.dp))
                }
                items(parts, key = { "$prefix${month.name}-$it" }) { i ->
                    val edge = colors.edge
                    Column(Modifier.drawBehind {
                        val x = 3.dp.toPx()
                        drawLine(edge, Offset(x, 0f), Offset(x, size.height), 1.dp.toPx())
                    }.padding(start = 17.dp, bottom = if (i == parts - 1) 12.dp else 0.dp)) {
                        Slice(i == 0, i == parts - 1) {
                            val flagIndex = i - month.periods.size
                            when {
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
                                        TaskRow(row, dueDate = flag.date.substringAfter(", ").substringBefore(","), checkSize = 48.dp,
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
                                    val row = month.work[flagIndex - month.marks.size]
                                    val due = month.deadlines[row.id]?.date?.substringAfter(", ")?.substringBefore(",")
                                    TaskRow(row, dueDate = due, checkSize = if (prefix.isEmpty()) target else 48.dp, open = { open(row.id) }, finish = { finish(row) })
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
            if (history) itemsIndexed(state.finished, key = { _, row -> "finished-${row.id}" }) { i, row ->
                Slice(i == 0, i == state.finished.lastIndex) {
                    TaskRow(row, open = { open(row.id) }, finish = { finish(row) })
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
