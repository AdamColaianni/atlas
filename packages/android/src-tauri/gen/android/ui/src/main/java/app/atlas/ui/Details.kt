package app.atlas.ui

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import java.time.LocalDate

data class Privacy(val readable: Boolean, val inheritedFrom: String? = null)
data class LinkLine(val id: String, val label: String, val kind: String, val direction: String = "Links to",
    val target: Node? = null, val ref: String? = null)
data class MergedLine(val title: String, val type: String, val date: String?, val fields: List<Pair<String, String>>,
    val notes: String?, val window: String?, val deadline: String?,
    val droppedLinks: List<LinkLine> = emptyList())
data class Original(val id: String, val words: String, val date: String, val private: Boolean = false, val erased: Boolean = false, val note: String? = null)
data class WordingEdit(val field: String, val before: String?, val after: String?)
data class HistoryChange(val title: String, val edits: List<WordingEdit> = emptyList())
data class HistoryLine(
    val id: String, val title: String, val by: String, val changes: List<HistoryChange> = emptyList(),
    val undone: Boolean = false, val refusal: String? = null, val expanded: Boolean = false,
    val edits: List<WordingEdit> = emptyList(),
)
data class ItemState(
    val row: Row, val area: Choice, val topic: Choice, val status: String, val privacy: Privacy,
    val schedule: ScheduleState, val lists: List<String>, val links: List<LinkLine>,
    val originals: List<Original>, val history: List<HistoryLine>, val fields: Map<String, String> = emptyMap(),
    val notes: String? = null, val archived: Boolean = false, val settingsOpen: Boolean = false,
    val lastDone: LocalDate? = null, val historyOpen: Boolean = false,
    val inProject: Boolean = false, val archivedThrough: String? = null,
    val showNext: Boolean = true,
    val merged: List<MergedLine> = emptyList(),
    val routineLog: List<String> = emptyList(),
    val nextOccurrence: String? = null,
    val date: LocalDate? = null,
)
data class ThoughtState(val original: Original, val privacy: Privacy, val history: List<HistoryLine>, val historyOpen: Boolean = false,
    val trashed: Boolean = false, val problem: String? = null,
)

enum class NodeAction { Edit, Move, Promote, Demote, Merge, Archive, Restore, Delete, Wait, Resume, AddLink, ToggleNext, Log, Again }
data class DetailActions(
    val close: () -> Unit, val undo: (() -> Unit)?, val privacy: (Boolean) -> Unit, val editWords: (String) -> Unit,
    val erase: () -> Unit, val undoBatch: (String) -> Unit,
)
data class ItemActions(
    val detail: DetailActions, val open: (String) -> Unit, val act: (NodeAction) -> Unit,
    val schedule: (ScheduleChange) -> Unit, val rhythm: (String) -> Unit, val doneDate: (LocalDate) -> Unit,
    val follow: (LinkLine) -> Unit, val unlink: (String) -> Unit,
    val changeType: ((String) -> Unit)? = null,
    val date: (LocalDate?) -> Unit = {},
    val yearly: (Boolean) -> Unit = {},
)

@Composable
internal fun SwitchLine(label: String, on: Boolean, hint: String? = null, enabled: Boolean = true, modifier: Modifier = Modifier, fill: Boolean = hint != null, change: (Boolean) -> Unit) {
    Line(modifier.heightIn(min = target).clip(control).toggleable(on, enabled, Role.Switch, onValueChange = change)) {
        Column(Modifier.weight(1f, fill = fill)) {
            Words(label, 15, weight = if (hint == null) 500 else 650)
            hint?.let { Space(4); Words(it, 13, colors.mute) }
        }
        Box(Modifier.size(48.dp, 26.dp).background(if (on) colors.acc else colors.soft, CircleShape)
            .border(1.dp, if (on) colors.acc else colors.edge, CircleShape).padding(5.dp),
            contentAlignment = if (on) Alignment.CenterEnd else Alignment.CenterStart) {
            Spacer(Modifier.size(16.dp).background(if (on) colors.on else colors.mute, CircleShape))
        }
    }
}

