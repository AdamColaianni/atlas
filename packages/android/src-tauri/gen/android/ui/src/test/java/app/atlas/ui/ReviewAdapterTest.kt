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
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** What the lists and the trash could lose, against the real engine. Words here are made up. */
class ReviewAdapterTest {
    private val main = Executors.newSingleThreadExecutor().asCoroutineDispatcher()

    private class App(val engine: SampleEngine, main: kotlinx.coroutines.CoroutineDispatcher) {
        val scope = CoroutineScope(SupervisorJob() + main)
        var refuseNextPage = false
        val atlas = Atlas(EngineLink { request ->
            if (refuseNextPage && "searchPage" in request && "\"offset\":30" in request) {
                refuseNextPage = false
                val id = json.parseToJsonElement(request).jsonObject["id"]
                engine.say("""{"kind":"reply","id":$id,"ok":false,"error":{"code":"refused","message":"Try again."}}""")
            } else engine.post(request)
        }, MemoryDrafts(), scope)
        var refusal: String? = null
        private val change: (String, suspend () -> Outcome) -> Unit = { _, work -> scope.launch { (work() as? Outcome.Failed)?.let { refusal = ReviewWords.failure(it) } } }
        val lists = ListsAdapter(atlas, change)
        val review = ReviewAdapter(atlas, change)

        init {
            engine.connect(atlas.engine)
            // As when the screens are open.
            for (shown in listOf(lists.shown, review.trash)) scope.launch { shown.collect {} }
        }

        suspend fun until(what: String, check: suspend () -> Boolean) = try {
            withTimeout(15_000) { while (!check()) delay(10) }
        } catch (_: kotlinx.coroutines.TimeoutCancellationException) {
            throw AssertionError("Waited too long until $what: ${lists.shown.value} ${lists.sheet?.problem} $refusal")
        }

        suspend fun titles() = atlas.reads.answerOf(ListReads.all).map { it.title }
        val lines get() = (lists.shown.value.view as? View.Ready)?.data?.lists.orEmpty()
        val page get() = (lists.shown.value.view as? View.Ready)?.data?.page
        val trashed get() = (review.trash.value as? View.Ready)?.data
    }

    private fun with(work: suspend App.() -> Unit) = runBlocking {
        withContext(main) { SampleEngine().use { engine -> App(engine, main).run { work(); scope.cancel() } } }
    }

    @Test
    fun `a new list keeps what was filled in after a refusal and after no answer, and is made once`() = with {
        until("the lists are there") { lines.size == 2 }
        val sheet = ListSheet.Edit(atlas)
        lists.sheet = sheet
        val refused = ListDraft("n".repeat(501), null, "By hand", emptySet())
        lists.save(sheet, refused)
        until("it is refused") { sheet.problem != null }
        assertEquals(refused, sheet.draft)
        assertEquals(sheet, lists.sheet)

        // The answer is lost, and the sheet was closed meanwhile.
        val draft = ListDraft("Shed shelves", null, "State", setOf("waiting"))
        val before = engine.runs.size
        engine.deaf = true
        lists.save(sheet, draft)
        until("it was asked for") { engine.runs.size == before + 1 }
        lists.close(sheet)
        delay(300)
        engine.deaf = false
        atlas.engine.hear("""{"kind":"ready"}""")
        until("the sheet is back") { lists.sheet === sheet && sheet.problem != null }
        assertEquals(draft, sheet.draft)

        lists.save(sheet, draft)
        until("the new list is open") { lists.sheet == null && page?.state?.title == "Shed shelves" }
        assertEquals(1, titles().count { it == "Shed shelves" })
    }

    @Test
    fun `several things are put away as one change, and one Undo takes all of it back`() = with {
        until("the lists are there") { lines.any { it.title == "Weekend errands" } }
        lists.open(ListPlace.Saved(lines.first { it.title == "Weekend errands" }.id))
        until("the list is open") { page?.state?.title == "Weekend errands" }
        val held = page!!.all.map { it.title }
        assertEquals(2, held.size)
        val actions = lists.actions(page) { _, _ -> }
        page!!.all.forEach { actions.selection.pick(it.id) }
        actions.selection.bulk(BulkAction.Delete)
        until("they are gone") { page?.all?.isEmpty() == true && lists.selection == null }
        assertNull(refusal)
        assertNotNull(atlas.undoable.value)
        atlas.undo()
        until("both are back") { page?.all?.map { it.title } == held }
    }

    private suspend fun App.addItems(count: Int, name: String, person: Boolean = false) {
        val topic = atlas.reads.answerOf(ReviewReads.ofType("task")).first().topicId!!
        for (i in (if (person) 0 else 1)..count) {
            val made = atlas.run("createItem", buildJsonObject {
                put("topicId", topic)
                put("title", if (i == 0) name else "$name $i")
                put("itemType", if (i == 0) "person" else "task")
            })
            check(made is Outcome.Applied) { made.toString() }
        }
    }

    @Test
    fun `search retries the same page and appends to the last hit without moving earlier hits`() = with {
        addItems(63, "Seedlings")
        scope.launch { review.found.collect {} }
        review.query.value = "Seedlings"
        fun results() = (review.found.value as? View.Ready)?.data?.state
        until("the first 30") { results()?.results?.size == 30 }
        val first = results()!!
        assertEquals(63, first.total)
        assertTrue(first.hasMore)
        refuseNextPage = true
        review.moreResults()
        until("the same control can retry") { results()?.retry == true }
        assertEquals(first.results, results()!!.results)
        review.moreResults()
        until("the next 30") { results()?.results?.size == 60 }
        val next = results()!!
        assertEquals(first.results, next.results.take(30))
        review.moreResults()
        until("the final three") { results()?.hasMore == false }
        assertEquals(next.results, results()!!.results.take(60))
        assertEquals((1..63).map { "Seedlings $it" }.toSet(), results()!!.results.map { it.title }.toSet())
    }

