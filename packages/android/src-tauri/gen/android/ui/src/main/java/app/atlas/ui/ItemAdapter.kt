package app.atlas.ui

import androidx.compose.runtime.*
import androidx.compose.ui.platform.LocalUriHandler
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import java.time.LocalDate
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.mapLatest
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

/** A form or a question over the sheet, with what was typed in it when a change was refused: it opens again with those words. */
internal sealed interface ItemOver {
    val problem: String?

    /**
     * `before`: the values when it opened, by label. Only what differs from them is saved, and what was `sent` in a save
     * that failed: that may have been made, so the value it had before is a change now.
     */
    data class Edit(val nodeId: String, val type: String, val fields: List<ItemField>, val before: Map<String, String>, val now: Map<String, String> = before, override val problem: String? = null, val sent: Set<String> = emptySet()) : ItemOver
    data class Wording(val thoughtId: String, val before: String, val now: String = before, override val problem: String? = null, val sent: Boolean = false) : ItemOver
    data class Waiting(val nodeId: String, val reason: String = "", override val problem: String? = null) : ItemOver
    data class NewPeriod(val nodeId: String, val title: String, val now: Map<String, String> = periodValues("", null, null), override val problem: String? = null, val scheduled: () -> Unit = {}) : ItemOver
    data class Move(val nodeId: String, val title: String, val parentId: String?, val hiddenByParent: Boolean, val topic: Boolean = false, val picked: Set<String> = emptySet(), override val problem: String? = null) : ItemOver
    data class Merge(val nodeId: String, val title: String, val kind: String, val picked: Set<String> = emptySet(), override val problem: String? = null) : ItemOver
    data class AddLink(val nodeId: String, val kind: LinkKind = LinkKind.Related, val text: String = "", override val problem: String? = null) : ItemOver
    data class Promote(val nodeId: String, val title: String, val kind: String, val effects: String, override val problem: String? = null) : ItemOver

    /** An area or a topic goes down a level, into a place the user chooses. `blocked`: what it holds stands in the way. */
    data class Demote(val nodeId: String, val title: String, val kind: String, val effects: String, val blocked: Boolean = false, val picked: Set<String> = emptySet(), override val problem: String? = null) : ItemOver

    data class Erase(val originals: List<Original>, val chosen: String?, val checked: Set<String> = emptySet(), override val problem: String? = null) : ItemOver
}

private val ItemOver.Edit.key get() = if (type == "area" || type == "topic") FormKey.rename(nodeId) else FormKey.edit(nodeId)

/** What a form keeps of itself while it is not saved: under which name, and what. Null for one in which nothing is typed. */
private fun ItemOver.typed(): Pair<String, Map<String, String>>? = when (this) {
    is ItemOver.Edit -> key to typedIn(before, now, sent)
    is ItemOver.Wording -> FormKey.words(thoughtId) to typedIn(mapOf(WORDS to before), mapOf(WORDS to now), names(sent, WORDS))
    is ItemOver.Waiting -> FormKey.waiting(nodeId) to typedIn(mapOf(REASON to ""), mapOf(REASON to reason))
    is ItemOver.NewPeriod -> FormKey.periodFor(nodeId) to typedIn(periodValues("", null, null), now)
    is ItemOver.AddLink -> FormKey.link(nodeId) to if (text == "") emptyMap() else linkValues(kind, text)
    else -> null
}

private fun ItemOver.starting(): Map<String, String> = when (this) {
    is ItemOver.Edit -> before
    is ItemOver.Wording -> mapOf(WORDS to before)
    else -> emptyMap()
}

private fun names(sent: Boolean, name: String) = if (sent) setOf(name) else emptySet()
private fun ItemOver.sentNames() = when (this) {
    is ItemOver.Edit -> sent
    is ItemOver.Wording -> names(sent, WORDS)
    else -> emptySet()
}

/** The same form with what was typed in it when it was closed. */
private fun ItemOver.with(draft: FormDraft): ItemOver = when (this) {
    is ItemOver.Edit -> copy(now = before + draft.values.filterKeys { it in before }, sent = draft.sent.intersect(before.keys), problem = draft.problem)
    is ItemOver.Wording -> copy(now = draft.values[WORDS] ?: before, sent = WORDS in draft.sent, problem = draft.problem)
    is ItemOver.Waiting -> copy(reason = draft.values[REASON].orEmpty(), problem = draft.problem)
    is ItemOver.NewPeriod -> copy(now = now + draft.values, problem = draft.problem)
    is ItemOver.AddLink -> copy(kind = LinkKind.entries.find { it.name == draft.values[LINK_KIND] } ?: kind, text = draft.values[LINK_TEXT].orEmpty(), problem = draft.problem)
    else -> this
}

private fun linkValues(kind: LinkKind, text: String) = mapOf(LINK_KIND to kind.name, LINK_TEXT to text)
private const val REASON = "reason"
private const val LINK_KIND = "kind"
private const val LINK_TEXT = "text"

private typealias Step = suspend (name: String, input: JsonObject) -> Outcome

