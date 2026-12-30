package com.openmuse.android.ui.theme

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable

private val ColorBlack = androidx.compose.ui.graphics.Color(0xFF052E1C)

private val OpenMuseDarkScheme = darkColorScheme(
  primary = EmeraldPrimary,
  onPrimary = ColorBlack,
  primaryContainer = EmeraldSurface,
  onPrimaryContainer = EmeraldText,
  background = GraphiteBg,
  onBackground = GraphiteTextPrimary,
  surface = GraphiteSurface,
  onSurface = GraphiteTextPrimary,
  surfaceVariant = GraphiteSurfaceElevated,
  onSurfaceVariant = GraphiteTextSecondary,
  outline = GraphiteBorder,
  error = RedDanger,
)

@Composable
fun OpenMuseTheme(content: @Composable () -> Unit) {
  MaterialTheme(
    colorScheme = OpenMuseDarkScheme,
    typography = Typography,
    content = content,
  )
}
