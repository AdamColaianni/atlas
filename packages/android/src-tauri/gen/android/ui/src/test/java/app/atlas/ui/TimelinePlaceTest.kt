package app.atlas.ui

import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.*
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.*
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

/** "Open timeline: Where I left it", against the real engine. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "w360dp-h400dp-mdpi")
class TimelinePlaceTest {
    @get:Rule val compose = createComposeRule()

    private fun row(id: String) = Row(id, id, "", true, false, null, null, null, false, null, false, 0, false, null)
    private val sample = TimelineState("Today", overdue = listOf(row("a")), slipped = emptyList(),
        months = listOf(Month("December 2026", listOf(row("b"), row("c"))), Month("January 2027", listOf(row("d")))), finished = listOf(row("e"), row("f")), historyLabel = "Finished")

    @Test
    fun `a place is a section and a row in it, and outlives what is before it`() {
        for (history in listOf(false, true)) for (index in 0..(if (history) 10 else 8)) assertEquals(index to 7, sample.indexOf(sample.placeAt(index, 7, history), history))
        val place = sample.placeAt(7, 12, false)
        assertEquals(TimelinePlace("January 2027", 1, 12), place)
        assertEquals(5 to 12, sample.copy(overdue = emptyList()).indexOf(place, false))
        // The row is gone, and then the month.
        assertEquals(6 to 0, sample.indexOf(place.copy(row = 9), false)?.let { it.first - 1 to it.second })
        assertNull(sample.copy(months = sample.months.take(1)).indexOf(place, false))
    }

    @Test
    fun `the saved month follows the five visible entries and their toggle`() {
        val state = sample.copy(overdue = (1..9).map { row("$it") })
        val december = TimelinePlace("December 2026", 0, 12)
        assertEquals(8 to 12, state.indexOf(december, false))
        assertEquals(december, state.placeAt(8, 12, false))
        assertEquals(12 to 12, state.indexOf(december, false, setOf("Overdue")))
        assertEquals(december, state.placeAt(12, 12, false, setOf("Overdue")))
    }

    @Test @Config(qualifiers = "w390dp-h1100dp-mdpi")
    fun `one busy day shows three finishes and a count that opens the others`() {
        val finished = (9 downTo 1).map { row("Repair $it").copy(done = true, finished = "Thu, Dec 24") }
        val state = TimelineState("Today", emptyList(), emptyList(), emptyList(), finished, "Finished since October", historyOpen = true)
        var opened: String? = null
        compose.setContent { AtlasTheme(true) { TimelineScreen(state, {}, {}, { opened = it }, {}) } }
        compose.onAllNodesWithText("Finished Thu, Dec 24").assertCountEquals(3)
        compose.onNodeWithText("Repair 4").assertDoesNotExist()
        compose.onNodeWithText("+6 more finished items").performClick()
        compose.onNodeWithText("Repair 4").performClick()
        assertEquals("Repair 4", opened)
    }

    @Test
    fun `the first opening of a run is where it was left, only when that is chosen`() {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        SampleEngine().use { engine ->
            val atlas = Atlas(engine, MemoryDrafts(), scope)
            var run by mutableIntStateOf(0)
            lateinit var scroll: LazyListState
            lateinit var planning: Planning
            compose.setContent {
                AtlasTheme(true) {
                    key(run) {
                        scroll = remember { LazyListState() }
                        planning = remember { Planning(atlas, { _, _ -> }, {}, { _, _, _ -> }) }
                        TimelinePages(planning, scroll, {}, { _, _ -> })
                    }
                }
            }
            fun waitFor(check: () -> Boolean) {
                compose.waitUntil(10_000) {
                    shadowOf(android.os.Looper.getMainLooper()).idleFor(20, TimeUnit.MILLISECONDS)
                    check()
                }
                compose.waitForIdle()
            }
            fun choose(opens: String) {
                scope.launch { atlas.run("setSetting", buildJsonObject { put("key", "timeline_opens"); put("value", opens) }) }
                waitFor { planning.opens.value == opens }
            }
            fun ready() = waitFor { planning.placed && scroll.layoutInfo.totalItemsCount > 5 }
            try {
                compose.runOnIdle { engine.connect(atlas.engine) }
                ready()
                assertEquals(0, scroll.firstVisibleItemIndex)
                compose.runOnIdle { scope.launch { scroll.scrollToItem(4, 9) } }
                waitFor { scroll.firstVisibleItemIndex == 4 }
                shadowOf(android.os.Looper.getMainLooper()).idleFor(1, TimeUnit.SECONDS)

                compose.runOnIdle { run++ }
                ready()
                assertEquals("Around today", 0, scroll.firstVisibleItemIndex)
                compose.runOnIdle { scope.launch { scroll.scrollToItem(4, 9) } }
                waitFor { scroll.firstVisibleItemIndex == 4 }

                choose("last")
                compose.runOnIdle { run++ }
                ready()
                assertEquals("Where I left it", 4 to 9, scroll.firstVisibleItemIndex to scroll.firstVisibleItemScrollOffset)
                assertTrue(planning.placed)
                compose.runOnIdle { planning.shiftMonths(-1) }
                waitFor { (planning.timeline.value as? View.Ready)?.data?.state?.earlier == "August 2026" }
                compose.runOnIdle { run++ }
                ready()
                assertEquals("August 2026", (planning.timeline.value as View.Ready).data.state.earlier)
            } finally {
                scope.cancel()
            }
        }
    }
}
