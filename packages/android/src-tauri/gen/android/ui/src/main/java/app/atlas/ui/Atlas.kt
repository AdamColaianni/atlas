package app.atlas.ui

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import java.security.SecureRandom
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import kotlinx.serialization.KSerializer
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

/** What a screen has to show. `stale`: what went wrong with a newer try, beside the last good data. */
sealed interface View<out T> {
    data object Loading : View<Nothing>
    data class Failed(val why: String) : View<Nothing>
    data class Ready<T>(val data: T, val stale: String? = null) : View<T>
}

internal inline fun <T : Any> viewOf(vararg reads: ReadState<*>, build: () -> T?): View<T> {
    reads.firstOrNull { it.error != null && it.data == null }?.let { return View.Failed(it.error!!.message) }
    if (reads.any { it.data == null }) return View.Loading
    return build()?.let { View.Ready(it, reads.firstNotNullOfOrNull { read -> read.error }?.message) } ?: View.Loading
}

/** What a sheet is open on. */
sealed interface Opened {
    data class Item(val id: String) : Opened
    data class Thought(val id: String) : Opened
}

/** What became of an operation. `uncertain`: no answer came, so it may have applied; never called refused. */
sealed interface Outcome {
    data class Applied(val answer: OperationAnswer?, val opId: String) : Outcome

    /** `others`: how many other things the same batch did change. `error` says so already. */
    data class Failed(val error: EngineError, val uncertain: Boolean, val others: Int = 0) : Outcome
}

/** After these, a change may have been made although no answer said so. */
internal val UNCERTAIN = setOf("timeout", "connection_lost", "closed", "internal")

/** After these, the engine never looked at the change, so nothing is known that was not known before. */
private val NOT_LOOKED_AT = setOf("not_kept", "cannot_open")
private val NEVER_UNDONE = setOf("undoOperation", "undoBatch", "startBatch", "scrubThought", "emptyTrash")

/** They remove text for good, so the files that may hold it, the last screen's, the open form's, and the notification's, go before they do. */
private val ERASING = setOf("scrubThought", "emptyTrash")

/** How long after it was sent a change that failed can be tried again as the same one: a minute after the longest wait for its answer. */
private const val SAME_CHANGE_MS = RUN_WITHIN_MS + 60_000

/** The change may be in the copy: no answer came, or it is there and not safe yet (`not_saved`). */
internal val Outcome.Failed.mayBeThere get() = uncertain || error.code == "not_saved"

/**
 * Asked for again, the same thing must go out under the id it had: this try
 * may be in the copy, or the engine never looked at it and an earlier one
 * may be. After any other refusal the id is spent.
 */
internal val Outcome.Failed.keepsId get() = mayBeThere || error.code in NOT_LOOKED_AT

/** The same refusal in other words. What the rest of its batch changed is still said. */
internal fun Outcome.Failed.worded(refusal: String) = copy(error = EngineError(error.code, refusal + when (others) {
    0 -> ""
    1 -> " The other 1 was changed."
    else -> " The other $others were changed."
}))

/** One operation of several. */
typealias Call = Pair<String, JsonObject>

const val MAY_HAVE_APPLIED = "No answer came back. This change may have applied. Check before repeating it."

/** One button's work: busy while it runs, and what went wrong with it. It ends also when its row has left the screen. */
class Action(private val scope: CoroutineScope) {
    var busy by mutableStateOf(false)
        private set
    var problem by mutableStateOf<String?>(null)
        private set

    fun run(work: suspend () -> Outcome) {
        if (busy) return
        busy = true
        problem = null
        scope.launch {
            try {
                val outcome = work()
                if (outcome is Outcome.Failed) problem = if (outcome.uncertain) MAY_HAVE_APPLIED else outcome.error.message
            } finally {
                busy = false
            }
        }
    }
}

data class Connection(val label: String, val message: String?, val opensSettings: Boolean = false, val attention: Boolean = opensSettings)

