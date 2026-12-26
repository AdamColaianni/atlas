package app.atlas.ui

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** The log as history lines, in the words of `packages/web/src/views/shapes.ts` and `changes.ts`. */

/** No provisional count or Undo action while the batch is being read. */
internal data class ItemBatchRead(val batch: ItemBatch?, val events: List<ItemEvent>, val names: Map<String, Node>)

/** Nodes by id; none asked for is none, and no read. */
internal fun ReadStore.nodes(ids: List<String>): Flow<ReadState<Map<String, Node>>> = if (ids.isEmpty()) flowOf(ReadState(emptyMap())) else watch(ItemQueries.nodes(ids))

/** The log is oldest first. Wait for the last page before offering an entry to expand. */
@OptIn(ExperimentalCoroutinesApi::class)
internal fun ReadStore.historyPages(
    limit: Int = ItemQueries.HISTORY_PAGE, after: Long = 0, page: (Long) -> Query<List<ItemEvent>>,
): Flow<ReadState<List<ItemEvent>>> = watch(page(after)).flatMapLatest { current ->
    val events = current.data
    if (events == null || events.size < limit) flowOf(current)
    else historyPages(limit, events.last().seq, page).map { rest ->
        ReadState(rest.data?.let { events + it }, current.error ?: rest.error)
    }
}

/** Every batch that these events name, as far as it is read. */
@OptIn(ExperimentalCoroutinesApi::class)
internal fun ReadStore.batchesOf(events: Flow<List<ItemEvent>?>): Flow<Map<String, ItemBatchRead>> = events.map { it.orEmpty().mapNotNull(ItemEvent::batchId).distinct() }
    .distinctUntilChanged()
    .flatMapLatest { ids ->
        if (ids.isEmpty()) return@flatMapLatest flowOf(emptyMap())
        combine(ids.map { id ->
            val changes = historyPages { ItemQueries.batchHistory(id, it) }.flatMapLatest page@{ read ->
                if (read.data == null && read.error == null) return@page flowOf(null)
                val events = read.data.orEmpty()
                nodes(namedIn(events)).map { names ->
                    if (names.data == null && names.error == null) null else events to names.data.orEmpty()
                }
            }
            combine(watch(ItemQueries.batch(id)), changes) { batch, changes ->
                if (changes == null || batch.data == null && batch.error == null) null
                else id to ItemBatchRead(batch.data, changes.first, changes.second)
            }
        }) { it.filterNotNull().toMap() }
    }

internal fun actorName(actor: String): String = when {
    actor.startsWith("agent:") -> actor.removePrefix("agent:")
    actor == "system" -> "Atlas"
    else -> "You"
}

internal fun List<ItemEvent>.waitingForBatches(batches: Map<String, ItemBatchRead>) =
    any { it.batchId != null && it.batchId !in batches }

/** Show the complete history together: a late batch would move older lines and change the Show all count. */
internal fun historyOf(
    events: List<ItemEvent>, batches: Map<String, ItemBatchRead>, format: Format, mergedFrom: List<MergedNode> = emptyList(),
): List<HistoryLine> {
    if (events.waitingForBatches(batches)) return emptyList()
    val former = mergedFrom.associate { it.node.id to it.node }
    fun origins(rows: List<ItemEvent>) = rows.mapNotNull { it.formerNodeId }.distinct().mapNotNull { former[it]?.title }
    fun onFormer(rows: List<ItemEvent>): String? = origins(rows).takeIf { it.isNotEmpty() }
        ?.joinToString(", ", "Before merge · ") { "“$it”" }
    return events.sortedByDescending { it.seq }.groupBy { it.batchId ?: it.opId }.values.map { group ->
        val first = group.first()
        val batchId = first.batchId
        val read = batches[batchId]
        val batch = read?.batch
        val origin = onFormer(group)
        // A failed read still leaves the recorded words, without an unverified Undo action.
        if (batchId == null || batch == null || read.events.isEmpty()) {
            return@map HistoryLine(batchId ?: first.opId, listOfNotNull(labelOf(first), origin).joinToString("\n"),
                listOfNotNull(actorName(first.actor), first.device?.name, format.instant(first.at)).joinToString(" · "),
                edits = group.flatMap(::wordingEdits))
        }
        // getNodes follows redirects and the batch read has no formerNodeId. Use the
        // node detail for both the old names and the operations they belong to.
        val names = read.names + former
        val byOperation = group.groupBy { it.opId }
        val lines = ReviewOperation.of(read.events).map { operation ->
            val line = operation.line(names)
            val source = onFormer(byOperation[operation.opId].orEmpty())
            if (source == null) line else line.copy(title = "${line.title}\n$source")
        }
        HistoryLine(
            batchId,
            "${actorName(batch.actor)} · ${lines.size} " + if (lines.size == 1) "change" else "changes",
            listOfNotNull(origin, listOfNotNull(batch.summary, (batch.device ?: first.device)?.name,
                format.instant(batch.startedAt)).joinToString(" · ")).joinToString("\n"),
            lines,
            undone = batch.undoneAt != null,
        )
    }
}

/** The nodes a batch's lines name: what each operation was about, and both ends of a move. */
internal fun namedIn(events: List<ItemEvent>): List<String> =
    ReviewOperation.of(events).flatMap { it.names }.distinct().take(500)

private fun labelOf(event: ItemEvent) = OPERATION_LABELS[event.op] ?: event.op

/** Event rows store the node's fields as JSON text, including in older copies of the row. */
private fun storedFields(row: JsonObject): JsonObject {
    val value = row["fields"]
    if (value is JsonObject) return value
    val text = (value as? JsonPrimitive)?.content ?: return JsonObject(emptyMap())
    return try {
        json.decodeFromString(JsonObject.serializer(), text)
    } catch (_: SerializationException) {
        JsonObject(emptyMap())
    }
}

/** Insertions and removals have only one row. A cleared field has both rows. */
internal fun wordingEdits(event: ItemEvent): List<WordingEdit> = buildList {
    val before = event.before ?: return@buildList
    val after = event.after ?: return@buildList
    fun compare(key: String, label: String, old: JsonObject = before, new: JsonObject = after) {
        if (old[key] == new[key]) return
        val was = textOf(old[key]).ifEmpty { null }
        val now = textOf(new[key]).ifEmpty { null }
        if (was != now) add(WordingEdit(label, was, now))
    }
    when (event.entity) {
        "nodes" -> {
            compare("title", "Title")
            compare("body", "Notes")
            if (before["fields"] != after["fields"]) {
                val old = storedFields(before)
                val new = storedFields(after)
                for (key in (old.keys + new.keys) - LEVEL_FIELDS) compare(key, fieldLabel(key), old, new)
            }
        }
        "lists", "periods" -> compare("title", "Title")
        "thoughts" -> compare("text", "Thought")
        "links" -> compare("label", "Link")
        "list_entries" -> compare("note", "Entry note")
    }
}
