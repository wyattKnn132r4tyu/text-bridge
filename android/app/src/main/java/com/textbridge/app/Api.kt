package com.textbridge.app

import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL

/** Talks to the `ingest` Edge Function. Plain JSON over HTTPS; the server does all the crypto. */
class Api(private val baseUrl: String, private val token: String) {

    class AuthError : IOException("Server rejected the device token")
    class ServerError(val code: Int, msg: String) : IOException("Server error $code: $msg")

    data class SmsOut(
        val id: String,
        val address: String,
        val body: String,
        val timestamp: Long,
        val direction: String,
        /** A text Claude sent: never used to learn how the owner writes. */
        val byClaude: Boolean = false,
    )

    fun ping(pending: Int): JSONObject =
        call("POST", "ping", JSONObject().put("app_version", BuildConfig.VERSION_NAME).put("pending", pending))

    fun upload(messages: List<SmsOut>, pending: Int): JSONObject {
        val arr = JSONArray()
        messages.forEach {
            arr.put(
                JSONObject()
                    .put("id", it.id)
                    .put("address", it.address)
                    .put("body", it.body)
                    .put("timestamp", it.timestamp)
                    .put("direction", it.direction)
                    .apply { if (it.byClaude) put("by_claude", true) },
            )
        }
        return call(
            "POST", "messages",
            JSONObject().put("messages", arr).put("app_version", BuildConfig.VERSION_NAME).put("pending", pending),
        )
    }

    fun addContact(phone: String, name: String?): JSONObject =
        call("POST", "contacts", JSONObject().put("phone", phone).apply { if (!name.isNullOrBlank()) put("name", name) })

    fun removeContact(phone: String): JSONObject = call("DELETE", "contacts", JSONObject().put("phone", phone))

    // ---- sending (v2) ----

    /** { open: [...], log: [...], settings: { auto_send_on, auto_send_until, push_registered } } */
    fun outbox(): JSONObject = call("GET", "outbox", null)

    fun decide(id: String, approve: Boolean): Boolean =
        tryConflict { call("POST", "outbox/decide", JSONObject().put("id", id).put("approve", approve)) } != null

    /** Returns { id, phone, text, auto, name } if this phone won the right to send it, null if not. */
    fun claim(id: String): JSONObject? = tryConflict { call("POST", "outbox/claim", JSONObject().put("id", id)) }

    fun report(id: String, sent: Boolean, error: String?) {
        tryConflict {
            call(
                "POST", "outbox/report",
                JSONObject().put("id", id).put("status", if (sent) "sent" else "failed").apply { if (error != null) put("error", error) },
            )
        }
    }

    /** minutes: 0 = off, or 15 / 60 / 480. */
    fun setAutoSend(minutes: Int): JSONObject = call("POST", "settings", JSONObject().put("auto_send_minutes", minutes))

    fun registerPush(token: String): JSONObject = call("POST", "settings", JSONObject().put("fcm_token", token))

    fun kill(): JSONObject = call("POST", "kill", JSONObject())

    fun setContactAuto(phone: String, auto: Boolean): JSONObject =
        call("POST", "contacts/auto", JSONObject().put("phone", phone).put("auto", auto))

    /** 409 = "not in that state any more" (already decided, sent, killed). That's an answer, not an error. */
    private fun tryConflict(block: () -> JSONObject): JSONObject? =
        try {
            block()
        } catch (e: ServerError) {
            if (e.code == 409) null else throw e
        }

    private fun call(method: String, route: String, body: JSONObject?): JSONObject {
        val conn = URL("$baseUrl/$route").openConnection() as HttpURLConnection
        try {
            conn.requestMethod = method
            conn.connectTimeout = 20_000
            conn.readTimeout = 30_000
            conn.setRequestProperty("Authorization", "Bearer $token")
            if (body != null) {
                conn.doOutput = true
                conn.setRequestProperty("Content-Type", "application/json")
                conn.outputStream.use { it.write(body.toString().toByteArray()) }
            }
            val code = conn.responseCode
            val text = (if (code in 200..299) conn.inputStream else conn.errorStream)
                ?.bufferedReader()?.use { it.readText() } ?: ""
            if (code == 401) throw AuthError()
            if (code !in 200..299) throw ServerError(code, text.take(200))
            return if (text.isBlank()) JSONObject() else JSONObject(text)
        } finally {
            conn.disconnect()
        }
    }
}
