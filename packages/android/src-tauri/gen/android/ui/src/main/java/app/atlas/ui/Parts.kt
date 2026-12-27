package app.atlas.ui

import androidx.compose.foundation.*
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.ModalBottomSheetProperties
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.*
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.Dp

@Composable
internal fun Space(n: Int) = Spacer(Modifier.size(n.dp))

@Composable
internal fun Rule() = Spacer(Modifier.fillMaxWidth().height(1.dp).background(colors.line))

@Composable
internal fun Panel(modifier: Modifier = Modifier, edge: Color = colors.line, content: @Composable ColumnScope.() -> Unit) {
    Column(modifier.fillMaxWidth().clip(card).background(colors.panel).border(1.dp, edge, card).padding(1.dp), content = content)
}

@Composable
internal fun Line(
    modifier: Modifier = Modifier, gap: Int = 8, content: @Composable RowScope.() -> Unit,
) = Row(modifier, horizontalArrangement = Arrangement.spacedBy(gap.dp), verticalAlignment = Alignment.CenterVertically, content = content)

@Composable
internal fun Wrap(modifier: Modifier = Modifier, gap: Int = 6, content: @Composable FlowRowScope.() -> Unit) =
    FlowRow(modifier, horizontalArrangement = Arrangement.spacedBy(gap.dp), verticalArrangement = Arrangement.spacedBy(gap.dp),
        itemVerticalAlignment = Alignment.CenterVertically, content = content)

@Composable
internal fun ActionRow(content: @Composable FlowRowScope.() -> Unit) {
    FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.End),
        verticalArrangement = Arrangement.spacedBy(6.dp), itemVerticalAlignment = Alignment.CenterVertically, content = content)
}

@Composable
internal fun TapIcon(
    icon: Mark, label: String, color: Color = colors.mute, background: Color = Color.Transparent,
    enabled: Boolean = true, selected: Boolean? = null, size: Dp = target, click: () -> Unit,
) {
    Box(Modifier.size(size).clip(control).background(background)
        .semantics { if (selected != null) this.selected = selected }
        .clickable(enabled, role = Role.Button, onClick = click), contentAlignment = Alignment.Center) {
        Glyph(icon, color, label = label)
    }
}

@Composable
internal fun Button(
    label: String, modifier: Modifier = Modifier, filled: Boolean = false, icon: Mark? = null,
    enabled: Boolean = true, danger: Boolean = false, compact: Boolean = false, accent: Boolean = false, click: () -> Unit,
) {
    val fg = when {
        !enabled -> colors.mute
        danger && filled -> colors.panel
        danger -> colors.warn
        filled -> colors.on
        accent -> colors.acc
        else -> colors.ink
    }
    val bg = when {
        !enabled -> colors.soft
        filled && danger -> colors.warn
        filled -> colors.acc
        else -> colors.panel
    }
    Row(modifier.defaultMinSize(target, target).clip(control).background(bg)
        .border(1.dp, if (filled) bg else if (danger) colors.warn else colors.edge, control)
        .clickable(enabled, role = Role.Button, onClick = click)
        .padding(horizontal = if (compact) 7.dp else 10.dp, vertical = 6.dp),
        horizontalArrangement = Arrangement.Center, verticalAlignment = Alignment.CenterVertically) {
        if (icon != null) { Glyph(icon, fg, 16); Space(5) }
        Words(label, if (compact) 13 else 14, fg, if (filled) 650 else 500, center = true)
    }
}

@Composable
internal fun Link(
    text: String, icon: Mark? = null, modifier: Modifier = Modifier, selected: Boolean = false,
    size: Int = 14, click: () -> Unit,
) {
    Line(modifier.defaultMinSize(target, target).clip(control)
        .background(if (selected) colors.tint else Color.Transparent)
        .clickable(role = Role.Button, onClick = click).padding(horizontal = if (selected) 7.dp else 2.dp), 5) {
        icon?.let { Glyph(it, colors.acc, 16) }
        Words(text, size, colors.acc, 600)
    }
}

@Composable
internal fun Pill(text: String, color: Color = colors.mute, bg: Color = colors.soft, icon: Mark? = null) {
    Line(Modifier.background(bg, RoundedCornerShape(6.dp)).padding(horizontal = 8.dp, vertical = 3.dp), 5) {
        icon?.let { Glyph(it, color, 15) }
        Words(text, 12, color, 650)
    }
}

