package app.atlas.ui

import androidx.activity.ComponentActivity
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.add
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** Back returns to what the user was doing, over the real engine. */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w360dp-h640dp-mdpi")
class TrailTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

    private inner class App(val atlas: Atlas, val scope: CoroutineScope) {
        fun waitFor(what: String, check: () -> Boolean) {
            try {
                compose.waitUntil(8000) {
                    shadowOf(android.os.Looper.getMainLooper()).idleFor(20, TimeUnit.MILLISECONDS)
                    check()
                }
            } catch (_: ComposeTimeoutException) {
                throw AssertionError("Waited too long until $what. It shows ${texts()}")
            }
            compose.waitForIdle()
        }
        private fun texts() = compose.onAllNodes(hasAnyAncestor(hasTestTag("page"))).fetchSemanticsNodes().flatMap { node -> if (SemanticsProperties.Text in node.config) node.config[SemanticsProperties.Text].map { it.text } else emptyList() }
        fun settingsOf(topic: String) = compose.onAllNodesWithContentDescription("Topic settings for $topic").fetchSemanticsNodes().isNotEmpty()
        fun shows(text: String) = compose.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty()
        fun see(text: String) = waitFor("it shows “$text”") { shows(text) }
        fun tap(text: String) = compose.onAllNodesWithText(text).onFirst().performClick()
        fun back() = compose.runOnUiThread { compose.activity.onBackPressedDispatcher.onBackPressed() }

        private val list = hasScrollToIndexAction() and hasAnyAncestor(hasTestTag("page"))
        fun scrollTo(text: String, more: Float = 0f) {
            compose.onNode(list).performScrollToNode(hasText(text))
            compose.onNode(list).performSemanticsAction(androidx.compose.ui.semantics.SemanticsActions.ScrollBy) { it(0f, more) }
            compose.waitForIdle()
        }
        fun position() = compose.onNode(list).fetchSemanticsNode().config[SemanticsProperties.VerticalScrollAxisRange].value()

        fun run(name: String, input: JsonObjectBuilder.() -> Unit): String {
            var made: Outcome? = null
            compose.runOnUiThread { scope.launch { made = atlas.run(name, buildJsonObject(input)) } }
            waitFor("$name is made") { made != null }
            return (made as? Outcome.Applied)?.opId ?: throw AssertionError("$name: $made")
        }
        fun <T> read(query: Query<T>): T {
            var found: List<T>? = null
            compose.runOnUiThread { scope.launch { found = listOf(atlas.reads.answerOf(query)) } }
            waitFor("${query.name} is read") { found != null }
            return found!!.single()
        }
        fun area(title: String) = read(AreaQueries.areas).first { it.area.title == title }.area.id
    }

    /** `asked`: a thing asked for before the engine has started. */
    private fun app(asked: String? = null, link: (SampleEngine) -> EngineLink = { it }, work: App.() -> Unit) {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        SampleEngine().use { engine ->
            val atlas = Atlas(link(engine), MemoryDrafts(), scope)
            asked?.let(atlas::goTo)
            compose.setContent { AtlasTheme(true) { AtlasApp(atlas, true) {} } }
            try {
                compose.runOnIdle { engine.connect(atlas.engine) }
                App(atlas, scope).run {
                    waitFor("the engine answers") { atlas.doNext.value is View.Ready }
                    work()
                }
            } finally {
                scope.cancel()
            }
        }
    }

    @Test
    fun `a tapped notification opens its thing over the page it lives on, and Back leads to where the user was`() = app {
        val topic = read(AreaQueries.area(area("Bike"))).topics.first { it.items.isNotEmpty() }
        val item = topic.items.first().node
        compose.runOnUiThread { atlas.goTo(item.id) }
        waitFor("its sheet is open") { atlas.opened.value == Opened.Item(item.id) && atlas.asked.value == null }
        compose.runOnUiThread { atlas.show(null) }
        waitFor("its area is under it") { settingsOf(topic.topic.title) }
        back()
        waitFor("Do next is back") { compose.onAllNodesWithText("Today").fetchSemanticsNodes().isNotEmpty() && !settingsOf(topic.topic.title) }
    }

    @Test
    fun `one for a thing that is gone waits for the engine and says so`() = app(asked = "01HZZZZZZZZZZZZZZZZZZZZZZZ") {
        see("It isn’t here any more. It may have been deleted.")
        assertEquals(null, atlas.opened.value)
    }

    @Test
    fun `one for a thing in the trash says so and does not open it`() = app {
        val item = read(AreaQueries.area(area("Bike"))).topics.first { it.items.isNotEmpty() }.items.first().node
        run("trashNode") { put("nodeId", item.id) }
        compose.runOnUiThread { atlas.goTo(item.id) }
        see("It is in the Trash.")
        assertEquals(null, atlas.opened.value)
        assertEquals(null, atlas.asked.value)
    }

    @Test
    fun `an error that passes does not lose the tap`() {
        var refused = 0
        var failing: String? = null
        app(link = { engine ->
            EngineLink { text ->
                val id = failing
                if (id != null && "\"getNodes\"" in text && id in text && refused++ == 0) {
                    val asked = json.parseToJsonElement(text).jsonObject.getValue("id")
                    engine.say("""{"kind":"reply","id":$asked,"ok":false,"error":{"code":"internal","message":"Something went wrong."}}""")
                } else engine.post(text)
            }
        }) {
            val item = read(AreaQueries.area(area("Bike"))).topics.first { it.items.isNotEmpty() }.items.first().node
            failing = item.id
            compose.runOnUiThread { atlas.goTo(item.id) }
            waitFor("its sheet is open") { atlas.opened.value == Opened.Item(item.id) && atlas.asked.value == null }
            assertTrue(refused > 1)
            assertFalse(shows("Something went wrong."))
        }
    }

    /** Thirty topics in Bike, a search that finds them, and one of them opened from far down in it. */
    private fun App.searchAndOpen(): Float {
        val bike = area("Bike")
        for (n in 1..30) run("createTopic") { put("areaId", bike); put("title", "Gravel route $n") }
        compose.onNodeWithContentDescription("Search Atlas").performClick()
        compose.onNodeWithContentDescription("Search Atlas").performTextInput("gravel")
        see("Search · gravel")
        scrollTo("Gravel route 17", 13f)
        val at = position()
        assertTrue(at > 0)
        tap("Gravel route 17")
        see("Capture a thought…")
        waitFor("the area is there") { settingsOf("Gravel route 17") }
        return at
    }

    @Test
    fun `back from an area is the same search, at the same place from its first frame`() = app {
        val at = searchAndOpen()
        // Long enough that nothing the search had read is still being listened to.
        shadowOf(android.os.Looper.getMainLooper()).idleFor(10, TimeUnit.SECONDS)
        val garden = area("Garden")
        run("createTopic") { put("areaId", garden); put("title", "Something else") }
        compose.waitForIdle()
        compose.mainClock.autoAdvance = false
        back()
        var frames = 0
        repeat(40) {
            compose.mainClock.advanceTimeByFrame()
            shadowOf(android.os.Looper.getMainLooper()).idleFor(16, TimeUnit.MILLISECONDS)
            if (shows("Gravel route 17") && !settingsOf("Gravel route 17")) {
                frames++
                assertEquals("frame $it", at, position())
            }
        }
        compose.mainClock.autoAdvance = true
        assertTrue("shown in $frames of 40 frames", frames >= 38)
        compose.onNode(hasSetTextAction() and hasText("gravel")).assertExists().assertIsNotFocused()
        back()
        see("Do next")
        compose.onNodeWithContentDescription("Capture a thought…").assertExists()
        assertFalse(shows("gravel"))
    }

    @Test
    fun `a destination chosen in the bar ends the way back`() = app {
        searchAndOpen()
        tap("Inbox")
        see("Unsorted")
        back()
        see("Today")
        assertFalse(compose.activity.onBackPressedDispatcher.hasEnabledCallbacks())
        // The page that was come to is now one opened there.
        tap("Areas")
        waitFor("the area is there") { settingsOf("Gravel route 17") }
        back()
        see("Browse areas, topics and items.")
    }

    @Test
    fun `each follow is one back, to the sheet the link was in and what was unfolded under it`() = app {
        tap("Timeline")
        see("Manage periods")
        scrollTo("Spring planting")
        val timeline = position()
        tap("Spring planting")
        waitFor("the area is there") { settingsOf("Spring planting") }
        val settings = compose.onNodeWithContentDescription("Topic settings for Tools")
        scrollTo("Pruning shears are in the shed drawer")
        settings.performScrollTo().performClick()
        settings.assertIsSelected()
        scrollTo("Buy a hose splitter", 5f)
        val area = position()
        compose.onAllNodesWithText("Buy a hose splitter").onLast().performClick()
        see("Item settings")
        compose.onAllNodes(hasText("To buy") and hasClickAction()).onLast().performClick()
        waitFor("the sheet is closed") { !shows("Item settings") }

        back()
        see("Item settings")
        compose.runOnUiThread { atlas.show(null) }
        waitFor("the sheet is closed again") { !shows("Item settings") }
        assertEquals(area, position())
        compose.onNode(hasScrollToIndexAction()).performScrollToNode(hasContentDescription("Topic settings for Tools"))
        settings.assertIsSelected()

        // Not to the cards: they were never shown.
        back()
        waitFor("the area is gone") { !settingsOf("Tools") }
        see("Spring planting")
        assertEquals(timeline, position())

        // From Timeline, by a period's name, into its list and on into a project.
        compose.onNode(hasScrollToIndexAction()).performScrollToIndex(0)
        compose.onNode(hasScrollToIndexAction()).performScrollToNode(hasText("Spring 2027"))
        compose.onAllNodesWithText("Spring 2027").onFirst().performClick()
        see("Left to do")
        tap("Spring planting")
        waitFor("the area is there") { settingsOf("Spring planting") }
        back()
        see("Left to do")
        back()
        see("Spring 2027")
        back()
        see("Today")
        assertFalse(compose.activity.onBackPressedDispatcher.hasEnabledCallbacks())
    }

    @Test
    fun `an unfolded group, a search over a page that was come to, and Settings by its link are all on the way back`() = app {
        compose.onNodeWithContentDescription("Navigation").performClick()
        tap("What changed")
        see("Added")
        compose.onNode(hasScrollToIndexAction()).performScrollToNode(hasText("Show all", substring = true))
        compose.onAllNodesWithText("Show all", substring = true).onFirst().performScrollTo().performClick()
        scrollTo("Bread")
        val changed = position()
        tap("Bread")
        waitFor("the area is there") { settingsOf("Bread") }
        compose.onNodeWithContentDescription("Search Atlas").performClick()
        compose.onNodeWithContentDescription("Search Atlas").performTextInput("rides")
        waitFor("it is found") { compose.onAllNodes(hasText("Rides") and hasClickAction()).fetchSemanticsNodes().isNotEmpty() || compose.onAllNodesWithText("Topic · Bike").fetchSemanticsNodes().isNotEmpty() }
        // Two quick taps are one.
        val found = compose.onAllNodesWithText("Topic · Bike").onFirst().fetchSemanticsNode().boundsInRoot.center
        compose.onRoot().performTouchInput { click(found); click(found) }
        waitFor("the other area is there") { settingsOf("Rides") }
        compose.runOnUiThread { atlas.engine.hear("""{"kind":"state","mark":"signed-out","trouble":null}""") }
        see("Token rejected · Open Settings")
        tap("Token rejected · Open Settings")
        see("Connection")

        back()
        waitFor("the second area is there again") { settingsOf("Rides") }
        back()
        see("Search · rides")
        back()
        waitFor("the search is closed and the first area is there") { settingsOf("Bread") }
        back()
        see("Bread")
        assertEquals(changed, position())
        compose.onNode(hasScrollToIndexAction()).performScrollToNode(hasText("Show recent"))
        back()
        see("Today")
    }

    @Test
    fun `a place that is gone is the top of its destination`() = app {
        val garden = area("Garden")
        val tools = read(AreaQueries.area(garden)).topics.first { it.topic.title == "Tools" }.topic.id
        val made = run("createList") { put("title", "Shed list"); put("areaId", garden); putJsonArray("nodeIds") { add(tools) } }
        tap("Areas")
        see("Garden")
        tap("Garden")
        see("Shed list")
        tap("Shed list")
        see("List settings")
        // The list that was followed is not under the lists: back is the area.
        back()
        see("Area settings")
        tap("Shed list")
        see("List settings")
        tap("Tools")
        waitFor("the area is there at Tools") { settingsOf("Tools") }

        run("undoOperation") { put("opId", made) }
        back()
        see("Checking off a task here marks it done everywhere.")
        assertFalse(shows("Shed list"))
        run("trashNode") { put("nodeId", garden) }
        back()
        see("Browse areas, topics and items.")
        assertFalse(shows("Garden"))
        back()
        see("Today")
    }
}
