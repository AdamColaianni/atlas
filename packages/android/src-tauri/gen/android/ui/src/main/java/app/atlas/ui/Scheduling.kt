package app.atlas.ui

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import java.time.LocalDate
import java.time.YearMonth
import java.time.format.DateTimeFormatter
import java.time.temporal.TemporalAdjusters
import java.util.Locale

data class RelativeDraft(val days: String = "", val anchorId: String? = null)

data class ScheduleState(
    val choices: List<WindowChoice>, val today: LocalDate, val selected: WindowChoice? = null,
    val day: LocalDate? = null, val deadline: LocalDate? = null, val warning: String? = null,
    val anchors: List<EntryLine>? = null, val relativeDraft: RelativeDraft? = null,
    val onRelativeDraft: (RelativeDraft?) -> Unit = {},
    val outsideProject: String? = null, val review: DraftReview? = null,
)

sealed interface ScheduleChange {
    data class Window(val choice: WindowChoice?) : ScheduleChange
    data class Day(val date: LocalDate?) : ScheduleChange
    data class Deadline(val date: LocalDate?) : ScheduleChange
    data object NewPeriod : ScheduleChange
}

/** Fit as many whole chips as possible, then share the spare width within each line. */
@Composable
internal fun Chips(content: @Composable () -> Unit) {
    Layout(content, Modifier.fillMaxWidth()) { items, bounds ->
        val gap = 6.dp.roundToPx()
        val positions = mutableListOf<Triple<androidx.compose.ui.layout.Placeable, Int, Int>>()
        val width = bounds.maxWidth
        val widths = items.map { it.maxIntrinsicWidth(Constraints.Infinity).coerceIn(target.roundToPx(), width) }
        var y = 0
        var start = 0
        while (start < items.size) {
            var end = start + 1
            var total = widths[start]
            while (end < items.size && total + gap + widths[end] <= width) total += gap + widths[end++]
            var x = 0
            var height = 0
            for (index in start until end) {
                val w = if (index == end - 1) width - x else widths[index] + (width - total) / (end - start)
                val child = items[index].measure(Constraints.fixedWidth(w))
                positions.add(Triple(child, x, y))
                x += w + gap
                height = maxOf(height, child.height)
            }
            start = end
            y += height + if (start < items.size) gap else 0
        }
        layout(width, y) { positions.forEach { (child, x, top) -> child.placeRelative(x, top) } }
    }
}

@Composable
internal fun Schedule(state: ScheduleState, showDeadline: Boolean = true, minSize: Dp = target, change: (ScheduleChange) -> Unit) {
    var relative by remember { mutableStateOf(false) }
    var later by remember { mutableStateOf(false) }
    val selectedLater = state.selected?.takeIf { (it.kind == "week" || it.kind == "month") && it !in state.choices }
    val touch = Modifier.sizeIn(minWidth = minSize, minHeight = minSize)
    val selectedRelative = state.selected?.takeIf { it.kind == "relative" }
    Line(Modifier.fillMaxWidth(), 12) {
        Title("When will you get to it?", 15, Modifier.weight(1f))
        Link("New period", Mark.Plus, touch) { change(ScheduleChange.NewPeriod) }
    }
    Space(10)
    Chips {
        state.choices.forEach { option ->
            val selected = option == state.selected
            Button(option.label, touch.semantics { this.selected = selected }, filled = selected, compact = true) {
                relative = false
                change(ScheduleChange.Window(option))
            }
        }
        Button(selectedLater?.label ?: "Later week or month…", touch.semantics { selected = selectedLater != null },
            filled = selectedLater != null, icon = if (selectedLater != null) Mark.Pen else null, compact = true) { later = true }
        if (state.anchors != null) {
            Button(selectedRelative?.label ?: "Before an item’s date…", touch.semantics { selected = selectedRelative != null },
                filled = selectedRelative != null, compact = true) { relative = !relative }
        }
        Button("Clear", touch, compact = true) { relative = false; change(ScheduleChange.Window(null)) }
    }
    if (later) LaterWindow(state, selectedLater, close = { later = false }) {
        later = false
        change(ScheduleChange.Window(it))
    }
    if (relative && state.anchors != null) {
        val initial = state.relativeDraft ?: RelativeDraft(selectedRelative?.days?.toString().orEmpty(), selectedRelative?.value)
        Space(10)
        val review = remember { state.review }
        val restored = remember { state.relativeDraft != null }
        RelativeWindow(state.anchors, initial, state.onRelativeDraft, review, restored, close = { relative = false }) {
            relative = false
            change(ScheduleChange.Window(it))
        }
    }
    state.outsideProject?.let { span ->
        Space(10)
        Column(Modifier.fillMaxWidth().background(colors.warnBg, control).padding(10.dp)
            .semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite }) {
            Words("Outside the project window", 14, colors.warn, 600)
            Words(span, 14, colors.warn)
        }
    }
    // The relative window can take a fourth row. Keep the two date fields
    // in reach without shrinking any of the controls.
    val compact = state.anchors != null
    Space(if (compact) 8 else 20)
    Rule()
    DateLine("Or a single date", state.day, state.today, compact, minSize) { relative = false; change(ScheduleChange.Day(it)) }
    if (showDeadline) {
        Rule()
        DateLine("Deadline", state.deadline, state.today, compact, minSize, deadline = true) { change(ScheduleChange.Deadline(it)) }
    }
    state.warning?.let { Problem(it) }
}

