package com.openmuse.android.data

import android.content.Context
import com.openmuse.android.model.PairingConfig
import com.openmuse.android.model.normalizeServerUrl

class ConnectionPrefs(context: Context) {
  private val prefs = context.applicationContext.getSharedPreferences(
    "open_muse_companion_prefs",
    Context.MODE_PRIVATE,
  )

  fun load(): PairingConfig? {
    val url = normalizeServerUrl(prefs.getString(KEY_SERVER_URL, "") ?: "")
    val token = (prefs.getString(KEY_TOKEN, "") ?: "").trim()
    if (url.isEmpty() || token.isEmpty()) return null
    return PairingConfig(url, token)
  }

  fun save(config: PairingConfig) {
    prefs.edit()
      .putString(KEY_SERVER_URL, normalizeServerUrl(config.serverUrl))
      .putString(KEY_TOKEN, config.token.trim())
      .apply()
  }

  fun clear() {
    prefs.edit().remove(KEY_SERVER_URL).remove(KEY_TOKEN).apply()
  }

  companion object {
    private const val KEY_SERVER_URL = "server_url"
    private const val KEY_TOKEN = "token"
  }
}
