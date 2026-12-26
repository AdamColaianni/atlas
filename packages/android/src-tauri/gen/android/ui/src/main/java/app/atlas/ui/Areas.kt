package app.atlas.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.*
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

data class AreaCard(
    val id: String, val title: String, val description: String, val topics: Int, val items: Int,
    val open: Int, val scheduled: Int, val slipped: Int = 0, val private: Boolean = false,
)
data class TreeEntry(val id: String, val title: String, val count: Int? = null, val private: Boolean = false, val project: Boolean = false)
data class TreeState(
    val path: List<Choice>, val groups: Map<String, List<TreeEntry>>, val items: List<Row> = emptyList(),
    val reordering: Boolean = false,
)
data class AreasState(val groups: Map<String, List<AreaCard>>, val tree: TreeState? = null, val reordering: Boolean = false)
data class AreaActions(
    val tree: (Boolean) -> Unit, val create: () -> Unit, val open: (String) -> Unit, val backTo: (Int) -> Unit,
    val finish: (Row) -> Unit, val order: (Boolean) -> Unit, val shift: (String, Int) -> Unit,
)

@Composable
internal fun Segment(labels: List<String>, active: Int, size: Dp = target, pick: (Int) -> Unit) {
    Line(Modifier.background(colors.panel, control).border(1.dp, colors.edge, control).padding(4.dp), 2) {
        labels.forEachIndexed { i, label ->
            val selected = i == active
            Box(Modifier.defaultMinSize(size, size).clip(RoundedCornerShape(5.dp))
                .background(if (selected) colors.tint else Color.Transparent)
                .semantics { this.selected = selected }.clickable(role = Role.Tab) { pick(i) }
                .padding(horizontal = 10.dp), contentAlignment = Alignment.Center) {
                Words(label, 14, if (selected) colors.acc else colors.ink, if (selected) 650 else 500)
            }
        }
    }
}

@Composable
internal fun AreaMenu(groups: Map<String, List<AreaCard>>, open: (String) -> Unit) {
    groups.forEach { (label, areas) ->
        Space(10); Rule(); Space(10)
        Words(label, 13, colors.mute, 650, Modifier.padding(horizontal = 10.dp))
        areas.forEach { area ->
            Line(Modifier.fillMaxWidth().heightIn(min = target).clip(control).clickable { open(area.id) }.padding(horizontal = 10.dp)) {
                Glyph(Mark.Folder, size = 16)
                if (area.private) Glyph(Mark.Lock, size = 14, label = "Private")
                Words(area.title, 14, weight = 500, modifier = Modifier.weight(1f), lines = 1)
                Words("${area.open}", 13, colors.mute)
            }
        }
    }
}

