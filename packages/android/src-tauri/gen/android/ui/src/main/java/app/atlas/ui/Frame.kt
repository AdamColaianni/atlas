package app.atlas.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

internal enum class Destination(val label: String, val icon: Mark) {
    Next("Do next", Mark.Next), Timeline("Timeline", Mark.Timeline), Changed("What changed", Mark.Changed),
    Inbox("Inbox", Mark.Inbox), Lists("Lists", Mark.Lists), Types("By type", Mark.Types),
    Areas("Areas", Mark.Areas), Trash("Trash", Mark.Trash), Settings("Settings", Mark.Settings),
}

internal data class FrameState(
    val page: Destination, val draft: String = "", val query: String? = null,
    val connection: Connection = connectionOf("unknown"), val trouble: String? = null,
    val inbox: Int = 0, val capacity: String? = null, val undo: Boolean = false,
    val notice: String? = null, val problem: String? = null,
    val listCount: Int? = null, val areaCount: Int? = null,
)

internal data class FrameActions(
    val go: (Destination) -> Unit, val edit: (String) -> Unit,
    val review: () -> Unit, val search: (String?) -> Unit, val undo: () -> Unit, val clear: () -> Unit,
)

private val dock = listOf(Destination.Next, Destination.Timeline, Destination.Inbox, Destination.Areas)

