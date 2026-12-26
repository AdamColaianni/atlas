package app.atlas.ui

import android.graphics.*
import android.view.WindowInsets
import androidx.compose.runtime.*
import androidx.compose.ui.MotionDurationScale
import androidx.compose.ui.platform.ViewRootForTest
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.text.TextRange
import com.github.takahirom.roborazzi.captureScreenRoboImage
import java.io.File
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35])
class ScreensTest {
    private val motion = object : MotionDurationScale {
        override var scaleFactor = 0f
    }
    @OptIn(ExperimentalTestApi::class)
    @get:Rule val compose = createComposeRule(effectContext = motion)

    @Test @Config(qualifiers = "w430dp-h950dp-mdpi")
    fun wide() = pictures("430x950")

    @Test @Config(qualifiers = "w360dp-h800dp-mdpi")
    fun narrow() = pictures("360x800")

    /** A tall phone with gesture navigation: a status bar, a navigation inset, side gestures, and a keyboard. */
    @Test @Config(qualifiers = "w390dp-h860dp-mdpi")
    fun phone() = pictures("390x860")

    @Test @Config(qualifiers = "w390dp-h860dp-mdpi")
    fun areaDrawsFromTreeWithoutSourcesOrBatches() {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        SampleEngine().use { engine ->
            var opening = false
            val app = Atlas(EngineLink { request ->
                if (!opening || "getAreaTree" in request) engine.post(request)
            }, MemoryDrafts(), scope)
            val areas = Areas(app, scope, { _, _ -> }, {})
            compose.setContent { AtlasTheme(true) { AreasDestination(rememberHost(areas), emptyMap()) {} } }
            try {
                compose.runOnIdle { engine.connect(app.engine) }
                // Start with the shared rows and list index in cache. From the tap
                // onward the only answer is the tree, even for a page with projects.
                val lists = scope.async { app.reads.watch(ListReads.all).first { it.data != null } }
                compose.waitUntil(6000) {
                    compose.onAllNodesWithText("Garden").fetchSemanticsNodes().isNotEmpty() &&
                        lists.isCompleted && app.rows.value is View.Ready
                }
                opening = true
                compose.onNodeWithText("Garden").performClick()
                compose.waitUntil(6000) { compose.onAllNodesWithText("Area settings").fetchSemanticsNodes().isNotEmpty() }
                check(engine.reads.any { "getAreaTree" in it })
                compose.onNodeWithText("Start tomato seeds indoors").assertIsDisplayed()
                compose.onNodeWithText("Loading history…").assertDoesNotExist()
                compose.onNodeWithText("Area settings").performClick()
                compose.onNodeWithText("Loading history…").performScrollTo().assertIsDisplayed()
            } finally {
                scope.cancel()
            }
        }
    }