/** Sentences for a refusal where the action can say more than its code (`packages/web/src/views/refusals.ts`). */
private val SCHEDULING = mapOf("invalid_input" to "That date has already passed. Choose a later one.")
private val LOGGING = mapOf("invalid_input" to "That day hasn’t come yet. Choose today or an earlier one.")
private val UNDOING = mapOf("undo_conflict" to "Can’t undo this batch. One of its items changed again.", "already_undone" to "This batch was already undone.")

private fun Outcome.explained(sentences: Map<String, String>): Outcome =
    if (this is Outcome.Failed) sentences[error.code]?.let(::worded) ?: this else this

private val Outcome.Failed.words get() = if (uncertain) MAY_HAVE_APPLIED else error.message

/**
 * The item and the thought sheet, and what opens from them: the one reader
 * of `atlas.opened`. `issue` says a refusal on the screen beneath, for what
 * has no place in a sheet. `place` opens an area's page, at a topic if one
 * is given, while the sheet it was followed from is still open. Changes go on
 * when a sheet is closed.
 */
@OptIn(ExperimentalCoroutinesApi::class)
internal class Items(private val atlas: Atlas, private val issue: (String) -> Unit, private val place: (areaId: String, topicId: String?) -> Unit) {
    /** Opens the area that the one shown went into. */
    var moved = place

    var over by mutableStateOf<ItemOver?>(null)
        private set

    /** What was refused in the sheet that is open on `first`. */
    private var refused by mutableStateOf<Pair<Opened, String>?>(null)

    /** Why a batch in the history was not undone, by its id. */
    var notUndone by mutableStateOf(emptyMap<String, String>())
        private set
    private var saving = false
    private val pending = mutableSetOf<Any>()

    // ------------------------------------------------------------- reading

    /** Off the main thread: a long history is much to put into words. */
    private fun <T> Flow<T>.shaped(build: (T) -> View<ItemShown>): Flow<View<ItemShown>> = mapLatest { withContext(Dispatchers.Default) { build(it) } }

    private data class ItemReads(val rows: View<RowContext>, val detail: ReadState<ItemDetail>, val above: ReadState<Map<String, Node>>, val batches: Map<String, ItemBatchRead>, val anchors: List<EntryLine>?)

    private fun item(id: String): Flow<View<ItemShown>> {
        val detail = atlas.reads.watch(ItemQueries.detail(id))
        val above = detail.map { read -> read.data?.node?.node?.let { listOfNotNull(it.areaId, it.topicId) - it.id }.orEmpty() }.distinctUntilChanged().flatMapLatest(atlas.reads::nodes)
        return combine(atlas.rows, detail, above, atlas.reads.batchesOf(detail.map { it.data?.history }), atlas.anchors(), ::ItemReads).shaped { (rows, detail, above, batches, anchors) ->
            withRows(rows, detail, above) { itemOf(detail.data!!, above.data!!.values, batches, it, anchors) }
        }
    }

    private data class ThoughtReads(val rows: View<RowContext>, val thought: ReadState<Thought>, val events: ReadState<List<ItemEvent>>, val batches: Map<String, ItemBatchRead>)

    private fun thought(id: String): Flow<View<ItemShown>> {
        val events = atlas.reads.historyPages { ItemQueries.thoughtHistory(id, it) }
        return combine(atlas.rows, atlas.reads.watch(ItemQueries.thought(id)), events, atlas.reads.batchesOf(events.map { it.data }), ::ThoughtReads).shaped { (rows, thought, events, batches) ->
            withRows(rows, thought, events) { thoughtOf(thought.data!!, events.data!!, batches, it.format) }
        }
    }

    /** What the sheet shows. While another item is read, the one it was opened from stays. */
    val shown: StateFlow<View<ItemShown>?> = atlas.opened.flatMapLatest { what ->
        when (what) {
            null -> flowOf<View<ItemShown>?>(null)
            is Opened.Item -> item(what.id)
            is Opened.Thought -> thought(what.id)
        }
    }.let { heard ->
        var last: View<ItemShown>? = null
        heard.map { next -> (if (next is View.Loading && last is View.Ready) last else next).also { last = it } }
    }.stateIn(atlas.scope, SharingStarted.WhileSubscribed(5000), null)

    val relative get() = atlas.relative
    val undoable get() = atlas.undoable
    val undoing get() = atlas.undoing.busy
    fun undo() = atlas.undo()

    /** The format's "today", which is the engine's. */
    val today: LocalDate get() = dayOrNull((atlas.rows.value as? View.Ready)?.data?.format?.today) ?: LocalDate.now()

    /** Read while a sheet that chooses among them is open. */
    val places: StateFlow<View<ItemPlaces>> = atlas.reads.watch(Queries.areas).map { read -> read.error?.takeIf { read.data == null } to read.data?.filter { it.area.archivedAt == null }?.map { it.area.id } }
        .distinctUntilChanged()
        .flatMapLatest { (error, ids) ->
            when {
                error != null -> flowOf(View.Failed(error.message))
                ids == null -> flowOf(View.Loading)
                ids.isEmpty() -> flowOf(View.Ready(ItemPlaces()))
                else -> combine(ids.map { atlas.reads.watch(ItemQueries.tree(it)) }) { it.toList() }
                    .mapLatest { trees -> withContext(Dispatchers.Default) { viewOf(*trees.toTypedArray()) { placesOf(trees.map { it.data!! }) } } }
            }
        }.let { heard ->
            // An area that arrives by sync is read for a moment. The sheet that is open stays open meanwhile.
            var last: View<ItemPlaces> = View.Loading
            heard.map { next -> (if (next is View.Loading) last else next).also { last = it } }
        }.stateIn(atlas.scope, SharingStarted.WhileSubscribed(5000), View.Loading)

