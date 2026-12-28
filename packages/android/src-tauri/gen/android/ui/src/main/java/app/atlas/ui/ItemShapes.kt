package app.atlas.ui

import java.time.DateTimeException
import java.time.LocalDate
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** What the engine answers, as the item and thought sheets show it. The logic and the words of `packages/web/src/views/detail.ts` and `thoughts.ts`. */

/** One of a type's own fields. `label` is what the sheets show and what the form is keyed by, so no two of one item are the same. */
data class ItemField(val name: String, val label: String, val date: Boolean, val text: String)

/** `TYPE_FIELDS` on the web: core stores fields freely, and which a type has is the screens' own. */
private val TYPE_FIELDS = mapOf(
    "person" to listOf(ItemField("birthday", "Birthday", true, ""), ItemField("contact", "Contact pointer", false, ""), ItemField("knownFrom", "How you know them", false, "")),
    "fact" to listOf(ItemField("value", "Value", false, ""), ItemField("source", "Source", false, "")),
    "link" to listOf(ItemField("url", "URL", false, ""), ItemField("purpose", "What it’s for", false, "")),
    "date" to listOf(ItemField("date", "Date", true, "")),
    "keepsake" to listOf(ItemField("saidBy", "Who said it", false, ""), ItemField("saidOn", "When", true, "")),
)

/** Kept in `fields` by core for itself, or shown by a control of its own. */
internal val LEVEL_FIELDS = setOf("wasTopic", "wasArea", "promotedFromTopic", "promotedFromType")
private val NOT_SHOWN = LEVEL_FIELDS + "waitingOn"
private val FIELD_TYPES = TYPE_FIELDS.values.flatten().associateBy { it.name }
internal fun fieldLabel(key: String): String = when (key) {
    "waitingOn" -> "Waiting on"
    "rhythm" -> "Rhythm"
    "repeats" -> "Repeats"
    else -> FIELD_TYPES[key]?.label ?: key
}
internal const val NAME = "Name"
internal const val NOTES = "Notes"

internal fun dayOrNull(text: String?): LocalDate? = try {
    text?.let(LocalDate::parse)
} catch (_: DateTimeException) {
    null
}

internal fun textOf(value: JsonElement?): String = when (value) {
    null, JsonNull -> ""
    is JsonPrimitive -> value.content
    else -> value.toString()
}

/** An item offers unset fields too. A place offers just what it kept, in the former type's order. */
internal fun fieldsOf(node: Node): List<ItemField> {
    val item = node.kind == "item"
    val type = if (item) node.itemType else textOf(node.fields["promotedFromType"])
    val own = TYPE_FIELDS[type].orEmpty()
    val more = node.fields.keys.filter { name ->
        name !in NOT_SHOWN && !(item && name == "rhythm") && !(node.itemType == "date" && name == "repeats") && own.none { it.name == name }
    }.map { ItemField(it, if (item) it else fieldLabel(it), false, "") }
    val taken = mutableSetOf(NAME, NOTES)
    return (own + more).mapNotNull { field ->
        val text = textOf(node.fields[field.name])
        if (!item && text.isEmpty()) return@mapNotNull null
        var label = field.label
        while (!taken.add(label)) label += " (field)"
        field.copy(label = label, text = text)
    }
}

private fun statusOf(node: Node, more: ItemMore, format: Format): String = when {
    node.status == "waiting" -> "Waiting"
    node.status == "done" -> "Done" + (more.doneAt?.let { " " + format.date(format.dayOf(it)) } ?: "")
    node.itemType == "routine" -> "Open"
    node.status == null -> "Kept"
    node.slipped -> "Slipped"
    node.windowKind == "someday" -> "Someday"
    node.effectiveStart != null || node.inheritedWindow != null -> "Scheduled"
    else -> "Not scheduled"
}