@Composable
internal fun PanelHead(title: String, meta: String? = null, icon: Mark? = null, end: @Composable () -> Unit = {}) {
    Line(Modifier.fillMaxWidth().heightIn(min = 50.dp).padding(horizontal = 12.dp, vertical = 3.dp)) {
        icon?.let { Glyph(it, colors.ink) }
        Title(title, 17, Modifier.weight(1f))
        meta?.let { Words(it, 13, colors.mute, 500) }
        end()
    }
    Rule()
}

@Composable
internal fun Section(title: String, mark: Mark? = null, count: Int? = null, warning: Boolean = false, end: @Composable () -> Unit = {}) {
    Wrap(Modifier.fillMaxWidth().padding(top = 19.dp, bottom = 11.dp), 9) {
        mark?.let { Glyph(it, if (warning) colors.warn else colors.mute) }
        Words(title, 19, if (warning) colors.warn else colors.ink, 660, Modifier.semantics { heading() })
        count?.let { if (warning) Pill("$it", colors.warn, colors.warnBg) else Pill("$it") }
        end()
    }
}

@Composable
internal fun Empty(text: String) = Words(text, 15, colors.mute, modifier = Modifier.padding(16.dp))

@Composable
internal fun Problem(text: String, retry: (() -> Unit)? = null) {
    Column(Modifier.fillMaxWidth().background(colors.warnBg, control).padding(12.dp).semantics { liveRegion = LiveRegionMode.Polite }) {
        Words(text, 14, colors.warn)
        if (retry != null) { Space(6); Button("Try again", click = retry) }
    }
}

@Composable
internal fun <T> Loaded(view: View<T>, retry: () -> Unit, show: @Composable (T) -> Unit) {
    when (view) {
        View.Loading -> Panel { Empty("Loading…") }
        is View.Failed -> Problem(view.why, retry)
        is View.Ready -> show(view.data)
    }
}

/** A failed refresh must leave the top row where it was being read. */
@Composable
internal fun Page(view: View<*>, retry: () -> Unit, content: @Composable () -> Unit) {
    Column(Modifier.fillMaxSize()) {
        Box(Modifier.weight(1f).fillMaxWidth()) { content() }
        (view as? View.Ready)?.stale?.let {
            Box(Modifier.padding(bottom = pageTail).heightIn(max = 180.dp).verticalScroll(rememberScrollState())) { Problem(it, retry) }
        }
    }
}

// Observe the same down before and after the fields, without consuming it or cancelling scroll.
internal class FieldTaps { var inside = false }
internal val LocalFieldTaps = staticCompositionLocalOf { FieldTaps() }

@Composable
internal fun Modifier.dismissOutsideFields(): Modifier {
    val focus = LocalFocusManager.current
    val taps = LocalFieldTaps.current
    return pointerInput(focus, taps) {
        awaitEachGesture {
            awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
            taps.inside = false
            awaitPointerEvent(PointerEventPass.Final)
            if (!taps.inside) focus.clearFocus()
        }
    }
}

// Picking a row while filtering should not dismiss the IME and move the controls.
@Composable
internal fun Modifier.keepFieldFocus(): Modifier {
    val taps = LocalFieldTaps.current
    return pointerInput(taps) {
        awaitEachGesture {
            awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
            taps.inside = true
        }
    }
}

// Ask again after the IME shrinks the scroll viewport.
@Composable
internal fun Modifier.revealField(focused: Boolean, clearance: Dp = 0.dp): Modifier {
    val request = remember { BringIntoViewRequester() }
    val extra = with(LocalDensity.current) { clearance.toPx() }
    var bounds by remember { mutableStateOf<Rect?>(null) }
    val ime = WindowInsets.ime.getBottom(LocalDensity.current)
    LaunchedEffect(focused, ime) {
        if (focused && ime > 0) {
            withFrameNanos { }
            request.bringIntoView(bounds)
        }
    }
    val field = bringIntoViewRequester(request)
    return if (extra == 0f) field else field.onSizeChanged {
        bounds = Rect(0f, 0f, it.width.toFloat(), it.height + extra)
    }
}

