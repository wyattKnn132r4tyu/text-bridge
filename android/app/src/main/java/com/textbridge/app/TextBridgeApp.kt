package com.textbridge.app

import android.app.Application
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging

class TextBridgeApp : Application() {
    override fun onCreate() {
        super.onCreate()
        SyncWorker.schedulePeriodic(this)
        // Only when the build included google-services.json; otherwise the app polls instead.
        if (FirebaseApp.getApps(this).isNotEmpty()) {
            FirebaseMessaging.getInstance().token.addOnSuccessListener { token ->
                val prefs = Prefs(this)
                if (token != null && (token != prefs.fcmToken || !prefs.fcmTokenSent)) {
                    if (token != prefs.fcmToken) prefs.fcmToken = token
                    SyncWorker.syncSoon(this, 0)
                }
            }
        }
    }

    companion object {
        fun pushAvailable(app: Application) = FirebaseApp.getApps(app).isNotEmpty()
    }
}
