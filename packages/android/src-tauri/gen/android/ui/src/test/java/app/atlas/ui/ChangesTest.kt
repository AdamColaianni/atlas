package app.atlas.ui

import java.util.concurrent.Executors
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** What every screen changes things with: made once however often it is tried, taken back with one Undo, and never called done when some of it was not. Against the real engine. */
class ChangesTest {
    private val main = Executors.newSingleThreadExecutor().asCoroutineDispatcher()

    private class App(main: kotlinx.coroutines.CoroutineDispatcher, val engine: SampleEngine) {
        /** The next operation of this name reaches the engine, and its answer is lost. */
        var lose: String? = null
        val scope = CoroutineScope(SupervisorJob() + main)
        val atlas = Atlas({ text ->
            if (lose != null && """"name":"$lose"""" in text) engine.deaf = true
            engine.post(text)
        }, MemoryDrafts(), scope, elapsed = { clock })
        var clock = 0L

        /** What a batch makes of the phone once it is begun. */
        var filled = false

        suspend fun until(what: String, check: suspend () -> Boolean) = try {
            withTimeout(15_000) { while (!check()) delay(10) }
        } catch (_: TimeoutCancellationException) {
            throw AssertionError("Waited too long until $what.")
        }

        suspend fun find(title: String): Node = ITEM_TYPES.firstNotNullOf { type -> atlas.reads.answerOf(ReviewReads.ofType(type)).find { it.title == title } }
        suspend fun logged(id: String) = atlas.reads.answerOf(ItemQueries.detail(id)).history.filter { it.op == "routine.log" }.map { it.opId }.distinct().size

        /** Does it, with the answer to `name` lost on the way: the page was loaded again. */
        suspend fun losing(name: String, work: suspend () -> Outcome): Outcome {
            lose = name
            val asked = scope.async { work() }
            until("$name was asked for") { engine.deaf }
            delay(300)
            lose = null
            engine.deaf = false
            engine.say("""{"kind":"ready"}""")
            return asked.await()
        }

        /** `first` reaches the engine and `then` is made after it. Only after that is it known that the answer to `first` is lost. */
        suspend fun overtaken(first: suspend () -> Outcome, then: suspend () -> Outcome): Outcome {
            lose = "setDeadline"
            val asked = scope.async { first() }
            until("it was asked for") { engine.deaf }
            delay(300)
            lose = null
            engine.deaf = false
            assertTrue(then() is Outcome.Applied)
            engine.say("""{"kind":"ready"}""")
            return asked.await()
        }
    }

    private fun with(work: suspend App.() -> Unit) = runBlocking {
        withContext(main) {
            SampleEngine().use { engine ->
                val app = App(main, engine)
                engine.connect(app.atlas.engine)
                app.until("the engine answers") { app.atlas.doNext.value is View.Ready }
                app.work()
                app.scope.cancel()
            }
        }
    }

