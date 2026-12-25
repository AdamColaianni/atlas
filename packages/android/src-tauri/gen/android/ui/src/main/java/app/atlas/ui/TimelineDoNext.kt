package app.atlas.ui

import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.*
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject

/** Slipped things of one period that has ended, two or more. */
internal class CarryGroup(val period: Choice, val ids: List<String>, val choices: List<WindowChoice>)

/** What Do next shows besides its rows. */
internal class DoNextBeside(val groups: List<CarryGroup>, val offers: List<Finishable>, val places: Map<String, String>)

internal fun besideOf(context: RowContext, next: DoNext, overdue: List<Node>, offers: List<Finishable>): DoNextBeside {
    val candidates = next.candidates
    val windows = context.windows
    val groups = candidates.slipped.filter { it.windowKind == "period" }.groupBy { it.periodId }.mapNotNull { (id, nodes) ->
        val period = context.periods[id]
        if (period == null || period.endDate >= context.format.today || nodes.size < 2) null
        else CarryGroup(Choice(period.id, period.title), nodes.map { it.id }, windows)
    }.sortedBy { context.periods.getValue(it.period.id).startDate }
    return DoNextBeside(groups, offers,
        placesOf(next.entries.map { it.node } + candidates.slipped + candidates.openWindows + candidates.oftenRepeated + overdue))
}

/** Another window for a slipped thing answers its slip, which counts it (`packages/web/src/views/slips.ts`). */
internal fun answerSlip(id: String, choice: WindowChoice): Pair<String, JsonObject> = "resolveSlip" to buildJsonObject {
    put("nodeId", id)
    putJsonObject("decision") {
        if (choice.kind == "someday") put("kind", "someday")
        else {
            put("kind", "new_window")
            put("window", windowJson(choice))
        }
    }
}

/** To another period in one operation; anywhere else, each slip answered, in one batch. One Undo either way. */
internal suspend fun Atlas.carry(group: CarryGroup, to: WindowChoice): Outcome {
    val outcome = if (to.kind == "period") run("carryPeriod", buildJsonObject {
        put("fromPeriodId", group.period.id)
        put("toPeriodId", to.value)
        putJsonArray("nodeIds") { group.ids.forEach { add(JsonPrimitive(it)) } }
    })
    else batch("Carry ${group.ids.size} from ${group.period.title}", group.ids.map { answerSlip(it, to) })
    return outcome.saying("Carried ${group.ids.size} from ${group.period.title} to ${to.label}.")
}

@Composable
internal fun DoNextPage(planning: Planning, atlas: Atlas, state: View<DoNextData>, scroll: LazyListState, act: (Row, TaskAction) -> Unit, split: (id: String) -> Unit, area: VisitArea) {
    val view by planning.beside.collectAsStateWithLifecycle()
    val beside = (view as? View.Ready)?.data
    val offers = beside?.offers.orEmpty()
    val open = { row: Row -> planning.open(row.id, beside?.places.orEmpty(), area) }
    DoNextScreen(state, scroll, planning::retry, act, open,
        shift = planning::shift,
        slipCounts = (state as? View.Ready)?.data?.slips.orEmpty(),
        // An item's parts are the tasks of a topic made of it. A project has them already, on its page.
        split = { row -> if (row.kind == "topic") open(row) else split(row.id) },
        carry = if (beside?.groups.isNullOrEmpty()) null else planning::beginCarry,
        offer = if (offers.isEmpty()) null else ({ offers.forEach { one -> key(one.node.id) { RoutineOffer(one.node.title) { atlas.offers.answer(one, it) } } } }))
    if (planning.carrying && beside != null) {
        val groups = planning.carryGroups(beside.groups)
        if (groups.isEmpty()) LaunchedEffect(Unit) { planning.carryEnded() }
        else CarrySheet(groups.map { CarryState(it.period, it.ids.size, it.choices, planning.carryProblems[it.period.id]) }, planning::closeCarry) { id, choice ->
            groups.find { it.period.id == id }?.let { planning.carry(it, choice) }
        }
    }
}
