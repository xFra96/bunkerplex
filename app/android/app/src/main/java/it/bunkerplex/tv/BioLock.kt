package it.bunkerplex.tv

import android.content.SharedPreferences
import android.graphics.Color
import android.os.SystemClock
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricManager.Authenticators.BIOMETRIC_WEAK
import androidx.biometric.BiometricManager.Authenticators.DEVICE_CREDENTIAL
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat

/**
 * Sblocco con impronta, volto o PIN del telefono all'apertura dell'app (come le app
 * delle banche). Niente passkey e niente servizio account: l'accesso resta quello
 * salvato (password o Google), qui si chiede solo al telefono che sei tu.
 *
 * Si accende da Impostazioni → Account (bridge bioState/bioSet). Si blocca all'avvio e
 * quando l'app torna davanti dopo GRACE_MS in secondo piano (non dopo il player).
 * Senza blocco schermo sul telefono non blocca mai: nessuno resta chiuso fuori.
 * Sulla TV non c'e'.
 */
class BioLock(
    private val act: AppCompatActivity,
    private val prefs: SharedPreferences,
    private val phone: Boolean,
    private val onState: (String) -> Unit
) {
    companion object {
        private const val KEY = "bio_lock"
        private const val GRACE_MS = 60_000L
        private const val AUTH = BIOMETRIC_WEAK or DEVICE_CREDENTIAL
    }

    var locked = false
        private set
    private var stoppedAt = 0L
    private var prompting = false
    private var pending: ((Boolean) -> Unit)? = null
    private lateinit var cover: View

    /** Va creato in onCreate: BiometricPrompt si lega all'attivita' da subito. */
    private val prompt = BiometricPrompt(act, ContextCompat.getMainExecutor(act),
        object : BiometricPrompt.AuthenticationCallback() {
            override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) = done(true)
            override fun onAuthenticationError(errorCode: Int, errString: CharSequence) = done(false)
        })

    private fun done(ok: Boolean) {
        prompting = false
        val p = pending
        pending = null
        p?.invoke(ok)
    }

    private fun available() = phone && BiometricManager.from(act).canAuthenticate(AUTH) == BiometricManager.BIOMETRIC_SUCCESS
    private fun enabled() = prefs.getBoolean(KEY, false)

    /** on, off o none (TV, o telefono senza blocco schermo) */
    fun state(): String = if (!available()) "none" else if (enabled()) "on" else "off"

    /** Accendere chiede subito lo sblocco (cosi' si vede che funziona); spegnere no. */
    fun set(on: Boolean) {
        if (!on) {
            prefs.edit().putBoolean(KEY, false).apply()
            onState(state())
            return
        }
        if (!available()) { onState(state()); return }
        ask("Attiva lo sblocco") { ok ->
            if (ok) prefs.edit().putBoolean(KEY, true).apply()
            onState(if (ok) state() else "cancel")
        }
    }

    /** Il contenuto dell'app con sopra il riquadro di blocco (nascosto). */
    fun wrap(content: View): View {
        val root = FrameLayout(act)
        val full = ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        root.addView(content, full)
        cover = buildCover()
        cover.visibility = View.GONE
        root.addView(cover, full)
        return root
    }

    fun onCreate() {
        if (enabled()) lock()
    }

    fun onStop(changing: Boolean) {
        if (!changing) stoppedAt = SystemClock.elapsedRealtime()
    }

    /** skip: si torna da una pagina aperta dall'app stessa (il player) */
    fun onStart(skip: Boolean) {
        val away = if (stoppedAt > 0) SystemClock.elapsedRealtime() - stoppedAt else 0L
        stoppedAt = 0
        if (!locked && !skip && away > GRACE_MS && enabled()) lock()
    }

    private fun lock() {
        if (!available()) return
        locked = true
        cover.visibility = View.VISIBLE
        cover.post { unlock() }
    }

    private fun unlock() {
        if (!locked) return
        if (!available()) { open(); return }
        ask("Sblocca BunkerPlex") { ok -> if (ok) open() }
    }

    private fun open() {
        locked = false
        cover.visibility = View.GONE
    }

    private fun ask(title: String, then: (Boolean) -> Unit) {
        if (prompting) return
        prompting = true
        pending = then
        val info = BiometricPrompt.PromptInfo.Builder()
            .setTitle(title)
            .setSubtitle("Impronta, volto o PIN del telefono")
            .setAllowedAuthenticators(AUTH)
            .build()
        try {
            prompt.authenticate(info)
        } catch (e: Exception) {
            done(false)
        }
    }

    private fun dp(v: Int) = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), act.resources.displayMetrics).toInt()

    private fun buildCover(): View {
        val box = LinearLayout(act).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(Color.parseColor("#0B0A0E"))
            isClickable = true          // niente tocchi alla pagina sotto
            isFocusable = true
        }
        box.addView(ImageView(act).apply { setImageResource(R.drawable.ic_launcher) },
            LinearLayout.LayoutParams(dp(88), dp(88)))
        box.addView(TextView(act).apply {
            text = "BunkerPlex è bloccato"
            setTextColor(Color.parseColor("#F2F5F2"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 20f)
            gravity = Gravity.CENTER
            setPadding(dp(24), dp(20), dp(24), dp(6))
        })
        box.addView(TextView(act).apply {
            text = "Sblocca con impronta, volto o PIN"
            setTextColor(Color.parseColor("#9AA59F"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
            gravity = Gravity.CENTER
            setPadding(dp(24), 0, dp(24), dp(24))
        })
        box.addView(Button(act).apply {
            text = "Sblocca"
            isAllCaps = false
            setOnClickListener { unlock() }
        }, LinearLayout.LayoutParams(dp(200), ViewGroup.LayoutParams.WRAP_CONTENT))
        return box
    }
}