@Composable
internal fun AreasScreen(state: AreasState, actions: AreaActions) {
    val tree = state.tree
    val path = tree?.path.orEmpty()
    val reorder = tree?.reordering ?: state.reordering
    BackHandler(path.isNotEmpty() || reorder) {
        if (reorder) actions.order(false) else actions.backTo(path.lastIndex)
    }
    Column(Modifier.fillMaxSize().padding(horizontal = gutter)) {
        Line(Modifier.fillMaxWidth().padding(top = 16.dp, bottom = 6.dp)) {
            Title(if (tree == null) "Areas" else "Tree", modifier = Modifier.weight(1f))
            Segment(listOf("Cards", "Tree"), if (tree == null) 0 else 1) { actions.tree(it == 1) }
        }
        if (tree == null) {
            LazyColumn(contentPadding = PaddingValues(bottom = pageTail)) {
                item {
                    Words("Browse areas, topics and items.", color = colors.mute)
                    Space(10)
                    Line {
                        if (reorder || state.groups.values.any { it.size > 1 }) {
                            Link(if (reorder) "Done" else "Reorder", modifier = Modifier.width(76.dp).heightIn(min = 48.dp)) { actions.order(!reorder) }
                        }
                        Button("New area", icon = Mark.Plus, click = actions.create)
                    }
                    if (state.groups.isEmpty()) { Space(16); Panel { Empty("No areas yet.") } }
                }
                state.groups.forEach { (label, rows) ->
                    item { Section(label) }
                    if (reorder) itemsIndexed(rows, key = { _, area -> area.id }) { i, area ->
                        Slice(i == 0, i == rows.lastIndex) { OrderLine(area.id, area.title, i, rows.size, actions.shift, private = area.private) }
                    } else items(rows, key = { it.id }) { area ->
                        Panel(Modifier.clip(card).clickable { actions.open(area.id) }) {
                            Column(Modifier.padding(18.dp)) {
                                Line {
                                    Glyph(Mark.Folder, colors.acc)
                                    if (area.private) Glyph(Mark.Lock, size = 16, label = "Private")
                                    Title(area.title, 17)
                                }
                                if (area.description.isNotBlank()) { Space(8); Words(area.description, 14, colors.mute) }
                                Space(18); Rule(); Space(12)
                                Wrap(gap = 10) {
                                    Words(if (area.topics == 1) "1 topic" else "${area.topics} topics", 13, colors.mute)
                                    Words(if (area.items == 1) "1 item" else "${area.items} items", 13, colors.mute)
                                    Words("${area.open} open", 13, colors.acc, 600)
                                    Words("${area.scheduled} scheduled", 13, colors.acc, 600)
                                    if (area.slipped > 0) Words("${area.slipped} slipped", 13, colors.warn)
                                }
                            }
                        }
                        Space(14)
                    }
                }
            }
        } else {
            Line(gap = 4) {
                Link("Areas", size = 13) { actions.backTo(0) }
                path.forEachIndexed { index, choice ->
                    Words("›", color = colors.mute)
                    if (index == path.lastIndex) Words(choice.title, 13, colors.mute, modifier = Modifier.weight(1f, false))
                    else Link(choice.title, modifier = Modifier.weight(1f, false), size = 13) { actions.backTo(index + 1) }
                }
                if (path.isNotEmpty() || reorder || tree.groups.values.any { it.size > 1 }) Link(if (reorder) "Done" else "Reorder", modifier = Modifier.width(76.dp).heightIn(min = 48.dp), size = 13) { actions.order(!reorder) }
            }
            Space(10)
            key(path) {
                LazyColumn(contentPadding = PaddingValues(bottom = pageTail)) {
                    item {
                        Slice(true, false) {
                            Words(when (path.size) {
                                0 -> "Areas"
                                1 -> "Topics in ${path.last().title}"
                                else -> "Items in ${path.last().title}"
                            }, 15, weight = 650, modifier = Modifier.fillMaxWidth().background(colors.soft).padding(14.dp))
                        }
                    }
                    if (path.size == 2) {
                        itemsIndexed(tree.items, key = { _, row -> row.id }) { i, row ->
                            Slice(false, i == tree.items.lastIndex) {
                                if (reorder) OrderLine(row.id, row.title, i, tree.items.size, actions.shift, row)
                                else TaskRow(row, home = false, typeLabel = true, open = { actions.open(row.id) }, finish = { actions.finish(row) })
                            }
                        }
                        if (tree.items.isEmpty()) item { Slice(false, true) { Empty("No items yet.") } }
                    } else {
                        tree.groups.forEach { (group, entries) ->
                            if (group.isNotBlank()) item {
                                Slice(false, false) { Words(group, 13, colors.mute, 650, Modifier.padding(14.dp)) }
                            }
                            itemsIndexed(entries, key = { _, entry -> entry.id }) { i, entry ->
                                Slice(false, group == tree.groups.keys.last() && i == entries.lastIndex) {
                                    if (reorder) OrderLine(entry.id, entry.title, i, entries.size, actions.shift, private = entry.private)
                                    else Line(Modifier.fillMaxWidth().heightIn(min = 52.dp).clickable { actions.open(entry.id) }.padding(horizontal = 14.dp)) {
                                        if (entry.private) Glyph(Mark.Lock, label = "Private", size = 16)
                                        Words(entry.title, weight = 500, modifier = Modifier.weight(1f))
                                        if (entry.project) Words("◆", 14, colors.proj, modifier = Modifier.semantics { contentDescription = "Project" })
                                        entry.count?.let { Words("$it", 13, colors.mute) }
                                        Glyph(Mark.Right, size = 14)
                                    }
                                }
                            }
                        }
                        if (tree.groups.isEmpty()) item { Slice(false, true) { Empty("Nothing here yet.") } }
                    }
                }
            }
        }
    }
}