/** The outermost private parent is the one named, and holds the switch off. */
private fun privacyOf(node: Node, above: Collection<Node>): Privacy {
    val parent = above.find { it.privacy == "none" }
    val inherited = parent != null || (node.effectivePrivacy == "none" && node.privacy != "none")
    return Privacy(node.effectivePrivacy != "none", if (inherited) parent?.title ?: "its parent" else null)
}

/** Keep the actual selection when the quick choices have rotated past it or do not yet reach it. */
internal fun RowContext.selectedWindow(node: Node, anchor: Node?, start: String?): WindowChoice? {
    val value = when (node.windowKind) {
        "week" -> start
        "month" -> start?.take(7)
        "period" -> node.periodId
        else -> ""
    }
    return relativeOf(node, anchor ?: this.anchor(node)) ?: windows.find { it.kind == node.windowKind && it.value == value }
        ?: when (node.windowKind) {
            "week" -> start?.let { WindowChoice("Week of ${format.range(it, it)}", "week", it) }
            "month" -> start?.let { WindowChoice(format.month(it), "month", it.take(7)) }
            else -> null
        }
}

/** `anchors`: what a window can count back from (`Atlas.anchors`). `project`: the one it is in, if it is in one. */
internal fun scheduleOf(node: Node, more: ItemMore, context: RowContext, project: Node?, anchor: Node?, anchors: List<EntryLine>?): ScheduleState {
    return ScheduleState(
        context.windows, LocalDate.parse(context.format.today),
        selected = context.selectedWindow(node, anchor, more.windowStart),
        day = if (node.windowKind == "day") dayOrNull(more.windowStart) else null,
        deadline = dayOrNull(node.deadline),
        anchors = anchors?.filter { it.id != node.id },
        outsideProject = project?.takeIf { node.windowOutsideTopic }?.let { it.effectiveStart?.let { start -> it.effectiveEnd?.let { end -> context.format.range(start, end) } } },
    )
}

/** When each thought's text was erased, by its id. */
private fun erasedAt(events: List<ItemEvent>) = events.filter { it.op == "thought.scrub" && it.entity == "thoughts" }.associate { it.entityId to it.at }

internal fun originalOf(thought: Thought, events: List<ItemEvent>, format: Format): Original {
    val erased = thought.text == ERASED
    return Original(thought.id, thought.text, format.instant(erasedAt(events)[thought.id].takeIf { erased } ?: thought.capturedAt), thought.privacy == "none", erased, thought.note)
}

/** What a sheet is open on, ready to show. */
internal sealed interface ItemShown {
    class Item(val state: ItemState, val detail: ItemDetail) : ItemShown {
        val node get() = detail.node.node
    }
    class Thought(val state: ThoughtState) : ItemShown

    /** An area or a topic: it has a page and no sheet. */
    class Place(val areaId: String, val topicId: String?) : ItemShown
}

internal fun Format.logDays(entries: List<RoutineLogEntry>) = entries.map { date(dayOf(it.doneAt)) }

internal fun itemOf(detail: ItemDetail, above: Collection<Node>, batches: Map<String, ItemBatchRead>, context: RowContext, anchors: List<EntryLine>?): ItemShown {
    val (node, more) = detail.node
    val project = above.find { it.id == node.topicId && it.isProject == true }
    val format = context.format
    if (node.kind != "item") return ItemShown.Place(node.areaId, node.topicId)
    val shown = fieldsOf(node).filter { it.text != "" }
    return ItemShown.Item(
        ItemState(
            row = context.row(node),
            area = Choice(node.areaId, node.areaTitle),
            topic = Choice(node.topicId.orEmpty(), node.topicTitle.orEmpty()),
            status = statusOf(node, more, format),
            privacy = privacyOf(node, above),
            schedule = scheduleOf(node, more, context, project, detail.anchor, anchors),
            lists = detail.lists.map { it.list.title },
            links = detail.links.lines(),
            merged = context.merged(detail.mergedFrom),
            routineLog = format.logDays(detail.routineLog),
            originals = detail.thoughts.map { originalOf(it, detail.history, format) },
            history = historyOf(detail.history, batches, format, detail.mergedFrom),
            fields = shown.associate { it.label to if (it.date) format.date(it.text) else it.text },
            notes = more.body,
            archived = node.archivedAt != null,
            inProject = project != null,
            // The nearest one above that is archived, as on the web.
            archivedThrough = if (node.archivedAt != null) null else above.filter { it.archivedAt != null }.let { over -> over.find { it.kind == "topic" } ?: over.firstOrNull() }?.title,
            // What the engine takes, but for a full list, which it refuses in words.
            showNext = node.id in context.next || node.itemType == "task" && node.status == "open",
            lastDone = dayOrNull(node.lastDoneAt?.let(format::dayOf)),
            nextOccurrence = node.dated?.next?.let(format::date),
            date = if (node.itemType == "date") dayOrNull(node.dated?.date) else null,
        ),
        detail,
    )
}

