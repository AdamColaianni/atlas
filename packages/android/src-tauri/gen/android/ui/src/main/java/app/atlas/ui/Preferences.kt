package app.atlas.ui

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp

// The address and limit stay inline. While editing, lend just that field's
// actions to the frame so they cannot scroll away or sit under Undo.
internal typealias SettingsButtons = @Composable () -> Unit
internal val LocalSettingsButtons = staticCompositionLocalOf<MutableState<SettingsButtons?>> { mutableStateOf(null) }

@Composable
internal fun PreferenceEditor(
    changed: Boolean, buttons: SettingsButtons, field: @Composable () -> Unit,
) {
    val slot = LocalSettingsButtons.current
    val current by rememberUpdatedState(buttons)
    var focused by remember { mutableStateOf(false) }
    val pinned = focused && WindowInsets.ime.getBottom(LocalDensity.current) > 0
    if (pinned) DisposableEffect(slot) {
        val row: SettingsButtons = { current() }
        slot.value = row
        onDispose { if (slot.value === row) slot.value = null }
    }
    Column(Modifier.onFocusChanged { focused = it.hasFocus }.revealField(pinned, pageTail).padding(12.dp)) {
        field()
        if (changed && !pinned) { Space(8); buttons() }
    }
}

internal const val OPEN_NEW_ITEM = "openNewItem"

internal data class PreferencesState(
    val host: View<HostConnection>, val connection: Connection, val dark: Boolean,
    val saving: Boolean = false, val error: String? = null,
    val addressDraft: String? = null, val onDraft: (String?) -> Unit = {},
    val openNew: Boolean = false, val onOpenNew: (Boolean) -> Unit = {},
)

@Composable
internal fun PreferencesScreen(
    state: PreferencesState, reload: () -> Unit, server: (String) -> Unit, token: (String) -> Unit,
    theme: (Boolean) -> Unit, limit: @Composable () -> Unit = {}, extra: @Composable () -> Unit = {}, devices: @Composable () -> Unit = {},
) {
    val focus = LocalFocusManager.current
    Column(Modifier.fillMaxSize()) {
        Column(Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()).padding(pagePadding)) {
            Title("Settings")
            Space(16)
            Panel {
                PanelHead("Connection", icon = Mark.Link) {
                    val connected = state.connection.label == "Connected"
                    Line(Modifier.widthIn(max = 146.dp), 5) {
                        Glyph(if (connected) Mark.Check else Mark.Offline, colors.acc, 17)
                        Words(state.connection.label, 14, colors.acc, 500)
                    }
                }
                Loaded(state.host, reload) { host ->
                    val saved = host.serverUrl.orEmpty()
                    val restored = remember(saved) { state.addressDraft != null }
                    var address by remember(saved) { mutableStateOf(state.addressDraft ?: saved) }
                    var replacing by remember(saved) { mutableStateOf(false) }
                    val changed = address.trim() != saved
                    fun edit(value: String) {
                        address = value
                        state.onDraft(value.takeUnless { it == saved })
                    }
                    fun save() {
                        if (changed && !state.saving) { focus.clearFocus(); server(address.trim()) }
                    }
                    PreferenceEditor(address != saved, buttons = {
                        ActionRow {
                            Button(if (restored) "Discard" else "Cancel", enabled = !state.saving) { edit(saved); focus.clearFocus() }
                            Button("Save address", filled = true, enabled = changed && !state.saving, click = ::save)
                        }
                    }) {
                        Input("Server address", address, ::edit, hint = "https://", keyboard = KeyboardType.Uri,
                            enabled = !state.saving, submit = ::save)
                    }
                    Rule()
                    Line(Modifier.padding(12.dp)) {
                        Column(Modifier.weight(1f)) {
                            Words("Device token")
                            Words(if (host.tokenSet) "••••••••••••" else if (saved.isEmpty()) "Save the server address first." else "Not set", 13, colors.mute)
                        }
                        Button(if (host.tokenSet) "Replace…" else "Set token…", enabled = saved.isNotEmpty() && !changed && !state.saving) {
                            focus.clearFocus()
                            replacing = true
                        }
                    }
                    if (replacing) {
                        // Kept in memory only, for exactly the lifetime of this sheet.
                        var secret by remember { mutableStateOf("") }
                        var submitted by remember { mutableStateOf(false) }
                        val request = remember { FocusRequester() }
                        LaunchedEffect(state.saving, submitted) {
                            if (submitted && !state.saving && state.error == null) replacing = false
                        }
                        fun cancel() { if (!state.saving) replacing = false }
                        fun applyToken() {
                            if (!state.saving && secret.isNotBlank()) {
                                submitted = true
                                token(secret.trim())
                            }
                        }
                        Sheet(::cancel, busy = state.saving, problem = state.error.takeIf { submitted }, top = 140.dp, footer = {
                            FormActions(if (host.tokenSet) "Replace token" else "Save token", ::cancel,
                                !state.saving && secret.isNotBlank(), !state.saving, apply = ::applyToken)
                        }) {
                            Title(if (host.tokenSet) "Replace device token" else "Set device token", 21)
                            Space(12)
                            Words("Use the token for this device on $saved.", color = colors.mute)
                            Space(12)
                            Input("New token", secret, { secret = it }, Modifier.focusRequester(request),
                                keyboard = KeyboardType.Password, enabled = !state.saving, submit = ::applyToken)
                            LaunchedEffect(Unit) { request.requestFocus() }
                        }
                    }
                }
            }
            if (state.host is View.Loading) return@Column
            Space(16)
            Panel {
                PanelHead("Preferences", icon = Mark.Settings)
                Column(Modifier.fillMaxWidth().heightIn(min = 73.dp)) { limit() }
                Column(Modifier.padding(12.dp)) {
                    PairChoice("Theme", "Light", "Dark", state.dark, theme)
                }
                SwitchLine("Open the new item after placing a thought", state.openNew,
                    modifier = Modifier.padding(horizontal = 12.dp).heightIn(min = 48.dp), fill = true, change = state.onOpenNew)
                extra()
            }
            devices()
        }
        if (state.saving) Empty("Saving…")
        (state.host as? View.Ready)?.stale?.let { Problem(it, reload) }
        state.error?.let { Problem(it) }
    }
}