@Composable
internal fun OrderLine(id: String, title: String, index: Int, size: Int, shift: (String, Int) -> Unit, entry: Row? = null, private: Boolean = entry?.locked != null) {
    Line(Modifier.fillMaxWidth().heightIn(min = 54.dp).padding(start = 12.dp, end = 4.dp), 0) {
        PrivacyMark(private)
        Column(Modifier.weight(1f)) { Words(title); if (entry != null) EntryDetails(entry) }
        if (index > 0) TapIcon(Mark.Up, "Move $title up", size = 48.dp) { shift(id, -1) } else Space(48)
        if (index < size - 1) TapIcon(Mark.Down, "Move $title down", size = 48.dp) { shift(id, 1) } else Space(48)
    }
}

data class TopicState(
    val id: String, val title: String, val privacy: Privacy, val rows: List<Row>,
    val project: Boolean = false, val schedule: ScheduleState? = null, val summary: String? = null,
    val archived: Boolean = false, val expanded: Boolean = false, val links: List<LinkLine> = emptyList(),
    val waiting: String? = null, val archive: List<Row> = emptyList(),
    val originals: List<Original> = emptyList(), val history: List<HistoryLine> = emptyList(),
    val finishOffer: ((Boolean) -> Unit)? = null,
    val notes: String? = null,
    val loadingSources: Boolean = false,
    val fields: List<Pair<String, String>> = emptyList(),
    val merged: List<MergedLine> = emptyList(),
    val routineLog: List<String> = emptyList(),
    val singleItem: Boolean = false,
)
data class AreaState(
    val id: String, val title: String, val description: String, val kind: String, val reference: Boolean,
    val privacy: Privacy, val topics: List<TopicState>, val archived: Boolean = false,
    val expanded: Boolean = false, val selection: Set<String>? = null, val reordering: Boolean = false,
    val pinned: List<EntryLine> = emptyList(), val crowded: Boolean = false,
    val originals: List<Original> = emptyList(), val history: List<HistoryLine> = emptyList(),
    val links: List<LinkLine> = emptyList(),
    val visitTopicId: String? = null, val openTopicSettings: Boolean = true,
    val loadingSources: Boolean = false,
    val fields: List<Pair<String, String>> = emptyList(),
    val merged: List<MergedLine> = emptyList(),
    val routineLog: List<String> = emptyList(),
)
enum class BulkAction { Schedule, Move, List, Archive, Delete, Next }
data class SelectionActions(val select: (Boolean) -> Unit, val pick: (String) -> Unit, val bulk: (BulkAction) -> Unit)
data class AreaPageActions(
    val all: () -> Unit, val createTopic: () -> Unit, val tree: () -> Unit, val open: (String) -> Unit,
    val reference: (Boolean) -> Unit, val privacy: (String, Boolean) -> Unit, val project: (String, Boolean) -> Unit,
    val schedule: (String, ScheduleChange) -> Unit, val act: (String, NodeAction) -> Unit, val finish: (Row) -> Unit,
    val follow: (LinkLine) -> Unit, val unlink: (String) -> Unit, val selection: SelectionActions,
    val order: (Boolean) -> Unit, val shift: (String, Int) -> Unit,
    val openList: (String) -> Unit = {}, val editWords: (String) -> Unit = {}, val undoBatch: (String) -> Unit = {},
)

@Composable
internal fun SelectionBar(ids: Set<String>, actions: SelectionActions) {
    Panel {
        Column(Modifier.padding(8.dp)) {
            Line(Modifier.fillMaxWidth(), 6) {
                Words("${ids.size} selected", 14, weight = 600, modifier = Modifier.weight(1f))
                Link("Cancel") { actions.select(false) }
                if (ids.isNotEmpty()) {
                    Button("Delete", danger = true, compact = true) { actions.bulk(BulkAction.Delete) }
                    Button("Archive", compact = true) { actions.bulk(BulkAction.Archive) }
                }
            }
            if (ids.isNotEmpty()) {
                Space(6)
                ActionRow {
                    Button("Make list", compact = true) { actions.bulk(BulkAction.List) }
                    Button("Move", compact = true) { actions.bulk(BulkAction.Move) }
                    Button("Schedule", compact = true) { actions.bulk(BulkAction.Schedule) }
                    Button("+ Do next", Modifier.heightIn(min = 48.dp), compact = true) { actions.bulk(BulkAction.Next) }
                }
            }
        }
    }
}

