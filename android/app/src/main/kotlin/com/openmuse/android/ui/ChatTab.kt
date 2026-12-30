package com.openmuse.android.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.Send
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.Key
import androidx.compose.material.icons.outlined.Public
import androidx.compose.material.icons.outlined.Security
import androidx.compose.material.icons.outlined.Stop
import androidx.compose.material.icons.outlined.Terminal
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.openmuse.android.model.ChatMessage
import com.openmuse.android.model.ToolActivity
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
import com.openmuse.android.ui.theme.RedDanger
import com.openmuse.android.ui.theme.RedSurface

private val STARTERS = listOf(
  "Inspect Hacker News" to "Go to news.ycombinator.com and summarize the top 5 stories.",
  "Sign in blindly" to "Open github.com, sign in using my Blind Vault credentials, and check notifications.",
  "Test checkout safety" to "Browse to example.com and read the visible links and controls.",
)

@Composable
fun ChatTab(
  messages: List<ChatMessage>,
  isSending: Boolean,
  onSendPrompt: (String) -> Unit,
  onAbort: () -> Unit,
) {
  var input by remember { mutableStateOf("") }
  val listState = rememberLazyListState()

  LaunchedEffect(messages.size, messages.lastOrNull()?.content?.length) {
    if (messages.isNotEmpty()) {
      listState.animateScrollToItem(messages.lastIndex)
    }
  }

  Column(modifier = Modifier.fillMaxSize().background(GraphiteBg)) {
    if (messages.isEmpty()) {
      Column(
        modifier = Modifier.weight(1f).fillMaxWidth().padding(horizontal = 20.dp),
        verticalArrangement = Arrangement.Center,
      ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
          Surface(
            shape = RoundedCornerShape(10.dp),
            color = EmeraldSurface,
            border = BorderStroke(1.dp, EmeraldPrimary.copy(alpha = 0.35f)),
          ) {
            Icon(
              imageVector = Icons.Outlined.Security,
              contentDescription = null,
              tint = EmeraldText,
              modifier = Modifier.padding(8.dp).size(20.dp),
            )
          }
          Text(
            text = "Open Muse",
            color = GraphiteTextPrimary,
            fontSize = 18.sp,
            fontWeight = FontWeight.SemiBold,
          )
        }
        Spacer(modifier = Modifier.height(6.dp))
        Text(
          text = "Runs silently on your Mac with zero API cost, live CDP streaming, and Blind Vault login.",
          color = GraphiteTextSecondary,
          fontSize = 13.sp,
        )
        Spacer(modifier = Modifier.height(16.dp))
        STARTERS.forEach { (title, prompt) ->
          Surface(
            onClick = { onSendPrompt(prompt) },
            shape = RoundedCornerShape(10.dp),
            color = GraphiteSurface,
            border = BorderStroke(1.dp, GraphiteBorder),
            modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp),
          ) {
            Column(modifier = Modifier.padding(12.dp)) {
              Text(title, color = GraphiteTextPrimary, fontSize = 13.sp, fontWeight = FontWeight.Medium)
              Spacer(modifier = Modifier.height(2.dp))
              Text(prompt, color = GraphiteTextSecondary, fontSize = 12.sp)
            }
          }
        }
      }
    } else {
      LazyColumn(
        state = listState,
        modifier = Modifier.weight(1f).fillMaxWidth(),
        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
      ) {
        items(messages, key = { it.id }) { msg ->
          if (msg.role == "user") {
            Box(modifier = Modifier.fillMaxWidth(), contentAlignment = Alignment.CenterEnd) {
              Surface(
                shape = RoundedCornerShape(16.dp),
                color = GraphiteSurfaceElevated,
                border = BorderStroke(1.dp, GraphiteBorder),
                modifier = Modifier.widthIn(max = 310.dp),
              ) {
                Text(
                  text = msg.content,
                  color = GraphiteTextPrimary,
                  fontSize = 14.sp,
                  modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                )
              }
            }
          } else {
            Column(
              modifier = Modifier.fillMaxWidth(),
              verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
              msg.tools.forEach { tool ->
                ToolPill(tool = tool)
              }
              if (msg.content.isNotEmpty()) {
                Text(
                  text = msg.content,
                  color = GraphiteTextPrimary,
                  fontSize = 14.sp,
                  lineHeight = 20.sp,
                )
              } else if (msg.streaming && msg.tools.isEmpty()) {
                Row(
                  verticalAlignment = Alignment.CenterVertically,
                  horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                  CircularProgressIndicator(
                    color = EmeraldPrimary,
                    strokeWidth = 2.dp,
                    modifier = Modifier.size(14.dp),
                  )
                  Text("Thinking...", color = GraphiteTextSecondary, fontSize = 13.sp)
                }
              }
              if (msg.error.isNotEmpty()) {
                Surface(
                  shape = RoundedCornerShape(8.dp),
                  color = RedSurface,
                  border = BorderStroke(1.dp, RedDanger.copy(alpha = 0.4f)),
                  modifier = Modifier.fillMaxWidth(),
                ) {
                  Text(
                    text = msg.error,
                    color = RedDanger,
                    fontSize = 12.sp,
                    modifier = Modifier.padding(10.dp),
                  )
                }
              }
            }
          }
        }
      }
    }

    // Bottom prompt composer
    Surface(
      color = GraphiteSurface,
      border = BorderStroke(1.dp, GraphiteBorder),
      shape = RoundedCornerShape(14.dp),
      modifier = Modifier
        .fillMaxWidth()
        .padding(horizontal = 12.dp, vertical = 10.dp),
    ) {
      Row(
        modifier = Modifier.fillMaxWidth().padding(start = 6.dp, end = 6.dp, top = 2.dp, bottom = 2.dp),
        verticalAlignment = Alignment.Bottom,
      ) {
        TextField(
          value = input,
          onValueChange = { input = it },
          placeholder = {
            Text(
              "Ask Open Muse to browse or sign in...",
              color = GraphiteTextMuted,
              fontSize = 13.sp,
            )
          },
          maxLines = 4,
          colors = TextFieldDefaults.colors(
            focusedContainerColor = Color.Transparent,
            unfocusedContainerColor = Color.Transparent,
            focusedIndicatorColor = Color.Transparent,
            unfocusedIndicatorColor = Color.Transparent,
            focusedTextColor = GraphiteTextPrimary,
            unfocusedTextColor = GraphiteTextPrimary,
            cursorColor = EmeraldPrimary,
          ),
          modifier = Modifier.weight(1f),
        )

        if (isSending) {
          IconButton(onClick = onAbort) {
            Icon(Icons.Outlined.Stop, contentDescription = "Stop", tint = RedDanger)
          }
        } else {
          val canSend = input.trim().isNotEmpty()
          IconButton(
            enabled = canSend,
            onClick = {
              val prompt = input.trim()
              if (prompt.isNotEmpty()) {
                input = ""
                onSendPrompt(prompt)
              }
            },
          ) {
            Icon(
              imageVector = Icons.AutoMirrored.Outlined.Send,
              contentDescription = "Send prompt",
              tint = if (canSend) EmeraldPrimary else GraphiteTextMuted,
            )
          }
        }
      }
    }
  }
}

