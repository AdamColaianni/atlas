package app.atlas.ui

import android.content.Context
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.DrawerState
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.rememberDrawerState
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.unit.dp
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** The boundary between engine operations and the phone views: where the user is, and an adapter for each destination. Survives navigation during writes. */
private class Phone(private val atlas: Atlas, reading: CoroutineScope) {
    var page by mutableStateOf(Destination.Next)
        private set
    var query by mutableStateOf<String?>(null)
    var notice by mutableStateOf<String?>(null)
    var host by mutableStateOf<View<HostConnection>>(View.Loading)
    var saving by mutableStateOf(false)
    var error by mutableStateOf<String?>(null)
    var issue by mutableStateOf<String?>(null)
    var pending by mutableStateOf(emptySet<String>())
    var reschedule by mutableStateOf<Node?>(null)

    val lists: ListsAdapter = ListsAdapter(atlas, ::change)
    val review = ReviewAdapter(atlas, ::change)
    val planning: Planning = Planning(atlas, ::change, ::tell, lists::bulk)
    val items: Items = Items(atlas, ::tell) { areaId, topicId -> visit(areaId, topicId) }.also { it.moved = ::moved }
    val areas: Areas = Areas(atlas, reading, ::change, ::ask)

    init {
        atlas.offers.change = ::change
    }

    fun tell(problem: String) {
        issue = problem
    }

    // --------------------------------------------------------- where the user is

    /** Where the user came from, for Back. */
    val trail = Trail()

    /** From the navigation: a fresh visit. The current destination goes to its top. */
    fun go(to: Destination) {
        if (to == Destination.Areas && page == to && query == null) areas.home()
        startAfresh()
        turnTo(to)
    }

    private fun startAfresh() {
        trail.clear()
        areas.settle()
    }

    /** To another screen by something followed, and not from the navigation. False while the last one is on its way: a second tap is the same one. */
    fun follow(to: Destination): Boolean {
        if (trail.waiting != null) return false
        trail.follow(reads = to == Destination.Areas || to == Destination.Lists) { id -> Stop(id, page, query, areas.place.value, lists.spot(), planning.spot(), atlas.opened.value) }
        turnTo(to)
        return true
    }

    /** What closes or ends before this, and the way up inside Areas, Lists, and Timeline, have handlers of their own, which come first. */
    fun back() {
        if (query != null) {
            query = null
            return
        }
        val stop = trail.back() ?: return go(Destination.Next)
        turnTo(stop.page)
        query = stop.query
        areas.restore(stop.areas)
        lists.restore(stop.lists)
        planning.restore(stop.planning)
        items.reopen(stop.sheet)
    }

    private fun turnTo(to: Destination) {
        page = to
        query = null
        notice = null
        lists.home()
        planning.home()
        atlas.offers.leave()
    }

    /** The one way to an area's page, from any screen or sheet, at a topic if that is what was tapped. */
    fun visit(areaId: String, topicId: String?) {
        if (follow(Destination.Areas)) areas.openArea(areaId, topicId, followed = true)
    }

    /** An area in the menu. */
    fun choose(areaId: String) {
        startAfresh()
        turnTo(Destination.Areas)
        areas.openArea(areaId)
    }

    /** The area shown went into this one, which takes its place: there is nothing to come back to. */
    private fun moved(areaId: String, topicId: String?) {
        val followed = page == Destination.Areas && areas.place.value.followed
        turnTo(Destination.Areas)
        areas.openArea(areaId, topicId, followed)
    }

    /** The sheets the areas ask for are the item's and the lists'. */
    private fun ask(what: AreasAsk) = when (what) {
        is AreasAsk.OfNode -> items.ask(what.id, what.action)
        is AreasAsk.NewPeriod -> items.askPeriod(what.topicId)
        is AreasAsk.Words -> items.words(what.original)
        is AreasAsk.UndoBatch -> items.undoBatch(what.batchId)
        is AreasAsk.OpenList -> if (follow(Destination.Lists)) lists.open(ListPlace.Saved(what.id), followed = true) else Unit
        is AreasAsk.Visit -> visit(what.areaId, what.topicId)
        is AreasAsk.OfSelection -> lists.bulk(what.action, what.nodes, areas::endSelection)
    }

    /**
     * What lies over the capture field goes, as when it is swiped away: what is typed in a form is kept (`FormDrafts`).
     * One that is at work, or that comes back with a refusal, stays, and so does the device token's, which is kept nowhere.
     */
    fun uncoverField() {
        query = null
        items.closeOver()
        items.close()
        lists.sheet?.let(lists::close)
        areas.closeDraft()
        areas.stopScheduling()
        planning.closeForm()
        planning.closeCarry()
        if ((review.trash.value as? View.Ready)?.data?.confirming == true) review.askToEmpty(false)
        if (reschedule?.id !in pending) reschedule = null
    }