@Composable
internal fun PickLine(row: Row, selected: Boolean, pick: (String) -> Unit) {
    Line(Modifier.fillMaxWidth().heightIn(min = 56.dp).background(if (selected) colors.tint else colors.panel)
        .semantics { toggleableState = ToggleableState(selected) }.clickable(role = Role.Checkbox) { pick(row.id) }.padding(12.dp)) {
        Box {
            Glyph(Mark.Task, if (selected) colors.acc else colors.edge, 21)
            if (selected) Glyph(Mark.Check, colors.acc, 21)
        }
        PrivacyMark(row.locked != null)
        Column { Words(row.title, weight = 500); Words(row.home, 13, colors.mute); EntryDetails(row) }
    }
}

@Composable
internal fun ProjectOffer(title: String, answer: (Boolean) -> Unit) {
    Column(Modifier.fillMaxWidth().background(colors.tint, control).padding(12.dp)) {
        Words("All tasks are done.", 14, colors.acc, 600)
        Words("Is “$title” finished?")
        Space(10)
        ActionRow {
            Button("Keep open") { answer(false) }
            Button("Finish project", filled = true) { answer(true) }
        }
    }
}

@Composable
private fun SettingsSources(
    originals: List<Original>, history: List<HistoryLine>, actions: AreaPageActions,
    merged: List<MergedLine>, id: String, routineLog: List<String>, loading: Boolean,
) {
    // Only an early open needs a reserved row. Keep its height even if the
    // lazy list recycles this item. Only a tap can expand it into records.
    var reveal by rememberSaveable(id) { mutableStateOf(!loading) }
    if (!reveal) {
        val row = Modifier.height(48.dp)
        when {
            loading -> Box(row, contentAlignment = Alignment.CenterStart) { Words("Loading history…", 14, colors.mute) }
            history.isEmpty() && originals.isEmpty() && merged.isEmpty() && routineLog.isEmpty() ->
                Box(row, contentAlignment = Alignment.CenterStart) { Words("No history.", 14, colors.mute) }
            else -> Link(if (merged.isEmpty()) "Show history" else "Show history and merges", Mark.Down, row) { reveal = true }
        }
        return
    }
    RoutineLog(id, routineLog)
    if (originals.isNotEmpty() || history.isNotEmpty()) Sources(originals, history, actions.editWords, actions.undoBatch)
    Merged(merged)
}