    /** Whether what the sheet is open on is offered as a routine. */
    val offer: StateFlow<Finishable?> = atlas.opened.flatMapLatest { what ->
        if (what is Opened.Item) atlas.offers.open.map { all -> all.find { it.node.id == what.id } } else flowOf(null)
    }.stateIn(atlas.scope, SharingStarted.WhileSubscribed(5000), null)

    /** A refusal is said in the sheet. */
    fun answer(offer: Finishable, yes: Boolean) = if (yes) act(offer.node.id) { atlas.offers.take(offer) } else atlas.offers.decline(offer)

    val people: StateFlow<List<Choice>> = atlas.reads.watch(ItemQueries.people).map { read -> read.data.orEmpty().map { Choice(it.id, it.title, private = it.effectivePrivacy == "none") } }
        .stateIn(atlas.scope, SharingStarted.WhileSubscribed(5000), emptyList())

    /** The places one thought's text was copied to, with the thought they are of. */
    fun traces(thoughtId: String): Flow<Traces> = atlas.reads.watch(ItemQueries.traces(thoughtId)).flatMapLatest { read ->
        atlas.reads.nodes(read.data.orEmpty().mapNotNull { it.place }.distinct()).filter { it.data != null || it.error != null }.map { nodes ->
            Traces(thoughtId, read, nodes.data.orEmpty().filterValues { it.effectivePrivacy == "none" }.keys)
        }
    }

    /** `hidden`: the nodes among them that agents cannot read. */
    class Traces(val thoughtId: String, val read: ReadState<List<ItemTrace>>, val hidden: Set<String>)

    // ------------------------------------------------------------ the sheet

    fun close() {
        refused = null
        returned = null
        atlas.show(null)
    }

    /** What a sheet was opened on again because the user came back to it, and not because they asked for it. */
    private var returned: Opened? = null

    fun reopen(what: Opened?) {
        refused = null
        returned = what
        atlas.show(what)
    }

    /** The answer for what the sheet was opened on, when that is no sheet: it could not be read, or it has a page of its own. */
    fun settle(view: View<ItemShown>?) {
        val opened = atlas.opened.value ?: return
        // The user came back to the screen beneath. A sheet that is no more is not there, and nothing leads on to where the thing went.
        val back = opened == returned
        if (view is View.Failed) {
            close()
            if (!back) issue(view.why)
        }
        val at = (view as? View.Ready)?.data as? ItemShown.Place ?: return
        close()
        if (!back) place(at.areaId, at.topicId)
    }

    fun go(areaId: String, topicId: String?) {
        place(areaId, topicId)
        close()
    }

    fun refusal(): String? = refused?.takeIf { it.first == atlas.opened.value }?.second

    /** One press on the sheet, one at a time for each thing. `leaves`: it is gone from where it was, so the sheet closes. */
    private fun act(about: String, leaves: Boolean = false, work: suspend () -> Outcome?) {
        if (!pending.add(about)) return
        val from = atlas.opened.value
        refused = null
        atlas.scope.launch {
            try {
                val outcome = work()
                val here = from != null && atlas.opened.value == from
                if (outcome is Outcome.Failed) {
                    if (here) refused = from to outcome.words else issue(outcome.words)
                } else if (leaves && here) close()
            } finally {
                pending -= about
            }
        }
    }

    private suspend fun run(name: String, input: JsonObjectBuilder.() -> Unit) = atlas.run(name, buildJsonObject(input))

    fun act(item: ItemShown.Item, action: NodeAction) {
        val node = item.node
        val id = node.id
        when (action) {
            NodeAction.Edit -> {
                // The date has its own control. Still let a draft from a previous version be finished.
                val fields = fieldsOf(node).filterNot {
                    node.itemType == "date" && it.name == "date" && atlas.forms.of(FormKey.edit(id))?.values?.containsKey(it.label) != true
                }
                show(ItemOver.Edit(id, node.itemType.orEmpty().replace('_', ' '), fields, buildMap {
                    put(NAME, node.title)
                    fields.forEach { put(it.label, it.text) }
                    put(NOTES, item.detail.node.more.body.orEmpty())
                }))
            }
            NodeAction.Move -> show(ItemOver.Move(id, node.title, node.topicId, node.hiddenByParent))
            NodeAction.Promote -> show(ItemOver.Promote(id, node.title, "item", promoted(node)))
            NodeAction.Merge -> show(ItemOver.Merge(id, node.title, "item"))
            NodeAction.Wait -> show(ItemOver.Waiting(id))
            NodeAction.AddLink -> show(ItemOver.AddLink(id))
            NodeAction.Archive -> act(id, leaves = true) {
                // Archiving a slipped thing answers its slip, which core counts.
                failing { if (fresh(id).slipped) resolveSlip(id) { put("kind", "archive") } else run("archiveNode") { put("nodeId", id) } }
            }
            NodeAction.Restore -> act(id) { run("restoreNode") { put("nodeId", id) } }
            NodeAction.Delete -> act(id, leaves = true) { run("trashNode") { put("nodeId", id) } }
            NodeAction.Resume -> act(id) { run("reopen") { put("nodeId", id) } }
            NodeAction.ToggleNext -> act(id) { if (item.state.row.onNext) atlas.removeFromDoNext(id) else atlas.addToDoNext(id) }
            NodeAction.Again -> act(id) {
                run("doAgain") { put("nodeId", id) }.also { result ->
                    if (result is Outcome.Applied && atlas.opened.value == Opened.Item(id)) {
                        result.answer?.node?.let { atlas.show(Opened.Item(it.id)) }
                    }
                }
            }
            NodeAction.Log -> act(id) { run("logRoutine") { put("itemId", id) } }
            NodeAction.Demote -> Unit // An item is on the lowest level.
        }
    }

