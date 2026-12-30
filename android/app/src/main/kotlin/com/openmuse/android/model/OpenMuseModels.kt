package com.openmuse.android.model

import org.json.JSONArray
import org.json.JSONObject
import java.net.URI
import java.net.URLDecoder
import java.nio.charset.StandardCharsets
import java.time.Instant
import java.util.UUID

data class PairingConfig(
  val serverUrl: String,
  val token: String,
)

data class SpeedPreset(
  val id: String,
  val label: String,
)

val DEFAULT_SPEED_PRESETS = listOf(
  SpeedPreset("gemini-4-hydrogen-low", "Fast"),
  SpeedPreset("gemini-4-hydrogen-medium", "Balanced"),
  SpeedPreset("gemini-4-neon-medium", "Deep"),
  SpeedPreset("gemini-4-neon-high", "Max"),
)

data class ToolActivity(
  val id: String,
  val toolName: String,
  val label: String,
  val detail: String = "",
  val status: String = "running",
  val isBlindVault: Boolean = false,
)

data class ChatMessage(
  val id: String,
  val role: String,
  val content: String,
  val tools: List<ToolActivity> = emptyList(),
  val error: String = "",
  val createdAt: String = Instant.now().toString(),
  val streaming: Boolean = false,
)

data class ChatSession(
  val id: String,
  val title: String,
  val geminiSessionId: String? = null,
  val messages: List<ChatMessage> = emptyList(),
  val updatedAt: String = Instant.now().toString(),
) {
  fun toJson(): JSONObject {
    val msgArr = JSONArray()
    for (msg in messages) {
      val toolArr = JSONArray()
      for (t in msg.tools) {
        toolArr.put(
          JSONObject().apply {
            put("id", t.id)
            put("toolName", t.toolName)
            put("label", t.label)
            if (t.detail.isNotEmpty()) put("detail", t.detail)
            put("status", t.status)
            put("isBlindVault", t.isBlindVault)
          }
        )
      }
      msgArr.put(
        JSONObject().apply {
          put("id", msg.id)
          put("role", msg.role)
          put("content", msg.content)
          if (msg.tools.isNotEmpty()) put("tools", toolArr)
          if (msg.error.isNotEmpty()) put("error", msg.error)
          put("createdAt", msg.createdAt)
          put("streaming", false)
        }
      )
    }
    return JSONObject().apply {
      put("id", id)
      put("title", title)
      if (geminiSessionId != null) put("geminiSessionId", geminiSessionId) else put("geminiSessionId", JSONObject.NULL)
      put("messages", msgArr)
      put("updatedAt", updatedAt)
    }
  }
}

data class BrowserTabInfo(
  val index: Int,
  val url: String,
  val active: Boolean,
)

data class BrowserModeState(
  val headless: Boolean = true,
  val takeoverActive: Boolean = false,
  val lastUrl: String = "",
  val engine: String = "chrome",
  val nativeSignInActive: Boolean = false,
)

data class BrowserPreviewMeta(
  val url: String = "",
  val title: String = "",
  val headless: Boolean = true,
  val engine: String = "chrome",
  val streamActive: Boolean = false,
  val tabs: List<BrowserTabInfo> = emptyList(),
  val timestamp: String = "",
)

data class ApprovalRequest(
  val requestId: String,
  val action: String,
  val target: String,
  val selector: String,
  val matchedKeyword: String,
  val url: String,
  val title: String,
  val screenshot: String,
  val createdAt: String = "",
)

data class SystemStatus(
  val agyReady: Boolean = false,
  val agyLabel: String = "Checking...",
  val vaultConnected: Boolean = false,
  val vaultLabel: String = "Checking...",
  val model: String = "gemini-4-hydrogen-low",
  val browserMode: BrowserModeState = BrowserModeState(),
  val previewMeta: BrowserPreviewMeta? = null,
  val pendingApproval: ApprovalRequest? = null,
)

fun normalizeServerUrl(raw: String): String {
  val trimmed = raw.trim().trimEnd('/')
  if (trimmed.isEmpty()) return ""
  return if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    trimmed
  } else {
    "http://$trimmed"
  }
}

