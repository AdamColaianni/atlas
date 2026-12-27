package app.atlas.android

import android.content.Intent
import android.content.res.Configuration
import android.os.Build
import android.os.Bundle
import android.os.Process
import android.os.SystemClock
import android.util.Log
import android.view.View
import android.webkit.WebView
import android.widget.FrameLayout
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.appcompat.app.AlertDialog
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.platform.ComposeView
import androidx.core.view.doOnPreDraw
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import androidx.webkit.WebViewFeature
import app.atlas.ui.Atlas
import app.atlas.ui.AtlasApp
import app.atlas.ui.AtlasTheme
import app.atlas.ui.Notifications
import app.atlas.ui.Timing
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * The app's one window: the native screens, and under them the webview that
 * runs the engine and shows nothing (`EngineHolder`).
 *
 * The engine belongs to the process and is started once in it, with the
 * first activity. An activity is never made again for a change of
 * configuration (the manifest), and a process whose activity is gone is of
 * no use, so it ends with it. Every change the user was told of is on disk by then.
 */
class MainActivity : TauriActivity() {
  private val link = PageLink()
  private lateinit var holder: EngineHolder
  private lateinit var drafts: DraftFile
  private lateinit var atlas: Atlas
  private var left = false
  /** Made with the activity: Android gives the answer to its question only to one that said so before it started. */
  private val daily = DailyPhone(this)
  private val appearance by lazy { getSharedPreferences(APPEARANCE, MODE_PRIVATE) }
  private val dark = mutableStateOf(false)

  private fun applyAppearance(config: Configuration) {
    val night = config.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES
    dark.value = appearance.getBoolean("dark", night)
    val bars = if (dark.value) SystemBarStyle.dark(0) else SystemBarStyle.light(0, 0)
    enableEdgeToEdge(statusBarStyle = bars, navigationBarStyle = bars)
    window.setBackgroundDrawableResource(if (dark.value) R.color.window_dark else R.color.window_light)
  }

  /** Lets the shell start the engine (lib.rs). `scriptsFirst`: the webview can run a script before the page, without which the engine gets no key. */
  private external fun engineMayStart(scriptsFirst: Boolean)

  override fun onCreate(savedInstanceState: Bundle?) {
    val arrival = intent.takeArrival(restored = savedInstanceState != null)
    if (used) {
      // A second activity in one process: the engine is bound to the first. A process of its own is a clean start.
      super.onCreate(null)
      return startAgain(arrival)
    }
    used = true
    val last = (application as AtlasApplication).last
    // In every build, also the fast one: names of steps and operations, and numbers. The engine's own lines are only in the debuggable one.
    val timing = Timing(Process.getStartElapsedRealtime(), SystemClock::elapsedRealtime) { Log.i("AtlasTiming", it) }
    super.onCreate(savedInstanceState)
    applyAppearance(resources.configuration)
    drafts = DraftFile(this)
    atlas = Atlas(link, drafts, CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate), last = last, timing = timing, elapsed = SystemClock::elapsedRealtime, forms = PrivateFile(this, "form-draft.json"), notifications = Notifications(daily))
    link.hear = atlas.engine::hear
    link.step = timing::step
    // Before the first picture, so the field is there in it, with the words in it.
    arrival?.reach(atlas.capture, delivery(), atlas::goTo)

    holder = EngineHolder(this)
    val screens = ComposeView(this).apply {
      setContent {
        AtlasTheme(dark.value) {
          AtlasApp(atlas, dark.value) { selected ->
            appearance.edit().putBoolean("dark", selected).apply()
            applyAppearance(resources.configuration)
          }
        }
      }
    }
    val all = FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
    val window = FrameLayout(this).apply {
      addView(holder, all)
      addView(screens, all)
      // Nothing typed here is offered to the phone's autofill service, which is another app: not a note, not the token.
      importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
    }
    super.setContentView(window)
    timing.step("window")

    // The webview needs the main thread for a while, so the first picture goes to the screen before it. What does not
    // need it has begun with the process (`AtlasApplication`).
    window.doOnPreDraw {
      timing.step("picture")
      window.post {
        WebViewStart.finish(applicationContext) {
          timing.step("chromium")
          if (!isDestroyed) startEngine()
        }
      }
    }

    // Before Android 12, Back on the first screen ends the activity, and the engine with it. Newer ones put it away.
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
      onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
        override fun handleOnBackPressed() {
          moveTaskToBack(true)
        }
      })
    }

    lifecycleScope.launch {
      repeatOnLifecycle(Lifecycle.State.STARTED) {
        while (true) {
          delay(60_000)
          atlas.checkToday()
        }
      }
    }
  }

  private fun startEngine() {
    val able = runCatching { listOf(WebViewFeature.DOCUMENT_START_SCRIPT, WebViewFeature.WEB_MESSAGE_LISTENER).all(WebViewFeature::isFeatureSupported) }.getOrDefault(false)
    if (able) {
      engineMayStart(true)
      return WebViewStart.warmPageProcess()
    }
    atlas.engine.fail(TOO_OLD)
    AlertDialog.Builder(this)
      .setTitle("Atlas cannot start")
      .setMessage(TOO_OLD)
      .setPositiveButton("Close") { _, _ -> finishAndRemoveTask() }
      .setCancelable(false)
      .show()
  }

  /** Before the page is loaded. */
  override fun onWebViewCreate(webView: WebView) = link.attach(webView)

  /** Tauri makes its webview the window's content. Here it goes under the screens. */
  override fun setContentView(view: View?) {
    if (view !is WebView) return super.setContentView(view)
    view.webViewClient = EngineClientWatch(view.webViewClient, ::engineGone)
    view.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)
    holder.addView(view, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
  }

  /** Android ended the process that ran the engine, or it crashed. It cannot be brought back into this one. */
  private fun engineGone() {
    drafts.flush()
    atlas.leaving()
    // Out of sight it can wait until the app is opened: that is a cold start. In front it starts again by itself.
    if (lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) startAgain() else Process.killProcess(Process.myPid())
  }

  /** The widget, a share, or a notification, while the activity is there already. Android gives it once. */
  override fun onNewIntent(intent: Intent) {
    val arrival = intent.takeArrival()
    super.onNewIntent(intent)
    if (::atlas.isInitialized) arrival?.reach(atlas.capture, goTo = atlas::goTo)
  }

  /** `arrival`: what this start was for, which the next one then is for. */
  private fun startAgain(arrival: Arrival? = null) {
    startActivity(Intent.makeRestartActivityTask(componentName).setPackage(packageName).bringing(arrival))
    Runtime.getRuntime().exit(0)
  }

  override fun onStart() {
    super.onStart()
    if (left) atlas.returned()
    left = false
  }

  override fun onStop() {
    super.onStop()
    left = true
    drafts.flush()
    atlas.leaving()
  }

  override fun onDestroy() {
    super.onDestroy()
    Process.killProcess(Process.myPid())
  }

  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    // The bars' icons follow the theme.
    applyAppearance(newConfig)
  }

  companion object {
    const val APPEARANCE = "appearance"
    /** This process has had an activity. */
    private var used = false
    private const val TOO_OLD = "Android System WebView on this phone is too old for Atlas. Update it in the Play Store, then open Atlas again. Nothing was changed."
  }
}
