package app.atlas.ui

import java.time.LocalDate
import java.time.YearMonth
import java.util.concurrent.Executors
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Against the real engine: a period is kept as typed and made once, and what is carried together comes back together. */
class TimelineAdapterTest {
    private val main = Executors.newSingleThreadExecutor().asCoroutineDispatcher()

    private class App(engine: SampleEngine, main: kotlinx.coroutines.CoroutineDispatcher) {
        /** The next operation of this name reaches the engine, and its answer is lost. */
        var lose: String? = null
        val scope = CoroutineScope(SupervisorJob() + main)
        val atlas = Atlas({ text ->
            if (lose != null && """"name":"$lose"""" in text) engine.deaf = true
            engine.post(text)
        }, MemoryDrafts(), scope)
        val reported = mutableListOf<String>()
        val planning = Planning(atlas, { _, work -> scope.launch { (work() as? Outcome.Failed)?.let { reported += said(it) } } }, { reported += it }, { _, _, _ -> })

        suspend fun until(what: String, check: suspend () -> Boolean) = try {
            withTimeout(15_000) { while (!check()) delay(10) }
        } catch (_: TimeoutCancellationException) {
            throw AssertionError("Waited too long until $what: ${planning.form?.state} ${planning.carryProblems} $reported")
        }

        suspend fun periods(title: String) = atlas.reads.answerOf(Queries.periods).filter { it.title == title }
        suspend fun slipped() = atlas.reads.answerOf(PlanQueries.slipped).associateBy { it.id }
    }

    private fun with(work: suspend App.(SampleEngine) -> Unit) = runBlocking {
        withContext(main) {
            SampleEngine().use { engine ->
                val app = App(engine, main)
                engine.connect(app.atlas.engine)
                try {
                    app.until("the engine answers") { app.atlas.rows.value is View.Ready }
                    app.work(engine)
                } finally {
                    app.scope.cancel()
                }
            }
        }
    }

    @Test
    fun `timeline privacy comes from each flag including birthdays and defaults to public`() {
        val flags = json.decodeFromString<List<DateFlag>>("""
            [
              {"kind":"date","date":"2026-12-26","nodeId":"a","title":"Romy","itemType":"person","repeats":"yearly","private":true},
              {"kind":"date","date":"2026-12-27","nodeId":"b","title":"Ride","itemType":"date","private":true},
              {"kind":"deadline","date":"2026-12-27","nodeId":"c","title":"Pay dues","private":true},
              {"kind":"date","date":"2026-12-28","nodeId":"d","title":"Concert"}
            ]
        """)
        val lines = flags.map { it.line(Format("UTC", "2026-12-24")) }
        assertEquals(listOf(true, true, true, false), lines.map { it.private })
        assertTrue(lines.first().yearly)
        assertEquals("Birthday · Yearly", yearlyLabel(lines.first().itemType))
    }

    @Test
    fun `past months exclude alerts and share the current month with upcoming work`() = with {
        scope.launch { planning.timeline.collect {} }
        val slip = slipped().values.first()
        val due = atlas.reads.answerOf(PlanQueries.openTasks).first { it.windowKind == null && it.id != slip.id }
        atlas.run("setDeadline", buildJsonObject { put("nodeId", due.id); put("deadline", "2026-12-19") })
        atlas.run("createPeriod", buildJsonObject { put("title", "Market"); put("startDate", "2026-12-01"); put("endDate", "2026-12-08") })
        fun state() = (planning.timeline.value as? View.Ready)?.data?.state
        until("the period and alerts are read") {
            state()?.let { time -> time.overdue.any { it.id == due.id } && (time.months + time.past).any { m -> m.periods.any { it.title == "Market" } } } == true
        }
        val months = state()!!.run { months + past }
        assertEquals(1, months.count { it.name == "December 2026" })
        assertFalse(months.any { month -> month.work.any { it.id == slip.id } || month.flags.any { it.id == due.id } })
    }

