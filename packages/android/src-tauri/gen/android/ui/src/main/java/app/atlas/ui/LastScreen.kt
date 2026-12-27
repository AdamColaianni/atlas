package app.atlas.ui

import java.time.DateTimeException
import java.time.LocalDate
import java.time.ZoneId
import java.util.concurrent.FutureTask
import kotlin.concurrent.thread
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable

internal val routineNodes = ReviewReads.ofType("routine")

/** What Do next and the Inbox's number are made of. Of the thoughts there is only how many. */
@Serializable
private data class Last(val settings: Settings, val periods: List<Period>, val doNext: DoNext, val overdue: List<Node>, val routines: List<Node>, val areas: List<AreaSummary>, val inbox: Int, val anchors: List<WindowAnchor> = emptyList())

private const val SETTLED_MS = 300L

/**
 * The last screen of the last run, shown at once while the engine starts.
 *
 * **It is never older than the last change this app knew of,** so a tap on
 * it is a tap on what was there. The file is removed as a change goes to the
 * engine and when one is heard of, and written again once the engine has
 * answered everything in it. Killed in between, the next start says
 * "Loading". A scrub or an emptying of the trash made here waits until the
 * file is gone, so nothing it erases stays in it. One from another device is
 * heard of only when it arrives: the file is removed then.
 *
 * Make it as early as there is a file: it is read beside the rest of the
 * start. The rest is for the main thread.
 */
class LastScreen(private val store: PrivateStore) {
    private val found = FutureTask {
        // Another version's, or cut short: then there is none.
        runCatching { store.read()?.let { json.decodeFromString<Last>(it) } }.getOrNull()
    }.also { thread(name = "last-screen", block = it::run) }

    private val last by lazy { found.get() }
    val inbox: Int get() = last?.inbox ?: 0

    /** Its answers, by the key of the read. The day is this one. */
    internal fun answers(): Map<String, Any> = last?.run {
        val today = try {
            LocalDate.now(ZoneId.of(settings.timezone)).toString()
        } catch (_: DateTimeException) {
            settings.today
        }
        mapOf(
            Queries.settings.key to settings.copy(today = today),
            Queries.periods.key to periods,
            Queries.doNext.key to doNext,
            Queries.overdue.key to overdue,
            routineNodes.key to routines,
            Queries.areas.key to areas,
            usedAnchors.key to anchors,
        )
    }.orEmpty()

    private lateinit var scope: CoroutineScope
    private lateinit var reads: ReadStore
    /** `what`: what to write, or null to remove the file. */
    private class Order(val number: Int, val what: Last?)

    /** The newest one counts. */
    private val orders = Channel<Order>(Channel.CONFLATED)
    private var ordered = 0

    /** The order that was carried out last. `ok`: it did what it was to do. */
    private class Done(val number: Int, val ok: Boolean)
    private val done = MutableStateFlow(Done(0, true))
    private var changing = 0
    private var soon: Job? = null

    internal fun begin(scope: CoroutineScope, reads: ReadStore, work: CoroutineDispatcher = Dispatchers.IO) {
        this.scope = scope
        this.reads = reads
        scope.launch(work) {
            for (order in orders) {
                val carried = runCatching { if (order.what == null) store.remove() else store.write(json.encodeToString(Last.serializer(), order.what)) }
                done.value = Done(order.number, carried.isSuccess)
            }
        }
    }

    private fun order(what: Last?) {
        orders.trySend(Order(++ordered, what))
    }

    /** Something changed. */
    internal fun drop() {
        order(null)
        settle()
    }

    /** `erasing`: the change waits until the file is gone, and is refused when the phone does not remove it. */
    internal suspend fun <T> during(erasing: Boolean, change: suspend () -> T): T {
        changing++
        drop()
        try {
            // Nothing is written while a change is on its way, so an order that came after this one removes the file too.
            if (erasing && !ordered.let { mine -> done.first { it.number >= mine } }.ok) throw EngineError("file_stays", FILE_STAYS)
            return change()
        } finally {
            changing--
            settle()
        }
    }

    /** Writes it soon, if every answer in it is the engine's own by then. */
    internal fun settle() {
        soon?.cancel()
        soon = scope.launch {
            delay(SETTLED_MS)
            if (changing > 0) return@launch
            order(
                Last(
                    reads.fresh(Queries.settings) ?: return@launch,
                    reads.fresh(Queries.periods) ?: return@launch,
                    reads.fresh(Queries.doNext) ?: return@launch,
                    reads.fresh(Queries.overdue) ?: return@launch,
                    reads.fresh(routineNodes) ?: return@launch,
                    reads.fresh(Queries.areas) ?: return@launch,
                    reads.fresh(Queries.inbox)?.size ?: return@launch,
                    reads.fresh(usedAnchors) ?: return@launch,
                ),
            )
        }
    }
}
