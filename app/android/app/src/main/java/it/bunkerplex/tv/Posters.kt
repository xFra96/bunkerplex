package it.bunkerplex.tv

import android.content.Context
import android.graphics.BitmapFactory
import android.net.Uri
import android.webkit.CookieManager
import android.webkit.WebResourceResponse
import java.io.File
import java.io.FileInputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread

/**
 * Locandine e sfondi salvati sulla TV: la cache del WebView e' piccola e li butta
 * via presto, cosi' a ogni riapertura si riscaricavano e si aspettava. Qui restano
 * fino a 300 MB (le meno usate escono per prime). Solo le immagini di TMDB: hanno un
 * nome che non cambia mai, quindi una copia salvata non diventa mai vecchia.
 * Dalla PWA centrale l'indirizzo porta davanti la chiave dei video (/k/<chiave>):
 * la copia si riconosce dal nome dell'immagine, la chiave serve solo a scaricarla.
 */
object Posters {
    /** Fotogramma del video (/api/thumb/<id>): non si salva, cambia se cambia il file. */
    private val THUMB = Regex("^(?:/k/[\\w.]{1,80})?/api/thumb/\\d{1,12}$")

    /** Le risposte fatte qui valgono anche per fetch() della pagina (che e' di un altro sito). */
    private val HEADERS = mapOf("Cache-Control" to "public, max-age=31536000, immutable",
        "Access-Control-Allow-Origin" to "*")

    private val NAME = Regex("^(?:/k/[\\w.]{1,80})?/api/image/((?:w\\d+|original)_[\\w.\\-]{1,120}\\.(jpg|jpeg|png|webp))$", RegexOption.IGNORE_CASE)
    private const val MAX_BYTES = 300L * 1024 * 1024
    private val trimming = AtomicBoolean(false)

    /** Le immagini che la pagina ha lasciato prima che arrivassero (vedi leave). */
    private val left = Collections.newSetFromMap(ConcurrentHashMap<String, Boolean>())

    @Volatile
    private var dir: File? = null

    fun init(context: Context) {
        dir = File(context.cacheDir, "posters").apply { mkdirs() }
    }

    /** Cambiata pagina, o aperto un video: le immagini non ancora arrivate si smettono di scaricare, con poco campo
     *  toglierebbero linea. (Il WebView non lo dice: una richiesta annullata va avanti fino in fondo) */
    fun leave(urls: List<String>) {
        left.clear()
        urls.mapNotNullTo(left) { nameOf(Uri.parse(it)) }
    }

    /** Il nome della copia salvata di un'immagine, o null se non e' di quelle che si salvano. */
    private fun nameOf(url: Uri): String? {
        val m = NAME.matchEntire(url.path ?: return null) ?: return null
        val size = url.getQueryParameter("size")?.toIntOrNull() ?: 0
        if (url.query != null && url.query != "size=$size") return null
        return if (size > 0) "s${size}_${m.groupValues[1]}" else m.groupValues[1]
    }

    /** La risposta dalla copia salvata, o null per lasciar fare al WebView. */
    fun serve(url: Uri): WebResourceResponse? {
        val d = dir ?: return null
        if (url.query == null && THUMB.matches(url.path.orEmpty())) return direct(url.toString())
        val name = nameOf(url) ?: return null
        val file = File(d, name)
        if (file.isFile && file.length() > 0) {
            file.setLastModified(System.currentTimeMillis())   // usata adesso: esce per ultima
        } else {
            if (left.remove(name) || !fetch(url.toString(), file)) return null
            trimSoon(d)
        }
        val mime = when (name.substringAfterLast('.').lowercase()) {
            "png" -> "image/png"
            "webp" -> "image/webp"
            else -> "image/jpeg"
        }
        return try {
            WebResourceResponse(mime, null, 200, "OK", HEADERS, FileInputStream(file))
        } catch (e: IOException) {
            null
        }
    }

    /** Immagine chiesta dall'app e passata alla pagina cosi' com'e', senza salvarla. */
    private fun direct(url: String): WebResourceResponse? {
        val c = open(url) ?: return null
        val type = c.contentType?.substringBefore(';')?.trim() ?: ""
        if (!type.startsWith("image/")) {
            c.disconnect()
            return null
        }
        return try {
            WebResourceResponse(type, null, 200, "OK", mapOf("Access-Control-Allow-Origin" to "*"), c.inputStream)
        } catch (e: IOException) {
            c.disconnect()
            null
        }
    }

    /** Collegamento al server, o null se non risponde 200. */
    private fun open(url: String): HttpURLConnection? = connect(url)

    /** La locandina come immagine (per la notifica di Trasmetti), o null. Da un thread. */
    fun bitmap(url: String): android.graphics.Bitmap? {
        val c = connect(url) ?: return null
        return try {
            c.inputStream.use { BitmapFactory.decodeStream(it) }
        } catch (e: Exception) {
            null
        } finally {
            c.disconnect()
        }
    }

    private fun connect(url: String): HttpURLConnection? {
        var c: HttpURLConnection? = null
        return try {
            c = URL(url).openConnection() as HttpURLConnection
            c.connectTimeout = 8000
            c.readTimeout = 15000
            CookieManager.getInstance().getCookie(url)?.let { c.setRequestProperty("Cookie", it) }
            if (Net.session.isNotEmpty()) c.setRequestProperty("X-BP-Session", Net.session)
            if (c.responseCode == 200) c else { c.disconnect(); null }
        } catch (e: Exception) {
            c?.disconnect()
            null
        }
    }

    private fun fetch(url: String, target: File): Boolean {
        val tmp = File(target.parentFile, target.name + "." + Thread.currentThread().id + ".part")
        val c = open(url) ?: return false
        return try {
            c.inputStream.use { input ->
                tmp.outputStream().use { out ->
                    val b = ByteArray(16 * 1024)
                    while (true) {
                        val n = input.read(b)
                        if (n < 0) break
                        if (left.remove(target.name)) return false
                        out.write(b, 0, n)
                    }
                }
            }
            tmp.length() > 0 && isImage(tmp) && tmp.renameTo(target)
        } catch (e: Exception) {
            false
        } finally {
            c.disconnect()
            tmp.delete()
        }
    }

    /** Solo immagini vere: una pagina d'errore salvata come locandina restava per sempre. */
    private fun isImage(f: File): Boolean {
        val o = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(f.path, o)
        return o.outWidth > 0 && o.outHeight > 0
    }

    /** Oltre il limite si tolgono le immagini usate meno di recente, fino all'80%. */
    private fun trimSoon(d: File) {
        if (!trimming.compareAndSet(false, true)) return
        thread(name = "posters-trim", priority = Thread.MIN_PRIORITY) {
            try {
                val files = d.listFiles()?.filter { it.isFile } ?: return@thread
                var total = files.sumOf { it.length() }
                if (total <= MAX_BYTES) return@thread
                for (f in files.sortedBy { it.lastModified() }) {
                    if (total <= MAX_BYTES * 8 / 10) break
                    total -= f.length()
                    f.delete()
                }
            } finally {
                trimming.set(false)
            }
        }
    }
}
