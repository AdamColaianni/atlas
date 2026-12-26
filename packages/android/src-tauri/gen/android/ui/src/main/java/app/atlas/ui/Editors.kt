package app.atlas.ui

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.*
import androidx.compose.ui.unit.dp
import java.time.LocalDate

data class CreateState(
    val area: Choice? = null, val starters: Map<String, List<String>> = emptyMap(),
    val name: String = "", val problem: String? = null,
    val kind: String? = null, val reference: Boolean = false, val onDraft: (NewNode) -> Unit = {}, val restored: Boolean = false,
)
data class NewNode(val title: String, val areaId: String?, val kind: String?, val reference: Boolean)
data class EditorState(
    val title: String, val submit: String, val fields: Map<String, String>, val today: LocalDate,
    val dates: Set<String> = emptySet(), val longText: Set<String> = emptySet(), val hint: String? = null,
    val review: DraftReview? = null, val rhythm: String? = null, val kept: Boolean = false, val problem: String? = null, val onDraft: (Map<String, String>) -> Unit = {},
)
data class ChooseState(
    val title: String, val submit: String, val options: List<EntryLine>, val hint: String? = null,
    val multiple: Boolean = false, val picked: Set<String> = emptySet(), val problem: String? = null,
)
data class LevelState(val question: String, val effects: String, val submit: String, val blocked: Boolean = false)
data class EraseState(
    val originals: List<Original>, val chosen: String?, val matches: List<EntryLine>?,
    val checked: Set<String>, val problem: String? = null,
)

@Composable
private fun Actions(submit: String, close: () -> Unit, enabled: Boolean, danger: Boolean = false, apply: () -> Unit) {
    Space(16)
    if (danger) Line(Modifier.fillMaxWidth()) {
        Button(submit, danger = true, enabled = enabled, click = apply)
        Spacer(Modifier.weight(1f))
        Button("Cancel", click = close)
    } else ActionRow {
        Button("Cancel", click = close)
        Button(submit, filled = true, enabled = enabled, click = apply)
    }
}

@Composable
internal fun CreateSheet(state: CreateState, close: () -> Unit, save: (NewNode) -> Unit, cancel: () -> Unit = close) {
    val area = state.area
    var draft by remember { mutableStateOf(NewNode(state.name, area?.id, state.kind ?: state.starters.keys.firstOrNull(), state.reference)) }
    fun update(value: NewNode) { draft = value; state.onDraft(value) }
    val (name, _, kind, reference) = draft
    val noun = if (area == null) "area" else "topic"
    Sheet(close, problem = state.problem, top = if (area == null) 54.dp else 156.dp, footer = {
        FormActions("Create $noun", cancel, name.isNotBlank() && (area != null || kind != null), restored = state.restored) { save(draft) }
    }) {
        Title("New $noun", 21)
        if (area != null) { Space(10); Words("In ${area.title}", color = colors.mute) }
        Space(16)
        Input("Name", name, { update(draft.copy(title = it)) })
        if (area == null) {
            Space(14)
            PairChoice("State", "Current", "Reference", reference) { update(draft.copy(reference = it)) }
            Space(10)
            Picker("Kind", kind.orEmpty(), state.starters.keys.toList()) { update(draft.copy(kind = it)) }
            Space(12)
            Words(state.starters[kind].orEmpty().joinToString(", ").let { if (it.isEmpty()) "Starts with no topics." else "Starts with $it." },
                14, modifier = Modifier.fillMaxWidth().background(colors.soft, control).padding(12.dp))
        }
    }
}

@Composable
internal fun RhythmChoices(current: String, choose: (String) -> Unit) {
    Title("Rhythm", 15)
    Space(10)
    Chips {
        RHYTHMS.keys.forEach { label ->
            val active = current == label
            Button(label, Modifier.sizeIn(minWidth = 48.dp, minHeight = 48.dp).semantics { selected = active },
                filled = active, compact = true) { choose(label) }
        }
    }
}

