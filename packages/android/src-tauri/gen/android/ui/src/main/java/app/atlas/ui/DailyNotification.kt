package app.atlas.ui

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import java.time.LocalTime

@Composable
internal fun DailyNotification(notifications: Notifications) {
    val settings by notifications.settings.collectAsStateWithLifecycle()
    val permission by notifications.permission.collectAsStateWithLifecycle()
    val problem by notifications.problem.collectAsStateWithLifecycle()
    Space(16)
    Panel {
        Column(Modifier.padding(horizontal = 12.dp, vertical = 4.dp)) {
            DailySwitch("Daily notification", settings.on, notifications::turn)
        }
        problem?.let { Problem(it) }
        if (!settings.on) return@Panel
        if (permission != NotificationPermission.GRANTED) {
            Rule()
            Column(Modifier.padding(12.dp)) {
                Words("Android hasn’t allowed Atlas to send notifications.", color = colors.warn)
                Space(10)
                ActionRow {
                    if (permission == NotificationPermission.BLOCKED)
                        Button("Open Android settings", Modifier.heightIn(min = 48.dp), filled = true, click = notifications::openAndroidSettings)
                    else Button("Allow notifications", Modifier.heightIn(min = 48.dp), filled = true, click = notifications::ask)
                }
            }
        }
        Rule()
        Column(Modifier.padding(horizontal = 12.dp, vertical = 8.dp)) {
            NotificationTime(settings.time) { time -> notifications.change { it.at(time) } }
            Space(8)
            Rule()
            Space(6)
            DailySwitch("Deadlines today", settings.deadlines) { on -> notifications.change { it.copy(deadlines = on) } }
            DailySwitch("Dates and birthdays today", settings.dates) { on -> notifications.change { it.copy(dates = on) } }
            DailySwitch("Routines due today", settings.routines) { on -> notifications.change { it.copy(routines = on) } }
            DailySwitch("Windows ending today", settings.windowsEnding) { on -> notifications.change { it.copy(windowsEnding = on) } }
            DailySwitch("Windows starting today", settings.windowsStarting) { on -> notifications.change { it.copy(windowsStarting = on) } }
            DailySwitch("Add overdue and slipped things", settings.late) { on -> notifications.change { it.copy(late = on) } }
            Space(6)
            Rule()
            Space(12)
            Words("Lock screen", 13, colors.mute)
            Space(5)
            Segment(listOf("Counts only", "Titles"), if (settings.titles) 1 else 0, size = 48.dp) { choice ->
                notifications.change { it.copy(titles = choice == 1) }
            }
            Space(6)
            Words("Private things always show as a count.", 13, colors.mute)
            Space(8)
            DailySwitch("Stay silent when nothing is due", settings.silent) { on -> notifications.change { it.copy(silent = on) } }
            Space(8)
            NotificationPreview(settings)
            Space(12)
            Words("Based on this phone’s last sync. Something finished on another device may still be announced. Android may deliver it up to an hour late.", 13, colors.mute)
            Space(6)
        }
    }
}

@Composable
private fun DailySwitch(label: String, on: Boolean, change: (Boolean) -> Unit) {
    SwitchLine(label, on, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp), fill = true, change = change)
}

// A number keyboard need not have a colon. Accept 730, 0730 or 7:30.
private fun timeOf(text: String): LocalTime? {
    if (!text.matches(Regex("[0-9]{1,2}:?[0-9]{2}"))) return null
    val hour = text.dropLast(2).removeSuffix(":").toInt()
    val minute = text.takeLast(2).toInt()
    return if (hour < 24 && minute < 60) LocalTime.of(hour, minute) else null
}

@Composable
private fun NotificationTime(time: LocalTime, set: (LocalTime) -> Unit) {
    var typed by remember { mutableStateOf<String?>(null) }
    val value = typed ?: time.toString()
    val parsed = timeOf(value)
    fun finish() {
        if (typed == null) return
        typed = null
        if (parsed != null && parsed != time) set(parsed)
    }
    Line {
        Column(Modifier.weight(1f)) {
            Words("Time of day")
            Words(if (parsed == null) "Enter a time like 0730." else "24-hour time", 13, if (parsed == null) colors.warn else colors.mute)
        }
        Input("Time of day", value, { next ->
            typed = next
            if (next.length >= 4) timeOf(next)?.let(set)
        }, Modifier.width(100.dp).onFocusChanged { if (!it.hasFocus) finish() },
            showLabel = false, keyboard = KeyboardType.Number, submit = ::finish)
    }
}

private val exampleDay = listOf(
    DueEntry("books", DueKind.DEADLINE, "Return books"),
    DueEntry("ferns", DueKind.ROUTINE, "Water the ferns"),
    DueEntry("birthday", DueKind.DATE, "Birthday", private = true, itemType = "person"),
    DueEntry("seeds", DueKind.WINDOW_END, "Order seeds"),
    DueEntry("gate", DueKind.WINDOW_START, "Paint the gate"),
    DueEntry("light", DueKind.OVERDUE, "Fix the light"),
    DueEntry("pump", DueKind.SLIPPED, "Check the pump"),
)

@Composable
private fun NotificationPreview(settings: NotificationSettings) {
    val example = notificationText(exampleDay, settings)
    Line(Modifier.fillMaxWidth()) {
        Title("Preview", 15, Modifier.weight(1f))
        Words("Sample entries", 13, colors.mute)
    }
    Space(8)
    Column(Modifier.fillMaxWidth().height(202.dp).background(colors.soft, control).padding(12.dp)
        .verticalScroll(rememberScrollState())) {
        if (example == null) Words("No notification today.", color = colors.mute)
        else {
            Words(example.title, weight = 650)
            Space(3)
            Words(example.text)
        }
    }
}