@Composable
internal fun Access(privacy: Privacy, change: (Boolean) -> Unit, compact: Boolean = false) {
    val inherited = privacy.inheritedFrom
    val hint = when {
        inherited != null -> "Private through $inherited"
        compact -> null
        privacy.readable -> "Visible to agents."
        else -> "Private · only you"
    }
    SwitchLine("AI agents can read", privacy.readable && inherited == null, hint, inherited == null, change = change)
}

@Composable
internal fun NodeControls(kind: String, archived: Boolean, routine: Boolean = false, act: (NodeAction) -> Unit) {
    Wrap(gap = 12) {
        if (kind != "item") Link("Edit details", modifier = Modifier.heightIn(min = 48.dp)) { act(NodeAction.Edit) }
        if (kind == "item") Link("Move…") { act(NodeAction.Move) }
        if (kind == "topic") Link("Move to another area", modifier = Modifier.heightIn(min = 48.dp)) { act(NodeAction.Move) }
        if (kind != "area" && !routine) Link(if (kind == "item") "Make this a topic" else "Make area…") { act(NodeAction.Promote) }
        if (kind != "item") Link(if (kind == "topic") "Make item…" else "Make topic…") { act(NodeAction.Demote) }
        Link("Merge…") { act(NodeAction.Merge) }
    }
    Line(gap = 16) {
        Button("Delete", danger = true) { act(NodeAction.Delete) }
        Link(if (archived) "Restore" else "Archive") { act(if (archived) NodeAction.Restore else NodeAction.Archive) }
    }
}

@Composable
internal fun History(entries: List<HistoryLine>, initiallyOpen: Boolean, undo: (String) -> Unit) {
    if (entries.isEmpty()) return
    var all by remember { mutableStateOf(initiallyOpen) }
    Line {
        Title("History", 15, Modifier.weight(1f))
        if (entries.size > 2) Link(if (all) "Show recent" else "Show all ${entries.size}", if (all) Mark.Up else Mark.Down) { all = !all }
    }
    for (entry in if (all) entries else entries.take(2)) {
        Line(Modifier.padding(vertical = 6.dp)) {
            val align = if (entry.edits.isEmpty()) Modifier else Modifier.align(Alignment.Top).padding(top = 7.dp)
            Spacer(align.size(7.dp).background(colors.acc, CircleShape))
            HistoryEntry(entry, undo)
        }
    }
}

@Composable
internal fun HistoryEntry(entry: HistoryLine, undo: (String) -> Unit, batch: Boolean = false) {
    var expanded by remember(entry.id) { mutableStateOf(entry.expanded) }
    Column(Modifier.fillMaxWidth()) {
        if (entry.changes.isEmpty() && batch) {
            // Batch contents arrive separately. Reserve the expander and Undo row.
            Line(Modifier.fillMaxWidth().heightIn(min = target)) {
                Words(entry.title, 14, colors.mute, 600, Modifier.weight(1f).padding(start = 23.dp))
                if (entry.undone) Pill("Undone") else Spacer(Modifier.width(48.dp))
            }
        } else if (entry.changes.isEmpty()) {
            Words(entry.title)
            Wording(entry.edits)
        } else {
            Line {
                Link(entry.title, if (expanded) Mark.Down else Mark.Right, Modifier.weight(1f).heightIn(min = 48.dp)) { expanded = !expanded }
                if (entry.undone) Pill("Undone") else Button("Undo", Modifier.sizeIn(minWidth = 48.dp, minHeight = 48.dp), compact = true) { undo(entry.id) }
            }
            if (expanded) entry.changes.forEachIndexed { i, change ->
                Column(Modifier.padding(start = 17.dp, bottom = 6.dp)) {
                    Words("${i + 1}. ${change.title}", 14)
                    Wording(change.edits)
                }
            }
        }
        entry.refusal?.let { Problem(it) }
        Words(entry.by, 13, colors.mute)
    }
}