@Composable
internal fun Input(
    label: String, value: String, edit: (String) -> Unit, modifier: Modifier = Modifier,
    hint: String = "", keyboard: KeyboardType = KeyboardType.Text, multiline: Boolean = false,
    enabled: Boolean = true, showLabel: Boolean = true, ime: ImeAction = ImeAction.Done, capture: Boolean = false,
    minHeight: Dp = target, submit: (() -> Unit)? = null, lead: @Composable () -> Unit = {}, end: @Composable () -> Unit = {},
) {
    val focus = LocalFocusManager.current
    var focused by remember { mutableStateOf(false) }
    val password = keyboard == KeyboardType.Password
    Column(modifier) {
        if (showLabel) { Words(label, 13, colors.mute); Space(5) }
        val field = Modifier.fillMaxWidth().revealField(focused).keepFieldFocus().onFocusChanged { focused = it.isFocused }.semantics { contentDescription = label }
        val options = KeyboardOptions(keyboardType = keyboard, autoCorrectEnabled = !password && keyboard == KeyboardType.Text,
            imeAction = if (multiline) ImeAction.Default else ime)
        val actions = KeyboardActions { focus.clearFocus(); submit?.invoke() }
        val decoration: @Composable (@Composable () -> Unit) -> Unit = { inner ->
            val shape = RoundedCornerShape(if (showLabel) 8.dp else 10.dp)
            Line(Modifier.fillMaxWidth().heightIn(min = if (multiline) 96.dp else if (showLabel) minHeight else 48.dp)
                .border(if (focused) 2.dp else 1.dp, if (focused) colors.acc else colors.edge, shape)
                .padding(start = 11.dp, end = 3.dp, top = 2.dp, bottom = 2.dp), 6) {
                lead()
                val inset = if (capture && focused) 3.dp else 0.dp
                Box(Modifier.weight(1f).padding(end = 4.dp, top = inset, bottom = inset)) {
                    if (value.isEmpty()) Words(hint, 16, colors.mute, lines = 1)
                    if (capture && !focused && value.isNotEmpty()) {
                        // The real editor keeps its selection, composing range and tap target.
                        // Never let its scroll offset choose the collapsed preview.
                        Box(Modifier.alpha(0f)) { inner() }
                        val first = value.lineSequence().first()
                        Box(Modifier.clearAndSetSemantics {}) {
                            Words(if (first.length < value.length) "$first…" else first, 16, lines = 1)
                        }
                    } else inner()
                }
                end()
            }
        }
        if (capture) {
            // A restored draft or incoming share starts at the end. Keep the IME's
            // selection and composing range through the user's own edits.
            var local by remember { mutableStateOf(TextFieldValue()) }
            val draft = if (focused && local.text == value) local else TextFieldValue(value, TextRange(value.length))
            SideEffect { local = draft }
            BasicTextField(draft, { next ->
                local = next
                if (next.text != value) edit(next.text)
            }, field, enabled = enabled, textStyle = type(16, colors.ink), cursorBrush = SolidColor(colors.acc),
                keyboardOptions = options, keyboardActions = actions, maxLines = if (focused) 3 else 1, decorationBox = decoration)
        } else {
            BasicTextField(value, edit, field, enabled = enabled, textStyle = type(16, colors.ink), cursorBrush = SolidColor(colors.acc),
                visualTransformation = if (password) PasswordVisualTransformation() else VisualTransformation.None,
                keyboardOptions = options, keyboardActions = actions, singleLine = !multiline, maxLines = if (multiline) 6 else 1,
                decorationBox = decoration)
        }
    }
}

@Composable
internal fun SelectField(label: String, value: String, enabled: Boolean = true, icon: Mark = Mark.Down, private: Boolean = false, minHeight: Dp = target, click: () -> Unit) {
    if (label.isNotEmpty()) { Words(label, 13, colors.mute); Space(5) }
    Line(Modifier.fillMaxWidth().heightIn(min = minHeight).clip(control).border(1.dp, colors.edge, control)
        .clickable(enabled, role = Role.Button, onClick = click).padding(horizontal = 12.dp, vertical = 7.dp)) {
        PrivacyMark(private)
        Words(value, 16, if (enabled) colors.ink else colors.mute, 500, Modifier.weight(1f))
        Glyph(icon, colors.ink, 17)
    }
}

