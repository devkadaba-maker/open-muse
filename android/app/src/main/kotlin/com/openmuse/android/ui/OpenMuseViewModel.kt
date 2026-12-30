package com.openmuse.android.ui

import android.app.Application
import android.graphics.BitmapFactory
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.openmuse.android.data.ConnectionPrefs
import com.openmuse.android.model.ApprovalRequest
import com.openmuse.android.model.BrowserModeState
import com.openmuse.android.model.BrowserPreviewMeta
import com.openmuse.android.model.ChatMessage
import com.openmuse.android.model.ChatSession
import com.openmuse.android.model.DEFAULT_SPEED_PRESETS
import com.openmuse.android.model.PairingConfig
import com.openmuse.android.model.ToolActivity
import com.openmuse.android.model.createEmptySession
import com.openmuse.android.model.deriveChatTitle
import com.openmuse.android.model.normalizeServerUrl
import com.openmuse.android.model.parsePairingUri
import com.openmuse.android.model.toApprovalRequest
import com.openmuse.android.model.toBrowserMode
import com.openmuse.android.model.toPreviewMeta
import com.openmuse.android.network.OpenMuseApiClient
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.time.Instant
import java.util.UUID

data class OpenMuseUiState(
  val pairing: PairingConfig? = null,
  val connecting: Boolean = false,
  val connectionError: String = "",
  val sseConnected: Boolean = false,
  val activeTab: Int = 0, // 0 = Chat, 1 = Live Browser
  val sessions: List<ChatSession> = listOf(createEmptySession()),
  val activeChatId: String = "",
  val sendingChatId: String? = null,
  val selectedModel: String = DEFAULT_SPEED_PRESETS.first().id,
  val agyReady: Boolean = false,
  val agyLabel: String = "Checking...",
  val vaultConnected: Boolean = false,
  val vaultLabel: String = "Checking...",
  val browserMode: BrowserModeState = BrowserModeState(),
  val previewMeta: BrowserPreviewMeta? = null,
  val videoFrame: ImageBitmap? = null,
  val streamConnected: Boolean = false,
  val pendingApproval: ApprovalRequest? = null,
  val approvalSubmitting: Boolean = false,
  val togglingTakeover: Boolean = false,
) {
  val activeSession: ChatSession
    get() = sessions.find { it.id == activeChatId } ?: sessions.first()
}

class OpenMuseViewModel(application: Application) : AndroidViewModel(application) {
  private val prefs = ConnectionPrefs(application)
  private val api = OpenMuseApiClient()

  private val _uiState = MutableStateFlow(OpenMuseUiState())
  val uiState: StateFlow<OpenMuseUiState> = _uiState.asStateFlow()

  private var eventsJob: Job? = null
  private var videoJob: Job? = null

  init {
    val initialSession = _uiState.value.sessions.first()
    _uiState.update { it.copy(activeChatId = initialSession.id) }
    val saved = prefs.load()
    if (saved != null) {
      connect(saved.serverUrl, saved.token)
    }
  }

  fun handleDeepLink(rawUri: String) {
    val parsed = parsePairingUri(rawUri) ?: return
    connect(parsed.serverUrl, parsed.token)
  }

  fun connect(serverUrl: String, token: String) {
    val cleanUrl = normalizeServerUrl(serverUrl)
    val cleanToken = token.trim()
    if (cleanUrl.isEmpty() || cleanToken.isEmpty()) {
      _uiState.update { it.copy(connectionError = "Enter both Server URL and Token.") }
      return
    }
    val config = PairingConfig(cleanUrl, cleanToken)
    _uiState.update { it.copy(connecting = true, connectionError = "") }

    viewModelScope.launch {
      val pingRes = api.ping(cleanUrl)
      if (!pingRes.ok) {
        _uiState.update {
          it.copy(
            connecting = false,
            connectionError = pingRes.error.ifEmpty { "Could not reach Open Muse on $cleanUrl" },
          )
        }
        return@launch
      }

      val statusRes = api.getStatus(config)
      val status = statusRes.data
      if (!statusRes.ok || status == null) {
        _uiState.update {
          it.copy(
            connecting = false,
            connectionError = statusRes.error.ifEmpty { "Authentication failed (check pairing token)." },
          )
        }
        return@launch
      }

      prefs.save(config)
      val sessRes = api.listSessions(config)
      val loadedSessions = sessRes.data?.takeIf { it.isNotEmpty() } ?: listOf(createEmptySession())
      val firstChatId = loadedSessions.first().id

      _uiState.update {
        it.copy(
          pairing = config,
          connecting = false,
          connectionError = "",
          sessions = loadedSessions,
          activeChatId = firstChatId,
          selectedModel = status.model,
          agyReady = status.agyReady,
          agyLabel = status.agyLabel,
          vaultConnected = status.vaultConnected,
          vaultLabel = status.vaultLabel,
          browserMode = status.browserMode,
          previewMeta = status.previewMeta,
          pendingApproval = status.pendingApproval,
        )
      }
      startEventsLoop(config)
      syncVideoStreaming()
    }
  }