    private fun promoted(item: Node) = "It stays in ${item.areaTitle}. Its window follows it. $LEVEL_NOTE"

    /** The sheets asked for from elsewhere: an area’s or a topic’s settings. What they say of it is read first. */
    fun ask(id: String, action: NodeAction) = opening(id) { node ->
        when (action) {
            NodeAction.Edit -> {
                val fields = fieldsOf(node)
                ItemOver.Edit(id, node.kind, fields, buildMap {
                    put(NAME, node.title)
                    put(NOTES, node.body.orEmpty())
                    fields.forEach { put(it.label, it.text) }
                })
            }
            NodeAction.Move -> ItemOver.Move(id, node.title, node.areaId, node.hiddenByParent, topic = true)
            NodeAction.Merge -> ItemOver.Merge(id, node.title, node.kind)
            NodeAction.Wait -> ItemOver.Waiting(id)
            NodeAction.AddLink -> ItemOver.AddLink(id)
            NodeAction.Promote -> ItemOver.Promote(id, node.title, node.kind, if (node.kind == "item") promoted(node) else atlas.reads.promoted(id))
            NodeAction.Demote -> atlas.reads.demoted(node).let { ItemOver.Demote(id, node.title, node.kind, it.words, it.blocked) }
            else -> null // Its other buttons change it at once, and are the page's own.
        }
    }

    /** "New period" in a project's settings. */
    fun askPeriod(id: String) = opening(id) { ItemOver.NewPeriod(id, it.title) }

    private fun opening(id: String, sheet: suspend (Node) -> ItemOver?) {
        if (!pending.add(id)) return
        atlas.scope.launch {
            try {
                sheet(fresh(id))?.let(::show)
            } catch (error: EngineError) {
                issue(error.message)
            } finally {
                pending -= id
            }
        }
    }

    fun setPrivacy(about: Opened, readable: Boolean) = act(about.toString()) {
        val privacy = if (readable) null else "none"
        when (about) {
            is Opened.Item -> run("editNode") { put("nodeId", about.id); put("privacy", privacy) }
            is Opened.Thought -> run("setThoughtPrivacy") { put("thoughtId", about.id); put("privacy", privacy) }
        }
    }

    /** What only the old type has stays in the item's history: core takes it off the item. */
    fun changeType(id: String, type: String) = act(id) { run("changeItemType") { put("itemId", id); put("itemType", type) } }

    fun setRhythm(id: String, label: String) = act(id) { run("editNode") { put("nodeId", id); putJsonObject("fields") { put("rhythm", RHYTHMS[label] ?: label) } } }

    /** A date item's own date, or none. Its yearly repeat stays as it is. */
    fun setDate(id: String, date: LocalDate?) = act(id) { run("editNode") { put("nodeId", id); putJsonObject("fields") { put("date", date?.toString()) } } }

    fun setYearly(id: String, on: Boolean) = act(id) { run("editNode") { put("nodeId", id); putJsonObject("fields") { put("repeats", if (on) "yearly" else null) } } }

    fun logDone(id: String, day: LocalDate) = act(id) {
        run("logRoutine") {
            put("itemId", id)
            put("doneOn", day.toString())
            // Older servers only understand doneAt. The engine uses doneOn when both are present.
            put("doneAt", "${day}T12:00:00.000Z")
        }.explained(LOGGING)
    }

    fun undoBatch(batchId: String) {
        if (!pending.add(batchId)) return
        notUndone -= batchId
        atlas.scope.launch {
            try {
                val outcome = run("undoBatch") { put("batchId", batchId) }.explained(UNDOING)
                if (outcome is Outcome.Failed) notUndone += batchId to outcome.words
            } finally {
                pending -= batchId
            }
        }
    }

    // ---------------------------------------------------------- scheduling

    /** An item as it is now, past the cache: whether it has slipped decides which operation answers. Throws an `EngineError`. */
    private suspend fun fresh(id: String): Node = atlas.reads.answerOf(ItemQueries.nodes(listOf(id))).values.firstOrNull() ?: throw EngineError("not_found", "It isn’t here any more. It may have been deleted.")

    /** A read that failed before anything was changed is said as a refusal. */
    private suspend fun failing(work: suspend () -> Outcome?): Outcome? = try {
        work()
    } catch (error: EngineError) {
        Outcome.Failed(error, uncertain = false)
    }

