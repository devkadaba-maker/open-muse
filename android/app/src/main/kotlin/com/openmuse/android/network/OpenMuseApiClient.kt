package com.openmuse.android.network

import com.openmuse.android.model.BrowserModeState
import com.openmuse.android.model.ChatMessage
import com.openmuse.android.model.ChatSession
import com.openmuse.android.model.PairingConfig
import com.openmuse.android.model.SystemStatus
import com.openmuse.android.model.normalizeServerUrl
import com.openmuse.android.model.toApprovalRequest
import com.openmuse.android.model.toBrowserMode
import com.openmuse.android.model.toChatSessionOrNull
import com.openmuse.android.model.toPreviewMeta
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.util.concurrent.TimeUnit

data class ApiResult<T>(
  val ok: Boolean,
  val data: T? = null,
  val error: String = "",
)

class OpenMuseApiClient {
  private val jsonMediaType = "application/json; charset=utf-8".toMediaType()

  private val client = OkHttpClient.Builder()
    .connectTimeout(6, TimeUnit.SECONDS)
    .readTimeout(25, TimeUnit.SECONDS)
    .build()

  private val streamClient = OkHttpClient.Builder()
    .connectTimeout(8, TimeUnit.SECONDS)
    .readTimeout(0, TimeUnit.MILLISECONDS)
    .build()

  private fun baseUrl(config: PairingConfig): String = normalizeServerUrl(config.serverUrl)

  private fun buildAuthRequest(config: PairingConfig, path: String): Request.Builder {
    return Request.Builder()
      .url("${baseUrl(config)}$path")
      .header("Authorization", "Bearer ${config.token}")
  }

  suspend fun ping(serverUrl: String): ApiResult<Boolean> = withContext(Dispatchers.IO) {
    val cleanUrl = normalizeServerUrl(serverUrl)
    if (cleanUrl.isEmpty()) return@withContext ApiResult(false, error = "Server URL is required")
    try {
      val req = Request.Builder().url("$cleanUrl/api/ping").get().build()
      client.newCall(req).execute().use { resp ->
        if (!resp.isSuccessful) {
          return@withContext ApiResult(false, error = "HTTP ${resp.code}")
        }
        val body = JSONObject(resp.body?.string() ?: "{}")
        ApiResult(body.optBoolean("ok", false), body.optBoolean("ok", false))
      }
    } catch (e: Exception) {
      ApiResult(false, error = e.message ?: "Unable to reach Open Muse server")
    }
  }

  suspend fun getStatus(config: PairingConfig): ApiResult<SystemStatus> = withContext(Dispatchers.IO) {
    try {
      val req = buildAuthRequest(config, "/api/status").get().build()
      client.newCall(req).execute().use { resp ->
        val raw = resp.body?.string() ?: "{}"
        if (!resp.isSuccessful) {
          val errMsg = runCatching { JSONObject(raw).optString("error") }.getOrDefault("")
          return@withContext ApiResult(
            false,
            error = errMsg.ifEmpty { "Server returned HTTP ${resp.code}" },
          )
        }
        val json = JSONObject(raw)
        val geminiObj = json.optJSONObject("gemini")
        val vaultObj = json.optJSONObject("protonPass")
        val settingsObj = json.optJSONObject("settings")
        val modeObj = json.optJSONObject("browserMode")
        val previewObj = json.optJSONObject("previewMeta")
        val approvalObj = json.optJSONObject("pendingApproval")

        val status = SystemStatus(
          agyReady = geminiObj?.optBoolean("authenticated", false) ?: false,
          agyLabel = geminiObj?.optString("label", "Unknown") ?: "Unknown",
          vaultConnected = vaultObj?.optBoolean("connected", false) ?: false,
          vaultLabel = vaultObj?.optString("label", "Unknown") ?: "Unknown",
          model = settingsObj?.optString("model", "gemini-4-hydrogen-low") ?: "gemini-4-hydrogen-low",
          browserMode = modeObj?.toBrowserMode() ?: BrowserModeState(),
          previewMeta = previewObj?.toPreviewMeta(),
          pendingApproval = approvalObj?.takeIf { it.optString("requestId").isNotEmpty() }?.toApprovalRequest(),
        )
        ApiResult(true, status)
      }
    } catch (e: Exception) {
      ApiResult(false, error = e.message ?: "Status check failed")
    }
  }

