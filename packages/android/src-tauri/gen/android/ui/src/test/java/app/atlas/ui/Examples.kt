package app.atlas.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import java.time.LocalDate
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** States outside the live walkthrough. No preview data ships in the app. */
internal fun examples(loadedSources: (String) -> Boolean) = buildMap<String, @Composable () -> Unit> {
    val emptyFrame = FrameActions({}, {}, {}, {}, {}, {})
    fun screen(name: String, page: Destination, query: String? = null, undo: Boolean = false, body: @Composable () -> Unit) {
        put(name) { Frame(FrameState(page, query = query, inbox = 4, capacity = "2/5", undo = undo), emptyFrame, content = body) }
    }
    val garden = Choice("g", "Garden")
    val planting = Choice("p", "Spring planting")
    val buy = Choice("buy", "To buy")
    val today = LocalDate.of(2026, 12, 24)
    val windows = windowsFor(Format("UTC", today.toString()), listOf(
        Period("spring", "Spring 2027", "2027-01-01", "2027-05-01"),
        Period("summer", "Summer 2027", "2027-05-02", "2027-08-20"),
    ))
    val schedule = ScheduleState(windows, today, day = today.minusDays(5))
    val task = Row("hose", "Buy a hose splitter", "Garden › To buy", true, false, null, null,
        "Sat, Dec 19", true, null, false, 4, false, null)
    val work = listOf("Start tomato seeds indoors", "Build the raised bed", "Order compost").mapIndexed { i, name ->
        task.copy(id = "plant-$i", title = name, home = "Garden › Spring planting", done = i == 2,
            window = if (i == 1) "Week of Dec 22" else "Spring 2027", slipped = false, repeats = 0,
            onNext = i == 1, deadline = if (i == 0) "Tue, Dec 29" else null)
    }
    val bike = task.copy(id = "wheel", title = "Replace the rear tire", home = "Bike › Maintenance", window = null,
        deadline = "Sun, Dec 20", overdue = true, slipped = false, repeats = 0)
    val routine = bike.copy(id = "chain", title = "Oil the chain", kind = "routine", routine = Routine("Weekly", "Mon, Dec 21", false), deadline = null, overdue = false)
    val period = PeriodLine("spring", "Spring 2027", "Jan 1 – May 1, 2027", "3 scheduled · 2 left")
    val periods = PeriodsState(linkedMapOf(
        "Current" to listOf(period.copy(title = "Winter 2026", dates = "Dec 1, 2026 – Dec 31, 2026", id = "winter")),
        "Upcoming" to listOf(period, PeriodLine("summer", "Summer 2027", "May 2 – Aug 20, 2027", "None scheduled")),
        "Past" to listOf(PeriodLine("fall", "Fall 2026", "Sep 1 – Nov 30", "4 finished")),
        "Archived" to listOf(PeriodLine("old", "Summer 2026", "May 1 – Aug 31", "3 finished", true)),
    ))
    val timeline = TimelineState("Thursday, December 24", listOf(bike), listOf(task), listOf(
        Month("December 2026", work.take(2), listOf(FlagLine("tomato", "Tue, Dec 29", "Start tomato seeds indoors", true))),
        Month("January 2027", listOf(work.first()), listOf(FlagLine("ride", "Sat, Jan 23", "Charity ride", false)), listOf(period)),
    ), listOf(work.last().copy(finished = "Tue, Dec 22")), "Finished since October", earlier = "September 2026")
    screen("private-flags", Destination.Timeline) {
        val flags = listOf(FlagLine("tomato", "Tue, Dec 29", "Start tomato seeds indoors", true, true),
            FlagLine("ride", "Wed, Dec 30", "Charity ride", false, true))
        TimelineScreen(timeline.copy(overdue = emptyList(), slipped = emptyList(),
            months = listOf(Month("December 2026", work, flags))), {}, {}, {}, {})
    }
    screen("timeline", Destination.Timeline) { TimelineScreen(timeline, {}, {}, {}, {}) }
    screen("timeline-history", Destination.Timeline) {
        TimelineScreen(timeline.copy(overdue = emptyList(), slipped = emptyList(), months = timeline.months.takeLast(1), historyOpen = true), {}, {}, {}, {})
    }
    screen("periods", Destination.Timeline) { PeriodsScreen(periods, {}, {}, {}, {}, {}) }
    screen("period-edit", Destination.Timeline) {
        PeriodsScreen(periods, {}, {}, {}, {}, {})
        PeriodEditor(PeriodEditorState(today, period.title, today.plusDays(8), today.plusDays(128), 3), {}, {}, { _, _, _ -> })
    }
    for (n in 0..1) screen("period-edit-$n", Destination.Timeline) {
        PeriodsScreen(periods, {}, {}, {}, {}, {})
        PeriodEditor(PeriodEditorState(today, period.title, today.plusDays(8), today.plusDays(128), n), {}, {}, { _, _, _ -> })
    }
    screen("period-new", Destination.Timeline) {
        PeriodsScreen(PeriodsState(emptyMap()), {}, {}, {}, {}, {})
        PeriodEditor(PeriodEditorState(today, forItem = "Build the raised bed"), {}, {}, { _, _, _ -> })
    }
    val carry = CarryState(Choice("fall", "Fall 2026"), 3, windows)
    val data = DoNextData(timeline.today, 5, 0, emptyList(), emptyList(), listOf(task), work.take(2), emptyList(), slipsBeforeAsking = 3)
    val waitingForHome = Place(loading = true)
    val home = Place(listOf(garden), garden, listOf(planting, buy), planting)
    val found = Matches(listOf(MatchRow(work.first(), "Shares words", false)))
    for ((name, matches, place) in listOf(
        Triple("opened", Matches(looking = true), waitingForHome),
        Triple("looking", Matches(looking = true), home),
        Triple("places", found, waitingForHome),
        Triple("found", found, home),
        Triple("none", Matches(), home),
        Triple("picker", Matches(), home),
    )) screen("capture-$name", Destination.Next) {
        DoNextScreen(View.Ready(data), rememberLazyListState(), {}, { _, _ -> })
        CaptureSheet(CaptureState(open = true, draft = "Plant tomatoes"), matches, place,
            CaptureActions({}, {}, {}, {}, { _, _ -> }, {}, {}, createArea = {}))
    }
    val message = "Added to Do next."
    val placed = "Placed in Community choir › Concerts for the coming year."
    for ((name, frame) in mapOf(
        "plain" to FrameState(Destination.Next),
        "undo" to FrameState(Destination.Next, undo = true, notice = message),
        "cleared" to FrameState(Destination.Next, undo = true),
        "refused" to FrameState(Destination.Next, problem = "That item is no longer available."),
        "stopped" to FrameState(Destination.Next, connection = connectionOf("server-behind")),
        "offline" to FrameState(Destination.Next, connection = connectionOf("offline")),
        "offline-undo" to FrameState(Destination.Next, connection = connectionOf("offline"), undo = true),
        "message" to FrameState(Destination.Next, notice = placed),
        "long" to FrameState(Destination.Next, notice = placed, undo = true),
    )) put("feedback-$name") {
        Frame(frame, emptyFrame) {
            val recurring = task.copy(id = "gloves", title = "Buy gardening gloves", window = null, slipped = false)
            DoNextScreen(View.Ready(data.copy(entries = work, returning = listOf(recurring))), rememberLazyListState(), {}, { _, _ -> })
        }
    }
    for (ready in listOf(false, true)) {
        val stage = if (ready) "ready" else "loading"
        screen("closest-$stage", Destination.Inbox) {
            val one = Thought("1", "Get more seeds", "2026-12-23T12:00:00Z")
            val thoughts = listOf(one, one.copy(id = "2", text = "Get supplies"))
            val titles = if (ready) mapOf("1" to "Seeds from the local garden club", "2" to null) else emptyMap()
            val rows = RowContext(Format("UTC", today.toString()), emptyMap(), emptyMap(), emptySet())
            InboxScreen(inboxOf(View.Ready(rows), ReadState(thoughts), ReadState(titles)), rememberLazyListState(), {}, {}, {})
        }
        screen("suggestions-$stage", Destination.Next) {
            DoNextScreen(View.Ready(data), rememberLazyListState(), {}, { _, _ -> },
                carry = if (ready) ({}) else null, offer = if (ready) ({ RoutineOffer("Check the tire pressure", {}) }) else null)
        }
    }
    screen("today-order", Destination.Next) {
        var entries by remember { mutableStateOf(work.take(2) + bike.copy(pulledForward = true)) }
        DoNextScreen(View.Ready(data.copy(today = "Thu, Dec 24", entries = entries, open = emptyList())),
            rememberLazyListState(), {}, { _, _ -> }, shift = { id, by ->
                entries = entries.toMutableList().apply {
                    val index = indexOfFirst { it.id == id }
                    add(index + by, removeAt(index))
                }
            })
    }
    screen("third-slip", Destination.Next) {
        DoNextScreen(View.Ready(data.copy(today = "Thu, Dec 24", slips = mapOf(task.id to 3))), rememberLazyListState(), {}, { _, _ -> })
    }
    screen("third-slip-routine", Destination.Next) {
        val slipped = routine.copy(slipped = true, window = "Tue, Dec 22")
        DoNextScreen(View.Ready(data.copy(today = "Thu, Dec 24", slipped = listOf(slipped), slips = mapOf(routine.id to 3))), rememberLazyListState(), {}, { _, _ -> })
    }
    screen("carry-all", Destination.Next) {
        DoNextScreen(View.Ready(data), rememberLazyListState(), {}, { _, _ -> }, carry = {})
        CarrySheet(carry, {}, {})
    }
    screen("carry-many", Destination.Next) {
        DoNextScreen(View.Ready(data), rememberLazyListState(), {}, { _, _ -> }, carry = {})
        CarrySheet(listOf(carry, CarryState(Choice("summer", "Summer 2026"), 2, windows)), {}) { _, _ -> }
    }
    screen("stale", Destination.Next) {
        DoNextScreen(View.Ready(data, "Atlas couldn’t refresh these items. Showing the last copy."), rememberLazyListState(), {}, { _, _ -> })
    }
    screen("empty-next", Destination.Next) {
        DoNextScreen(View.Ready(data.copy(slipped = emptyList(), open = emptyList())), rememberLazyListState(), {}, { _, _ -> })
    }
    screen("empty-inbox", Destination.Inbox) { InboxScreen(View.Ready(emptyList()), rememberLazyListState(), {}, {}, {}) }
    screen("read-error", Destination.Next) { DoNextScreen(View.Failed("The local copy didn’t answer in time."), rememberLazyListState(), {}, { _, _ -> }) }
    val cards = linkedMapOf("Current" to listOf(
        AreaCard("g", "Garden", "The back yard beds and what grows in them.", 3, 6, 4, 4, 1),
        AreaCard("bike", "Bike", "Repairs and rides.", 3, 7, 2, 4),
        AreaCard("choir", "Community choir", "Rehearsals, concerts and people.", 2, 4, 1, 2, private = true)),
        "Reference" to listOf(AreaCard("recipes", "Recipes", "Things worth cooking again.", 1, 6, 0, 0)))
    put("menu-areas") {
        Frame(FrameState(Destination.Next, inbox = 5, capacity = "2/5", listCount = 6, areaCount = 4), emptyFrame, menuAreas = { AreaMenu(cards) {} }) {
            DoNextScreen(View.Ready(data), rememberLazyListState(), {}, { _, _ -> })
        }
    }
    val tree = TreeState(emptyList(), cards.mapValues { (_, group) -> group.map { TreeEntry(it.id, it.title, it.topics, it.private) } })
    val branches = TreeState(listOf(garden), mapOf("" to listOf(TreeEntry("p", "Spring planting", 3, project = true), TreeEntry("tools", "Tools", 2), TreeEntry("buy", "To buy", 1))))
    val leaves = TreeState(listOf(garden, planting), emptyMap(), work)
    val areaActions = AreaActions({}, {}, {}, {}, {}, {}, { _, _ -> })
    for ((name, level) in mapOf("areas" to null, "tree" to tree, "tree-topics" to branches, "tree-items" to leaves, "reorder-tree" to leaves.copy(reordering = true))) {
        screen(name, Destination.Areas) { AreasScreen(AreasState(cards, level), areaActions) }
    }
    val public = Privacy(true)
    val selection = SelectionActions({}, {}, {})
    val pageActions = AreaPageActions({}, {}, {}, {}, {}, { _, _ -> }, { _, _ -> }, { _, _ -> }, { _, _ -> }, {}, {}, {}, selection, {}, { _, _ -> })
    val project = TopicState("p", "Spring planting", public, work, true, schedule.copy(day = null, selected = windows[6]), "Spring 2027")
    val area = AreaState("g", "Garden", "The back yard beds and what grows in them.", "area", false, public,
        listOf(project, TopicState("buy", "To buy", public, listOf(task))))
    for ((name, state) in mapOf("area" to area, "area-settings" to area.copy(expanded = true),
        "topic-settings" to area.copy(topics = listOf(area.topics.last().copy(expanded = true))),
        "project-settings" to area.copy(topics = listOf(project.copy(expanded = true))),
        "selection" to area.copy(selection = setOf("plant-0", "plant-1")), "reorder" to area.copy(reordering = true))) {
        screen(name, Destination.Areas) { AreaPage(state, pageActions) }
    }
    fun sheet(name: String, body: @Composable () -> Unit) {
        screen(name, Destination.Areas) { AreaPage(area, pageActions); body() }
    }
    val create = CreateState(starters = mapOf("role" to listOf("People", "Schedule", "Admin links", "Money", "Ideas", "To-dos")), name = "Workshop")
    sheet("create-area") { CreateSheet(create, {}, {}) }
    sheet("create-topic") { CreateSheet(CreateState(garden, name = "Seeds"), {}, {}) }
    val history = listOf(HistoryLine("edit", "Changed the window to December 19", "You · Phone · Dec 19, 9:12 am"),
        HistoryLine("batch", "Robin · 2 changes", "Laptop · Dec 18, 8:36 pm", listOf(HistoryChange("Moved to Garden › To buy."), HistoryChange("Added a link to the parts list."))),
        HistoryLine("created", "Created task", "You · Phone · Dec 17, 8:12 am"))
    val detail = DetailActions({}, null, {}, {}, {}, {})
    val itemActions = ItemActions(detail, {}, {}, {}, {}, {}, {}, {})
    val original = Original("o", "Buy a hose splitter", "Dec 17, 8:12 am")
    val pin = EntryLine("errands", "Weekend errands", "Pinned to Garden · By hand · 3 entries")
    val water = routine.copy(title = "Water the seedlings", home = "Garden › Spring planting")
    val areaRoutine = area.copy(pinned = listOf(pin), topics = listOf(project.copy(rows = work + water.copy(deadline = "Tue, Dec 22", overdue = true, onNext = true))))
    val old = area.topics.last().copy(archived = true, title = "Last year")
    val offer = work.last().copy(routineOffer = {})
    val originals = listOf(original.copy(words = "What should I grow this spring?", private = true))
    val past = history.map { it.copy(title = when (it.id) {
        "edit" -> "Edited the original wording"
        "created" -> "Filed a thought"
        else -> it.title
    }) }
    for (topic in listOf(true, false)) {
        val name = if (topic) "topic" else "area"
        screen("late-$name", Destination.Areas) {
            val loaded = loadedSources("late-$name")
            val entries = if (loaded) past else emptyList()
            val one = area.topics.last().copy(expanded = topic, history = entries, loadingSources = !loaded)
            AreaPage(area.copy(expanded = !topic, topics = listOf(one), history = entries, loadingSources = !loaded,
                crowded = loaded), pageActions, rememberLazyListState(1, 125))
        }
    }
    screen("finish-project", Destination.Areas) {
        var asked by remember { mutableStateOf(false) }
        val complete = project.copy(rows = work.map { it.copy(done = true, onNext = false) },
            finishOffer = if (asked) null else ({ asked = true }))
        AreaPage(area.copy(topics = listOf(complete)), pageActions)
    }
    val archived = areaRoutine.copy(topics = areaRoutine.topics + old, visitTopicId = old.id)
    for ((name, state) in mapOf(
        "area-routines" to areaRoutine,
        "area-routines-done" to areaRoutine.copy(topics = listOf(project.copy(rows = listOf(
            water.copy(deadline = "Thu, Dec 31", routine = water.routine!!.copy(doneToday = true, lastDone = "Thu, Dec 24")))))),
        "area-routines-order" to areaRoutine.copy(reordering = true),
        "area-routines-select" to areaRoutine.copy(selection = setOf(water.id)),
        "area-originals" to area.copy(expanded = true, originals = originals, history = past),
        "topic-originals" to area.copy(topics = listOf(area.topics.last().copy(expanded = true, originals = originals, history = past))),
        "area-archive" to area.copy(archived = true),
        "archive-topic" to archived,
        "visit-archived" to archived.copy(openTopicSettings = false),
        "visit-project" to area.copy(visitTopicId = project.id),
        "visit-topic" to area.copy(visitTopicId = project.id, openTopicSettings = false),
        "area-crowded" to area.copy(crowded = true, topics = area.topics + (1..10).map {
            TopicState("bed-$it", "Bed $it", public, emptyList())
        }),
        "row-offer" to area.copy(topics = listOf(project.copy(rows = listOf(offer)))),
    )) screen(name, Destination.Areas) { AreaPage(state, pageActions) }
    fun linked(id: String, title: String, direction: String = "Links to") =
        LinkLine(id, title, "node", direction, Node(id, "item", title, garden.id, garden.title))
    val item = ItemState(task, garden, buy, "Slipped", public, schedule, listOf("Weekend errands"),
        listOf(linked("tools", "Parts list")), listOf(original), history)
    val directions = listOf(linked("hose", "Watering plan", "Linked from"),
        linked("tap", "Outdoor tap", "Linked both ways"), linked("parts", "Parts list"))
    val merged = MergedLine("Two-way tap", "link", "Fri, Dec 18, 8:36 AM",
        listOf("URL" to "https://example.org/taps", "What it’s for" to "Run two hoses at once."),
        "Check the thread size.", "Week of Dec 14", "Fri, Dec 18")
    val keptThought = original.copy(note = "The list this was meant for was deleted.")
    put("inbox-scrolled") {
        val thoughts = listOf(
            "Check the measurements for the shelving before ordering the boards. Leave room for the baskets at the bottom.",
            "Ask at the garden center about the raised bed. How much soil will it take? Does it need a liner?",
            "Bring the spare music stands to rehearsal",
            "Ask Wren about the surprise",
            "hose splitter",
            "Find out if there’s room for the extra planter by the gate",
            "Write the second verse",
        ).mapIndexed { i, title ->
            InboxEntry("m$i", title, "Thu, Dec 24, 3:21 PM", false, i == 3, null, if (i == 4) "Buy a hose splitter" else null)
        }
        Frame(FrameState(Destination.Inbox, connection = connectionOf("offline"), inbox = thoughts.size,
            undo = true, notice = "Placed in Garden › Vegetables."), emptyFrame) {
            InboxScreen(View.Ready(thoughts), rememberLazyListState(1, 155), {}, {}, {}, {})
        }
    }
    screen("inbox-note", Destination.Inbox) {
        val entries = listOf(
            InboxEntry("hose", "Buy a hose splitter", "Thu, Dec 24, 3:21 PM", false, false, keptThought.note,
                "Find a two-way brass splitter for the outdoor tap by the greenhouse"),
            InboxEntry("seeds", "Order seeds", "Thu, Dec 24, 3:24 PM", false, false, null, "Order tomato seeds"),
        )
        InboxScreen(View.Ready(entries), rememberLazyListState(), {}, {}, {}, {})
    }
    screen("waiting-fields", Destination.Areas) {
        val fields = buildJsonObject {
            put("waitingOn", "the last frost")
            put("date", "2027-03-04")
            put("source", "Community garden club")
        }
        val waiting = project.copy(summary = "Waiting · the last frost", waiting = "Waiting · the last frost",
            fields = Format("UTC", today.toString()).keptFields(fields, topic = true))
        AreaPage(area.copy(topics = listOf(waiting)), pageActions)
    }
    screen("topic-log", Destination.Areas) {
        val format = Format("America/New_York", today.toString())
        val sources = json.decodeFromString<NodeSources>("""
            {"thoughts":[],"history":[],"routineLog":[{"doneAt":"2026-12-24T12:00:00Z"},
             {"doneAt":"2026-12-10T12:00:00Z"},{"doneAt":"2026-11-26T12:00:00Z"}]}
        """)
        val topic = TopicState("water", "Water the seedlings", public, emptyList(), expanded = true,
            fields = listOf("Rhythm" to rhythmLabel("every-two-weeks")), routineLog = format.logDays(sources.routineLog))
        AreaPage(area.copy(topics = listOf(topic)), pageActions, rememberLazyListState(2))
    }
    screen("topic-merge", Destination.Areas) {
        val loaded = loadedSources("topic-merge")
        val topic = area.topics.last().copy(expanded = true, merged = if (loaded) listOf(merged) else emptyList(),
            loadingSources = !loaded, history = if (loaded) history else emptyList())
        AreaPage(area.copy(topics = listOf(topic)), pageActions, rememberLazyListState(1, 125))
    }
    sheet("field-history") {
        val edits = listOf(WordingEdit("URL", "https://example.org/hose", "https://example.org/taps"))
        ItemSheet(item.copy(history = listOf(history.first().copy(title = "Edited", edits = edits))), itemActions)
    }
    screen("kept-placement", Destination.Inbox) {
        CaptureSheet(CaptureState(open = true, placing = Placing(original.id, original.words, keptThought.note)), Matches(), home,
            CaptureActions({}, {}, {}, {}, { _, _ -> }, {}, {}))
    }
    screen("kept-area", Destination.Areas) {
        AreaPage(area.copy(fields = listOf("Source" to "Community garden club"), links = directions.take(1),
            topics = listOf(area.topics.last().copy(notes = "Check the shed before ordering.",
                fields = listOf("URL" to "https://example.org/tools"), links = directions.drop(1)))), pageActions)
    }
    sheet("kept-links") { ItemSheet(item.copy(links = directions, originals = listOf(keptThought)), itemActions) }
    sheet("merge-record") { ItemSheet(mergeRecord(), itemActions) }
    sheet("kept-merge") { ItemSheet(item.copy(merged = listOf(merged)), itemActions) }
    val log = (0..364).map { Format("UTC", today.toString()).date(today.minusDays(it.toLong()).toString()) }
    sheet("kept-routine") { ItemSheet(item.copy(row = water, lastDone = today, status = "Open", routineLog = log), itemActions) }
    sheet("kept-log") { ItemSheet(item.copy(row = task.copy(title = "Water the seedlings"), routineLog = log), itemActions) }
    val firstWords = "Look for a brass splitter with individual shutoff valves and a spare set of washers. " +
        "Measure the hose on the side of the house and take a picture of the tap before going to the hardware store."
    sheet("kept-history") {
        ThoughtSheet(ThoughtState(keptThought, public, listOf(history.first().copy(title = "Edited a thought",
            edits = listOf(WordingEdit("Thought", firstWords, original.words))))), detail)
    }
    sheet("kept-batch") {
        val edits = listOf(WordingEdit("Title", "Hose adapter", original.words), WordingEdit("Notes", "Get one with two outlets.", null))
        val batch = history[1].copy(changes = listOf(HistoryChange("Renamed", edits.take(1)), HistoryChange("Edited", edits.drop(1))), expanded = true)
        ItemSheet(item.copy(history = listOf(batch)), itemActions)
    }
    screen("kept-search", Destination.Next, "hose") {
        SearchScreen(SearchState("hose", listOf(
            EntryLine("hose", original.words, "Thought · Inbox", note = keptThought.note),
            EntryLine("tap", "Check the hose fitting", "Original thought · Garden › To buy › Outdoor tap", archived = true))), {})
    }
    screen("kept-period", Destination.Timeline) {
        PeriodsScreen(PeriodsState(mapOf("Archived" to periods.groups.getValue("Archived"))), {}, {}, {}, {}, {})
    }
    for (stage in listOf("initial", "changed", "clear", "error")) {
        val changed = stage != "initial"
        val undo: (() -> Unit)? = if (changed) ({}) else null
        val notice = message.takeIf { stage == "changed" }
        val refused = "That item was changed elsewhere.".takeIf { stage == "error" }
        sheet("detail-$stage") {
            CompositionLocalProvider(LocalSheetNotice provides notice) {
                ItemSheet(item.copy(schedule = schedule.copy(warning = refused)), itemActions.copy(detail = detail.copy(undo = undo)))
            }
        }
        sheet("thought-$stage") {
            CompositionLocalProvider(LocalSheetNotice provides notice) {
                val edits = (1..8).map { i ->
                    HistoryLine("edit-$i", "Edited the original wording", "You · Phone · Dec ${25 - i}, 9:12 am")
                }
                ThoughtSheet(ThoughtState(original, public, edits, historyOpen = true, problem = refused), detail.copy(undo = undo))
            }
        }
    }
    sheet("change-type") {
        var kind by remember { mutableStateOf("idea") }
        ItemSheet(item.copy(row = task.copy(kind = kind, doable = kind == "task", window = null, slipped = false),
            status = if (kind == "task") "Open" else "Kept", settingsOpen = true, schedule = schedule.copy(day = null)),
            itemActions.copy(changeType = { kind = it }))
    }
    sheet("item-notice") {
        CompositionLocalProvider(LocalSheetNotice provides "Added to Do next.") {
            ItemSheet(item.copy(row = task.copy(onNext = true)), itemActions)
        }
    }
    val anchors = listOf(EntryLine("fair", "Garden fair", "Apr 17, 2027 · Garden › Events"),
        EntryLine("show", "Spring show", "Deadline Mar 20, 2027 · Choir › Events", private = true))
    for (name in listOf("relative", "relative-empty", "relative-restored", "relative-many")) sheet(name) {
        var choice by remember { mutableStateOf<WindowChoice?>(null) }
        var draft by remember { mutableStateOf(if (name == "relative-restored") RelativeDraft("14", "show") else null) }
        val available = when (name) {
            "relative-empty" -> emptyList()
            "relative-many" -> anchors + (1..5).map { EntryLine("ride-$it", "Club ride $it", "May $it, 2027 · Bike › Rides") }
            else -> anchors
        }
        val timing = schedule.copy(day = null, selected = choice, anchors = available,
            relativeDraft = draft, onRelativeDraft = { draft = it })
        ItemSheet(item.copy(row = work.first().copy(window = choice?.label, deadline = null),
            status = if (choice == null) "Not scheduled" else "Scheduled", topic = planting, inProject = true, schedule = timing), itemActions.copy(schedule = {
                choice = (it as ScheduleChange.Window).choice
                draft = null
            }))
    }
    sheet("outside-project") {
        ItemSheet(item.copy(inProject = true, topic = planting, row = work[1].copy(window = "Next week"),
            status = "Scheduled", schedule = schedule.copy(day = null, selected = windows[1], outsideProject = "Jan 1 – May 1, 2027")), itemActions)
    }
    for ((name, state) in mapOf(
        "item-archive" to item.copy(archived = true, inProject = true, settingsOpen = true),
        "item-inherited" to item.copy(archivedThrough = "Garden", inProject = true),
        "item-refused" to item.copy(settingsOpen = true, schedule = schedule.copy(warning = "This item has changed. Archive it again.")),
        "item-offer" to item.copy(row = offer, status = "Done", topic = planting, inProject = true),
        "kept" to item.copy(row = task.copy(kind = "fact", doable = false, window = null, slipped = false), status = "Kept", showNext = false),
        "item" to item, "item-settings" to item.copy(settingsOpen = true),
        "item-private" to item.copy(row = task.copy(locked = "Private"), privacy = Privacy(false, "Garden"), settingsOpen = true),
        "deadline" to item.copy(row = bike, area = Choice("bike", "Bike"), topic = Choice("maintenance", "Maintenance"),
            schedule = schedule.copy(day = null, deadline = today.minusDays(4)), status = "Overdue"),
        "waiting" to item.copy(row = task.copy(waiting = "Waiting · A reply from the shop", slipped = false)),
        "routine" to item.copy(row = routine, lastDone = today.minusDays(3), status = "Open", area = Choice("bike", "Bike"), topic = Choice("maintenance", "Maintenance")),
        "history" to item,
        "history-expanded" to item.copy(historyOpen = true, history = history.map { it.copy(expanded = true) }))) {
        sheet(name) { ItemSheet(state, itemActions) }
    }
    sheet("calendar") { CalendarSheet("Or a single date", schedule.day, today, {}) {} }
    val thought = ThoughtState(original.copy(private = true), Privacy(false), history)
    sheet("thought-trashed") { ThoughtSheet(thought.copy(trashed = true), detail) }
    sheet("thought-refused") { ThoughtSheet(thought.copy(problem = "Couldn’t change who can read this thought."), detail) }
    sheet("thought") { ThoughtSheet(thought, detail) }
    sheet("scrubbed") { ThoughtSheet(thought.copy(original = original.copy(words = ERASED, erased = true)), detail) }
    val entries = work.map { EntryLine(it.id, it.title, it.home, "Dec 22", private = it == work.first()) }
    val edit = EditorState("Edit original thought", "Save wording", mapOf("Your words" to original.words), today,
        longText = setOf("Your words"), hint = "Earlier wording stays in History.")
    sheet("notes") {
        EditSheet(EditorState("Edit task", "Save changes", mapOf("Name" to task.title, "Notes" to "Check the thread size before ordering."),
            today, longText = setOf("Notes")), {}, {})
    }
    sheet("thought-edit") { EditSheet(edit, {}, {}) }
    var person = mapOf("Name" to "Romy", "Birthday" to "1999-04-14", "Contact pointer" to "Contacts · Romy",
        "How you know them" to "Community garden", "Notes" to "")
    for (name in listOf("fields", "fields-restored")) sheet(name) {
        EditSheet(EditorState("Edit person", "Save changes", person, today, setOf("Birthday"), setOf("Notes"),
            onDraft = { person = it }), {}, {})
    }
    sheet("schedule-refused") { BulkScheduleSheet(BulkScheduleState(2, windows, today, "One of these items is archived. Nothing was scheduled."), {}, {}) }
    sheet("capture-private") {
        val privateArea = Choice("choir", "Community choir", private = true)
        CaptureSheet(CaptureState(open = true, draft = "New spade"), Matches(), Place(listOf(privateArea), privateArea),
            CaptureActions({}, {}, {}, {}, { _, _ -> }, {}, {}))
    }
    sheet("waiting-suggestion") { WaitingSheet(WaitingState(listOf(Choice("p", "Romy", private = true)), "Ri"), {}, {}) }
    sheet("waiting-lookup") { WaitingSheet(WaitingState(emptyList(), "Ri"), {}, {}) }
    sheet("waiting-edit") { WaitingSheet(WaitingState(emptyList(), "A reply from the shop"), {}, {}) }
    sheet("link") { LinkSheet(LinkEditorState(entries), {}, { _, _ -> }) }
    sheet("link-url") { LinkSheet(LinkEditorState(entries, LinkKind.Url), {}, { _, _ -> }) }
    sheet("link-folder") { LinkSheet(LinkEditorState(entries, LinkKind.Folder), {}, { _, _ -> }) }
    sheet("schedule-selection") { BulkScheduleSheet(BulkScheduleState(2, windows, today), {}, {}) }
    screen("routine-offer", Destination.Next) {
        DoNextScreen(View.Ready(data), rememberLazyListState(initialFirstVisibleItemIndex = 10), {}, { _, _ -> },
            offer = { RoutineOffer("Check the tire pressure", {}) })
    }
    sheet("move") {
        val topics = listOf(EntryLine(planting.id, planting.title, garden.title), EntryLine("tools", "Tools", garden.title),
            EntryLine("maintenance", "Maintenance", "Bike")) +
            (1..14).map { EntryLine("plot-$it", "Planting bed $it", garden.title) }
        ChooseSheet(ChooseState("Move to a topic", "Move", topics, task.title), {}, {})
    }
    sheet("merge") { ChooseSheet(ChooseState("Merge “Buy a hose splitter” into…", "Merge", entries,
        "The selected item keeps its name and location. Both sets of original thoughts, counts, list entries and notes come together there."), {}, {}) }
    sheet("level") { LevelSheet(LevelState("Make “Spring planting” an area?", "All 3 items move unchanged into one topic called General.", "Make area"), {}, {}) }
    val erase = EraseState(listOf(original), "o", listOf(EntryLine("field", "Title", "Garden › To buy")), emptySet())
    sheet("scrub-loading") { EraseSheet(erase.copy(matches = null), {}, {}, {}, { _, _ -> }) }
    sheet("scrub-no-matches") { EraseSheet(erase.copy(matches = emptyList()), {}, {}, {}, { _, _ -> }) }
    sheet("scrub-single") { EraseSheet(erase, {}, {}, {}, { _, _ -> }) }
    val matches = listOf(
        ItemTrace("node_body", "hose", nodeTitle = task.title, match = "exact", where = "current"),
        ItemTrace("node_title", "shed", nodeTitle = "Shed key", match = "contains", where = "history"),
        ItemTrace("link_label", "link", nodeTitle = "Tool library", match = "exact", where = "current"),
    ).map { lineOf(it, original.words, setOf("shed")) }
    sheet("scrub-privacy") { EraseSheet(erase.copy(matches = matches), {}, {}, {}, { _, _ -> }) }
    sheet("scrub-multiple") { EraseSheet(erase.copy(originals = listOf(original, original.copy(id = "b", words = "Remember the splitter", private = true)), chosen = null), {}, {}, {}, { _, _ -> }) }
    val listActions = ListActions({}, {}, {}, {}, {}, { _, _ -> }, selection)
    val list = ListState("errands", "Weekend errands", listOf(ListGroup("Left to do", work.take(2), "Nothing left to do."),
        ListGroup("Finished", work.takeLast(1), "Nothing finished yet.")), manual = true)
    screen("person-choose", Destination.Lists) {
        ListsScreen(ListsState(emptyList()), listActions)
        ChooseSheet(ChooseState("Open work with…", "Show open work", listOf(EntryLine("riley", "Romy", "Garden › Volunteers"))), {}, {})
    }
    screen("lists", Destination.Lists) { ListsScreen(ListsState(listOf(EntryLine("errands", list.title, "Global · 2 left · 1 finished")), list.copy(title = period.title, period = true)), listActions) }
    val pointer = task.copy(id = "p", title = planting.title, kind = "topic", home = garden.title,
        progress = "3 of 5 done", window = period.title, slipped = false, repeats = 0)
    screen("list-progress", Destination.Lists) {
        ListPage(list.copy(groups = listOf(ListGroup("Entries", listOf(pointer, task), ""))), listActions, {})
    }
    screen("lists-many", Destination.Lists) {
        val spans = listOf("Spring 2027", "Planting season").mapIndexed { i, title ->
            list.copy(id = "period-$i", title = title, period = true, groups = listOf(
                ListGroup("Left to do", listOf(work.first()), ""), ListGroup("Finished", emptyList(), "Nothing finished yet.")))
        }
        ListsScreen(ListsState(emptyList(), spans), listActions)
    }
    screen("list-settings", Destination.Lists) { ListPage(list.copy(settings = true), listActions, {}) }
    screen("period-empty", Destination.Timeline) {
        ListPage(list.copy(title = "Summer 2026", period = true, location = "Periods", periodSummary = "May 1 – Aug 31, 2026 · Archived", groups = list.groups.map { it.copy(rows = emptyList()) }), listActions, {})
    }
    screen("period-list", Destination.Timeline) { ListPage(list.copy(title = period.title, period = true, location = "Periods", periodSummary = "${period.dates} · Upcoming"), listActions, {}) }
    screen("person-work", Destination.Lists) { ListPage(list.copy(title = "Romy", location = "People", manual = false), listActions, {}) }
    val editor = ListEditorState("Weekend errands", listOf(garden.copy(private = true)), null, mapOf("By hand" to entries, "Person" to entries, "Type" to entries,
        "State" to listOf(EntryLine("open", "Open", ""), EntryLine("waiting", "Waiting", ""),
            EntryLine("done", "Finished", ""), EntryLine("kept", "Kept", "")), "Period" to entries), picked = setOf("plant-0"))
    sheet("selection-list") { ListEditor(editor.copy(fromSelection = true, picked = setOf("plant-0", "plant-1")), {}, {}) }
    sheet("list-location") { ListEditor(editor, {}, {}) }
    sheet("list-edit") { ListEditor(editor.copy(editing = true), {}, {}) }
    sheet("list-hand") { ListEditor(editor, {}, {}) }
    sheet("list-rule") { ListEditor(editor.copy(mode = "State", picked = setOf("waiting")), {}, {}) }
    sheet("list-kept") { ListEditor(editor.copy(name = "Reference", mode = "State", picked = emptySet()), {}, {}) }
    val counts = (listOf("task", "project") + ITEM_TYPES.drop(1)).associateWith { if (it == "task") 3 else 1 }
    screen("projects", Destination.Types) {
        TypesScreen(TypesState(counts, "project", listOf(pointer.copy(progress = "2 open", locked = "Private"))), {}, {}, {})
    }
    screen("types", Destination.Types) { TypesScreen(TypesState(counts, "task", work), {}, {}, {}) }
    screen("routines", Destination.Types) { TypesScreen(TypesState(counts, "routine", listOf(routine)), {}, {}, {}) }
    screen("search", Destination.Next, "garden") { SearchScreen(SearchState("garden", entries + EntryLine("old", "Garden shed", "Area", archived = true)), {}) }
    val review = ChangesState("Dec 21 – 27", true, entries, entries.take(2), entries.takeLast(1), listOf(history[1]))
    screen("changed", Destination.Changed) { ChangesScreen(review, {}, {}, {}, {}, {}) }
    screen("changed-earlier", Destination.Changed) { ChangesScreen(review.copy(range = "Dec 14 – 20", current = false,
        added = emptyList(), finished = emptyList(), slipped = emptyList(),
        batches = listOf(history[1].copy(expanded = true, refusal = "The task was changed later. Nothing was undone."))), {}, {}, {}, {}, {}) }
    val deleted = listOf(
        TrashEntry(TrashKind.Thought, null, EntryLine("liner", "Ask about a liner for the raised bed", "Thought", "Thu, Dec 24, 3:45 PM",
            private = true, note = "The item you added this to was deleted.")),
        TrashEntry(TrashKind.Node, null, EntryLine("catalog", "Last year’s seed catalog", "Item · Garden › Supplies", "Thu, Dec 24, 2:30 PM")),
        TrashEntry(TrashKind.Thought, null, EntryLine("lock", "Scrubbed", "Thought", "Thu, Dec 24, 1:10 PM")),
        TrashEntry(TrashKind.Thought, null, EntryLine("seeds", "Check which seeds need a cold spell before planting. If the packets are missing the dates, look up the varieties in the garden notebook before ordering more.", "Thought", "Wed, Dec 23, 4:30 PM")),
    ) + entries.map { TrashEntry(TrashKind.Node, null, it) }
    for ((name, trash) in mapOf("trash" to TrashState(deleted), "trash-empty" to TrashState(emptyList()), "trash-confirm" to TrashState(deleted, true))) {
        screen(name, Destination.Trash) { TrashScreen(trash, {}, {}, {}) }
    }
    val settings = SettingsState(5, true, "UTC", listOf("UTC") + java.time.ZoneId.getAvailableZoneIds().filter { "/" in it }.sorted(),
        listOf(DeviceLine("Laptop", "Desktop", "Today, 9:36 am"), DeviceLine("Phone", "Phone", "Now", true)))
    for (stage in listOf("loading", "host", "ready")) screen("preferences-$stage", Destination.Settings) {
        val host = if (stage == "loading") View.Loading else View.Ready(HostConnection("https://atlas.example.org", true))
        PreferencesScreen(PreferencesState(host, connectionOf("connected"), colors == Night), {}, {}, {}, {},
            { if (stage == "ready") LimitPreference(settings, {}) }, { if (stage == "ready") OtherPreferences(settings, {}, {}) })
    }
    var address: String? = null
    for (name in listOf("address-edit", "address-restored", "address-cleared")) screen(name, Destination.Settings) {
        PreferencesScreen(PreferencesState(View.Ready(HostConnection("https://atlas.example.org", true)), connectionOf("connected"), colors == Night,
            addressDraft = address, onDraft = { address = it }), {}, {}, {}, {}, { LimitPreference(settings, {}) })
    }
    for (name in listOf("preferences", "preferences-undo", "devices", "limit-refused")) {
        screen(name, Destination.Settings, undo = name == "preferences-undo") {
            PreferencesScreen(PreferencesState(View.Ready(HostConnection("https://atlas.example.org", true)), connectionOf("connected"), colors == Night),
                {}, {}, {}, {}, { LimitPreference(if (name == "limit-refused") settings.copy(limitProblem = "Choose a limit greater than zero.") else settings, {}) }, { OtherPreferences(settings, {}, {}) }, { Devices(settings.devices) })
        }
    }
    val seeds = work[0].copy(title = "Order tomato seeds", window = "This week", deadline = null)
    val two = Matches(listOf(MatchRow(seeds, "Shares words", false),
        MatchRow(work[2].copy(title = "Order basil seeds", window = null), "Shares words", true)))
    screen("answers", Destination.Next) {
        DoNextScreen(View.Ready(data), rememberLazyListState(), {}, { _, _ -> })
        CaptureSheet(CaptureState(open = true, draft = "Order seeds"), two, home,
            CaptureActions({}, {}, {}, {}, { _, _ -> }, {}, {}, createArea = {}))
    }
    val choir = Choice("choir", "Community choir", private = true)
    val destinations = Matches(listOf(
        MatchRow(seeds.copy(id = choir.id, kind = "area", title = choir.title, home = "", locked = "Private", window = null),
            "Shares words", false, choir.id),
        MatchRow(seeds.copy(id = buy.id, kind = "topic", title = buy.title, home = garden.title, window = null),
            "Shares words", false, garden.id),
    ))
    for (inbox in listOf(false, true)) screen(if (inbox) "put-inbox" else "put-capture", if (inbox) Destination.Inbox else Destination.Next) {
        var choice by remember { mutableStateOf(PlaceChoice(type = "idea")) }
        val text = "Buy concert tickets"
        val placing = if (inbox) Placing("inbox-thought", text) else null
        val place = home.copy(areas = listOf(garden, choir))
        CaptureSheet(CaptureState(open = true, draft = text, placing = placing, choice = choice), destinations,
            place.copy(type = choice.type!!, choice = choice), CaptureActions({}, {}, {}, { choice = it }, { _, _ -> error("Expected a destination") }, {}, {}))
    }
    for (stage in listOf("pending", "loading", "missing", "failed", "archived", "empty")) sheet("destination-$stage") {
        val empty = stage == "empty"
        val choice = if (empty) PlaceChoice(choir.id) else PlaceChoice(garden.id, buy.id)
        val match = if (empty) destinations.rows.first() else destinations.rows.last().copy(archived = stage == "archived",
            why = if (stage == "archived") "Shares words · Archived" else "Shares words")
        val place = when (stage) {
            "pending" -> home // still showing the previous, otherwise valid destination
            "empty" -> Place(listOf(choir), choir, choice = choice)
            else -> home.copy(topic = null, topics = listOf(planting), loading = stage == "loading", choice = choice,
                problem = "Couldn’t load this place.".takeIf { stage == "failed" })
        }
        CaptureSheet(CaptureState(open = true, draft = "Buy seeds", choice = choice), Matches(listOf(match)), place,
            CaptureActions({}, {}, {}, {}, { _, _ -> }, {}, {}, createTopic = {}))
    }
    val choices = listOf("Order tomato seeds", "Buy potting soil", "Label the seed trays", "Clean garden tools",
        "Repair the cold frame", "Test the soil", "Plan the herb bed", "Check the timer").mapIndexed { i, title ->
        seeds.copy(id = "pick$i", title = title, window = if (i % 2 == 0) "This week" else "December 2026")
    }
    val shortRows = choices.map { it.copy(window = null) }
    screen("today-folded-order", Destination.Next) {
        var entries by remember { mutableStateOf(shortRows) }
        DoNextScreen(View.Ready(data.copy(entries = entries, limit = 10)), rememberLazyListState(), {}, { _, _ -> },
            shift = { id, by ->
                val index = entries.indexOfFirst { it.id == id }
                entries = entries.toMutableList().apply { add(index + by, removeAt(index)) }
            })
    }
    screen("next-folded", Destination.Next) {
        DoNextScreen(View.Ready(data.copy(entries = shortRows, limit = 10, slipped = emptyList(), open = choices)),
            rememberLazyListState(), {}, { _, _ -> })
    }
    screen("month-folded", Destination.Timeline) {
        TimelineScreen(timeline.copy(overdue = emptyList(), slipped = emptyList(),
            months = listOf(Month("December 2026", shortRows))), {}, {}, {}, {}, scroll = rememberLazyListState(1))
    }
    val todayWork = data.copy(entries = listOf(work[1], bike, task), slipped = emptyList(), open = choices)
    for (limit in listOf(5, 3, 2, 100)) screen("picking-$limit", Destination.Next) {
        var shown by remember { mutableStateOf(todayWork.copy(limit = limit, over = (3 - limit).coerceAtLeast(0))) }
        DoNextScreen(View.Ready(shown), rememberLazyListState(2, -19), {}, { row, action ->
            check(action == TaskAction.Add)
            shown = shown.copy(entries = shown.entries + row, open = shown.open - row)
        })
    }
    for (count in listOf(0, 4, 87, 888, 1234)) put("dock-$count") {
        Frame(FrameState(Destination.Next, inbox = count), emptyFrame) {
            DoNextScreen(View.Ready(todayWork.copy(entries = listOf(work[1], seeds), open = emptyList())), rememberLazyListState(), {}, { _, _ -> })
        }
    }
    val due = seeds.copy(deadline = "Tue, Dec 29", window = "Week of Dec 28")
    val crossing = work[1].copy(onNext = false, window = "December 2026", deadline = "Mon, Jan 4, 2027")
    val december = Month("December 2026", listOf(due, crossing), listOf(FlagLine(due.id, due.deadline!!, due.title, true)))
    val january = Month("January 2027", emptyList(), listOf(FlagLine(crossing.id, crossing.deadline!!, crossing.title, true)))
    val dates = timeline.copy(overdue = emptyList(), slipped = emptyList(), finished = emptyList(), months = listOf(december, january))
    screen("dates", Destination.Timeline) { TimelineScreen(dates, {}, {}, {}, {}) }
    screen("dates-private", Destination.Timeline) {
        val row = due.copy(title = "Order the tomato seeds for the community greenhouse", locked = "Private")
        val month = december.copy(work = listOf(row), flags = december.flags + FlagLine(row.id, "Sun, Dec 27", "Seeds arrive", false))
        TimelineScreen(dates.copy(months = listOf(month)), {}, {}, {}, {})
    }
    for (stage in listOf("early", "late")) screen("mail-$stage", Destination.Inbox) {
        val times = listOf("Today, 9:42 AM", "Today, 8:20 AM", "Yesterday, 6:15 PM", "Yesterday, 3:11 PM")
        val matches = listOf("Order tomato seeds", "Replace the rear tire", "Rehearsal", "Order compost")
        val lines = listOf("Order more seeds", "Fix the bike tire", "Check rehearsal time", "Pick up compost").mapIndexed { i, title ->
            InboxEntry("m$i", title, times[i], false, false, null, matches[i])
        }
        // A new match is still being read. Keep the already displayed rows until the new one is ready.
        val more = InboxEntry("m4", "Buy hose", "Yesterday, 2:30 PM", false, false, null, "Buy a hose splitter")
        InboxScreen(View.Ready(if (stage == "early") lines else lines + more), rememberLazyListState(), {}, {}, {})
    }
    val additions = (choices + (1..27).map { seeds.copy(title = "Planting plan $it", id = "plan$it") })
        .map { EntryLine(it.id, it.title, it.home, "Dec 22") }
    screen("busyweek", Destination.Changed) {
        ChangesScreen(review.copy(added = additions, finished = listOf(entries.last()),
            slipped = listOf(EntryLine(task.id, task.title, task.home, "Dec 23"))), {}, {}, {}, {}, {})
    }
    for (loaded in listOf(false, true)) screen("batches-$loaded", Destination.Changed) {
        val batches = (1..5).map { history[1].copy(id = "edit$it", title = "Robin · " + if (loaded) "2 changes" else "Changes",
            changes = if (loaded) history[1].changes else emptyList()) }
        ChangesScreen(review.copy(added = emptyList(), finished = emptyList(), slipped = emptyList(), batches = batches), {}, {}, {}, {}, {})
    }
    val options = listOf(EntryLine("bike", "Replace the rear tire", "Bike › Maintenance"), EntryLine("tea", "Buy tea", "Home › Shopping"),
        EntryLine("soil", "Buy potting soil", "Garden › Spring planting"), EntryLine("seeds", "Order seeds", "Garden › Spring planting"),
        EntryLine("hose", "Buy a hose splitter", "Garden › To buy"))
    val picks = setOf("bike", "tea", "seeds")
    sheet("hand") { ListEditor(editor.copy(options = editor.options + ("By hand" to options), picked = picks), {}, {}) }
    sheet("add") { ChooseSheet(ChooseState("Add entries", "Add entries", options, multiple = true, picked = picks), {}, {}) }
    sheet("add-empty") { ChooseSheet(ChooseState("Add entries", "Add entries", emptyList(), multiple = true), {}, {}) }
    sheet("add-refused") {
        ChooseSheet(ChooseState("Add entries", "Add entries", options, multiple = true, picked = picks,
            problem = "An entry is already on this list."), {}, {})
    }
    sheet("hand-blank") { ListEditor(editor.copy(name = "", picked = emptySet()), {}, {}) }
    sheet("hand-refused") { ListEditor(editor.copy(problem = "Couldn’t save the list."), {}, {}) }
    screen("save-order", Destination.Settings) {
        PreferencesScreen(PreferencesState(View.Ready(HostConnection("https://atlas.example.org", true)), connectionOf("connected"),
            colors == Night, addressDraft = "https://new.example.org"), {}, {}, {}, {}, { LimitPreference(settings.copy(limitDraft = "6"), {}) })
    }
}