/** Parses `openmuse://pair?url=...&token=...` into a clean [PairingConfig], or null if invalid. */
fun parsePairingUri(raw: String): PairingConfig? {
  val trimmed = raw.trim()
  if (!trimmed.startsWith("openmuse://")) return null
  return try {
    val uri = URI(trimmed)
    if (uri.scheme != "openmuse" || uri.host != "pair") return null
    val rawQuery = uri.rawQuery ?: return null
    val params = mutableMapOf<String, String>()
    for (part in rawQuery.split("&")) {
      val idx = part.indexOf('=')
      if (idx <= 0) continue
      val k = URLDecoder.decode(part.substring(0, idx), StandardCharsets.UTF_8.name())
      val v = URLDecoder.decode(part.substring(idx + 1), StandardCharsets.UTF_8.name())
      params[k] = v
    }
    val url = normalizeServerUrl(params["url"] ?: "")
    val token = (params["token"] ?: "").trim()
    if (url.isEmpty() || token.isEmpty()) null else PairingConfig(url, token)
  } catch (_: Exception) {
    null
  }
}

fun createEmptySession(): ChatSession = ChatSession(
  id = UUID.randomUUID().toString(),
  title = "New chat",
  geminiSessionId = null,
  messages = emptyList(),
  updatedAt = Instant.now().toString(),
)

fun deriveChatTitle(prompt: String): String {
  val clean = prompt.replace(Regex("\\s+"), " ").trim()
  return if (clean.length > 42) "${clean.take(42)}..." else clean.ifEmpty { "New chat" }
}

fun JSONObject.toChatSessionOrNull(): ChatSession? {
  val id = optString("id", "").trim()
  if (id.isEmpty()) return null
  val title = optString("title", "New chat")
  val geminiId = if (isNull("geminiSessionId")) null else optString("geminiSessionId", "").ifEmpty { null }
  val msgArr = optJSONArray("messages")
  val msgs = mutableListOf<ChatMessage>()
  if (msgArr != null) {
    for (i in 0 until msgArr.length()) {
      val m = msgArr.optJSONObject(i) ?: continue
      val toolArr = m.optJSONArray("tools")
      val tools = mutableListOf<ToolActivity>()
      if (toolArr != null) {
        for (j in 0 until toolArr.length()) {
          val t = toolArr.optJSONObject(j) ?: continue
          tools.add(
            ToolActivity(
              id = t.optString("id", "tool-$j"),
              toolName = t.optString("toolName", "tool"),
              label = t.optString("label", "Working..."),
              detail = t.optString("detail", ""),
              status = t.optString("status", "success"),
              isBlindVault = t.optBoolean("isBlindVault", false),
            )
          )
        }
      }
      msgs.add(
        ChatMessage(
          id = m.optString("id", UUID.randomUUID().toString()),
          role = m.optString("role", "assistant"),
          content = m.optString("content", ""),
          tools = tools,
          error = m.optString("error", ""),
          createdAt = m.optString("createdAt", Instant.now().toString()),
          streaming = false,
        )
      )
    }
  }
  return ChatSession(
    id = id,
    title = title,
    geminiSessionId = geminiId,
    messages = msgs,
    updatedAt = optString("updatedAt", Instant.now().toString()),
  )
}

fun JSONObject.toBrowserMode(): BrowserModeState = BrowserModeState(
  headless = optBoolean("headless", true),
  takeoverActive = optBoolean("takeoverActive", false),
  lastUrl = optString("lastUrl", ""),
  engine = optString("engine", "chrome"),
  nativeSignInActive = optBoolean("nativeSignInActive", false),
)

fun JSONObject.toPreviewMeta(): BrowserPreviewMeta {
  val tabsArr = optJSONArray("tabs")
  val tabs = mutableListOf<BrowserTabInfo>()
  if (tabsArr != null) {
    for (i in 0 until tabsArr.length()) {
      val t = tabsArr.optJSONObject(i) ?: continue
      tabs.add(
        BrowserTabInfo(
          index = t.optInt("index", i),
          url = t.optString("url", ""),
          active = t.optBoolean("active", false),
        )
      )
    }
  }
  return BrowserPreviewMeta(
    url = optString("url", ""),
    title = optString("title", ""),
    headless = optBoolean("headless", true),
    engine = optString("engine", "chrome"),
    streamActive = optBoolean("streamActive", false),
    tabs = tabs,
    timestamp = optString("timestamp", ""),
  )
}

fun JSONObject.toApprovalRequest(): ApprovalRequest = ApprovalRequest(
  requestId = optString("requestId", ""),
  action = optString("action", "browser_click"),
  target = optString("target", ""),
  selector = optString("selector", ""),
  matchedKeyword = optString("matchedKeyword", ""),
  url = optString("url", ""),
  title = optString("title", ""),
  screenshot = optString("screenshot", ""),
  createdAt = optString("createdAt", ""),
)