/** The words of `packages/web/src/views/frame.ts`. */
fun connectionOf(mark: String): Connection = when (mark) {
    "connected" -> Connection("Connected", null)
    "offline" -> Connection("Offline", "Offline · Saved here. Changes sync automatically when online.")
    "needs-update" -> Connection("Update needed", "Update Atlas to sync again.", attention = true)
    "signed-out" -> Connection("Token rejected", "Token rejected · Open Settings", true)
    "server-behind" -> Connection("Server is behind this device", "Server is behind this device · Sync stopped", attention = true)
    "giving-record" -> Connection("Bringing the server up to date", "Bringing the server up to date")
    "server-restoring" -> Connection("The server is being restored", "The server is being restored")
    "server-disagrees" -> Connection("Server and this device disagree", "Server and this device disagree · Sync stopped", attention = true)
    "wrong-server" -> Connection("This copy belongs to another server", "This copy belongs to another server · Open Settings", true)
    else -> Connection("Checking", null)
}

data class DoNextData(val today: String, val limit: Int, val over: Int, val entries: List<Row>, val overdue: List<Row>, val slipped: List<Row>, val open: List<Row>, val returning: List<Row>, val windows: List<WindowChoice> = emptyList(), /** How often each of `slipped` has slipped, this time too. */ val slips: Map<String, Int> = emptyMap(), val slipsBeforeAsking: Int, val routines: List<Row> = emptyList())

data class InboxEntry(val id: String, val text: String, val captured: String, val erased: Boolean, val private: Boolean, /** Written by sync: why something typed elsewhere came here. */ val note: String?, /** The title of the existing thing it most likely repeats. */ val closest: String?)

private const val ON_NEXT = "Added to Do next."

/** How many "Keeps coming back" shows, as on the web: the most repeated ones. */
private const val RETURNING = 8

/**
 * Everything the screens share: the reads, the changes, the one change that
 * can be taken back, and what each screen shows. One for the whole run of
 * the app. For the main thread. With `last`, the last run's screen shows
 * until the engine answers. `elapsed`: milliseconds on a clock that goes on
 * while the phone sleeps. `forms`: the file for what is typed in a form.
 * `notifications`: the one of each day (`Notifications.kt`).
 */
@OptIn(ExperimentalCoroutinesApi::class)
class Atlas(link: EngineLink, drafts: Drafts, val scope: CoroutineScope, work: CoroutineDispatcher = Dispatchers.Default, private val last: LastScreen? = null, private val timing: Timing? = null, private val elapsed: () -> Long = System::currentTimeMillis, forms: PrivateStore? = null, val notifications: Notifications? = null) {
    val engine = EngineClient(scope, link, work)
    val reads = ReadStore(engine, scope, last?.answers().orEmpty())

    /** What is typed in the forms and not saved. */
    internal val forms = FormDrafts(forms, scope)
    internal val relative = RelativeDrafts(this.forms)

    /** The app leaves the screen: it may be killed from here on. */
    fun leaving() = forms.flush()

    private val newest = MutableStateFlow<String?>(null)

    /** The user's own last change, by its operation's id: what Undo takes back. Null when there is none. */
    val undoable: StateFlow<String?> = newest
    val undoing = Action(scope)

    /** Things to say once at the foot of the screen. */
    val notices = Channel<String>(Channel.UNLIMITED)

    /** The item or thought whose sheet is open, over whichever screen asked for it. */
    val opened = MutableStateFlow<Opened?>(null)
    fun show(what: Opened?) {
        opened.value = what
    }

    /** A thing asked for from outside the app, by its id (`ThingAsked`). */
    internal val asked = MutableStateFlow<String?>(null)

    /** From a notification: its place, with its sheet open. Waits for the engine by itself. */
    fun goTo(nodeId: String) {
        asked.value = nodeId
    }

    /** Changes made here that changed no row: there is nothing to take back. */
    private val empty = LinkedHashSet<String>()
    private var today: String? = null