@Composable
private fun ToolPill(tool: ToolActivity) {
  var expanded by remember { mutableStateOf(false) }
  val isVault = tool.isBlindVault || tool.toolName == "blind_login" || tool.toolName == "blind_fill_2fa"
  val borderColor = if (isVault) EmeraldPrimary.copy(alpha = 0.35f) else GraphiteBorder
  val bgColor = if (isVault) EmeraldSurface.copy(alpha = 0.55f) else GraphiteSurface

  Surface(
    shape = RoundedCornerShape(8.dp),
    color = bgColor,
    border = BorderStroke(1.dp, borderColor),
    modifier = Modifier
      .fillMaxWidth()
      .clickable(enabled = tool.detail.isNotEmpty()) { expanded = !expanded },
  ) {
    Column(modifier = Modifier.padding(horizontal = 10.dp, vertical = 7.dp)) {
      Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        modifier = Modifier.fillMaxWidth(),
      ) {
        Icon(
          imageVector = when {
            isVault -> Icons.Outlined.Key
            tool.toolName.contains("navigate") -> Icons.Outlined.Public
            else -> Icons.Outlined.Terminal
          },
          contentDescription = null,
          tint = if (isVault) EmeraldText else GraphiteTextSecondary,
          modifier = Modifier.size(15.dp),
        )
        Text(
          text = tool.label,
          color = GraphiteTextPrimary,
          fontSize = 12.sp,
          fontWeight = FontWeight.Medium,
          modifier = Modifier.weight(1f),
        )
        when (tool.status) {
          "running" -> CircularProgressIndicator(
            color = GraphiteTextSecondary,
            strokeWidth = 1.8.dp,
            modifier = Modifier.size(13.dp),
          )
          "success" -> Icon(
            Icons.Outlined.CheckCircle,
            contentDescription = null,
            tint = EmeraldPrimary,
            modifier = Modifier.size(14.dp),
          )
          else -> Icon(
            Icons.Outlined.ErrorOutline,
            contentDescription = null,
            tint = RedDanger,
            modifier = Modifier.size(14.dp),
          )
        }
        if (tool.detail.isNotEmpty()) {
          Icon(
            imageVector = if (expanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
            contentDescription = null,
            tint = GraphiteTextMuted,
            modifier = Modifier.size(15.dp),
          )
        }
      }
      if (expanded && tool.detail.isNotEmpty()) {
        Spacer(modifier = Modifier.height(5.dp))
        Text(tool.detail, color = GraphiteTextSecondary, fontSize = 11.sp)
      }
    }
  }
}
