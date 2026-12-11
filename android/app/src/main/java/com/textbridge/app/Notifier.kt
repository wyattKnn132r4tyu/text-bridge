package com.textbridge.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent

/** Every notification the app shows. */
object Notifier {
    private const val APPROVALS = "approvals"
    private const val ACTIVITY = "claude-activity"

    private fun nm(context: Context): NotificationManager {
        val nm = context.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(
            NotificationChannel(APPROVALS, "Texts waiting for your OK", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "Claude wants to send a text. Nothing goes out until you tap Send."
            },
        )
        nm.createNotificationChannel(
            NotificationChannel(ACTIVITY, "Texts Claude sent", NotificationManager.IMPORTANCE_DEFAULT).apply {
                description = "One line for each text Claude sends, so you see it as it happens."
            },
        )
        return nm
    }

    fun notificationId(outboxId: String) = outboxId.hashCode()

    private fun openApp(context: Context) = PendingIntent.getActivity(
        context, 0, Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        PendingIntent.FLAG_IMMUTABLE,
    )

    private fun action(context: Context, outboxId: String, approve: Boolean): PendingIntent =
        PendingIntent.getBroadcast(
            context,
            outboxId.hashCode() * 2 + if (approve) 1 else 0,
            Intent(context, ActionReceiver::class.java)
                .setAction(if (approve) ActionReceiver.APPROVE else ActionReceiver.DENY)
                .putExtra(ActionReceiver.EXTRA_ID, outboxId),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )

    fun askApproval(context: Context, outboxId: String, who: String, text: String, reason: String) {
        val n = Notification.Builder(context, APPROVALS)
            .setSmallIcon(android.R.drawable.sym_action_chat)
            .setContentTitle("Claude wants to text $who")
            .setContentText(text)
            .setStyle(Notification.BigTextStyle().bigText("$text\n\nNeeds your OK because $reason."))
            .setContentIntent(openApp(context))
            .addAction(Notification.Action.Builder(null, "Send", action(context, outboxId, true)).build())
            .addAction(Notification.Action.Builder(null, "Don't send", action(context, outboxId, false)).build())
            .setAutoCancel(false)
            .setCategory(Notification.CATEGORY_MESSAGE)
            .build()
        nm(context).notify(notificationId(outboxId), n)
    }

    fun info(context: Context, outboxId: String, title: String, text: String) {
        val n = Notification.Builder(context, ACTIVITY)
            .setSmallIcon(android.R.drawable.sym_action_chat)
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(Notification.BigTextStyle().bigText(text))
            .setContentIntent(openApp(context))
            .setAutoCancel(true)
            .build()
        nm(context).notify(notificationId(outboxId), n)
    }

    fun cancel(context: Context, outboxId: String) = nm(context).cancel(notificationId(outboxId))
}
