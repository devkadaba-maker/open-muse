package com.openmuse.android.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.detectVerticalDragGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.automirrored.outlined.ArrowForward
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.PanTool
import androidx.compose.material.icons.outlined.Public
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.Security
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.openmuse.android.model.BrowserModeState
import com.openmuse.android.model.BrowserPreviewMeta
import com.openmuse.android.ui.theme.AmberAlert
import com.openmuse.android.ui.theme.AmberSurface
import com.openmuse.android.ui.theme.EmeraldPrimary
import com.openmuse.android.ui.theme.EmeraldSurface
import com.openmuse.android.ui.theme.EmeraldText
import com.openmuse.android.ui.theme.GraphiteBg
import com.openmuse.android.ui.theme.GraphiteBorder
import com.openmuse.android.ui.theme.GraphiteSurface
import com.openmuse.android.ui.theme.GraphiteSurfaceElevated
import com.openmuse.android.ui.theme.GraphiteTextMuted
import com.openmuse.android.ui.theme.GraphiteTextPrimary
import com.openmuse.android.ui.theme.GraphiteTextSecondary
import java.net.URI
import kotlin.math.min

private fun shortTabLabel(url: String, index: Int): String {
  if (url.isBlank() || url == "about:blank") return "Tab ${index + 1}"
  return runCatching {
    URI(url).host?.removePrefix("www.")?.ifBlank { "Tab ${index + 1}" } ?: "Tab ${index + 1}"
  }.getOrDefault("Tab ${index + 1}")
}

