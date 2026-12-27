package app.atlas.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.SaveableStateHolder
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalUriHandler
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import java.time.LocalDate
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.emitAll
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.mapLatest
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

/** Where the user is in Areas. An area's page lies over the cards or the tree it was opened from. */
internal data class AreasPlace(
    val tree: Boolean = false,
    val page: String? = null,
    /** The tree's level: neither is the areas, `area` alone its topics, both the topic's items. */
    val area: String? = null,
    val topic: String? = null,
    val selection: Set<String>? = null,
    val ordering: Boolean = false,
    /** The topic the page was opened for, until the page has moved to it. */
    val at: String? = null,
    /** The page was come to from elsewhere: Back does not go up from it but returns there. */
    val followed: Boolean = false,
) {
    /** The screen this is, whatever is selected on it. */
    val spot get() = AreasPlace(tree, page, area, topic)

    /** The area whose contents are needed. */
    val wanted get() = page ?: area.takeIf { tree }
    val level get() = when {
        page != null -> 1
        !tree || area == null -> 0
        topic == null -> 1
        else -> 2
    }

    fun up(): AreasPlace? = when {
        selection != null || ordering -> copy(selection = null, ordering = false)
        page != null -> if (followed) null else copy(page = null, at = null)
        level == 2 -> copy(topic = null)
        level == 1 -> copy(area = null)
        else -> null
    }
}

/** One screen of Areas. `key` is whose scroll position it has, `level` how deep it is. */
internal sealed interface AreasShown {
    val key: String
    val level: Int

    data class Top(val state: AreasState, override val key: String, override val level: Int) : AreasShown
    data class Page(val state: AreaState) : AreasShown {
        override val key get() = "page ${state.id}"
        override val level get() = 1
    }
}

/** What these screens ask for whose sheet is not theirs: the item's sheets, the list editor, and the period editor. */
internal sealed interface AreasAsk {
    /** `Edit`, `Promote`, `Demote`, `Merge`, `Wait`, or `AddLink`, for an area or a topic. */
    data class OfNode(val id: String, val action: NodeAction) : AreasAsk

    /** `Move` or `List`, for the items selected. When it is done, `Areas.endSelection`. */
    data class OfSelection(val nodes: List<Node>, val action: BulkAction) : AreasAsk
    data class NewPeriod(val topicId: String) : AreasAsk
    data class Words(val original: Original) : AreasAsk
    data class UndoBatch(val batchId: String) : AreasAsk
    data class OpenList(val id: String) : AreasAsk

    /** A link to an area, or to a topic in it. */
    data class Visit(val areaId: String, val topicId: String?) : AreasAsk
}

/** What is shown, and the place it is of: not yet the one asked for while that is read. */
internal class AreasSeen(private val place: AreasPlace, val view: View<AreasShown>) {
    fun isOf(now: AreasPlace) = place.spot == now.spot && (now.at == null || now.at == place.at)
}

/** The sheet for a new area, or for a new topic of `area`. */
internal data class AreaDraft(val area: Choice?, val forCapture: Boolean, val name: String = "", val problem: String? = null, val kind: String? = null, val reference: Boolean = false, val restored: Boolean = false) {
    val key get() = if (area == null) FormKey.AREA else FormKey.topic(area.id)
}

private const val AREA_KIND = "kind"
private const val AREA_REFERENCE = "reference"
private fun NewNode.values() = mapOf(NAME to title, AREA_KIND to kind.orEmpty(), AREA_REFERENCE to reference.toString())

/** The form as it opens with nothing kept of it. */
private fun AreaDraft.blank() = NewNode("", area?.id, if (area == null) AREA_STARTERS.keys.first() else null, false).values()

/**
 * The Areas destination: the cards, the tree one level at a time, and an
 * area's page. It keeps its place while the user looks at something else, and
 * nothing done here changes the place, but a new area opens and a deleted one
 * closes. The rules are those of `packages/web/src/views/areas.ts`,
 * `tree.ts`, and `actions.ts`.
 *
 * `reading` is for what is shown, and ends with the screens. `change` runs one
 * change for a row, to its end, and tells what went wrong with it.
 */
@OptIn(ExperimentalCoroutinesApi::class)
internal class Areas(private val atlas: Atlas, reading: CoroutineScope, private val change: (String, suspend () -> Outcome) -> Unit, private val ask: (AreasAsk) -> Unit) {
    private val now = MutableStateFlow(AreasPlace())
    val relative get() = atlas.relative
    val place: StateFlow<AreasPlace> = now

    /** Kept ready whatever screen is shown: the menu lists the areas too. */
    val cards: StateFlow<View<Map<String, List<AreaCard>>>> = atlas.reads.watch(AreaQueries.areas)
        .map { read -> viewOf(read) { grouped(read.data!!) } }
        .stateIn(reading, SharingStarted.Eagerly, View.Loading)

    private data class Read(val id: String?, val state: ReadState<WholeArea>)

    private val whole: StateFlow<Read> = now.map { it.wanted }.distinctUntilChanged()
        .flatMapLatest { id -> if (id == null) flowOf(Read(null, ReadState())) else atlas.reads.watch(AreaQueries.area(id)).map { Read(id, it) } }
        .stateIn(reading, SharingStarted.Eagerly, Read(null, ReadState()))

