package app.atlas.ui

import java.util.concurrent.Executors
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** A typed name is kept and stored once, and a selection changes as one, against the real engine over made-up data. */
class AreasAdapterTest {
    private val main = Executors.newSingleThreadExecutor().asCoroutineDispatcher()

    private class App(val engine: SampleEngine, main: kotlinx.coroutines.CoroutineDispatcher) {
        val scope = CoroutineScope(SupervisorJob() + main)
        val atlas = Atlas(engine, MemoryDrafts(), scope)
        var issue: String? = null
        val areas = Areas(atlas, scope, { _, work ->
            scope.launch { issue = (work() as? Outcome.Failed)?.let { if (it.uncertain) MAY_HAVE_APPLIED else it.error.message } }
        }, {})
        val page = areas.pageActions {}

        fun area() = ((areas.shown.value as? View.Ready)?.data as? AreasShown.Page)?.state
        fun card(title: String) = (areas.cards.value as? View.Ready)?.data.orEmpty().values.flatten().find { it.title == title }
        suspend fun whole(id: String) = atlas.reads.answerOf(AreaQueries.area(id))
        suspend fun until(what: String, check: suspend () -> Boolean) = try {
            withTimeout(15_000) { while (!check()) delay(10) }
        } catch (_: TimeoutCancellationException) {
            throw AssertionError("Waited too long until $what. $issue ${areas.draft} ${areas.place.value} ${areas.shown.value}")
        }
    }

    private fun app(work: suspend App.() -> Unit) = runBlocking {
        withContext(main) {
            SampleEngine().use { engine ->
                val app = App(engine, main)
                engine.connect(app.atlas.engine)
                app.until("the areas are there") { app.card("Garden") != null && app.atlas.rows.value is View.Ready }
                app.work()
                app.scope.cancel()
            }
        }
    }

    @Test
    fun `a project is offered once when the engine reports its tasks finished`() = app {
        val garden = card("Garden")!!.id
        areas.openArea(garden)
        val project = whole(garden).topics.single { it.topic.isProject == true }
        check(!project.mayBeFinished)
        until("the project is shown") { area()?.topics?.any { it.id == project.topic.id } == true }
        fun offer() = area()?.topics?.find { it.id == project.topic.id }?.finishOffer
        check(offer() == null)
        for (task in project.items.map { it.node }.filter { it.itemType == "task" && it.status != "done" }) {
            check(atlas.toggleDone((atlas.rows.value as View.Ready).data.row(task)) is Outcome.Applied)
        }
        until("the project can be finished") { offer() != null }
        check(whole(garden).topics.single { it.topic.id == project.topic.id }.mayBeFinished)
        offer()!!(false)
        until("the question is answered") { offer() == null }
    }

    @Test
    fun `a new area keeps the draft and a new topic places it once after a refusal and retry`() = app {
        val capture = atlas.capture
        capture.begin()
        capture.type("sharpen the good chisel")
        areas.createFor(null)

        val long = NewNode("x".repeat(5000), null, "asset", false)
        areas.create(long)
        until("it is refused") { areas.draft?.problem != null }
        assertEquals(long.title, areas.draft?.name)

        // The engine makes it and its answer is lost: the phone is told nothing until it asks again.
        val shed = NewNode("Shed", null, "asset", false)
        engine.deaf = true
        areas.create(shed)
        until("it was asked for") { engine.runs.size == 2 }
        delay(300)
        engine.deaf = false
        atlas.engine.hear("""{"kind":"ready"}""")
        until("it says it may have been saved") { areas.draft?.problem?.startsWith("No answer came back") == true }
        assertEquals("Shed", areas.draft?.name)
        areas.create(shed)
        until("it is chosen in capture") { areas.draft == null && capture.place.value.area?.title == "Shed" }
        assertEquals(1, atlas.reads.answerOf(AreaQueries.areas).count { it.area.title == "Shed" })

        val area = capture.place.value.area!!
        assertEquals(AREA_STARTERS["asset"], whole(area.id).topics.map { it.topic.title })
        areas.createFor(area)
        areas.create(NewNode("Hand tools", area.id, null, false))
        until("the thought is placed") { areas.draft == null && !capture.state.value.open }
        assertEquals("", capture.state.value.draft)
        val item = whole(area.id).topics.single { it.topic.title == "Hand tools" }.items.single().node
        assertEquals("sharpen the good chisel", item.title)
        assertEquals("task", item.itemType)
        assertNull(areas.place.value.page)

        // What the sheet says each kind starts with is what core makes.
        for ((kind, topics) in AREA_STARTERS) {
            val made = atlas.run("createArea", kotlinx.serialization.json.buildJsonObject {
                put("title", kotlinx.serialization.json.JsonPrimitive("Kind $kind"))
                put("areaKind", kotlinx.serialization.json.JsonPrimitive(kind))
                put("starterTopics", kotlinx.serialization.json.JsonPrimitive(true))
            }) as Outcome.Applied
            assertEquals(topics, whole(atlas.reads.answerOf(Queries.written(made.opId, "nodes")).first().entityId).topics.map { it.topic.title })
        }
    }

    @Test
    fun `a selection changes as one, a slip in it is answered, and one Undo takes it all back`() = app {
        val garden = card("Garden")!!.id
        areas.openArea(garden)
        until("the page is there") { area()?.id == garden }
        fun rows() = area()!!.topics.flatMap { it.rows }
        val before = rows()
        val picked = before.filter { it.slipped || it.title == "Sharpen the mower blade" }
        assertEquals(2, picked.size)

        page.selection.select(true)
        picked.forEach { page.selection.pick(it.id) }
        until("they are selected") { area()?.selection?.size == 2 }
        page.selection.bulk(BulkAction.Schedule)
        areas.scheduleSelected(areas.scheduling!!.choices.first { it.label == "Next week" })
        until("they are scheduled") { rows().filter { row -> picked.any { it.id == row.id } }.all { it.window?.startsWith("Week of") == true && !it.slipped } && area()?.selection == null }
        assertEquals(1, engine.runs.count { "resolveSlip" in it })
        assertNull(issue)
        assertEquals(garden, areas.place.value.page)
        until("it can be taken back") { atlas.undoable.value != null }
        atlas.undo()
        until("both are as they were") { rows() == before }

        // Two quick presses move it two places, not one.
        val topics = area()!!.topics.map { it.id }
        page.shift(topics[0], 1)
        page.shift(topics[0], 1)
        until("it is moved twice") { area()!!.topics.map { it.id } == listOf(topics[1], topics[2], topics[0]) }
        assertNull(issue)
    }
}
