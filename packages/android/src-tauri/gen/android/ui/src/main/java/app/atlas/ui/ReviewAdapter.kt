package app.atlas.ui

import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import java.time.LocalDate
import java.time.ZoneId
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.FlowPreview
import kotlinx.coroutines.flow.*
import kotlinx.coroutines.launch
import kotlinx.serialization.json.*

/** Shows an area, at one of its topics when that is what was tapped. Neither has a sheet of its own. */
internal typealias VisitArea = (areaId: String, topicId: String?) -> Unit

/** What the review screens and the lists say and do alike. */
internal object ReviewWords {
    val kinds = mapOf("area" to "Area", "topic" to "Topic", "item" to "Item")

    /** Where a thing lives: the address above it. */
    fun home(node: Node) = when (node.kind) {
        "area" -> "All areas"
        "topic" -> node.areaTitle
        else -> listOfNotNull(node.areaTitle, node.topicTitle).joinToString(" › ")
    }

    fun failure(failed: Outcome.Failed) = if (failed.uncertain) MAY_HAVE_APPLIED else failed.error.message

    fun open(atlas: Atlas, node: Node, area: VisitArea) = when (node.kind) {
        "item" -> atlas.show(Opened.Item(node.id))
        "topic" -> area(node.areaId, node.id)
        else -> area(node.id, null)
    }
}

/** The changes of one form: one at a time. */
internal class ReviewForm(private val atlas: Atlas) {
    private var busy = false

    fun go(work: suspend ReviewForm.() -> Unit) {
        if (busy) return
        busy = true
        atlas.scope.launch {
            try {
                work()
            } finally {
                busy = false
            }
        }
    }
}

/** What is shown stays until there is something newer to show: never back to "Loading…". */
internal fun <T> Flow<T>.reviewSteady(view: (T) -> View<*>): Flow<T> = flow {
    var shown = false
    collect {
        val now = view(it)
        if (now !is View.Loading || !shown) emit(it)
        if (now is View.Ready) shown = true
    }
}

/** A screen that takes its data and nothing else: its loading and its trouble are said here, as the connected screens say them. */
@Composable
internal fun <T> ReviewScreen(view: View<T>, retry: () -> Unit, head: @Composable () -> Unit, show: @Composable (T) -> Unit) {
    if (view is View.Ready) Page(view, retry) {
        show(view.data)
    } else Column(Modifier.fillMaxSize().padding(pagePadding)) {
        head()
        Space(16)
        Loaded(view, retry) {}
    }
}

internal data class ReviewFound(val state: SearchState, /** What each result leads to, by its line's id: a node, or null for a thought that is filed nowhere. */ val nodes: Map<String, Node?>)
internal data class ReviewTypes(val state: TypesState, val nodes: Map<String, Node>)
internal data class ReviewChanges(val state: ChangesState, val nodes: Map<String, Node>, val from: String)

/** A topic that is a project is found among the types too, after the tasks, as on the web (`TYPE_FILTERS`). */
private const val PROJECT = "project"
private val TYPES = listOf("task", PROJECT) + ITEM_TYPES.filter { it != "task" }

private val BATCH_REFUSALS = mapOf("undo_conflict" to "Can’t undo this batch. One of its items changed again.", "already_undone" to "This batch was already undone.")
private const val LIMIT = "do_next_limit"
private const val BAD_LIMIT = "Choose a whole number from 1 to 50."
private const val SEARCH_DELAY_MS = 150L
private val WORD = Regex("[\\p{L}\\p{N}]+")

/** The zones a person would look for: the places, without the old names and offsets Java knows as well. The engine checks the one chosen. */
private val ZONES: List<String> by lazy {
    val places = setOf("Africa", "America", "Antarctica", "Arctic", "Asia", "Atlantic", "Australia", "Europe", "Indian", "Pacific")
    ZoneId.getAvailableZoneIds().filter { it.substringBefore('/') in places && '/' in it }.sorted()
}

/**
 * Search, By type, What changed, the trash, and the rest of Settings, over
 * the engine. The logic is that of `search.ts`, `by-type.ts`, `changes.ts`,
 * `trash.ts`, and `settings.ts` in `packages/web/src/views`. `change` makes
 * one change for one row at a time, and says at the top what went wrong.
 */