private const val PREVIEW = 180

@Composable
private fun Wording(edits: List<WordingEdit>) {
    if (edits.isEmpty()) return
    var full by remember(edits) { mutableStateOf(false) }
    fun shown(text: String?): String = when {
        text.isNullOrEmpty() -> "None"
        full || text.length <= PREVIEW -> text
        else -> text.take(PREVIEW).dropLastWhile { it.isHighSurrogate() } + "…"
    }
    for (edit in edits) {
        Space(6)
        Words("${edit.field} before", 13, colors.mute, 600)
        Words(shown(edit.before))
        Space(4)
        Words("${edit.field} after", 13, colors.mute, 600)
        Words(shown(edit.after))
    }
    if (edits.any { it.before.orEmpty().length > PREVIEW || it.after.orEmpty().length > PREVIEW }) {
        Link(if (full) "Show less" else "Show full text", if (full) Mark.Up else Mark.Down,
            Modifier.heightIn(min = 48.dp)) { full = !full }
    } else Space(6)
}

@Composable
private fun OriginalBlock(value: Original, edit: (String) -> Unit) {
    Column(Modifier.fillMaxWidth().background(colors.soft, control).padding(12.dp)) {
        Line {
            if (value.private) Glyph(Mark.Lock, size = 16, label = "Private")
            Words(if (value.erased) "Scrubbed" else value.words)
        }
        ThoughtNote(value.note)
        if (value.date.isNotBlank()) Words(value.date, 13, colors.mute)
        if (!value.erased) Link("Edit wording…", modifier = Modifier.align(Alignment.End), size = 13) { edit(value.id) }
    }
}

@Composable
internal fun Links(links: List<LinkLine>, add: () -> Unit, follow: (LinkLine) -> Unit, unlink: (String) -> Unit) {
    Line {
        Title("Links", 15, Modifier.weight(1f))
        Link("Add link", Mark.Plus, click = add)
    }
    LinkRows(links, follow, unlink)
}

@Composable
internal fun ThoughtNote(note: String?) {
    if (!note.isNullOrBlank()) {
        Space(6)
        Words("Note from Atlas", 13, colors.mute, 650)
        Words(note)
    }
}

@Composable
internal fun LinkRows(links: List<LinkLine>, follow: (LinkLine) -> Unit, unlink: ((String) -> Unit)? = null) {
    links.forEach { link ->
        Line {
            val text = "${link.direction} · ${link.label}"
            if (link.target != null || link.kind == "url" && isWebAddress(link.ref.orEmpty())) {
                Link(text, Mark.Link, Modifier.weight(1f).heightIn(min = 48.dp), size = 15) { follow(link) }
            } else Words(text, modifier = Modifier.weight(1f).padding(vertical = 6.dp))
            link.target?.yearlyLabel?.let { YearlyMark(it) }
            if (unlink != null && link.direction != "Linked from") {
                TapIcon(Mark.Close, "Remove link to ${link.label}", size = 48.dp) { unlink(link.id) }
            }
        }
    }
}

@Composable
private fun EraseLink(click: () -> Unit) {
    Box(Modifier.heightIn(min = target).clickable(role = Role.Button, onClick = click), contentAlignment = Alignment.CenterStart) {
        androidx.compose.foundation.text.BasicText("Erase a secret from thought and history…",
            style = type(13, colors.mute).copy(textDecoration = TextDecoration.Underline))
    }
}

@Composable
private fun SheetBar(actions: DetailActions, title: @Composable RowScope.() -> Unit) {
    Line {
        title()
        TapIcon(Mark.Close, "Close", click = actions.close)
    }
    Space(9)
}

