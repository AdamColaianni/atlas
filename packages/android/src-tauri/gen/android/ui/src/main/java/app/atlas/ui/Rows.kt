package app.atlas.ui

import androidx.compose.runtime.Immutable
import java.time.DateTimeException
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlinx.serialization.json.JsonPrimitive

/** Labels, in the words of `packages/web/src/format/dates.ts`. "Today" is the engine's, never the phone's. A value that is not a date comes back as it is. */
class Format(zone: String, val today: String) {
    private val zone: ZoneId = try {
        ZoneId.of(zone)
    } catch (_: DateTimeException) {
        ZoneOffset.UTC
    }

    private fun show(date: LocalDate, pattern: String): String = date.format(DateTimeFormatter.ofPattern(pattern, Locale.US))
    private fun yearOf(date: LocalDate): String = if (date.year.toString() == today.take(4)) "" else ", ${date.year}"
    private inline fun shown(value: String, how: (LocalDate) -> String): String = try {
        how(LocalDate.parse(value))
    } catch (_: DateTimeException) {
        value
    }

    /** "Wed, Mar 10", with the year when it is not this one. */
    fun date(value: String): String = shown(value) { show(it, "EEE, MMM d") + yearOf(it) }

    /** "Wednesday, March 10". */
    fun long(value: String): String = shown(value) { show(it, "EEEE, MMMM d") }
    fun month(value: String): String = shown(value) { show(it, "MMMM yyyy") }

    /** "Mar 8 – 14", "Mar 29 – Apr 4", "Dec 28, 2027 – Jan 3, 2028". */
    fun range(start: String, end: String): String = shown(start) { from ->
        val to = try {
            LocalDate.parse(end)
        } catch (_: DateTimeException) {
            return "$start – $end"
        }
        when {
            from.year != to.year -> "${show(from, "MMM d, yyyy")} – ${show(to, "MMM d, yyyy")}"
            from == to -> show(from, "MMM d") + yearOf(from)
            from.month == to.month -> "${show(from, "MMM d")} – ${to.dayOfMonth}${yearOf(from)}"
            else -> "${show(from, "MMM d")} – ${show(to, "MMM d")}${yearOf(from)}"
        }
    }

    /** The day an instant falls on in the user's time zone. */
    fun dayOf(at: String): String = try {
        Instant.parse(at).atZone(zone).toLocalDate().toString()
    } catch (_: DateTimeException) {
        at
    }

    /** "Wed, Mar 10, 3:00 PM". */
    fun instant(at: String): String = try {
        "${date(dayOf(at))}, ${Instant.parse(at).atZone(zone).format(DateTimeFormatter.ofPattern("h:mm a", Locale.US))}"
    } catch (_: DateTimeException) {
        at
    }
}

internal val RHYTHMS = mapOf("Daily" to "daily", "Weekly" to "weekly", "Every two weeks" to "every-two-weeks", "Monthly" to "monthly",
    "Every six months" to "every-six-months", "Yearly" to "yearly")

internal fun rhythmLabel(stored: String?): String = when (stored) {
    null, "" -> "No rhythm set"
    else -> RHYTHMS.entries.find { it.value == stored }?.key ?: stored
}