    /** The links of each project on the page, and what its window counts back from. The page does not wait for them. */
    private val links: StateFlow<Map<String, WithLinks>> = combine(now, whole) { place, read ->
        if (place.page == null) emptyList() else read.state.data?.run { topics + archivedTopics }.orEmpty().filter { it.topic.isProject == true }.map { it.topic.id }
    }.distinctUntilChanged().flatMapLatest { ids ->
        if (ids.isEmpty()) flowOf(emptyMap())
        else combine(ids.map { id -> atlas.reads.watch(AreaQueries.links(id)).map { id to it.data } }) { found ->
            found.mapNotNull { (id, links) -> links?.let { id to it } }.toMap()
        }
    }.stateIn(reading, SharingStarted.Eagerly, emptyMap())

    private val page = now.map { it.page }.distinctUntilChanged()

    /** The lists pinned to the area, by its id, each with how many entries it has. They come with the page, so it does not jump. Null until they are read. */
    private val pinned: Flow<Pair<String?, List<Pair<ListReads.Saved, Int>>?>> = whole.map { it.id }.distinctUntilChanged().flatMapLatest { id ->
        (if (id == null) flowOf(emptyList())
        else atlas.namedLists().map { read -> if (read.data == null && read.error == null) null else read.data.orEmpty().filter { it.areaId == id && it.archivedAt == null && it.kind != "system" } }.distinctUntilChanged().flatMapLatest { lists ->
            when {
                lists == null -> flowOf(null)
                lists.isEmpty() -> flowOf(emptyList())
                else -> combine(lists.map { atlas.reads.watch(ListReads.contents(it.id)) }) { found ->
                    if (found.any { it.data == null && it.error == null }) null else lists.zip(found).map { (list, read) -> list to read.data?.entries.orEmpty().size }
                }
            }
        }).map { id to it }
    }

    /** The engine's own signal, which comes a moment later than the page. */
    private val warnings: Flow<Warnings?> = page.flatMapLatest { id ->
        if (id == null) flowOf(null) else atlas.reads.watch(PlanQueries.warnings).map { it.data }
    }.distinctUntilChanged()

    /** Where the page's area and each of its topics came from, and what became of it, by id. Read once the page is there. */
    private val sources: StateFlow<Map<String, Sourced>> = page.flatMapLatest { id ->
        if (id == null) return@flatMapLatest flowOf(emptyMap())
        val format = atlas.reads.watch(Queries.settings).map { it.data }.distinctUntilChanged().map { now -> now?.let { Format(it.timezone, it.today) } }
        val read = whole.map { read -> if (read.id != id) emptyList() else read.state.data?.run { topics + archivedTopics }.orEmpty().map { it.topic.id } + id }
            .distinctUntilChanged().flatMapLatest { ids ->
                if (ids.isEmpty()) flowOf(emptyMap())
                else combine(ids.map { one -> atlas.reads.watch(AreaQueries.sources(one)).map {
                    // A failed optional read leaves the section empty, not loading forever.
                    one to (it.data ?: it.error?.let { NodeSources(emptyList(), emptyList()) })
                } }) { found -> found.mapNotNull { (one, data) -> data?.let { one to it } }.toMap() }
            }
        val batches = atlas.reads.batchesOf(read.map { all -> all.values.flatMap { it.history } })
        flow {
            emit(emptyMap())
            delay(SOURCES_AFTER_MS)
            emitAll(combine(format, read, batches, ::Triple).mapLatest { (format, read, batches) ->
                if (format == null) emptyMap()
                else withContext(Dispatchers.Default) {
                    read.filterValues { !it.history.waitingForBatches(batches) }.mapValues { (_, one) ->
                        Sourced(one.thoughts.map { originalOf(it, one.history, format) }, historyOf(one.history, batches, format, one.mergedFrom),
                            one.mergedFrom, format.logDays(one.routineLog))
                    }
                }
            })
        }
    }.stateIn(reading, SharingStarted.Eagerly, emptyMap())

    /** What a project's window can count back from. */
    private val anchors: Flow<List<EntryLine>?> = page.flatMapLatest { id -> if (id == null) flowOf(emptyList()) else atlas.anchors() }

    private class Beside(val pinned: Pair<String?, List<Pair<ListReads.Saved, Int>>?>, val warnings: Warnings?, val asked: Set<String>, val anchors: List<EntryLine>?)

    private val area: Flow<Pair<String?, View<AreaState>>> = combine(atlas.rows, whole, links, combine(pinned, warnings, atlas.projectsAsked.ids, anchors, ::Beside), sources) { rows, read, links, beside, sources ->
        val (of, lists) = beside.pinned
        read.id to if (lists == null || of != read.id) View.Loading else withRows(rows, read.state) { context ->
            areaOf(read.state.data!!, context, links, lists, beside.warnings, sources, beside.anchors) { id -> if (id in beside.asked) null else finishing.getOrPut(id) { { yes -> finished(id, yes) } } }
        }
    }

    /** How the question about each project answers. The same answer each time, so an equal page stays equal. */
    private val finishing = HashMap<String, (Boolean) -> Unit>()

