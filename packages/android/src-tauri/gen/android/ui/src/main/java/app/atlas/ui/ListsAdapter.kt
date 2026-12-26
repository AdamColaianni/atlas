package app.atlas.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.*
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.*

/** What the lists read, as far as they use it. */
internal object ListReads {
    /** `kind`: `manual`, `rule`, `period`, or `system` (Do next, which has its own screen). */
    @Serializable
    data class Saved(val id: String, val title: String, val kind: String, val areaId: String? = null, val periodId: String? = null, val archivedAt: String? = null, val rule: Rule? = null, val titles: Map<String, String> = emptyMap())

    /** What a rule list holds, as far as the screens make one. */
    @Serializable
    data class Rule(val linkedTo: String? = null, val itemType: String? = null, val status: String? = null, val kept: Boolean = false, val periodId: String? = null, val areaId: String? = null, val topicId: String? = null)

    /** `bucket`: `left`, `finished`, or `archived`. */
    @Serializable
    data class Entry(@SerialName("node") val thing: Finishable, val bucket: String, val progress: TopicProgress? = null) {
        val node get() = thing.node
    }

    @Serializable
    data class Contents(val list: Saved, val entries: List<Entry>)

    @Serializable
    data class Outgoing(val target: Seen? = null)

    @Serializable
    data class Incoming(val source: Seen)

    @Serializable
    data class Links(val outgoing: List<Outgoing>, val incoming: List<Incoming>)

    @Serializable
    data class Linked(val node: Node, val links: Links)

    @Serializable
    data class Leaf(val node: Node)

    @Serializable
    data class Branch(val topic: Node, val items: List<Leaf>)

    @Serializable
    data class Tree(val area: Node, val topics: List<Branch>)

    val all = Query("listLists", buildJsonObject { put("includeArchived", true) }, ListSerializer(Saved.serializer()))
    val waiting = Query("listWaiting", null, ListSerializer(Node.serializer()))
    fun contents(listId: String) = Query("getList", buildJsonObject { put("listId", listId) }, Contents.serializer())
    fun linked(nodeId: String) = Query("getNode", buildJsonObject { put("nodeId", nodeId) }, Linked.serializer())
    fun tree(areaId: String) = Query("getAreaTree", buildJsonObject { put("areaId", areaId) }, Tree.serializer())
}

internal sealed interface ListPlace {
    data object All : ListPlace
    data class Saved(val id: String) : ListPlace
    /** Everything open that involves one person. */
    data class Person(val id: String) : ListPlace
}

/** The place in the lists, for coming back to it. */
internal class ListsSpot(val place: ListPlace, val followed: Boolean, val settings: Boolean, val selection: Set<String>?, val selecting: String?)

/** One list as it is shown. `all`: its rows in the order it keeps, whatever they are grouped by. */
internal data class ListPageData(val state: ListState, val all: List<Row>, val nodes: Map<String, Node>, val saved: ListReads.Saved?)

/** `page` is the list that is open. Among all the lists, `periods` are those of the periods that are not archived. */
internal data class ListsData(val lists: List<EntryLine>, val page: ListPageData?, val periods: List<ListPageData> = emptyList())
internal data class ListsShown(val place: ListPlace, val view: View<ListsData>)

/** How a list came by what is on it: "By hand", or its rule ("State · waiting"), in the words of `ruleLabel` in `packages/web/src/views/lists.ts`. */
internal fun ListReads.Saved.made(context: RowContext): String = if (kind == "manual") "By hand" else listOfNotNull(
    rule?.periodId?.let { "Period · ${context.periods[it]?.title ?: "a period"}" },
    rule?.linkedTo?.let { "Person · ${titles[it] ?: "someone"}" },
    rule?.itemType?.let { "Type · ${it.replace('_', ' ')}" },
    rule?.status?.let { "State · ${if (it == "done") "finished" else it}" },
    if (rule?.kept == true) "State · kept" else null,
    rule?.areaId?.let { "Area · ${titles[it] ?: "an area"}" },
    rule?.topicId?.let { "Topic · ${titles[it] ?: "a topic"}" },
).joinToString(", ").ifEmpty { "Rule" }

