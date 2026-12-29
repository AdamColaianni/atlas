package app.atlas.ui

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.FlowPreview
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.debounce
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

/**
 * What is typed and not stored yet. `opId` is set once a try to store it was
 * begun: the same words go again under the same id, also after the app was
 * killed in between, so they are never stored twice. `sent`: what went out
 * under `opId`, when something shared was added after it since. `share`: the
 * delivery (`Capture.share`) whose words were added last.
 */
data class Draft(val text: String = "", val opId: String? = null, val sent: String? = null, val share: String? = null)

/** Keeps the draft in the app's own files, so nothing typed is lost with the app. */
interface Drafts {
    fun load(): Draft

    /** `now`: on disk before it returns. */
    fun save(draft: Draft, now: Boolean = false)
}

/** What was picked in the place fields; what was left alone is null. */
data class PlaceChoice(val areaId: String? = null, val topicId: String? = null, val type: String? = null)

data class CaptureState(
    val open: Boolean = false,
    val draft: String = "",
    /** A thought that is in the Inbox already: one placed from there, or one typed here whose answer was refused. */
    val placing: Placing? = null,
    val again: Again? = null,
    val busy: Boolean = false,
    val problem: String? = null,
    /** The match the last answer was about, so what went wrong is said beside it. */
    val answered: String? = null,
    val choice: PlaceChoice = PlaceChoice(),
    /**
     * What is in the search box. While it is not blank, the matches are what these words find, and an answer still
     * places the thought. Never stored, and empty each time capture opens, closes, or takes an answer.
     */
    val search: String = "",
) {
    val text get() = placing?.text ?: draft
    val canAnswer get() = open && !busy && again == null && text.isNotBlank()
}

data class Placing(val thoughtId: String, val text: String, val note: String? = null, val fromInbox: Boolean = false)

/** "You finished this. Do it again?", offered after "same" on a finished thing. The repeat is counted already. */
data class Again(val nodeId: String, val title: String, val counted: String, val fromInbox: Boolean = false)

data class MatchRow(
    val row: Row, val why: String, val done: Boolean,
    val areaId: String? = null, val archived: Boolean = false, val defaultType: String? = null,
)

/** `looking`: the rows are not yet for what is typed, or searched for. `search`: the searched words that found them, empty for the thought's own matches. */
data class Matches(val rows: List<MatchRow> = emptyList(), val looking: Boolean = false, val problem: String? = null, internal val first: Node? = null, internal val search: String = "")

data class Choice(val id: String, val title: String, val type: String? = null, val private: Boolean = false)

/** Where "Place" puts it: what was picked, and for the rest the home of the first match, else the first place there is (`choosePlace` on the web). */
data class Place(
    val areas: List<Choice> = emptyList(), val area: Choice? = null,
    val topics: List<Choice> = emptyList(), val topic: Choice? = null,
    val type: String = ITEM_TYPES[0], val problem: String? = null, val loading: Boolean = false,
    internal val suggestedBy: String? = null, internal val choice: PlaceChoice = PlaceChoice(),
)

private val REASONS = mapOf("same wording" to "Same wording", "close spelling" to "Close spelling", "shares words" to "Shares words", "shorthand" to "Your shorthand", "same meaning" to "Same meaning")
private const val AGAIN = "New occurrence linked to the finished item."
private const val WAITING = "Waiting in the Inbox."
private const val MATCH_DELAY_MS = 150L

/**
 * Capture: a thought typed anywhere, and the one question that places it.
 * The flow is that of `packages/web/src/views/capture.tsx`. While the user types,
 * nothing is written; the thought is stored exactly as typed at the moment
 * the user answers. Words typed in the search box only find things, and are
 * stored nowhere. Closing keeps what is typed. Placing never leaves the
 * screen.
 */
@OptIn(ExperimentalCoroutinesApi::class, FlowPreview::class)
class Capture(private val atlas: Atlas, private val drafts: Drafts) {
    internal var openNewItem = false
    private val now: MutableStateFlow<CaptureState>
    val state: StateFlow<CaptureState> get() = now

