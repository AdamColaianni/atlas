package app.atlas.ui

import java.util.concurrent.Executors
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.yield
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

internal suspend fun Atlas.finishedOrchard(): String {
    check(run("createArea", buildJsonObject {
        put("title", "Orchard"); put("areaKind", "work")
    }, quiet = true) is Outcome.Applied)
    val area = reads.answerOf(Queries.areas).single { it.area.title == "Orchard" }.area
    check(run("createTopic", buildJsonObject {
        put("areaId", area.id); put("title", "Planting"); put("isProject", true)
    }, quiet = true) is Outcome.Applied)
    val project = reads.answerOf(Queries.areaTree(area.id)).topics.single().topic
    check(run("markDone", buildJsonObject { put("nodeId", project.id) }, quiet = true) is Outcome.Applied)
    return area.id
}

/** What is typed is never lost and never stored twice, against the real engine. Words here are made up. */
class CaptureTest {
    private val main = Executors.newSingleThreadExecutor().asCoroutineDispatcher()

    private class App(engine: SampleEngine, drafts: Drafts, main: kotlinx.coroutines.CoroutineDispatcher) {
        val scope = CoroutineScope(SupervisorJob() + main)
        val atlas = Atlas(engine, drafts, scope)

        suspend fun texts() = atlas.reads.answerOf(Queries.inbox).map { it.text }
        suspend fun until(what: String, check: suspend () -> Boolean) = try {
            withTimeout(15_000) { while (!check()) delay(10) }
        } catch (_: kotlinx.coroutines.TimeoutCancellationException) {
            throw AssertionError("Waited too long until $what: ${atlas.capture.state.value} ${atlas.capture.place.value}")
        }
    }

    @Test
    fun `area answers choose a fitting topic before storing and keep an empty area's draft`() = runBlocking {
        withContext(main) {
            SampleEngine().use { engine ->
                val drafts = MemoryDrafts()
                val app = App(engine, drafts, main)
                engine.connect(app.atlas.engine)
                val capture = app.atlas.capture
                try {
                    val before = app.texts()
                    app.until("areas are ready") { app.atlas.rows.value is View.Ready }
                    suspend fun area(title: String): MatchRow {
                        val node = app.atlas.reads.answerOf(Queries.areas).single { it.area.title == title }.area
                        return MatchRow((app.atlas.rows.value as View.Ready).data.row(node), "Shares words", false)
                    }
                    val garden = area("Garden")
                    suspend fun placed(words: String, type: String?, topic: String) {
                        capture.begin()
                        capture.type(words)
                        capture.choose(PlaceChoice(type = type))
                        capture.putIn(garden)
                        app.until("capture closes") { !capture.state.value.open }
                        assertEquals(Draft(), drafts.kept)
                        assertEquals("Placed in Garden › $topic.", app.atlas.notices.tryReceive().getOrThrow())
                        val items = app.atlas.reads.answerOf(ReviewReads.ofType(type ?: "task"))
                        assertEquals(topic, items.single { it.title == words }.topicTitle)
                    }
                    placed("Buy twine", null, "To buy")
                    placed("The rake has a short handle", "fact", "Tools")
                    check(app.atlas.run("createTopic", buildJsonObject {
                        put("areaId", garden.row.id); put("title", "To-dos"); put("defaultType", "task")
                    }, quiet = true) is Outcome.Applied)
                    placed("Clean the rake", null, "To-dos")
                    check(app.atlas.run("createArea", buildJsonObject {
                        put("title", "Orchard"); put("areaKind", "work")
                    }, quiet = true) is Outcome.Applied)
                    val empty = area("Orchard")
                    capture.begin()
                    capture.type("Plant a pear tree")
                    capture.putIn(empty)
                    app.until("the empty area is chosen") { capture.state.value.choice.areaId == empty.row.id }
                    check(capture.state.value.open)
                    assertEquals("Plant a pear tree", drafts.kept.text)
                    assertEquals(before, app.texts())
                } finally {
                    app.scope.cancel()
                }
            }
        }
    }