    /** Whether a project is finished is asked once: not again after a no, nor when finishing it was taken back. */
    private fun finished(id: String, yes: Boolean) {
        if (!yes) return atlas.projectsAsked.add(id)
        change(id) { atlas.run("markDone", buildJsonObject { put("nodeId", id) }).also { if (it is Outcome.Applied) atlas.projectsAsked.add(id) } }
    }

    val seen: StateFlow<AreasSeen> = combine(now, cards, area) { place, cards, (id, area) ->
        AreasSeen(place, when {
            place.wanted == null -> cards.shaped { AreasShown.Top(AreasState(it, if (place.tree) treeOf(it).copy(reordering = place.ordering) else null, place.ordering), if (place.tree) "tree" else "cards", 0) }
            id != place.wanted -> View.Loading
            place.page != null -> area.shaped { state ->
                val held = state.topics.flatMapTo(HashSet()) { topic -> (topic.rows + topic.archive).map { it.id } }
                AreasShown.Page(state.copy(visitTopicId = place.at, openTopicSettings = state.topics.any { it.id == place.at && it.project }, selection = place.selection?.intersect(held), reordering = place.ordering))
            }
            else -> area.shaped { levelOf(it, place) }
        })
    }.let { heard ->
        // The last screen stays up while the next one is read, so nothing blinks.
        var last: AreasSeen? = null
        heard.map { seen ->
            if (seen.view is View.Ready) last = seen
            if (seen.view is View.Loading) last ?: seen else seen
        }
    }.stateIn(reading, SharingStarted.Eagerly, AreasSeen(AreasPlace(), View.Loading))
    val shown: StateFlow<View<AreasShown>> = seen.map { it.view }.stateIn(reading, SharingStarted.Eagerly, View.Loading)

    var draft by mutableStateOf<AreaDraft?>(null)
        private set

    /** Refused while another of these sheets was open: it comes when that one is closed. */
    private var behind: AreaDraft? = null
    var scheduling by mutableStateOf<BulkScheduleState?>(null)
        private set

    // ------------------------------------------------------------- where the user is

    /** An area's page, from anywhere, at one of its topics if one is given. */
    fun openArea(id: String, topicId: String? = null, followed: Boolean = false) = now.update { it.copy(page = id, selection = null, ordering = false, at = topicId, followed = followed) }

    /** The current page is as one opened here: there is nowhere to return to from it. */
    fun settle() = now.update { it.copy(followed = false, ordering = false) }

    /** The user came back, and it is not known yet whether what they were at is still there. */
    private var returned = false

    fun restore(place: AreasPlace) {
        returned = true
        now.value = place.copy(at = null)
        stillThere(whole.value)
    }

    init {
        reading.launch { whole.collect(::stillThere) }
    }

    private fun stillThere(read: Read) {
        if (!returned || read.id == null || read.id != now.value.wanted) return
        val (tree, error) = read.state
        // It was merged into another one, deleted, or made a topic.
        val gone = error?.code in GONE || tree != null && tree.area.id != read.id
        if (gone || tree != null && error == null) returned = false
        if (gone) home()
    }

    /** The page is at the topic it was opened for. */
    fun arrived() = now.update { it.copy(at = null) }

    fun back() = now.update { it.up() ?: it }

    /** Areas chosen again in the navigation: the top of it. */
    fun home() = now.update { AreasPlace(tree = it.tree) }

    fun endSelection(added: Set<String>? = null) = now.update { state -> state.copy(selection = added?.let { state.selection?.minus(it) }) }

    val actions = AreaActions(
        tree = { on -> now.update { it.copy(tree = on, ordering = false) } },
        create = { begin(AreaDraft(null, forCapture = false)) },
        open = ::open,
        backTo = { level -> now.update { it.copy(area = it.area.takeIf { level > 0 }, topic = it.topic.takeIf { level > 1 }, ordering = false) } },
        finish = ::finish,
        order = ::order,
        shift = ::shift,
    )

    /** What was pressed in the cards or in the tree: an area, a topic, or an item. */
    private fun open(id: String) {
        when {
            !now.value.tree -> openArea(id)
            (cards.value as? View.Ready)?.data.orEmpty().values.any { group -> group.any { it.id == id } } -> now.update { it.copy(area = id, topic = null, ordering = false) }
            whole.value.state.data?.topics.orEmpty().any { it.topic.id == id } -> now.update { it.copy(topic = id, ordering = false) }
            else -> atlas.show(Opened.Item(id))
        }
    }

    private fun order(on: Boolean) = now.update { it.copy(ordering = on, selection = null) }

