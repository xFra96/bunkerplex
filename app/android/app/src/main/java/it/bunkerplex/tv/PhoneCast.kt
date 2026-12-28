package it.bunkerplex.tv

import android.content.Context
import android.net.wifi.WifiManager
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.net.DatagramPacket
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.MulticastSocket
import java.net.ServerSocket
import java.net.Socket
import java.net.URL
import java.security.SecureRandom
import java.security.cert.X509Certificate
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket
import javax.net.ssl.TrustManager
import javax.net.ssl.X509TrustManager

/**
 * Trasmetti dal telefono: le TV della rete dove sta il telefono (Chromecast / Google TV
 * e TV DLNA: Samsung, LG, Sony...), anche quando il server e' di un amico o lontano.
 *
 * Il server di casa fa lo stesso per le TV della SUA rete (server/cast.py); qui il
 * telefono le cerca da se' (SSDP e, per i Chromecast, la porta 8009 sulla rete) e le
 * comanda. Il video lo dice la pagina: un indirizzo col biglietto (/api/cast/media/...)
 * del server che si sta guardando. Le TV DLNA spesso non aprono https: il telefono
 * allora fa da ponte in http (Relay) verso il server.
 */
object PhoneCast {
    private val pool = Executors.newCachedThreadPool()
    private val devices = ConcurrentHashMap<String, Dev>()
    @Volatile private var scannedAt = 0L
    @Volatile private var scanning = false
    private var current: Dev? = null

    class Dev(val id: String, val kind: String, val ip: String, var name: String) {
        var control = ""             // DLNA: AVTransport
        var rc = ""                  // DLNA: RenderingControl (volume)
        @Volatile var turn = 0       // DLNA: cresce a ogni video mandato, a ogni salto e a ogni stop
        var seen = 0L
        var cc: CastV2? = null
        fun json(): JSONObject = JSONObject().put("id", id).put("name", name).put("kind", kind)
            .put("online", System.currentTimeMillis() - seen < 15 * 60_000L)
            .put("busy", false).put("label", if (kind == "chromecast") "Chromecast" else "TV · DLNA")
    }

    /** La pagina chiede, il telefono risponde (in un altro thread: niente attese sulla pagina). */
    fun call(ctx: Context, cmd: String, body: String): String = try {
        val b = if (body.isBlank()) JSONObject() else JSONObject(body)
        when (cmd) {
            "available" -> {
                if (System.currentTimeMillis() - scannedAt > 300_000L) scan(ctx)
                JSONObject().put("any", devices.values.any { System.currentTimeMillis() - it.seen < 15 * 60_000L })
            }
            "devices" -> {
                if (b.optBoolean("refresh") || System.currentTimeMillis() - scannedAt > 60_000L) scan(ctx)
                val arr = JSONArray()
                devices.values.sortedBy { it.name.lowercase() }.forEach { arr.put(it.json()) }
                JSONObject().put("devices", arr).put("why", if (devices.isEmpty())
                    "Nessuna TV trovata: accendila e controlla che sia nella stessa Wi-Fi del telefono" else "")
            }
            "load" -> { load(b); JSONObject().put("ok", true) }
            "wake" -> { wake(b.getString("device")); JSONObject().put("ok", true) }
            "status" -> status(b.optString("device"))
            else -> control(cmd, b)
        }.toString()
    } catch (e: Exception) {
        JSONObject().put("error", e.message ?: "La TV non risponde").toString()
    }

    private fun dev(id: String): Dev = devices[id] ?: throw Exception("TV non trovata: premi «Cerca di nuovo»")

    // ------------------------------------------------------------- ricerca

    private fun scan(ctx: Context) {
        synchronized(this) {
            if (scanning) { while (scanning) (this as Object).wait(500); return }
            scanning = true
        }
        val wifi = ctx.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
        val lock = try { wifi?.createMulticastLock("bp-cast")?.apply { setReferenceCounted(false); acquire() } } catch (_: Exception) { null }
        try {
            val jobs = listOf(pool.submit { ssdp() }, pool.submit { castPorts() })
            jobs.forEach { try { it.get(12, TimeUnit.SECONDS) } catch (_: Exception) {} }
            scannedAt = System.currentTimeMillis()
        } finally {
            try { lock?.release() } catch (_: Exception) {}
            synchronized(this) { scanning = false; (this as Object).notifyAll() }
        }
    }

