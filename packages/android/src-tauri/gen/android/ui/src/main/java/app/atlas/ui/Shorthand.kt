package app.atlas.ui

import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.unit.dp
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

private fun Alias.input() = buildJsonObject { put("term", term); put("expansion", expansion) }

private suspend fun Atlas.saveShorthand(old: Alias?, entry: Alias): Outcome {
    if (old == null) return run("addAlias", entry.input())
    return batch("Change shorthand", old to entry) {
        if (run("addAlias", entry.input()) is Outcome.Applied) run("removeAlias", old.input())
    }
}

// As in the Linux settings view, compare the words as core will store them.
private fun problem(entry: Alias, old: Alias?, aliases: List<Alias>): String? {
    if (entry.term.isEmpty()) return "Enter the shorthand."
    if (entry.expansion.isEmpty()) return "Enter what the shorthand stands for."
    if (!entry.term.matches(Regex("[a-z0-9$-]+"))) return "Shorthand is one word of letters and digits."
    if (entry.expansion.length > 200) return "What it stands for can be at most 200 characters."
    if (entry.term == old?.term) return null
    val taken = aliases.firstOrNull { it.term == entry.term } ?: return null
    return "“${taken.term}” already stands for “${taken.expansion}”."
}

@Composable
internal fun Shorthand(atlas: Atlas, aliases: List<Alias>) {
    var editing by remember { mutableStateOf<Alias?>(null) }
    var adding by remember { mutableStateOf(false) }
    val remove = remember { Action(atlas.scope) }
    Space(16)
    Panel {
        PanelHead("Shorthand") {
            Link("Add…", Mark.Plus, Modifier.sizeIn(minWidth = 48.dp, minHeight = 48.dp)) { adding = true }
        }
        if (aliases.isEmpty()) Empty("For example, “gh” can stand for “GitHub”.")
        aliases.forEachIndexed { index, alias ->
            if (index > 0) Rule()
            Line(Modifier.fillMaxWidth().padding(start = 12.dp, end = 4.dp, top = 4.dp, bottom = 4.dp), 4) {
                Words(alias.term, weight = 650, modifier = Modifier.weight(1f))
                Words(alias.expansion, modifier = Modifier.weight(2.4f))
                TapIcon(Mark.Pen, "Change ${alias.term}", size = 48.dp, enabled = !remove.busy) { editing = alias }
                TapIcon(Mark.Trash, "Delete ${alias.term}", size = 48.dp, enabled = !remove.busy) {
                    remove.run { atlas.run("removeAlias", alias.input()) }
                }
            }
        }
        remove.problem?.let { Problem(it) }
    }
    if (adding || editing != null) ShorthandEditor(atlas, aliases, editing) {
        adding = false
        editing = null
    }
}

@Composable
private fun ShorthandEditor(atlas: Atlas, aliases: List<Alias>, old: Alias?, close: () -> Unit) {
    val save = remember { Action(atlas.scope) }
    val focus = remember { FocusRequester() }
    var term by remember { mutableStateOf(old?.term.orEmpty()) }
    var meaning by remember { mutableStateOf(old?.expansion.orEmpty()) }
    var tried by remember { mutableStateOf(false) }
    val entry = Alias(term.trim().lowercase(), meaning.trim().lowercase())
    val error = if (save.busy) null else problem(entry, old, aliases)
    fun submit() {
        if (save.busy) return
        tried = true
        if (error != null) return
        if (entry == old) return close()
        save.run { atlas.saveShorthand(old, entry).also { if (it is Outcome.Applied) close() } }
    }
    Sheet(close, busy = save.busy, top = 84.dp, problem = if (tried) error ?: save.problem else null, footer = {
        FormActions(if (old == null) "Add" else "Save", close, !save.busy, !save.busy, 48.dp, apply = ::submit)
    }) {
        Title(if (old == null) "Add shorthand" else "Change shorthand", 21)
        Space(14)
        Input("Short word", term, { term = it; tried = false }, Modifier.focusRequester(focus),
            enabled = !save.busy, minHeight = 48.dp)
        Space(12)
        Input("What it stands for", meaning, { meaning = it; tried = false },
            enabled = !save.busy, minHeight = 48.dp, submit = ::submit)
        LaunchedEffect(Unit) { focus.requestFocus() }
    }
}
