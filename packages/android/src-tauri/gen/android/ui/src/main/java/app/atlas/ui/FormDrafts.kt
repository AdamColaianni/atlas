package app.atlas.ui

import java.util.concurrent.FutureTask
import kotlin.concurrent.thread
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable

/** Which form, and of what: the one name a draft has in every adapter. */
internal object FormKey {
    fun edit(nodeId: String) = "edit $nodeId"
    fun rename(nodeId: String) = "rename $nodeId"
    fun words(thoughtId: String) = "words $thoughtId"
    fun waiting(nodeId: String) = "waiting $nodeId"
    fun link(nodeId: String) = "link $nodeId"
    fun periodFor(nodeId: String) = "period-for $nodeId"
    fun topic(areaId: String) = "topic-in $areaId"
    fun relative(nodeId: String) = "window-before $nodeId"
    const val AREA = "area"
    const val LIST = "list"
    const val LIST_OF_SELECTION = "list-of-selection"
    fun list(listId: String) = "edit-list $listId"
    const val PERIOD = "period"
    fun period(periodId: String) = "edit-period $periodId"

    /** In Settings. The device token has none: it is never kept. */
    const val ADDRESS = "address"
    const val LIMIT = "do-next-limit"

    /** The thought a form is about, or null. */
    fun thoughtOf(key: String) = key.takeIf { it.startsWith("words ") }?.substringAfter(' ')

    /** The area, topic, or item a form is about, or null. */
    fun nodeOf(key: String) = key.substringAfter(' ', "").takeIf { it != "" && key.substringBefore(' ') in OF_NODES }
    private val OF_NODES = setOf("edit", "rename", "waiting", "link", "period-for", "topic-in", "window-before")
}

/** A try to make something, whose outcome is not known. The same words again go out under the same id, so it is made once. */
@Serializable
internal data class FormTry(val opId: String, val of: Map<String, String>)

/**
 * What is in a form and is not saved. `values`: by the form's own names, only
 * what differs from what the form began with, and what was `sent`. `sent`:
 * the names that went out in a save that failed. They may have been saved, so
 * the next save sends them again, also when the old value was put back.
 */
@Serializable
internal data class FormDraft(
    val values: Map<String, String> = emptyMap(), val sent: Set<String> = emptySet(),
    val attempt: FormTry? = null, val problem: String? = null,
) {
    val empty get() = values.isEmpty() && sent.isEmpty() && attempt == null
}

/** What a form keeps of its values: those that are not as they were `before`, and those `sent`. */
internal fun typedIn(before: Map<String, String>, now: Map<String, String>, sent: Set<String> = emptySet()) =
    now.filter { (name, text) -> before[name] != text || name in sent }

@Serializable
private data class Written(val key: String, val draft: FormDraft)

/**
 * What is typed in every form but capture, by form and by what it is about,
 * until it is saved or Cancel is pressed. Reopened, a form begins with it.
 *
 * The draft typed in last is in a private file too (`store`), so it is there
 * after the app was killed: some moments after each key, and at once when the
 * app leaves the screen (`flush`) and before anything is made from it. A
 * scrub or an emptying of the trash is sent only once that file is gone.
 *
 * For the main thread. Nothing in it is logged.
 */
internal class FormDrafts(private val store: PrivateStore?, private val scope: CoroutineScope, private val work: CoroutineDispatcher = Dispatchers.IO) {
    private val found = FutureTask {
        // Another version's, or cut short: then there is none.
        runCatching { store?.read()?.let { json.decodeFromString<Written>(it) } }.getOrNull()
    }.also { thread(name = "form-draft", block = it::run) }

    /** The one whose draft is in the file. */
    private var last: String? = null
    private val kept: HashMap<String, FormDraft> by lazy {
        HashMap<String, FormDraft>().apply { found.get()?.let { put(it.key, it.draft); last = it.key } }
    }
    val keys: Set<String> get() = kept.keys.toSet()

    fun of(key: String): FormDraft? = kept[key]