    /** SSDP: le TV DLNA (MediaRenderer) rispondono con l'indirizzo della loro descrizione. */
    private fun ssdp() {
        val seen = HashSet<String>()
        try {
            MulticastSocket(null).use { s ->
                s.reuseAddress = true
                s.bind(InetSocketAddress(0))
                s.soTimeout = 800
                val group = InetAddress.getByName("239.255.255.250")
                for (st in listOf("urn:schemas-upnp-org:device:MediaRenderer:1", "urn:schemas-upnp-org:service:AVTransport:1")) {
                    val msg = "M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: \"ssdp:discover\"\r\nMX: 2\r\nST: $st\r\n\r\n".toByteArray()
                    repeat(2) { s.send(DatagramPacket(msg, msg.size, group, 1900)) }
                }
                val end = System.currentTimeMillis() + 3500
                val buf = ByteArray(4096)
                while (System.currentTimeMillis() < end) {
                    val p = DatagramPacket(buf, buf.size)
                    try { s.receive(p) } catch (_: Exception) { continue }
                    val text = String(p.data, 0, p.length)
                    val loc = Regex("(?im)^location:\\s*(\\S+)").find(text)?.groupValues?.get(1) ?: continue
                    if (seen.add(loc)) pool.submit { try { dlnaAt(loc) } catch (_: Exception) {} }
                }
            }
        } catch (_: Exception) {}
        Thread.sleep(1500)           // le descrizioni chieste qui sopra
    }

    private fun dlnaAt(loc: String) {
        val xml = get(loc, 3000)
        if (!xml.contains("MediaRenderer")) return
        if (Regex("(?i)<manufacturer>[^<]*sonos").containsMatchIn(xml)) return       // casse: niente video
        val base = Regex("<URLBase>([^<]+)</URLBase>").find(xml)?.groupValues?.get(1) ?: loc
        var control = ""; var rc = ""
        for (m in Regex("(?s)<service>(.*?)</service>").findAll(xml)) {
            val svc = m.groupValues[1]
            val type = Regex("<serviceType>([^<]+)</serviceType>").find(svc)?.groupValues?.get(1) ?: continue
            val url = Regex("<controlURL>([^<]+)</controlURL>").find(svc)?.groupValues?.get(1) ?: continue
            if (type.contains("AVTransport")) control = URL(URL(base), url).toString()
            if (type.contains("RenderingControl")) rc = URL(URL(base), url).toString()
        }
        if (control.isEmpty()) return
        val ip = URL(loc).host
        val name = unxml(Regex("<friendlyName>([^<]+)</friendlyName>").find(xml)?.groupValues?.get(1) ?: "TV $ip")
        // Lo stesso apparecchio puo' essere anche un Chromecast (Google TV): basta una voce
        if (devices.containsKey("cast-$ip")) return
        val d = devices.getOrPut("dlna-$ip") { Dev("dlna-$ip", "dlna", ip, name) }
        d.name = name; d.control = control; d.rc = rc; d.seen = System.currentTimeMillis()
    }

    /** Chromecast e Google TV: la porta 8009 su tutta la rete del telefono (come il server). */
    private fun castPorts() {
        val me = Net.lanIp()
        if (me.isEmpty()) return
        val prefix = me.substringBeforeLast('.')
        val found = java.util.Collections.synchronizedList(ArrayList<String>())
        val probe = Executors.newFixedThreadPool(48)
        for (i in 1..254) {
            val ip = "$prefix.$i"
            if (ip == me) continue
            probe.submit {
                try { Socket().use { it.connect(InetSocketAddress(ip, 8009), 400); found.add(ip) } } catch (_: Exception) {}
            }
        }
        probe.shutdown()
        probe.awaitTermination(10, TimeUnit.SECONDS)
        for (ip in found) {
            var name = "Chromecast $ip"
            try {
                val info = JSONObject(get("http://$ip:8008/setup/eureka_info?params=name", 2500))
                name = info.optString("name").ifBlank { name }
            } catch (_: Exception) {
                try {
                    Regex("<friendlyName>([^<]+)</friendlyName>").find(get("http://$ip:8008/ssdp/device-desc.xml", 2500))
                        ?.groupValues?.get(1)?.let { name = unxml(it) }
                } catch (_: Exception) {}
            }
            devices.remove("dlna-$ip")
            val d = devices.getOrPut("cast-$ip") { Dev("cast-$ip", "chromecast", ip, name) }
            d.name = name; d.seen = System.currentTimeMillis()
        }
    }

    // ------------------------------------------------------------- comandi

