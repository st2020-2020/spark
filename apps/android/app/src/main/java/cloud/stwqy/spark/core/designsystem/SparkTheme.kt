package cloud.stwqy.spark.core.designsystem

import android.database.ContentObserver
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

val LocalSparkColors = staticCompositionLocalOf { SparkTokens.colors(SparkPalette.MINT, dark = false) }
val LocalSparkStatusColors = staticCompositionLocalOf { SparkTokens.status(dark = false) }

private val sparkShapes = Shapes(
    extraSmall = RoundedCornerShape(6.dp),
    small = RoundedCornerShape(10.dp),
    medium = RoundedCornerShape(14.dp),
    large = RoundedCornerShape(20.dp),
    extraLarge = RoundedCornerShape(26.dp),
)

private val baseTypography = Typography()
private val sparkTypography = Typography(
    headlineSmall = baseTypography.headlineSmall.copy(fontSize = 26.sp, fontWeight = FontWeight.Bold, fontFeatureSettings = "tnum"),
    titleLarge = baseTypography.titleLarge.copy(fontSize = 21.sp, fontWeight = FontWeight.Bold, fontFeatureSettings = "tnum"),
    titleMedium = baseTypography.titleMedium.copy(fontSize = 18.sp, fontWeight = FontWeight.SemiBold, fontFeatureSettings = "tnum"),
    bodyLarge = baseTypography.bodyLarge.copy(fontSize = 16.sp, lineHeight = 26.sp, fontFeatureSettings = "tnum"),
    bodyMedium = baseTypography.bodyMedium.copy(fontSize = 14.sp, fontFeatureSettings = "tnum"),
    bodySmall = baseTypography.bodySmall.copy(fontSize = 13.sp, lineHeight = 19.sp, fontFeatureSettings = "tnum"),
    labelLarge = baseTypography.labelLarge.copy(fontSize = 15.sp, fontWeight = FontWeight.SemiBold, fontFeatureSettings = "tnum"),
    labelMedium = baseTypography.labelMedium.copy(fontSize = 13.sp, fontFeatureSettings = "tnum"),
    labelSmall = baseTypography.labelSmall.copy(fontSize = 12.sp, fontFeatureSettings = "tnum"),
)

@Composable
fun SparkTheme(
    palette: SparkPalette = SparkPalette.MINT,
    dark: Boolean = isSystemInDarkTheme(),
    content: @Composable () -> Unit,
) {
    val context = LocalContext.current
    var reducedMotion by remember(context) { mutableStateOf(SparkMotion.isReducedMotion(context)) }
    DisposableEffect(context) {
        val resolver = context.contentResolver
        val observer = object : ContentObserver(Handler(Looper.getMainLooper())) {
            override fun onChange(selfChange: Boolean) {
                reducedMotion = SparkMotion.isReducedMotion(context)
            }
        }
        val uri = Settings.Global.getUriFor(Settings.Global.ANIMATOR_DURATION_SCALE)
        val registered = try {
            resolver.registerContentObserver(uri, false, observer)
            true
        } catch (_: RuntimeException) {
            false
        }
        onDispose {
            if (registered) {
                try {
                    resolver.unregisterContentObserver(observer)
                } catch (_: RuntimeException) {
                    // Ignore observer teardown issues in synthetic host environments.
                }
            }
        }
    }
    val colors = SparkTokens.colors(palette, dark)
    val status = SparkTokens.status(dark)
    val base = if (dark) darkColorScheme() else lightColorScheme()
    val material = base.copy(
        primary = colors.primary,
        onPrimary = colors.onPrimary,
        primaryContainer = colors.accent,
        onPrimaryContainer = colors.accentFg,
        inversePrimary = SparkTokens.colors(palette, !dark).primary,
        secondary = colors.accentFg,
        onSecondary = colors.surface,
        secondaryContainer = colors.accent,
        onSecondaryContainer = colors.accentFg,
        tertiary = colors.spark,
        onTertiary = colors.onSpark,
        tertiaryContainer = colors.sparkSoft,
        onTertiaryContainer = colors.onSpark,
        background = colors.bg,
        onBackground = colors.fg,
        surface = colors.surface,
        onSurface = colors.fg,
        surfaceVariant = colors.surfaceMuted,
        onSurfaceVariant = colors.fgSoft,
        surfaceTint = colors.primary,
        inverseSurface = SparkTokens.colors(palette, !dark).surface,
        inverseOnSurface = SparkTokens.colors(palette, !dark).fg,
        error = status.danger,
        onError = colors.surface,
        errorContainer = status.dangerBg,
        onErrorContainer = status.danger,
        outline = colors.controlBorder,
        outlineVariant = colors.border,
        scrim = status.scrim,
        surfaceBright = colors.surface,
        surfaceDim = colors.surfaceMuted,
        surfaceContainerLowest = colors.surface,
        surfaceContainerLow = colors.bg,
        surfaceContainer = colors.surfaceMuted,
        surfaceContainerHigh = colors.surfaceMuted,
        surfaceContainerHighest = colors.surfaceMuted,
    )
    CompositionLocalProvider(
        LocalSparkColors provides colors,
        LocalSparkStatusColors provides status,
        LocalSparkReducedMotion provides reducedMotion,
    ) {
        MaterialTheme(colorScheme = material, shapes = sparkShapes, typography = sparkTypography, content = content)
    }
}