@OptIn(ExperimentalCoroutinesApi::class, FlowPreview::class)
internal class ReviewAdapter(private val atlas: Atlas, private val change: (String, suspend () -> Outcome) -> Unit) {
    private fun <T> kept(flow: Flow<View<T>>, first: View<T> = View.Loading): StateFlow<View<T>> = flow.reviewSteady { it }.stateIn(atlas.scope, SharingStarted.WhileSubscribed(5000), first)

    fun finish(row: Row) = change(row.id) { atlas.toggleDone(row) }

    // ------------------------------------------------------------- search

    val query = MutableStateFlow("")
    private val reached = MutableStateFlow(1)
    private val nothingAsked = View.Ready(ReviewFound(SearchState("", emptyList()), emptyMap()))

    /** The last results stay up, under their own words, while the next are looked for. */
    val found: StateFlow<View<ReviewFound>> = kept(
        query.map { it.trim() }.distinctUntilChanged().debounce { if (it.isEmpty()) 0L else SEARCH_DELAY_MS }.flatMapLatest { query ->
            reached.value = 1
            if (query.isEmpty()) flowOf(nothingAsked)
            else results(query)
        },
        nothingAsked,
    )

    fun moreResults() {
        val state = (found.value as? View.Ready)?.data?.state ?: return
        if (!state.hasMore || state.query != query.value.trim()) return
        if (state.retry) atlas.reads.retry()
        else reached.value = state.pages + 1
    }

    // Subscribe once per page for the life of this query. Dropping and re-watching
    // all earlier pages on each tap can evict them from the read cache.
    private fun results(query: String): Flow<View<ReviewFound>> {
        val words = WORD.findAll(query.lowercase()).map { it.value }.toList()
        return channelFlow {
            val pages = mutableListOf<ReadState<ReviewReads.SearchPage>>()
            reached.collect { count ->
                for (index in pages.size until count) {
                    pages.add(ReadState())
                    launch {
                        val page = ReviewReads.search(query, offset = index * ReviewReads.SEARCH_SIZE)
                        atlas.reads.watch(page).collect { read ->
                            pages[index] = read
                            if (read.data != null || read.error != null) send(pages.toList())
                        }
                    }
                }
            }
        }.map { reads ->
            val first = reads.first()
            viewOf(first) {
                val ready = reads.takeWhile { it.data != null }.map { it.data!! }
                // During a refresh a hit can briefly straddle pages. Different thoughts on one node are distinct hits.
                val lines = ready.flatMap { it.hits }.distinctBy { it.thought?.id ?: it.node?.node?.id }
                    .mapNotNull { hit -> line(hit, words)?.let { it to hit.node?.node } }
                val state = SearchState(query, lines.map { it.first }, first.data!!.total, ready.last().hasMore,
                    pages = ready.size, retry = reads.getOrNull(ready.size)?.error != null)
                ReviewFound(state, lines.associate { (line, node) -> line.id to node })
            }
        }
    }

    private fun line(hit: ReviewReads.Hit, words: List<String>): EntryLine? {
        val seen = hit.node
        if (hit.kind == "node") {
            val node = seen?.node ?: return null
            // Core says which node was found and not by which text, so its own test for the words is made on the name.
            val title = WORD.findAll(node.title.lowercase()).map { it.value }.toList()
            val named = words.withIndex().all { (i, word) -> if (i == words.lastIndex) title.any { it.startsWith(word) } else word in title }
            return if (named) EntryLine(node.id, node.title, "${ReviewWords.kinds[node.kind]}${node.itemType?.let { " · ${it.replace('_', ' ')}" } ?: ""} · ${ReviewWords.home(node)}", archived = seen.archived, private = node.effectivePrivacy == "none", yearlyLabel = node.yearlyLabel)
            else EntryLine(node.id, hit.snippet.replace(Regex("\\[([^\\]]*)\\]"), "$1"), "Notes · ${node.address}", archived = seen.archived, private = node.effectivePrivacy == "none", yearlyLabel = node.yearlyLabel)
        }
        val thought = hit.thought ?: return null
        val words = if (thought.text == ERASED) "Scrubbed" else thought.text
        return if (seen != null) EntryLine(seen.node.id, words, "Original thought · ${seen.node.address}", archived = seen.archived, note = thought.note, private = thought.privacy == "none" || seen.node.effectivePrivacy == "none")
        else EntryLine(thought.id, words, "Thought · Inbox", note = thought.note, private = thought.privacy == "none")
    }

