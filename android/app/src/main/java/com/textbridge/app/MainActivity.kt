package com.textbridge.app

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.pm.PackageManager
import android.os.Bundle
import android.text.InputType
import android.graphics.Color
import android.os.Build
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.text.DateFormat
import java.util.Date
import java.util.concurrent.Executors

/** One plain screen: connection settings, who to sync, and a status line. */
class MainActivity : Activity() {
    private lateinit var prefs: Prefs
    private lateinit var status: TextView
    private lateinit var list: LinearLayout
    private lateinit var autoStatus: TextView
    private lateinit var waiting: LinearLayout
    private lateinit var log: LinearLayout
    private val io = Executors.newSingleThreadExecutor()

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

        header("Texting from Claude")
        TextView(this).apply {
            text = "When Claude wants to send a text you get a notification and nothing goes out until you tap Send.\n" +
                "Auto-send lets Claude reply on its own for a while, but only to people you tick below, only as a " +
                "reply in a conversation they just texted you in, never anything with a code, link or long number, " +
                "and at most 3 an hour per person (10 total)."
            textSize = 13f
        }.also { root.addView(it) }
        button("Allow sending texts + notifications") { requestSending() }
        autoStatus = TextView(this).apply { textSize = 15f; setPadding(0, pad / 2, 0, pad / 3) }
        root.addView(autoStatus)
        val durations = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        for ((label, minutes) in listOf("15 min" to 15, "1 hour" to 60, "8 hours" to 480)) {
            durations.addView(Button(this).apply {
                text = label
                setOnClickListener { setAutoSend(minutes) }
            })
        }
        root.addView(TextView(this).apply { text = "Turn auto-send on for:" })
        root.addView(durations)
        button("Turn auto-send off") { setAutoSend(0) }
        Button(this).apply {
            text = "STOP: auto-send off + cancel every unsent text"
            setTextColor(Color.WHITE)
            setBackgroundColor(Color.rgb(0xC6, 0x28, 0x28))
            setOnClickListener { confirmKill() }
        }.also { root.addView(it) }