/** Both versions stay in the scrollable body, above the keyboard and the fixed footer. */
@Composable
internal fun DraftChoices(
    review: DraftReview?, label: (String) -> String = { it },
    display: (String, String) -> String = { _, value -> value }, useSaved: (String, String) -> Unit,
) {
    review ?: return
    review.pending.forEach { (name, field) ->
        Space(12)
        Column(Modifier.fillMaxWidth().background(colors.soft, control).padding(12.dp)) {
            Words(label(name), 15, weight = 650)
            Space(4)
            Words("This was changed since you started typing.", 15)
            for ((title, text) in listOf("Your draft" to field.typed, "Saved text" to field.saved)) {
                Space(10)
                Words(title, 13, colors.mute, 600)
                Words(display(name, text).ifEmpty { "—" }, 15)
            }
            Space(10)
            Wrap {
                Button("Keep mine", Modifier.heightIn(min = 48.dp)) { review.decide(name, true) }
                Button("Use saved", Modifier.heightIn(min = 48.dp)) {
                    review.decide(name, false)
                    useSaved(name, field.saved)
                }
            }
        }
    }
}

/** The builder supplies labelled values for this type only, including its date fields. */
@Composable
internal fun EditSheet(state: EditorState, close: () -> Unit, save: (Map<String, String>) -> Unit, cancel: () -> Unit = close) {
    var fields by remember { mutableStateOf(state.fields) }
    val height = if (state.kept) 48.dp else target
    Sheet(close, problem = state.problem, top = if (fields.size == 1 && state.longText.isEmpty()) 180.dp else 64.dp, footer = {
        FormActions(state.submit, cancel, state.review?.ready != false, minSize = height, restored = state.review != null) { save(fields) }
    }) {
        Title(state.title, 21)
        DraftChoices(state.review, display = { name, value -> if (name == state.rhythm) rhythmLabel(value) else value }) { name, saved ->
            fields = fields + (name to saved)
            state.onDraft(fields)
        }
        fields.forEach { (name, value) ->
            Space(14)
            fun change(text: String) {
                fields = fields + (name to text)
                state.onDraft(fields)
            }
            if (name == state.rhythm) {
                RhythmChoices(rhythmLabel(value)) { change(RHYTHMS.getValue(it)) }
            } else if (name in state.dates) {
                val date = value.takeIf { it.isNotEmpty() }?.let(LocalDate::parse)
                Row(Modifier.fillMaxWidth(), verticalAlignment = androidx.compose.ui.Alignment.Bottom) {
                    Column(Modifier.weight(1f)) { DateField(name, date, state.today, minHeight = height) { change(it.toString()) } }
                    if (date != null) {
                        Space(10)
                        Link("Clear", modifier = Modifier.sizeIn(minWidth = height, minHeight = height).semantics { contentDescription = "Clear $name" }) { change("") }
                    }
                }
            } else Input(name, value, ::change, multiline = name in state.longText, minHeight = height)
        }
        state.hint?.let { Space(10); Words(it, 13, colors.mute) }
    }
}

@Composable
internal fun ChooseSheet(state: ChooseState, close: () -> Unit, save: (Set<String>) -> Unit) {
    var selected by remember { mutableStateOf(state.picked) }
    var filter by remember { mutableStateOf("") }
    Sheet(close, problem = state.problem, top = 64.dp, choices = if (!state.multiple) null else ({
        PickOptions(state.options, filter, selected) { selected = it }
    }), footer = {
        if (state.multiple) PickActions(selected.size, state.submit, close, selected.isNotEmpty()) { save(selected) }
        else FormActions(state.submit, close, selected.isNotEmpty(), minSize = 48.dp) { save(selected) }
    }) {
        Title(state.title, 21)
        state.hint?.let { Space(10); Words(it, color = colors.mute) }
        Space(14)
        Input("Filter", filter, { filter = it }, hint = "Filter by name or address", showLabel = false)
        Space(8)
        if (!state.multiple) {
            Options(state.options, filter, selected, false) { selected = it }
        }
    }
}

@Composable
internal fun LevelSheet(state: LevelState, close: () -> Unit, apply: () -> Unit) {
    Sheet(close) {
        Title(state.question, 21)
        Space(12)
        Words(state.effects)
        Actions(state.submit, close, !state.blocked, apply = apply)
    }
}