@Composable
internal fun Frame(
    state: FrameState, actions: FrameActions, menuAreas: @Composable (close: () -> Unit) -> Unit = {},
    field: FocusRequester = remember { FocusRequester() }, drawer: DrawerState = rememberDrawerState(DrawerValue.Closed),
    content: @Composable () -> Unit,
) {
    val scope = rememberCoroutineScope()
    val focus = LocalFocusManager.current
    val ime = WindowInsets.ime.getBottom(LocalDensity.current) > 0
    var hadKeyboard by remember { mutableStateOf(false) }
    LaunchedEffect(ime) {
        if (hadKeyboard && !ime) focus.clearFocus()
        hadKeyboard = ime
    }
    fun close() { scope.launch { drawer.close() } }
    fun go(page: Destination) {
        focus.clearFocus()
        actions.go(page)
        if (drawer.isOpen) close()
    }
    // Put up when the menu opens, so it comes before any the screen beneath has.
    if (drawer.isOpen) BackHandler { close() }
    ModalNavigationDrawer(
        drawerState = drawer, gesturesEnabled = drawer.isOpen, scrimColor = shade.copy(alpha = .54f),
        drawerContent = {
            ModalDrawerSheet(
                Modifier.width(minOf(330.dp, LocalConfiguration.current.screenWidthDp.dp * .88f)),
                drawerShape = androidx.compose.ui.graphics.RectangleShape, drawerContainerColor = colors.side,
                windowInsets = WindowInsets.safeDrawing,
            ) {
                Column(Modifier.padding(horizontal = gutter)) {
                    Line(Modifier.fillMaxWidth().heightIn(min = 65.dp).padding(horizontal = 9.dp)) {
                        Line(Modifier.weight(1f).heightIn(min = target).clickable { go(Destination.Next) }) {
                            Glyph(Mark.Atlas, colors.acc, 31)
                            Title("Atlas", 23)
                        }
                        TapIcon(Mark.Close, "Close menu") { close() }
                    }
                    @Composable fun entry(dest: Destination, modifier: Modifier = Modifier) {
                        val selected = dest == state.page
                        Line(modifier.heightIn(min = target).clip(control).background(if (selected) colors.tint else Color.Transparent)
                            .semantics { this.selected = selected }.clickable { go(dest) }.padding(horizontal = 9.dp), 11) {
                            Glyph(dest.icon, if (selected) colors.acc else colors.mute)
                            Words(dest.label, 15, if (selected) colors.acc else colors.ink, if (selected) 650 else 500, Modifier.weight(1f))
                            val count = when (dest) {
                                Destination.Next -> state.capacity
                                Destination.Lists -> state.listCount?.toString()
                                Destination.Areas -> state.areaCount?.toString()
                                else -> null
                            }
                            count?.let { Words(it, 13, colors.mute, 500) }
                            if (dest == Destination.Inbox && state.inbox > 0) Pill("${state.inbox}", colors.on, colors.acc)
                        }
                    }
                    Column(Modifier.weight(1f).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Destination.entries.takeWhile { it != Destination.Areas }.forEach { entry(it, Modifier.fillMaxWidth()) }
                        Column(Modifier.padding(horizontal = 10.dp, vertical = 10.dp)) {
                            Rule(); Space(14); Words("Structure", 13, colors.mute, 650)
                        }
                        entry(Destination.Areas, Modifier.fillMaxWidth())
                        menuAreas(::close)
                    }
                    Rule()
                    Line(Modifier.padding(vertical = 8.dp)) {
                        entry(Destination.Trash, Modifier.weight(1f))
                        entry(Destination.Settings, Modifier.weight(1f))
                    }
                }
            }
        },
    ) {
        val keyboard = LocalSoftwareKeyboardController.current
        val capture = state.query == null && state.page != Destination.Settings && state.page != Destination.Trash
        val active = LocalOpenSheets.current.intValue == 0 && LocalWindowInfo.current.isWindowFocused &&
            drawer.isClosed && drawer.targetValue == DrawerValue.Closed && !ime
        val buttons = remember { mutableStateOf<SettingsButtons?>(null) }
        Column(Modifier.fillMaxSize().background(colors.panel)
            .windowInsetsPadding(WindowInsets.systemBars.union(WindowInsets.displayCutout))
            .dismissOutsideFields()) {
            Box(Modifier.weight(1f).fillMaxWidth().background(colors.bg)) {
                // Only the resting height belongs to the page. Extra draft lines cover it.
                Column(Modifier.padding(top = 66.dp).fillMaxSize()) {
                    OfflineMark(state.connection)
                    Box(Modifier.weight(1f).fillMaxWidth().clipToBounds().testTag("page")) {
                        CompositionLocalProvider(LocalSettingsButtons provides buttons) { content() }
                    }
                }
                Box(Modifier.align(Alignment.BottomEnd)) {
                    BottomTools(state, actions, capture && active, { go(Destination.Settings) }) {
                        field.requestFocus()
                        keyboard?.show()
                    }
                }
                Column(Modifier.background(colors.panel)) {
                    Header(state, actions, field, menu = { focus.clearFocus(); scope.launch { drawer.open() } })
                }
            }
            if (ime) buttons.value?.let { actions ->
                Rule()
                Box(Modifier.keepFieldFocus().padding(horizontal = gutter, vertical = 10.dp)) { actions() }
            }
            // The keyboard consumes the dock's space first, including during inset changes.
            Box(Modifier.fillMaxWidth().background(colors.bg).testTag("dock"), contentAlignment = Alignment.BottomCenter) {
                Spacer(Modifier.windowInsetsBottomHeight(WindowInsets.ime))
                Dock(state, ::go)
            }
        }
    }
}

private const val OFFLINE_AFTER_MS = 2000L

/**
 * The line takes room only while it says something. "Offline" has to last a moment first,
 * so a connection that comes straight back moves nothing. Being connected again is said at once.
 */
@Composable
internal fun OfflineMark(connection: Connection) {
    if (connection.label != "Offline") return
    // Kept only while offline: each time the connection is lost, the wait starts again.
    var lasted by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) { delay(OFFLINE_AFTER_MS); lasted = true }
    if (!lasted) return
    Box(Modifier.fillMaxWidth().height(with(LocalDensity.current) { 20.sp.toDp() }).padding(horizontal = gutter),
        contentAlignment = Alignment.CenterEnd) {
        Line(gap = 4) {
            Glyph(Mark.Offline, colors.mute, 14)
            Words("Offline · Saved here", 12, colors.mute)
        }
    }
}

