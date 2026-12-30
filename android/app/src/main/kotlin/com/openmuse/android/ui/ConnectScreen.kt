package com.openmuse.android.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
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
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Link
import androidx.compose.material.icons.outlined.Security
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.openmuse.android.model.parsePairingUri
import com.openmuse.android.ui.theme.EmeraldPrimary
import com.openmuse.android.ui.theme.EmeraldSurface
import com.openmuse.android.ui.theme.EmeraldText
import com.openmuse.android.ui.theme.GraphiteBg
import com.openmuse.android.ui.theme.GraphiteBorder
import com.openmuse.android.ui.theme.GraphiteSurface
import com.openmuse.android.ui.theme.GraphiteTextMuted
import com.openmuse.android.ui.theme.GraphiteTextPrimary
import com.openmuse.android.ui.theme.GraphiteTextSecondary
import com.openmuse.android.ui.theme.RedDanger
import com.openmuse.android.ui.theme.RedSurface

@Composable
fun ConnectScreen(
  connecting: Boolean,
  error: String,
  onConnect: (serverUrl: String, token: String) -> Unit,
) {
  var serverUrl by remember { mutableStateOf("") }
  var token by remember { mutableStateOf("") }
  var pasteNotice by remember { mutableStateOf("") }
  val clipboard = LocalClipboardManager.current

  Box(
    modifier = Modifier
      .fillMaxSize()
      .background(GraphiteBg)
      .imePadding()
      .padding(horizontal = 20.dp),
    contentAlignment = Alignment.Center,
  ) {
    Column(
      modifier = Modifier
        .fillMaxWidth()
        .verticalScroll(rememberScrollState()),
      horizontalAlignment = Alignment.CenterHorizontally,
    ) {
      Surface(
        shape = RoundedCornerShape(14.dp),
        color = EmeraldSurface,
        border = BorderStroke(1.dp, EmeraldPrimary.copy(alpha = 0.35f)),
      ) {
        Icon(
          imageVector = Icons.Outlined.Security,
          contentDescription = null,
          tint = EmeraldText,
          modifier = Modifier.padding(14.dp).size(28.dp),
        )
      }

      Spacer(modifier = Modifier.height(16.dp))
      Text(
        text = "Open Muse for Android",
        color = GraphiteTextPrimary,
        fontSize = 22.sp,
        fontWeight = FontWeight.SemiBold,
      )
      Spacer(modifier = Modifier.height(6.dp))
      Text(
        text = "Pair with Open Muse running on your Mac over Wi-Fi, Tailscale, or Android Emulator.",
        color = GraphiteTextSecondary,
        fontSize = 13.sp,
      )

      Spacer(modifier = Modifier.height(22.dp))

      Surface(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(14.dp),
        color = GraphiteSurface,
        border = BorderStroke(1.dp, GraphiteBorder),
      ) {
        Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
          Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
          ) {
            Text(
              text = "Mac Companion Connection",
              color = GraphiteTextPrimary,
              fontSize = 14.sp,
              fontWeight = FontWeight.Medium,
            )
            TextButton(
              onClick = {
                val clip = clipboard.getText()?.text.orEmpty().trim()
                val parsed = parsePairingUri(clip)
                if (parsed != null) {
                  serverUrl = parsed.serverUrl
                  token = parsed.token
                  pasteNotice = "Pairing link loaded from clipboard."
                } else {
                  pasteNotice = "Clipboard does not contain an openmuse://pair link."
                }
              },
            ) {
              Icon(
                imageVector = Icons.Outlined.Link,
                contentDescription = null,
                modifier = Modifier.size(16.dp),
                tint = EmeraldText,
              )
              Spacer(modifier = Modifier.size(4.dp))
              Text("Paste Link", color = EmeraldText, fontSize = 12.sp)
            }
          }

          if (pasteNotice.isNotEmpty()) {
            Text(pasteNotice, color = GraphiteTextSecondary, fontSize = 11.sp)
          }

          val fieldColors = OutlinedTextFieldDefaults.colors(
            focusedBorderColor = EmeraldPrimary,
            unfocusedBorderColor = GraphiteBorder,
            focusedTextColor = GraphiteTextPrimary,
            unfocusedTextColor = GraphiteTextPrimary,
            cursorColor = EmeraldPrimary,
          )

          OutlinedTextField(
            value = serverUrl,
            onValueChange = { serverUrl = it },
            singleLine = true,
            label = { Text("Mac Server URL") },
            placeholder = { Text("http://192.168.1.20:47822") },
            colors = fieldColors,
            modifier = Modifier.fillMaxWidth(),
          )

          OutlinedTextField(
            value = token,
            onValueChange = { token = it },
            singleLine = true,
            visualTransformation = PasswordVisualTransformation(),
            label = { Text("Pairing Token (from Mac Settings)") },
            placeholder = { Text("Paste token from Open Muse Settings") },
            colors = fieldColors,
            modifier = Modifier.fillMaxWidth(),
          )

          Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
          ) {
            OutlinedButton(
              onClick = { serverUrl = "http://10.0.2.2:47822" },
              border = BorderStroke(1.dp, GraphiteBorder),
              modifier = Modifier.weight(1f),
            ) {
              Text("Emulator (10.0.2.2)", color = GraphiteTextSecondary, fontSize = 11.sp)
            }
          }

          if (error.isNotEmpty()) {
            Surface(
              shape = RoundedCornerShape(8.dp),
              color = RedSurface,
              border = BorderStroke(1.dp, RedDanger.copy(alpha = 0.4f)),
              modifier = Modifier.fillMaxWidth(),
            ) {
              Text(
                text = error,
                color = RedDanger,
                fontSize = 12.sp,
                modifier = Modifier.padding(10.dp),
              )
            }
          }

          Button(
            onClick = { onConnect(serverUrl, token) },
            enabled = !connecting && serverUrl.isNotBlank() && token.isNotBlank(),
            colors = ButtonDefaults.buttonColors(
              containerColor = EmeraldPrimary,
              contentColor = GraphiteBg,
            ),
            modifier = Modifier.fillMaxWidth().height(46.dp),
            shape = RoundedCornerShape(10.dp),
          ) {
            if (connecting) {
              CircularProgressIndicator(
                color = GraphiteBg,
                strokeWidth = 2.dp,
                modifier = Modifier.size(18.dp),
              )
            } else {
              Text("Connect to Mac", fontWeight = FontWeight.SemiBold)
            }
          }

          Text(
            text = "On your Mac: Open Muse → Settings (⌘,) → Android Companion → Copy Pairing Link or Token.",
            color = GraphiteTextMuted,
            fontSize = 11.sp,
            fontFamily = FontFamily.SansSerif,
          )
        }
      }
    }
  }
}
