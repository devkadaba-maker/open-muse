package com.openmuse.android.network

import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.InputStream

/**
 * Streams complete JPEG payloads out of a `multipart/x-mixed-replace` MJPEG HTTP body.
 */
object MjpegStreamReader {

  fun readFrames(
    inputStream: InputStream,
    isRunning: () -> Boolean = { true },
    onFrame: (ByteArray) -> Unit,
  ) {
    val input = BufferedInputStream(inputStream, 32 * 1024)
    val lineBuf = ByteArrayOutputStream(256)

    fun readAsciiLine(): String? {
      lineBuf.reset()
      var prev = -1
      while (true) {
        val b = input.read()
        if (b == -1) {
          return if (lineBuf.size() == 0) null else lineBuf.toString("US-ASCII")
        }
        if (b == '\n'.code) {
          val bytes = lineBuf.toByteArray()
          val len = if (prev == '\r'.code && bytes.isNotEmpty()) bytes.size - 1 else bytes.size
          return String(bytes, 0, len, Charsets.US_ASCII)
        }
        lineBuf.write(b)
        prev = b
      }
    }

    while (isRunning()) {
      var contentLength = -1
      var sawHeader = false

      while (true) {
        val line = readAsciiLine() ?: return
        if (line.isEmpty()) {
          if (sawHeader) break
          continue
        }
        sawHeader = true
        if (line.startsWith("Content-Length:", ignoreCase = true)) {
          contentLength = line.substringAfter(':').trim().toIntOrNull() ?: -1
        }
      }

      if (contentLength > 0 && contentLength <= 15 * 1024 * 1024) {
        val frame = ByteArray(contentLength)
        var offset = 0
        while (offset < contentLength && isRunning()) {
          val n = input.read(frame, offset, contentLength - offset)
          if (n <= 0) return
          offset += n
        }
        if (offset == contentLength && frame.size >= 4) {
          onFrame(frame)
        }
      } else {
        // Fallback: scan until JPEG EOI marker (0xFF 0xD9)
        val raw = ByteArrayOutputStream(32 * 1024)
        var prevByte = -1
        var foundSoi = false
        while (isRunning()) {
          val cur = input.read()
          if (cur == -1) return
          if (!foundSoi) {
            if (prevByte == 0xFF && cur == 0xD8) {
              foundSoi = true
              raw.write(0xFF)
              raw.write(0xD8)
            }
          } else {
            raw.write(cur)
            if (prevByte == 0xFF && cur == 0xD9) {
              onFrame(raw.toByteArray())
              break
            }
          }
          prevByte = cur
        }
      }
    }
  }
}
