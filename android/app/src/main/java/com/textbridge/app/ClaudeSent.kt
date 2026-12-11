package com.textbridge.app

/**
 * Texts this app sent on Claude's behalf land in the phone's sent box like any other.
 * When sync uploads them we tag them, so get_my_writing_style only ever learns from
 * texts the owner actually typed. Pure, so it's unit-tested.
 */
object ClaudeSent {
    const val WINDOW_MS = 24L * 60 * 60 * 1000

    data class Entry(val key: String, val body: String, val at: Long)

    fun matches(entries: List<Entry>, key: String, body: String, date: Long): Boolean =
        entries.any { it.key == key && it.body == body && kotlin.math.abs(date - it.at) < WINDOW_MS }
}
