package app.atlas.ui

import java.time.LocalDate
import java.time.LocalTime
import java.time.ZonedDateTime
import java.util.concurrent.FutureTask
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/*
 * The one notification a day: what is due that day. Off until it is turned on.
 *
 * For a screen, all of it is `atlas.notifications` (null where the app was made without it, as in most tests):
 *
 *   notifications.settings      StateFlow<NotificationSettings>: on, the time, what counts, titles, silent
 *   notifications.turn(on)      on or off. On asks for Android's permission when it is missing
 *   notifications.change { it.copy(routines = false) }     any other setting; `it.at(LocalTime.of(7, 30))` for the time
 *   notifications.permission    StateFlow<NotificationPermission>: GRANTED, NOT_ASKED, DENIED (can be asked again),
 *                               BLOCKED (only Android's settings change it). Looked at again when the app comes back
 *   notifications.ask()         Android's question, for a button beside NOT_ASKED or DENIED
 *   notifications.openAndroidSettings()                    for a button beside BLOCKED
 *   notifications.problem       StateFlow<String?>: why the last change of a setting was not kept, fit to show
 *
 *   notificationText(entries, settings)                    what it says: pure, for a preview or a test. Null: it is silent
 *
 * Everything takes effect at once: there is nothing to save or confirm. The functions are for the main thread.
 *
 * How it works. While it is on and the app runs, the engine's answer to `getDueDays` is kept in a file (`due.json`), new
 * after each change. An alarm starts a process of its own, which reads that file and the settings and tells of the day
 * (`Daily.kt` in the app). It starts no engine and no webview, and the app need not be running.
 */

/** Kept on this phone, and not synced. */
@Serializable
data class NotificationSettings(
    val on: Boolean = false,
    val hour: Int = 8,
    val minute: Int = 0,
    val deadlines: Boolean = true,
    /** Date items. */
    val dates: Boolean = true,
    val routines: Boolean = true,
    val windowsEnding: Boolean = false,
    val windowsStarting: Boolean = false,
    /** What is overdue and what has slipped is told as well. */
    val late: Boolean = false,
    /** Titles are in it, on the lock screen too. False: only how many. A private thing is never more than counted. */
    val titles: Boolean = false,
    /** A day with nothing to tell of passes without a word. */
    val silent: Boolean = true,
) {
    val time: LocalTime get() = LocalTime.of(hour, minute)
    fun at(time: LocalTime) = copy(hour = time.hour, minute = time.minute)

    internal fun counts(kind: DueKind) = when (kind) {
        DueKind.DEADLINE -> deadlines
        DueKind.ROUTINE -> routines
        DueKind.DATE -> dates
        DueKind.WINDOW_END -> windowsEnding
        DueKind.WINDOW_START -> windowsStarting
        DueKind.OVERDUE, DueKind.SLIPPED -> late
    }
}

/** In this order when a thing falls on a day in two ways: it is told once. `one`, `more`: how many there are, in the words of the settings; `one` also after a title. */
@Serializable
enum class DueKind(internal val one: String, internal val more: String) {
    @SerialName("deadline") DEADLINE("deadline", "deadlines"),
    @SerialName("routine") ROUTINE("routine due", "routines due"),
    @SerialName("date") DATE("date", "dates"),
    @SerialName("window_end") WINDOW_END("window ending", "windows ending"),
    @SerialName("window_start") WINDOW_START("window starting", "windows starting"),
    @SerialName("overdue") OVERDUE("overdue", "overdue"),
    @SerialName("slipped") SLIPPED("slipped", "slipped"),
    ;

    internal val late get() = this == OVERDUE || this == SLIPPED
}

/** `private`: hidden from agents. `itemType`: a `DATE` of a `person` is a birthday. */
@Serializable
data class DueEntry(val id: String, val kind: DueKind, val title: String, val private: Boolean = false, val status: String? = null, val itemType: String? = null) {
    internal val birthday get() = kind == DueKind.DATE && itemType == "person"
    internal fun named(n: Int) = if (birthday) (if (n == 1) "birthday" else "birthdays") else if (n == 1) kind.one else kind.more
}