    private fun deadline(id: String, day: String?) = "setDeadline" to buildJsonObject { put("nodeId", id); put("deadline", day) }
    private fun log(id: String) = "logRoutine" to buildJsonObject { put("itemId", id) }
    private fun rename(id: String, title: String) = "renameNode" to buildJsonObject { put("nodeId", id); put("title", title) }
    private fun opId(text: String) = Regex(""""opId":"(\w+)"""").find(text)!!.groupValues[1]

    @Test
    fun `a batch whose answer was lost is made once when tried again, and one Undo takes back all of it`() = with {
        val brake = find("Fix the squeaky brake")
        val chain = find("Oil the chain")
        val before = logged(chain.id)
        val calls: List<Call> = listOf(deadline(brake.id, "2027-02-01"), log(chain.id), rename(brake.id, "Fix both brakes"))

        val first = losing("logRoutine") { atlas.batch("Two things", calls) }
        assertTrue((first as Outcome.Failed).uncertain)
        // Nothing goes out after the one whose fate is not known.
        assertFalse(engine.runs.any { "renameNode" in it })
        assertEquals("Fix the squeaky brake", find("Fix the squeaky brake").title)

        assertTrue(atlas.batch("Two things", calls) is Outcome.Applied)
        assertEquals(before + 1, logged(chain.id))
        assertEquals("2027-02-01", find("Fix both brakes").deadline)
        assertEquals(1, engine.runs.count { "startBatch" in it })

        atlas.undo()
        until("it is taken back") { !atlas.undoing.busy }
        assertEquals(chain.lastDoneAt, find("Oil the chain").lastDoneAt)
        assertEquals(null, find("Fix the squeaky brake").deadline)

        // Taken back, the same thing is a new change and not one that was made already.
        assertTrue(atlas.batch("Two things", calls) is Outcome.Applied)
        assertEquals("2027-02-01", find("Fix both brakes").deadline)
        assertEquals(2, engine.runs.count { "startBatch" in it })
    }

    @Test
    fun `a batch of which one was refused is not called done, and what was made of it can be taken back`() = with {
        val brake = find("Fix the squeaky brake")
        val tire = find("Replace the rear tire")
        val calls: List<Call> = listOf(rename(tire.id, "x".repeat(501)), deadline(brake.id, "2027-02-01"))
        val outcome = atlas.batch("Two things", calls)
        assertFalse((outcome as Outcome.Failed).uncertain)
        assertEquals("2027-02-01", find(brake.title).deadline)
        atlas.undo()
        until("it is taken back") { !atlas.undoing.busy }
        assertEquals(null, find(brake.title).deadline)
    }

    @Test
    fun `one change tried again right after no answer keeps its id, and after another change it is a new one`() = with {
        val chain = find("Oil the chain")
        val before = logged(chain.id)
        val (name, input: JsonObject) = log(chain.id)
        fun ids() = engine.runs.filter { "logRoutine" in it }.map(::opId)

        assertTrue((losing("logRoutine") { atlas.run(name, input) } as Outcome.Failed).uncertain)
        assertTrue(atlas.run(name, input) is Outcome.Applied)
        assertEquals(1, ids().distinct().size)
        assertEquals(before + 1, logged(chain.id))

        assertTrue((losing("logRoutine") { atlas.run(name, input) } as Outcome.Failed).uncertain)
        atlas.run("setDeadline", deadline(find("Fix the squeaky brake").id, "2027-02-01").second)
        assertTrue(atlas.run(name, input) is Outcome.Applied)
        assertEquals(3, ids().distinct().size)
        assertNotEquals(ids()[ids().size - 2], ids().last())
    }

    @Test
    fun `on a full phone a change keeps its id through every try, so it is made once when there is room`() = with {
        val chain = find("Oil the chain")
        val (name, input) = log(chain.id)
        val ways: Map<String, suspend () -> Outcome> = mapOf(
            "one change" to { atlas.run(name, input) },
            // The phone fills up when the batch is begun already.
            "a batch" to { atlas.batch("Two things", "both") { engine.full(filled); run(name, input); run(name, buildJsonObject { put("itemId", chain.id); put("doneAt", "2026-12-20T12:00:00.000Z") }) } },
            // One that keeps its id with what is typed in it.
            "a form that makes something" to { atlas.forms.making(FormKey.LIST, mapOf(NAME to "chain")) { atlas.run(name, input, it) } },
        )
        for ((way, press) in ways) {
            val before = logged(chain.id)
            if (way != "a batch") engine.full(true)
            filled = true
            assertEquals(way, "not_saved", (press() as Outcome.Failed).error.code)
            repeat(2) { assertEquals(way, "not_kept", (press() as Outcome.Failed).error.code) }
            filled = false
            engine.full(false)
            val last = press()
            assertTrue("$way: $last", last is Outcome.Applied)
            assertEquals(way, before + if (way == "a batch") 2 else 1, logged(chain.id))
        }
        assertEquals(1, engine.runs.count { "startBatch" in it })
    }

    @Test
    fun `after a while, or once another change was begun, the same thing is a new change`() = with {
        val chain = find("Oil the chain")
        val brake = find("Fix the squeaky brake")
        val before = logged(chain.id)
        val (name, input) = log(chain.id)
        // Made, and its answer lost. The same press the next day is another day's.
        assertTrue((losing(name) { atlas.run(name, input) } as Outcome.Failed).uncertain)
        clock += 24 * 60 * 60 * 1000
        assertTrue(atlas.run(name, input) is Outcome.Applied)
        assertEquals(before + 2, logged(chain.id))

        // Frozen for a night while it waited: that it failed is known only the next day.
        engine.deaf = true
        val asked = scope.async { atlas.run(name, input) }
        until("it was asked for") { engine.runs.count { name in it } == 3 }
        delay(300)
        clock += 24 * 60 * 60 * 1000
        engine.deaf = false
        engine.say("""{"kind":"ready"}""")
        assertTrue((asked.await() as Outcome.Failed).uncertain)
        assertTrue(atlas.run(name, input) is Outcome.Applied)
        assertEquals(before + 4, logged(chain.id))

        // Another change was made after it: the last press is what counts.
        val (set, first) = deadline(brake.id, "2027-02-01")
        val second = deadline(brake.id, "2027-03-01").second
        val several = listOf(set to first, rename(brake.id, "Fix both brakes"))
        for (press in listOf<suspend () -> Outcome>({ atlas.run(set, first) }, { atlas.batch("Two things", several) })) {
            assertTrue((overtaken(press) { atlas.run(set, second) } as Outcome.Failed).uncertain)
            assertTrue(press() is Outcome.Applied)
            assertEquals("2027-02-01", atlas.reads.answerOf(ItemQueries.detail(brake.id)).node.node.deadline)
        }
    }

    @Test
    fun `a batch of which one was refused says how many others were changed`() = with {
        val tire = find("Replace the rear tire")
        val others = listOf("Fix the squeaky brake", "Oil the chain", "Order compost", "Sharpen the mower blade").map { find(it) }
        val refused = rename(tire.id, "x".repeat(501))
        val alone = (atlas.run(refused.first, refused.second) as Outcome.Failed).error.message
        suspend fun said(calls: List<Call>) = atlas.batch("Several things", calls) as Outcome.Failed

        val four = said(others.map { deadline(it.id, "2027-02-01") } + refused)
        assertEquals("$alone The other 4 were changed.", four.error.message)
        // Two operations for each are still four things, and other words for the refusal keep it.
        val twice = said(others.flatMap { listOf(deadline(it.id, "2027-02-02"), rename(it.id, it.title + " soon")) } + refused)
        assertEquals("Too long. The other 4 were changed.", twice.worded("Too long.").error.message)
        assertEquals("$alone The other 1 was changed.", said(listOf(refused, deadline(others[0].id, "2027-02-03"))).error.message)
        // Two parts of one thing, as when its details are edited.
        assertEquals("$alone The other 1 was changed.", said(listOf(deadline(tire.id, "2027-02-03"), refused)).error.message)
        assertEquals(alone, said(listOf(refused, rename(others[0].id, "y".repeat(501)))).error.message)
    }
}