@Composable
private fun LaterWindow(state: ScheduleState, current: WindowChoice?, close: () -> Unit, choose: (WindowChoice) -> Unit) {
    // Follow the same week boundary and month horizon as windowsFor.
    val firstWeek = LocalDate.parse(state.choices.last { it.kind == "week" }.value).plusWeeks(1)
    val firstMonth = YearMonth.from(firstWeek)
    val lastQuickMonth = YearMonth.parse(state.choices.last { it.kind == "month" }.value)
    val format = remember(state.today) { Format("UTC", state.today.toString()) }
    var month by remember(firstMonth) {
        mutableStateOf(maxOf(firstMonth, current?.let { YearMonth.parse(it.value.take(7)) } ?: firstMonth))
    }
    val first = month.atDay(1).with(TemporalAdjusters.nextOrSame(firstWeek.dayOfWeek))
    val weeks = (0L..4L).map { first.plusWeeks(it) }.filter {
        it >= firstWeek && YearMonth.from(it) == month && it.plusDays(6).year <= 9999
    }
    Sheet(close, top = 160.dp) {
        SheetTitle("Later week or month", close)
        Line {
            if (month.year == firstMonth.year) Spacer(Modifier.size(target))
            else TapIcon(Mark.Left, "Previous year") {
                month = maxOf(firstMonth, month.minusYears(1))
            }
            Words(month.year.toString(), 17, weight = 650, center = true,
                modifier = Modifier.weight(1f).semantics { liveRegion = LiveRegionMode.Polite })
            if (month.year == 9999) Spacer(Modifier.size(target))
            else TapIcon(Mark.Right, "Next year") { month = month.plusYears(1) }
        }
        repeat(3) { row ->
            Space(6)
            Line(gap = 6) {
                repeat(4) { column ->
                    val option = month.withMonth(row * 4 + column + 1)
                    val label = format.month(option.atDay(1).toString())
                    val outline = if (option == month) Modifier.border(2.dp, colors.acc, control) else Modifier
                    Button(label.take(3), Modifier.weight(1f).then(outline).semantics { contentDescription = label; selected = option == month },
                        accent = option == month, enabled = option >= firstMonth, compact = true) { month = option }
                }
            }
        }
        Space(14)
        Rule()
        Space(14)
        val label = format.month(month.atDay(1).toString())
        if (month > lastQuickMonth) {
            val choice = WindowChoice(label, "month", month.toString())
            Button("All of $label", Modifier.fillMaxWidth().semantics { selected = choice == current },
                filled = choice == current) { choose(choice) }
        } else Box(Modifier.fillMaxWidth().heightIn(min = target), contentAlignment = Alignment.Center) {
            Words("Weeks in $label", 15, weight = 600)
        }
        weeks.forEach { day ->
            Space(6)
            val start = day.toString()
            val choice = WindowChoice("Week of ${format.range(start, start)}", "week", start)
            Button(choice.label, Modifier.fillMaxWidth().semantics { selected = choice == current },
                filled = choice == current) { choose(choice) }
        }
    }
}

