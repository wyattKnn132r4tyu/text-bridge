package com.textbridge.app

import android.content.Context
import android.content.SharedPreferences
import org.json.JSONObject

/**
 * Everything the app remembers, in app-private storage.
 *
 * The phone's own SMS database is the upload queue: [watermark] is the highest
 * SMS row id the server has confirmed. Anything above it is still "queued" and
 * gets retried until the server says OK, so nothing is lost while offline or
 * while the server is asleep.
 */
class Prefs(context: Context) {
    private val p: SharedPreferences = context.getSharedPreferences("textbridge", Context.MODE_PRIVATE)

    var serverUrl: String
        get() = p.getString("server_url", "") ?: ""
        set(v) = p.edit().putString("server_url", v.trim().trimEnd('/')).apply()

    var deviceToken: String
        get() = p.getString("device_token", "") ?: ""
        set(v) = p.edit().putString("device_token", v.trim()).apply()

    val configured: Boolean get() = serverUrl.startsWith("https://") && deviceToken.isNotEmpty()

    @get:Synchronized @set:Synchronized
    var watermark: Long
        get() = p.getLong("watermark", 0L)
        set(v) = p.edit().putLong("watermark", v).apply()

    /** Only ever moves forward, so two overlapping sync runs can't rewind it. */
    @Synchronized
    fun advanceWatermark(to: Long) {
        if (to > watermark) watermark = to
    }

    /** Re-scan everything (after adding a contact, to pick up their history). Server ignores duplicates. */
    @Synchronized
    fun resetWatermark() {
        watermark = 0L
    }

    /** Allow list: normalized number -> display name. */
    var allowed: Map<String, String>
        get() {
            val o = JSONObject(p.getString("allowed", "{}") ?: "{}")
            return o.keys().asSequence().associateWith { o.optString(it) }
        }
        set(v) = p.edit().putString("allowed", JSONObject(v).toString()).apply()

    /** Server calls that still need to succeed. */
    var pendingAdds: Set<String>
        get() = p.getStringSet("pending_adds", emptySet())!!.toSet()
        set(v) = p.edit().putStringSet("pending_adds", v).apply()

    var pendingRemovals: Set<String>
        get() = p.getStringSet("pending_removals", emptySet())!!.toSet()
        set(v) = p.edit().putStringSet("pending_removals", v).apply()

    var lastPingAt: Long
        get() = p.getLong("last_ping_at", 0L)
        set(v) = p.edit().putLong("last_ping_at", v).apply()

    /** A one-off problem worth showing until the next successful sync (e.g. a number the server refused). */
    var lastProblem: String
        get() = p.getString("last_problem", "") ?: ""
        set(v) = p.edit().putString("last_problem", v).apply()

    var lastStatus: String
        get() = p.getString("last_status", "Not synced yet") ?: ""
        set(v) = p.edit().putString("last_status", v).apply()
}
