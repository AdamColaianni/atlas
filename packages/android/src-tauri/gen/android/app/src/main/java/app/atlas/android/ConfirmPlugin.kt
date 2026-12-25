package app.atlas.android

import android.app.Activity
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.appcompat.app.AlertDialog
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@InvokeArg
class Question {
  lateinit var title: String
  lateinit var question: String
  lateinit var address: String
  lateinit var means: String
}

/**
 * Asks the person whether to sync with another server, in a dialog of Android's own. Called by the Rust side
 * (`confirm.rs`) and by nothing else: no capability lets the page call this plugin, and the page can neither
 * touch the dialog nor draw over it.
 *
 * No is what everything but a press on Yes means: No, Back, a press beside the dialog, the app closing, and two
 * minutes without an answer. Yes takes no press while another app's window lies over it (from Android 12 on none can, so the
 * address cannot be covered either), and it cannot take a keyboard's focus.
 */
@TauriPlugin
class ConfirmPlugin(private val activity: Activity) : Plugin(activity) {
  private val clock = Handler(Looper.getMainLooper())

  @Command
  fun ask(invoke: Invoke) {
    val asked = invoke.parseArgs(Question::class.java)
    activity.runOnUiThread {
      if (activity.isFinishing || activity.isDestroyed) {
        answer(invoke, false)
        return@runOnUiThread
      }
      var yes = false
      val dialog = AlertDialog.Builder(activity)
        .setTitle(asked.title)
        .setMessage("${asked.question}\n\n${asked.address}\n\n${asked.means}")
        .setPositiveButton("Yes") { _, _ -> yes = true }
        .setNegativeButton("No", null)
        .create()
      dialog.setOnDismissListener {
        clock.removeCallbacksAndMessages(dialog)
        answer(invoke, yes)
      }
      dialog.setOnShowListener {
        val button = dialog.getButton(AlertDialog.BUTTON_POSITIVE)
        button.isFocusable = false
        button.filterTouchesWhenObscured = true
        // `postDelayed` with a token is not there before Android 9; this has always been.
        clock.postAtTime({ dialog.dismiss() }, dialog, SystemClock.uptimeMillis() + ANSWER_WITHIN_MS)
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) dialog.window?.setHideOverlayWindows(true)
      open = dialog
      dialog.show()
    }
  }

  private var open: AlertDialog? = null

  override fun onDestroy(activity: androidx.appcompat.app.AppCompatActivity) {
    open?.dismiss()
  }

  private fun answer(invoke: Invoke, yes: Boolean) {
    open = null
    invoke.resolve(JSObject().put("yes", yes))
  }

  private companion object {
    const val ANSWER_WITHIN_MS = 120_000L
  }
}