    // ------------------------------------------------------------ by type

    /** The type it opens on, as on the web. */
    val type = MutableStateFlow("person")

    val types: StateFlow<View<ReviewTypes>> = kept(
        combine(atlas.rows, type, combine(ITEM_TYPES.map { atlas.reads.watch(ReviewReads.ofType(it)) }) { it.toList() }, atlas.reads.watch(ReviewReads.projects)) { rows, type, lists, projects ->
            withRows(rows, projects, *lists.toTypedArray()) { context ->
                val found = ITEM_TYPES.zip(lists).associate { (one, list) -> one to list.data!! } + (PROJECT to projects.data!!.map { it.topic })
                val open = projects.data.associate { it.topic.id to "${it.tasks.open} open" }
                val nodes = found[type].orEmpty()
                ReviewTypes(
                    TypesState(TYPES.associateWith { found.getValue(it).size }, type, nodes.map { node -> context.row(node).let { if (type == PROJECT) it.copy(kind = PROJECT, progress = open[node.id]) else it } }),
                    nodes.associateBy { it.id },
                )
            }
        },
    )

    // ------------------------------------------------------- what changed

    private val weekLimit = MutableStateFlow<Pair<String, Int>?>(null)
    private val weeksBack = MutableStateFlow(0)
    private val undoing = HashSet<String>()

    /** Why a batch was not undone, by its id. */
    private val refusals = MutableStateFlow(emptyMap<String, String>())

    fun earlier() = weeksBack.update { it + 1 }
    fun later() = weeksBack.update { maxOf(0, it - 1) }
    fun thisWeek() {
        weeksBack.value = 0
    }

    val changed: StateFlow<View<ReviewChanges>> = kept(
        combine(atlas.rows.map { (it as? View.Ready)?.data?.format?.today }.distinctUntilChanged(), weeksBack, ::Pair).flatMapLatest { (today, back) ->
            if (today == null) atlas.rows.map { if (it is View.Failed) it else View.Loading }
            else {
                val day = LocalDate.parse(today)
                week(day.minusDays(day.dayOfWeek.value - 1L).minusWeeks(back.toLong()), back == 0)
            }
        },
    )

    fun showAll(total: Int) {
        val week = (changed.value as? View.Ready)?.data ?: return
        // One limit covers all four sections. A second tap mustn't shrink a larger request.
        val requested = weekLimit.value?.takeIf { it.first == week.from }?.second ?: 0
        val request = week.from to maxOf(requested, total)
        if (request == weekLimit.value) atlas.reads.retry() else weekLimit.value = request
    }

    /** Monday to Sunday. */
    private fun week(monday: LocalDate, current: Boolean): Flow<View<ReviewChanges>> {
        val from = monday.toString()
        val to = monday.plusDays(6).toString()
        // Keep the existing rows, including on failure. Retry belongs to the section's own control.
        val changes = weekLimit.map { it?.takeIf { (start, _) -> start == from }?.second }.distinctUntilChanged()
            .flatMapLatest { limit -> atlas.reads.watch(ReviewReads.week(from, to, limit)) }
            .runningReduce { last, next -> if (next.data == null) next.copy(data = last.data) else next }
        val batches = changes.map { read -> read.data?.agentBatches.orEmpty().map { it.id } }.distinctUntilChanged().flatMapLatest { ids ->
            if (ids.isEmpty()) flowOf(emptyMap()) else combine(ids.map { id -> linesOf(id).map { id to it } }) { it.toMap() }
        }
        return combine(atlas.rows, changes, atlas.reads.watch(ReviewReads.dropped(from, to)), batches, refusals) { rows, changes, dropped, batches, refusals ->
            withRows(rows, if (changes.data == null) changes else ReadState(changes.data), dropped) { context ->
                val format = context.format
                val week = changes.data!!
                fun line(node: Node, date: String) = EntryLine(node.id, node.title, ReviewWords.home(node), format.date(date), private = node.effectivePrivacy == "none", yearlyLabel = node.yearlyLabel)
                ReviewChanges(
                    ChangesState(
                        range = format.range(from, to),
                        totals = week.totals,
                        retry = changes.error != null,
                        current = current,
                        added = week.added.map { line(it.node, it.date) },
                        finished = week.finished.map { line(it.node, it.date) },
                        slipped = week.slipped.map { line(it.node, it.endedOn) },
                        batches = week.agentBatches.map { batch ->
                            val lines = batches[batch.id]
                            HistoryLine(
                                id = batch.id,
                                title = "${batch.actor.removePrefix("agent:")} · " + (lines?.let { "${it.size} " + if (it.size == 1) "change" else "changes" } ?: "Changes"),
                                by = listOfNotNull(batch.summary, batch.device?.name, format.instant(batch.startedAt)).joinToString(" · "),
                                changes = lines.orEmpty(),
                                undone = batch.undoneAt != null,
                                refusal = refusals[batch.id],
                            )
                        },
                        rejected = dropped.data!!.map { if (it.title == null) "A change made here was not applied by the server." else "A change to “${it.title}” was not applied by the server." },
                    ),
                    (week.added.map { it.node } + week.finished.map { it.node } + week.slipped.map { it.node }).associateBy { it.id },
                    from,
                )
            }
        }
    }