    // ------------------------------------------------------------- changes

    /** The server address as it is typed and not saved. The token is never kept. */
    val addressDraft: String? get() = atlas.forms.of(FormKey.ADDRESS)?.values?.get(FormKey.ADDRESS)
    fun typeAddress(text: String?) = if (text == null) atlas.forms.drop(FormKey.ADDRESS) else atlas.forms.keep(FormKey.ADDRESS) { it.copy(values = mapOf(FormKey.ADDRESS to text)) }

    /** What the shell holds now. The draft goes first: the field begins again with what is saved. */
    private fun connected(now: HostConnection, saved: Boolean = false) {
        if (saved || addressDraft?.trim() == now.serverUrl.orEmpty()) typeAddress(null)
        host = View.Ready(now)
    }

    fun connection(name: String = "getConnection", key: String? = null, value: String? = null) {
        if (saving) return
        saving = true
        error = null
        atlas.scope.launch {
            try {
                val input = key?.let { buildJsonObject { put(it, value) } }
                connected(atlas.host(name, input), saved = name == "setServerUrl")
            } catch (e: EngineError) {
                if (key == null) host = View.Failed(e.message)
                else {
                    error = if (e.code in setOf("timeout", "closed", "connection_lost", "internal")) MAY_HAVE_APPLIED else e.message
                    // The shell might have stored an address even if pairing failed.
                    try { connected(atlas.host("getConnection")) } catch (_: EngineError) { host = View.Failed(error!!) }
                }
            } finally { saving = false }
        }
    }

    fun change(id: String, work: suspend () -> Outcome) {
        if (id in pending) return
        pending += id
        issue = null
        atlas.scope.launch {
            try {
                when (val result = work()) {
                    is Outcome.Applied -> Unit
                    is Outcome.Failed -> issue = if (result.uncertain) MAY_HAVE_APPLIED else result.error.message
                }
            } finally { pending -= id }
        }
    }

    fun task(row: Row, action: TaskAction) {
        if (action == TaskAction.Window) {
            issue = null
            reschedule = atlas.reads.held(Queries.doNext).data?.candidates?.slipped?.find { it.id == row.id }
            return
        }
        change(row.id) {
            when (action) {
                TaskAction.Finish -> atlas.toggleDone(row)
                TaskAction.Remove -> atlas.removeFromDoNext(row.id)
                TaskAction.Add -> atlas.addToDoNext(row.id)
                TaskAction.Now -> atlas.resolveSlip(row, "do_now")
                TaskAction.Someday -> atlas.resolveSlip(row, "someday")
                TaskAction.Archive -> atlas.resolveSlip(row, "archive")
                TaskAction.Window -> error("window needs a choice")
            }
        }
    }

    fun move(node: Node, choice: ScheduleChange) {
        if (node.id in pending) return
        if (choice == ScheduleChange.NewPeriod) {
            items.newPeriod(node) { if (reschedule?.id == node.id) reschedule = null }
        } else change(node.id) {
            val outcome = items.applySchedule(node.id, choice)
            if (outcome is Outcome.Applied && reschedule?.id == node.id) {
                reschedule = if (choice is ScheduleChange.Deadline) node.copy(deadline = choice.date?.toString()) else null
            }
            outcome ?: Outcome.Applied(null, "")
        }
    }
}

@Composable
fun AtlasApp(atlas: Atlas, dark: Boolean, setTheme: (Boolean) -> Unit) {
    val reading = rememberReading(atlas)
    val context = LocalContext.current
    val phone = remember(atlas) {
        val answered = context.getSharedPreferences("offers", Context.MODE_PRIVATE)
        atlas.offers.keepIn(answered)
        atlas.projectsAsked.keepIn(answered)
        Phone(atlas, reading)
    }
    // A sheet lies over the frame's own notice, so it says it too.
    CompositionLocalProvider(LocalSheetNotice provides phone.notice) { Screens(atlas, phone, dark, setTheme) }
}