    fun pageActions(openUri: (String) -> Unit) = AreaPageActions(
        all = { now.update { it.copy(page = null, selection = null, ordering = false) } },
        createTopic = { whole.value.state.data?.area?.let { begin(AreaDraft(Choice(it.id, it.title), forCapture = false)) } },
        tree = { now.update { AreasPlace(tree = true, area = it.page) } },
        open = { atlas.show(Opened.Item(it)) },
        reference = { on -> now.value.page?.let { id -> run(id, "setAreaState") { put("areaId", id); put("areaState", if (on) "reference" else "current") } } },
        privacy = { id, readable -> run(id, "editNode") { put("nodeId", id); if (readable) put("privacy", JsonNull) else put("privacy", "none") } },
        project = { id, on -> run(id, "setProject") { put("topicId", id); put("isProject", on) } },
        schedule = ::schedule,
        act = ::act,
        finish = ::finish,
        follow = { follow(it, openUri) },
        unlink = ::unlink,
        selection = SelectionActions(
            select = { on -> now.update { it.copy(selection = if (on) emptySet() else null, ordering = false) } },
            pick = { id -> now.update { it.copy(selection = it.selection?.let { picked -> if (id in picked) picked - id else picked + id }) } },
            bulk = ::bulk,
        ),
        order = ::order,
        shift = ::shift,
        openList = { ask(AreasAsk.OpenList(it)) },
        editWords = { id -> sources.value.values.firstNotNullOfOrNull { one -> one.originals.find { it.id == id } }?.let { ask(AreasAsk.Words(it)) } },
        undoBatch = { ask(AreasAsk.UndoBatch(it)) },
    )

    // ------------------------------------------------------------- changes

    private fun run(id: String, name: String, input: JsonObjectBuilder.() -> Unit) = change(id) { atlas.run(name, buildJsonObject(input)) }

    private fun finish(row: Row) = change(row.id) { atlas.toggleDone(row) }

    private fun schedule(id: String, what: ScheduleChange) {
        when (what) {
            is ScheduleChange.Window -> change(id) {
                settle("Clear a slipped window", listOf(windowCall(id, what.choice))).also { if (it is Outcome.Applied && what.choice != null) atlas.relative.set(id, what.choice) }
            }
            is ScheduleChange.Day -> change(id) { settle("Clear a slipped window", listOf(windowCall(id, what.date?.let { WindowChoice("", "day", it.toString()) }))) }
            is ScheduleChange.Deadline -> run(id, "setDeadline") { put("nodeId", id); put("deadline", what.date?.toString()) }
            ScheduleChange.NewPeriod -> ask(AreasAsk.NewPeriod(id))
        }
    }

    private fun act(id: String, action: NodeAction) {
        when (action) {
            NodeAction.Archive -> change(id) { settle("Archive 1 thing", listOf(on("archiveNode", id))) }
            NodeAction.Restore -> run(id, "restoreNode") { put("nodeId", id) }
            NodeAction.Resume -> run(id, "reopen") { put("nodeId", id) }
            NodeAction.Delete -> change(id) {
                val outcome = atlas.run("trashNode", buildJsonObject { put("nodeId", id) })
                // An area in the trash has no page.
                if (outcome is Outcome.Applied) now.update { if (it.page == id) it.copy(page = null, selection = null, ordering = false) else it }
                outcome
            }
            else -> ask(AreasAsk.OfNode(id, action))
        }
    }

    private fun bulk(action: BulkAction) {
        val state = ((shown.value as? View.Ready)?.data as? AreasShown.Page)?.state ?: return
        // In the order shown.
        val ids = state.topics.flatMap { it.rows + it.archive }.map { it.id }.filter { it in state.selection.orEmpty() }
        if (ids.isEmpty()) return
        when (action) {
            BulkAction.Schedule -> (atlas.rows.value as? View.Ready)?.data?.let {
                chosen = ids
                scheduling = BulkScheduleState(ids.size, it.windows, LocalDate.parse(it.format.today))
            }
            BulkAction.Archive -> together { settle("Archive ${things(ids)}", ids.map { on("archiveNode", it) }) }
            BulkAction.Delete -> together { atlas.batch("Move ${things(ids)} to the trash", ids.map { on("trashNode", it) }) }
            BulkAction.Move, BulkAction.List, BulkAction.Next -> {
                val held = whole.value.state.data?.run { topics + archivedTopics }.orEmpty().flatMap { it.items + it.archivedItems }.associate { it.node.id to it.node }
                ask(AreasAsk.OfSelection(ids.mapNotNull(held::get), action))
            }
        }
    }

    /** What the sheet for the selection was opened on. */
    private var chosen = emptyList<String>()

    private var schedulingNow = false

    fun stopScheduling() {
        scheduling = null
    }

    /** The sheet stays until it is done. A refusal is said in it, and it comes back for that if it was closed. */
    fun scheduleSelected(choice: WindowChoice) {
        val ids = chosen
        val sheet = scheduling?.copy(problem = null) ?: return
        if (schedulingNow) return
        schedulingNow = true
        scheduling = sheet
        atlas.scope.launch {
            try {
                when (val outcome = settle("Schedule ${things(ids)}", ids.map { windowCall(it, choice) })) {
                    is Outcome.Applied -> {
                        scheduling = null
                        endSelection()
                    }
                    is Outcome.Failed -> {
                        chosen = ids
                        scheduling = sheet.copy(problem = said(outcome))
                    }
                }
            } finally {
                schedulingNow = false
            }
        }
    }

    /** One change of the whole selection at a time. It stays selected when something was not done. */
    private fun together(work: suspend () -> Outcome) = change("selection") {
        work().also { if (it is Outcome.Applied) endSelection() }
    }