/** Resolve the names mentioned by rules even when a list is empty. */
@OptIn(ExperimentalCoroutinesApi::class)
internal fun Atlas.namedLists() = reads.watch(ListReads.all).flatMapLatest { read ->
    val ids = read.data.orEmpty().flatMap { list -> list.rule?.run { listOfNotNull(linkedTo, areaId, topicId) }.orEmpty() }.distinct()
    if (ids.isEmpty()) flowOf(read)
    else combine(ids.chunked(ReviewReads.NODES_RUN).map(reads::nodes)) { parts ->
        val names = parts.flatMap { it.data.orEmpty().values }.associate { it.id to it.title }
        val lists = if (parts.any { it.data == null && it.error == null }) null else read.data?.map { it.copy(titles = names) }
        ReadState(lists, read.error ?: parts.firstNotNullOfOrNull { it.error })
    }
}

/** The name to look for in titles and notes: "Maria: alto section lead" is found by "Maria" (`people.ts`). */
private fun nameOf(title: String) = title.split(Regex(":| — | – | - | \\(")).first().trim()

/**
 * The lists, one list, and the work with one person, over the engine. The
 * logic is that of `lists.ts` and `people.ts` in `packages/web/src/views`.
 * An entry is a pointer: ticking it here finishes the thing everywhere.
 * `change` makes one change for one row at a time, and says at the top what
 * went wrong.
 */
@OptIn(ExperimentalCoroutinesApi::class)
internal class ListsAdapter(val atlas: Atlas, val change: (String, suspend () -> Outcome) -> Unit) {
    private val place = MutableStateFlow<ListPlace>(ListPlace.All)
    val at: StateFlow<ListPlace> = place

    /** This list was come to from elsewhere: Back does not go up from it but returns there. */
    private var followed by mutableStateOf(false)
    var settings by mutableStateOf(false)
        private set
    var selection by mutableStateOf<Set<String>?>(null)

    /** Among all the lists: the period's list the selection is in. */
    private var selecting by mutableStateOf<String?>(null)
    var sheet by mutableStateOf<ListSheet?>(null)

    /** Refused while another sheet was open: each comes, with its refusal, when that one is closed. */
    internal val behind = ArrayDeque<ListSheet>()

    /** How many lists there are, for the menu: the archived ones and Do next are not counted. */
    val count: StateFlow<Int?> = atlas.reads.watch(ListReads.all).map { read -> read.data?.count { it.archivedAt == null && it.kind != "system" } }
        .stateIn(atlas.scope, SharingStarted.WhileSubscribed(5000), null)

    fun open(to: ListPlace, followed: Boolean = false) {
        place.value = to
        this.followed = followed
        settings = false
        selection = null
    }

    fun spot() = ListsSpot(place.value, followed, settings, selection, selecting)

    fun restore(spot: ListsSpot) {
        open(spot.place, spot.followed)
        settings = spot.settings
        selection = spot.selection
        selecting = spot.selecting
    }

    fun home() = open(ListPlace.All)

    /** False when the lists themselves are shown, or a list come to from elsewhere, with nothing selected and no settings open. */
    val canGoBack: Boolean @Composable get() = selection != null || settings || place.collectAsStateWithLifecycle().value != ListPlace.All && !followed
    fun back() = when {
        selection != null -> selection = null
        settings -> settings = false
        else -> home()
    }

    /** The page that was shown stays until the one asked for can be drawn. */
    val shown: StateFlow<ListsShown> = place.flatMapLatest { place ->
        when (place) {
            ListPlace.All -> everything()
            is ListPlace.Saved -> saved(place)
            is ListPlace.Person -> person(place)
        }.map { ListsShown(place, it) }
    }.reviewSteady { it.view }.stateIn(atlas.scope, SharingStarted.WhileSubscribed(5000), ListsShown(ListPlace.All, View.Loading))

    /** It is gone (its making was undone, say): there is no page to stay on. */
    private fun <T> Flow<ReadState<T>>.leaving(from: ListPlace): Flow<ReadState<T>> = onEach { if (it.error?.code == "not_found" && place.value == from) home() }

    // --------------------------------------------------------- all lists