/** What a row needs besides its node. */
class RowContext(val format: Format, val periods: Map<String, Period>, private val forward: Map<String, Boolean>, private val privateAreas: Set<String>, private val offers: Map<String, (Boolean) -> Unit> = emptyMap(),
    private val anchors: Map<String, Node> = emptyMap(),
) {
    internal fun anchor(node: Node) = anchors[node.relativeTo]

    /** What is on Do next. */
    internal val next: Set<String> get() = forward.keys

    /**
     * The windows always on offer (`windowChoices` in `packages/web/src/views/detail.ts`). A period whose name another
     * one on offer has as well shows its dates, to tell them apart: "Spring · Mar 1 – May 30".
     */
    internal val windows: List<WindowChoice> by lazy(LazyThreadSafetyMode.PUBLICATION) {
        val names = periods.values.filter { it.archivedAt == null && it.endDate >= format.today }.groupingBy { it.title }.eachCount()
        windowsFor(format, periods.values.map { if ((names[it.title] ?: 0) > 1) it.copy(title = "${it.title} · ${format.range(it.startDate, it.endDate)}") else it })
    }

    /** A row of something finished, with the day it was. */
    internal fun finished(node: Node, doneAt: String?): Row = row(node).copy(finished = doneAt?.let { format.date(format.dayOf(it)) })

    /** One node as one row, as `rowOf` in `packages/web/src/views/shapes.ts` makes it: core's own states and flags, with labels. */
    fun row(node: Node): Row {
        val routine = node.itemType == "routine"
        val lastDone = node.lastDoneAt?.let(format::dayOf)
        return Row(
            id = node.id,
            kind = node.itemType ?: node.kind,
            periodId = node.periodId,
            onNext = node.id in forward,
            title = node.title,
            home = when (node.kind) {
                "item" -> listOfNotNull(node.areaTitle, node.topicTitle).joinToString(" › ")
                "topic" -> node.areaTitle
                else -> ""
            },
            doable = node.status != null,
            done = node.status == "done",
            routine = if (!routine) null else Routine(
                rhythmLabel((node.fields["rhythm"] as? JsonPrimitive)?.takeIf { it.isString }?.content),
                lastDone?.let(format::date), lastDone == format.today,
            ),
            waiting = if (node.status == "waiting") "Waiting" + ((node.fields["waitingOn"] as? JsonPrimitive)?.takeIf { it.isString }?.let { " · ${it.content}" } ?: "") else null,
            window = window(node),
            slipped = node.slipped,
            deadline = node.deadline?.let(format::date),
            overdue = node.overdue,
            repeats = node.repeatCount,
            yearly = node.yearly,
            pulledForward = forward[node.id] == true,
            locked = locked(node),
            routineOffer = if (node.status == "done") offers[node.id] else null,
        )
    }

    private fun window(node: Node): String? {
        val start = node.effectiveStart
        return when (node.windowKind) {
            null -> node.inheritedWindow?.let { format.range(it.start, it.end) }
            "day" -> start?.let(format::date) ?: "A day"
            "week" -> start?.let { "Week of ${format.range(it, it)}" } ?: "A week"
            "month" -> start?.let(format::month) ?: "A month"
            "period" -> periods[node.periodId]?.title ?: "A period"
            "relative" -> relativeOf(node, anchor(node))?.label
            "someday" -> "Someday"
            else -> null
        }
    }

    private fun locked(node: Node): String? = when {
        node.effectivePrivacy != "none" -> null
        node.kind != "area" && node.areaId in privateAreas -> "Private through ${node.areaTitle}"
        node.privacy == "none" -> "Private"
        node.kind == "item" && node.topicTitle != null -> "Private through ${node.topicTitle}"
        else -> "Private through its parent"
    }
}

@Immutable
data class Routine(val rhythm: String, val lastDone: String?, val doneToday: Boolean)

@Immutable
data class Row(
    val id: String,
    val title: String,
    /** Where it lives: "Garden › To buy". */
    val home: String,
    /** A thing to do: only these have a box. */
    val doable: Boolean,
    val done: Boolean,
    val routine: Routine?,
    val waiting: String?,
    val window: String?,
    val slipped: Boolean,
    val deadline: String?,
    val overdue: Boolean,
    val repeats: Int,
    val pulledForward: Boolean,
    /** What its lock says, or null when agents can read it. */
    val locked: String?,
    val kind: String = "task",
    val periodId: String? = null,
    val onNext: Boolean = false,
    val finished: String? = null,
    /** Answer the third-completion offer for this item, when available. */
    val routineOffer: ((Boolean) -> Unit)? = null,
    /** Topic progress on a list, or the number open under By type. */
    val progress: String? = null,
    val yearly: Boolean = false,
)

// A date can be set to repeat before its first date has been entered.
internal val Node.yearly get() = dated?.repeats == "yearly" ||
    (itemType == "date" && dated == null && fields["repeats"] == JsonPrimitive("yearly"))

internal fun yearlyLabel(type: String?) = if (type == "person") "Birthday · Yearly" else "Yearly"
internal val Node.yearlyLabel get() = if (yearly) yearlyLabel(itemType) else null
