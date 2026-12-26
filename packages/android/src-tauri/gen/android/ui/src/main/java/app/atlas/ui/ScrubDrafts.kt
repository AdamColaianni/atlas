package app.atlas.ui

import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.*

/** The wordings and subjects disappear from the engine during scrub. Read them once, before sending it. */
internal suspend fun ReadStore.scrubReach(input: JsonObject): ScrubReach {
    val thoughtId = input["thoughtId"]?.jsonPrimitive?.content ?: throw EngineError("invalid_input", "Choose a thought.")
    val events = answerOf(Query("listVisibleEvents", buildJsonObject {
        put("entity", "thoughts")
        put("entityId", thoughtId)
        put("all", true)
    }, ListSerializer(ItemEvent.serializer())))
    val subjects = buildSet {
        add(thoughtId)
        (input["also"] as? JsonArray)?.forEach { place ->
            for (key in listOf("id", "listId", "nodeId")) place.jsonObject[key]?.jsonPrimitive?.contentOrNull?.let(::add)
        }
    }
    val texts = events.flatMap { listOfNotNull(it.before, it.after) }
        .mapNotNull { (it["text"] as? JsonPrimitive)?.contentOrNull?.trim() }
        .filter { it.isNotEmpty() && !it.equals(ERASED, ignoreCase = true) }.distinct()
    return ScrubReach(subjects, events.mapTo(hashSetOf()) { it.opId }, texts)
}

internal class ScrubReach(private val subjects: Set<String>, private val operations: Set<String>, private val texts: List<String>) {
    /** Core's holdsErased and matchOf, including a title made from the first line. */
    fun holds(value: String): Boolean {
        val typed = value.trim().lowercase()
        if (typed.isEmpty()) return false
        return texts.any { text ->
            val erased = text.lowercase()
            val line = text.substringBefore('\n').trim().take(500).lowercase()
            erased in typed || typed == line || (line.length >= 8 && line in typed) ||
                (typed.length >= 0.6 * erased.length && typed in erased)
        }
    }

    fun matches(draft: Draft) = draft.opId in operations || holds(draft.text) || holds(draft.sent.orEmpty())

    fun matches(key: String, draft: FormDraft) = key.substringAfter(' ', "") in subjects ||
        draft.values.values.any(::holds) || draft.began.values.any(::holds) || draft.attempt?.of?.values?.any(::holds) == true
}

/** A remote scrub does not tell us the old words. Check whether a field the form began on was erased. */
internal fun FormDraft.erasedUnder(node: Node): Boolean {
    val fields = listOf(node.title, node.body.orEmpty(), node.fields.toString())
    return fields.any { ERASED in it } && began.values.any { value ->
        value.isNotBlank() && fields.none { value in it || JsonPrimitive(value).toString().drop(1).dropLast(1) in it }
    }
}

internal val EngineError.definitelyRefused get() = code !in UNCERTAIN && code != "duplicate_operation" && code != "not_saved"