    /** The try to store the draft whose outcome is not known. */
    private var attempt: Draft? = null

    /** The delivery added last, on disk with its words. */
    private var lastShare: String? = null

    init {
        val kept = drafts.load()
        now = MutableStateFlow(CaptureState(draft = kept.text))
        lastShare = kept.share
        if (kept.opId != null) {
            attempt = Draft(kept.sent ?: kept.text, kept.opId)
            // The app was killed while it stored this. If it is stored, it is not a draft any more.
            settleSoon()
        }
    }

    /** `search`: the words searched for, empty when the thought's own matches are asked for. */
    private class Asked(val query: Query<List<Match>>, val search: String = "")

    private val asked = now.map { state ->
        val search = state.search.trim()
        when {
            !state.open || state.again != null -> null
            search.isNotEmpty() -> Asked(Queries.matches(search, null), search)
            state.placing != null -> Asked(Queries.matches(null, state.placing.thoughtId))
            state.draft.isBlank() -> null
            else -> Asked(Queries.matches(state.draft.trim(), null))
        }
    }.distinctUntilChanged { a, b -> a?.query?.key == b?.query?.key && a?.search == b?.search }

    val matches: StateFlow<Matches> = combine(
        asked,
        // Only typing is waited out. An answer that is held already, as when the search is cleared, needs no wait.
        asked.debounce { if (it == null || (it.search.isEmpty() && now.value.placing != null) || atlas.reads.fresh(it.query) != null) 0L else MATCH_DELAY_MS }
            .flatMapLatest { next -> if (next == null) flowOf(null to ReadState()) else atlas.reads.watch(next.query).map { next.query.key to it } },
        atlas.rows,
    ) { wanted, (key, found), rows -> Triple(wanted, key to found, (rows as? View.Ready)?.data) }
        .let { heard ->
            // The last matches stay up while the next are looked for, so the list does not blink at every key.
            var shown = Matches()
            // The thought's own, for when the search is cleared: what the search found goes at once.
            var own = Matches()
            heard.map { (wanted, answer, context) ->
                val (key, found) = answer
                if (wanted?.search == "" && shown.search.isNotEmpty()) shown = own
                shown = when {
                    // On opening, the sheet sees the idle value before the query is collected.
                    // Never announce "no matches" or offer a default home in that frame.
                    wanted == null || context == null -> Matches(looking = true)
                    wanted.query.key != key || (found.data == null && found.error == null) -> shown.copy(looking = true, problem = null)
                    found.data == null -> shown.copy(looking = false, problem = found.error?.message)
                    else -> Matches(
                        found.data.map { match ->
                            val more = listOfNotNull(
                                REASONS[match.reason] ?: match.reason,
                                if (match.done) "Finished" + (match.doneAt?.let { " " + context.format.date(context.format.dayOf(it)) } ?: "") else null,
                                if (match.archived) "Archived" else null,
                            )
                            MatchRow(context.row(match.node), more.joinToString(" · "), match.done,
                                match.node.areaId, match.archived, match.node.defaultType)
                        },
                        first = found.data.firstOrNull()?.node,
                        search = wanted.search,
                    )
                }
                if (shown.search.isEmpty()) own = shown
                shown
            }
        }.stateIn(atlas.scope, SharingStarted.Eagerly, Matches(looking = true))

    private data class Wanted(val areas: List<Choice>, val area: Choice?, val suggestedTopic: String?, val choice: PlaceChoice, val problem: String?, val suggestedBy: String?)

    val place: StateFlow<Place> = combine(
        now.map { it.open to it.choice }.distinctUntilChanged().flatMapLatest { (open, choice) -> if (!open) flowOf(null) else atlas.reads.watch(Queries.areas).map { choice to it } },
        matches.map { it.first }.distinctUntilChanged(),
    ) { chosen, like ->
        if (chosen == null) return@combine null
        val (choice, read) = chosen
        if (read.data == null && read.error == null) return@combine null
        val areas = read.data.orEmpty().filter { it.area.archivedAt == null }.map { Choice(it.area.id, it.area.title, private = it.area.effectivePrivacy == "none") }
        val area = areas.find { it.id == (choice.areaId ?: like?.areaId) } ?: if (choice.areaId == null) areas.firstOrNull() else null
        Wanted(areas, area, like?.topicId, choice, if (read.data == null) read.error?.message else null, like?.id)
    }.distinctUntilChanged().flatMapLatest { wanted -> if (wanted == null) flowOf(Place(loading = true)) else topicsOf(wanted) }
        .stateIn(atlas.scope, SharingStarted.Eagerly, Place(loading = true))

