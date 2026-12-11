package com.textbridge.app

import android.content.ContentResolver
import android.net.Uri

/** Reads the phone's SMS database (inbox + sent) in id order, starting after the watermark. */
class SmsScanner(private val resolver: ContentResolver) {

    data class Row(val id: Long, val address: String, val body: String, val date: Long, val type: Int)

    data class Batch(
        val rows: List<Row>,
        /** Highest id it's safe to mark as done. Can be lower than the last row if an outgoing text is still sending. */
        val safeWatermark: Long,
        val hasMore: Boolean,
    )

    fun next(after: Long, max: Int = 200, now: Long = System.currentTimeMillis()): Batch {
        val rows = ArrayList<Row>()
        var safe = after
        var blocked = false
        var hasMore = false
        resolver.query(
            Uri.parse("content://sms"),
            arrayOf("_id", "address", "body", "date", "type"),
            "_id > ?",
            arrayOf(after.toString()),
            "_id ASC",
        )?.use { c ->
            while (c.moveToNext()) {
                if (rows.size >= max) {
                    hasMore = true
                    break
                }
                val row = Row(
                    id = c.getLong(0),
                    address = c.getString(1) ?: "",
                    body = c.getString(2) ?: "",
                    date = c.getLong(3),
                    type = c.getInt(4),
                )
                rows.add(row)
                // An outgoing text still in the outbox will flip to "sent" in a moment
                // with the same id. Don't move the watermark past it until it settles.
                // Ones stuck for over 10 minutes (failed) are skipped.
                val inFlight = (row.type == TYPE_OUTBOX || row.type == TYPE_QUEUED) &&
                    now - row.date < 10 * 60_000
                if (inFlight) blocked = true
                if (!blocked) safe = row.id
            }
        }
        return Batch(rows, safe, hasMore && !blocked)
    }

    /** Highest row id in the SMS database, 0 if empty. */
    fun maxId(): Long =
        resolver.query(Uri.parse("content://sms"), arrayOf("_id"), null, null, "_id DESC")
            ?.use { if (it.moveToFirst()) it.getLong(0) else 0L } ?: 0L

    fun countAfter(after: Long): Int =
        resolver.query(Uri.parse("content://sms"), arrayOf("_id"), "_id > ?", arrayOf(after.toString()), null)
            ?.use { it.count } ?: 0

    companion object {
        // Values of Telephony.TextBasedSmsColumns.MESSAGE_TYPE_*
        const val TYPE_INBOX = 1
        const val TYPE_SENT = 2
        const val TYPE_OUTBOX = 4
        const val TYPE_QUEUED = 6

        /** inbox -> "in", sent -> "out", anything else (drafts, failed, outbox) -> not uploaded. */
        fun direction(type: Int): String? = when (type) {
            TYPE_INBOX -> "in"
            TYPE_SENT -> "out"
            else -> null
        }
    }
}
