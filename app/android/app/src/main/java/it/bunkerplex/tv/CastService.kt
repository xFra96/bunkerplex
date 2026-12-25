package it.bunkerplex.tv

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.support.v4.media.MediaMetadataCompat
import android.support.v4.media.session.MediaSessionCompat
import android.support.v4.media.session.PlaybackStateCompat
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject
import kotlin.concurrent.thread

/**
 * Trasmetti sul telefono: mentre una TV trasmette per te, la notifica e' quella dei
 * lettori multimediali (come YouTube e Spotify): locandina, titolo, barra che scorre e
 * si trascina, −10 s / Pausa / +30 s, episodio dopo e Interrompi, anche sulla schermata
 * di blocco e nei controlli multimediali di Android. Il servizio in primo piano tiene
 * viva l'app in tasca, cosi' la pagina continua a seguire la TV.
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

        private var session: MediaSessionCompat? = null
        private var last: JSONObject? = null
        private var posterUrl = ""
        private var poster: Bitmap? = null
        private val main = Handler(Looper.getMainLooper())
        private var lock: PowerManager.WakeLock? = null

        /** Mostra o aggiorna la notifica (json: title, sub, tv, state, remotes, poster,
         *  position, duration, next, phone). */
        fun show(c: Context, json: String) {
            val o = try { JSONObject(json) } catch (_: Exception) { return }
            last = o
            update(c.applicationContext, o)
            if (running) {
                // Gia' in primo piano: basta aggiornare la notifica (vale anche con l'app in tasca)
                notify(c, o)
                return
            }
            try {
                ContextCompat.startForegroundService(c, Intent(c, CastService::class.java).putExtra(EXTRA_DATA, json))
            } catch (_: Exception) {
                // Android non lascia partire il servizio (app in tasca): almeno la notifica
                notify(c, o)
            }
        }

        fun hide(c: Context) {
            try { c.stopService(Intent(c, CastService::class.java)) } catch (_: Exception) {}
            NotificationManagerCompat.from(c).cancel(ID)
            running = false
            last = null
            awake(c, false)
            session?.let { it.isActive = false; it.release() }
            session = null
        }

        /** La TV la segue questo telefono e non un server (PhoneCast): in tasca deve restare sveglio, e' lui che
         *  salva i minuti visti e fa partire l'episodio dopo. */
        private fun awake(c: Context, on: Boolean) {
            if (!on) { lock?.release(); lock = null; return }
            val l = lock ?: (c.getSystemService(Context.POWER_SERVICE) as PowerManager)
                .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "bunkerplex:trasmetti").apply { setReferenceCounted(false) }
            lock = l
            l.acquire(4 * 3600_000L)
        }

        private fun notify(c: Context, o: JSONObject) {
            try { NotificationManagerCompat.from(c).notify(ID, build(c, o)) } catch (_: Exception) {}
        }

        private fun flags() = if (Build.VERSION.SDK_INT >= 23) PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
            else PendingIntent.FLAG_UPDATE_CURRENT

        private fun action(c: Context, act: String, code: Int): PendingIntent =
            PendingIntent.getService(c, code, Intent(c, CastService::class.java).putExtra(EXTRA_ACT, act), flags())

        private fun send(a: String) {
            onAction?.invoke(a)
        }

        /** La sessione multimediale: da li' Android prende titolo, locandina, barra e tasti
         *  (schermata di blocco, controlli multimediali, Android 13+). */
        private fun session(c: Context): MediaSessionCompat {
            session?.let { return it }
            val s = MediaSessionCompat(c, "BunkerPlexTrasmetti")
            s.setCallback(object : MediaSessionCompat.Callback() {
                override fun onPlay() = send("play")
                override fun onPause() = send("pause")
                override fun onStop() = send("stop")
                override fun onRewind() = send("back")
                override fun onFastForward() = send("fwd")
                override fun onSkipToNext() = send("next")
                override fun onSeekTo(pos: Long) = send("seek:" + (pos / 1000).coerceAtLeast(0))
                override fun onCustomAction(action: String, extras: android.os.Bundle?) = send(action)
            })
            s.setSessionActivity(openIntent(c))
            s.isActive = true
            session = s
            return s
        }

        private fun openIntent(c: Context): PendingIntent = PendingIntent.getActivity(
            c, 1, MainActivity.intent(c).putExtra(EXTRA_OPEN, true), flags()
        )

        private fun line(o: JSONObject): String {
            val tv = o.optString("tv").ifEmpty { "la TV" }
            val n = o.optInt("remotes", 1)
            val state = when (o.optString("state")) {
                "playing" -> "Su $tv"
                "paused" -> "In pausa su $tv"
                "loading" -> "Si apre su $tv…"
                else -> "Collegato a $tv"
            }
            return listOf(o.optString("sub"), state, if (n > 1) "$n telefoni" else "")
                .filter { it.isNotEmpty() }.joinToString(" · ")
        }

        private fun update(c: Context, o: JSONObject) {
            awake(c, o.optBoolean("phone") && o.optString("state") != "paused")
            val s = session(c)
            val title = o.optString("title").ifEmpty { "Trasmetti" }
            val dur = o.optLong("duration", 0) * 1000
            // La locandina si scarica una volta per titolo, poi si rifa' la notifica
            val url = o.optString("poster")
            if (url != posterUrl) {
                posterUrl = url
                poster = null
                if (url.isNotEmpty()) thread(name = "cast-poster") {
                    val b = Posters.bitmap(url)
                    main.post {
                        if (posterUrl != url || b == null) return@post
                        poster = b
                        val now = last ?: return@post
                        update(c, now)
                        if (running) notify(c, now)
                    }
                }
            }
            val meta = MediaMetadataCompat.Builder()
                .putString(MediaMetadataCompat.METADATA_KEY_TITLE, title)
                .putString(MediaMetadataCompat.METADATA_KEY_DISPLAY_TITLE, title)
                .putString(MediaMetadataCompat.METADATA_KEY_ARTIST, line(o))
                .putString(MediaMetadataCompat.METADATA_KEY_DISPLAY_SUBTITLE, line(o))
                .putString(MediaMetadataCompat.METADATA_KEY_ALBUM, "BunkerPlex")
            if (dur > 0) meta.putLong(MediaMetadataCompat.METADATA_KEY_DURATION, dur)
            poster?.let { meta.putBitmap(MediaMetadataCompat.METADATA_KEY_ART, it); meta.putBitmap(MediaMetadataCompat.METADATA_KEY_ALBUM_ART, it) }
            s.setMetadata(meta.build())
            val st = when (o.optString("state")) {
                "playing" -> PlaybackStateCompat.STATE_PLAYING
                "paused" -> PlaybackStateCompat.STATE_PAUSED
                "loading" -> PlaybackStateCompat.STATE_BUFFERING
                else -> PlaybackStateCompat.STATE_STOPPED
            }
            var actions = PlaybackStateCompat.ACTION_PLAY or PlaybackStateCompat.ACTION_PAUSE or
                PlaybackStateCompat.ACTION_PLAY_PAUSE or PlaybackStateCompat.ACTION_STOP or
                PlaybackStateCompat.ACTION_REWIND or PlaybackStateCompat.ACTION_FAST_FORWARD
            if (dur > 0) actions = actions or PlaybackStateCompat.ACTION_SEEK_TO
            if (o.optBoolean("next")) actions = actions or PlaybackStateCompat.ACTION_SKIP_TO_NEXT
            val ps = PlaybackStateCompat.Builder()
                .setActions(actions)
                .setState(st, o.optLong("position", 0) * 1000, if (st == PlaybackStateCompat.STATE_PLAYING) 1f else 0f,
                    SystemClock.elapsedRealtime())
                // Android 13+: i tasti li prende da qui (−10 a sinistra, +30 a destra, poi Interrompi)
                .addCustomAction("back", "−10 s", android.R.drawable.ic_media_rew)
                .addCustomAction("fwd", "+30 s", android.R.drawable.ic_media_ff)
                .addCustomAction("stop", "Interrompi", android.R.drawable.ic_menu_close_clear_cancel)
            s.setPlaybackState(ps.build())
        }

        private fun build(c: Context, o: JSONObject): Notification {
            channel(c)
            val playing = o.optString("state") == "playing"
            val s = session(c)
            val b = NotificationCompat.Builder(c, CHANNEL)
                .setSmallIcon(R.drawable.ic_stat_bp)
                .setColor(0xFF2FE39A.toInt())
                .setContentTitle(o.optString("title").ifEmpty { "Trasmetti" })
                .setContentText(line(o))
                .setSubText("Trasmetti")
                .setLargeIcon(poster)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setSilent(true)
                .setShowWhen(false)
                .setCategory(NotificationCompat.CATEGORY_TRANSPORT)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setContentIntent(openIntent(c))
                .setDeleteIntent(action(c, "noop", 9))
                .addAction(android.R.drawable.ic_media_rew, "−10 s", action(c, "back", 2))
                .addAction(
                    if (playing) android.R.drawable.ic_media_pause else android.R.drawable.ic_media_play,
                    if (playing) "Pausa" else "Riprendi", action(c, "toggle", 3)
                )
                .addAction(android.R.drawable.ic_media_ff, "+30 s", action(c, "fwd", 5))
            if (o.optBoolean("next")) b.addAction(android.R.drawable.ic_media_next, "Episodio dopo", action(c, "next", 6))
            b.addAction(android.R.drawable.ic_menu_close_clear_cancel, "Interrompi", action(c, "stop", 4))
            b.setStyle(
                androidx.media.app.NotificationCompat.MediaStyle()
                    .setMediaSession(s.sessionToken)
                    .setShowActionsInCompactView(0, 1, 2)
            )
            return b.build()
        }

        private fun channel(c: Context) {
            if (Build.VERSION.SDK_INT < 26) return
            val nm = c.getSystemService(NotificationManager::class.java)
            if (nm.getNotificationChannel(CHANNEL) == null) {
                nm.createNotificationChannel(
                    NotificationChannel(CHANNEL, "Trasmetti sulla TV", NotificationManager.IMPORTANCE_LOW).apply {
                        description = "Cosa sta guardando la TV collegata, con pausa, salti e Interrompi"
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
            if (act == "noop") return START_NOT_STICKY
            if (page != null) page(act)
            else if (!running) stopSelf()       // l'app non c'e' piu': la notifica non serve
            return START_NOT_STICKY
        }
        val data = intent?.getStringExtra(EXTRA_DATA)
        val o = data?.let { try { JSONObject(it) } catch (_: Exception) { null } } ?: last
        if (o == null) {
            stopSelf()
            return START_NOT_STICKY
        }
        val note = try { build(this, o) } catch (_: Exception) { null }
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
        awake(this, false)
        super.onDestroy()
    }
}