    @Test
    fun `put in skips finished projects and takes the chosen type or the destination default`() = runBlocking {
        withContext(main) {
            SampleEngine().use { engine ->
                val drafts = MemoryDrafts()
                val app = App(engine, drafts, main)
                engine.connect(app.atlas.engine)
                val capture = app.atlas.capture
                try {
                    val before = app.texts()
                    val orchard = app.atlas.finishedOrchard()
                    capture.begin()
                    capture.type("Orchard path")
                    app.until("area match") { capture.matches.value.rows.any { it.row.id == orchard } }
                    val area = capture.matches.value.rows.single { it.row.id == orchard }
                    val writes = engine.runs.size
                    capture.putIn(area)
                    app.until("no topic selected") { capture.place.value.choice == PlaceChoice(orchard, "") }
                    assertNull(capture.place.value.topic)
                    check(capture.state.value.open)
                    assertEquals("Orchard path", drafts.kept.text)
                    assertEquals(writes, engine.runs.size)
                    check(app.atlas.run("createTopic", buildJsonObject {
                        put("areaId", orchard); put("title", "Wildflowers"); put("defaultType", "idea")
                    }, quiet = true) is Outcome.Applied)
                    suspend fun placed(match: MatchRow, expected: String) {
                        val text = capture.state.value.text
                        capture.putIn(match)
                        app.until("placed") { !capture.state.value.open }
                        val rows = app.atlas.reads.answerOf(ReviewReads.ofType(expected))
                        assertEquals("Wildflowers", rows.single { it.title == text }.topicTitle)
                    }
                    placed(area, "idea")
                    capture.begin()
                    capture.type("Wildflowers border")
                    app.until("topic match") { capture.matches.value.rows.any { it.row.title == "Wildflowers" } }
                    val topic = capture.matches.value.rows.single { it.row.title == "Wildflowers" }
                    placed(topic, "idea")
                    capture.begin()
                    capture.type("Wildflowers by the gate")
                    capture.choose(PlaceChoice(type = "task"))
                    placed(topic, "task")
                    assertEquals(before, app.texts())
                } finally {
                    app.scope.cancel()
                }
            }
        }
    }

    @Test
    fun `keeping a repeat always says so and opens the finished item only when enabled`() = runBlocking {
        withContext(main) {
            SampleEngine().use { engine ->
                val app = App(engine, MemoryDrafts(), main)
                engine.connect(app.atlas.engine)
                val capture = app.atlas.capture
                try {
                    for (enabled in listOf(false, true)) {
                        capture.openNewItem = enabled
                        capture.type("Order compost")
                        capture.begin()
                        app.until("the finished match") { capture.matches.value.rows.any { it.done && it.row.title == "Order compost" } }
                        val row = capture.matches.value.rows.first { it.done && it.row.title == "Order compost" }.row
                        capture.same(row)
                        app.until("the offer") { capture.state.value.again != null && !capture.state.value.busy }
                        capture.close()
                        assertEquals(if (enabled) Opened.Item(row.id) else null, app.atlas.opened.value)
                        check(app.atlas.notices.tryReceive().getOrThrow().startsWith("Counted as a repeat"))
                    }
                } finally {
                    app.scope.cancel()
                }
            }
        }
    }

    @Test
    fun `a thought whose answer was lost with the app is stored once, and its draft goes`() = runBlocking {
        withContext(main) {
            val drafts = MemoryDrafts()
            SampleEngine("--empty").use { engine ->
                val first = App(engine, drafts, main)
                engine.connect(first.atlas.engine)
                first.until("the engine answers") { first.atlas.reads.answerOf(Queries.inbox).isEmpty() }
                engine.deaf = true
                first.atlas.capture.begin()
                first.atlas.capture.type("paint the gate")
                first.atlas.capture.later()
                first.until("it was asked for") { engine.runs.size == 1 }
                assertEquals("paint the gate", drafts.kept.text)
                val opId = drafts.kept.opId
                assertEquals(true, opId != null && engine.runs[0].contains(opId))
                delay(300)
                first.scope.cancel()
                engine.disconnect()

                // The app starts again with what its file holds. The page's request reaches the same copy.
                engine.deaf = false
                val second = App(engine, drafts, main)
                engine.connect(second.atlas.engine)
                second.until("the draft goes") { second.atlas.capture.state.value.draft == "" }
                assertNull(drafts.kept.opId)
                assertEquals(listOf("paint the gate"), second.texts())

                // And where the words are given again under that id, they are not stored a second time.
                val again = second.atlas.run("captureThought", kotlinx.serialization.json.buildJsonObject {
                    put("text", kotlinx.serialization.json.JsonPrimitive("paint the gate"))
                    put("matchLimit", kotlinx.serialization.json.JsonPrimitive(0))
                }, opId!!)
                assertEquals(true, again is Outcome.Applied)
                assertEquals(1, second.texts().size)
                second.scope.cancel()
            }
        }
    }

