package com.textbridge.app

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.pm.PackageManager
import android.os.Bundle
import android.text.InputType
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast

/** One plain screen: connection settings, who to sync, and a status line. */
class MainActivity : Activity() {
    private lateinit var prefs: Prefs
    private lateinit var status: TextView
    private lateinit var list: LinearLayout

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = Prefs(this)
        val pad = (16 * resources.displayMetrics.density).toInt()
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad, pad, pad)
        }

        fun header(text: String) = TextView(this).apply {
            this.text = text
            textSize = 18f
            setPadding(0, pad, 0, pad / 3)
        }.also { root.addView(it) }

        fun field(hint: String, value: String = "", type: Int = InputType.TYPE_CLASS_TEXT) = EditText(this).apply {
            this.hint = hint
            setText(value)
            inputType = type
            setSingleLine()
        }.also { root.addView(it) }

        fun button(text: String, onClick: () -> Unit) = Button(this).apply {
            this.text = text
            setOnClickListener { onClick() }
        }.also { root.addView(it) }

        status = TextView(this).apply { textSize = 14f }
        root.addView(status)

        header("Server")
        val url = field("https://<project>.supabase.co/functions/v1/ingest", prefs.serverUrl, InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI)
        val token = field("Device token", prefs.deviceToken, InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD)
        button("Save") {
            prefs.serverUrl = url.text.toString()
            prefs.deviceToken = token.text.toString()
            if (!prefs.configured) toast("URL must start with https:// and the token can't be empty")
            else { toast("Saved"); SyncWorker.syncSoon(this, 0) }
            refresh()
        }

        header("Permission")
        button("Allow reading texts") { requestSms() }

        header("People to sync")
        TextView(this).apply {
            text = "Only texts with these people leave your phone. Everyone else stays private."
            textSize = 13f
        }.also { root.addView(it) }
        list = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        root.addView(list)
        val number = field("Phone number", type = InputType.TYPE_CLASS_PHONE)
        val name = field("Name (optional)", type = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_CAP_WORDS)
        button("Start syncing this person") {
            val raw = number.text.toString()
            if (raw.isBlank()) return@button toast("Enter a number")
            val key = Numbers.normalize(raw, SyncWorker.countryIso(this))
            prefs.allowed = prefs.allowed + (key to name.text.toString().trim())
            prefs.pendingAdds = prefs.pendingAdds + key
            prefs.lastProblem = ""
            number.setText("")
            name.setText("")
            SyncWorker.syncSoon(this, 0)
            refresh()
        }

        header("")
        button("Sync now") { SyncWorker.syncSoon(this, 0); toast("Syncing…") }

        setContentView(ScrollView(this).apply { addView(root) })
        if (!hasSms()) requestSms()
    }

    override fun onResume() {
        super.onResume()
        refresh()
    }

    private fun refresh() {
        val perm = if (hasSms()) "" else "⚠ SMS permission not granted\n"
        val setup = if (prefs.configured) "" else "⚠ Server not set up\n"
        val queued = prefs.pendingAdds.size + prefs.pendingRemovals.size
        val problem = prefs.lastProblem.let { if (it.isBlank()) "" else "⚠ $it\n" }
        status.text = perm + setup + problem + prefs.lastStatus + if (queued > 0) "\n$queued list change(s) waiting to reach the server" else ""

        list.removeAllViews()
        val allowed = prefs.allowed
        if (allowed.isEmpty()) {
            list.addView(TextView(this).apply { text = "Nobody yet." })
        }
        for ((key, label) in allowed.entries.sortedBy { it.value.ifBlank { it.key }.lowercase() }) {
            val row = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
            row.addView(TextView(this).apply {
                text = if (label.isBlank()) key else "$label  ($key)"
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            })
            row.addView(Button(this).apply {
                text = "Stop"
                setOnClickListener { confirmRemove(key, label) }
            })
            list.addView(row)
        }
    }

    private fun confirmRemove(key: String, label: String) {
        AlertDialog.Builder(this)
            .setTitle("Stop syncing ${label.ifBlank { key }}?")
            .setMessage("This also permanently deletes every text with them that's stored on the server. Texts on your phone aren't touched.")
            .setPositiveButton("Stop and delete") { _, _ ->
                prefs.allowed = prefs.allowed - key
                prefs.pendingAdds = prefs.pendingAdds - key
                prefs.pendingRemovals = prefs.pendingRemovals + key
                SyncWorker.syncSoon(this, 0)
                refresh()
            }
            .setNegativeButton("Cancel", null)
            .show()
    }

    private fun hasSms() = checkSelfPermission(Manifest.permission.READ_SMS) == PackageManager.PERMISSION_GRANTED &&
        checkSelfPermission(Manifest.permission.RECEIVE_SMS) == PackageManager.PERMISSION_GRANTED

    private fun requestSms() =
        requestPermissions(arrayOf(Manifest.permission.READ_SMS, Manifest.permission.RECEIVE_SMS), 1)

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (hasSms()) SyncWorker.syncSoon(this, 0)
        refresh()
    }

    private fun toast(msg: String) = Toast.makeText(this, msg, Toast.LENGTH_SHORT).show()
}
