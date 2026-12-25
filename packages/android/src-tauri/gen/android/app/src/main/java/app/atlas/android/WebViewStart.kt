package app.atlas.android

import android.annotation.SuppressLint
import android.content.Context
import android.os.Handler
import android.os.Looper
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import androidx.webkit.WebViewOutcomeReceiver
import androidx.webkit.WebViewStartUpConfig
import androidx.webkit.WebViewStartUpResult
import androidx.webkit.WebViewStartupException
import java.util.concurrent.Executor
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread

/**
 * Starts the webview, the longest part of a start, in two halves.
 *
 * Loading its code takes no window and no main thread, so that begins with the process, beside the first picture. The
 * rest has to be done on the main thread, in pieces, and waits until that picture is on screen.
 */
object WebViewStart {
  private val main = Handler(Looper.getMainLooper())

  /** Tasks of the webview's, off the main thread. One that fails must not end the app: what needs the webview finds out, and says so. */
  private fun background(failed: () -> Unit) = Executor { task ->
    thread(name = "webview-start") { runCatching(task::run).onFailure { failed() } }
  }

  /** With the process. Returns at once. */
  fun begin(context: Context) {
    // The shell's code too. `Rust` loads it when the activity is made, and finds it loaded.
    thread(name = "shell-start") { runCatching { System.loadLibrary("atlas_android_lib") } }
    start(context, mainThreadToo = false) {}
  }

  /** Once the first picture is on screen. `ready` is called once, on the main thread, also when it went wrong: asking the webview for anything then says so. */
  fun finish(context: Context, ready: () -> Unit) = start(context, mainThreadToo = true, ready)

  private fun start(context: Context, mainThreadToo: Boolean, ready: () -> Unit) {
    val over = AtomicBoolean()
    val done = { if (over.compareAndSet(false, true)) main.post(ready) }
    val config = WebViewStartUpConfig.Builder(background { done() }).setShouldRunUiThreadStartUpTasks(mainThreadToo).build()
    val told = object : WebViewOutcomeReceiver<WebViewStartUpResult, WebViewStartupException> {
      override fun onResult(result: WebViewStartUpResult) {
        done()
      }

      override fun onError(error: WebViewStartupException) {
        done()
      }
    }
    // Also a call that fails at once must not end the app.
    runCatching { WebViewCompat.startUpWebView(context, config, told) }.onFailure { done() }
  }

  /** The process that will run the page starts while the webview itself is made. A webview that cannot do this starts it with the page. */
  @SuppressLint("RequiresFeature") // Asked here.
  @androidx.annotation.OptIn(androidx.webkit.Profile.ExperimentalWarmUpRendererProcess::class)
  fun warmPageProcess() {
    runCatching {
      if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE) && WebViewFeature.isFeatureSupported(WebViewFeature.WARM_UP_RENDERER_PROCESS)) {
        ProfileStore.getInstance().getProfile(androidx.webkit.Profile.DEFAULT_PROFILE_NAME)?.warmUpRendererProcess()
      }
    }
  }
}
