package app.atlas.ui

import java.time.LocalDate
import java.time.YearMonth
import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.descriptors.SerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.JsonDecoder
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put

/** What the engine answers about time, as far as the timeline, the periods, and Do next use it. */

/** A node, and when it was finished, which `Node` leaves out. */
@Serializable(with = FinishableReader::class)
data class Finishable(val node: Node, val doneAt: String?)

object FinishableReader : KSerializer<Finishable> {
    override val descriptor: SerialDescriptor = JsonObject.serializer().descriptor
    override fun deserialize(decoder: Decoder): Finishable {
        val from = decoder as JsonDecoder
        val value = from.decodeJsonElement()
        return Finishable(from.json.decodeFromJsonElement(Node.serializer(), value), (value.jsonObject["doneAt"] as? JsonPrimitive)?.contentOrNull)
    }
    override fun serialize(encoder: Encoder, value: Finishable) = throw SerializationException("Only read.")
}

@Serializable
data class DateFlag(
    val kind: String, val date: String, val nodeId: String, val title: String,
    val repeats: String? = null, val itemType: String? = null, val private: Boolean = false,
)

@Serializable
data class TimelineDates(val from: String, val to: String, val flags: List<DateFlag>, val planned: List<Node>, val finished: List<Finishable>, val deadlines: List<Node>)

@Serializable
data class KeptList(val id: String, val kind: String, val periodId: String? = null)

/** Do next's own id, and its entries in order. */
@Serializable
data class NextOrder(val list: KeptList, val entries: List<NextPlace>)

@Serializable
data class NextPlace(val entry: ListEntry)

/** For a topic on a list: how many of its tasks are done. */
@Serializable
data class TopicProgress(val done: Int, val total: Int)

/** "3 of 5 done", or null when there is nothing in it to do. */
internal val TopicProgress.words get() = if (total == 0) null else "$done of $total done"

@Serializable
data class PeriodEntry(val node: Finishable, val bucket: String, val progress: TopicProgress? = null)

@Serializable
data class PeriodContents(val entries: List<PeriodEntry>)

@Serializable
data class NamedNode(val id: String)

@Serializable
data class SingleItemTopic(val topic: NamedNode)

/** An area with more topics than Settings allows before it is worth a split. */
@Serializable
data class CrowdedArea(val area: NamedNode)

@Serializable
data class RoutineCandidate(val node: Finishable)

@Serializable
data class Warnings(val routineCandidates: List<RoutineCandidate>, val crowdedAreas: List<CrowdedArea>, val singleItemTopics: List<SingleItemTopic>)

/** The past side goes two whole months back, as on the web. */
internal fun historyFrom(today: String): LocalDate = LocalDate.parse(today).withDayOfMonth(1).minusMonths(2)

/**
 * The month (`2027-03`) planned work is listed under, by core's rule (`plannedMonthOf` in `packages/core/src/queries.ts`):
 * where its window starts while that is ahead, this month while it is open, and where it ended once it is over. Null when
 * no month lists it by its window: a routine, what takes its dates from its project, and what is under Slipped or Overdue.
 */
internal fun plannedMonth(node: Node, today: String): String? {
    val start = node.effectiveStart ?: return null
    val end = node.effectiveEnd ?: return null
    if (node.itemType == "routine" || node.windowKind == null || node.slipped || end < today && node.overdue) return null
    return (if (start > today) start else if (end < today) end else today).take(7)
}

/** The phone's list has no control for later dates, so it holds them all. */
private const val LAST_DAY = "9999-12-31"

object PlanQueries {
    fun timeline(today: String) = Query("getTimeline", buildJsonObject { put("from", historyFrom(today).toString()); put("to", LAST_DAY) }, TimelineDates.serializer())

    /** The same initial range as Linux. Keep the open-ended agenda separate so
     * loading earlier history cannot move the next yearly dates. */
    fun range(start: LocalDate, end: LocalDate = start.plusMonths(11).minusDays(1)) =
        Query("getTimeline", buildJsonObject {
            put("from", start.toString())
            put("to", end.toString())
        }, TimelineDates.serializer())

    /** Finishes are compared in UTC, so a day more on each side holds every finish of the month in any zone (core's `timelineMonthRange`). */
    fun month(month: YearMonth) = range(month.atDay(1).minusDays(1), minOf(month.atEndOfMonth().plusDays(1), LocalDate.parse(LAST_DAY)))

    val openTasks = Query("listByType", buildJsonObject { put("itemType", "task"); put("includeDone", false) }, ListSerializer(Node.serializer()))

    val slipped = Query("listSlipped", null, ListSerializer(Node.serializer()))
    val nextOrder = Query("getDoNext", null, NextOrder.serializer())
    val lists = Query("listLists", buildJsonObject { put("includeArchived", true) }, ListSerializer(KeptList.serializer()))
    fun list(listId: String) = Query("getList", buildJsonObject { put("listId", listId) }, PeriodContents.serializer())
    val warnings = Query("getWarnings", null, Warnings.serializer())
}
