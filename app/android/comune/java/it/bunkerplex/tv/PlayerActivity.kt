package it.bunkerplex.tv

import android.app.UiModeManager
import android.content.Context
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Canvas
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.graphics.Color
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.style.ForegroundColorSpan
import android.hardware.display.DisplayManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.util.TypedValue
import android.view.Display
import android.view.GestureDetector
import android.view.Gravity
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.Surface
import android.view.SurfaceView
import android.view.View
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.HorizontalScrollView
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.annotation.OptIn
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.res.ResourcesCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.ForwardingPlayer
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.VideoSize
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.TrackSelectionOverride
import androidx.media3.common.Tracks
import androidx.media3.common.util.UnstableApi
import androidx.media3.common.util.Util
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.datasource.HttpDataSource
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.audio.AudioSink
import androidx.media3.exoplayer.audio.DefaultAudioSink
import androidx.media3.exoplayer.mediacodec.MediaCodecUtil
import androidx.media3.exoplayer.mediacodec.MediaCodecSelector
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.SeekParameters
import androidx.media3.exoplayer.upstream.DefaultBandwidthMeter
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.exoplayer.source.MediaSource
import androidx.media3.exoplayer.trackselection.DefaultTrackSelector
import androidx.media3.exoplayer.upstream.Allocator
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy
import androidx.media3.ui.AspectRatioFrameLayout
import androidx.media3.ui.CaptionStyleCompat
import androidx.media3.ui.PlayerView
import androidx.media3.ui.SubtitleView
import org.json.JSONArray
import org.json.JSONObject
import java.io.FileNotFoundException
import java.io.IOException
import java.util.Locale
import kotlin.concurrent.thread
import kotlin.math.abs as fabs
import kotlin.math.roundToInt

/**
 * Player nativo (ExoPlayer): legge direttamente MKV/MP4 con audio e
 * sottotitoli interni. Se la TV non supporta il formato, chiede al server
 * la conversione al volo.
 */
@OptIn(UnstableApi::class)
class PlayerActivity : AppCompatActivity() {

    companion object {
        /** «Trasmetti» premuto nel player del telefono: {id, at} per la pagina, che apre la scelta della TV. */
        @Volatile var castFrom: String? = null
        /** Il player ha lasciato la visione insieme: la pagina lo dimentica. */
        @Volatile var partyEnded = false
        /** Il server non risponde piu' dov'era: {id, at} per la pagina, che lo ritrova e risponde a found(). */
        @Volatile var onLost: ((String) -> Unit)? = null
        /** Lingua o sottotitoli scelti nel player: {group, what, value} per la pagina, che li ricorda (rememberLang). */
        @Volatile var onLang: ((String) -> Unit)? = null
        /** Il player che aspetta quella risposta. */
        @Volatile var searching: PlayerActivity? = null
        private const val SEARCHING = "Mi ricollego al server…"
    }

    @Volatile
    private lateinit var server: String
    private lateinit var playerView: PlayerView
    private lateinit var titleView: TextView
    private lateinit var osd: TextView
    /** Sulla TV: quanti telefoni fanno da telecomando (Trasmetti) */
    private lateinit var remotesView: TextView
    private var remotesN = 0
    private val hideRemotes = Runnable { if (!shown) remotesView.visibility = View.GONE }
    private val prefs by lazy { getSharedPreferences("bunkerplex", MODE_PRIVATE) }

    private var player: ExoPlayer? = null
    private var data = JSONObject()

    // Letto anche dal thread che scarica il video (vedi 'loadPolicy')
    @Volatile
    private var transcoding = false

    // Qualita' adattiva online: il PC manda un elenco HLS con piu' qualita' ed ExoPlayer
    // sceglie da solo, pezzo per pezzo, quella che la connessione regge (niente attese).
    // La lingua la sceglie il PC (una sola traccia nel flusso), come in conversione.
    private var abrMode = false
    private var abrOff = false         // non e' andata: per questa visione il percorso di sempre
    private var abrName = newName()
    private var abrHeight = 0
    private val quality = Qualita()
    // Quanto va la linea secondo il lettore, partendo dalla velocita' gia' misurata verso il server
    private lateinit var meter: DefaultBandwidthMeter
    // Con che cosa il lettore apre i video, e la memoria in cui li tiene
    private lateinit var sources: MediaSource.Factory
    private lateinit var memory: Allocator
    private var ahead: Prossima? = null        // la puntata dopo, gia' aperta (vedi readyNext)
    private var taken: Prossima? = null        // quella che si guarda, se l'aveva aperta lui
    // Riquadro della qualita' (sempre automatica): ultimo testo mostrato e quando e' partito il video
    private var qualityShown = ""
    private var qualityRes = ""
    private var qualityAt = 0L
    private var openedAt = 0L
    // Online, file che la TV legge e linea che lo regge: l'originale, senza conversione.
    // Si misura una volta per titolo; alla seconda pausa in un minuto si passa all'adattiva.
    private var origMode = false
    private var origOff = false
    private var origFor = -1
    // Qualita' scelta a mano per questa visione: "" automatica, "orig" originale, "720" automatica fino a 720p
    private var qPick = ""
    private var qPickFor = -1
    private var origStalls = mutableListOf<Pair<Long, Long>>()      // (quando, a che punto del video)
    private var settledAt = 0L         // ultimo avvio, salto o pausa: le attese subito dopo sono normali

    // In conversione: true = il PC copia il video cosi' com'e' (la TV lo sa decodificare,
    // andava cambiato solo l'audio o il contenitore). Non impegna il processore del PC.
    private var videoCopy = false
    private var offsetMs = 0L          // in conversione: posizione reale = offset + orologio del player
    private var lateMs = 0L            // ...e di quanto e' prima del punto chiesto (vedi askStart)
    private var pendingSeek = -1L      // salto richiesto ma non ancora eseguito
    private var seekExact = false      // ...nel punto preciso
    private var finished = false

    // In conversione la lingua la sceglie il PC: elenco delle tracce e quella in uso
    private var serverAudio = 0
    private var serverAudios = listOf<String>()
    private var serverTracks = listOf<JSONObject>()

    // La traccia audio scelta in un episodio vale per tutta la serie (per esempio
    // «Italiano 2.0» quando il 5.1 del file e' fatto male): si rimette da sola una
    // volta per episodio.
    private var audioRestored = false
    private var subRestored = false     // idem per la lingua dei sottotitoli

    // In conversione: che audio chiedere al PC. "tv" = l'audio Dolby si copia, DTS e
    // TrueHD diventano AC3 5.1 (alla soundbar arrivano surround e bassi, non stereo);
    // "ac3" = l'audio originale questa TV non lo legge; "aac" = nemmeno l'AC3.
    private var audioOut = "tv"

    // Controllo anti-blocco
    private var lastPos = -1L
    private var lastMoveAt = 0L
    private var readyAt = 0L            // ultima volta che i dati sono bastati per andare
    private var recoveries = 0
    private var recoveredAt = 0L
    private var softRetried = false
    private var endedAt = -1L

    // Opzioni
    private var audioCompat = false     // audio decodificato dall'app invece che dalla TV (vedi suonaDaSola)
    private var vociBuilt = false       // il lettore attuale e' fatto con «Voci chiare»
    private var multiCh = false         // la traccia audio in uso ha 6 canali o piu'
    private var sleepAt = 0L
    private var sleepAtEnd = false
    private var handAt = SystemClock.elapsedRealtime()   // l'ultima volta che qualcuno ha toccato qualcosa
    @Volatile
    private var visible = false
    private var hiddenAt = 0L

    // Comandi a schermo (vedi "Comandi a schermo" piu' sotto)
    private enum class Zone { BAR, ROW, FLOAT }
    private var zone = Zone.BAR
    private var shown = false
    private var lastKeyAt = 0L
    private var rowAt = 0
    private var floatAt = 0
    private var holdSeekAt = 0L
    private var seekArrow = ""
    private lateinit var controls: LinearLayout
    private lateinit var shade: View
    private lateinit var bar: Bar
    private lateinit var stateIcon: TextView
    private lateinit var remainView: TextView
    private lateinit var scrubLabel: TextView
    // Com'e' il video nel punto dove si sta andando (vedi "Anteprima")
    private lateinit var scrubFrame: ImageView
    private var scrubbing = false
    private var frameAt = -1L
    private var frameBusy = false
    private var frameBad = 0
    private lateinit var episodeView: TextView
    private lateinit var qualityView: TextView
    private lateinit var subRow: LinearLayout
    private lateinit var row: LinearLayout
    private lateinit var barFrame: FrameLayout

    /** Telefono o tablet: niente telecomando, i comandi si usano col dito (vedi "Tocco"). */
    private val touch by lazy {
        !((getSystemService(UI_MODE_SERVICE) as? UiModeManager)?.currentModeType == Configuration.UI_MODE_TYPE_TELEVISION ||
            packageManager.hasSystemFeature(PackageManager.FEATURE_LEANBACK) ||
            packageManager.hasSystemFeature("amazon.hardware.fire_tv"))
    }
    private val rowActions = mutableListOf<() -> Unit>()
    private lateinit var floatWrap: LinearLayout
    private lateinit var nextInfo: TextView
    private lateinit var skipBtn: Pill
    private lateinit var creditsBtn: Pill
    private lateinit var nextBtn: Pill

    // Sigle dell'episodio (secondi; 0 = non c'e' o non si sa)
    private var introS = 0.0
    private var introE = 0.0
    private var creditsS = 0.0
    private var recapS = 0.0            // riassunto «Nelle puntate precedenti»
    private var recapE = 0.0
    private var skipEnd = 0.0           // dove porta il bottone «Salta» che si vede adesso
    private var introDismissed = false
    private var card = 0                // scheda del prossimo episodio: 0 no, 1 titoli di coda, 2 fine video
    private var cardDismissed = false
    private var cardElapsed = 0L
    private var cardTickAt = 0L
    private var marksTries = 0

    private val handler = Handler(Looper.getMainLooper())
    private val uiTick = object : Runnable {
        override fun run() {
            handler.postDelayed(this, 250)
            refresh()
        }
    }
    private val ticker = object : Runnable {
        override fun run() {
            report(false)
            handler.postDelayed(this, 10_000)
        }
    }
    private val hideOsd = Runnable { osd.visibility = View.GONE }
    private val applySeek = Runnable {
        val target = pendingSeek
        pendingSeek = -1
        if (target >= 0) {
            partyAct("seek", target)        // insieme: vale per tutti
            goTo(target, seekExact || partyOn)
        }
        seekExact = false
    }

    /** Ogni secondo: spegnimento automatico e ripartenza se il video resta fermo. */
    private val watchdog = object : Runnable {
        override fun run() {
            handler.postDelayed(this, 1000)
            val p = player ?: return
            val now = SystemClock.elapsedRealtime()
            if (sleepAt in 1..now) {
                sleepAt = 0
                stopParty()              // insieme a qualcuno: gli altri vanno avanti
                p.pause()
                showControls(Zone.BAR)
                Toast.makeText(this@PlayerActivity, "Spegnimento automatico: video in pausa", Toast.LENGTH_LONG).show()
            }
            val pos = p.currentPosition
            val state = p.playbackState
            val waiting = gone || !p.playWhenReady || state == Player.STATE_ENDED || state == Player.STATE_IDLE ||
                pendingSeek >= 0 || finished
            if (waiting || pos != lastPos) {
                if (pos != lastPos && recoveries > 0 && now - recoveredAt > 30_000) {
                    recoveries = 0
                    softRetried = false
                }
                if (waiting) settledAt = now
                lastPos = pos
                lastMoveAt = now
                return
            }
            // Dovrebbe andare ma e' fermo: in caricamento si aspetta di piu' (la conversione
            // su un PC lento ci mette a partire); se invece risulta "pronto" e non avanza,
            // di solito e' l'uscita audio della TV rimasta bloccata. Se andava bene da un po' si aspetta
            // poco; subito dopo un avvio, un salto o una pausa la TV puo' metterci qualche secondo.
            val stuckReady = state == Player.STATE_READY
            val limit = when {
                !stuckReady -> if (transcoding || abrMode) 45_000L else 20_000L
                lastMoveAt - maxOf(settledAt, readyAt) > 5_000 -> 3_000L
                else -> 6_000L
            }
            if (now - lastMoveAt < limit) return
            lastMoveAt = now
            playlog("Fermo da ${limit / 1000} s", recoveries >= 3)
            if (recoveries >= 3) {
                p.pause()
                showControls(Zone.BAR)
                showOsd("Il video non riparte: premi OK per riprovare", 6000)
                recoveries = 0
                return
            }
            recoveries++
            recoveredAt = now
            showOsd("Riprendo la riproduzione…", 2500)
            if (stuckReady && !audioCompat) {
                audioCompat = true          // solo per questa visione. Riaprirlo con la stessa uscita non serve (TCL, 23 e 26/12/2026)
                rebuildPlayer()
            } else if (stuckReady) {
                reopen(realPosition(), transcoding)
            } else {
                locate({ reopen(realPosition(), transcoding) })
            }
        }
    }

    // ---- Il server, quando cambia qualcosa
    // Puo' non rispondere piu' dove rispondeva: si e' usciti di casa, il suo indirizzo pubblico si e'
    // spento, si sta riavviando. Dove risponda adesso lo sa trovare la pagina, come per tutto il resto
    // (raggiungere.js): il player glielo chiede, va avanti con quello che ha e riprende da dove dice lei.

    private var asking = false
    private var gone = false                        // qui non risponde: finche' non lo si ritrova non si apre niente
    private var lostAt = 0L                         // da quando il video non riparte: dopo 90 secondi si lascia
    private var ifHere: (() -> Unit)? = null
    private var ifFound: (() -> Unit)? = null
    private fun idle() = player?.playbackState == Player.STATE_IDLE
    private fun starved() = idle() || player?.playbackState == Player.STATE_BUFFERING

    /** Il server c'e' ancora? Allora `here`. Se no lo si fa ritrovare: poi `found`, o il video riparte da li'. */
    private fun locate(here: (() -> Unit)? = null, found: (() -> Unit)? = null) {
        if (here != null) ifHere = here
        if (found != null) ifFound = found
        if (asking || gone) return
        asking = true
        val base = server
        thread {
            val answers = Net.isBunkerPlex(base, 3000)
            runOnUiThread {
                asking = false
                if (player == null || isFinishing) return@runOnUiThread
                if (!answers) { askPage(true); return@runOnUiThread }
                val go = ifHere
                ifHere = null
                ifFound = null
                go?.invoke()
            }
        }
    }

    /** Lo si chiede alla pagina, una volta sola. notHere: dov'era non risponde, prima si aspetta lei. */
    private fun askPage(notHere: Boolean) {
        if (!notHere && onLost == null) return          // la pagina e' caduta, e qui il server risponde
        if (notHere) {
            gone = true
            if (server.startsWith("https://")) Net.lost = server
        }
        if (starved() || ifFound != null) showOsd(SEARCHING, 90_000)
        if (searching === this) return
        searching = this
        val now = SystemClock.elapsedRealtime()
        if (lostAt == 0L) lostAt = now
        handler.postDelayed(noAnswer, if (onLost == null) 0 else maxOf(0, lostAt + 90_000 - now))      // (la pagina cerca per 75 secondi)
        onLost?.invoke(JSONObject().put("id", data.optInt("id")).put("at", realPosition() / 1000.0).toString())
    }

    private val noAnswer = Runnable {
        found(server, JSONObject().put("error", "Il PC non risponde: controlla che sia acceso e riprova"))
    }

    private fun stopSearching() {
        ifHere = null
        ifFound = null
        if (searching !== this) return
        searching = null
        gone = false
        Net.lost = ""
        handler.removeCallbacks(noAnswer)
    }

    /** La pagina ha ritrovato il server, e questo e' il video da li'. O non si puo' riprendere (error). */
    fun found(base: String, d: JSONObject) = runOnUiThread {
        if (searching !== this || player == null || isFinishing) return@runOnUiThread
        val go = ifFound
        val stopped = idle() || ifHere != null
        val waits = stopped || gone && starved()
        stopSearching()
        hideOsd.run()
        val id = data.optInt("id")
        when {
            d.has("error") -> {
                lostAt = 0
                if (stopped || go != null) quit(d.optString("error"))       // (se no il video va)
            }
            base == server && !waits && go == null -> {
                lostAt = 0
                if (pendingSeek >= 0) handler.post(applySeek)
            }
            else -> {
                if (base != server) { recoveries = 0; dropNext() }
                server = base
                d.optString("session").let { if (it.isNotEmpty()) Net.session = it }
                abrOff = false          // la linea e' un'altra: la qualita' si sceglie di nuovo
                origOff = false
                origFor = -1
                if (go != null) go()
                else if (d.optInt("id") == id) { data = d; rebuildPlayer() }
                else playNext(id, realPosition(), "Riprendo la riproduzione…", true)     // intanto era cambiato episodio
            }
        }
    }

    /** Cambia la rete (si esce di casa, o si rientra): il server ora puo' rispondere da un'altra parte. */
    private val netWatch = object : ConnectivityManager.NetworkCallback() {
        private var was: Network? = null
        override fun onAvailable(network: Network) {
            val changed = was != null && was != network
            was = network
            if (changed) handler.post {
                Net.setLine(server, 0)          // di questa linea non si sa niente
                if (visible) askPage(false)
            }
        }
    }
    private val networks by lazy { getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager }

    private fun quit(message: String) {
        Toast.makeText(this, message, Toast.LENGTH_LONG).show()
        finish()
    }

    /** Il flusso convertito non si puo' riprendere "dal byte X": se cade si riapre
     *  dal punto giusto (lo fa onPlayerError), senza i tentativi automatici che
     *  farebbero rifare al PC tutta la conversione dall'inizio. */
    private val loadPolicy = object : DefaultLoadErrorHandlingPolicy() {
        override fun getRetryDelayMsFor(loadErrorInfo: LoadErrorHandlingPolicy.LoadErrorInfo): Long {
            // Il video va avanti con quello che e' gia' arrivato: intanto si guarda se il server c'e' ancora
            val e = loadErrorInfo.exception
            if (e is HttpDataSource.HttpDataSourceException && e !is HttpDataSource.InvalidResponseCodeException)
                handler.post { if (visible) locate() }
            // Sottotitoli che il server non ha piu': riprovando, anche il video restava fermo ad aspettarli
            val gone = e is HttpDataSource.InvalidResponseCodeException && e.responseCode < 500 &&
                "subs/" in e.dataSpec.uri.path.orEmpty()
            if (gone) handler.post { if (visible) showOsd("Questi sottotitoli non si leggono", 3000) }
            return if (transcoding || gone) C.TIME_UNSET else super.getRetryDelayMsFor(loadErrorInfo)
        }

        override fun getMinimumLoadableRetryCount(dataType: Int): Int =
            if (transcoding) 0 else super.getMinimumLoadableRetryCount(dataType)
    }

