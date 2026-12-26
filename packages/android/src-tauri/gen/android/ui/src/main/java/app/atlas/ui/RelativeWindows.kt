package app.atlas.ui

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.setValue
import java.time.LocalDate
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.distinctUntilChangedBy
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.onStart
import kotlinx.coroutines.flow.transform

/** A window that counts back from another thing's date, for an item's sheet and for a project's settings. */

private const val DAYS = "days"
private const val ANCHOR = "anchorId"

/** What is typed for such a window and not set, by the thing it is for. Read in a composable, it is drawn again when it changes. */
internal class RelativeDrafts(private val forms: FormDrafts) {
    private var changes by mutableIntStateOf(0)

    fun of(nodeId: String): RelativeDraft? = changes.let { forms.of(FormKey.relative(nodeId))?.values?.let { RelativeDraft(it[DAYS].orEmpty(), it[ANCHOR]) } }

    fun keep(nodeId: String, draft: RelativeDraft?) {
        val key = FormKey.relative(nodeId)
        if (draft == null) forms.drop(key)
        else forms.keep(key) { it.copy(values = buildMap { put(DAYS, draft.days); draft.anchorId?.let { id -> put(ANCHOR, id) } }) }
        changes++
    }

    /** The window was set. What was typed since stays. */
    fun set(nodeId: String, choice: WindowChoice) {
        val draft = of(nodeId) ?: return
        if (choice.kind == "relative" && draft.days.toIntOrNull() == choice.days && draft.anchorId == choice.value) keep(nodeId, null)
    }

    /** The draft as `Schedule` takes it. */
    fun into(schedule: ScheduleState, nodeId: String) = schedule.copy(relativeDraft = of(nodeId), onRelativeDraft = { keep(nodeId, it) })
}

/**
 * What such a window can count back from: whatever core flags after today, a
 * deadline or a date item's date. Before an earlier date it would have ended
 * already. Empty until it is read, and null when it cannot be.
 */
@OptIn(ExperimentalCoroutinesApi::class)
internal fun Atlas.anchors(): Flow<List<EntryLine>?> = rows.map { (it as? View.Ready)?.data?.format }.distinctUntilChangedBy { it?.today }.flatMapLatest<Format?, List<EntryLine>?> { format ->
    if (format == null) return@flatMapLatest flowOf(emptyList())
    reads.watch(PlanQueries.flagsFrom(LocalDate.parse(format.today).plusDays(1))).flatMapLatest { flags ->
        val runs = flags.data.orEmpty().map { it.nodeId }.distinct().chunked(AreaQueries.NODES_AT_ONCE)
        val nodes = if (runs.size < 2) reads.nodes(runs.firstOrNull().orEmpty()) else combine(runs.map(reads::nodes)) { found ->
            ReadState(if (found.any { it.data == null }) null else found.fold(emptyMap<String, Node>()) { all, one -> all + one.data!! }, found.firstNotNullOfOrNull { it.error })
        }
        nodes.map { flags to it }
    }.transform { (flags, nodes) ->
        val dated = flags.data
        val known = nodes.data
        if (dated != null && known != null) emit(dated.mapNotNull { flag -> known[flag.nodeId]?.let { anchorOf(flag, it, format) } })
        else if (flags.error != null || nodes.error != null) emit(null)
    }
}.onStart { emit(emptyList()) }.distinctUntilChanged()

/** Core counts back from the deadline of a thing that has one, and not from the date of a date item then (`anchorDateOf`). */
private fun anchorOf(flag: DateFlag, node: Node, format: Format): EntryLine? {
    val deadline = flag.kind == "deadline"
    if (!deadline && (flag.itemType == "person" || node.deadline != null)) return null
    if (flag.repeats != null && flag.date != node.dated?.date) return null
    val label = when {
        !deadline -> ""
        flag.itemType == "routine" -> "Next due "
        else -> "Deadline "
    }
    return EntryLine(node.id, node.title, "$label${format.date(flag.date)} · ${ReviewWords.home(node)}",
        private = flag.private, yearlyLabel = if (flag.repeats == "yearly") yearlyLabel(flag.itemType) else null)
}

/** The window a thing has now, when it is such a one. `anchor` is null while it is not read. */
internal fun relativeOf(node: Node, anchor: Node?): WindowChoice? = node.relativeDays?.takeIf { node.windowKind == "relative" }?.let { days ->
    WindowChoice("$days ${if (days == 1) "day" else "days"} before ${anchor?.title ?: "a date"}", "relative", anchor?.id.orEmpty(), days)
}
