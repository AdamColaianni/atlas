package app.atlas.ui

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** What the engine answers, as far as these screens use it (`packages/core/src/types.ts` and `queries.ts`). Nothing else is named here. */

@Serializable
data class Node(
    val id: String,
    val kind: String,
    val title: String,
    val areaId: String,
    val areaTitle: String,
    val topicId: String? = null,
    val topicTitle: String? = null,
    val address: String = "",
    val isProject: Boolean? = null,
    val defaultType: String? = null,
    val itemType: String? = null,
    val fields: JsonObject = JsonObject(emptyMap()),
    val status: String? = null,
    val windowKind: String? = null,
    val periodId: String? = null,
    val relativeDays: Int? = null,
    val relativeTo: String? = null,
    val effectiveStart: String? = null,
    val effectiveEnd: String? = null,
    val inheritedWindow: Inherited? = null,
    /** Its own window reaches outside its topic's: a warning, never a refusal. */
    val windowOutsideTopic: Boolean = false,
    val deadline: String? = null,
    val repeatCount: Int = 0,
    /** The slips that were answered. One that is not answered yet is `slipped`. */
    val slipCount: Int = 0,
    val privacy: String? = null,
    val effectivePrivacy: String = "any",
    val archivedAt: String? = null,
    /** Archived itself, or inside something archived. */
    val isArchived: Boolean = false,
    val slipped: Boolean = false,
    val overdue: Boolean = false,
    val lastDoneAt: String? = null,
    val body: String? = null,
    val rhythmStep: RhythmStep? = null,
    val dated: Dated? = null,
)

@Serializable
data class RhythmStep(val unit: String, val count: Int)

@Serializable
data class Dated(val date: String, val repeats: String?, val next: String?)

@Serializable
data class Inherited(val start: String, val end: String)

@Serializable
data class Thought(val id: String, val text: String, val capturedAt: String, val privacy: String? = null, val note: String? = null, /** `inbox`, `resolved`, or `trashed`. */ val status: String? = null, val trashedAt: String? = null)

@Serializable
data class Period(val id: String, val title: String, val startDate: String, val endDate: String, val archivedAt: String? = null)

@Serializable
data class Settings(val timezone: String, val today: String)

@Serializable
data class ListEntry(val nodeId: String)

@Serializable
class DoNextMark(val nodeId: String, @SerialName("note") private var mark: String? = null) {
    // Only the engine's mark belongs in the last-screen file.
    init { if (mark != PULLED_FORWARD) mark = null }
    val pulledForward get() = mark != null
}

@Serializable
data class DoNextEntry(val entry: DoNextMark, val node: Node)

@Serializable
data class Candidates(val openWindows: List<Node>, val slipped: List<Node>, val oftenRepeated: List<Node>)

@Serializable
data class DoNext(val limit: Int, val over: Int, val entries: List<DoNextEntry>, val candidates: Candidates, val slipsBeforeAsking: Int)

@Serializable
data class AreaSummary(val area: Node)

@Serializable
data class TopicInTree(val topic: Node)

@Serializable
data class AreaTree(val area: Node, val topics: List<TopicInTree>)

@Serializable
data class Match(val node: Node, val reason: String, val done: Boolean = false, val doneAt: String? = null, val archived: Boolean = false)

@Serializable
data class InboxMatch(val thoughtId: String, val closest: Match? = null)

@Serializable
data class LoggedEvent(val entityId: String)

@Serializable
data class HostConnection(val serverUrl: String? = null, val tokenSet: Boolean = false)

/** The parts of operations' results that are looked at. */
@Serializable
data class OperationAnswer(val thought: Thought? = null, val node: Node? = null, val wasDone: Boolean = false, val addedToDoNext: Boolean? = null)

/** The reads these screens make. */
object Queries {
    val settings = Query("getSettings", null, Settings.serializer())
    val periods = Query("listPeriods", buildJsonObject { put("includeArchived", true) }, ListSerializer(Period.serializer()))
    val doNext = Query("getDoNext", null, DoNext.serializer())
    val overdue = Query("listOverdue", null, ListSerializer(Node.serializer()))
    val areas = Query("listAreas", null, ListSerializer(AreaSummary.serializer()))
    val inbox = Query("listInbox", null, ListSerializer(Thought.serializer()))

    /** What falls on each coming day, for the daily notification. No screen waits for it, so it does not go with a tap. */
    internal val dueDays = Query("getDueDays", null, DueDays.serializer(), later = true)

    /** The engine answers for this many thoughts of the Inbox at a time (core's `INBOX_MATCHES_LIMIT`). */
    const val INBOX_RUN = 200
    fun inboxMatches(run: Int) = Query("findInboxMatches", buildJsonObject { put("offset", run * INBOX_RUN) }, ListSerializer(InboxMatch.serializer()))
    fun areaTree(areaId: String) = Query("getAreaTree", buildJsonObject { put("areaId", areaId) }, AreaTree.serializer())
    fun matches(text: String?, thoughtId: String?) = Query(
        "findMatches",
        buildJsonObject {
            if (thoughtId != null) put("thoughtId", thoughtId) else put("text", text)
            put("limit", 6)
        },
        ListSerializer(Match.serializer()),
    )

    /** The rows an operation wrote, in one table or in all, from the copy's log. */
    fun written(opId: String, entity: String? = null) = Query("listVisibleEvents", buildJsonObject { put("opId", opId); if (entity != null) put("entity", entity); put("limit", 5000) }, ListSerializer(LoggedEvent.serializer()))
}

/** What core puts in the place of an erased text (`SCRUBBED_MARK`). */
const val ERASED = "[scrubbed]"

/** The note on a Do next entry whose window has not opened (`PULLED_FORWARD`). */
const val PULLED_FORWARD = "pulled forward"

/** The types a new item can have (core's `itemTypeSchema`), in its order. */
val ITEM_TYPES = listOf("task", "routine", "fact", "link", "person", "date", "idea", "keepsake", "file", "secret_pointer")
