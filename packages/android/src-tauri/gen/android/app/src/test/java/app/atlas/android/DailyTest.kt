package app.atlas.android

import android.Manifest
import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import androidx.activity.ComponentActivity
import app.atlas.ui.NotificationPermission
import app.atlas.ui.NotificationSettings
import java.time.ZoneId
import java.time.ZonedDateTime
import java.util.TimeZone
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowApplication

/** The alarm, the notification, and what starts them, on Android's own files. Words here are made up. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class DailyTest {
  private val context: Context = RuntimeEnvironment.getApplication()
  private val alarms = shadowOf(context.getSystemService(AlarmManager::class.java))
  private val shade = shadowOf(context.getSystemService(NotificationManager::class.java))
  private val zone = TimeZone.getDefault()

  @After
  fun back() = TimeZone.setDefault(zone)

  private val posted: Notification? get() = shade.getNotification(Daily.ID)
  private fun Notification.says() = "${extras.getCharSequence(Notification.EXTRA_TITLE)} | ${extras.getCharSequence(Notification.EXTRA_TEXT)}"
  private fun armedFor() = alarms.scheduledAlarms.single().let { ZonedDateTime.ofInstant(java.time.Instant.ofEpochMilli(it.triggerAtTime), ZoneId.systemDefault()) }
  private fun at(text: String): ZonedDateTime = ZonedDateTime.parse(text).also { TimeZone.setDefault(TimeZone.getTimeZone(it.zone)) }

  private fun keep(settings: String = """{"on":true}""", due: String? = FILE) {
    Daily(context).settings.write(settings)
    if (due != null) Daily(context).due.write(due)
  }

  @Test
  fun `it tells of the day once and sets the next alarm`() {
    val before = at("2026-12-23T12:00+01:00[Europe/Berlin]")
    keep()
    Daily(context).arm(NotificationSettings(on = true), anew = true, before)
    assertEquals("2026-12-24T08:00+01:00[Europe/Berlin]", armedFor().toString())
    assertNull(posted)

    val late = at("2026-12-24T08:40+01:00[Europe/Berlin]")
    Daily(context).wake(alarm = true, late)
    assertEquals("Today: 2 things | 2 deadlines", posted!!.says())
    assertEquals(1, shade.size())
    assertEquals("2026-12-25T08:00+01:00[Europe/Berlin]", armedFor().toString())
    val opens = shadowOf(posted!!.contentIntent).savedIntent
    assertEquals(ComponentName(context, MainActivity::class.java), opens.component)
    assertNull(opens.takeArrival())

    // The clock is set back, the phone is started again: the day was told of.
    Daily(context).takeAway()
    Daily(context).wake(alarm = false, at("2026-12-24T08:39+01:00[Europe/Berlin]"))
    Daily(context).wake(alarm = true, at("2026-12-24T08:45+01:00[Europe/Berlin]"))
    assertNull(posted)
    // Elsewhere, the next one is at eight there.
    Daily(context).wake(alarm = false, at("2026-12-24T16:45+09:00[Asia/Tokyo]"))
    assertEquals("2026-12-25T08:00+09:00[Asia/Tokyo]", armedFor().toString())
  }

  @Test
  fun `a phone that was off at the time tells of today when it is started, and not of an earlier day`() {
    keep()
    Daily(context).arm(NotificationSettings(on = true), anew = true, at("2026-12-22T12:00Z[UTC]"))
    Daily(context).wake(alarm = false, at("2026-12-24T06:00Z[UTC]"))
    assertNull(posted)
    assertEquals("2026-12-24T08:00Z[UTC]", armedFor().toString())
    Daily(context).wake(alarm = false, at("2026-12-24T10:00Z[UTC]"))
    assertEquals("Today: 2 things | 2 deadlines", posted!!.says())
  }

  @Test
  fun `turned on after its time it waits for the next day, and opening Atlas does not lose an alarm that is late`() {
    keep()
    val evening = at("2026-12-23T20:00Z[UTC]")
    Daily(context).arm(NotificationSettings(on = true), anew = true, evening)
    assertEquals("2026-12-24T08:00Z[UTC]", armedFor().toString())
    Daily(context).arm(NotificationSettings(on = true), anew = false, evening)
    assertEquals("2026-12-24T08:00Z[UTC]", armedFor().toString())
    val opened = at("2026-12-24T08:10Z[UTC]")
    Daily(context).arm(NotificationSettings(on = true), anew = false, opened)
    assertEquals(opened, armedFor())
  }

  @Test
  fun `a time moved to later the same day does not tell of it twice, and one set before it was told of still tells`() {
    keep()
    Daily(context).arm(NotificationSettings(on = true), anew = true, at("2026-12-23T12:00Z[UTC]"))
    Daily(context).wake(alarm = true, at("2026-12-24T08:00Z[UTC]"))
    assertEquals("Today: 2 things | 2 deadlines", posted!!.says())
    Daily(context).takeAway()
    Daily(context).settings.write("""{"on":true,"hour":18,"silent":false}""")
    Daily(context).arm(NotificationSettings(on = true, hour = 18), anew = true, at("2026-12-24T10:00Z[UTC]"))
    Daily(context).wake(alarm = true, at("2026-12-24T18:00Z[UTC]"))
    assertNull(posted)
    assertEquals("2026-12-25T18:00Z[UTC]", armedFor().toString())

    // Turned on after eight, and then set to the evening: nothing was told that day yet.
    Daily(context).arm(NotificationSettings(on = true), anew = true, at("2026-12-26T10:00Z[UTC]"))
    Daily(context).arm(NotificationSettings(on = true, hour = 18), anew = true, at("2026-12-26T10:01Z[UTC]"))
    Daily(context).wake(alarm = true, at("2026-12-26T18:00Z[UTC]"))
    assertEquals("2026-12-27T18:00Z[UTC]", armedFor().toString())
    assertTrue(posted != null)
  }

  @Test
  fun `titles are in the notification only when they are chosen, and a phone that hides them gets the counts`() {
    keep("""{"on":true,"titles":true}""")
    Daily(context).wake(alarm = true, at("2026-12-24T08:00Z[UTC]"))
    assertEquals("Today: 2 things | Return the drill · deadline\n1 private thing", posted!!.says())
    assertEquals(Notification.VISIBILITY_PRIVATE, posted!!.visibility)
    assertEquals("Today: 2 things | 2 deadlines", posted!!.publicVersion.says())
  }

  @Test
  fun `with nothing saved for the day it says so, and a day with nothing is silent`() {
    keep(due = null)
    Daily(context).wake(alarm = true, at("2026-12-24T08:00Z[UTC]"))
    assertEquals(NOTHING_SAVED, posted!!.says())
    Daily(context).due.write(FILE)
    Daily(context).wake(alarm = true, at("2026-12-25T08:00Z[UTC]"))
    assertNull(posted)
    Daily(context).wake(alarm = true, at("2027-01-24T08:00Z[UTC]"))
    assertEquals(NOTHING_SAVED, posted!!.says())
  }

  @Test
  fun `off, there is no alarm, no notification, and nothing that Android starts`() {
    val component = ComponentName(context, DailyReceiver::class.java)
    fun enabled() = context.packageManager.getComponentEnabledSetting(component)
    keep()
    Daily(context).arm(NotificationSettings(on = true), anew = true)
    assertEquals(PackageManager.COMPONENT_ENABLED_STATE_ENABLED, enabled())
    Daily(context).wake(alarm = true, at("2026-12-24T08:00Z[UTC]"))
    assertTrue(posted != null)
    Daily(context).arm(NotificationSettings(), anew = false)
    assertEquals(emptyList<Any>(), alarms.scheduledAlarms)
    assertNull(posted)
    assertEquals(PackageManager.COMPONENT_ENABLED_STATE_DEFAULT, enabled())
    // One that is woken all the same does nothing.
    Daily(context).settings.write("{}")
    Daily(context).wake(alarm = true, at("2026-12-25T08:00Z[UTC]"))
    assertEquals(emptyList<Any>(), alarms.scheduledAlarms)
    assertNull(posted)
  }

  @Test
  fun `its receiver runs in a process of its own, where no part of the engine is begun`() {
    val receiver = context.packageManager.getReceiverInfo(ComponentName(context, DailyReceiver::class.java), PackageManager.MATCH_DISABLED_COMPONENTS)
    assertEquals("${context.packageName}:daily", receiver.processName)
    assertFalse(receiver.exported || receiver.enabled)
    val heard = listOf(Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED, Intent.ACTION_TIME_CHANGED, Intent.ACTION_TIMEZONE_CHANGED)
    for (action in heard) {
      val found = context.packageManager.queryBroadcastReceivers(Intent(action).setPackage(context.packageName), PackageManager.MATCH_DISABLED_COMPONENTS)
      assertEquals(action, listOf(DailyReceiver::class.java.name), found.map { it.activityInfo.name })
    }
    // Only this one may go without: the others start it as before.
    assertFalse(isDailyProcess())
    assertTrue(begins())
    ShadowApplication.setProcessName(receiver.processName)
    try {
      assertTrue(isDailyProcess())
      assertFalse(begins())
    } finally {
      ShadowApplication.setProcessName(context.packageName)
    }
  }

  @Test
  fun `the screen is told whether Android lets it, and whether it can still be asked`() {
    val phone = DailyPhone(Robolectric.buildActivity(ComponentActivity::class.java).get())
    val packages = shadowOf(context.packageManager)
    assertEquals(NotificationPermission.GRANTED, phone.permission())
    shade.setNotificationsEnabled(false)
    assertEquals(NotificationPermission.NOT_ASKED, phone.permission())
    context.getSharedPreferences("notifications", Context.MODE_PRIVATE).edit().putBoolean("asked", true).commit()
    packages.setShouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS, true)
    assertEquals(NotificationPermission.DENIED, phone.permission())
    packages.setShouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS, false)
    assertEquals(NotificationPermission.BLOCKED, phone.permission())
    // Allowed, but its own channel is switched off in Android's settings.
    shade.setNotificationsEnabled(true)
    context.getSystemService(NotificationManager::class.java).createNotificationChannel(NotificationChannel(Daily.CHANNEL, "Due today", NotificationManager.IMPORTANCE_NONE))
    assertEquals(NotificationPermission.BLOCKED, phone.permission())
  }

  /** Whether an application made now reads the last screen, which it does before it starts the webview. */
  private fun begins(): Boolean {
    val app = AtlasApplication()
    org.robolectric.util.ReflectionHelpers.callInstanceMethod<Any>(android.content.ContextWrapper::class.java, app, "attachBaseContext", org.robolectric.util.ReflectionHelpers.ClassParameter.from(Context::class.java, context))
    app.onCreate()
    return runCatching { app.last }.isSuccess
  }

  private companion object {
    const val NOTHING_SAVED = "Atlas has nothing saved for today | Open Atlas to see what is due."
    val FILE = """{"written":1,"due":{"timeZone":"UTC","today":"2026-12-24","from":"2026-12-23","to":"2027-01-23","days":[{"date":"2026-12-24","entries":[
      {"id":"1","kind":"deadline","title":"Return the drill","private":false,"status":"open"},
      {"id":"2","kind":"deadline","title":"Renew the permit","private":true,"status":"open"},
      {"id":"3","kind":"window_end","title":"Paint the gate","private":false,"status":"open"}]}],"overdue":[],"slipped":[]}}"""
  }
}