@Serializable
data class DueDay(val date: String, val entries: List<DueEntry>)

/** The engine's answer to `getDueDays`. A day from `from` to `to` that is not in `days` has nothing. */
@Serializable
data class DueDays(val timeZone: String, val today: String, val from: String, val to: String, val days: List<DueDay>, val overdue: List<DueEntry>, val slipped: List<DueEntry>)

/** The file. `written`: when, in milliseconds since 1970. */
@Serializable
private data class DueFile(val written: Long, val due: DueDays)

/** What the file says, or null when there is none that can be read. */
fun dueIn(text: String?): DueDays? = text?.let { runCatching { json.decodeFromString<DueFile>(it).due }.getOrNull() }

/** The settings in their file. Off when there is none that can be read. */
fun notificationSettingsIn(text: String?): NotificationSettings =
    text?.let { runCatching { json.decodeFromString<NotificationSettings>(it).also { read -> read.time } }.getOrNull() } ?: NotificationSettings()

/**
 * What there is to tell of on a day, the phone's own. Null when nothing is
 * saved for that day. What was due, or was to be done by a day that has
 * passed since the file was written, is overdue or has slipped by now.
 */
fun DueDays.on(day: LocalDate): List<DueEntry>? {
    // Dates as text sort as dates.
    val date = day.toString()
    if (date < from || date > to) return null
    val passed = days.filter { it.date < date }.flatMap { it.entries }
    return days.filter { it.date == date }.flatMap { it.entries } +
        overdue + passed.filter { it.kind == DueKind.DEADLINE || it.kind == DueKind.ROUTINE }.map { it.copy(kind = DueKind.OVERDUE) } +
        slipped + passed.filter { it.kind == DueKind.WINDOW_END && it.status == "open" }.map { it.copy(kind = DueKind.SLIPPED) }
}

/** `text` has a line for each title when there are titles in it. */
data class NotificationText(val title: String, val text: String)

private const val TITLES = 7
private const val TITLE_LENGTH = 80

/**
 * What the notification says of a day (`DueDays.on`), or null when it is to
 * be silent. `entries` null: nothing is saved for that day. That is never
 * passed over, and is never called a day with nothing due.
 */
fun notificationText(entries: List<DueEntry>?, settings: NotificationSettings): NotificationText? {
    if (entries == null) return NotificationText("Atlas has nothing saved for today", "Open Atlas to see what is due.")
    val told = entries.filter { settings.counts(it.kind) }.sortedWith(compareBy({ it.kind }, { it.birthday })).distinctBy { it.id }
    if (told.isEmpty()) {
        if (settings.silent) return null
        val counted = DueKind.entries.filter { settings.counts(it) && !it.late }.joinToString { if (it == DueKind.DATE) "dates and birthdays" else it.more }
        // It says what was looked for: something that is not counted may be due.
        return NotificationText("Nothing due today", if (counted == "") "Every kind is switched off in Settings." else "Counted: $counted.")
    }
    val late = told.count { it.kind.late }
    val today = told.size - late
    val title = when {
        late == 0 -> "Today: ${things(today)}"
        today == 0 -> "From before today: ${things(late)}"
        else -> "Today: ${things(today)} · $late from before"
    }
    if (!settings.titles) {
        return NotificationText(title, told.groupBy { it.kind to it.birthday }.values.joinToString { "${it.size} ${it.first().named(it.size)}" })
    }
    val (hidden, named) = told.partition { it.private }
    val lines = named.take(TITLES).map { "${short(it.title)} · ${it.named(1)}" }.toMutableList()
    if (named.size > TITLES) lines += "${named.size - TITLES} more"
    if (hidden.isNotEmpty()) lines += if (hidden.size == 1) "1 private thing" else "${hidden.size} private things"
    return NotificationText(title, lines.joinToString("\n"))
}