internal fun thoughtOf(thought: Thought, events: List<ItemEvent>, batches: Map<String, ItemBatchRead>, format: Format): ItemShown =
    ItemShown.Thought(ThoughtState(originalOf(thought, events, format), Privacy(thought.privacy != "none"), historyOf(events, batches, format), trashed = thought.status == "trashed"))

// ------------------------------------------------------------------ pickers

/** Current areas, topics and items, for the sheets that choose among them. */
internal class ItemPlaces(val areas: List<EntryLine> = emptyList(), val topics: List<EntryLine> = emptyList(), val items: List<EntryLine> = emptyList()) {
    /** Those of one kind: what a thing can be merged into. */
    fun of(kind: String) = when (kind) {
        "area" -> areas
        "topic" -> topics
        else -> items
    }
}

internal val Node.hiddenByParent get() = effectivePrivacy == "none" && privacy != "none"

internal fun EntryLine.destination(hiddenByParent: Boolean) = copy(exposes = hiddenByParent && !private)

internal fun placesOf(trees: List<ItemTree>) = ItemPlaces(
    trees.map { EntryLine(it.area.id, it.area.title, ReviewWords.home(it.area), private = it.area.effectivePrivacy == "none") },
    trees.flatMap { it.topics }.map { EntryLine(it.topic.id, it.topic.title, it.topic.areaTitle, private = it.topic.effectivePrivacy == "none") },
    trees.flatMap { it.topics }.flatMap { it.items }.map { (node) -> EntryLine(node.id, node.title, listOfNotNull(node.areaTitle, node.topicTitle).joinToString(" › "), private = node.effectivePrivacy == "none", yearlyLabel = node.yearlyLabel) },
)

// ------------------------------------------------------------------ erasing

private val PLACE_LABELS = mapOf(
    "node_title" to "Title", "node_body" to "Notes", "node_fields" to "Field", "step_title" to "Text inside an item",
    "thought_text" to "Another thought", "thought_note" to "A note on a thought", "link_label" to "Link label", "link_ref" to "Link",
    "list_entry_note" to "Note on a list entry", "list_title" to "List name", "period_title" to "Period name",
    "attachment_filename" to "File name", "attachment_path" to "File path", "batch_summary" to "Summary of a batch of changes", "alias" to "Shorthand",
)

/** The secret's own text is masked in the name of the place, so the sheet does not show it again. `hidden`: the nodes agents cannot read. */
internal fun lineOf(trace: ItemTrace, secret: String, hidden: Set<String>): EntryLine {
    val whole = secret.trim()
    val masked = listOf(whole, whole.lineSequence().first().trim()).filter { it != "" }.fold(trace.nodeTitle) { shown, text -> shown?.replace(text, "•••") }
    return EntryLine(
        trace.ref.toString(), listOfNotNull(PLACE_LABELS[trace.kind] ?: trace.kind, masked).joinToString(" · "),
        listOfNotNull(
            if (trace.where == "history") "History" else "Current",
            if (trace.match == "exact") "Exact match" else "Contains these words",
            if (trace.place == null) "Privacy unknown" else null,
        ).joinToString(" · "),
        private = trace.place in hidden,
    )
}

