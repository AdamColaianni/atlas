package app.atlas.ui

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp

data class EntryLine(val id: String, val title: String, val meta: String, val date: String? = null, val archived: Boolean = false, val private: Boolean = false)
data class SearchState(val query: String, val results: List<EntryLine>)
data class TypesState(val counts: Map<String, Int>, val type: String, val rows: List<Row>)
data class ChangesState(
    val range: String, val current: Boolean, val added: List<EntryLine>, val finished: List<EntryLine>,
    val slipped: List<EntryLine>, val batches: List<HistoryLine>, val rejected: List<String> = emptyList(),
)
data class TrashState(val entries: List<EntryLine>, val confirming: Boolean = false, val problem: String? = null)
data class DeviceLine(val name: String, val kind: String, val seen: String, val here: Boolean = false, val revoked: Boolean = false)
data class SettingsState(
    val limit: Int, val aroundToday: Boolean, val zone: String, val zones: List<String>,
    val devices: List<DeviceLine>, val problem: String? = null, val limitProblem: String? = null,
    val limitDraft: String? = null, val onLimitDraft: (String?) -> Unit = {},
)

@Composable
internal fun Entry(line: EntryLine, open: (String) -> Unit) {
    Line(Modifier.fillMaxWidth().heightIn(min = 60.dp).clickable { open(line.id) }.padding(12.dp)) {
        PrivacyMark(line.private)
        Column(Modifier.weight(1f)) {
            Words(line.title)
            Space(3)
            Words(line.meta + if (line.archived) " · Archived" else "", 13, colors.mute)
        }
        line.date?.let { Words(it, 13, colors.mute) }
        Glyph(Mark.Right, size = 16)
    }
}

@Composable
internal fun SearchScreen(state: SearchState, open: (String) -> Unit) {
    LazyColumn(contentPadding = pagePadding) {
        item {
            Title(if (state.query.isBlank()) "Search Atlas" else "Search · ${state.query}")
            Space(16)
            if (state.query.isBlank()) Panel { Empty("Search areas, topics, items, notes and thoughts.") }
            else if (state.results.isEmpty()) Panel { Empty("No results.") }
            else Slice(true, false) {
                Words("${state.results.size} " + if (state.results.size == 1) "result" else "results", 17, weight = 650, modifier = Modifier.padding(12.dp))
            }
        }
        itemsIndexed(state.results) { index, entry ->
            Slice(false, index == state.results.lastIndex) { Entry(entry, open) }
        }
    }
}

@Composable
internal fun TypesScreen(state: TypesState, choose: (String) -> Unit, open: (String) -> Unit, finish: (Row) -> Unit) {
    LazyColumn(contentPadding = pagePadding) {
        item {
            Title("By type"); Space(6)
            Words("Find items of the same type across all areas.", color = colors.mute)
            Space(18)
            Wrap {
                state.counts.forEach { (type, count) ->
                    Button("${type.replace('_', ' ')} $count", filled = type == state.type, compact = true, accent = true) { choose(type) }
                }
            }
            Space(16)
            if (state.rows.isEmpty()) Panel { Empty("No items of this type.") }
        }
        itemsIndexed(state.rows, key = { _, row -> row.id }) { i, row ->
            Slice(i == 0, i == state.rows.lastIndex) {
                if (state.type == "project") {
                    TaskRow(row.copy(kind = "project", doable = false), open = { open(row.id) })
                } else TaskRow(row, typeLabel = true, open = { open(row.id) }, finish = { finish(row) })
            }
        }
    }
}

@Composable
internal fun ChangesScreen(
    state: ChangesState, previous: () -> Unit, next: () -> Unit, thisWeek: () -> Unit,
    open: (String) -> Unit, undo: (String) -> Unit,
) {
    var expanded by remember(state.range) { mutableStateOf(setOf<String>()) }
    val scroll = rememberLazyListState()
    LazyColumn(state = scroll, contentPadding = pagePadding) {
        item {
            Title("What changed")
            Space(10)
            Line(Modifier.fillMaxWidth().background(colors.panel, control).border(1.dp, colors.edge, control).padding(4.dp)) {
                TapIcon(Mark.Left, "Previous week", click = previous)
                Words(state.range, 14, weight = 500, modifier = Modifier.weight(1f), center = true)
                if (!state.current) TapIcon(Mark.Right, "Next week", click = next) else Space(44)
            }
            if (!state.current) { Space(8); Button("This week", click = thisWeek) }
        }
        var heading = 1
        fun <T> group(label: String, icon: Mark, lines: List<T>, id: (T) -> String, content: @Composable (T) -> Unit) {
            val start = heading
            val more = lines.size > 3
            val all = label in expanded
            val visible = if (all) lines else lines.take(3)
            item(label) {
                Section(label, icon, lines.size)
                if (lines.isEmpty()) Panel { Empty("None this week.") }
            }
            itemsIndexed(visible, key = { _, line -> "$label/${id(line)}" }) { i, line ->
                Slice(i == 0, !more && i == visible.lastIndex) { content(line) }
            }
            if (more) item("$label/toggle") {
                Slice(false, true) {
                    Link(if (all) "Show recent" else "Show all ${lines.size}", if (all) Mark.Up else Mark.Down,
                        Modifier.padding(horizontal = 12.dp)) {
                        expanded = if (all) expanded - label else expanded + label
                        // Folding a long group mustn't strand the reader in another group.
                        if (all && scroll.firstVisibleItemIndex > start) scroll.requestScrollToItem(start)
                    }
                }
            }
            heading += 1 + visible.size + if (more) 1 else 0
        }
        group("Added", Mark.Pen, state.added, { it.id }) { Entry(it, open) }
        group("Finished", Mark.Next, state.finished, { it.id }) { Entry(it, open) }
        group("Slipped", Mark.Slip, state.slipped, { it.id }) { Entry(it, open) }
        group("Agent changes", Mark.Changed, state.batches, { it.id }) { batch ->
            Column(Modifier.padding(12.dp)) { HistoryEntry(batch, undo, batch = true) }
        }
        items(state.rejected) { Space(12); Problem(it) }
    }
}

