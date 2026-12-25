package it.bunkerplex.tv

import android.annotation.SuppressLint
import android.app.PendingIntent
import android.app.SearchManager
import android.app.UiModeManager
import android.content.ActivityNotFoundException
import android.content.BroadcastReceiver
import android.content.Context
import android.content.IntentFilter
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.content.Intent
import android.graphics.Color
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.provider.Settings
import android.speech.RecognizerIntent
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.annotation.RequiresApi
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.content.IntentCompat
import androidx.core.content.pm.PackageInfoCompat
import androidx.lifecycle.Lifecycle
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread

/**
 * Mostra l'interfaccia di BunkerPlex e passa i video al player nativo.
 * Su telefono, tablet e TV e' sempre BunkerPlex con l'account (la PWA centrale del
 * servizio account): accesso, server, amici, impostazioni, a casa e fuori; sulla TV
 * con l'aspetto da TV. Dell'app ci sono solo il player, le notifiche, l'installazione
 * sulla TV e l'aggiornamento dell'APK. Il collegamento diretto al server di casa serve
 * solo senza Internet (ricerca sulla rete di casa o indirizzo, setup.html).
 */
class MainActivity : AppCompatActivity() {

    companion object {
        private const val ACTION_INSTALL_RESULT = "it.bunkerplex.tv.INSTALL_RESULT"
        /** Linea delle release di questa app su GitHub (app-v1.0, app-v1.1...) */
        private const val RELEASES = "app-v"
        /** I tasti della notifica di Trasmetti che arrivano alla pagina */
        private val CAST_ACTION = Regex("^(back|fwd|toggle|play|pause|stop|next|open|seek:\\d{1,6})$")
        /** Le impostazioni dell'app quando il servizio account non risponde */
        private const val APP_SETTINGS = "file:///android_asset/appsettings.html"
        /** Richiesta del permesso delle notifiche (Android 13+) */
        private const val NOTICE_PERMISSION = 42

        /** Per gli avvisi: l'app gia' aperta, non una seconda copia sopra al video (che si chiude, il punto resta salvato) */
        fun intent(c: Context): Intent = Intent(c, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    }

    private lateinit var web: WebView
    /** Sblocco con impronta, volto o PIN all'apertura (Impostazioni → Account) */
    private lateinit var bio: BioLock
    private val prefs by lazy { getSharedPreferences("bunkerplex", MODE_PRIVATE) }

    /** La scelta di un file chiesta dalla pagina (<input type=file>, es. l'immagine di un
     *  server): senza WebChromeClient.onShowFileChooser il WebView non apre niente. */
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private val fileChooser = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { r ->
        fileCallback?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(r.resultCode, r.data))
        fileCallback = null
    }
    /** Ricerca vocale: il riconoscimento di Google (anche sulle Android TV / Google TV);
     *  il testo detto va alla pagina in window.bpVoice(testo, errore) */
    private val voiceAsk = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { r ->
        val text = r.data?.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)?.firstOrNull()?.trim() ?: ""
        js("window.bpVoice&&bpVoice(${JSONObject.quote(text)},${if (r.resultCode == RESULT_OK) 0 else 1})")
    }

    private fun voiceIntent() = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
        .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_WEB_SEARCH)
        .putExtra(RecognizerIntent.EXTRA_LANGUAGE, java.util.Locale.getDefault().toLanguageTag())
        .putExtra(RecognizerIntent.EXTRA_PROMPT, "Cosa vuoi guardare?")
        .putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)

    /** «Ok Google, cerca X su BunkerPlex»: la frase resta qui finche' la pagina e' pronta
     *  (dopo l'accesso) e la prende con voiceTake. */
    @Volatile
    private var voicePending: String? = null

    private fun takeSearch(intent: Intent?) {
        val a = intent?.action ?: return
        if (a != Intent.ACTION_SEARCH && a != "com.google.android.gms.actions.SEARCH_ACTION") return
        val q = intent.getStringExtra(SearchManager.QUERY)?.trim()
        if (q.isNullOrEmpty()) return
        intent.removeExtra(SearchManager.QUERY)      // rifatta la pagina non si cerca di nuovo
        voicePending = q
        js("window.bpVoiceIntent&&bpVoiceIntent()")
    }

    /** Notifica di un avviso toccata: dove porta (link), finche' la pagina non la prende con noticeTake */
    @Volatile
    private var noticePending: String? = null

    private fun takeNotice(intent: Intent?) {
        val link = intent?.getStringExtra(Notices.EXTRA_LINK)?.trim()
        if (link.isNullOrEmpty()) return
        intent?.removeExtra(Notices.EXTRA_LINK)      // girando lo schermo non si riapre
        noticePending = link
        js("window.bpNoticeIntent&&bpNoticeIntent()")
    }

    /** La pagina e' caduta: al ritorno se ne apre una nuova. */
    private var pageGone = false
    private var pageSince = 0L

    private var clearHistoryOnLoad = false
    private var cameFromPlayer = false
    private var lastPlay = 0L

    /** Le richieste della pagina al server di casa, fuori dal filo della pagina. */
    private val lanPool = Executors.newCachedThreadPool()

    /** Perche' BunkerPlex con l'account non si e' aperto (lo mostra setup.html). */
    @Volatile
    private var loadError = ""
    private var onSetup = false
    private var onTvInstall = false

    /** Sulle impostazioni dell'app aperte da setup.html (senza Internet): Indietro torna li' (settingsReturn). */
    @Volatile
    private var onAppSettings = false
    private var settingsReturn = ""

    private var server: String?
        get() = prefs.getString("server", null)
        set(value) {
            prefs.edit().putString("server", value).apply()
        }

    /** L'ultimo server raggiunto nella rete di casa (anche con l'account): senza Internet
     *  si prova per primo e si scrive gia' nel campo dell'indirizzo (setup.html). */
    private var lastServer: String?
        get() = prefs.getString("last_server", null)?.ifEmpty { null }
        set(value) {
            val v = value?.let { lanForm(it) } ?: ""
            if (v.isNotEmpty()) prefs.edit().putString("last_server", v).apply()
        }

    /** Come si scrive nella rete di casa: http://IP:32500 (anche dal nome https
     *  <ip-con-trattini>.<sid>.<dominio>); "" per questo stesso dispositivo. */
    private fun lanForm(url: String): String {
        val host = android.net.Uri.parse(url).host ?: return ""
        Regex("^(\\d{1,3})-(\\d{1,3})-(\\d{1,3})-(\\d{1,3})\\.").find(host)?.let { m ->
            return "http://" + m.groupValues.drop(1).joinToString(".") + ":32500"
        }
        return if (host == "localhost" || host == "127.0.0.1") "" else url
    }

    /** Gli altri indirizzi dello stesso PC (es. Tailscale), da provare fuori casa: li dice il server. */
    private var others: List<String>
        get() = (prefs.getString("server_others", "") ?: "").split(' ').filter { it.isNotBlank() }
        set(value) {
            prefs.edit().putString("server_others", value.distinct().joinToString(" ")).apply()
        }

    /** L'indirizzo che si sta usando adesso: quello di casa o, fuori casa, uno degli altri. */
    @Volatile
    private var active: String? = null

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Una sola copia dell'app. Partita da un avviso, da «Apri» dopo un aggiornamento o dal browser, e poi
        // toccata fra le app, Android ne apre un'altra sopra: si torna a quella che c'e' gia', video compreso
        if (!isTaskRoot) {
            finish()
            if (intent.action != Intent.ACTION_MAIN)       // la ricerca dell'Assistente passa a lei
                startActivity(Intent(intent).setClass(this, MainActivity::class.java).setFlags(intent(this).flags))
            return
        }
        web = WebView(this)
        pageSince = SystemClock.elapsedRealtime()
        web.setBackgroundColor(Color.parseColor("#06100b"))
        web.isFocusable = true
        web.isFocusableInTouchMode = true
        bio = BioLock(this, prefs, !isTelevision) { st -> js("window.fpBio&&fpBio('$st')") }
        setContentView(bio.wrap(web))
        bio.onCreate()

        web.settings.javaScriptEnabled = true
        web.settings.domStorageEnabled = true
        web.settings.mediaPlaybackRequiresUserGesture = false
        // BunkerPlex con l'account (pagina https del servizio) parla col server di casa in http
        web.settings.mixedContentMode = android.webkit.WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
        web.addJavascriptInterface(Bridge(), "BunkerPlexTV")

        PlayerActivity.onLost = { runOnUiThread { awake(true); js("window.fpLost&&fpLost($it)") } }
        PlayerActivity.onLang = { js("window.fpLang&&fpLang($it)") }

        Posters.init(this)
        // Accesso a Samsung fatto: dalla pagina «Installa sulla TV» si torna alla PWA, che
        // lo prende (ssPendingCode) e lo manda al servizio con la sua autenticazione
        SamsungInstaller.codeListener = {
            runOnUiThread {
                if (onTvInstall && web.canGoBack()) web.goBack() else if (onTvInstall) showHome()
                else js("window.ssSamsungCheck&&ssSamsungCheck()")
            }
        }
        web.webViewClient = object : WebViewClient() {
            // Locandine e sfondi dalla copia salvata sulla TV (vedi Posters)
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                // Il server di casa chiesto dalla pagina https (vedi LanProxy)
                LanProxy.target(request.url, cloudHost)?.let { return LanProxy.serve(request, it) }
                return if (request.method == "GET") Posters.serve(request.url) else null
            }

            override fun onPageFinished(view: WebView, url: String) {
                if (onTvInstall && !url.startsWith("file:///android_asset/tvinstall.html")) {
                    onTvInstall = false
                    onSetup = false
                    TvInstaller.listener = null
                    SamsungInstaller.listener = null
                }
                // Uscito dalle impostazioni dell'app (per esempio verso la ricerca del server)
                if (onAppSettings && !url.startsWith(Remote.cloud(this@MainActivity)) && !url.startsWith(APP_SETTINGS)) {
                    onAppSettings = false
                }
                if (clearHistoryOnLoad) {
                    clearHistoryOnLoad = false
                    view.clearHistory()
                }
                // Il gettone dell'account dalla PWA centrale (bpCentral): l'installazione sulle
                // TV Samsung lo usa anche quando poi si guarda dal server di casa, dove non c'e'
                if (!isTelevision && url.startsWith(Remote.cloud(this@MainActivity))) {
                    view.evaluateJavascript("(function(){try{return (JSON.parse(localStorage.getItem('bpCentral'))||{}).token||''}catch(e){return ''}})()") { v ->
                        val token = v?.trim()?.removeSurrounding("\"") ?: ""
                        if (Regex("^[A-Za-z0-9._~+/=-]{16,512}$").matches(token)) SamsungInstaller.setAccount(this@MainActivity, token)
                    }
                }
                view.requestFocus()
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (!request.isForMainFrame) return
                if (Build.VERSION.SDK_INT >= 23) loadError = error.description?.toString() ?: ""
                if (onAppSettings) appSettingsOffline() else if (!onSetup) lost()
            }

            @Deprecated("Usato solo dalle versioni vecchie di Android")
            override fun onReceivedError(view: WebView, errorCode: Int, description: String?, failingUrl: String?) {
                loadError = description ?: ""
                if (onAppSettings) appSettingsOffline() else if (!onSetup) lost()
            }

            // La pagina gira in un processo suo, e puo' cadere (memoria finita, errore del suo motore). Senza questo
            // Android chiude tutta l'app, video compreso. Se davanti c'e' lei se ne apre subito una nuova, se no al ritorno
            @RequiresApi(26)
            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                val inFront = lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)
                if (inFront && SystemClock.elapsedRealtime() - pageSince < 30_000) return false     // cadrebbe ancora: si chiude
                pageGone = true
                (view.parent as? ViewGroup)?.removeView(view)
                view.destroy()                      // da qui js() e le altre chiamate non fanno niente
                PlayerActivity.onLost = null        // il video va avanti, ma nessuno gli ritrova il server
                CastService.hide(this@MainActivity)
                if (inFront) recreate()
                return true
            }

            // Il servizio account risponde ma con un errore suo (es. 502): come se non rispondesse
            override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
                if (onAppSettings && request.isForMainFrame && response.statusCode >= 500) appSettingsOffline()
            }
        }

        web.webChromeClient = object : WebChromeClient() {
            // Avvisi ed errori della pagina nel registro di Android (adb logcat -s BunkerPlex):
            // senza, sulla TV non si vede perche' qualcosa non va
            override fun onConsoleMessage(m: android.webkit.ConsoleMessage): Boolean {
                if (m.messageLevel() == android.webkit.ConsoleMessage.MessageLevel.ERROR ||
                    m.messageLevel() == android.webkit.ConsoleMessage.MessageLevel.WARNING) {
                    android.util.Log.w("BunkerPlex", m.message().take(500) + " (" + m.sourceId().substringAfterLast('/').take(60) + ":" + m.lineNumber() + ")")
                }
                return true
            }

            override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>,
                                           params: FileChooserParams): Boolean {
                fileCallback?.onReceiveValue(emptyArray())   // una scelta rimasta a meta'
                fileCallback = callback
                return try {
                    fileChooser.launch(params.createIntent())
                    true
                } catch (_: ActivityNotFoundException) {
                    fileCallback = null
                    Toast.makeText(this@MainActivity, "Nessuna app per scegliere un file", Toast.LENGTH_SHORT).show()
                    false
                }
            }
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (bio.locked) { moveTaskToBack(true); return }
                // Prima chiede alla pagina (es. per chiudere una finestra di scelta)
                web.evaluateJavascript("(window.fpBack&&window.fpBack())?1:0") { handled ->
                    if (handled != "1") {
                        if (onAppSettings) leaveAppSettings() else if (web.canGoBack()) web.goBack() else finish()
                    }
                }
            }
        })

        updateFile.delete()   // l'APK di un aggiornamento gia' fatto (o lasciato a meta')
        ContextCompat.registerReceiver(this, installResult, IntentFilter(ACTION_INSTALL_RESULT),
            ContextCompat.RECEIVER_NOT_EXPORTED)
        // Il server scritto a mano (app di prima) resta come primo da provare senza Internet
        if (lastServer == null) server?.let { lastServer = it }
        showHome()
        // Gettone FCM arrivato al servizio account: la pagina mostra subito «istantanee»
        Notices.changed = { js("window.fpNoticePerm&&fpNoticePerm()") }
        Notices.ensure(this)
        // Aperta da «Ok Google, cerca X su BunkerPlex»
        takeSearch(intent)
        // Aperta toccando un avviso: la pagina va dove dice
        takeNotice(intent)
        // Tasti della notifica di Trasmetti: li fa la pagina, come il telecomando
        CastService.onAction = { a -> if (CAST_ACTION.matches(a)) js("window.fpCastAction&&fpCastAction('$a')") }
        // L'app si aggiorna da sola dalle sue release su GitHub (app-v*), senza il server:
        // a ogni apertura si chiede subito, e la pagina propone la versione nuova (checkUpdate)
        thread { try { Releases.check(this, RELEASES, "BunkerPlex.apk", true) } catch (_: Exception) {} }
        // Con l'app chiusa: notifica appena esce una versione nuova (topic FCM, di riserva ogni 6 ore; AppUpdates)
        if (!isTelevision) {
            AppUpdates.start(this)
            // Da Android 13 senza permesso la notifica non si vede: lo si chiede una volta sola
            // (chi dice di no lo puo' dare dopo con «Attiva le notifiche» o dalle impostazioni di Android)
            if (Build.VERSION.SDK_INT >= 33 && !Notices.allowed(this) && !prefs.getBoolean("notify_asked", false)) {
                prefs.edit().putBoolean("notify_asked", true).apply()
                requestPermissions(arrayOf("android.permission.POST_NOTIFICATIONS"), NOTICE_PERMISSION)
            }
        }
    }

    /** Notifica «Aggiornamento disponibile» toccata con l'app gia' aperta: la pagina lo
     *  propone subito, anche dopo un «Più tardi» (all'avvio lo propone gia' da sola). */
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (pageGone) { setIntent(intent); return }      // la prende la pagina nuova (onResume)
        takeSearch(intent)
        takeNotice(intent)
        if (intent.getBooleanExtra(AppUpdates.EXTRA, false)) js("window.fpOfferUpdate&&fpOfferUpdate()")
        // Notifica di Trasmetti toccata: il telecomando
        if (intent.getBooleanExtra(CastService.EXTRA_OPEN, false)) js("window.fpCastAction&&fpCastAction('open')")
    }

    /** Tasto «Cerca» del telecomando (dove arriva all'app): Cerca e si parla subito */
    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (event.keyCode == KeyEvent.KEYCODE_SEARCH) {
            if (event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0) js("window.bpVoiceKey&&bpVoiceKey()")
            return true
        }
        return super.dispatchKeyEvent(event)
    }

    private val isTelevision by lazy {
        (getSystemService(UI_MODE_SERVICE) as? UiModeManager)?.currentModeType == Configuration.UI_MODE_TYPE_TELEVISION ||
            packageManager.hasSystemFeature(PackageManager.FEATURE_LEANBACK) ||
            packageManager.hasSystemFeature("amazon.hardware.fire_tv")
    }

    /** true se il dispositivo e' su Wi-Fi o cavo: solo li' un server di casa si puo' cercare. */
    private fun onLocalNetwork(): Boolean {
        if (Build.VERSION.SDK_INT < 23) return true
        val cm = getSystemService(CONNECTIVITY_SERVICE) as ConnectivityManager
        val caps = cm.getNetworkCapabilities(cm.activeNetwork) ?: return false
        return caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
            caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)
    }

    /** La pagina di partenza: sempre BunkerPlex con l'account (la PWA centrale), sul
     *  telefono come sulla TV. Il server di casa diretto serve solo senza Internet. */
    private fun showHome() = showCentral()

    /** Senza Internet: apre il server di casa trovato (o scritto) in setup.html, dal primo
     *  indirizzo che risponde: prima quello di casa, poi gli altri del PC. */
    private fun openServer() {
        val home = server ?: return showSetup(false)
        onSetup = false
        thread {
            var api = 1
            val found = (listOf(home) + others).distinct().firstOrNull { url ->
                val info = Net.info(url, if (url == home) 3000 else 6000) ?: return@firstOrNull false
                api = Releases.serverApi(info)
                Remote.setCloud(this, info.optString("cloud"))
                val list = info.optJSONArray("addresses")
                if (list != null) others = (0 until list.length()).map { Net.normalize(list.getString(it)) }
                true
            }
            runOnUiThread {
                if (found == null) {
                    // Niente Internet e il server non risponde: l'indirizzo da scrivere
                    onSetup = true
                    web.loadUrl("file:///android_asset/setup.html#manual")
                    Toast.makeText(this, "Il server non risponde: controlla che il PC sia acceso", Toast.LENGTH_LONG).show()
                } else {
                    active = found
                    lastServer = found
                    onSetup = false
                    clearHistoryOnLoad = true
                    web.loadUrl("$found/#/home")
                    // App piu' nuova del server: qualcosa potrebbe non andare finche' non si aggiorna il server
                    if (api < Releases.MIN_SERVER_API) Toast.makeText(this,
                        "Il server sul PC è più vecchio di questa app: aggiornalo da Impostazioni → Server e aggiornamenti",
                        Toast.LENGTH_LONG).show()
                }
            }
        }
    }

    /** La pagina non si carica. Dal server diretto (es. si e' usciti di casa con l'app
     *  aperta) si torna a BunkerPlex con l'account; se non si carica neanche quello
     *  (niente Internet) si cerca il server sulla rete di casa. Uguale su telefono e TV. */
    private fun lost() {
        if (active != null) showCentral() else showSetup(false)
    }

    /** BunkerPlex con l'account: la pagina del servizio account (accesso, scelta del
     *  server, poi collegamento diretto). Se non si carica (niente Internet), lost()
     *  porta alla ricerca del server sulla rete di casa. */
    private fun showCentral() {
        onSetup = false
        active = null
        clearHistoryOnLoad = true
        web.loadUrl(Remote.cloud(this) + "/")
    }

    /** Le impostazioni dell'app (versione, aggiornamento, notifiche) da setup.html:
     *  non dipendono da nessun server. Arrivano dal servizio account (#/app
     *  della PWA centrale, come dall'accesso); se neanche lui risponde resta la pagina
     *  dentro l'app con versione e aggiornamento. Indietro torna dove si era. */
    private fun showAppSettings() {
        if (!onAppSettings) settingsReturn = web.url ?: ""
        onAppSettings = true
        onSetup = true
        web.loadUrl(Remote.cloud(this) + "/#/app")
    }

    /** Il servizio account non si carica: la pagina dentro l'app (versione e aggiornamento).
     *  E' un file dell'app, non puo' fallire a sua volta. */
    private fun appSettingsOffline() = web.loadUrl(APP_SETTINGS)

    private fun leaveAppSettings() {
        onAppSettings = false
        val back = settingsReturn.takeIf { it.startsWith("file:///android_asset/") } ?: return showHome()
        onSetup = true
        clearHistoryOnLoad = true
        web.loadUrl(back)
    }

    private fun showSetup(unreachable: Boolean) {
        onSetup = true
        clearHistoryOnLoad = true
        web.loadUrl("file:///android_asset/setup.html" + if (unreachable) "#offline" else "")
    }

    /** Dal telefono: la pagina che installa l'app sulla TV (TvInstaller). Indietro torna dove si era. */
    private fun showTvInstall() {
        onSetup = true
        onTvInstall = true
        TvInstaller.listener = { json -> js("window.tvUpdate&&tvUpdate($json)") }
        SamsungInstaller.listener = { json -> js("window.ssUpdate&&ssUpdate($json)") }
        web.loadUrl("file:///android_asset/tvinstall.html")
    }

    private fun js(code: String) = runOnUiThread { web.evaluateJavascript(code, null) }

    // ---- Aggiornamento dell'app: l'APK nuovo arriva dalla release app-v* su GitHub

    private val updating = AtomicBoolean(false)
    private val updateFile by lazy { File(cacheDir, "BunkerPlex-update.apk") }

    /** Dopo il download, se la TV non permette ancora a BunkerPlex di installare
     *  app si apre la sua schermata del permesso: al ritorno l'installazione riparte da sola. */
    private var waitingPermission = false

    private fun canInstall() = Build.VERSION.SDK_INT < 26 || packageManager.canRequestPackageInstalls()

    private fun install() {
        if (!canInstall()) {
            try {
                startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:$packageName")))
                waitingPermission = true
                js("window.fpUpdate&&fpUpdate('permission',0)")
                return
            } catch (e: ActivityNotFoundException) {
                // TV senza quella schermata: ci pensa l'installatore, che chiede lui il permesso
                openInstaller()
                return
            }
        }
        thread {
            try {
                installWithSession()
            } catch (e: Exception) {
                // Installatore "a sessioni" non disponibile o rotto su questa TV: quello classico
                runOnUiThread { openInstaller() }
            }
        }
    }

    /** Installazione con il PackageInstaller di Android: la TV mostra la sua conferma
     *  e il risultato torna in installResult, cosi' la pagina sa com'e' andata. */
    private fun installWithSession() {
        val installer = packageManager.packageInstaller
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL)
        params.setAppPackageName(packageName)
        if (Build.VERSION.SDK_INT >= 31) {
            params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
        }
        val id = installer.createSession(params)
        try {
            installer.openSession(id).use { session ->
                session.openWrite("BunkerPlex.apk", 0, updateFile.length()).use { out ->
                    updateFile.inputStream().use { it.copyTo(out) }
                    session.fsync(out)
                }
                val flags = PendingIntent.FLAG_UPDATE_CURRENT or
                    (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)
                val result = PendingIntent.getBroadcast(this, id,
                    Intent(ACTION_INSTALL_RESULT).setPackage(packageName), flags)
                session.commit(result.intentSender)
            }
        } catch (e: Exception) {
            try { installer.abandonSession(id) } catch (_: Exception) {}
            throw e
        }
    }

    private val installResult = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            when (intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)) {
                PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                    val confirm = IntentCompat.getParcelableExtra(intent, Intent.EXTRA_INTENT, Intent::class.java)
                    if (confirm == null) { openInstaller(); return }
                    try {
                        startActivity(confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                        js("window.fpUpdate&&fpUpdate('install',0)")
                    } catch (e: Exception) {
                        openInstaller()
                    }
                }
                PackageInstaller.STATUS_SUCCESS -> updateFile.delete()   // di solito l'app viene chiusa prima
                PackageInstaller.STATUS_FAILURE_ABORTED -> {
                    updateFile.delete()
                    js("window.fpUpdate&&fpUpdate('cancel',0)")
                }
                else -> updateFailed(IOException(
                    intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE) ?: "installazione non riuscita"))
            }
        }
    }

    /** Installatore classico (le TV dove quello a sessioni non va): apre l'APK. */
    private fun openInstaller() {
        try {
            startActivity(installIntent())
            js("window.fpUpdate&&fpUpdate('install',0)")
        } catch (e: Exception) {
            updateFailed(e)
        }
    }

    private fun installIntent(): Intent {
        val uri = if (Build.VERSION.SDK_INT >= 24) {
            FileProvider.getUriForFile(this, "$packageName.files", updateFile)
        } else {
            // Le versioni vecchie di Android vogliono il file vero, leggibile dall'installatore
            updateFile.setReadable(true, false)
            Uri.fromFile(updateFile)
        }
        return Intent(Intent.ACTION_VIEW)
            .setDataAndType(uri, "application/vnd.android.package-archive")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
    }

    private fun updateFailed(e: Exception) {
        updateFile.delete()
        js("window.fpUpdate&&fpUpdate('error',${JSONObject.quote(e.message ?: e.javaClass.simpleName)})")
    }

    override fun onStart() {
        super.onStart()
        if (!pageGone) bio.onStart(cameFromPlayer)
    }

    override fun onStop() {
        bio.onStop(isChangingConfigurations)
        super.onStop()
    }

    override fun onResume() {
        super.onResume()
        if (pageGone) { recreate(); return }
        web.onResume()
        AppUpdates.cancel(this)      // aperta l'app, l'aggiornamento lo propone la pagina
        if (waitingPermission) {
            waitingPermission = false
            if (canInstall() && updateFile.isFile) install()
            else js("window.fpUpdate&&fpUpdate('denied',0)")
        }
        if (cameFromPlayer) {
            cameFromPlayer = false
            web.evaluateJavascript("window.fpRefresh&&window.fpRefresh()", null)
            // Il player ha lasciato la visione insieme
            if (PlayerActivity.partyEnded) {
                PlayerActivity.partyEnded = false
                web.evaluateJavascript("window.fpPartyEnd&&window.fpPartyEnd()", null)
            }
            // «Trasmetti» nel player: la pagina manda il video a una TV da quel punto
            PlayerActivity.castFrom?.let {
                PlayerActivity.castFrom = null
                web.evaluateJavascript("window.fpCastFrom&&window.fpCastFrom($it)", null)
            }
        }
    }

    /** Permesso delle notifiche dato o negato: la pagina si ridisegna con lo stato nuovo. */
    @Deprecated("Basta per un solo permesso, senza le API dei risultati")
    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == NOTICE_PERMISSION) js("window.fpNoticePerm&&fpNoticePerm()")
    }

    override fun onPause() {
        web.onPause()
        super.onPause()
    }

    /** Sotto al player la pagina dorme, coi suoi orologi rallentati: la si sveglia finche' cerca il server (fpLost). */
    private fun awake(yes: Boolean) {
        if (lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) return      // e' lei sullo schermo
        if (yes) web.onResume() else web.onPause()
        web.dispatchWindowVisibilityChanged(if (yes) View.VISIBLE else View.GONE)
    }

    override fun onDestroy() {
        if (!::web.isInitialized) { super.onDestroy(); return }      // la seconda copia, chiusa appena nata
        try { unregisterReceiver(installResult) } catch (_: Exception) {}
        Notices.changed = null
        PlayerActivity.onLost = null
        PlayerActivity.onLang = null
        PlayerActivity.castFrom = null
        PlayerActivity.partyEnded = false
        CastService.onAction = null
        CastService.hide(this)
        lanPool.shutdownNow()
        web.destroy()
        super.onDestroy()
    }

    /** Funzioni che la pagina puo' chiamare: window.BunkerPlexTV.xxx() */
    private val cloudHost by lazy { Uri.parse(Remote.cloud(this)).host ?: "" }

    inner class Bridge {
        /** Ricerca vocale: c'e' chi riconosce la voce (Google) su questo dispositivo? */
        @JavascriptInterface
        fun voiceSupported(): Boolean = try {
            voiceIntent().resolveActivity(packageManager) != null
        } catch (_: Exception) { false }

        /** Ascolta: il testo arriva in window.bpVoice(testo, errore) (1 annullato, 2 non disponibile) */
        @JavascriptInterface
        fun voiceSearch() = runOnUiThread {
            try { voiceAsk.launch(voiceIntent()) } catch (_: Exception) { js("window.bpVoice&&bpVoice('',2)") }
        }

        /** La frase di «Ok Google, cerca X su BunkerPlex» ancora da cercare ("" se nessuna) */
        /** Dove porta l'avviso toccato ("" se nessuno): lo apre la pagina (noticeGo) */
        @JavascriptInterface
        fun noticeTake(): String {
            val l = noticePending ?: ""
            noticePending = null
            return l
        }

        @JavascriptInterface
        fun voiceTake(): String {
            val q = voicePending ?: ""
            voicePending = null
            return q
        }

        /** Sblocco con impronta: on, off o none (vedi BioLock) */
        @JavascriptInterface
        fun bioState(): String = bio.state()

        @JavascriptInterface
        fun bioSet(on: Boolean) = runOnUiThread { bio.set(on) }

        /** Trasmetti dal telefono alle TV della sua rete (vedi PhoneCast): la risposta arriva
         *  in window.bpPcDone(id, json). Solo sul telefono e sul tablet. */
        @JavascriptInterface
        fun pcCall(id: String, cmd: String, body: String) {
            val n = id.toLongOrNull() ?: return
            if (isTelevision) return
            lanPool.execute {
                val out = PhoneCast.call(this@MainActivity, cmd, body)
                js("window.bpPcDone&&bpPcDone($n,${JSONObject.quote(out)})")
            }
        }

        /** Richieste non GET della pagina al server di casa (vedi LanProxy). */
        @JavascriptInterface
        fun lanFetch(method: String, url: String, headers: String, body: String?): String =
            LanProxy.fetch(method, url, headers, body, cloudHost)

        /** Come lanFetch ma senza fermare la pagina: la risposta arriva in window.bpLanDone(id, json).
         *  «Guarda su» tiene aperta di continuo una richiesta di 2 secondi: con lanFetch il
         *  telecomando rispondeva con secondi di ritardo. */
        @JavascriptInterface
        fun lanFetchAsync(id: String, method: String, url: String, headers: String, body: String?) {
            val n = id.toLongOrNull() ?: return
            lanPool.execute {
                val out = LanProxy.fetch(method, url, headers, body, cloudHost)
                js("window.bpLanDone&&bpLanDone($n,${JSONObject.quote(out)})")
            }
        }

        /** Le immagini che la pagina ha lasciato prima che arrivassero, un indirizzo per riga: vedi Posters. */
        @JavascriptInterface
        fun picsLeft(urls: String) = Posters.leave(urls.lines())

        /** Apre un indirizzo nel browser del dispositivo (Google non accetta l'accesso
         *  dentro le finestre delle app). */
        @JavascriptInterface
        fun openUrl(url: String) = runOnUiThread {
            if (!url.startsWith("https://")) return@runOnUiThread
            try {
                startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            } catch (_: Exception) {
                js("window.toastFromApp&&toastFromApp('Qui non c\\'è un\\'app per aprire questa pagina')")
            }
        }

        @JavascriptInterface
        fun play(page: String) {
            // Il player parla col server di casa direttamente (in http), non tramite la pagina
            val json = LanProxy.unwrap(page, Remote.cloud(this@MainActivity))
            val data = JSONObject(json)
            // Con l'account la pagina dice lei il server (server_base); altrimenti quello aperto
            val base = data.optString("server_base").ifEmpty { null } ?: active ?: server
            // Il player aperto non trovava piu' il server: ecco cosa dice la pagina (fpLost), e continua lui
            if (data.optBoolean("again")) {
                PlayerActivity.searching?.found(base ?: "", data)
                runOnUiThread { awake(false) }
                return
            }
            if (base == null) return
            runOnUiThread {
                // OK premuto due volte di fila: un player solo
                val now = SystemClock.elapsedRealtime()
                if (now - lastPlay < 2000) return@runOnUiThread
                lastPlay = now
                cameFromPlayer = true
                startActivity(
                    Intent(this@MainActivity, PlayerActivity::class.java)
                        .putExtra("server", base)
                        .putExtra("data", json)
                )
            }
        }

        /** Indirizzo di questo dispositivo nella rete di casa: la TV lo dice al server per
         *  essere riconosciuta come la stessa del suo Chromecast (Trasmetti passa dall'app). */
        @JavascriptInterface
        fun lanIp(): String = Net.lanIp()

        /** Trasmetti: la notifica con cosa guarda la TV ("" = la toglie). Solo telefono e tablet. */
        @JavascriptInterface
        fun castNote(json: String) {
            if (isTelevision) return
            // Sessione multimediale e notifica sempre dal thread principale (anche la locandina arriva li')
            runOnUiThread { if (json.isEmpty()) CastService.hide(this@MainActivity) else CastService.show(this@MainActivity, json) }
        }

        /** Numero di versione di questa app: la pagina lo confronta con quello dell'APK sul PC. */
        @JavascriptInterface
        fun getVersion(): Int = PackageInfoCompat.getLongVersionCode(
            packageManager.getPackageInfo(packageName, 0)
        ).toInt()

        /** La pagina sa che l'installazione la segue l'app (permesso, conferma, esito). */
        @JavascriptInterface
        fun installsBySession(): Boolean = true

        @JavascriptInterface
        fun getVersionName(): String = packageManager.getPackageInfo(packageName, 0).versionName ?: ""

        /** Ultima versione dell'app su GitHub, come JSON {name, code, url, min_api}, o "" se non si sa ancora. */
        @JavascriptInterface
        fun latestApp(): String = Releases.cached(this@MainActivity, RELEASES)?.json() ?: ""

        /** Ricontrolla su GitHub (force = subito, altrimenti al massimo ogni 6 ore), poi
         *  chiama window.fpLatest(errore): "" se e' andata, se no il motivo. */
        @JavascriptInterface
        fun checkLatest(force: Boolean) {
            thread {
                val error = try {
                    Releases.check(this@MainActivity, RELEASES, "BunkerPlex.apk", force); ""
                } catch (e: Exception) {
                    "GitHub non raggiungibile"
                }
                js("window.fpLatest&&fpLatest(${JSONObject.quote(error)})")
            }
        }

        /** Livello minimo delle API del server che serve a questa app (il server lo dice in /api/info "api"). */
        @JavascriptInterface
        fun minServerApi(): Int = Releases.MIN_SERVER_API

        /** Scarica l'APK dalla release su GitHub e apre la finestra di installazione.
         *  La pagina segue l'andamento con window.fpUpdate(stato, valore). */
        @JavascriptInterface
        fun update() {
            if (!updating.compareAndSet(false, true)) return
            thread {
                try {
                    updateFile.delete()
                    val latest = Releases.cached(this@MainActivity, RELEASES)
                        ?: Releases.check(this@MainActivity, RELEASES, "BunkerPlex.apk", true)
                        ?: throw IOException("su GitHub non c'è ancora una versione dell'app")
                    Net.download(latest.url, updateFile, auth = false) { pct -> js("window.fpUpdate&&fpUpdate('progress',$pct)") }
                    val found = packageManager.getPackageArchiveInfo(updateFile.path, 0)
                    if (found?.packageName != packageName) throw IOException("il file scaricato non è l'app BunkerPlex")
                    runOnUiThread { install() }
                } catch (e: Exception) {
                    updateFailed(e)
                } finally {
                    updating.set(false)
                }
            }
        }

        /** Chiude l'app: la pagina lo chiede dopo la conferma di uscita dalla Home. */
        @JavascriptInterface
        fun exit() = runOnUiThread { finish() }

        /** true su Android TV / Google TV: sul telefono la pagina mostra tutte le funzioni del PC. */
        @JavascriptInterface
        fun isTv(): Boolean = isTelevision

        @JavascriptInterface
        fun getServer(): String = active ?: server ?: ""

        /** L'ultimo server raggiunto (per scriverlo gia' nel campo dell'indirizzo). */
        @JavascriptInterface
        fun lastServer(): String = lastServer ?: server ?: ""

        /** BunkerPlex con l'account: il server a cui la pagina si e' collegata. */
        @JavascriptInterface
        fun rememberServer(page: String) {
            val url = LanProxy.unwrap(page, Remote.cloud(this@MainActivity))
            if (url.startsWith("http://") || url.startsWith("https://")) lastServer = url
        }

        /** Notifiche su questo telefono/tablet: "push" (istantanee, Firebase), "on" (controllo
         *  ogni 15 minuti circa), "denied" (accese ma senza permesso), "off" o "tv". */
        @JavascriptInterface
        fun noticesState(): String = when {
            isTelevision -> "tv"
            Notices.url(this@MainActivity) == null -> "off"
            !Notices.allowed(this@MainActivity) -> "denied"
            Notices.push(this@MainActivity) -> "push"
            else -> "on"
        }

        /** true se questo APK ha Firebase (notifiche istantanee): senza, solo il controllo periodico. */
        @JavascriptInterface
        fun noticesPush(): Boolean = !isTelevision && Notices.firebase(this@MainActivity)

        /** Manda una notifica di prova; la pagina riceve l'esito in fpNoticeTest("" = partita, o l'errore). */
        @JavascriptInterface
        fun noticesTest() {
            thread {
                val err = try { Notices.test(this@MainActivity) } catch (e: Exception) { "Il servizio account non risponde" }
                js("window.fpNoticeTest&&fpNoticeTest(${JSONObject.quote(err)})")
            }
        }

        /** Accende le notifiche con l'indirizzo degli avvisi di questo dispositivo ("" = spegne). */
        @JavascriptInterface
        fun noticesSet(url: String) {
            if (url.isEmpty()) {
                Notices.disable(this@MainActivity)
                return
            }
            if (!url.startsWith("https://") || isTelevision) return
            Notices.enable(this@MainActivity, url)
            if (!Notices.allowed(this@MainActivity) && Build.VERSION.SDK_INT >= 33) {
                runOnUiThread { requestPermissions(arrayOf("android.permission.POST_NOTIFICATIONS"), NOTICE_PERMISSION) }
            }
        }

        /** Le impostazioni di Android per le notifiche dell'app (se il permesso e' stato negato). */
        @JavascriptInterface
        fun noticesSettings() = runOnUiThread {
            try {
                startActivity(
                    Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
                        .putExtra("app_package", packageName).putExtra("app_uid", applicationInfo.uid)
                )
            } catch (e: ActivityNotFoundException) {
                startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName")))
            }
        }

        // ---- Installa l'app sulla TV dal telefono (tvinstall.html, vedi TvInstaller)

        /** true sul telefono (Android 8+): la pagina mostra «Installa sulla TV». */
        @JavascriptInterface
        fun tvInstallSupported(): Boolean = !isTelevision && TvInstaller.supported()

        @JavascriptInterface
        fun openTvInstall() = runOnUiThread { if (!isTelevision) showTvInstall() }

        @JavascriptInterface
        fun tvState(): String = TvInstaller.state(this@MainActivity)

        @JavascriptInterface
        fun tvScan() = TvInstaller.scan(this@MainActivity)

        @JavascriptInterface
        fun tvInstall(addr: String, replace: Boolean) = TvInstaller.install(this@MainActivity, addr, replace)

        @JavascriptInterface
        fun tvCancel() = TvInstaller.cancel(this@MainActivity)

        // ---- ...e sulle TV Samsung, con la Modalita' sviluppatore (vedi SamsungInstaller)

        @JavascriptInterface
        fun ssState(): String = SamsungInstaller.state(this@MainActivity)

        @JavascriptInterface
        fun ssScan() = SamsungInstaller.scan(this@MainActivity)

        @JavascriptInterface
        fun ssInstall(ip: String) = SamsungInstaller.install(this@MainActivity, ip)

        @JavascriptInterface
        fun ssCancel() = SamsungInstaller.cancel(this@MainActivity)

        /** Il gettone dell'account (dalla PWA, prima di aprire la pagina): serve per chiedere
         *  il certificato Samsung di una TV e, a chi amministra, per l'accesso a Samsung. */
        @JavascriptInterface
        fun ssAccount(token: String) = SamsungInstaller.setAccount(this@MainActivity, token)

        @JavascriptInterface
        fun ssLogin() = SamsungInstaller.samsungLogin(this@MainActivity)

        /** L'accesso a Samsung appena fatto (una volta sola): la PWA lo manda al servizio. */
        @JavascriptInterface
        fun ssPendingCode(): String = SamsungInstaller.takeCode()

        @JavascriptInterface
        fun ssAdmin() = SamsungInstaller.refreshAdmin(this@MainActivity)

        @JavascriptInterface
        fun tvClose() = runOnUiThread { if (web.canGoBack()) web.goBack() else showHome() }

        @JavascriptInterface
        fun resetServer() = runOnUiThread {
            // Su rete mobile non c'e' nessun server di casa da cercare: si resta sulla pagina
            if (onLocalNetwork()) showSetup(false)
        }

        @JavascriptInterface
        fun onLan(): Boolean = onLocalNetwork()

        @JavascriptInterface
        fun loadError(): String = loadError

        /** Dalla ricerca del server: BunkerPlex con l'account. */
        @JavascriptInterface
        fun openCentral() = runOnUiThread { server = null; showCentral() }

        @JavascriptInterface
        fun saveServer(input: String) {
            val url = Net.normalize(input)
            thread {
                if (Net.isBunkerPlex(url)) {
                    server = url
                    others = emptyList()
                    runOnUiThread { openServer() }
                } else {
                    js("setupError(${JSONObject.quote(url)})")
                }
            }
        }

        @JavascriptInterface
        fun openSetup() = runOnUiThread {
            onSetup = true
            web.loadUrl("file:///android_asset/setup.html#manual")
        }

        /** Da setup.html: le impostazioni dell'app, con qualunque server (o nessuno). */
        @JavascriptInterface
        fun openAppSettings() = runOnUiThread { showAppSettings() }

        /** «Indietro» delle impostazioni dell'app: true se erano state aperte da
         *  setup.html (e allora si torna li'), false se no (la pagina va avanti da sola). */
        @JavascriptInterface
        fun closeAppSettings(): Boolean {
            if (!onAppSettings) return false
            runOnUiThread { leaveAppSettings() }
            return true
        }

        @JavascriptInterface
        fun discover() {
            thread {
                // Prima l'ultimo server che ha risposto, poi la ricerca su tutta la rete di casa
                val url = lastServer?.takeIf { Net.isBunkerPlex(it, 2500) } ?: Net.discover()
                if (url != null) {
                    server = url
                    lastServer = url
                    others = emptyList()
                    js("setupFound(${JSONObject.quote(url)})")
                    Thread.sleep(900)
                    runOnUiThread { if (onSetup && !onAppSettings) openServer() }
                } else {
                    js("setupNotFound()")
                }
            }
        }
    }
}