@Composable
private fun RelativeWindow(
    anchors: List<EntryLine>, initial: RelativeDraft, onDraft: (RelativeDraft?) -> Unit,
    review: DraftReview?, restored: Boolean, close: () -> Unit, apply: (WindowChoice) -> Unit,
) {
    var draft by remember { mutableStateOf(initial) }
    var filter by remember { mutableStateOf("") }
    fun update(value: RelativeDraft) { draft = value; onDraft(value) }
    val days = draft.days.toIntOrNull()?.takeIf { it in 1..3660 }
    val anchor = anchors.find { it.id == draft.anchorId }
    Sheet(close, top = 64.dp, choices = if (anchors.isEmpty()) null else ({
        Options(anchors, filter, setOfNotNull(draft.anchorId), false) { update(draft.copy(anchorId = it.single())) }
    }), footer = {
        FormActions("Set window", { onDraft(null); close() }, review?.ready != false && days != null && anchor != null, restored = restored) {
            if (days != null && anchor != null) {
                val unit = if (days == 1) "day" else "days"
                apply(WindowChoice("$days $unit before ${anchor.title}", "relative", anchor.id, days))
            }
        }
    }) {
        Title("Before an item’s date", 21)
        DraftChoices(review, label = { if (it == DAYS) "Days before" else "Item" }, display = { name, text ->
            if (name == DAYS || text.isEmpty()) text else anchors.find { it.id == text }?.title ?: "Unavailable date"
        }) { name, text ->
            update(if (name == DAYS) draft.copy(days = text) else draft.copy(anchorId = text.ifEmpty { null }))
        }
        Space(10)
        Words("The window moves with the item’s date or deadline.", 14, colors.mute)
        Space(10)
        if (anchors.isEmpty()) Empty("No dated items yet. Give another item a date or deadline first.")
        else {
            Line {
                Words("Days before", 14, weight = 600, modifier = Modifier.weight(1f))
                Input("Days before", draft.days, { update(draft.copy(days = it)) }, Modifier.width(96.dp),
                    keyboard = KeyboardType.Number, showLabel = false)
            }
            Words(if (draft.days.isNotEmpty() && days == null) "Enter 1 to 3,660 days." else "", 14, colors.warn)
            if (anchors.size > 5) Input("Filter items", filter, { filter = it }, hint = "Filter by name or date", showLabel = false)
        }
    }
}

@Composable
private fun DateLine(label: String, date: LocalDate?, today: LocalDate, compact: Boolean, minSize: Dp, deadline: Boolean = false, change: (LocalDate?) -> Unit) {
    Line(Modifier.padding(vertical = if (compact) 8.dp else 14.dp)) {
        Column(Modifier.weight(.42f)) {
            Line(gap = 4) {
                if (deadline) Glyph(Mark.Deadline, colors.acc, 16)
                Words(label, 14, colors.mute, 500)
            }
            if (deadline && date != null) Link("Clear", modifier = Modifier.sizeIn(minWidth = minSize, minHeight = minSize), size = 13) { change(null) }
        }
        Column(Modifier.weight(.58f)) { DateField(label, date, today, false, minHeight = minSize, change = change) }
    }
}

@Composable
internal fun DateField(
    label: String, date: LocalDate?, today: LocalDate, labelled: Boolean = true,
    placeholder: String = "mm/dd/yyyy", minHeight: Dp = target, latest: LocalDate = LocalDate.of(9999, 12, 31),
    change: (LocalDate) -> Unit,
) {
    var open by remember { mutableStateOf(false) }
    Column(Modifier.semantics { contentDescription = label }) {
        SelectField(if (labelled) label else "", date?.format(DateTimeFormatter.ofPattern("MM/dd/uuuu", Locale.US)) ?: placeholder,
            icon = Mark.Date, minHeight = minHeight) { open = true }
    }
    if (open) CalendarSheet(label, date, today, { open = false }, latest) {
        open = false
        change(it)
    }
}

