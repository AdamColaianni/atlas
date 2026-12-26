package app.atlas.ui

import java.util.concurrent.Executors
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** What the screens are given besides their own data, and that all of it comes with a change and not after another trip. Against the real engine; words are made up. */
class ConnectionsTest {
    private val main = Executors.newSingleThreadExecutor().asCoroutineDispatcher()

    private class App(val engine: SampleEngine, main: kotlinx.coroutines.CoroutineDispatcher) {
        val scope = CoroutineScope(SupervisorJob() + main)
        val atlas = Atlas(engine, MemoryDrafts(), scope)
        private val change: (String, suspend () -> Outcome) -> Unit = { _, work -> scope.launch { work() } }
        val lists = ListsAdapter(atlas, change)
        val review = ReviewAdapter(atlas, change)
        val planning = Planning(atlas, change, {}, { _, _, _ -> })
        val areas = Areas(atlas, scope, change, {})
        val items = Items(atlas, {}, { _, _ -> })

        fun open(vararg shown: Flow<*>) = shown.forEach { scope.launch { it.collect {} } }

        suspend fun until(what: String, check: suspend () -> Boolean) = try {
            withTimeout(15_000) { while (!check()) delay(10) }
        } catch (_: TimeoutCancellationException) {
            throw AssertionError("Waited too long until $what.")
        }

        /** Nothing is on its way any more. */
        suspend fun quiet() {
            var seen = -1
            while (seen != engine.crossings.get()) {
                seen = engine.crossings.get()
                delay(700)
            }
        }

        suspend fun run(name: String, input: JsonObjectBuilder.() -> Unit) = (atlas.run(name, buildJsonObject(input)) as Outcome.Applied)
        suspend fun task(title: String) = atlas.reads.answerOf(ReviewReads.ofType("task")).first { it.title == title }
        fun notice(): String? = atlas.notices.tryReceive().getOrNull()
        val next get() = (atlas.doNext.value as View.Ready).data
    }

    private fun with(work: suspend App.() -> Unit) = runBlocking {
        withContext(main) {
            SampleEngine().use { engine ->
                val app = App(engine, main)
                engine.connect(app.atlas.engine)
                try {
                    app.until("the engine answers") { app.atlas.doNext.value is View.Ready }
                    app.work()
                } finally {
                    app.scope.cancel()
                }
            }
        }
    }

