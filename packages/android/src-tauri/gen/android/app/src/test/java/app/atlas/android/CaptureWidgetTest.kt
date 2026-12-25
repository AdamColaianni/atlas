package app.atlas.android

import android.app.Activity
import android.appwidget.AppWidgetHostView
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.graphics.Bitmap
import android.graphics.Canvas
import android.os.Bundle
import android.os.Looper
import android.view.MotionEvent
import android.view.View
import android.view.View.MeasureSpec
import android.view.ViewGroup.LayoutParams
import android.widget.RemoteViews
import android.widget.TextView
import java.io.File
import java.util.concurrent.TimeUnit
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.shadow.api.Shadow
import org.robolectric.util.ReflectionHelpers.ClassParameter

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35])
class CaptureWidgetTest {
  @Test @Config(qualifiers = "notnight-xhdpi")
  fun light() = pictures("light")

  @Test @Config(qualifiers = "night-xhdpi")
  fun dark() = pictures("dark")

  @Test @Config(sdk = [30], qualifiers = "notnight-xhdpi")
  fun legacyLight() = pictures("light", legacy = true)

  @Test @Config(sdk = [30], qualifiers = "night-xhdpi")
  fun legacyDark() = pictures("dark", legacy = true)

  private fun pictures(theme: String, legacy: Boolean = false) {
    val context = RuntimeEnvironment.getApplication()
    val host = AppWidgetHostView(context)
    // A window processes Android's posted click and release callbacks.
    val window = Robolectric.buildActivity(Activity::class.java).setup().get()
    window.setContentView(host, LayoutParams(1, 1))
    val widget = CaptureWidget()
    // Robolectric's host shadow inflates the XML directly and loses Android's size selection.
    fun show(views: RemoteViews) {
      Shadow.directlyOn<Unit, AppWidgetHostView>(host, AppWidgetHostView::class.java, "updateAppWidget",
        ClassParameter.from(RemoteViews::class.java, views))
    }
    val output = File(System.getProperty("atlas.screens")).apply { mkdirs() }
    fun exact(dp: Int) = MeasureSpec.makeMeasureSpec(dp * 2, MeasureSpec.EXACTLY)
    fun size(width: Int, height: Int, name: String?) {
      host.layoutParams = android.widget.FrameLayout.LayoutParams(width * 2, height * 2)
      host.measure(exact(width), exact(height))
      host.layout(0, 0, width * 2, height * 2)
      val action = host.findViewById<View>(R.id.capture_action)
      check(action.width == host.width && action.height == host.height)
      val label = action.findViewById<TextView>(if (width >= 236) R.id.capture_hint else R.id.capture_short)
      check(label.visibility == View.VISIBLE && label.layout.getEllipsisCount(0) == 0) { "$width: ${label.text}" }
      val field = action.findViewById<View>(android.R.id.background)
      check(field.height == minOf(56, height) * 2)
      check(kotlin.math.abs(label.top - (field.height - label.bottom)) <= 1)
      // Tap the label and the far edge of the cell, outside the field on tall grids.
      for ((x, y) in listOf(host.width / 2f to host.height / 2f, host.width - 1f to 1f)) {
        fun touch(kind: Int) {
          val event = MotionEvent.obtain(0, 0, kind, x, y, 0)
          check(host.dispatchTouchEvent(event))
          event.recycle()
        }
        touch(MotionEvent.ACTION_DOWN)
        check(android.R.attr.state_pressed in field.drawableState)
        touch(MotionEvent.ACTION_UP)
        shadowOf(Looper.getMainLooper()).idleFor(250, TimeUnit.MILLISECONDS)
        check(android.R.attr.state_pressed !in field.drawableState)
        val intent = shadowOf(context).nextStartedActivity
        check(intent.action == CaptureWidget.ACTION_CAPTURE && intent.component == ComponentName(context, MainActivity::class.java))
      }
      field.jumpDrawablesToCurrentState()
      if (name == null) return
      val bitmap = Bitmap.createBitmap(host.width, host.height, Bitmap.Config.ARGB_8888)
      host.draw(Canvas(bitmap))
      File(output, "widget-$name-$theme.png").outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
    }

    if (legacy) {
      // The fallback picker images in drawable[-night]-xhdpi are these two renders.
      val views = widget.views(context, Bundle().apply { putInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, 276) })
      host.addView(views.apply(context, host))
      size(276, 56, "preview")
    } else {
      show(widget.views(context, Bundle()))
      size(130, 102, "2x1")
      size(203, 102, "3x1")
      size(236, 48, null)
      size(276, 102, "4x1")
      size(349, 102, "5x1")
      size(110, 48, null)
    }
  }
}
