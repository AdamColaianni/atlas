package app.atlas.ui

import java.io.File
import java.io.FileOutputStream

/** A file of the app's own, as private as the copy and in no backup. Nothing here is for the main thread, but in a hurry. */
interface PrivateStore {
    fun read(): String?
    fun write(text: String)

    /** After it nothing of what was written is in the file. Throws when that could not be done. */
    fun remove()
}

/** Removes a file, or empties one that the phone does not remove. Throws an `IOException` when it does neither. */
fun removeOrEmpty(file: File) {
    if (file.delete() || !file.exists()) return
    FileOutputStream(file).use { it.fd.sync() }
}

/** What is said when a scrub or an emptied trash is refused because a file here may still hold what it erases. */
internal const val FILE_STAYS = "This phone would not remove a file that may hold the same text, so nothing was erased. Restart the phone and try again."
