package app.atlas.ui

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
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
            Space(8)
            NotificationPreview(settings)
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
    DueEntry("books", DueKind.DEADLINE, "Return books", areaTitle = "Home", topicTitle = "Library"),
    DueEntry("ferns", DueKind.ROUTINE, "Water the ferns", areaTitle = "Garden", topicTitle = "Pots"),
    DueEntry("birthday", DueKind.DATE, "Pim", itemType = "person", areaTitle = "Family", topicTitle = "People"),
    DueEntry("seeds", DueKind.WINDOW_END, "Order seeds", areaTitle = "Garden", topicTitle = "To buy"),
    DueEntry("gate", DueKind.WINDOW_START, "Paint the gate", areaTitle = "Home", topicTitle = "Outside"),
    DueEntry("light", DueKind.OVERDUE, "Fix the light", areaTitle = "Home", topicTitle = "Repairs"),
    DueEntry("pump", DueKind.SLIPPED, "Check the pump", areaTitle = "Garden", topicTitle = "Pond"),
)

/** What one notification says. `full`: what it opens out to. */
data class NotificationText(val title: String, val text: String, val full: String = text)

/** `id`: the thing it opens. Null opens Atlas as its icon does. */
data class ThingNotification(val id: String?, val text: NotificationText)

/** What is posted for a day: one for each thing, in this order, and the one Android holds them together with. With no things it stands alone. */
data class DayNotifications(val summary: NotificationText, val things: List<ThingNotification>)

/** Android 10 and 11 keep at most 25 of one app, the group's own with them. Later versions keep 50. */
private const val MOST_THINGS = 24
private const val TITLE_LENGTH = 80

/**
 * What is posted for a day (`DueDays.on`), in its words. Null: nothing is due
 * that is told of, and nothing is posted. `entries` null: nothing is saved for
 * that day, which is never called a day with nothing due.
 */
fun notificationsFor(entries: List<DueEntry>?, settings: NotificationSettings): DayNotifications? {
    if (entries == null) return DayNotifications(NotificationText("Atlas has nothing saved for today", "Open Atlas to see what is due."), emptyList())
    val told = dueToTell(entries, settings).ifEmpty { return null }
    val late = told.count { it.kind.late }
    val today = told.size - late
    val title = when {
        late == 0 -> "Today: ${thingsIn(today)}"
        today == 0 -> "From before today: ${thingsIn(late)}"
        else -> "Today: ${thingsIn(today)} · $late from before"
    }
    val shown = if (told.size > MOST_THINGS) told.take(MOST_THINGS - 1) else told
    val things = shown.map { entry ->
        val whole = entry.title.replace(Regex("\\s+"), " ").trim()
        val name = if (whole.length <= TITLE_LENGTH) whole else whole.take(TITLE_LENGTH - 1).trimEnd() + "…"
        val what = entry.named(1).replaceFirstChar(Char::uppercase)
        val lines = listOf(whole.takeIf { it != name }, what, entry.home)
        ThingNotification(entry.id, NotificationText(name, listOf(what, entry.home).filter { it != "" }.joinToString(" · "), lines.filterNot { it.isNullOrEmpty() }.joinToString("\n")))
    }
    val rest = told.size - shown.size
    val more = if (rest == 0) emptyList() else listOf(ThingNotification(null, NotificationText(if (rest == 1) "1 more thing" else "$rest more things", "Open Atlas to see them.")))
    val counts = told.groupBy { it.kind to it.birthday }.values.joinToString { "${it.size} ${it.first().named(it.size)}" }
    return DayNotifications(NotificationText(title, counts, things.joinToString("\n") { "${it.text.title} · ${it.text.text}" }), things + more)
}

private fun thingsIn(n: Int) = if (n == 1) "1 thing" else "$n things"

@Composable
private fun NotificationPreview(settings: NotificationSettings) {
    val example = notificationsFor(exampleDay, settings)
    Line(Modifier.fillMaxWidth()) {
        Title("Preview", 15, Modifier.weight(1f))
        Words("Sample entries", 13, colors.mute)
    }
    Space(8)
    // The group scrolls with Settings. A second viewport would cut a notification in half.
    Column(Modifier.fillMaxWidth().background(colors.soft, RoundedCornerShape(20.dp)).padding(horizontal = 14.dp, vertical = 12.dp)) {
        if (example == null) {
            Words("No notification today.", color = colors.mute)
            return@Column
        }
        Line(Modifier.fillMaxWidth()) {
            Box(Modifier.size(26.dp).background(colors.acc, CircleShape), contentAlignment = Alignment.Center) {
                Glyph(Mark.Atlas, colors.on, 18)
            }
            Words("Atlas", 14, weight = 600)
            Words("· ${settings.time}", 13, colors.mute, modifier = Modifier.weight(1f))
            Line(Modifier.background(colors.panel, CircleShape).padding(horizontal = 9.dp, vertical = 4.dp), gap = 4) {
                Words(example.things.size.toString(), 13, weight = 600)
                Glyph(Mark.Up, size = 16)
            }
        }
        Space(4)
        example.things.forEachIndexed { index, (_, said) ->
            if (index > 0) Rule()
            Line(Modifier.fillMaxWidth().padding(vertical = 9.dp)) {
                Column(Modifier.weight(1f)) {
                    Words(said.title, 15, weight = 600)
                    Words(said.text, 13, colors.mute)
                }
                Glyph(Mark.Down, size = 17)
            }
        }
    }
}
