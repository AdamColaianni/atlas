package app.atlas.ui

import java.time.LocalDate
import java.time.LocalTime
import java.time.ZonedDateTime
import java.util.concurrent.Executors
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** What the daily notification says, when, and from what: the file, against the real engine. Words are made up. */
class NotificationsTest {
    private val main = Executors.newSingleThreadExecutor().asCoroutineDispatcher()
    private val today = LocalDate.of(2026, 12, 24)
    private val on = NotificationSettings(on = true)

    private fun entry(kind: DueKind, title: String, private: Boolean = false, id: String = title, status: String? = "open", itemType: String? = null) = DueEntry(id, kind, title, private, status, itemType)
    private fun due(vararg days: DueDay, overdue: List<DueEntry> = emptyList(), slipped: List<DueEntry> = emptyList()) =
        DueDays("UTC", "2026-12-24", "2026-12-23", "2027-01-23", days.toList(), overdue, slipped)

    private val day = listOf(
        entry(DueKind.DEADLINE, "Return the drill"),
        entry(DueKind.DEADLINE, "Renew the permit", private = true),
        entry(DueKind.ROUTINE, "Water the ferns"),
        entry(DueKind.DATE, "Lantern walk"),
        entry(DueKind.WINDOW_END, "Paint the gate"),
        entry(DueKind.WINDOW_END, "Return the drill"),
        entry(DueKind.WINDOW_START, "Prune the pear"),
        entry(DueKind.OVERDUE, "Fix the latch"),
        entry(DueKind.SLIPPED, "Sort the screws"),
    )
    private val every = on.copy(windowsEnding = true, windowsStarting = true, late = true)

    @Test
    fun `it counts what was chosen, each thing once, and names nothing`() {
        assertEquals(NotificationText("Today: 4 things", "2 deadlines, 1 routine due, 1 date"), notificationText(day, on))
        assertEquals(
            NotificationText("Today: 6 things · 2 from before", "2 deadlines, 1 routine due, 1 date, 1 window ending, 1 window starting, 1 overdue, 1 slipped"),
            notificationText(day, every),
        )
        assertEquals(NotificationText("Today: 1 thing", "1 routine due"), notificationText(day, on.copy(deadlines = false, dates = false)))
        // Not a deadline that counts, and still a window that does.
        assertEquals("2 windows ending", notificationText(day, on.copy(deadlines = false, dates = false, routines = false, windowsEnding = true))!!.text)
        assertEquals(NotificationText("From before today: 2 things", "1 overdue, 1 slipped"), notificationText(day.takeLast(2), every))
    }

    @Test
    fun `a birthday is called one, beside the dates, and goes with their switch`() {
        val dates = listOf(
            entry(DueKind.DATE, "Pim", itemType = "person"), entry(DueKind.DATE, "Lantern walk", itemType = "date"),
            entry(DueKind.DATE, "Ines", private = true, itemType = "person"), entry(DueKind.DATE, "Harbour fair", itemType = "date"),
            entry(DueKind.ROUTINE, "Water the ferns", itemType = "routine"), entry(DueKind.ROUTINE, "Oil the vise", itemType = "routine"),
        )
        assertEquals("2 routines due, 2 dates, 2 birthdays", notificationText(dates, on)!!.text)
        assertEquals("1 birthday", notificationText(dates.take(1), on)!!.text)
        assertEquals("Lantern walk · date\nPim · birthday", notificationText(dates.take(2), on.copy(titles = true))!!.text)
        assertEquals("2 routines due", notificationText(dates, on.copy(dates = false))!!.text)
        // A person's deadline is a deadline.
        assertEquals("1 deadline", notificationText(listOf(entry(DueKind.DEADLINE, "Pim", itemType = "person")), on)!!.text)
    }

    @Test
    fun `with titles, a private thing is still only counted`() {
        assertEquals(
            NotificationText("Today: 4 things", "Return the drill · deadline\nWater the ferns · routine due\nLantern walk · date\n1 private thing"),
            notificationText(day, on.copy(titles = true)),
        )
        val many = (1..10).map { entry(DueKind.DEADLINE, "Letter $it") } + entry(DueKind.DATE, "One", private = true) + entry(DueKind.DATE, "Two", private = true)
        val lines = notificationText(many, on.copy(titles = true))!!.text.lines()
        assertEquals(listOf("Letter 7 · deadline", "3 more", "2 private things"), lines.drop(6))
        val long = notificationText(listOf(entry(DueKind.DATE, "long\nwords ".repeat(40))), on.copy(titles = true))!!.text
        assertTrue(long, long.length < 100 && long.endsWith("… · date") && !long.contains('\n'))
    }