    @Test
    fun `show all reaches past 500 changes and preserves the prefix`() = with {
        addItems(503, "Orchard")
        scope.launch { review.changed.collect {} }
        fun week() = (review.changed.value as? View.Ready)?.data?.state
        until("the first 500") { week()?.added?.size == 500 }
        val first = week()!!
        val total = first.totals!!.added
        assertTrue(total >= 503)
        review.showAll(total)
        until("the whole week") { week()?.added?.size == total }
        assertEquals(first.added, week()!!.added.take(500))
        assertEquals(503, week()!!.added.count { it.title.startsWith("Orchard ") })
    }

    @Test
    fun `a person first appears with every mention across search and node lookup pages`() = with {
        addItems(501, "Linnea", person = true)
        val id = atlas.reads.answerOf(ReviewReads.ofType("person")).single { it.title == "Linnea" }.id
        val sizes = mutableListOf<Int>()
        scope.launch { lists.shown.collect { (it.view as? View.Ready)?.data?.page?.let { sizes.add(it.all.size) } } }
        lists.open(ListPlace.Person(id))
        until("every open mention") { page?.all?.size == 501 && sizes.isNotEmpty() }
        assertEquals(listOf(501), sizes.distinct())
        assertEquals((1..501).map { "Linnea $it" }.toSet(), page!!.all.map { it.title }.toSet())
        assertTrue(engine.reads.any { "searchPage" in it && "400" in it })
    }

    @Test
    fun `an original thought in search shows the archive state of its item`() = with {
        val id = atlas.reads.answerOf(ReviewReads.search("hose splitter")).hits.first { it.thought != null }.node!!.node.id
        assertTrue(atlas.run("archiveNode", buildJsonObject { put("nodeId", id) }) is Outcome.Applied)
        scope.launch { review.found.collect {} }
        review.query.value = "hose splitter"
        fun hits() = (review.found.value as? View.Ready)?.data?.state?.results.orEmpty()
        until("the archived item's original thoughts are found") { hits().any { it.meta.startsWith("Original thought") } }
        assertTrue(hits().filter { it.meta.startsWith("Original thought") }.all { it.id == id && it.archived })
    }

    @Test
    fun `moving a private thought to Trash keeps its words and hides it from search and Inbox`() = with {
        val thought = atlas.reads.answerOf(Queries.inbox).first { it.privacy == "none" }
        val search = ReviewReads.search("folders")
        assertTrue(atlas.reads.answerOf(search).hits.any { it.thought?.id == thought.id })
        assertTrue(atlas.trashThought(thought.id) is Outcome.Applied)
        until("the thought is in the trash") { trashed?.entries?.firstOrNull()?.line?.id == thought.id }
        val row = trashed!!.entries.first()
        assertEquals(TrashKind.Thought, row.kind)
        assertEquals(thought.text, row.line.title)
        assertTrue(row.line.private)
        assertNotNull(row.line.date)
        assertEquals("trashed", atlas.reads.answerOf(ItemQueries.thought(thought.id)).status)
        assertTrue(atlas.reads.answerOf(Queries.inbox).none { it.id == thought.id })
        assertTrue(atlas.reads.answerOf(search).hits.none { it.thought?.id == thought.id })
    }

    @Test
    fun `restoring a thought returns it to the Inbox and leaves the item in Trash`() = with {
        val thought = atlas.reads.answerOf(Queries.inbox).first { it.text == ERASED }
        assertTrue(atlas.trashThought(thought.id) is Outcome.Applied)
        until("both are listed") { trashed?.entries?.size == 2 }
        val entry = trashed!!.entries.single { it.kind == TrashKind.Thought }
        assertEquals("Scrubbed", entry.line.title)
        review.restore(entry)
        until("only the item remains") { trashed?.entries?.singleOrNull()?.kind == TrashKind.Node }
        assertEquals(thought, atlas.reads.answerOf(Queries.inbox).single { it.id == thought.id })
        assertNull(refusal)
    }

    @Test
    fun `emptying the trash removes what was listed when it was asked for, and nothing trashed since`() = with {
        val thoughts = atlas.reads.answerOf(Queries.inbox)
        for (thought in thoughts.take(2)) assertTrue(atlas.trashThought(thought.id) is Outcome.Applied)
        until("an item and two thoughts are there") { trashed?.entries?.size == 3 }
        review.askToEmpty(true)
        until("it asks") { trashed?.confirming == true }
        val late = atlas.reads.answerOf(ReviewReads.ofType("task")).first { it.title == "Order compost" }
        assertTrue(atlas.run("trashNode", buildJsonObject { put("nodeId", late.id) }) is Outcome.Applied)
        assertTrue(atlas.trashThought(thoughts.last().id) is Outcome.Applied)
        delay(200)
        assertEquals(3, trashed!!.entries.size)
        review.emptyTrash()
        until("it is emptied") { trashed?.confirming == false }
        assertEquals(listOf("Order compost"), atlas.reads.answerOf(ReviewReads.trash).map { it.node.title })
        assertEquals(listOf(thoughts.last().id), atlas.reads.answerOf(ReviewReads.trashedThoughts).map { it.id })
        assertNull(atlas.undoable.value)
    }
}