    private fun pictures(size: String) {
        val width = size.substringBefore("x").toInt()
        val height = size.substringAfter("x").toInt()
        val phone = width == 390
        val status = if (phone) 48 else 0
        val nav = if (phone) 24 else 0
        val gesture = if (phone) 30 else 0
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        SampleEngine().use { engine ->
            val app = Atlas(engine, MemoryDrafts(), scope)
            var dark by mutableStateOf(true)
            var scene by mutableStateOf<(@Composable () -> Unit)?>(null)
            compose.setContent {
                AtlasTheme(dark) {
                    val show = scene
                    if (show == null) AtlasApp(app, dark) { dark = it } else show()
                }
            }
            val positions = mutableMapOf<String, Any>()
            // Each Material modal owns another Android window. Dispatch to the actual
            // Compose view in each, including dialogs created after the activity.
            var ime = 0
            fun insets(root: ViewRootForTest, keyboard: Int) {
                compose.runOnIdle {
                    root.view.dispatchApplyWindowInsets(WindowInsets.Builder()
                        .setInsets(WindowInsets.Type.statusBars(), Insets.of(0, status, 0, 0))
                        .setInsets(WindowInsets.Type.navigationBars(), Insets.of(0, 0, 0, nav))
                        .setInsets(WindowInsets.Type.systemGestures(), Insets.of(gesture, status, gesture, nav))
                        .setInsets(WindowInsets.Type.ime(), Insets.of(0, 0, 0, keyboard))
                        .setVisible(WindowInsets.Type.ime(), keyboard > 0).build())
                }
                compose.waitForIdle()
            }
            fun keyboard(value: Int, target: SemanticsMatcher = hasTestTag("sheet")) {
                ime = value
                insets(compose.onAllNodes(target).onLast().fetchSemanticsNode().root as ViewRootForTest, value)
            }
            fun bars() {
                if (!phone) return
                val roots = compose.onAllNodes(isRoot()).fetchSemanticsNodes().map { it.root as ViewRootForTest }
                roots.forEachIndexed { i, root -> insets(root, if (i == roots.lastIndex) ime else 0) }
            }
            bars()
            fun shot(name: String) {
                bars()
                for (night in listOf(true, false)) {
                    compose.runOnIdle { dark = night }
                    compose.waitForIdle()
                    val pencil = compose.onAllNodesWithContentDescription("Capture a thought").fetchSemanticsNodes().singleOrNull()
                    if (compose.onAllNodesWithTag("sheet").fetchSemanticsNodes().isNotEmpty()) {
                        check(pencil == null) { "$name still shows capture under the sheet" }
                    }
                    if (pencil != null) {
                        check(pencil.boundsInRoot.right == width - 14f) { "$name $size pencil ${pencil.boundsInRoot}" }
                    }
                    if (name == "timeline-live-full") {
                        val exit = compose.onNodeWithText("Exit full screen").fetchSemanticsNode().boundsInWindow
                        check(exit.top >= status)
                    }
                    val bottom = compose.onAllNodesWithTag("dock").fetchSemanticsNodes().singleOrNull()
                    if (bottom != null) {
                        check(bottom.boundsInWindow.bottom == height - nav.toFloat()) { "$name ${bottom.boundsInWindow}" }
                        val page = hasAnyAncestor(hasTestTag("page"))
                        val controls = page and (hasClickAction() or hasScrollAction())
                        for (node in compose.onAllNodes(controls).fetchSemanticsNodes()) {
                            check(node.boundsInRoot.isEmpty || node.boundsInRoot.bottom <= bottom.boundsInRoot.top) {
                                "$name $size: page control ${node.boundsInRoot} under bottom tools ${bottom.boundsInRoot}"
                            }
                        }
                    }
                    for (node in compose.onAllNodes(hasClickAction()).fetchSemanticsNodes()) {
                        val dp = node.size
                        check(dp.width >= 44 && dp.height >= 44) {
                            "$name $size has a small control $dp: ${node.config}"
                        }
                    }
                    if (name in setOf("inbox", "inbox-note", "trash", "trash-live", "trash-confirm-live", "trash-full")) {
                        for (label in listOf("Move to Trash", "Place…", "Restore", "Restore to the Inbox", "Show full text", "Show less", "Empty trash", "Cancel")) {
                            for (node in compose.onAllNodesWithText(label).fetchSemanticsNodes()) {
                                check(node.size.width >= 48 && node.size.height >= 48) { "$name $size $label ${node.size}" }
                            }
                        }
                    }
                    fun fixed(group: String, target: SemanticsMatcher, edge: Boolean = false) {
                        val node = compose.onAllNodes(target).onLast().fetchSemanticsNode()
                        val key = "$group $target"
                        val current = if (edge) node.boundsInWindow.top else node.positionInWindow
                        val first = positions.getOrPut(key) { current }
                        check(first == current) { "$name $size $key moved from $first to $current" }
                    }
                    fun sheet(group: String, vararg words: String) {
                        fixed(group, hasTestTag("sheet"), edge = true)
                        for (word in words) fixed(group, hasText(word))
                    }
                    if (compose.onAllNodesWithText("Decide later in Inbox").fetchSemanticsNodes().isNotEmpty()) {
                        val buttons = listOf("Cancel", "Decide later in Inbox", "Place as new").map {
                            compose.onAllNodesWithText(it).onLast().assertIsDisplayed().fetchSemanticsNode().boundsInWindow
                        }
                        check(buttons.all { it.height == 44f && it.top == buttons.first().top } &&
                            buttons.zipWithNext().all { (a, b) -> a.right < b.left }) { "$name $size action order or wrap: $buttons" }
                    }
                    when {
                        name.startsWith("late-") && name.endsWith("-loaded") -> {
                            val group = name.removeSuffix("-loaded")
                            fixed(group, hasText("Open in tree"))
                            fixed(group, hasText(if (group == "late-area") "New topic" else "Buy a hose splitter"))
                        }
                        name.startsWith("detail-") -> sheet("detail", "Buy a hose splitter", "Item settings", "When will you get to it?")
                        name in listOf("thought-initial", "thought-changed", "thought-clear", "thought-error") ->
                            sheet("thought", "Inbox thought", "Edit wording…")
                        name.startsWith("full-") -> fixed("full", hasText("Exit full screen"))
                        name in listOf("waiting-lookup", "waiting-suggestion") -> sheet("waiting", "Waiting on", "Mark waiting")
                        name.startsWith("schedule-") -> sheet("bulk", "Schedule 2 items", "Next week", "Schedule")
                        name == "calendar" || name.startsWith("calendar-") -> {
                            sheet("date", "Or a single date")
                            fixed("date", hasContentDescription("Previous month"))
                            fixed("date", hasContentDescription("Next month"))
                        }
                        name.startsWith("dock-") -> {
                            fixed("dock", hasText("Inbox"))
                            fixed("dock", hasText("Today"))
                            val count = name.substringAfter("-").toInt()
                            if (count == 0) compose.onNodeWithContentDescription("0 thoughts").assertDoesNotExist()
                            else compose.onNodeWithContentDescription("$count thoughts").assertIsDisplayed()
                        }
                        name.startsWith("mail-") -> {
                            for (label in listOf("Pick up compost", "Move to Trash", "Place…")) {
                                val at = compose.onAllNodesWithText(label).onFirst().fetchSemanticsNode().positionInWindow
                                check(positions.getOrPut("mail $label") { at } == at)
                            }
                        }
                        name.startsWith("put-") -> {
                            val group = name.removeSuffix("-selected").removeSuffix("-topic")
                            sheet(group, "Buy concert tickets", "Choose a home", "Place as new")
                            compose.onNodeWithText("Same").assertDoesNotExist()
                            compose.onNodeWithText("Add to notes").assertDoesNotExist()
                            compose.onNodeWithText("Link as new").assertDoesNotExist()
                        }
                        name.startsWith("destination-") -> {
                            sheet(if (name == "destination-empty") "empty-area" else "destination",
                                "Buy seeds", "Choose a home", "Area", "Topic", "Type", "Place as new")
                            compose.onNodeWithText("Place as new").assertIsNotEnabled()
                        }
                        name.startsWith("picking-") -> fixed("picking", hasText("Window open now"))
                        name.startsWith("batches-") -> fixed("batch", hasText("Show all 5"))
                        name in listOf("add", "add-empty", "add-refused") -> sheet("add-list", "Cancel")
                        name in listOf("hand", "hand-blank", "hand-refused") -> sheet("hand-list", "Cancel", "Create list")
                        name.startsWith("hand-ime") || name.startsWith("add-ime") -> {
                            val group = name.substringBefore("-ime")
                            val label = if (group == "hand") "Create list" else "Add entries"
                            fixed(group, hasText("Cancel"))
                            fixed(group, hasText(label))
                            val save = compose.onAllNodesWithText(label).onLast().assertIsDisplayed().fetchSemanticsNode().boundsInWindow
                            check(save.bottom <= size.substringAfter("x").toInt() - 390 && save.height >= 44)
                        }
                        name in listOf("stale", "keyboard", "connected") -> fixed("next", hasText("Today"))
                        name in listOf("capture-opened", "capture-looking", "capture-places", "capture-found", "capture-none", "capture-picker", "capture-motion") || name.startsWith("capture-inset") -> {
                            sheet("capture", "New thought", "Plant tomatoes")
                            if (name != "capture-picker" && !name.startsWith("capture-inset")) fixed("capture", hasText("Decide later in Inbox"))
                            val bounds = compose.onNodeWithTag("sheet").fetchSemanticsNode().boundsInWindow
                            val ime = name.substringAfter("capture-inset-", "0").toInt()
                            check(bounds.top == maxOf(status, 36) + 6f && bounds.bottom == height - 6f - maxOf(ime, nav)) { "$name $bounds" }
                            if (name == "capture-places" || name == "capture-found") fixed("capture", hasText("Same"))
                        }
                        name.startsWith("feedback-") -> {
                            for (label in listOf("Capture a thought", "Capture a thought…", "Search Atlas"))
                                fixed("feedback", hasContentDescription(label))
                            fixed("feedback", hasText("Today"))
                            fixed("feedback", hasTestTag("page"))
                            fixed("feedback", hasTestTag("dock"))
                            fixed("feedback", hasText("Slipped"))
                            if (name == "feedback-offline") compose.onNodeWithText("Offline", substring = true).assertDoesNotExist()
                        }
                        name == "closest-loading" -> {
                            compose.onNodeWithText("Loading…").assertIsDisplayed()
                            compose.onNodeWithText("Get supplies").assertDoesNotExist()
                            compose.onNodeWithText("Place…").assertDoesNotExist()
                        }
                        name == "closest-ready" -> {
                            compose.onNodeWithText("Closest · Seeds from the local garden club").assertIsDisplayed()
                            compose.onNodeWithText("Get supplies").assertIsDisplayed()
                        }
                        name.startsWith("suggestions-") -> fixed("suggestions", hasText("New window"))
                        name.startsWith("preferences-") -> {
                            fixed("preferences", hasText("Connection"))
                            if (name != "preferences-loading") fixed("preferences", hasText("Theme"))
                        }
                        name.startsWith("scrub-") && name != "scrub-multiple" ->
                            sheet("scrub", "Erase this thought’s text for good?", "Erase permanently")
                        name in listOf("fields", "fields-cleared") -> sheet("editor", "Edit person")
                        name in listOf("relative-many", "relative-filter") -> sheet("relative", "Set window")
                    }
                    val theme = if (night) "dark" else "light"
                    val file = File(System.getProperty("atlas.screens"), "$name-$size-$theme.png")
                    captureScreenRoboImage(file.path)
                    val sheets = compose.onAllNodesWithTag("sheet").fetchSemanticsNodes()
                    // Roborazzi sometimes paints the parent dialog over its child.
                    // Paint the actual top Compose view last for nested editors.
                    val modal = if (sheets.size > 1) (sheets.last().root as ViewRootForTest).view else null
                    if (phone || ime > 0 || modal != null) compose.runOnIdle {
                        drawSystem(file, status, nav, ime, night || sheets.isNotEmpty(), modal)
                    }
                }
            }
            fun form(name: String, label: String, action: String? = null) {
                val field = compose.onNode(hasContentDescription(label) and hasSetTextAction())
                val sheet = compose.onAllNodesWithTag("sheet").onLast()
                val top = if (action == null) sheet.fetchSemanticsNode().boundsInWindow.top else null
                if (label != "Search Atlas") field.performScrollTo()
                field.performSemanticsAction(androidx.compose.ui.semantics.SemanticsActions.RequestFocus)
                val target = hasContentDescription(label) and hasSetTextAction()
                for (inset in listOf(390, 410, 0)) {
                    keyboard(inset, target)
                    if (top != null) {
                        val bounds = sheet.fetchSemanticsNode().boundsInWindow
                        check(bounds.top == top && top >= status) { "$name moved from $top to $bounds" }
                        val footer = compose.onAllNodesWithTag("sheet-actions").onLast().fetchSemanticsNode().boundsInWindow
                        check(footer.height >= 44 && footer.bottom == height - maxOf(nav, inset) - 6f) { "$name $size $footer ime $inset" }
                        val buttons = compose.onAllNodes(hasClickAction() and hasAnyAncestor(hasTestTag("sheet-actions"))).fetchSemanticsNodes()
                        check(buttons.size >= 2 && buttons.all {
                            it.boundsInWindow.height == it.size.height.toFloat() && it.boundsInWindow.bottom <= footer.bottom
                        }) { "$name clipped buttons" }
                    } else {
                        val button = if (label == "Search Atlas") compose.onNodeWithContentDescription(action!!)
                            else compose.onNodeWithText(action!!)
                        val bounds = button.assertIsDisplayed().fetchSemanticsNode().boundsInWindow
                        check(bounds.height >= 44 && bounds.bottom <= height - maxOf(nav, inset)) { "$name $bounds" }
                        if (inset > 0 && label != "Search Atlas") check(bounds.bottom == height - inset - 10f) { "$name $bounds not pinned" }
                    }
                    val node = field.assertIsDisplayed().fetchSemanticsNode()
                    check(node.boundsInWindow.height == node.size.height.toFloat() && node.boundsInWindow.bottom <= height - inset) {
                        "$name $size $label clipped at ${node.boundsInWindow}, ${node.size} ime $inset"
                    }
                    if (inset == 390) {
                        if (name == "limit-refused") compose.onNodeWithText("Choose a limit greater than zero.").assertIsDisplayed()
                        shot("ime-$name")
                    }
                }
            }
            fun waitFor(check: () -> Boolean) {
                compose.waitUntil(6000) {
                    org.robolectric.Shadows.shadowOf(android.os.Looper.getMainLooper()).idleFor(20, java.util.concurrent.TimeUnit.MILLISECONDS)
                    check((app.doNext.value as? View.Failed) == null) { app.doNext.value.toString() }
                    check()
                }
                compose.waitForIdle()
            }
            fun tap(label: String) = compose.onAllNodesWithText(label).onFirst().performClick()
            fun icon(label: String) = compose.onNodeWithContentDescription(label).performClick()
            fun say(mark: String, trouble: String? = null) {
                engine.say("""{"kind":"state","mark":"$mark","trouble":${if (trouble == null) "null" else "\"$trouble\""}}""")
                waitFor { app.engine.state.value == EngineState(mark, trouble) }
            }
            try {
                shot("loading")
                compose.runOnIdle { engine.connect(app.engine) }
                waitFor { app.doNext.value is View.Ready && app.inboxCount.value > 0 }
                say("offline")
                shot("next")
                icon("Navigation")
                shot("menu")
                icon("Close menu")
                say("connected")
                shot("connected")
                val field = compose.onNodeWithContentDescription("Capture a thought…")
                icon("Capture a thought")
                field.assertIsFocused()
                keyboard(390, hasContentDescription("Capture a thought…"))
                compose.onNodeWithContentDescription("Capture a thought").assertDoesNotExist()
                shot("keyboard")
                keyboard(0, hasContentDescription("Capture a thought…"))
                val today = compose.onNodeWithText("Today").fetchSemanticsNode().positionInWindow
                fun captureDraft(name: String, text: String, ask: () -> Unit) {
                    compose.runOnIdle(ask)
                    waitFor { app.capture.fieldAsked.value == 0 }
                    field.assertIsFocused().assertTextContains(text)
                    check(field.fetchSemanticsNode().config[SemanticsProperties.TextSelectionRange] == TextRange(text.length))
                    check(compose.onNodeWithText("Today").fetchSemanticsNode().positionInWindow == today)
                    shot(name)
                }
                val draft = "Buy seeds"
                captureDraft("draft", draft) { app.capture.type(draft); app.capture.toField() }
                field.performTextInput(" Friday")
                field.performTextInputSelection(TextRange(4))
                field.performTextInput("pea ")
                field.performTextInput("and bean ")
                field.assertTextContains("Buy pea and bean seeds Friday")
                field.performTextClearance()
                val shared = "Seed swap\nhttps://example.org"
                captureDraft("draft-shared", shared) { app.capture.share(shared) }
                val more = "Check the dates with the garden club before ordering. Bring the spare packets of basil and peas."
                keyboard(390, hasContentDescription("Capture a thought…"))
                captureDraft("draft-long", "$shared\n$more") { app.capture.share(more) }
                field.performTextInput(" More")
                field.assertTextContains("$shared\n$more More")
                keyboard(0, hasContentDescription("Capture a thought…"))
                compose.onNodeWithText("Today").performTouchInput { click() }
                field.assertIsNotFocused().assertTextContains("$shared\n$more More")
                shot("draft-collapsed")
                compose.onNodeWithText("Seed swap…", useUnmergedTree = true).assertIsDisplayed()
                field.performSemanticsAction(androidx.compose.ui.semantics.SemanticsActions.RequestFocus)
                field.performTextClearance()
                compose.onNodeWithText("Today").performTouchInput { click() }
                field.assertIsNotFocused()
                compose.onNode(hasScrollToIndexAction()).performScrollToNode(hasText("New window"))
                shot("slipped")
                tap("New window")
                shot("window")
                icon("Close")
                tap("Inbox")
                waitFor { app.inbox.value is View.Ready }
                compose.onAllNodesWithText("Move to Trash").onFirst().assertIsDisplayed()
                compose.onNodeWithText("Archive").assertDoesNotExist()
                shot("inbox")
                tap("Place…")
                waitFor { app.capture.place.value.topic != null && !app.capture.matches.value.looking }
                shot("inbox-place")
                tap("Same")
                waitFor { !app.capture.state.value.open && app.inboxCount.value == 4 }
                compose.onNodeWithText("Unsorted").assertIsDisplayed()
                tap("Undo")
                waitFor { app.inboxCount.value == 5 }
                field.performSemanticsAction(androidx.compose.ui.semantics.SemanticsActions.RequestFocus).assertIsFocused()
                field.performTextInput("spring")
                compose.onNodeWithText("Unsorted").performTouchInput { click() }
                field.assertIsNotFocused()
                field.performSemanticsAction(androidx.compose.ui.semantics.SemanticsActions.RequestFocus).assertIsFocused()
                shot("typing")
                icon("Review thought")
                waitFor { app.capture.matches.value.rows.isNotEmpty() && !app.capture.matches.value.looking }
                shot("capture")
                compose.onAllNodesWithText("Put in this topic").onFirst().performScrollTo().performClick()
                waitFor { app.capture.state.value.choice.topicId != null && app.capture.place.value.choice == app.capture.state.value.choice &&
                    app.capture.place.value.topic?.id == app.capture.state.value.choice.topicId }
                shot("capture-topic-live")
                compose.onNodeWithText("Area").performScrollTo()
                compose.onAllNodesWithText(app.capture.place.value.area!!.title).onLast().performClick()
                shot("picker")
                compose.onNode(hasText("Community choir") and hasAnyAncestor(hasTestTag("sheet"))).performClick()
                waitFor { app.capture.place.value.area?.title == "Community choir" && app.capture.place.value.topic != null }
                if (app.capture.place.value.topic?.title != "Schedule") {
                    compose.onAllNodesWithText(app.capture.place.value.topic!!.title).onLast().performScrollTo().performClick()
                    tap("Schedule")
                    waitFor { app.capture.place.value.topic?.title == "Schedule" }
                }
                val privateField = hasAnyAncestor(hasTestTag("sheet")) and hasContentDescription("Private")
                for (label in listOf("Community choir", "Schedule"))
                    compose.onNode(hasText(label) and privateField).performScrollTo().assertIsDisplayed()
                shot("capture-chosen")
                compose.onNodeWithText("Decide later in Inbox").assertIsDisplayed().performClick()
                waitFor { !app.capture.state.value.open }
                compose.onNodeWithText("Unsorted").assertIsDisplayed()
                shot("undo")
                tap("Undo")
                waitFor { !app.undoing.busy }
                field.performTextInput("Order compost")
                icon("Review thought")
                waitFor { app.capture.matches.value.rows.any { it.done } }
                shot("again")
                tap("Same")
                waitFor { app.capture.state.value.again != null }
                shot("again-confirm")
                tap("Keep as a repeat")
                compose.onNodeWithText("Counted as a repeat", substring = true).assertIsDisplayed()
                field.performTextInput("Bluebells for the porch")
                icon("Review thought")
                waitFor { app.capture.place.value.topic != null && !app.capture.matches.value.looking }
                compose.onNodeWithText("Counted as a repeat", substring = true).assertDoesNotExist()
                shot("new-thought")
                icon("Close")
                field.performTextReplacement("Community choir")
                icon("Review thought")
                waitFor { !app.capture.matches.value.looking && app.capture.matches.value.rows.any { it.row.kind == "area" } }
                tap("Put in this area")
                waitFor { app.capture.place.value.choice.areaId != null && app.capture.place.value.topic != null }
                check(app.capture.place.value.area?.private == true && app.capture.place.value.topic?.private == true)
                shot("capture-area-live")
                tap("Place as new")
                waitFor { !app.capture.state.value.open }
                compose.onNodeWithText("Placed in Community choir", substring = true).assertIsDisplayed()
                org.robolectric.Shadows.shadowOf(android.os.Looper.getMainLooper()).idleFor(5, java.util.concurrent.TimeUnit.SECONDS)
                say("needs-update")
                shot("update")
                say("offline", "Two changes could not be read. They are still on this phone.")
                shot("trouble")
                tap("Two changes could not be read. They are still on this phone.")
                compose.onNodeWithText("Open Settings").assertIsDisplayed()
                shot("journal-details")
                icon("Close")
                say("signed-out")
                shot("token-rejected")
                compose.onNode(hasScrollToIndexAction()).performScrollToIndex(app.inboxCount.value)
                val strip = compose.onNodeWithTag("bottom-tools").fetchSemanticsNode().boundsInRoot
                for (label in listOf("Place…", "Move to Trash")) {
                    val button = compose.onAllNodesWithText(label).onLast().assertIsDisplayed().fetchSemanticsNode()
                    check(button.boundsInRoot.height == button.size.height.toFloat() && button.boundsInRoot.bottom < strip.top)
                }
                shot("token-rejected-last")
                tap("Token rejected · Open Settings")
                waitFor { compose.onAllNodesWithText("Replace…").fetchSemanticsNodes().isNotEmpty() }
                shot("settings")
                tap("Replace…")
                shot("settings-token")
                form("settings-token", "New token")
                tap("Cancel")
                compose.onNodeWithText("Dark").performScrollTo().performClick().assertIsSelected()
                compose.onNodeWithText("Light").performClick().assertIsSelected()
                shot("theme")
                tap("Timeline")
                waitFor { compose.onAllNodesWithText("Manage periods").fetchSemanticsNodes().isNotEmpty() }
                shot("timeline-live")
                tap("Full screen")
                shot("timeline-live-full")
                tap("Exit full screen")
                tap("Manage periods")
                waitFor { compose.onAllNodesWithText("View list").fetchSemanticsNodes().isNotEmpty() }
                shot("periods-live")
                tap("View list")
                waitFor { compose.onAllNodesWithText("Left to do").fetchSemanticsNodes().isNotEmpty() }
                shot("period-live")
                // From an area's page: what it asks other sheets for, an item, and the way back by its address.
                fun shows(text: String) = compose.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty()
                fun opens(menu: String, until: String, name: String) {
                    icon("Navigation")
                    tap(menu)
                    waitFor { shows(until) }
                    shot(name)
                }
                tap("Areas")
                waitFor { shows("Browse areas, topics and items.") }
                shot("areas-live")
                tap("Garden")
                waitFor { shows("Area settings") }
                shot("area-live")
                icon("Topic settings for Spring planting")
                compose.onNodeWithContentDescription("Topic settings for Spring planting").assertIsSelected()
                shot("area-topic-settings-live")
                icon("Topic settings for Spring planting")
                tap("Area settings")
                tap("Edit details")
                waitFor { shows("Edit area") }
                shot("area-rename-live")
                form("area-rename-live", "Name")
                form("kept-area-edit", "Notes")
                tap("Cancel")
                tap("Area settings")
                tap("Select")
                compose.onAllNodesWithText("Order compost").onLast().performClick()
                waitFor { shows("1 selected") }
                tap("Make list")
                waitFor { shows("1 selected item") }
                shot("selection-list-live")
                tap("Cancel")
                compose.onNode(hasScrollToIndexAction()).performScrollToIndex(0)
                tap("Cancel")
                waitFor { !shows("1 selected") }
                compose.onAllNodesWithText("Build the raised bed").onLast().performClick()
                waitFor { shows("Item settings") }
                val deadline = compose.onAllNodesWithText("mm/dd/yyyy").onLast().assertIsDisplayed().fetchSemanticsNode()
                check(deadline.boundsInWindow.height == deadline.size.height.toFloat()) { "Part of the deadline field is hidden" }
                shot("item-live")
                compose.onAllNodes(hasText("Spring planting") and hasClickAction()).onLast().performClick()
                waitFor { !shows("Item settings") }
                shot("area-topic-live")
                opens("Lists", "Weekend errands", "lists-live")
                opens("By type", "Find items of the same type across all areas.", "types-live")
                opens("What changed", "Added", "changed-live")
                tap("Inbox")
                waitFor { shows("Move to Trash") }
                compose.onNode(hasScrollToIndexAction()).performScrollToIndex(0)
                val before = app.inboxCount.value
                val moved = (app.inbox.value as View.Ready).data.first()
                tap("Move to Trash")
                waitFor { app.inboxCount.value == before - 1 }
                opens("Trash", moved.text, "trash-live")
                compose.onNodeWithText("Restore").assertIsDisplayed()
                tap("Empty trash")
                waitFor { shows("Empty trash?") }
                shot("trash-confirm-live")
                tap("Cancel")
                waitFor { !shows("Empty trash?") }
                tap("Restore to the Inbox")
                waitFor { !shows(moved.text) && app.inboxCount.value == before }
                icon("Search Atlas")
                compose.onNodeWithContentDescription("Search Atlas").performTextInput("tire")
                waitFor { shows("Search · tire") }
                shot("search-live")
                form("search-live", "Search Atlas", "Close search")
                if (phone) {
                    val plants = listOf("Basil", "Dill", "Chives", "Parsley", "Sage", "Mint", "Thyme", "Rosemary",
                        "Peppers", "Tomatoes", "Lettuce", "Kale", "Leeks", "Onions", "Celery", "Fennel", "Spinach")
                    val seeded = scope.async {
                        val topic = app.reads.answerOf(ReviewReads.ofType("task")).first { it.title == "Order compost" }.topicId!!
                        for (plant in plants) for (task in listOf("Label", "Check")) {
                            check(app.run("createItem", buildJsonObject {
                                put("topicId", topic)
                                put("itemType", "task")
                                put("title", "$task seed tray · $plant")
                            }) is Outcome.Applied)
                        }
                    }
                    waitFor { seeded.isCompleted }
                    check(!seeded.isCancelled)
                    val search = hasContentDescription("Search Atlas") and hasSetTextAction()
                    compose.onNode(search).performTextReplacement("seed tray")
                    waitFor { shows("34 results") }
                    keyboard(390, search)
                    shot("search-count")
                    val list = compose.onNode(hasScrollToIndexAction() and hasAnyAncestor(hasTestTag("page")))
                    list.performScrollToIndex(30)
                    val showMore = compose.onNodeWithText("Show 4 more")
                    val bounds = showMore.assertIsDisplayed().fetchSemanticsNode().boundsInWindow
                    check(bounds.height >= 48 && bounds.bottom <= height - ime)
                    shot("search-more")
                    val last = compose.onAllNodesWithText("seed tray ·", substring = true).onLast().fetchSemanticsNode()
                    val title = last.config[SemanticsProperties.Text].first().text
                    showMore.performClick()
                    waitFor { !shows("Show 4 more") }
                    check(compose.onNodeWithText(title).fetchSemanticsNode().positionInWindow == last.positionInWindow)
                    list.performScrollToIndex(34)
                    showMore.assertDoesNotExist()
                    keyboard(0, search)
                }
                check(!shows("This isn’t connected yet.") && !shows("This view isn’t connected yet."))
                compose.runOnIdle { motion.scaleFactor = 1f }
                val sources = mutableStateMapOf<String, Boolean>()
                for ((name, sample) in examples { sources[it] == true }) {
                    compose.runOnIdle { scene = { key(name) { sample() } } }
                    compose.waitForIdle()
                    bars()
                    if (name == "answers") compose.runOnIdle { motion.scaleFactor = 0f }
                    if (name == "devices") compose.onNodeWithText("This device").performScrollTo()
                    if (name == "menu-areas") icon("Navigation")
                    if (name == "history") compose.onNodeWithText("Laptop · Dec 18, 8:36 pm").performScrollTo()
                    if (name == "history-expanded") compose.onAllNodesWithText("You · Phone · Dec 17, 8:12 am").onLast().performScrollTo()
                    when (name) {
                        "topic-log" -> {
                            compose.onNodeWithText("Routine log · 3").performScrollTo().performClick()
                            compose.onNodeWithText("Thu, Dec 24\nThu, Dec 10\nThu, Nov 26").performScrollTo().assertIsDisplayed()
                        }
                        "merge-record" -> {
                            compose.onNodeWithText("History").performScrollTo()
                            compose.onNodeWithText("Merged into this").assertIsDisplayed()
                            compose.onNodeWithText("Brass fittings").assertIsDisplayed()
                            compose.onNodeWithText("Weekend errands").assertIsDisplayed()
                            compose.onNodeWithText("Bring the old fitting.").assertIsDisplayed()
                            compose.onNodeWithText("Outdoor tap").assertIsDisplayed()
                            compose.onNodeWithText("Check the thread size.").assertIsDisplayed()
                            shot("merge-dropped")
                            compose.onNodeWithText("You · Mon, Dec 14, 10:00 AM").performScrollTo()
                            compose.onNodeWithText("Created\nBefore merge · “Two-way tap”").assertIsDisplayed()
                            compose.onNodeWithText("Scheduled").assertIsDisplayed()
                        }
                        "topic-merge" -> {
                            compose.onNodeWithText("Loading history…").assertIsDisplayed()
                            val row = compose.onNodeWithText("Buy a hose splitter")
                            val before = row.assertIsDisplayed().fetchSemanticsNode().positionInWindow
                            compose.runOnIdle { sources[name] = true }
                            check(before == row.fetchSemanticsNode().positionInWindow)
                            tap("Show history and merges")
                            compose.onNodeWithText("Fri, Dec 18").performScrollTo()
                            compose.onNodeWithText("Merged into this").assertIsDisplayed()
                            compose.onNodeWithText("Fri, Dec 18").assertIsDisplayed()
                        }
                        "field-history" -> compose.onNodeWithText("Bring the old fitting.").performScrollTo().assertIsDisplayed()
                        "item-list-note" -> compose.onNodeWithText("Weekend errands · Bring the old fitting.", substring = true).assertIsDisplayed()
                        "waiting-fields" -> {
                            compose.onNodeWithText("Waiting on").assertDoesNotExist()
                            compose.onNodeWithText("Thu, Mar 4, 2027").assertIsDisplayed()
                        }
                        "inbox-note" -> {
                            compose.onNodeWithText("Note from Atlas", useUnmergedTree = true).assertIsDisplayed()
                            val match = compose.onNodeWithText("Closest · Find", substring = true, useUnmergedTree = true)
                            check(match.assertIsDisplayed().fetchSemanticsNode().size.height >= 32)
                        }
                        "kept-links" -> compose.onNodeWithText("Edit wording…").performScrollTo()
                        "kept-batch" -> compose.onNodeWithText("Laptop · Dec 18, 8:36 pm").performScrollTo()
                        "kept-merge" -> compose.onNodeWithText("Fri, Dec 18").performScrollTo()
                        "kept-shorthand" -> compose.onNodeWithText("raised bed").performScrollTo()
                        "kept-log" -> compose.onNodeWithText("Routine log · 365").performScrollTo().performClick()
                        "kept-history" -> compose.onNodeWithText("Show full text").performScrollTo()
                        "dates" -> {
                            compose.onAllNodesWithText("Order tomato seeds").assertCountEquals(1)
                            compose.onNodeWithText("Dec 29").assertIsDisplayed()
                            compose.onNodeWithText("Due Tue, Dec 29").assertDoesNotExist()
                            compose.onAllNodesWithText("Build the raised bed").assertCountEquals(2)
                        }
                        "answers" -> {
                            val row = listOf("Link as new", "Add to notes", "Same").map {
                                compose.onAllNodesWithText(it).onFirst().assertIsDisplayed().fetchSemanticsNode().boundsInWindow
                            }
                            check(row.all { it.top == row.first().top && it.height == 44f } && row.zipWithNext().all { (a, b) -> a.right < b.left })
                        }
                        "hand-blank" -> compose.onNodeWithText("Create list").assertIsNotEnabled()
                        "destination-archived" -> compose.onNodeWithText("Put in this topic").assertIsNotEnabled()
                        "add-empty" -> compose.onAllNodesWithText("Add entries").onLast().assertIsNotEnabled()
                        "preferences" -> compose.onNodeWithText("UTC").performScrollTo()
                        "busyweek" -> compose.onNode(hasScrollToIndexAction()).performSemanticsAction(
                            androidx.compose.ui.semantics.SemanticsActions.ScrollBy) { it(0f, 63f) }
                        "batches-false", "batches-true" -> compose.onNode(hasScrollToIndexAction()).performScrollToIndex(7)
                        "empty-next" -> compose.onNodeWithText("Open a task in Areas", substring = true).assertIsDisplayed()
                        "selection-list" -> compose.onNodeWithText("2 selected items").assertIsDisplayed()
                        "finish-project" -> compose.onNodeWithText("0 open · 3 done", substring = true).assertIsDisplayed()
                        "capture-picker" -> tap("Garden")
                        "routine-offer" -> compose.onNodeWithText("Make routine").assertIsDisplayed()
                        "third-slip" -> compose.onNodeWithText("Split into steps…").assertIsDisplayed()
                        "third-slip-routine" -> {
                            compose.onNodeWithText("Slipped 3 times. Still worth doing?").assertIsDisplayed()
                            compose.onNodeWithText("Split", substring = true).assertDoesNotExist()
                        }
                        "scrub-privacy" -> {
                            compose.onNodeWithContentDescription("Private").assertIsDisplayed()
                            compose.onNodeWithText("Privacy unknown", substring = true).assertIsDisplayed()
                        }
                        "relative", "relative-empty", "relative-restored", "relative-many" -> {
                            compose.onNodeWithText("Before an item’s date…").performScrollTo().performClick()
                            compose.onNodeWithText("Cancel").assertIsDisplayed()
                        }
                        "address-edit" -> compose.onNodeWithContentDescription("Server address").performTextReplacement("https://new.example.org")
                        "address-restored" -> compose.onNode(hasSetTextAction() and hasText("https://new.example.org")).assertExists()
                        "address-cleared" -> compose.onNodeWithText("Save address").assertDoesNotExist()
                        "outside-project" -> compose.onNodeWithText("Outside the project window", substring = true).performScrollTo()
                        "item-notice" -> {
                            compose.onNodeWithContentDescription("Remove from Do next").assertIsDisplayed()
                            compose.onNodeWithText("Added to Do next.").assertIsDisplayed()
                        }
                        "list-kept" -> tap("Kept")
                        "visit-archived" -> {
                            compose.onNodeWithText("Last year").assertIsDisplayed()
                            compose.onNodeWithText("Edit details").assertDoesNotExist()
                        }
                        "visit-topic" -> {
                            compose.onNodeWithText("Spring planting").assertIsDisplayed()
                            compose.onNodeWithText("Edit details").assertDoesNotExist()
                        }
                        "visit-project" -> compose.onNodeWithText("Edit details").assertIsDisplayed()
                        "lists-many" -> compose.onNode(hasScrollToIndexAction()).performScrollToNode(hasText("Planting season"))
                        "capture-private" -> {
                            tap("Community choir")
                            compose.onNodeWithContentDescription("Private").assertIsDisplayed()
                        }
                        "archive-topic" -> compose.onNodeWithText("Last year").assertIsDisplayed()
                        "fields-restored" -> {
                            compose.onNodeWithText("mm/dd/yyyy").assertExists()
                            compose.onNode(hasSetTextAction() and hasText("Romy Green")).assertExists()
                        }
                        "list-location" -> tap("Global")
                        "area-originals", "topic-originals" -> compose.onNodeWithText("Show all 3").performScrollTo()
                        "item-offer" -> compose.onNodeWithText("Keep as task").performScrollTo()
                        "item-refused", "kept" -> compose.onNodeWithText("Add link").performScrollTo()
                        "schedule-refused" -> tap("Next week")
                        "limit-refused" -> compose.onNode(hasSetTextAction() and hasText("5")).performTextReplacement("0")
                    }
                    shot(name)
                    when (name) {
                        "trash" -> {
                            compose.onNode(hasText("Note from Atlas") and hasAnyAncestor(hasTestTag("page"))).assertIsDisplayed()
                            compose.onNodeWithText("Scrubbed").assertIsDisplayed()
                            compose.onNode(hasScrollToIndexAction()).performScrollToNode(hasText("Show full text"))
                            tap("Show full text")
                            compose.onNodeWithText("before ordering more.", substring = true).performScrollTo().assertIsDisplayed()
                            shot("trash-full")
                            tap("Show less")
                        }
                        "kept-history" -> {
                            compose.onNodeWithText("Show full text").performClick()
                            compose.onNodeWithText("hardware store.", substring = true).performScrollTo().assertIsDisplayed()
                            shot("kept-full")
                        }
                        "kept-log" -> compose.onNodeWithText("Dec 25, 2025", substring = true).performScrollTo().assertIsDisplayed()
                        "create-area", "create-topic", "period-edit", "period-new", "selection-list", "list-edit", "list-rule" -> form(name, "Name")
                        "fields", "notes" -> form(name, "Notes")
                        "thought-edit" -> form(name, "Your words")
                        "move", "merge", "link", "person-choose", "add" -> form(name, "Filter")
                        "link-url" -> form(name, "URL")
                        "link-folder" -> form(name, "Absolute folder path")
                        "waiting-edit" -> form(name, "Person or event")
                        "relative" -> form(name, "Days before")
                        "relative-many" -> form(name, "Filter items")
                        "list-hand" -> { form(name, "Name"); form("list-filter", "Filter") }
                        "address-edit" -> form(name, "Server address", "Save address")
                        "limit-refused" -> form(name, "Do next limit", "Save limit")
                    }
                    // Exercise each kind of page at the end of its scroll range, after recording its initial position.
                    if (name in setOf("feedback-long", "timeline", "periods", "period-list", "areas", "tree-items",
                            "area", "lists-many", "list-settings", "types", "search", "changed", "trash", "preferences")) {
                        val page = hasAnyAncestor(hasTestTag("page"))
                        val vertical = SemanticsProperties.VerticalScrollAxisRange
                        val scroll = compose.onAllNodes(page and SemanticsMatcher.keyIsDefined(vertical)).onFirst()
                        scroll.performSemanticsAction(androidx.compose.ui.semantics.SemanticsActions.ScrollBy) { it(0f, 10000f) }
                        val range = scroll.fetchSemanticsNode().config[vertical]
                        check(range.value() == range.maxValue()) { "$name did not reach its last row" }
                        val top = compose.onAllNodesWithTag("bottom-tools").fetchSemanticsNodes().singleOrNull()?.boundsInRoot?.top
                            ?: compose.onNodeWithTag("dock").fetchSemanticsNode().boundsInRoot.top
                        for (node in compose.onAllNodes(page and hasClickAction()).fetchSemanticsNodes()) {
                            check(node.boundsInRoot.isEmpty || node.positionInRoot.y + node.size.height <= top) {
                                "$name $size: control cut off at the end of the page: ${node.config}"
                            }
                        }
                    }
                    when (name) {
                        "late-topic", "late-area" -> {
                            compose.onNodeWithText("Loading history…").assertIsDisplayed()
                            val row = compose.onNodeWithText(if (name == "late-area") "New topic" else "Buy a hose splitter")
                            val before = row.assertIsDisplayed().fetchSemanticsNode().positionInWindow
                            compose.runOnIdle { sources[name] = true }
                            compose.onNodeWithText("Loading history…").assertDoesNotExist()
                            check(before == row.fetchSemanticsNode().positionInWindow)
                            shot("$name-loaded")
                            tap("Show history")
                            compose.onNodeWithText("Edited the original wording").performScrollTo().assertIsDisplayed()
                        }
                        "put-capture", "put-inbox" -> {
                            tap("Put in this area")
                            compose.onNodeWithText("Selected · Concerts · idea").assertIsDisplayed()
                            shot("$name-selected")
                            tap("Put in this topic")
                            compose.onNodeWithText("Selected · To buy · idea").assertIsDisplayed()
                            shot("$name-topic")
                        }
                        "hand", "add" -> {
                            val filter = compose.onNodeWithContentDescription("Filter")
                            filter.performScrollTo().performTextReplacement("Garden")
                            keyboard(390)
                            filter.performScrollTo()
                            compose.onNodeWithText("Order seeds").assertIsDisplayed()
                            compose.onNodeWithText("3 selected").assertIsDisplayed()
                            shot("$name-ime")
                            compose.onNodeWithText("Order seeds").performTouchInput { click() }
                            compose.onNodeWithText("2 selected").assertIsDisplayed()
                            shot("$name-ime-pick")
                            filter.performTextReplacement("Moss")
                            compose.onNodeWithText("2 selected").assertIsDisplayed()
                            shot("$name-ime-empty")
                            keyboard(0)
                        }
                        "busyweek" -> {
                            tap("Show all 35")
                            compose.onNodeWithText("Clean garden tools").assertIsDisplayed()
                            shot("week-expanded")
                            compose.onNode(hasScrollToIndexAction()).performScrollToNode(hasText("Show recent"))
                            shot("week-recent")
                            tap("Show recent")
                            compose.onNodeWithText("Show all 35").assertIsDisplayed()
                            shot("week-folded")
                        }
                        "picking-5" -> {
                            compose.onNodeWithText("Today · 3 of 5").assertIsDisplayed()
                            compose.onAllNodesWithContentDescription("Add to Do next").onFirst().performClick()
                            compose.onNodeWithText("Today · 4 of 5").assertIsDisplayed()
                            shot("picking-added")
                        }
                        "create-area" -> {
                            tap("Reference")
                            compose.onNodeWithText("Reference").assertIsSelected()
                            shot("create-reference")
                        }
                        "calendar" -> {
                            tap("2026")
                            shot("calendar-years")
                            tap("2022")
                            compose.onNodeWithContentDescription("2022-12-19").assertIsDisplayed()
                            shot("calendar-chosen")
                            tap("2022")
                            compose.onAllNodes(hasScrollToIndexAction()).onLast().performScrollToIndex(650)
                            shot("calendar-scrolled")
                            tap("1951")
                            compose.onNodeWithContentDescription("1951-12-19").assertIsDisplayed()
                            icon("Previous month")
                            shot("calendar-previous")
                        }
                        "capture-picker" -> {
                            keyboard(390)
                            compose.onNodeWithText("New thought").assertIsDisplayed()
                            shot("ime-capture-picker")
                            keyboard(0)
                        }
                        "capture-found" -> {
                            for (height in listOf(100, 390)) {
                                keyboard(height)
                                shot("capture-inset-$height")
                            }
                            keyboard(0)
                            compose.runOnIdle {
                                motion.scaleFactor = 0f
                                scene = { key("no-motion") { sample() } }
                            }
                            shot("capture-motion")
                            compose.runOnIdle { motion.scaleFactor = 1f }
                        }
                        "today-order" -> {
                            tap("Reorder")
                            compose.onNodeWithText("Pulled forward").assertDoesNotExist()
                            shot("today-arrows")
                            icon("Move Build the raised bed up")
                            compose.onNodeWithContentDescription("Move Build the raised bed up").assertDoesNotExist()
                            shot("today-moved")
                            tap("Done")
                            compose.onNodeWithText("Reorder").assertIsDisplayed()
                        }
                        "finish-project" -> {
                            tap("Keep open")
                            compose.onNodeWithText("Finish project").assertDoesNotExist()
                            shot("project-open")
                        }
                        "change-type" -> {
                            tap("Change type")
                            shot("type-choices")
                            compose.onAllNodes(hasText("Task") and hasClickAction()).onLast().performClick()
                            compose.onNodeWithText("Open").assertExists()
                            shot("type-changed")
                        }
                        "relative" -> {
                            val days = compose.onNodeWithContentDescription("Days before")
                            days.performTextReplacement("0")
                            compose.onNodeWithText("Set window").assertIsNotEnabled()
                            shot("relative-invalid")
                            days.performTextReplacement("21")
                            tap("Garden fair")
                            shot("relative-picked")
                            tap("Set window")
                            compose.onAllNodesWithText("21 days before Garden fair").onLast().performScrollTo()
                            shot("relative-set")
                        }
                        "relative-many" -> {
                            compose.onNodeWithContentDescription("Filter items").performTextReplacement("ride 2")
                            compose.onNodeWithText("Club ride 2").assertIsDisplayed()
                            shot("relative-filter")
                        }
                        "relative-restored" -> {
                            tap("Cancel")
                            tap("Before an item’s date…")
                            compose.onNodeWithText("Set window").assertIsNotEnabled()
                        }
                        "address-restored" -> tap("Cancel")
                        "limit-refused" -> {
                            tap("Cancel")
                            compose.onNodeWithText("Save limit").assertDoesNotExist()
                        }
                    }
                    if (name == "area-originals" || name == "topic-originals") {
                        tap("Show all 3")
                        compose.onNodeWithText("Filed a thought").performScrollTo()
                        shot("$name-expanded")
                    }
                    if (name == "fields") {
                        icon("Clear Birthday")
                        compose.onNodeWithText("mm/dd/yyyy").assertExists()
                        shot("fields-cleared")
                        compose.onNode(hasSetTextAction() and hasText("Romy")).performTextReplacement("Romy Green")
                        // Dispose the form and recreate it from the values the sample retained.
                        compose.runOnIdle { scene = {} }
                        compose.waitForIdle()
                    }
                }
            } finally {
                scope.cancel()
            }
        }
    }
}