/** The widget or a share asks for the capture field: with nothing over it, it gets the keyboard. The engine is not waited for. */
@Composable
private fun FieldAsked(capture: Capture, phone: Phone, field: FocusRequester, drawer: DrawerState, reviewing: Boolean) {
    val asked by capture.fieldAsked.collectAsStateWithLifecycle()
    if (asked == 0) return
    LaunchedEffect(asked) {
        phone.uncoverField()
        drawer.snapTo(DrawerValue.Closed)
    }
    val keyboard = LocalSoftwareKeyboardController.current
    val up by rememberUpdatedState(WindowInsets.ime.getBottom(LocalDensity.current) > 0)
    // Android shows a keyboard only to the window that has the focus, which a sheet has while it is open.
    val ready = LocalWindowInfo.current.isWindowFocused && !reviewing && phone.query == null && drawer.isClosed
    LaunchedEffect(ready) {
        if (!ready) return@LaunchedEffect
        // Coming back, the app may hear only now that its last keyboard is gone, which takes the focus away (`Frame`).
        for (turn in 1..5) {
            field.requestFocus()
            keyboard?.show()
            delay(200)
            if (up) break
        }
        capture.fieldReady()
    }
}

/** A tapped notification asks for a thing: the page of its area, at its topic, with its sheet over it. Back leads to where the user was. */
@Composable
private fun ThingAsked(atlas: Atlas, phone: Phone, drawer: DrawerState) {
    val id = atlas.asked.collectAsStateWithLifecycle().value ?: return
    LaunchedEffect(id) {
        val read = atlas.reads.watch(ItemQueries.seen(id)).first { it.data != null || it.error != null && it.error.code !in PASSING }
        // What lies over the page goes as when it is swiped away. What is typed is kept.
        atlas.capture.close()
        phone.uncoverField()
        drawer.snapTo(DrawerValue.Closed)
        val seen = read.data?.values?.firstOrNull()
        val node = seen?.node
        if (seen?.trashed == true) phone.tell("It is in the Trash.")
        else if (node == null) phone.tell(read.error?.message ?: "It isn’t here any more. It may have been deleted.")
        else {
            phone.visit(node.areaId, node.topicId)
            if (node.kind == "item") atlas.show(Opened.Item(node.id))
        }
        atlas.asked.compareAndSet(id, null)
    }
}