    private fun everything(): Flow<View<ListsData>> {
        val lists = atlas.namedLists()
        val counted = lists.map { read -> read.data.orEmpty().filter { it.archivedAt == null && it.kind != "system" } }.distinctUntilChanged()
        val contents = counted.map { list -> list.map { it.id } }.distinctUntilChanged().flatMapLatest { ids ->
            if (ids.isEmpty()) flowOf(emptyMap()) else combine(ids.map { id -> atlas.reads.watch(ListReads.contents(id)).map { id to it } }) { it.toMap() }
        }
        return combine(atlas.rows, lists, atlas.reads.watch(Queries.areas), counted, contents) { rows, lists, areas, counted, contents ->
            // A list just made is in the lists a moment before its entries are read.
            if (counted.any { it.id !in contents }) return@combine View.Loading
            withRows(rows, lists, areas, *contents.values.toTypedArray()) { context ->
                val titles = areas.data!!.associate { it.area.id to it.area.title }
                // A list pinned to a private area is hidden from agents with it.
                val hidden = areas.data.filter { it.area.effectivePrivacy == "none" }.mapTo(HashSet()) { it.area.id }
                val (archived, current) = lists.data!!.filter { it.kind == "manual" || it.kind == "rule" }.partition { it.archivedAt != null }
                ListsData(
                    current.map { list ->
                        val entries = contents[list.id]?.data?.entries.orEmpty()
                        EntryLine(list.id, list.title, "${home(list, titles)} · ${list.made(context)} · ${entries.size} " + if (entries.size == 1) "entry" else "entries", private = list.areaId in hidden)
                    } + archived.map { EntryLine(it.id, it.title, "${home(it, titles)} · ${it.made(context)}", archived = true, private = it.areaId in hidden) },
                    null,
                    counted.filter { it.kind == "period" }.mapNotNull { list -> contents[list.id]?.data?.let { page(it, context, titles) } },
                )
            }
        }
    }

    private fun home(list: ListReads.Saved, areas: Map<String, String>) = if (list.areaId == null) "Global" else "Pinned to ${areas[list.areaId] ?: "an area"}"

    // ---------------------------------------------------------- one list

    private fun saved(place: ListPlace.Saved): Flow<View<ListsData>> =
        combine(atlas.rows, atlas.reads.watch(ListReads.contents(place.id)).leaving(place), atlas.reads.watch(Queries.areas), atlas.namedLists()) { rows, list, areas, named ->
            withRows(rows, list, areas, named) { context ->
                val contents = list.data!!
                val saved = named.data!!.find { it.id == place.id } ?: contents.list
                ListsData(emptyList(), page(contents.copy(list = saved), context, areas.data!!.associate { it.area.id to it.area.title }))
            }
        }

    private fun page(contents: ListReads.Contents, context: RowContext, areas: Map<String, String>): ListPageData {
        val list = contents.list
        val period = list.kind == "period"
        val rows = contents.entries.map { it.bucket to (if (it.bucket == "finished") context.finished(it.node, it.thing.doneAt) else context.row(it.node)).copy(progress = it.progress?.words) }
        fun of(bucket: String) = rows.filter { it.first == bucket }.map { it.second }
        // In a period, what is no thing to do is no work left either (`periods.ts`).
        val (kept, left) = of("left").partition { period && !it.doable }
        val groups = buildList {
            if (period) {
                add(ListGroup("Left to do", left, "Nothing left to do."))
                add(ListGroup("Finished", of("finished"), "Nothing finished yet."))
                if (kept.isNotEmpty()) add(ListGroup("Lines kept as written", kept, ""))
            } else {
                add(ListGroup("Entries", rows.filter { it.first != "archived" }.map { it.second }, "No entries."))
            }
            // An archived entry stays with the list as its history. A period's list, as on the web, does not show it.
            of("archived").let { if (it.isNotEmpty() && !period) add(ListGroup("Archived", it, "")) }
        }
        return ListPageData(
            ListState(list.id, list.title, groups, if (period) "Periods" else "${home(list, areas)} · ${list.made(context)}", manual = list.kind == "manual", archived = list.archivedAt != null, period = period, periodSummary = context.periods[list.periodId]?.let(context::summary)),
            rows.map { it.second }, contents.entries.associate { it.node.id to it.node }, list,
        )
    }

    // -------------------------------------------------------- one person