@Composable
internal fun CalendarSheet(
    label: String, date: LocalDate?, today: LocalDate, close: () -> Unit,
    latest: LocalDate = LocalDate.of(9999, 12, 31), change: (LocalDate) -> Unit,
) {
    Sheet(close) {
        SheetTitle(label, close)
        val lastMonth = YearMonth.from(latest)
        var month by remember(lastMonth) { mutableStateOf(minOf(YearMonth.from(date ?: today), lastMonth)) }
        var years by remember { mutableStateOf(false) }
        Line {
            TapIcon(Mark.Left, "Previous month", enabled = month > YearMonth.of(0, 1)) {
                month = month.minusMonths(1)
                years = false
            }
            Row(Modifier.weight(1f), horizontalArrangement = Arrangement.Center, verticalAlignment = Alignment.CenterVertically) {
                Words(month.format(DateTimeFormatter.ofPattern("MMMM", Locale.US)), 17, weight = 650)
                Space(8)
                Link(month.year.toString().padStart(4, '0'), if (years) Mark.Up else Mark.Down,
                    selected = true, size = 16) { years = !years }
            }
            TapIcon(Mark.Right, "Next month", enabled = month < lastMonth) {
                month = month.plusMonths(1)
                years = false
            }
        }
        if (years) {
            Words("Choose a year", 13, colors.mute, 600, Modifier.padding(vertical = 8.dp))
            // Exactly the six week rows below, even in February. Only compose
            // visible years, up to the last selectable month.
            val rows = latest.year / 3 + 1
            val scroll = rememberLazyListState((month.year / 3 - 2).coerceIn(0, maxOf(0, rows - 6)))
            LazyColumn(Modifier.height(target * 6), state = scroll) {
                items(rows) { row ->
                    Line(Modifier.fillMaxWidth(), 4) {
                        repeat(3) { column ->
                            val year = row * 3 + column
                            val active = year == month.year
                            if (year > latest.year) Spacer(Modifier.weight(1f))
                            else Box(Modifier.weight(1f).height(target).clip(control)
                                .background(if (active) colors.acc else Color.Transparent)
                                .semantics { selected = active }.clickable(role = Role.Button) {
                                    month = minOf(month.withYear(year), lastMonth)
                                    years = false
                                }, contentAlignment = Alignment.Center) {
                                Words(year.toString().padStart(4, '0'), 15, if (active) colors.on else colors.ink, if (active) 650 else 500)
                            }
                        }
                    }
                }
            }
            return@Sheet
        }
        Row { "MTWTFSS".forEach { Words("$it", 13, colors.mute, 600, Modifier.weight(1f).padding(vertical = 8.dp), center = true) } }
        val offset = month.atDay(1).dayOfWeek.value - 1
        repeat(6) { week ->
            Row(Modifier.heightIn(min = target)) {
                repeat(7) { day ->
                    val n = week * 7 + day - offset + 1
                    Box(Modifier.weight(1f), contentAlignment = Alignment.Center) {
                        if (n in 1..month.lengthOfMonth()) {
                            val value = month.atDay(n)
                            val chosen = value == date
                            Box(Modifier.size(target).clip(CircleShape)
                                .background(if (chosen) colors.acc else if (value == today) colors.tint else Color.Transparent)
                                .semantics { selected = chosen; contentDescription = value.toString() }
                                .clickable(enabled = value <= latest) { change(value) }, contentAlignment = Alignment.Center) {
                                Words("$n", 15, when {
                                    value > latest -> colors.mute
                                    chosen -> colors.on
                                    value == today -> colors.acc
                                    else -> colors.ink
                                })
                            }
                        }
                    }
                }
            }
        }
    }
}

data class CarryState(val period: Choice, val count: Int, val choices: List<WindowChoice>, val problem: String? = null)

@Composable
internal fun CarrySheet(state: CarryState, close: () -> Unit, carry: (WindowChoice) -> Unit) {
    CarrySheet(listOf(state), close) { _, choice -> carry(choice) }
}

@Composable
internal fun CarrySheet(groups: List<CarryState>, close: () -> Unit, carry: (String, WindowChoice) -> Unit) {
    Sheet(close) {
        if (groups.size > 1) Title("Carry all to…", 21)
        groups.forEachIndexed { index, group ->
            if (index > 0) { Space(18); Rule() }
            if (groups.size > 1) Space(14)
            Title("Carry ${group.count} from ${group.period.title} to…", if (groups.size == 1) 21 else 15)
            Space(12)
            Chips {
                group.choices.forEach { option ->
                    Button(option.label, compact = true) { carry(group.period.id, option) }
                }
            }
            group.problem?.let { Space(8); Problem(it) }
        }
        Space(12)
        Button("Cancel", Modifier.align(Alignment.End), click = close)
    }
}