  suspend fun listSessions(config: PairingConfig): ApiResult<List<ChatSession>> =
    withContext(Dispatchers.IO) {
      try {
        val req = buildAuthRequest(config, "/api/sessions").get().build()
        client.newCall(req).execute().use { resp ->
          val raw = resp.body?.string() ?: "{}"
          if (!resp.isSuccessful) {
            return@withContext ApiResult(false, error = "HTTP ${resp.code}")
          }
          val arr = JSONObject(raw).optJSONArray("sessions")
          val result = mutableListOf<ChatSession>()
          if (arr != null) {
            for (i in 0 until arr.length()) {
              arr.optJSONObject(i)?.toChatSessionOrNull()?.let { result.add(it) }
            }
          }
          ApiResult(true, result)
        }
      } catch (e: Exception) {
        ApiResult(false, error = e.message ?: "Failed to load sessions")
      }
    }

  suspend fun saveSessions(config: PairingConfig, sessions: List<ChatSession>): ApiResult<Boolean> =
    withContext(Dispatchers.IO) {
      try {
        val arr = JSONArray()
        sessions.forEach { arr.put(it.toJson()) }
        val payload = JSONObject().put("sessions", arr).toString()
        val req = buildAuthRequest(config, "/api/sessions/save")
          .post(payload.toRequestBody(jsonMediaType))
          .build()
        client.newCall(req).execute().use { resp ->
          ApiResult(resp.isSuccessful, resp.isSuccessful)
        }
      } catch (e: Exception) {
        ApiResult(false, error = e.message ?: "Save failed")
      }
    }

  suspend fun deleteSession(config: PairingConfig, chatId: String): ApiResult<Boolean> =
    withContext(Dispatchers.IO) {
      try {
        val encoded = URLEncoder.encode(chatId, StandardCharsets.UTF_8.name())
        val req = buildAuthRequest(config, "/api/sessions/$encoded").delete().build()
        client.newCall(req).execute().use { resp ->
          ApiResult(resp.isSuccessful, resp.isSuccessful)
        }
      } catch (e: Exception) {
        ApiResult(false, error = e.message ?: "Delete failed")
      }
    }

  suspend fun sendMessage(
    config: PairingConfig,
    chatId: String,
    prompt: String,
    geminiSessionId: String?,
    history: List<ChatMessage>,
  ): ApiResult<Boolean> = withContext(Dispatchers.IO) {
    try {
      val histArr = JSONArray()
      for (msg in history) {
        histArr.put(JSONObject().put("role", msg.role).put("content", msg.content))
      }
      val payload = JSONObject().apply {
        put("chatId", chatId)
        put("prompt", prompt)
        if (geminiSessionId != null) put("geminiSessionId", geminiSessionId)
        put("history", histArr)
      }.toString()
      val req = buildAuthRequest(config, "/api/chat/send")
        .post(payload.toRequestBody(jsonMediaType))
        .build()
      client.newCall(req).execute().use { resp ->
        val json = JSONObject(resp.body?.string() ?: "{}")
        val started = json.optBoolean("started", false)
        ApiResult(started, started, error = json.optString("error", ""))
      }
    } catch (e: Exception) {
      ApiResult(false, error = e.message ?: "Failed to send prompt")
    }
  }

  suspend fun abortMessage(config: PairingConfig, chatId: String): ApiResult<Boolean> =
    postAction(config, "/api/chat/abort", JSONObject().put("chatId", chatId))

  suspend fun setModel(config: PairingConfig, modelId: String): ApiResult<Boolean> =
    postAction(config, "/api/settings/model", JSONObject().put("model", modelId))

  suspend fun respondApproval(
    config: PairingConfig,
    requestId: String,
    approved: Boolean,
  ): ApiResult<Boolean> = postAction(
    config,
    "/api/approval/respond",
    JSONObject().put("requestId", requestId).put("approved", approved),
  )

  suspend fun browserNavigate(config: PairingConfig, url: String): ApiResult<Boolean> =
    postAction(config, "/api/browser/navigate", JSONObject().put("url", url))

  suspend fun browserBack(config: PairingConfig): ApiResult<Boolean> =
    postAction(config, "/api/browser/back", JSONObject())

  suspend fun browserForward(config: PairingConfig): ApiResult<Boolean> =
    postAction(config, "/api/browser/forward", JSONObject())

