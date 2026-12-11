package com.textbridge.app

import android.app.Activity
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** Android telling us whether each part of a text actually went out. Passed back to the server. */
class SentReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val id = intent.getStringExtra(EXTRA_ID) ?: return
        val ok = resultCode == Activity.RESULT_OK
        val last = intent.getBooleanExtra(EXTRA_LAST, true)
        if (!ok) {
            // Server only accepts the first report for a send, so a failure on any part wins.
            OutboxWorker.report(context, id, false, "Android couldn't send it (error $resultCode). No signal?")
            Notifier.info(context, id, "Couldn't text ${intent.getStringExtra(EXTRA_WHO) ?: "them"}", "Android error $resultCode")
        } else if (last) {
            OutboxWorker.report(context, id, true, null)
        }
    }

    companion object {
        const val EXTRA_ID = "id"
        const val EXTRA_LAST = "last"
        const val EXTRA_WHO = "who"
    }
}