// Sheets can be siblings of the frame. Supply its transient notice above both.
internal val LocalSheetNotice = compositionLocalOf<String?> { null }
// Sheets may be siblings of the frame or layered (a form over an item).
internal val LocalOpenSheets = staticCompositionLocalOf { mutableIntStateOf(0) }

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun Sheet(
    close: () -> Unit, detail: Boolean = false, busy: Boolean = false,
    scroll: ScrollState = rememberScrollState(), problem: String? = null,
    notice: String? = if (detail) LocalSheetNotice.current else null,
    undo: (() -> Unit)? = null, top: Dp? = if (detail) 64.dp else null,
    footer: @Composable () -> Unit = {},
    choices: (@Composable () -> Unit)? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    val open = LocalOpenSheets.current
    DisposableEffect(open) {
        open.intValue++
        onDispose { open.intValue-- }
    }
    val canClose by rememberUpdatedState(!busy)
    val state = rememberModalBottomSheetState(skipPartiallyExpanded = true, confirmValueChange = { it != androidx.compose.material3.SheetValue.Hidden || canClose })
    val shape = RoundedCornerShape(18.dp, 18.dp, if (detail) 0.dp else 18.dp, if (detail) 0.dp else 18.dp)
    ModalBottomSheet(
        onDismissRequest = { if (canClose) close() }, sheetState = state, dragHandle = null,
        shape = androidx.compose.ui.graphics.RectangleShape, containerColor = Color.Transparent,
        scrimColor = shade.copy(alpha = if (detail) .54f else .64f),
        // Both themes have a dark scrim behind the transparent dialog bars.
        properties = ModalBottomSheetProperties(isAppearanceLightStatusBars = false, isAppearanceLightNavigationBars = false),
        contentWindowInsets = { WindowInsets(0) },
    ) {
        Column(Modifier.fillMaxWidth().dismissOutsideFields().sheetHeight(top)
            .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal))
            .navigationBarsPadding().padding(if (detail) 0.dp else 6.dp).testTag("sheet").clip(shape)
            .background(colors.panel).then(if (detail) Modifier.border(1.dp, colors.line, shape) else Modifier)) {
            val body = Modifier.weight(1f, fill = top != null).fillMaxWidth()
            if (detail) {
                Box(body) {
                    Column(Modifier.fillMaxSize().verticalScroll(scroll)
                        .padding(start = 21.dp, end = 21.dp, top = 18.dp, bottom = pageTail), content = content)
                    val message = problem ?: notice
                    if (message != null || undo != null) FloatingTools(Modifier.align(Alignment.BottomStart).testTag("sheet-tools"), undo, message) {
                        if (message != null) key(message) {
                            Words(message, 14, if (problem == null) colors.ink else colors.warn, 500,
                                Modifier.weight(1f, fill = false).messagePill(if (problem == null) colors.soft else colors.warnBg)
                                    .padding(horizontal = 12.dp, vertical = 4.dp).wrapContentHeight()
                                    .verticalScroll(rememberScrollState()).semantics { liveRegion = LiveRegionMode.Polite })
                        }
                    }
                }
            } else if (choices == null) {
                Column(body.verticalScroll(scroll).padding(horizontal = gutter, vertical = 18.dp), content = content)
            } else BoxWithConstraints(body.padding(start = gutter, end = gutter, top = 18.dp)) {
                // The IME can leave less space than the form itself needs. Allow
                // its top fields to scroll out, keeping room for three short rows.
                val fieldsHeight = maxHeight - minOf(183.dp, maxHeight * .5f)
                Column {
                    Column(Modifier.fillMaxWidth().heightIn(max = fieldsHeight).verticalScroll(scroll), content = content)
                    choices()
                }
            }
            if (!detail && problem != null) Box(Modifier.heightIn(max = 92.dp).verticalScroll(rememberScrollState())) { Problem(problem) }
            // Keep the IME in place through pointer-up on a pinned action.
            Column(Modifier.fillMaxWidth().keepFieldFocus().testTag("sheet-actions")) { footer() }
        }
    }
}

