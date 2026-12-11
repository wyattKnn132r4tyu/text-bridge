package com.textbridge.app

import android.Manifest
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.telephony.SmsManager
import org.json.JSONObject
import java.time.Instant

/**
 * The phone's half of sending.
 *
 * The server decides what may go out (a tap, or auto-send's guardrails). The phone only ever
 * sends a text after "claiming" it, and the server hands out each claim exactly once, so a
 * retry or a double tap can't send the same text twice.
 */
object Outbox {

    /** Fetch the outbox: notify about texts waiting for a tap, send the approved ones. Returns the server's answer. */
    @Synchronized
    fun check(context: Context, prefs: Prefs, api: Api): JSONObject {
        val res = api.outbox()
        val s = res.optJSONObject("settings")
        prefs.autoSendUntil = if (s?.optBoolean("auto_send_on") == true) parseTime(s.optString("auto_send_until")) else 0L

        val open = res.optJSONArray("open")
        val pendingNow = mutableSetOf<String>()
        val alreadyShown = prefs.notified
        for (i in 0 until (open?.length() ?: 0)) {
            val item = open!!.getJSONObject(i)
            val id = item.getString("id")
            when (item.optString("status")) {
                "pending" -> {
                    pendingNow += id
                    if (id !in alreadyShown) {
                        Notifier.askApproval(context, id, who(item), item.optString("text"), item.optString("reason"))
                    }
                }
                "approved" -> sendApproved(context, prefs, api, id)
            }
        }
        // Decided in the app, expired, or stopped by the kill switch: take the notification down.
        for (id in alreadyShown - pendingNow) Notifier.cancel(context, id)
        prefs.notified = pendingNow
        return res
    }

    /** A tap on Send (notification or app). */
    fun approve(context: Context, prefs: Prefs, api: Api, id: String) {
        Notifier.cancel(context, id)
        val decided = api.decide(id, true)
        // Still try to claim when the decision "failed": on a retry it may already be approved by our own first try.
        val claimed = sendApproved(context, prefs, api, id)
        if (!decided && !claimed) {
            Notifier.info(context, id, "Text not sent", "It had already expired, been answered, or been stopped.")
        }
    }

    fun deny(context: Context, api: Api, id: String) {
        Notifier.cancel(context, id)
        api.decide(id, false)
    }

    /** True if this phone claimed it (whether or not Android then managed to send it). */
    fun sendApproved(context: Context, prefs: Prefs, api: Api, id: String): Boolean {
        val job = api.claim(id) ?: return false // someone else got it, or it was stopped
        val phone = job.getString("phone")
        val text = job.getString("text")
        val who = who(job)

        fun fail(why: String): Boolean {
            api.report(id, false, why)
            Notifier.info(context, id, "Couldn't text $who", why)
            return true
        }

        if (context.checkSelfPermission(Manifest.permission.SEND_SMS) != PackageManager.PERMISSION_GRANTED) {
            return fail("Text bridge isn't allowed to send texts. Open the app and tap \"Allow sending texts\".")
        }
        if (phone.startsWith("alpha:")) return fail("That sender can't receive texts.")
        val dest = phone.removePrefix("short:")

        try {
            val sms: SmsManager = if (Build.VERSION.SDK_INT >= 31) {
                context.getSystemService(SmsManager::class.java)
            } else {
                @Suppress("DEPRECATION")
                SmsManager.getDefault()
            }
            val parts = sms.divideMessage(text)
            val sentIntents = ArrayList<PendingIntent>()
            for (i in parts.indices) {
                sentIntents += PendingIntent.getBroadcast(
                    context,
                    id.hashCode() * 31 + i,
                    Intent(context, SentReceiver::class.java)
                        .putExtra(SentReceiver.EXTRA_ID, id)
                        .putExtra(SentReceiver.EXTRA_LAST, i == parts.size - 1)
                        .putExtra(SentReceiver.EXTRA_WHO, who),
                    PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
                )
            }
            // Remember it before it hits the sent box, so the next sync tags it as Claude's.
            prefs.rememberClaudeSent(Numbers.normalize(dest, SyncWorker.countryIso(context)), text)
            sms.sendMultipartTextMessage(dest, null, parts, sentIntents, null)
        } catch (e: Exception) {
            return fail("Android refused to send it: ${e.message ?: e.javaClass.simpleName}")
        }
        if (job.optBoolean("auto")) Notifier.info(context, id, "Claude texted $who", text)
        return true
    }

    private fun who(o: JSONObject): String =
        o.optString("name").takeIf { it.isNotBlank() && it != "null" } ?: o.optString("phone")

    private fun parseTime(iso: String): Long = runCatching { Instant.parse(iso).toEpochMilli() }.getOrDefault(0L)
}