    @Test
    fun `a day with nothing is silent, or said to have nothing of what is counted`() {
        val none = due().on(today)
        assertEquals(emptyList<DueEntry>(), none)
        assertNull(notificationText(none, on))
        assertNull(notificationText(day.takeLast(2), on))
        assertEquals(NotificationText("Nothing due today", "Counted: deadlines, routines due, dates and birthdays."), notificationText(none, on.copy(silent = false)))
        assertEquals("Counted: deadlines, routines due, dates and birthdays, windows ending, windows starting.", notificationText(none, every.copy(silent = false))!!.text)
        assertEquals("Every kind is switched off in Settings.", notificationText(day, NotificationSettings(true, deadlines = false, dates = false, routines = false, silent = false))!!.text)
    }

    @Test
    fun `with no file, or one that has run out, it says that nothing is saved, also when it is to be silent`() {
        val nothingSaved = NotificationText("Atlas has nothing saved for today", "Open Atlas to see what is due.")
        for (text in listOf(null, "", "{\"written\":1,\"due\":{\"timeZo")) assertEquals(nothingSaved, notificationText(dueIn(text)?.on(today), on))
        assertNotNull(due().on(LocalDate.of(2027, 1, 23)))
        assertNull(due().on(LocalDate.of(2027, 1, 24)))
        assertNull(due().on(LocalDate.of(2026, 12, 22)))
        assertEquals(nothingSaved, notificationText(due().on(LocalDate.of(2027, 1, 24)), on))
    }

    @Test
    fun `days after it was written, what was due since is overdue, and what was open and has ended slipped`() {
        val file = due(
            DueDay("2026-12-24", listOf(entry(DueKind.DEADLINE, "Return the drill"), entry(DueKind.DATE, "Lantern walk", status = null), entry(DueKind.WINDOW_END, "Paint the gate"), entry(DueKind.WINDOW_END, "Hear from Ines", status = "waiting"))),
            DueDay("2026-12-26", listOf(entry(DueKind.ROUTINE, "Water the ferns"))),
            overdue = listOf(entry(DueKind.OVERDUE, "Fix the latch")),
        )
        val then = file.on(LocalDate.of(2026, 12, 26))!!
        assertEquals(
            listOf(DueKind.ROUTINE to "Water the ferns", DueKind.OVERDUE to "Fix the latch", DueKind.OVERDUE to "Return the drill", DueKind.SLIPPED to "Paint the gate"),
            then.map { it.kind to it.title },
        )
        assertEquals("1 routine due, 2 overdue, 1 slipped", notificationText(then, on.copy(late = true))!!.text)
    }

    @Test
    fun `the next alarm is the next time the phone's clock says so`() {
        val eight = LocalTime.of(8, 0)
        fun next(now: String, time: LocalTime = eight) = nextAlarm(ZonedDateTime.parse(now), time).toString()
        assertEquals("2026-12-24T08:00Z[UTC]", next("2026-12-24T07:59:59Z[UTC]"))
        assertEquals("2026-12-25T08:00Z[UTC]", next("2026-12-24T08:00Z[UTC]"))
        assertEquals("2027-01-01T08:00Z[UTC]", next("2026-12-31T23:30Z[UTC]"))
        // The clock goes forward in the night: 23 hours later. Then back: 25.
        assertEquals("2026-03-29T08:00+02:00[Europe/Berlin]", next("2026-03-28T08:00+01:00[Europe/Berlin]"))
        assertEquals("2026-10-25T08:00+01:00[Europe/Berlin]", next("2026-10-24T08:00+02:00[Europe/Berlin]"))
        // A time that is skipped that night comes as much later, and one that comes twice counts the first time.
        val half = LocalTime.of(2, 30)
        assertEquals("2026-03-29T03:30+02:00[Europe/Berlin]", next("2026-03-28T12:00+01:00[Europe/Berlin]", half))
        assertEquals("2026-10-25T02:30+02:00[Europe/Berlin]", next("2026-10-24T12:00+02:00[Europe/Berlin]", half))
        assertEquals("2026-10-26T02:30+01:00[Europe/Berlin]", next("2026-10-25T02:10+01:00[Europe/Berlin]", half))
        // The same moment, elsewhere.
        assertEquals("2026-12-25T08:00+09:00[Asia/Tokyo]", nextAlarm(ZonedDateTime.parse("2026-12-24T08:30-05:00[America/New_York]").withZoneSameInstant(java.time.ZoneId.of("Asia/Tokyo")), eight).toString())
    }

