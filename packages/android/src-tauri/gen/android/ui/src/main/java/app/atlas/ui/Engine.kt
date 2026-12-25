package app.atlas.ui

import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.DeserializationStrategy
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.addJsonObject

/**
 * The native side of the facade: the one way the screens reach the copy.
 *
 * The engine (core, the sync engine, the local copy) runs in a Worker of a
 * hidden webview. Requests and answers are the facade's own messages
 * (`packages/sync/README.md`, "The facade for the screens"), as text;
 * `worker/native.ts` is the other end, and says what it adds to them.
 */
fun interface EngineLink {
    /** Sends one message. What is sent before the engine is there waits for it. */
    fun post(text: String)
}

/** A refusal, or no answer. `message` is fit to show. */
class EngineError(val code: String, override val message: String) : Exception(message)

/** What may be said of sync: one mark, and trouble the user must know of (damaged or stuck unsent changes, unreadable settings). */
data class EngineState(val mark: String = "unknown", val trouble: String? = null)

/** A change to the copy. `reads`: the reads it can affect, or null for all of them. */
data class Change(val opId: String?, val wrote: Boolean, val reads: Set<String>?)

/** Fields the screens do not know are passed over, so a later core does not break them. */
internal val json = Json {
    ignoreUnknownKeys = true
    explicitNulls = false
}

@Serializable
private data class Heard(
    val kind: String,
    val id: Long? = null,
    val ok: Boolean = false,
    val value: JsonElement? = null,
    val error: Refusal? = null,
    val mark: String = "unknown",
    val trouble: String? = null,
    val opId: String? = null,
    val wrote: Boolean = true,
    val reads: Set<String>? = null,
    val answers: JsonObject? = null,
    val ms: Map<String, Double>? = null,
)

/** A message that was read, with the answers in it as what the asker wants. Made off the main thread. */
private class Taken(val message: Heard, val value: Any?, val answers: Map<String, Any?>)

@Serializable
private data class Refusal(val code: String, val message: String)

const val READ_WITHIN_MS = 20_000L
const val RUN_WITHIN_MS = 30_000L

/** Everything but `hear` is for the main thread, which is where `scope` runs. */
class EngineClient(private val scope: CoroutineScope, private val link: EngineLink, private val work: CoroutineDispatcher = Dispatchers.Default) {
    private var last = 0L

    /** `reader`: what the answer is read as, or null to leave it as it came. */
    private class Asked(val reader: DeserializationStrategy<*>?) {
        val answer = CompletableDeferred<Any?>()
    }

    // The next two are looked at off the main thread too, where the answers are read.
    private val waiting = ConcurrentHashMap<Long, Asked>()

    /** The reads that went out with a change, by the change's id. The engine names each group by its place in the list. */
    private val making = ConcurrentHashMap<String, List<List<Query<*>>>>()
    private val heard = Channel<String>(Channel.UNLIMITED)
    private var ready = false
    private var dead: EngineError? = null

    private val told = MutableStateFlow(EngineState())
    val state: StateFlow<EngineState> = told

    /** Hears each change before the answer to the request that made it. */
    var onChange: (Change) -> Unit = {}

    /** Hears of reads that have new answers though nothing was changed: when the devices were last heard from. */
    internal var onAgain: (Set<String>) -> Unit = {}

    /** Hears that a change was made here, before it is kept, with the new answers to the reads in `shown`. */
    internal var onMade: (Change, Map<String, Any?>) -> Unit = { change, _ -> onChange(change) }

    /** The reads on screen. They go with each change, so that the engine answers them without being asked again. */
    internal var shown: () -> List<Query<*>> = { emptyList() }

    /** Hears how long the engine's steps of a start took. */
    internal var onStarted: (Map<String, Double>) -> Unit = {}

    /** The engine began anew: what it said before may be old. */
    var onRestart: () -> Unit = {}

    init {
        // Read off the main thread, one after another, so they are taken in the order they came. Reading the next one
        // does not wait until the main thread has taken the last.
        val read = Channel<Taken>(Channel.UNLIMITED)
        scope.launch(work) { for (text in heard) taken(text)?.let { read.trySend(it) } }
        scope.launch { for (one in read) take(one) }
    }

    private fun taken(text: String): Taken? {
        val message = try {
            json.decodeFromString<Heard>(text)
        } catch (_: SerializationException) {
            return null
        }
        val reader = message.id?.let { waiting[it]?.reader }
        val value = if (reader == null || !message.ok) message.value ?: JsonNull else typed(reader, message.value ?: JsonNull)
        val asked = message.opId?.let { making[it] }.orEmpty()
        val answers = HashMap<String, Any?>()
        for ((place, answer) in message.answers.orEmpty()) for (query in asked.getOrNull(place.toIntOrNull() ?: continue).orEmpty()) {
            val read = typed(query.answer, answer)
            if (read !is EngineError) answers[query.key] = read
        }
        return Taken(message, value, answers)
    }