    init {
        last?.begin(scope, reads)
        notifications?.begin(scope, reads)
        engine.onChange = { change ->
            heard(change)
            reads.changed(change.reads)
        }
        engine.onMade = { change, answers ->
            heard(change)
            reads.made(change.reads, answers)
            change.opId?.let { timing?.made(it) }
        }
        engine.onAgain = { reads.changed(it) }
        engine.onStarted = { timing?.engine(it) }
        reads.onAnswer = {
            last?.settle()
            if (reads.fresh(Queries.doNext) != null) {
                timing?.started()
                notifications?.engineReady()
            }
            notifications?.settle()
        }
        engine.onRestart = { reads.changed(null) }
        scope.launch { this@Atlas.forms.settle(reads) }
    }

    private fun heard(change: Change) {
        last?.drop()
        // A scrub or an emptied trash, wherever it was made, says to read everything again (`everything` in the sync client).
        if (change.reads == null) notifications?.erased()
        if (change.opId == null && change.reads == null) dropErased()
        if (change.opId != null && !change.wrote) {
            empty += change.opId
            if (empty.size > 64) empty.remove(empty.first())
        }
    }

    /** A scrub or an emptied trash, made here or on another device, takes the drafts about what it erased with it: such a form cannot be opened any more. */
    private fun dropErased() {
        scope.launch { capture.dropErased() }
        for (key in forms.keys) {
            val thought = FormKey.thoughtOf(key)
            val node = FormKey.nodeOf(key)
            if (thought != null || node != null) scope.launch {
                val gone = try {
                    if (thought != null) reads.answerOf(ItemQueries.thought(thought)).text == ERASED
                    else {
                        val current = reads.answerOf(ItemQueries.nodes(listOf(node!!)))[node]
                        current == null || forms.of(key)?.erasedUnder(current) == true
                    }
                } catch (error: EngineError) {
                    error.code == "not_found"
                }
                if (gone) forms.dropErased(key)
            }
        }
    }

    // ------------------------------------------------------------ changes

    /** How many operations were begun. */
    private var begun = 0

    /** One change, of one operation or a batch, by what was asked for, with the ids it goes out under. */
    private inner class Attempt(val what: Any) {
        val start = ulid()
        var batchId: String? = null
        val ids = HashMap<Call, String>()

        /** `begun`, as its own newest operation left it. */
        private var newest: Int? = null
        private var alone = true
        private var at = 0L

        /** One of its operations goes out. */
        fun begins() {
            if (newest != null && newest != begun) alone = false
            newest = ++begun
            at = elapsed()
        }

        /** The same thing asked for now is this change, tried again: no other was begun since it began, and it went out a moment ago. */
        val repeatable get() = alone && newest == begun && elapsed() - at in 0..SAME_CHANGE_MS
    }

    /**
     * The last change, when it failed and some of it may have been made. The
     * same thing asked for again goes out under the same ids, so nothing in
     * it is made twice. That ends when any other change is begun here, or
     * after about a minute: the same thing is then a new change. Under the
     * old ids the engine would only repeat its old answer, and what was
     * changed in between would stand.
     */
    private var failed: Attempt? = null

    private fun failedNow(attempt: Attempt) {
        if (attempt.repeatable) failed = attempt
    }

    /**
     * Runs an operation. The screens show the change before this returns;
     * that it returned `Applied` means that it is kept.
     *
     * The same one tried again right after no answer came keeps its id, so it
     * cannot run twice. Give `opId` to keep the id yourself, for a form that
     * the user can come back to later.
     */
    suspend fun run(name: String, input: JsonObject, opId: String? = null, quiet: Boolean = false): Outcome {
        val call = name to input
        val attempt = failed?.takeIf { opId == null && it.what == call && it.repeatable } ?: Attempt(call)
        failed = null
        val outcome = send(attempt, name, input, opId ?: attempt.ids.getOrPut(call) { ulid() }, quiet)
        if (opId == null && outcome is Outcome.Failed && outcome.keepsId) failedNow(attempt)
        return outcome
    }