@Composable
internal fun TrashScreen(state: TrashState, restore: (String) -> Unit, confirm: (Boolean) -> Unit, empty: () -> Unit) {
    val count = state.entries.size
    LazyColumn(contentPadding = pagePadding) {
        item {
            Line {
                Title("Trash", modifier = Modifier.weight(1f))
                if (count > 0) Button("Empty trash", danger = true, icon = Mark.Trash) { confirm(true) }
            }
            Space(16)
            state.problem?.let { if (!state.confirming) Problem(it) }
            if (count == 0) Panel {
                Column(Modifier.fillMaxWidth().padding(36.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                    Glyph(Mark.Trash, size = 28)
                    Space(10); Title("Trash is empty", 19); Space(6)
                    Words("Deleted areas, topics and items appear here.", 14, colors.mute, center = true)
                }
            } else Slice(true, false) {
                Line(Modifier.padding(12.dp)) {
                    Title("Deleted", 17, Modifier.weight(1f))
                    Words("$count " + if (count == 1) "entry" else "entries", 13, colors.mute)
                }
            }
        }
        itemsIndexed(state.entries, key = { _, entry -> entry.id }) { i, entry ->
            Slice(false, i == count - 1) {
                Line(Modifier.padding(12.dp)) {
                    Column(Modifier.weight(1f)) {
                        Line(gap = 5) { PrivacyMark(entry.private); Words(entry.title, weight = 650) }
                        Words(entry.meta, 13, colors.mute)
                        entry.date?.let { Words(it, 13, colors.mute) }
                    }
                    Button("Restore") { restore(entry.id) }
                }
            }
        }
    }
    if (state.confirming && count > 0) Sheet({ confirm(false) }, top = 280.dp, problem = state.problem) {
        Title("Empty trash?", 21)
        Space(14)
        Words((if (count == 1) "This entry" else "All $count entries") +
            " and everything inside will be permanently deleted, including the thoughts filed there. Their text will also be removed from history.")
        Space(10); Words("This can’t be undone.", weight = 650)
        Space(18)
        Line(Modifier.fillMaxWidth()) {
            Button("Empty trash", danger = true, click = empty)
            Spacer(Modifier.weight(1f))
            Button("Cancel") { confirm(false) }
        }
    }
}

@Composable
internal fun LimitPreference(state: SettingsState, limit: (Int) -> Unit) {
    val saved = state.limit.toString()
    var text by remember(saved) { mutableStateOf(state.limitDraft ?: saved) }
    val focus = androidx.compose.ui.platform.LocalFocusManager.current
    fun edit(value: String) {
        text = value
        state.onLimitDraft(value.takeUnless { it == saved })
    }
    PreferenceEditor(text != saved, buttons = {
        ActionRow {
            Button("Cancel") { edit(saved); focus.clearFocus() }
            Button("Save limit", filled = true, enabled = text != saved && text.toIntOrNull() != null) {
                focus.clearFocus()
                limit(text.toInt())
            }
        }
    }) {
        Line {
            Column(Modifier.weight(1f)) { Words("Do next limit"); Words("Default 5", 13, colors.mute) }
            Input("Do next limit", text, ::edit, Modifier.width(84.dp), keyboard = KeyboardType.Number, showLabel = false,
                submit = { text.toIntOrNull()?.let(limit) })
        }
        state.limitProblem?.let { Space(8); Problem(it) }
    }
    Rule()
}

@Composable
internal fun OtherPreferences(state: SettingsState, aroundToday: (Boolean) -> Unit, zone: (String) -> Unit) {
    Rule()
    Column(Modifier.padding(12.dp)) {
        PairChoice("Open timeline", "Around today", "Where I left it", !state.aroundToday) { aroundToday(!it) }
    }
    Rule()
    Column(Modifier.padding(12.dp)) { Picker("Time zone", state.zone, state.zones, zone) }
    state.problem?.let { Problem(it) }
}

@Composable
internal fun Devices(devices: List<DeviceLine>) {
    Space(16)
    Panel {
        PanelHead("Devices", "Last seen", Mark.Devices)
        if (devices.isEmpty()) Empty("No devices yet.")
        devices.forEachIndexed { index, device ->
            if (index > 0) Rule()
            Line(Modifier.padding(12.dp)) {
                Column(Modifier.weight(1f)) {
                    Wrap {
                        Words(device.name, weight = 650)
                        if (device.here) Pill("This device", colors.acc, colors.tint)
                        if (device.revoked) Pill("Revoked")
                    }
                    Words(device.kind, 13, colors.mute)
                }
                Words(device.seen, 13, colors.mute)
            }
        }
    }
}
