package com.textbridge.app

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.IOException
import java.util.concurrent.TimeUnit

/** Network work for sending, so it survives the app being closed and retries when offline. */
class OutboxWorker(ctx: Context, params: WorkerParameters) : CoroutineWorker(ctx, params) {

    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        val prefs = Prefs(applicationContext)
        if (!prefs.configured) return@withContext Result.success()
        val api = Api(prefs.serverUrl, prefs.deviceToken)
        val id = inputData.getString(KEY_ID)
        try {
            when (inputData.getString(KEY_ACTION)) {
                CHECK -> Outbox.check(applicationContext, prefs, api)
                APPROVE -> Outbox.approve(applicationContext, prefs, api, id!!)
                DENY -> Outbox.deny(applicationContext, api, id!!)
                REPORT -> api.report(id!!, inputData.getBoolean(KEY_OK, false), inputData.getString(KEY_ERROR))
            }
            Result.success()
        } catch (e: Api.AuthError) {
            Result.failure()
        } catch (e: IOException) {
            if (runAttemptCount < 8) Result.retry() else Result.failure()
        } catch (e: Exception) {
            // Garbled reply etc. Log it and don't retry: a retry would hit the same thing.
            android.util.Log.w("TextBridge", "outbox work failed", e)
            Result.failure()
        }
    }

    companion object {
        private const val KEY_ACTION = "action"
        private const val KEY_ID = "id"
        private const val KEY_OK = "ok"
        private const val KEY_ERROR = "error"
        private const val CHECK = "check"
        private const val APPROVE = "approve"
        private const val DENY = "deny"
        private const val REPORT = "report"

        private val network = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()

        private fun enqueue(
            context: Context,
            name: String,
            vararg data: Pair<String, Any?>,
            policy: ExistingWorkPolicy = ExistingWorkPolicy.REPLACE,
        ) {
            val req = OneTimeWorkRequestBuilder<OutboxWorker>()
                .setInputData(workDataOf(*data))
                .setConstraints(network)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 15, TimeUnit.SECONDS)
                .build()
            WorkManager.getInstance(context).enqueueUniqueWork(name, policy, req)
        }

        /** Push arrived, or the app was opened. */
        fun check(context: Context) = enqueue(context, "outbox-check", KEY_ACTION to CHECK)

        fun decide(context: Context, id: String, approve: Boolean) =
            enqueue(context, "outbox-decide-$id", KEY_ACTION to if (approve) APPROVE else DENY, KEY_ID to id)

        /**
         * KEEP, not REPLACE: a multi-part text reports once per part, and the server only takes
         * the first report. With REPLACE a "sent" for the last part cancelled the queued
         * "failed" for an earlier part, so a half-sent text was logged as sent.
         */
        fun report(context: Context, id: String, ok: Boolean, error: String?) =
            enqueue(
                context, "outbox-report-$id", KEY_ACTION to REPORT, KEY_ID to id, KEY_OK to ok, KEY_ERROR to error,
                policy = ExistingWorkPolicy.KEEP,
            )
    }
}