    /** One operation of `attempt`, to the engine and back. */
    private suspend fun send(attempt: Attempt, name: String, input: JsonObject, id: String, quiet: Boolean = false, batchId: String? = null): Outcome {
        attempt.begins()
        fun applied(answer: OperationAnswer?): Outcome {
            if (!empty.remove(id)) newest.value = if (quiet || name in NEVER_UNDONE) null else id
            return Outcome.Applied(answer, id)
        }
        timing?.tapped(id, name)
        var ended = "confirmed"
        return try {
            val erasing = name in ERASING
            suspend fun go() = if (last == null) engine.run(name, input, id, batchId) else last.during(erasing) { engine.run(name, input, id, batchId) }
            val reach = if (name != "scrubThought") null else try {
                reads.scrubReach(input)
            } catch (error: EngineError) {
                ended = "failed"
                return Outcome.Failed(error, uncertain = false)
            }
            suspend fun erase() = forms.erasing(reach) { if (notifications == null) go() else notifications.erasing(::go) }
            val result = when {
                reach != null -> capture.erasing(reach, ::erase)
                erasing -> erase()
                else -> go()
            }
            if (erasing) dropErased()
            applied(answerOf(result))
        } catch (error: EngineError) {
            // The id is this change's own, so the only earlier use of it is this change: it is on the copy.
            if (error.code == "duplicate_operation") return applied(null)
            ended = "failed"
            val outcome = Outcome.Failed(error, error.code in UNCERTAIN)
            if (outcome.uncertain) newest.value = null
            outcome
        } finally {
            timing?.ended(id, ended)
        }
    }

    /** Null for a result that is no object, or not one that is known here: the change was made all the same. */
    private fun answerOf(value: JsonElement): OperationAnswer? = try {
        if (value is JsonNull) null else json.decodeFromJsonElement(OperationAnswer.serializer(), value)
    } catch (_: IllegalArgumentException) {
        null
    }

    private suspend fun onNode(name: String, nodeId: String): Outcome = run(name, buildJsonObject { put("nodeId", nodeId) })

    /** Finishes an open thing, reopens a finished one, and logs a routine, which is never finished. */
    suspend fun toggleDone(row: Row): Outcome = when {
        row.routine != null -> run("logRoutine", buildJsonObject { put("itemId", row.id) })
        row.done -> onNode("reopen", row.id)
        else -> onNode("markDone", row.id).also { if (it is Outcome.Applied) offers.finished(row.id) }
    }

    suspend fun addToDoNext(id: String) = onNode("addToDoNext", id).saying(ON_NEXT)
    suspend fun removeFromDoNext(id: String) = onNode("removeFromDoNext", id)

    /** The one decision a slipped thing asks for: `do_now`, `someday`, or `archive`. A new window is chosen in the scheduling sheet. */
    suspend fun resolveSlip(row: Row, decision: String): Outcome {
        val outcome = run("resolveSlip", buildJsonObject { put("nodeId", row.id); putJsonObject("decision") { put("kind", decision) } })
        return when (decision) {
            "do_now" -> when (((outcome as? Outcome.Applied)?.answer)?.addedToDoNext) {
                true -> outcome.saying(ON_NEXT)
                false -> outcome.saying("“${row.title}” was scheduled for today. Do next was full.")
                null -> outcome
            }
            "someday" -> outcome.saying("Moved to Someday.")
            else -> outcome
        }
    }

    suspend fun trashThought(id: String) = run("trashThought", buildJsonObject { put("thoughtId", id) }).saying("Thought moved to Trash.")

    /** Said at the foot of the screen once it is kept. */
    internal fun Outcome.saying(done: String): Outcome = also { if (it is Outcome.Applied) notices.trySend(done) }