    @Test
    fun `what every screen reads comes with the change, in one message`() = with {
        val task = task("Replace the rear tire")
        val garden = atlas.reads.answerOf(AreaQueries.areas).first { it.area.title == "Garden" }.area.id
        areas.openArea(garden)
        atlas.show(Opened.Item(task.id))
        open(planning.timeline, planning.periods, planning.beside, lists.shown, review.types, review.changed, review.trash, review.settings, areas.shown, items.shown, items.places, items.people)
        review.type.value = "task"
        until("all of it is there") { listOf(planning.timeline.value, planning.periods.value, lists.shown.value.view, review.types.value, review.changed.value, review.trash.value, review.settings.value, areas.shown.value, items.shown.value, items.places.value).all { it is View.Ready } }
        quiet()
        engine.reads.clear()
        run("renameNode") { put("nodeId", task.id); put("title", "Replace both tires") }
        fun shows(view: View<*>?) = "Replace both tires" in view.toString()
        until("the shaped ones are drawn") { ((items.shown.value as? View.Ready)?.data as? ItemShown.Item)?.node?.title == "Replace both tires" }
        assertTrue(shows(review.types.value))
        assertTrue(shows(atlas.doNext.value))
        assertTrue(shows(lists.shown.value.view) || lists.shown.value.place == ListPlace.All)
        assertTrue((planning.timeline.value as View.Ready).data.state.months.any { month -> month.work.any { it.title == "Replace both tires" } })
        delay(200)
        assertEquals(emptyList<String>(), engine.reads)
        // The routine offers, and where the area and its topics came from, are read a moment later, so that they hold no tap up.
        quiet()
        assertEquals(setOf("getWarnings", "getNode"), engine.reads.mapTo(HashSet()) { Regex(""""name":"(\w+)"""").find(it)!!.groupValues[1] })
    }

    @Test
    fun `projects are found among the types, with their count, and can be finished there`() = with {
        open(review.types)
        review.type.value = "project"
        fun types() = (review.types.value as? View.Ready)?.data
        until("the projects are there") { types()?.state?.type == "project" }
        assertEquals(listOf("task", "project", "routine"), types()!!.state.counts.keys.take(3))
        assertEquals(listOf("Spring planting"), types()!!.state.rows.map { it.title })
        assertEquals(1, types()!!.state.counts["project"])
        val row = types()!!.state.rows.single()
        assertEquals("project", row.kind)
        assertEquals("topic", types()!!.nodes.getValue(row.id).kind)
        atlas.toggleDone(row)
        until("it is finished") { types()!!.state.rows.single().done }
    }

    @Test
    fun `a finished row in a list has its date, and an open one has none`() = with {
        val task = task("Order compost")
        val open = task("Replace the rear tire")
        run("createList") { put("title", "Errands before dark"); put("nodeIds", kotlinx.serialization.json.JsonArray(listOf(task.id, open.id).map { kotlinx.serialization.json.JsonPrimitive(it) })) }
        val list = atlas.reads.answerOf(ListReads.all).first { it.title == "Errands before dark" }
        open(lists.shown)
        lists.open(ListPlace.Saved(list.id))
        fun rows() = (lists.shown.value.view as? View.Ready)?.data?.page?.all.orEmpty().associateBy { it.id }
        until("the list is open") { rows().size == 2 }
        assertTrue(rows().getValue(task.id).finished!!.startsWith("Thu, Dec 24"))
        assertNull(rows().getValue(open.id).finished)
    }

    @Test
    fun `two periods with one name show their dates in the window buttons, and others do not`() = with {
        for ((start, end) in listOf("2027-03-01" to "2027-03-31", "2027-09-01" to "2027-09-30")) run("createPeriod") { put("title", "Holiday"); put("startDate", start); put("endDate", end) }
        // One that is over is not on offer, so it makes no other one ambiguous.
        run("createPeriod") { put("title", "Summer 2027"); put("startDate", "2026-06-01"); put("endDate", "2026-08-31") }
        until("they are offered") { next.windows.count { it.label.startsWith("Holiday") } == 2 && (atlas.rows.value as View.Ready).data.periods.size == 5 }
        assertEquals(listOf("Holiday · Mar 1 – 31, 2027", "Holiday · Sep 1 – 30, 2027"), next.windows.map { it.label }.filter { it.startsWith("Holiday") })
        assertEquals(1, next.windows.count { it.label == "Summer 2027" })
    }

    @Test
    fun `an action that has a confirmation says it once it is kept`() = with {
        open(planning.beside)
        val slipped = next.slipped.first()
        atlas.addToDoNext(task("Fix the squeaky brake").id)
        assertEquals("Added to Do next.", notice())
        atlas.resolveSlip(slipped, "someday")
        assertEquals("Moved to Someday.", notice())
        assertTrue(atlas.trashThought("01ARZ3NDEKTSV4RRFFQ69G5FAV") is Outcome.Failed)
        assertNull(notice())
        atlas.trashThought(atlas.reads.answerOf(Queries.inbox).first().id)
        assertEquals("Thought moved to Trash.", notice())

        run("createPeriod") { put("title", "Fall 2026"); put("startDate", "2026-09-01"); put("endDate", "2026-11-30") }
        val fall = atlas.reads.answerOf(Queries.periods).first { it.title == "Fall 2026" }
        val both = (next.returning + next.open).filter { it.kind == "task" }.map { it.id }.distinct().take(2)
        for (id in both) run("setWindow") { put("nodeId", id); putJsonObject("window") { put("kind", "period"); put("periodId", fall.id) } }
        fun group() = (planning.beside.value as? View.Ready)?.data?.groups?.find { it.period.id == fall.id && it.ids.size == 2 }
        until("they can be carried") { group() != null }
        val group = group()!!
        assertNull(notice())
        planning.carry(group, group.choices.first { it.label == "Next week" })
        until("they are carried") { planning.moving == null }
        assertEquals("Carried 2 from Fall 2026 to Next week.", notice())
        assertNull(notice())
    }
}
