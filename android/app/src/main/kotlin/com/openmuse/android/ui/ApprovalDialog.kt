package com.openmuse.android.ui

import android.graphics.BitmapFactory
import android.util.Base64
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Shield
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.openmuse.android.model.ApprovalRequest
import com.openmuse.android.ui.theme.AmberAlert
import com.openmuse.android.ui.theme.AmberSurface
import com.openmuse.android.ui.theme.EmeraldPrimary
import com.openmuse.android.ui.theme.GraphiteBg
import com.openmuse.android.ui.theme.GraphiteBorder
import com.openmuse.android.ui.theme.GraphiteSurface
import com.openmuse.android.ui.theme.GraphiteTextPrimary
import com.openmuse.android.ui.theme.GraphiteTextSecondary
import com.openmuse.android.ui.theme.RedDanger
import com.openmuse.android.ui.theme.RedSurface

@Composable
fun ApprovalDialog(
  request: ApprovalRequest,
  submitting: Boolean,
  onApprove: (String) -> Unit,
  onDeny: (String) -> Unit,
) {
  val screenshotBitmap = remember(request.requestId, request.screenshot) {
    if (request.screenshot.isBlank()) null
    else runCatching {
      val bytes = Base64.decode(request.screenshot, Base64.DEFAULT)
      BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap()
    }.getOrNull()
  }

  Dialog(
    onDismissRequest = { if (!submitting) onDeny(request.requestId) },
    properties = DialogProperties(usePlatformDefaultWidth = false),
  ) {
    Surface(
      shape = RoundedCornerShape(14.dp),
      color = GraphiteSurface,
      border = BorderStroke(1.dp, GraphiteBorder),
      modifier = Modifier
        .fillMaxWidth()
        .padding(horizontal = 16.dp),
    ) {
      Column(
        modifier = Modifier
          .verticalScroll(rememberScrollState())
          .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
      ) {
        Row(
          modifier = Modifier.fillMaxWidth(),
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
          Surface(
            shape = RoundedCornerShape(8.dp),
            color = AmberSurface,
            border = BorderStroke(1.dp, AmberAlert.copy(alpha = 0.4f)),
          ) {
            Icon(
              Icons.Outlined.Shield,
              contentDescription = null,
              tint = AmberAlert,
              modifier = Modifier.padding(8.dp).size(20.dp),
            )
          }
          Column(modifier = Modifier.weight(1f)) {
            Text("Approve High-Risk Action?", color = GraphiteTextPrimary, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
            Text("Paused until you approve or deny.", color = GraphiteTextSecondary, fontSize = 11.sp)
          }
        }

        if (request.matchedKeyword.isNotBlank()) {
          Surface(
            shape = RoundedCornerShape(6.dp),
            color = AmberSurface,
            border = BorderStroke(1.dp, AmberAlert.copy(alpha = 0.4f)),
          ) {
            Text(
              text = "trigger: ${request.matchedKeyword}",
              color = AmberAlert,
              fontSize = 11.sp,
              fontFamily = FontFamily.Monospace,
              modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
            )
          }
        }

        Surface(
          shape = RoundedCornerShape(8.dp),
          color = GraphiteBg,
          border = BorderStroke(1.dp, GraphiteBorder),
          modifier = Modifier.fillMaxWidth(),
        ) {
          Column(modifier = Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(
              text = "Target: ${request.target.ifBlank { request.selector }}",
              color = GraphiteTextPrimary,
              fontSize = 12.sp,
              fontWeight = FontWeight.Medium,
            )
            if (request.url.isNotBlank()) {
              Text(
                text = request.url,
                color = GraphiteTextSecondary,
                fontSize = 11.sp,
                fontFamily = FontFamily.Monospace,
              )
            }
          }
        }

        if (screenshotBitmap != null) {
          Surface(
            shape = RoundedCornerShape(8.dp),
            color = Color(0xFF0C0D0F),
            border = BorderStroke(1.dp, GraphiteBorder),
            modifier = Modifier.fillMaxWidth().aspectRatio(16f / 10f),
          ) {
            Image(
              bitmap = screenshotBitmap,
              contentDescription = "Page screenshot awaiting approval",
              contentScale = ContentScale.Fit,
            )
          }
        }

        Row(
          modifier = Modifier.fillMaxWidth(),
          horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
          OutlinedButton(
            onClick = { onDeny(request.requestId) },
            enabled = !submitting,
            colors = ButtonDefaults.outlinedButtonColors(
              containerColor = RedSurface,
              contentColor = RedDanger,
            ),
            border = BorderStroke(1.dp, RedDanger.copy(alpha = 0.45f)),
            modifier = Modifier.weight(1f),
          ) {
            Icon(Icons.Outlined.Close, contentDescription = null, modifier = Modifier.size(16.dp))
            Spacer(modifier = Modifier.size(6.dp))
            Text("Deny")
          }
          Button(
            onClick = { onApprove(request.requestId) },
            enabled = !submitting,
            colors = ButtonDefaults.buttonColors(
              containerColor = EmeraldPrimary,
              contentColor = GraphiteBg,
            ),
            modifier = Modifier.weight(1f),
          ) {
            Icon(Icons.Outlined.Check, contentDescription = null, modifier = Modifier.size(16.dp))
            Spacer(modifier = Modifier.size(6.dp))
            Text("Approve", fontWeight = FontWeight.SemiBold)
          }
        }
      }
    }
  }
}
