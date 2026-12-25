package app.atlas.android

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.view.MotionEvent
import android.view.View
import android.view.WindowInsets
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewCompat
import app.atlas.ui.EngineLink

/**
 * The way between the native screens and the hidden page (`page/bridge.ts`).
 *
 * The webview puts one object, `atlasNative`, into pages of the app's own
 * origin and into no other, and says of each message which origin and frame
 * it came from. No port is opened, so no other app and nothing on the
 * network can reach it.
 */
class PageLink : EngineLink {
  private var page: JavaScriptReplyProxy? = null
  private val waiting = ArrayList<String>()
  var hear: (String) -> Unit = {}

  /** Hears that a step of the start is done (`Timing`). */
  var step: (String) -> Unit = {}

  /** Before the page is loaded, so that the object is there for its first script. */
  @SuppressLint("RequiresFeature") // MainActivity has asked.
  fun attach(webView: WebView) {
    step("webview")
    WebViewCompat.addWebMessageListener(webView, "atlasNative", setOf(ORIGIN)) { _, message, origin, isMainFrame, reply ->
      val text = message.data
      if (!isMainFrame || origin.toString() != ORIGIN || text == null) return@addWebMessageListener
      if (reply != page) {
        page = reply
        step("page")
        // The screens hear that the page is there before anything it answers.
        hear(text)
        waiting.forEach(reply::postMessage)
        waiting.clear()
      } else {
        hear(text)
      }
    }
  }

  override fun post(text: String) {
    page?.postMessage(text) ?: waiting.add(text)
  }

  private companion object {
    /** The page's address inside the app (`is_own_page` in lib.rs). Nothing on a network answers to it. */
    const val ORIGIN = "http://tauri.localhost"
  }
}

/**
 * Where the engine's webview lives: in the window, laid out over all of it,
 * and under the native screens, which are opaque. To Android and to the
 * webview it is on screen, so it is neither paused nor slowed. (The webview
 * counts itself visible while it is attached to a visible window and not
 * paused: `BrowserViewRenderer::IsClientVisible` in Chromium's source. That
 * something lies over it does not count.) It gets no touch, no focus, no
 * keyboard, and nothing of it is read out.
 */
@SuppressLint("ViewConstructor")
class EngineHolder(context: Context) : FrameLayout(context) {
  init {
    descendantFocusability = FOCUS_BLOCK_DESCENDANTS
    importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
  }

  override fun dispatchTouchEvent(event: MotionEvent) = false
  override fun dispatchGenericMotionEvent(event: MotionEvent) = false
  override fun dispatchApplyWindowInsets(insets: WindowInsets): WindowInsets = insets
}

/** Everything as Tauri's own client does it, and one thing more: it hears when the process that runs the engine is gone. */
class EngineClientWatch(private val tauri: WebViewClient, private val gone: () -> Unit) : WebViewClient() {
  override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? = tauri.shouldInterceptRequest(view, request)
  override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = tauri.shouldOverrideUrlLoading(view, request)
  override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) = tauri.onPageStarted(view, url, favicon)
  override fun onPageFinished(view: WebView, url: String) = tauri.onPageFinished(view, url)
  override fun doUpdateVisitedHistory(view: WebView, url: String, isReload: Boolean) = tauri.doUpdateVisitedHistory(view, url, isReload)
  override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) = tauri.onReceivedError(view, request, error)
  override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
    gone()
    return true
  }
}
