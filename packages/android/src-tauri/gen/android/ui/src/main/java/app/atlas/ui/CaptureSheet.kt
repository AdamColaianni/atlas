package app.atlas.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.*
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.unit.dp

internal enum class Answer { Same, Part, Related, Again }

internal data class CaptureActions(
    val close: () -> Unit, val later: () -> Unit, val place: () -> Unit,
    val choose: (PlaceChoice) -> Unit, val answer: (Row, Answer) -> Unit, val again: () -> Unit,
    val createArea: (() -> Unit)? = null, val createTopic: ((Choice) -> Unit)? = null,
)

@Composable
internal fun CaptureSheet(state: CaptureState, matches: Matches, place: Place, actions: CaptureActions) {
    val close = actions.close
    var picker by remember { mutableStateOf<String?>(null) }
    val scroll = rememberScrollState()
    val offer = state.again
    val found = matches.rows.isNotEmpty()
    // Matches and their suggested home arrive on separate flows. Never flash the
    // previous home, or offer to file there, while the new suggestion catches up.
    val loadingPlace = place.loading || place.suggestedBy != matches.first?.id || place.choice != state.choice
    @Composable fun thought(dismiss: () -> Unit) {
        SheetTitle(if (state.placing == null) "New thought" else "Place thought", dismiss)
        val accent = colors.acc
        Line(Modifier.fillMaxWidth().clip(control).background(colors.soft)
            .drawBehind { drawRect(accent, size = size.copy(width = 3.dp.toPx())) }.padding(14.dp), 12) {
            Glyph(Mark.Pen, colors.acc)
            Column {
                Words(state.text, 17, lines = if (picker == null) Int.MAX_VALUE else 2)
                ThoughtNote(state.placing?.note)
            }
        }
        Space(16)
    }
    // Switch the contents of the same modal. Replacing the dialog replays its entrance.
    val viewport = if (picker == null) scroll else rememberScrollState()
    Sheet(close, busy = state.busy, scroll = viewport, top = 36.dp,
        problem = state.problem ?: place.problem?.takeIf { !loadingPlace && picker == null && offer == null }, footer = {
            if (offer == null && picker == null) {
                Rule()
                Line(Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 10.dp), gap = 5) {
                    Button("Cancel", enabled = !state.busy, click = close)
                    Button("Decide later in Inbox", Modifier.weight(1f), enabled = state.canAnswer, click = actions.later)
                    Button("Place as new", filled = true, enabled = state.canAnswer && !loadingPlace &&
                        place.topic != null && !matches.looking, click = actions.place)
                }
            }
        }) {
        if (offer != null) {
            SheetTitle("Do it again?", close)
            Words("You finished “${offer.title}”. ${offer.counted}")
            Space(16)
            ActionRow {
                Button("Keep as a repeat", enabled = !state.busy, click = close)
                Button("Do it again", filled = true, enabled = !state.busy, click = actions.again)
            }
            return@Sheet
        }
        BackHandler(picker != null) { picker = null }
        picker?.let { field ->
            val (options, selected) = when (field) {
                "Area" -> place.areas to place.area?.id
                "Topic" -> place.topics to place.topic?.id
                else -> ITEM_TYPES.map { Choice(it, it.replace('_', ' ')) } to place.type
            }
            thought { picker = null }
            Title(field, 17)
            if (field == "Area" && actions.createArea != null) Link("New area…", Mark.Plus) {
                picker = null
                actions.createArea.invoke()
            }
            if (field == "Topic" && actions.createTopic != null && place.area != null) Link("New topic…", Mark.Plus) {
                picker = null
                actions.createTopic.invoke(place.area)
            }
            options.forEach { option ->
                ChoiceLine(option.title, selected = option.id == selected, private = option.private) {
                    actions.choose(when (field) {
                        "Area" -> state.choice.copy(areaId = option.id, topicId = null)
                        "Topic" -> state.choice.copy(areaId = place.area?.id, topicId = option.id)
                        else -> state.choice.copy(type = option.id)
                    })
                    picker = null
                }
            }
            return@Sheet
        }
        thought(close)
        if (matches.looking && !found) {
            Words("Looking for matches…", 13, colors.mute)
            return@Sheet
        }
        val destinations = matches.rows.any { it.row.kind == "area" || it.row.kind == "topic" }
        if (found) {
            Title(if (destinations) "Matches" else "Is this the same thing?", 17)
            Space(6)
        }
        if (matches.problem != null) Problem(matches.problem)
        else if (!found) Words("No matching items found.", 13, colors.mute)
        matches.rows.forEachIndexed { index, match ->
            Space(10)
            Panel(edge = if (index == 0) colors.acc else colors.line) {
                val row = match.row
                Column(Modifier.padding(12.dp)) {
                    Wrap {
                        Pill(match.why, colors.acc, colors.tint)
                        if (row.yearly) YearlyMark(yearlyLabel(row.kind))
                        row.window?.let { Words(it, 13, colors.mute) }
                        if (row.repeats > 0) Words("Repeated ×${row.repeats}", 13, colors.mute)
                    }
                    Space(5)
                    Line {
                        row.locked?.let { Glyph(Mark.Lock, label = it, size = 15) }
                        Words(row.title, weight = 700)
                    }
                    if (row.home.isNotEmpty()) Words(row.home, 13, colors.mute)
                    Space(10)
                    val active = state.canAnswer && !matches.looking && matches.problem == null
                    if (row.kind == "area" || row.kind == "topic") {
                        DestinationAnswer(match, state.choice, place, active, loadingPlace, actions.choose)
                    } else {
                        @Composable fun RowScope.option(title: String, answer: Answer, main: Boolean = false) {
                            val narrow = answer == Answer.Same && !match.done
                            Button(title, Modifier.weight(if (narrow) .72f else 1f), compact = true, filled = main, enabled = active) {
                                actions.answer(row, answer)
                            }
                        }
                        if (match.done) {
                            Line { option("Same", Answer.Same); option("Do it again", Answer.Again, true) }
                            Space(8)
                        }
                        Line {
                            option("Link as new", Answer.Related)
                            option("Add to notes", Answer.Part)
                            if (!match.done) option("Same", Answer.Same, true)
                        }
                    }
                }
            }
        }
        Space(20)
        Rule()
        Space(17)
        Title(if (found && !destinations) "Something different?" else "Choose a home", 15)
        Space(12)
        val ready = !state.busy && !loadingPlace
        val missingArea = if (place.areas.isEmpty()) "No areas yet" else "Choose an area"
        SelectField("Area", if (loadingPlace) "Loading places…" else place.area?.title ?: missingArea,
            ready && (place.areas.isNotEmpty() || actions.createArea != null),
            private = !loadingPlace && place.area?.private == true) { picker = "Area" }
        Space(12)
        val missingTopic = if (place.topics.isEmpty()) "No topics here" else "Choose a topic"
        SelectField("Topic", if (loadingPlace) "Loading…" else place.topic?.title ?: missingTopic,
            ready && (place.topics.isNotEmpty() || (actions.createTopic != null && place.area != null)),
            private = !loadingPlace && place.topic?.private == true) { picker = "Topic" }
        Space(12)
        SelectField("Type", if (loadingPlace) "Loading…" else place.type.replace('_', ' '), ready) { picker = "Type" }
    }
}