    private fun load(b: JSONObject) {
        val d = dev(b.getString("device"))
        val old = current
        current = d
        if (old != null && old !== d) pool.submit { stopOn(old) }          // (se e' spenta non risponde: non si aspetta)
        val url = b.getString("url")
        val sub = b.optString("sub_url")
        val start = b.optDouble("start", 0.0)
        val seekable = b.optBoolean("seekable", true)
        if (d.kind == "chromecast") {
            linkTo(d).load(url, b.optString("mime", "video/mp4"), seekable, b.optString("title"), b.optString("subtitle"),
                b.optString("poster"), sub, if (seekable && start > 5) start else 0.0)
            return
        }
        // DLNA: le TV leggono http; un server in https passa dal ponte del telefono
        val turn = ++d.turn
        val u = Relay.wrap(url); val s = if (sub.isNotEmpty()) Relay.wrap(sub) else ""
        try { soap(d, "Stop", "") } catch (_: Exception) {}
        soap(d, "SetAVTransportURI", "<CurrentURI>${xml(u)}</CurrentURI><CurrentURIMetaData>${xml(didl(u, b, s))}</CurrentURIMetaData>")
        soap(d, "Play", "<Speed>1</Speed>")
        // Il salto funziona solo a video partito: si aspetta che la TV lo dica. Se intanto si e' passati ad altro,
        // quel punto non e' piu' del video che sta andando
        if (seekable && start > 5) pool.submit {
            repeat(40) {
                Thread.sleep(500)
                try {
                    val going = dlnaState(d).first == "playing"
                    if (turn != d.turn) return@submit
                    if (going) { seek(d, start); return@submit }
                } catch (_: Exception) {}
            }
        }
    }

    /** Collegandosi a mano: il Chromecast apre il lettore e accende la TV. Le TV DLNA
     *  spente non rispondono: si accendono col loro telecomando. */
    private fun wake(id: String) {
        val d = dev(id)
        if (d.kind != "chromecast") return
        linkTo(d).launch()
    }

    private fun open(d: Dev): CastV2 = try { CastV2(d.ip) } catch (_: java.io.IOException) {
        throw Exception("«${d.name}» non risponde: è acceso?")
    }

    private fun linkTo(d: Dev): CastV2 = synchronized(d) { d.cc?.takeIf { it.alive } ?: open(d).also { d.cc = it } }

    /** Il collegamento col Chromecast a cui si e' mandato un video (null: a nessuno). Se e' caduto (telefono in
     *  tasca, Wi-Fi che va e viene) la TV va avanti lo stesso: ci si riaggancia. Se e' spenta non risponde. */
    private fun linked(d: Dev): CastV2? = synchronized(d) {
        val old = d.cc
        if (old == null || old.alive) return old
        val cc = open(d)
        try { cc.join(old) } catch (e: Exception) { cc.close(); throw e }
        d.cc = cc
        cc
    }

    private fun control(cmd: String, b: JSONObject): JSONObject {
        val d = dev(b.getString("device"))
        val out = JSONObject().put("ok", true)
        if (d.kind == "chromecast") {
            val cc = linked(d) ?: throw Exception("«${d.name}» non sta trasmettendo")
            when (cmd) {
                "pause" -> cc.media("PAUSE")
                "play" -> cc.media("PLAY")
                "seek" -> cc.media("SEEK", JSONObject().put("currentTime", b.optDouble("to")))
                "stop" -> { stopOn(d) }
                "volume" -> out.put("volume", cc.volume(b.optInt("by")))
            }
            return out
        }
        when (cmd) {
            "pause" -> soap(d, "Pause", "")
            "play" -> soap(d, "Play", "<Speed>1</Speed>")
            "seek" -> seek(d, b.optDouble("to"))
            "stop" -> stopOn(d)
            "volume" -> {
                if (d.rc.isEmpty()) throw Exception("Questa TV non lascia cambiare il volume da qui: usa il suo telecomando")
                val now = Regex("<CurrentVolume>(\\d+)</CurrentVolume>").find(soap(d, "GetVolume", "<Channel>Master</Channel>", rc = true))
                    ?.groupValues?.get(1)?.toIntOrNull() ?: 0
                val v = (now + b.optInt("by")).coerceIn(0, 100)
                soap(d, "SetVolume", "<Channel>Master</Channel><DesiredVolume>$v</DesiredVolume>", rc = true)
                out.put("volume", v)
            }
        }
        return out
    }

    private fun stopOn(d: Dev) {
        if (d.kind == "chromecast") {
            try { linked(d)?.run { try { media("STOP") } finally { close() } } } catch (_: Exception) {}
            d.cc = null
        } else { d.turn++; try { soap(d, "Stop", "") } catch (_: Exception) {} }
        if (current === d) current = null
    }