    @Test
    fun `a day is told of once, whatever the clock and the zone do`() {
        val eight = LocalTime.of(8, 0)
        fun owed(now: String, told: String?) = owedDay(ZonedDateTime.parse(now), eight, told?.let(LocalDate::parse))?.toString()
        assertEquals("2026-12-24", owed("2026-12-24T08:20Z[UTC]", "2026-12-23"))
        assertNull(owed("2026-12-24T08:20Z[UTC]", "2026-12-24"))
        assertNull(owed("2026-12-24T07:20Z[UTC]", "2026-12-23"))
        // Flown west after it, to where the time is still to come, and to where it is yesterday.
        assertNull(owed("2026-12-24T06:00-05:00[America/New_York]", "2026-12-24"))
        assertNull(owed("2026-12-23T22:00-08:00[America/Los_Angeles]", "2026-12-24"))
        // Flown east, over its time.
        assertEquals("2026-12-25", owed("2026-12-25T09:00+09:00[Asia/Tokyo]", "2026-12-24"))
        // Told at eight, and at ten the time is moved to six in the evening. Turned on at ten, it is told of then.
        val evening = LocalTime.of(18, 0)
        val (then, before) = ZonedDateTime.parse("2026-12-24T18:00Z[UTC]") to LocalDate.of(2026, 12, 23)
        assertNull(owedDay(then, evening, told = today, passed = before))
        assertEquals(today, owedDay(then, evening, told = before, passed = before))
        assertNull(owedDay(then, evening, told = null, passed = today))
        // The clock was years ahead for a while.
        assertEquals("2026-12-24", owed("2026-12-24T08:20Z[UTC]", "2031-01-01"))
    }

    // ------------------------------------------------- with the real engine

    internal class Memory(private val removes: () -> Unit = {}) : PrivateStore {
        @Volatile var kept: String? = null
        @Volatile var full = false
        override fun read() = kept
        override fun write(text: String) {
            if (full) throw java.io.IOException("No space left.")
            kept = text
        }
        override fun remove() {
            removes()
            kept = null
        }
    }

    internal class Phone(removes: () -> Unit = {}, var allowed: NotificationPermission = NotificationPermission.GRANTED) : NotificationPhone {
        override val settings = Memory()
        override val due = Memory(removes)
        val armed = java.util.concurrent.CopyOnWriteArrayList<Pair<Boolean, Boolean>>()
        @Volatile var posted = false
        var asked = 0
        override fun arm(settings: NotificationSettings, anew: Boolean) {
            armed += settings.on to anew
        }
        override fun takeAway() {
            posted = false
        }
        override fun permission() = allowed
        override fun ask(answered: () -> Unit) {
            asked++
            allowed = NotificationPermission.DENIED
            answered()
        }
        var opened = false
        override fun openAndroidSettings() { opened = true }
        val days get() = dueIn(due.kept)
    }

    private suspend fun until(what: String, check: () -> Boolean) = try {
        withTimeout(15_000) { while (!check()) delay(10) }
    } catch (_: kotlinx.coroutines.TimeoutCancellationException) {
        throw AssertionError("Waited too long until $what.")
    }

    private suspend fun Atlas.did(name: String, input: kotlinx.serialization.json.JsonObject): String {
        val outcome = run(name, input)
        assertTrue("$name: $outcome", outcome is Outcome.Applied)
        return (outcome as Outcome.Applied).opId
    }

