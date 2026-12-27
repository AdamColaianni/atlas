package app.atlas.ui

import java.util.concurrent.Executors
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The last screen shows at once, is never one from before a change, and gives way to the engine. Against the real engine; words are made up. */
class LastScreenTest {
    private val main = Executors.newSingleThreadExecutor().asCoroutineDispatcher()

    private class Memory(@Volatile var kept: String? = null) : PrivateStore {
        override fun read() = kept
        override fun write(text: String) {
            kept = text
        }
        @Volatile
        var removed = 0
        override fun remove() {
            removed++
            kept = null
        }
    }

    private suspend fun until(what: String, check: () -> Boolean) = try {
        withTimeout(15_000) { while (!check()) delay(10) }
    } catch (_: kotlinx.coroutines.TimeoutCancellationException) {
        throw AssertionError("Waited too long until $what.")
    }

    private fun start(engine: EngineLink, file: Memory): Pair<Atlas, CoroutineScope> {
        val scope = CoroutineScope(SupervisorJob() + main)
        return Atlas(engine, MemoryDrafts(), scope, last = LastScreen(file)) to scope
    }

    private val View<DoNextData>.data get() = (this as View.Ready).data

    @Test
    fun `it is there before the engine, and a tap on it waits for the engine and is made once`() = runBlocking {
        withContext(main) {
            val file = Memory()
            SampleEngine().use { engine ->
                val (first, scope) = start(engine, file)
                assertEquals(View.Loading, first.doNext.value)
                engine.connect(first.engine)
                until("it is kept") { file.kept != null }
                val shown = first.doNext.value.data
                val count = first.inboxCount.value
                assertTrue(count > 0)
                // Of the thoughts there is only how many.
                assertFalse(file.kept!!.contains("raised bed needs a liner"))
                scope.cancel()
                engine.disconnect()

                val (second, scope2) = start(engine, file)
                // At once: nothing has run between, and the engine has not been heard.
                assertEquals(shown.entries.map { it.id }, second.doNext.value.data.entries.map { it.id })
                assertEquals(shown.overdue.map { it.id }, second.doNext.value.data.overdue.map { it.id })
                assertTrue(shown.routines.isNotEmpty())
                assertEquals(shown.routines.map { it.id }, second.doNext.value.data.routines.map { it.id })
                assertEquals(count, second.inboxCount.value)
                val row = shown.overdue.first()
                val tapped = async { second.toggleDone(row) }
                until("the file is gone") { file.kept == null }
                delay(100)
                assertFalse(tapped.isCompleted)
                engine.connect(second.engine)
                assertTrue(tapped.await() is Outcome.Applied)
                assertEquals(1, engine.runs.size)
                until("the screen has it") { second.doNext.value.data.overdue.none { it.id == row.id } }
                until("it is kept again") { file.kept != null }
                assertFalse(Atlas({ }, MemoryDrafts(), scope2, last = LastScreen(file)).doNext.value.data.overdue.any { it.id == row.id })
                scope2.cancel()
            }
        }
    }

    @Test
    fun `news of when the devices were last heard from reads the devices again, and is no change`() = runBlocking {
        withContext(main) {
            val file = Memory()
            SampleEngine().use { engine ->
                val (atlas, scope) = start(engine, file)
                engine.connect(atlas.engine)
                scope.launch { atlas.reads.watch(ReviewReads.devices).collect {} }
                until("it is kept") { file.kept != null }
                until("the devices are there") { atlas.reads.fresh(ReviewReads.devices) != null }
                delay(500)
                val removed = file.removed
                val asked = engine.reads.toList()
                engine.say("""{"kind":"again","reads":["listDevices"]}""")
                until("they are read again") { engine.reads.size > asked.size }
                delay(500)
                assertEquals(1, engine.reads.size - asked.size)
                assertTrue("listDevices" in engine.reads.last())
                assertEquals(removed, file.removed)
                assertTrue(file.kept != null)
                scope.cancel()
            }
        }
    }

    @Test
    fun `it is gone while a change is on its way, and has nothing of what was erased`() = runBlocking {
        withContext(main) {
            val file = Memory()
            SampleEngine("--disk=0,300").use { engine ->
                val (atlas, scope) = start(engine, file)
                engine.connect(atlas.engine)
                until("it is kept") { file.kept != null }
                val row = atlas.doNext.value.data.overdue.first()
                val tapped = async { atlas.toggleDone(row) }
                atlas.doNext.first { shown -> shown.data.overdue.none { it.id == row.id } }
                delay(150)
                // On the screen, and not confirmed: a start from here on must not show it as it was.
                assertFalse(tapped.isCompleted)
                assertNull(file.kept)
                tapped.await()
                until("it is kept again") { file.kept != null }
                // As when something was erased on another device: everything is read again.
                engine.say("""{"kind":"change","opId":null,"wrote":true,"reads":null}""")
                until("the file is gone") { file.kept == null }
                until("it is kept again") { file.kept != null }
                scope.cancel()
            }
        }
    }

    @Test
    fun `a scrub and the emptying of the trash are sent only once the file is gone`() = runBlocking {
        withContext(main) {
            val file = object : PrivateStore {
                @Volatile var kept: String? = null
                override fun read() = kept
                override fun write(text: String) {
                    kept = text
                }
                override fun remove() {
                    Thread.sleep(200)
                    kept = null
                }
            }
            SampleEngine().use { engine ->
                val scope = CoroutineScope(SupervisorJob() + main)
                val there = mutableListOf<Boolean>()
                val atlas = Atlas({ text ->
                    if (text.startsWith("""{"kind":"run"""")) there += file.kept != null
                    engine.post(text)
                }, MemoryDrafts(), scope, last = LastScreen(file))
                engine.connect(atlas.engine)
                val thought = atlas.reads.answerOf(Queries.inbox).first { it.text != ERASED }.id
                for ((name, input) in listOf(
                    "scrubThought" to buildJsonObject { put("thoughtId", thought); putJsonArray("also") {} },
                    "emptyTrash" to buildJsonObject { putJsonArray("nodeIds") {}; putJsonArray("stepIds") {} },
                )) {
                    until("it is kept") { file.kept != null }
                    val outcome = atlas.run(name, input)
                    assertTrue("$outcome", outcome is Outcome.Applied)
                }
                assertEquals(listOf(false, false), there)
                scope.cancel()
            }
        }
    }

    @Test
    fun `an engine that cannot open its data is not hidden behind it, and a file that cannot be read is none`() = runBlocking {
        withContext(main) {
            val file = Memory()
            SampleEngine().use { engine ->
                val (atlas, scope) = start(engine, file)
                engine.connect(atlas.engine)
                until("it is kept") { file.kept != null }
                scope.cancel()
            }
            val (atlas, scope) = start({ }, file)
            assertTrue(atlas.doNext.value is View.Ready)
            atlas.engine.fail("Atlas could not open its data.")
            assertEquals(View.Failed("Atlas could not open its data."), withTimeout(5000) { atlas.doNext.first { it is View.Failed } })
            assertEquals(0, atlas.inboxCount.value)
            scope.cancel()
            val (torn, scope2) = start({ }, Memory(file.kept!!.dropLast(9)))
            assertEquals(View.Loading, torn.doNext.value)
            scope2.cancel()
        }
    }
}