@Composable
internal fun EraseSheet(
    state: EraseState, close: () -> Unit, select: (String) -> Unit, check: (Set<String>) -> Unit,
    erase: (String, Set<String>) -> Unit,
) {
    val chosen = state.chosen
    Sheet(close, top = if (state.originals.size > 1) 44.dp else 190.dp, problem = state.problem) {
        Title("Erase this thought’s text for good?", 21)
        Space(14)
        Words("If you captured a password or key by mistake, this replaces the entire thought and its text in history with a scrubbed mark. The time and author stay in history.")
        if (state.originals.size > 1) {
            Space(18)
            Title("Which original thought?", 15)
            Options(state.originals.mapIndexed { i, original ->
                EntryLine(original.id, original.words, "Thought ${i + 1} · ${original.date}", private = original.private, note = original.note)
            }, "", setOfNotNull(chosen), false) { select(it.single()) }
        }
        Space(12)
        // Keep the warning and the destructive action still while the trace read completes.
        if (chosen != null) Column(Modifier.fillMaxWidth().height(208.dp)) {
            if (state.matches == null) Empty("Looking for matching text…")
            else if (state.matches.isEmpty()) Words("No matching item text found.", 14, colors.mute)
            else {
                Title("Also erase matching text in", 15)
                Options(state.matches, "", state.checked, true, choose = check)
            }
        }
        Space(16)
        Words("This can’t be undone.", weight = 650)
        Words("Older backups may still contain the text until they expire.", 13, colors.mute)
        Actions("Erase permanently", close, chosen != null && state.matches != null, danger = true) {
            if (chosen != null) erase(chosen, state.checked)
        }
    }
}

enum class LinkKind(val label: String) { Related("Related item"), Url("URL"), Folder("Folder") }
data class LinkEditorState(
    val targets: List<EntryLine>, val kind: LinkKind = LinkKind.Related, val problem: String? = null,
    val text: String = "", val restored: Boolean = false, val onDraft: (LinkKind, String) -> Unit = { _, _ -> },
)
data class WaitingState(
    val suggestions: List<Choice>, val reason: String = "", val problem: String? = null,
    val restored: Boolean = false, val onDraft: (String) -> Unit = {},
)

@Composable
internal fun LinkSheet(state: LinkEditorState, close: () -> Unit, save: (LinkKind, String) -> Unit, cancel: () -> Unit = close) {
    var kind by remember { mutableStateOf(state.kind) }
    var texts by remember { mutableStateOf(mapOf(state.kind to state.text)) }
    val text = texts[kind].orEmpty()
    fun change(value: String) {
        texts = texts + (kind to value)
        if (kind != LinkKind.Related) state.onDraft(kind, value)
    }
    var target by remember { mutableStateOf<String?>(null) }
    Sheet(close, problem = state.problem, top = 64.dp, footer = {
        val value = if (kind == LinkKind.Related) target.orEmpty() else text
        FormActions("Add link", cancel, value.isNotBlank(), restored = state.restored) { save(kind, value) }
    }) {
        Title("Add link", 21)
        Space(16)
        Wrap {
            LinkKind.entries.forEach { option ->
                Button(option.label, filled = option == kind) { kind = option }
            }
        }
        Space(14)
        when (kind) {
            LinkKind.Related -> {
                Input("Filter", text, ::change, hint = "Filter by name or address", showLabel = false)
                Space(8)
                Options(state.targets, text, setOfNotNull(target), false) { target = it.single() }
            }
            LinkKind.Url -> Input("URL", text, ::change, keyboard = androidx.compose.ui.text.input.KeyboardType.Uri)
            LinkKind.Folder -> Input("Absolute folder path", text, ::change)
        }
    }
}

@Composable
internal fun WaitingSheet(state: WaitingState, close: () -> Unit, save: (String) -> Unit, cancel: () -> Unit = close) {
    var reason by remember { mutableStateOf(state.reason) }
    fun change(value: String) { reason = value; state.onDraft(value) }
    Sheet(close, problem = state.problem, top = 140.dp, footer = {
        FormActions("Mark waiting", cancel, reason.isNotBlank(), restored = state.restored) { save(reason) }
    }) {
        Title("Waiting on", 21)
        Space(14)
        Input("Person or event", reason, ::change)
        Space(10)
        Words("Pauses slipped warnings. Dates and overdue warnings stay in place.", 13, colors.mute)
        if (reason.isNotBlank()) state.suggestions.filter { it.title.contains(reason, true) && it.title != reason }.forEach {
            ChoiceLine(it.title, private = it.private) { change(it.title) }
        }
    }
}
