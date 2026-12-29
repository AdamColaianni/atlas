package app.atlas.ui

import android.graphics.*
import android.view.WindowInsets
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.MotionDurationScale
import androidx.compose.ui.platform.ViewRootForTest
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.unit.dp
import com.github.takahirom.roborazzi.captureScreenRoboImage
import java.io.File
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.add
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

    // Set the device density for the activity and every dialog window. 393 × 877 dp at 365 dpi gives 896 × 2000 px.
    @Test @Config(qualifiers = "w393dp-h877dp-365dpi")
    fun phonePixels() = pictures("896x2000")

    @Test @Config(qualifiers = "w390dp-h860dp-mdpi")
    fun tapsBetweenUndoAndThePencilReachThePage() {
        var undo by mutableStateOf(false)
        var notice by mutableStateOf<String?>(null)
        var taps = 0
        compose.setContent {
            AtlasTheme {
                Frame(FrameState(Destination.Next, undo = undo, notice = notice), FrameActions({}, {}, {}, {}, {}, {})) {
                    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.BottomCenter) {
                        Button("Under tools") { taps++ }
                    }
                }
            }
        }
        val button = compose.onNodeWithText("Under tools")
        val position = button.fetchSemanticsNode().boundsInRoot
        val message = "Placed in Garden › Vegetables."
        for ((show, text, count) in listOf(Triple(false, null, 1), Triple(true, null, 2),
            Triple(true, message, 2), Triple(false, message, 2), Triple(false, null, 3))) {
            compose.runOnIdle { undo = show; notice = text }
            check(button.fetchSemanticsNode().boundsInRoot == position)
            button.performTouchInput { click() }
            compose.runOnIdle { check(taps == count) }
        }
    }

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

    @Test @Config(qualifiers = "w390dp-h860dp-mdpi")
    fun dates() = pictures("390x860", datesOnly = true)

    @Test @Config(qualifiers = "w390dp-h860dp-mdpi")
    fun settingsWaitsForPreferencesBeforeShowingNotifications() {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        SampleEngine().use { engine ->
            val app = Atlas(engine, MemoryDrafts(), scope, notifications = Notifications(NotificationsTest.Phone()))
            val review = ReviewAdapter(app) { _, _ -> }
            try {
                compose.setContent {
                    AtlasTheme {
                        PreferencesScreen(PreferencesState(View.Ready(HostConnection(null, false)), connectionOf("offline"), true),
                            {}, {}, {}, {}, { LimitSlot(app, review) }, { ExtraSlot(review) }, { DevicesSlot(app, review) })
                    }
                }
                compose.onNodeWithText("Preferences").assertIsDisplayed()
                compose.onNodeWithText("Daily notification").assertDoesNotExist()
                compose.runOnIdle { engine.connect(app.engine) }
                compose.waitUntil(6000) {
                    org.robolectric.Shadows.shadowOf(android.os.Looper.getMainLooper()).idleFor(20, java.util.concurrent.TimeUnit.MILLISECONDS)
                    review.settings.value is View.Ready
                }
                compose.onNodeWithText("Open timeline").assertExists()
                compose.onNodeWithText("Time zone").assertExists()
                compose.onNodeWithText("Daily notification").assertExists()
            } finally {
                scope.cancel()
            }
        }
    }

    // performScrollTo stops at the viewport edge, which can be behind Undo.
    private fun SemanticsNodeInteraction.scrollAboveTools(tag: String = "bottom-tools"): SemanticsNodeInteraction {
        performScrollTo()
        val top = compose.onAllNodesWithTag(tag).fetchSemanticsNodes().singleOrNull()?.boundsInWindow?.top ?: return this
        val node = fetchSemanticsNode()
        val overlap = node.boundsInWindow.bottom - top
        if (overlap > 0) {
            val target = SemanticsMatcher("control behind tools") { it.id == node.id }
            compose.onAllNodes(hasScrollAction() and hasAnyDescendant(target)).onLast()
                .performSemanticsAction(androidx.compose.ui.semantics.SemanticsActions.ScrollBy) { it(0f, overlap) }
            check(fetchSemanticsNode().boundsInWindow.bottom <= top)
        }
        return this
    }

    private fun settingsScreens(
        app: Atlas, engine: SampleEngine, phone: NotificationsTest.Phone,
        waitFor: (() -> Boolean) -> Unit, shot: (String) -> Unit, keyboard: (Int) -> Unit,
    ) {
        fun shows(text: String) = compose.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty()
        fun text(label: String) = compose.onNodeWithText(label)
        fun tap(label: String) = text(label).scrollAboveTools().performClick()
        fun field(label: String) = compose.onNode(hasContentDescription(label) and hasSetTextAction())
        fun press(label: String) = compose.onNodeWithContentDescription(label).scrollAboveTools().performClick()
        fun run(work: suspend () -> Unit) {
            val job = app.scope.async { work() }
            waitFor { job.isCompleted }
            check(!job.isCancelled)
        }
        fun scrollBy(amount: Float) {
            compose.onNode(hasScrollAction() and hasAnyDescendant(hasText("Shorthand")))
                .performSemanticsAction(androidx.compose.ui.semantics.SemanticsActions.ScrollBy) { it(0f, amount) }
        }
        fun checkKeyboard() {
            for (node in listOf(field("Short word"), field("What it stands for"), text("Add"))) {
                val seen = node.assertIsDisplayed().fetchSemanticsNode()
                check(seen.boundsInWindow.height == seen.size.height.toFloat() && seen.size.height >= 48 &&
                    seen.boundsInWindow.bottom <= 470) { "Clipped at ${seen.boundsInWindow}" }
            }
        }

        // Run the actual changes from the edit sheet on a promoted link.
        lateinit var topicId: String
        run {
            val link = app.reads.answerOf(ReviewReads.ofType("link")).single { it.title == "No-knead loaf" }
            check(app.run("promoteItem", buildJsonObject { put("itemId", link.id) }, quiet = true) is Outcome.Applied)
            topicId = link.id
            app.show(Opened.Item(link.id))
        }
        waitFor { shows("https://example.com/no-knead-loaf") }
        val settings = compose.onNodeWithContentDescription("Topic settings for No-knead loaf")
        if (settings.fetchSemanticsNode().config[SemanticsProperties.Selected] != true) settings.performClick()
        tap("Edit details")
        waitFor { shows("Edit topic") }
        field("URL").assertTextEquals("https://example.com/no-knead-loaf")
        text("What it’s for").assertDoesNotExist()
        shot("topic-kept-url")
        val changed = "https://example.org/bread"
        field("URL").performTextReplacement(changed)
        text("Save changes").performClick()
        waitFor { !shows("Edit topic") && shows(changed) }
        tap("Edit details")
        waitFor { shows("Edit topic") }
        field("URL").assertTextEquals(changed).performTextClearance()
        text("Save changes").performClick()
        waitFor { !shows("Edit topic") && !shows(changed) }
        text("URL").assertDoesNotExist()
        tap("Edit details")
        waitFor { shows("Edit topic") }
        field("URL").assertDoesNotExist()
        text("Cancel").performClick()

        // A legacy rhythm on a place has the same choices as a routine.
        run {
            check(app.run("editNode", buildJsonObject {
                put("nodeId", topicId)
                putJsonObject("fields") { put("rhythm", "every-two-weeks") }
            }, quiet = true) is Outcome.Applied)
        }
        waitFor { shows("Every two weeks") }
        tap("Edit details")
        waitFor { shows("Edit topic") }
        field("Rhythm").assertDoesNotExist()
        fun rhythm(name: String) = compose.onNode(hasText(name) and hasAnyAncestor(hasTestTag("sheet")))
        for (name in RHYTHMS.keys) {
            check(rhythm(name).fetchSemanticsNode().size.let { it.width >= 48 && it.height >= 48 })
        }
        rhythm("Every two weeks").assertIsSelected()
        shot("topic-kept-rhythm")
        rhythm("Monthly").performClick().assertIsSelected()
        text("Save changes").performClick()
        waitFor { !shows("Edit topic") && shows("Monthly") }
        run { check(textOf(app.reads.answerOf(ItemQueries.detail(topicId)).node.node.fields["rhythm"]) == "monthly") }

        compose.onNodeWithContentDescription("Navigation").performClick()
        text("Settings").performClick()
        waitFor { shows("Shorthand") }
        text("local bike shop").performScrollTo()
        tap("Add…")
        keyboard(390)
        val before = engine.runs.size
        text("Add").performClick()
        text("Enter the shorthand.").assertIsDisplayed()
        field("Short word").performTextReplacement("gh")
        text("Enter the shorthand.").assertDoesNotExist()
        text("Add").performClick()
        text("Enter what the shorthand stands for.").assertIsDisplayed()
        field("What it stands for").performTextReplacement("GitHub")
        checkKeyboard()
        shot("shorthand-add")
        field("Short word").performTextReplacement(" LBS ")
        text("Add").performClick()
        text("“lbs” already stands for “local bike shop”.").assertIsDisplayed()
        checkKeyboard()
        check(engine.runs.size == before)
        shot("shorthand-problem")
        field("Short word").performTextReplacement("gh")
        keyboard(0)
        text("Add").performClick()
        waitFor { shows("github") && !shows("Add shorthand") }
        text("local bike shop").performScrollTo()
        scrollBy(120f)
        shot("shorthand-list")
        press("Change gh")
        field("Short word").performTextReplacement("repo")
        field("What it stands for").performTextReplacement("repository")
        text("Save").performClick()
        waitFor { shows("repository") && !shows("github") && !shows("Change shorthand") }
        text("Undo").performClick()
        waitFor { shows("github") && !shows("repository") }
        check(engine.runs.last().contains("undoBatch"))
        press("Delete gh")
        waitFor { !shows("github") && app.undoable.value != null }
        text("Undo").performClick()
        waitFor { shows("github") && !app.undoing.busy }

        run {
            check(app.run("addAlias", buildJsonObject {
                put("term", "gh"); put("expansion", "greenhouse")
            }, quiet = true) is Outcome.Applied)
        }
        waitFor { shows("greenhouse") }
        compose.onAllNodesWithContentDescription("Change gh").onFirst().scrollAboveTools().performClick()
        field("What it stands for").assertTextEquals("github").performTextClearance()
        text("Save").performClick()
        text("Enter what the shorthand stands for.").assertIsDisplayed()
        field("What it stands for").performTextReplacement("garden hose")
        text("Enter what the shorthand stands for.").assertDoesNotExist()
        shot("shorthand-change")
        text("Save").performClick()
        waitFor { shows("garden hose") && shows("greenhouse") && !shows("github") && !shows("Change shorthand") }

        val daily = text("Daily notification").scrollAboveTools().assertIsOff()
        text("Deadlines today").assertDoesNotExist()
        shot("daily-off")
        val at = daily.fetchSemanticsNode().positionInWindow
        daily.performClick().assertIsOn()
        check(at == daily.fetchSemanticsNode().positionInWindow)
        for (label in listOf("Lock screen", "Counts only", "Titles", "Private things always show as a count.",
            "Stay silent when nothing is due", "Based on this phone’s last sync", "Based on this phone's last sync")) {
            compose.onNodeWithText(label, substring = true).assertDoesNotExist()
        }
        text("Sample entries").assertExists()
        text("Return books").assertExists()
        text("Deadline · Home › Library").assertExists()
        val time = field("Time of day").performScrollTo()
        time.performTextReplacement("0730")
        time.performImeAction()
        waitFor { notificationSettingsIn(phone.settings.kept).time == java.time.LocalTime.of(7, 30) }
        text("Add overdue and slipped things").performScrollTo()
        scrollBy(78f)
        shot("daily-on")
        text("Birthday · Family › People").performScrollTo()
        scrollBy(41f)
        text("· 07:30").assertIsDisplayed()
        text("Routine due · Garden › Pots").assertIsDisplayed()
        shot("daily-preview")
        for (label in listOf("Deadlines today", "Dates and birthdays today", "Routines due today")) tap(label)
        text("No notification today.").assertExists()
        for (label in listOf("Windows ending today", "Windows starting today", "Add overdue and slipped things")) tap(label)
        text("Window ending · Garden › To buy").assertExists()
        text("Window starting · Home › Outside").assertExists()
        text("Overdue · Home › Repairs").assertExists()
        text("Slipped · Garden › Pond").assertExists()
        text("Slipped · Garden › Pond").performScrollTo()
        shot("daily-preview-late")
        val expected = NotificationSettings(true, 7, 30, deadlines = false, dates = false, routines = false,
            windowsEnding = true, windowsStarting = true, late = true)
        waitFor { notificationSettingsIn(phone.settings.kept) == expected }
        fun permission(value: NotificationPermission) = compose.runOnIdle {
            phone.allowed = value
            app.notifications!!.refresh()
        }
        daily.performScrollTo()
        val switchAt = daily.fetchSemanticsNode().positionInWindow
        fun checkPermission(action: String) {
            check(daily.fetchSemanticsNode().positionInWindow == switchAt)
            val message = text("Android hasn’t allowed Atlas to send notifications.").assertIsDisplayed()
            val button = text(action).assertIsDisplayed().fetchSemanticsNode()
            check(button.boundsInWindow.height == button.size.height.toFloat() && button.size.height >= 48)
            check(message.fetchSemanticsNode().boundsInWindow.top >= daily.fetchSemanticsNode().boundsInWindow.bottom)
            check(button.boundsInWindow.bottom <= time.fetchSemanticsNode().boundsInWindow.top)
        }
        permission(NotificationPermission.DENIED)
        checkPermission("Allow notifications")
        shot("daily-refused")
        tap("Allow notifications")
        check(phone.asked == 1)
        permission(NotificationPermission.BLOCKED)
        text("Allow notifications").assertDoesNotExist()
        checkPermission("Open Android settings")
        shot("daily-blocked")
        tap("Open Android settings")
        check(phone.opened)
        tap("Daily notification")
        waitFor { !notificationSettingsIn(phone.settings.kept).on }
        text("Open Android settings").assertDoesNotExist()

        compose.onNode(hasText("Do next") and hasAnyAncestor(hasTestTag("dock"))).performClick()
        val next = app.reads.held(Queries.doNext).data!!
        val slipped = next.candidates.slipped.first()
        val limit = next.slipsBeforeAsking
        fun again() = run {
            check(app.run("resolveSlip", buildJsonObject {
                put("nodeId", slipped.id)
                putJsonObject("decision") { put("kind", "someday") }
            }, quiet = true) is Outcome.Applied)
            check(app.run("setWindow", buildJsonObject {
                put("nodeId", slipped.id)
                putJsonObject("window") { put("kind", "day"); put("date", "2026-12-23") }
            }, quiet = true) is Outcome.Applied)
        }
        repeat(limit - 2) { again() }
        waitFor { app.reads.held(Queries.doNext).data?.candidates?.slipped?.firstOrNull()?.slipCount == limit - 2 }
        compose.onNode(hasScrollToIndexAction()).performScrollToNode(hasText("New window"))
        compose.onNodeWithText("Still worth doing?", substring = true).assertDoesNotExist()
        again()
        waitFor { (app.doNext.value as? View.Ready)?.data?.slips?.get(slipped.id) == limit }
        compose.onNode(hasScrollToIndexAction()).performScrollToNode(hasText("Archive"))
        text("Slipped $limit times. Still worth doing?").assertIsDisplayed()
        text("Split into steps…").assertDoesNotExist()
        shot("slipped")
    }

    private fun dateDetails(app: Atlas, waitFor: (() -> Boolean) -> Unit, shot: (String) -> Unit) {
        val sheet = hasAnyAncestor(hasTestTag("sheet"))
        fun field(text: String) = compose.onNode(hasText(text) and sheet)
        fun shown(text: String) = compose.onAllNodes(hasText(text) and sheet).fetchSemanticsNodes().isNotEmpty()
        fun open(type: String, name: String, key: String, value: String) {
            val made = app.scope.async {
                val topic = app.reads.answerOf(ReviewReads.ofType("date")).single { it.title == "Charity ride" }.topicId!!
                check(app.run("createItem", buildJsonObject {
                    put("topicId", topic)
                    put("itemType", type)
                    put("title", name)
                    if (type == "person") put("privacy", "none")
                    putJsonObject("fields") { put(key, value) }
                }, quiet = true) is Outcome.Applied)
                val node = app.reads.answerOf(ReviewReads.ofType(type)).single { it.title == name }
                if (type == "routine") {
                    check(node.rhythmStep == RhythmStep("day", 7))
                    check(app.run("addToDoNext", buildJsonObject { put("nodeId", node.id) }, quiet = true) is Outcome.Applied)
                    check(app.run("createList", buildJsonObject {
                        put("title", "Upkeep")
                        putJsonArray("nodeIds") { add(node.id) }
                    }, quiet = true) is Outcome.Applied)
                }
                app.show(Opened.Item(node.id))
            }
            waitFor { made.isCompleted }
            check(!made.isCancelled)
            waitFor { shown(name) }
        }
        fun choose(from: String, day: String) {
            val button = if (from == "mm/dd/yyyy") compose.onNode(hasText(from) and hasAnyAncestor(hasContentDescription("Date")))
                else field(from)
            button.assertIsDisplayed()
            check(button.fetchSemanticsNode().size.height >= 48)
            button.performSemanticsAction(androidx.compose.ui.semantics.SemanticsActions.OnClick)
            compose.onNodeWithContentDescription("2026-12-$day").performClick()
            waitFor { shown("12/$day/2026") }
        }

        // Logging removes the Do next entry. By type keeps its row and receives the new due date.
        var routineRow: Row? = null
        val byType = app.scope.launch {
            app.reads.watch(ReviewReads.ofType("routine")).collect { read ->
                val node = read.data?.singleOrNull { it.title == "Check tire pressure" }
                if (node != null) routineRow = (app.rows.value as View.Ready).data.row(node)
            }
        }
        open("routine", "Check tire pressure", "rhythm", "weekly")
        for (name in listOf("Daily", "Weekly", "Every two weeks", "Monthly", "Every six months", "Yearly")) {
            check(field(name).assertIsDisplayed().fetchSemanticsNode().size.let { it.width >= 48 && it.height >= 48 })
        }
        shot("rhythms")
        field("Deadline").assertDoesNotExist()
        field("No date set").assertIsDisplayed()
        field("Never done").assertIsDisplayed()
        check(shown("Do next, Upkeep") || shown("Upkeep, Do next"))
        shot("routine-unset")
        compose.onNode(hasText("mm/dd/yyyy") and hasAnyAncestor(hasContentDescription("Last done"))).performClick()
        compose.onNodeWithContentDescription("Next month").assertIsNotEnabled()
        compose.onNodeWithContentDescription("2026-12-25").assertIsNotEnabled()
        compose.onNodeWithContentDescription("2026-12-24").assertIsEnabled()
        compose.onNodeWithText("2026").performClick()
        compose.onNodeWithText("2027").assertDoesNotExist()
        compose.onAllNodesWithText("2026").onLast().performClick()
        compose.onAllNodesWithContentDescription("Close").onLast().performClick()
        fun positions() = listOf("Next due", "When will you get to it?").map { field(it).fetchSemanticsNode().positionInWindow }
        val before = positions()
        choose("No date set", "22")
        field("Overdue").assertIsDisplayed()
        waitFor { routineRow?.overdue == true }
        shot("routine-overdue")
        choose("12/22/2026", "24")
        field("Overdue").assertDoesNotExist()
        field("Done today").performClick()
        waitFor { shown("12/31/2026") && routineRow?.deadline == "Thu, Dec 31" }
        field("12/31/2026").assertIsDisplayed()
        check(before == positions()) { "Routine moved from $before to ${positions()}" }
        field("Upkeep").assertExists()
        shot("routine-set")
        compose.runOnIdle { app.show(null) }
        compose.onNodeWithContentDescription("Navigation").performClick()
        compose.onNodeWithText("By type").performClick()
        waitFor { compose.onAllNodesWithText("routine 2").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithText("routine 2").performSemanticsAction(androidx.compose.ui.semantics.SemanticsActions.OnClick)
        compose.onNodeWithText("Weekly · Last done Thu, Dec 24").assertIsDisplayed()
        compose.onNodeWithText("Next due Thu, Dec 31").assertIsDisplayed()
        compose.onNodeWithText("No date set").assertIsDisplayed()
        for (summary in listOf("No rhythm set", "Weekly")) {
            val line = compose.onNodeWithText("$summary · Last done Thu, Dec 24", useUnmergedTree = true)
            check(line.fetchSemanticsNode().size.height <= 20) { "$summary wrapped" }
        }
        val unset = compose.onNodeWithText("No date set", useUnmergedTree = true).fetchSemanticsNode()
        val rhythm = compose.onNodeWithText("No rhythm set · Last done Thu, Dec 24", useUnmergedTree = true).fetchSemanticsNode()
        check(unset.positionInWindow.x == rhythm.positionInWindow.x)
        shot("routine-rows")
        compose.onNodeWithText("Check tire pressure").performClick()
        waitFor { shown("12/31/2026") }
        val clear = compose.onNodeWithContentDescription("Clear next due date").assertIsDisplayed()
        check(clear.fetchSemanticsNode().size.let { it.height >= 48 && it.width >= 48 })
        clear.performClick()
        waitFor { shown("No date set") && routineRow?.deadline == null }
        byType.cancel()

        open("date", "First club ride", "date", "2025-03-15")
        val switch = field("Repeats every year")
        check(switch.assertIsOff().fetchSemanticsNode().size.height >= 48)
        field("One-time date").assertExists()
        switch.performSemanticsAction(androidx.compose.ui.semantics.SemanticsActions.OnClick)
        waitFor { shown("Next · Mon, Mar 15, 2027") }
        switch.assertIsOn()
        field("03/15/2025").assertIsDisplayed()
        shot("date-yearly")
        switch.performSemanticsAction(androidx.compose.ui.semantics.SemanticsActions.OnClick)
        waitFor { !shown("Next · Mon, Mar 15, 2027") }
        switch.assertIsOff()

        val clearDate = compose.onNodeWithContentDescription("Clear date")
        clearDate.performClick()
        waitFor { !shown("03/15/2025") }
        val position = switch.assertIsDisplayed().fetchSemanticsNode().positionInWindow
        shot("date-unset")
        switch.performSemanticsAction(androidx.compose.ui.semantics.SemanticsActions.OnClick)
        waitFor { shown("No upcoming date") }
        switch.assertIsOn()
        choose("mm/dd/yyyy", "29")
        waitFor { shown("Next · Tue, Dec 29") }
        check(position == switch.assertIsOn().fetchSemanticsNode().positionInWindow)
        shot("date-picked")
        clearDate.performClick()
        waitFor { !shown("12/29/2026") }
        switch.assertIsOn()

        open("person", "Romy Green", "birthday", "1992-05-08")
        switch.assertDoesNotExist()
        field("Fri, May 8, 1992").assertIsDisplayed()
        field("Sat, May 8, 2027").assertIsDisplayed()
        field("Next").assertExists()
        field("Yearly").assertExists()
        shot("person-birthday")
        compose.runOnIdle { app.show(null) }
        compose.onNode(hasText("Timeline") and hasAnyAncestor(hasTestTag("dock"))).performClick()
        waitFor { compose.onAllNodesWithText("Manage periods").fetchSemanticsNodes().isNotEmpty() }
        compose.onNode(hasScrollToIndexAction()).performScrollToNode(hasText("Romy Green"))
        compose.onNode(hasText("Romy Green") and hasText("Birthday · Yearly") and hasContentDescription("Private"))
            .assertIsDisplayed()
        shot("timeline-birthday")
    }

    @Test fun onlyThePulledForwardMarkAppearsOnDoNext() {
        val marks = json.decodeFromString<List<DoNextMark>>("""
            [{"nodeId":"a","note":"Legacy words"},{"nodeId":"b","note":"pulled forward"}]
        """)
        val context = RowContext(Format("UTC", "2026-12-24"), emptyMap(), marks.associate { it.nodeId to it.pulledForward }, emptySet())
        val rows = marks.map { context.row(Node(it.nodeId, "item", "Task ${it.nodeId}", "g", "Garden")) }
        check(!rows.first().pulledForward && rows.last().pulledForward)
        check("Legacy words" !in json.encodeToString(marks))
        compose.setContent {
            AtlasTheme { androidx.compose.foundation.layout.Column { rows.forEach { TaskRow(it, today = true) } } }
        }
        compose.onNodeWithText("Legacy words", substring = true).assertDoesNotExist()
        compose.onNodeWithText("Pulled forward").assertIsDisplayed()
    }

    @Test @Config(qualifiers = "w390dp-h2400dp-mdpi")
    fun everySectionOfDoNextShowsFiveRowsAndThenTheRest() {
        fun rows(name: String, count: Int = 6) = (1..count).map { Row("$name $it", "$name $it", "Garden", true, false, null, null, null, false, null, false, 0, false, null) }
        var entries by mutableStateOf(rows("Today"))
        compose.setContent {
            AtlasTheme {
                DoNextScreen(View.Ready(DoNextData("Thu, Dec 24", 10, 0, entries, rows("Late"), rows("Slip", 5), rows("Open"), rows("Back"),
                    slipsBeforeAsking = 3, routines = rows("Routine"))), androidx.compose.foundation.lazy.rememberLazyListState(), {}, { _, _ -> },
                    shift = { id, by ->
                        val index = entries.indexOfFirst { it.id == id }
                        entries = entries.toMutableList().apply { add(index + by, removeAt(index)) }
                    })
            }
        }
        val list = compose.onNode(hasScrollToIndexAction())
        fun top(text: String) = compose.onNodeWithText(text).fetchSemanticsNode().positionInWindow.y
        for (name in listOf("Today", "Late", "Open", "Routine", "Back")) {
            list.performScrollToNode(hasText("$name 5"))
            compose.onNodeWithText("$name 6").assertDoesNotExist()
        }
        list.performScrollToNode(hasText("Slip 5"))
        compose.onNodeWithText("Show all 5").assertDoesNotExist()
        list.performScrollToNode(hasText("Routine 1"))
        check(top("Open 5") < top("Routine 1"))
        // The row moved past the fold is still there.
        list.performScrollToIndex(0)
        compose.onNodeWithText("Reorder").performClick()
        compose.onNodeWithContentDescription("Move Today 5 down").performClick()
        check(top("Today 6") < top("Today 5"))
        // Two quick taps on the fourth row take it past the fold before the first is drawn, so its first tap opens the rest.
        compose.onNodeWithText("Show recent").performClick()
        compose.onNodeWithText("Today 5").assertDoesNotExist()
        compose.onNodeWithContentDescription("Move Today 3 down").performClick()
        compose.onNodeWithText("Today 5").assertDoesNotExist()
        compose.onNodeWithContentDescription("Move Today 3 down").performClick()
        compose.onNodeWithText("Today 5").assertExists()
        // Something added past the fold opens it too.
        compose.onNodeWithText("Show recent").performClick()
        compose.onNodeWithText("Today 5").assertDoesNotExist()
        compose.runOnIdle { entries = entries + rows("Added", 1) }
        compose.onNodeWithText("Added 1").assertExists()
    }

    @Test @Config(qualifiers = "w390dp-h860dp-mdpi")
    fun settings() = pictures("390x860", settingsOnly = true)

    private inner class Parity(
        val app: Atlas, val waitFor: (() -> Boolean) -> Unit, val shot: (String) -> Unit,
        val keyboard: (Int) -> Unit, val signal: (String) -> Unit,
    ) {
        fun shows(text: String) = compose.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty()
        fun see(text: String) = waitFor { shows(text) }
        fun tap(text: String) = compose.onAllNodesWithText(text).onLast().performClick()
        fun dock(text: String) = compose.onNode(hasText(text) and hasAnyAncestor(hasTestTag("dock"))).performClick()
        fun icon(description: String) = compose.onNodeWithContentDescription(description).performClick()
        fun menu(text: String) {
            icon("Navigation")
            val entry = compose.onAllNodesWithText(text).onFirst()
            if (text != "Settings") entry.performScrollTo()
            entry.performClick()
        }
        fun list() = compose.onNode(hasScrollToIndexAction() and hasAnyAncestor(hasTestTag("page")))
        fun <T> engine(block: suspend Atlas.() -> T): T {
            val answer = app.scope.async { app.block() }
            waitFor { answer.isCompleted }
            return runBlocking { answer.await() }
        }
        fun tasks() = engine { reads.answerOf(ReviewReads.ofType("task")) }
        fun item(title: String) = tasks().single { it.title == title }
        fun detail(title: String) {
            val item = item(title)
            compose.runOnIdle { app.show(Opened.Item(item.id)) }
            see("Item settings")
        }
        fun garden() {
            dock("Areas")
            see("Browse areas, topics and items.")
            tap("Garden")
            see("Area settings")
        }
        fun savedList(name: String, titles: List<String>) {
            val tasks = tasks().associateBy { it.title }
            check(engine { run("createList", buildJsonObject {
                put("title", name)
                putJsonArray("nodeIds") { titles.forEach { add(tasks.getValue(it).id) } }
            }, quiet = true) } is Outcome.Applied)
            menu("Lists")
            see(name)
            tap(name)
            see("List settings")
        }
    }

    private fun parity(check: Parity.() -> Unit) = pictures("390x860", parity = check)

    @Test @Config(qualifiers = "w390dp-h860dp-mdpi")
    fun findCaptureMatch() = parity {
        val link = "https://example.org/12345"
        compose.runOnIdle { app.capture.type(link); app.capture.begin() }
        see("No matching items found.")
        val field = compose.onNodeWithContentDescription("Find a match")
        field.assertIsNotFocused()
        shot("match-empty")
        val sheet = compose.onNodeWithTag("sheet")
        val top = sheet.fetchSemanticsNode().boundsInWindow.top
        field.performSemanticsAction(androidx.compose.ui.semantics.SemanticsActions.RequestFocus)
        keyboard(390)
        val at = field.assertIsFocused().fetchSemanticsNode().boundsInWindow
        check(at.left == 20f && at.right == 370f && at.height >= 48 && at.bottom <= 470) { "$at" }
        shot("match-empty-ime")
        field.performTextReplacement("rear tire")
        waitFor { !app.capture.matches.value.looking && shows("Add to notes") }
        check(sheet.fetchSemanticsNode().boundsInWindow.top == top)
        check(field.assertIsFocused().fetchSemanticsNode().boundsInWindow == at)
        val answer = compose.onNodeWithText("Add to notes")
        val button = answer.assertIsDisplayed().fetchSemanticsNode()
        check(button.boundsInWindow.height == button.size.height.toFloat() && button.boundsInWindow.bottom <= 470)
        shot("match-results-ime")
        val clear = compose.onNodeWithContentDescription("Clear search")
        check(clear.fetchSemanticsNode().boundsInWindow.right <= 360)
        clear.performTouchInput { click() }
        see("No matching items found.")
        check(field.assertIsFocused().fetchSemanticsNode().boundsInWindow == at)
        field.performTextReplacement("rear tire")
        waitFor { !app.capture.matches.value.looking && shows("Add to notes") }
        field.performImeAction()
        keyboard(0)
        check(app.capture.state.value.open)
        shot("match-results")
        answer.performClick()
        waitFor { !app.capture.state.value.open }
        check(item("Replace the rear tire").body?.contains(link) == true)
    }

    @Test @Config(qualifiers = "w390dp-h860dp-mdpi")
    fun findNoCaptureMatch() {
        // Hold one request so the same open sheet can be measured on either side of the reply.
        var release: (() -> Unit)? = null
        pictures("390x860", link = { engine ->
            EngineLink { request ->
                if ("findMatches" in request && "windsurfing" in request) release = { engine.post(request) }
                else engine.post(request)
            }
        }, parity = {
            compose.runOnIdle { app.capture.type("https://example.org/12345"); app.capture.begin() }
            see("No matching items found.")
            val field = compose.onNodeWithContentDescription("Find a match")
            val place = compose.onNodeWithText("Place as new")
            waitFor { app.capture.place.value.topic != null }
            field.performTextReplacement("windsurfing")
            waitFor { release != null && shows("Looking for matches…") }
            place.assertIsNotEnabled()
            shot("match-looking")
            compose.runOnIdle { release!!() }
            see("No matching items found.")
            place.assertIsEnabled()
            shot("match-none")

            field.performSemanticsAction(androidx.compose.ui.semantics.SemanticsActions.RequestFocus)
            keyboard(390)
            val area = compose.onNode(hasText("Garden") and hasAnyAncestor(hasTestTag("sheet")))
            area.performTouchInput { down(center) }
            field.assertIsFocused()
            area.performTouchInput { up() }
            see("New area…")
        })
    }

    @Test @Config(qualifiers = "w390dp-h860dp-mdpi")
    fun putInAreaUsesTheChosenType() = parity {
        val garden = item("Buy a hose splitter").areaId
        check(engine { run("createTopic", buildJsonObject {
            put("areaId", garden)
            put("title", "Herbs")
            put("defaultType", "idea")
        }, quiet = true) } is Outcome.Applied)
        val thought = "Garden"
        compose.runOnIdle {
            app.capture.type(thought)
            app.capture.begin()
            app.capture.choose(PlaceChoice(type = "idea"))
        }
        waitFor { !app.capture.matches.value.looking && shows("Put in this area") }
        compose.onNodeWithText("Put in this area").performScrollTo().performClick()
        waitFor { !app.capture.state.value.open }
        check(app.capture.state.value.draft.isEmpty())
        compose.onNodeWithText("Placed in Garden › Herbs.").assertIsDisplayed()
        shot("put-in-area")
        val placed = engine { reads.answerOf(ReviewReads.ofType("idea")) }.single { it.title == thought }
        check(placed.topicTitle == "Herbs" && placed.areaId == garden)

        val words = "Hanging herbs"
        compose.runOnIdle {
            app.capture.type(words)
            app.capture.begin()
        }
        waitFor { !app.capture.matches.value.looking && shows("Put in this topic") }
        compose.onNodeWithText("Put in this topic").performScrollTo().performClick()
        waitFor { !app.capture.state.value.open }
        val idea = engine { reads.answerOf(ReviewReads.ofType("idea")) }.single { it.title == words }
        check(idea.topicTitle == "Herbs")
        compose.runOnIdle { app.show(Opened.Item(idea.id)) }
        see("Item settings")
        compose.onNode(hasText("idea") and hasAnyAncestor(hasTestTag("sheet"))).assertIsDisplayed()
        shot("put-in-topic-type")
    }

    @Test @Config(qualifiers = "w390dp-h860dp-mdpi")
    fun areaWithOnlyFinishedProjectsLeavesTheTopicBlank() = parity {
        val orchard = engine { finishedOrchard() }
        compose.runOnIdle {
            app.capture.type("Orchard path")
            app.capture.begin()
        }
        waitFor { !app.capture.matches.value.looking && shows("Put in this area") }
        compose.onNodeWithText("Put in this area").performScrollTo().performClick()
        see("Choose a topic below")
        compose.onNodeWithText("Choose a topic").assertIsDisplayed()
        compose.onNodeWithText("Place as new").assertIsNotEnabled()
        check(app.capture.state.value.choice == PlaceChoice(orchard, ""))
        shot("area-finished-only")
    }

    @Test @Config(qualifiers = "w390dp-h860dp-mdpi")
    fun routinesOnDoNext() = parity {
        val topic = item("Buy a hose splitter").topicId!!
        val names = listOf("Water the seedlings", "Turn the compost", "Check the timer", "Clean the tools", "Prune the hedge")
        engine {
            names.forEachIndexed { index, title ->
                check(run("createItem", buildJsonObject {
                    put("title", title)
                    put("topicId", topic)
                    put("itemType", "routine")
                    putJsonObject("fields") { put("rhythm", RHYTHMS.values.elementAt(index)) }
                }, quiet = true) is Outcome.Applied)
            }
            val nodes = reads.answerOf(routineNodes).associateBy { it.title }
            for ((title, day) in listOf(names[1] to 27, names[0] to 24)) {
                check(run("setDeadline", buildJsonObject {
                    put("nodeId", nodes.getValue(title).id)
                    put("deadline", "2026-12-$day")
                }, quiet = true) is Outcome.Applied)
            }
        }
        fun data() = (app.doNext.value as View.Ready).data
        waitFor { data().routines.size == 6 && data().routines.count { it.deadline != null } == 2 }
        check(data().routines.take(2).map { it.title } == names.take(2))
        check(data().slipped.size <= SECTION_LIMIT && data().open.size <= SECTION_LIMIT)
        val heading = 3 + data().slipped.size + data().open.size + (if (data().overdue.isEmpty()) 0 else 1 + data().overdue.size)
        list().performScrollToIndex(heading)
        list().performSemanticsAction(androidx.compose.ui.semantics.SemanticsActions.ScrollBy) { it(0f, -32f) }
        compose.onNodeWithText("Routines").assertIsDisplayed()
        icon("Log today ${names.first()}")
        waitFor { data().routines.first().routine?.doneToday == true }
        compose.onNodeWithText("Daily · Last done Thu, Dec 24").assertIsDisplayed()
        compose.onNodeWithText("Next due Fri, Dec 25").assertIsDisplayed()
        shot("do-next-routines")
        list().performScrollToNode(hasText("Show all 6"))
        shot("routines-folded")
        val last = data().routines.last().title
        compose.onNodeWithText(last).assertDoesNotExist()
        // Undo floats over the end of the page, where scrolling to the toggle leaves it.
        compose.onNodeWithText("Show all 6").scrollAboveTools().performClick()
        list().performScrollToNode(hasText(last))
        val before = compose.onNodeWithText(last).assertIsDisplayed().fetchSemanticsNode().positionInWindow
        shot("routines-before")
        dock("Inbox")
        see("Unsorted")
        dock("Do next")
        check(compose.onNodeWithText(last).assertIsDisplayed().fetchSemanticsNode().positionInWindow == before)
        shot("routines-return")
    }

    @Test @Config(qualifiers = "w390dp-h860dp-mdpi")
    fun openMonthFromTimeline() = parity {
        val wheel = item("True the front wheel")
        check(engine { run("setWindow", buildJsonObject {
            put("nodeId", wheel.id)
            putJsonObject("window") { put("kind", "month"); put("month", "2027-01") }
        }, quiet = true) } is Outcome.Applied)
        val due = item("Sharpen the mower blade")
        check(engine { run("setDeadline", buildJsonObject { put("nodeId", due.id); put("deadline", "2027-01-20") }, quiet = true) } is Outcome.Applied)
        val long = item("Buy a hose splitter")
        check(engine { run("createPeriod", buildJsonObject { put("title", "Late winter"); put("startDate", "2027-01-10"); put("endDate", "2027-03-20") }, quiet = true) } is Outcome.Applied)
        val period = engine { reads.answerOf(Queries.periods) }.single { it.title == "Late winter" }
        check(engine { run("setWindow", buildJsonObject {
            put("nodeId", long.id)
            putJsonObject("window") { put("kind", "period"); put("periodId", period.id) }
        }, quiet = true) } is Outcome.Applied)
        dock("Timeline")
        see("By month")
        val january = hasText("January 2027") and SemanticsMatcher.keyIsDefined(SemanticsProperties.Heading)
        list().performScrollToNode(january)
        shot("timeline-month-link")
        compose.onNode(january).performClick()
        see("Left to do")
        for (title in listOf(wheel.title, due.title, long.title)) compose.onNodeWithText(title).assertIsDisplayed()
        for (title in listOf("Replace the rear tire", "Order compost")) compose.onNodeWithText(title).assertDoesNotExist()
        shot("timeline-month-list")
    }

    @Test @Config(qualifiers = "w390dp-h860dp-mdpi")
    fun earlierMonthsKeepTheVisibleRows() = parity {
        val old = item("Sharpen the mower blade")
        check(engine { run("markDone", buildJsonObject {
            put("nodeId", old.id); put("doneAt", "2026-03-17T12:00:00.000Z")
        }, quiet = true) } is Outcome.Applied)
        val plan = item("True the front wheel")
        check(engine { run("setWindow", buildJsonObject {
            put("nodeId", plan.id); putJsonObject("window") { put("kind", "day"); put("date", "2026-03-12") }
        }, quiet = true) } is Outcome.Applied)
        dock("Timeline")
        see("By month")
        list().performScrollToNode(hasText("Earlier"))
        val format = Format("UTC", "2026-12-24")
        val anchor = compose.onNodeWithText("Finished since October · 2").fetchSemanticsNode().positionInWindow
        for (month in 9 downTo 3) {
            see(format.month("2026-0$month-01"))
            tap("Earlier")
            if (month > 3) see(format.month("2026-0${month - 1}-01"))
            else waitFor { compose.onAllNodesWithText("March 2026").fetchSemanticsNodes().any { SemanticsProperties.Heading in it.config } }
            check(anchor == compose.onNodeWithText("Finished since October · 2").fetchSemanticsNode().positionInWindow)
        }
        list().performScrollToNode(hasText(old.title))
        compose.onNodeWithText("Finished Tue, Mar 17").assertIsDisplayed()
        compose.onNodeWithText(plan.title).assertDoesNotExist()
        shot("timeline-march")
    }

    /** The line takes room only while it says something, and "Offline" has to last two seconds first. */
    @Test @Config(qualifiers = "w390dp-h860dp-mdpi")
    fun offlineTakesRoomOnlyOnceItLasts() = parity {
        val words = "Offline · Saved here"
        fun page() = compose.onNodeWithTag("page").fetchSemanticsNode().boundsInWindow
        fun onEach(name: String, label: String) {
            see(label)
            signal("connected")
            fun position() = compose.onAllNodesWithText(label).onFirst().fetchSemanticsNode().positionInWindow.y
            shot("$name-online")
            val before = position()
            // The page starts right under the bar: a 48 px status bar, then the bar's 66.
            check(page().top == 114f) { "$name starts at ${page().top}" }
            // A connection that comes straight back moves nothing, however often it does.
            repeat(3) {
                signal("offline")
                compose.mainClock.advanceTimeBy(1200)
                compose.onNodeWithText(words).assertDoesNotExist()
                check(position() == before && page().top == 114f)
                signal("connected")
                compose.mainClock.advanceTimeBy(1200)
            }
            signal("offline")
            compose.mainClock.advanceTimeBy(2100)
            compose.waitForIdle()
            val line = compose.onNodeWithText(words).assertIsDisplayed().fetchSemanticsNode().boundsInWindow
            shot("$name-offline")
            // It pushes the page down once by its own height, and covers none of it.
            check(page().top == 134f && line.top >= 114f && line.bottom <= 134f) { "$name $line above ${page()}" }
            check(position() == before + 20f) { "$name moved from $before to ${position()}" }
            signal("connected")
            compose.onNodeWithText(words).assertDoesNotExist()
            check(position() == before && page().top == 114f)
        }
        onEach("next", "Today")
        list().performScrollToIndex(3)
        onEach("next-scrolled", (app.doNext.value as View.Ready).data.let { "Today · ${it.entries.size} of ${it.limit}" })
        dock("Timeline")
        onEach("timeline", "By month")
        dock("Inbox")
        onEach("inbox", "Move to Trash")
        garden()
        onEach("area", "Area settings")
        dock("Areas")
        onEach("areas", "Browse areas, topics and items.")
        menu("Settings")
        onEach("settings", "Preferences")
        dock("Do next")
        icon("Search Atlas")
        compose.onNodeWithContentDescription("Search Atlas").performTextInput("tire")
        onEach("search", "Search · tire")
    }

    @Test @Config(qualifiers = "w390dp-h860dp-mdpi")
    fun byAreaCountsOwnWindowsAndUnscheduledTasks() = parity {
        val count = engine { reads.answerOf(PlanQueries.openTasks) }.count { it.windowKind == null && it.inheritedWindow == null }
        dock("Timeline")
        see("By area")
        tap("By area")
        see("$count ${if (count == 1) "task" else "tasks"} without a window")
        compose.onNode(hasText("Garden") and hasText("3 scheduled · 1 done")).assertIsDisplayed()
        shot("timeline-area")
        tap("Earlier")
        see("September 2026 – July 2027")
        tap("Today")
        see("October 2026 – August 2027")
        tap("Later")
        see("November 2026 – September 2027")
        tap("Today")
        see("October 2026 – August 2027")
        compose.onNode(hasText("Garden") and hasText("3 scheduled · 1 done")).performClick()
        see("Spring planting")
        list().performScrollToIndex(0)
        tap("By month")
        see("Overdue")
    }

    @Test @Config(qualifiers = "w390dp-h860dp-mdpi")
    fun listsNameTheirRule() = parity {
        menu("Lists")
        see("Everything waiting")
        compose.onNode(hasText("Weekend errands") and hasText("By hand", substring = true)).assertIsDisplayed()
        compose.onNode(hasText("Everything waiting") and hasText("State · waiting", substring = true)).assertIsDisplayed()
        tap("Everything waiting")
        see("›  Global · State · waiting")
        see("Fix the squeaky brake")
    }

    @Test @Config(qualifiers = "w390dp-h860dp-mdpi")
    fun tickAProjectByType() = parity {
        menu("By type")
        see("project 1")
        tap("project 1")
        see("Spring planting")
        icon("Finish Spring planting")
        waitFor { compose.onAllNodesWithContentDescription("Reopen Spring planting").fetchSemanticsNodes().isNotEmpty() }
        check(engine { reads.answerOf(ReviewReads.projects) }.single().topic.status == "done")
        shot("project-finished")
    }

    @Test @Config(qualifiers = "w390dp-h860dp-mdpi")
    fun oneItemTopicGetsTheWarning() = parity {
        garden()
        list().performScrollToNode(hasContentDescription("Topic settings for To buy"))
        waitFor {
            val layouts = mutableListOf<androidx.compose.ui.text.TextLayoutResult>()
            compose.onNodeWithText("1 item").performSemanticsAction(androidx.compose.ui.semantics.SemanticsActions.GetTextLayoutResult) { it(layouts) }
            layouts.single().layoutInput.style.color == Night.warn
        }
        val id = item("Buy a hose splitter").id
        check(engine { run("archiveNode", buildJsonObject { put("nodeId", id) }) } is Outcome.Applied)
        waitFor { !shows("1 item") }
    }

    @Test @Config(qualifiers = "w390dp-h860dp-mdpi")
    fun placingOpensTheNewSheetOnlyWhenEnabled() = parity {
        val label = "Open the new item after placing a thought"
        menu("Settings")
        see(label)
        compose.onNodeWithText(label).performScrollTo().assertIsOff().performClick().assertIsOn()
        shot("setting")
        dock("Areas")
        compose.runOnIdle { app.capture.type("Paint the trellis"); app.capture.begin() }
        waitFor { app.capture.place.value.topic != null && !app.capture.matches.value.looking }
        tap("Place as new")
        see("Item settings")
        check(app.opened.value == Opened.Item(item("Paint the trellis").id))
    }

    @Test @Config(qualifiers = "w390dp-h860dp-mdpi")
    fun finishingInAListKeepsTheHandOrder() = parity {
        val titles = listOf("Replace the rear tire", "True the front wheel", "Buy a hose splitter")
        savedList("Saturday jobs", titles)
        icon("Finish True the front wheel")
        see("Finished Thu, Dec 24")
        val tops = titles.map { compose.onNodeWithText(it).fetchSemanticsNode().positionInWindow.y }
        check(tops.zipWithNext().all { (a, b) -> a < b })
        check(item(titles[1]).status == "done")
        shot("list-order")
    }

    @Test @Config(qualifiers = "w390dp-h860dp-mdpi")
    fun slippedWindowUsesTheCalendarAndCountsTheSlip() = parity {
        list().performScrollToNode(hasText("New window"))
        tap("New window")
        see("New period")
        compose.onNode(hasAnyAncestor(hasContentDescription("Deadline")) and hasClickAction()).performClick()
        icon("2026-12-29")
        see("12/29/2026")
        check(item("Buy a hose splitter").let { it.slipped && it.deadline == "2026-12-29" })
        compose.onNode(hasAnyAncestor(hasContentDescription("Or a single date")) and hasClickAction()).performClick()
        icon("2026-12-28")
        waitFor { compose.onAllNodesWithTag("sheet").fetchSemanticsNodes().isEmpty() }
        val updated = item("Buy a hose splitter")
        check(updated.effectiveStart == "2026-12-28" && updated.slipCount == 1)
    }

    @Test @Config(qualifiers = "w390dp-h860dp-mdpi")
    fun slippedRowAndNewWindowNameTheDate() = parity {
        val anchor = item("True the front wheel")
        val task = item("Buy a hose splitter")
        check(engine { run("setDeadline", buildJsonObject {
            put("nodeId", anchor.id); put("deadline", "2026-12-22")
        }, quiet = true) } is Outcome.Applied)
        for (days in listOf(5, 1)) {
            check(engine { run("setWindow", buildJsonObject {
                put("nodeId", task.id)
                putJsonObject("window") { put("kind", "relative"); put("nodeId", anchor.id); put("days", days) }
            }, quiet = true) } is Outcome.Applied)
            val unit = if (days == 1) "day" else "days"
            waitFor { (app.doNext.value as? View.Ready)?.data?.slipped?.singleOrNull()?.window == "$days $unit before ${anchor.title}" }
        }
        val label = "1 day before ${anchor.title}"
        list().performScrollToNode(hasText("New window"))
        see("Slipped · $label")
        shot("relative-row")
        tap("New window")
        see("New period")
        compose.onNode(hasText(label) and hasAnyAncestor(hasTestTag("sheet"))).assertIsSelected()
        shot("relative-window")
    }

    @Test @Config(qualifiers = "w390dp-h860dp-mdpi")
    fun aDeadlineAloneCanBeFinishedAndReopened() = parity {
        val task = item("Sharpen the mower blade")
        check(engine { run("setDeadline", buildJsonObject {
            put("nodeId", task.id); put("deadline", "2026-12-29")
        }, quiet = true) } is Outcome.Applied)
        dock("Timeline")
        see("By month")
        list().performScrollToNode(hasContentDescription("Finish ${task.title}"))
        icon("Finish ${task.title}")
        waitFor { compose.onAllNodesWithContentDescription("Reopen ${task.title}").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithContentDescription("Reopen ${task.title}").assertIsOn().performClick()
        waitFor { compose.onAllNodesWithContentDescription("Finish ${task.title}").fetchSemanticsNodes().isNotEmpty() }
        check(item(task.title).status == "open")
    }

    @Test @Config(qualifiers = "w390dp-h860dp-mdpi")
    fun finishedDetailHasNoSchedule() = parity {
        detail("Order compost")
        see("Do it again")
        compose.onNodeWithText("When will you get to it?").assertDoesNotExist()
        compose.onNodeWithText("New period").assertDoesNotExist()
    }

    @Test @Config(qualifiers = "w390dp-h860dp-mdpi")
    fun restoredDraftNeedsAChoice() = parity {
        val task = item("Replace the rear tire")
        val key = FormKey.edit(task.id)
        compose.runOnIdle {
            app.forms.keep(key, mapOf(NAME to task.title)) {
                it.copy(values = mapOf(NAME to "Fit a puncture-resistant tire", NOTES to "Check the rim"))
            }
        }
        check(engine { run("renameNode", buildJsonObject {
            put("nodeId", task.id); put("title", "Replace both tires")
        }, quiet = true) } is Outcome.Applied)
        detail("Replace both tires")
        tap("Item settings")
        tap("Edit details")
        see("This was changed since you started typing.")
        compose.onNodeWithText("Save changes").assertIsNotEnabled()
        compose.onNodeWithText("Discard").assertIsDisplayed()
        shot("draft-changed")
        tap("Use saved")
        compose.onNode(hasContentDescription("Name") and hasSetTextAction()).assertTextEquals("Replace both tires")
        tap("Save changes")
        waitFor { !shows("Save changes") }
        check(item("Replace both tires").body == "Check the rim")
    }

    @Test @Config(qualifiers = "w390dp-h860dp-mdpi")
    fun moveTopicWithItsItems() = parity {
        val source = item("Sharpen the mower blade").areaId
        check(engine { run("editNode", buildJsonObject { put("nodeId", source); put("privacy", "none") }, quiet = true) } is Outcome.Applied)
        garden()
        list().performScrollToNode(hasContentDescription("Topic settings for Tools"))
        icon("Topic settings for Tools")
        list().performScrollToNode(hasText("Move to another area"))
        tap("Move to another area")
        see("Move")
        compose.onNode(hasText("Bike") and hasAnyAncestor(hasTestTag("sheet"))).performClick()
        compose.onNode(hasText("Bike") and hasText("Agents will be able to read this.")).assertIsDisplayed()
        shot("move-topic")
        tap("Move")
        waitFor { compose.onAllNodesWithTag("sheet").fetchSemanticsNodes().isEmpty() }
        check(item("Sharpen the mower blade").let { it.areaTitle == "Bike" && it.effectivePrivacy == "any" })
        list().performScrollToNode(hasContentDescription("Topic settings for Maintenance"))
    }

    @Test @Config(qualifiers = "w390dp-h860dp-mdpi")
    fun reorderAreaCards() = parity {
        dock("Areas")
        see("Browse areas, topics and items.")
        see("Reorder")
        val position = compose.onNodeWithText("New area").fetchSemanticsNode().positionInWindow
        tap("Reorder")
        check(position == compose.onNodeWithText("New area").fetchSemanticsNode().positionInWindow)
        icon("Move Bike up")
        waitFor { compose.onAllNodesWithContentDescription("Move Garden up").fetchSemanticsNodes().isNotEmpty() }
        check(engine { reads.answerOf(Queries.areas) }.first().area.title == "Bike")
        shot("reorder-areas")
        dock("Timeline")
        dock("Areas")
        see("Reorder")
    }

    @Test @Config(qualifiers = "w390dp-h860dp-mdpi")
    fun doItAgainKeepsTheFinishedOccurrence() = parity {
        detail("Order compost")
        tap("Do it again")
        see("When will you get to it?")
        val both = tasks().filter { it.title == "Order compost" }
        check(both.size == 2 && both.count { it.status == "done" } == 1)
        check(app.opened.value == Opened.Item(both.single { it.status == "open" }.id))
    }

    @Test @Config(qualifiers = "w390dp-h860dp-mdpi")
    fun addSelectionUpToTheLimitAndUndoTogether() = parity {
        val titles = listOf("True the front wheel", "Sharpen the mower blade", "Train for the charity ride")
        savedList("Bike and garden", titles)
        tap("Select")
        titles.forEach { tap(it) }
        see("3 selected")
        tap("+ Do next")
        waitFor { compose.onAllNodesWithText("Do next is full.", substring = true).fetchSemanticsNodes().isNotEmpty() }
        see("1 selected")
        val next = engine { reads.answerOf(Queries.doNext) }
        check(next.entries.size == next.limit && next.entries.takeLast(2).map { it.node.title } == titles.take(2))
        tap("Undo")
        waitFor { (app.doNext.value as? View.Ready)?.data?.entries?.size == 3 }
    }

    private fun pictures(size: String, datesOnly: Boolean = false, settingsOnly: Boolean = false,
        link: (EngineLink) -> EngineLink = { it }, parity: (Parity.() -> Unit)? = null) {
        val width = size.substringBefore("x").toInt()
        val height = size.substringAfter("x").toInt()
        val pixels = width == 896
        val phone = width == 390 || pixels
        val status = if (pixels) 150 else if (phone) 48 else 0
        val nav = if (pixels) 56 else if (phone) 24 else 0
        val gesture = if (pixels) 69 else if (phone) 30 else 0
        val gutterPx = if (pixels) 32f else 14f
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        SampleEngine().use { engine ->
            val device = if (settingsOnly) NotificationsTest.Phone() else null
            val app = Atlas(link(engine), MemoryDrafts(), scope, notifications = device?.let(::Notifications))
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
                if (settingsOnly) compose.mainClock.advanceTimeBy(600)
                for (night in listOf(true, false)) {
                    compose.runOnIdle { dark = night }
                    compose.waitForIdle()
                    val pencil = compose.onAllNodesWithContentDescription("Capture a thought").fetchSemanticsNodes().singleOrNull()
                    if (compose.onAllNodesWithTag("sheet").fetchSemanticsNodes().isNotEmpty()) {
                        check(pencil == null) { "$name still shows capture under the sheet" }
                    }
                    if (pencil != null) {
                        check(pencil.boundsInRoot.right == width - gutterPx) { "$name $size pencil ${pencil.boundsInRoot}" }
                    }
                    val bottom = compose.onAllNodesWithTag("dock").fetchSemanticsNodes().singleOrNull()
                    if (bottom != null) {
                        check(bottom.boundsInWindow.bottom == height - nav.toFloat()) { "$name ${bottom.boundsInWindow}" }
                        val viewport = compose.onNodeWithTag("page").fetchSemanticsNode().boundsInRoot
                        // Settings pins its save and cancel buttons below the page while typing.
                        if (ime == 0) check(viewport.bottom == bottom.boundsInRoot.top) { "$name $size left a gap above the dock" }
                        val page = hasAnyAncestor(hasTestTag("page"))
                        val controls = page and (hasClickAction() or hasScrollAction())
                        val undo = compose.onAllNodes(hasText("Undo") and hasAnyAncestor(hasTestTag("bottom-tools")))
                            .fetchSemanticsNodes().singleOrNull()
                        if (undo != null) {
                            check(undo.size.height >= with(compose.density) { 48.dp.roundToPx() } && undo.boundsInRoot.left == gutterPx)
                            if (pencil != null) check(undo.boundsInRoot.center.y == pencil.boundsInRoot.center.y)
                        }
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
                        val heightPx = with(compose.density) { target.roundToPx().toFloat() }
                        check(buttons.all { it.height == heightPx && it.top == buttons.first().top } &&
                            buttons.zipWithNext().all { (a, b) -> a.right < b.left }) { "$name $size action order or wrap: $buttons" }
                    }
                    when {
                        name == "match-looking" || name == "match-none" -> {
                            sheet("match-search", "Choose a home", "Area", "Topic", "Type", "Place as new")
                            fixed("match-search", hasContentDescription("Find a match"))
                        }
                        name == "area-routines" || name == "area-routines-done" -> {
                            fixed("log", hasText("Water the seedlings"))
                            fixed("log", hasText("Spring planting"))
                        }
                        name.startsWith("late-") && name.endsWith("-loaded") -> {
                            val group = name.removeSuffix("-loaded")
                            fixed(group, hasText("Open in tree"))
                            fixed(group, hasText(if (group == "late-area") "New topic" else "Buy a hose splitter"))
                        }
                        name.startsWith("detail-") -> sheet("detail", "Buy a hose splitter", "Item settings", "When will you get to it?")
                        name in listOf("thought-initial", "thought-changed", "thought-clear", "thought-error") ->
                            sheet("thought", "Inbox thought", "Edit wording…")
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
                        name == "put-capture" || name == "put-inbox" -> {
                            sheet(name, "Buy concert tickets", "Choose a home", "Place as new")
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
                        name == "preferences" || name == "preferences-undo" -> {
                            check(pencil == null)
                            fixed("settings-undo", hasText("Theme"))
                            if (name == "preferences-undo") compose.onNodeWithText("Undo").assertIsDisplayed()
                            else compose.onNodeWithText("Undo").assertDoesNotExist()
                        }
                        name.startsWith("next-end-") -> fixed("next-end", hasText("Buy gardening gloves"))
                        name.startsWith("feedback-") -> {
                            for (label in listOf("Capture a thought", "Capture a thought…", "Search Atlas"))
                                fixed("feedback", hasContentDescription(label))
                            fixed("feedback", hasTestTag("dock"))
                            // Only the line about being offline moves the page, by its own height.
                            val page = if (name.startsWith("feedback-offline")) "feedback-offline" else "feedback"
                            fixed(page, hasText("Today"))
                            fixed(page, hasTestTag("page"))
                            fixed(page, hasText("Slipped"))
                            if (name == "feedback-message" || name == "feedback-long") {
                                val message = "Placed in Community choir › Concerts for the coming year."
                                if (name == "feedback-message") compose.onNodeWithText("Undo").assertDoesNotExist()
                                val bounds = compose.onNodeWithText(message).fetchSemanticsNode().boundsInWindow
                                check(positions.getOrPut("message bounds") { bounds } == bounds)
                            }
                            if (page == "feedback-offline") compose.onNodeWithText("Offline · Saved here").assertIsDisplayed()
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
                    val screens = File(System.getProperty("atlas.screens"))
                    val folder = when {
                        parity != null -> screens.resolveSibling("pictures-parity")
                        datesOnly -> screens.resolveSibling("pictures-dates")
                        settingsOnly -> screens.resolveSibling("pictures-settings")
                        else -> screens
                    }.apply { mkdirs() }
                    val file = File(folder, "$name-$size-$theme.png")
                    captureScreenRoboImage(file.path)
                    val sheets = compose.onAllNodesWithTag("sheet").fetchSemanticsNodes()
                    // Roborazzi sometimes paints the parent dialog over its child.
                    // Paint the actual top Compose view last for nested editors.
                    val modal = if (sheets.size > 1) (sheets.last().root as ViewRootForTest).view else null
                    if (phone || ime > 0 || modal != null) compose.runOnIdle {
                        drawSystem(file, status, nav, ime, night || sheets.isNotEmpty(), modal)
                    }
                    // Geometry alone misses an opaque background drawn over a full-height page.
                    // Compare the content to the right of Undo, including the bottom of each sheet.
                    val withoutUndo = when (name) {
                        "feedback-cleared" -> "feedback-plain"
                        "detail-clear" -> "detail-initial"
                        "thought-clear" -> "thought-initial"
                        "preferences-undo" -> "preferences"
                        else -> null
                    }
                    if (withoutUndo != null) {
                        fun besideUndo(image: File) = Bitmap.createBitmap(BitmapFactory.decodeFile(image.path),
                            width / 3, height - nav - 140, width - width / 3, 140)
                        val before = File(folder, "$withoutUndo-$size-$theme.png")
                        check(besideUndo(file).sameAs(besideUndo(before))) { "$name $size $theme changed content beside Undo" }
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
                // Let the reply to the engine's initial state request arrive before
                // simulating a change. Otherwise it can overwrite the new mark.
                waitFor { app.engine.state.value.mark != "unknown" }
                engine.say("""{"kind":"state","mark":"$mark","trouble":${if (trouble == null) "null" else "\"$trouble\""}}""")
                waitFor { app.engine.state.value == EngineState(mark, trouble) }
            }
            try {
                if (pixels) {
                    val samples = examples { true }
                    for (name in listOf("inbox-scrolled", "move", "area-routines", "routine", "put-capture", "change-type", "dates-private",
                        "timeline", "next-folded", "month-folded", "preferences")) {
                        compose.runOnIdle { scene = { key(name) { samples.getValue(name)() } } }
                        bars()
                        if (name == "preferences") {
                            compose.onNodeWithText("UTC").performScrollTo().performClick()
                            bars()
                        }
                        shot(name)
                        if (name == "move" || name == "preferences") {
                            val field = compose.onNodeWithContentDescription("Filter")
                            field.performSemanticsAction(androidx.compose.ui.semantics.SemanticsActions.RequestFocus)
                            keyboard(900)
                            check(field.assertIsDisplayed().fetchSemanticsNode().size.height >= 108)
                            shot("ime-$name")
                            if (name == "preferences") {
                                field.performTextReplacement("new y")
                                compose.onNodeWithText("America/New_York").assertIsDisplayed()
                                shot("zone-filter")
                            }
                            keyboard(0)
                        }
                    }
                    return
                }
                if (parity != null) {
                    compose.runOnIdle { engine.connect(app.engine) }
                    waitFor { app.doNext.value is View.Ready && app.inboxCount.value > 0 }
                    say("connected")
                    Parity(app, ::waitFor, ::shot, { keyboard(it) }) { say(it) }.parity()
                    return
                }
                if (device != null) {
                    compose.runOnIdle { engine.connect(app.engine) }
                    waitFor { app.doNext.value is View.Ready && app.inboxCount.value > 0 }
                    say("connected")
                    settingsScreens(app, engine, device, ::waitFor, ::shot, { keyboard(it) })
                    return
                }
                if (datesOnly) {
                    compose.runOnIdle { engine.connect(app.engine) }
                    waitFor { app.doNext.value is View.Ready }
                    dateDetails(app, ::waitFor, ::shot)
                    return
                }
                shot("loading")
                compose.runOnIdle { engine.connect(app.engine) }
                waitFor { app.doNext.value is View.Ready && app.inboxCount.value > 0 }
                say("offline")
                compose.mainClock.advanceTimeBy(2100)
                compose.onNodeWithText("Offline · Saved here").assertIsDisplayed()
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
                check(compose.onNodeWithTag("page").fetchSemanticsNode().boundsInRoot.bottom ==
                    compose.onNodeWithTag("dock").fetchSemanticsNode().boundsInRoot.top)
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
                compose.onNodeWithContentDescription("Find a match").assertIsNotFocused()
                tap("Same")
                waitFor { !app.capture.state.value.open && app.inboxCount.value == 4 }
                compose.onNodeWithText("Unsorted").assertIsDisplayed()
                compose.mainClock.advanceTimeBy(5000)
                shot("inbox-undo")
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
                waitFor { !app.capture.state.value.open }
                check(app.capture.state.value.draft.isEmpty())
                compose.onNodeWithText("Placed in Garden › Spring planting.").assertIsDisplayed()
                shot("capture-topic-live")
                field.performTextInput("Concert tickets")
                icon("Review thought")
                waitFor { app.capture.place.value.area != null && !app.capture.matches.value.looking }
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
                compose.onNodeWithContentDescription("Find a match").assertDoesNotExist()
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
                waitFor { !app.capture.state.value.open }
                check(app.capture.state.value.draft.isEmpty())
                compose.onNodeWithText("Placed in Community choir › People.").assertIsDisplayed()
                shot("capture-area-live")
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
                val tools = compose.onNodeWithTag("bottom-tools").fetchSemanticsNode().boundsInRoot
                for (label in listOf("Place…", "Move to Trash")) {
                    val button = compose.onAllNodesWithText(label).onLast().assertIsDisplayed().fetchSemanticsNode()
                    check(button.boundsInRoot.height == button.size.height.toFloat() && button.boundsInRoot.bottom < tools.top)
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
                compose.onNodeWithText("UTC").scrollAboveTools().performClick()
                bars()
                val zoneFilter = compose.onNodeWithContentDescription("Filter")
                val zoneSheet = compose.onNodeWithTag("sheet")
                val zoneTop = zoneSheet.fetchSemanticsNode().boundsInWindow.top
                zoneFilter.performSemanticsAction(androidx.compose.ui.semantics.SemanticsActions.RequestFocus)
                keyboard(390)
                val zones = compose.onNode(hasScrollToIndexAction() and hasAnyAncestor(hasTestTag("sheet")))
                val bounds = zones.fetchSemanticsNode().boundsInWindow
                check(bounds.bottom == height - 390 - 6f && bounds.height >= 100)
                zones.performScrollToIndex(25)
                shot("zone-keyboard")
                zoneFilter.performTextReplacement("NeW y")
                compose.onNodeWithText("America/New_York").assertIsDisplayed()
                check(zoneSheet.fetchSemanticsNode().boundsInWindow.top == zoneTop)
                shot("zone-filter")
                zoneFilter.performTextReplacement("new york ")
                compose.onNodeWithText("America/New_York").assertIsDisplayed()
                shot("filter-trailing-space")
                zoneFilter.performTextReplacement("New_Y")
                compose.onNodeWithText("America/New_York").assertIsDisplayed()
                keyboard(0)
                icon("Close")
                tap("Timeline")
                waitFor { compose.onAllNodesWithText("Manage periods").fetchSemanticsNodes().isNotEmpty() }
                shot("timeline-live")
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
                    if (name.startsWith("feedback-offline") || name == "inbox-scrolled") compose.mainClock.advanceTimeBy(2100)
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
                            compose.onNodeWithText("Not carried over").assertIsDisplayed()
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
                        "field-history" -> compose.onNodeWithText("https://example.org/taps", substring = true).performScrollTo().assertIsDisplayed()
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
                        "preferences", "preferences-undo" -> compose.onNodeWithText("UTC").performScrollTo()
                        "busyweek" -> compose.onNode(hasScrollToIndexAction()).performSemanticsAction(
                            androidx.compose.ui.semantics.SemanticsActions.ScrollBy) { it(0f, 63f) }
                        "batches-false", "batches-true" -> compose.onNode(hasScrollToIndexAction()).performScrollToIndex(7)
                        "empty-next" -> compose.onNodeWithText("Open a task in Areas", substring = true).assertIsDisplayed()
                        "selection-list" -> compose.onNodeWithText("2 selected items").assertIsDisplayed()
                        "finish-project" -> compose.onNodeWithText("0 open · 3 done", substring = true).assertIsDisplayed()
                        "capture-picker" -> tap("Garden")
                        "routine-offer" -> compose.onNodeWithText("Make routine").assertIsDisplayed()
                        "third-slip", "third-slip-routine" -> {
                            compose.onNodeWithText("Slipped 3 times. Still worth doing?").assertIsDisplayed()
                            compose.onNodeWithText("Split", substring = true).assertDoesNotExist()
                        }
                        "scrub-privacy" -> {
                            compose.onNodeWithContentDescription("Private").assertIsDisplayed()
                            compose.onNodeWithText("Privacy unknown", substring = true).assertIsDisplayed()
                        }
                        "relative", "relative-empty", "relative-restored", "relative-many" -> {
                            compose.onNodeWithText("Before an item’s date…").performScrollTo().performClick()
                            compose.onNodeWithText(if (name == "relative-restored") "Discard" else "Cancel").assertIsDisplayed()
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
                        "detail-initial", "thought-initial", "detail-clear", "thought-clear",
                        "detail-changed", "thought-changed", "detail-error", "thought-error" -> {
                            val sheet = hasAnyAncestor(hasTestTag("sheet"))
                            val body = compose.onNode(hasScrollAction() and sheet and !hasAnyAncestor(hasScrollAction()) and
                                !hasAnyAncestor(hasTestTag("sheet-tools")))
                            val edge = compose.onNodeWithTag("sheet").fetchSemanticsNode().boundsInWindow.bottom
                            check(body.fetchSemanticsNode().boundsInWindow.bottom == edge)
                            val button = compose.onNode(hasText("Undo") and sheet and !hasAnyAncestor(hasScrollAction()))
                            if (name.endsWith("-initial")) {
                                button.assertDoesNotExist()
                                continue
                            }
                            val undo = button.assertIsDisplayed().fetchSemanticsNode()
                            check(undo.size.height >= 48 && undo.boundsInWindow.left == gutterPx && undo.boundsInWindow.bottom < edge)
                            if (name == "detail-clear") {
                                val deadline = compose.onNodeWithContentDescription("Deadline").scrollAboveTools("sheet-tools")
                                val control = deadline.assertIsDisplayed().fetchSemanticsNode()
                                check(control.boundsInWindow.height == control.size.height.toFloat())
                                check(control.boundsInWindow.bottom <= undo.boundsInWindow.top)
                                shot("item-undo")
                            }
                        }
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
                        "move" -> {
                            val choices = compose.onNode(hasScrollToIndexAction() and hasAnyAncestor(hasTestTag("sheet")))
                            fun checkList() {
                                val footer = compose.onNodeWithTag("sheet-actions").fetchSemanticsNode().boundsInWindow
                                val list = choices.fetchSemanticsNode().boundsInWindow
                                check(list.height >= 96 && list.bottom == footer.top) { "Move list $list above $footer" }
                            }
                            checkList()
                            form(name, "Filter")
                            keyboard(390)
                            checkList()
                            choices.performScrollToIndex(16)
                            compose.onNodeWithText("Planting bed 14").assertIsDisplayed().performClick()
                            compose.onNodeWithText("Move").assertIsEnabled()
                            keyboard(0)
                        }
                        "merge", "link", "person-choose", "add" -> form(name, "Filter")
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
                    if (name in setOf("feedback-plain", "feedback-cleared", "feedback-long", "timeline", "periods", "period-list", "areas", "tree-items",
                            "area", "lists-many", "list-settings", "types", "search", "changed", "trash", "preferences")) {
                        val page = hasAnyAncestor(hasTestTag("page"))
                        val vertical = SemanticsProperties.VerticalScrollAxisRange
                        val scroll = compose.onAllNodes(page and SemanticsMatcher.keyIsDefined(vertical)).onFirst()
                        if (name == "timeline") scroll.performScrollToNode(hasText("Earlier"))
                        scroll.performSemanticsAction(androidx.compose.ui.semantics.SemanticsActions.ScrollBy) { it(0f, 10000f) }
                        if (name == "timeline") compose.onNodeWithText("Earlier").assertIsDisplayed()
                        val range = scroll.fetchSemanticsNode().config[vertical]
                        check(range.value() == range.maxValue()) { "$name did not reach its last row" }
                        val top = compose.onAllNodesWithTag("bottom-tools").fetchSemanticsNodes().singleOrNull()?.boundsInRoot?.top
                            ?: compose.onNodeWithTag("dock").fetchSemanticsNode().boundsInRoot.top
                        if (name == "feedback-plain" || name == "feedback-cleared") {
                            compose.onNodeWithText("Buy gardening gloves").assertIsDisplayed()
                            shot(if (name == "feedback-plain") "next-end-plain" else "next-end-undo")
                        }
                        for (node in compose.onAllNodes(page and hasClickAction()).fetchSemanticsNodes()) {
                            check(node.boundsInRoot.isEmpty || node.positionInRoot.y + node.size.height <= top) {
                                "$name $size: control cut off at the end of the page: ${node.boundsInRoot}, ${node.positionInRoot} ${node.size} above $top: ${node.config}"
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
                            for (label in listOf("Put in this area", "Put in this topic")) {
                                check(compose.onNodeWithText(label).assertIsEnabled().fetchSemanticsNode().size.height >= 48)
                            }
                        }
                        "destination-empty" -> compose.onNodeWithText("No topics here · Create a topic below").assertIsDisplayed()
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
                        "next-folded", "month-folded" -> {
                            val list = compose.onNode(hasScrollToIndexAction())
                            val toggle = hasText("Show all 8")
                            list.performScrollToNode(toggle)
                            val fifth = compose.onAllNodesWithText("Repair the cold frame").onFirst()
                            val before = fifth.assertIsDisplayed().fetchSemanticsNode().positionInWindow
                            compose.onAllNodes(toggle).onFirst().performClick()
                            check(fifth.fetchSemanticsNode().positionInWindow == before)
                            shot("$name-expanded")
                            list.performScrollToNode(hasText("Show recent"))
                            compose.onAllNodesWithText("Check the timer").onFirst().assertIsDisplayed()
                            tap("Show recent")
                            list.performScrollToNode(toggle)
                            compose.onAllNodes(toggle).onFirst().assertIsDisplayed()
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
                        "today-folded-order" -> {
                            tap("Reorder")
                            val move = compose.onNodeWithContentDescription("Move Repair the cold frame down")
                            move.performScrollTo().assertIsDisplayed()
                            shot("today-fifth-down")
                            move.performClick()
                            compose.onNodeWithContentDescription("Move Test the soil down").assertIsDisplayed()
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
                            tap("Discard")
                            tap("Before an item’s date…")
                            compose.onNodeWithText("Set window").assertIsNotEnabled()
                        }
                        "address-restored" -> tap("Discard")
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
    val scale = if (status == 150) 365f / 160 else 1f
    canvas.scale(scale, scale)
    val w = bitmap.width / scale
    val h = bitmap.height / scale
    if (status > 0) {
        paint.color = Color.BLACK
        canvas.drawCircle(w / 2, status / (2 * scale), 11f, paint)
        paint.color = if (dark) Color.WHITE else Color.BLACK
        paint.textSize = 14f
        canvas.drawText("10:24", 26f, 32f, paint)
        canvas.drawText("5G   86%", w - 84f, 32f, paint)
    }
    if (ime > 0) {
        val y = h - ime / scale
        paint.color = Color.rgb(15, 26, 31)
        canvas.drawRect(0f, y, w, h, paint)
        paint.color = Color.LTGRAY
        paint.textAlign = Paint.Align.CENTER
        paint.textSize = 14f
        canvas.drawText("Keyboard · ${(ime / scale).toInt()} dp", w / 2, y + 42, paint)
        if (ime >= 260) {
            paint.textSize = 21f
            listOf("1234567890", "qwertyuiop", "asdfghjkl", "zxcvbnm").forEachIndexed { i, row ->
                row.forEachIndexed { j, letter ->
                    canvas.drawText(letter.toString(), w / 2 + (j - (row.length - 1) / 2f) * w / 10, y + (i + 2) * ime / scale / 7, paint)
                }
            }
            paint.color = Color.DKGRAY
            canvas.drawRoundRect(w * .26f, h - ime / scale / 5, w * .74f, h - ime / scale / 10, 22f, 22f, paint)
        }
    }
    if (nav > 0) {
        paint.color = if (dark || ime > 0) Color.WHITE else Color.DKGRAY
        canvas.drawRoundRect(w / 2 - 54, h - 14, w / 2 + 54, h - 10, 2f, 2f, paint)
    }
    file.outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
    bitmap.recycle()
}