    @Test
    fun `a thought tried again and again on a full phone is stored once when there is room`() = runBlocking {
        withContext(main) {
            val drafts = MemoryDrafts()
            SampleEngine("--empty").use { engine ->
                val app = App(engine, drafts, main)
                engine.connect(app.atlas.engine)
                val capture = app.atlas.capture
                app.until("the engine answers") { app.texts().isEmpty() }
                engine.full(true)
                capture.begin()
                capture.type("oil the hinges")
                val ids = mutableListOf<String?>()
                for (said in listOf("This was not saved", "Nothing was changed", "Nothing was changed")) {
                    capture.later()
                    app.until("it says: $said") { !capture.state.value.busy && capture.state.value.problem?.startsWith(said) == true }
                    // On disk too, for when the app is closed to free some space.
                    ids += drafts.kept.opId
                }
                assertEquals(1, ids.toSet().size)
                assertEquals(true, ids[0] != null)
                engine.full(false)
                capture.later()
                app.until("it is stored") { !capture.state.value.open }
                assertEquals(listOf("oil the hinges"), app.texts())
                assertEquals(Draft(), drafts.kept)
                app.scope.cancel()
            }
        }
    }

    @Test
    fun `a thought is placed, taken back, and left for later, and a refusal keeps the words`() = runBlocking {
        withContext(main) {
            SampleEngine().use { engine ->
                val drafts = MemoryDrafts()
                val app = App(engine, drafts, main)
                engine.connect(app.atlas.engine)
                val capture = app.atlas.capture
                val before = app.texts()

                capture.begin()
                capture.type("  grease the bike chain guard \n twice")
                app.until("there is a place") { capture.place.value.topic != null && !capture.matches.value.looking }
                val tools = capture.place.value.areas.first { it.title == "Garden" }
                capture.choose(PlaceChoice(areaId = tools.id))
                app.until("the area's topics are there") { capture.place.value.area == tools && capture.place.value.topic != null }
                capture.placeNew()
                app.until("it is placed") { !capture.state.value.open }
                assertEquals(before, app.texts())
                assertEquals(Draft(), drafts.kept)

                // Undo takes back the placing, never the thought.
                app.atlas.undo()
                app.until("it is back in the Inbox") { app.texts().size == before.size + 1 }
                assertEquals("  grease the bike chain guard \n twice", app.texts().last())

                capture.begin()
                capture.type("x".repeat(100_001))
                capture.later()
                app.until("it is refused") { capture.state.value.problem != null }
                assertEquals(100_001, capture.state.value.draft.length)
                assertEquals(100_001, drafts.kept.text.length)
                assertEquals(before.size + 1, app.texts().size)
                app.scope.cancel()
            }
        }
    }

    @Test
    fun `what is shared is there after a kill, and is stored once when it is answered`() = runBlocking {
        withContext(main) {
            val drafts = MemoryDrafts()
            SampleEngine("--empty").use { engine ->
                val first = App(engine, drafts, main)
                first.atlas.capture.type("ask about the gate")
                first.atlas.capture.share("https://example.org/gates", "1.7")
                first.scope.cancel()

                val second = App(engine, drafts, main)
                second.atlas.capture.share("https://example.org/gates", "1.7") // Android made the activity again with the same intent.
                assertEquals("ask about the gate\nhttps://example.org/gates", second.atlas.capture.state.value.draft)
                engine.connect(second.atlas.engine)
                second.until("the engine answers") { second.texts().isEmpty() }
                second.atlas.capture.begin()
                second.atlas.capture.later()
                second.until("it is stored") { !second.atlas.capture.state.value.open }
                assertEquals(listOf("ask about the gate\nhttps://example.org/gates"), second.texts())
                assertEquals("", drafts.kept.text)
                second.scope.cancel()
            }
        }
    }