@Composable
private fun Modifier.sheetHeight(top: Dp?): Modifier {
    // Material has already taken the IME out of the available height. Subtract the
    // same top gap on every measure, including intermediate keyboard insets. Only
    // the bottom of the scroll viewport moves. Static pickers can wrap their rows.
    val bars = WindowInsets.statusBars.union(WindowInsets.displayCutout)
    val screen = androidx.compose.ui.platform.LocalConfiguration.current.screenHeightDp.dp
    val maxGap = if (screen < 520.dp) 36.dp else screen * .38f
    return layout { child, bounds ->
        val gap = maxOf(bars.getTop(this), minOf(maxGap, top ?: 0.dp).roundToPx())
        val height = (bounds.maxHeight - gap).coerceAtLeast(0)
        val sheet = child.measure(bounds.copy(minHeight = if (top == null) 0 else height, maxHeight = height))
        layout(sheet.width, sheet.height) { sheet.place(0, 0) }
    }
}

@Composable
internal fun FormActions(
    submit: String, cancel: () -> Unit, enabled: Boolean, canCancel: Boolean = true, minSize: Dp = target,
    restored: Boolean = false, apply: () -> Unit,
) {
    Rule()
    Box(Modifier.padding(horizontal = gutter, vertical = 10.dp)) {
        ActionRow {
            val size = if (restored) maxOf(48.dp, minSize) else minSize
            val button = Modifier.sizeIn(minWidth = size, minHeight = size)
            Button(if (restored) "Discard" else "Cancel", button, enabled = canCancel, click = cancel)
            Button(submit, button, filled = true, enabled = enabled, click = apply)
        }
    }
}

@Composable
internal fun SheetTitle(title: String, close: () -> Unit, size: Dp = target) {
    Line(Modifier.fillMaxWidth()) {
        Title(title, 21, Modifier.weight(1f))
        TapIcon(Mark.Close, "Close", size = size, click = close)
    }
    Space(12)
}

@Composable
internal fun PairChoice(label: String, first: String, second: String, secondChosen: Boolean, choose: (Boolean) -> Unit) {
    Words(label, 13, colors.mute)
    Space(5)
    Segment(listOf(first, second), if (secondChosen) 1 else 0) {
        if ((it == 1) != secondChosen) choose(it == 1)
    }
}

@Composable
internal fun Picker(label: String, value: String, options: List<String>, searchable: Boolean = false, choose: (String) -> Unit) {
    var open by remember { mutableStateOf(false) }
    SelectField(label, value, options.isNotEmpty(), minHeight = if (searchable) 48.dp else target) { open = true }
    if (!open) return
    if (!searchable) {
        Sheet({ open = false }) {
            SheetTitle(label, { open = false })
            LazyColumn(Modifier.heightIn(max = (androidx.compose.ui.platform.LocalConfiguration.current.screenHeightDp * .7f).dp)) {
                items(options) { option ->
                    ChoiceLine(option, selected = option == value) { open = false; choose(option) }
                }
            }
        }
        return
    }
    var filter by remember { mutableStateOf("") }
    val query = filter.trim().replace('_', ' ')
    val matches = if (query.isEmpty()) options else options.filter { it.replace('_', ' ').contains(query, ignoreCase = true) }
    Sheet({ open = false }, top = 64.dp, choices = {
        LazyColumn(Modifier.fillMaxWidth().keepFieldFocus()) {
            if (matches.isEmpty()) item { Empty("No matches.") }
            items(matches) { option ->
                ChoiceLine(option, selected = option == value) { open = false; choose(option) }
            }
        }
    }) {
        SheetTitle(label, { open = false }, size = 48.dp)
        Input("Filter", filter, { filter = it }, hint = "Filter", showLabel = false)
        Space(8)
    }
}

@Composable
internal fun PrivacyMark(private: Boolean) {
    if (private) Glyph(Mark.Lock, size = 15, label = "Private")
}

@Composable
internal fun ChoiceLine(label: String, meta: String? = null, selected: Boolean = false, private: Boolean = false, click: () -> Unit) {
    Line(Modifier.fillMaxWidth().heightIn(min = 50.dp).clip(control)
        .background(if (selected) colors.tint else Color.Transparent)
        .semantics { this.selected = selected }.clickable(role = Role.Button, onClick = click).padding(10.dp)) {
        PrivacyMark(private)
        Column(Modifier.weight(1f)) {
            Words(label, 15, if (selected) colors.acc else colors.ink, 500)
            meta?.let { Words(it, 13, colors.mute) }
        }
        if (selected) Glyph(Mark.Check, colors.acc)
    }
}