    /** What a batch did, a line for each operation. Null until it is read; the rest of the page does not wait for it. */
    private fun linesOf(batchId: String): Flow<List<HistoryChange>?> = atlas.reads.historyPages { ItemQueries.batchHistory(batchId, it) }.map { it.data }.distinctUntilChanged().flatMapLatest { events ->
        if (events == null) return@flatMapLatest flowOf(null)
        val operations = ReviewOperation.of(events)
        val names = operations.flatMap { it.names }.distinct().chunked(ReviewReads.NODES_RUN)
        if (names.isEmpty()) flowOf(operations.map { it.line(emptyMap()) })
        else combine(names.map { atlas.reads.watch(ReviewReads.nodes(it)) }) { found ->
            if (found.any { it.data == null }) null
            else found.fold(emptyMap<String, Node>()) { all, one -> all + one.data!! }.let { nodes -> operations.map { it.line(nodes) } }
        }
    }

    /** What stands in the way is said beside the batch. */
    fun undoBatch(batchId: String) {
        if (!undoing.add(batchId)) return
        refusals.update { it - batchId }
        atlas.scope.launch {
            try {
                val outcome = atlas.run("undoBatch", buildJsonObject { put("batchId", batchId) })
                if (outcome is Outcome.Failed) refusals.update { it + (batchId to (BATCH_REFUSALS[outcome.error.code] ?: ReviewWords.failure(outcome))) }
            } finally {
                undoing -= batchId
            }
        }
    }

    // -------------------------------------------------------------- trash

    /** The entries that were listed when emptying was asked for. One trashed after that is not swept along. */
    private val asked = MutableStateFlow<Set<String>?>(null)
    private val trashProblem = MutableStateFlow<String?>(null)
    private val emptying = ReviewForm(atlas)

    val trash: StateFlow<View<TrashState>> = kept(
        combine(atlas.rows, atlas.reads.watch(ReviewReads.trash), atlas.reads.watch(ReviewReads.trashedThoughts),
            asked, trashProblem) { rows, trash, thoughts, asked, problem ->
            withRows(rows, trash, thoughts) { context ->
                val nodes = trash.data!!.map { (node, _, _, at) ->
                    TrashEntry(TrashKind.Node, at, EntryLine(node.id, node.title, "${ReviewWords.kinds[node.kind]} · ${ReviewWords.home(node)}",
                        at?.let(context.format::instant), private = node.effectivePrivacy == "none", yearlyLabel = node.yearlyLabel))
                }
                val captures = thoughts.data!!.map {
                    TrashEntry(TrashKind.Thought, it.trashedAt, EntryLine(it.id, if (it.text == ERASED) "Scrubbed" else it.text,
                        "Thought", it.trashedAt?.let(context.format::instant), private = it.privacy == "none", note = it.note))
                }
                val all = (nodes + captures).sortedByDescending { it.trashedAt }
                // None left of those that were asked about: there is nothing to confirm any more.
                val listed = asked?.let { keys -> all.filter { it.key in keys } }.orEmpty()
                TrashState(listed.ifEmpty { all }, listed.isNotEmpty(), problem)
            }
        },
    )

