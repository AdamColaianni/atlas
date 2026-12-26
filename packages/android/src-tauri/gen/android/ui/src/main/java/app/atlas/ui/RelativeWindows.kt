package app.atlas.ui

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.onStart
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.builtins.ListSerializer

/** A window that counts back from another thing's date, for an item's sheet and for a project's settings. */

internal const val DAYS = "days"
private const val ANCHOR = "anchorId"

/** What is typed for such a window and not set, by the thing it is for. Read in a composable, it is drawn again when it changes. */
internal class RelativeDrafts(private val forms: FormDrafts) {
    private var changes by mutableIntStateOf(0)

    fun of(nodeId: String, before: Map<String, String> = emptyMap()): RelativeDraft? = changes.let {
        forms.of(FormKey.relative(nodeId))?.values?.let { values ->
            val now = before + values
            RelativeDraft(now[DAYS].orEmpty(), now[ANCHOR]?.ifEmpty { null })
        }
    }

    fun keep(nodeId: String, draft: RelativeDraft?, before: Map<String, String> = emptyMap()) {
        val key = FormKey.relative(nodeId)
        if (draft == null) forms.drop(key)
        else forms.keep(key, before) {
            it.copy(values = typedIn(before, mapOf(DAYS to draft.days, ANCHOR to draft.anchorId.orEmpty())))
        }
        changes++
    }

    /** The window was set. What was typed since stays. */
    fun set(nodeId: String, choice: WindowChoice) {
        val fields = forms.of(FormKey.relative(nodeId))?.values ?: return
        if (choice.kind == "relative" && (DAYS !in fields || fields[DAYS]?.toIntOrNull() == choice.days) &&
            (ANCHOR !in fields || fields[ANCHOR] == choice.value)) keep(nodeId, null)
    }

    /** The draft as `Schedule` takes it. */
    fun into(schedule: ScheduleState, nodeId: String): ScheduleState {
        val selected = schedule.selected?.takeIf { it.kind == "relative" }
        val before = mapOf(DAYS to selected?.days?.toString().orEmpty(), ANCHOR to selected?.value.orEmpty())
        return schedule.copy(relativeDraft = of(nodeId, before), review = forms.review(FormKey.relative(nodeId), before),
            onRelativeDraft = { keep(nodeId, it, before) })
    }
}

@Serializable
internal data class WindowAnchor(val node: Node, val date: String, val kind: String)

internal val usedAnchors = Query("listWindowAnchors", buildJsonObject { put("inUse", true) }, ListSerializer(WindowAnchor.serializer()))
private val anchorsQuery = Query("listWindowAnchors", null, ListSerializer(WindowAnchor.serializer()))

/** Core picks the dates. The sheet leaves out the thing being scheduled. */
internal fun Atlas.anchors(): Flow<List<EntryLine>?> = combine(rows, reads.watch(anchorsQuery)) { rows, read ->
    val format = (rows as? View.Ready)?.data?.format
    when {
        read.error != null && read.data == null -> null
        format == null -> emptyList()
        else -> read.data.orEmpty().map { (node, date, kind) ->
            val label = when {
                kind != "deadline" -> ""
                node.itemType == "routine" -> "Next due "
                else -> "Deadline "
            }
            EntryLine(node.id, node.title, "$label${format.date(date)} · ${ReviewWords.home(node)}",
                private = node.effectivePrivacy == "none", yearlyLabel = node.yearlyLabel)
        }
    }
}.onStart { emit(emptyList()) }.distinctUntilChanged()

/** The window a thing has now, when it is such a one. `anchor` is null while it is not read. */
internal fun relativeOf(node: Node, anchor: Node?): WindowChoice? = node.relativeDays?.takeIf { node.windowKind == "relative" }?.let { days ->
    WindowChoice("$days ${if (days == 1) "day" else "days"} before ${anchor?.title ?: "a date"}", "relative", anchor?.id ?: node.relativeTo.orEmpty(), days)
}
