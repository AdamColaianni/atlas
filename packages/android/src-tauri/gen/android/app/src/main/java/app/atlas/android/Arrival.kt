package app.atlas.android

import android.app.Activity
import android.content.Intent
import android.provider.Settings
import app.atlas.ui.Capture

/** What another app, the widget, or a notification opened Atlas for. Nothing is stored for it, and nothing here is logged. */
internal sealed interface Arrival {
  /** The widget: an empty hand, to type. */
  data object Field : Arrival

  /** Text shared to Atlas. */
  data class Shared(val text: String) : Arrival

  /** A notification: the thing it told of, by its id. */
  data class Thing(val id: String) : Arrival
}

/** With the thing's id after it. Android tells two notifications' intents apart by the action, and not by what they carry. */
private const val SHOW = "app.atlas.android.SHOW."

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
  val asked = action
  val arrival = when {
    asked == CaptureWidget.ACTION_CAPTURE -> Arrival.Field
    asked == Intent.ACTION_SEND -> sharedText()?.let(Arrival::Shared)
    asked?.startsWith(SHOW) == true -> Arrival.Thing(asked.removePrefix(SHOW))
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

/** `goTo`: shows a thing where it lives. */
internal fun Arrival.reach(capture: Capture, delivery: String? = null, goTo: (String) -> Unit = {}) = when (this) {
  Arrival.Field -> capture.toField()
  is Arrival.Shared -> capture.share(text, delivery)
  is Arrival.Thing -> goTo(id)
}

/** The same request in another intent, for a process of its own. */
internal fun Intent.bringing(arrival: Arrival?): Intent = apply {
  when (arrival) {
    null -> Unit
    Arrival.Field -> setAction(CaptureWidget.ACTION_CAPTURE)
    is Arrival.Shared -> setAction(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, arrival.text)
    is Arrival.Thing -> setAction(SHOW + arrival.id)
  }
}

/**
 * Names the intent an activity is made with. After a crash Android may make
 * the activity again with the same one and without saying so (`restored` is
 * false), in the same task. Tasks are numbered anew when the phone starts.
 */
internal fun Activity.delivery(): String = "${Settings.Global.getInt(contentResolver, Settings.Global.BOOT_COUNT, 0)}.$taskId"