    fun restore(entry: TrashEntry) {
        trashProblem.value = null
        val id = entry.line.id
        change(id) {
            when (entry.kind) {
                TrashKind.Node -> atlas.run("restoreNode", buildJsonObject { put("nodeId", id) })
                TrashKind.Thought -> atlas.run("returnThoughtToInbox", buildJsonObject { put("thoughtId", id) })
            }
        }
    }

    fun askToEmpty(ask: Boolean) {
        trashProblem.value = null
        asked.value = if (ask) (trash.value as? View.Ready)?.data?.entries?.mapTo(LinkedHashSet()) { it.key } else null
    }

    /** Deletes for good what the question names, and nothing else. A checklist step was never shown, so none is named. */
    fun emptyTrash() = emptying.go {
        val state = (trash.value as? View.Ready)?.data?.takeIf { it.confirming } ?: return@go
        trashProblem.value = null
        val input = buildJsonObject {
            val (thoughts, nodes) = state.entries.partition { it.kind == TrashKind.Thought }
            put("nodeIds", JsonArray(nodes.map { JsonPrimitive(it.line.id) }))
            put("thoughtIds", JsonArray(thoughts.map { JsonPrimitive(it.line.id) }))
            put("stepIds", JsonArray(emptyList()))
        }
        when (val outcome = atlas.run("emptyTrash", input)) {
            is Outcome.Applied -> asked.value = null
            is Outcome.Failed -> {
                trashProblem.value = ReviewWords.failure(outcome)
                if (outcome.uncertain) atlas.reads.changed(setOf(ReviewReads.trash.name, ReviewReads.trashedThoughts.name))
            }
        }
    }

    // ----------------------------------------------------------- settings

    /** What was refused, by the setting it was refused for. */
    private val settingProblem = MutableStateFlow<Pair<String, String>?>(null)
    private val setting = ReviewForm(atlas)

    val settings: StateFlow<View<SettingsState>> = kept(
        combine(atlas.rows, atlas.reads.watch(ReviewReads.preferences), atlas.reads.watch(ReviewReads.devices),
            atlas.reads.watch(ReviewReads.aliases), settingProblem) { rows, preferences, devices, aliases, problem ->
            withRows(rows, preferences, devices, aliases) { context ->
                val now = preferences.data!!
                SettingsState(
                    limit = now.limit,
                    aroundToday = now.opens == "today",
                    zone = now.timezone,
                    zones = (listOf(now.timezone, "UTC") + ZONES).distinct(),
                    aliases = aliases.data!!,
                    devices = devices.data!!.map {
                        DeviceLine(it.name, it.kind.replaceFirstChar(Char::uppercase), if (it.thisDevice) "Now" else it.lastSeenAt?.let(context.format::instant) ?: "Never", it.thisDevice, it.revokedAt != null)
                    },
                    problem = problem?.takeIf { it.first != LIMIT }?.second,
                    limitProblem = problem?.takeIf { it.first == LIMIT }?.second,
                )
            }
        },
    )

    private fun set(key: String, value: JsonPrimitive, refusal: String? = null, done: () -> Unit = {}) = setting.go {
        settingProblem.value = null
        val outcome = atlas.run("setSetting", buildJsonObject { put("key", key); put("value", value) })
        if (outcome is Outcome.Failed) settingProblem.value = key to (refusal?.takeIf { outcome.error.code == "invalid_input" } ?: ReviewWords.failure(outcome))
        else done()
    }

    val limitDraft: String? get() = atlas.forms.of(FormKey.LIMIT)?.values?.get(LIMIT)
    fun typeLimit(text: String?) = if (text == null) atlas.forms.drop(FormKey.LIMIT) else atlas.forms.keep(FormKey.LIMIT) { it.copy(values = mapOf(LIMIT to text)) }

