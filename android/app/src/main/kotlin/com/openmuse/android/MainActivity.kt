package com.openmuse.android

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import com.openmuse.android.ui.ApprovalDialog
import com.openmuse.android.ui.ConnectScreen
import com.openmuse.android.ui.MainScreen
import com.openmuse.android.ui.OpenMuseViewModel
import com.openmuse.android.ui.theme.OpenMuseTheme

class MainActivity : ComponentActivity() {
  private val viewModel: OpenMuseViewModel by viewModels()

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)

    val darkBg = android.graphics.Color.parseColor("#111214")
    enableEdgeToEdge(
      statusBarStyle = SystemBarStyle.dark(darkBg),
      navigationBarStyle = SystemBarStyle.dark(darkBg),
    )

    intent?.dataString?.let { uri ->
      viewModel.handleDeepLink(uri)
    }

    setContent {
      OpenMuseTheme {
        val state by viewModel.uiState.collectAsState()
        if (state.pairing == null) {
          ConnectScreen(
            connecting = state.connecting,
            error = state.connectionError,
            onConnect = viewModel::connect,
          )
        } else {
          MainScreen(
            state = state,
            onSelectTab = viewModel::setTab,
            onNewChat = viewModel::newChat,
            onSelectSession = viewModel::selectSession,
            onDeleteSession = viewModel::deleteSession,
            onSendPrompt = viewModel::sendPrompt,
            onAbort = viewModel::abortActiveRun,
            onChangeModel = viewModel::changeModel,
            onNavigateBrowser = viewModel::navigateBrowser,
            onBrowserBack = viewModel::browserBack,
            onBrowserForward = viewModel::browserForward,
            onBrowserReload = viewModel::browserReload,
            onClickStream = viewModel::browserClick,
            onWheelStream = viewModel::browserWheel,
            onSwitchBrowserTab = { idx -> viewModel.browserTabs("switch", idx) },
            onCloseBrowserTab = { idx -> viewModel.browserTabs("close", idx) },
            onNewBrowserTab = { viewModel.browserTabs("new", 0) },
            onToggleTakeover = viewModel::toggleTakeover,
            onDisconnect = viewModel::disconnect,
          )
        }

        state.pendingApproval?.let { req ->
          ApprovalDialog(
            request = req,
            submitting = state.approvalSubmitting,
            onApprove = { id -> viewModel.respondApproval(id, true) },
            onDeny = { id -> viewModel.respondApproval(id, false) },
          )
        }
      }
    }
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    intent.dataString?.let { uri ->
      viewModel.handleDeepLink(uri)
    }
  }

  override fun onStart() {
    super.onStart()
    viewModel.onAppForegroundChanged(true)
  }

  override fun onStop() {
    viewModel.onAppForegroundChanged(false)
    super.onStop()
  }
}
