package app.atlas.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.layout
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.compose.rememberLifecycleOwner
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.StateFlow

/**
 * A place something was followed from, as it was left. It holds ids and nothing the user wrote, but for the words of a search.
 * `id` names the screen that was drawn there, which waits with its scroll position and what was unfolded in it.
 */
internal class Stop(val id: Int, val page: Destination, val query: String?, val areas: AreasPlace, val lists: ListsSpot, val planning: PlanSpot, /** The sheet the link was in. */ val sheet: Opened?)

/**
 * Where the user came from, newest last: Android Back returns along it, one place at a press. Following something adds to it.
 * Choosing a destination in the navigation clears it. In memory only: it is never logged or written.
 */
internal class Trail {
    private val stops = mutableStateListOf<Stop>()
    private var ids = 0

    /** The current screen. */
    var here by mutableIntStateOf(0)
        private set

    /** The screen before it, which stays up until the new one has something to show. */
    var waiting by mutableStateOf<Int?>(null)
        private set

    /** How often the user has come back. */
    var returns by mutableIntStateOf(0)
        private set

    val places: List<Stop> get() = stops
    val isEmpty get() = stops.isEmpty()

    /** `reads`: the new screen has to be read first. */
    fun follow(reads: Boolean, from: (id: Int) -> Stop) {
        stops += from(here)
        waiting = here.takeIf { reads }
        here = ++ids
    }

    /** The place to return to, which is off the trail then. Null when there is none. */
    fun back(): Stop? = stops.removeLastOrNull()?.also {
        here = it.id
        waiting = null
        returns++
    }

    fun clear() {
        stops.clear()
        waiting = null
    }

    fun ready() {
        waiting = null
    }

    /** Whether this screen is current or can be come back to. */
    fun holds(id: Int) = id == here || stops.any { it.id == id }
}

/** The screen something is drawn on. Outside the trail there is only the current one. */
internal data class Station(val id: Int = 0, /** It is the current one. */ val here: Boolean = true, /** The one before it is still up. */ val waits: Boolean = false, val trail: Trail? = null) {
    val gone get() = trail?.holds(id) == false
}

internal val LocalStation = compositionLocalOf { Station() }

/** How long the screen before stays up at most. */
private const val WAIT_MS = 400L

/**
 * The current screen and, under it, those the user can come back to. These stay composed and are not measured, drawn, or
 * read out, so on return the first frame is what was left: the scroll position, what was unfolded, all of it.
 */
@Composable
internal fun Stations(trail: Trail, page: Destination, query: String?, screen: @Composable (Destination, String?) -> Unit) {
    val waiting = trail.waiting
    LaunchedEffect(waiting) {
        if (waiting == null) return@LaunchedEffect
        delay(WAIT_MS)
        trail.ready()
    }
    val all = trail.places.map { Triple(it.id, it.page, it.query) } + Triple(trail.here, page, query)
    for ((id, of, words) in all) key(id) {
        val here = id == trail.here
        // A screen that is not current hears nothing: not Back, and no change of what it shows.
        val lifecycle = rememberLifecycleOwner(if (here) Lifecycle.State.RESUMED else Lifecycle.State.CREATED)
        CompositionLocalProvider(LocalLifecycleOwner provides lifecycle, LocalStation provides Station(id, here, here && waiting != null, trail)) {
            Box(if (id == (waiting ?: trail.here)) Modifier.fillMaxSize() else Modifier.clearAndSetSemantics {}.layout { _, _ -> layout(0, 0) {} }) { screen(of, words) }
        }
    }
}

/** What it holds now, also in the frame it is come back to in, when nothing has been heard yet. */
@Composable
internal fun <T> StateFlow<T>.current(): T {
    collectAsStateWithLifecycle().value
    return value
}

private class Held<T>(var value: T)

/** On a screen that is not current: what it was when it was left. The adapters know only the current place. */
@Composable
internal fun <T> asLeft(now: T): T {
    val held = remember { Held(now) }
    if (LocalStation.current.here) held.value = now
    return held.value
}

/**
 * What a screen shows. It keeps what it showed while the user is elsewhere, and after the return until its own data is there
 * again. `mine`: `now` is of the current place, and not of the one before. `after` completes the new data with what the
 * last had, where that is still being read. Null while the screen before is still up.
 */
@Composable
internal fun <T> asLeft(now: View<T>, mine: Boolean, after: (now: T, last: T) -> T = { new, _ -> new }): View<T>? {
    val at = LocalStation.current
    val held = remember { Held<View<T>?>(null) }
    val last = held.value
    val ready = mine && now !is View.Loading
    held.value = when {
        !at.here -> last
        last == null -> now.takeIf { ready || !at.waits }
        !ready && last is View.Ready -> last
        last is View.Ready && now is View.Ready -> View.Ready(after(now.data, last.data), now.stale)
        else -> now
    }
    if (at.waits && ready) SideEffect { at.trail?.ready() }
    return held.value
}