    private fun status(id: String): JSONObject {
        val d = dev(id)
        val cc = if (d.kind == "chromecast") linked(d) else null
        val (state, pos, dur) = if (d.kind == "chromecast") (cc?.status() ?: Triple("stopped", 0.0, 0.0)) else dlnaState(d)
        val out = JSONObject().put("state", state).put("position", pos).put("duration", dur)
        return if (cc == null) out else out.put("done", cc.done)
    }

    // ------------------------------------------------------------- DLNA

    private fun dlnaState(d: Dev): Triple<String, Double, Double> {
        val t = Regex("<CurrentTransportState>([^<]*)<").find(soap(d, "GetTransportInfo", ""))?.groupValues?.get(1) ?: ""
        val p = soap(d, "GetPositionInfo", "")
        val state = when (t) { "PLAYING" -> "playing"; "PAUSED_PLAYBACK" -> "paused"; "STOPPED", "NO_MEDIA_PRESENT" -> "stopped"; else -> "loading" }
        return Triple(state, secs(Regex("<RelTime>([^<]*)<").find(p)?.groupValues?.get(1)), secs(Regex("<TrackDuration>([^<]*)<").find(p)?.groupValues?.get(1)))
    }

    private fun seek(d: Dev, to: Double) {
        soap(d, "Seek", "<Unit>REL_TIME</Unit><Target>${hms(to)}</Target>")
        d.turn++
    }

    private fun soap(d: Dev, action: String, args: String, rc: Boolean = false): String {
        val svc = if (rc) "urn:schemas-upnp-org:service:RenderingControl:1" else "urn:schemas-upnp-org:service:AVTransport:1"
        val body = "<?xml version=\"1.0\" encoding=\"utf-8\"?><s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\" " +
            "s:encodingStyle=\"http://schemas.xmlsoap.org/soap/encoding/\"><s:Body><u:$action xmlns:u=\"$svc\">" +
            "<InstanceID>0</InstanceID>$args</u:$action></s:Body></s:Envelope>"
        val c = URL(if (rc) d.rc else d.control).openConnection() as HttpURLConnection
        c.connectTimeout = 4000; c.readTimeout = 8000
        c.requestMethod = "POST"; c.doOutput = true
        c.setRequestProperty("Content-Type", "text/xml; charset=\"utf-8\"")
        c.setRequestProperty("SOAPACTION", "\"$svc#$action\"")
        try {
            c.outputStream.use { it.write(body.toByteArray()) }
            val code = c.responseCode
            if (code >= 400) {
                val why = try { Regex("<errorDescription>([^<]*)<").find(c.errorStream.bufferedReader().readText())?.groupValues?.get(1) } catch (_: Exception) { null }
                throw Exception("La TV ha rifiutato il comando ($action${if (why.isNullOrBlank()) "" else ": $why"})")
            }
            return c.inputStream.bufferedReader().readText()
        } catch (e: java.io.IOException) {
            throw Exception("«${d.name}» non risponde: è accesa?")
        } finally { c.disconnect() }
    }

    private fun didl(url: String, b: JSONObject, sub: String): String {
        val seekable = b.optBoolean("seekable", true)
        val flags = (if (seekable) "DLNA.ORG_OP=01;DLNA.ORG_CI=0" else "DLNA.ORG_OP=00;DLNA.ORG_CI=1") + ";DLNA.ORG_FLAGS=01700000000000000000000000000000"
        val size = b.optLong("size").takeIf { it > 0 }?.let { " size=\"$it\"" } ?: ""
        val dur = b.optDouble("duration", 0.0).takeIf { it > 0 }?.let { " duration=\"${hms(it)}.000\"" } ?: ""
        val poster = b.optString("poster").takeIf { it.startsWith("http") }?.let { "<upnp:albumArtURI>${xml(it)}</upnp:albumArtURI>" } ?: ""
        val caption = if (sub.isNotEmpty()) "<sec:CaptionInfoEx sec:type=\"srt\">${xml(sub)}</sec:CaptionInfoEx><res protocolInfo=\"http-get:*:text/srt:*\">${xml(sub)}</res>" else ""
        return "<DIDL-Lite xmlns=\"urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\" " +
            "xmlns:upnp=\"urn:schemas-upnp-org:metadata-1-0/upnp/\" xmlns:dlna=\"urn:schemas-dlna-org:metadata-1-0/\" xmlns:sec=\"http://www.sec.co.kr/\">" +
            "<item id=\"1\" parentID=\"0\" restricted=\"1\"><dc:title>${xml(b.optString("title"))}</dc:title>" +
            "<upnp:class>object.item.videoItem.movie</upnp:class>$poster" +
            "<res protocolInfo=\"http-get:*:${b.optString("mime", "video/mp4")}:$flags\"$size$dur>${xml(url)}</res>$caption</item></DIDL-Lite>"
    }

