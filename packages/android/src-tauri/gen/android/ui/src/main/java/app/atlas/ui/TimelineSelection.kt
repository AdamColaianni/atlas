package app.atlas.ui

import androidx.compose.runtime.*

/** Select on a period's list. What is done with the rows picked is the lists' own: `bulk` does it for all of them, and calls back when they are done with. */
internal class PeriodSelection(private val bulk: (BulkAction, List<Node>, update: (Set<String>?) -> Unit) -> Unit) {
    private var picked by mutableStateOf<Set<String>?>(null)
    val active get() = picked != null

    /** Null while nothing is being selected. A row that has left the page is not picked any more. */
    fun pickedOf(rows: List<Row>): Set<String>? = picked?.let { ids -> rows.mapNotNullTo(LinkedHashSet()) { row -> row.id.takeIf { it in ids } } }

    fun select(on: Boolean) {
        picked = if (on) emptySet() else null
    }

    fun actions(rows: List<Row>, nodes: Map<String, Node>) = SelectionActions(::select, { id -> picked = picked?.let { if (id in it) it - id else it + id } }) { action ->
        bulk(action, pickedOf(rows).orEmpty().mapNotNull(nodes::get)) { added -> picked = added?.let { picked?.minus(it) } }
    }
}