    @Test
    fun `a share after words that may be stored already stores neither twice`() = runBlocking {
        withContext(main) {
            val drafts = MemoryDrafts()
            SampleEngine("--empty").use { engine ->
                val first = App(engine, drafts, main)
                engine.connect(first.atlas.engine)
                first.until("the engine answers") { first.texts().isEmpty() }
                engine.deaf = true
                first.atlas.capture.begin()
                first.atlas.capture.type("paint the gate")
                first.atlas.capture.later()
                first.until("it was asked for") { engine.runs.size == 1 }
                // While it is being stored, and the app is killed before the answer.
                first.atlas.capture.share("linseed or tar?")
                assertEquals("paint the gate\nlinseed or tar?", drafts.kept.text)
                delay(300)
                first.scope.cancel()
                engine.disconnect()

                engine.deaf = false
                val second = App(engine, drafts, main)
                second.atlas.capture.share("https://example.org/tar")
                second.atlas.capture.begin()
                second.atlas.capture.later() // At once, before it is known what became of the first words.
                engine.connect(second.atlas.engine)
                second.until("it is stored") { !second.atlas.capture.state.value.open }
                assertEquals(listOf("paint the gate", "linseed or tar?\nhttps://example.org/tar"), second.texts().sortedDescending())
                assertEquals(Draft(), drafts.kept)

                // And one that comes while another thought is stored, with the answer heard this time.
                second.atlas.capture.type("sweep the shed")
                second.atlas.capture.begin()
                second.atlas.capture.later()
                second.atlas.capture.share("which broom?")
                second.until("it is stored") { !second.atlas.capture.state.value.open }
                assertEquals("which broom?", second.atlas.capture.state.value.draft)
                assertEquals(Draft("which broom?"), drafts.kept)
                assertEquals(1, second.texts().count { it.startsWith("sweep the shed") })
                second.scope.cancel()
            }
        }
    }

    @Test
    fun `what a search finds takes the place of the matches, and the answer is about the thought`() = runBlocking {
        withContext(main) {
            SampleEngine().use { engine ->
                val drafts = MemoryDrafts()
                val app = App(engine, drafts, main)
                engine.connect(app.atlas.engine)
                val capture = app.atlas.capture
                val link = "https://example.org/p/4821"
                try {
                    val before = app.texts()
                    val found = app.atlas.reads.answerOf(Queries.matches("order compost", null)).map { it.node.id }
                    capture.type("tomato seeds")
                    capture.begin()
                    app.until("its own matches") { !capture.matches.value.looking && capture.matches.value.rows.isNotEmpty() }
                    val own = capture.matches.value.rows.map { it.row.id }
                    check(own != found)

                    // Every list that is not said to be on its way is the one for the words then in the box.
                    val seen = mutableListOf<Matches>()
                    val watching = launch { capture.matches.collect { seen += it } }
                    yield()
                    capture.search(" order compost ")
                    // Not found yet: an answer about a match that was up before is not taken.
                    capture.same(capture.matches.value.rows.first().row)
                    check(!capture.state.value.busy)
                    app.until("the search's matches") { !capture.matches.value.looking && capture.matches.value.search == "order compost" }
                    assertEquals(found, capture.matches.value.rows.map { it.row.id })
                    seen.clear()
                    capture.search("")
                    app.until("its own matches again") { !capture.matches.value.looking && capture.matches.value.search.isEmpty() }
                    assertEquals(own, capture.matches.value.rows.map { it.row.id })
                    check(seen.filter { it.search.isEmpty() }.all { list -> list.rows.map { it.row.id } == own })
                    watching.cancel()

                    // A new thought: the link is what is placed, and the words searched for are nowhere.
                    capture.close()
                    capture.type(link)
                    capture.begin()
                    assertEquals("", capture.state.value.search)
                    capture.search("order compost")
                    app.until("the finished match") { !capture.matches.value.looking && capture.matches.value.rows.any { it.done && it.row.title == "Order compost" } }
                    assertEquals(link, drafts.kept.text)
                    val row = capture.matches.value.rows.first { it.done && it.row.title == "Order compost" }.row
                    capture.same(row)
                    app.until("the offer") { capture.state.value.again != null && !capture.state.value.busy }
                    capture.search("tomato")
                    assertEquals("", capture.state.value.search)
                    capture.close()
                    assertEquals(before, app.texts())
                    assertEquals(listOf(link), app.atlas.reads.answerOf(ItemQueries.detail(row.id)).thoughts.map { it.text }.filter { it == link || it == "order compost" })

                    // One from the Inbox.
                    val waiting = app.atlas.reads.answerOf(Queries.inbox).first()
                    capture.beginFor(waiting.id, waiting.text)
                    capture.search("order compost")
                    app.until("the search's matches") { !capture.matches.value.looking && capture.matches.value.search == "order compost" }
                    capture.partOf(row)
                    app.until("it is placed") { !capture.state.value.open }
                    assertEquals("", capture.state.value.search)
                    assertEquals(before - waiting.text, app.texts())
                    check(app.atlas.reads.answerOf(ItemQueries.detail(row.id)).thoughts.any { it.id == waiting.id })
                } finally {
                    app.scope.cancel()
                }
            }
        }
    }
}
