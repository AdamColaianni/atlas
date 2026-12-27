package app.atlas.android

import android.content.Intent
import app.atlas.ui.Atlas
import app.atlas.ui.Draft
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/** What is shared is in the field once, and in the app's own file, whatever becomes of the process. Words here are made up. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class ArrivalTest {
  /** A process: the screens' side over the real draft file, with an engine that never answers. */
  private fun started() = Atlas(PageLink(), DraftFile(RuntimeEnvironment.getApplication()), CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)).capture
  private fun onDisk() = DraftFile(RuntimeEnvironment.getApplication()).load()
  private fun share(text: String, subject: String? = null, type: String = "text/plain") =
    Intent(Intent.ACTION_SEND).setType(type).putExtra(Intent.EXTRA_TEXT, text).putExtra(Intent.EXTRA_SUBJECT, subject)

  @Test
  fun `a share goes after what is typed, once for each time it is shared`() {
    val capture = started()
    capture.type("ask about the gate")
    val intent = share("https://example.org/gates")
    intent.takeArrival()!!.reach(capture)
    assertNull(intent.takeArrival())
    assertEquals("ask about the gate\nhttps://example.org/gates", capture.state.value.draft)
    assertEquals(capture.state.value.draft, onDisk().text)
    share("https://example.org/hinges").takeArrival()!!.reach(capture)
    assertEquals("ask about the gate\nhttps://example.org/gates\nhttps://example.org/hinges", onDisk().text)
  }

  @Test
  fun `a process made again with the same intent does not add it again, and has it still`() {
    val first = share("oak or larch?")
    val again = Intent(first)
    first.takeArrival()!!.reach(started(), "7.41")
    // Killed at once. Android gives the same intent, and does not say that it is the same.
    val capture = started()
    again.takeArrival()!!.reach(capture, "7.41")
    assertEquals("oak or larch?", capture.state.value.draft)
    assertEquals(Draft("oak or larch?", share = "7.41"), onDisk())
    // Where it says so, there is nothing to do.
    assertNull(share("oak or larch?").takeArrival(restored = true))
    assertNull(share("oak or larch?").addFlags(Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY).takeArrival())
    // Shared again by the user, it is another one.
    share("oak or larch?").takeArrival()!!.reach(capture, "7.42")
    assertEquals("oak or larch?\noak or larch?", onDisk().text)
  }

  @Test
  fun `a second activity in a process hands on what it was made for`() {
    val shared = share("two words", subject = "A title").takeArrival()
    assertEquals(Arrival.Shared("A title\ntwo words"), shared)
    assertEquals(shared, Intent(Intent.ACTION_MAIN).bringing(shared).takeArrival())
    // A notification's thing, once, and not again from the list of recent apps.
    val tapped = Intent().bringing(Arrival.Thing("01HX"))
    assertNull(Intent(tapped).addFlags(Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY).takeArrival())
    val thing = tapped.takeArrival()!!
    assertEquals(Arrival.Thing("01HX") to Intent.ACTION_MAIN, thing to tapped.action)
    val opened = mutableListOf<String>()
    val capture = started()
    thing.reach(capture, goTo = opened::add)
    assertEquals(listOf("01HX") to 0, opened to capture.fieldAsked.value)
    assertEquals(Arrival.Shared("See: A title"), share("See: A title", subject = "A title").takeArrival())
    assertNull(share("<b>no</b>", type = "text/html").takeArrival())
  }
}
