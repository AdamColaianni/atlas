package app.atlas.ui

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive

/** The log as history lines, in the words of `packages/web/src/views/shapes.ts` and `changes.ts`. */

/** A batch as far as it was read. Until its own events are in, a line says what this item's history knows of it. */
internal data class ItemBatchRead(val batch: ItemBatch?, val events: List<ItemEvent>?, val names: Map<String, Node>)

/** Nodes by id; none asked for is none, and no read. */
internal fun ReadStore.nodes(ids: List<String>): Flow<ReadState<Map<String, Node>>> = if (ids.isEmpty()) flowOf(ReadState(emptyMap())) else watch(ItemQueries.nodes(ids))

/** Every batch that these events name, as far as it is read. */
@OptIn(ExperimentalCoroutinesApi::class)
internal fun ReadStore.batchesOf(events: Flow<List<ItemEvent>?>): Flow<Map<String, ItemBatchRead>> = events.map { it.orEmpty().mapNotNull(ItemEvent::batchId).distinct() }
    .distinctUntilChanged()
    .flatMapLatest { ids ->
        if (ids.isEmpty()) return@flatMapLatest flowOf(emptyMap())
        combine(ids.map { id ->
            val changes = watch(ItemQueries.batchHistory(id))
            val names = changes.map { namedIn(it.data.orEmpty()) }.distinctUntilChanged().flatMapLatest(::nodes)
            combine(watch(ItemQueries.batch(id)), changes, names) { batch, events, nodes -> id to ItemBatchRead(batch.data, events.data, nodes.data.orEmpty()) }
        }) { it.toMap() }
    }

private data class Operation(val first: ItemEvent, val events: List<ItemEvent>)

private fun operationsOf(events: List<ItemEvent>): List<Operation> = events.groupBy { it.opId }.values.map { Operation(it.first(), it) }

internal fun actorName(actor: String): String = when {
    actor.startsWith("agent:") -> actor.removePrefix("agent:")
    actor == "system" -> "Atlas"
    else -> "You"
}

/** Newest first. The operations of one batch take one line together. */
internal fun historyOf(events: List<ItemEvent>, batches: Map<String, ItemBatchRead>, format: Format): List<HistoryLine> =
    operationsOf(events.sortedByDescending { it.seq }).groupBy { it.first.batchId ?: it.first.opId }.values.map { group ->
        val first = group.first().first
        val batchId = first.batchId
            ?: return@map HistoryLine(first.opId, labelOf(first), listOfNotNull(actorName(first.actor), first.device?.name, format.instant(first.at)).joinToString(" · "))
        val read = batches[batchId]
        // A batch's own record (its start, its undo) is not something it changed.
        val all = read?.events?.let { own -> operationsOf(own.sortedBy { it.seq }).filter { one -> one.events.any { it.entity != "batches" } } }
        val lines = (all ?: group.reversed()).map { lineOf(it, read?.names.orEmpty()) }
        val batch = read?.batch
        HistoryLine(
            batchId,
            "${actorName(batch?.actor ?: first.actor)} · ${lines.size} " + if (lines.size == 1) "change" else "changes",
            listOfNotNull(batch?.summary, (batch?.device ?: first.device)?.name, format.instant(batch?.startedAt ?: first.at)).joinToString(" · "),
            lines,
            undone = batch?.undoneAt != null,
        )
    }

/** The nodes a batch's lines name: what each operation was about, and both ends of a move. */
internal fun namedIn(events: List<ItemEvent>): List<String> = operationsOf(events).flatMap { one ->
    val (event, nodeId) = subjectOf(one)
    val parent = if (one.first.op == "node.move") event.change("parent_id") else null
    listOfNotNull(nodeId, parent?.first, parent?.second)
}.distinct().take(500)

private val NODE_COLUMNS = listOf("node_id", "from_node", "item_id")

/** A column's text before and after, or null when it did not change. */
private fun ItemEvent.change(column: String): Pair<String?, String?>? {
    val was = before?.get(column) ?: JsonNull
    val now = after?.get(column) ?: JsonNull
    fun text(value: Any) = (value as? JsonPrimitive)?.takeIf { it.isString && it.content != "" }?.content
    return if (was == now) null else text(was) to text(now)
}

/** The first node an operation changed, else the one its first row belongs to. */
private fun subjectOf(one: Operation): Pair<ItemEvent, String?> {
    val event = one.events.firstOrNull { it.entity == "nodes" } ?: one.events.first()
    if (event.entity == "nodes") return event to event.entityId
    val owner = NODE_COLUMNS.firstNotNullOfOrNull { event.change(it) }
    return event to (owner?.second ?: owner?.first)
}

private fun lineOf(one: Operation, names: Map<String, Node>): String {
    val (event, nodeId) = subjectOf(one)
    val title = event.change("title")
    val name = names[nodeId]?.title ?: title?.second ?: title?.first
    val parent = event.change("parent_id")
    val from = names[parent?.first]?.title
    val to = names[parent?.second]?.title
    val label = labelOf(one.first)
    return when {
        one.first.op == "node.rename" && title?.first != null && title.second != null -> "Renamed “${title.first}” to “${title.second}”"
        name == null -> label
        one.first.op == "node.move" && from != null && to != null && from != to -> "Moved “$name” from $from to $to"
        else -> "$label: “$name”"
    }
}

private fun labelOf(event: ItemEvent) = OPERATION_LABELS[event.op] ?: event.op
