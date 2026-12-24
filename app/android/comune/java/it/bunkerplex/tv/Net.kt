package it.bunkerplex.tv

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.Socket
import java.net.URL
import java.util.Collections
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/** Piccole funzioni di rete: niente librerie esterne. */
object Net {
    const val PORT = 32500
    private val background = Executors.newSingleThreadExecutor()

    /** Gettone dell'account con cui la TV e' entrata (arriva dal server insieme al video). */
    @Volatile
    var session: String = ""

    /** L'indirizzo pubblico di un server che il player sta facendo ritrovare: finche' non si sa se e' acceso non
     *  gli si chiede niente, perche' di un nome spento il telefono si ricorda «inesistente» per minuti. */
    @Volatile
    var lost: String = ""

    /** auth = false per i siti esterni (GitHub): il gettone dell'account resta tra app e server. */
    private fun open(url: String, auth: Boolean = true): HttpURLConnection {
        if (lost.isNotEmpty() && url.startsWith(lost)) throw IOException("il server si sta cercando")
        val c = URL(url).openConnection() as HttpURLConnection
        if (auth && session.isNotEmpty()) c.setRequestProperty("X-BP-Session", session)
        if (!auth) c.setRequestProperty("User-Agent", "BunkerPlex")
        return c
    }

    fun get(url: String, timeoutMs: Int = 8000, auth: Boolean = true): String {
        val c = open(url, auth)
        c.connectTimeout = timeoutMs
        c.readTimeout = timeoutMs
        try {
            return c.inputStream.bufferedReader().use { it.readText() }
        } finally {
            c.disconnect()
        }
    }

    /** Un'immagine piccola, null se non arriva. Il collegamento resta aperto per la prossima. */
    fun picture(url: String): Bitmap? = try {
        val c = open(url)
        c.connectTimeout = 5000
        c.readTimeout = 10000
        if (c.responseCode == 200) c.inputStream.use { BitmapFactory.decodeStream(it) } else null
    } catch (e: IOException) {
        null
    }

    // La velocita' della linea fino al server (kbit/s), misurata dalla pagina appena lo si apre o
    // qui al primo video. Vale mezz'ora: l'episodio dopo parte senza misurarla di nuovo.
    private var lineServer = ""
    private var lineKbps = 0
    private var lineAt = 0L

    /** 0 = non si sa. */
    @Synchronized
    fun line(server: String): Int =
        if (server == lineServer && System.nanoTime() - lineAt < 1_800_000_000_000L) lineKbps else 0

    @Synchronized
    fun setLine(server: String, kbps: Int) {
        lineServer = server
        lineKbps = kbps
        lineAt = System.nanoTime()
    }

