package com.openmuse.android

import com.openmuse.android.model.PairingConfig
import com.openmuse.android.model.parsePairingUri
import com.openmuse.android.network.MjpegStreamReader
import com.openmuse.android.network.OpenMuseApiClient
import com.sun.net.httpserver.HttpServer
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.net.InetSocketAddress

class OpenMuseClientTest {

  @Test
  fun parsePairingUri_validates_deep_links() {
    val parsed = parsePairingUri("openmuse://pair?url=http%3A%2F%2F192.168.1.40%3A47822&token=abc123")
    assertNotNull(parsed)
    assertEquals("http://192.168.1.40:47822", parsed!!.serverUrl)
    assertEquals("abc123", parsed.token)

    assertNull(parsePairingUri("https://example.com"))
    assertNull(parsePairingUri("openmuse://pair?url=http://localhost:47822"))
  }

  @Test
  fun mjpegStreamReader_extracts_multipart_jpeg_frames() {
    val frame1 = byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0x01, 0x02, 0xFF.toByte(), 0xD9.toByte())
    val frame2 = byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0x03, 0x04, 0x05, 0xFF.toByte(), 0xD9.toByte())

    val payload = buildList {
      add("--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${frame1.size}\r\n\r\n".toByteArray())
      add(frame1)
      add("\r\n--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${frame2.size}\r\n\r\n".toByteArray())
      add(frame2)
      add("\r\n".toByteArray())
    }.fold(ByteArray(0)) { acc, bytes -> acc + bytes }

    val received = mutableListOf<ByteArray>()
    MjpegStreamReader.readFrames(ByteArrayInputStream(payload)) { frame ->
      received.add(frame)
    }

    assertEquals(2, received.size)
    assertArrayEquals(frame1, received[0])
    assertArrayEquals(frame2, received[1])
  }

  @Test
  fun apiClient_handles_auth_status_approval_and_sse_events() = runTest {
    var capturedAuth = ""
    var capturedApprovalBody = ""

    val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
    server.createContext("/api/ping") { ex ->
      val body = """{"ok":true}""".toByteArray()
      ex.sendResponseHeaders(200, body.size.toLong())
      ex.responseBody.use { it.write(body) }
    }
    server.createContext("/api/status") { ex ->
      capturedAuth = ex.requestHeaders.getFirst("Authorization") ?: ""
      val body = """
        {
          "gemini":{"authenticated":true,"label":"Ready"},
          "protonPass":{"connected":true,"label":"Keychain (3 logins)"},
          "settings":{"model":"gemini-4-hydrogen-medium"},
          "browserMode":{"headless":true,"takeoverActive":false,"engine":"chrome"}
        }
      """.trimIndent().toByteArray()
      ex.sendResponseHeaders(200, body.size.toLong())
      ex.responseBody.use { it.write(body) }
    }
    server.createContext("/api/approval/respond") { ex ->
      capturedApprovalBody = ex.requestBody.bufferedReader().readText()
      val body = """{"resolved":true}""".toByteArray()
      ex.sendResponseHeaders(200, body.size.toLong())
      ex.responseBody.use { it.write(body) }
    }
    server.createContext("/api/events") { ex ->
      ex.responseHeaders.add("Content-Type", "text/event-stream")
      val sse = "event: chat_event\ndata: {\"chatId\":\"c1\",\"kind\":\"text\",\"content\":\"hello\"}\n\n".toByteArray()
      ex.sendResponseHeaders(200, sse.size.toLong())
      ex.responseBody.use { it.write(sse) }
    }
    server.start()

    try {
      val port = server.address.port
      val client = OpenMuseApiClient()
      val config = PairingConfig("http://127.0.0.1:$port", "tok-999")

      val ping = client.ping(config.serverUrl)
      assertTrue(ping.ok)

      val status = client.getStatus(config)
      assertTrue(status.ok)
      assertEquals("Bearer tok-999", capturedAuth)
      val statusData = status.data!!
      assertEquals("gemini-4-hydrogen-medium", statusData.model)
      assertEquals("Ready", statusData.agyLabel)

      val approved = client.respondApproval(config, "req-42", true)
      assertTrue(approved.ok)
      assertTrue(capturedApprovalBody.contains("req-42"))
      assertTrue(capturedApprovalBody.contains("true"))

      val sseEvents = mutableListOf<Pair<String, String>>()
      client.subscribeEvents(config, isActive = { true }) { eventType, payload ->
        sseEvents.add(eventType to payload.optString("content"))
      }
      assertEquals(listOf("chat_event" to "hello"), sseEvents)
    } finally {
      server.stop(0)
    }
  }
}