    private suspend fun resolveSlip(id: String, step: Step = { name, input -> atlas.run(name, input) }, decision: JsonObjectBuilder.() -> Unit) =
        step("resolveSlip", buildJsonObject { put("nodeId", id); putJsonObject("decision", decision) })

    /** Gives it a window. Another window for a slipped thing answers its slip, and a slip is counted once, by core, in `resolveSlip` (`packages/web/src/views/slips.ts`). */
    private suspend fun setWindow(id: String, choice: WindowChoice, step: Step = { name, input -> atlas.run(name, input) }): Outcome {
        val window = windowJson(choice)
        val outcome = when {
            !fresh(id).slipped -> step("setWindow", buildJsonObject { put("nodeId", id); put("window", window) })
            choice.kind == "someday" -> resolveSlip(id, step) { put("kind", "someday") }
            else -> resolveSlip(id, step) { put("kind", "new_window"); put("window", window) }
        }
        // A window before another thing's date can be refused for that thing: there is no date that the user chose.
        return if (choice.kind == "relative") outcome else outcome.explained(SCHEDULING)
    }

    /** Core has no "no window" answer to a slip, so clearing a slipped window is Someday, which counts it, and then the clear. */
    private suspend fun clearWindow(id: String): Outcome? {
        val node = fresh(id)
        val clear = buildJsonObject { put("nodeId", id) }
        return when {
            node.windowKind == null -> null
            !node.slipped -> atlas.run("clearWindow", clear)
            else -> atlas.batch("Clear a slipped window", id) {
                resolveSlip(id, { name, input -> run(name, input) }) { put("kind", "someday") }
                run("clearWindow", clear)
            }
        }
    }

    fun newPeriod(node: Node, scheduled: () -> Unit) = show(ItemOver.NewPeriod(node.id, node.title, scheduled = scheduled))

    fun schedule(node: Node, change: ScheduleChange) {
        if (change == ScheduleChange.NewPeriod) show(ItemOver.NewPeriod(node.id, node.title))
        else act(node.id) { applySchedule(node.id, change) }
    }

    suspend fun applySchedule(id: String, change: ScheduleChange): Outcome? = failing {
        when (change) {
            is ScheduleChange.Window -> change.choice?.let { choice ->
                setWindow(id, choice).also { if (it is Outcome.Applied) atlas.relative.set(id, choice) }
            } ?: clearWindow(id)
            is ScheduleChange.Day -> change.date?.let { setWindow(id, WindowChoice("", "day", it.toString())) } ?: clearWindow(id)
            is ScheduleChange.Deadline -> run("setDeadline") { put("nodeId", id); put("deadline", change.date?.toString()) }
            ScheduleChange.NewPeriod -> error("New period needs a form")
        }
    }

    // --------------------------------------------------------------- links

    /** `web`: opens an address outside Atlas. A folder, a repository, or a thread is on another machine: there is nothing here to open. */
    fun follow(line: LinkLine, web: (String) -> Unit) {
        val target = line.target
        val ref = line.ref.orEmpty()
        when {
            target?.kind == "item" -> atlas.show(Opened.Item(target.id))
            target != null -> go(target.areaId, target.topicId ?: target.id.takeIf { target.kind == "topic" })
            line.kind == "url" && isWebAddress(ref) -> try {
                web(ref.trim())
            } catch (_: IllegalArgumentException) {
                atlas.opened.value?.let { refused = it to "No app on this phone opens that address." }
            }
        }
    }

    /** A related item is linked both ways, so both links go. */
    fun unlink(item: ItemShown.Item, linkId: String) {
        val links = item.detail.links
        val out = links.outgoing.find { it.link.id == linkId }?.link
        val twin = out?.takeIf { it.toKind == "node" }?.let { links.incoming.find { back -> back.link.toKind == "node" && back.link.fromNode == out.toRef }?.link }
        fun input(id: String) = buildJsonObject { put("linkId", id) }
        act(linkId) {
            atlas.batch("Remove a link", listOfNotNull(linkId, twin?.id).map { "removeLink" to input(it) })
        }
    }

    // ----------------------------------------------------------- the forms

    /** Opens a form with what was typed in it when it was closed. */
    private fun show(next: ItemOver) {
        if (saving) return
        val key = next.typed()?.first
        atlas.forms.onErased = { erased -> if (erased == key) closeOver() }
        review = key?.let { atlas.forms.review(it, next.starting()) }
        over = key?.let(atlas.forms::of)?.let(next::with) ?: next
    }

    var review by mutableStateOf<DraftReview?>(null)
        private set

    /** Each key in a form. The form shows its own; this is for when it is opened again. */
    fun typing(now: ItemOver) {
        val (key, values) = now.typed() ?: return
        atlas.forms.keep(key, now.starting()) { draft ->
            // “Use saved” may have cleared a failed attempt on this field since the editor opened.
            draft.copy(values = typedIn(now.starting(), values, draft.sent))
        }
    }

    /** What was typed is there when it is opened again. */
    fun closeOver() {
        atlas.forms.onErased = null
        review = null
        over = null
    }

    fun cancelOver() {
        over?.typed()?.let { (key) -> atlas.forms.drop(key) }
        closeOver()
    }