@Composable
private fun Dock(state: FrameState, go: (Destination) -> Unit) {
    Column(Modifier.background(colors.panel)) {
        Rule()
        Line(Modifier.padding(horizontal = 4.dp, vertical = 5.dp), 4) {
            dock.forEach { dest ->
                val selected = dest == state.page && state.query == null
                val fg = if (selected) colors.acc else colors.mute
                Column(Modifier.weight(1f).heightIn(min = target).clip(RoundedCornerShape(9.dp))
                    .background(if (selected) colors.tint else Color.Transparent).semantics { this.selected = selected }
                    .clickable(role = Role.Tab) { go(dest) }, horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(2.dp, Alignment.CenterVertically)) {
                    Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
                        Glyph(dest.icon, fg)
                        if (dest == Destination.Inbox && state.inbox > 0) {
                            val count = if (state.inbox > 999) "999+" else state.inbox.toString()
                            // The icon and label keep their centers at every count, including zero.
                            Box(Modifier.offset(x = (11 + count.length * 3).dp, y = (-2).dp)
                                .defaultMinSize(16.dp, 16.dp).background(colors.acc, RoundedCornerShape(50))
                                .padding(horizontal = 3.dp).clearAndSetSemantics {
                                    contentDescription = if (state.inbox == 1) "1 thought" else "${state.inbox} thoughts"
                                }, contentAlignment = Alignment.Center) {
                                Words(count, 12, colors.on, 700)
                            }
                        }
                    }
                    Words(dest.label, 12, fg, 600)
                }
            }
        }
    }
}

private val FrameState.warning get() = connection.message.takeIf {
    connection.attention && !(connection.opensSettings && page == Destination.Settings && query == null)
}
private val FrameState.message get() = problem ?: trouble ?: warning ?: notice

// Measure the real button at the current font size. When absent, leave its space
// beside the message without placing a touch target or accessibility action.
@Composable
private fun UndoSlot(undo: (() -> Unit)?) {
    val slot = if (undo == null) Modifier.clearAndSetSemantics {} else Modifier
    Link("Undo", Mark.Undo, slot.layout { child, constraints ->
        val button = child.measure(constraints)
        layout(button.width, button.height) { if (undo != null) button.place(0, 0) }
    }.heightIn(min = 52.dp).shadow(3.dp, control), selected = true, click = undo ?: {})
}