    /**
     * The one way a window changes and a thing is archived. Doing so to a
     * slipped thing answers its slip, which core counts in `resolveSlip`
     * alone, so the call becomes that (`packages/web/src/views/slips.ts`).
     * Core has no "no window" answer: clearing a slipped window is Someday,
     * then the clear.
     */
    private suspend fun settle(summary: String, calls: List<Call>): Outcome {
        val asked = calls.map { it.second.getValue("nodeId").jsonPrimitive.content }
        val slipped = try {
            asked.chunked(AreaQueries.NODES_AT_ONCE).flatMap { atlas.reads.answerOf(AreaQueries.nodes(it)).entries }.filter { it.value.slipped }.mapTo(HashSet()) { it.key }
        } catch (error: EngineError) {
            return Outcome.Failed(error, uncertain = false) // Nothing has run.
        }
        val counted = calls.zip(asked).flatMap { (call, id) ->
            fun answer(kind: String, window: JsonObject? = null) = "resolveSlip" to buildJsonObject {
                put("nodeId", id)
                putJsonObject("decision") { put("kind", kind); if (window != null) put("window", window) }
            }
            val window = call.second["window"] as? JsonObject
            when {
                id !in slipped -> listOf(call)
                call.first == "archiveNode" -> listOf(answer("archive"))
                window == null -> listOf(answer("someday"), call)
                window.getValue("kind").jsonPrimitive.content == "someday" -> listOf(answer("someday"))
                else -> listOf(answer("new_window", window))
            }
        }
        val outcome = atlas.batch(summary, counted)
        // The words of `BY_ACTION.schedule` in `packages/web/src/views/refusals.ts`. A window before another thing's date can be refused for that thing.
        val relative = calls.any { (_, input) -> (input["window"] as? JsonObject)?.get("kind")?.jsonPrimitive?.content == "relative" }
        return if (outcome is Outcome.Failed && outcome.error.code == "invalid_input" && !relative) outcome.worded("That date has already passed. Choose a later one.") else outcome
    }

    /** Each press waits for the one before it and goes by the order as it then is, so quick presses each move it one place. */
    private val turns = Mutex()

    private fun shift(id: String, by: Int) {
        val areaId = now.value.wanted
        change("move ${ulid()}") {
            turns.withLock {
                val order = try {
                    if (areaId == null) {
                        // The three sections stay distinct, just as in the menu.
                        grouped(atlas.reads.answerOf(AreaQueries.areas)).values.firstOrNull { group -> group.any { it.id == id } }.orEmpty().map { it.id }
                    } else {
                        val area = atlas.reads.answerOf(AreaQueries.area(areaId))
                        val topics = area.topics + area.archivedTopics
                        val groups = listOf(area.topics, area.archivedTopics).map { group -> group.map { it.topic.id } } +
                            topics.flatMap { listOf(it.items, it.archivedItems) }.map { group -> group.map { it.node.id } }
                        groups.find { id in it }.orEmpty()
                    }
                } catch (error: EngineError) {
                    return@withLock Outcome.Failed(error, uncertain = false)
                }
                val beside = order.getOrNull(order.indexOf(id) + by)
                if (id !in order || beside == null) return@withLock Outcome.Applied(null, "") // It is at the end already.
                atlas.run("reorderNode", buildJsonObject { put("nodeId", id); putJsonObject("place") { put(if (by < 0) "before" else "after", beside) } })
            }
        }
    }

    // ------------------------------------------------------------- links

    private fun follow(line: LinkLine, openUri: (String) -> Unit) {
        val target = line.target
        val ref = line.ref.orEmpty()
        when {
            target?.kind == "item" -> atlas.show(Opened.Item(target.id))
            target != null -> ask(AreasAsk.Visit(target.areaId, target.topicId ?: target.id.takeIf { target.kind == "topic" }))
            // Only an address that is safe to open is opened, as on the web. A folder is on another machine: its path is shown.
            line.kind == "url" && isWebAddress(ref) -> try {
                openUri(ref.trim())
            } catch (_: IllegalArgumentException) {
                atlas.notices.trySend(ref) // No app here opens web addresses.
            }
            else -> atlas.notices.trySend(ref)
        }
    }

    /** Two related things are linked both ways, so both links go. */
    private fun unlink(id: String) = change(id) {
        val held = whole.value.state.data?.run { topics + archivedTopics }.orEmpty().map { it.links }.find { node -> node.outgoing.any { it.link.id == id } }
        val out = held?.outgoing?.find { it.link.id == id }?.link
        val twin = if (out?.toKind != "node") null else held.incoming.find { it.link.toKind == "node" && it.link.fromNode == out.toRef }?.link
        atlas.batch("Remove a link", listOfNotNull(id, twin?.id).map { "removeLink" to buildJsonObject { put("linkId", it) } })
    }

    // --------------------------------------------------- a new area or topic

    /** From capture: the new place is the one chosen there, and what was typed waits underneath. */
    fun createFor(area: Choice?) = begin(AreaDraft(area, forCapture = true))