    /**
     * Saves a form. `tried` is the form as it was left: it shows what went
     * wrong, and opens again with the same words if it was closed meanwhile.
     */
    private fun save(tried: (problem: String?) -> ItemOver, done: () -> Unit = {}, work: suspend () -> Outcome?) {
        if (saving || review?.ready == false) return
        saving = true
        val form = tried(null)
        over = form
        val key = form.typed()?.first
        fun keep(problem: String?) = form.typed()?.let { (key, values) -> atlas.forms.keep(key, form.starting()) { it.copy(values = values, sent = form.sentNames(), problem = problem) } }
        keep(null)
        atlas.scope.launch {
            try {
                val outcome = failing(work)
                if (outcome is Outcome.Failed) {
                    over = tried(outcome.words)
                    keep(outcome.words)
                } else {
                    key?.let(atlas.forms::drop)
                    closeOver()
                    done()
                }
            } finally {
                saving = false
            }
        }
    }

    fun edit(form: ItemOver.Edit, now: Map<String, String>) {
        val sent = atlas.forms.of(form.key)?.sent.orEmpty()
        val changed = now.filter { (label, text) -> form.before[label] != text || label in sent }
        save({ form.copy(now = now, problem = it, sent = sent + changed.keys) }) { edited(form, changed) }
    }

    private suspend fun edited(form: ItemOver.Edit, changed: Map<String, String>): Outcome {
        val rename = changed[NAME]?.let { buildJsonObject { put("nodeId", form.nodeId); put("title", it) } }
        val fields = form.fields.filter { it.label in changed }
        val edit = if (fields.isEmpty() && NOTES !in changed) null else buildJsonObject {
            put("nodeId", form.nodeId)
            changed[NOTES]?.let { put("body", it) }
            if (fields.isNotEmpty()) putJsonObject("fields") {
                fields.forEach { field -> put(field.name, changed.getValue(field.label).let { if (it == "") JsonNull else JsonPrimitive(it) }) }
            }
        }
        return atlas.batch("Edit details", listOfNotNull(rename?.let { "renameNode" to it }, edit?.let { "editNode" to it }))
    }

    fun words(original: Original) = show(ItemOver.Wording(original.id, original.words))
    fun reword(form: ItemOver.Wording, text: String) {
        val sent = WORDS in atlas.forms.of(FormKey.words(form.thoughtId))?.sent.orEmpty()
        save({ form.copy(now = text, problem = it, sent = true) }) {
            if (text == form.before && !sent) null else run("editThought") { put("thoughtId", form.thoughtId); put("text", text) }
        }
    }

    fun wait(form: ItemOver.Waiting, reason: String) = save({ form.copy(reason = reason, problem = it) }) {
        run("setWaiting") { put("nodeId", form.nodeId); put("waitingOn", reason) }
    }

    fun move(form: ItemOver.Move, picked: Set<String>) = save({ form.copy(picked = picked, problem = it) }, { if (form.topic) moved(picked.single(), form.nodeId) }) {
        run("moveNode") { put("nodeId", form.nodeId); put("parentId", picked.single()) }
    }

    /** The other one stays. An item's sheet and an area's page go with what they were of, so the other's is the one to see afterwards. */
    fun merge(form: ItemOver.Merge, picked: Set<String>) = save({ form.copy(picked = picked, problem = it) }, {
        when (form.kind) {
            "item" -> atlas.show(Opened.Item(picked.single()))
            "area" -> moved(picked.single(), null)
        }
    }) {
        run("mergeNodes") { put("loserId", form.nodeId); put("survivorId", picked.single()) }
    }

    fun promote(form: ItemOver.Promote) = save({ form.copy(problem = it) }, ::close) {
        if (form.kind == "item") run("promoteItem") { put("itemId", form.nodeId) } else run("promoteTopic") { put("topicId", form.nodeId) }
    }

    /** What stands in the way is looked for again: the sheet may have been open a while. An area that became a topic has no page of its own any more, so the page is that of the area it went into. */
    fun demote(form: ItemOver.Demote, picked: Set<String>) = save({ form.copy(picked = picked, problem = it) }, { if (form.kind == "area") moved(picked.single(), form.nodeId) }) {
        val now = atlas.reads.demoted(fresh(form.nodeId))
        when {
            now.blocked -> Outcome.Failed(EngineError("items_must_move", now.words), uncertain = false)
            form.kind == "area" -> run("demoteArea") { put("areaId", form.nodeId); put("intoAreaId", picked.single()) }
            else -> run("demoteTopic") { put("topicId", form.nodeId); put("intoTopicId", picked.single()) }
        }
    }

    fun link(form: ItemOver.AddLink, kind: LinkKind, value: String) {
        val address = value.trim()
        fun tried(problem: String?) = form.copy(kind = kind, text = if (kind == LinkKind.Related) "" else value, problem = problem)
        addressProblem(kind, address)?.let {
            if (!saving) over = tried(it)
            return
        }
        save(::tried) {
            if (kind == LinkKind.Related) run("linkRelated") { put("nodeId", form.nodeId); put("otherId", value) }
            else atlas.forms.making(FormKey.link(form.nodeId), linkValues(kind, value)) { id ->
                atlas.run("addLink", buildJsonObject { put("fromNode", form.nodeId); put("toKind", if (kind == LinkKind.Url) "url" else "folder"); put("toRef", address) }, id)
            }
        }
    }

