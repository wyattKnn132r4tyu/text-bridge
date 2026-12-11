package com.textbridge.app

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.telephony.TelephonyManager
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.IOException
import java.text.DateFormat
import java.util.Date
import java.util.concurrent.TimeUnit

/**
 * One sync pass:
 *   1. push allow-list changes (removals first, so "stop syncing" is never delayed by an add)
 *   2. upload any new texts from allowed people, oldest first, advancing the watermark per batch
 *   3. ping the server if it's been ~a day, so the free Supabase project never pauses
 * Network trouble -> Result.retry(), and WorkManager backs off and tries again.
 */
class SyncWorker(ctx: Context, params: WorkerParameters) : CoroutineWorker(ctx, params) {

    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        val prefs = Prefs(applicationContext)
        if (!prefs.configured) {
            prefs.lastStatus = "Not set up: enter the server URL and device token."
            return@withContext Result.success()
        }
        if (applicationContext.checkSelfPermission(Manifest.permission.READ_SMS) != PackageManager.PERMISSION_GRANTED) {
            prefs.lastStatus = "SMS permission not granted."
            return@withContext Result.success()
        }
        val api = Api(prefs.serverUrl, prefs.deviceToken)
        try {
            val uploaded = runSync(applicationContext, prefs, api)
            prefs.lastStatus = "OK at ${DateFormat.getTimeInstance(DateFormat.SHORT).format(Date())}" +
                if (uploaded > 0) " · $uploaded new" else ""
            Result.success()
        } catch (e: Api.AuthError) {
            prefs.lastStatus = "Server rejected the device token. Check it in settings."
            Result.failure()
        } catch (e: IOException) {
            prefs.lastStatus = "Offline or server asleep, will retry: ${e.message}"
            Result.retry()
        } catch (e: Exception) {
            // Permission pulled mid-run (SecurityException), a garbled server reply (JSONException)...
            // Don't crash the worker; say what happened and try again later.
            prefs.lastStatus = "Sync hit a problem, will retry: ${e.javaClass.simpleName}: ${e.message}"
            Result.retry()
        }
    }

    companion object {
        private const val PERIODIC = "textbridge-periodic"
        private const val NOW = "textbridge-now"
        private const val PING_EVERY_MS = 20L * 60 * 60 * 1000

        private val network = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()

        /** Every 30 min. Catches sent texts (there's no broadcast for those) and does the daily ping. */
        fun schedulePeriodic(context: Context) {
            val req = PeriodicWorkRequestBuilder<SyncWorker>(30, TimeUnit.MINUTES)
                .setConstraints(network)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 1, TimeUnit.MINUTES)
                .build()
            WorkManager.getInstance(context).enqueueUniquePeriodicWork(PERIODIC, ExistingPeriodicWorkPolicy.KEEP, req)
        }

        /** Soon after a text arrives. REPLACE + short delay = a burst of texts becomes one upload. */
        fun syncSoon(context: Context, delaySeconds: Long = 5) {
            val req = OneTimeWorkRequestBuilder<SyncWorker>()
                .setInitialDelay(delaySeconds, TimeUnit.SECONDS)
                .setConstraints(network)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
                .build()
            WorkManager.getInstance(context).enqueueUniqueWork(NOW, ExistingWorkPolicy.REPLACE, req)
        }

        fun countryIso(context: Context): String {
            val tm = context.getSystemService(TelephonyManager::class.java)
            return (tm?.simCountryIso?.takeIf { it.isNotBlank() } ?: tm?.networkCountryIso?.takeIf { it.isNotBlank() } ?: "us")
        }

        /**
         * Runs [call]; true if the server said the number itself is bad (400). Not other 4xx:
         * a 404 means a wrong server URL, and dropping every pending change over that would be wrong.
         */
        private fun permanentlyRefused(call: () -> Unit): Boolean =
            try {
                call()
                false
            } catch (e: Api.ServerError) {
                if (e.code == 400) true else throw e
            }

        /** Returns how many texts were newly stored on the server. */
        @Synchronized
        fun runSync(context: Context, prefs: Prefs, api: Api): Int {
            for (phone in prefs.pendingRemovals) {
                if (permanentlyRefused { api.removeContact(phone) }) {
                    prefs.lastProblem = "The server couldn't understand $phone, so there was nothing to stop syncing."
                }
                prefs.pendingRemovals = prefs.pendingRemovals - phone
            }
            var added = false
            for (phone in prefs.pendingAdds) {
                if (permanentlyRefused { api.addContact(phone, prefs.allowed[phone]) }) {
                    // A number the server can't parse would otherwise be retried forever and block
                    // every sync behind it. Take it off the list and say so.
                    prefs.allowed = prefs.allowed - phone
                    prefs.lastProblem = "Couldn't add $phone: the server didn't accept that number. Check it and add it again."
                } else {
                    added = true
                }
                prefs.pendingAdds = prefs.pendingAdds - phone
            }
            // New person on the list -> rescan from the start to pick up their history.
            if (added) prefs.resetWatermark()

            // Push token from Firebase that the server doesn't have yet.
            if (prefs.fcmToken.isNotEmpty() && !prefs.fcmTokenSent) {
                api.registerPush(prefs.fcmToken)
                prefs.fcmTokenSent = true
            }

            // Texts were deleted from the top of the SMS database (Android then reuses those row
            // ids) or the database was restored/reset: rows below our watermark may be new.
            // Rescan from the start; the server ignores texts it already has.
            val scanner = SmsScanner(context.contentResolver)
            if (scanner.maxId() < prefs.watermark) prefs.resetWatermark()

            val iso = countryIso(context)
            val allowed = prefs.allowed.keys
            val claudeSent = prefs.claudeSent()
            var stored = 0
            var rounds = 0
            while (rounds++ < 50) {
                val batch = scanner.next(prefs.watermark)
                if (batch.rows.isEmpty()) break
                val out = Selection.pick(batch.rows, allowed, Selection.NEW_IDS_FROM, { Numbers.normalize(it, iso) }) { key, body, date ->
                    ClaudeSent.matches(claudeSent, key, body, date)
                }
                if (out.isNotEmpty()) {
                    val res = api.upload(out, scanner.countAfter(prefs.watermark))
                    stored += res.optInt("stored", 0)
                }
                // Only after the server said OK (an exception skips this).
                prefs.advanceWatermark(batch.safeWatermark)
                if (!batch.hasMore) break
            }

            // Fallback for when push isn't set up or didn't arrive: look for texts to approve or send.
            // Never let a sending hiccup stop texts from syncing.
            try {
                Outbox.check(context, prefs, api)
            } catch (e: Api.AuthError) {
                throw e
            } catch (e: Exception) {
                // IOException, but also a JSONException or SecurityException: a sending bug must
                // never stop texts from syncing.
                android.util.Log.w("TextBridge", "outbox check failed", e)
            }

            if (System.currentTimeMillis() - prefs.lastPingAt > PING_EVERY_MS) {
                api.ping(scanner.countAfter(prefs.watermark))
                prefs.lastPingAt = System.currentTimeMillis()
            }
            return stored
        }
    }
}

