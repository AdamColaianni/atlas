package app.atlas.ui

import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * What a change of level does to an area or a topic, in the words of
 * `packages/web/src/views/levels.ts`. Core does the change. The screens hold
 * one case back: going down a level while there are items inside, which core
 * would turn into checklist steps, and the screens never show those.
 */

@Serializable
data class LevelChild(val id: String, val title: String)

@Serializable
data class LevelParent(val children: List<LevelChild>)

@Serializable
data class LevelContents(val items: Int)

/** In the trash. A topic's own id is its item's `topicId`, and an area's its topic's `areaId`. */
@Serializable
data class LevelTrashed(val id: String, val kind: String, val title: String, val areaId: String, val topicId: String? = null, val under: LevelContents)

private object LevelQueries {
    fun children(id: String) = Query("getNode", buildJsonObject { put("nodeId", id) }, LevelParent.serializer())
    val trash = Query("listTrash", null, ListSerializer(LevelTrashed.serializer()))
}

internal const val LEVEL_NOTE = "History, links and list entries follow it."

/** `blocked`: it cannot be done, and `words` say what to do first. */
internal data class LevelEffects(val words: String, val blocked: Boolean = false)

/** What making this topic an area does. Throws an `EngineError`. */
internal suspend fun ReadStore.promoted(topicId: String): String = when (val count = answerOf(LevelQueries.children(topicId)).children.size) {
    0 -> "The new area starts with no topics."
    1 -> "Its 1 item moves unchanged into one topic called General."
    else -> "All $count items move unchanged into one topic called General."
} + " $LEVEL_NOTE"

/** What making this topic an item, or this area a topic, does, or what stands in the way (`blockedDemotion`). Throws an `EngineError`. */
internal suspend fun ReadStore.demoted(node: Node): LevelEffects {
    fun inside(title: String) = LevelEffects("“$title” needs a topic. Move it out first.", blocked = true)
    fun trashed(title: String, where: String) = LevelEffects("“$title” is in the trash and still belongs to $where. Restore it and move it out, or empty the trash, first.", blocked = true)
    val trash = answerOf(LevelQueries.trash)
    if (node.kind == "topic") {
        answerOf(LevelQueries.children(node.id)).children.firstOrNull()?.let { return inside(it.title) }
        trash.find { it.kind == "item" && it.topicId == node.id }?.let { return trashed(it.title, "this topic") }
        return LevelEffects("Choose its new topic. $LEVEL_NOTE")
    }
    val tree = answerOf(AreaQueries.area(node.id))
    val topics = tree.topics + tree.archivedTopics
    val gone = trash.filter { it.kind == "topic" && it.areaId == node.id }
    // One topic, not archived and not trashed: core folds it into the new topic, and its items stay items.
    if (topics.size + gone.size == 1 && tree.topics.size == 1) {
        return LevelEffects("“${tree.topics.single().topic.title}” folds into the new topic. Its items stay intact and the old topic name goes away. Choose the destination area. $LEVEL_NOTE")
    }
    topics.firstNotNullOfOrNull { it.items.firstOrNull() ?: it.archivedItems.firstOrNull() }?.let { return inside(it.node.title) }
    val ids = topics.mapTo(HashSet()) { it.topic.id }
    trash.find { it.kind == "item" && it.topicId in ids }?.let { return trashed(it.title, "a topic here") }
    gone.find { it.under.items > 0 }?.let { return LevelEffects("The topic “${it.title}” is in the trash and still holds items. Restore it or empty the trash first.", blocked = true) }
    return LevelEffects((if (topics.isEmpty()) "Choose the destination area for this empty topic." else "Each topic becomes an item. Choose the destination area.") + " $LEVEL_NOTE")
}
