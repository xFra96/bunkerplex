package it.bunkerplex.tv

import android.app.ActivityManager
import android.app.ApplicationExitInfo
import android.content.Context
import android.os.Build
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * L'app si e' chiusa da sola mentre si guardava un video? Android (dalla 11) ricorda com'e' finito ogni processo,
 * con due parole che il processo ha lasciato di se': qui il server e il video sullo schermo. Al video dopo il player
 * lo racconta al server, tra i «Problemi di riproduzione».
 */
object LastEnd {
    private var now = ""
    private var listening = false

    private fun system(c: Context) = c.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager

    private fun leave(c: Context, words: String) {
        if (Build.VERSION.SDK_INT >= 30) try {
            system(c).setProcessStateSummary(words.take(128).toByteArray(Charsets.US_ASCII))     // (128 al massimo)
        } catch (_: Exception) {}
    }

    /** Il video sullo schermo; id 0: nessuno. */
    fun watching(c: Context, server: String, id: Int) {
        if (Build.VERSION.SDK_INT < 30) return
        val app = c.applicationContext
        now = if (id > 0) "$id $server" else ""
        leave(app, now)
        if (listening) return
        listening = true
        // Di un errore dell'app Android ricorda solo che c'e' stato: quale e dove lo si lascia scritto qui
        val before = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { t, e ->
            val at = e.stackTrace.firstOrNull { it.className.startsWith("it.bunkerplex") } ?: e.stackTrace.firstOrNull()
            if (now.isNotEmpty()) leave(app, "$now ${e.javaClass.simpleName} ${at?.fileName}:${at?.lineNumber}")
            before?.uncaughtException(t, e)
        }
    }

    /** Il video di quella volta e perche' l'app si e' chiusa. null: l'ha chiusa chi guardava, o si e' gia' raccontato. */
    fun take(c: Context, server: String): Pair<Int, String>? {
        if (Build.VERSION.SDK_INT < 30) return null
        // (fra i processi finiti ci sono anche quelli della pagina)
        val end = system(c).getHistoricalProcessExitReasons(c.packageName, 0, 0)
            .firstOrNull { it.processName == c.packageName } ?: return null
        val prefs = c.getSharedPreferences("bunkerplex", Context.MODE_PRIVATE)
        if (end.timestamp <= prefs.getLong("last_end", 0)) return null
        prefs.edit().putLong("last_end", end.timestamp).apply()
        val why = when (end.reason) {
            ApplicationExitInfo.REASON_LOW_MEMORY -> "memoria finita"
            ApplicationExitInfo.REASON_CRASH -> "errore"
            ApplicationExitInfo.REASON_CRASH_NATIVE, ApplicationExitInfo.REASON_SIGNALED -> "segnale ${end.status}"
            ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE -> "troppe risorse"
            ApplicationExitInfo.REASON_ANR -> "non rispondeva · ${end.description}"
            else -> return null
        }
        val left = String(end.processStateSummary ?: return null).split(" ", limit = 3)
        val id = left[0].toIntOrNull()
        if (id == null || left.getOrNull(1) != server) return null
        val day = SimpleDateFormat("d/M H:mm", Locale.ITALY).format(Date(end.timestamp))
        return id to listOfNotNull("L'app si è chiusa da sola ($day): $why", left.getOrNull(2),
            "${end.pss / 1024} MB".takeIf { end.pss > 0 }).joinToString(" · ")
    }
}
