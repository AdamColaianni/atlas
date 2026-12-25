package app.atlas.android

import android.content.Context
import android.system.Os
import android.system.OsConstants
import app.atlas.ui.PrivateStore
import app.atlas.ui.removeOrEmpty
import java.io.File
import java.io.FileOutputStream

/** One file (mode 0600) in the app's directory for files that are in no backup: the last screen, or what is typed in a form. A write that was cut short leaves the old file or none that can be read, which is the same as none. */
class PrivateFile(context: Context, name: String) : PrivateStore {
  private val file by lazy { File(context.noBackupFilesDir, name) }
  private val next by lazy { File(file.path + ".tmp") }

  override fun read(): String? = if (file.exists()) file.readText() else null

  override fun write(text: String) {
    next.delete()
    FileOutputStream(Os.open(next.path, OsConstants.O_WRONLY or OsConstants.O_CREAT or OsConstants.O_EXCL, OsConstants.S_IRUSR or OsConstants.S_IWUSR)).use { it.write(text.toByteArray()) }
    Os.rename(next.path, file.path)
  }

  override fun remove() {
    removeOrEmpty(next)
    removeOrEmpty(file)
  }
}
