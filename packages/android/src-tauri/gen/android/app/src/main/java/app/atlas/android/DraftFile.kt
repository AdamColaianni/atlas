package app.atlas.android

import android.content.Context
import android.os.Handler
import android.os.Looper
import app.atlas.ui.Draft
import app.atlas.ui.Drafts

/** What is typed in capture and not stored yet, in a file of the app's own. It is in no backup and no transfer, like everything here, and is empty once the thought is stored. */
class DraftFile(context: Context) : Drafts {
  private val file = context.getSharedPreferences(FILE, Context.MODE_PRIVATE)
  private val clock = Handler(Looper.getMainLooper())
  private var unsaved: Draft? = null

  override fun load() = Draft(file.getString("text", "").orEmpty(), file.getString("opId", null), file.getString("sent", null), file.getString("share", null))

  override fun save(draft: Draft, now: Boolean) {
    unsaved = draft
    clock.removeCallbacksAndMessages(null)
    if (now) write(true) else clock.postDelayed({ write(false) }, 300)
  }

  /** The app leaves the screen: it may be killed from here on. */
  fun flush() = write(true)

  private fun write(wait: Boolean) {
    val draft = unsaved ?: return
    unsaved = null
    val edit = file.edit().putString("text", draft.text).putString("opId", draft.opId).putString("sent", draft.sent).putString("share", draft.share)
    if (wait) edit.commit() else edit.apply()
  }

  companion object {
    const val FILE = "capture"
  }
}