    @Test
    fun `the file has what the engine says is due, and is new after a change`() = runBlocking {
        withContext(main) {
            SampleEngine("--empty").use { engine ->
                val scope = CoroutineScope(SupervisorJob() + main)
                val phone = Phone(allowed = NotificationPermission.NOT_ASKED)
                val atlas = Atlas(engine, MemoryDrafts(), scope, notifications = Notifications(phone))
                engine.connect(atlas.engine)
                val notifications = atlas.notifications!!
                suspend fun node(name: String, input: kotlinx.serialization.json.JsonObject) = atlas.written(atlas.did(name, input), "nodes").first()
                val area = node("createArea", buildJsonObject { put("title", "Workshop"); put("areaKind", "area") })
                val topic = node("createTopic", buildJsonObject { put("areaId", area); put("title", "Shelves") })
                suspend fun item(title: String, type: String = "task", deadline: String? = null, window: String? = null, date: String? = null, private: Boolean = false): String {
                    val id = node("createItem", buildJsonObject {
                        put("topicId", topic); put("title", title); put("itemType", type)
                        if (date != null) putJsonObject("fields") { put("date", date) }
                        if (private) put("privacy", "none")
                    })
                    if (deadline != null) atlas.did("setDeadline", buildJsonObject { put("nodeId", id); put("deadline", deadline) })
                    if (window != null) atlas.did("setWindow", buildJsonObject { put("nodeId", id); putJsonObject("window") { put("kind", "week"); put("start", window) } })
                    return id
                }
                val drill = item("Return the drill", deadline = "2026-12-24", private = true)
                item("Lantern walk", "date", date = "2026-12-24")
                item("Oil the vise", "routine", deadline = "2026-12-24")
                item("Paint the gate", window = "2026-12-18")
                item("Fix the latch", deadline = "2026-12-20")
                atlas.did("markDone", buildJsonObject { put("nodeId", item("Sweep up", deadline = "2026-12-24", window = "2026-12-18")) })

                // Off: nothing is asked for and nothing is kept.
                delay(1500)
                assertNull(phone.due.kept)
                assertTrue(engine.reads.none { "getDueDays" in it })

                notifications.turn(true)
                assertEquals(1, phone.asked)
                assertEquals(NotificationPermission.DENIED, notifications.permission.value)
                until("it is kept") { phone.days != null }
                assertEquals(listOf(true to true), phone.armed)
                assertTrue(notificationSettingsIn(phone.settings.kept).on)
                val entries = phone.days!!.on(today)!!
                assertEquals(
                    listOf(DueKind.DEADLINE to "Return the drill", DueKind.ROUTINE to "Oil the vise", DueKind.DATE to "Lantern walk", DueKind.WINDOW_END to "Paint the gate", DueKind.OVERDUE to "Fix the latch"),
                    entries.map { it.kind to it.title },
                )
                assertEquals(listOf(true, false, false, false, false), entries.map { it.private })
                assertEquals(listOf("task", "routine", "date", "task", "task"), entries.map { it.itemType })
                assertEquals("UTC", phone.days!!.timeZone)

                atlas.did("markDone", buildJsonObject { put("nodeId", drill) })
                // The last one stays until there is a new one.
                assertNotNull(phone.due.kept)
                until("the new one is there") { phone.days!!.on(today)!!.none { it.id == drill } }

                notifications.change { it.copy(titles = true).at(LocalTime.of(7, 30)) }
                until("it is kept") { phone.armed.size == 2 }
                assertEquals(true to true, phone.armed.last())
                notifications.change { it.copy(late = true) }
                until("it is kept") { phone.armed.size == 3 }
                assertEquals(true to false, phone.armed.last())
                phone.settings.full = true
                notifications.change { it.copy(silent = false) }
                until("it is said") { notifications.problem.value != null }
                assertTrue(notifications.settings.value.silent)
                phone.settings.full = false

                phone.posted = true
                notifications.turn(false)
                until("the file is gone") { phone.due.kept == null && !phone.posted }
                assertEquals(false to false, phone.armed.last())
                val asked = engine.reads.count { "getDueDays" in it }
                item("Plane the door", deadline = "2026-12-24")
                delay(1000)
                assertNull(phone.due.kept)
                assertEquals(asked, engine.reads.count { "getDueDays" in it })
                scope.cancel()
            }
        }
    }

