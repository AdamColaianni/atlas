package app.atlas.ui

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive

/** The columns that say which node a row other than a node belongs to. */
private val NODE_COLUMNS = listOf("node_id", "from_node", "item_id")

/** One operation of a batch, said in full, as `batchLine` in `packages/web/src/views/changes.ts` says it. */
internal class ReviewOperation(events: List<ReviewReads.Event>) {
    private class Field(before: JsonElement?, after: JsonElement?) {
        val was = text(before)
        val now = text(after)

        private fun text(value: JsonElement?) = (value as? JsonPrimitive)?.takeIf { it.isString && it.content.isNotEmpty() }?.content
    }

    private val op = events.first().op
    private val change = events.find { it.entity == "nodes" } ?: events.first()

    /** A column that the change changed. */
    private fun field(name: String): Field? {
        val before = change.before?.get(name)?.takeIf { it !is JsonNull }
        val after = change.after?.get(name)?.takeIf { it !is JsonNull }
        return if (before == after) null else Field(before, after)
    }

    /** The node it was about: the first one it changed, else the one its first row belongs to. */
    private val nodeId: String? = if (change.entity == "nodes") change.entityId else NODE_COLUMNS.firstNotNullOfOrNull(::field)?.let { it.now ?: it.was }
    private val parent = if (op == "node.move") field("parent_id") else null

    /** The nodes whose names its line needs. */
    val names = listOfNotNull(nodeId, parent?.was, parent?.now)

    fun line(nodes: Map<String, Node>): String {
        val label = OPERATION_LABELS[op] ?: op
        val title = field("title")
        val name = nodes[nodeId]?.title ?: title?.now ?: title?.was
        val from = nodes[parent?.was]?.title
        val to = nodes[parent?.now]?.title
        return when {
            op == "node.rename" && title?.was != null && title.now != null -> "Renamed “${title.was}” to “${title.now}”"
            name == null -> label
            from != null && to != null && from != to -> "Moved “$name” from $from to $to"
            else -> "$label: “$name”"
        }
    }

    companion object {
        /** The batch's own record (its start, its undo) is its card, not something it changed. */
        fun of(events: List<ReviewReads.Event>) = events.groupBy { it.opId }.values.filter { rows -> rows.any { it.entity != "batches" } }.map(::ReviewOperation)
    }
}