    /** Makes the period and schedules the item to it, as one change. Tried again with the same words, it never makes a second period. */
    fun makePeriod(form: ItemOver.NewPeriod, name: String, start: LocalDate, end: LocalDate) {
        val now = periodValues(name, start.toString(), end.toString())
        if (end < today) {
            if (!saving) {
                over = form.copy(now = now, problem = "Choose a period that ends today or later.")
                typing(over!!)
            }
            return
        }
        save({ form.copy(now = now, problem = it) }, form.scheduled) {
            val key = FormKey.periodFor(form.nodeId)
            var there = false
            val outcome = atlas.batch("Make a period and schedule to it", listOf(form.nodeId, name, start, end)) {
                suspend fun make() = atlas.forms.making(key, now) { run("createPeriod", JsonObject(now.mapValues { JsonPrimitive(it.value) }), it) }
                suspend fun periodOf(made: Outcome.Applied) = atlas.written(made.opId, "periods").first()
                val again = atlas.forms.of(key)?.attempt?.of == now
                var made = make()
                if (made is Outcome.Failed) return@batch
                var periodId = periodOf(made as Outcome.Applied)
                if (again && atlas.reads.answerOf(Queries.periods).none { it.id == periodId }) {
                    // Made by an earlier try and taken back since: this is another one.
                    atlas.forms.forget(key)
                    made = make()
                    if (made is Outcome.Failed) return@batch
                    periodId = periodOf(made as Outcome.Applied)
                }
                there = true
                setWindow(form.nodeId, WindowChoice(name, "period", periodId)) { call, input -> run(call, input) }
            }
            // Its own refusals are about the period's name and dates. Those of the scheduling say that the period is there.
            if (there) outcome.explained(SCHEDULING) else outcome
        }
    }

    // ------------------------------------------------------------- erasing

    /** With one original there is nothing to choose; with several, nothing starts chosen. */
    fun erase(originals: List<Original>) {
        val left = originals.filter { !it.erased }
        if (left.isNotEmpty()) show(ItemOver.Erase(left, left.singleOrNull()?.id))
    }

    /** Another thought has other matches, so nothing stays checked. */
    fun choose(form: ItemOver.Erase, thoughtId: String) = show(form.copy(chosen = thoughtId, checked = emptySet(), problem = null))
    fun check(form: ItemOver.Erase, places: Set<String>) = show(form.copy(checked = places))
    fun erase(form: ItemOver.Erase, thoughtId: String, also: List<JsonObject>) = save({ form.copy(problem = it) }) {
        run("scrubThought") { put("thoughtId", thoughtId); putJsonArray("also") { also.forEach { add(it) } } }
    }
}

/** The sheet for `atlas.opened`, over whatever screen is showing. */
@Composable
internal fun ItemSheets(items: Items) {
    val view by items.shown.collectAsStateWithLifecycle()
    LaunchedEffect(view) { items.settle(view) }
    val undoable by items.undoable.collectAsStateWithLifecycle()
    val undo = if (undoable != null && !items.undoing) items::undo else null
    val uris = LocalUriHandler.current
    val offer by items.offer.collectAsStateWithLifecycle()
    fun told(history: List<HistoryLine>) = history.map { line -> items.notUndone[line.id]?.let { line.copy(refusal = it) } ?: line }
    val ready = view as? View.Ready
    when (val shown = ready?.data) {
        is ItemShown.Item -> {
            val state = shown.state
            val id = shown.node.id
            ItemSheet(
                state.copy(row = state.row.copy(routineOffer = offer?.takeIf { it.node.id == id }?.let { one -> { yes -> items.answer(one, yes) } }), schedule = items.relative.into(state.schedule, id).copy(warning = items.refusal() ?: ready.stale), history = told(state.history)),
                ItemActions(
                    DetailActions(items::close, undo, { items.setPrivacy(Opened.Item(id), it) }, { thought -> state.originals.find { it.id == thought }?.let(items::words) },
                        { items.erase(state.originals) }, items::undoBatch),
                    open = { items.go(shown.node.areaId, it.takeIf { it == shown.node.topicId }) },
                    act = { items.act(shown, it) },
                    schedule = { items.schedule(shown.node, it) },
                    rhythm = { items.setRhythm(id, it) },
                    date = { items.setDate(id, it) },
                    yearly = { items.setYearly(id, it) },
                    doneDate = { items.logDone(id, it) },
                    follow = { items.follow(it, uris::openUri) },
                    unlink = { items.unlink(shown, it) },
                    changeType = { items.changeType(id, it) },
                ),
            )
        }
        is ItemShown.Thought -> {
            val original = shown.state.original
            ThoughtSheet(shown.state.copy(history = told(shown.state.history), problem = items.refusal() ?: ready.stale), DetailActions(items::close, undo, { items.setPrivacy(Opened.Thought(original.id), it) },
                { items.words(original) }, { items.erase(listOf(original)) }, items::undoBatch))
        }
        is ItemShown.Place, null -> Unit
    }
    items.over?.let { Over(items, it) }
}