    /** With what was typed in it when it was closed. */
    private fun begin(blank: AreaDraft) {
        val kept = atlas.forms.of(blank.key)
        val now = blank.blank() + kept?.values.orEmpty()
        draft = blank.copy(restored = kept != null, name = now.getValue(NAME), problem = kept?.problem, kind = now.getValue(AREA_KIND).ifEmpty { null }, reference = now[AREA_REFERENCE] == "true")
    }

    private fun keep(form: AreaDraft, now: NewNode) = atlas.forms.keep(form.key, form.blank()) { it.copy(values = typedIn(form.blank(), now.values())) }

    /** Each key in the sheet. */
    fun typing(now: NewNode) {
        draft?.let { keep(it, now) }
    }

    private var creating = false

    /** What was typed is there when it is opened again, and what was sent goes out under the id it had: it is made once. */
    fun closeDraft() {
        draft = behind
        behind = null
    }

    fun cancelDraft() {
        draft?.let { atlas.forms.drop(it.key) }
        closeDraft()
    }

    fun create(node: NewNode) {
        val asked = draft ?: return
        if (creating) return
        creating = true
        keep(asked, node)
        atlas.scope.launch {
            try {
                val outcome = atlas.forms.making(asked.key, node.values()) { opId ->
                    if (node.areaId == null) atlas.run("createArea", buildJsonObject {
                        put("title", node.title.trim())
                        put("areaKind", node.kind)
                        put("areaState", if (node.reference) "reference" else "current")
                        put("starterTopics", true)
                    }, opId) else atlas.run("createTopic", buildJsonObject { put("areaId", node.areaId); put("title", node.title.trim()) }, opId)
                }
                if (outcome is Outcome.Failed) {
                    val problem = if (outcome.uncertain) "No answer came back, so this may have been saved. Trying again is safe: it is saved once." else outcome.error.message
                    if (atlas.forms.of(asked.key) == null) keep(asked, node)
                    atlas.forms.keep(asked.key) { it.copy(problem = problem) }
                    // The name stays, also when the sheet was closed meanwhile.
                    val refused = asked.copy(name = node.title, problem = problem, kind = node.kind, reference = node.reference)
                    if (draft == null || draft?.key == asked.key) draft = refused else behind = refused
                    return@launch
                }
                atlas.forms.drop(asked.key)
                if (draft?.key != asked.key) return@launch
                val placing = asked.forCapture && node.areaId != null
                if (!placing) draft = null
                val id = try {
                    atlas.reads.answerOf(Queries.written((outcome as Outcome.Applied).opId, "nodes")).firstOrNull()?.entityId
                } catch (_: EngineError) {
                    null // It was made, and is in its list.
                }
                if (placing && draft?.key != asked.key) return@launch
                when {
                    id == null -> Unit
                    asked.forCapture -> atlas.capture.run {
                        choose(state.value.choice.copy(areaId = node.areaId ?: id, topicId = id.takeIf { node.areaId != null }))
                        if (placing) {
                            placeInTopic(id)
                            // Keep the form above capture until it closes or has a refusal to show.
                            state.first { !it.busy }
                        }
                    }
                    node.areaId == null -> openArea(id)
                }
                if (placing && draft?.key == asked.key) draft = null
            } finally {
                creating = false
            }
        }
    }
}

// ----------------------------------------------------------------- shapes

/** After the page is drawn, so that reading them holds nothing up. */
private const val SOURCES_AFTER_MS = 400L

/** What the engine says of an area that is no area any more. */
private val GONE = setOf("not_found", "is_trashed", "wrong_kind")

/** Where an area or a topic came from, and what became of it, ready to show. */
private class Sourced(
    val originals: List<Original>, val history: List<HistoryLine>, val merged: List<MergedNode>,
    val routineLog: List<String>,
)

internal fun <T, R> View<T>.shaped(make: (T) -> R): View<R> = when (this) {
    is View.Loading -> this
    is View.Failed -> this
    is View.Ready -> View.Ready(make(data), stale)
}

private fun things(ids: List<String>) = if (ids.size == 1) "1 thing" else "${ids.size} things"
private fun on(name: String, id: String): Call = name to buildJsonObject { put("nodeId", id) }

private fun windowCall(id: String, choice: WindowChoice?): Call =
    if (choice == null) on("clearWindow", id) else "setWindow" to buildJsonObject { put("nodeId", id); put("window", windowJson(choice)) }

/** The group the menu's number of areas leaves out. */
internal const val ARCHIVED = "Archived"

/** Archived is a flag, not a state: an archived area returns to its own group when it is restored. */
private fun grouped(areas: List<AreaListed>): Map<String, List<AreaCard>> {
    val groups = linkedMapOf<String, MutableList<AreaCard>>("Current" to mutableListOf(), "Reference" to mutableListOf(), ARCHIVED to mutableListOf())
    for ((area, counts) in areas) groups.getValue(if (area.archivedAt != null) ARCHIVED else if (area.areaState == "reference") "Reference" else "Current") +=
        AreaCard(area.id, area.title, area.body.orEmpty(), counts.topics, counts.items, counts.open, counts.scheduled, counts.slipped, area.effectivePrivacy == "none")
    return groups.filterValues { it.isNotEmpty() }
}

private fun treeOf(groups: Map<String, List<AreaCard>>) = TreeState(emptyList(), groups.mapValues { (_, areas) -> areas.map { TreeEntry(it.id, it.title, it.topics, it.private) } })