    /** Wait for every page, including hits that will be excluded from the open work. */
    private fun mentions(name: String): Flow<ReadState<List<ReviewReads.Hit>>> {
        val size = 200
        return atlas.reads.watch(ReviewReads.search(name, size)).flatMapLatest { first ->
            val page = first.data
            if (page == null || !page.hasMore) flowOf(ReadState(page?.hits, first.error))
            else combine((size until page.total step size).map { offset ->
                atlas.reads.watch(ReviewReads.search(name, size, offset))
            }) { rest ->
                val hits = if (rest.any { it.data == null }) null else page.hits + rest.flatMap { it.data!!.hits }
                ReadState(hits, first.error ?: rest.firstNotNullOfOrNull { it.error })
            }
        }
    }

    /** Linked to the person either way, waiting on them, or naming them, and not finished. */
    private fun person(place: ListPlace.Person): Flow<View<ListsData>> {
        val person = atlas.reads.watch(ListReads.linked(place.id)).leaving(place)
        val mentions = person.map { read -> read.data?.let { nameOf(it.node.title) } }.distinctUntilChanged().flatMapLatest { name ->
            when (name) {
                null -> flowOf(ReadState())
                "" -> flowOf(ReadState(emptyList()))
                else -> mentions(name)
            }
        }
        // A search is read again a moment after a change (`Query.late`), and a row that was ticked should not stay till then.
        val states = mentions.map { read -> read.data.orEmpty().mapNotNull { it.node?.node?.id }.distinct() }.distinctUntilChanged()
            .flatMapLatest { ids ->
                if (ids.isEmpty()) flowOf(emptyMap())
                else combine(ids.chunked(ReviewReads.NODES_RUN).map { atlas.reads.watch(ReviewReads.nodes(it)) }) { reads ->
                    buildMap { for (read in reads) putAll(read.data.orEmpty()) }
                }
            }
        return combine(atlas.rows, person, atlas.reads.watch(ListReads.waiting), mentions, states) { rows, person, waiting, mentions, now ->
            withRows(rows, person, waiting, mentions) { context ->
                val self = person.data!!.node
                val links = person.data.links
                val found = mentions.data!!.filter { it.kind == "node" }.mapNotNull { it.node }.map { seen -> now[seen.node.id]?.let { seen.copy(node = it) } ?: seen }
                val name = nameOf(self.title)
                fun open(seen: List<Seen>) = seen.filter { !it.archived && !it.trashed }.map { it.node }
                val ranked = listOf(
                    open(links.outgoing.mapNotNull { it.target } + links.incoming.map { it.source }),
                    waiting.data!!.filter { node -> name.isNotEmpty() && (node.fields["waitingOn"] as? JsonPrimitive)?.takeIf { it.isString }?.content?.contains(name, ignoreCase = true) == true },
                    open(found),
                )
                val nodes = ranked.flatMap { group -> group.sortedBy { it.address } }.filter { it.id != self.id && it.status != "done" }.distinctBy { it.id }
                val rows = nodes.map(context::row)
                ListsData(emptyList(), ListPageData(ListState(self.id, self.title, listOf(ListGroup("Open", rows, "No entries.")), "People"), rows, nodes.associateBy { it.id }, null))
            }
        }
    }

    // ----------------------------------------------------------- actions

    /** What is selected and still on the page. */
    fun selected(page: ListPageData): List<String> = selection.orEmpty().filter { it in page.nodes }

    fun state(page: ListPageData): ListState {
        val editing = settings && page.saved != null
        return page.state.copy(
            settings = editing,
            selection = if (editing || page.state.archived) null else selection?.let { selected(page).toSet() },
            // Include archived entries in their original positions while editing.
            groups = if (editing && page.state.manual) listOf(ListGroup("Entries", page.all, "")) else page.state.groups,
        )
    }

    /** A period's list among all the lists. Only one of them has a selection at a time. */
    fun among(page: ListPageData): ListState = page.state.copy(selection = selection?.takeIf { selecting == page.state.id }?.let { selected(page).toSet() })

