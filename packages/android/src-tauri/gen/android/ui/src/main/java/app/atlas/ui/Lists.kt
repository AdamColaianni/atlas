package app.atlas.ui

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.*
import androidx.compose.ui.unit.dp

data class ListGroup(val title: String, val rows: List<Row>, val empty: String)
data class ListState(
    val id: String, val title: String, val groups: List<ListGroup>, val location: String? = null,
    val manual: Boolean = false, val archived: Boolean = false, val period: Boolean = false,
    val settings: Boolean = false, val selection: Set<String>? = null,
    val periodSummary: String? = null,
)
data class ListsState(val lists: List<EntryLine>, val periods: List<ListState> = emptyList()) {
    constructor(lists: List<EntryLine>, current: ListState?) : this(lists, listOfNotNull(current))
}
enum class ListAction { People, New, Settings, Edit, Add, Archive, Restore }
data class ListActions(
    val act: (ListAction) -> Unit, val view: (String) -> Unit, val open: (String) -> Unit, val finish: (Row) -> Unit,
    val remove: (String) -> Unit, val shift: (String, Int) -> Unit, val selection: SelectionActions,
    val periodSelection: ((String) -> SelectionActions)? = null,
)

@Composable
internal fun ListsScreen(state: ListsState, actions: ListActions) {
    LazyColumn(contentPadding = pagePadding) {
        item {
            Line {
                Title("Lists", modifier = Modifier.weight(1f))
                Link("People", Mark.Person) { actions.act(ListAction.People) }
                Button("New list", icon = Mark.Plus, compact = true) { actions.act(ListAction.New) }
            }
            Space(6)
            Words("Checking off a task here marks it done everywhere.", color = colors.mute)
            Space(16)
            if (state.lists.isEmpty() && state.periods.isEmpty()) Panel { Empty("No lists yet.") }
        }
        itemsIndexed(state.lists, key = { _, line -> "list-${line.id}" }) { i, line ->
            Slice(i == 0, i == state.lists.lastIndex) { Entry(line, actions.view) }
        }
        state.periods.forEach { period ->
            val selection = actions.periodSelection?.invoke(period.id) ?: actions.selection
            listContent(period, actions.copy(selection = selection), overview = true)
        }
    }
}

@Composable
internal fun ListPage(state: ListState, actions: ListActions, back: () -> Unit) {
    LazyColumn(contentPadding = pagePadding) {
        item {
            Line {
                Link(if (state.period) "Timeline" else "Lists", size = 13, click = back)
                state.location?.let { Words("›  $it", 13, colors.mute) }
            }
        }
        listContent(state, actions)
    }
}