    /** Takes back the last change. The slot is emptied first, so two presses undo once. */
    fun undo() {
        val opId = newest.value ?: return
        newest.value = null
        undoing.run {
            val outcome = if (opId == batch) run("undoBatch", buildJsonObject { put("batchId", opId) }) else run("undoOperation", buildJsonObject { put("opId", opId) })
            if (outcome is Outcome.Failed) notices.trySend(if (outcome.uncertain) MAY_HAVE_APPLIED else outcome.error.message)
            outcome
        }
    }

    // -------------------------------------------------- several as one change

    /** The last batch made here. While Undo's slot holds its id, Undo takes back all of it. */
    private var batch: String? = null

    /** The rows an operation wrote in one table, from the log: also when its answer was lost. Throws an `EngineError`. */
    suspend fun written(opId: String, entity: String): List<String> = reads.answerOf(Queries.written(opId, entity)).map { it.entityId }.distinct()

    /** Runs the operations of one batch. After one that got no answer, no further one goes out. */
    inner class Steps internal constructor(private val toEngine: suspend (name: String, input: JsonObject, id: String) -> Outcome, private val ids: HashMap<Call, String>) {
        internal var made = false
        internal var failure: Outcome.Failed? = null

        /** What each operation was about: one thing may take two of them. */
        private val applied = mutableListOf<JsonElement>()
        private val refused = mutableSetOf<JsonElement>()

        /** How many things were changed besides what was refused. With only one thing in the batch, its parts are counted. */
        internal val others get() = (applied.toSet() - refused).size.takeIf { it > 0 } ?: applied.size

        suspend fun run(name: String, input: JsonObject, opId: String? = null): Outcome {
            failure?.takeIf { it.uncertain }?.let { return it }
            val call = name to input
            val id = opId ?: ids[call] ?: ulid()
            ids[call] = id
            val outcome = toEngine(name, input, id)
            val about = input["nodeId"] ?: input
            if (outcome is Outcome.Failed) {
                refused += about
                if (failure == null || outcome.uncertain) failure = outcome
                if (outcome.mayBeThere) made = true
                // What was refused is refused for good under its id: the next try is another one.
                if (!outcome.keepsId) ids -= call
            } else {
                applied += about
                made = true
            }
            return outcome
        }
    }

    /** Several operations as one change. See the other `batch`. */
    suspend fun batch(summary: String, calls: List<Call>): Outcome = when (calls.size) {
        0 -> Outcome.Applied(null, "")
        1 -> calls.single().let { (name, input) -> run(name, input) }
        else -> batch(summary, calls) { for ((name, input) in calls) run(name, input) }
    }

    /**
     * Several operations as one change, which one Undo takes back. `work` runs
     * them, and may look at what became of one before the next. A refused one
     * does not stop the others. It is applied only when every one was; else
     * this gives what went wrong, an uncertain one first, and what was made
     * stands, for Undo to take back. A refusal says how many others were
     * changed.
     *
     * Tried again with the same `what` right after it failed, it goes on in
     * the same batch, and each operation under the id it had.
     */
    suspend fun batch(summary: String, what: Any, work: suspend Steps.() -> Unit): Outcome {
        val asked = summary to what
        var attempt = failed?.takeIf { it.what == asked && it.repeatable } ?: Attempt(asked)
        attempt.batchId?.let { id ->
            // Taken back meanwhile, on another device say: its ids would say "made" of what is gone.
            val undone = try {
                reads.answerOf(ItemQueries.batch(id)).undoneAt != null
            } catch (error: EngineError) {
                return Outcome.Failed(error, uncertain = true) // What was tried before may have been made.
            }
            if (undone) attempt = Attempt(asked)
        }
        failed = null
        val id = attempt.batchId ?: when (val started = send(attempt, "startBatch", buildJsonObject { put("summary", summary) }, attempt.start)) {
            is Outcome.Failed -> {
                if (started.keepsId) failedNow(attempt)
                return started.copy(uncertain = false) // At most an empty batch was made: nothing in it was changed.
            }
            is Outcome.Applied -> try {
                written(started.opId, "batches").firstOrNull() ?: throw EngineError("internal", "Something went wrong in the local copy.")
            } catch (error: EngineError) {
                failedNow(attempt)
                return Outcome.Failed(error, uncertain = false)
            }
        }
        attempt.batchId = id
        val steps = Steps({ name, input, opId -> send(attempt, name, input, opId, quiet = true, batchId = id) }, attempt.ids)
        try {
            steps.work()
        } catch (error: EngineError) {
            if (steps.failure == null) steps.failure = Outcome.Failed(error, uncertain = false)
        }
        if (steps.made) {
            batch = id
            newest.value = id
        }
        val failure = steps.failure ?: return Outcome.Applied(null, id)
        failedNow(attempt)
        // Of an uncertain one the screens say that it may have applied, and to check.
        return if (failure.uncertain) failure else failure.copy(others = steps.others).worded(failure.error.message)
    }