// Robolectric supplies the insets but no system UI. Paint the occupied areas
// only after measuring the unobscured app, so an overlap still fails the test.
private fun drawSystem(file: File, status: Int, nav: Int, ime: Int, dark: Boolean, modal: android.view.View?) {
    val bitmap = BitmapFactory.decodeFile(file.path, BitmapFactory.Options().apply { inMutable = true })
    val canvas = Canvas(bitmap)
    modal?.draw(canvas)
    val paint = Paint(Paint.ANTI_ALIAS_FLAG)
    val w = bitmap.width.toFloat()
    val h = bitmap.height.toFloat()
    if (status > 0) {
        paint.color = Color.BLACK
        canvas.drawCircle(w / 2, status / 2f, 11f, paint)
        paint.color = if (dark) Color.WHITE else Color.BLACK
        paint.textSize = 14f
        canvas.drawText("10:24", 26f, 32f, paint)
        canvas.drawText("5G   86%", w - 84f, 32f, paint)
    }
    if (ime > 0) {
        val y = h - ime
        paint.color = Color.rgb(15, 26, 31)
        canvas.drawRect(0f, y, w, h, paint)
        paint.color = Color.LTGRAY
        paint.textAlign = Paint.Align.CENTER
        paint.textSize = 14f
        canvas.drawText("Keyboard · $ime dp", w / 2, y + 42, paint)
        if (ime >= 260) {
            paint.textSize = 21f
            listOf("1234567890", "qwertyuiop", "asdfghjkl", "zxcvbnm").forEachIndexed { i, row ->
                row.forEachIndexed { j, letter ->
                    canvas.drawText(letter.toString(), w / 2 + (j - (row.length - 1) / 2f) * w / 10, y + (i + 2) * ime / 7, paint)
                }
            }
            paint.color = Color.DKGRAY
            canvas.drawRoundRect(w * .26f, h - ime / 5, w * .74f, h - ime / 10, 22f, 22f, paint)
        }
    }
    if (nav > 0) {
        paint.color = if (dark || ime > 0) Color.WHITE else Color.DKGRAY
        canvas.drawRoundRect(w / 2 - 54, h - 14, w / 2 + 54, h - 10, 2f, 2f, paint)
    }
    file.outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
    bitmap.recycle()
}
