package cloud.stwqy.spark.core.designsystem

import androidx.compose.runtime.Immutable
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color

enum class SparkPalette(val wireValue: String) {
    MINT("mint"), SEA("sea"), MATCHA("matcha"), SAKURA("sakura");

    companion object {
        fun fromWire(value: String?): SparkPalette = entries.firstOrNull { it.wireValue == value } ?: MINT
    }
}

@Immutable
data class PaperTone(val background: Color, val foreground: Color)

@Immutable
data class SparkStatusColors(
    val success: Color,
    val successBg: Color,
    val danger: Color,
    val dangerBg: Color,
    val warning: Color,
    val warningBg: Color,
    val scrim: Color,
    val shadowRgb: Color,
)

@Immutable
data class SparkColors(
    val bg: Color,
    val bgTranslucent: Color,
    val surface: Color,
    val surfaceMuted: Color,
    val surfaceHover: Color,
    val fg: Color,
    val fgSoft: Color,
    val muted: Color,
    val primary: Color,
    val primaryHover: Color,
    val onPrimary: Color,
    val accent: Color,
    val accentFg: Color,
    val spark: Color,
    val sparkStrong: Color,
    val onSpark: Color,
    val sparkSoft: Color,
    val border: Color,
    val borderStrong: Color,
    val controlBorder: Color,
    val focusRing: Color,
    val highlightBg: Color,
    val highlightFg: Color,
)

object SparkTokens {
    fun colors(palette: SparkPalette, dark: Boolean): SparkColors = when (palette) {
        SparkPalette.MINT -> if (dark) mintDark else mintLight
        SparkPalette.SEA -> if (dark) seaDark else seaLight
        SparkPalette.MATCHA -> if (dark) matchaDark else matchaLight
        SparkPalette.SAKURA -> if (dark) sakuraDark else sakuraLight
    }

    fun status(dark: Boolean): SparkStatusColors = if (dark) darkStatus else lightStatus

    fun projectTone(projectId: String, dark: Boolean): PaperTone =
        (if (dark) darkTape else lightTape)[projectToneIndex(projectId) - 1]

    fun sky(key: String, dark: Boolean): Brush =
        (if (dark) darkSkies else lightSkies)[projectToneIndex(key) - 1]

    private val mintLight = SparkColors(
        bg = rgb(0xfbf7f0),
        bgTranslucent = rgb(0xfbf7f0, 0.92f),
        surface = rgb(0xfffdf8),
        surfaceMuted = rgb(0xf3ece1),
        surfaceHover = rgb(0x1f1b16, 0.06f),
        fg = rgb(0x1f1b16),
        fgSoft = rgb(0x1f1b16, 0.64f),
        muted = rgb(0x1f1b16, 0.64f),
        primary = rgb(0x23705a),
        primaryHover = rgb(0x23705a),
        onPrimary = rgb(0xffffff),
        accent = rgb(0xe0f2eb),
        accentFg = rgb(0x23705a),
        spark = rgb(0xffd9c7),
        sparkStrong = rgb(0xec9a78),
        onSpark = rgb(0x6b3420),
        sparkSoft = rgb(0xfff1ea),
        border = rgb(0x1f1b16, 0.18f),
        borderStrong = rgb(0x1f1b16, 0.26f),
        controlBorder = rgb(0x1f1b16, 0.5f),
        focusRing = rgb(0x2a8369, 0.22f),
        highlightBg = rgb(0xffe8a3),
        highlightFg = rgb(0x1f1b16),
    )

    private val mintDark = SparkColors(
        bg = rgb(0x171512),
        bgTranslucent = rgb(0x171512, 0.93f),
        surface = rgb(0x211e1a),
        surfaceMuted = rgb(0x302b25),
        surfaceHover = rgb(0xf5efe6, 0.08f),
        fg = rgb(0xf5efe6),
        fgSoft = rgb(0xf5efe6, 0.72f),
        muted = rgb(0xf5efe6, 0.72f),
        primary = rgb(0x6fd1b2),
        primaryHover = rgb(0x8edcc3),
        onPrimary = rgb(0x0b2a21),
        accent = rgb(0x1c3a31),
        accentFg = rgb(0x8edcc3),
        spark = rgb(0xf2b49a),
        sparkStrong = rgb(0xf7c7b2),
        onSpark = rgb(0x3a1a0d),
        sparkSoft = rgb(0x3a2620),
        border = rgb(0xf5efe6, 0.2f),
        borderStrong = rgb(0xf5efe6, 0.27f),
        controlBorder = rgb(0xf5efe6, 0.5f),
        focusRing = rgb(0x6fd1b2, 0.28f),
        highlightBg = rgb(0x60481f),
        highlightFg = rgb(0xf5efe6),
    )

    private val seaLight = mintLight.copy(
        primary = rgb(0x2a6292),
        primaryHover = rgb(0x2a6292),
        accent = rgb(0xe2eef8),
        accentFg = rgb(0x2a6292),
        spark = rgb(0xfff1a6),
        sparkStrong = rgb(0xe2bf3c),
        onSpark = rgb(0x5c4a00),
        sparkSoft = rgb(0xfff9db),
        focusRing = rgb(0x3274aa, 0.22f),
    )

    private val seaDark = mintDark.copy(
        primary = rgb(0x8cc0ec),
        primaryHover = rgb(0xa9d0f2),
        onPrimary = rgb(0x0b2238),
        accent = rgb(0x1c2e42),
        accentFg = rgb(0xa9d0f2),
        spark = rgb(0xf4e07a),
        sparkStrong = rgb(0xf8ea9e),
        onSpark = rgb(0x3a2f00),
        sparkSoft = rgb(0x363016),
        focusRing = rgb(0x8cc0ec, 0.28f),
    )