private fun things(n: Int) = if (n == 1) "1 thing" else "$n things"

private fun short(title: String): String {
    val line = title.replace(Regex("\\s+"), " ").trim()
    return if (line.length <= TITLE_LENGTH) line else line.take(TITLE_LENGTH - 1).trimEnd() + "…"
}

/** The next time the clock says `time`. One that a change of the clock skips is taken as much later. */
fun nextAlarm(now: ZonedDateTime, time: LocalTime): ZonedDateTime {
    val today = now.toLocalDate().atTime(time).atZone(now.zone)
    return if (today.isAfter(now)) today else now.toLocalDate().plusDays(1).atTime(time).atZone(now.zone)
}

/** The day whose time has come last, which may be yesterday. */
fun lastDay(now: ZonedDateTime, time: LocalTime): LocalDate = if (now.toLocalTime() < time) now.toLocalDate().minusDays(1) else now.toLocalDate()

/**
 * That day, if it is still to be told of. `told`: the last one that was.
 * `passed`: the last one whose time had passed when this time was set, which
 * is not made up for. A day is told of once, also when the clock or the zone
 * goes back over its time, or the time is moved to later that day.
 */
fun owedDay(now: ZonedDateTime, time: LocalTime, told: LocalDate?, passed: LocalDate? = null): LocalDate? {
    val last = lastDay(now, time)
    // One further ahead than any zone is comes from a clock that was wrong.
    val latest = now.toLocalDate().plusDays(1)
    return last.takeUnless { listOfNotNull(told, passed).any { it in last..latest } }
}

/** `NOT_ASKED`: Android's question was not answered yet. `DENIED`: it can be asked again. `BLOCKED`: only Android's settings change it. */
enum class NotificationPermission { GRANTED, NOT_ASKED, DENIED, BLOCKED }

/** The phone's side of it (`Daily.kt` in the app). */
interface NotificationPhone {
    val settings: PrivateStore
    val due: PrivateStore

    /**
     * Sets the next alarm by these settings, or takes away the alarm and the notification when they are off. `anew`: it
     * was turned on or has another time, so a time that has passed today is not made up for. A day that was told of stays
     * told of. Not for the main thread.
     */
    fun arm(settings: NotificationSettings, anew: Boolean)

    /** Takes away the notification that is there. */
    fun takeAway()
    fun permission(): NotificationPermission

    /** Android's question. `answered` also when there was nothing to ask. */
    fun ask(answered: () -> Unit)
    fun openAndroidSettings()
}

private const val NOT_KEPT = "Atlas could not save this on the phone, so it was not changed. Free some space and try again."

/** Later than what a start waits for. */
private const val AFTER_START_MS = 1000L

/** See the top of this file. */
class Notifications(private val phone: NotificationPhone) {
    private val found = FutureTask { notificationSettingsIn(runCatching { phone.settings.read() }.getOrNull()) }

    /** As they are in the file. */
    private var kept = NotificationSettings()
    private val now by lazy {
        // Whoever comes first reads the file. The others wait for it.
        found.run()
        kept = found.get()
        MutableStateFlow(kept)
    }
    private val allowed by lazy { MutableStateFlow(phone.permission()) }
    private val said = MutableStateFlow<String?>(null)

    val settings: StateFlow<NotificationSettings> get() = now
    val permission: StateFlow<NotificationPermission> get() = allowed
    val problem: StateFlow<String?> = said

    fun turn(on: Boolean) {
        change { it.copy(on = on) }
        if (on && permission.value != NotificationPermission.GRANTED) ask()
    }

    fun change(edit: (NotificationSettings) -> NotificationSettings) {
        val next = edit(now.value)
        if (next == now.value) return
        now.value = next
        said.value = null
        scope.launch { keep() }
    }