  fun disconnect() {
    eventsJob?.cancel()
    eventsJob = null
    videoJob?.cancel()
    videoJob = null
    prefs.clear()
    val empty = createEmptySession()
    _uiState.update {
      OpenMuseUiState(
        sessions = listOf(empty),
        activeChatId = empty.id,
      )
    }
  }

  fun setTab(tab: Int) {
    _uiState.update { it.copy(activeTab = tab) }
    syncVideoStreaming()
  }

  fun onAppForegroundChanged(inForeground: Boolean) {
    if (inForeground) {
      syncVideoStreaming()
    } else {
      videoJob?.cancel()
      videoJob = null
      _uiState.update { it.copy(streamConnected = false) }
    }
  }

  private fun startEventsLoop(config: PairingConfig) {
    eventsJob?.cancel()
    eventsJob = viewModelScope.launch(Dispatchers.IO) {
      while (isActive) {
        try {
          _uiState.update { it.copy(sseConnected = true) }
          api.subscribeEvents(config, isActive = { isActive }) { eventType, payload ->
            handleSseEvent(eventType, payload)
          }
        } catch (_: CancellationException) {
          break
        } catch (_: Exception) {
          _uiState.update { it.copy(sseConnected = false) }
        }
        if (isActive) delay(1500)
      }
    }
  }

  private fun handleSseEvent(eventType: String, payload: JSONObject) {
    when (eventType) {
      "chat_event" -> handleChatEvent(payload)
      "preview_meta" -> {
        val meta = payload.toPreviewMeta()
        _uiState.update { st ->
          st.copy(
            previewMeta = meta,
            browserMode = st.browserMode.copy(
              headless = meta.headless,
              engine = meta.engine.ifEmpty { st.browserMode.engine },
              lastUrl = meta.url.ifEmpty { st.browserMode.lastUrl },
            ),
          )
        }
      }
      "browser_mode" -> {
        val mode = payload.toBrowserMode()
        _uiState.update { it.copy(browserMode = mode, togglingTakeover = false) }
        syncVideoStreaming()
      }
      "approval_request" -> {
        val req = payload.toApprovalRequest()
        if (req.requestId.isNotEmpty()) {
          _uiState.update { it.copy(pendingApproval = req, approvalSubmitting = false) }
        }
      }
      "approval_resolved" -> {
        val resolvedId = payload.optString("requestId", "")
        _uiState.update { st ->
          if (st.pendingApproval?.requestId == resolvedId) {
            st.copy(pendingApproval = null, approvalSubmitting = false)
          } else {
            st
          }
        }
      }
      "sessions_updated" -> {
        val cfg = _uiState.value.pairing ?: return
        if (_uiState.value.sendingChatId == null) {
          viewModelScope.launch {
            val res = api.listSessions(cfg)
            val remote = res.data?.takeIf { it.isNotEmpty() } ?: return@launch
            _uiState.update { st ->
              if (st.sendingChatId != null) st else st.copy(sessions = remote)
            }
          }
        }
      }
    }
  }