// Only the individual pills draw or intercept touches. Keep gaps open to the page underneath.
@Composable
internal fun FloatingTools(
    modifier: Modifier, undo: (() -> Unit)?, message: String?, content: @Composable RowScope.() -> Unit,
) {
    Row(modifier.fillMaxWidth().padding(start = gutter, end = gutter, bottom = 12.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.Bottom) {
        if (undo != null || message != null) UndoSlot(undo)
        content()
    }
}

@Composable
internal fun Modifier.messagePill(background: Color) =
    shadow(4.dp, card).clip(card).background(background).border(1.dp, colors.line, card)
        .heightIn(min = 52.dp, max = 88.dp).pointerInput(Unit) {}

@Composable
internal fun BottomTools(
    state: FrameState, actions: FrameActions, capture: Boolean = false,
    settings: () -> Unit = { actions.go(Destination.Settings) }, write: () -> Unit = {},
) {
    val focus = LocalFocusManager.current
    val undo: (() -> Unit)? = if (state.undo) ({ focus.clearFocus(); actions.undo() }) else null
    val connection = state.connection
    val warning = state.warning
    val message = state.message
    val attention = state.trouble != null || warning != null
    var expanded by remember(state.trouble, warning) { mutableStateOf(false) }
    val direct = state.trouble == null && connection.opensSettings
    if (expanded) Sheet({ expanded = false }) {
        SheetTitle("Sync", close = { expanded = false })
        state.trouble?.let { Problem(it); Space(12) }
        warning?.let { Words(it, 15, colors.warn); Space(12) }
        if (state.page != Destination.Settings || state.query != null) ActionRow {
            Button("Open Settings", filled = true) { expanded = false; settings() }
        }
    }
    if (!capture && undo == null && message == null) return
    FloatingTools(Modifier.testTag("bottom-tools"), undo, message) {
        if (message != null) {
            val problem = state.problem != null || state.trouble != null || warning != null
            val bg = if (problem) colors.warnBg else colors.panel
            Line(Modifier.weight(1f).wrapContentWidth(Alignment.Start).messagePill(bg)
                .padding(start = 12.dp, end = if (state.problem == null) 12.dp else 4.dp, top = 4.dp, bottom = 4.dp), 4) {
                key(state.problem, state.trouble, warning, state.notice) {
                    val action = if (!attention) Modifier else Modifier.heightIn(min = target)
                        .clickable(role = Role.Button, onClickLabel = if (direct) "Open Settings" else "Show sync details") {
                            if (direct) settings() else expanded = true
                        }
                    Column(Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState())
                        .then(action).semantics { liveRegion = if (problem) LiveRegionMode.Assertive else LiveRegionMode.Polite },
                        verticalArrangement = Arrangement.Center) {
                        state.problem?.let { Words(it, 14, colors.warn, 600) }
                        if (attention) Line(Modifier.fillMaxWidth(), 4) {
                            Column(Modifier.weight(1f)) {
                                state.trouble?.let { Words(it, 14, colors.warn, lines = if (warning == null) 3 else 1) }
                                warning?.let { Words(it, 14, if (direct) colors.acc else colors.warn, 600) }
                            }
                            if (!direct) Glyph(Mark.Right, colors.warn, 16)
                        }
                        if (state.problem == null && state.trouble == null) state.notice?.let { Words(it, 14, colors.ink, 500) }
                    }
                }
                if (state.problem != null) TapIcon(Mark.Close, "Dismiss message", click = actions.clear)
            }
        } else Spacer(Modifier.weight(1f))
        if (capture) {
            val shape = RoundedCornerShape(16.dp)
            Box(Modifier.size(52.dp).shadow(4.dp, shape).clip(shape).background(colors.acc)
                .clickable(role = Role.Button, onClick = write), contentAlignment = Alignment.Center) {
                Glyph(Mark.Pen, colors.on, 24, "Capture a thought")
            }
        }
    }
}

@Composable
private fun Header(state: FrameState, actions: FrameActions, request: FocusRequester, menu: () -> Unit) {
    val searching = state.query != null
    val focus = LocalFocusManager.current
    fun review() { focus.clearFocus(); if (state.draft.isNotBlank()) actions.review() }
    LaunchedEffect(searching) { if (searching) request.requestFocus() }
    Line(Modifier.fillMaxWidth().heightIn(min = 65.dp)
        .padding(horizontal = 6.dp, vertical = 5.dp), 3) {
        TapIcon(Mark.Menu, "Navigation", click = menu)
        key(searching) {
            val hint = if (searching) "Search Atlas" else "Capture a thought…"
            Input(hint, state.query ?: state.draft, { if (searching) actions.search(it) else actions.edit(it) },
                Modifier.weight(1f).focusRequester(request), hint = hint, showLabel = false, capture = !searching,
                ime = if (searching) ImeAction.Search else ImeAction.Go, submit = { if (!searching) review() },
                lead = {
                    if (searching) Glyph(Mark.Search)
                    else Glyph(Mark.Pen, colors.acc)
                },
                end = {
                    if (!searching && state.draft.isNotBlank()) TapIcon(Mark.Send, "Review thought", colors.on, colors.acc) { review() }
                })
        }
        if (searching) TapIcon(Mark.Close, "Close search") { focus.clearFocus(); actions.search(null) }
        else TapIcon(Mark.Search, "Search Atlas") { actions.search("") }
    }
    Rule()
}
