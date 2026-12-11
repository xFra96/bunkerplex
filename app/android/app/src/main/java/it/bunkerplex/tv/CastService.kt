package it.bunkerplex.tv

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject

/**
 * Trasmetti sul telefono: mentre una TV trasmette per te, nella barra delle notifiche
 * c'e' cosa sta guardando, con Indietro, Pausa/Riprendi e Interrompi (come le app di
 * streaming). Il servizio in primo piano tiene viva l'app in tasca, cosi' la pagina
 * continua a seguire la TV e la TV continua a contare il telefono tra i collegati.
 * I tasti passano alla pagina (onAction), che li manda al server come il telecomando.
 */
class CastService : Service() {

    companion object {
        private const val CHANNEL = "trasmetti"
        private const val ID = 77
        private const val EXTRA_DATA = "data"
        private const val EXTRA_ACT = "act"
        const val EXTRA_OPEN = "cast_open"

        /** La pagina che riceve i tasti della notifica (la mette MainActivity). */
        @Volatile var onAction: ((String) -> Unit)? = null
        @Volatile private var running = false

        /** Mostra o aggiorna la notifica (json: title, sub, tv, state, remotes). */
        fun show(c: Context, json: String) {
            if (running) {
                // Gia' in primo piano: basta aggiornare la notifica (vale anche con l'app in tasca)
                try { NotificationManagerCompat.from(c).notify(ID, build(c, JSONObject(json))) } catch (_: Exception) {}
                return
            }
            try {
                ContextCompat.startForegroundService(c, Intent(c, CastService::class.java).putExtra(EXTRA_DATA, json))
            } catch (_: Exception) {
                // Android non lascia partire il servizio (app in tasca): almeno la notifica
                try { NotificationManagerCompat.from(c).notify(ID, build(c, JSONObject(json))) } catch (_: Exception) {}
            }
        }

        fun hide(c: Context) {
            try { c.stopService(Intent(c, CastService::class.java)) } catch (_: Exception) {}
            NotificationManagerCompat.from(c).cancel(ID)
            running = false
        }

        private fun flags() = if (Build.VERSION.SDK_INT >= 23) PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
            else PendingIntent.FLAG_UPDATE_CURRENT

        private fun action(c: Context, act: String, code: Int): PendingIntent =
            PendingIntent.getService(c, code, Intent(c, CastService::class.java).putExtra(EXTRA_ACT, act), flags())

        private fun build(c: Context, o: JSONObject): Notification {
            channel(c)
            val playing = o.optString("state") == "playing"
            val tv = o.optString("tv").ifEmpty { "la TV" }
            val n = o.optInt("remotes", 1)
            val state = when (o.optString("state")) {
                "playing" -> "In riproduzione"
                "paused" -> "In pausa"
                "loading" -> "Si apre…"
                else -> "Collegato"
            }
            val text = listOf(o.optString("sub"), "$state su $tv", if (n > 1) "$n telefoni collegati" else "")
                .filter { it.isNotEmpty() }.joinToString(" · ")
            val open = PendingIntent.getActivity(
                c, 1, Intent(c, MainActivity::class.java).putExtra(EXTRA_OPEN, true)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP), flags()
            )
            return NotificationCompat.Builder(c, CHANNEL)
                .setSmallIcon(R.drawable.ic_stat_bp)
                .setColor(0xFFFF6B4A.toInt())
                .setContentTitle(o.optString("title").ifEmpty { "Trasmetti su $tv" })
                .setContentText(text)
                .setSubText("Trasmetti")
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setSilent(true)
                .setShowWhen(false)
                .setCategory(NotificationCompat.CATEGORY_TRANSPORT)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setContentIntent(open)
                .addAction(android.R.drawable.ic_media_rew, "−10 s", action(c, "back", 2))
                .addAction(
                    if (playing) android.R.drawable.ic_media_pause else android.R.drawable.ic_media_play,
                    if (playing) "Pausa" else "Riprendi", action(c, "toggle", 3)
                )
                .addAction(android.R.drawable.ic_menu_close_clear_cancel, "Interrompi", action(c, "stop", 4))
                .build()
        }

        private fun channel(c: Context) {
            if (Build.VERSION.SDK_INT < 26) return
            val nm = c.getSystemService(NotificationManager::class.java)
            if (nm.getNotificationChannel(CHANNEL) == null) {
                nm.createNotificationChannel(
                    NotificationChannel(CHANNEL, "Trasmetti sulla TV", NotificationManager.IMPORTANCE_LOW).apply {
                        description = "Cosa sta guardando la TV collegata, con pausa e Interrompi"
                        setShowBadge(false)
                    }
                )
            }
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val act = intent?.getStringExtra(EXTRA_ACT)
        if (act != null) {
            val page = onAction
            if (page != null) page(act)
            else if (!running) stopSelf()       // l'app non c'e' piu': la notifica non serve
            return START_NOT_STICKY
        }
        val data = intent?.getStringExtra(EXTRA_DATA)
        if (data == null) {
            stopSelf()
            return START_NOT_STICKY
        }
        val note = try { build(this, JSONObject(data)) } catch (_: Exception) { null }
        if (note == null) {
            stopSelf()
            return START_NOT_STICKY
        }
        try {
            if (Build.VERSION.SDK_INT >= 29) startForeground(ID, note, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)
            else startForeground(ID, note)
            running = true
        } catch (_: Exception) {
            try { NotificationManagerCompat.from(this).notify(ID, note) } catch (_: Exception) {}
            stopSelf()
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        running = false
        super.onDestroy()
    }
}
