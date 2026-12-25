package app.atlas.ui

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.semantics.*
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Immutable
internal data class Palette(
    val bg: Color, val panel: Color, val side: Color, val soft: Color,
    val line: Color, val edge: Color, val ink: Color, val mute: Color,
    val acc: Color, val tint: Color, val on: Color, val plan: Color,
    val planBg: Color, val warn: Color, val warnBg: Color, val proj: Color,
    val projBg: Color, val done: Color, val mark: Color,
)

internal val Night = Palette(
    Color(0xff141b21), Color(0xff1c252e), Color(0xff172028), Color(0xff25313b),
    Color(0xff34414b), Color(0xff8395a0), Color(0xffeff3f3), Color(0xffb6c4cd),
    Color(0xff80dfc2), Color(0xff203f3c), Color(0xff102a26), Color(0xffb1d3ff),
    Color(0xff243e59), Color(0xffffc492), Color(0xff483225), Color(0xffd3c1ff),
    Color(0xff393052), Color(0xffa0dca7), Color(0xffbac4df),
)
internal val Day = Palette(
    Color(0xfff6f7f3), Color(0xfffffefa), Color(0xffedf0ea), Color(0xffe9eee9),
    Color(0xffd8dfda), Color(0xff77857f), Color(0xff192724), Color(0xff3e514c),
    Color(0xff005644), Color(0xffd7efe5), Color(0xfff8fffb), Color(0xff1c4a81),
    Color(0xffe1ecfa), Color(0xff783914), Color(0xfffbe9d7), Color(0xff553d87),
    Color(0xffeee8fb), Color(0xff286039), Color(0xff515970),
)
private val LocalPalette = staticCompositionLocalOf { Day }
internal val colors: Palette @Composable get() = LocalPalette.current
internal val gutter = 14.dp
internal val target = 44.dp
internal val card = RoundedCornerShape(13.dp)
internal val control = RoundedCornerShape(8.dp)
internal val shade = Color(0xff0d1b27)

@Composable
fun AtlasTheme(dark: Boolean = isSystemInDarkTheme(), content: @Composable () -> Unit) {
    val c = if (dark) Night else Day
    val scheme = remember(dark) {
        (if (dark) darkColorScheme() else lightColorScheme()).copy(
            primary = c.acc, onPrimary = c.on, primaryContainer = c.tint, onPrimaryContainer = c.acc,
            background = c.bg, onBackground = c.ink, surface = c.panel, onSurface = c.ink,
            surfaceVariant = c.soft, onSurfaceVariant = c.mute, outline = c.edge, error = c.warn,
        )
    }
    CompositionLocalProvider(LocalPalette provides c, LocalFieldTaps provides remember { FieldTaps() },
        LocalOpenSheets provides remember { mutableIntStateOf(0) }) {
        MaterialTheme(colorScheme = scheme, content = content)
    }
}

internal fun type(size: Int, color: Color, weight: Int = 400) = TextStyle(
    color = color, fontSize = size.sp, fontWeight = FontWeight(weight),
    lineHeight = (size * if (size >= 19) 1.28f else 1.43f).sp,
    letterSpacing = when {
        size >= 27 -> (-.9).sp
        size >= 19 -> (-.35).sp
        else -> 0.sp
    },
    fontFeatureSettings = "tnum",
    lineHeightStyle = androidx.compose.ui.text.style.LineHeightStyle(
        androidx.compose.ui.text.style.LineHeightStyle.Alignment.Center,
        androidx.compose.ui.text.style.LineHeightStyle.Trim.None,
    ),
)

@Composable
internal fun Words(
    text: String, size: Int = 15, color: Color = colors.ink, weight: Int = 400,
    modifier: Modifier = Modifier, lines: Int = Int.MAX_VALUE, center: Boolean = false, strike: Boolean = false,
) {
    BasicText(text, modifier, style = type(size, color, weight).copy(
        textAlign = if (center) TextAlign.Center else TextAlign.Start,
        textDecoration = if (strike) TextDecoration.LineThrough else null,
    ), maxLines = lines, overflow = TextOverflow.Ellipsis)
}

@Composable
internal fun Title(text: String, size: Int = 27, modifier: Modifier = Modifier) =
    Words(text, size, weight = 700, modifier = modifier.semantics { heading() })

