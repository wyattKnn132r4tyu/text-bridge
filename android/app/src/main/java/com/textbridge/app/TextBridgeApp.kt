package com.textbridge.app

import android.app.Application

class TextBridgeApp : Application() {
    override fun onCreate() {
        super.onCreate()
        SyncWorker.schedulePeriodic(this)
    }
}