    /** Misura la velocita' scaricando dati a vuoto, 0 se non riesce. Conta la seconda meta': all'inizio
     *  ogni collegamento va piano. Bastano 1,5 MB in un secondo, al massimo 2,5 secondi. */
    fun speedKbps(url: String): Int {
        val c = try { open(url) } catch (_: IOException) { return 0 }
        c.connectTimeout = 3000
        c.readTimeout = 2500
        val times = mutableListOf<Pair<Long, Long>>()       // (quando, byte arrivati fin li')
        try {
            val buf = ByteArray(64 * 1024)
            c.inputStream.use { input ->
                val t0 = System.nanoTime()
                var got = 0L
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    got += n
                    val t = System.nanoTime()
                    times.add(Pair(t, got))
                    if (t - t0 > 2_500_000_000L || (got > 1_500_000 && t - t0 > 1_000_000_000L)) break
                }
            }
            val end = times.lastOrNull() ?: return 0
            val half = times.first { it.second >= end.second / 2 }
            val sec = (end.first - half.first) / 1e9
            // (in 2,5 secondi e' arrivato poco: la linea si sa com'e', lentissima)
            return if (sec > 0.01) ((end.second - half.second) * 8 / 1000 / sec).toInt() else (end.second * 8 / 2500).toInt().coerceAtLeast(100)
        } catch (_: Exception) {
            return 0
        } finally {
            c.disconnect()
        }
    }

    /** Scarica un file; 'progress' riceve la percentuale (0-100) man mano. */
    fun download(url: String, target: File, auth: Boolean = true, progress: (Int) -> Unit) {
        val c = open(url, auth)
        c.connectTimeout = 8000
        c.readTimeout = 20000
        try {
            if (c.responseCode != 200) throw IOException("HTTP ${c.responseCode}")
            val total = c.contentLength.toLong()
            var done = 0L
            var shown = -1
            c.inputStream.use { input ->
                target.outputStream().use { output ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
                        val n = input.read(buffer)
                        if (n < 0) break
                        output.write(buffer, 0, n)
                        done += n
                        val pct = if (total > 0) (done * 100 / total).toInt() else 0
                        if (pct != shown) {
                            shown = pct
                            progress(pct)
                        }
                    }
                }
            }
            if (total > 0 && done != total) throw IOException("Scaricamento interrotto")
        } finally {
            c.disconnect()
        }
    }

    /** POST che aspetta la risposta (da chiamare fuori dal thread principale). */
    fun post(url: String, json: String, timeoutMs: Int = 30000, auth: String = ""): String {
        val c = open(url)
        c.connectTimeout = 5000
        c.readTimeout = timeoutMs
        c.requestMethod = "POST"
        c.doOutput = true
        c.setRequestProperty("Content-Type", "application/json")
        if (auth.isNotEmpty()) c.setRequestProperty("Authorization", auth)
        try {
            c.outputStream.use { it.write(json.toByteArray()) }
            return c.inputStream.bufferedReader().use { it.readText() }
        } finally {
            c.disconnect()
        }
    }

    fun postAsync(url: String, json: String, auth: String = "") {
        background.execute {
            try {
                val c = open(url)
                c.connectTimeout = 5000
                c.readTimeout = 5000
                c.requestMethod = "POST"
                c.doOutput = true
                c.setRequestProperty("Content-Type", "application/json")
                if (auth.isNotEmpty()) c.setRequestProperty("Authorization", auth)
                c.outputStream.use { it.write(json.toByteArray()) }
                c.responseCode
                c.disconnect()
            } catch (_: Exception) {
            }
        }
    }

    /** Le informazioni del server, o null se a quell'indirizzo non risponde BunkerPlex. */
    fun info(baseUrl: String, timeoutMs: Int): org.json.JSONObject? =
        try {
            org.json.JSONObject(get("$baseUrl/api/info", timeoutMs)).takeIf { it.optString("app") == "bunkerplex" }
        } catch (_: Exception) {
            null
        }

    fun isBunkerPlex(baseUrl: String, timeoutMs: Int = 4000): Boolean =
        try {
            get("$baseUrl/api/info", timeoutMs).contains("bunkerplex")
        } catch (_: Exception) {
            false
        }

    /** "192.168.1.20" -> "http://192.168.1.20:32500" */
    fun normalize(input: String): String {
        var s = input.trim().trimEnd('/')
        if (!s.startsWith("http://") && !s.startsWith("https://")) s = "http://$s"
        val host = s.substringAfter("://")
        if (!host.contains(':')) s = "$s:$PORT"
        return s
    }

    /** L'indirizzo di questo dispositivo nella rete di casa ("" se non c'e'). */
    fun lanIp(): String {
        try {
            for (ni in Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!ni.isUp || ni.isLoopback) continue
                for (a in Collections.list(ni.inetAddresses)) {
                    if (a is Inet4Address && a.isSiteLocalAddress) return a.hostAddress ?: ""
                }
            }
        } catch (_: Exception) {
        }
        return ""
    }

    private fun localPrefixes(): List<String> {
        val out = mutableListOf<String>()
        try {
            for (ni in Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!ni.isUp || ni.isLoopback) continue
                for (a in Collections.list(ni.inetAddresses)) {
                    if (a is Inet4Address && a.isSiteLocalAddress) {
                        out.add(a.hostAddress!!.substringBeforeLast('.'))
                    }
                }
            }
        } catch (_: Exception) {
        }
        return out.distinct()
    }

    /** Cerca il server sulla rete di casa provando tutti gli indirizzi vicini. */
    fun discover(): String? {
        val prefixes = localPrefixes()
        if (prefixes.isEmpty()) return null
        val pool = Executors.newFixedThreadPool(48)
        val found = AtomicReference<String?>(null)
        for (prefix in prefixes) {
            for (i in 1..254) {
                pool.execute {
                    if (found.get() != null) return@execute
                    val host = "$prefix.$i"
                    try {
                        Socket().use { it.connect(InetSocketAddress(host, PORT), 400) }
                        val url = "http://$host:$PORT"
                        if (isBunkerPlex(url, 2500)) found.compareAndSet(null, url)
                    } catch (_: Exception) {
                    }
                }
            }
        }
        pool.shutdown()
        pool.awaitTermination(25, TimeUnit.SECONDS)
        return found.get()
    }
}
