package app.atlas.ui

import androidx.compose.runtime.*
import java.time.LocalDate
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.*
import kotlinx.serialization.json.*

/** A sheet over the lists, or over a selection on another screen: what it is for, what went wrong in it, and its one change at a time. `done`: how that other screen ends its selection. */
internal sealed class ListSheet(atlas: Atlas, val done: (() -> Unit)? = null) {
    val form = ReviewForm(atlas)
    var problem by mutableStateOf<String?>(null)

    class People(atlas: Atlas) : ListSheet(atlas)

    /** A new list, one from the things in `chosen`, or the name and place of `list`. */
    class Edit(atlas: Atlas, val list: ListReads.Saved? = null, val chosen: List<String>? = null, done: (() -> Unit)? = null) : ListSheet(atlas, done) {
        val key = if (list != null) FormKey.list(list.id) else if (chosen != null) FormKey.LIST_OF_SELECTION else FormKey.LIST
        private val forms = atlas.forms

        /** The list as it is, or a new one with nothing filled in. */
        val before = ListDraft(list?.title.orEmpty(), list?.areaId, BY_HAND, chosen.orEmpty().toSet())

        /** What was filled in when it was sent, or when the form was closed. */
        val review = forms.review(key, if (list != null) before.values() else emptyMap())
        var draft: ListDraft? = forms.of(key)?.let { kept -> (before.values() + kept.values).draft(before) }

        init {
            problem = forms.of(key)?.problem
        }

        /** Each key and each pick. */
        fun typing(now: ListDraft) = forms.keep(key, before.values()) { it.copy(values = typedIn(before.values(), now.values(), it.sent)) }
    }

    class Add(atlas: Atlas, val list: ListReads.Saved, var picked: Set<String> = emptySet()) : ListSheet(atlas)
    class Move(atlas: Atlas, val nodes: List<Node>, var picked: Set<String> = emptySet(), done: (() -> Unit)? = null) : ListSheet(atlas, done)
    class Schedule(atlas: Atlas, val nodes: List<Node>, done: (() -> Unit)? = null) : ListSheet(atlas, done)
}

internal const val LIST_PLACE = "place"
private const val LIST_MODE = "mode"
private const val LIST_PICKED = "picked"

internal fun ListDraft.values() = mapOf(NAME to name, LIST_PLACE to locationId.orEmpty(), LIST_MODE to mode, LIST_PICKED to JsonArray(picked.sorted().map(::JsonPrimitive)).toString())

private fun Map<String, String>.draft(before: ListDraft) = ListDraft(getValue(NAME), getValue(LIST_PLACE).ifEmpty { null }, getValue(LIST_MODE),
    runCatching { json.parseToJsonElement(getValue(LIST_PICKED)).jsonArray.mapTo(LinkedHashSet<String>()) { it.jsonPrimitive.content } }.getOrDefault(before.picked))

/** What the sheets choose from: the current areas with what is in them, and the people. */
internal data class ListChoices(val areas: List<Node> = emptyList(), val topics: List<Node> = emptyList(), val items: List<Node> = emptyList(), val people: List<Node> = emptyList(), val problem: String? = null)

@OptIn(ExperimentalCoroutinesApi::class)
private fun choicesOf(atlas: Atlas): Flow<ListChoices> {
    val areas = atlas.reads.watch(Queries.areas)
    val trees = areas.map { read -> read.data?.filter { it.area.archivedAt == null }?.map { it.area.id } }.distinctUntilChanged().flatMapLatest { ids ->
        when {
            ids == null -> flowOf(null)
            ids.isEmpty() -> flowOf(emptyList())
            else -> combine(ids.map { atlas.reads.watch(ListReads.tree(it)) }) { it.toList() }
        }
    }
    return combine(areas, trees, atlas.reads.watch(ReviewReads.ofType("person"))) { areas, trees, people ->
        when (val view = viewOf(areas, people, *trees.orEmpty().toTypedArray()) {
            trees?.map { it.data!! }?.let { found ->
                val topics = found.flatMap { it.topics }
                ListChoices(found.map { it.area }, topics.map { it.topic }, topics.flatMap { it.items }.map { it.node }, people.data!!)
            }
        }) {
            View.Loading -> null
            is View.Failed -> ListChoices(problem = view.why)
            is View.Ready -> view.data
        }
    }.filterNotNull()
}

private const val MAY_BE_SAVED = "No answer came back, so this may have been saved. Trying again is safe: it is saved once."
private const val BY_HAND = "By hand"

/** Items that are no things to do. Core's rule for them is not a status. */
private const val KEPT = "kept"
private val STATES = listOf("open" to "Open", "waiting" to "Waiting", "done" to "Finished", KEPT to "Kept")

