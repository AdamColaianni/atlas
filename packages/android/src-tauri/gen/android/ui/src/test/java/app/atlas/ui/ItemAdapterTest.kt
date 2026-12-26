package app.atlas.ui

import java.time.LocalDate
import java.util.concurrent.Executors
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** What is typed in the item sheet's forms is kept through a refusal, and a change is made once, against the real engine. Words here are made up. */
class ItemAdapterTest {
    private val main = Executors.newSingleThreadExecutor().asCoroutineDispatcher()

    private class App(val engine: SampleEngine, main: kotlinx.coroutines.CoroutineDispatcher) {
        /** The next operation of this name reaches the engine, and its answer is lost. */
        var lose: String? = null
        val scope = CoroutineScope(SupervisorJob() + main)
        val atlas = Atlas({ text ->
            if (lose != null && """"name":"$lose"""" in text) engine.deaf = true
            engine.post(text)
        }, MemoryDrafts(), scope)
        val issues = mutableListOf<String>()
        val places = mutableListOf<Pair<String, String?>>()
        val items = Items(atlas, { issues += it }) { areaId, topicId -> places += areaId to topicId }

        suspend fun until(what: String, check: suspend () -> Boolean) = try {
            withTimeout(15_000) { while (!check()) delay(10) }
        } catch (_: TimeoutCancellationException) {
            throw AssertionError("Waited too long until $what: ${items.over} ${items.shown.value} $issues")
        }

        /** Opens the slipped thing of the sample data, as a press on its row does. */
        suspend fun open(): ItemShown.Item {
            engine.connect(atlas.engine)
            scope.launch { items.shown.collect {} }
            until("Do next is read") { atlas.doNext.value is View.Ready }
            atlas.show(Opened.Item((atlas.doNext.value as View.Ready).data.slipped.single { it.title == "Buy a hose splitter" }.id))
            until("the sheet is there") { shown() != null }
            return shown()!!
        }

        /** Presses, with the answer to `name` lost on the way: the page was loaded again. */
        suspend fun losing(name: String, problem: () -> String? = { items.over?.problem }, press: () -> Unit) {
            lose = name
            press()
            until("$name was asked for") { engine.deaf }
            delay(300)
            lose = null
            engine.deaf = false
            engine.say("""{"kind":"ready"}""")
            until("it is uncertain") { problem() == MAY_HAVE_APPLIED }
        }

        fun shown() = (items.shown.value as? View.Ready)?.data as? ItemShown.Item
        suspend fun detail(id: String) = atlas.reads.answerOf(ItemQueries.detail(id))
    }

    private fun with(work: suspend App.() -> Unit) = runBlocking {
        withContext(main) {
            SampleEngine().use { engine ->
                val app = App(engine, main)
                app.work()
                app.scope.cancel()
            }
        }
    }

