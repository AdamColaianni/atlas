package app.atlas.ui

import androidx.compose.foundation.layout.Column
import androidx.compose.runtime.*
import androidx.compose.ui.MotionDurationScale
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import java.time.LocalDate
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "w390dp-h860dp-mdpi")
class SchedulingTest {
    @OptIn(ExperimentalTestApi::class)
    @get:Rule val compose = createComposeRule(effectContext = object : MotionDurationScale {
        override val scaleFactor = 0f
    })

    @Test fun laterWeekAndMonthReachSchedule() {
        val format = Format("UTC", "2027-03-10")
        var state by mutableStateOf(ScheduleState(windowsFor(format, emptyList()), LocalDate.parse(format.today)))
        compose.setContent {
            AtlasTheme {
                Column {
                    Schedule(state) { change -> state = state.copy(selected = (change as ScheduleChange.Window).choice) }
                }
            }
        }
        compose.onNodeWithText("Later week or month…").performClick()
        repeat(2) { compose.onNodeWithContentDescription("Next year").performClick() }
        compose.onNodeWithText("Sep").performClick()
        compose.onNodeWithText("Week of Sep 3, 2029").performClick()
        compose.runOnIdle { assertEquals(WindowChoice("Week of Sep 3, 2029", "week", "2029-09-03"), state.selected) }
        compose.onNodeWithText("Week of Sep 3, 2029").assertIsSelected().performClick()
        compose.onNodeWithText("All of September 2029").performClick()
        compose.runOnIdle { assertEquals(WindowChoice("September 2029", "month", "2029-09"), state.selected) }
        compose.onNodeWithText("September 2029").assertIsSelected()
    }
}
