package app.atlas.ui

import kotlinx.serialization.KSerializer
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.descriptors.buildClassSerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonDecoder
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put

/** A node with the few fields that only search, the trash, and people look at. */
@Serializable(with = SeenSerializer::class)
internal data class Seen(val node: Node, /** Itself, or inside something archived. */ val archived: Boolean, val trashed: Boolean, val trashedAt: String?)

internal object SeenSerializer : KSerializer<Seen> {
    override val descriptor = buildClassSerialDescriptor("app.atlas.ui.Seen")

    override fun deserialize(decoder: Decoder): Seen {
        val from = decoder as JsonDecoder
        val all = from.decodeJsonElement().jsonObject
        fun of(name: String) = all[name] as? JsonPrimitive
        return Seen(from.json.decodeFromJsonElement(Node.serializer(), all), of("isArchived")?.booleanOrNull == true, of("isTrashed")?.booleanOrNull == true, of("trashedAt")?.contentOrNull)
    }

    override fun serialize(encoder: Encoder, value: Seen) = throw UnsupportedOperationException("A node is only read.")
}

/** What search, By type, What changed, the trash, and Settings read, as far as they use it. */
internal object ReviewReads {
    @Serializable
    data class Hit(val kind: String, val snippet: String = "", val node: Seen? = null, val thought: Found? = null)

    @Serializable
    data class Found(val id: String, val text: String, val status: String, val privacy: String? = null)

    @Serializable
    data class Change(val node: Node, val date: String)

    @Serializable
    data class Slip(val node: Node, val endedOn: String)

    @Serializable
    data class From(val name: String)

    @Serializable
    data class Batch(val id: String, val actor: String, val device: From? = null, val summary: String, val startedAt: String, val undoneAt: String? = null)

    @Serializable
    data class Week(val added: List<Change>, val finished: List<Change>, val slipped: List<Slip>, val agentBatches: List<Batch>)

    @Serializable
    data class Dropped(val title: String? = null)

    @Serializable
    data class Event(val opId: String, val op: String, val entity: String, val entityId: String, val before: JsonObject? = null, val after: JsonObject? = null)

    @Serializable
    data class Preferences(val timezone: String, @SerialName("do_next_limit") val limit: Int, @SerialName("timeline_opens") val opens: String)

    @Serializable
    data class Project(val topic: Node, val tasks: Tasks)

    /** A project's things to do. The waiting ones count as open. */
    @Serializable
    data class Tasks(val open: Int)

    @Serializable
    data class Owned(val name: String, val kind: String, val lastSeenAt: String? = null, val revokedAt: String? = null, val thisDevice: Boolean = false)

    val trash = Query("listTrash", null, ListSerializer(Seen.serializer()))
    val preferences = Query("getSettings", null, Preferences.serializer())
    val devices = Query("listDevices", buildJsonObject { put("includeRevoked", true) }, ListSerializer(Owned.serializer()))

    /** `limit` null: as many as the engine gives by itself. */
    fun search(query: String, limit: Int? = null) = Query("search", buildJsonObject { put("query", query); if (limit != null) put("limit", limit) }, ListSerializer(Hit.serializer()))
    fun ofType(type: String) = Query("listByType", buildJsonObject { put("itemType", type) }, ListSerializer(Node.serializer()))
    val projects = Query("listProjects", null, ListSerializer(Project.serializer()))
    fun week(from: String, to: String) = Query("listChangesBetween", buildJsonObject { put("from", from); put("to", to) }, Week.serializer())
    fun dropped(from: String, to: String) = Query("listDropped", buildJsonObject { put("from", from); put("to", to) }, ListSerializer(Dropped.serializer()))
    fun inBatch(batchId: String) = Query("listVisibleEvents", buildJsonObject { put("batchId", batchId); put("limit", 5000) }, ListSerializer(Event.serializer()))

    /** The engine takes this many ids at a time (core's `getNodesInputSchema`). */
    const val NODES_RUN = 500
    fun nodes(ids: List<String>) = Query(
        "getNodes",
        buildJsonObject { put("ids", JsonArray(ids.map(::JsonPrimitive))); put("includeTrashed", true) },
        MapSerializer(String.serializer(), Node.serializer()),
    )
}