    private fun topicsOf(wanted: Wanted): Flow<Place> {
        val choice = wanted.choice
        val area = wanted.area ?: return flowOf(Place(wanted.areas, type = choice.type ?: ITEM_TYPES[0],
            problem = wanted.problem, suggestedBy = wanted.suggestedBy, choice = choice))
        return atlas.reads.watch(Queries.areaTree(area.id)).map { tree ->
            val topics = tree.data?.topics.orEmpty().map { Choice(it.topic.id, it.topic.title, it.topic.defaultType, it.topic.effectivePrivacy == "none") }
            // Only a suggestion may fall back to the first topic. An explicit pick
            // that moved or was archived must never silently file somewhere else.
            val topic = if (choice.topicId != null) topics.find { it.id == choice.topicId }
                else topics.find { it.id == wanted.suggestedTopic } ?: topics.firstOrNull()
            Place(wanted.areas, area, topics, topic, choice.type ?: topic?.type ?: ITEM_TYPES[0],
                if (tree.data == null) tree.error?.message else null, loading = tree.data == null && tree.error == null,
                suggestedBy = wanted.suggestedBy, choice = choice)
        }
    }

    // ------------------------------------------------------------- typing

    fun begin() = opened(null)

    /** Opens it for a thought in the Inbox. What is typed and not stored is kept for later. */
    fun beginFor(thoughtId: String, text: String, note: String? = null) = opened(Placing(thoughtId, text, note, fromInbox = true))

    private fun opened(placing: Placing?) = now.update { if (it.busy) it else CaptureState(open = true, draft = it.draft, placing = placing) }

    fun type(text: String) {
        val state = now.value
        if (state.placing != null || state.busy || text == state.draft) return
        now.value = state.copy(draft = text, problem = null)
        keep()
    }

    /** What is in the search box. Blank brings the thought's own matches back. */
    fun search(text: String) = now.update { if (it.open && it.again == null) it.copy(search = text) else it }

    /** The matches are for what is in the search box now, so an answer about one is about a match that was meant. */
    private fun matched(state: CaptureState) = matches.value.search == state.search.trim()

    /** What is typed, to the file. The id of a try goes with it for as long as its words are there, also with more after them. */
    private fun keep(atOnce: Boolean = false) {
        val text = now.value.draft
        val tried = attempt?.takeIf { text == it.text || text.startsWith(it.text + "\n") }
        drafts.save(Draft(text, tried?.opId, tried?.text?.takeIf { it != text }, lastShare), atOnce)
    }

    private fun <T> draftFile(work: () -> T): T = try {
        work()
    } catch (_: Exception) {
        throw EngineError("file_stays", FILE_STAYS)
    }

    /** An immediate write also cancels the delayed write of the previous text. */
    private fun removeDraft() {
        attempt = null
        now.update { it.copy(draft = "") }
        draftFile {
            keep(atOnce = true)
            val file = drafts.load()
            check(file.text.isEmpty() && file.sent == null && file.opId == null)
        }
    }

    /** Suspend only for the actual scrub. A refusal restores the old text unless the user has typed since. */
    internal suspend fun <T> erasing(reach: ScrubReach, change: suspend () -> T): T {
        val typed = now.value.draft
        val tried = attempt
        fun matches() = reach.holds(now.value.draft) || attempt?.let(reach::matches) == true
        val remove = matches()
        var refused = false
        try {
            if (remove) removeDraft()
            else draftFile {
                if (reach.matches(drafts.load())) {
                    // A more recent edit may not have reached the file yet. Preserve that edit.
                    keep(atOnce = true)
                    check(!reach.matches(drafts.load()))
                }
            }
            return change()
        } catch (error: EngineError) {
            refused = error.definitelyRefused
            if (refused && remove && now.value.draft.isEmpty() && attempt == null) {
                attempt = tried
                now.update { it.copy(draft = typed) }
                runCatching { keep(atOnce = true) }
            }
            throw error
        } finally {
            if (!refused && matches()) removeDraft()
        }
    }