/** The tree below the areas: the area's current topics, or the chosen topic's items. A topic that is gone leaves the topics showing. */
private fun levelOf(area: AreaState, place: AreasPlace): AreasShown {
    val current = area.topics.filter { !it.archived }
    val topic = current.find { it.id == place.topic }
    val home = Choice(area.id, area.title)
    val tree = if (topic != null) TreeState(listOf(home, Choice(topic.id, topic.title)), emptyMap(), topic.rows, place.ordering)
    else TreeState(listOf(home), if (current.isEmpty()) emptyMap() else mapOf("" to current.map { TreeEntry(it.id, it.title, it.rows.size, !it.privacy.readable, it.project) }), reordering = place.ordering)
    return AreasShown.Top(AreasState(emptyMap(), tree), if (topic == null) "tree ${area.id}" else "tree ${topic.id}", if (topic == null) 1 else 2)
}

/** On coming back to a page, the merged nodes, the original thoughts, and the history on it are read again, later than the rest. Those it had stay until then, so nothing under them moves. */
private fun AreasShown.after(last: AreasShown): AreasShown {
    if (this !is AreasShown.Page || last !is AreasShown.Page || state.id != last.state.id || !state.loadingSources && state.topics.none { it.loadingSources }) return this
    val was = last.state
    val before = was.topics.associateBy { it.id }
    val own = if (!state.loadingSources || was.loadingSources) state else state.copy(
        crowded = was.crowded, merged = was.merged, routineLog = was.routineLog, originals = was.originals,
        history = was.history, loadingSources = false)
    return AreasShown.Page(own.copy(topics = state.topics.map { topic ->
        val old = before[topic.id]
        if (old == null || !topic.loadingSources || old.loadingSources) topic else topic.copy(
            merged = old.merged, routineLog = old.routineLog, originals = old.originals,
            history = old.history, loadingSources = false)
    }))
}

private fun areaOf(whole: WholeArea, context: RowContext, links: Map<String, WithLinks>, pinned: List<Pair<ListReads.Saved, Int>>, warnings: Warnings?, sources: Map<String, Sourced>, anchors: List<EntryLine>?, finishing: (id: String) -> ((Boolean) -> Unit)?): AreaState {
    val area = whole.area
    val single = warnings?.singleItemTopics.orEmpty().mapTo(HashSet()) { it.topic.id }
    return AreaState(
        id = area.id,
        title = area.title,
        description = area.body.orEmpty(),
        fields = context.format.keptFields(area.fields),
        routineLog = sources[area.id]?.routineLog.orEmpty(),
        links = whole.links.lines(),
        merged = context.merged(sources[area.id]?.merged.orEmpty()),
        kind = area.areaKind.orEmpty(),
        reference = area.areaState == "reference",
        privacy = Privacy(area.effectivePrivacy != "none"),
        topics = (whole.topics + whole.archivedTopics).map { topicOf(it, area, it.topic.id in single, context, links[it.topic.id], sources[it.topic.id], anchors, finishing) },
        archived = area.archivedAt != null,
        pinned = pinned.map { (list, entries) ->
            EntryLine(list.id, list.title, "Pinned to ${area.title} · ${list.made(context)} · $entries " + if (entries == 1) "entry" else "entries", private = area.effectivePrivacy == "none")
        },
        crowded = warnings?.crowdedAreas?.any { it.area.id == area.id } == true,
        originals = sources[area.id]?.originals.orEmpty(),
        history = sources[area.id]?.history.orEmpty(),
        loadingSources = area.id !in sources,
    )
}

private fun topicOf(entry: AreaTopic, area: AreaNode, single: Boolean, context: RowContext, links: WithLinks?, sources: Sourced?, anchors: List<EntryLine>?, finishing: (id: String) -> ((Boolean) -> Unit)?): TopicState {
    val topic = entry.topic
    val row = context.row(topic)
    val project = topic.isProject == true
    return TopicState(
        id = topic.id,
        title = topic.title,
        privacy = Privacy(topic.effectivePrivacy != "none", area.title.takeIf { area.privacy == "none" }),
        rows = entry.items.map { context.row(it.node) },
        singleItem = single,
        project = project,
        schedule = if (project && !row.done) scheduleOf(topic, context, links?.anchor, anchors) else null,
        summary = if (project) summaryOf(row) else null,
        archived = topic.archivedAt != null,
        links = entry.links.lines(),
        notes = topic.body,
        fields = context.format.keptFields(topic.fields, topic = true),
        routineLog = sources?.routineLog.orEmpty(),
        merged = context.merged(sources?.merged.orEmpty()),
        waiting = row.waiting,
        archive = entry.archivedItems.map { context.row(it.node) },
        originals = sources?.originals.orEmpty(),
        history = sources?.history.orEmpty(),
        loadingSources = sources == null,
        finishOffer = if (entry.mayBeFinished) finishing(topic.id) else null,
    )
}

