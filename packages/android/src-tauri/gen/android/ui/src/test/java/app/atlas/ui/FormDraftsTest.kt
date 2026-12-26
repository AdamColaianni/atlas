package app.atlas.ui

import java.io.File
import java.io.IOException
import java.time.LocalDate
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
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** What is typed in a form is there until it is saved or cancelled, and a thing is made once, however the form and the app were closed. Against the real engine; words are made up. */
class FormDraftsTest {
    private val main = Executors.newSingleThreadExecutor().asCoroutineDispatcher()

    private class Memory(@Volatile var kept: String? = null) : PrivateStore {
        /** The phone does not remove it. */
        @Volatile var stays = false
        override fun read() = kept
        override fun write(text: String) {
            kept = text
        }
        override fun remove() {
            Thread.sleep(50)
            if (stays) throw IOException("It stays.")
            kept = null
        }
    }

    /** One run of the app. */
    private class App(val engine: SampleEngine, val file: Memory, main: kotlinx.coroutines.CoroutineDispatcher, last: PrivateStore? = null) {
        var clock = 0L

        /** The next operation of this name reaches the engine, and nothing it says is heard after that. */
        var lose: String? = null
        val drafts = MemoryDrafts()
        val sent = mutableListOf<Pair<String, Boolean>>()
        val scope = CoroutineScope(SupervisorJob() + main)
        val atlas = Atlas({ text ->
            if (text.startsWith("""{"kind":"run"""")) sent += name(text) to (file.kept != null)
            if (lose != null && """"name":"$lose"""" in text) engine.deaf = true
            engine.post(text)
        }, drafts, scope, last = last?.let(::LastScreen), elapsed = { clock }, forms = file)
        private val change: (String, suspend () -> Outcome) -> Unit = { _, work -> scope.launch { work() } }
        val items = Items(atlas, {}, { _, _ -> })
        val areas = Areas(atlas, scope, change, {})
        val lists = ListsAdapter(atlas, change)
        val review = ReviewAdapter(atlas, change)
        val planning = Planning(atlas, change, {}, { _, _, _ -> })

        suspend fun begin() {
            engine.connect(atlas.engine)
            for (shown in listOf(items.shown, items.places, lists.shown, planning.periods, review.settings)) scope.launch { shown.collect {} }
            until("the engine answers") { planning.periods.value is View.Ready && lists.shown.value.view is View.Ready && items.places.value is View.Ready && review.settings.value is View.Ready }
        }

        fun kill() {
            atlas.leaving()
            scope.cancel()
            engine.disconnect()
        }

        suspend fun until(what: String, check: suspend () -> Boolean) = try {
            withTimeout(15_000) { while (!check()) delay(10) }
        } catch (_: TimeoutCancellationException) {
            throw AssertionError("Waited too long until $what: ${items.over} ${areas.draft} ${lists.sheet?.problem} ${planning.form?.state} ${file.kept}")
        }

        /** Presses. The engine does it, and the answer is lost: the page was loaded again. */
        suspend fun losing(press: () -> Unit) {
            val before = engine.runs.size
            engine.deaf = true
            press()
            until("it was asked for") { engine.runs.size > before }
            delay(300)
        }

        fun heardAgain() {
            engine.deaf = false
            engine.say("""{"kind":"ready"}""")
        }

        suspend fun task(title: String) = atlas.reads.answerOf(ReviewReads.ofType("task")).first { it.title == title }
        suspend fun garden() = atlas.reads.answerOf(AreaQueries.areas).first { it.area.title == "Garden" }.area
        fun ids(name: String) = engine.runs.filter { name(it) == name }.map { Regex(""""opId":"(\w+)"""").find(it)!!.groupValues[1] }

        companion object {
            fun name(text: String) = Regex(""""name":"(\w+)"""").find(text)!!.groupValues[1]
        }
    }

    private fun with(file: Memory = Memory(), last: PrivateStore? = null, work: suspend App.() -> Unit) = runBlocking {
        withContext(main) {
            SampleEngine().use { engine ->
                val app = App(engine, file, main, last)
                app.begin()
                try {
                    app.work()
                } finally {
                    app.scope.cancel()
                }
            }
        }
    }

    private suspend fun App.next(): App {
        kill()
        engine.deaf = false
        return App(engine, file, main).also { it.begin() }
    }

    @Test
    fun `what is typed in a form is there when it is opened again, until Cancel is pressed`() = with {
        val task = task("Fix the squeaky brake")
        suspend fun open(action: NodeAction) {
            items.ask(task.id, action)
            until("the form is there") { items.over != null }
        }
        open(NodeAction.Wait)
        items.typing((items.over as ItemOver.Waiting).copy(reason = "the shop on Elm"))
        items.closeOver()
        open(NodeAction.AddLink)
        items.typing((items.over as ItemOver.AddLink).copy(kind = LinkKind.Url, text = "https://example.com/brakes"))
        items.closeOver()
        open(NodeAction.Wait)
        assertEquals("the shop on Elm", (items.over as ItemOver.Waiting).reason)
        items.cancelOver()
        open(NodeAction.Wait)
        assertEquals("", (items.over as ItemOver.Waiting).reason)
        items.closeOver()
        open(NodeAction.AddLink)
        assertEquals(LinkKind.Url to "https://example.com/brakes", (items.over as ItemOver.AddLink).let { it.kind to it.text })
        items.closeOver()

        // An area that comes meanwhile does not close the sheet that chooses among them.
        val seen = mutableListOf<View<*>>()
        val watching = scope.launch { items.places.collect { seen += it } }
        atlas.run("createArea", buildJsonObject { put("title", "Attic"); put("areaKind", "asset"); put("starterTopics", true) })
        until("it is among the places") { (items.places.value as? View.Ready)?.data?.areas.orEmpty().any { it.title == "Attic" } }
        watching.cancel()
        assertTrue(seen.none { it is View.Loading })

        areas.actions.create()
        areas.typing(NewNode("Shed", null, "work", true))
        areas.closeDraft()
        areas.actions.create()
        assertEquals(listOf("Shed", "work", true), areas.draft!!.let { listOf(it.name, it.kind, it.reference) })
        areas.cancelDraft()
        areas.actions.create()
        assertEquals("", areas.draft!!.name)
        areas.closeDraft()

        lists.actions(null) { _, _ -> }.act(ListAction.New)
        val typed = ListDraft("Shelves", garden().id, "State", setOf("waiting"))
        (lists.sheet as ListSheet.Edit).typing(typed)
        lists.close(lists.sheet!!)
        assertEquals(typed, ListSheet.Edit(atlas).draft)
        lists.cancel(ListSheet.Edit(atlas))
        assertNull(ListSheet.Edit(atlas).draft)

        planning.create()
        planning.form!!.state.onDraft("Mud season", LocalDate.of(2027, 3, 1), null)
        planning.closeForm()
        planning.create()
        assertEquals("Mud season" to LocalDate.of(2027, 3, 1), planning.form!!.state.let { it.name to it.start })
        planning.cancelForm()
        until("nothing of it is in the file") { file.kept == null || "Mud" !in file.kept!! }
    }

    @Test
    fun `what is typed is there after the app was killed, over what changed meanwhile, and is gone once it is saved`() = with {
        val task = task("Fix the squeaky brake")
        fun form(on: App, name: String, notes: String) = ItemOver.Edit(task.id, "task", emptyList(), mapOf(NAME to name, NOTES to notes)).also { on.items.typing(it.copy(now = it.before + (NOTES to "Try the other cable first."))) }
        form(this, task.title, "")
        val second = next()
        second.atlas.run("renameNode", buildJsonObject { put("nodeId", task.id); put("title", "Fix both brakes") })
        second.atlas.show(Opened.Item(task.id))
        second.until("the item is there") { ((second.items.shown.value as? View.Ready)?.data as? ItemShown.Item)?.node?.title == "Fix both brakes" }
        second.items.act((second.items.shown.value as View.Ready).data as ItemShown.Item, NodeAction.Edit)
        val open = second.items.over as ItemOver.Edit
        assertEquals("Fix both brakes" to "Try the other cable first.", open.now[NAME] to open.now[NOTES])
        second.items.edit(open, open.now)
        second.until("it is saved") { second.items.over == null }
        second.until("the file is gone") { file.kept == null }
        assertEquals("Try the other cable first.", second.atlas.reads.answerOf(ItemQueries.detail(task.id)).node.more.body)
        val third = second.next()
        assertNull(third.atlas.forms.of(FormKey.edit(task.id)))
        third.scope.cancel()
    }

    @Test
    fun `a thing whose answer was lost is made once, also when its form was closed and when the app was killed`() = with {
        // An area. The form is closed, and something else is done before it is tried again.
        val attic = NewNode("Attic", null, "asset", false)
        areas.actions.create()
        losing { areas.create(attic) }
        areas.closeDraft()
        heardAgain()
        until("it is not known") { areas.draft?.problem != null }
        areas.closeDraft()
        atlas.run("setDeadline", buildJsonObject { put("nodeId", task("Fix the squeaky brake").id); put("deadline", "2027-02-01") })
        clock += 24 * 60 * 60 * 1000
        areas.actions.create()
        assertEquals("Attic", areas.draft!!.name)
        areas.create(attic)
        until("it is made") { areas.draft == null && atlas.forms.of(FormKey.AREA) == null }
        assertEquals(1, atlas.reads.answerOf(AreaQueries.areas).count { it.area.title == "Attic" })
        assertEquals(1, ids("createArea").distinct().size)

        // A list.
        val sheet = ListSheet.Edit(atlas)
        lists.sheet = sheet
        val shelves = ListDraft("Shelves", null, "By hand", emptySet())
        losing { lists.save(sheet, shelves) }
        lists.close(sheet)
        heardAgain()
        until("the sheet is back") { lists.sheet === sheet }
        lists.close(sheet)
        val again = ListSheet.Edit(atlas)
        lists.sheet = again
        assertEquals(shelves, again.draft)
        lists.save(again, shelves)
        until("the list is made") { lists.sheet == null }
        assertEquals(1, atlas.reads.answerOf(ListReads.all).count { it.title == "Shelves" })

        // A period made for a thing: the period was made and the app was killed before anything else.
        val brake = task("Fix the squeaky brake")
        items.askPeriod(brake.id)
        until("the form is there") { items.over is ItemOver.NewPeriod }
        val (from, to) = LocalDate.of(2027, 3, 1) to LocalDate.of(2027, 4, 15)
        lose = "createPeriod"
        items.makePeriod(items.over as ItemOver.NewPeriod, "Mud season", from, to)
        until("the period is asked for") { engine.deaf }
        delay(300)
        val second = next()
        assertNull(second.atlas.reads.answerOf(ItemQueries.detail(brake.id)).node.node.periodId)
        second.items.askPeriod(brake.id)
        second.until("the form is there") { second.items.over is ItemOver.NewPeriod }
        assertEquals("Mud season", periodName((second.items.over as ItemOver.NewPeriod).now))
        second.items.makePeriod(second.items.over as ItemOver.NewPeriod, "Mud season", from, to)
        second.until("it is made") { second.items.over == null }
        val made = second.atlas.reads.answerOf(Queries.periods).filter { it.title == "Mud season" }
        assertEquals(1, made.size)
        assertEquals(made.single().id, second.atlas.reads.answerOf(ItemQueries.detail(brake.id)).node.node.periodId)

        // A topic: killed on the way, and made. Its form starts empty again.
        val garden = second.garden()
        second.areas.createFor(Choice(garden.id, garden.title))
        second.losing { second.areas.create(NewNode("Compost", garden.id, null, false)) }
        assertTrue("Compost" in file.kept!!)
        val third = second.next()
        third.until("its draft is done with") { third.atlas.forms.of(FormKey.topic(garden.id)) == null }
        assertEquals(1, third.atlas.reads.answerOf(AreaQueries.area(garden.id)).topics.count { it.topic.title == "Compost" })
        third.scope.cancel()
    }

    @Test
    fun `a period made for a thing is made again when it was taken back, and not when it is there`() = with {
        val brake = task("Fix the squeaky brake")
        val (from, to) = LocalDate.of(2027, 3, 1) to LocalDate.of(2027, 4, 15)
        val key = FormKey.periodFor(brake.id)
        val values = periodValues("Mud season", from.toString(), to.toString())
        val made = atlas.forms.making(key, values) { atlas.run("createPeriod", buildJsonObject { values.forEach { (name, text) -> put(name, text) } }, it) }
        atlas.run("undoOperation", buildJsonObject { put("opId", (made as Outcome.Applied).opId) })
        items.askPeriod(brake.id)
        until("the form is there") { items.over is ItemOver.NewPeriod }
        items.makePeriod(items.over as ItemOver.NewPeriod, "Mud season", from, to)
        until("it is made") { items.over == null }
        val period = atlas.reads.answerOf(Queries.periods).single { it.title == "Mud season" }
        assertEquals(period.id, atlas.reads.answerOf(ItemQueries.detail(brake.id)).node.node.periodId)
    }

    @Test
    fun `the old name of a list and of a period, put back after a lost answer, is saved`() = with {
        val list = atlas.reads.answerOf(ListReads.all).first { it.title == "Weekend errands" }
        val sheet = ListSheet.Edit(atlas, list)
        lists.sheet = sheet
        losing { lists.save(sheet, sheet.before.copy(name = "Errands")) }
        heardAgain()
        until("it is not known") { sheet.problem != null }
        // Closed and opened again in between, as the list was at the beginning.
        lists.close(sheet)
        val again = ListSheet.Edit(atlas, list)
        lists.sheet = again
        assertEquals("Errands", again.draft!!.name)
        lists.save(again, again.before)
        until("it is saved") { lists.sheet == null }
        assertEquals("Weekend errands", atlas.reads.answerOf(ListReads.all).first { it.id == list.id }.title)

        planning.go(PlanPage.Periods)
        val spring = atlas.reads.answerOf(Queries.periods).first { it.title == "Spring 2027" }
        val (from, to) = LocalDate.parse(spring.startDate) to LocalDate.parse(spring.endDate)
        planning.edit(spring.id)
        losing { planning.save("Spring", from, to.plusDays(1)) }
        heardAgain()
        until("it is not known either") { planning.form?.state?.problem != null }
        planning.save(spring.title, from, to)
        until("it is saved too") { planning.form == null }
        val now = atlas.reads.answerOf(Queries.periods).first { it.id == spring.id }
        assertEquals(listOf(spring.title, spring.endDate), listOf(now.title, now.endDate))
        assertTrue("startDate" !in engine.runs.last())
    }

    @Test
    fun `a setting and a period edited again the next day are new changes`() = with {
        planning.go(PlanPage.Periods)
        val spring = atlas.reads.answerOf(Queries.periods).first { it.title == "Spring 2027" }
        val (from, to) = LocalDate.parse(spring.startDate) to LocalDate.parse(spring.endDate)
        planning.edit(spring.id)
        losing { planning.save("Spring", from, to) }
        heardAgain()
        until("it is not known") { planning.form?.state?.problem != null }
        clock += 24 * 60 * 60 * 1000
        planning.save("Spring", from, to)
        until("it is saved") { planning.form == null }
        assertEquals(2, ids("editPeriod").distinct().size)

        fun limitProblem() = (review.settings.value as View.Ready).data.limitProblem
        losing { review.setLimit(4) }
        heardAgain()
        until("the limit is not known") { limitProblem() != null }
        review.setLimit(4)
        until("it is set") { limitProblem() == null && ids("setSetting").size == 2 }
        assertEquals(1, ids("setSetting").distinct().size)
        delay(300)
        losing { review.setLimit(3) }
        heardAgain()
        until("the limit is not known again") { limitProblem() != null }
        clock += 24 * 60 * 60 * 1000
        review.setLimit(3)
        until("it is set again") { ids("setSetting").size == 4 }
        assertNotEquals(ids("setSetting")[2], ids("setSetting")[3])
    }

    @Test
    fun `a list that was refused while another sheet was open comes back with its name and why`() = with {
        val sheet = ListSheet.Edit(atlas)
        lists.sheet = sheet
        val typed = ListDraft("n".repeat(501), null, "By hand", emptySet())
        lists.save(sheet, typed)
        lists.close(sheet)
        val other = ListSheet.People(atlas)
        lists.sheet = other
        until("it is refused") { sheet.problem != null }
        assertEquals(other, lists.sheet)
        lists.close(other)
        assertEquals(sheet, lists.sheet)
        assertEquals(typed, sheet.draft)
        assertEquals(sheet.problem, atlas.forms.of(FormKey.LIST)!!.problem)
    }

    @Test
    fun `a draft remembers the starting text across restart and requires a choice for each changed field`() = with {
        val task = task("Fix the squeaky brake")
        val start = mapOf(NAME to task.title, NOTES to "")
        items.typing(ItemOver.Edit(task.id, "task", emptyList(), start, mapOf(NAME to "Fit new pads", NOTES to "Front brake")))
        val second = next()
        try {
            second.atlas.run("renameNode", buildJsonObject { put("nodeId", task.id); put("title", "Replace brake") })
            second.atlas.run("editNode", buildJsonObject { put("nodeId", task.id); put("body", "Rear brake") })
            val edits = second.items
            edits.ask(task.id, NodeAction.Edit)
            second.until("the edit opens") { edits.over is ItemOver.Edit }
            val form = edits.over as ItemOver.Edit
            val review = edits.review!!
            assertEquals(setOf(NAME, NOTES), review.pending.keys)
            assertEquals(ChangedField("Fit new pads", "Replace brake"), review.pending[NAME])
            edits.edit(form, form.now)
            assertTrue(edits.over === form)
            review.decide(NAME, true)
            assertFalse(review.ready)
            edits.closeOver()
            edits.ask(task.id, NodeAction.Edit)
            second.until("the choice is remembered") { edits.over is ItemOver.Edit }
            assertEquals(setOf(NOTES), edits.review!!.pending.keys)
            edits.review!!.decide(NOTES, false)
            val again = edits.over as ItemOver.Edit
            edits.edit(again, again.now + (NOTES to "Rear brake"))
            second.until("mine and the saved text are both kept") { edits.over == null }
            assertEquals("Rear brake", second.task("Fit new pads").body)
        } finally {
            second.scope.cancel()
        }
    }

    @Test
    fun `scrub removes old wordings in capture and all matching drafts including starting values and retries`() = with {
        val thought = atlas.reads.answerOf(Queries.inbox).first { it.text != ERASED }
        val task = task("True the front wheel")
        val old = "Blue cupboard\nLocker number 37"
        fun wording(text: String) = buildJsonObject { put("thoughtId", thought.id); put("text", text) }
        atlas.run("editThought", wording(old))
        atlas.run("editThought", wording(task.title))
        val place = atlas.reads.answerOf(ItemQueries.traces(thought.id)).first { it.place == task.id }
        val scrub = buildJsonObject { put("thoughtId", thought.id); putJsonArray("also") { add(place.ref) } }
        val forms = atlas.forms
        forms.keep(FormKey.waiting(task.id)) { it.copy(values = mapOf("why" to "a call")) }
        forms.keep(FormKey.AREA, mapOf(NAME to old)) { it.copy(values = mapOf(NAME to "Kitchen")) }
        forms.keep(FormKey.LIST) { it.copy(attempt = FormTry(ulid(), mapOf(NAME to old))) }
        forms.keep(FormKey.PERIOD) { it.copy(values = mapOf(NAME to "Holiday")) }
        forms.keep(FormKey.words(thought.id)) { it.copy(values = mapOf(NAME to "something else")) }
        atlas.capture.type("Check the BLUE CUPBOARD tomorrow")
        atlas.leaving()
        file.stays = true
        assertTrue(atlas.run("scrubThought", scrub) is Outcome.Failed)
        assertEquals("Check the BLUE CUPBOARD tomorrow", drafts.kept.text)
        assertEquals(5, forms.keys.size)
        file.stays = false
        assertTrue(atlas.run("scrubThought", scrub) is Outcome.Applied)
        assertEquals(setOf(FormKey.PERIOD), forms.keys)
        assertNull(file.kept)
        assertEquals("", atlas.capture.state.value.draft)
        assertEquals(Draft(), drafts.kept)
        assertEquals(ERASED, atlas.reads.answerOf(ItemQueries.thought(thought.id)).text)
    }

    @Test
    fun `a remote scrub closes the editor and discards a draft started from the erased value`() = with {
        val task = task("True the front wheel")
        items.ask(task.id, NodeAction.Edit)
        until("the editor opens") { items.over is ItemOver.Edit }
        val form = items.over as ItemOver.Edit
        items.typing(form.copy(now = form.now + (NAME to "Wheel alignment")))
        atlas.leaving()
        assertTrue(file.kept!!.contains(task.title))
        atlas.run("renameNode", buildJsonObject { put("nodeId", task.id); put("title", ERASED) })
        engine.say("""{"kind":"change","opId":null,"wrote":true,"reads":null}""")
        until("the old title is gone") { items.over == null && file.kept == null }
        assertNull(atlas.forms.of(FormKey.edit(task.id)))
    }

    @Test
    fun `the file is gone before a scrub is sent, and a scrub is refused when the phone does not remove it`() {
        val screen = Memory()
        with(last = screen) {
            val thought = atlas.reads.answerOf(Queries.inbox).first { it.text != ERASED }
            val scrub: JsonObject = buildJsonObject { put("thoughtId", thought.id); putJsonArray("also") {} }
            val empty: JsonObject = buildJsonObject { putJsonArray("nodeIds") {}; putJsonArray("stepIds") {} }
            fun type(text: String) = items.typing(ItemOver.Wording(thought.id, thought.text, text))
            type("the lock is 0000")
            until("it is in the file") { file.kept?.contains("0000") == true }

            for (one in listOf(file, screen)) {
                until("the last screen is kept") { screen.kept != null }
                one.stays = true
                for ((name, input) in listOf("scrubThought" to scrub, "emptyTrash" to empty)) {
                    val refused = atlas.run(name, input) as Outcome.Failed
                    assertFalse(refused.uncertain)
                    assertTrue(refused.error.message, refused.error.message.startsWith("This phone would not remove a file"))
                }
                assertEquals(emptyList<Any>(), sent)
                one.stays = false
                // Nothing was erased, so what was typed is kept through a kill.
                until("it is in the file again") { file.kept?.contains("0000") == true }
            }

            assertTrue(atlas.run("scrubThought", scrub) is Outcome.Applied)
            assertEquals(listOf("scrubThought" to false), sent)
            until("the draft about it is gone") { atlas.forms.of(FormKey.words(thought.id)) == null }
            delay(500)
            assertNull(file.kept)
        }
    }

    @Test
    fun `a file that the phone does not remove is emptied, and one it does not empty either is told of`() {
        val folder = File.createTempFile("atlas", "").apply { delete(); mkdir() }
        try {
            val file = object : File(folder, "kept") {
                override fun delete() = false
            }
            file.writeText("the lock is 0000")
            removeOrEmpty(file)
            assertEquals("", file.readText())
            // Neither can be done to a folder with something in it.
            assertTrue(runCatching { removeOrEmpty(folder) }.exceptionOrNull() is IOException)
            removeOrEmpty(File(folder, "none"))
        } finally {
            folder.deleteRecursively()
        }
    }
}
