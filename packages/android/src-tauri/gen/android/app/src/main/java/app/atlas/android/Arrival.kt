package app.atlas.android

import android.app.Activity
import android.content.Intent
import android.provider.Settings
import app.atlas.ui.Capture

/** What another app or the widget opened Atlas for. Either way the capture field opens, and nothing is stored. Nothing here is logged. */
internal sealed interface Arrival {
  /** The widget: an empty hand, to type. */
  data object Field : Arrival

  /** Text shared to Atlas. */
  data class Shared(val text: String) : Arrival
}

/**
 * What this intent asks for, once: it is an ordinary start from then on. To
 * be called before Tauri sees the intent, which would copy shared text and
 * may log an address in it.
 *
 * `restored`: Android makes the activity again after it ended the process,
 * and gives the intent it was first made with. That one was answered then,
 * and so was one that is opened from the list of recent apps.
 */
internal fun Intent.takeArrival(restored: Boolean = false): Arrival? {
  val arrival = when (action) {
    CaptureWidget.ACTION_CAPTURE -> Arrival.Field
    Intent.ACTION_SEND -> sharedText()?.let(Arrival::Shared)
    else -> return null
  }
  action = Intent.ACTION_MAIN
  return arrival.takeUnless { restored || flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0 }
}

/** The text, with its subject (a link's title) above it when the text does not say that already. Null when it is no plain text. */
private fun Intent.sharedText(): String? = try {
  val text = getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()
  val subject = getCharSequenceExtra(Intent.EXTRA_SUBJECT)?.toString()?.trim().orEmpty()
  when {
    type?.let(Intent::normalizeMimeType) != "text/plain" || text.isNullOrBlank() -> null
    subject in text -> text
    else -> "$subject\n$text"
  }
} catch (_: RuntimeException) {
  null // Another app can put things in an intent that cannot be read here.
}

internal fun Arrival.reach(capture: Capture, delivery: String? = null) = when (this) {
  Arrival.Field -> capture.toField()
  is Arrival.Shared -> capture.share(text, delivery)
}

/** The same request in another intent, for a process of its own. */
internal fun Intent.bringing(arrival: Arrival?): Intent = apply {
  when (arrival) {
    null -> Unit
    Arrival.Field -> setAction(CaptureWidget.ACTION_CAPTURE)
    is Arrival.Shared -> setAction(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, arrival.text)
  }
}

/**
 * Names the intent an activity is made with. After a crash Android may make
 * the activity again with the same one and without saying so (`restored` is
 * false), in the same task. Tasks are numbered anew when the phone starts.
 */
internal fun Activity.delivery(): String = "${Settings.Global.getInt(contentResolver, Settings.Global.BOOT_COUNT, 0)}.$taskId"
