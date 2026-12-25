package app.atlas.android

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.util.SizeF
import android.view.View
import android.widget.RemoteViews

class CaptureWidget : AppWidgetProvider() {
  companion object {
    const val ACTION_CAPTURE = "app.atlas.android.CAPTURE"
    private const val WIDE = 236
  }

  override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) {
    for (id in ids) manager.updateAppWidget(id, views(context, manager.getAppWidgetOptions(id)))
  }

  override fun onAppWidgetOptionsChanged(context: Context, manager: AppWidgetManager, id: Int, options: Bundle) {
    // From Android 12 the launcher already has both sizes and switches as the handle moves.
    if (Build.VERSION.SDK_INT < 31) manager.updateAppWidget(id, views(context, options))
  }

  internal fun views(context: Context, options: Bundle): RemoteViews {
    val intent = Intent(context, MainActivity::class.java)
      .setAction(ACTION_CAPTURE)
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    val open = PendingIntent.getActivity(context, 0, intent, PendingIntent.FLAG_IMMUTABLE)
    fun field(wide: Boolean) = RemoteViews(context.packageName, R.layout.capture_widget).apply {
      setOnClickPendingIntent(R.id.capture_action, open)
      setViewVisibility(R.id.capture_hint, if (wide) View.VISIBLE else View.GONE)
      setViewVisibility(R.id.capture_short, if (wide) View.GONE else View.VISIBLE)
    }
    if (Build.VERSION.SDK_INT >= 31) {
      return RemoteViews(mapOf(SizeF(110f, 48f) to field(false), SizeF(WIDE.toFloat(), 48f) to field(true)))
    }
    // Older launchers report portrait and landscape widths as the two ends of a range.
    val portrait = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH)
    val landscape = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MAX_WIDTH, portrait)
    return RemoteViews(field(landscape >= WIDE), field(portrait >= WIDE))
  }
}