/** Pure filtering step, split out so it can be unit-tested without a phone. */
object Selection {
    /**
     * Server-side dedup key. Android's SMS table reuses row ids (delete the newest texts and
     * the next one gets the same _id), so the id alone can make a new text look like a
     * duplicate of an old one and get dropped. Row id + timestamp fixes that.
     *
     * But thousands of texts are already on the server as "sms:<id>", and a rescan (adding a
     * person, a reinstall) would re-upload every one of them under a new id. So texts dated
     * before [NEW_IDS_FROM] keep the old id; only newer ones get the new one. A fixed date, not
     * "when this version was installed", so a reinstall can't move it and duplicate texts.
     * (Texts after it that an older app version already uploaded would duplicate once on a
     * rescan, so install this version before then.)
     */
    const val NEW_IDS_FROM = 1797292800000L // 2026-12-15T00:00:00Z
    fun deviceId(r: SmsScanner.Row, newIdsFrom: Long): String =
        if (r.date < newIdsFrom) "sms:${r.id}" else "sms:${r.id}:${r.date}"

    fun pick(
        rows: List<SmsScanner.Row>,
        allowed: Set<String>,
        newIdsFrom: Long,
        normalize: (String) -> String,
        sentByClaude: (key: String, body: String, date: Long) -> Boolean = { _, _, _ -> false },
    ): List<Api.SmsOut> =
        rows.mapNotNull { r ->
            val dir = SmsScanner.direction(r.type) ?: return@mapNotNull null
            val key = normalize(r.address)
            if (key !in allowed) return@mapNotNull null
            Api.SmsOut(
                id = deviceId(r, newIdsFrom), address = r.address, body = r.body, timestamp = r.date, direction = dir,
                byClaude = dir == "out" && sentByClaude(key, r.body, r.date),
            )
        }
}