// ------------------------------------------------------------------- inputs

internal fun windowJson(choice: WindowChoice): JsonObject = buildJsonObject {
    put("kind", choice.kind)
    when (choice.kind) {
        "day" -> put("date", choice.value)
        "week" -> put("start", choice.value)
        "month" -> put("month", choice.value)
        "period" -> put("periodId", choice.value)
        "relative" -> { put("nodeId", choice.value); put("days", choice.days) }
    }
}

/** What is wrong with an address before it is linked (`linkAddressProblem`), or null. */
internal fun addressProblem(kind: LinkKind, address: String): String? = when (kind) {
    LinkKind.Related -> null
    LinkKind.Url -> if (isWebAddress(address)) null else "Enter a web address that starts with http:// or https://."
    LinkKind.Folder -> if (address.startsWith("/") && address.length > 1) null else "Enter the folder’s full path, starting with /."
}

/** Safe to open: http or https, and nothing else. */
internal fun isWebAddress(address: String) = Regex("^https?://.+", RegexOption.IGNORE_CASE).containsMatchIn(address.trim())

/** Only the keys used to reverse a level change are internal. A retained field may
 * no longer have its own control (for instance, the rhythm of a former routine). */
internal fun Format.keptFields(fields: JsonObject, topic: Boolean = false): List<Pair<String, String>> = fields.mapNotNull { (key, value) ->
    if (key in LEVEL_FIELDS || topic && key == "waitingOn") return@mapNotNull null
    val text = textOf(value).takeIf { it.isNotEmpty() } ?: return@mapNotNull null
    fieldLabel(key) to when {
        key == "rhythm" -> rhythmLabel(text)
        FIELD_TYPES[key]?.date == true -> date(text)
        else -> text
    }
}

internal fun RowContext.merged(nodes: List<MergedNode>) = nodes.map { (node, at, droppedLinks) ->
    val window = node.windowKind?.let { kind ->
        val label = row(node).window
        if (kind in listOf("relative", "period") && node.effectiveStart != null && node.effectiveEnd != null)
            "$label · ${format.range(node.effectiveStart, node.effectiveEnd)}" else label
    }
    MergedLine(node.title, (node.itemType ?: if (node.isProject == true) "project" else node.kind).replace('_', ' '),
        at?.let(format::instant), format.keptFields(node.fields), node.body, window, node.deadline?.let(format::date),
        droppedLinks.map { (link, other) ->
            val outgoing = link.fromNode == node.id
            val ref = if (link.toKind in listOf("node", "person")) "Deleted node" else link.toRef
            LinkLine(link.id, link.label.orEmpty(), link.toKind, if (outgoing) "Link to" else "Link from", other, ref)
        })
}

/** One row per linked node. Keep every distinct label, even on the return link. */
internal fun NodeLinks.lines(): List<LinkLine> = buildList {
    val back = incoming.groupBy { it.source.id }
    val forward = outgoing.groupBy { it.target?.id ?: it.link.id }
    for (group in forward.values) {
        val (link, target) = group.first()
        val reverse = back[target?.id].orEmpty()
        val name = target?.title ?: link.toRef
        val labels = (group.mapNotNull { it.link.label } + reverse.mapNotNull { it.link.label }).distinct() - name
        add(LinkLine(link.id, (listOf(name) + labels).joinToString(" · "), link.toKind,
            if (reverse.isEmpty()) "Links to" else "Linked both ways", target, link.toRef))
    }
    for ((id, group) in back) {
        if (id in forward) continue
        val (link, source) = group.first()
        val labels = group.mapNotNull { it.link.label }.distinct() - source.title
        add(LinkLine(link.id, (listOf(source.title) + labels).joinToString(" · "), link.toKind, "Linked from", source))
    }
}