    @Test
    fun `last done rejects tomorrow and keeps the chosen day east of UTC plus twelve`() = with {
        val topic = open().node.topicId!!
        assertTrue(atlas.run("setSetting", buildJsonObject {
            put("key", "timezone"); put("value", "Pacific/Kiritimati")
        }) is Outcome.Applied)
        assertTrue(atlas.run("createItem", buildJsonObject {
            put("topicId", topic); put("title", "Check the pump"); put("itemType", "routine")
            putJsonObject("fields") { put("rhythm", "weekly") }
        }) is Outcome.Applied)
        val id = atlas.reads.answerOf(ReviewReads.ofType("routine")).single { it.title == "Check the pump" }.id
        atlas.show(Opened.Item(id))
        val today = LocalDate.parse("2026-12-25")
        until("today in the new zone") { shown()?.node?.id == id && shown()?.state?.schedule?.today == today }
        assertEquals(items.today, shown()!!.state.schedule.today)
        // A stale calendar can still submit a day the engine now refuses.
        items.logDone(id, today.plusDays(1))
        until("the refusal on the sheet") { items.refusal() != null }
        assertEquals("That day hasn’t come yet. Choose today or an earlier one.", items.refusal())
        assertNull(shown()!!.state.lastDone)
        items.logDone(id, today.minusDays(1))
        until("the day picked") { shown()?.state?.lastDone == today.minusDays(1) }
        assertNull(items.refusal())
        assertTrue(""""doneOn":"2026-12-24"""" in engine.runs.last())
        assertTrue(""""doneAt":"2026-12-24T12:00:00.000Z"""" in engine.runs.last())
        assertEquals("Thu, Dec 24", shown()!!.state.row.routine!!.lastDone)
    }

    @Test
    fun `relative windows skip birthdays and later occurrences of yearly dates`() = with {
        val topic = open().node.topicId!!
        suspend fun add(title: String, date: String, birthday: Boolean = false) {
            val made = atlas.run("createItem", buildJsonObject {
                put("topicId", topic)
                put("itemType", if (birthday) "person" else "date")
                put("title", title)
                putJsonObject("fields") {
                    if (birthday) put("birthday", date) else {
                        put("date", date)
                        put("repeats", "yearly")
                    }
                }
            })
            assertTrue(made is Outcome.Applied)
        }
        add("Romy Green", "1992-05-08", birthday = true)
        add("Past start", "2024-04-13")
        add("Future start", "2026-12-28")
        val flags = atlas.reads.answerOf(PlanQueries.flagsFrom(LocalDate.parse("2026-12-25")))
        assertTrue(flags.any { it.title == "Romy Green" && it.itemType == "person" && it.repeats == "yearly" })
        assertTrue(flags.any { it.title == "Past start" })
        until("the stored future date is offered") { shown()?.state?.schedule?.anchors?.any { it.title == "Future start" } == true }
        val anchors = shown()!!.state.schedule.anchors!!
        assertTrue(anchors.none { it.title == "Romy Green" || it.title == "Past start" })
        assertEquals("Yearly", anchors.single { it.title == "Future start" }.yearlyLabel)
    }

    @Test
    fun `a refused edit keeps what was typed, also when the form was closed meanwhile`() = with {
        val item = open()
        items.act(item, NodeAction.Edit)
        val form = items.over as ItemOver.Edit
        val typed = form.now + (NAME to "x".repeat(501))
        items.edit(form, typed)
        items.closeOver()
        until("it is refused") { items.over?.problem != null }
        assertEquals(typed, (items.over as ItemOver.Edit).now)
        assertEquals("Buy a hose splitter", detail(item.node.id).node.node.title)

        // Both parts of an edit are one change, and one Undo takes back both.
        val again = items.over as ItemOver.Edit
        items.edit(again, typed + (NAME to "Buy two hose splitters") + (NOTES to "Brass, not plastic."))
        until("it is saved") { items.over == null }
        assertEquals("Buy two hose splitters", detail(item.node.id).node.node.title)
        assertEquals("Brass, not plastic.", detail(item.node.id).node.more.body)
        atlas.undo()
        until("it is taken back") { !atlas.undoing.busy }
        assertEquals("Buy a hose splitter", detail(item.node.id).node.node.title)
        assertNull(detail(item.node.id).node.more.body)

        val original = item.state.originals.first()
        items.words(original)
        items.reword(items.over as ItemOver.Wording, "y".repeat(100_001))
        until("the wording is refused") { items.over?.problem != null }
        assertEquals(100_001, (items.over as ItemOver.Wording).now.length)
    }

    @Test
    fun `what is put back after a save that failed is saved too`() = with {
        val item = open()
        val id = item.node.id
        val name = item.node.title
        items.act(item, NodeAction.Edit)
        val form = items.over as ItemOver.Edit
        items.edit(form, form.now + (NAME to "Buy two hose splitters") + (NOTES to "n".repeat(100_001)))
        until("the notes are refused") { items.over?.problem != null }
        assertEquals("Buy two hose splitters", detail(id).node.node.title)
        // The old name again, and nothing else: the renaming's own answer is lost, and it is asked for once more.
        losing("renameNode") { items.edit(items.over as ItemOver.Edit, form.before) }
        items.edit(items.over as ItemOver.Edit, form.before)
        until("it is saved") { items.over == null }
        assertEquals(name, detail(id).node.node.title)
        assertNull(detail(id).node.more.body)

        val original = item.state.originals.first()
        items.words(original)
        losing("editThought") { items.reword(items.over as ItemOver.Wording, "other words") }
        items.reword(items.over as ItemOver.Wording, original.words)
        until("the wording is saved") { items.over == null }
        assertEquals(original.words, atlas.reads.answerOf(ItemQueries.thought(original.id)).text)
        // Force more than one page, with the last edit on the last nonempty page.
        val events = withTimeout(5000) {
            atlas.reads.historyPages(limit = 1) { ItemQueries.thoughtHistory(original.id, it, 1) }.first { it.data != null }.data!!
        }
        val changes = historyOf(events, emptyMap(), Format("UTC", "2027-01-01")).flatMap { it.edits }
        assertEquals(WordingEdit("Thought", "other words", original.words), changes.first())

        val topic = item.node.topicId!!
        items.ask(topic, NodeAction.Edit)
        until("the name is asked for") { items.over is ItemOver.Edit }
        val before = (items.over as ItemOver.Edit).before
        losing("renameNode") { items.edit(items.over as ItemOver.Edit, before + (NAME to "Shed")) }
        items.edit(items.over as ItemOver.Edit, before)
        until("the name is saved") { items.over == null }
        assertEquals(before.getValue(NAME), detail(topic).node.node.title)
    }

    @Test
    fun `a period whose answer was lost is made once, and the slip it answers is undone with it`() = with {
        val item = open()
        val id = item.node.id
        items.schedule(item.node, ScheduleChange.NewPeriod)
        lose = "createPeriod"
        items.makePeriod(items.over as ItemOver.NewPeriod, "Mud season", LocalDate.of(2027, 3, 1), LocalDate.of(2027, 4, 15))
        until("it was asked for") { engine.runs.any { "createPeriod" in it } }
        delay(300)
        lose = null
        engine.deaf = false
        // The page was loaded again, so the answer never comes.
        engine.say("""{"kind":"ready"}""")
        until("it is uncertain") { items.over?.problem == MAY_HAVE_APPLIED }

        val form = items.over as ItemOver.NewPeriod
        assertEquals("Mud season", periodName(form.now))
        items.makePeriod(form, "Mud season", LocalDate.of(2027, 3, 1), LocalDate.of(2027, 4, 15))
        until("it is saved") { items.over == null }
        val made = atlas.reads.answerOf(Queries.periods).filter { it.title == "Mud season" }
        assertEquals(1, made.size)
        assertEquals(made.single().id, detail(id).node.node.periodId)

        atlas.undo()
        until("it is taken back") { !atlas.undoing.busy }
        assertTrue(detail(id).node.node.slipped)
        assertEquals("day", detail(id).node.node.windowKind)
    }

    @Test
    fun `a window before a date and a type whose answers were lost are made once, and the window stays typed until it is set`() = with {
        val item = open()
        val id = item.node.id
        until("there is something to count back from") { shown()?.state?.schedule?.anchors?.any { it.title == "Charity ride" } == true }
        val ride = shown()!!.state.schedule.anchors!!.single { it.title == "Charity ride" }
        val draft = RelativeDraft("21", ride.id)
        items.relative.keep(id, draft)
        val choice = ScheduleChange.Window(WindowChoice("21 days before Charity ride", "relative", ride.id, 21))
        losing("resolveSlip", items::refusal) { items.schedule(item.node, choice) }
        assertEquals(draft, items.relative.of(id))
        items.schedule(item.node, choice)
        until("it is set") { items.relative.of(id) == null && items.refusal() == null }
        until("the sheet says so") { shown()?.state?.schedule?.selected == choice.choice }
        // The slip it answered is counted once.
        assertEquals(1, detail(id).node.node.slipCount)

        suspend fun changed() = detail(id).history.filter { it.op == "node.type" }.map { it.opId }.distinct().size
        losing("changeItemType", items::refusal) { items.changeType(id, "idea") }
        items.changeType(id, "idea")
        until("the type is changed") { engine.runs.count { "changeItemType" in it } == 2 && items.refusal() == null }
        assertEquals("idea", detail(id).node.node.itemType)
        assertEquals(1, changed())
        assertEquals(choice.choice, shown()!!.state.schedule.selected)
    }

    @Test
    fun `an area and its topics are renamed, moved a level, and merged from their settings`() = with {
        engine.connect(atlas.engine)
        until("the areas are read") { atlas.rows.value is View.Ready }
        suspend fun areas() = atlas.reads.answerOf(AreaQueries.areas).associate { it.area.title to it.area.id }
        suspend fun topics(area: String) = atlas.reads.answerOf(AreaQueries.area(areas().getValue(area))).topics.associate { it.topic.title to it.topic.id }

        // What was typed stays with the refusal.
        val tools = topics("Garden").getValue("Tools")
        items.ask(tools, NodeAction.Edit)
        until("the name is asked for") { items.over is ItemOver.Edit }
        items.edit(items.over as ItemOver.Edit, mapOf(NAME to "x".repeat(501)))
        until("it is refused") { items.over?.problem != null }
        assertEquals(501, (items.over as ItemOver.Edit).now.getValue(NAME).length)
        items.edit(items.over as ItemOver.Edit, mapOf(NAME to "Shed", NOTES to "Keep the spare key here."))
        until("it is renamed") { items.over == null }
        assertEquals(tools, topics("Garden")["Shed"])
        assertEquals("Keep the spare key here.", detail(tools).node.node.body)

        // A topic that still holds items is not made an item: core would turn them into checklist steps.
        items.ask(tools, NodeAction.Demote)
        until("it says what is in the way") { (items.over as? ItemOver.Demote)?.blocked == true }
        assertTrue((items.over as ItemOver.Demote).effects.contains("needs a topic. Move it out first."))
        items.demote(items.over as ItemOver.Demote, setOf(topics("Garden").getValue("To buy")))
        until("it is refused") { items.over?.problem != null }
        assertEquals(tools, topics("Garden")["Shed"])
        assertEquals("Keep the spare key here.", detail(tools).node.node.body)
        items.closeOver()

        // Two topics become one, and the screen stays.
        items.ask(tools, NodeAction.Merge)
        until("it asks into which") { items.over is ItemOver.Merge }
        items.merge(items.over as ItemOver.Merge, setOf(topics("Garden").getValue("To buy")))
        until("they are one") { items.over == null }
        assertNull(topics("Garden")["Shed"])
        val survivor = topics("Garden").getValue("To buy")
        val merged = atlas.reads.answerOf(AreaQueries.sources(survivor)).mergedFrom.single { it.node.id == tools }
        assertEquals("Shed", merged.node.title)
        assertEquals("Keep the spare key here.", merged.node.body)
        assertTrue(merged.mergedAt != null)
        assertEquals(emptyList<Any>(), places)

        // An area with one topic folds into a topic of another area, whose page takes the place of its own.
        val flat = areas().getValue("Old flat")
        atlas.run("restoreNode", buildJsonObject { put("nodeId", flat) })
        val garden = areas().getValue("Garden")
        items.ask(flat, NodeAction.Demote)
        until("it asks where to") { (items.over as? ItemOver.Demote)?.blocked == false }
        items.demote(items.over as ItemOver.Demote, setOf(garden))
        until("it is a topic") { places.isNotEmpty() }
        assertEquals(listOf(garden to flat), places)
        assertEquals(flat, topics("Garden")["Old flat"])
        items.ask(flat, NodeAction.Promote)
        until("it says what happens") { items.over is ItemOver.Promote }
        assertEquals("Its 1 item moves unchanged into one topic called General. $LEVEL_NOTE", (items.over as ItemOver.Promote).effects)
        items.promote(items.over as ItemOver.Promote)
        until("it is an area again") { items.over == null }
        assertEquals(flat, areas()["Old flat"])
        assertEquals(emptyList<String>(), issues)
    }
}