  suspend fun browserReload(config: PairingConfig): ApiResult<Boolean> =
    postAction(config, "/api/browser/reload", JSONObject())

  suspend fun browserClick(
    config: PairingConfig,
    xNorm: Double,
    yNorm: Double,
  ): ApiResult<Boolean> = postAction(
    config,
    "/api/browser/click",
    JSONObject().put("xNorm", xNorm).put("yNorm", yNorm),
  )

  suspend fun browserWheel(
    config: PairingConfig,
    deltaX: Double,
    deltaY: Double,
  ): ApiResult<Boolean> = postAction(
    config,
    "/api/browser/wheel",
    JSONObject().put("deltaX", deltaX).put("deltaY", deltaY),
  )

  suspend fun browserTabs(
    config: PairingConfig,
    action: String,
    index: Int = 0,
    url: String = "",
  ): ApiResult<Boolean> = postAction(
    config,
    "/api/browser/tabs",
    JSONObject().put("action", action).put("index", index).put("url", url),
  )

  suspend fun setTakeover(config: PairingConfig, takeover: Boolean): ApiResult<Boolean> =
    postAction(config, "/api/browser/takeover", JSONObject().put("takeover", takeover))

  private suspend fun postAction(
    config: PairingConfig,
    path: String,
    body: JSONObject,
  ): ApiResult<Boolean> = withContext(Dispatchers.IO) {
    try {
      val req = buildAuthRequest(config, path)
        .post(body.toString().toRequestBody(jsonMediaType))
        .build()
      client.newCall(req).execute().use { resp ->
        val raw = resp.body?.string() ?: "{}"
        val err = runCatching { JSONObject(raw).optString("error") }.getOrDefault("")
        ApiResult(resp.isSuccessful, resp.isSuccessful, error = err)
      }
    } catch (e: Exception) {
      ApiResult(false, error = e.message ?: "Request failed")
    }
  }

  /** Subscribes to Mac SSE event stream; blocks until stream closes or throws. */
  fun subscribeEvents(
    config: PairingConfig,
    isActive: () -> Boolean,
    onEvent: (eventType: String, payload: JSONObject) -> Unit,
  ) {
    val encodedTok = URLEncoder.encode(config.token, StandardCharsets.UTF_8.name())
    val req = Request.Builder()
      .url("${baseUrl(config)}/api/events?token=$encodedTok")
      .header("Accept", "text/event-stream")
      .get()
      .build()

    streamClient.newCall(req).execute().use { resp ->
      if (!resp.isSuccessful) {
        throw IllegalStateException("SSE HTTP ${resp.code}")
      }
      val stream = resp.body?.byteStream() ?: return
      BufferedReader(InputStreamReader(stream, StandardCharsets.UTF_8)).use { reader ->
        var currentEvent = "message"
        val dataLines = StringBuilder()

        while (isActive()) {
          val line = reader.readLine() ?: break
          when {
            line.startsWith(":") -> continue
            line.startsWith("event:") -> {
              currentEvent = line.substringAfter("event:").trim()
            }
            line.startsWith("data:") -> {
              if (dataLines.isNotEmpty()) dataLines.append('\n')
              dataLines.append(line.substringAfter("data:").trimStart())
            }
            line.isEmpty() -> {
              if (dataLines.isNotEmpty()) {
                val jsonText = dataLines.toString()
                dataLines.setLength(0)
                runCatching { JSONObject(jsonText) }.onSuccess { parsed ->
                  onEvent(currentEvent, parsed)
                }
              }
              currentEvent = "message"
            }
          }
        }
      }
    }
  }

  /** Opens MJPEG live stream and yields JPEG frames to [onFrame] until closed/cancelled. */
  fun streamVideo(
    config: PairingConfig,
    isActive: () -> Boolean,
    onFrame: (ByteArray) -> Unit,
  ) {
    val encodedTok = URLEncoder.encode(config.token, StandardCharsets.UTF_8.name())
    val req = Request.Builder()
      .url("${baseUrl(config)}/api/stream?token=$encodedTok")
      .get()
      .build()

    streamClient.newCall(req).execute().use { resp ->
      if (!resp.isSuccessful) {
        throw IllegalStateException("Stream HTTP ${resp.code}")
      }
      val stream = resp.body?.byteStream() ?: return
      MjpegStreamReader.readFrames(stream, isRunning = isActive, onFrame = onFrame)
    }
  }
}