@Composable
internal fun ThoughtSheet(state: ThoughtState, actions: DetailActions) {
    Sheet(actions.close, detail = true, problem = state.problem, undo = actions.undo) {
        SheetBar(actions) { Title(if (state.trashed) "Trashed thought" else "Inbox thought", 21, Modifier.weight(1f)) }
        OriginalBlock(state.original, actions.editWords)
        Space(18); Rule(); Space(14)
        Access(state.privacy, actions.privacy)
        if (!state.original.erased) EraseLink(actions.erase)
        Space(16); Rule(); Space(16)
        History(state.history, state.historyOpen, actions.undoBatch)
    }
}

@Composable
internal fun Property(name: String, value: @Composable () -> Unit) {
    Row(Modifier.fillMaxWidth().padding(vertical = 5.dp), verticalAlignment = Alignment.Top) {
        Words(name, 14, colors.mute, modifier = Modifier.width(84.dp))
        Column(Modifier.weight(1f)) { value() }
    }
}

@Composable
internal fun RoutineLog(id: String, log: List<String>) {
    if (log.isEmpty()) return
    var open by remember(id) { mutableStateOf(false) }
    Link("Routine log · ${log.size}", if (open) Mark.Down else Mark.Right,
        Modifier.heightIn(min = 48.dp)) { open = !open }
    if (open) log.chunked(24).forEach { dates -> Words(dates.joinToString("\n")) }
}