/** A project's window or what it waits on, and its deadline, in the words of the rows' own badges. */
private fun summaryOf(row: Row): String? = listOfNotNull(
    row.waiting ?: row.window?.let { if (row.slipped) "Slipped · $it" else it },
    row.deadline?.let { if (row.overdue) "Overdue · $it" else "Due $it" },
).joinToString(" · ").ifEmpty { null }

internal fun scheduleOf(node: Node, context: RowContext, anchor: Node?, anchors: List<EntryLine>?): ScheduleState {
    val choices = context.windows
    val value = when (node.windowKind) {
        "week" -> node.effectiveStart
        "month" -> node.effectiveStart?.take(7)
        "period" -> node.periodId
        else -> ""
    }
    return ScheduleState(
        choices = choices,
        today = LocalDate.parse(context.format.today),
        selected = relativeOf(node, anchor ?: context.anchor(node)) ?: choices.find { it.kind == node.windowKind && it.value == value },
        day = node.effectiveStart?.takeIf { node.windowKind == "day" }?.let(LocalDate::parse),
        deadline = node.deadline?.let(LocalDate::parse),
        anchors = anchors?.filter { it.id != node.id },
    )
}

// ----------------------------------------------------------------- screens

/** Areas as the frame holds it: the place in it and how far each screen was scrolled outlive a look at another destination. */
internal class AreasHost(val areas: Areas, val scrolls: SaveableStateHolder) {
    private val owners = HashMap<String, Int>()

    /** Whose scroll position it is. The same page can be on the trail and open again: the second has one of its own. */
    fun nameOf(key: String, at: Station): String {
        val owner = owners[key]
        if (owner != null && owner != at.id && at.trail?.holds(owner) == true) return "$key @${at.id}"
        owners[key] = at.id
        return key
    }
}

/** For what is read as long as the screens are there. */
@Composable
internal fun rememberReading(atlas: Atlas): CoroutineScope {
    val reading = remember(atlas) { CoroutineScope(atlas.scope.coroutineContext + Job(atlas.scope.coroutineContext[Job])) }
    DisposableEffect(reading) { onDispose { reading.cancel() } }
    return reading
}

@Composable
internal fun rememberHost(areas: Areas): AreasHost {
    val scrolls = rememberSaveableStateHolder()
    return remember(areas) { AreasHost(areas, scrolls) }
}

@Composable
internal fun AreasDestination(host: AreasHost, notUndone: Map<String, String>, retry: () -> Unit) {
    val areas = host.areas
    val at = LocalStation.current
    val seen = areas.seen.current()
    val place = areas.place.current()
    val uris = LocalUriHandler.current
    val page = remember(areas, uris) { areas.pageActions(uris::openUri) }
    BackHandler(at.here && place.up() != null) { areas.back() }
    when (val view = asLeft(seen.view, seen.isOf(place), AreasShown::after) ?: return) {
        is View.Ready -> Page(view, retry) {
            val screen = view.data
            val name = remember(screen.key) { host.nameOf(screen.key, at) }
            // A screen that was gone up from, or returned from, starts at its top when it is opened again. One only looked away from does not.
            DisposableEffect(name) {
                onDispose { if (at.gone || areas.place.value.level < screen.level) host.scrolls.removeState(name) }
            }
            host.scrolls.SaveableStateProvider(name) {
                when (screen) {
                    is AreasShown.Top -> AreasScreen(screen.state, areas.actions)
                    is AreasShown.Page -> {
                        // The page itself goes to the topic it was opened for. After that, the same topic can be asked for again.
                        LaunchedEffect(screen.key, screen.state.visitTopicId) {
                            if (screen.state.visitTopicId == null) return@LaunchedEffect
                            withFrameNanos {}
                            areas.arrived()
                        }
                        fun told(history: List<HistoryLine>) = history.map { line -> notUndone[line.id]?.let { line.copy(refusal = it) } ?: line }
                        val drafts = screen.state.topics.map { topic -> topic.schedule?.let { areas.relative.of(topic.id) } }
                        val state = remember(screen.state, notUndone, drafts) {
                            screen.state.copy(history = told(screen.state.history), topics = screen.state.topics.map { topic ->
                                topic.copy(history = told(topic.history), schedule = topic.schedule?.let { areas.relative.into(it, topic.id) })
                            })
                        }
                        AreaPage(state, page)
                    }
                }
            }
        }
        else -> Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(pagePadding)) {
            Title("Areas")
            Space(16)
            Loaded(view, retry) {}
        }
    }
}

/** The areas under the frame's menu. */
@Composable
internal fun AreasInMenu(host: AreasHost, open: (String) -> Unit) {
    val cards by host.areas.cards.collectAsStateWithLifecycle()
    AreaMenu((cards as? View.Ready)?.data.orEmpty(), open)
}

/** The sheets of Areas. A new place can be asked for from capture, over any destination. */
@Composable
internal fun AreasSheets(host: AreasHost) {
    val areas = host.areas
    areas.draft?.let { CreateSheet(CreateState(it.area, if (it.area == null) AREA_STARTERS else emptyMap(), it.name, it.problem, it.kind, it.reference, areas::typing, it.restored), areas::closeDraft, areas::create, areas::cancelDraft) }
    areas.scheduling?.let { BulkScheduleSheet(it, areas::stopScheduling, areas::scheduleSelected) }
}