    fun actions(page: ListPageData?, periods: List<ListPageData> = emptyList(), area: VisitArea) = ListActions(
        act = { act(it, page?.saved) },
        view = { open(ListPlace.Saved(it)) },
        open = { id -> (listOfNotNull(page) + periods).firstNotNullOfOrNull { it.nodes[id] }?.let { ReviewWords.open(atlas, it, area) } },
        finish = { row -> change(row.id) { atlas.toggleDone(row) } },
        remove = { id -> page?.saved?.let { list -> change(id) { atlas.run("removeListEntry", buildJsonObject { put("listId", list.id); put("nodeId", id) }) } } },
        shift = { id, step -> page?.saved?.let { shift(it, page.all.map(Row::id), id, step) } },
        selection = SelectionActions(
            { selection = if (it) emptySet() else null },
            { id -> selection = selection.orEmpty().let { if (id in it) it - id else it + id } },
            { action -> if (page != null) bulk(action, selected(page).map(page.nodes::getValue)) },
        ),
        periodSelection = { listId ->
            SelectionActions(
                { on ->
                    selecting = listId.takeIf { on }
                    selection = if (on) emptySet() else null
                },
                { id -> selection = selection.orEmpty().let { if (id in it) it - id else it + id } },
                { action -> periods.find { it.state.id == listId }?.let { list -> bulk(action, selected(list).map(list.nodes::getValue)) } },
            )
        },
    )

    private fun act(action: ListAction, list: ListReads.Saved?) {
        when (action) {
            ListAction.People -> sheet = ListSheet.People(atlas)
            ListAction.New -> sheet = ListSheet.Edit(atlas)
            ListAction.Settings -> {
                settings = !settings
                selection = null
            }
            ListAction.Edit -> sheet = ListSheet.Edit(atlas, list ?: return)
            ListAction.Add -> sheet = ListSheet.Add(atlas, list ?: return)
            ListAction.Archive -> change((list ?: return).id) { onList("archiveList", list).also { if (it is Outcome.Applied) settings = false } }
            ListAction.Restore -> change((list ?: return).id) { onList("restoreList", list) }
        }
    }

    private suspend fun onList(name: String, list: ListReads.Saved) = atlas.run(name, buildJsonObject { put("listId", list.id) })

    private fun shift(list: ListReads.Saved, order: List<String>, id: String, step: Int) {
        val at = order.indexOf(id)
        val beside = if (at < 0) null else order.getOrNull(at + step)
        if (beside != null) change(id) {
            atlas.run("reorderListEntry", buildJsonObject {
                put("listId", list.id)
                put("nodeId", id)
                putJsonObject("place") { put(if (step < 0) "before" else "after", beside) }
            })
        }
    }

    /** One action for all that is selected, on whatever screen. `done` ends the selection of a screen that is not one of these. */
    fun bulk(action: BulkAction, nodes: List<Node>, update: ((Set<String>?) -> Unit)? = null) {
        if (nodes.isEmpty()) return
        val done = update?.let { changed -> { changed(null) } }
        when (action) {
            BulkAction.Schedule -> sheet = ListSheet.Schedule(atlas, nodes, done)
            BulkAction.Move -> sheet = ListSheet.Move(atlas, nodes, done = done)
            BulkAction.List -> sheet = ListSheet.Edit(atlas, chosen = nodes.map { it.id }, done = done)
            BulkAction.Next -> together(done) {
                val calls = nodes.map { "addToDoNext" to buildJsonObject { put("nodeId", it.id) } }
                val summary = "Add ${things(nodes)} to Do next"
                if (nodes.size == 1) return@together atlas.batch(summary, calls)
                val added = mutableSetOf<String>()
                val result = atlas.batch(summary, calls) {
                    calls.forEachIndexed { i, (name, input) ->
                        if (run(name, input) is Outcome.Applied) added += nodes[i].id
                    }
                }
                if (result is Outcome.Failed && added.isNotEmpty()) {
                    if (update != null) update(added) else selection = selection?.minus(added)
                }
                result
            }
            BulkAction.Archive -> together(done) { archiveAll(nodes) }
            BulkAction.Delete -> together(done) { trashAll(nodes) }
        }
    }

    /** A change to all that is selected. The selection stays when something in it was refused. */
    fun together(done: (() -> Unit)?, work: suspend () -> Outcome) = change("selection") { work().also { if (it is Outcome.Applied) endSelection(done) } }