    fun ask() = phone.ask(::refresh)
    fun openAndroidSettings() = phone.openAndroidSettings()

    /** The permission may have changed in Android's settings. */
    internal fun refresh() {
        if (started) allowed.value = phone.permission()
    }

    // ------------------------------------------------------- with the engine

    private lateinit var scope: CoroutineScope
    private lateinit var reads: ReadStore
    private lateinit var work: CoroutineDispatcher
    private var started = false

    internal fun begin(scope: CoroutineScope, reads: ReadStore, work: CoroutineDispatcher = Dispatchers.IO) {
        this.scope = scope
        this.reads = reads
        this.work = work
    }

    /** The engine has answered what a start waits for. */
    internal fun engineReady() {
        if (started) return
        started = true
        scope.launch {
            delay(AFTER_START_MS)
            withContext(work) { found.run() }
            refresh()
            // Android forgets the alarm when the app is stopped by force. While it is off no title stays on the phone, also
            // when the file could not be removed as it was turned off.
            one.withLock { if (now.value.on) kept.let { withContext(work) { phone.arm(it, anew = false) } } else if (!kept.on) remove() }
            follow()
        }
    }

    /** One thing at a time is done to the files. What is to be written is looked at again once it is this one's turn. */
    private val one = Mutex()

    private suspend fun keep() {
        one.withLock {
            val next = now.value
            val was = kept
            if (next == was) return
            withContext(NonCancellable) {
                // First, so that an end in between leaves no titles behind while it is off.
                if (!next.on) remove()
                val ok = withContext(work) { runCatching { phone.settings.write(json.encodeToString(NotificationSettings.serializer(), next)) }.isSuccess }
                if (!ok) {
                    now.value = was
                    said.value = NOT_KEPT
                    // It is still on, and the file may be gone.
                    settle()
                    return@withContext
                }
                kept = next
                withContext(work) { phone.arm(next, anew = next.on && (!was.on || next.time != was.time)) }
            }
        }
        follow()
    }

    private var following: Job? = null

    /** The answer is asked for again after each change, as long as it is of use. It waits behind the screens' own reads. */
    private fun follow() {
        if (!now.value.on) {
            following?.cancel()
            following = null
        } else if (started && following == null) {
            following = scope.launch { reads.watch(Queries.dueDays).collect { settle() } }
        }
    }

    /** What the file holds, as far as this run of the app knows. */
    private var saved: DueDays? = null
    private var erasing = 0

    /** The engine's own answer, when nothing has changed since and it may be written. */
    private fun answer() = if (!started || erasing > 0 || !now.value.on) null else reads.fresh(Queries.dueDays)

    /** A read was answered. A new answer goes to the file. Until then the last one stays there: it is true but for the last change. */
    internal fun settle() {
        if (answer().let { it == null || it == saved }) return
        scope.launch {
            one.withLock {
                val due = answer()
                if (due == null || due == saved) return@withLock
                val text = json.encodeToString(DueFile.serializer(), DueFile(System.currentTimeMillis(), due))
                saved = null
                if (withContext(NonCancellable + work) { runCatching { phone.due.write(text) }.isSuccess }) saved = due
            }
        }
    }

    /** False when the phone does not remove the file. What was told from it goes with it. */
    private suspend fun remove(): Boolean = withContext(NonCancellable) {
        saved = null
        withContext(work) { runCatching { phone.due.remove() }.isSuccess.also { phone.takeAway() } }
    }

    /** A scrub, or an emptying of the trash. Neither the file nor the notification is there when it is sent. */
    internal suspend fun <T> erasing(change: suspend () -> T): T {
        erasing++
        try {
            if (!one.withLock { remove() }) throw EngineError("file_stays", FILE_STAYS)
            return change()
        } finally {
            erasing--
            settle()
        }
    }

    /** Everything may be new: something was erased, perhaps on another device. */
    internal fun erased() {
        scope.launch { one.withLock { remove() } }
    }
}