    @Test
    fun `a month lists what the timeline shows under it, from no area's tree`() = with { engine ->
        val tasks = atlas.reads.answerOf(PlanQueries.openTasks).associateBy { it.title }
        val due = tasks.getValue("Sharpen the mower blade")
        val long = tasks.getValue("True the front wheel")
        val waiting = tasks.getValue("Fix the squeaky brake")
        val done = tasks.getValue("Start tomato seeds indoors")
        atlas.run("setDeadline", buildJsonObject { put("nodeId", due.id); put("deadline", "2027-06-20") })
        atlas.run("createPeriod", buildJsonObject { put("title", "Summer"); put("startDate", "2027-05-10"); put("endDate", "2027-08-07") })
        val summer = periods("Summer").single().id
        atlas.run("setWindow", buildJsonObject { put("nodeId", long.id); putJsonObject("window") { put("kind", "period"); put("periodId", summer) } })
        // Over, and waiting: it has not slipped, so the month it ended in keeps it.
        atlas.run("setWindow", buildJsonObject { put("nodeId", waiting.id); putJsonObject("window") { put("kind", "month"); put("month", "2026-11") } })
        // Still November 30 in New York.
        atlas.run("setSetting", buildJsonObject { put("key", "timezone"); put("value", "America/New_York") })
        atlas.run("markDone", buildJsonObject { put("nodeId", done.id); put("doneAt", "2026-12-01T03:00:00.000Z") })
        until("the zone is read") { (atlas.rows.value as? View.Ready)?.data?.format?.dayOf("2026-12-01T03:00:00.000Z") == "2026-11-30" }
        val slip = slipped().values.first()

        val before = engine.reads.size
        suspend fun month(name: String): Pair<List<String>, List<String>> {
            val shown = withTimeout(15_000) { planning.month(YearMonth.parse(name)).first { it is View.Ready } } as View.Ready
            val (left, finished) = shown.data.list.groups.take(2).map { group -> group.rows.map { it.title } }
            assertEquals(left.distinct(), left)
            return left to finished
        }
        assertEquals(listOf(waiting.title) to listOf(done.title), month("2026-11"))
        val now = month("2026-12")
        assertTrue(now.first.containsAll(listOf("Spring planting", "Build the raised bed", "Replace the rear tire")))
        assertTrue(listOf(due, long, waiting, done, slip).none { it.title in now.first + now.second })
        assertTrue("Order compost" in now.second)
        assertEquals(listOf(long.title), month("2027-05").first)
        assertEquals(listOf(due.title), month("2027-06").first)
        assertEquals(emptyList<String>(), month("2027-07").first)
        // January 23 is the ride's own date.
        assertTrue("Charity ride" in month("2027-01").first)
        assertTrue(engine.reads.drop(before).any { "getTimeline" in it })
        assertTrue(engine.reads.none { "getAreaTree" in it })

        // The timeline's own sections put the same things there, each once.
        scope.launch { planning.timeline.collect {} }
        until("the timeline is read") { planning.timeline.value is View.Ready }
        val sections = (planning.timeline.value as View.Ready).data.state.run { months + past }
        assertEquals(listOf("2026-11"), sections.filter { month -> month.work.any { it.id == waiting.id } }.map { it.calendar.toString() })
        assertEquals(listOf("2027-05"), sections.filter { month -> month.work.any { it.id == long.id } }.map { it.calendar.toString() })
    }

