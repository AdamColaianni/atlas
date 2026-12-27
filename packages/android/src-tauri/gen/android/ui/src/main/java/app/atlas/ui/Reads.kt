package app.atlas.ui

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.emitAll
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.launch
import kotlinx.serialization.KSerializer
import kotlinx.serialization.json.JsonObject

/** One of the facade's reads, with its input and what it answers. */
class Query<T>(val name: String, val input: JsonObject?, val answer: KSerializer<T>, later: Boolean = false) {
    /** What is read, and as what: two screens may read the same thing with different fields, and each keeps its own. */
    val key = "$name $input ${answer.descriptor}"

    /**
     * It takes the engine a while, and the engine does one thing at a time:
     * it compares texts, or gives a whole batch, which may be thousands of
     * rows. A tap does not wait for it. It is read again a moment after a
     * change, so that a second tap goes first. `later`: a screen does without
     * it for a moment, and there is much of it.
     */
    val late = later || name in SLOW || name == "listVisibleEvents" && input?.containsKey("batchId") == true
}

/** `data` is the last good answer, and stays beside the error of a newer try that failed. */
data class ReadState<out T>(val data: T? = null, val error: EngineError? = null)

/** Failures that may pass by themselves: the read is tried again while someone watches. */
internal val PASSING = setOf("timeout", "connection_lost", "internal")
private const val IDLE_KEPT = 50

private val SLOW = setOf("findMatches", "findInboxMatches", "findScrubTargets", "search", "searchPage", "getWarnings")
private const val LATE_MS = 400L

/**
 * The read cache, as `packages/web/src/data/store.ts`: one entry for each
 * read and input, shared by whoever watches it, and read again when a change
 * can have affected it. Which change affects which read is not decided here:
 * the engine's notice names them (`packages/web/src/data/affects.ts`). An
 * equal answer is no change, so nothing is drawn for it.
 *
 * `last`: answers of the last run of the app by key, shown until the engine
 * gives its own (`LastScreen.kt`).
 */
class ReadStore(private val client: EngineClient, private val scope: CoroutineScope, private val last: Map<String, Any> = emptyMap()) {
    init {
        client.shown = { entries.values.filter { it.watched && !it.query.late }.map { it.query } }
    }

    /** Hears that a read was answered. */
    internal var onAnswer: () -> Unit = {}

    private inner class Entry<T>(val query: Query<T>) {
        @Suppress("UNCHECKED_CAST")
        val state = MutableStateFlow(ReadState(last[query.key] as T?))
        /** What it holds is from the last run of the app. */
        var old = state.value.data != null
        var asked = 0
        var fetching = false
        var fresh = false
        var failures = 0
        var again: Job? = null
        val watched get() = state.subscriptionCount.value > 0

        fun fetch(afterMs: Long = 0) {
            val mine = ++asked
            fetching = true
            again?.cancel()
            scope.launch {
                if (afterMs > 0) delay(afterMs)
                if (mine != asked) return@launch
                val result = try {
                    ReadState(answerOf(query))
                } catch (error: EngineError) {
                    // An engine that cannot open its data says so on the whole screen, and not under a list from last time.
                    ReadState(if (old && error.code == "cannot_open") null else state.value.data, error)
                }
                // A change came while this was out: the newer read's answer is the one to keep.
                if (mine != asked) return@launch
                fetching = false
                fresh = result.error == null
                failures = if (fresh) 0 else failures + 1
                if (fresh) old = false
                state.value = result
                if (fresh) onAnswer()
                if (result.error != null && result.error.code in PASSING) {
                    again = launch {
                        delay(minOf(30_000L, 1000L shl minOf(failures - 1, 5)))
                        if (watched && !fetching) {
                            again = null
                            fetch()
                        }
                    }
                }
            }
        }

        /** The answer came without being asked for. One that is on its way is not newer. */
        fun put(data: T) {
            asked++
            again?.cancel()
            fetching = false
            fresh = true
            failures = 0
            old = false
            state.value = ReadState(data)
        }
    }

    private val entries = LinkedHashMap<String, Entry<*>>()

    /** The read's state from now on, asking the engine if no fresh answer is held. */
    fun <T> watch(query: Query<T>): Flow<ReadState<T>> = flow {
        @Suppress("UNCHECKED_CAST")
        val entry = entries.getOrPut(query.key) { Entry(query) } as Entry<T>
        if (!entry.fresh && !entry.fetching) entry.fetch()
        trim()
        emitAll(entry.state)
    }

    /** One read past the cache. Throws an `EngineError`. */
    suspend fun <T> answerOf(query: Query<T>): T = client.read(query)

    /** What is held of a read now, which may be from the last run of the app. */
    @Suppress("UNCHECKED_CAST")
    internal fun <T> held(query: Query<T>): ReadState<T> = (entries[query.key] as Entry<T>?)?.state?.value ?: ReadState(last[query.key] as T?)

    /** The engine's own answer, if it is held and nothing has changed since. */
    @Suppress("UNCHECKED_CAST")
    internal fun <T> fresh(query: Query<T>): T? = (entries[query.key] as Entry<T>?)?.takeIf { it.fresh }?.state?.value?.data

    /** A change was made here. `answers` are the new ones, by key; what else it can affect is read again. */
    internal fun made(names: Set<String>?, answers: Map<String, Any?>) {
        for ((key, answer) in answers) {
            @Suppress("UNCHECKED_CAST")
            (entries[key] as Entry<Any?>?)?.put(answer)
        }
        again(names) { it !in answers }
        onAnswer()
    }

    /** Reads again what is watched and named, or everything for null. What nobody watches is dropped. */
    fun changed(names: Set<String>?) = again(names) { true }

    private inline fun again(names: Set<String>?, which: (key: String) -> Boolean) {
        for ((key, entry) in entries.entries.toList()) {
            if (names != null && entry.query.name !in names || !which(key)) continue
            entry.fresh = false
            if (entry.watched) {
                entry.fetch(if (names != null && entry.query.late) LATE_MS else 0)
            } else {
                entry.asked++
                entries.remove(key)
            }
        }
    }

    fun retry() = entries.values.filter { it.state.value.error != null && it.watched && !it.fetching }.forEach { it.fetch() }

    private fun trim() {
        val idle = entries.entries.filter { !it.value.watched }
        if (idle.size > IDLE_KEPT) idle.take(idle.size - IDLE_KEPT).forEach { entries.remove(it.key) }
    }
}