    internal suspend fun dropErased() {
        val tried = attempt ?: return
        try {
            val id = atlas.written(tried.opId ?: return, "thoughts").firstOrNull() ?: return
            val erased = try {
                atlas.reads.answerOf(ItemQueries.thought(id)).text == ERASED
            } catch (error: EngineError) {
                error.code == "not_found"
            }
            if (erased && attempt === tried) removeDraft()
        } catch (error: EngineError) {
            if (error.code == "file_stays") atlas.notices.trySend(error.message)
        }
    }

    private val asks = MutableStateFlow(0)

    /** How often the field was asked for since it last had the focus. The screens bring it forward, with the keyboard. */
    val fieldAsked: StateFlow<Int> = asks

    /** From outside the app: the user wants to type. What is typed is still there. A thought being stored is waited for. */
    fun toField() {
        close()
        asks.update { it + 1 }
    }

    /** The field has the focus. */
    fun fieldReady() {
        asks.value = 0
    }

    /**
     * Something shared to Atlas: into the field, after what is typed there. Nothing is stored. It is on disk before this
     * returns. `delivery` names a delivery that Android may make again, to a new process: it is added once.
     */
    fun share(text: String, delivery: String? = null) {
        if (delivery != null) {
            if (delivery == lastShare) return
            lastShare = delivery
        }
        now.update { it.copy(draft = if (it.draft.isBlank()) text else it.draft + "\n" + text) }
        keep(atOnce = true)
        if (attempt != null && !now.value.busy) settleSoon()
        toField()
    }

    /** Nothing typed is thrown away: it is there when capture opens again. */
    fun close() {
        val state = now.value
        if (state.busy) return
        val again = state.again
        if (again != null) finish(again.counted, again.nodeId)
        else now.value = CaptureState(draft = state.draft)
    }

    /** A place the user picks. Another area starts with its own first topic; the type stays. */
    fun choose(choice: PlaceChoice) = now.update { it.copy(choice = choice) }

    // ------------------------------------------------------------ answers

    /** "Decide later": stores it and leaves it in the Inbox. */
    fun later() {
        val state = now.value
        if (state.busy) return
        if (state.placing != null || state.draft.isBlank()) {
            now.value = CaptureState(draft = state.draft)
            if (state.placing != null) atlas.notices.trySend(WAITING)
            return
        }
        turn(null) {
            if (store(state.draft, quiet = false) != null) finish(WAITING)
        }
    }

    /** "Place as new": an item in the topic shown. */
    fun placeNew() {
        val place = place.value
        val topic = place.topic ?: return
        // A pick can already be on screen before the choice flow echoes it.
        // Never submit a previous destination or type in the meantime.
        val picked = now.value.choice
        if (place.loading || (picked.areaId != null && picked.areaId != place.area?.id) ||
            (picked.topicId != null && picked.topicId != topic.id) || (picked.type != null && picked.type != place.type)) return
        placeInTopic(topic.id, place.type)
    }

    internal fun placeInTopic(topicId: String, type: String = now.value.choice.type ?: "task") {
        val state = now.value
        if (!state.canAnswer) return
        turn(null) { resolveNew(state, topicId, type) }
    }