    // ------------------------------------------------------------- coming back

    /** The app is on screen again. Everything shown is read again, whatever was missed meanwhile. */
    fun returned() {
        notifications?.refresh()
        engine.askState()
        reads.changed(null)
    }

    /** Reads everything again when the date has changed: nothing in the data does at midnight, yet "today" and "slipped" do. */
    suspend fun checkToday() {
        val now = try {
            reads.answerOf(Queries.settings).today
        } catch (_: EngineError) {
            return
        }
        if (today != null && today != now) reads.changed(null)
        today = now
    }

    // ------------------------------------------------------------- screens

    val connection: StateFlow<Connection> = engine.state.map { connectionOf(it.mark) }.stateIn(scope, SharingStarted.Eagerly, connectionOf("unknown"))
    val trouble: StateFlow<String?> = engine.state.map { it.trouble }.stateIn(scope, SharingStarted.Eagerly, null)

    internal val offers = RoutineOffers(this)

    /** The projects the user was asked about, whether they are finished. Core does not record the asking. */
    internal val projectsAsked = AnsweredOnce("project.asked")

    /** What every row needs besides its node. No screen waits for the areas: they only name what a row is private through. */
    val rows: StateFlow<View<RowContext>> = combine(reads.watch(Queries.settings), reads.watch(Queries.periods), reads.watch(Queries.doNext), combine(reads.watch(Queries.areas), reads.watch(usedAnchors), ::Pair), offers.onRows, ::contextOf)
        .stateIn(scope, SharingStarted.Eagerly, contextOf(reads.held(Queries.settings), reads.held(Queries.periods), reads.held(Queries.doNext), reads.held(Queries.areas) to reads.held(usedAnchors), emptyMap()))

    private fun contextOf(settings: ReadState<Settings>, periods: ReadState<List<Period>>, doNext: ReadState<DoNext>, beside: Pair<ReadState<List<AreaSummary>>, ReadState<List<WindowAnchor>>>, offers: Map<String, (Boolean) -> Unit>): View<RowContext> = viewOf(settings, periods, doNext) {
        val clock = settings.data!!
        val (areas, anchors) = beside
        RowContext(
            Format(clock.timezone, clock.today),
            periods.data!!.associateBy { it.id },
            doNext.data!!.entries.associate { it.entry.nodeId to it.entry.pulledForward },
            areas.data.orEmpty().filter { it.area.privacy == "none" }.mapTo(HashSet()) { it.area.id },
            offers, anchors.data.orEmpty().associate { it.node.id to it.node },
        )
    }

    /** Kept ready whatever screen is shown, like the Inbox: changing between them draws at once. */
    val doNext: StateFlow<View<DoNextData>> = combine(rows, reads.watch(Queries.doNext), reads.watch(Queries.overdue), reads.watch(routineNodes), ::nextOf)
        .stateIn(scope, SharingStarted.Eagerly, nextOf(rows.value, reads.held(Queries.doNext), reads.held(Queries.overdue), reads.held(routineNodes)))