  private fun handleChatEvent(evt: JSONObject) {
    val chatId = evt.optString("chatId", "")
    val kind = evt.optString("kind", "")
    if (chatId.isEmpty() || kind.isEmpty()) return

    var finishedSessions: List<ChatSession>? = null
    _uiState.update { st ->
      val idx = st.sessions.indexOfFirst { it.id == chatId }
      if (idx == -1) return@update st

      val target = st.sessions[idx]
      val msgs = target.messages.toMutableList()
      var nextGeminiId = target.geminiSessionId

      if (kind == "init") {
        val sid = evt.optString("sessionId", "")
        if (sid.isNotEmpty()) nextGeminiId = sid
      }

      val lastIdx = msgs.lastIndex
      val lastMsg = if (lastIdx >= 0 && msgs[lastIdx].role == "assistant") msgs[lastIdx] else null

      when (kind) {
        "text" -> if (lastMsg != null) {
          val chunk = evt.optString("content", "")
          val delta = evt.optBoolean("delta", true)
          msgs[lastIdx] = lastMsg.copy(
            content = if (delta) lastMsg.content + chunk else chunk,
          )
        }
        "tool_use" -> {
          val toolJson = evt.optJSONObject("tool")
          if (lastMsg != null && toolJson != null) {
            val tid = toolJson.optString("id", "tool-${UUID.randomUUID()}")
            val exists = lastMsg.tools.any { it.id == tid }
            if (!exists) {
              val nextTools = lastMsg.tools + ToolActivity(
                id = tid,
                toolName = toolJson.optString("toolName", "tool"),
                label = toolJson.optString("label", "Working..."),
                detail = toolJson.optString("detail", ""),
                status = toolJson.optString("status", "running"),
                isBlindVault = toolJson.optBoolean("isBlindVault", false),
              )
              msgs[lastIdx] = lastMsg.copy(tools = nextTools)
            }
          }
        }
        "tool_result" -> if (lastMsg != null) {
          val toolId = evt.optString("toolId", "")
          val toolStatus = evt.optString("toolStatus", "success")
          val detail = evt.optString("detail", "")
          val updatedTools = lastMsg.tools.map { t ->
            val match = if (toolId.isNotEmpty()) t.id == toolId else t.status == "running"
            if (match) t.copy(status = toolStatus, detail = detail.ifEmpty { t.detail }) else t
          }
          msgs[lastIdx] = lastMsg.copy(tools = updatedTools)
        }
        "error" -> if (lastMsg != null) {
          val msg = evt.optString("message", "Unknown error")
          val nextErr = if (lastMsg.error.isNotEmpty()) "${lastMsg.error}\n$msg" else msg
          msgs[lastIdx] = lastMsg.copy(error = nextErr)
        }
        "done" -> {
          val sid = evt.optString("sessionId", "")
          if (sid.isNotEmpty()) nextGeminiId = sid
          if (lastMsg != null) {
            val exitCode = if (evt.isNull("exitCode")) 0 else evt.optInt("exitCode", 0)
            val fallbackStatus = if (exitCode == 0) "success" else "error"
            val finalTools = lastMsg.tools.map { t ->
              if (t.status == "running") t.copy(status = fallbackStatus) else t
            }
            msgs[lastIdx] = lastMsg.copy(streaming = false, tools = finalTools)
          }
        }
      }

      val updatedSession = target.copy(
        geminiSessionId = nextGeminiId,
        messages = msgs,
        updatedAt = Instant.now().toString(),
      )
      val nextSessions = st.sessions.toMutableList().apply { set(idx, updatedSession) }
      if (kind == "done") {
        finishedSessions = nextSessions
      }
      st.copy(
        sessions = nextSessions,
        sendingChatId = if (kind == "done" && st.sendingChatId == chatId) null else st.sendingChatId,
      )
    }

    val cfg = _uiState.value.pairing
    val toPersist = finishedSessions
    if (cfg != null && toPersist != null) {
      viewModelScope.launch {
        api.saveSessions(cfg, toPersist)
      }
    }
  }

  private fun syncVideoStreaming() {
    val st = _uiState.value
    val cfg = st.pairing
    if (cfg == null || st.activeTab != 1 || st.browserMode.nativeSignInActive) {
      videoJob?.cancel()
      videoJob = null
      _uiState.update { it.copy(streamConnected = false) }
      return
    }
    if (videoJob?.isActive == true) return

    videoJob = viewModelScope.launch(Dispatchers.IO) {
      while (isActive) {
        try {
          api.streamVideo(cfg, isActive = { isActive }) { jpegBytes ->
            val bmp = BitmapFactory.decodeByteArray(jpegBytes, 0, jpegBytes.size)
            if (bmp != null) {
              _uiState.update { cur ->
                cur.copy(videoFrame = bmp.asImageBitmap(), streamConnected = true)
              }
            }
          }
        } catch (_: CancellationException) {
          break
        } catch (_: Exception) {
          _uiState.update { it.copy(streamConnected = false) }
        }
        if (isActive) delay(700)
      }
    }
  }

  fun newChat() {
    if (_uiState.value.sendingChatId != null) return
    val fresh = createEmptySession()
    _uiState.update { st ->
      val next = listOf(fresh) + st.sessions
      st.copy(sessions = next, activeChatId = fresh.id, activeTab = 0)
    }
    val cfg = _uiState.value.pairing ?: return
    viewModelScope.launch {
      api.saveSessions(cfg, _uiState.value.sessions)
    }
  }

  fun selectSession(chatId: String) {
    if (_uiState.value.sendingChatId != null) return
    _uiState.update { it.copy(activeChatId = chatId, activeTab = 0) }
  }

  fun deleteSession(chatId: String) {
    if (_uiState.value.sendingChatId == chatId) return
    _uiState.update { st ->
      val remaining = st.sessions.filterNot { it.id == chatId }
      val next = remaining.ifEmpty { listOf(createEmptySession()) }
      val nextActive = if (st.activeChatId == chatId) next.first().id else st.activeChatId
      st.copy(sessions = next, activeChatId = nextActive)
    }
    val cfg = _uiState.value.pairing ?: return
    viewModelScope.launch {
      api.deleteSession(cfg, chatId)
      api.saveSessions(cfg, _uiState.value.sessions)
    }
  }