    @Test
    fun `a period keeps what was typed when it is refused or unanswered, and is made once`() = with { engine ->
        scope.launch { planning.periods.collect {} }
        until("the periods are read") { planning.periods.value is View.Ready }
        planning.go(PlanPage.Periods)
        val start = LocalDate.of(2027, 9, 1)
        val end = LocalDate.of(2027, 11, 30)

        planning.create()
        planning.save("x".repeat(501), start, end)
        until("it is refused") { planning.form?.state?.problem != null }
        assertEquals("x".repeat(501), planning.form!!.state.name)
        assertEquals(start to end, planning.form!!.state.start to planning.form!!.state.end)

        // The answer is lost after the change was made, and the form is closed meanwhile.
        engine.deaf = true
        planning.save("Autumn 2027", start, end)
        delay(500)
        planning.closeForm()
        engine.deaf = false
        engine.say("""{"kind":"ready"}""")
        until("it is not known") { planning.form?.state?.problem != null }
        assertEquals(MAY_HAVE_APPLIED, planning.form!!.state.problem)
        assertEquals("Autumn 2027", planning.form!!.state.name)
        planning.save("Autumn 2027", start, end)
        until("it is made") { planning.form == null }
        assertEquals(1, periods("Autumn 2027").size)

        // An edit sends only what was changed.
        until("it is listed") { (planning.periods.value as View.Ready).data.periods.values.any { it.title == "Autumn 2027" } }
        planning.edit(periods("Autumn 2027").single().id)
        planning.save("Fall 2027", start, end)
        until("it is renamed") { planning.form == null }
        assertEquals(end.toString(), periods("Fall 2027").single().endDate)
        assertTrue("startDate" !in engine.runs.last())

        val id = periods("Fall 2027").single().id
        planning.edit(id)
        planning.archive()
        until("it is archived") { (planning.periods.value as View.Ready).data.periods[id]?.archivedAt != null }
        planning.restorePeriod(id)
        until("it is restored") { (planning.periods.value as View.Ready).data.periods.getValue(id).archivedAt == null }
        assertTrue(engine.runs.any { "restorePeriod" in it })
    }

    @Test
    fun `quick presses in today's order each move a thing one place, also after an answer was lost`() = with { engine ->
        fun order() = (atlas.doNext.value as View.Ready).data.entries.map { it.id }
        until("today's entries are read") { atlas.doNext.value is View.Ready }
        val (a, b, c) = order().also { assertEquals(3, it.size) }
        planning.shift(a, 1)
        planning.shift(a, 1)
        planning.shift(c, -1)
        until("each press is made") { order() == listOf(c, b, a) }
        assertEquals(3, engine.runs.count { "reorderListEntry" in it })

        // The first is made and its answer is lost. The second goes by the order as it is then.
        lose = "reorderListEntry"
        planning.shift(c, 1)
        planning.shift(c, 1)
        until("it was asked for") { engine.deaf }
        delay(300)
        lose = null
        engine.deaf = false
        engine.say("""{"kind":"ready"}""")
        until("both are made") { order() == listOf(b, a, c) }
        assertEquals(listOf(MAY_HAVE_APPLIED), reported)
        // At the end already.
        planning.shift(c, 1)
        delay(300)
        assertEquals(listOf(b, a, c), order())
    }

    @Test
    fun `slipped things carried together go once, and one Undo brings them back`() = with { engine ->
        scope.launch { planning.beside.collect {} }
        atlas.run("createPeriod", buildJsonObject { put("title", "Fall 2026"); put("startDate", "2026-09-01"); put("endDate", "2026-11-30") })
        val fall = periods("Fall 2026").single()
        until("the candidates are there") { atlas.doNext.value is View.Ready }
        val ids = (atlas.doNext.value as View.Ready).data.returning.map { it.id }.plus((atlas.doNext.value as View.Ready).data.open.filter { it.kind == "task" }.map { it.id }).distinct().take(2)
        assertEquals(2, ids.size)
        for (id in ids) atlas.run("setWindow", buildJsonObject { put("nodeId", id); putJsonObject("window") { put("kind", "period"); put("periodId", fall.id) } })
        fun group() = (planning.beside.value as? View.Ready)?.data?.groups?.find { it.period.id == fall.id }

        for (kind in listOf("week", "period", "someday")) {
            until("they can be carried") { group()?.ids?.toSet() == ids.toSet() }
            val group = group()!!
            planning.beginCarry()
            planning.carry(group, group.choices.last { it.kind == kind })
            until("they went to a $kind") { planning.moving == null }
            assertEquals(emptyMap<String, String>(), planning.carryProblems)
            assertFalse(planning.carrying)
            assertTrue(ids.none { it in slipped() })
            atlas.undo()
            until("they are back from a $kind") { slipped().keys.containsAll(ids) }
            assertTrue(ids.all { slipped()[it]?.periodId == fall.id })
        }
        assertEquals(emptyList<String>(), reported)
    }
}