// Selecting a destination fills the existing fields. Keep the result where the
// tap happened, even when the fields are off screen. Only Place as new saves.
@Composable
private fun DestinationAnswer(
    match: MatchRow, choice: PlaceChoice, place: Place, active: Boolean, loading: Boolean, choose: (PlaceChoice) -> Unit,
) {
    val area = match.row.kind == "area"
    val areaId = if (area) match.row.id else match.areaId
    val topicId = if (area) null else match.row.id
    val picked = choice.areaId == areaId && choice.topicId == topicId && areaId != null
    val available = !match.archived && areaId != null && (loading || place.problem != null || place.areas.any { it.id == areaId })
    val label = if (area) "Put in this area" else "Put in this topic"
    if (!picked || !available) {
        Button(label, Modifier.fillMaxWidth(), filled = true, enabled = active && available) {
            choose(PlaceChoice(areaId, topicId, choice.type))
        }
    } else {
        val summary = when {
            loading -> "Loading…"
            place.problem != null -> "Destination unavailable"
            place.topic == null -> if (place.topics.isEmpty()) "No topics here · Create a topic below" else "Choose a topic below"
            else -> "Selected · ${place.topic.title} · ${place.type.replace('_', ' ')}"
        }
        val unavailable = !loading && (place.problem != null || place.topic == null)
        Line(Modifier.fillMaxWidth().heightIn(min = target).background(if (unavailable) colors.warnBg else colors.tint, control)
            .semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite }
            .padding(horizontal = 10.dp)) {
            if (!loading && place.topic != null) Glyph(Mark.Check, colors.acc, 16)
            if (!loading) PrivacyMark(place.topic?.private == true)
            Words(summary, 13, if (unavailable) colors.warn else colors.acc, 600, lines = 1)
        }
    }
}
