package app.atlas.ui

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import org.junit.Test

class ContrastTest {
    @Test fun palette() {
        for (palette in listOf(Day, Night)) with(palette) {
            fun contrast(fg: Color, surface: Color, minimum: Double) {
                val a = fg.luminance()
                val b = surface.luminance()
                val ratio = (maxOf(a, b) + .05) / (minOf(a, b) + .05)
                check(ratio >= minimum) { "$fg on $surface is $ratio to 1" }
            }
            for (surface in listOf(bg, panel, side, soft, tint)) {
                contrast(ink, surface, 7.0)
                for (fg in listOf(mute, acc, done, mark, warn)) contrast(fg, surface, 4.5)
                contrast(edge, surface, 3.0)
            }
            contrast(on, acc, 4.5)
            contrast(plan, planBg, 4.5)
            contrast(warn, warnBg, 4.5)
            contrast(proj, projBg, 4.5)
        }
    }
}