data class PeriodEditorState(
    val today: LocalDate, val name: String = "", val start: LocalDate? = null, val end: LocalDate? = null,
    val scheduled: Int? = null, val archived: Boolean = false, val forItem: String? = null,
    val problem: String? = null,
    val review: DraftReview? = null,
    val onDraft: (String, LocalDate?, LocalDate?) -> Unit = { _, _, _ -> },
)

@Composable
internal fun PeriodEditor(state: PeriodEditorState, close: () -> Unit, archive: () -> Unit, save: (String, LocalDate, LocalDate) -> Unit, cancel: () -> Unit = close) {
    var name by remember { mutableStateOf(state.name) }
    var start by remember { mutableStateOf(state.start) }
    var end by remember { mutableStateOf(state.end) }
    val editing = state.scheduled != null
    val valid = start != null && end != null && !end!!.isBefore(start)
    Sheet(close, problem = state.problem, top = 64.dp, footer = {
        FormActions(if (editing) "Save changes" else if (state.forItem != null) "Create and select" else "Create period",
            cancel, state.review?.ready != false && name.isNotBlank() && valid, restored = state.review != null) { save(name, start!!, end!!) }
    }) {
        Title(if (editing) "Edit period" else "New period", 21)
        DraftChoices(state.review, label = { when (it) {
            PERIOD_START -> "Start date"
            PERIOD_END -> "End date"
            else -> "Name"
        } }) { field, saved ->
            when (field) {
                PERIOD_START -> start = dayOrNull(saved)
                PERIOD_END -> end = dayOrNull(saved)
                else -> name = saved
            }
            state.onDraft(name, start, end)
        }
        Space(14)
        state.forItem?.let { Words("Schedule “$it” for this period.", color = colors.mute); Space(12) }
        Input("Name", name, { name = it; state.onDraft(name, start, end) })
        Space(12)
        Line {
            Column(Modifier.weight(1f)) { DateField("Start date", start, state.today) { start = it; state.onDraft(name, start, end) } }
            Column(Modifier.weight(1f)) { DateField("End date", end, state.today) { end = it; state.onDraft(name, start, end) } }
        }
        Space(12)
        if (editing) {
            val impact = when (state.scheduled) {
                0 -> "Nothing is scheduled for this period."
                1 -> "Changing the dates moves 1 scheduled entry."
                else -> "Changing the dates moves ${state.scheduled} scheduled entries."
            }
            Words(impact, 14, colors.mute, modifier = Modifier.fillMaxWidth().background(colors.soft, control).padding(10.dp))
        }
        if (editing && !state.archived) {
            Space(18); Rule(); Space(12)
            Link("Archive period", click = archive)
            Words("Removes it from window choices. Its list and timeline history stay.", 13, colors.mute)
        }
        if (start != null && end != null && !valid) Problem("End date must be on or after start date.")
    }
}

data class BulkScheduleState(val count: Int, val choices: List<WindowChoice>, val today: LocalDate, val problem: String? = null)

@Composable
internal fun BulkScheduleSheet(state: BulkScheduleState, close: () -> Unit, schedule: (WindowChoice) -> Unit) {
    var window by remember { mutableStateOf<WindowChoice?>(null) }
    var day by remember { mutableStateOf<LocalDate?>(null) }
    Sheet(close, top = 320.dp, problem = state.problem) {
        Title("Schedule ${state.count} " + if (state.count == 1) "item" else "items", 21)
        Space(14)
        Chips {
            state.choices.forEach { choice ->
                Button(choice.label, filled = window == choice, compact = true) { window = choice; day = null }
            }
        }
        Space(14)
        DateField("Or a single date", day, state.today) { day = it; window = null }
        Space(14)
        Line(Modifier.align(Alignment.End)) {
            Button("Cancel", click = close)
            Button("Schedule", filled = true, enabled = day != null || window != null) {
                val choice = day?.let { WindowChoice(it.toString(), "day", it.toString()) } ?: window
                if (choice != null) schedule(choice)
            }
        }
    }
}
