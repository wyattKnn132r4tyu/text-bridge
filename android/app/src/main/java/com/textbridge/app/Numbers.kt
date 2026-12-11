package com.textbridge.app

import android.telephony.PhoneNumberUtils

/**
 * Local, best-effort number matching so the phone only uploads texts from people
 * on the allow list. The server re-normalizes and enforces the list itself, so
 * this doesn't have to be perfect, it just keeps other people's texts on the phone.
 */
object Numbers {
    fun normalize(raw: String, countryIso: String): String {
        val trimmed = raw.trim()
        val digits = trimmed.filter { it.isDigit() }
        // Short codes (bank/2FA senders): keep the digits as-is.
        if (!trimmed.startsWith("+") && digits.length in 3..8) return digits
        val e164 = runCatching { PhoneNumberUtils.formatNumberToE164(trimmed, countryIso.uppercase()) }.getOrNull()
        if (!e164.isNullOrEmpty()) return e164
        return fallback(trimmed)
    }

    /** Pure-Kotlin fallback (also what unit tests exercise, since PhoneNumberUtils needs a device). */
    fun fallback(raw: String): String {
        val trimmed = raw.trim()
        if (trimmed.any { it.isLetter() }) return trimmed.lowercase()
        var digits = trimmed.filter { it.isDigit() }
        if (trimmed.startsWith("+")) return "+$digits"
        if (digits.startsWith("00")) return "+${digits.drop(2)}"
        if (digits.length == 10) digits = "1$digits" // NANP default; the server is authoritative anyway
        return if (digits.length >= 11) "+$digits" else digits
    }
}