@Composable
fun LiveBrowserTab(
  mode: BrowserModeState,
  previewMeta: BrowserPreviewMeta?,
  videoFrame: ImageBitmap?,
  streamConnected: Boolean,
  togglingTakeover: Boolean,
  onNavigate: (String) -> Unit,
  onBack: () -> Unit,
  onForward: () -> Unit,
  onReload: () -> Unit,
  onClickStream: (Double, Double) -> Unit,
  onWheelStream: (Double, Double) -> Unit,
  onSwitchTab: (Int) -> Unit,
  onCloseTab: (Int) -> Unit,
  onNewTab: () -> Unit,
  onToggleTakeover: () -> Unit,
) {
  val currentUrl = previewMeta?.url?.ifBlank { null } ?: mode.lastUrl.ifBlank { "" }
  var address by remember { mutableStateOf(currentUrl) }
  var editingUrl by remember { mutableStateOf(false) }
  var viewportSize by remember { mutableStateOf(IntSize.Zero) }
  var lastWheelTs by remember { mutableLongStateOf(0L) }

  LaunchedEffect(currentUrl, editingUrl) {
    if (!editingUrl) {
      address = if (currentUrl == "about:blank") "" else currentUrl
    }
  }

  Column(
    modifier = Modifier
      .fillMaxSize()
      .background(GraphiteBg)
      .padding(12.dp),
    verticalArrangement = Arrangement.spacedBy(10.dp),
  ) {
    // Status header + nav bar
    Surface(
      shape = RoundedCornerShape(10.dp),
      color = GraphiteSurface,
      border = BorderStroke(1.dp, GraphiteBorder),
    ) {
      Column(modifier = Modifier.padding(8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(
          modifier = Modifier.fillMaxWidth(),
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
          IconButton(onClick = onBack, modifier = Modifier.size(32.dp)) {
            Icon(Icons.AutoMirrored.Outlined.ArrowBack, "Back", tint = GraphiteTextSecondary, modifier = Modifier.size(16.dp))
          }
          IconButton(onClick = onForward, modifier = Modifier.size(32.dp)) {
            Icon(Icons.AutoMirrored.Outlined.ArrowForward, "Forward", tint = GraphiteTextSecondary, modifier = Modifier.size(16.dp))
          }
          IconButton(onClick = onReload, modifier = Modifier.size(32.dp)) {
            Icon(Icons.Outlined.Refresh, "Reload", tint = GraphiteTextSecondary, modifier = Modifier.size(16.dp))
          }

          Surface(
            shape = RoundedCornerShape(8.dp),
            color = GraphiteBg,
            border = BorderStroke(1.dp, GraphiteBorder),
            modifier = Modifier.weight(1f),
          ) {
            TextField(
              value = address,
              onValueChange = {
                editingUrl = true
                address = it
              },
              singleLine = true,
              placeholder = { Text("Enter URL...", color = GraphiteTextMuted, fontSize = 12.sp) },
              keyboardOptions = KeyboardOptions(imeAction = ImeAction.Go),
              keyboardActions = KeyboardActions(
                onGo = {
                  val target = address.trim()
                  if (target.isNotEmpty()) {
                    editingUrl = false
                    onNavigate(target)
                  }
                }
              ),
              colors = TextFieldDefaults.colors(
                focusedContainerColor = Color.Transparent,
                unfocusedContainerColor = Color.Transparent,
                focusedIndicatorColor = Color.Transparent,
                unfocusedIndicatorColor = Color.Transparent,
                focusedTextColor = GraphiteTextPrimary,
                unfocusedTextColor = GraphiteTextPrimary,
                cursorColor = EmeraldPrimary,
              ),
            )
          }
        }

        Row(
          modifier = Modifier.fillMaxWidth().padding(horizontal = 6.dp),
          horizontalArrangement = Arrangement.SpaceBetween,
          verticalAlignment = Alignment.CenterVertically,
        ) {
          Text(
            text = previewMeta?.title?.ifBlank { "Background browser ready" } ?: "Background browser ready",
            color = GraphiteTextSecondary,
            fontSize = 11.sp,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
          )
          Surface(
            shape = RoundedCornerShape(6.dp),
            color = if (streamConnected) EmeraldSurface else GraphiteSurfaceElevated,
            border = BorderStroke(1.dp, if (streamConnected) EmeraldPrimary.copy(alpha = 0.4f) else GraphiteBorder),
          ) {
            Text(
              text = if (mode.nativeSignInActive) "GOOGLE AUTH" else if (streamConnected) "LIVE" else mode.engine.uppercase(),
              color = if (streamConnected) EmeraldText else GraphiteTextSecondary,
              fontSize = 10.sp,
              fontWeight = FontWeight.SemiBold,
              modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
            )
          }
        }
      }
    }

    // Tab strip
    val tabs = previewMeta?.tabs.orEmpty()
    if (tabs.isNotEmpty()) {
      Row(
        modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        tabs.forEach { tab ->
          Surface(
            onClick = { onSwitchTab(tab.index) },
            shape = RoundedCornerShape(7.dp),
            color = if (tab.active) GraphiteSurfaceElevated else GraphiteSurface,
            border = BorderStroke(1.dp, if (tab.active) EmeraldPrimary.copy(alpha = 0.4f) else GraphiteBorder),
          ) {
            Row(
              modifier = Modifier.padding(horizontal = 8.dp, vertical = 5.dp),
              verticalAlignment = Alignment.CenterVertically,
              horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
              Text(
                text = shortTabLabel(tab.url, tab.index),
                color = if (tab.active) GraphiteTextPrimary else GraphiteTextSecondary,
                fontSize = 11.sp,
                maxLines = 1,
              )
              if (tabs.size > 1) {
                IconButton(onClick = { onCloseTab(tab.index) }, modifier = Modifier.size(16.dp)) {
                  Icon(Icons.Outlined.Close, "Close tab", tint = GraphiteTextMuted, modifier = Modifier.size(11.dp))
                }
              }
            }
          }
        }
        Surface(
          onClick = onNewTab,
          shape = RoundedCornerShape(7.dp),
          color = GraphiteSurface,
          border = BorderStroke(1.dp, GraphiteBorder),
        ) {
          Icon(
            Icons.Outlined.Add,
            contentDescription = "New tab",
            tint = GraphiteTextSecondary,
            modifier = Modifier.padding(5.dp).size(14.dp),
          )
        }
      }
    }

    // Live MJPEG Canvas with touch-click & touch-scroll
    Surface(
      shape = RoundedCornerShape(10.dp),
      color = Color(0xFF0C0D0F),
      border = BorderStroke(1.dp, GraphiteBorder),
      modifier = Modifier.fillMaxWidth().aspectRatio(16f / 10f),
    ) {
      Box(
        modifier = Modifier
          .fillMaxSize()
          .onSizeChanged { viewportSize = it }
          .pointerInput(videoFrame?.width, videoFrame?.height, viewportSize, mode.nativeSignInActive) {
            if (mode.nativeSignInActive) return@pointerInput
            detectTapGestures { offset ->
              val boxW = viewportSize.width.toFloat()
              val boxH = viewportSize.height.toFloat()
              val bmpW = (videoFrame?.width ?: 1280).toFloat()
              val bmpH = (videoFrame?.height ?: 800).toFloat()
              if (boxW <= 0f || boxH <= 0f || bmpW <= 0f || bmpH <= 0f) return@detectTapGestures
              val scale = min(boxW / bmpW, boxH / bmpH)
              val renderedW = bmpW * scale
              val renderedH = bmpH * scale
              val offsetX = (boxW - renderedW) / 2f
              val offsetY = (boxH - renderedH) / 2f
              val xNorm = ((offset.x - offsetX) / renderedW).toDouble()
              val yNorm = ((offset.y - offsetY) / renderedH).toDouble()
              if (xNorm in 0.0..1.0 && yNorm in 0.0..1.0) {
                onClickStream(xNorm, yNorm)
              }
            }
          }
          .pointerInput(mode.nativeSignInActive) {
            if (mode.nativeSignInActive) return@pointerInput
            detectVerticalDragGestures { _, dragAmount ->
              val now = System.currentTimeMillis()
              if (now - lastWheelTs >= 60L) {
                lastWheelTs = now
                onWheelStream(0.0, -dragAmount * 2.2)
              }
            }
          },
        contentAlignment = Alignment.Center,
      ) {
        when {
          mode.nativeSignInActive -> {
            Column(
              horizontalAlignment = Alignment.CenterHorizontally,
              modifier = Modifier.padding(16.dp),
            ) {
              Icon(Icons.Outlined.Security, null, tint = EmeraldPrimary, modifier = Modifier.size(28.dp))
              Spacer(modifier = Modifier.height(8.dp))
              Text("Native Chrome open on Mac for Google Sign-In", color = GraphiteTextPrimary, fontSize = 13.sp, fontWeight = FontWeight.Medium)
              Spacer(modifier = Modifier.height(4.dp))
              Text("Complete Google sign-in on your Mac window to resume live streaming.", color = GraphiteTextSecondary, fontSize = 11.sp)
            }
          }
          videoFrame != null -> {
            Image(
              bitmap = videoFrame,
              contentDescription = "Live Mac Chrome video stream",
              contentScale = ContentScale.Fit,
              modifier = Modifier.fillMaxSize(),
            )
          }
          else -> {
            Column(horizontalAlignment = Alignment.CenterHorizontally, modifier = Modifier.padding(16.dp)) {
              Icon(Icons.Outlined.Public, null, tint = GraphiteTextMuted, modifier = Modifier.size(26.dp))
              Spacer(modifier = Modifier.height(6.dp))
              Text("Connecting live Mac video stream...", color = GraphiteTextSecondary, fontSize = 12.sp)
            }
          }
        }
      }
    }

    Text(
      text = if (streamConnected) "Tap anywhere on the preview to click; swipe vertically to scroll." else "Video stream starts automatically when Mac Chrome loads a page.",
      color = GraphiteTextMuted,
      fontSize = 11.sp,
      fontFamily = FontFamily.SansSerif,
    )

    Spacer(modifier = Modifier.weight(1f))

    if (mode.engine != "cdp" && !mode.nativeSignInActive) {
      Button(
        onClick = onToggleTakeover,
        enabled = !togglingTakeover,
        colors = ButtonDefaults.buttonColors(
          containerColor = if (mode.takeoverActive) AmberSurface else GraphiteSurface,
          contentColor = if (mode.takeoverActive) AmberAlert else GraphiteTextPrimary,
        ),
        border = BorderStroke(
          1.dp,
          if (mode.takeoverActive) AmberAlert.copy(alpha = 0.45f) else GraphiteBorder,
        ),
        shape = RoundedCornerShape(10.dp),
        modifier = Modifier.fillMaxWidth().height(44.dp),
      ) {
        Icon(Icons.Outlined.PanTool, contentDescription = null, modifier = Modifier.size(16.dp))
        Spacer(modifier = Modifier.size(8.dp))
        Text(
          text = when {
            togglingTakeover -> "Switching mode on Mac..."
            mode.takeoverActive -> "Hand Back to Agent"
            else -> "Show Browser Window on Mac"
          },
          fontSize = 13.sp,
          fontWeight = FontWeight.Medium,
        )
      }
    }
  }
}