// Strokes on a 24-unit grid. Parse each path only on first use.
internal enum class Mark(private val data: String) {
    Expand("M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"),
    Shrink("M9 4v5H4m16 0h-5V4m0 16v-5h5M4 15h5v5"),
    Up("M6 15l6-6 6 6"),
    Down("M6 9l6 6 6-6"),
    Plus("M5 12h14M12 5v14"),
    Trash("M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7"),
    Settings("M3 6h4m4 0h10M3 18h10m4 0h4M7 3h4v6H7zM13 15h4v6h-4z"),
    Changed("M3 4v6h6M4 10a9 9 0 1 1 2 8M12 7v5l4 2"),
    Undo("M9 4 3 10l6 6M3 10h11a6 6 0 0 1 6 6v3"),
    Devices("M4 5h16v12H4zM2 20h20"),
    Lock("M5 10h14v11H5zM8 10V7a4 4 0 1 1 8 0v3M12 14v3"),
    Offline("M3 3l18 18M6 7a6 6 0 0 0 1 11h8M10 5a7 7 0 0 1 8 5 4 4 0 0 1 3 6"),
    Deadline("M12 2 22 12 12 22 2 12ZM12 8v5m0 3v.1"),
    Routine("M4 9a8 8 0 1 1 0 6M4 4v5h5M9 12l2 2 4-4"),
    Next("M3 12l4 4L19 4 M9 18l2 2 11-11"),
    Timeline("M3 5h11v3H3z M9 11h12v3H9z M5 17h9v3H5z"),
    Inbox("M3 14l3-9h12l3 9v5H3z M3 14h5l2 3h4l2-3h5"),
    Lists("M4 6h1m4 0h11M4 12h1m4 0h11M4 18h1m4 0h11"),
    Types("M3 3h10l8 8-10 10-8-8z M8 7h.1v.1H8z"),
    Areas("M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z"),
    Tree("M3 3h6v6H3z M14 9h7v5h-7z M14 17h7v5h-7z M6 9v10h8 M6 11h8"),
    Folder("M2 7V5h7l2 2h11v12H2z M2 10h20"),
    Menu("M3 6h18M3 12h18M3 18h18"),
    Close("M6 6l12 12M6 18 18 6"),
    Search("M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6"),
    Pen("M4 15 16 3l5 5L9 20l-6 1z M13 6l5 5"),
    Send("M20 5v10H4m6-6-6 6 6 6"),
    Task("M6 3h12q3 0 3 3v12q0 3-3 3H6q-3 0-3-3V6q0-3 3-3z"),
    Check("M7 12l3 3 7-7"),
    Person("M16 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0M4 21a8 7 0 0 1 16 0"),
    Date("M3 6h18v15H3zM7 3v6M17 3v6M3 11h18"),
    Idea("M9 17c0-4-4-3-4-8a7 7 0 0 1 14 0c0 5-4 4-4 8z M10 21h4"),
    Fact("M4 3h12l4 4v14H4zM8 11h8m-8 5h6"),
    Link("M10 7l2-2a5 5 0 0 1 7 7l-2 2M14 17l-2 2a5 5 0 0 1-7-7l2-2M8 16l8-8"),
    Keepsake("M12 21 4 13C-3 5 8 0 12 7c4-7 15-2 8 6z"),
    Repeat("M3 11V9q0-3 3-3h14m-4-4 4 4-4 4M21 13v2q0 3-3 3H4m4-4-4 4 4 4"),
    Flag("M5 22V3l7 1 8-1v11l-8 1-7-1"),
    Slip("M4 5v6h6M4 11a9 9 0 1 1 2 7M12 7v6l3 2"),
    Right("M9 5l7 7-7 7"),
    Left("M15 5l-7 7 7 7"),
    Open("M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 7v6l4 2"),
    Stack("M2 7l10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5"),
    Atlas("M2 26 14 4q2-3 4 0l12 22h-6L16 11 8 26ZM11 26 16 17 21 26Z");

    val path by lazy { PathParser().parsePathString(data).toPath() }
}

@Composable
internal fun Glyph(mark: Mark, color: Color = colors.mute, size: Int = 19, label: String? = null) {
    Canvas(Modifier.size(size.dp).semantics { if (label != null) contentDescription = label }) {
        val logo = mark == Mark.Atlas
        scale(this.size.minDimension / (if (logo) 32f else 24f), pivot = Offset.Zero) {
            if (logo) drawPath(mark.path, color)
            else drawPath(mark.path, color, style = Stroke(1.8f, cap = StrokeCap.Round, join = StrokeJoin.Round))
        }
    }
}