    private fun nextOf(rows: View<RowContext>, doNext: ReadState<DoNext>, overdue: ReadState<List<Node>>, routines: ReadState<List<Node>>): View<DoNextData> = withRows(rows, doNext, overdue, routines) { context ->
        val list = doNext.data!!
        fun of(nodes: List<Node>) = nodes.map(context::row)
        DoNextData(
            today = context.format.long(context.format.today),
            limit = list.limit,
            over = list.over,
            entries = list.entries.map { context.row(it.node) },
            overdue = of(overdue.data!!),
            routines = of(routines.data!!.sortedWith(compareBy(nullsLast<String>()) { it.deadline })),
            slipped = of(list.candidates.slipped),
            open = of(list.candidates.openWindows),
            returning = of(list.candidates.oftenRepeated.take(RETURNING)),
            windows = context.windows,
            slips = list.candidates.slipped.associate { it.id to it.slipCount + 1 },
            slipsBeforeAsking = list.slipsBeforeAsking,
        )
    }

    private val thoughts = reads.watch(Queries.inbox).stateIn(scope, SharingStarted.Eagerly, ReadState())
    val inboxCount: StateFlow<Int> = thoughts.map { it.data?.size ?: if (it.error == null) last?.inbox ?: 0 else 0 }.stateIn(scope, SharingStarted.Eagerly, last?.inbox ?: 0)

    /** A null title is an answered match. Wait for the answer before measuring a new row, since a title can wrap. */
    private val closest: Flow<ReadState<Map<String, String?>>> = thoughts.map { it.data?.size }.distinctUntilChanged().flatMapLatest { size ->
        val runs = maxOf(1, ((size ?: 0) + Queries.INBOX_RUN - 1) / Queries.INBOX_RUN)
        combine(List(runs) { reads.watch(Queries.inboxMatches(it)) }) { found ->
            val titles = found.flatMap { it.data.orEmpty() }.associate { it.thoughtId to it.closest?.node?.title }
            ReadState(titles, found.firstNotNullOfOrNull { it.error })
        }
    }

    val inbox: StateFlow<View<List<InboxEntry>>> = combine(rows, thoughts, closest) { rows, thoughts, closest ->
        inboxOf(rows, thoughts, closest)
    }.reviewSteady { it }.stateIn(scope, SharingStarted.WhileSubscribed(5000), View.Loading)

    val capture = Capture(this, drafts)

    // -------------------------------------------------------- where it syncs

    suspend fun host(name: String, input: JsonObject? = null): HostConnection = json.decodeFromJsonElement(HostConnection.serializer(), engine.host(name, input))
}

internal fun inboxOf(
    rows: View<RowContext>, thoughts: ReadState<List<Thought>>, closest: ReadState<Map<String, String?>>,
): View<List<InboxEntry>> {
    val titles = closest.data.orEmpty()
    if (closest.error == null && thoughts.data?.any { it.text != ERASED && it.id !in titles } == true) return View.Loading
    return withRows(rows, thoughts, closest) { context ->
        thoughts.data!!.map {
            InboxEntry(it.id, it.text, context.format.instant(it.capturedAt), it.text == ERASED, it.privacy == "none", it.note, titles[it.id])
        }
    }
}

internal inline fun <T : Any> withRows(rows: View<RowContext>, vararg reads: ReadState<*>, build: (RowContext) -> T): View<T> = when (rows) {
    is View.Loading -> viewOf(*reads) { null }
    is View.Failed -> rows
    is View.Ready -> when (val view = viewOf(*reads) { build(rows.data) }) {
        is View.Ready -> if (view.stale == null) view.copy(stale = rows.stale) else view
        else -> view
    }
}

private const val CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
private val random = SecureRandom()

/** An id as core makes them (`packages/core/src/ids.ts`): 48 bits of time, 80 of chance. */
fun ulid(at: Long = System.currentTimeMillis()): String = buildString(26) {
    for (shift in 45 downTo 0 step 5) append(CROCKFORD[((at shr shift) and 31).toInt()])
    repeat(16) { append(CROCKFORD[random.nextInt(32)]) }
}
