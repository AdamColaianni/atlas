package app.atlas.ui

import kotlin.math.roundToInt

/**
 * How long a start and each change take, a line each, for the phone's log.
 * It is there in the build that is used, since only that one is as fast as it
 * is. Names of steps and operations, and numbers: nothing of what is in
 * Atlas may ever be given to this.
 *
 * `began`: when the app's process did, on the clock of `now`, in milliseconds.
 */
class Timing(private val began: Long, private val now: () -> Long, private val say: (String) -> Unit) {
    private val steps = LinkedHashMap<String, Int>()
    private var started = false
    private val changes = HashMap<String, Pair<String, Long>>()
    private val made = HashMap<String, Long>()

    /** A step of the start is done. The first time counts. */
    fun step(name: String) {
        if (!started) steps.putIfAbsent(name, (now() - began).toInt())
    }

    /** The engine's own steps, counted from when its Worker began. */
    internal fun engine(ms: Map<String, Double>) = ms.forEach { (name, at) -> steps.putIfAbsent("worker.$name", at.roundToInt()) }

    /** The last step: the screen shows what the engine answered. */
    internal fun started() {
        if (started) return
        step("answers")
        started = true
        say("start, ms: " + steps.entries.joinToString { "${it.key} ${it.value}" })
    }

    internal fun tapped(opId: String, name: String) {
        changes[opId] = name to now()
    }

    internal fun made(opId: String) {
        if (opId in changes) made.putIfAbsent(opId, now())
    }

    internal fun ended(opId: String, how: String) {
        val (name, at) = changes.remove(opId) ?: return
        val shown = made.remove(opId)?.let { "made ${it - at}, " } ?: ""
        say("$name, ms: $shown$how ${now() - at}")
    }
}