    fun putIn(match: MatchRow) {
        val state = now.value
        if (!state.canAnswer || match.archived || !matched(state)) return
        val id = match.row.id
        turn(id) {
            val topic = if (match.row.kind == "topic") Choice(id, match.row.title, match.defaultType) else {
                val topics = try {
                    atlas.reads.answerOf(Queries.areaTree(id)).topics.map { it.topic }
                } catch (error: EngineError) {
                    now.update { it.copy(problem = error.message) }
                    return@turn
                }
                // Same order as topicFor on Linux. An unset default counts as task.
                val wanted = state.choice.type ?: "task"
                val available = topics.filter { it.status != "done" }
                val fitting = available.filter { it.isProject != true && (it.defaultType ?: "task") == wanted }
                val preferred = fitting.find { wanted == "task" && it.title == "To-dos" }
                val destination = preferred ?: fitting.firstOrNull() ?: available.firstOrNull()
                if (destination == null) {
                    // An explicit blank keeps the fields from suggesting a finished project.
                    choose(PlaceChoice(id, if (topics.isEmpty()) null else "", state.choice.type))
                    return@turn
                }
                Choice(destination.id, destination.title, destination.defaultType)
            }
            resolveNew(state, topic.id, state.choice.type ?: topic.type ?: "task")
        }
    }

    private suspend fun resolveNew(state: CaptureState, topicId: String, type: String) {
        answerInTurn(state, "resolveAsNew", {
            put("thoughtId", it)
            putJsonObject("as") { put("kind", "item"); put("topicId", topicId); put("itemType", type) }
        }) { answer ->
            finish(answer?.node?.let { node -> "Placed in ${listOfNotNull(node.areaTitle, node.topicTitle).joinToString(" › ")}." } ?: "Placed.", answer?.node)
        }
    }

    /** It is that existing thing, come back: the repeat is counted. */
    fun same(row: Row) = answer("resolveAsSame", row.id, { put("thoughtId", it); put("nodeId", row.id) }) { answer ->
        val counted = "Counted as a repeat" + (answer?.node?.let { " (×${it.repeatCount})" } ?: "") + ". Nothing new was created."
        if (answer?.wasDone == true) now.value = CaptureState(open = true, draft = now.value.draft, again = Again(row.id, row.title, counted, now.value.placing?.fromInbox == true)) else finish(counted, answer?.node)
    }

    /** Its words are added to that thing's notes. The screens never make a checklist step. */
    fun partOf(row: Row) = answer("resolveAsPart", row.id, { put("thoughtId", it); put("nodeId", row.id); put("as", "note") }) { finish("Added to notes for “${row.title.take(40)}”.", it?.node) }

    /** A new item, linked to that thing, in its topic. */
    fun related(row: Row) = answer("resolveAsRelated", row.id, { put("thoughtId", it); put("relatedNodeId", row.id) }) { finish("Linked as new next to “${row.title.take(40)}”.", it?.node) }

    /** "Do it again" on a finished match, with this thought as the new one's original. */
    fun again(row: Row) = answer("doAgain", row.id, { put("thoughtId", it); put("nodeId", row.id) }) { finish(AGAIN, it?.node) }

    /** Yes to the offer after "same". The thought is filed already, as the finished one's repeat. */
    fun doAgain() {
        val offer = now.value.again ?: return
        turn(null) {
            when (val outcome = atlas.run("doAgain", buildJsonObject { put("nodeId", offer.nodeId) })) {
                is Outcome.Applied -> finish(AGAIN, outcome.answer?.node)
                is Outcome.Failed -> refused(outcome)
            }
        }
    }

    /** One answer at a time. */
    private fun turn(about: String?, work: suspend () -> Unit) {
        if (now.value.busy) return
        now.update { it.copy(busy = true, problem = null, answered = about) }
        atlas.scope.launch {
            try {
                work()
            } finally {
                now.update { it.copy(busy = false) }
            }
        }
    }

    private fun finish(notice: String, item: Node? = null) = finish(notice, item?.takeIf { it.kind == "item" }?.id)

    private fun finish(notice: String, itemId: String?) {
        val state = now.value
        val fromInbox = state.placing?.fromInbox == true || state.again?.fromInbox == true
        now.value = CaptureState(draft = state.draft)
        if (openNewItem && !fromInbox && itemId != null && fieldAsked.value == 0) atlas.show(Opened.Item(itemId))
        atlas.notices.trySend(notice)
    }

    private fun refused(failed: Outcome.Failed) = now.update { it.copy(problem = if (failed.uncertain) MAY_HAVE_APPLIED else failed.error.message) }

