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

    data class SmsOut(val id: String, val address: String, val body: String, val timestamp: Long, val direction: String)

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
                    .put("direction", it.direction),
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

    private fun call(method: String, route: String, body: JSONObject): JSONObject {
        val conn = URL("$baseUrl/$route").openConnection() as HttpURLConnection
        try {
            conn.requestMethod = method
            conn.connectTimeout = 20_000
            conn.readTimeout = 30_000
            conn.doOutput = true
            conn.setRequestProperty("Authorization", "Bearer $token")
            conn.setRequestProperty("Content-Type", "application/json")
            conn.outputStream.use { it.write(body.toString().toByteArray()) }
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