    fun endSelection(done: (() -> Unit)?) = if (done != null) done() else selection = null

    // ------------------------------------------------- several at a time

    private fun things(nodes: List<Node>) = "${nodes.size} thing" + if (nodes.size == 1) "" else "s"

    /**
     * Giving a slipped thing another window, or archiving it, answers its
     * slip, and the engine counts that only in `resolveSlip` (`slips.ts`).
     * What has slipped is asked now: the rows may be older.
     */
    private suspend fun settle(summary: String, nodes: List<Node>, call: (id: String, slipped: Boolean) -> Pair<String, JsonObject>): Outcome {
        val slipped = try {
            nodes.map { it.id }.chunked(ReviewReads.NODES_RUN).flatMap { atlas.reads.answerOf(ReviewReads.nodes(it)).entries }.filter { it.value.slipped }.map { it.key }.toSet()
        } catch (error: EngineError) {
            return Outcome.Failed(error, uncertain = false) // Nothing has run.
        }
        return atlas.batch(summary, nodes.map { call(it.id, it.id in slipped) })
    }

    private fun decided(id: String, decision: JsonObject) = "resolveSlip" to buildJsonObject { put("nodeId", id); put("decision", decision) }

    private suspend fun archiveAll(nodes: List<Node>) = settle("Archive ${things(nodes)}", nodes) { id, slipped ->
        if (slipped) decided(id, buildJsonObject { put("kind", "archive") }) else "archiveNode" to buildJsonObject { put("nodeId", id) }
    }

    private suspend fun trashAll(nodes: List<Node>) = atlas.batch("Move ${things(nodes)} to the trash", nodes.map { "trashNode" to buildJsonObject { put("nodeId", it.id) } })

    suspend fun moveAll(nodes: List<Node>, topicId: String) =
        atlas.batch("Move ${things(nodes)}", nodes.map { "moveNode" to buildJsonObject { put("nodeId", it.id); put("parentId", topicId) } })

    suspend fun scheduleAll(nodes: List<Node>, choice: WindowChoice): Outcome {
        val window = windowJson(choice)
        val outcome = settle("Schedule ${things(nodes)}", nodes) { id, slipped ->
            when {
                !slipped -> "setWindow" to buildJsonObject { put("nodeId", id); put("window", window) }
                choice.kind == "someday" -> decided(id, window)
                else -> decided(id, buildJsonObject { put("kind", "new_window"); put("window", window) })
            }
        }
        return if (outcome is Outcome.Failed && outcome.error.code == "invalid_input") outcome.worded("That date has already passed. Choose a later one.") else outcome
    }

    suspend fun addAll(listId: String, nodeIds: Collection<String>) =
        atlas.batch("Add ${nodeIds.size} entries to a list", nodeIds.map { "addListEntry" to buildJsonObject { put("listId", listId); put("nodeId", it) } })
}

// ---------------------------------------------------------------- screens

/** Back leaves a selection, the settings, and then the list. Before the frame, so that the open menu closes first. */
@Composable
internal fun ListsBack(lists: ListsAdapter, here: Boolean) = BackHandler(here && lists.canGoBack) { lists.back() }

@Composable
internal fun ListsDestination(lists: ListsAdapter, area: VisitArea) {
    val now = lists.shown.current()
    val view = asLeft(now.view.shaped { now.place to it }, now.place == lists.at.current()) ?: return
    val shown = ListsShown((view as? View.Ready)?.data?.first ?: now.place, view.shaped { it.second })
    // Each page keeps where it was scrolled to while another is open.
    rememberSaveableStateHolder().SaveableStateProvider(shown.place.toString()) { ListsPage(lists, shown, area) }
}

@Composable
private fun ListsPage(lists: ListsAdapter, shown: ListsShown, area: VisitArea) {
    val all = shown.place == ListPlace.All
    ReviewScreen(shown.view, lists.atlas.reads::retry, {
        if (all) Title("Lists") else Line { Link("Lists", size = 13, click = lists::home) }
    }) { data ->
        val actions = lists.actions(data.page, data.periods, area)
        val page = data.page?.let(lists::state)
        if (all) ListsScreen(ListsState(data.lists, data.periods.map(lists::among)), actions) else if (page != null) ListPage(page, actions, lists::home)
    }
}