    @Test
    fun `turned off, no titles stay on the phone, also when Atlas ended or the file did not go at the time`() = runBlocking {
        withContext(main) {
            SampleEngine("--empty").use { engine ->
                val scope = CoroutineScope(SupervisorJob() + main)
                // It ended right after "off" was kept: the file is still there at the next start.
                var stuck = false
                var offAtRemoval: Boolean? = null
                lateinit var phone: Phone
                phone = Phone({
                    offAtRemoval = !notificationSettingsIn(phone.settings.kept).on
                    if (stuck) throw java.io.IOException("No.")
                })
                phone.settings.kept = "{}"
                phone.due.kept = "left"
                val atlas = Atlas(engine, MemoryDrafts(), scope, notifications = Notifications(phone))
                engine.connect(atlas.engine)
                until("the file is gone") { phone.due.kept == null }
                assertTrue(phone.armed.isEmpty())

                val notifications = atlas.notifications!!
                notifications.turn(true)
                until("it is kept") { phone.due.kept != null }
                // "Off" cannot be kept: it stays on, and has its file.
                phone.settings.full = true
                notifications.turn(false)
                until("it is said") { notifications.problem.value != null }
                assertTrue(notifications.settings.value.on)
                until("it is kept again") { phone.due.kept != null }
                phone.settings.full = false

                // The file goes first. One that does not go does not keep it on.
                stuck = true
                notifications.turn(false)
                until("it is off") { !notificationSettingsIn(phone.settings.kept).on }
                assertEquals(false, offAtRemoval)
                assertNotNull(phone.due.kept)
                scope.cancel()
            }
        }
    }

    @Test
    fun `a scrub and the emptying of the trash are sent only once the file and the notification are gone`() = runBlocking {
        withContext(main) {
            SampleEngine().use { engine ->
                val scope = CoroutineScope(SupervisorJob() + main)
                var slow = false
                val removes = java.util.concurrent.atomic.AtomicInteger()
                val phone = Phone({ if (slow) Thread.sleep(200); removes.incrementAndGet() })
                phone.settings.kept = """{"on":true}"""
                val there = mutableListOf<Boolean>()
                val atlas = Atlas({ text ->
                    if (text.startsWith("""{"kind":"run"""")) there += phone.due.kept != null || phone.posted
                    engine.post(text)
                }, MemoryDrafts(), scope, notifications = Notifications(phone))
                engine.connect(atlas.engine)
                until("it is kept") { phone.due.kept != null }
                // It was on already: the alarm is set again, and the day is not begun anew.
                assertEquals(listOf(true to false), phone.armed)
                slow = true
                val thought = atlas.reads.answerOf(Queries.inbox).first { it.text != ERASED }.id
                for ((name, input) in listOf(
                    "scrubThought" to buildJsonObject { put("thoughtId", thought); putJsonArray("also") {} },
                    "emptyTrash" to buildJsonObject { putJsonArray("nodeIds") {}; putJsonArray("stepIds") {} },
                )) {
                    until("it is kept") { phone.due.kept != null }
                    phone.posted = true
                    atlas.did(name, input)
                    until("it is kept again") { phone.due.kept != null }
                }
                assertEquals(listOf(false, false), there)

                // On another device: gone as soon as it is heard of, and only then.
                phone.posted = true
                val before = removes.get()
                engine.say("""{"kind":"change","opId":null,"wrote":true,"reads":["listInbox"]}""")
                delay(300)
                assertTrue(phone.posted && phone.due.kept != null && removes.get() == before)
                engine.say("""{"kind":"change","opId":null,"wrote":true,"reads":null}""")
                until("it is gone") { removes.get() == before + 1 && !phone.posted }
                until("it is kept again") { phone.due.kept != null }
                scope.cancel()
            }
        }
    }

    @Test
    fun `nothing is erased while the phone does not remove the file`() = runBlocking {
        withContext(main) {
            SampleEngine().use { engine ->
                val scope = CoroutineScope(SupervisorJob() + main)
                val phone = Phone({ throw java.io.IOException("No.") })
                val atlas = Atlas(engine, MemoryDrafts(), scope, notifications = Notifications(phone))
                engine.connect(atlas.engine)
                val outcome = atlas.run("emptyTrash", buildJsonObject { putJsonArray("nodeIds") {}; putJsonArray("stepIds") {} })
                assertEquals("file_stays", (outcome as Outcome.Failed).error.code)
                assertFalse(engine.runs.any { "emptyTrash" in it })
                scope.cancel()
            }
        }
    }
}
