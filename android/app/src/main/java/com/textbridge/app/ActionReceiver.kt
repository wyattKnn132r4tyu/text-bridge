package com.textbridge.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** The Send / Don't send buttons on a "Claude wants to text..." notification. */
class ActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val id = intent.getStringExtra(EXTRA_ID) ?: return
        when (intent.action) {
            APPROVE -> OutboxWorker.decide(context, id, true)
            DENY -> OutboxWorker.decide(context, id, false)
            else -> return
        }
        Notifier.cancel(context, id)
    }

    companion object {
        const val APPROVE = "com.textbridge.app.APPROVE"
        const val DENY = "com.textbridge.app.DENY"
        const val EXTRA_ID = "id"
    }
}
