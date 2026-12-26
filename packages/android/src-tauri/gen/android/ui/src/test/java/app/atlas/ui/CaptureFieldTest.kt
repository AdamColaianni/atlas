package app.atlas.ui

import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** The widget or a share brings the capture field forward from wherever the user is, and what is typed there is kept. */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w430dp-h950dp-mdpi")
class CaptureFieldTest {
    @get:Rule val compose = createComposeRule()

    @Test
    fun `the field comes forward and what was typed elsewhere stays`() {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        SampleEngine().use { engine ->
            val app = Atlas(engine, MemoryDrafts(Draft("half a thought")), scope)
            compose.setContent { AtlasTheme(true) { AtlasApp(app, true) {} } }
            fun waitFor(check: () -> Boolean) {
                compose.waitUntil(6000) {
                    org.robolectric.Shadows.shadowOf(android.os.Looper.getMainLooper()).idleFor(20, java.util.concurrent.TimeUnit.MILLISECONDS)
                    check()
                }
                compose.waitForIdle()
            }
            fun tap(label: String) = compose.onAllNodesWithText(label).onFirst().performClick()
            fun shows(text: String) = compose.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty()
            val field = compose.onNodeWithContentDescription("Capture a thought…")
            fun asked(ask: () -> Unit) {
                compose.runOnIdle(ask)
                waitFor { app.capture.fieldAsked.value == 0 }
                field.assertIsFocused()
            }
            try {
                // Before the engine is there: typing works at once.
                asked(app.capture::toField)
                field.assertTextContains("half a thought")
                field.performTextReplacement("half a thought more")
                assertEquals("half a thought more", app.capture.state.value.draft)

                compose.runOnIdle { engine.connect(app.engine) }
                waitFor { app.doNext.value is View.Ready }
                tap("Areas")
                waitFor { shows("Browse areas, topics and items.") }
                tap("Garden")
                waitFor { shows("Area settings") }
                tap("Area settings")
                tap("Edit details")
                waitFor { shows("Edit area") }
                compose.onNode(hasSetTextAction() and hasText("Garden")).performTextReplacement("Garden and shed")
                asked { app.capture.share("https://example.org/sheds") }
                assertEquals(false, shows("Edit area"))
                assertEquals("half a thought more\nhttps://example.org/sheds", app.capture.state.value.draft)
                assertEquals(listOf("Garden and shed"), app.forms.keys.flatMap { app.forms.of(it)!!.values.values })

                // From the review of the thought, the menu, a search, and the full screen.
                compose.runOnIdle(app.capture::begin)
                asked(app.capture::toField)
                compose.onNodeWithContentDescription("Navigation").performClick()
                asked(app.capture::toField)
                compose.onNodeWithContentDescription("Search Atlas").performClick()
                asked(app.capture::toField)
                tap("Timeline")
                waitFor { shows("Full screen") }
                tap("Full screen")
                asked(app.capture::toField)
                assertEquals("half a thought more\nhttps://example.org/sheds", app.capture.state.value.draft)
            } finally {
                scope.cancel()
            }
        }
    }
}
