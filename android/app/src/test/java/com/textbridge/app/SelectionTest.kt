package com.textbridge.app

import org.junit.Assert.assertEquals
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
        val out = Selection.pick(rows, setOf("+15551234567"), Numbers::fallback)
        assertEquals(listOf("sms:1", "sms:2"), out.map { it.id })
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
}
