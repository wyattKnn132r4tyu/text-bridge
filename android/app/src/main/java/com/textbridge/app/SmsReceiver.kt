package com.textbridge.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * Fires when a text arrives. We don't read the text from the broadcast; the
 * default SMS app saves it to the SMS database a moment later, and the sync
 * picks it up from there (one code path, and the database is our queue).
 */
class SmsReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == "android.provider.Telephony.SMS_RECEIVED") {
            SyncWorker.syncSoon(context)
        }
    }
}