@Composable
private fun Screens(atlas: Atlas, phone: Phone, dark: Boolean, setTheme: (Boolean) -> Unit) {
    val planning = phone.planning
    val lists = phone.lists
    val areas = rememberHost(phone.areas)
    val page = phone.page
    val query = phone.query
    val visit: VisitArea = { areaId, topicId -> phone.visit(areaId, topicId) }
    val capture = atlas.capture
    val preferences = LocalContext.current.getSharedPreferences("appearance", Context.MODE_PRIVATE)
    var openNew by remember(capture) { mutableStateOf(preferences.getBoolean(OPEN_NEW_ITEM, false)) }
    SideEffect { capture.openNewItem = openNew }
    val cap by capture.state.collectAsStateWithLifecycle()
    val next by atlas.doNext.collectAsStateWithLifecycle()
    val data = (next as? View.Ready)?.data
    val inboxCount by atlas.inboxCount.collectAsStateWithLifecycle()
    val connection by atlas.connection.collectAsStateWithLifecycle()
    val trouble by atlas.trouble.collectAsStateWithLifecycle()
    val listCount by lists.count.collectAsStateWithLifecycle()
    val areaCards by phone.areas.cards.collectAsStateWithLifecycle()
    val undo by atlas.undoable.collectAsStateWithLifecycle()
    val nextScroll = rememberLazyListState()
    val nextSections = rememberSaveable { mutableStateOf(setOf<String>()) }
    val timelineScroll = rememberLazyListState()
    val inboxScroll = rememberLazyListState()
    LaunchedEffect(cap.open) {
        if (cap.open) phone.notice = null
    }
    LaunchedEffect(atlas) {
        atlas.notices.receiveAsFlow().collectLatest {
            phone.notice = it
            delay(4500)
            phone.notice = null
        }
    }
    // Back: a sheet closes itself, being a window of its own; then the menu; then what the page has to end or go up from; then the search; then the way back; then Do next.
    BackHandler(page != Destination.Next || query != null || !phone.trail.isEmpty, phone::back)
    ListsBack(lists, page == Destination.Lists && query == null)
    BackHandler(page == Destination.Timeline && query == null && planning.page != null, planning::back)
    val frame = FrameState(page, if (cap.open && cap.placing == null) "" else cap.draft, query,
        connection, trouble, inboxCount, data?.let { "${it.entries.size}/${it.limit}" },
        undo != null && !atlas.undoing.busy, phone.notice, phone.issue, listCount, (areaCards as? View.Ready)?.data?.filterKeys { it != ARCHIVED }?.values?.sumOf { it.size })
    val drawer = rememberDrawerState(DrawerValue.Closed)
    // Settings is in the menu and not in the bar: with the menu closed, it was the link in the line about the connection.
    val go = { to: Destination ->
        if (to == Destination.Settings && drawer.isClosed && drawer.targetValue == DrawerValue.Closed) phone.follow(to) else phone.go(to)
        Unit
    }
    val events = FrameActions(go, capture::type, capture::begin, { phone.query = it }, { phone.notice = null; atlas.undo() }, { phone.issue = null })
    val finish = { row: Row -> phone.task(row, TaskAction.Finish) }
    val field = remember { FocusRequester() }
    Frame(frame, events, menuAreas = { close -> AreasInMenu(areas) { phone.choose(it); close() } }, field, drawer) {
        Stations(phone.trail, page, query) { page, query -> if (query != null) SearchDestination(atlas, phone.review, query, visit)
        else when (page) {
            Destination.Next -> DoNextPage(planning, atlas, next, nextScroll, nextSections, phone::task, visit)
            Destination.Timeline -> TimelinePages(planning, timelineScroll, finish, visit)
            Destination.Changed -> ChangesDestination(atlas, phone.review, visit)
            Destination.Inbox -> {
                val inbox by atlas.inbox.collectAsStateWithLifecycle()
                InboxScreen(inbox, inboxScroll, atlas.reads::retry, { capture.beginFor(it.id, it.text, it.note) },
                    { phone.change(it.id) { atlas.trashThought(it.id) } },
                    inspect = { atlas.show(Opened.Thought(it.id)) })
            }
            Destination.Lists -> ListsDestination(lists, visit)
            Destination.Types -> TypesDestination(atlas, phone.review, visit)
            Destination.Areas -> AreasDestination(areas, phone.items.notUndone, atlas.reads::retry)
            Destination.Trash -> TrashDestination(atlas, phone.review)
            Destination.Settings -> {
                LaunchedEffect(Unit) { phone.connection() }
                PreferencesScreen(PreferencesState(phone.host, connection, dark, phone.saving, phone.error, phone.addressDraft, phone::typeAddress, openNew) {
                    openNew = it
                    preferences.edit().putBoolean(OPEN_NEW_ITEM, it).apply()
                },
                    { phone.connection() }, { phone.connection("setServerUrl", "url", it) },
                    { phone.connection("replaceDeviceToken", "token", it) }, setTheme,
                    { LimitSlot(atlas, phone.review) }, { ExtraSlot(phone.review) }, { DevicesSlot(atlas, phone.review) })
            }
        } }
    }
    // The header gives the field of a search the focus. Coming back to its results brings them without the keyboard, as they were left.
    val focus = LocalFocusManager.current
    LaunchedEffect(phone.trail.returns) { if (phone.trail.returns > 0) focus.clearFocus() }
    FieldAsked(capture, phone, field, drawer, cap.open)
    ThingAsked(atlas, phone, drawer)
    phone.reschedule?.takeUnless { phone.items.over is ItemOver.NewPeriod }?.let { node ->
        val busy = node.id in phone.pending
        val rows by atlas.rows.collectAsStateWithLifecycle()
        val anchors by remember(atlas) { atlas.anchors() }.collectAsStateWithLifecycle(emptyList())
        fun close() { if (!busy) phone.reschedule = null }
        Sheet(::close, busy = busy, problem = phone.issue, top = 64.dp) {
            SheetTitle("New window", ::close)
            Words(node.title)
            Space(14)
            Loaded(rows, atlas.reads::retry) { context ->
                val schedule = scheduleOf(node, context, context.anchor(node), anchors)
                Schedule(atlas.relative.into(schedule, node.id), showDeadline = node.itemType != "routine", minSize = 48.dp) { phone.move(node, it) }
            }
        }
    }
    // A sheet that is come back to is where it was scrolled.
    val sheets = rememberSaveableStateHolder()
    val here = phone.trail.here
    DisposableEffect(here) { onDispose { if (!phone.trail.holds(here)) sheets.removeState(here) } }
    sheets.SaveableStateProvider(here) { ItemSheets(phone.items) }
    ListSheets(lists)
    // One sheet at a time, as with its own pickers: two that open together can lie in the wrong order.
    if (cap.open && phone.areas.draft?.forCapture != true) {
        val matches by capture.matches.collectAsStateWithLifecycle()
        val place by capture.place.collectAsStateWithLifecycle()
        CaptureSheet(cap, matches, place, CaptureActions(capture::close, capture::later, capture::placeNew,
            capture::choose, { row, answer ->
                when (answer) {
                    Answer.Same -> capture.same(row)
                    Answer.Part -> capture.partOf(row)
                    Answer.Related -> capture.related(row)
                    Answer.Again -> capture.again(row)
                }
            }, capture::doAgain, capture::putIn,
            createArea = { phone.areas.createFor(null) }, createTopic = phone.areas::createFor, search = capture::search))
    }
    AreasSheets(areas)
}
