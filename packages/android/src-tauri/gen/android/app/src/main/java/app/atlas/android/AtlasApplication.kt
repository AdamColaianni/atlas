package app.atlas.android

import android.app.Application
import app.atlas.ui.LastScreen

/**
 * Begins what a start has to wait for and what needs no window, before Android makes one. Nothing here holds the main
 * thread, and nothing here writes. It also runs when Android starts the process for the widget alone (`CaptureWidget`).
 * The process of the daily notification (`Daily.kt`) has no window and no engine, and begins none of it.
 */
class AtlasApplication : Application() {
  /** The last screen, read beside the rest of the start. For the first activity: a process has no other (`MainActivity`). */
  lateinit var last: LastScreen
    private set

  override fun onCreate() {
    super.onCreate()
    if (isDailyProcess()) return
    last = LastScreen(PrivateFile(this, "last-screen.json"))
    WebViewStart.begin(this)
    // Android reads these files on a thread of its own once they are asked for, and gives the activity the same objects:
    // what a share adds to the draft waits for that reading. The first picture needs what is in them ("offers": `AtlasApp`).
    for (file in listOf(DraftFile.FILE, MainActivity.APPEARANCE, "offers")) getSharedPreferences(file, MODE_PRIVATE)
  }
}
