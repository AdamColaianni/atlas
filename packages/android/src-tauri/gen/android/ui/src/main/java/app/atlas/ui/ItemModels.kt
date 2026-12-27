package app.atlas.ui

import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.Transient
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.descriptors.buildClassSerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.JsonDecoder
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.add

/** What the item and thought sheets read, as far as they use it (`packages/core/src/queries.ts`, `types.ts`, `scrub.ts`, `warnings.ts`). */

/** What a sheet shows of a node beyond a row. */
@Serializable
data class ItemMore(val body: String? = null, val doneAt: String? = null, val windowStart: String? = null)

/** One node, as every row has it and with what only its sheet shows. */
@Serializable(with = ItemNodeReader::class)
data class ItemNode(val node: Node, val more: ItemMore)

object ItemNodeReader : KSerializer<ItemNode> {
    override val descriptor = buildClassSerialDescriptor("app.atlas.ui.ItemNode")
    override fun serialize(encoder: Encoder, value: ItemNode) = error("Nodes are only read.")
    override fun deserialize(decoder: Decoder): ItemNode {
        val from = decoder as JsonDecoder
        val value = from.decodeJsonElement()
        return ItemNode(from.json.decodeFromJsonElement(Node.serializer(), value), from.json.decodeFromJsonElement(ItemMore.serializer(), value))
    }
}

// getNode and getAreaTree return the same links, including the node at the other end.
typealias ItemLink = StoredLink
typealias ItemLinkOut = LinkOut
typealias ItemLinkIn = LinkIn
typealias ItemLinks = NodeLinks

@Serializable
data class MergedNode(
    val node: Node, val mergedAt: String? = null,
    val droppedLinks: List<DroppedLink> = emptyList(),
)

@Serializable
data class DroppedLink(val link: StoredLink, val other: Node? = null)

@Serializable
data class RoutineLogEntry(val doneAt: String)

@Serializable
data class ItemList(val title: String)

@Serializable
data class ItemListed(val list: ItemList)

@Serializable
data class ItemDevice(val name: String)

/** One changed row in the log. `before` and `after` are its columns as stored. */
@Serializable
data class ItemEvent(
    val seq: Long, val at: String, val actor: String, val device: ItemDevice? = null, val batchId: String? = null,
    val opId: String, val op: String, val entity: String, val entityId: String,
    val before: JsonObject? = null, val after: JsonObject? = null,
    val formerNodeId: String? = null,
)

@Serializable
data class ItemDetail(
    val node: ItemNode, val thoughts: List<Thought>, val links: ItemLinks, val lists: List<ItemListed>, val history: List<ItemEvent>,
    /** What its window counts back from. */
    val anchor: Node? = null,
    val mergedFrom: List<MergedNode> = emptyList(),
    val routineLog: List<RoutineLogEntry> = emptyList(),
)

@Serializable
data class ItemBatch(val actor: String, val device: ItemDevice? = null, val summary: String, val startedAt: String, val undoneAt: String? = null)

@Serializable
data class ItemInTree(val node: Node)

@Serializable
data class ItemTopicInTree(val topic: Node, val items: List<ItemInTree>)

@Serializable
data class ItemTree(val area: Node, val topics: List<ItemTopicInTree>)

/** A place that holds, or held, a thought's text. A list entry is named by its list and its node, anything else by `id`. */
@Serializable
data class ItemTrace(
    val kind: String, val id: String? = null, val listId: String? = null, val nodeId: String? = null,
    val nodeTitle: String? = null, val match: String, val where: String,
) {
    /** The node it is a text of, where core says so: not for a step, a link, a file, or another thought. */
    val place get() = if (kind.startsWith("node_")) id else nodeId

    /** What `scrubThought` takes for it in `also` (core's `scrubTargetRef`). */
    @Transient
    val ref: JsonObject = buildJsonObject {
        put("kind", kind)
        if (listId != null) {
            put("listId", listId)
            put("nodeId", nodeId)
        } else put("id", id)
    }
}

internal object ItemQueries {
    fun detail(id: String) = Query("getNode", buildJsonObject { put("nodeId", id) }, ItemDetail.serializer())

    /** By the ids asked for, at most 500; one that was merged away gives the node it went into. */
    fun nodes(ids: List<String>) = Query("getNodes", buildJsonObject { putJsonArray("ids") { ids.forEach { add(it) } }; put("includeTrashed", true) }, MapSerializer(String.serializer(), Node.serializer()))

    /** One node, which may be in the trash. */
    fun seen(id: String) = Query("getNodes", buildJsonObject { putJsonArray("ids") { add(id) }; put("includeTrashed", true) }, MapSerializer(String.serializer(), Seen.serializer()))
    fun thought(id: String) = Query("getThought", buildJsonObject { put("thoughtId", id) }, Thought.serializer())
    const val HISTORY_PAGE = 5000
    fun thoughtHistory(id: String, after: Long = 0, limit: Int = HISTORY_PAGE) = Query("listVisibleEvents", buildJsonObject {
        put("entity", "thoughts"); put("entityId", id); put("limit", limit); put("afterSeq", after)
    }, ListSerializer(ItemEvent.serializer()))
    fun batch(id: String) = Query("getBatch", buildJsonObject { put("batchId", id) }, ItemBatch.serializer())
    fun batchHistory(id: String, after: Long = 0) = Query("listVisibleEvents", buildJsonObject {
        put("batchId", id); put("limit", HISTORY_PAGE); put("afterSeq", after)
    }, ListSerializer(ItemEvent.serializer()))
    fun tree(areaId: String) = Query("getAreaTree", buildJsonObject { put("areaId", areaId) }, ItemTree.serializer())
    fun traces(thoughtId: String) = Query("findScrubTargets", buildJsonObject { put("thoughtId", thoughtId) }, ListSerializer(ItemTrace.serializer()))
    val people = Query("listByType", buildJsonObject { put("itemType", "person") }, ListSerializer(Node.serializer()))
}