        header("Waiting for your OK")
        waiting = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        root.addView(waiting)
        header("Recent texts from Claude")
        log = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        root.addView(log)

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
        loadOutbox()
    }

    override fun onDestroy() {
        io.shutdown()
        super.onDestroy()
    }

    /** Run a server call off the main thread, then update the screen. */
    private fun <T> bg(work: (Api) -> T, done: (T) -> Unit) {
        if (!prefs.configured) return toast("Set up the server first")
        val api = Api(prefs.serverUrl, prefs.deviceToken)
        io.execute {
            val result: Result<T> = try {
                Result.success(work(api))
            } catch (e: IOException) {
                Result.failure(e)
            }
            runOnUiThread {
                if (isFinishing) return@runOnUiThread
                result.onSuccess(done).onFailure { toast("Couldn't reach the server: ${it.message}") }
            }
        }
    }

    private fun loadOutbox() {
        if (!prefs.configured) return renderOutbox(null)
        bg({ Outbox.check(this, prefs, it) }) { renderOutbox(it) }
    }

    private fun setAutoSend(minutes: Int) =
        bg({ it.setAutoSend(minutes) }) {
            toast(if (minutes == 0) "Auto-send off" else "Auto-send on")
            loadOutbox()
        }

    private fun confirmKill() {
        AlertDialog.Builder(this)
            .setTitle("Stop everything?")
            .setMessage("Turns auto-send off and cancels every text Claude asked to send that hasn't gone out yet.")
            .setPositiveButton("Stop") { _, _ ->
                bg({ it.kill() }) { res ->
                    toast("Stopped ${res.optInt("stopped")} text(s). Auto-send is off.")
                    loadOutbox()
                }
            }
            .setNegativeButton("Cancel", null)
            .show()
    }

    private fun renderOutbox(res: JSONObject?) {
        val until = prefs.autoSendUntil
        autoStatus.text = if (until > System.currentTimeMillis()) {
            "Auto-send is ON until ${DateFormat.getTimeInstance(DateFormat.SHORT).format(Date(until))}"
        } else {
            "Auto-send is off. Every text needs your tap."
        }
        waiting.removeAllViews()
        log.removeAllViews()
        val open = res?.optJSONArray("open") ?: JSONArray()
        var anyWaiting = false
        for (i in 0 until open.length()) {
            val o = open.getJSONObject(i)
            if (o.optString("status") != "pending") continue
            anyWaiting = true
            val id = o.getString("id")
            waiting.addView(TextView(this).apply {
                text = "To ${who(o)}: \"${o.optString("text")}\"\nNeeds your OK because ${o.optString("reason")}."
                setPadding(0, 8, 0, 0)
            })
            val row = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
            row.addView(Button(this).apply {
                text = "Send"
                setOnClickListener {
                    isEnabled = false
                    bg({ Outbox.approve(this@MainActivity, prefs, it, id) }) { loadOutbox() }
                }
            })
            row.addView(Button(this).apply {
                text = "Don't send"
                setOnClickListener {
                    isEnabled = false
                    bg({ Outbox.deny(this@MainActivity, it, id) }) { loadOutbox() }
                }
            })
            waiting.addView(row)
        }
        if (!anyWaiting) waiting.addView(TextView(this).apply { text = "Nothing waiting." })

        val entries = res?.optJSONArray("log") ?: JSONArray()
        if (entries.length() == 0) log.addView(TextView(this).apply { text = "Nothing yet." })
        for (i in 0 until entries.length()) {
            val o = entries.getJSONObject(i)
            val mark = when (o.optString("status")) {
                "sent" -> "✓ sent"
                "failed" -> "✗ failed"
                "rejected" -> "✗ not sent"
                "expired" -> "✗ expired"
                "pending" -> "… waiting for you"
                else -> "… sending"
            }
            val how = if (o.optBoolean("auto")) " (auto)" else ""
            log.addView(TextView(this).apply {
                text = "$mark$how · ${who(o)}: ${o.optString("text")}"
                textSize = 13f
                setPadding(0, 4, 0, 4)
            })
        }
    }

    private fun who(o: JSONObject) = o.optString("name").takeIf { it.isNotBlank() && it != "null" } ?: o.optString("phone")

    private fun refresh() {
        val perm = if (hasSms()) "" else "⚠ SMS permission not granted\n"
        val setup = if (prefs.configured) "" else "⚠ Server not set up\n"
        val queued = prefs.pendingAdds.size + prefs.pendingRemovals.size
        val canSend = if (checkSelfPermission(Manifest.permission.SEND_SMS) == PackageManager.PERMISSION_GRANTED) "" else "⚠ Can't send texts yet (tap Allow sending)\n"
        val push = if (TextBridgeApp.pushAvailable(application)) "" else "ℹ No push set up: Claude's texts show up here when the app syncs (every 30 min) or is opened\n"
        val problem = prefs.lastProblem.let { if (it.isBlank()) "" else "⚠ $it\n" }
        status.text = perm + setup + problem + canSend + push + prefs.lastStatus + if (queued > 0) "\n$queued list change(s) waiting to reach the server" else ""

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
            row.addView(CheckBox(this).apply {
                text = "Auto"
                isChecked = key in prefs.autoContacts
                setOnClickListener {
                    val want = isChecked
                    isChecked = !want // only flip once the server agrees
                    bg({ it.setContactAuto(key, want) }) {
                        prefs.autoContacts = if (want) prefs.autoContacts + key else prefs.autoContacts - key
                        isChecked = want
                        toast(if (want) "Claude may reply to ${label.ifBlank { key }} on its own while auto-send is on" else "Always asks first for ${label.ifBlank { key }}")
                    }
                }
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
                prefs.autoContacts = prefs.autoContacts - key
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

    private fun requestSending() {
        val perms = mutableListOf(Manifest.permission.SEND_SMS)
        if (Build.VERSION.SDK_INT >= 33) perms += Manifest.permission.POST_NOTIFICATIONS
        requestPermissions(perms.toTypedArray(), 2)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (hasSms()) SyncWorker.syncSoon(this, 0)
        refresh()
    }

    private fun toast(msg: String) = Toast.makeText(this, msg, Toast.LENGTH_SHORT).show()
}
