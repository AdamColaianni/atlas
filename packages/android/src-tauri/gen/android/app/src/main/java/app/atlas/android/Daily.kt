package app.atlas.android

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlarmManager
import android.app.Application
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import app.atlas.ui.NotificationPermission
import app.atlas.ui.NotificationPhone
import app.atlas.ui.NotificationSettings
import app.atlas.ui.NotificationText
import app.atlas.ui.dueIn
import app.atlas.ui.lastDay
import app.atlas.ui.nextAlarm
import app.atlas.ui.notificationSettingsIn
import app.atlas.ui.notificationText
import app.atlas.ui.on
import app.atlas.ui.owedDay
import java.io.File
import java.time.LocalDate
import java.time.ZonedDateTime

/**
 * The one notification a day, on Android's side (`Notifications.kt` in the
 * screens says what it tells of and when).
 *
 * The alarm starts `DailyReceiver` in the process `:daily`, which loads
 * neither the webview nor the shell. What it needs is in files that the app
 * writes and it reads afresh each time: Android keeps `SharedPreferences` in
 * memory in each process and does not support them across two.
 */
internal class Daily(private val context: Context) {
  val settings = PrivateFile(context, "daily-settings.json")
  val due = PrivateFile(context, "due.json")

  /** The last day that was told of. */
  private val told = PrivateFile(context, "daily-told")

  /** The last day that is not to be: its time had passed when it was turned on, or when the time was changed. */
  private val passed = PrivateFile(context, "daily-passed")
  private val alarms = context.getSystemService(AlarmManager::class.java)
  private val notifications = context.getSystemService(NotificationManager::class.java)

  private fun dayIn(file: PrivateFile) = runCatching { file.read()?.let(LocalDate::parse) }.getOrNull()
  private fun owed(now: ZonedDateTime, settings: NotificationSettings) = owedDay(now, settings.time, dayIn(told), dayIn(passed))

  private fun alarm() = PendingIntent.getBroadcast(
    context, 0, Intent(context, DailyReceiver::class.java).setAction(ACTION_ALARM),
    PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
  )

  fun arm(settings: NotificationSettings, anew: Boolean, now: ZonedDateTime = ZonedDateTime.now()) {
    receiver(settings.on)
    if (!settings.on) return off()
    channel()
    if (anew) runCatching { passed.write(lastDay(now, settings.time).toString()) }
    // Its time has passed and Android has not come round to it yet: to set only the next one would lose it.
    val waiting = owed(now, settings) == now.toLocalDate()
    set(if (waiting) now else nextAlarm(now, settings.time))
  }