    /** An `EngineError` when it is not that. */
    private fun typed(reader: DeserializationStrategy<*>, value: JsonElement): Any? = try {
        json.decodeFromJsonElement(reader, value)
    } catch (_: IllegalArgumentException) {
        EngineError("unreadable", "Atlas could not read its own data. Nothing was changed.")
    }

    /** One message from the engine. From any thread. */
    fun hear(text: String) {
        heard.trySend(text)
    }

    fun askState() = send("state", ++last) {}

    suspend fun read(name: String, input: JsonObject?): JsonElement = read(name, input, null) as JsonElement

    @Suppress("UNCHECKED_CAST")
    internal suspend fun <T> read(query: Query<T>): T = read(query.name, query.input, query.answer) as T

    private suspend fun read(name: String, input: JsonObject?, reader: DeserializationStrategy<*>?): Any? = ask("read", READ_WITHIN_MS, reader) {
        put("name", name)
        if (input != null) put("input", input)
    }

    suspend fun run(name: String, input: JsonObject, opId: String, batchId: String? = null): JsonElement {
        // Two screens may read the same thing with different fields. The engine answers it once.
        val shown = shown().groupBy { it.name to it.input }.values.toList()
        making[opId] = shown
        try {
            return ask("run", RUN_WITHIN_MS) {
                put("name", name)
                put("input", input)
                put("opId", opId)
                if (batchId != null) put("batchId", batchId)
                putJsonArray("reads") {
                    shown.forEachIndexed { i, (query) ->
                        addJsonObject {
                            put("key", "$i")
                            put("name", query.name)
                            if (query.input != null) put("input", query.input)
                        }
                    }
                }
            } as JsonElement
        } finally {
            making.remove(opId)
        }
    }

    /** A question for the host of the copy: where it syncs. Setting the address waits for a person, so it has no limit. */
    suspend fun host(name: String, input: JsonObject? = null): JsonElement = ask("host", if (name == "setServerUrl") null else RUN_WITHIN_MS) {
        put("name", name)
        if (input != null) put("input", input)
    } as JsonElement

    private fun send(kind: String, id: Long, more: kotlinx.serialization.json.JsonObjectBuilder.() -> Unit) {
        link.post(buildJsonObject { put("kind", kind); put("id", id); more() }.toString())
    }

    private suspend fun ask(kind: String, withinMs: Long?, reader: DeserializationStrategy<*>? = null, more: kotlinx.serialization.json.JsonObjectBuilder.() -> Unit): Any? {
        dead?.let { throw it }
        val id = ++last
        val asked = Asked(reader)
        waiting[id] = asked
        try {
            send(kind, id, more)
            return if (withinMs == null) asked.answer.await() else withTimeout(withinMs) { asked.answer.await() }
        } catch (_: TimeoutCancellationException) {
            throw EngineError("timeout", "No answer came in time.")
        } finally {
            waiting.remove(id)
        }
    }

    private fun take(taken: Taken) {
        val message = taken.message
        when (message.kind) {
            "reply" -> {
                val answer = (waiting.remove(message.id ?: return) ?: return).answer
                if (message.ok) (taken.value as? EngineError)?.let(answer::completeExceptionally) ?: answer.complete(taken.value)
                else answer.completeExceptionally(message.error?.let { EngineError(it.code, it.message) } ?: EngineError("internal", "Something went wrong in the local copy."))
            }
            "state" -> told.value = EngineState(message.mark, message.trouble)
            "change" -> onChange(Change(message.opId, message.wrote, message.reads))
            "again" -> message.reads?.let(onAgain)
            "made" -> onMade(Change(message.opId, message.wrote, message.reads), taken.answers)
            "started" -> onStarted(message.ms.orEmpty())
            "ready" -> {
                if (ready) {
                    // The page was loaded again: the Worker that was asked is gone.
                    abandon(EngineError("connection_lost", "The connection was lost before an answer came."))
                    onRestart()
                }
                ready = true
                askState()
            }
            "failed" -> fail("Atlas could not start on this phone. Nothing was changed. Close Atlas and open it again.")
        }
    }

    /** The engine is gone for good, as far as this run of the app goes. */
    fun fail(why: String) {
        val error = EngineError("cannot_open", why)
        dead = error
        abandon(error)
    }

    private fun abandon(error: EngineError) {
        val left = waiting.values.toList()
        waiting.clear()
        left.forEach { it.answer.completeExceptionally(error) }
    }
}
