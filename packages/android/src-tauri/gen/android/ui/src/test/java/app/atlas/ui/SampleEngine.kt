package app.atlas.ui

import kotlin.concurrent.thread

/** The real engine over made-up data (`scripts/sample-engine.ts`), in a process of its own. `scripts/screens.sh` builds it. */
class SampleEngine(vararg args: String) : EngineLink, AutoCloseable {
    private val process = ProcessBuilder("node", System.getProperty("atlas.engine")!!, *args).redirectError(ProcessBuilder.Redirect.INHERIT).start()
    private val input = process.outputStream.bufferedWriter()
    /** The screens that are connected. Null: nobody hears, as when the app is killed. */
    @Volatile
    private var hear: ((String) -> Unit)? = null
    private val waiting = mutableListOf<String>()

    /** Every operation asked for, as text. */
    val runs = mutableListOf<String>()

    /** Every read asked for by itself, as text. */
    val reads = mutableListOf<String>()

    /** How many messages went each way. */
    val crossings = java.util.concurrent.atomic.AtomicInteger()

    /** While true, nothing the engine says is heard. */
    @Volatile
    var deaf = false

    init {
        thread(isDaemon = true) { process.inputStream.bufferedReader().forEachLine {
            crossings.incrementAndGet()
            if (!deaf) hear?.invoke(it)
        } }
    }

    /** What was asked before this waits for it, as it does for the page on the phone. */
    fun connect(engine: EngineClient) {
        hear = engine::hear
        engine.hear("""{"kind":"ready"}""")
        waiting.forEach(::write)
        waiting.clear()
    }

    fun disconnect() {
        hear = null
    }

    /** The phone has no room left for the journal, or has it again. */
    fun full(full: Boolean) = write("""{"kind":"full","full":$full}""")

    /** Something the engine would say of the connection. */
    fun say(text: String) = hear!!(text)

    override fun post(text: String) {
        if (text.startsWith("""{"kind":"run"""")) runs += text
        if (text.startsWith("""{"kind":"read"""")) reads += text
        if (hear == null) waiting += text else write(text)
    }

    private fun write(text: String) {
        crossings.incrementAndGet()
        input.write(text)
        input.newLine()
        input.flush()
    }

    override fun close() {
        process.destroy()
    }
}

/** The app's own file for the draft, for tests. */
class MemoryDrafts(var kept: Draft = Draft()) : Drafts {
    override fun load() = kept
    override fun save(draft: Draft, now: Boolean) {
        kept = draft
    }
}