/** What was refused is said in the sheet, with what was filled in. If it was closed meanwhile, it comes back, after the one that is open now. */
private fun ListsAdapter.refused(on: ListSheet, outcome: Outcome.Failed, uncertain: String = MAY_HAVE_APPLIED) {
    on.problem = if (outcome.uncertain) uncertain else outcome.error.message
    val open = sheet
    when {
        open == null -> sheet = on
        // The same form is open again: it says it.
        open is ListSheet.Edit && on is ListSheet.Edit && open.key == on.key -> open.problem = on.problem
        open !== on && on !in behind -> behind += on
    }
}

internal fun ListsAdapter.close(one: ListSheet) {
    behind -= one
    if (sheet === one) sheet = behind.removeFirstOrNull()
}

internal fun ListsAdapter.cancel(one: ListSheet.Edit) {
    atlas.forms.drop(one.key)
    close(one)
}

/** Makes the list and opens it, or gives one its new name and place. One made from a selection elsewhere is not opened: the screen stays. */
internal fun ListsAdapter.save(on: ListSheet.Edit, filled: ListDraft) {
    if (on.review?.ready == false) return
    on.form.go {
        on.draft = filled
        on.problem = null
        val forms = atlas.forms
        val sent = forms.of(on.key)?.sent.orEmpty()
        val changed = if (on.list == null) emptySet() else changesOf(on.list, filled) + sent
        val (name, input) = (if (on.list != null) changeOf(on.list, filled, changed) else newOf(filled)) ?: return@go cancel(on)
        fun keep(problem: String?) = forms.keep(on.key, on.before.values()) { it.copy(values = typedIn(on.before.values(), filled.values(), changed), sent = changed, problem = problem) }
        keep(null)
        when (val outcome = if (on.list != null) atlas.run(name, input) else forms.making(on.key, filled.values()) { atlas.run(name, input, it) }) {
            is Outcome.Failed -> {
                refused(on, outcome, MAY_BE_SAVED)
                keep(on.problem)
            }
            is Outcome.Applied -> {
                // The form may have been opened again meanwhile: with the same in it, it is done with too.
                val same = forms.of(on.key)?.values == typedIn(on.before.values(), filled.values(), changed)
                if (same) {
                    forms.drop(on.key)
                    (sheet as? ListSheet.Edit)?.takeIf { it.key == on.key }?.let { close(it) }
                }
                // The list is made whatever comes of this: not knowing which it is only means that it is not opened.
                val made = if (on.list != null || on.done != null) null else try {
                    atlas.reads.answerOf(Queries.written(outcome.opId, "lists")).firstOrNull()?.entityId
                } catch (_: EngineError) {
                    null
                }
                close(on)
                if (on.list == null) endSelection(on.done)
                if (made != null) open(ListPlace.Saved(made))
            }
        }
    }
}

private fun ListsAdapter.add(on: ListSheet.Add, picked: Set<String>) = on.form.go {
    on.picked = picked
    on.problem = null
    when (val outcome = addAll(on.list.id, picked)) {
        is Outcome.Failed -> refused(on, outcome)
        is Outcome.Applied -> close(on)
    }
}

private fun ListsAdapter.move(on: ListSheet.Move, picked: Set<String>) = on.form.go {
    on.picked = picked
    on.problem = null
    when (val outcome = moveAll(on.nodes, picked.first())) {
        is Outcome.Failed -> refused(on, outcome)
        is Outcome.Applied -> {
            close(on)
            endSelection(on.done)
        }
    }
}

/** The sheet and the selection stay until it is done. */
private fun ListsAdapter.schedule(on: ListSheet.Schedule, choice: WindowChoice) = on.form.go {
    on.problem = null
    when (val outcome = scheduleAll(on.nodes, choice)) {
        is Outcome.Failed -> refused(on, outcome)
        is Outcome.Applied -> {
            close(on)
            endSelection(on.done)
        }
    }
}