private fun LazyListScope.listContent(state: ListState, actions: ListActions, overview: Boolean = false) {
    item {
        Space(12)
        if (overview) {
            Line {
                Wrap(Modifier.weight(1f)) { Title(state.title, 19); Pill("period list") }
                if (state.selection == null) Link("Select") { actions.selection.select(true) }
            }
        } else if (state.period) {
            Line {
                Title(state.title, modifier = Modifier.weight(1f))
                if (state.selection == null && !state.archived) Link("Select") { actions.selection.select(true) }
            }
            state.periodSummary?.let { Space(10); Words(it, color = colors.mute) }
        } else Wrap {
            Title(state.title, 23)
            if (state.archived) Link("Restore") { actions.act(ListAction.Restore) }
            else if (state.selection == null) {
                if (state.location != "People") Link("List settings", Mark.Settings, selected = state.settings) { actions.act(ListAction.Settings) }
                if (!state.settings) Link("Select") { actions.selection.select(true) }
            }
        }
        if (state.settings) {
            Space(12)
            Panel {
                Wrap(Modifier.padding(10.dp)) {
                    Button("Archive list", compact = true) { actions.act(ListAction.Archive) }
                    Button("Rename or pin…", compact = true) { actions.act(ListAction.Edit) }
                    if (state.manual) Button("Add entries…", compact = true) { actions.act(ListAction.Add) }
                }
                if (state.manual) {
                    val entries = state.groups.flatMap { it.rows }
                    entries.forEachIndexed { i, row ->
                        Rule()
                        Line(Modifier.padding(horizontal = 10.dp, vertical = 6.dp), 2) {
                            Column(Modifier.weight(1f)) {
                                Line(gap = 5) { PrivacyMark(row.locked != null); Words(row.title, weight = 500) }
                                Words(row.home, 13, colors.mute)
                                EntryDetails(row)
                            }
                            Link("Remove", size = 13) { actions.remove(row.id) }
                            if (i > 0) TapIcon(Mark.Up, "Move ${row.title} up") { actions.shift(row.id, -1) }
                            if (i < entries.lastIndex) TapIcon(Mark.Down, "Move ${row.title} down") { actions.shift(row.id, 1) }
                        }
                    }
                }
            }
        }
    }
    if (state.selection != null) stickyHeader { SelectionBar(state.selection, actions.selection) }
    if (!state.settings) state.groups.forEach { group ->
        item {
            Space(16)
            Slice(true, group.rows.isEmpty()) {
                Line(Modifier.padding(12.dp)) {
                    Title(group.title, 17, Modifier.weight(1f))
                    Words("${group.rows.size}", 13, colors.mute)
                }
                if (group.rows.isEmpty()) { Rule(); Empty(group.empty) }
            }
        }
        itemsIndexed(group.rows, key = { _, row -> "${state.id}-${group.title}-${row.id}" }) { i, row ->
            Slice(false, i == group.rows.lastIndex) {
                if (state.selection != null) PickLine(row, row.id in state.selection, actions.selection.pick)
                else TaskRow(row, typeLabel = true, open = { actions.open(row.id) }, finish = { actions.finish(row) })
            }
        }
    }
}

data class ListEditorState(
    val name: String, val locations: List<Choice>, val locationId: String?, val options: Map<String, List<EntryLine>>,
    val mode: String = "By hand", val picked: Set<String> = emptySet(), val fromSelection: Boolean = false,
    val editing: Boolean = false, val problem: String? = null, val review: DraftReview? = null, val onDraft: (ListDraft) -> Unit = {},
)
data class ListDraft(val name: String, val locationId: String?, val mode: String, val picked: Set<String>)

@Composable
internal fun ListEditor(state: ListEditorState, close: () -> Unit, save: (ListDraft) -> Unit, cancel: () -> Unit = close) {
    var draft by remember { mutableStateOf(ListDraft(state.name, state.locationId, state.mode, state.picked)) }
    fun update(value: ListDraft) { draft = value; state.onDraft(value) }
    val (name, location, mode, picks) = draft
    var filter by remember { mutableStateOf("") }
    var pinning by remember { mutableStateOf(false) }
    val byHand = !state.editing && !state.fromSelection && mode == "By hand"
    if (pinning) Sheet({ pinning = false }, top = 52.dp) {
        SheetTitle("Location") { pinning = false }
        ChoiceLine("Global", selected = location == null) { update(draft.copy(locationId = null)); pinning = false }
        state.locations.forEach { area ->
            ChoiceLine(area.title, selected = location == area.id, private = area.private) { update(draft.copy(locationId = area.id)); pinning = false }
        }
    } else Sheet(close, top = 52.dp, problem = state.problem, choices = if (!byHand) null else ({
        PickOptions(state.options[mode].orEmpty(), filter, picks) { update(draft.copy(picked = it)) }
    }), footer = {
        if (byHand) PickActions(picks.size, "Create list", cancel, name.isNotBlank(), state.review != null) { save(draft) }
        else FormActions(if (state.editing) "Save changes" else "Create list", cancel,
            state.review?.ready != false && name.isNotBlank() && (state.editing || mode == "By hand" || picks.isNotEmpty()),
            restored = state.review != null) { save(draft) }
    }) {
        Title(if (state.editing) "Rename or pin list" else "New list", 21)
        DraftChoices(state.review, label = { if (it == LIST_PLACE) "Location" else it }, display = { field, text ->
            if (field != LIST_PLACE) text else if (text.isEmpty()) "Global" else state.locations.find { it.id == text }?.title ?: "Unavailable area"
        }) { field, saved ->
            update(if (field == LIST_PLACE) draft.copy(locationId = saved.ifEmpty { null }) else draft.copy(name = saved))
        }
        Space(16)
        Input("Name", name, { update(draft.copy(name = it)) })
        Space(12)
        SelectField("Location", state.locations.find { it.id == location }?.title ?: "Global") { pinning = true }
        if (state.fromSelection) {
            Space(12)
            Words(if (picks.size == 1) "1 selected item" else "${picks.size} selected items", color = colors.mute)
        } else if (!state.editing) {
            Space(14)
            Title("Choose entries", 15)
            Space(10)
            Wrap {
                state.options.keys.forEach { key ->
                    Button(key, filled = mode == key, compact = true) {
                        if (mode != key) { update(draft.copy(mode = key, picked = emptySet())); filter = "" }
                    }
                }
            }
            Space(10)
            if (mode == "By hand" || mode == "Person") Input("Filter", filter, { filter = it }, hint = "Filter by name or address", showLabel = false)
            if (byHand) return@Sheet
            Options(state.options[mode].orEmpty(), filter, picks, false) { update(draft.copy(picked = it)) }
        }
    }
}

