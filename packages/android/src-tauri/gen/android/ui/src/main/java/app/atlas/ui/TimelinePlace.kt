package app.atlas.ui

import android.content.Context
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.*
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest

/** Where the timeline was left: a section by its name, the row in it (0 is its heading), and how much of that row was past the top, in pixels. A row's number means nothing on another day, or after a change elsewhere. */
internal data class TimelinePlace(val section: String, val row: Int, val past: Int)

private const val TOOLS = "tools"
private const val FINISHED = "finished"

/** How many rows of the list each section takes, as `TimelineScreen` lays them out. */
private fun TimelineState.sections(history: Boolean, expanded: Set<String>): List<Pair<String, Int>> = buildList {
    add(TOOLS to 1)
    for (month in listOf(Month("Overdue", overdue), Month("Slipped", slipped)) + months) {
        val parts = month.displayCount(month.name in expanded)
        if (parts > 0) add(month.name to 1 + parts)
    }
    if (months.isEmpty()) add("nothing" to 1)
    if (finished.isNotEmpty()) add(FINISHED to if (history) 1 + historyLines.size else 1)
    for (month in past) {
        val name = "past-${month.name}"
        val parts = month.displayCount(name in expanded)
        if (parts > 0) add(name to 1 + parts)
    }
    if (earlier != null) add("earlier" to 1)
}

internal fun TimelineState.placeAt(index: Int, past: Int, history: Boolean, expanded: Set<String> = emptySet()): TimelinePlace {
    var left = index
    for ((section, rows) in sections(history, expanded)) {
        if (left < rows) return TimelinePlace(section, left, past)
        left -= rows
    }
    return TimelinePlace(TOOLS, 0, 0)
}

/** The row of the list to begin at, and how far past its top. Null when its section is gone: a month that is over, say. */
internal fun TimelineState.indexOf(place: TimelinePlace, history: Boolean, expanded: Set<String> = emptySet()): Pair<Int, Int>? {
    var before = 0
    for ((section, rows) in sections(history, expanded)) {
        if (section == place.section) return if (place.row < rows) before + place.row to place.past else before + rows - 1 to 0
        before += rows
    }
    return null
}

/** Restore the dates before subscribing, so even the first list contains the saved section. */
@Composable
internal fun RestoreRange(planning: Planning, restore: Boolean) {
    val kept = LocalContext.current.getSharedPreferences("timeline", Context.MODE_PRIVATE)
    if (!planning.initialized) {
        if (restore) {
            fun date(key: String) = dayOrNull(kept.getString(key, null))?.takeIf { it.year in 1..9999 }
            planning.pastStart.value = date("pastStart")
            planning.areaStart.value = date("areaStart")
            planning.byArea = kept.getBoolean("byArea", false)
        }
        planning.initialized = true
    }
    val past by planning.pastStart.collectAsStateWithLifecycle()
    val area by planning.areaStart.collectAsStateWithLifecycle()
    val byArea = planning.byArea
    LaunchedEffect(past, area, byArea) {
        kept.edit().putString("pastStart", past?.toString()).putString("areaStart", area?.toString())
            .putBoolean("byArea", byArea).apply()
    }
}

/**
 * Keeps where the timeline is, on this phone and not synced, as the web app
 * does (`useTimelineRange`). When Settings says "Where I left it", its first
 * opening in this run of the app is there. Call it before `TimelineScreen`,
 * so that its first picture is the right one.
 */
@Composable
internal fun KeepPlace(planning: Planning, state: TimelineState, scroll: LazyListState, sections: State<Set<String>>) {
    val kept = LocalContext.current.getSharedPreferences("timeline", Context.MODE_PRIVATE)
    val opens by planning.opens.collectAsStateWithLifecycle()
    if (opens != null && !planning.placed) {
        planning.placed = true
        val section = kept.getString("section", null)
        if (opens == "last" && section != null) {
            val place = TimelinePlace(section, kept.getInt("row", 0), kept.getInt("past", 0))
            if (section == FINISHED && place.row > 0) planning.history.value = true
            state.indexOf(place, planning.history.value)?.let { (index, past) -> scroll.requestScrollToItem(index, past) }
        }
    }
    val now by rememberUpdatedState(state)
    fun keep(leaving: Boolean = false) {
        if (!planning.placed) return
        val place = now.placeAt(scroll.firstVisibleItemIndex, scroll.firstVisibleItemScrollOffset, planning.history.value, sections.value)
        // The scroll state outlives the visit, while the expanded sections do not.
        if (leaving && sections.value.isNotEmpty()) {
            now.indexOf(place, planning.history.value)?.let { (index, past) -> scroll.requestScrollToItem(index, past) }
        }
        kept.edit().putString("section", place.section).putInt("row", place.row).putInt("past", place.past).apply()
    }
    LaunchedEffect(scroll) {
        snapshotFlow { scroll.firstVisibleItemIndex to scroll.firstVisibleItemScrollOffset }.collectLatest {
            delay(300)
            keep()
        }
    }
    DisposableEffect(scroll) { onDispose { keep(leaving = true) } }
}
