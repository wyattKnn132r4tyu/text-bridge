package com.textbridge.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Test

class SelectionTest {
    private fun row(id: Long, addr: String, type: Int) = SmsScanner.Row(id, addr, "body $id", 1_700_000_000_000 + id, type)

    @Test
    fun onlyAllowedPeopleAndOnlyInboxOrSent() {
        val rows = listOf(
            row(1, "(555) 123-4567", SmsScanner.TYPE_INBOX),
            row(2, "+15551234567", SmsScanner.TYPE_SENT),
            row(3, "+15559999999", SmsScanner.TYPE_INBOX), // not on the list
            row(4, "5551234567", 3), // draft
            row(5, "+15551234567", SmsScanner.TYPE_OUTBOX), // still sending
        )
        val out = Selection.pick(rows, setOf("+15551234567"), Long.MAX_VALUE, Numbers::fallback)
        assertEquals(listOf("sms:1", "sms:2"), out.map { it.id }) // older than the switch: old ids, so no re-upload
        assertEquals(listOf("in", "out"), out.map { it.direction })
    }

    @Test
    fun fallbackNormalization() {
        assertEquals("+15551234567", Numbers.fallback("(555) 123-4567"))
        assertEquals("+15551234567", Numbers.fallback("1-555-123-4567"))
        assertEquals("+442079460958", Numbers.fallback("0044 20 7946 0958"))
        assertEquals("+442079460958", Numbers.fallback("+44 20 7946 0958"))
        assertEquals("amazon", Numbers.fallback("Amazon"))
    }

    @Test
    fun textsClaudeSentAreTagged() {
        val now = 1_700_000_000_000
        val sent = listOf(ClaudeSent.Entry("+15551234567", "body 2", now))
        val rows = listOf(
            row(1, "+15551234567", SmsScanner.TYPE_INBOX), // "body 1", received: never tagged
            row(2, "+15551234567", SmsScanner.TYPE_SENT), // "body 2", matches what Claude sent
            row(3, "+15551234567", SmsScanner.TYPE_SENT), // "body 3", typed by the owner
        )
        val out = Selection.pick(rows, setOf("+15551234567"), Long.MAX_VALUE, Numbers::fallback) { key, body, date ->
            ClaudeSent.matches(sent, key, body, date)
        }
        assertEquals(listOf(false, true, false), out.map { it.byClaude })
    }

    @Test
    fun claudeSentMatchNeedsSamePersonSameTextWithinADay() {
        val e = listOf(ClaudeSent.Entry("+15551234567", "ok", 0))
        assertEquals(true, ClaudeSent.matches(e, "+15551234567", "ok", 60_000))
        assertEquals(false, ClaudeSent.matches(e, "+15557654321", "ok", 60_000))
        assertEquals(false, ClaudeSent.matches(e, "+15551234567", "ok!", 60_000))
        assertEquals(false, ClaudeSent.matches(e, "+15551234567", "ok", ClaudeSent.WINDOW_MS + 1))
    }

    @Test
    fun reusedRowIdIsANewText() {
        // Android reuses SMS row ids after the newest texts are deleted; same id, new text.
        val switchedAt = 1_700_000_500_000
        val old = SmsScanner.Row(7, "+15551234567", "old", 1_700_000_000_000, SmsScanner.TYPE_INBOX)
        val new = old.copy(body = "new", date = 1_700_000_900_000)
        assertEquals("sms:7", Selection.deviceId(old, switchedAt)) // already on the server under this id
        assertNotEquals(Selection.deviceId(old, switchedAt), Selection.deviceId(new, switchedAt))
        assertEquals(Selection.deviceId(new, switchedAt), Selection.deviceId(new.copy(), switchedAt))
    }
}
