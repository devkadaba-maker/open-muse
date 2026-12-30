package com.openmuse.android.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.Chat
import androidx.compose.material.icons.automirrored.outlined.Logout
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.DeleteOutline
import androidx.compose.material.icons.outlined.History
import androidx.compose.material.icons.outlined.Public
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.openmuse.android.model.DEFAULT_SPEED_PRESETS
import com.openmuse.android.ui.theme.AmberAlert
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

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun MainScreen(
  state: OpenMuseUiState,
  onSelectTab: (Int) -> Unit,
  onNewChat: () -> Unit,
  onSelectSession: (String) -> Unit,
  onDeleteSession: (String) -> Unit,
  onSendPrompt: (String) -> Unit,
  onAbort: () -> Unit,
  onChangeModel: (String) -> Unit,
  onNavigateBrowser: (String) -> Unit,
  onBrowserBack: () -> Unit,
  onBrowserForward: () -> Unit,
  onBrowserReload: () -> Unit,
  onClickStream: (Double, Double) -> Unit,
  onWheelStream: (Double, Double) -> Unit,
  onSwitchBrowserTab: (Int) -> Unit,
  onCloseBrowserTab: (Int) -> Unit,
  onNewBrowserTab: () -> Unit,
  onToggleTakeover: () -> Unit,
  onDisconnect: () -> Unit,
) {
  var showSessionsSheet by remember { mutableStateOf(false) }
  var showSpeedMenu by remember { mutableStateOf(false) }

  val speedLabel = DEFAULT_SPEED_PRESETS.find { it.id == state.selectedModel }?.label ?: "Fast"

  Scaffold(
    containerColor = GraphiteBg,
    modifier = Modifier.fillMaxSize().imePadding(),
    topBar = {
      Surface(color = GraphiteSurface, border = BorderStroke(1.dp, GraphiteBorder)) {
        Row(
          modifier = Modifier
            .fillMaxWidth()
            .padding(top = 34.dp, bottom = 8.dp, start = 8.dp, end = 8.dp),
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
          IconButton(onClick = { showSessionsSheet = true }) {
            Icon(Icons.Outlined.History, contentDescription = "Chats", tint = GraphiteTextSecondary)
          }

          Column(modifier = Modifier.weight(1f)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
              Box(
                modifier = Modifier
                  .size(7.dp)
                  .clip(CircleShape)
                  .background(if (state.sseConnected) EmeraldPrimary else AmberAlert),
              )
              Text(
                text = state.activeSession.title,
                color = GraphiteTextPrimary,
                fontSize = 14.sp,
                fontWeight = FontWeight.Medium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
              )
            }
            Text(
              text = "${state.agyLabel} · ${state.vaultLabel}",
              color = GraphiteTextMuted,
              fontSize = 10.sp,
              maxLines = 1,
              overflow = TextOverflow.Ellipsis,
            )
          }

          Box {
            Surface(
              shape = RoundedCornerShape(8.dp),
              color = GraphiteBg,
              border = BorderStroke(1.dp, GraphiteBorder),
              modifier = Modifier.clickable(enabled = state.sendingChatId == null) { showSpeedMenu = true },
            ) {
              Text(
                text = "Speed: $speedLabel",
                color = GraphiteTextPrimary,
                fontSize = 11.sp,
                fontWeight = FontWeight.Medium,
                modifier = Modifier.padding(horizontal = 9.dp, vertical = 6.dp),
              )
            }
            DropdownMenu(
              expanded = showSpeedMenu,
              onDismissRequest = { showSpeedMenu = false },
              containerColor = GraphiteSurfaceElevated,
            ) {
              DEFAULT_SPEED_PRESETS.forEach { preset ->
                DropdownMenuItem(
                  text = {
                    Text(
                      text = preset.label,
                      color = if (preset.id == state.selectedModel) EmeraldText else GraphiteTextPrimary,
                      fontWeight = if (preset.id == state.selectedModel) FontWeight.SemiBold else FontWeight.Normal,
                    )
                  },
                  onClick = {
                    showSpeedMenu = false
                    onChangeModel(preset.id)
                  },
                )
              }
            }
          }

          IconButton(onClick = onNewChat, enabled = state.sendingChatId == null) {
            Icon(Icons.Outlined.Add, contentDescription = "New chat", tint = GraphiteTextPrimary)
          }

          IconButton(onClick = onDisconnect) {
            Icon(Icons.AutoMirrored.Outlined.Logout, contentDescription = "Disconnect", tint = GraphiteTextSecondary)
          }
        }
      }
    },
    bottomBar = {
      NavigationBar(containerColor = GraphiteSurface, tonalElevation = 0.dp) {
        NavigationBarItem(
          selected = state.activeTab == 0,
          onClick = { onSelectTab(0) },
          icon = { Icon(Icons.AutoMirrored.Outlined.Chat, contentDescription = "Chat") },
          label = { Text("Chat") },
          colors = NavigationBarItemDefaults.colors(
            selectedIconColor = EmeraldText,
            selectedTextColor = EmeraldText,
            indicatorColor = EmeraldSurface,
            unselectedIconColor = GraphiteTextSecondary,
            unselectedTextColor = GraphiteTextSecondary,
          ),
        )
        NavigationBarItem(
          selected = state.activeTab == 1,
          onClick = { onSelectTab(1) },
          icon = { Icon(Icons.Outlined.Public, contentDescription = "Live Browser") },
          label = { Text("Live Browser") },
          colors = NavigationBarItemDefaults.colors(
            selectedIconColor = EmeraldText,
            selectedTextColor = EmeraldText,
            indicatorColor = EmeraldSurface,
            unselectedIconColor = GraphiteTextSecondary,
            unselectedTextColor = GraphiteTextSecondary,
          ),
        )
      }
    },
  ) { innerPadding ->
    Box(modifier = Modifier.fillMaxSize().padding(innerPadding)) {
      if (state.activeTab == 0) {
        ChatTab(
          messages = state.activeSession.messages,
          isSending = state.sendingChatId == state.activeSession.id,
          onSendPrompt = onSendPrompt,
          onAbort = onAbort,
        )
      } else {
        LiveBrowserTab(
          mode = state.browserMode,
          previewMeta = state.previewMeta,
          videoFrame = state.videoFrame,
          streamConnected = state.streamConnected,
          togglingTakeover = state.togglingTakeover,
          onNavigate = onNavigateBrowser,
          onBack = onBrowserBack,
          onForward = onBrowserForward,
          onReload = onBrowserReload,
          onClickStream = onClickStream,
          onWheelStream = onWheelStream,
          onSwitchTab = onSwitchBrowserTab,
          onCloseTab = onCloseBrowserTab,
          onNewTab = onNewBrowserTab,
          onToggleTakeover = onToggleTakeover,
        )
      }
    }
  }

  if (showSessionsSheet) {
    ModalBottomSheet(
      onDismissRequest = { showSessionsSheet = false },
      containerColor = GraphiteSurface,
    ) {
      Column(modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp)) {
        Row(
          modifier = Modifier.fillMaxWidth(),
          horizontalArrangement = Arrangement.SpaceBetween,
          verticalAlignment = Alignment.CenterVertically,
        ) {
          Text("Recent Chats", color = GraphiteTextPrimary, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
          Surface(
            onClick = {
              showSessionsSheet = false
              onNewChat()
            },
            shape = RoundedCornerShape(8.dp),
            color = EmeraldSurface,
            border = BorderStroke(1.dp, EmeraldPrimary.copy(alpha = 0.4f)),
          ) {
            Text("+ New Chat", color = EmeraldText, fontSize = 12.sp, modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp))
          }
        }
        Spacer(modifier = Modifier.height(10.dp))
        LazyColumn(verticalArrangement = Arrangement.spacedBy(6.dp)) {
          items(state.sessions, key = { it.id }) { sess ->
            val selected = sess.id == state.activeSession.id
            Surface(
              onClick = {
                showSessionsSheet = false
                onSelectSession(sess.id)
              },
              shape = RoundedCornerShape(8.dp),
              color = if (selected) GraphiteSurfaceElevated else GraphiteBg,
              border = BorderStroke(1.dp, if (selected) EmeraldPrimary.copy(alpha = 0.4f) else GraphiteBorder),
              modifier = Modifier.fillMaxWidth(),
            ) {
              Row(
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
              ) {
                Text(
                  text = sess.title,
                  color = GraphiteTextPrimary,
                  fontSize = 13.sp,
                  maxLines = 1,
                  overflow = TextOverflow.Ellipsis,
                  modifier = Modifier.weight(1f),
                )
                if (state.sessions.size > 1) {
                  IconButton(onClick = { onDeleteSession(sess.id) }, modifier = Modifier.size(28.dp)) {
                    Icon(Icons.Outlined.DeleteOutline, "Delete chat", tint = GraphiteTextMuted, modifier = Modifier.size(16.dp))
                  }
                }
              }
            }
          }
        }
        Spacer(modifier = Modifier.height(24.dp))
      }
    }
  }
}
