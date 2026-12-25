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
        val atlas = Atlas(engine, MemoryDrafts(), scope)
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

    @Test
    fun `emptying the trash removes what was listed when it was asked for, and nothing trashed since`() = with {
        until("the trash is there") { trashed?.entries?.size == 1 }
        review.askToEmpty(true)
        until("it asks") { trashed?.confirming == true }
        val late = atlas.reads.answerOf(ReviewReads.ofType("task")).first { it.title == "Order compost" }
        assertTrue(atlas.run("trashNode", buildJsonObject { put("nodeId", late.id) }) is Outcome.Applied)
        delay(200)
        assertEquals(1, trashed!!.entries.size)
        review.emptyTrash()
        until("it is emptied") { trashed?.confirming == false }
        assertEquals(listOf("Order compost"), atlas.reads.answerOf(ReviewReads.trash).map { it.node.title })
        assertNull(atlas.undoable.value)
    }
}