  fun sendPrompt(rawPrompt: String) {
    val cfg = _uiState.value.pairing ?: return
    val prompt = rawPrompt.trim()
    if (prompt.isEmpty() || _uiState.value.sendingChatId != null) return

    val active = _uiState.value.activeSession
    val chatId = active.id
    val history = active.messages.map { ChatMessage(id = it.id, role = it.role, content = it.content) }
    val userMsg = ChatMessage(id = UUID.randomUUID().toString(), role = "user", content = prompt)
    val assistantMsg = ChatMessage(
      id = UUID.randomUUID().toString(),
      role = "assistant",
      content = "",
      tools = emptyList(),
      streaming = true,
    )
    val nextTitle = if (active.messages.isEmpty()) deriveChatTitle(prompt) else active.title
    val updatedSession = active.copy(
      title = nextTitle,
      messages = active.messages + userMsg + assistantMsg,
      updatedAt = Instant.now().toString(),
    )

    lateinit var savedSessions: List<ChatSession>
    _uiState.update { st ->
      val nextSessions = st.sessions.map { if (it.id == chatId) updatedSession else it }
      savedSessions = nextSessions
      st.copy(sessions = nextSessions, sendingChatId = chatId)
    }

    viewModelScope.launch {
      api.saveSessions(cfg, savedSessions)
      val res = api.sendMessage(
        config = cfg,
        chatId = chatId,
        prompt = prompt,
        geminiSessionId = active.geminiSessionId,
        history = history,
      )
      if (!res.ok) {
        _uiState.update { st ->
          val fixedSessions = st.sessions.map { sess ->
            if (sess.id != chatId) sess
            else sess.copy(
              messages = sess.messages.mapIndexed { idx, m ->
                if (idx == sess.messages.lastIndex) {
                  m.copy(streaming = false, error = res.error.ifEmpty { "Failed to start run" })
                } else m
              }
            )
          }
          st.copy(sessions = fixedSessions, sendingChatId = null)
        }
      }
    }
  }

  fun abortActiveRun() {
    val cfg = _uiState.value.pairing ?: return
    val chatId = _uiState.value.sendingChatId ?: return
    viewModelScope.launch {
      api.abortMessage(cfg, chatId)
    }
  }

  fun changeModel(modelId: String) {
    val cfg = _uiState.value.pairing ?: return
    _uiState.update { it.copy(selectedModel = modelId) }
    viewModelScope.launch {
      api.setModel(cfg, modelId)
    }
  }

  fun respondApproval(requestId: String, approved: Boolean) {
    val cfg = _uiState.value.pairing ?: return
    _uiState.update { it.copy(approvalSubmitting = true) }
    viewModelScope.launch {
      val res = api.respondApproval(cfg, requestId, approved)
      _uiState.update { st ->
        st.copy(
          pendingApproval = if (res.ok) null else st.pendingApproval,
          approvalSubmitting = false,
        )
      }
    }
  }

  fun navigateBrowser(url: String) {
    val cfg = _uiState.value.pairing ?: return
    viewModelScope.launch { api.browserNavigate(cfg, url) }
  }

  fun browserBack() {
    val cfg = _uiState.value.pairing ?: return
    viewModelScope.launch { api.browserBack(cfg) }
  }

  fun browserForward() {
    val cfg = _uiState.value.pairing ?: return
    viewModelScope.launch { api.browserForward(cfg) }
  }

  fun browserReload() {
    val cfg = _uiState.value.pairing ?: return
    viewModelScope.launch { api.browserReload(cfg) }
  }

  fun browserClick(xNorm: Double, yNorm: Double) {
    val cfg = _uiState.value.pairing ?: return
    viewModelScope.launch { api.browserClick(cfg, xNorm, yNorm) }
  }

  fun browserWheel(deltaX: Double, deltaY: Double) {
    val cfg = _uiState.value.pairing ?: return
    viewModelScope.launch { api.browserWheel(cfg, deltaX, deltaY) }
  }

  fun browserTabs(action: String, index: Int = 0) {
    val cfg = _uiState.value.pairing ?: return
    viewModelScope.launch { api.browserTabs(cfg, action, index) }
  }

  fun toggleTakeover() {
    val cfg = _uiState.value.pairing ?: return
    val nextTakeover = !_uiState.value.browserMode.takeoverActive
    _uiState.update { it.copy(togglingTakeover = true) }
    viewModelScope.launch {
      val res = api.setTakeover(cfg, nextTakeover)
      if (!res.ok) {
        _uiState.update { it.copy(togglingTakeover = false) }
      }
    }
  }
}
