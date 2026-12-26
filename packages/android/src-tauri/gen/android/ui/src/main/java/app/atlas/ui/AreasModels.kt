package app.atlas.ui

import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.put

/** What the engine answers about areas, as far as their screens use it (`packages/core/src/queries.ts`). */

@Serializable
data class AreaNode(
    val id: String,
    val title: String,
    val body: String? = null,
    val areaKind: String? = null,
    val areaState: String? = null,
    val privacy: String? = null,
    val effectivePrivacy: String = "any",
    val archivedAt: String? = null,
    val fields: JsonObject = JsonObject(emptyMap()),
)

/** Core's own counts. Archived topics and items are left out, and `open` counts waiting things too. */
@Serializable
data class AreaCounts(val topics: Int, val items: Int, val open: Int, val scheduled: Int, val slipped: Int)

@Serializable
data class AreaListed(val area: AreaNode, val counts: AreaCounts)

@Serializable
data class AreaItem(val node: Node)

@Serializable
data class AreaTopic(val topic: Node, val items: List<AreaItem>, val archivedItems: List<AreaItem>, val mayBeFinished: Boolean, val links: NodeLinks = NodeLinks())

@Serializable
data class WholeArea(val area: AreaNode, val topics: List<AreaTopic>, val archivedTopics: List<AreaTopic>, val links: NodeLinks = NodeLinks())

@Serializable
data class StoredLink(val id: String, val fromNode: String, val toKind: String, val toRef: String, val label: String? = null)

@Serializable
data class LinkOut(val link: StoredLink, val target: Node? = null)

@Serializable
data class LinkIn(val link: StoredLink, val source: Node)

@Serializable
data class NodeLinks(val outgoing: List<LinkOut> = emptyList(), val incoming: List<LinkIn> = emptyList())

@Serializable
data class WithLinks(val links: NodeLinks, /** What its window counts back from. */ val anchor: Node? = null)

/** What an area's or a topic's settings show of where it came from and what became of it. */
@Serializable
data class NodeSources(
    val thoughts: List<Thought>, val history: List<ItemEvent>, val mergedFrom: List<MergedNode> = emptyList(),
    val routineLog: List<RoutineLogEntry> = emptyList(),
)

object AreaQueries {
    val areas = Query("listAreas", null, ListSerializer(AreaListed.serializer()))
    fun area(id: String) = Query("getAreaTree", buildJsonObject { put("areaId", id) }, WholeArea.serializer())
    fun links(topicId: String) = Query("getNode", buildJsonObject { put("nodeId", topicId) }, WithLinks.serializer())

    /** One read for each topic of the page: they come a moment later, and hold no tap up. */
    fun sources(id: String) = Query("getNode", buildJsonObject { put("nodeId", id) }, NodeSources.serializer(), later = true)

    /** The engine answers for this many at a time (core's `getNodesInputSchema`). */
    const val NODES_AT_ONCE = 500
    fun nodes(ids: List<String>) = Query(
        "getNodes",
        buildJsonObject { put("ids", buildJsonArray { ids.forEach { add(it) } }); put("includeTrashed", true) },
        MapSerializer(String.serializer(), Node.serializer()),
    )
}

/** The topics an area of each kind starts with, in core's order (`STARTER_TOPICS` in `packages/core/src/tree.ts`). No read gives them; `AreasAdapterTest` compares them with the engine's. */
val AREA_STARTERS: Map<String, List<String>> = linkedMapOf(
    "role" to listOf("People", "Schedule", "Admin links", "Money", "Ideas", "To-dos"),
    "asset" to listOf("Schedule", "History", "To buy", "To-dos"),
    "area" to listOf("To schedule", "History", "Facts"),
    "work" to emptyList(),
    "reference" to emptyList(),
    "period" to emptyList(),
)