    private fun answer(name: String, about: String?, input: kotlinx.serialization.json.JsonObjectBuilder.(thoughtId: String) -> Unit, done: (OperationAnswer?) -> Unit) {
        val state = now.value
        if (!state.canAnswer || !matched(state)) return
        turn(about) { answerInTurn(state, name, input, done) }
    }

    private suspend fun answerInTurn(state: CaptureState, name: String, input: kotlinx.serialization.json.JsonObjectBuilder.(String) -> Unit, done: (OperationAnswer?) -> Unit) {
        // The answer, not the storing, is what Undo takes back.
        val placing = state.placing ?: store(state.draft, quiet = true) ?: return
        // From here on the thought exists: a refused answer must not store it twice.
        now.update { it.copy(placing = placing) }
        val asked: JsonObject = buildJsonObject { input(placing.thoughtId) }
        when (val outcome = atlas.run(name, asked)) {
            is Outcome.Applied -> done(outcome.answer)
            is Outcome.Failed -> refused(outcome)
        }
    }

    private fun settleSoon() {
        atlas.scope.launch {
            try {
                settle()
            } catch (_: EngineError) {
                // It is asked again before it is stored.
            }
        }
    }

    /** The thought that the try whose outcome is not known did store, or null. Its words are no draft any more then. Throws an `EngineError`. */
    private suspend fun settle(): String? {
        val tried = attempt ?: return null
        val thoughtId = written(tried.opId!!) ?: return null
        if (attempt === tried) stored(tried)
        return thoughtId
    }

    /** These words are a thought now. What was shared after them stays. */
    private fun stored(tried: Draft) {
        val text = now.value.draft
        val rest = when {
            text == tried.text -> ""
            text.startsWith(tried.text + "\n") -> text.substring(tried.text.length + 1)
            else -> return
        }
        attempt = null
        now.update { it.copy(draft = rest) }
        keep(atOnce = true)
    }

    /** Stores what was typed when the user answered, once and exactly so, and takes it out of the field. Null when it was not stored, or it is not known: then the words stay, and so does their id. */
    private suspend fun store(typed: String, quiet: Boolean): Placing? {
        var text = typed
        // Something was shared after words that may be stored already: with them it would store them twice.
        attempt?.takeIf { text.startsWith(it.text + "\n") }?.let { tried ->
            val thoughtId = try {
                settle()
            } catch (error: EngineError) {
                notStored(Outcome.Failed(error, error.code in UNCERTAIN))
                return null
            }
            if (thoughtId == null) attempt = null
            else {
                text = text.substring(tried.text.length + 1)
                if (text.isBlank()) return Placing(thoughtId, tried.text)
            }
        }
        val mine = Draft(text, attempt?.takeIf { it.text == text }?.opId ?: ulid())
        attempt = mine
        keep(atOnce = true)
        val failed = when (val outcome = atlas.run("captureThought", buildJsonObject { put("text", text); put("matchLimit", 0) }, mine.opId!!, quiet)) {
            is Outcome.Failed -> outcome
            is Outcome.Applied -> try {
                // With the answer lost on the way, the log says which thought it is.
                val thoughtId = outcome.answer?.thought?.id ?: written(mine.opId) ?: throw EngineError("internal", "The thought was stored, but the copy could not say which it is.")
                if (attempt === mine) stored(mine)
                return Placing(thoughtId, text)
            } catch (error: EngineError) {
                Outcome.Failed(error, uncertain = true)
            }
        }
        // While it may be in the copy, the same id again asks for the same thought, not a second one.
        if (!failed.keepsId) {
            attempt = null
            keep()
        }
        notStored(failed)
        return null
    }

    private fun notStored(failed: Outcome.Failed) = now.update { it.copy(problem = if (failed.uncertain) "No answer came back, so this may have been saved. Trying again is safe: it is saved once." else failed.error.message) }

    private suspend fun written(opId: String): String? = atlas.reads.answerOf(Queries.written(opId, "thoughts")).firstOrNull()?.entityId
}