@Composable
internal fun ItemSheet(state: ItemState, actions: ItemActions) {
    val row = state.row
    val detail = actions.detail
    var settings by remember(row.id) { mutableStateOf(state.settingsOpen) }
    // Another item opened from this one starts at its top.
    Sheet(detail.close, detail = true, scroll = key(row.id) { rememberScrollState() }, problem = state.schedule.warning, undo = detail.undo) {
        SheetBar(detail) {
            Line(Modifier.weight(1f), 4) {
                Link(state.area.title, modifier = Modifier.weight(1f, false), size = 13) { actions.open(state.area.id) }
                Words("›", color = colors.mute)
                Link(state.topic.title, modifier = Modifier.weight(1f, false), size = 13) { actions.open(state.topic.id) }
            }
        }
        Line {
            row.locked?.let { Glyph(Mark.Lock, label = it) }
            Title(row.title, 21)
        }
        Space(12)
        Line {
            Wrap(Modifier.weight(1f)) {
                Pill(row.kind.replace('_', ' '))
                if (row.repeats > 0) Pill("×${row.repeats}", colors.proj, colors.projBg, Mark.Repeat)
                if (state.inProject) Pill("in a project", colors.proj, colors.projBg)
            }
            Link("Item settings", Mark.Settings, selected = settings) { settings = !settings }
        }
        if (settings) {
            Space(10); Rule(); Space(8)
            var typesOpen by remember(row.id, row.kind) { mutableStateOf(false) }
            Wrap(gap = 12) {
                Link("Edit details", Mark.Pen) { actions.act(NodeAction.Edit) }
                if (actions.changeType != null) Link("Change type", if (typesOpen) Mark.Up else Mark.Down,
                    selected = typesOpen) { typesOpen = !typesOpen }
            }
            if (typesOpen && actions.changeType != null) {
                Space(6)
                Chips {
                    ITEM_TYPES.forEach { type ->
                        val current = row.kind == type
                        Button(type.replace('_', ' ').replaceFirstChar(Char::uppercase),
                            Modifier.semantics { selected = current }, filled = current, compact = true) {
                            if (!current) actions.changeType(type)
                        }
                    }
                }
                Space(6)
                Words("Fields that no longer apply stay in history.", 13, colors.mute)
                Space(6)
            }
            NodeControls("item", state.archived, row.routine != null, actions.act)
            Space(12); Rule(); Space(12)
            Access(state.privacy, detail.privacy)
            if (state.originals.any { !it.erased }) EraseLink(detail.erase)
        }
        if (state.archived || state.archivedThrough != null) {
            Space(10)
            Wrap {
                Pill("Archived")
                state.archivedThrough?.let { Words("Through $it", 13, colors.mute) }
            }
        }
        Space(8); Rule(); Space(8)
        if (row.routine != null) {
            RhythmChoices(row.routine.rhythm, actions.rhythm)
            Space(12)
            Words("Last done", 13, colors.mute)
            Space(5)
            Line {
                Column(Modifier.weight(1f)) {
                    DateField("Last done", state.lastDone, state.schedule.today, labelled = false,
                        minHeight = 48.dp, latest = state.schedule.today, change = actions.doneDate)
                }
                Box(Modifier.width(108.dp), contentAlignment = Alignment.CenterEnd) {
                    if (row.routine.doneToday) Pill("Done today", colors.acc, colors.tint)
                    else Button("Done today", Modifier.heightIn(min = 48.dp), filled = true) { actions.act(NodeAction.Log) }
                }
            }
            Space(10)
            Line(Modifier.heightIn(min = 24.dp)) {
                Words("Next due", 13, colors.mute)
                if (row.overdue) Pill("Overdue", colors.warn, colors.warnBg, Mark.Deadline)
            }
            Space(5)
            Line {
                Column(Modifier.weight(1f)) {
                    DateField("Next due", state.schedule.deadline, state.schedule.today, labelled = false,
                        placeholder = "No date set", minHeight = 48.dp) { actions.schedule(ScheduleChange.Deadline(it)) }
                }
                Box(Modifier.width(108.dp), contentAlignment = Alignment.CenterEnd) {
                    if (state.schedule.deadline != null) Link("Clear", modifier = Modifier.sizeIn(minWidth = 48.dp, minHeight = 48.dp)
                        .semantics { contentDescription = "Clear next due date" }) {
                        actions.schedule(ScheduleChange.Deadline(null))
                    }
                }
            }
            if (state.routineLog.isEmpty()) Box(Modifier.heightIn(min = 48.dp), contentAlignment = Alignment.CenterStart) {
                Words("Never done", 13, colors.mute)
            }
        }
        RoutineLog(row.id, state.routineLog)
        if (row.routine != null || state.routineLog.isNotEmpty()) { Space(16); Rule(); Space(10) }
        val showNext = state.showNext && !state.archived && state.archivedThrough == null && !row.done &&
            (row.onNext || row.kind == "task" && row.doable && row.waiting == null && row.routine == null)
        // Logging takes a routine off Do next. Keep the state line as tall as its button.
        Line(Modifier.fillMaxWidth().heightIn(min = if (row.routine != null) target else 0.dp)) {
            Words("State", 14, colors.mute, modifier = Modifier.width(50.dp))
            Wrap(Modifier.weight(1f), 8) {
                Words(row.waiting ?: state.status)
                if (row.doable && !row.done && row.routine == null) {
                    if (row.waiting == null) Link("Mark waiting…", size = 13) { actions.act(NodeAction.Wait) }
                    else Link("Clear waiting", size = 13) { actions.act(NodeAction.Resume) }
                }
            }
            if (row.done) Button("Do it again", Modifier.heightIn(min = 48.dp)) { actions.act(NodeAction.Again) }
            if (showNext) Button(if (row.onNext) "− Do next" else "+ Do next",
                modifier = Modifier.semantics { contentDescription = if (row.onNext) "Remove from Do next" else "Add to Do next" },
                filled = !row.onNext) { actions.act(NodeAction.ToggleNext) }
        }
        val dateLabel = when (row.kind) {
            "person" -> "Birthday"
            "date" -> "Date"
            else -> null
        }
        if (row.kind == "date") {
            Space(10)
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.Bottom) {
                Column(Modifier.weight(1f)) {
                    DateField("Date", state.date, state.schedule.today, minHeight = 48.dp, change = actions.date)
                }
                Box(Modifier.width(64.dp), contentAlignment = Alignment.CenterEnd) {
                    if (state.date != null) Link("Clear", modifier = Modifier.sizeIn(minWidth = 48.dp, minHeight = 48.dp)
                        .semantics { contentDescription = "Clear date" }) { actions.date(null) }
                }
            }
            Space(8)
            val hint = when {
                !row.yearly -> "One-time date"
                state.nextOccurrence == null -> "No upcoming date"
                else -> "Next · ${state.nextOccurrence}"
            }
            SwitchLine("Repeats every year", row.yearly, hint = hint,
                modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp), change = actions.yearly)
        } else if (dateLabel != null && dateLabel in state.fields) {
            Property(dateLabel) { Words(state.fields.getValue(dateLabel)) }
            if (row.yearly) {
                Property("Next") {
                    Wrap { state.nextOccurrence?.let { Words(it) }; YearlyMark() }
                }
            }
        }
        state.fields.forEach { (key, value) -> if (key != dateLabel) Property(key) { Words(value) } }
        state.notes?.let { Property("Notes") { Words(it) } }
        if (row.routine == null && (row.kind == "task" || row.window != null)) {
            Property("Window") { if (row.window == null) Words("No window") else WindowBadge(row.copy(waiting = null)) }
        }
        if (row.routine == null) row.deadline?.let { Property("Deadline") { Words(it, color = if (row.overdue) colors.warn else colors.ink) } }
        Property("On lists") { Words(state.lists.joinToString(", ").ifBlank { "None" }) }
        Space(9); Rule(); Space(8)
        if (!row.done) {
            key(row.id) { Schedule(state.schedule.copy(warning = null), showDeadline = row.routine == null, change = actions.schedule) }
            Space(20); Rule(); Space(14)
        }
        Links(state.links, { actions.act(NodeAction.AddLink) }, actions.follow, actions.unlink)
        key(row.id) {
            Merged(state.merged)
            Sources(state.originals, state.history, detail.editWords, detail.undoBatch, state.historyOpen) {
                row.routineOffer?.let { RoutineOffer(row.title, it) }
            }
        }
    }
}