    fun setLimit(limit: Int) {
        // As it will be shown once it is set: "07" is 7.
        if (limitDraft?.toIntOrNull() == limit) typeLimit(limit.toString())
        set(LIMIT, JsonPrimitive(limit), BAD_LIMIT) { if (limitDraft == limit.toString()) typeLimit(null) }
    }
    fun setAroundToday(on: Boolean) = set("timeline_opens", JsonPrimitive(if (on) "today" else "last"))
    fun setZone(zone: String) = set("timezone", JsonPrimitive(zone))
    fun leaveSettings() {
        settingProblem.value = null
    }
}

// ---------------------------------------------------------------- screens

@Composable
internal fun SearchDestination(atlas: Atlas, review: ReviewAdapter, query: String, area: VisitArea) {
    val at = LocalStation.current
    LaunchedEffect(query, at.here) { review.query.value = if (at.here) query else "" }
    // Opened again, it starts empty and not with the last results.
    DisposableEffect(review) { onDispose { review.query.value = "" } }
    val now = review.found.current()
    // Another search may have been made since this one was left: its results are not this one's.
    val settled = remember { booleanArrayOf(true) }
    if (!at.here) settled[0] = false
    else if ((now as? View.Ready)?.data?.state?.query == query.trim()) settled[0] = true
    val view = asLeft(now, settled[0]) ?: return
    ReviewScreen(view, atlas.reads::retry, { Title("Search Atlas") }) { found ->
        SearchScreen(found.state, more = review::moreResults, open = { id ->
            val node = found.nodes[id]
            if (node == null) atlas.show(Opened.Thought(id)) else ReviewWords.open(atlas, node, area)
        })
    }
}

@Composable
internal fun TypesDestination(atlas: Atlas, review: ReviewAdapter, area: VisitArea) {
    val view = asLeft(review.types.current(), mine = true) ?: return
    ReviewScreen(view, atlas.reads::retry, { Title("By type") }) { types ->
        TypesScreen(types.state, { review.type.value = it }, { id -> types.nodes[id]?.let { ReviewWords.open(atlas, it, area) } }, review::finish)
    }
}

@Composable
internal fun ChangesDestination(atlas: Atlas, review: ReviewAdapter, area: VisitArea) {
    val view = asLeft(review.changed.current(), mine = true) ?: return
    ReviewScreen(view, atlas.reads::retry, { Title("What changed") }) { changed ->
        ChangesScreen(changed.state, review::earlier, review::later, review::thisWeek, { id -> changed.nodes[id]?.let { ReviewWords.open(atlas, it, area) } }, review::undoBatch, review::showAll)
    }
}

@Composable
internal fun TrashDestination(atlas: Atlas, review: ReviewAdapter) {
    val view by review.trash.collectAsStateWithLifecycle()
    DisposableEffect(review) { onDispose { review.askToEmpty(false) } }
    ReviewScreen(view, atlas.reads::retry, { Title("Trash") }) { state ->
        TrashScreen(state, review::restore, review::askToEmpty) { review.emptyTrash() }
    }
}

/** The three slots of `PreferencesScreen`. What cannot be read is said once, in the first. */
@Composable
internal fun LimitSlot(atlas: Atlas, review: ReviewAdapter) {
    val view by review.settings.collectAsStateWithLifecycle()
    DisposableEffect(review) { onDispose(review::leaveSettings) }
    when (val now = view) {
        View.Loading -> Unit
        is View.Failed -> Box(Modifier.padding(12.dp)) { Problem(now.why, atlas.reads::retry) }
        is View.Ready -> {
            now.stale?.let { Box(Modifier.padding(12.dp)) { Problem(it, atlas.reads::retry) } }
            LimitPreference(now.data.copy(limitDraft = review.limitDraft, onLimitDraft = review::typeLimit), review::setLimit)
        }
    }
}

@Composable
internal fun ExtraSlot(review: ReviewAdapter) {
    val view by review.settings.collectAsStateWithLifecycle()
    (view as? View.Ready)?.let { OtherPreferences(it.data, review::setAroundToday, review::setZone) }
}

@Composable
internal fun DevicesSlot(atlas: Atlas, review: ReviewAdapter) {
    val view by review.settings.collectAsStateWithLifecycle()
    val settings = (view as? View.Ready)?.data ?: return
    atlas.notifications?.let { DailyNotification(it) }
    Devices(settings.devices)
    Shorthand(atlas, settings.aliases)
}
