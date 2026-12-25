package app.atlas.ui

import android.content.SharedPreferences
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.onEach
import kotlinx.coroutines.flow.update
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

/** The things whose question was answered: it is not asked again on this phone. Only their ids are kept. */
internal class AnsweredOnce(private val key: String) {
    private var store: SharedPreferences? = null
    private val answered = MutableStateFlow(emptySet<String>())
    val ids: StateFlow<Set<String>> = answered

    fun keepIn(prefs: SharedPreferences) {
        store = prefs
        answered.value = prefs.getStringSet(key, null).orEmpty().toSet()
    }

    fun add(id: String) {
        answered.update { it + id }
        store?.edit()?.putStringSet(key, answered.value)?.apply()
    }
}

/**
 * "Done three times. Make it a routine?", and the one decision it asks for.
 * Do next offers all there are, an item's sheet its own, and a row the one
 * for what was just finished on it. Which there are is read a moment after
 * a change (`Query.late`), so one that was taken is hidden till then.
 */
@OptIn(ExperimentalCoroutinesApi::class)
internal class RoutineOffers(private val atlas: Atlas) {
    /** Offers that were answered with no. */
    private val declined = AnsweredOnce("routine.declined")
    private val taken = MutableStateFlow(emptySet<String>())

    /** What was finished since this screen was opened. */
    private val finished = MutableStateFlow(emptySet<String>())

    /** Runs a row's change, and says what went wrong with it. */
    var change: (String, suspend () -> Outcome) -> Unit = { _, _ -> }

    fun keepIn(prefs: SharedPreferences) = declined.keepIn(prefs)

    val open: Flow<List<Finishable>> = combine(
        atlas.reads.watch(PlanQueries.warnings).map { read -> read.data?.routineCandidates?.map { it.node } }
            .onEach { found -> if (found != null) taken.update { it.intersect(found.mapTo(HashSet()) { one -> one.node.id }) } },
        declined.ids, taken,
    ) { found, no, yes -> found.orEmpty().filter { it.node.id !in no && it.node.id !in yes } }.distinctUntilChanged()

    private class Offered(var one: Finishable, val answer: (Boolean) -> Unit)
    private val offered = HashMap<String, Offered>()

    /** By the id of what was just finished: how its row answers. Nothing is read for it until something is. */
    val onRows: Flow<Map<String, (Boolean) -> Unit>> = finished.flatMapLatest { ids ->
        if (ids.isEmpty()) flowOf(emptyMap())
        else open.map { found ->
            found.filter { it.node.id in ids }.associate { one ->
                // The same answer each time, so an equal row stays equal.
                one.node.id to offered.getOrPut(one.node.id) { Offered(one) { yes -> answer(offered.getValue(one.node.id).one, yes) } }.also { it.one = one }.answer
            }
        }
    }.distinctUntilChanged()

    fun finished(id: String) = finished.update { it + id }
    fun leave() {
        finished.value = emptySet()
    }

    fun answer(one: Finishable, yes: Boolean) = if (yes) change(one.node.id) { take(one) } else decline(one)

    fun decline(one: Finishable) = declined.add(one.node.id)

    /** It becomes a weekly routine, and when it was finished, that is the first time it was done. */
    suspend fun take(one: Finishable): Outcome {
        taken.update { it + one.node.id }
        return atlas.batch("Make a routine", listOfNotNull(
            "changeItemType" to buildJsonObject {
                put("itemId", one.node.id)
                put("itemType", "routine")
                putJsonObject("fields") { put("rhythm", "weekly") }
            },
            one.doneAt?.let { "logRoutine" to buildJsonObject { put("itemId", one.node.id); put("doneAt", it) } },
        )).also { if (it is Outcome.Failed) taken.update { ids -> ids - one.node.id } }
    }
}