@Composable
internal fun Sources(
    originals: List<Original>, history: List<HistoryLine>, edit: (String) -> Unit, undo: (String) -> Unit,
    historyOpen: Boolean = false, afterOriginals: @Composable () -> Unit = {},
) {
    if (originals.isNotEmpty()) {
        Space(14); Rule(); Space(18)
        Title(if (originals.size == 1) "Original thought" else "Original thoughts", 15)
        originals.forEach { Space(10); OriginalBlock(it, edit) }
    }
    afterOriginals()
    Space(18); Rule(); Space(14)
    History(history, historyOpen, undo)
}

@Composable
internal fun Merged(nodes: List<MergedLine>) {
    if (nodes.isEmpty()) return
    Space(14); Rule(); Space(18)
    Title("Merged into this", 15)
    nodes.forEach { node ->
        Space(10)
        Column(Modifier.fillMaxWidth().background(colors.soft, control).padding(12.dp)) {
            Words(node.title, weight = 650)
            Words(listOfNotNull(node.type, node.date?.let { "Merged $it" }).joinToString(" · "), 13, colors.mute)
            node.fields.forEach { (key, value) -> Property(key) { Words(value) } }
            node.notes?.takeIf { it.isNotBlank() }?.let { Property("Notes") { Words(it) } }
            node.window?.let { Property("Window") { Words(it) } }
            node.deadline?.let { Property(if (node.type == "routine") "Next due" else "Deadline") { Words(it) } }
            if (node.droppedLinks.isNotEmpty()) {
                Space(10); Rule(); Space(10)
                Words("Not carried over", 14, colors.mute, 650)
                node.droppedLinks.forEach { link ->
                    Property(link.direction) {
                        Words(link.target?.title ?: link.ref.orEmpty(), weight = 600)
                        Words(link.label)
                    }
                }
            }
        }
    }
}