    /** Changes one draft. One with nothing in it is none. */
    fun keep(key: String, change: (FormDraft) -> FormDraft) {
        val was = kept[key]
        val draft = change(was ?: FormDraft())
        if (draft == was) return
        if (draft.empty) return drop(key)
        kept[key] = draft
        last = key
        soon()
    }

    /** Saved, or Cancel was pressed. */
    fun drop(key: String) {
        kept.remove(key) ?: return
        if (last != key) return
        last = null
        soon()
    }

    /**
     * Makes something under an id that is on disk with its draft before it is
     * sent, and stays there for as long as it is not known whether it was
     * made: also when the form was closed, and when the app was killed.
     */
    suspend fun making(key: String, of: Map<String, String>, make: suspend (opId: String) -> Outcome): Outcome {
        val attempt = of(key)?.attempt?.takeIf { it.of == of } ?: FormTry(ulid(), of)
        keep(key) { it.copy(attempt = attempt) }
        soon?.cancel()
        unwritten = true
        write(erasing = false)
        val outcome = make(attempt.opId)
        // After a refusal the id is spent.
        if (outcome is Outcome.Failed && !outcome.keepsId) forget(key)
        return outcome
    }

    /** Its try is over: the next one is another. */
    fun forget(key: String) {
        if (of(key)?.attempt != null) keep(key) { it.copy(attempt = null) }
    }

    /**
     * The app was killed while it made something, and it was made: then its draft is done with. A period made for a
     * thing goes on in its form, since the thing may not be scheduled to it yet.
     */
    internal suspend fun settle(reads: ReadStore) {
        withContext(work) { found.get() }
        for ((key, draft) in kept.toMap()) {
            val attempt = draft.attempt ?: continue
            if (key == FormKey.periodFor(FormKey.nodeOf(key).orEmpty()) || draft.values.any { (name, text) -> attempt.of[name] != text }) continue
            val made = try {
                reads.answerOf(Queries.written(attempt.opId)).isNotEmpty()
            } catch (_: EngineError) {
                false
            }
            if (made && of(key) == draft) drop(key)
        }
    }

    // ------------------------------------------------------------ the file

    private var soon: Job? = null
    private var unwritten = false
    private var erasing = 0

    /** The newest writing counts: an older one that comes late does nothing. */
    private var ordered = 0
    private val writing = Any()
    private var done = 0

    private fun soon() {
        unwritten = true
        soon?.cancel()
        soon = scope.launch {
            delay(SOON_MS)
            write(erasing = false)
        }
    }

    private fun text(): String? = last?.let { key -> kept[key]?.let { json.encodeToString(Written.serializer(), Written(key, it)) } }

    /** False when the file could not be removed. */
    private fun put(number: Int, text: String?): Boolean = synchronized(writing) {
        val file = store ?: return true
        if (number < done) return true
        done = number
        runCatching { if (text == null) file.remove() else file.write(text) }.isSuccess
    }

    private suspend fun write(erasing: Boolean): Boolean {
        if (!erasing && (this.erasing > 0 || !unwritten)) return true
        val number = ++ordered
        val text = if (erasing) null else text()
        unwritten = false
        return withContext(NonCancellable + work) { put(number, text) }
    }

    /** The app leaves the screen: it may be killed from here on. */
    fun flush() {
        soon?.cancel()
        if (erasing > 0 || !unwritten) return
        unwritten = false
        put(++ordered, text())
    }

    /**
     * A scrub, or an emptying of the trash. The file is gone before it is sent, and is not written until it is over.
     * What is typed stays here, and goes to the file again when nothing was erased, or once more is typed.
     */
    suspend fun <T> erasing(change: suspend () -> T): T {
        erasing++
        soon?.cancel()
        try {
            if (!write(erasing = true)) throw EngineError("file_stays", FILE_STAYS)
            return change()
        } catch (error: EngineError) {
            if (!Outcome.Failed(error, error.code in UNCERTAIN).mayBeThere) unwritten = true
            throw error
        } finally {
            erasing--
            if (erasing == 0 && unwritten) soon()
        }
    }

    private companion object {
        const val SOON_MS = 300L
    }
}