@Composable
internal fun AreaPage(state: AreaState, actions: AreaPageActions, scroll: LazyListState = rememberLazyListState()) {
    var settings by remember(state.id) { mutableStateOf(state.expanded) }
    val visit = state.topics.find { it.id == state.visitTopicId }
    var expanded by remember(state.id) {
        mutableStateOf(state.topics.filter { if (it == visit) state.openTopicSettings else it.expanded }.map { it.id }.toSet())
    }
    var unfolded by remember(state.id) { mutableStateOf(if (visit?.archived == true) setOf(state.id) else emptySet()) }
    val order = state.reordering
    val select = state.selection
    val (hidden, current) = state.topics.partition { it.archived }
    val routines = if (order) emptyList() else current.flatMap { it.rows }.filter { it.routine != null }
    val topics = if (state.id in unfolded) current + hidden else current
    fun TopicState.activeRows() = if (order || archived) rows else rows.filter { it.routine == null }
    fun TopicState.visibleRows(active: List<Row>) = if (id in unfolded) active + this.archive else active
    if (visit != null) DisposableEffect(state.id, visit.id, state.openTopicSettings) {
        expanded = if (state.openTopicSettings) expanded + visit.id else expanded - visit.id
        if (visit.archived) unfolded = unfolded + state.id
        // Include the path and heading, optional toolbar, pins, routines and the archive fold.
        var index = 2 + state.pinned.size
        if (select != null || order) index++
        if (routines.isNotEmpty()) index += 1 + routines.size
        if (visit.archived) index++
        for (topic in current + hidden) {
            if (topic.id == visit.id) break
            index += 2 + topic.visibleRows(topic.activeRows()).size // heading and trailing space
            if (topic.archive.isNotEmpty()) index++
        }
        // Ask before the first measure, so the area never paints its top before the topic.
        scroll.requestScrollToItem(index)
        onDispose {}
    }
    LazyColumn(state = scroll, contentPadding = pagePadding) {
        item {
            Line(gap = 10) {
                Link("Areas", size = 13, click = actions.all)
                Words("›  ${state.title}", 13, colors.mute, modifier = Modifier.weight(1f), lines = 1)
                if (state.crowded) Pill("${current.size} topics · split?", colors.warn, colors.warnBg)
            }
        }
        if (select != null || order) stickyHeader {
            if (select != null) SelectionBar(select, actions.selection)
            else Panel { Line(Modifier.padding(horizontal = 12.dp)) {
                Words("Reorder", weight = 650, modifier = Modifier.weight(1f))
                Link("Done") { actions.order(false) }
            } }
        }
        item {
            Line {
                if (!state.privacy.readable) Glyph(Mark.Lock, label = "Private")
                Title(state.title, modifier = Modifier.weight(1f))
                Link("Open in tree", Mark.Tree, click = actions.tree)
            }
            if (state.description.isNotBlank()) { Space(6); Words(state.description, color = colors.mute) }
            state.fields.forEach { (key, value) -> Property(key) { Words(value) } }
            LinkRows(state.links, actions.follow)
            Space(6)
            Line {
                Wrap(Modifier.weight(1f)) {
                    Pill(if (state.archived) "Archived" else if (state.reference) "reference" else "current")
                    Pill("kind · ${state.kind}")
                }
                Link("Area settings", Mark.Settings, selected = settings) { settings = !settings }
            }
            if (settings) {
                Space(10)
                Panel {
                    Column(Modifier.padding(12.dp)) {
                        Wrap(gap = 12) {
                            Segment(listOf("Current", "Reference"), if (state.reference) 1 else 0) { actions.reference(it == 1) }
                            Access(state.privacy, { actions.privacy(state.id, it) }, true)
                        }
                        Space(8)
                        NodeControls("area", state.archived) { actions.act(state.id, it) }
                        SettingsSources(state.originals, state.history, actions, state.merged, state.id, state.routineLog, state.loadingSources)
                    }
                }
            }
            if (!order && select == null) {
                Space(8)
                Rule()
                Space(12)
                Line(Modifier.fillMaxWidth(), 16) {
                    Link("Reorder") { actions.order(true) }
                    Link("Select") { actions.selection.select(true) }
                    Spacer(Modifier.weight(1f))
                    Button("New topic", icon = Mark.Plus, compact = true, click = actions.createTopic)
                }
            }
            Space(14)
        }
        itemsIndexed(state.pinned, key = { _, entry -> "pin-${entry.id}" }) { i, entry ->
            Slice(i == 0, i == state.pinned.lastIndex) { Entry(entry, actions.openList) }
            if (i == state.pinned.lastIndex) Space(16)
        }
        if (routines.isNotEmpty()) {
            item("routines") {
                Slice(true, false) { PanelHead("Routines", routines.size.toString(), Mark.Routine) }
            }
            itemsIndexed(routines, key = { _, row -> row.id }) { i, row ->
                Slice(false, i == routines.lastIndex) {
                    if (select != null) PickLine(row, row.id in select, actions.selection.pick)
                    else TaskRow(row, home = false, open = { actions.open(row.id) }, finish = { actions.finish(row) })
                }
                if (i == routines.lastIndex) Space(16)
            }
        }
        fun archivedTopics() {
            item("archived-topics") {
                Link("Archived · ${hidden.size}", if (state.id in unfolded) Mark.Down else Mark.Right) {
                    unfolded = if (state.id in unfolded) unfolded - state.id else unfolded + state.id
                }
            }
        }
        topics.forEachIndexed { index, topic ->
            if (index == current.size) archivedTopics()
            val id = topic.id
            val active = topic.activeRows()
            val rows = topic.visibleRows(active)
            val done = active.count { it.done && it.routineOffer == null }
            val open = active.size - done
            val hasArchive = topic.archive.isNotEmpty()
            item("topic-$id") {
                Slice(true, rows.isEmpty() && !hasArchive) {
                    if (order) OrderLine(id, topic.title, index, topics.size, actions.shift, private = !topic.privacy.readable)
                    else {
                        Column(Modifier.padding(12.dp)) {
                            Line {
                                Column(Modifier.weight(1f)) {
                                    Wrap {
                                        if (!topic.privacy.readable || topic.privacy.inheritedFrom != null) Glyph(Mark.Lock, size = 15, label = "Private")
                                        Title(topic.title, 17)
                                        if (topic.project) Pill("Project", colors.proj, colors.projBg)
                                    }
                                    val count = when {
                                        done > 0 -> "$open open · $done done"
                                        open == 1 -> "1 item"
                                        else -> "$open items"
                                    }
                                    // Warnings arrive after the tree. Only the colours change then.
                                    if (topic.rows.size == 1 && !topic.archived && !state.archived) Wrap(gap = 6) {
                                        Pill(count,
                                            if (topic.singleItem) colors.warn else colors.mute,
                                            if (topic.singleItem) colors.warnBg else Color.Transparent)
                                        topic.summary?.let { Words(it, 13, colors.mute) }
                                    } else Words(listOfNotNull(count, topic.summary).joinToString(" · "), 13, colors.mute)
                                }
                                TapIcon(Mark.Settings, "Topic settings for ${topic.title}", colors.acc,
                                    if (id in expanded) colors.tint else Color.Transparent, selected = id in expanded) {
                                    expanded = if (id in expanded) expanded - id else expanded + id
                                }
                            }
                            topic.notes?.takeIf { it.isNotBlank() }?.let { Space(6); Words(it) }
                            topic.fields.forEach { (key, value) -> Property(key) { Words(value) } }
                            val editLinks = topic.project && topic.schedule != null && id in expanded
                            if (!editLinks) LinkRows(topic.links, actions.follow)
                            topic.finishOffer?.let { answer ->
                                Space(10)
                                ProjectOffer(topic.title, answer)
                            }
                            if (id in expanded) {
                                Space(10); Rule(); Space(10)
                                Wrap(gap = 14) {
                                    SwitchLine("Project", topic.project) { actions.project(id, it) }
                                    Access(topic.privacy, { actions.privacy(id, it) }, true)
                                }
                                NodeControls("topic", topic.archived) { actions.act(id, it) }
                                if (topic.project && topic.schedule != null) {
                                    Link(if (topic.waiting == null) "Mark waiting…" else "Clear waiting") {
                                        actions.act(id, if (topic.waiting == null) NodeAction.Wait else NodeAction.Resume)
                                    }
                                    Schedule(topic.schedule) { actions.schedule(id, it) }
                                }
                                if (editLinks) Links(topic.links, { actions.act(id, NodeAction.AddLink) }, actions.follow, actions.unlink)
                                SettingsSources(topic.originals, topic.history, actions, topic.merged, topic.id, topic.routineLog, topic.loadingSources)
                            }
                            if (active.isEmpty() && topic.rows.isNotEmpty()) {
                                Space(8); Words("See Routines above.", 14, colors.mute)
                            }
                        }
                    }
                }
            }
            itemsIndexed(rows, key = { _, row -> row.id }) { i, row ->
                Slice(false, i == rows.lastIndex && !hasArchive) {
                    when {
                        order -> OrderLine(row.id, row.title, i, rows.size, actions.shift, row)
                        select != null -> PickLine(row, row.id in select, actions.selection.pick)
                        else -> TaskRow(row, home = false, typeLabel = true, open = { actions.open(row.id) }, finish = { actions.finish(row) })
                    }
                }
            }
            if (hasArchive) item {
                Slice(false, true) {
                    Link("Archived · ${topic.archive.size}", if (id in unfolded) Mark.Down else Mark.Right, Modifier.padding(horizontal = 12.dp)) {
                        unfolded = if (id in unfolded) unfolded - id else unfolded + id
                    }
                }
            }
            item { Space(16) }
        }
        if (hidden.isNotEmpty() && state.id !in unfolded) archivedTopics()
    }
}