    private val matchaLight = mintLight.copy(
        primary = rgb(0x476b39),
        primaryHover = rgb(0x476b39),
        accent = rgb(0xe9f0df),
        accentFg = rgb(0x476b39),
        spark = rgb(0xf3e3c3),
        sparkStrong = rgb(0xd4ac62),
        onSpark = rgb(0x5a4313),
        sparkSoft = rgb(0xfaf3e3),
        focusRing = rgb(0x557f45, 0.22f),
    )

    private val matchaDark = mintDark.copy(
        primary = rgb(0xa6cc8f),
        primaryHover = rgb(0xbcdba8),
        onPrimary = rgb(0x1c2e12),
        accent = rgb(0x27331e),
        accentFg = rgb(0xbcdba8),
        spark = rgb(0xe6cf9c),
        sparkStrong = rgb(0xeeddb6),
        onSpark = rgb(0x3a2c0c),
        sparkSoft = rgb(0x352d1a),
        focusRing = rgb(0xa6cc8f, 0.28f),
    )

    private val sakuraLight = mintLight.copy(
        primary = rgb(0x964457),
        primaryHover = rgb(0x964457),
        accent = rgb(0xfbe6ea),
        accentFg = rgb(0x964457),
        spark = rgb(0xcfe6de),
        sparkStrong = rgb(0x6fb29b),
        onSpark = rgb(0x24574a),
        sparkSoft = rgb(0xeaf5f1),
        focusRing = rgb(0xae5468, 0.22f),
    )

    private val sakuraDark = mintDark.copy(
        primary = rgb(0xf0a3b4),
        primaryHover = rgb(0xf5bac7),
        onPrimary = rgb(0x3d1520),
        accent = rgb(0x3a2329),
        accentFg = rgb(0xf5bac7),
        spark = rgb(0x9fd3c1),
        sparkStrong = rgb(0xb9e0d2),
        onSpark = rgb(0x0f2e25),
        sparkSoft = rgb(0x1d302a),
        focusRing = rgb(0xf0a3b4, 0.28f),
    )

    private val lightStatus = SparkStatusColors(
        success = rgb(0x2f7d55),
        successBg = rgb(0xe6f4ec),
        danger = rgb(0xc2334d),
        dangerBg = rgb(0xfdeff1),
        warning = rgb(0x8a5a00),
        warningBg = rgb(0xfff5dc),
        scrim = rgb(0x1f1b16, 0.28f),
        shadowRgb = rgb(0x825222),
    )

    private val lightTape = listOf(
        PaperTone(rgb(0xffd9c7), rgb(0x7a3a22)),
        PaperTone(rgb(0xcdebdd), rgb(0x1f5e48)),
        PaperTone(rgb(0xd3e6f7), rgb(0x24527d)),
        PaperTone(rgb(0xffefb0), rgb(0x6b5300)),
        PaperTone(rgb(0xe3dcf5), rgb(0x4b3c80)),
        PaperTone(rgb(0xf8d7df), rgb(0x8a3a4e)),
    )

    private val darkStatus = SparkStatusColors(
        success = rgb(0x7fd6a6),
        successBg = rgb(0x173126),
        danger = rgb(0xff9aaa),
        dangerBg = rgb(0x3a1c24),
        warning = rgb(0xf2c66e),
        warningBg = rgb(0x33280f),
        scrim = rgb(0x000000, 0.56f),
        shadowRgb = rgb(0x000000),
    )

    private val darkTape = listOf(
        PaperTone(rgb(0x4a3027), rgb(0xf7cdb9)),
        PaperTone(rgb(0x1f3d33), rgb(0xbfe8d6)),
        PaperTone(rgb(0x213448), rgb(0xc5ddf3)),
        PaperTone(rgb(0x463c17), rgb(0xf3e3a0)),
        PaperTone(rgb(0x322b4a), rgb(0xd6ccf2)),
        PaperTone(rgb(0x45272f), rgb(0xf5c9d4)),
    )

    // Keep the order shared with .sp-tone-1 … .sp-tone-6 in the bundled workspace.
    private val lightSkies = listOf(
        skyGradient(0xf9c294, 0xffe3ac, 0xffefd2),
        skyGradient(0x91cfc3, 0xbfe8d9, 0xebf4cc),
        skyGradient(0x94c4ed, 0xbedff3, 0xf9e8d1),
        skyGradient(0xacc597, 0xd2e3b5, 0xfaedba),
        skyGradient(0xb6b2e3, 0xdfd5f4, 0xffdfcf),
        skyGradient(0xedabb7, 0xf8ced0, 0xffe6c4),
    )

    private val darkSkies = listOf(
        skyGradient(0x382735, 0x69432f, 0x765334),
        skyGradient(0x173338, 0x24514d, 0x48583d),
        skyGradient(0x182b49, 0x304d69, 0x635056),
        skyGradient(0x263933, 0x445638, 0x665430),
        skyGradient(0x2b294e, 0x50416a, 0x674655),
        skyGradient(0x3a263a, 0x643746, 0x764a3e),
    )

    private fun skyGradient(start: Long, middle: Long, end: Long): Brush =
        Brush.linearGradient(listOf(rgb(start), rgb(middle), rgb(end)))

    private fun rgb(value: Long, alpha: Float = 1f): Color =
        Color(0xff000000L or value).copy(alpha = alpha)
}