    /** Quello che vedono i comandi a schermo: posizione e durata vere anche in
     *  conversione (dove il flusso riparte da zero a ogni salto) e salti raggruppati. */
    private inner class Front(p: ExoPlayer) : ForwardingPlayer(p) {
        private fun shown(inner: Long): Long =
            if (pendingSeek >= 0) pendingSeek else if (transcoding) offsetMs + inner else inner

        override fun getAvailableCommands(): Player.Commands {
            val commands = super.getAvailableCommands()
            if (!transcoding) return commands
            return commands.buildUpon()
                .remove(Player.COMMAND_GET_TIMELINE)
                .addAll(Player.COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM, Player.COMMAND_SEEK_BACK, Player.COMMAND_SEEK_FORWARD)
                .build()
        }

        override fun isCommandAvailable(command: Int): Boolean = availableCommands.contains(command)
        override fun isCurrentMediaItemSeekable(): Boolean = transcoding || super.isCurrentMediaItemSeekable()
        override fun getCurrentPosition(): Long = shown(super.getCurrentPosition())
        override fun getContentPosition(): Long = shown(super.getContentPosition())
        override fun getBufferedPosition(): Long =
            if (transcoding) offsetMs + super.getBufferedPosition() else super.getBufferedPosition()

        override fun getContentBufferedPosition(): Long =
            if (transcoding) offsetMs + super.getContentBufferedPosition() else super.getContentBufferedPosition()

        override fun getDuration(): Long = if (transcoding) knownDuration() else super.getDuration()
        override fun getContentDuration(): Long = if (transcoding) knownDuration() else super.getContentDuration()
        override fun seekTo(positionMs: Long) = seekAbs(positionMs, null)
        override fun seekTo(mediaItemIndex: Int, positionMs: Long) = seekAbs(positionMs, null)
        override fun seekBack() = seekBy(-stepBack())
        override fun seekForward() = seekBy(stepForward())

        private fun knownDuration(): Long = durationMs().let { if (it > 0) it else C.TIME_UNSET }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Android puo' aver chiuso l'app mentre stava sotto le altre: si torna al punto dov'era, in pausa
        val from = savedInstanceState ?: intent.extras
        val base = from?.getString("server")
        if (base == null) {
            finish()
            return
        }
        server = base
        val first = JSONObject(from.getString("data") ?: "{}")
        first.optString("session").let { if (it.isNotEmpty()) Net.session = it }
        audioCompat = prefs.getBoolean("p_audio_app", suonaDaSola())
        if (touch) {
            // Sul telefono il video si guarda in orizzontale e a tutto schermo
            requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
            immersive()
        }
        buildLayout()
        buildPlayer(first)

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() = onBack()
        })

        open(first, null, false)
        if (savedInstanceState != null) player?.pause()
        showControls(Zone.BAR)        // all'avvio titolo ed episodio, poi si nascondono da soli
        castId = first.optString("cast_id")
        castName = first.optString("cast_name").ifBlank { "TV" }
        castHome = first.optBoolean("cast_home", true)
        castCloud = first.optString("cast_cloud")
        castAuth = first.optString("cast_auth")
        castSid = first.optString("cast_sid")
        startCastLink()
        startParty(first.optJSONObject("party"))
        if (Build.VERSION.SDK_INT >= 24) networks.registerDefaultNetworkCallback(netWatch)
        thread {
            LastEnd.take(this, base)?.let { (id, why) ->
                Net.postAsync("$base/api/playlog/$id", JSONObject().put("error", why).put("device", device).toString())
            }
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        if (player == null) return
        outState.putString("server", server)
        outState.putString("data", data.put("start", realPosition() / 1000.0).toString())
    }

    // ---- Guardare insieme: con un amico, a distanza. Ogni secondo e mezzo il player dice alla
    // sala (servizio account) dove si trova e si mette come lei: stesso episodio, play o pausa,
    // stesso punto. I comandi di qui valgono per tutti. (La stessa logica del player web.)

    /** Dove si e' in un certo istante: chi lo manda ci aggiunge il tempo passato da allora. */
    private class PartySnap(val item: Int, val pos: Long, val state: String, val at: Long)

    private var partyUrl = ""
    private var partyAuth = ""
    private var partyMe = 0
    @Volatile private var partyVer = 0
    @Volatile private var partyOn = false
    @Volatile private var partySnap = PartySnap(0, 0L, "loading", 0L)
    private val partyBusy = java.util.concurrent.atomic.AtomicInteger()   // comandi di qui senza ancora risposta
    private var partyNames = listOf<String>()
    // La sala all'ultima risposta: a che punto era, quando, e se il suo orologio corre
    private var roomPos = 0L
    private var roomAt = 0L
    private var roomRuns = false
    // Per raggiungere gli altri si mira piu' avanti di quanto ci mette il video a ripartire
    // da un altro punto (partyLag); chi e' pronto prima li aspetta (partyWaits)
    private var partyLag = 2000L
    private var partyJumpAt = 0L
    private var partyAim = false
    private var partyWaits = false
    private var partyStill = -1L

    private val partyTick = object : Runnable {
        override fun run() {
            partySnap = partyState()
            handler.postDelayed(this, 1000)
        }
    }
    private val partyGo = Runnable { partyWaits = false; if (partyOn) player?.play() }

    private fun partyState(): PartySnap {
        val p = player
        val state = when {
            p == null || pendingSeek >= 0 || finished -> "loading"
            !p.playWhenReady -> "paused"
            p.playbackState == Player.STATE_READY -> "playing"
            else -> "loading"
        }
        return PartySnap(data.optInt("id"), realPosition(), state, SystemClock.elapsedRealtime())
    }

    private fun startParty(o: JSONObject?) {
        if (o == null || partyOn) return
        partyUrl = o.optString("url")
        partyAuth = o.optString("auth")
        partyMe = o.optInt("me")
        partyVer = o.optInt("ver")
        if (partyUrl.isEmpty()) return
        partyOn = true
        partyAim = true
        partySnap = partyState()
        handler.post(partyTick)
        thread {
            while (partyOn) {
                try {
                    val s = partySnap
                    val sent = SystemClock.elapsedRealtime()
                    val pos = s.pos + if (s.state == "playing") sent - s.at else 0L
                    val body = JSONObject().put("item", s.item).put("pos", pos / 1000.0).put("state", s.state).put("ver", partyVer)
                    val res = JSONObject(Net.post("$partyUrl/tick", body.toString(), 8000, partyAuth))
                    val at = (sent + SystemClock.elapsedRealtime()) / 2
                    runOnUiThread { partyApply(res, at) }
                    Thread.sleep(1500)
                } catch (e: Exception) {
                    if (e is java.io.FileNotFoundException || (e.message ?: "").contains(" 403")) {
                        partyOn = false
                        runOnUiThread { pace(0); showOsd("La visione insieme è finita", 3000) }
                        PlayerActivity.partyEnded = true
                        break
                    }
                    try { Thread.sleep(4000) } catch (_: InterruptedException) { }
                }
            }
        }
    }

    private fun partyVerb(r: JSONObject): String = when (r.optString("act")) {
        "pause" -> "ha messo in pausa"
        "play" -> "ha fatto ripartire"
        "seek" -> "è andato a " + format((r.optDouble("pos") * 1000).toLong())
        "item" -> "è passato a " + r.optString("title") + r.optString("subtitle").let { if (it.isEmpty()) "" else " · $it" }
        else -> ""
    }

    private fun partyApply(r: JSONObject, at: Long) {
        val p = player ?: return
        if (!partyOn || isFinishing || !visible) return
        // Chi entra e chi esce
        val members = r.optJSONArray("members") ?: JSONArray()
        val names = (0 until members.length()).map { members.getJSONObject(it) }.filter { !it.optBoolean("me") }.map { it.optString("name") }
        names.filter { it !in partyNames }.forEach { showOsd("$it guarda con te", 2500) }
        partyNames.filter { it !in names }.forEach { showOsd("$it ha smesso di guardare", 2500) }
        partyNames = names
        // Una risposta di prima dell'ultimo comando dato qui non vale
        val ver = r.optInt("ver")
        if (ver < partyVer || partyBusy.get() > 0) return
        val fresh = ver > partyVer
        partyVer = ver
        val playing = r.optBoolean("playing")
        roomPos = (r.optDouble("pos") * 1000).toLong()
        roomAt = at
        roomRuns = playing && !r.optBoolean("hold")
        val mine = r.optInt("by") == partyMe
        if (r.optInt("item") != data.optInt("id")) {
            if (!fresh) return
            // Un altro episodio per tutti: si apre qui, dal punto della sala
            report(false)
            finished = true
            hideCard()
            p.pause()
            playNext(r.optInt("item"), roomPos, if (mine) "Avvio il successivo" else r.optString("by_name") + " " + partyVerb(r), true)
            return
        }
        if (fresh) {
            handler.removeCallbacks(partyGo)
            partyWaits = false
            if (!mine) showOsd(r.optString("by_name") + " " + partyVerb(r), 2500)
        }
        if (partyWaits || finished || pendingSeek >= 0) return
        val now = SystemClock.elapsedRealtime()
        if (!playing) {
            partyAim = false
            if (p.playWhenReady) p.pause()
            // Sullo stesso fotogramma (un video convertito va riaperto: solo se il punto e' un altro)
            if (roomPos != partyStill && away(roomPos) > (if (transcoding) 3000 else 300)) {
                partyStill = roomPos
                goTo(roomPos, true)
            }
            return
        }
        partyStill = -1
        if (!p.playWhenReady) { lastMoveAt = now; p.play() }
        // «lead»: l'orologio della sala segue questo video. «partyAim»: si sta ancora aprendo
        if (r.optBoolean("lead")) { pace(0); return }
        if (partyAim && !fresh) return
        val behind = roomNow() - realPosition()
        val far = away(roomNow()) > 3000
        when {
            // Il punto e' gia' arrivato: ci si va senza interruzioni
            !transcoding && behind > 1500 && p.bufferedPosition > roomNow() + 1000 -> goTo(roomNow(), true)
            // Lontani: subito dopo un comando o appena aperto, poi al massimo ogni 12 secondi
            far && (fresh || partyJumpAt == 0L || now - partyJumpAt > 12_000) -> {
                partyJumpAt = now
                partyAim = true
                goTo(roomNow() + if (roomRuns) partyLag else 0L, true)
            }
            !far -> { pace(behind); partyWait() }
        }
    }

    private fun roomNow() = roomPos + if (roomRuns) SystemClock.elapsedRealtime() - roomAt else 0L

    /** Quanto si e' lontani da un punto. Un video copiato non ci arriva preciso: vale anche quello chiesto. */
    private fun away(ms: Long): Long {
        val gap = ms - realPosition()
        return minOf(kotlin.math.abs(gap), kotlin.math.abs(gap - lateMs))
    }

    /** Un video convertito non ha salti precisi: resta indietro di qualche secondo, e li recupera
     *  andando un filo piu' svelto, senza perdere una battuta. */
    private fun pace(behind: Long) {
        val speed = if (transcoding && behind > 400) 1.05f else if (behind < 150) 1f else return
        player?.let { if (it.playbackParameters.speed != speed) it.setPlaybackSpeed(speed) }
    }

    /** Il video e' pronto, appena aperto o dopo un salto per raggiungere gli altri. */
    private fun partyReady() {
        if (!partyOn || !partyAim) return
        partyAim = false
        if (partyJumpAt > 0) partyLag = (SystemClock.elapsedRealtime() - partyJumpAt).coerceAtMost(15_000)
        partyWait()
    }

    /** Chi e' piu' avanti degli altri li aspetta. */
    private fun partyWait() {
        val p = player ?: return
        val early = if (roomRuns) realPosition() - roomNow() else 0L
        if (early !in 500..15_000 || !p.playWhenReady || partyBusy.get() > 0) return
        partyWaits = true
        p.pause()
        showOsd("Mi metto pari con gli altri…", early)
        handler.postDelayed(partyGo, early)
    }

    /** Un comando di qui: vale per tutti. */
    private fun partyAct(act: String, posMs: Long, item: JSONObject? = null) {
        if (!partyOn) return
        partyBusy.incrementAndGet()
        val b = JSONObject().put("act", act).put("pos", posMs / 1000.0)
        // Dopo un salto il video resta com'era: va, o in pausa
        if (act == "seek") b.put("playing", partyWaits || player?.playWhenReady == true)
        if (item != null) b.put("item", item.optInt("id")).put("title", item.optString("title")).put("subtitle", item.optString("subtitle"))
        val url = partyUrl
        val auth = partyAuth
        thread {
            try {
                val v = JSONObject(Net.post("$url/act", b.toString(), 8000, auth)).optInt("ver")
                if (v > partyVer) partyVer = v
            } catch (_: Exception) {
            } finally {
                partyBusy.decrementAndGet()
            }
        }
    }

    private fun stopParty() {
        if (!partyOn) return
        partyOn = false
        pace(0)
        handler.removeCallbacks(partyTick)
        Net.postAsync("$partyUrl/leave", "{}", partyAuth)
        PlayerActivity.partyEnded = true
    }

    // ---- Guarda su: dal telefono si comanda questo player
    // Il player si fa vivo col server ogni paio di secondi: dice cosa sta guardando e a
    // che punto (la barra-telecomando del telefono lo mostra) e prende i comandi
    // (pausa, salto, stop, un altro titolo). La ripresa la salva lui, come sempre.

    private val lanIp by lazy { Net.lanIp() }
    private var castId = ""
    private var castName = "TV"
    private var castHome = true         // fuori casa, o sul server di un altro, il server non ha comandi per questa TV
    @Volatile private var castSnap = "{}"
    @Volatile private var castOn = false
    // Anche col servizio account: i telefoni dello stesso account la comandano da ovunque. Qui la
    // chiamata aspetta i comandi (il servizio regge un numero limitato di chiamate al giorno); se
    // intanto cambia qualcosa se ne fa una nuova: vale l'ultima, quella di prima torna a mani vuote
    private var castCloud = ""
    private var castAuth = ""
    private var castSid = ""
    private var castTold: JSONObject? = null      // cosa dice l'ultima chiamata, e da quando
    private var castToldAt = 0L
    private var castNext = 0L                     // quando rifarla, se non cambia niente

    private val castTick = object : Runnable {
        override fun run() {
            val now = castState()
            castSnap = now.toString()
            if (castCloud.isNotEmpty() && visible && (castChanged(now) || SystemClock.elapsedRealtime() >= castNext)) castTell(now)
            handler.postDelayed(this, 1000)
        }
    }

    private fun castChanged(now: JSONObject): Boolean {
        val told = castTold ?: return true
        val gone = if (told.optString("state") == "playing") (SystemClock.elapsedRealtime() - castToldAt) / 1000.0 else 0.0
        val there = told.optDouble("position") + gone * (player?.playbackParameters?.speed ?: 1f)
        return Math.abs(now.optDouble("position") - there) > 3 ||
            listOf("item", "state", "audio", "sub", "volume", "audios", "subs").any { now.optString(it) != told.optString(it) }
    }

    private fun castTell(me: JSONObject) {
        val asked = SystemClock.elapsedRealtime()
        castTold = me
        castToldAt = asked
        castNext = Long.MAX_VALUE
        thread {
            val pause = try {
                castCommands(JSONObject(Net.post("$castCloud?wait=15", me.toString(), 25000, castAuth)))
                if (SystemClock.elapsedRealtime() - asked < 1000) 1500 else 0
            } catch (_: Exception) {
                5000
            }
            runOnUiThread { if (castTold === me) castNext = SystemClock.elapsedRealtime() + pause }
        }
    }

    private fun castState(): JSONObject {
        val p = player
        val state = when {
            p == null || isFinishing -> "stopped"
            // Tra un episodio e l'altro (scheda dei titoli di coda, caricamento) non e' finito
            finished || p.playbackState == Player.STATE_ENDED -> "loading"
            p.playbackState != Player.STATE_READY -> if (p.playWhenReady) "loading" else "paused"
            p.playWhenReady -> "playing"
            else -> "paused"
        }
        val out = JSONObject().put("id", castId).put("name", castName).put("source", "player")
            .put("state", state).put("item", data.optInt("id"))
            .put("position", realPosition() / 1000.0).put("duration", durationMs() / 1000.0)
            .put("title", data.optString("title")).put("subtitle", data.optString("subtitle"))
            .put("ip", lanIp).put("sid", castSid)
        // Lingue, sottotitoli e volume: il telecomando sul telefono li mostra e li cambia
        try {
            if (transcoding || abrMode) {
                out.put("audios", JSONArray(serverAudios)).put("audio", serverAudio)
            } else {
                val audios = trackList(C.TRACK_TYPE_AUDIO)
                out.put("audios", JSONArray(audios.map { it.label }))
                    .put("audio", audios.indexOfFirst { it.selected }.coerceAtLeast(0))
            }
            val texts = trackList(C.TRACK_TYPE_TEXT)
            out.put("subs", JSONArray(texts.map { it.label }))
                .put("sub", texts.indexOfFirst { it.selected })
            val am = getSystemService(AUDIO_SERVICE) as AudioManager
            val max = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC).coerceAtLeast(1)
            out.put("volume", am.getStreamVolume(AudioManager.STREAM_MUSIC) * 100 / max)
        } catch (_: Exception) { }
        return out
    }

    /** Volume della TV dal telefono: 'by' in centesimi (almeno un passo). */
    private fun castVolume(by: Int) {
        val am = getSystemService(AUDIO_SERVICE) as AudioManager
        val max = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC).coerceAtLeast(1)
        val now = am.getStreamVolume(AudioManager.STREAM_MUSIC)
        var step = by * max / 100
        if (step == 0 && by != 0) step = if (by > 0) 1 else -1
        am.setStreamVolume(AudioManager.STREAM_MUSIC, (now + step).coerceIn(0, max), AudioManager.FLAG_SHOW_UI)
    }

    /** Lingua o sottotitoli scelti dal telefono (per posizione nell'elenco mandato). */
    private fun castTrack(audio: Boolean, i: Int) {
        val name = if (audio) chooseAudio(i) else chooseSub(i) ?: "Sottotitoli disattivati"
        if (name != null) showOsd(name, 2500)
        castSnap = castState().toString()
    }

    private fun startCastLink() {
        if (castId.isEmpty() || castOn) return
        castOn = true
        castSnap = castState().toString()
        castTold = null
        handler.post(castTick)
        if (castHome) castLoop()
    }

    private fun castCommands(res: JSONObject) {
        val cmds = res.optJSONArray("commands") ?: return
        if (cmds.length() > 0) runOnUiThread { for (i in 0 until cmds.length()) castCommand(cmds.getJSONObject(i)) }
    }

    private fun castLoop() {
        thread {
            while (castOn) {
                try {
                    // Nascosto (un'altra app, la TV in standby) non si comanda
                    if (!visible) { Thread.sleep(500); continue }
                    val res = JSONObject(Net.post(api("/api/cast/app/poll"), castSnap, 8000))
                    val n = res.optInt("remotes", remotesN)
                    if (n != remotesN) runOnUiThread { showRemotes(n) }
                    castCommands(res)
                    Thread.sleep(300)
                } catch (_: Exception) {
                    try { Thread.sleep(3000) } catch (_: InterruptedException) { }
                }
            }
        }
    }

    /** Un telefono si collega o se ne va: per qualche secondo (e con i comandi aperti)
     *  si vede quanti telefoni fanno da telecomando. */
    private fun showRemotes(n: Int) {
        remotesN = n
        handler.removeCallbacks(hideRemotes)
        if (n <= 0) {
            remotesView.visibility = View.GONE
            return
        }
        remotesView.text = if (n == 1) "1 telefono collegato" else "$n telefoni collegati"
        remotesView.visibility = View.VISIBLE
        handler.postDelayed(hideRemotes, 6000)
    }

    private fun castCommand(c: JSONObject) {
        val p = player ?: return
        if (isFinishing) return
        onUserInteraction()
        when (c.optString("cmd")) {
            "pause" -> { if (p.playWhenReady) togglePlay(); showControls(Zone.BAR) }
            "play" -> if (!p.playWhenReady) togglePlay()
            "seek" -> { jumpTo((c.optDouble("to", 0.0) * 1000).toLong()); showControls(Zone.BAR) }
            "stop" -> { report(false); finish() }
            "volume" -> castVolume(c.optInt("by"))
            "audio" -> castTrack(true, c.optInt("i"))
            "sub" -> castTrack(false, c.optInt("i", -1))
            "load" -> {
                val item = c.optInt("item")
                if (item <= 0) return
                report(false)
                finished = true
                hideCard()
                p.pause()
                playNext(item, (c.optDouble("at", 0.0) * 1000).toLong(), "Arriva dal telefono")
            }
        }
    }

    private fun stopCastLink() {
        if (!castOn) return
        castOn = false
        handler.removeCallbacks(castTick)
        // Ultimo segnale: il player si chiude (sul telefono la trasmissione finisce)
        val last = JSONObject(castSnap).put("state", "stopped").put("wait", 0).toString()
        if (castHome) Net.postAsync(api("/api/cast/app/poll"), last)
        if (castCloud.isNotEmpty()) Net.postAsync(castCloud, last, castAuth)
    }

    /** La linea fino al server (kbit/s, 0 = non si sa). Quella misurata dalla pagina vale una volta sola: poi si misura qui. */
    private fun lineKbps(d: JSONObject): Int {
        val page = d.optInt("line_kbps")
        d.remove("line_kbps")
        if (page > 0 && Net.line(server) == 0) Net.setLine(server, page)
        return Net.line(server)
    }

    private fun buildPlayer(d: JSONObject) {
        // Prima i decodificatori della TV (video 4K/HDR in hardware, audio che conosce);
        // per l'audio che la TV non conosce subentra quello interno all'app.
        // "Audio compatibile": l'audio lo decodifica sempre l'app, anche il Dolby e il DTS
        // che andrebbero alla TV cosi' com'e'. Acceso da solo dove non c'e' un impianto a cui
        // mandarli interi: su qualche TV quell'uscita si inceppa dopo una pausa (TCL, 23 e 26/12/2026).
        // "Dolby Vision: No": i video DV (profilo 8, con base HDR10) vanno al normale
        // decodificatore HEVC. Su alcune TV il DV di un film 2,40:1 mostra strisce
        // velate/strappate sotto la banda nera (Seven, 06/12/2026): in HDR10 no.
        val noDv = prefs.getBoolean("p_no_dv", false)
        val selector = MediaCodecSelector { mime, secure, tunneling ->
            if (noDv && mime == MimeTypes.VIDEO_DOLBY_VISION) emptyList()
            else MediaCodecUtil.getDecoderInfos(mime, secure, tunneling)
        }
        // Dalle casse della TV, e con "Voci chiare", il 5.1 diventa stereo nell'app (InStereo).
        val voci = vociOn(d)
        vociBuilt = voci
        val stereo = voci || (audioCompat && suonaDaSola())
        val renderers = object : DefaultRenderersFactory(this@PlayerActivity) {
            override fun buildAudioSink(context: Context, enableFloatOutput: Boolean, enableAudioTrackPlaybackParams: Boolean): AudioSink? {
                if (!stereo) return super.buildAudioSink(context, enableFloatOutput, enableAudioTrackPlaybackParams)
                    ?.let { StereoDecodificato(it) }
                // Senza Context: niente passthrough, all'uscita va solo audio gia' decodificato
                @Suppress("DEPRECATION")
                return DefaultAudioSink.Builder()
                    .setAudioProcessors(arrayOf(InStereo(voci)))
                    .setEnableAudioTrackPlaybackParams(enableAudioTrackPlaybackParams)
                    .build()
            }
        }
            .setMediaCodecSelector(selector)
            .setEnableDecoderFallback(true)
            .setExtensionRendererMode(
                if (audioCompat || voci) DefaultRenderersFactory.EXTENSION_RENDERER_MODE_PREFER
                else DefaultRenderersFactory.EXTENSION_RENDERER_MODE_ON
            )
        // Partenza e ripresa dopo un salto appena c'e' un secondo di video pronto,
        // poi fino a un minuto di scorta (utile con i 4K su Wi-Fi). La scorta non supera
        // mai un terzo della memoria dell'app: con i 4K molto pesanti la riempiva
        // tutta e la TV si piantava. Restano in memoria anche gli ultimi 20 secondi
        // gia' visti, cosi' tornare un po' indietro e' immediato.
        val budget = (Runtime.getRuntime().maxMemory() / 3).coerceIn(24L shl 20, 160L shl 20).toInt()
        val load = DefaultLoadControl.Builder()
            .setBufferDurationsMs(20_000, 60_000, 1_000, 2_500)
            .setTargetBufferBytes(budget)
            .setBackBuffer(20_000, true)
            .build()
        memory = load.allocator
        // La conversione su un PC lento puo' metterci un po' a mandare i primi dati. Un file cosi' com'e' no: se dopo
        // una pausa il collegamento e' morto lo si rifa' finche' c'e' scorta (20 secondi), senza che il video si fermi
        val http = DefaultHttpDataSource.Factory().setConnectTimeoutMs(10_000).setTransferListener(quality)
        val wire = DataSource.Factory {
            http.setReadTimeoutMs(if (transcoding || abrMode) 30_000 else 10_000).createDataSource()
        }
        // Il video arriva solo a chi e' entrato con un account: si usa il suo gettone
        if (Net.session.isNotEmpty()) http.setDefaultRequestProperties(mapOf("X-BP-Session" to Net.session))
        sources = DefaultMediaSourceFactory(DefaultDataSource.Factory(this, wire))
            .setLoadErrorHandlingPolicy(loadPolicy)
            // Sottotitoli ASS degli anime: senza i disegni, che apparivano come "m 0 0 l..."
            .setSubtitleParserFactory(AssDrawingsFilter())
        val line = lineKbps(d)
        meter = DefaultBandwidthMeter.Builder(this).apply { if (line > 0) setInitialBitrateEstimate(line * 1000L) }.build()
        val p = ExoPlayer.Builder(this, renderers)
            .setMediaSourceFactory(sources)
            .setTrackSelector(DefaultTrackSelector(this, quality))
            .setLoadControl(load)
            .setBandwidthMeter(meter)
            .build()
        p.setAudioAttributes(
            AudioAttributes.Builder()
                .setUsage(C.USAGE_MEDIA)
                .setContentType(C.AUDIO_CONTENT_TYPE_MOVIE)
                .build(),
            true
        )
        // La frequenza dello schermo la decide matchRefresh: Media3 la chiederebbe solo
        // "se senza schermo nero", e sulle TV non succede mai
        p.videoChangeFrameRateStrategy = C.VIDEO_CHANGE_FRAME_RATE_STRATEGY_OFF
        // Se il file ha piu' lingue parte in italiano, come dappertutto (first_audio nel server).
        // I sottotitoli partono spenti, anche se il file ne segna una traccia come predefinita:
        // si accendono dal menu. Solo quelli forzati si accendono da soli (applyAutoSubs).
        p.trackSelectionParameters = p.trackSelectionParameters.buildUpon()
            .setPreferredAudioLanguage("it")
            .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true)
            .build()
        p.addListener(listener)
        playerView.player = Front(p)
        player = p
        applyLook()
    }

    /** Ricrea il player (serve per cambiare il modo dell'audio) e riparte dallo stesso punto. */
    private fun dropPlayer() {
        val old = player ?: return
        handler.removeCallbacks(applySeek)
        pendingSeek = -1
        dropNext()
        taken?.drop()
        taken = null
        old.removeListener(listener)
        playerView.player = null
        old.release()
        player = null
    }

    private fun rebuildPlayer() {
        val old = player ?: return
        val at = realPosition()
        val speed = old.playbackParameters.speed
        val goes = old.playWhenReady
        dropPlayer()
        buildPlayer(data)
        // Il lettore nuovo non sa che lingua e sottotitoli erano stati scelti: si rimettono (o i forzati)
        autoSubs = true
        audioRestored = false
        subRestored = false
        player?.setPlaybackSpeed(speed)
        player?.playWhenReady = goes
        reopen(at, transcoding)
    }

    private fun dp(value: Int): Int =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value.toFloat(), resources.displayMetrics).toInt()

    private fun buildLayout() {
        val root = FrameLayout(this)
        root.setBackgroundColor(Color.BLACK)

        // I comandi di Media3 non servono: quelli a schermo sono nostri (vedi "Comandi a schermo")
        playerView = PlayerView(this)
        playerView.useController = false
        playerView.isFocusable = false
        root.addView(playerView, FrameLayout.LayoutParams(-1, -1))

        // Il fondo scuro sotto i comandi
        shade = View(this)
        shade.background = GradientDrawable(
            GradientDrawable.Orientation.BOTTOM_TOP,
            intArrayOf(Color.argb(242, 6, 16, 11), Color.argb(150, 6, 16, 11), Color.TRANSPARENT)
        )
        shade.alpha = 0f
        root.addView(shade, FrameLayout.LayoutParams(-1, dp(320), Gravity.BOTTOM))

        controls = LinearLayout(this)
        controls.orientation = LinearLayout.VERTICAL
        controls.setPadding(dp(side()), 0, dp(side()), dp(28))
        controls.alpha = 0f
        controls.visibility = View.INVISIBLE       // invisibile ma misurato: serve la sua altezza

        // Titolo grande e pieno come nella Home (Mosaico), stretto come la web app
        titleView = label(27f, true)
        titleView.typeface = fontXBold
        titleView.letterSpacing = -0.03f
        controls.addView(titleView)
        episodeView = label(17f, false)
        episodeView.setTextColor(ink2C)
        // Anno (o episodio) e accanto la qualita' del video in un riquadro, come 4K o 1080p.
        // La riga e' larga quanto il contenuto: se il titolo dell'episodio e' lungo si
        // accorcia lui (peso 1) e il riquadro resta visibile.
        subRow = LinearLayout(this)
        subRow.orientation = LinearLayout.HORIZONTAL
        subRow.gravity = Gravity.CENTER_VERTICAL
        subRow.addView(episodeView, LinearLayout.LayoutParams(-2, -2, 1f))
        // Capsula verde come nella web app: puntino, risoluzione, HDR in giallo, velocita'
        qualityView = label(13f, true)
        qualityView.setTextColor(inkC)
        qualityView.setShadowLayer(0f, 0f, 0f, 0)
        qualityView.setPadding(dp(10), dp(2), dp(11), dp(2))
        qualityView.background = GradientDrawable().apply {
            setColor(Color.argb(34, 47, 227, 154))
            cornerRadius = dp(99).toFloat()
        }
        subRow.addView(qualityView, LinearLayout.LayoutParams(-2, -2).apply { marginStart = dp(10) })
        controls.addView(subRow, LinearLayout.LayoutParams(-2, -2))

        val barRow = LinearLayout(this)
        barRow.orientation = LinearLayout.HORIZONTAL
        barRow.gravity = Gravity.BOTTOM
        stateIcon = label(20f, true)
        stateIcon.typeface = Typeface.DEFAULT_BOLD      // ▶ e ❚❚ non stanno nel carattere Bricolage
        stateIcon.gravity = Gravity.CENTER
        stateIcon.setPadding(0, 0, 0, dp(2))
        barRow.addView(stateIcon, LinearLayout.LayoutParams(dp(34), dp(26)))
        barFrame = FrameLayout(this)
        bar = Bar()
        barFrame.addView(bar, FrameLayout.LayoutParams(-1, dp(26), Gravity.BOTTOM))
        scrubLabel = label(17f, true)
        scrubLabel.visibility = View.INVISIBLE
        barFrame.addView(scrubLabel, FrameLayout.LayoutParams(-2, -2, Gravity.TOP or Gravity.START))
        barRow.addView(barFrame, LinearLayout.LayoutParams(0, dp(54), 1f))
        remainView = label(17f, false)
        remainView.gravity = Gravity.CENTER_VERTICAL
        remainView.fontFeatureSettings = "tnum"
        remainView.setPadding(dp(14), 0, 0, 0)
        barRow.addView(remainView, LinearLayout.LayoutParams(-2, dp(26)))
        controls.addView(barRow, LinearLayout.LayoutParams(-1, -2).apply { topMargin = dp(4) })

        row = LinearLayout(this)
        row.orientation = LinearLayout.HORIZONTAL
        if (touch) {
            // Sullo schermo stretto del telefono i bottoni potrebbero non starci tutti: scorrono
            val rowScroll = HorizontalScrollView(this)
            rowScroll.isHorizontalScrollBarEnabled = false
            rowScroll.isFocusable = false
            rowScroll.addView(row)
            controls.addView(rowScroll, LinearLayout.LayoutParams(-1, -2).apply { topMargin = dp(12) })
        } else {
            controls.addView(row, LinearLayout.LayoutParams(-2, -2).apply { topMargin = dp(12); leftMargin = dp(34) })
        }
        root.addView(controls, FrameLayout.LayoutParams(-1, -2, Gravity.BOTTOM))

        scrubFrame = ImageView(this)
        scrubFrame.adjustViewBounds = true
        scrubFrame.setPadding(dp(2), dp(2), dp(2), dp(2))
        scrubFrame.background = GradientDrawable().apply {
            setColor(inkC)
            cornerRadius = dp(8).toFloat()
        }
        scrubFrame.clipToOutline = true
        scrubFrame.visibility = View.INVISIBLE
        root.addView(scrubFrame, FrameLayout.LayoutParams(dp(if (touch) 170 else 216), -2))

        // In basso a destra, sopra i comandi quando ci sono: «Salta intro» e la scheda
        // del prossimo episodio (titoli di coda o fine video)
        floatWrap = LinearLayout(this)
        floatWrap.orientation = LinearLayout.VERTICAL
        floatWrap.gravity = Gravity.END
        // Il titolo del prossimo episodio va a capo (due righe, altre due per una scena nei titoli) e non e'
        // mai piu' largo di cosi': con titoli lunghi i bottoni restano interi sotto
        nextInfo = label(18f, true)
        nextInfo.typeface = fontXBold
        nextInfo.setTextColor(inkC)
        nextInfo.maxLines = 4
        nextInfo.maxWidth = dp(if (touch) 320 else 560)
        nextInfo.gravity = Gravity.END
        nextInfo.visibility = View.GONE
        floatWrap.addView(nextInfo, LinearLayout.LayoutParams(-2, -2).apply { bottomMargin = dp(10) })
        val floatRow = LinearLayout(this)
        floatRow.orientation = LinearLayout.HORIZONTAL
        creditsBtn = Pill("Guarda i titoli di coda", 18f)
        nextBtn = Pill("Prossimo episodio", 18f, primary = true)
        skipBtn = Pill("Salta intro", 18f, primary = true)
        for (b in listOf(creditsBtn, nextBtn, skipBtn)) {
            b.visibility = View.GONE
            floatRow.addView(b, LinearLayout.LayoutParams(-2, -2).apply { leftMargin = dp(12) })
        }
        // Larga quanto i suoi bottoni: a tutta larghezza (default) la colonna prenderebbe
        // la larghezza del solo titolo e i bottoni resterebbero schiacciati
        floatWrap.addView(floatRow, LinearLayout.LayoutParams(-2, -2))
        root.addView(floatWrap, FrameLayout.LayoutParams(-2, -2, Gravity.BOTTOM or Gravity.END).apply {
            rightMargin = dp(side())
            bottomMargin = dp(44)
        })

        // Avvisi a schermo: una capsula scura come i pulsanti della barra in alto
        osd = TextView(this)
        osd.setTextColor(inkC)
        osd.setTextSize(TypedValue.COMPLEX_UNIT_SP, 22f)
        osd.typeface = fontBold
        osd.background = GradientDrawable().apply {
            setColor(chipC)
            setStroke(dp(1), Color.argb(18, 255, 255, 255))
            cornerRadius = dp(99).toFloat()
        }
        osd.setPadding(dp(26), dp(12), dp(26), dp(12))
        osd.visibility = View.GONE
        val osdParams = FrameLayout.LayoutParams(-2, -2, Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL)
        osdParams.bottomMargin = dp(70)
        root.addView(osd, osdParams)

        remotesView = TextView(this)
        remotesView.setTextColor(bgC)
        remotesView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
        remotesView.typeface = fontBold
        remotesView.setPadding(dp(16), dp(7), dp(16), dp(7))
        remotesView.background = GradientDrawable().apply {
            setColor(accent)
            cornerRadius = dp(40).toFloat()
        }
        remotesView.visibility = View.GONE
        root.addView(remotesView, FrameLayout.LayoutParams(-2, -2, Gravity.TOP or Gravity.END).apply {
            topMargin = dp(24)
            rightMargin = dp(side())
        })
        setContentView(root)
        if (touch) setupTouch(root)
    }

    /** Margine ai lati dei comandi: largo sulla TV, stretto sul telefono. */
    private fun side() = if (touch) 20 else 48

    // ---- Tocco (telefono e tablet)
    // Un tocco mostra o nasconde i comandi; due tocchi a sinistra o a destra saltano
    // indietro o avanti, al centro mettono in pausa. Sulla barra si trascina per
    // scorrere, il simbolo accanto fa pausa/play, i bottoni si toccano.

    private fun immersive() {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        WindowInsetsControllerCompat(window, window.decorView).apply {
            hide(WindowInsetsCompat.Type.systemBars())
            systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        }
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (touch && hasFocus) immersive()
    }

    private fun setupTouch(root: FrameLayout) {
        // Fotocamera nello schermo e barre di sistema: i comandi restano dove si vedono
        ViewCompat.setOnApplyWindowInsetsListener(root) { _, ins ->
            val i = ins.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            controls.setPadding(dp(side()) + i.left, 0, dp(side()) + i.right, dp(16) + i.bottom)
            (floatWrap.layoutParams as FrameLayout.LayoutParams).let {
                it.rightMargin = dp(side()) + i.right
                it.bottomMargin = dp(44) + i.bottom
                floatWrap.layoutParams = it
            }
            ins
        }

        val gestures = GestureDetector(this, object : GestureDetector.SimpleOnGestureListener() {
            override fun onDown(e: MotionEvent) = true
            override fun onSingleTapConfirmed(e: MotionEvent): Boolean {
                if (shown) hideControls() else showControls(Zone.BAR)
                return true
            }
            override fun onDoubleTap(e: MotionEvent): Boolean {
                val third = root.width / 3f
                when {
                    card == 2 -> Unit
                    e.x < third -> seekBy(-stepBack())
                    e.x > 2 * third -> seekBy(stepForward())
                    else -> {
                        togglePlay()
                        showControls(Zone.BAR)
                    }
                }
                return true
            }
        })
        root.setOnTouchListener { _, e -> gestures.onTouchEvent(e) }
        // Toccare i comandi (fuori dai bottoni) li tiene accesi invece di nasconderli
        controls.setOnClickListener { showControls() }

        stateIcon.setOnClickListener {
            togglePlay()
            showControls(Zone.BAR)
        }

        // Barra: si tocca o si trascina, il video si sposta quando si alza il dito
        barFrame.setOnTouchListener { v, e ->
            val d = durationMs()
            if (d <= 0 || card == 2) return@setOnTouchListener true
            val pad = dp(10).toFloat()
            val w = (bar.width - 2 * pad).coerceAtLeast(1f)
            val ms = ((e.x - pad) / w).coerceIn(0f, 1f).times(d).toLong()
            when (e.actionMasked) {
                MotionEvent.ACTION_DOWN, MotionEvent.ACTION_MOVE -> {
                    v.parent.requestDisallowInterceptTouchEvent(true)
                    seekAbs(ms, "")
                    handler.removeCallbacks(applySeek)      // si aspetta che il dito si alzi
                    scrubbing = true
                    showControls(Zone.BAR)
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    seekAbs(ms, "")
                    handler.removeCallbacks(applySeek)
                    handler.post(applySeek)
                    showControls(Zone.BAR)
                }
            }
            true
        }

        for (b in listOf(creditsBtn, nextBtn, skipBtn)) {
            b.setOnClickListener {
                val i = floats().indexOf(b)
                if (i < 0) return@setOnClickListener
                floatAt = i
                zone = Zone.FLOAT
                pressFloat()
            }
        }
    }

    private fun label(sp: Float, bold: Boolean): TextView {
        val t = TextView(this)
        t.setTextColor(inkC)
        t.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp)
        t.typeface = if (bold) fontBold else fontMid
        t.setShadowLayer(6f, 0f, 1f, Color.argb(160, 0, 0, 0))
        t.maxLines = 1
        t.ellipsize = android.text.TextUtils.TruncateAt.END
        return t
    }

    private fun showOsd(text: String, ms: Long = 1800) {
        osd.text = text
        osd.visibility = View.VISIBLE
        handler.removeCallbacks(hideOsd)
        handler.postDelayed(hideOsd, ms)
    }

    private fun abs(path: String) = if (path.startsWith("http")) path else api(path)

    private fun api(path: String) = server + path

    private fun newName() = java.util.UUID.randomUUID().toString().replace("-", "").take(16)

    /** La conversione a pezzi non serve piu' (si esce, o si legge il video in un altro modo): il PC la
     *  ferma subito. Il nome dopo e' nuovo, cosi' non puo' fermare quella che si apre adesso. */
    private fun freePc() {
        stopPc(abrName)
        abrName = newName()
    }
    private fun stopPc(name: String) = Net.postAsync(api("/api/hls/$name/stop"), "{}")

    /** Riapre lo stesso video (salto in conversione, altra lingua, collegamento caduto): se era in
     *  pausa ci resta, e si vede il punto nuovo. */
    private fun reopen(startMs: Long?, useTranscode: Boolean) {
        val still = player?.playWhenReady == false && !partyWaits
        open(data, startMs, useTranscode)
        if (still) player?.pause()
    }

    /** Avvia un video. startMs = null usa il punto salvato sul server. */
    private fun open(d: JSONObject, startMs: Long?, useTranscode: Boolean) {
        if (gone) {                    // il server si sta cercando: ci pensa found(), da questo punto
            pendingSeek = startMs ?: realPosition()
            player?.playWhenReady = true
            return
        }
        if (player == null) return
        if (ahead?.d !== d) dropNext()
        if (d.optInt("id") != data.optInt("id")) {      // un altro video: si riparte puliti
            if (abrMode) freePc()
            abrMode = false
            serverAudio = 0
            serverAudios = listOf()
            serverTracks = listOf()
            audioRestored = false
            subRestored = false
            subTurn++
            subWait = ""
            audioOut = "tv"
            endedAt = -1
            recoveries = 0
            softRetried = false
            introDismissed = false
            cardDismissed = false
            marksTries = 0
            frameBad = 0
            partyAim = true
            partyJumpAt = 0L
            hideCard()
            zone = Zone.BAR             // un altro OK su «Prossimo episodio» salterebbe anche questo
            if (d.optBoolean("marks_pending") || d.optBoolean("recap_pending")) fetchMarks(d.optInt("id"))
        }
        data = d
        // «Voci chiare» si ricorda per film o serie: se per questo video e' diversa da
        // come e' fatto il lettore, si rifà il lettore
        if (vociOn(d) != vociBuilt) { dropPlayer(); buildPlayer(d) }
        val p = player ?: return
        if (visible) LastEnd.watching(this, server, d.optInt("id"))
        // (fino alla 3.39 le lingue scelte qui restavano qui: si passano alla pagina. Da togliere a marzo 2027)
        prefs.getString("lang:" + d.optString("group"), null)?.let { old ->
            prefs.edit().remove("lang:" + d.optString("group")).apply()
            val o = try { JSONObject(old) } catch (_: Exception) { JSONObject() }
            o.optJSONObject("audio")?.let { rememberAudio(it.optString("label"), it.optString("lang"), it.optInt("ch")) }
            o.optJSONObject("sub")?.let { remember("sub", it) }
        }
        readMarks(d)
        d.optString("session").let { if (it.isNotEmpty() && it != Net.session) Net.session = it }
        finished = false
        val wantAbr = wantsAbr(d)
        // L'originale supera la qualita' decisa per gli ospiti: senza quell'elenco lo converte il PC
        val convert = useTranscode || (!wantAbr && !d.optBoolean("orig_ok", true))
        val id = d.optInt("id")
        if (qPickFor != id) { qPickFor = id; qPick = "" }
        if (qPick.isNotEmpty()) { origFor = id; origMode = qPick == "orig" }
        val early = ahead
        ahead = null
        if (early != null) { origFor = id; origMode = !early.abr; abrName = early.name }
        if (wantAbr && !convert && origFor != id) {
            origFor = id
            origMode = false
            if (!origOff && hasOrig(d)) {
                val line = lineKbps(d)
                if (line == 0) {
                    lastMoveAt = SystemClock.elapsedRealtime()
                    showOsd("Misuro la connessione…", 4000)
                    val url = api("/api/bwtest?kb=4096&r=" + System.currentTimeMillis())
                    val to = server
                    thread {
                        val bw = Net.speedKbps(url)
                        Net.setLine(to, bw)
                        runOnUiThread {
                            if (player == null || isFinishing || data.optInt("id") != id) return@runOnUiThread
                            origMode = origFits(d, bw)
                            if (!origMode) { dropPlayer(); buildPlayer(d) }        // uno nuovo, che parte da questa velocita'
                            open(d, startMs, false)
                        }
                    }
                    return
                }
                origMode = origFits(d, line)
            }
        }
        if (convert || !wantAbr) origMode = false
        val useAbr = wantAbr && !origMode
        if ((useAbr || convert) != (abrMode || transcoding)) {     // i sottotitoli arrivano da un'altra parte: si riscelgono
            autoSubs = true
            subRestored = false
        }
        if (abrMode && !useAbr) freePc()
        abrMode = useAbr
        transcoding = convert && !useAbr
        handler.removeCallbacks(applySeek)
        pendingSeek = -1
        lastMoveAt = SystemClock.elapsedRealtime()
        settledAt = SystemClock.elapsedRealtime()
        val start = (startMs ?: (d.optDouble("start", 0.0) * 1000).toLong()).coerceAtLeast(0)
        lateMs = 0

        val title = d.optString("title")
        val subtitle = d.optString("subtitle")
        titleView.text = title
        episodeView.text = subtitle
        episodeView.visibility = if (subtitle.isBlank()) View.GONE else View.VISIBLE
        abrHeight = 0
        qualityShown = ""
        qualityRes = ""
        openedAt = SystemClock.elapsedRealtime()
        showQuality(d.optString("quality"))
        (qualityView.layoutParams as LinearLayout.LayoutParams).marginStart = if (subtitle.isBlank()) 0 else dp(10)
        subRow.visibility = if (subtitle.isBlank() && qualityView.visibility != View.VISIBLE) View.GONE else View.VISIBLE
        buildRow()

        // Col video convertito la lingua la sceglie il PC: si parte gia' con quella della serie
        // (le tracce arrivano col video; i server di prima della 3.107 le dicono a parte)
        if ((useAbr || convert) && serverAudios.isEmpty()) {
            val list = d.optJSONArray("audios")
            if (list != null) serverAudio = useServerAudios(list) else loadServerAudios(id)
        }
        offsetMs = if (transcoding) start else 0
        val uri = when {
            useAbr -> abrUri(d, abrName, serverAudio, start)
            transcoding -> abs(d.optString("transcode")) + "?start=" + String.format(Locale.US, "%.1f", start / 1000.0) +
                (if (videoCopy) "&vcopy=1" else "") + (if (serverAudio > 0) "&audio=$serverAudio" else "") +
                "&aout=$audioOut"
            else -> abs(d.optString("url"))
        }
        if (transcoding && start > 0) askStart(id, uri.substringAfter('?'), start)
        val opened = early?.takeIf { start == 0L && it.audio == serverAudio }?.take()
        if (opened != null) p.setMediaSource(opened, 0)
        else {
            early?.drop()
            p.setMediaItem(mediaItem(d, uri, useAbr, transcoding, start), if (transcoding) 0L else start)
        }
        taken?.drop()
        taken = early.takeIf { opened != null }
        p.prepare()
        p.playWhenReady = true
    }

    /** Online, con l'elenco a piu' qualita' disponibile, si usa quello (vedi abrMode). */
    private fun wantsAbr(d: JSONObject) = d.optBoolean("abr_on") && d.optString("abr").isNotEmpty() && !abrOff

    /** Online l'originale: se si puo', e se la linea (kbit/s) lo regge. */
    private fun hasOrig(d: JSONObject) = d.optBoolean("orig_ok") && d.optInt("kbps") > 0
    private fun origFits(d: JSONObject, line: Int) = line >= d.optInt("kbps") * 3 / 2 + 2000

    /** L'elenco a piu' qualita'. Con la linea e il punto il PC comincia subito a preparare quello che il lettore sta per chiedere. */
    private fun abrUri(d: JSONObject, name: String, audio: Int, start: Long): String {
        val line = lineKbps(d).let { if (it > 0) it else (meter.bitrateEstimate / 1000).toInt() }
        quality.next(server, line)
        return abs(d.optString("abr")) + "/$name-1/master.m3u8?audio=$audio&bw=$line" +
            "&at=" + String.format(Locale.US, "%.1f", start / 1000.0) +
            (if (qPick == "720" && qPickFor == d.optInt("id")) "&top=720" else "")
    }

    /** Il video per il lettore, coi suoi sottotitoli. */
    private fun mediaItem(d: JSONObject, uri: String, abr: Boolean, convert: Boolean = false, start: Long = 0): MediaItem {
        // Video copiato: riparte dal keyframe prima del punto scelto, il server lo sa
        val shift = if (convert) "?offset=" + String.format(Locale.US, "%.1f", start / 1000.0) + (if (videoCopy) "&vcopy=1" else "") else ""
        // Quelli dentro il file, letti dal PC come testo: servono quando il video arriva convertito
        // (dal file originale ExoPlayer li legge da se'). Il lettore scarica solo quello acceso.
        // (esubs: un server di prima della 3.115, che dice solo quelli gia' pronti)
        val inside = if (abr || convert) rows(d.optJSONArray("esubs_all") ?: d.optJSONArray("esubs")) else listOf()
        val subs = (rows(d.optJSONArray("subs")) + inside).map { s ->
            MediaItem.SubtitleConfiguration.Builder(Uri.parse(abs(s.optString("url")) + shift)).setId(s.optString("url"))
                .setMimeType(MimeTypes.TEXT_VTT)
                .setLabel(s.optString("label", "Sottotitoli"))
                .setLanguage(s.optString("lang").ifBlank { null })
                .setSelectionFlags(if (s.optBoolean("forced")) C.SELECTION_FLAG_FORCED else 0)
                .build()
        }
        return MediaItem.Builder().setUri(uri).setSubtitleConfigurations(subs)
            .apply { if (abr) setMimeType(MimeTypes.APPLICATION_M3U8) }.build()
    }

    /** La puntata dopo parte da sola tra poco: la si apre gia', come fara' open(). */
    private fun readyNext() {
        val now = data
        thread {
            val d = try { askVideo(now.optInt("next")) } catch (_: Exception) { return@thread }       // (si richiede al passaggio)
            runOnUiThread {
                val p = player
                if (p == null || data !== now || ahead != null) return@runOnUiThread
                likeThis(d)
                val abr = wantsAbr(d) && (origOff || !hasOrig(d) || !origFits(d, Net.line(server)))
                if (!abr && !d.optBoolean("orig_ok", true)) return@runOnUiThread
                val name = newName()
                val audio = if (abr) firstAudio(d, rows(d.optJSONArray("audios"))) else 0
                val uri = if (abr) abrUri(d, name, audio, 0) else abs(d.optString("url"))
                ahead = Prossima(d, abr, audio, name).open(p, sources, memory, meter, mediaItem(d, uri, abr))
            }
        }
    }

    /** Non e' quella che si apre, o si esce: smette anche il PC, se la stava convertendo. */
    private fun dropNext() {
        val x = ahead ?: return
        ahead = null
        x.drop()
        if (x.abr) stopPc(x.name)
    }

    /** In conversione le lingue non si leggono dal flusso (ne arriva una sola): le elenca il PC.
     *  Torna quella scelta per la serie, o quella con cui dice di partire (l'italiano, se c'e'). */
    private fun useServerAudios(list: JSONArray): Int {
        serverTracks = rows(list)
        serverAudios = serverTracks.mapIndexed { i, t -> t.optString("label", "Traccia ${i + 1}") }
        return firstAudio(data, serverTracks)
    }

    private fun firstAudio(d: JSONObject, tracks: List<JSONObject>): Int {
        val saved = savedAudio(d) ?: return d.optInt("audio")
        val scores = tracks.map { audioScore(saved, it.optString("title"), it.optString("lang"), it.optInt("channels")) }
        val best = scores.maxOrNull() ?: 0
        return if (best > 0) scores.indexOf(best) else d.optInt("audio")
    }

    /** Il video copiato parte dal fotogramma chiave prima del punto chiesto, anche 10 secondi: quale
     *  lo sa il server. Da li' si conta l'orario, che se no era avanti rispetto alla scena. */
    private fun askStart(id: Int, query: String, startMs: Long) {
        val opening = openedAt
        thread {
            val real = try {
                (JSONObject(Net.get(api("/api/keyframe/$id?$query"))).getDouble("start") * 1000).toLong()
            } catch (_: Exception) {
                return@thread               // un server di prima: resta il punto chiesto
            }
            runOnUiThread {
                if (openedAt != opening) return@runOnUiThread
                offsetMs = real
                lateMs = startMs - real
            }
        }
    }

    private fun loadServerAudios(id: Int) {
        thread {
            try {
                val list = JSONObject(Net.get(api("/api/tracks/$id"))).optJSONArray("audio") ?: return@thread
                runOnUiThread {
                    if (data.optInt("id") != id) return@runOnUiThread
                    val k = useServerAudios(list)
                    if (k > 0 && serverAudio == 0 && (transcoding || abrMode)) {
                        serverAudio = k
                        reopen(realPosition(), transcoding)
                    }
                }
            } catch (_: Exception) {
            }
        }
    }

    private val listener = object : Player.Listener {
        // In pausa o a film finito lo schermo si puo' spegnere, come con ogni altra app
        override fun onEvents(player: Player, events: Player.Events) {
            val on = WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
            if (player.playWhenReady && player.playbackState != Player.STATE_ENDED) window.addFlags(on) else window.clearFlags(on)
        }

        override fun onPlaybackStateChanged(state: Int) {
            if (state == Player.STATE_ENDED) onEnded()
            if (state == Player.STATE_READY) {
                lostAt = 0
                readyAt = SystemClock.elapsedRealtime()
                lastMoveAt = readyAt            // quanto ha aspettato i dati non conta: da qui tocca all'audio
                partyReady()
            }
            // Originale online: alla seconda pausa per caricare in un minuto, qualita' adattiva
            val p = player
            if (state == Player.STATE_BUFFERING && origMode && p != null && p.playWhenReady &&
                SystemClock.elapsedRealtime() - settledAt > 10000) {
                val now = SystemClock.elapsedRealtime()
                origStalls.removeAll { now - it.first > 60000 }
                origStalls.add(now to realPosition())
                if (origStalls.size >= 2) {
                    // Tra le due pause si e' visto tutto quello che e' arrivato: la linea e' quella. Con prudenza, come
                    // nell'app web: ripartire in basso e salire e' un attimo
                    val (a, b) = origStalls
                    val part = ((b.second - a.second).toDouble() / (b.first - a.first)).coerceIn(0.1, 1.0)
                    Net.setLine(server, (data.optInt("kbps") * 0.6 * part).toInt())
                    origStalls.clear()
                    if (qPick == "orig") { qPick = ""; showOsd("L'originale si ferma troppo: torno alla qualità automatica", 4000) }
                    origOff = true
                    origMode = false
                    reopen(realPosition(), false)
                }
            }
        }

        override fun onPlayerError(error: PlaybackException) {
            // Un'altra app davanti, o la TV spenta: il sistema si riprende il decodificatore. Non e' colpa del video:
            // si riapre com'era quando si torna (onStart)
            if (!visible) return
            if (gone) { showOsd(SEARCHING, 90_000); return }
            playlog(error.errorCodeName + (generateSequence(error.cause) { it.cause }.lastOrNull()
                ?.let { ": " + it.javaClass.simpleName + " " + (it.message ?: "") } ?: ""))
            val at = realPosition()
            val code = error.errorCode
            val network = code == PlaybackException.ERROR_CODE_IO_UNSPECIFIED ||
                code == PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED ||
                code == PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT
            val missing = code == PlaybackException.ERROR_CODE_IO_BAD_HTTP_STATUS ||
                code == PlaybackException.ERROR_CODE_IO_FILE_NOT_FOUND
            // Decodificatore, uscita audio o lettore inciampati a meta' video (capita dopo salti e pause)
            val hiccup = (code in 4000..5999 || code == PlaybackException.ERROR_CODE_FAILED_RUNTIME_CHECK) &&
                at - (if (transcoding) offsetMs else 0) > 3000
            when {
                // Collegamento caduto (per esempio dopo una pausa lunga): non e' un problema
                // di formato, si riprende dallo stesso punto senza passare alla conversione.
                network && recoveries < 4 -> {
                    recoveries++
                    recoveredAt = SystemClock.elapsedRealtime()
                    showOsd(SEARCHING, 4000)
                    val id = data.optInt("id")
                    handler.postDelayed({
                        if (player != null && !isFinishing && data.optInt("id") == id) locate({ reopen(at, transcoding) })
                    }, 1200L * (recoveries - 1))
                }
                // Un lettore nuovo: quello di prima si tiene i decodificatori caduti, e a riaprire il video ricade
                hiccup && !softRetried -> {
                    softRetried = true
                    recoveredAt = SystemClock.elapsedRealtime()
                    recoveries = recoveries.coerceAtLeast(1)
                    if (code in 5000..5999) audioCompat = true      // solo per questa visione
                    rebuildPlayer()
                }
                // L'elenco adattivo non va (server vecchio, formato): il percorso di sempre
                abrMode -> {
                    abrOff = true
                    reopen(at, false)
                }
                // L'originale online non va: qualita' adattiva
                origMode -> {
                    origOff = true
                    origMode = false
                    qPick = ""
                    reopen(at, false)
                }
                network || missing -> quit(if (missing) "Il PC non trova il file: controlla che il disco sia collegato"
                    else "Il video non arriva: controlla la connessione e riprova")
                // In conversione l'uscita audio rifiuta l'AC3: si chiede l'AAC, che legge ogni TV
                transcoding && code in 5000..5999 && audioOut != "aac" -> {
                    audioOut = "aac"
                    reopen(at, true)
                }
                !transcoding -> fallbackToTranscode(true)
                videoCopy -> {
                    // Nemmeno con il video copiato: conversione completa
                    videoCopy = false
                    reopen(at, true)
                }
                else -> {
                    playlog("Impossibile riprodurre: provato tutto", true)
                    quit("Impossibile riprodurre questo video")
                }
            }
        }

        // Quanto ci ha messo dal tocco su Play («Avvio dei video» nelle impostazioni del server)
        override fun onRenderedFirstFrame() {
            val pressed = data.optLong("pressed")
            if (pressed <= 0) return
            data.remove("pressed")
            tell("/start", JSONObject().put("seconds", (System.currentTimeMillis() - pressed) / 1000.0).put("net", !data.optBoolean("local")))
        }

        // Qualita' automatica: accanto al titolo quella che arriva adesso (vedi showQuality)
        override fun onVideoSizeChanged(videoSize: VideoSize) {
            if (videoSize.height <= 0) return
            showQuality()
            if (qualityView.visibility == View.VISIBLE) subRow.visibility = View.VISIBLE
            if (!abrMode) return
            abrHeight = heightOf(videoSize.width, videoSize.height)
        }

        override fun onTracksChanged(tracks: Tracks) {
            matchRefresh(tracks)
            applyPendingSub()
            restoreSub(tracks)
            applyAutoSubs(tracks)
            restoreAudio(tracks)
            var hasVideo = false
            var videoOk = false
            var hasAudio = false
            var audioOk = false
            var multi = false
            for (group in tracks.groups) {
                when (group.type) {
                    C.TRACK_TYPE_VIDEO -> {
                        hasVideo = true
                        if (group.isSupported) videoOk = true
                    }
                    C.TRACK_TYPE_AUDIO -> {
                        hasAudio = true
                        if (group.isSupported) audioOk = true
                        for (i in 0 until group.length)
                            if (group.isTrackSelected(i) && group.getTrackFormat(i).channelCount >= 6) multi = true
                    }
                }
            }
            if (multi != multiCh) {
                multiCh = multi
                buildRow()
            }
            // Video o audio in un formato che questa TV non sa decodificare
            if (transcoding) {
                if (videoCopy && hasVideo && !videoOk) {
                    playlog("Video che il dispositivo non decodifica: conversione completa")
                    videoCopy = false
                    reopen(realPosition(), true)
                } else if (hasAudio && !audioOk && audioOut != "aac") {
                    // Nemmeno l'audio convertito va: si ripiega sull'AAC
                    audioOut = "aac"
                    reopen(realPosition(), true)
                }
                return
            }
            // Se la TV decodifica il video e le manca solo l'audio, il PC converte solo quello
            if ((hasVideo && !videoOk) || (hasAudio && !audioOk)) {
                playlog((if (hasVideo && !videoOk) "Video" else "Audio") + " che il dispositivo non decodifica: conversione")
                if (hasAudio && !audioOk) audioOut = "ac3"      // l'originale qui non va: non copiarlo
                fallbackToTranscode(!hasVideo || videoOk)
            }
        }
    }

    /** Il problema finisce nel registro del server («Problemi di riproduzione»). */
    private fun playlog(error: String, fatal: Boolean = false) =
        tell("", JSONObject().put("error", error).put("fatal", fatal).put("at", realPosition() / 1000))

    private val device = "${Build.MANUFACTURER} ${Build.MODEL} · Android ${Build.VERSION.RELEASE}"

    /** Al registro del server: che dispositivo e' questo e in che modo gli arriva il video. */
    private fun tell(path: String, more: JSONObject) {
        val mode = when {
            abrMode -> "qualità automatica" + (if (abrHeight > 0) " ${abrHeight}p" else "")
            !transcoding -> "file originale" + (if (audioCompat) ", audio dall'app" else "")
            else -> "conversione" + (if (videoCopy) " (video copiato)" else "") + ", audio $audioOut"
        }
        val screen = resources.displayMetrics
        Net.postAsync(api("/api/playlog/${data.optInt("id")}$path"), more.put("mode", mode)
            .put("device", device)
            .put("screen", "${screen.widthPixels}x${screen.heightPixels}").toString())
    }

    private fun fallbackToTranscode(keepVideo: Boolean) {
        val position = realPosition()
        videoCopy = keepVideo
        val at = if (position < 1000) (data.optDouble("start", 0.0) * 1000).toLong() else position
        Toast.makeText(this, "Questo dispositivo non legge il formato: lo converto al volo…", Toast.LENGTH_LONG).show()
        reopen(at, true)
    }

    private fun realPosition(): Long {
        val p = player ?: return 0
        if (pendingSeek >= 0) return pendingSeek
        return if (transcoding) offsetMs + p.currentPosition else p.currentPosition
    }

    private fun durationMs(): Long {
        val fromServer = (data.optDouble("duration", 0.0) * 1000).toLong()
        if (fromServer > 0) return fromServer
        if (transcoding) return 0
        val d = player?.duration ?: C.TIME_UNSET
        return if (d == C.TIME_UNSET) 0 else d
    }

    private fun report(ended: Boolean) {
        if (player == null || finished) return
        val position = realPosition()
        if (!ended && position < 5000) return
        if (origMode && origStalls.isEmpty() && player?.isPlaying == true) Net.keepLine(server)
        val body = JSONObject()
            .put("position", position / 1000.0)
            .put("duration", durationMs() / 1000.0)
            .put("ended", ended)
        Net.postAsync(api("/api/progress/${data.optInt("id")}"), body.toString())
    }

    private fun onEnded() {
        val duration = durationMs()
        val position = realPosition()
        // Un flusso convertito che si interrompe prima della fine non e' la fine del film:
        // si riprende da li'. Se riprovando si ferma di nuovo nello stesso punto, si esce
        // salvando la posizione (senza segnarlo come "visto").
        if (transcoding && duration > 0 && position < duration * 0.9) {
            if (endedAt < 0 || kotlin.math.abs(endedAt - position) > 3000) {
                endedAt = position
                showOsd("Riprendo la riproduzione…", 2500)
                reopen(position, true)
            } else {
                report(false)
                finish()
            }
            return
        }
        report(true)
        finished = true
        val next = data.optInt("next", 0)
        val saga = data.optJSONObject("saga")
        if (next <= 0) hideCard()       // scheda dei titoli di un film: ora decide la finestra
        if (next <= 0 && saga != null && !sleepAtEnd && !isFinishing) {
            // Fine di un film di una saga: il successivo si propone, non parte da solo
            AlertDialog.Builder(this)
                .setTitle("Collezione ${saga.optString("name")} · film ${saga.optInt("number")} di ${saga.optInt("count")}")
                .setMessage("Vuoi guardare ${sagaLabel(saga)}?")
                .setPositiveButton("Guarda ora") { _, _ -> playNext(saga.optInt("id")) }
                .setNegativeButton("Esci") { _, _ -> finish() }
                .setOnCancelListener { finish() }
                .show()
            return
        }
        if (next <= 0 || !autoplay()) {
            finish()
            return
        }
        showCard(2)
    }

    // ---- Comandi a schermo, col telecomando come su Netflix
    //
    // Comandi nascosti: OK mette in pausa (e li mostra), ◀ ▶ saltano indietro e avanti
    // (tenendo premuto si scorre sempre piu' veloce), ▲ mostra i comandi, ▼ li mostra
    // con la fila dei bottoni gia' scelta, Indietro esce.
    // Comandi visibili: sulla barra ◀ ▶ scorrono e OK fa pausa/play; ▼ scende alla fila
    // dei bottoni (◀ ▶ per scegliere, OK per aprire, ▲ per tornare alla barra);
    // Indietro li nasconde.
    // «Salta intro» e la scheda del prossimo episodio stanno in basso a destra: quando
    // compaiono hanno loro il tasto OK (dalla barra ci si torna con ▲), Indietro li chiude.

    // Mosaico: gli stessi colori e lo stesso carattere della web app (style.css)
    private val accent = Color.rgb(47, 227, 154)            // --accent
    private val accentDeep = Color.rgb(31, 184, 122)        // il conto alla rovescia sopra il verde
    private val inkC = Color.rgb(239, 250, 244)             // --ink
    private val ink2C = Color.rgb(207, 224, 214)            // --p-ink2
    private val bgC = Color.rgb(6, 16, 11)                  // --bg
    private val chipC = Color.argb(214, 15, 26, 21)         // --p-chip: capsula scura sopra il video
    private val fontMid by lazy { font(R.font.bricolage_medium, Typeface.DEFAULT) }
    private val fontBold by lazy { font(R.font.bricolage_bold, Typeface.DEFAULT_BOLD) }
    private val fontXBold by lazy { font(R.font.bricolage_extrabold, Typeface.DEFAULT_BOLD) }
    private val playGlyph = "▶︎"
    private val pauseGlyph = "❚❚"

    /** Bricolage Grotesque (res/font, licenza OFL in assets); se non si carica, quello di sistema. */
    private fun font(id: Int, fallback: Typeface): Typeface = try {
        ResourcesCompat.getFont(this, id) ?: fallback
    } catch (_: Exception) {
        fallback
    }

    /** Capsula: scura (o verde se 'primary'), chiara quando e' quella scelta.
     *  'fill' = riempimento del conto alla rovescia. */
    private inner class Pill(text: String, sp: Float, private val primary: Boolean = false) : TextView(this@PlayerActivity) {
        var lit = false
            set(v) {
                if (field == v) return
                field = v
                setTextColor(if (v || primary) bgC else inkC)
                invalidate()
            }
        var fill = 0f
            set(v) {
                if (field == v) return
                field = v
                invalidate()
            }
        private val paint = Paint(Paint.ANTI_ALIAS_FLAG)
        private val box = RectF()

        init {
            this.text = text
            setTextColor(if (primary) bgC else inkC)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, sp)
            typeface = fontBold
            gravity = Gravity.CENTER
            setPadding(dp(22), dp(10), dp(22), dp(10))
            maxLines = 1
        }

        override fun onDraw(canvas: Canvas) {
            val r = height / 2f
            box.set(0f, 0f, width.toFloat(), height.toFloat())
            paint.style = Paint.Style.FILL
            paint.color = if (lit) inkC else if (primary) accent else chipC
            canvas.drawRoundRect(box, r, r, paint)
            if (fill > 0f) {
                canvas.save()
                canvas.clipRect(0f, 0f, width * fill, height.toFloat())
                paint.color = if (lit || !primary) accent else accentDeep
                canvas.drawRoundRect(box, r, r, paint)
                canvas.restore()
            }
            if (lit) {
                // Scelta col telecomando: anello verde intorno, come nella web app
                val w = dp(3).toFloat()
                paint.style = Paint.Style.STROKE
                paint.strokeWidth = w
                paint.color = accent
                box.inset(w / 2, w / 2)
                canvas.drawRoundRect(box, r - w / 2, r - w / 2, paint)
            } else if (!primary) {
                paint.style = Paint.Style.STROKE
                paint.strokeWidth = dp(1).toFloat()
                paint.color = Color.argb(18, 255, 255, 255)
                box.inset(0.5f, 0.5f)
                canvas.drawRoundRect(box, r, r, paint)
            }
            paint.style = Paint.Style.FILL
            super.onDraw(canvas)
        }
    }

    /** La barra del video: visto, gia' scaricato e il cursore (piu' grande quando e' scelta). */
    private inner class Bar : View(this@PlayerActivity) {
        var lit = false
            set(v) {
                if (field == v) return
                field = v
                invalidate()
            }
        private val paint = Paint(Paint.ANTI_ALIAS_FLAG)
        private val pad get() = dp(10).toFloat()

        fun thumbX(): Float {
            val d = durationMs().toFloat()
            val w = width - 2 * pad
            return pad + if (d > 0) (realPosition() / d).coerceIn(0f, 1f) * w else 0f
        }

        override fun onDraw(c: Canvas) {
            val d = durationMs().toFloat()
            val w = width - 2 * pad
            fun x(v: Float) = pad + if (d > 0) (v / d).coerceIn(0f, 1f) * w else 0f
            val h = dp(if (lit) 6 else 4).toFloat()
            val cy = height / 2f
            val top = cy - h / 2
            val bottom = cy + h / 2
            paint.color = Color.argb(70, 255, 255, 255)
            c.drawRoundRect(pad, top, pad + w, bottom, h / 2, h / 2, paint)
            val p = player
            if (p != null && pendingSeek < 0) {
                val buffered = (if (transcoding) offsetMs else 0L) + p.bufferedPosition
                paint.color = Color.argb(115, 255, 255, 255)
                c.drawRoundRect(pad, top, x(buffered.toFloat()), bottom, h / 2, h / 2, paint)
            }
            paint.color = accent
            val at = thumbX()
            c.drawRoundRect(pad, top, at, bottom, h / 2, h / 2, paint)
            // Il cursore: chiaro con l'anello verde, come nella web app
            c.drawCircle(at, cy, dp(if (lit) 11 else 7).toFloat(), paint)
            paint.color = inkC
            c.drawCircle(at, cy, dp(if (lit) 8 else 4).toFloat(), paint)
        }
    }

    private fun showControls(z: Zone? = null) {
        if (z != null) zone = z
        if (zone == Zone.FLOAT && floats().isEmpty()) zone = Zone.BAR
        lastKeyAt = SystemClock.elapsedRealtime()
        if (!shown) {
            shown = true
            controls.visibility = View.VISIBLE
            controls.animate().alpha(1f).setDuration(160).start()
            shade.animate().alpha(1f).setDuration(160).start()
            osd.visibility = View.GONE
            if (remotesN > 0) remotesView.visibility = View.VISIBLE
        }
        placeFloats()
        // Accende cio' che e' scelto (barra o bottone della fila): senza, il telecomando
        // spostava la scelta ma a schermo non si vedeva dove si era.
        paintFocus()
        refresh()
    }

    private fun hideControls() {
        if (!shown) return
        shown = false
        handler.removeCallbacks(hideRemotes)
        remotesView.visibility = View.GONE
        controls.animate().alpha(0f).setDuration(220).withEndAction {
            if (!shown) controls.visibility = View.INVISIBLE
        }.start()
        shade.animate().alpha(if (card > 0) 0.6f else 0f).setDuration(220).start()
        zone = if (floats().isNotEmpty()) Zone.FLOAT else Zone.BAR
        placeFloats()
        paintFocus()
    }

    /** Sopra i comandi quando si vedono, altrimenti nell'angolo. */
    private fun placeFloats() {
        val lift = if (shown) -(controls.height + dp(10) - dp(44)).toFloat().coerceAtLeast(0f) else 0f
        floatWrap.animate().translationY(lift).setDuration(160).start()
    }

    private fun floats(): List<Pill> = listOf(creditsBtn, nextBtn, skipBtn).filter { it.visibility == View.VISIBLE }

    private fun paintFocus() {
        bar.lit = shown && zone == Zone.BAR
        stateIcon.setTextColor(if (bar.lit) accent else ink2C)
        rowButtons().forEachIndexed { i, b -> b.lit = shown && zone == Zone.ROW && i == rowAt }
        floats().forEachIndexed { i, b -> b.lit = zone == Zone.FLOAT && i == floatAt }
    }

    private fun rowButtons(): List<Pill> = (0 until row.childCount).map { row.getChildAt(it) as Pill }

    /** La fila dei bottoni sotto la barra (cambia se c'e' un episodio o un film dopo). */
    private fun buildRow() {
        row.removeAllViews()
        rowActions.clear()
        fun add(text: String, action: () -> Unit) {
            val b = Pill(text, 16f)
            b.setPadding(dp(18), dp(8), dp(18), dp(8))
            row.addView(b, LinearLayout.LayoutParams(-2, -2).apply { rightMargin = dp(12) })
            if (touch) {
                val at = rowActions.size
                b.setOnClickListener {
                    rowAt = at
                    lastKeyAt = SystemClock.elapsedRealtime()
                    action()
                }
            }
            rowActions.add(action)
        }
        add("Audio e sottotitoli") { showAudioSubs() }
        // Sul telefono: il video passa su una TV dal punto in cui sei (la pagina sceglie dove)
        if (touch && data.optBoolean("can_cast", false)) add("Trasmetti") {
            report(false)
            castFrom = JSONObject().put("id", data.optInt("id")).put("at", realPosition() / 1000.0).toString()
            finish()
        }
        // Solo con l'audio 5.1/7.1 (o se e' gia' acceso, per poterlo spegnere)
        if (multiCh || vociBuilt) add("Voci chiare: " + (if (vociBuilt) "Sì" else "No")) { toggleVoci() }
        val next = data.optInt("next", 0)
        val saga = data.optJSONObject("saga")
        if (next > 0) add("Prossimo episodio") { goNext(next, false) }
        else if (saga != null) add("Film successivo") { goNext(saga.optInt("id"), false) }
        add("Opzioni") { showOptions() }
        if (touch) add("Esci") { finish() }
        rowAt = rowAt.coerceIn(0, rowActions.size - 1)
        paintFocus()
    }

    /** Ogni 250 ms: barra, tempo che manca, «Salta intro» e la scheda dei titoli di coda. */
    private fun refresh() {
        val p = player ?: return
        val now = SystemClock.elapsedRealtime()
        val posMs = realPosition()
        val pos = posMs / 1000.0
        if (shown) {
            if (now - qualityAt > 1000) showQuality()
            bar.invalidate()
            val d = durationMs()
            remainView.text = if (d > 0) format(posMs) + " / \u2212" + format((d - posMs).coerceAtLeast(0)) else format(posMs)
            stateIcon.text = if (p.playWhenReady && !finished) pauseGlyph else playGlyph
            if (pendingSeek >= 0) {
                scrubLabel.text = seekArrow + format(posMs)
                val half = scrubLabel.width / 2f
                scrubLabel.translationX = (bar.thumbX() - half).coerceIn(0f, (bar.width - scrubLabel.width).toFloat().coerceAtLeast(0f))
                scrubLabel.visibility = View.VISIBLE
                if (scrubbing) preview(posMs)
            } else {
                scrubLabel.visibility = View.INVISIBLE
                if (scrubbing) endPreview()
            }
            // Si nascondono da soli dopo 5 secondi senza tasti, se il video va
            if (p.playWhenReady && pendingSeek < 0 && !finished && now - lastKeyAt > 5000) hideControls()
        }

        // Titoli di coda: la scheda del prossimo episodio, del film dopo nella collezione o
        // «Fine» (quella di fine video resta fino alla scelta)
        val next = data.optInt("next", 0)
        if (card != 2) {
            val inCredits = creditsS > 0 && pos >= creditsS && !finished && pendingSeek < 0
            if (inCredits && card == 0 && !cardDismissed && !sleepAtEnd) showCard(1)
            else if (card == 1 && pos < creditsS - 1) hideCard()
            if (pos < creditsS - 2) cardDismissed = false
        }
        if (card > 0 && next > 0 && autoplay()) {
            if (card == 2 || p.isPlaying) cardElapsed += now - cardTickAt
            cardTickAt = now
            nextBtn.fill = (cardElapsed / COUNTDOWN.toFloat()).coerceIn(0f, 1f)
            if (cardElapsed >= COUNTDOWN && next > 0) {
                goNext(next, true)
                return
            }
        } else {
            cardTickAt = now
        }

        // Riassunto e sigla iniziale: «Salta riassunto» / «Salta intro». Dopo averli saltati un video
        // copiato riparte poco prima della fine: vale il punto chiesto, se no il pulsante tornerebbe
        val aim = pos + if (pendingSeek < 0) lateMs / 1000.0 else 0.0
        val inRecap = recapE > recapS && aim >= recapS && aim < recapE - 1.5
        val inIntro = introE > introS && aim >= introS && aim < introE - 1.5
        val end = if (inRecap) recapE else if (inIntro) introE else 0.0
        if (end == 0.0 || end != skipEnd) introDismissed = false
        if (end > 0.0) {
            skipEnd = end
            val label = if (inRecap) "Salta riassunto" else "Salta intro"
            if (skipBtn.text.toString() != label) skipBtn.text = label
        }
        setVisible(skipBtn, end > 0.0 && !finished && card == 0 && !introDismissed)
    }

    private val COUNTDOWN = 10_000L
    private val ALONE = 3 * 3600_000L

    /** L'episodio dopo parte da solo? Non se l'hai spento, se ti vuoi fermare a fine video o se
     *  nessuno tocca niente da ore: chi si e' addormentato non ritrova mezza serie «vista». */
    private fun autoplay() = prefs.getBoolean("p_autoplay", true) && !sleepAtEnd && !alone()
    private fun alone() = SystemClock.elapsedRealtime() - handAt > ALONE

    /** Android lo chiama a ogni tasto o tocco. */
    override fun onUserInteraction() {
        handAt = SystemClock.elapsedRealtime()
    }

    private fun setVisible(b: Pill, on: Boolean) {
        val want = if (on) View.VISIBLE else View.GONE
        if (b.visibility == want) return
        val before = floats().isNotEmpty()
        b.visibility = want
        val list = floats()
        if (on && !before && !(shown && zone == Zone.ROW)) {
            zone = Zone.FLOAT
            floatAt = list.size - 1
        }
        if (list.isEmpty() && zone == Zone.FLOAT) zone = Zone.BAR
        floatAt = floatAt.coerceIn(0, (list.size - 1).coerceAtLeast(0))
        paintFocus()
    }

    /** kind 1: sono partiti i titoli di coda; kind 2: il video e' finito. */
    private fun showCard(kind: Int) {
        card = kind
        cardElapsed = 0
        cardTickAt = SystemClock.elapsedRealtime()
        nextBtn.fill = 0f
        creditsBtn.text = if (kind == 1) "Guarda i titoli di coda" else "Esci"
        val saga = data.optJSONObject("saga")
        val scene = if (kind == 1) sceneText() else ""
        val label: String
        if (data.optInt("next", 0) > 0) {
            nextBtn.text = "Prossimo episodio"
            label = listOf(if (alone()) "Stai ancora guardando?" else "Prossimo episodio", data.optString("next_label"))
                .filter { it.isNotBlank() }.joinToString(" · ")
            if (ahead == null && autoplay()) readyNext()
        } else if (saga != null) {
            nextBtn.text = "Film successivo"
            label = "Prossimo film della collezione · ${sagaLabel(saga)}"
        } else {
            // Film (o ultimo episodio) senza seguito: «Fine» lo segna come visto ed esce
            nextBtn.text = "Fine"
            label = if (scene.isEmpty()) "Titoli di coda" else ""
        }
        nextInfo.text = listOf(label, scene).filter { it.isNotBlank() }.joinToString("\n")
        nextInfo.visibility = View.VISIBLE
        setVisible(skipBtn, false)
        setVisible(creditsBtn, true)
        setVisible(nextBtn, true)
        if (!(shown && zone == Zone.ROW)) {
            zone = Zone.FLOAT
            // Con una scena nei titoli il pulsante pronto e' «Guarda i titoli di coda»
            floatAt = floats().indexOf(if (scene.isEmpty()) nextBtn else creditsBtn)
        }
        if (kind == 2) hideControls()
        shade.animate().alpha(if (shown) 1f else 0.6f).setDuration(200).start()
        paintFocus()
    }

    /** Le scene nei titoli di coda di un film (lo dice il server): 1 durante, 2 dopo, 3 tutte e due. */
    private fun sceneText() = when (data.optInt("stinger", 0)) {
        1 -> "C'è una scena durante i titoli di coda"
        2 -> "C'è una scena dopo i titoli di coda"
        3 -> "Ci sono scene durante e dopo i titoli di coda"
        else -> ""
    }

    private fun hideCard() {
        if (card == 0) return
        card = 0
        nextBtn.fill = 0f
        nextInfo.visibility = View.GONE
        setVisible(creditsBtn, false)
        setVisible(nextBtn, false)
        if (!shown) shade.animate().alpha(0f).setDuration(200).start()
    }

    private fun pressFloat() {
        val b = floats().getOrNull(floatAt) ?: return
        when (b) {
            skipBtn -> {
                introDismissed = true
                setVisible(skipBtn, false)
                seekExact = true
                jumpTo(((if (skipEnd > 0.0) skipEnd else introE) * 1000).toLong())
            }
            creditsBtn -> if (card == 2) finish() else {
                cardDismissed = true
                hideCard()
            }
            nextBtn -> {
                val saga = data.optJSONObject("saga")
                when {
                    data.optInt("next", 0) > 0 -> goNext(data.optInt("next", 0), true)
                    saga != null -> goNext(saga.optInt("id"), true)
                    else -> { report(true); finished = true; hideCard(); finish() }
                }
            }
        }
    }

    /** Indietro: chiude i comandi, poi «Salta intro» o la scheda, poi esce. */
    private fun onBack() {
        val playing = player?.playWhenReady == true && !finished
        when {
            shown && playing -> hideControls()
            card == 2 -> finish()
            card == 1 -> {
                cardDismissed = true
                hideCard()
            }
            skipBtn.visibility == View.VISIBLE -> {
                introDismissed = true
                setVisible(skipBtn, false)
            }
            else -> finish()
        }
    }

    /** A un altro episodio (o film). fromCard: dalla scheda dei titoli di coda, quindi questo e' visto. */
    private fun goNext(next: Int, fromCard: Boolean, startMs: Long? = 0L, message: String = "Avvio il successivo") {
        if (next <= 0) return
        report(fromCard)
        finished = true
        hideCard()
        player?.pause()
        playNext(next, startMs, message)
    }

    private fun rows(a: JSONArray?) = (0 until (a?.length() ?: 0)).mapNotNull { a?.optJSONObject(it) }

    /** Gli episodi della serie, dalla stagione che si guarda: se ne sceglie un altro senza uscire. */
    private fun showEpisodes() {
        val id = data.optInt("id")
        thread {
            val show = try { JSONObject(Net.get(api("/api/shows/${data.optInt("show_id")}"))) } catch (_: Exception) { JSONObject() }
            runOnUiThread {
                if (isFinishing || data.optInt("id") != id) return@runOnUiThread
                val seasons = rows(show.optJSONArray("seasons"))
                val at = seasons.indexOfFirst { s -> rows(s.optJSONArray("episodes")).any { it.optInt("id") == id } }
                if (seasons.isEmpty()) showOsd("Non riesco a leggere gli episodi: riprova", 3000)
                else pickEpisode(show.optString("title"), seasons, maxOf(0, at))
            }
        }
    }

    private fun pickEpisode(title: String, seasons: List<JSONObject>, at: Int) {
        val names = seasons.map { s -> s.optInt("season").let { if (it == 0) "Speciali" else "Stagione $it" } }
        val eps = rows(seasons[at].optJSONArray("episodes"))
        val labels = eps.map { e ->
            val left = e.optDouble("duration", 0.0) - e.optDouble("position", 0.0)
            "${e.optInt("episode")}. ${e.optString("title")}" + when {
                e.optBoolean("offline") -> "  ·  non disponibile"
                e.optDouble("position", 0.0) > 20 && left > 0 -> "  ·  mancano ${(left / 60).toInt().coerceAtLeast(1)} min"
                e.optBoolean("watched") -> "  ·  visto"
                else -> ""
            }
        }
        val more = if (seasons.size > 1) listOf("Altre stagioni…") else listOf()
        pick("$title · ${names[at]}", labels + more, eps.indexOfFirst { it.optInt("id") == data.optInt("id") }) { i ->
            val e = eps.getOrNull(i)
            when {
                e == null -> pick("Stagioni", names, at) { pickEpisode(title, seasons, it) }
                e.optBoolean("offline") -> showOsd("Il file di questo episodio adesso non c'è", 3000)
                e.optInt("id") != data.optInt("id") ->
                    goNext(e.optInt("id"), false, null, "Avvio l'episodio ${e.optInt("episode")}")
            }
        }
    }

    /** I capitoli del file (li manda il server): dove comincia ognuno, in millisecondi, e come si chiama. */
    private fun chapters() = (data.optJSONArray("chapters") ?: JSONArray()).let { a ->
        (0 until a.length()).map { i ->
            val c = a.getJSONArray(i)
            (c.getDouble(0) * 1000).toLong() to c.getString(1).ifEmpty { "Capitolo ${i + 1}" }
        }
    }

    private fun showChapters() {
        val list = chapters()
        pick("Capitoli", list.map { (ms, name) -> "$name  ·  ${format(ms)}" }, list.indexOfLast { it.first <= realPosition() }) {
            jumpTo(list[it].first)
        }
    }

    /** Salto immediato (senza aspettare altri tasti): «Salta intro», un capitolo. */
    private fun jumpTo(ms: Long) {
        seekAbs(ms, null)
        handler.removeCallbacks(applySeek)
        handler.post(applySeek)
    }

    private fun togglePlay() {
        val p = player ?: return
        when {
            p.playbackState == Player.STATE_IDLE || p.playbackState == Player.STATE_ENDED ->
                if (!finished) open(data, realPosition(), transcoding)
            // Si guarda cosa e' stato chiesto (play o pausa), non se il video sta scorrendo
            // in questo istante: mentre caricava, OK non faceva nulla.
            p.playWhenReady -> { p.pause(); partyAct("pause", realPosition()) }
            else -> {
                lastMoveAt = SystemClock.elapsedRealtime()
                p.play()
                partyAct("play", realPosition())
            }
        }
    }

    // ---- Sigle: le manda il server con il video; se non le aveva ancora pronte
    // (le sta cercando in quel momento) le si richiede poco dopo.

    private fun readMarks(d: JSONObject) {
        introS = d.optDouble("intro_start", 0.0).takeIf { it.isFinite() } ?: 0.0
        introE = d.optDouble("intro_end", 0.0).takeIf { it.isFinite() } ?: 0.0
        creditsS = d.optDouble("credits", 0.0).takeIf { it.isFinite() } ?: 0.0
        recapS = d.optDouble("recap_start", 0.0).takeIf { it.isFinite() } ?: 0.0
        recapE = d.optDouble("recap_end", 0.0).takeIf { it.isFinite() } ?: 0.0
    }

    private fun fetchMarks(id: Int) {
        if (marksTries >= 30 || id <= 0) return
        marksTries++
        handler.postDelayed({
            if (data.optInt("id") == id && !isFinishing) {
                thread {
                    val m = try {
                        JSONObject(Net.get(api("/api/marks/$id")))
                    } catch (_: Exception) {
                        null
                    }
                    runOnUiThread {
                        if (data.optInt("id") != id || isFinishing) return@runOnUiThread
                        if (m != null && !m.optBoolean("marks_pending")) {
                            for (k in listOf("intro_start", "intro_end", "credits", "recap_start", "recap_end")) data.put(k, m.optDouble(k, 0.0))
                            readMarks(data)
                            // Il riassunto si cerca dopo le sigle: si richiede finche' non c'e'
                            if (m.optBoolean("recap_pending")) fetchMarks(id)
                        } else {
                            fetchMarks(id)
                        }
                    }
                }
            }
        // I titoli di un film si trovano con calma: dopo i primi tentativi una volta al minuto
        }, if (marksTries == 1) 6_000L else if (marksTries <= 8) 10_000L else 60_000L)
    }

    // ---- Finestre di scelta aperte dalla fila dei bottoni

    private fun showAudioSubs() {
        hideControls()
        val items = mutableListOf<Pair<String, () -> Unit>>()
        audioSubItems(items)
        if (items.isEmpty()) {
            showOsd("Nessuna altra lingua o sottotitolo per questo video", 3000)
            return
        }
        AlertDialog.Builder(this).setTitle("Audio e sottotitoli")
            .setItems(items.map { it.first }.toTypedArray()) { _, i -> items[i].second() }
            .show()
    }

    private fun sagaLabel(saga: JSONObject): String =
        "«${saga.optString("title")}»" + (if (saga.optInt("year") > 0) " (${saga.optInt("year")})" else "")

    /** startMs null = dal punto dove lo si era lasciato. */
    private fun playNext(next: Int, startMs: Long? = 0L, message: String = "Avvio il successivo", fromParty: Boolean = false) {
        val pressed = System.currentTimeMillis()
        val early = ahead?.d?.takeIf { it.optInt("id") == next && !gone }
        if (early != null) {
            goInto(early, if (startMs == null || startMs > 2000) startMs else 0, message, fromParty, pressed)
            return
        }
        thread {
            try {
                val info = askVideo(next)
                runOnUiThread { if (!isFinishing && player != null) goInto(info, startMs, message, fromParty, pressed) }
            } catch (_: Exception) {
                runOnUiThread { locate({ finish() }, { playNext(next, startMs, message, fromParty) }) }
            }
        }
    }

    /** Come si apre un altro titolo (si aspetta la risposta del server). */
    private fun askVideo(id: Int) = JSONObject(Net.get(api("/api/play/$id")))

    /** Si apre come questo: anche lui online con la qualita' automatica, o in casa, e nella serie con le stesse lingue. */
    private fun likeThis(info: JSONObject) {
        if (data.optBoolean("abr_on") && info.optString("abr").isNotEmpty()) info.put("abr_on", true)
        if (data.optBoolean("local")) info.put("local", true)
        if (info.optString("group") == data.optString("group") && data.has("lang_memo")) info.put("lang_memo", data.optJSONObject("lang_memo"))
    }

    private fun goInto(info: JSONObject, startMs: Long?, message: String, fromParty: Boolean, pressed: Long) {
        val at = startMs ?: (info.optDouble("start", 0.0) * 1000).toLong()
        likeThis(info)
        info.put("pressed", pressed)
        stopSearching()        // ha risposto
        Toast.makeText(this, message, Toast.LENGTH_SHORT).show()
        // Ogni nuovo episodio riparte come la prima volta: sottotitoli spenti,
        // salvo quelli forzati
        autoSubs = true
        subOff()
        open(info, at, false)
        // Insieme: l'episodio dopo (o il titolo scelto) vale per tutti
        if (!fromParty) partyAct("item", at, info)
    }

    private fun format(ms: Long): String {
        val total = ms / 1000
        val h = total / 3600
        val m = total % 3600 / 60
        val s = total % 60
        return if (h > 0) String.format(Locale.US, "%d:%02d:%02d", h, m, s) else String.format(Locale.US, "%d:%02d", m, s)
    }

    // ---- Salti

    private val steps = mapOf("short" to (5_000L to 10_000L), "normal" to (10_000L to 30_000L), "long" to (30_000L to 60_000L))
    private fun step() = steps[prefs.getString("p_step", "normal")] ?: (10_000L to 30_000L)
    private fun stepBack() = step().first
    private fun stepForward() = step().second

    private fun seekBy(deltaMs: Long) {
        // In avanti si conta dal punto chiesto prima: un video copiato riparte da piu' indietro, e un
        // salto corto resterebbe sempre li'
        val from = if (pendingSeek >= 0) pendingSeek else realPosition() + if (deltaMs > 0) lateMs else 0L
        seekAbs(from + deltaMs, if (deltaMs < 0) "◀◀  " else "▶▶  ")
    }

    /** Tutti i salti passano di qui. Premendo piu' volte di fila si sommano e parte un
     *  salto solo quando ci si ferma: tanti salti uno dietro l'altro (ognuno apre un
     *  collegamento nuovo col PC, o fa ripartire la conversione) bloccavano il video. */
    private fun seekAbs(positionMs: Long, arrow: String?) {
        if (player == null) return
        settledAt = SystemClock.elapsedRealtime()
        val duration = durationMs()
        var target = positionMs.coerceAtLeast(0)
        if (duration > 0) target = target.coerceAtMost((duration - 3000).coerceAtLeast(0))
        // La freccia accanto all'ora sopra la barra: da che parte si sta andando
        seekArrow = when {
            arrow == null -> ""
            target < realPosition() -> "◀◀ "
            else -> "▶▶ "
        }
        pendingSeek = target
        handler.removeCallbacks(applySeek)
        handler.postDelayed(applySeek, if (transcoding) 600 else 300)
        if (arrow != null && !shown) {
            showOsd(arrow + format(target) + (if (duration > 0) " / " + format(duration) else ""))
        }
    }

    /** Ci si va. Di solito al fotogramma chiave prima: il punto esatto farebbe aspettare, coi 4K, che si
     *  decodifichino secondi di video. Preciso in sala, per essere pari con gli altri, e per «Salta intro»,
     *  se no se ne rivede la fine. Un salto corto in avanti puo' restare dov'e': vale il fotogramma dopo. */
    private fun goTo(ms: Long, exact: Boolean) {
        val p = player ?: return
        lastMoveAt = SystemClock.elapsedRealtime()
        if (transcoding) { reopen(ms, true); return }
        val step = ms - p.currentPosition
        p.setSeekParameters(when {
            exact -> SeekParameters.EXACT
            step in 1..12_000 -> SeekParameters((step - 1000).coerceAtLeast(0) * 1000, Long.MAX_VALUE)
            else -> SeekParameters.PREVIOUS_SYNC
        })
        p.seekTo(ms)
    }

    // ---- Anteprima
    // Scorrendo (tasto tenuto premuto o dito sulla barra) sopra l'ora si vede com'e' il video
    // in quel punto: un'immagine alla volta, poi quella dell'ultimo punto. Per un salto solo
    // non si chiede: arriverebbe a salto fatto, e intanto il PC leggerebbe due cose insieme.

    private fun preview(posMs: Long) {
        val id = data.optInt("id")
        val path = data.optString("frame")          // vuoto: server che non le sa fare
        val t = posMs / 10_000 * 10
        if (path.isNotEmpty() && !frameBusy && frameBad < 2 && t != frameAt) {
            frameBusy = true
            thread {
                val pic = Net.picture(abs(path) + "?t=$t")
                runOnUiThread {
                    frameBusy = false
                    frameBad = if (pic == null) frameBad + 1 else 0
                    if (pic != null && scrubbing && data.optInt("id") == id) {
                        frameAt = t
                        scrubFrame.setImageBitmap(pic)
                        scrubFrame.visibility = View.VISIBLE
                        titleView.alpha = 0f        // il titolo sta li' sotto
                        subRow.alpha = 0f
                    }
                }
            }
        }
        val at = IntArray(2)
        barFrame.getLocationInWindow(at)
        val edge = dp(8).toFloat()
        val room = (playerView.width - scrubFrame.width - edge).coerceAtLeast(edge)
        scrubFrame.translationX = (at[0] + bar.thumbX() - scrubFrame.width / 2f).coerceIn(edge, room)
        scrubFrame.translationY = (at[1] - scrubFrame.height - dp(4)).toFloat()
    }

    private fun endPreview() {
        scrubbing = false
        frameAt = -1
        scrubFrame.visibility = View.INVISIBLE
        scrubFrame.setImageBitmap(null)
        titleView.alpha = 1f
        subRow.alpha = 1f
    }

    // ---- Opzioni

    private class TrackRef(val group: Tracks.Group, val index: Int, val label: String, val selected: Boolean)

    private fun languageName(code: String?): String? {
        if (code.isNullOrBlank() || code == "und") return null
        val name = Locale(code).getDisplayLanguage(Locale.ITALIAN)
        return if (name.isBlank() || name == code) code.uppercase(Locale.ROOT)
        else name.replaceFirstChar { it.titlecase(Locale.ITALIAN) }
    }

    private fun describe(f: Format, number: Int, audio: Boolean): String {
        // «Italiano · 5.1», ma non «Italiano · Italiano 5.1» se il nome della traccia lo dice gia'
        val name = languageName(f.language)
        val label = f.label.orEmpty()
        val parts = listOf(name.orEmpty().takeUnless { label.startsWith(it, true) }.orEmpty(), label)
            .filter { it.isNotBlank() }.ifEmpty { listOf(name ?: "Traccia $number") }.toMutableList()
        if (audio) {
            val codec = (f.sampleMimeType ?: "").substringAfter('/').removePrefix("x-").removePrefix("vnd.")
                .substringBefore(';').replace("mp4a-latm", "aac").uppercase(Locale.ROOT)
            val channels = when (f.channelCount) {
                1 -> "mono"; 2 -> "stereo"; 6 -> "5.1"; 7 -> "6.1"; 8 -> "7.1"; else -> ""
            }
            val detail = listOf(codec, channels).filter { it.isNotBlank() }.joinToString(" ")
            if (detail.isNotBlank()) parts.add(detail)
        }
        return parts.joinToString(" · ")
    }

    private fun trackList(type: Int): List<TrackRef> {
        val p = player ?: return listOf()
        val out = mutableListOf<TrackRef>()
        for (group in p.currentTracks.groups) {
            if (group.type != type) continue
            for (i in 0 until group.length) {
                if (!group.isTrackSupported(i)) continue
                val f = group.getTrackFormat(i)
                out.add(TrackRef(group, i, describe(f, out.size + 1, type == C.TRACK_TYPE_AUDIO),
                    group.isTrackSelected(i) || (subWait.isNotEmpty() && subUrl(f) == subWait)))
            }
        }
        return out
    }

    /** La traccia da usare per quel tipo (audio o sottotitoli); null: nessuna. */
    private fun useTrack(type: Int, group: Tracks.Group?, i: Int = 0) {
        val p = player ?: return
        val b = p.trackSelectionParameters.buildUpon().clearOverridesOfType(type).setTrackTypeDisabled(type, group == null)
        if (group != null) b.setOverrideForType(TrackSelectionOverride(group.mediaTrackGroup, i))
        p.trackSelectionParameters = b.build()
    }

    // I sottotitoli scelti che il PC sta ancora preparando: negli elenchi contano gia' come accesi.
    // subTurn cambia a ogni scelta: chi aspettava quelli di prima smette
    private var subWait = ""
    @Volatile
    private var subTurn = 0

    private fun subUrl(f: Format) = f.id.orEmpty().substringAfter(':')      // il lettore ci mette davanti il numero

    private fun setSub(group: Tracks.Group?, i: Int = 0, wait: String = "") {
        subTurn++
        subWait = wait
        useTrack(C.TRACK_TYPE_TEXT, group, i)
    }

    private fun subOff() = setSub(null)

    /** Accende dei sottotitoli. Quelli dentro il file, col video convertito, la prima volta il PC li deve preparare
     *  (intanto risponde senza testo): il video va avanti, e si accendono appena ci sono. False: si aspettano. */
    private fun subOn(group: Tracks.Group, i: Int): Boolean {
        val url = subUrl(group.getTrackFormat(i))
        val inside = data.optJSONArray("esubs_all") ?: JSONArray()
        val late = (0 until inside.length()).map { inside.getJSONObject(it) }
            .firstOrNull { it.optString("url") == url && !it.optBoolean("ready") }
        if (late == null) {
            setSub(group, i)
            return true
        }
        setSub(null, wait = url)
        val turn = subTurn
        thread {
            var tries = 0
            while (turn == subTurn && !isFinishing) {
                val text = try { Net.get(abs(url)) } catch (_: FileNotFoundException) { null } catch (_: IOException) { "" }
                if (text == "") { Thread.sleep(minOf(++tries, 15) * 1000L); continue }
                runOnUiThread {
                    if (turn != subTurn) return@runOnUiThread
                    if (text == null) { subOff(); showOsd("Questi sottotitoli non si leggono", 3000); return@runOnUiThread }
                    late.put("ready", true)
                    setSub(group, i)
                }
                return@thread
            }
        }
        return false
    }

    /** La lingua scelta qui o dal telefono, per posto nell'elenco: vale anche per gli altri episodi. Torna cosa dire. */
    private fun chooseAudio(i: Int): String? {
        if (transcoding || abrMode) {
            val t = serverTracks.getOrNull(i) ?: return null
            rememberAudio(t.optString("title"), t.optString("lang"), t.optInt("channels"))
            if (i != serverAudio) {
                serverAudio = i
                reopen(realPosition(), transcoding)
            }
            return "Audio: " + serverAudios[i]
        }
        val t = trackList(C.TRACK_TYPE_AUDIO).getOrNull(i) ?: return null
        val f = t.group.getTrackFormat(t.index)
        rememberAudio(f.label, f.language, f.channelCount)
        useTrack(C.TRACK_TYPE_AUDIO, t.group, t.index)
        return "Audio: " + t.label
    }

    /** Lo stesso per i sottotitoli (-1: nessuno). */
    private fun chooseSub(i: Int): String? {
        val t = trackList(C.TRACK_TYPE_TEXT).getOrNull(i)
        rememberSub(t?.let { it.group.getTrackFormat(it.index) })
        if (t == null) { subOff(); return null }
        return "Sottotitoli: " + t.label + (if (subOn(t.group, t.index)) "" else " (il PC li sta preparando)")
    }

    private fun pick(title: String, labels: List<String>, checked: Int, onPick: (Int) -> Unit) {
        val list = AlertDialog.Builder(this).setTitle(title)
            .setSingleChoiceItems(labels.toTypedArray(), checked) { dialog, i ->
                dialog.dismiss()
                onPick(i)
            }
            .show().listView
        // Un elenco lungo si apre sulla voce in uso, con quelle prima in vista
        list.post { if (checked > 0) list.setSelectionFromTop(checked, dp(96)) }
    }

    private val subSizes = listOf(0.7f to "Piccoli", 1f to "Normali", 1.35f to "Grandi", 1.75f to "Molto grandi")
    // Stile dei sottotitoli: stesse scelte del player web (SUB_STYLE in app.js); "" = di partenza
    private val subColors = listOf("" to "Bianco", "y" to "Giallo", "c" to "Azzurro", "g" to "Verde")
    private val subBgs = listOf("" to "Riquadro velato", "b" to "Riquadro nero", "o" to "Nessuno, con contorno", "n" to "Nessuno, con ombra")
    private val subFonts = listOf("" to "Moderno", "b" to "Moderno grassetto", "s" to "Classico", "m" to "Macchina da scrivere")
    private val resizeModes = listOf(
        AspectRatioFrameLayout.RESIZE_MODE_FIT to "Adatta (tutto il video)",
        AspectRatioFrameLayout.RESIZE_MODE_ZOOM to "Riempi lo schermo (ritaglia i bordi)",
        AspectRatioFrameLayout.RESIZE_MODE_FILL to "Allarga (deforma)"
    )
    private val speeds = listOf(0.5f, 0.75f, 1f, 1.25f, 1.5f, 2f)

    /** Applica le preferenze salvate: stile dei sottotitoli e formato dell'immagine. */
    private fun applyLook() {
        val size = prefs.getFloat("p_subsize", 1f)
        val color = when (prefs.getString("p_subcolor", "")) {
            "y" -> 0xFFFFE14D.toInt(); "c" -> 0xFF8FE6FF.toInt(); "g" -> 0xFFA6F58C.toInt(); else -> Color.WHITE
        }
        val bg = prefs.getString("p_subbg", "")
        val font = when (prefs.getString("p_subfont", "")) {
            "b" -> Typeface.create(Typeface.SANS_SERIF, Typeface.BOLD)
            "s" -> Typeface.SERIF
            "m" -> Typeface.MONOSPACE
            else -> Typeface.SANS_SERIF
        }
        playerView.subtitleView?.let {
            it.setApplyEmbeddedFontSizes(false)
            it.setFractionalTextSize(SubtitleView.DEFAULT_TEXT_SIZE_FRACTION * size)
            it.setStyle(
                CaptionStyleCompat(
                    color,
                    when (bg) { "b" -> Color.BLACK; "o", "n" -> Color.TRANSPARENT; else -> 0x99000000.toInt() },
                    Color.TRANSPARENT,
                    when (bg) { "o" -> CaptionStyleCompat.EDGE_TYPE_OUTLINE; "n" -> CaptionStyleCompat.EDGE_TYPE_DROP_SHADOW; else -> CaptionStyleCompat.EDGE_TYPE_NONE },
                    Color.BLACK,
                    font
                )
            )
        }
        playerView.resizeMode = prefs.getInt("p_resize", AspectRatioFrameLayout.RESIZE_MODE_FIT)
    }

    private fun speedLabel(s: Float) = if (s == 1f) "Normale" else s.toString().removeSuffix(".0") + "×"

    // ---- Sottotitoli da internet (li cerca e li scarica il server, da OpenSubtitles)

    private val onlineLangs = listOf("it" to "Italiano", "en" to "English", "es" to "Español", "fr" to "Français", "de" to "Deutsch")
    private var pendingSubLabel: String? = null    // da accendere appena il video ricaricato e' pronto

    private fun findSubs() {
        val at = onlineLangs.indexOfFirst { it.first == prefs.getString("p_oslang", "it") }.coerceAtLeast(0)
        pick("Cerca sottotitoli in…", onlineLangs.map { it.second }, at) { i ->
            val lang = onlineLangs[i].first
            prefs.edit().putString("p_oslang", lang).apply()
            val id = data.optInt("id")
            showOsd("Cerco i sottotitoli…", 20000)
            thread {
                val res = try {
                    JSONObject(Net.get(api("/api/subs-online/$id?langs=$lang"), 30000))
                } catch (_: Exception) {
                    null
                }
                runOnUiThread {
                    if (isFinishing || data.optInt("id") != id) return@runOnUiThread
                    osd.visibility = View.GONE
                    val list = res?.optJSONArray("results")
                    val had = res?.optJSONArray("downloaded")?.let { d -> (0 until d.length()).any { d.optString(it) == lang } } == true
                    when {
                        res == null -> showOsd("Il server non risponde", 3000)
                        !res.optBoolean("ok") -> showOsd(res.optString("error", "Ricerca non riuscita"), 5000)
                        (list == null || list.length() == 0) && !had -> showOsd("Nessun sottotitolo trovato in questa lingua", 3000)
                        // La prima volta li sceglie BunkerPlex: il migliore che combacia con l'audio
                        !had -> getSubs(JSONObject().put("auto", true).put("lang", lang))
                        else -> {
                            val rows = (0 until (list?.length() ?: 0)).map { list!!.getJSONObject(it) }
                            val cur = rows.indexOfFirst { it.optBoolean("current") }
                            val labels = rows.map { s ->
                                // Sito di provenienza e, se il sito lo dice, quante volte e' stato scaricato
                                val src = s.optString("source").ifBlank { null }?.let { name ->
                                    if (s.optBoolean("downloads_known", true))
                                        name + String.format(Locale.ITALIAN, " · %,d download", s.optInt("downloads"))
                                    else name
                                }
                                val notes = listOfNotNull(
                                    if (s.optBoolean("current")) "● in uso adesso" else null,
                                    src,
                                    if (s.optBoolean("match")) "✓ fatti per questo file" else null,
                                    if (s.optBoolean("hi")) "per non udenti" else null,
                                    if (s.optBoolean("forced")) "forzati: solo cartelli e parti in altre lingue" else null,
                                    if (s.optBoolean("pack")) "dal pacchetto della stagione" else null,
                                    if (s.optBoolean("machine")) "tradotti in automatico" else null,
                                    if (src == null) s.optInt("downloads").takeIf { it > 0 }?.let { String.format(Locale.ITALIAN, "%,d download", it) } else null
                                )
                                s.optString("release").ifBlank { s.optString("language") } +
                                    (if (notes.isEmpty()) "" else "\n" + notes.joinToString(" · "))
                            }
                            // Quelli scaricati sono sbagliati: se ne sceglie un altro o si tolgono
                            val all = listOf("Il migliore, scelto in automatico\nprova i più adatti e tiene il primo che combacia con l'audio") +
                                labels + (if (had) listOf("Togli quelli scaricati da internet") else listOf())
                            // Sotto il titolo: da quali siti e quanti se ne possono ancora scaricare oggi
                            val srcs = res.optJSONArray("sources")
                            val head = (0 until (srcs?.length() ?: 0)).joinToString(" · ") { n ->
                                val x = srcs!!.getJSONObject(n)
                                val name = x.optString("name")
                                if (!x.optBoolean("ok")) name + ": " + x.optString("error").removePrefix("$name: ")
                                else name + ": " + x.optInt("count") + " trovati" +
                                    (if (x.has("remaining") && !x.isNull("remaining"))
                                        ", ancora " + x.optInt("remaining") + " oggi" + (if (x.optString("src") == "subdl") " per tutti" else "")
                                    else "")
                            }
                            // Prima riga (non si sceglie): le fonti, come nel browser
                            val top = if (head.isBlank()) 0 else 1
                            AlertDialog.Builder(this).setTitle(if (had) "Cambia i sottotitoli" else "Scegli i sottotitoli")
                                .setItems((if (top == 1) listOf("Fonti\n$head") + all else all).toTypedArray()) { _, i2 ->
                                    val k = i2 - top - 1
                                    when {
                                        k == -1 -> getSubs(JSONObject().put("auto", true).put("lang", lang))
                                        k < 0 -> {}
                                        k >= rows.size -> dropSubs(lang)
                                        k != cur -> getSubs(rows[k])
                                    }
                                }
                                .show()
                        }
                    }
                }
            }
        }
    }

    private fun dropSubs(lang: String) {
        val id = data.optInt("id")
        val body = JSONObject().put("remove", true).put("lang", lang)
        thread {
            val res = try {
                JSONObject(Net.post(api("/api/subs-online/$id"), body.toString(), 15000))
            } catch (_: Exception) {
                null
            }
            runOnUiThread {
                if (isFinishing || player == null || data.optInt("id") != id) return@runOnUiThread
                val subs = res?.optJSONArray("subs")
                if (res == null || !res.optBoolean("ok") || subs == null) {
                    showOsd(res?.optString("error", "Non riuscito") ?: "Il server non risponde", 4000)
                    return@runOnUiThread
                }
                data.put("subs", subs)
                subOff()
                reopen(realPosition(), transcoding)
                showOsd("Sottotitoli da internet tolti", 2500)
            }
        }
    }

    private fun getSubs(s: JSONObject) {
        val id = data.optInt("id")
        val auto = s.optBoolean("auto")
        val body = if (auto) JSONObject().put("auto", true).put("lang", s.optString("lang"))
        else JSONObject().put("file_id", s.optLong("file_id")).put("lang", s.optString("lang"))
            .put("release", s.optString("release"))
        showOsd(if (auto) "Cerco il sottotitolo migliore e lo confronto con l'audio…" else "Scarico i sottotitoli…",
            if (auto) 120000 else 20000)
        thread {
            val res = try {
                JSONObject(Net.post(api("/api/subs-online/$id"), body.toString(), if (auto) 150000 else 45000))
            } catch (_: Exception) {
                null
            }
            runOnUiThread {
                if (isFinishing || player == null || data.optInt("id") != id) return@runOnUiThread
                osd.visibility = View.GONE
                val subs = res?.optJSONArray("subs")
                when {
                    res == null -> showOsd("Il server non risponde", 3000)
                    !res.optBoolean("ok") || subs == null -> showOsd(res.optString("error", "Download non riuscito"), 5000)
                    else -> {
                        data.put("subs", subs)
                        pendingSubLabel = subs.optJSONObject(res.optInt("index"))?.optString("label")
                        // Vale anche per gli altri episodi: lì si accendono quelli in questa lingua
                        remember("sub", JSONObject().put("lang", s.optString("lang")).put("forced", false)
                            .put("online", true).put("label", pendingSubLabel ?: "")
                            .put("name", (pendingSubLabel ?: "").substringBefore(" · ")))
                        // Si ricarica il video dallo stesso punto, con il sottotitolo nuovo tra quelli esterni
                        reopen(realPosition(), transcoding)
                        val left = if (res.isNull("remaining")) "" else
                            " · da ${res.optString("source").ifBlank { "internet" }} ancora ${res.optInt("remaining")} oggi"
                        Toast.makeText(this, (if (auto) "Messo il sottotitolo migliore (puoi cambiarlo da Cerca su internet)"
                            else "Sottotitoli scaricati") + left, Toast.LENGTH_LONG).show()
                    }
                }
            }
        }
    }

    // ---- Sottotitoli forzati: quelli che traducono solo i cartelli o le frasi in
    // un'altra lingua. Si accendono da soli a ogni nuovo video, se sono nella lingua
    // dell'audio (o se una delle due lingue non e' indicata); gli altri restano spenti.
    private var autoSubs = true

    private fun isForced(f: Format): Boolean {
        val label = (f.label ?: "").lowercase(Locale.ROOT)
        return (f.selectionFlags and C.SELECTION_FLAG_FORCED) != 0 ||"forced" in label || "forzat" in label
    }

    private fun lang(code: String?): String =
        (code ?: "").lowercase(Locale.ROOT).let { if (it == "und") "" else Util.normalizeLanguageCode(it) ?: it }

    private fun applyAutoSubs(tracks: Tracks) {
        if (!autoSubs || pendingSubLabel != null || tracks.groups.isEmpty()) return
        autoSubs = false
        var audio = ""
        for (g in tracks.groups) {
            if (g.type != C.TRACK_TYPE_AUDIO) continue
            for (i in 0 until g.length) if (g.isTrackSelected(i)) audio = lang(g.getTrackFormat(i).language)
        }
        if (transcoding || abrMode) audio = lang(serverTracks.getOrNull(serverAudio)?.optString("lang"))   // il flusso non la dice
        var best: Pair<Tracks.Group, Int>? = null
        var bestScore = 0
        for (g in tracks.groups) {
            if (g.type != C.TRACK_TYPE_TEXT) continue
            for (i in 0 until g.length) {
                val f = g.getTrackFormat(i)
                if (!g.isTrackSupported(i) || !isForced(f)) continue
                val l = lang(f.language)
                val score = when {
                    l.isNotEmpty() && l == audio -> 3
                    l.isEmpty() || audio.isEmpty() -> 2
                    else -> 0      // forzati per un'altra lingua dell'audio: non servono
                }
                if (score > bestScore) { best = g to i; bestScore = score }
            }
        }
        val (group, index) = best ?: return
        subOn(group, index)
    }

    // ---- Lingua audio e sottotitoli ricordate per la serie o la saga
    // Le tiene la pagina, che le porta anche sugli altri dispositivi dell'account: quelle di questo
    // gruppo arrivano col video (lang_memo) e passano agli episodi dopo; una scelta fatta qui le si dice.

    private fun memo(): JSONObject = data.optJSONObject("lang_memo") ?: JSONObject().also { data.put("lang_memo", it) }

    private fun remember(what: String, value: JSONObject?) {
        val v = value ?: JSONObject.NULL
        memo().put(what, v)
        onLang?.invoke(JSONObject().put("group", data.optString("group")).put("what", what).put("value", v).toString())
    }

    private fun rememberAudio(title: String?, language: String?, channels: Int) {
        remember("audio", JSONObject().put("lang", lang(language)).put("title", title ?: "").put("ch", channels))
    }

    private fun savedAudio(d: JSONObject = data): JSONObject? = d.optJSONObject("lang_memo")?.optJSONObject("audio")

    /** Quanto somiglia alla traccia ricordata: stesso nome («Italiano 2.0») vale di piu',
     *  poi stessa lingua e canali; 0 = lingua diversa (non va bene). */
    private fun audioScore(saved: JSONObject, label: String?, language: String?, channels: Int): Int {
        val name = saved.optString("title")
        val want = saved.optString("lang")
        val sameName = name.isNotEmpty() && !label.isNullOrEmpty() && name == label
        if (want.isEmpty()) return if (sameName) 4 else 0
        if (lang(language) != want) return 0
        return 1 + (if (sameName) 4 else 0) + (if (channels == saved.optInt("ch")) 2 else 0)
    }

    private fun matchesAudio(saved: JSONObject, label: String?, language: String?, channels: Int): Boolean =
        audioScore(saved, label, language, channels) > 0

    private fun restoreAudio(tracks: Tracks) {
        if (audioRestored || transcoding || abrMode || tracks.groups.none { it.type == C.TRACK_TYPE_AUDIO }) return
        audioRestored = true
        val saved = savedAudio() ?: return
        var best: Pair<Tracks.Group, Int>? = null
        var bestScore = 0
        for (g in tracks.groups) {
            if (g.type != C.TRACK_TYPE_AUDIO) continue
            for (i in 0 until g.length) {
                val f = g.getTrackFormat(i)
                if (!g.isTrackSupported(i)) continue
                val sc = audioScore(saved, f.label, f.language, f.channelCount)
                if (sc > bestScore) { best = g to i; bestScore = sc }
            }
        }
        val (group, index) = best ?: return
        if (!group.isTrackSelected(index)) useTrack(C.TRACK_TYPE_AUDIO, group, index)
    }

    private fun savedSub(): JSONObject? = memo().optJSONObject("sub")

    private fun rememberSub(f: Format?) {
        rememberSub(f?.language, f?.label ?: "", f != null && isForced(f))
    }

    private fun rememberSub(language: String?, label: String, forced: Boolean) {
        val l = lang(language)
        if (l.isEmpty() || forced) { remember("sub", null); return }
        remember("sub", JSONObject().put("lang", l).put("forced", false)
            .put("online", "da internet" in label).put("label", label)
            .put("name", label.substringBefore(" · ").ifBlank { languageName(l) ?: l }))
    }

    /** Sottotitoli nella lingua scelta negli altri episodi, se questo li ha. */
    private fun restoreSub(tracks: Tracks) {
        if (subRestored || pendingSubLabel != null || tracks.groups.isEmpty()) return
        // I sottotitoli esterni arrivano insieme al resto: se il video ne ha, si aspettano
        if (tracks.groups.none { it.type == C.TRACK_TYPE_TEXT } && (data.optJSONArray("subs")?.length() ?: 0) > 0) return
        subRestored = true
        val saved = savedSub() ?: return
        val want = lang(saved.optString("lang"))
        if (want.isEmpty()) return
        var best: Pair<Tracks.Group, Int>? = null
        var bestScore = 0
        for (g in tracks.groups) {
            if (g.type != C.TRACK_TYPE_TEXT) continue
            for (i in 0 until g.length) {
                val f = g.getTrackFormat(i)
                if (!g.isTrackSupported(i) || lang(f.language) != want) continue
                val online = "da internet" in (f.label ?: "")
                val sc = if (isForced(f)) 1 else 4 + (if (online == saved.optBoolean("online")) 2 else 0) +
                    (if (f.label == saved.optString("label")) 1 else 0)
                if (sc > bestScore) { best = g to i; bestScore = sc }
            }
        }
        if (best == null || bestScore < 4) {
            if (data.optBoolean("subs_online") && data.optString("friend").isBlank()) {
                showOsd("Sottotitoli in " + saved.optString("name").ifBlank { want } +
                    " non presenti: li trovi su internet in Audio e sottotitoli", 5000)
            }
            return
        }
        val (group, index) = best
        autoSubs = false
        subOn(group, index)
    }

    private fun applyPendingSub() {
        val want = pendingSubLabel ?: return
        val t = trackList(C.TRACK_TYPE_TEXT).firstOrNull { it.group.getTrackFormat(it.index).label == want } ?: return
        pendingSubLabel = null
        subOn(t.group, t.index)
    }

    /** Lingua audio e sottotitoli: nelle Opzioni e nel bottone «Audio e sottotitoli». */
    private fun audioSubItems(items: MutableList<Pair<String, () -> Unit>>) {
        val tracks = trackList(C.TRACK_TYPE_AUDIO)
        val fromPc = transcoding || abrMode
        val audios = if (fromPc) serverAudios else tracks.map { it.label }
        val heard = if (fromPc) serverAudio else tracks.indexOfFirst { it.selected }
        if (audios.size > 1) {
            items.add("Lingua audio:  " + (audios.getOrNull(heard) ?: "") to {
                pick("Lingua audio", audios, heard) { i -> chooseAudio(i) }
            })
        }

        val texts = trackList(C.TRACK_TYPE_TEXT)
        if (texts.isNotEmpty()) {
            val current = texts.indexOfFirst { it.selected }
            val online = data.optBoolean("subs_online") && data.optString("friend").isBlank()
            val hasOnline = texts.any { "da internet" in it.label }
            items.add("Sottotitoli:  " + (texts.getOrNull(current)?.label ?: "No") to {
                val labels = listOf("Nessuno") + texts.map { it.label } +
                    (if (online) listOf(if (hasOnline) "Cambia o cerca altri su internet…" else "Cerca su internet…") else listOf())
                pick("Sottotitoli", labels, current + 1) { i ->
                    if (i > texts.size) findSubs() else chooseSub(i - 1)?.let { showOsd(it, 2500) }
                }
            })
            items.add("Stile dei sottotitoli" to { showSubStyle() })
        } else if (data.optBoolean("subs_online") && data.optString("friend").isBlank()) {
            items.add("Cerca sottotitoli su internet" to { findSubs() })
        }
    }

    /** Dimensione, colore, sfondo e carattere dei sottotitoli: si vede subito e il menu si riapre. */
    private fun showSubStyle() {
        val size = prefs.getFloat("p_subsize", 1f)
        val sizeAt = subSizes.indexOfFirst { it.first == size }.coerceAtLeast(0)
        fun label(list: List<Pair<String, String>>, key: String) =
            (list.firstOrNull { it.first == prefs.getString(key, "") } ?: list[0]).second
        fun choose(title: String, list: List<Pair<String, String>>, key: String) {
            val at = list.indexOfFirst { it.first == prefs.getString(key, "") }.coerceAtLeast(0)
            pick(title, list.map { it.second }, at) { i ->
                prefs.edit().putString(key, list[i].first).apply()
                applyLook()
                showSubStyle()
            }
        }
        val items = mutableListOf<Pair<String, () -> Unit>>(
            "Dimensione:  " + subSizes[sizeAt].second to {
                pick("Dimensione dei sottotitoli", subSizes.map { it.second }, sizeAt) { i ->
                    prefs.edit().putFloat("p_subsize", subSizes[i].first).apply()
                    applyLook()
                    showSubStyle()
                }
            },
            "Colore:  " + label(subColors, "p_subcolor") to { choose("Colore dei sottotitoli", subColors, "p_subcolor") },
            "Sfondo:  " + label(subBgs, "p_subbg") to { choose("Sfondo dei sottotitoli", subBgs, "p_subbg") },
            "Carattere:  " + label(subFonts, "p_subfont") to { choose("Carattere dei sottotitoli", subFonts, "p_subfont") }
        )
        val changed = size != 1f || listOf("p_subcolor", "p_subbg", "p_subfont").any { !prefs.getString(it, "").isNullOrEmpty() }
        if (changed) items.add("Come all'inizio" to {
            prefs.edit().remove("p_subsize").remove("p_subcolor").remove("p_subbg").remove("p_subfont").apply()
            applyLook()
            showSubStyle()
        })
        AlertDialog.Builder(this).setTitle("Stile dei sottotitoli")
            .setItems(items.map { it.first }.toTypedArray()) { _, i -> items[i].second() }
            .show()
    }

    /**
     * Opzioni: solo quello che serve durante la visione. Lingua e sottotitoli stanno in
     * «Audio e sottotitoli», episodio/film dopo hanno il loro bottone nella fila; quello che
     * si sceglie una volta sola sta in «Preferenze».
     */
    private fun showOptions() {
        val p = player ?: return
        hideControls()
        val items = mutableListOf<Pair<String, () -> Unit>>()
        if (data.optInt("show_id") > 0) items.add("Episodi" to { showEpisodes() })
        if (chapters().isNotEmpty()) items.add("Capitoli" to { showChapters() })

        // Qualita': sempre automatica; fuori casa si puo' forzare per questa visione
        val online = data.optBoolean("abr_on") && data.optString("abr").isNotEmpty() && data.optString("friend").isBlank()
        if (online) {
            val picks = mutableListOf("" to "Automatica")
            if (hasOrig(data)) picks.add("orig" to "Originale (serve una linea veloce)")
            picks.add("720" to "Fino a 720p (consuma meno dati)")
            val label = when (qPick) { "orig" -> "Originale"; "720" -> "Fino a 720p"; else -> "Automatica" }
            items.add("Qualità:  $label" to {
                pick("Qualità di questa visione", picks.map { it.second }, picks.indexOfFirst { it.first == qPick }.coerceAtLeast(0)) { i ->
                    qPick = picks[i].first
                    abrOff = false
                    origOff = false
                    origStalls.clear()
                    if (qPick == "") origFor = -1
                    reopen(realPosition(), false)
                }
            })
        }

        val modeAt = resizeModes.indexOfFirst { it.first == playerView.resizeMode }.coerceAtLeast(0)
        items.add("Formato immagine:  " + resizeModes[modeAt].second.substringBefore(" (") to {
            pick("Formato immagine", resizeModes.map { it.second }, modeAt) { i ->
                prefs.edit().putInt("p_resize", resizeModes[i].first).apply()
                applyLook()
            }
        })

        // (guardando insieme la velocita' e' uguale per tutti)
        val speed = p.playbackParameters.speed
        if (!partyOn) items.add("Velocità:  " + speedLabel(speed) to {
            pick("Velocità", speeds.map { speedLabel(it) }, speeds.indexOf(speed)) { i -> player?.setPlaybackSpeed(speeds[i]) }
        })

        val now = SystemClock.elapsedRealtime()
        val sleepLabel = when {
            sleepAt > 0 -> "tra ${((sleepAt - now) / 60_000 + 1).coerceAtLeast(1)} min"
            sleepAtEnd -> "a fine video"
            else -> "No"
        }
        val minutes = listOf(0, 15, 30, 45, 60, 90, -1)
        items.add("Spegnimento automatico:  $sleepLabel" to {
            pick("Metti in pausa da solo dopo…", minutes.map {
                when (it) {
                    0 -> "Mai"; -1 -> "Alla fine di questo video"; else -> "$it minuti"
                }
            }, if (sleepAtEnd) minutes.size - 1 else if (sleepAt > 0) -1 else 0) { i ->
                val m = minutes[i]
                sleepAtEnd = m == -1
                sleepAt = if (m > 0) SystemClock.elapsedRealtime() + m * 60_000L else 0
                showOsd(
                    when {
                        m > 0 -> "Pausa automatica tra $m minuti"
                        m == -1 -> "Mi fermo alla fine di questo video"
                        else -> "Spegnimento automatico disattivato"
                    }, 3000
                )
            }
        })

        // Solo per i video Dolby Vision (o se l'hai gia' spento)
        val vf = p.videoFormat
        val isDv = vf != null && (vf.sampleMimeType == MimeTypes.VIDEO_DOLBY_VISION ||
            (vf.codecs ?: "").startsWith("dv"))
        val noDv = prefs.getBoolean("p_no_dv", false)
        if (isDv || noDv) items.add("Dolby Vision:  " + (if (noDv) "No (HDR10)" else "Sì") to {
            AlertDialog.Builder(this).setTitle("Dolby Vision")
                .setMessage(
                    "Spegnilo se l'immagine mostra strisce velate o strappate, di solito sotto le bande nere: " +
                        "il video passa in HDR10, che quasi non si distingue. Vale per tutti i video su questo dispositivo."
                )
                .setPositiveButton(if (noDv) "Riaccendi" else "Spegni") { _, _ ->
                    prefs.edit().putBoolean("p_no_dv", !noDv).apply()
                    rebuildPlayer()
                    showOsd(if (noDv) "Dolby Vision acceso" else "Dolby Vision spento: video in HDR10", 3000)
                }
                .setNegativeButton("Annulla", null)
                .show()
        })

        items.add("Ricomincia dall'inizio" to { seekAbs(0, null) })
        items.add("Preferenze" to { showPlayerSettings() })
        items.add("Informazioni sul video" to { showInfo() })

        AlertDialog.Builder(this).setTitle("Opzioni")
            .setItems(items.map { it.first }.toTypedArray()) { _, i -> items[i].second() }
            .show()
    }

    /** Scelte fatte una volta, valgono per tutti i video su questo dispositivo. */
    private fun showPlayerSettings() {
        val items = mutableListOf<Pair<String, () -> Unit>>()
        val keys = steps.keys.toList()
        val stepAt = keys.indexOf(prefs.getString("p_step", "normal")).coerceAtLeast(0)
        fun stepLabel(k: String) = "Indietro ${steps.getValue(k).first / 1000} s · avanti ${steps.getValue(k).second / 1000} s"
        items.add("Durata dei salti:  −${stepBack() / 1000} s / +${stepForward() / 1000} s" to {
            pick("Durata dei salti (tasti ◀ ▶)", keys.map { stepLabel(it) }, stepAt) { i ->
                prefs.edit().putString("p_step", keys[i]).apply()
            }
        })

        val auto = prefs.getBoolean("p_autoplay", true)
        items.add("Episodio successivo da solo:  " + (if (auto) "Sì" else "No") to {
            prefs.edit().putBoolean("p_autoplay", !auto).apply()
            showOsd(if (!auto) "A fine episodio parte il successivo" else "A fine episodio si torna alla scheda", 3000)
        })
        val savedCompat = prefs.getBoolean("p_audio_app", suonaDaSola())
        if (!touch) items.add("Audio compatibile:  " + (if (audioCompat) "Sì" else "No") to {
            AlertDialog.Builder(this).setTitle("Audio compatibile")
                .setMessage(
                    "L'audio lo decodifica l'app invece della TV o dell'impianto. È già acceso se alla TV " +
                        "non risulta collegato un impianto in HDMI. Spegnilo se hai una soundbar con il cavo " +
                        "ottico: così le arriva il Dolby 5.1. Accendilo se dopo una pausa il video resta fermo."
                )
                .setPositiveButton(if (savedCompat) "Disattiva" else "Attiva") { _, _ ->
                    prefs.edit().putBoolean("p_audio_app", !savedCompat).apply()
                    audioCompat = !savedCompat
                    rebuildPlayer()
                }
                .setNegativeButton("Annulla", null)
                .show()
        })

        AlertDialog.Builder(this).setTitle("Preferenze")
            .setItems(items.map { it.first }.toTypedArray()) { _, i -> items[i].second() }
            .show()
    }

    /** La risoluzione come la si chiama di solito: 1920x800 e' un 1080p. */
    private fun heightOf(w: Int, h: Int): Int {
        val cls = maxOf(h, w * 9 / 16)
        return listOf(360, 480, 720, 1080, 2160).minBy { kotlin.math.abs(it - cls) }
    }

    // La qualita' accanto al titolo, sempre automatica: la risoluzione che arriva adesso,
    // HDR se il video arriva HDR allo schermo e la velocita' stimata dal lettore (dopo
    // qualche secondo di video: prima e' solo una stima a caso). Quando la risoluzione
    // cambia la capsula pulsa un attimo, senza scritte sopra il film.
    private fun showQuality(fallback: String = "") {
        qualityAt = SystemClock.elapsedRealtime()
        val f = player?.videoFormat
        val res = if (f != null && f.height > 0) {
            heightOf(f.width, f.height).let { if (it == 2160) "4K" else "${it}p" }
        } else fallback.ifBlank { data.optString("quality") }
        val hdr = f?.colorInfo?.colorTransfer.let { it == C.COLOR_TRANSFER_ST2084 || it == C.COLOR_TRANSFER_HLG }
        // In locale (flag "local" dalla pagina) la velocita' non si mostra
        val bps = if (!data.optBoolean("local") && qualityAt - openedAt > 5000 && (player?.totalBufferedDuration ?: 0L) > 0)
            if (abrMode) Net.line(server) * 1000L else meter.bitrateEstimate else 0L
        val mb = bps / 1e6
        val bw = if (mb >= 1) String.format(Locale.ITALY, if (mb < 10) "%.1f" else "%.0f", mb) + " Mbit/s" else ""
        val key = "$res|$hdr|$bw"
        if (key == qualityShown) return
        qualityShown = key
        if (res.isBlank() && bw.isBlank()) { qualityView.visibility = View.GONE; return }
        val t = SpannableStringBuilder()
        fun add(text: String, color: Int) {
            val a = t.length
            t.append(text)
            t.setSpan(ForegroundColorSpan(color), a, t.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
        }
        add("\u25CF  ", Color.rgb(47, 227, 154))
        add(res, Color.WHITE)
        if (hdr) add("  HDR", Color.rgb(255, 209, 102))
        if (bw.isNotBlank()) { add("   \u2193 ", Color.rgb(47, 227, 154)); add(bw, Color.rgb(207, 224, 214)) }
        qualityView.text = t
        qualityView.visibility = View.VISIBLE
        if (qualityRes.isNotBlank() && res.isNotBlank() && res != qualityRes) {
            qualityView.animate().cancel()
            qualityView.scaleX = 1.12f; qualityView.scaleY = 1.12f
            qualityView.animate().scaleX(1f).scaleY(1f).setDuration(600).start()
        }
        if (res.isNotBlank()) qualityRes = res
    }

    private fun showInfo() {
        val p = player ?: return
        val lines = mutableListOf<String>()
        p.videoFormat?.let { f ->
            val codec = (f.sampleMimeType ?: "").substringAfter('/').uppercase(Locale.ROOT)
            val fps = if (f.frameRate > 0) String.format(Locale.US, " · %.0f fps", f.frameRate) else ""
            lines.add("Video: ${f.width}×${f.height} · $codec$fps")
        }
        p.audioFormat?.let { lines.add("Audio: " + describe(it, 1, true)) }
        lines.add(
            when {
                abrMode -> "Qualità automatica" + (if (abrHeight > 0) " (${abrHeight}p)" else "") + ": segue la connessione, convertita sul PC"
                origMode -> "File originale online: la connessione lo regge"
                !transcoding -> "Riproduzione diretta del file"
                videoCopy -> "Conversione leggera sul PC (video originale)"
                else -> "Conversione completa sul PC"
            }
        )
        lines.add("Posizione: ${format(realPosition())} / ${format(durationMs())}")
        AlertDialog.Builder(this).setTitle(listOf(titleView.text, episodeView.text).filter { it.isNotBlank() }.joinToString(" — "))
            .setMessage(lines.joinToString("\n"))
            .setPositiveButton("Chiudi", null)
            .show()
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        val p = player
        if (p == null || event.action != KeyEvent.ACTION_DOWN) return super.dispatchKeyEvent(event)
        val now = SystemClock.elapsedRealtime()
        lastKeyAt = now
        val first = event.repeatCount == 0
        val floating = floats()
        when (event.keyCode) {
            KeyEvent.KEYCODE_MEDIA_REWIND -> scrub(-1, event, now)
            KeyEvent.KEYCODE_MEDIA_FAST_FORWARD -> scrub(1, event, now)
            KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE -> if (first) {
                togglePlay()
                showControls()
            }
            KeyEvent.KEYCODE_MEDIA_PLAY -> if (first) {
                if (!p.playWhenReady) togglePlay()
                showControls()
            }
            KeyEvent.KEYCODE_MEDIA_PAUSE -> if (first) {
                if (p.playWhenReady) togglePlay()
                showControls()
            }
            KeyEvent.KEYCODE_MENU, KeyEvent.KEYCODE_SETTINGS, KeyEvent.KEYCODE_INFO -> if (first) showOptions()
            KeyEvent.KEYCODE_CAPTIONS, KeyEvent.KEYCODE_MEDIA_AUDIO_TRACK -> if (first) showAudioSubs()
            KeyEvent.KEYCODE_MEDIA_NEXT -> if (first && !finished) goNext(data.optInt("next", 0), false)
            KeyEvent.KEYCODE_DPAD_UP -> when {
                !shown -> showControls(Zone.BAR)
                zone == Zone.ROW -> showControls(Zone.BAR)
                zone == Zone.BAR && floating.isNotEmpty() -> {
                    floatAt = floating.size - 1
                    showControls(Zone.FLOAT)
                }
                else -> showControls()
            }
            KeyEvent.KEYCODE_DPAD_DOWN -> when {
                !shown -> showControls(Zone.ROW)
                zone == Zone.FLOAT -> showControls(Zone.BAR)
                else -> showControls(Zone.ROW)
            }
            KeyEvent.KEYCODE_DPAD_LEFT, KeyEvent.KEYCODE_DPAD_RIGHT -> {
                val dir = if (event.keyCode == KeyEvent.KEYCODE_DPAD_LEFT) -1 else 1
                when {
                    zone == Zone.FLOAT && floating.size > 1 -> {
                        if (first) floatAt = (floatAt + dir).coerceIn(0, floating.size - 1)
                        paintFocus()
                    }
                    zone == Zone.ROW && shown -> {
                        if (first) rowAt = (rowAt + dir).coerceIn(0, rowActions.size - 1)
                        showControls()
                    }
                    card == 2 -> Unit                 // video finito: non c'e' piu' niente da scorrere
                    else -> scrub(dir, event, now)
                }
            }
            KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> if (first) {
                when {
                    zone == Zone.FLOAT && floating.isNotEmpty() -> pressFloat()
                    zone == Zone.ROW && shown -> rowActions.getOrNull(rowAt)?.invoke()
                    else -> {
                        togglePlay()
                        showControls(Zone.BAR)
                    }
                }
            }
            else -> return super.dispatchKeyEvent(event)
        }
        return true
    }

    /** ◀ ▶ sulla barra. Una pressione: un salto; tenendo premuto si scorre, sempre piu' veloce
     *  (i salti si sommano e il video si sposta quando si lascia il tasto). */
    private fun scrub(dir: Int, event: KeyEvent, now: Long) {
        if (event.repeatCount == 0) {
            seekBy(if (dir < 0) -stepBack() else stepForward())
        } else {
            if (now - holdSeekAt < 120) return
            val held = now - event.downTime
            val step = when {
                held > 6000 -> 60_000L
                held > 3000 -> 30_000L
                else -> 10_000L
            }
            seekBy(dir * step)
            scrubbing = true
        }
        holdSeekAt = now
        showControls(Zone.BAR)
    }

    /** «Voci chiare» si ricorda per serie (tutte le puntate) o per film, su questo
     *  dispositivo; parte spenta: molti film si sentono gia' bene. */
    private fun vociKey(d: JSONObject): String {
        val g = d.optString("group")
        if (g.startsWith("show:")) return "voci:$g"
        if (d.optInt("show_id") > 0 && d.optString("title").isNotBlank())
            return "voci:show:" + d.optString("title").trim().lowercase(Locale.ROOT)
        return "voci:id:" + d.optInt("id")
    }

    private fun vociOn(d: JSONObject): Boolean = prefs.getBoolean(vociKey(d), false)

    /** Suonano le casse della TV: niente impianto in HDMI (da un box o da una chiavetta si esce sempre di li').
     *  L'uscita ottica non si conta: va in una direzione sola, la TV non sa se in fondo c'e' qualcosa. */
    private fun suonaDaSola(): Boolean {
        if (touch || Build.VERSION.SDK_INT < 23) return false
        val hdmi = setOf(AudioDeviceInfo.TYPE_HDMI, AudioDeviceInfo.TYPE_HDMI_ARC, AudioDeviceInfo.TYPE_HDMI_EARC)
        val outs = (getSystemService(AUDIO_SERVICE) as AudioManager).getDevices(AudioManager.GET_DEVICES_OUTPUTS)
        return outs.none { it.type in hdmi }
    }

    private fun toggleVoci() {
        val on = !vociBuilt
        prefs.edit().apply { if (on) putBoolean(vociKey(data), true) else remove(vociKey(data)) }.apply()
        rebuildPlayer()
        buildRow()
        showOsd(if (on) "Voci chiare: dialoghi in primo piano" else "Voci chiare spento", 3000)
    }

    // ---- Frequenza dello schermo come quella del film
    // Un film a 23,976 fps su una TV a 60 Hz va a scatti: i fotogrammi restano a schermo
    // un po' 3 e un po' 2 refresh (pulldown 3:2) e nelle panoramiche si vede il microlag.
    // Come Kodi: si sceglie il modo della TV con la stessa risoluzione e un refresh
    // multiplo dei fps (24, 48, 120 Hz...). Il film resta in pausa il secondo che serve
    // alla TV per riagganciare il segnale. Uscendo dal player la TV torna com'era.

    private var refreshFps = 0f
    private var refreshListener: DisplayManager.DisplayListener? = null
    private val refreshDone = Runnable { endRefreshSwitch() }
    private var resumeAfterSwitch = false

    private fun matchRefresh(tracks: Tracks) {
        if (Build.VERSION.SDK_INT < 23) return
        var fps = 0f
        for (group in tracks.groups) {
            if (group.type != C.TRACK_TYPE_VIDEO) continue
            for (i in 0 until group.length) if (group.isTrackSelected(i)) fps = group.getTrackFormat(i).frameRate
        }
        // Dagli MKV il player non legge i fps: li ha misurati il PC
        if (fps < 10f) fps = data.optDouble("fps", 0.0).toFloat()
        if (fps < 10f || fabs(fps - refreshFps) < 0.01f) return
        refreshFps = fps
        @Suppress("DEPRECATION")
        val display = windowManager.defaultDisplay
        val current = display.mode
        fun error(m: Display.Mode): Float {
            val ratio = m.refreshRate / fps
            val k = ratio.roundToInt()
            return if (k < 1) 1f else fabs(ratio - k) / k
        }
        // In logcat (tag BunkerPlex) i modi che la TV offre: servono a capire gli scatti
        Log.i("BunkerPlex", "[hz] film $fps fps, schermo ${current.physicalWidth}x${current.physicalHeight}@${current.refreshRate}, modi: " +
            display.supportedModes.joinToString { "${it.physicalWidth}x${it.physicalHeight}@${it.refreshRate}" })
        // 24 Hz per un film a 23,976 va bene: un fotogramma ripetuto ogni 40 secondi circa
        val good = 0.0015f
        if (error(current) < good) return
        // Prima la stessa risoluzione dello schermo; se a quella la TV non ha i 24 Hz
        // (alcune TCL li danno solo in 4K o solo in 1080p), anche un'altra.
        val fit = display.supportedModes.filter { error(it) < good }
        val best = fit.filter { it.physicalWidth == current.physicalWidth && it.physicalHeight == current.physicalHeight }
            .minWithOrNull(compareBy<Display.Mode>({ (error(it) * 10000).roundToInt() }, { it.refreshRate }))
            ?: fit.maxWithOrNull(compareBy<Display.Mode>({ it.physicalHeight }, { -(error(it) * 10000).roundToInt() }, { -it.refreshRate }))
        if (best == null) {
            // La TV non elenca modi adatti all'app: le si chiede la frequenza del film
            // dalla superficie del video (Android 11+). Molte Google TV cosi' cambiano
            // lo stesso, se «Adatta frequenza» nelle impostazioni non e' su «Mai».
            askSurfaceFrameRate(fps)
            Log.i("BunkerPlex", "[hz] nessun modo a ${fps} fps: chiesto alla superficie")
            return
        }
        val p = player ?: return
        endRefreshSwitch()
        resumeAfterSwitch = p.playWhenReady
        p.pause()
        val manager = (getSystemService(Context.DISPLAY_SERVICE) as DisplayManager)
        val listener = object : DisplayManager.DisplayListener {
            override fun onDisplayChanged(id: Int) {
                @Suppress("DEPRECATION")
                if (windowManager.defaultDisplay.mode.modeId == best.modeId) {
                    // La TV ha cambiato modo, ma l'immagine torna dopo un attimo
                    handler.removeCallbacks(refreshDone)
                    handler.postDelayed(refreshDone, 1200)
                }
            }
            override fun onDisplayAdded(id: Int) {}
            override fun onDisplayRemoved(id: Int) {}
        }
        refreshListener = listener
        manager.registerDisplayListener(listener, handler)
        handler.postDelayed(refreshDone, 5000)      // se la TV non cambia, si riparte comunque
        window.attributes = window.attributes.apply { preferredDisplayModeId = best.modeId }
        val hz = best.refreshRate
        val label = if (fabs(hz - hz.roundToInt()) < 0.01f) hz.roundToInt().toString()
                    else String.format(Locale.ITALY, "%.3f", hz)
        showOsd("Schermo a $label Hz, come il film", 3000)
    }

    /** Frequenza del film chiesta alla superficie del video (Android 11+): sempre, non solo
     *  se il cambio e' senza schermo nero, come farebbe Media3 da solo. */
    private fun askSurfaceFrameRate(fps: Float) {
        if (Build.VERSION.SDK_INT < 30) return
        val surface = (playerView.videoSurfaceView as? SurfaceView)?.holder?.surface ?: return
        if (!surface.isValid) return
        try {
            if (Build.VERSION.SDK_INT >= 31)
                surface.setFrameRate(fps, Surface.FRAME_RATE_COMPATIBILITY_FIXED_SOURCE, Surface.CHANGE_FRAME_RATE_ALWAYS)
            else
                surface.setFrameRate(fps, Surface.FRAME_RATE_COMPATIBILITY_FIXED_SOURCE)
        } catch (e: Exception) {
            Log.w("BunkerPlex", "[hz] setFrameRate: ${e.message}")
        }
    }

    private fun endRefreshSwitch() {
        handler.removeCallbacks(refreshDone)
        refreshListener?.let { (getSystemService(Context.DISPLAY_SERVICE) as DisplayManager).unregisterDisplayListener(it) }
        refreshListener = null
        if (resumeAfterSwitch) {
            resumeAfterSwitch = false
            if (!finished) player?.play()
        }
    }

    override fun onStart() {
        super.onStart()
        // Dopo un minuto o piu', come la pagina (cBack): si puo' essere usciti di casa, o rientrati. Dopo quasi
        // un'ora il suo indirizzo pubblico puo' essersi spento: fermi finche' la pagina non l'ha riacceso
        val away = if (hiddenAt > 0) SystemClock.elapsedRealtime() - hiddenAt else 0
        if (away > 60_000 && !isFinishing) {
            val off = away > 50 * 60_000 && server.startsWith("https://")
            if (off) player?.stop()
            askPage(off)
        }
        if (hiddenAt > 0 && idle() && !gone) locate({ rebuildPlayer() })       // caduto mentre non si vedeva
        visible = true
        LastEnd.watching(this, server, data.optInt("id"))
        handler.postDelayed(ticker, 10_000)
        lastMoveAt = SystemClock.elapsedRealtime()
        handler.postDelayed(watchdog, 1000)
        handler.post(uiTick)
        if (pendingSeek >= 0) handler.post(applySeek)
    }

    override fun onStop() {
        visible = false
        LastEnd.watching(this, server, 0)
        hiddenAt = SystemClock.elapsedRealtime()
        handler.removeCallbacks(ticker)
        handler.removeCallbacks(watchdog)
        handler.removeCallbacks(uiTick)
        if (card == 2) finish()        // TV spenta a fine episodio: niente partenze al buio
        report(false)
        handler.removeCallbacks(applySeek)   // un salto ancora in attesa riparte in onStart
        player?.pause()
        super.onStop()
    }

    override fun onDestroy() {
        stopSearching()
        try { networks.unregisterNetworkCallback(netWatch) } catch (_: Exception) {}       // (mai registrato)
        stopCastLink()
        stopParty()
        resumeAfterSwitch = false
        endRefreshSwitch()
        handler.removeCallbacksAndMessages(null)
        dropPlayer()
        if (abrMode) freePc()
        super.onDestroy()
    }
}