@Composable
internal fun PickActions(count: Int, label: String, cancel: () -> Unit, enabled: Boolean, restored: Boolean = false, submit: () -> Unit) {
    Rule()
    Line(Modifier.fillMaxWidth().padding(horizontal = gutter, vertical = 10.dp)) {
        Words("$count selected", 14, colors.acc, 600, Modifier.weight(1f).semantics { liveRegion = LiveRegionMode.Polite })
        Button(if (restored) "Discard" else "Cancel", Modifier.heightIn(min = 48.dp), click = cancel)
        Button(label, filled = true, enabled = enabled, click = submit)
    }
}

@Composable
internal fun PickOptions(entries: List<EntryLine>, filter: String, selected: Set<String>, choose: (Set<String>) -> Unit) {
    Options(entries, filter, selected, true, Modifier.fillMaxSize(), choose)
}

@Composable
internal fun Options(
    entries: List<EntryLine>, filter: String, selected: Set<String>, multi: Boolean,
    modifier: Modifier = Modifier.height((entries.size.coerceAtLeast(1) * 74).coerceAtMost(260).dp),
    choose: (Set<String>) -> Unit,
) {
    val visible = entries.filter { it.title.contains(filter, true) || it.meta.contains(filter, true) }
    // Filtering changes the rows inside this viewport, never the action below it.
    LazyColumn(modifier.fillMaxWidth().keepFieldFocus()) {
        if (visible.isEmpty()) item { Empty("No matches.") }
        items(visible, key = { it.id }) { line ->
            val checked = line.id in selected
            Line(Modifier.fillMaxWidth().heightIn(min = 52.dp).clip(control).background(if (checked) colors.tint else Color.Transparent)
                .semantics { this.selected = checked }.clickable(role = if (multi) Role.Checkbox else Role.RadioButton) {
                    choose(if (!multi) setOf(line.id) else if (checked) selected - line.id else selected + line.id)
                }.padding(10.dp)) {
                Box(Modifier.size(19.dp).border(1.dp, if (checked) colors.acc else colors.edge,
                    RoundedCornerShape(if (multi) 4.dp else 10.dp))) {
                    if (checked) Glyph(Mark.Check, colors.acc)
                }
                PrivacyMark(line.private)
                Column {
                    Words(line.title, weight = 500)
                    ThoughtNote(line.note)
                    line.yearlyLabel?.let { YearlyMark(it) }
                    if (line.meta.isNotBlank()) Words(line.meta, 13, colors.mute)
                    if (line.exposes) Words("Agents will be able to read this.", 14, colors.warn, 600)
                }
            }
        }
    }
}