    // ------------------------------------------------------------- utilita'

    private fun get(url: String, timeout: Int): String {
        val c = URL(url).openConnection() as HttpURLConnection
        c.connectTimeout = timeout; c.readTimeout = timeout
        c.setRequestProperty("User-Agent", "BunkerPlex")
        try { return c.inputStream.use { String(it.readBytes().take(200_000).toByteArray()) } } finally { c.disconnect() }
    }

    private fun xml(s: String) = s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\"", "&quot;")
    private fun unxml(s: String) = s.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&apos;", "'").replace("&amp;", "&")

    fun hms(sec: Double): String {
        val t = sec.toLong().coerceAtLeast(0)
        return "%d:%02d:%02d".format(t / 3600, t / 60 % 60, t % 60)
    }

    private fun secs(t: String?): Double {
        if (t.isNullOrBlank() || t.startsWith("NOT")) return 0.0
        return try { t.split(":").fold(0.0) { a, x -> a * 60 + x.toDouble() } } catch (_: Exception) { 0.0 }
    }

    // ------------------------------------------------------------- Chromecast (Cast v2)

    /** Il protocollo dei Chromecast, senza librerie: TLS sulla 8009, messaggi protobuf
     *  con dentro JSON. Si apre il «ricevitore multimediale» di Google e gli si dice
     *  l'indirizzo del video. */
    class CastV2(private val ip: String) {
        private val sock: SSLSocket
        private val out: DataOutputStream
        private val inp: DataInputStream
        @Volatile var alive = true
        private val req = AtomicInteger(1)
        @Volatile private var transport = ""
        @Volatile private var session = 0
        @Volatile private var state = "loading"
        @Volatile private var pos = 0.0
        @Volatile private var posAt = 0L
        @Volatile private var dur = 0.0
        @Volatile private var level = 0.5
        @Volatile private var idleSeenPlaying = false
        @Volatile private var mine = emptySet<String>()      // come la TV chiama il nostro video: di regola col suo indirizzo
        /** Il video e' arrivato in fondo (falso: l'hanno chiuso, o c'e' quello di qualcun altro). */
        @Volatile var done = false
            private set
        private val waiters = ConcurrentHashMap<Int, ArrayBlockingQueue<JSONObject>>()     // chi aspetta una risposta
        private val ping = Executors.newSingleThreadScheduledExecutor()

        init {
            val ctx = SSLContext.getInstance("TLS")
            ctx.init(null, arrayOf<TrustManager>(object : X509TrustManager {
                override fun checkClientTrusted(c: Array<X509Certificate>, a: String) {}
                override fun checkServerTrusted(c: Array<X509Certificate>, a: String) {}
                override fun getAcceptedIssuers(): Array<X509Certificate> = arrayOf()
            }), SecureRandom())
            val raw = Socket()
            raw.connect(InetSocketAddress(ip, 8009), 5000)
            sock = ctx.socketFactory.createSocket(raw, ip, 8009, true) as SSLSocket
            sock.soTimeout = 20_000      // ai PING risponde ogni 5 secondi: dopo 20 di silenzio e' spento, o lontano
            sock.startHandshake()
            out = DataOutputStream(sock.outputStream)
            inp = DataInputStream(sock.inputStream)
            send("receiver-0", NS_CONN, JSONObject().put("type", "CONNECT"))
            Thread({ readLoop() }, "bp-cast-$ip").apply { isDaemon = true }.start()
            ping.scheduleAtFixedRate({ try { send("receiver-0", NS_BEAT, JSONObject().put("type", "PING")) } catch (_: Exception) { close() } }, 5, 5, TimeUnit.SECONDS)
        }

        fun load(url: String, mime: String, seekable: Boolean, title: String, subtitle: String, poster: String, sub: String, start: Double) {
            launch()
            loadMedia(url, mime, seekable, title, subtitle, poster, sub, start)
        }

        /** Apre il lettore sul Chromecast: se la TV e' spenta si accende (HDMI-CEC). */
        fun launch() {
            if (transport.isEmpty()) {
                val st = ask("receiver-0", NS_RECV, JSONObject().put("type", "LAUNCH").put("appId", APP_ID), 25)
                transport = appTransport(st)
                if (transport.isEmpty()) {
                    // Il ricevitore si apre in qualche secondo: lo stato arriva dopo
                    repeat(20) {
                        if (transport.isNotEmpty()) return@repeat
                        Thread.sleep(500)
                        transport = appTransport(receiver())
                    }
                }
                if (transport.isEmpty()) throw Exception("Il Chromecast non ha aperto il lettore")
                send(transport, NS_CONN, JSONObject().put("type", "CONNECT"))
            }
        }

        /** Si riaggancia al video che sta andando; se intanto il lettore e' stato chiuso, e' finito. */
        fun join(old: CastV2) {
            mine = old.mine
            val st = receiver()
            if (!st.has("status")) throw Exception("Il Chromecast non risponde")
            transport = appTransport(st)
            idleSeenPlaying = true
            if (transport.isEmpty()) { state = "stopped"; return }
            send(transport, NS_CONN, JSONObject().put("type", "CONNECT"))
            ask(transport, NS_MEDIA, JSONObject().put("type", "GET_STATUS"), 5)
        }

        private fun receiver(): JSONObject = ask("receiver-0", NS_RECV, JSONObject().put("type", "GET_STATUS"), 5)

        private fun loadMedia(url: String, mime: String, seekable: Boolean, title: String, subtitle: String, poster: String, sub: String, start: Double) {
            val meta = JSONObject().put("metadataType", 0).put("title", title).put("subtitle", subtitle)
            if (poster.startsWith("http")) meta.put("images", JSONArray().put(JSONObject().put("url", poster)))
            val media = JSONObject().put("contentId", url).put("contentType", mime)
                .put("streamType", if (seekable) "BUFFERED" else "LIVE").put("metadata", meta)
            val m = JSONObject().put("type", "LOAD").put("media", media).put("autoplay", true).put("currentTime", start)
            if (sub.isNotEmpty()) {
                media.put("tracks", JSONArray().put(JSONObject().put("trackId", 1).put("type", "TEXT").put("subtype", "SUBTITLES")
                    .put("trackContentId", sub).put("trackContentType", "text/vtt").put("name", "Sottotitoli").put("language", "it")))
                m.put("activeTrackIds", JSONArray().put(1))
            }
            mine = setOf(url); done = false
            state = "loading"; pos = start; posAt = System.currentTimeMillis(); idleSeenPlaying = false
            val r = ask(transport, NS_MEDIA, m, 30)
            mine = mine + contentId(r.optJSONArray("status")?.optJSONObject(0))
            if (r.optString("type") == "LOAD_FAILED" || r.optString("type") == "LOAD_CANCELLED")
                throw Exception("Il Chromecast non riesce ad aprire il video")
        }

        fun media(type: String, extra: JSONObject? = null) {
            if (transport.isEmpty() || session == 0) throw Exception("Niente in onda")
            val m = extra ?: JSONObject()
            m.put("type", type).put("mediaSessionId", session)
            if (type == "PAUSE") state = "paused"
            if (type == "PLAY") state = "playing"
            if (type == "SEEK") { pos = m.optDouble("currentTime"); posAt = System.currentTimeMillis() }
            send(transport, NS_MEDIA, m.put("requestId", req.getAndIncrement()))
        }

        fun volume(by: Int): Int {
            val v = (level + by / 100.0).coerceIn(0.0, 1.0)
            send("receiver-0", NS_RECV, JSONObject().put("type", "SET_VOLUME").put("volume", JSONObject().put("level", v)).put("requestId", req.getAndIncrement()))
            level = v
            return Math.round(v * 100).toInt()
        }

        fun status(): Triple<String, Double, Double> {
            if (transport.isNotEmpty()) try { send(transport, NS_MEDIA, JSONObject().put("type", "GET_STATUS").put("requestId", req.getAndIncrement())) } catch (_: Exception) {}
            val now = if (state == "playing") pos + (System.currentTimeMillis() - posAt) / 1000.0 else pos
            return Triple(state, now, dur)
        }

        fun close() {
            alive = false
            ping.shutdownNow()
            try { sock.close() } catch (_: Exception) {}
            waiters.values.forEach { it.offer(JSONObject()) }
        }

        private fun appTransport(st: JSONObject?): String {
            val apps = st?.optJSONObject("status")?.optJSONArray("applications") ?: return ""
            for (i in 0 until apps.length()) {
                val a = apps.getJSONObject(i)
                if (a.optString("appId") == APP_ID) return a.optString("transportId")
            }
            return ""
        }

        private fun ask(dest: String, ns: String, m: JSONObject, secs: Int): JSONObject {
            val id = req.getAndIncrement()
            val answer = ArrayBlockingQueue<JSONObject>(1)
            waiters[id] = answer
            try {
                send(dest, ns, m.put("requestId", id))
                val r = answer.poll(secs.toLong(), TimeUnit.SECONDS)
                if (!alive) throw Exception("Il Chromecast ha chiuso il collegamento")
                return r ?: JSONObject()
            } finally { waiters.remove(id) }
        }

        @Synchronized private fun send(dest: String, ns: String, payload: JSONObject) {
            val b = ByteArrayOutputStream()
            fun varint(v: Long) { var x = v; while (x and 0x7FL.inv() != 0L) { b.write(((x and 0x7F) or 0x80).toInt()); x = x ushr 7 }; b.write(x.toInt()) }
            fun str(tag: Int, s: String) { val bytes = s.toByteArray(); b.write(tag); varint(bytes.size.toLong()); b.write(bytes) }
            b.write(0x08); varint(0)                // protocol_version CASTV2_1_0
            str(0x12, "sender-bp")
            str(0x1a, dest)
            str(0x22, ns)
            b.write(0x28); varint(0)                // payload_type STRING
            str(0x32, payload.toString())
            val bytes = b.toByteArray()
            try {
                out.writeInt(bytes.size)
                out.write(bytes)
                out.flush()
            } catch (_: java.io.IOException) {
                close()
                throw Exception("Il Chromecast ha chiuso il collegamento")
            }
        }

        private fun readLoop() {
            try {
                while (alive) {
                    val n = inp.readInt()
                    if (n <= 0 || n > 1_000_000) break
                    val buf = ByteArray(n)
                    inp.readFully(buf)
                    val (ns, payload) = parse(buf)
                    val j = try { JSONObject(payload) } catch (_: Exception) { continue }
                    when {
                        ns == NS_BEAT && j.optString("type") == "PING" -> send("receiver-0", NS_BEAT, JSONObject().put("type", "PONG"))
                        ns == NS_RECV -> {
                            // Il volume della TV (quello che sta nello stato del video e' del video, sempre al massimo)
                            j.optJSONObject("status")?.optJSONObject("volume")?.let { level = it.optDouble("level", level) }
                            // Il lettore e' stato chiuso (dal telecomando della TV o da un'altra app)
                            if (transport.isNotEmpty() && j.has("status") && appTransport(j).isEmpty()) gone()
                        }
                        ns == NS_MEDIA -> onMedia(j)
                        ns == NS_CONN && j.optString("type") == "CLOSE" -> gone()
                    }
                    waiters[j.optInt("requestId")]?.offer(j)
                }
            } catch (_: Exception) {}
            close()
        }

        private fun contentId(s: JSONObject?) = s?.optJSONObject("media")?.optString("contentId").orEmpty()

        private fun gone() { state = "stopped"; transport = ""; session = 0 }

        private fun onMedia(j: JSONObject) {
            val arr = j.optJSONArray("status") ?: return
            if (arr.length() == 0) { if (idleSeenPlaying) state = "stopped"; return }
            val s = arr.getJSONObject(0)
            val id = s.optInt("mediaSessionId", session)
            val url = contentId(s)
            // Quello di qualcun altro (o ancora quello di prima, mentre il nostro si apre)
            if (if (url.isNotEmpty()) url !in mine else session != 0 && id != session) { if (idleSeenPlaying) state = "stopped"; return }
            session = id
            s.optJSONObject("media")?.optDouble("duration", 0.0)?.takeIf { it > 0 }?.let { dur = it }
            if (s.has("currentTime")) { pos = s.optDouble("currentTime", pos); posAt = System.currentTimeMillis() }
            state = when (s.optString("playerState")) {
                "PLAYING" -> { idleSeenPlaying = true; "playing" }
                "PAUSED" -> "paused"
                "BUFFERING" -> "loading"
                "IDLE" -> if (s.has("idleReason")) "stopped".also { done = s.optString("idleReason") == "FINISHED" } else "loading"
                else -> state
            }
        }

        private fun parse(buf: ByteArray): Pair<String, String> {
            var i = 0
            var ns = ""; var payload = ""
            fun varint(): Long { var r = 0L; var sh = 0; while (true) { val b = buf[i++].toInt() and 0xFF; r = r or ((b and 0x7F).toLong() shl sh); if (b < 0x80) return r; sh += 7 } }
            while (i < buf.size) {
                val key = varint().toInt()
                val field = key ushr 3
                when (key and 7) {
                    0 -> varint()
                    2 -> {
                        val len = varint().toInt()
                        val s = String(buf, i, len)
                        i += len
                        if (field == 4) ns = s
                        if (field == 6) payload = s
                    }
                    else -> return ns to payload
                }
            }
            return ns to payload
        }

        companion object {
            const val APP_ID = "CC1AD845"        // ricevitore multimediale predefinito di Google
            const val NS_CONN = "urn:x-cast:com.google.cast.tp.connection"
            const val NS_BEAT = "urn:x-cast:com.google.cast.tp.heartbeat"
            const val NS_RECV = "urn:x-cast:com.google.cast.receiver"
            const val NS_MEDIA = "urn:x-cast:com.google.cast.media"
        }
    }

    // ------------------------------------------------------------- ponte http per le TV DLNA

    /** Le TV DLNA leggono quasi solo http: un video in https passa da qui, dal telefono
     *  (http://<telefono>:<porta>/r/<indirizzo>), che lo prende dal server e lo gira. */
    object Relay {
        @Volatile private var server: ServerSocket? = null
        private val targets = ConcurrentHashMap<String, String>()
        private val io = Executors.newCachedThreadPool()

        fun wrap(url: String): String {
            if (!url.startsWith("https://")) return url
            val me = Net.lanIp()
            if (me.isEmpty()) return url
            val s = start()
            val key = Integer.toHexString(url.hashCode()) + Integer.toHexString((Math.random() * 1e9).toInt())
            targets[key] = url
            val name = url.substringAfterLast('/').substringBefore('?')
            return "http://$me:${s.localPort}/r/$key/$name"
        }

        @Synchronized private fun start(): ServerSocket {
            server?.takeIf { !it.isClosed }?.let { return it }
            val s = ServerSocket(0)
            server = s
            Thread({
                while (!s.isClosed) {
                    val c = try { s.accept() } catch (_: Exception) { break }
                    io.submit { try { serve(c) } catch (_: Exception) {} finally { try { c.close() } catch (_: Exception) {} } }
                }
            }, "bp-relay").apply { isDaemon = true }.start()
            return s
        }

        private fun serve(c: Socket) {
            c.soTimeout = 30000
            val inp = c.getInputStream()
            val head = readHead(inp) ?: return
            val lines = head.split("\r\n")
            val parts = lines[0].split(" ")
            if (parts.size < 2) return
            val method = parts[0]
            val key = Regex("^/r/([0-9a-f]+)/").find(parts[1])?.groupValues?.get(1)
            val target = key?.let { targets[it] }
            val out = c.getOutputStream()
            if (target == null) { out.write("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray()); return }
            val conn = URL(target).openConnection() as HttpURLConnection
            try {
                conn.connectTimeout = 10000; conn.readTimeout = 60000
                conn.requestMethod = if (method == "HEAD") "HEAD" else "GET"
                conn.setRequestProperty("Accept-Encoding", "identity")
                for (l in lines.drop(1)) {
                    val k = l.substringBefore(':').trim().lowercase()
                    if (k == "range") conn.setRequestProperty("Range", l.substringAfter(':').trim())
                }
                val code = conn.responseCode
                val sb = StringBuilder("HTTP/1.1 $code ${conn.responseMessage ?: ""}\r\n")
                for ((k, v) in conn.headerFields) {
                    if (k == null) continue
                    if (k.lowercase() in setOf("connection", "transfer-encoding", "keep-alive")) continue
                    v.forEach { sb.append("$k: $it\r\n") }
                }
                sb.append("Connection: close\r\n\r\n")
                out.write(sb.toString().toByteArray())
                if (method != "HEAD") {
                    val src: InputStream = if (code >= 400) (conn.errorStream ?: return) else conn.inputStream
                    copy(src, out)
                }
                out.flush()
            } finally { conn.disconnect() }      // anche quando la TV smette di leggere a meta' (ogni salto)
        }

        private fun copy(src: InputStream, dst: OutputStream) {
            val buf = ByteArray(64 * 1024)
            while (true) { val n = src.read(buf); if (n < 0) break; dst.write(buf, 0, n) }
        }

        private fun readHead(inp: InputStream): String? {
            val b = ByteArrayOutputStream()
            var last4 = 0
            while (b.size() < 16384) {
                val x = inp.read()
                if (x < 0) return null
                b.write(x)
                last4 = (last4 shl 8) or x
                if (last4 == 0x0D0A0D0A) return b.toString("ISO-8859-1")
            }
            return null
        }
    }
}
