package app.atlas.ui

import java.util.concurrent.Executors
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertTrue
import org.junit.Test

/** What a tap waits for, against the real engine on a disk that takes a while (`--disk` in `scripts/sample-engine.ts`). */
class TapTest {
    private val main = Executors.newSingleThreadExecutor().asCoroutineDispatcher()

    private fun View<DoNextData>.open(id: String) = this is View.Ready && data.overdue.any { it.id == id }

    @Test
    fun `the screen moves before the change is on disk`() = runBlocking {
        for (disk in listOf("0,0", "12,10")) withContext(main) {
            SampleEngine("--disk=$disk").use { engine ->
                val scope = CoroutineScope(SupervisorJob() + main)
                val atlas = Atlas(engine, MemoryDrafts(), scope)
                engine.connect(atlas.engine)
                val id = withTimeout(15_000) { atlas.doNext.first { it is View.Ready } as View.Ready }.data.overdue.first().id
                val input = buildJsonObject { put("nodeId", id) }
                val moved = mutableListOf<Double>()
                val confirmed = mutableListOf<Double>()
                val crossed = mutableListOf<Int>()
                repeat(60) { tap ->
                    val tick = tap % 2 == 0
                    val from = System.nanoTime()
                    val crossings = engine.crossings.get()
                    val seen = scope.async {
                        atlas.doNext.first { it is View.Ready && it.open(id) != tick }
                        (System.nanoTime() - from) / 1e6
                    }
                    val outcome = if (tick) atlas.run("markDone", input) else atlas.run("reopen", input)
                    val done = (System.nanoTime() - from) / 1e6
                    assertTrue("$outcome", outcome is Outcome.Applied)
                    val at = withTimeout(5000) { seen.await() }
                    kotlinx.coroutines.delay(30)
                    // The first ones run while Java is still compiling this.
                    if (tap >= 30) {
                        moved += at
                        confirmed += done
                        crossed += engine.crossings.get() - crossings
                    }
                }
                fun List<Double>.middle() = "%.1f".format(sorted()[size / 2])
                println("disk $disk ms: the screen moved after ${moved.middle()} ms, confirmed after ${confirmed.middle()} ms, ${crossed.sorted()[crossed.size / 2]} messages")
                // Without a disk the two are too close to tell apart.
                if (disk != "0,0") assertTrue("The screen waited for the disk.", moved.sorted()[moved.size / 2] + 10 < confirmed.sorted()[confirmed.size / 2])
                scope.cancel()
            }
        }
    }
}