@Composable
internal fun ListSheets(lists: ListsAdapter) {
    val sheet = lists.sheet ?: return
    val shown by lists.shown.collectAsState()
    val page = (shown.view as? View.Ready)?.data?.page
    val atlas = lists.atlas
    // Read while a sheet needs it, and not before. The sheet comes with what it chooses from.
    val choices by remember(atlas, sheet is ListSheet.Schedule) { if (sheet is ListSheet.Schedule) flowOf(null) else choicesOf(atlas) }.collectAsState(null)
    val rows by atlas.rows.collectAsState()
    val context = (rows as? View.Ready)?.data ?: return
    val close = { lists.close(sheet) }
    if (sheet is ListSheet.Schedule) {
        val state = BulkScheduleState(sheet.nodes.size, context.windows, LocalDate.parse(context.format.today), sheet.problem)
        BulkScheduleSheet(state, close) { choice ->
            lists.schedule(sheet, choice)
        }
        return
    }
    val from = choices ?: return
    key(sheet) {
        when (sheet) {
            is ListSheet.Schedule -> Unit
            is ListSheet.People -> ChooseSheet(ChooseState("Open work with…", "Show open work", from.people.map(::entry), problem = from.problem), close) { picked ->
                close()
                lists.open(ListPlace.Person(picked.first()))
            }
            is ListSheet.Move -> {
                val hidden = sheet.nodes.any { it.hiddenByParent }
                val topics = from.topics.filter { topic -> sheet.nodes.any { it.topicId != topic.id } }.map { entry(it).destination(hidden) }
                ChooseSheet(ChooseState("Move to a topic", "Move", topics, picked = sheet.picked, problem = sheet.problem ?: from.problem), close) { lists.move(sheet, it) }
            }
            is ListSheet.Add -> {
                val held = page?.takeIf { it.saved?.id == sheet.list.id }?.nodes.orEmpty()
                val options = (from.areas + from.topics + from.items).filter { it.id !in held }.map(::pick)
                ChooseSheet(ChooseState("Add entries", "Add entries", options, multiple = true, picked = sheet.picked, problem = sheet.problem ?: from.problem), close) { lists.add(sheet, it) }
            }
            is ListSheet.Edit -> {
                val draft = sheet.draft
                val list = sheet.list
                // The area it is pinned to stays among the places, also when that area is archived.
                val pinned = list?.areaId?.takeIf { id -> from.areas.none { it.id == id } }?.let { Choice(it, page?.state?.location?.removePrefix("Pinned to ") ?: "an area") }
                ListEditor(
                    ListEditorState(
                        name = draft?.name ?: list?.title.orEmpty(),
                        locations = listOfNotNull(pinned) + from.areas.map { Choice(it.id, it.title, private = it.effectivePrivacy == "none") },
                        locationId = if (draft != null) draft.locationId else list?.areaId,
                        options = optionsOf(from, context),
                        mode = draft?.mode ?: BY_HAND,
                        picked = draft?.picked ?: sheet.chosen.orEmpty().toSet(),
                        fromSelection = sheet.chosen != null,
                        editing = list != null,
                        problem = sheet.problem ?: from.problem,
                        review = sheet.review, onDraft = sheet::typing,
                    ),
                    close,
                    { lists.save(sheet, it) },
                    { lists.cancel(sheet) },
                )
            }
        }
    }
}

/** "Item · Garden › To buy". */
private fun pick(node: Node) = entry(node).let { it.copy(meta = "${ReviewWords.kinds[node.kind]} · ${it.meta}") }
private fun entry(node: Node) = EntryLine(node.id, node.title, ReviewWords.home(node), private = node.effectivePrivacy == "none", yearlyLabel = node.yearlyLabel)

private fun optionsOf(from: ListChoices, context: RowContext) = linkedMapOf(
    BY_HAND to (from.areas + from.topics + from.items).map(::pick),
    "Person" to from.people.map(::entry),
    "Type" to ITEM_TYPES.map { type -> EntryLine(type, type.replace('_', ' ').replaceFirstChar(Char::uppercase), "") },
    "State" to STATES.map { (id, label) -> EntryLine(id, label, "") },
    "Period" to context.periods.values.filter { it.archivedAt == null }.sortedBy { it.startDate }.map { EntryLine(it.id, it.title, context.format.range(it.startDate, it.endDate)) },
)

/** The operation that makes the list: by hand with the things picked, or everything a rule matches. */
private fun newOf(draft: ListDraft): Pair<String, JsonObject> = "createList" to buildJsonObject {
    put("title", draft.name)
    if (draft.locationId != null) put("areaId", draft.locationId)
    val rule = when (draft.mode) {
        "Person" -> "linkedTo"
        "Type" -> "itemType"
        "State" -> "status"
        "Period" -> "periodId"
        else -> null
    }
    if (rule == null) put("nodeIds", JsonArray(draft.picked.map(::JsonPrimitive)))
    else {
        put("kind", "rule")
        putJsonObject("rule") { if (rule == "status" && draft.picked.first() == KEPT) put("kept", true) else put(rule, draft.picked.first()) }
    }
}

/** What of the list the form changes. */
private fun changesOf(list: ListReads.Saved, draft: ListDraft) =
    setOfNotNull(NAME.takeIf { draft.name.trim() != list.title }, LIST_PLACE.takeIf { draft.locationId != list.areaId })

/** A new name, a new place, or both as one operation, so the name is never saved without the place. Null when neither changed. */
private fun changeOf(list: ListReads.Saved, draft: ListDraft, changed: Set<String>): Pair<String, JsonObject>? {
    val renamed = NAME in changed
    val moved = LIST_PLACE in changed
    return when {
        moved -> "pinList" to buildJsonObject { put("listId", list.id); put("areaId", draft.locationId); if (renamed) put("title", draft.name) }
        renamed -> "renameList" to buildJsonObject { put("listId", list.id); put("title", draft.name) }
        else -> null
    }
}