@Composable
private fun Over(items: Items, over: ItemOver) {
    when (over) {
        is ItemOver.Edit -> EditSheet(
            EditorState("Edit ${over.type}", "Save changes", over.now, items.today,
                // A date stored as other words stays text: a calendar could not show it.
                dates = over.fields.filter { it.date && (it.text == "" || dayOrNull(it.text) != null) }.mapTo(HashSet()) { it.label },
                rhythm = over.fields.find { it.name == "rhythm" }?.label,
                review = items.review, kept = over.type == "area" || over.type == "topic", longText = setOf(NOTES), problem = over.problem, onDraft = { items.typing(over.copy(now = it)) }),
            items::closeOver, { items.edit(over, it) }, items::cancelOver)
        is ItemOver.Wording -> EditSheet(
            EditorState("Edit original thought", "Save wording", mapOf(WORDS to over.now), items.today, longText = setOf(WORDS),
                review = items.review, hint = "Earlier wording stays in History.", problem = over.problem, onDraft = { items.typing(over.copy(now = it.getValue(WORDS))) }),
            items::closeOver, { items.reword(over, it.getValue(WORDS)) }, items::cancelOver)
        is ItemOver.Waiting -> {
            val people by items.people.collectAsStateWithLifecycle()
            WaitingSheet(WaitingState(people, over.reason, over.problem, items.review != null) { items.typing(over.copy(reason = it)) }, items::closeOver, { items.wait(over, it) }, items::cancelOver)
        }
        is ItemOver.NewPeriod -> PeriodEditor(
            periodDays(over.now).let { (start, end) ->
                PeriodEditorState(items.today, periodName(over.now), start, end, forItem = over.title, problem = over.problem, review = items.review,
                    onDraft = { name, from, to -> items.typing(over.copy(now = periodValues(name, from?.toString(), to?.toString()))) })
            },
            items::closeOver, archive = {}, { name, start, end -> items.makePeriod(over, name, start, end) }, items::cancelOver)
        is ItemOver.Move -> Places(items) { places, failed ->
            val options = if (over.topic) places.areas else places.topics
            ChooseSheet(ChooseState(if (over.topic) "Move to another area" else "Move to a topic", "Move",
                options.filter { it.id != over.parentId }.map { it.destination(over.hiddenByParent) }, over.title, picked = over.picked, problem = over.problem ?: failed),
                items::closeOver) { items.move(over, it) }
        }
        is ItemOver.Merge -> Places(items) { places, failed ->
            ChooseSheet(ChooseState("Merge “${over.title}” into…", "Merge", places.of(over.kind).filter { it.id != over.nodeId },
                "The selected ${over.kind} keeps its name and location. Both sets of original thoughts, counts, list entries and ${if (over.kind == "item") "notes" else "contents"} come together there.",
                picked = over.picked, problem = over.problem ?: failed), items::closeOver) { items.merge(over, it) }
        }
        is ItemOver.AddLink -> Places(items) { places, failed ->
            LinkSheet(LinkEditorState(places.items.filter { it.id != over.nodeId }, over.kind, over.problem ?: failed, over.text, items.review != null) { kind, text -> items.typing(over.copy(kind = kind, text = text)) },
                items::closeOver, { kind, value -> items.link(over, kind, value) }, items::cancelOver)
        }
        is ItemOver.Promote -> LevelSheet(
            LevelState("Make “${over.title}” ${if (over.kind == "item") "a topic" else "an area"}?", over.problem ?: over.effects,
                if (over.kind == "item") "Make topic" else "Make area", blocked = over.problem != null),
            items::closeOver) { items.promote(over) }
        is ItemOver.Demote -> {
            val question = "Make “${over.title}” ${if (over.kind == "area") "a topic" else "an item"}?"
            val submit = if (over.kind == "area") "Make topic" else "Make item"
            if (over.blocked) LevelSheet(LevelState(question, over.effects, submit, blocked = true), items::closeOver) {}
            else Places(items) { places, failed ->
                ChooseSheet(ChooseState(question, submit, places.of(over.kind).filter { it.id != over.nodeId }, over.effects, picked = over.picked, problem = over.problem ?: failed),
                    items::closeOver) { items.demote(over, it) }
            }
        }

        is ItemOver.Erase -> {
            val found = over.chosen?.let { id -> remember(id) { items.traces(id) }.collectAsStateWithLifecycle(null).value }?.takeIf { it.thoughtId == over.chosen }
            // Matches that may be out of date are not offered: what they name could have changed.
            val traces = found?.read?.data?.takeIf { found.read.error == null }
            val secret = over.originals.find { it.id == over.chosen }?.words.orEmpty()
            EraseSheet(EraseState(over.originals, over.chosen, traces?.map { lineOf(it, secret, found.hidden) }, over.checked, over.problem ?: found?.read?.error?.message),
                items::closeOver, { items.choose(over, it) }, { items.check(over, it) }) { thoughtId, checked ->
                items.erase(over, thoughtId, traces.orEmpty().map { it.ref }.filter { it.toString() in checked })
            }
        }
    }
}

private const val WORDS = "Your words"

/** The sheet comes once there is something to choose from, so it does not say "No matches" first. */
@Composable
private fun Places(items: Items, show: @Composable (ItemPlaces, failed: String?) -> Unit) {
    val places by items.places.collectAsStateWithLifecycle()
    when (val view = places) {
        View.Loading -> Unit
        is View.Failed -> show(ItemPlaces(), view.why)
        is View.Ready -> show(view.data, null)
    }
}

