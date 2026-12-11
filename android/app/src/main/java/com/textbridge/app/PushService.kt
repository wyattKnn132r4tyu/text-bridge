package com.textbridge.app

import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

/**
 * Firebase push. The message itself carries nothing but "check the outbox";
 * the details come from the server over HTTPS.
 */
class PushService : FirebaseMessagingService() {
    override fun onMessageReceived(message: RemoteMessage) {
        if (message.data["kind"] == "outbox") OutboxWorker.check(this)
    }

    override fun onNewToken(token: String) {
        Prefs(this).fcmToken = token
        SyncWorker.syncSoon(this, 0)
    }
}