  /** In the place of the last one. Also while the phone is idle, and without the permission that an alarm to the minute needs. */
  private fun set(at: ZonedDateTime) = alarms.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at.toInstant().toEpochMilli(), alarm())

  private fun off() {
    alarms.cancel(alarm())
    takeAway()
  }

  /** Nothing of it runs at a start of the phone, or when its clock is set, while it is off. */
  private fun receiver(on: Boolean) = context.packageManager.setComponentEnabledSetting(
    ComponentName(context, DailyReceiver::class.java),
    if (on) PackageManager.COMPONENT_ENABLED_STATE_ENABLED else PackageManager.COMPONENT_ENABLED_STATE_DEFAULT,
    PackageManager.DONT_KILL_APP,
  )

  /**
   * Something happened that the day may have to be told for. `alarm`: its
   * time, which may come after midnight when it is late. Otherwise the phone
   * may have been off at the time, and only today is made up for.
   */
  fun wake(alarm: Boolean, now: ZonedDateTime = ZonedDateTime.now()) {
    val settings = notificationSettingsIn(runCatching { settings.read() }.getOrNull())
    if (!settings.on) return off()
    // First, so that nothing that goes wrong below ends it for good.
    set(nextAlarm(now, settings.time))
    val day = owed(now, settings)
    if (day != null && (alarm || day == now.toLocalDate())) {
      tell(now.toLocalDate(), settings)
      runCatching { told.write(day.toString()) }
    }
  }

  private fun tell(day: LocalDate, settings: NotificationSettings) {
    channel()
    // The app may erase something meanwhile. It removes the file before it takes the notification away, so what was told
    // from a file that is another one now is told again.
    do {
      val file = read()
      val entries = dueIn(file)?.on(day)
      val text = notificationText(entries, settings)
      if (text == null) takeAway() else notifications.notify(ID, notification(text, notificationText(entries, settings.copy(titles = false)) ?: text))
    } while (read() != file)
  }

  private fun read() = runCatching { due.read() }.getOrNull()

  /** `locked`: what the lock screen shows of it on a phone that hides what is sensitive there. */
  private fun notification(text: NotificationText, locked: NotificationText): Notification {
    val open = Intent(context, MainActivity::class.java).setAction(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    fun saying(what: NotificationText) = Notification.Builder(context, CHANNEL)
      .setSmallIcon(R.drawable.widget_mark)
      .setContentTitle(what.title)
      .setContentText(what.text)
      .setStyle(Notification.BigTextStyle().bigText(what.text))
      .setCategory(Notification.CATEGORY_REMINDER)
      .setContentIntent(PendingIntent.getActivity(context, 0, open, PendingIntent.FLAG_IMMUTABLE))
      .setAutoCancel(true)
    return saying(text)
      .setVisibility(if (text == locked) Notification.VISIBILITY_PUBLIC else Notification.VISIBILITY_PRIVATE)
      .setPublicVersion(saying(locked).build())
      .build()
  }

  private fun channel() = notifications.createNotificationChannel(
    NotificationChannel(CHANNEL, "Due today", NotificationManager.IMPORTANCE_DEFAULT).apply { description = "Once a day, what is due that day." },
  )

  fun takeAway() = notifications.cancel(ID)

  /** Android's answer, whatever was asked: all of the app's, and this channel. */
  fun allowed() = notifications.areNotificationsEnabled() && !blocked()
  fun blocked() = notifications.getNotificationChannel(CHANNEL)?.importance == NotificationManager.IMPORTANCE_NONE

  companion object {
    const val ACTION_ALARM = "app.atlas.android.DAILY"
    const val CHANNEL = "daily"
    const val ID = 1
  }
}

class DailyReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) = Daily(context).wake(alarm = intent.action == Daily.ACTION_ALARM)
}

/** The process Android starts for `DailyReceiver` alone (the manifest). Its name is all that tells it apart before anything has run. */
internal fun isDailyProcess(): Boolean {
  val name = if (Build.VERSION.SDK_INT >= 28) Application.getProcessName() else runCatching { File("/proc/self/cmdline").readText().substringBefore('\u0000') }.getOrDefault("")
  return name.endsWith(":daily")
}

/** For the settings screen, in the app's own process. To be made with the activity. */
internal class DailyPhone(private val activity: ComponentActivity) : NotificationPhone {
  private val daily by lazy { Daily(activity.applicationContext) }
  private var answered: () -> Unit = {}
  private val question = activity.registerForActivityResult(ActivityResultContracts.RequestPermission()) {
    asked.edit().putBoolean(ASKED, true).apply()
    answered()
  }

  /** Only this process looks at it. */
  private val asked by lazy { activity.getSharedPreferences("notifications", Context.MODE_PRIVATE) }

  override val settings get() = daily.settings
  override val due get() = daily.due
  override fun arm(settings: NotificationSettings, anew: Boolean) = daily.arm(settings, anew)
  override fun takeAway() = daily.takeAway()

  override fun permission() = when {
    daily.allowed() -> NotificationPermission.GRANTED
    Build.VERSION.SDK_INT < 33 || daily.blocked() -> NotificationPermission.BLOCKED
    activity.shouldShowRequestPermissionRationale(PERMISSION) -> NotificationPermission.DENIED
    // Android does not say whether it would still show the question. Once it was answered, or swiped away, it is taken not to.
    asked.getBoolean(ASKED, false) -> NotificationPermission.BLOCKED
    else -> NotificationPermission.NOT_ASKED
  }

  override fun ask(answered: () -> Unit) {
    if (Build.VERSION.SDK_INT < 33) return answered()
    this.answered = answered
    question.launch(PERMISSION)
  }

  override fun openAndroidSettings() = activity.startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, activity.packageName))

  private companion object {
    const val ASKED = "asked"

    @SuppressLint("InlinedApi") // Asked for only where Android has it.
    const val PERMISSION = Manifest.permission.POST_NOTIFICATIONS
  }
}
