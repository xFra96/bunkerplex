package it.bunkerplex.tv

import android.net.Uri
import android.os.SystemClock
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.Timeline
import androidx.media3.common.TrackGroup
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.TransferListener
import androidx.media3.exoplayer.source.MediaSource.MediaPeriodId
import androidx.media3.exoplayer.source.chunk.Chunk
import androidx.media3.exoplayer.source.chunk.MediaChunk
import androidx.media3.exoplayer.source.chunk.MediaChunkIterator
import androidx.media3.exoplayer.trackselection.BaseTrackSelection
import androidx.media3.exoplayer.trackselection.ExoTrackSelection
import androidx.media3.exoplayer.trackselection.TrackSelectionUtil
import androidx.media3.exoplayer.upstream.BandwidthMeter
import java.util.Collections

/**
 * Che qualita' chiedere da fuori casa, un pezzo dopo l'altro: la regola dell'app web (server/web/player/qualita.js,
 * dove e' spiegata) al posto di quella del lettore. Lui tiene libero un terzo della linea, conta ogni qualita' per il
 * massimo che puo' pesare, e non sa che un pezzo il PC lo deve prima convertire.
 */
class Qualita : TransferListener, ExoTrackSelection.Factory {
    /** I conti di un video, coi nomi di st.load in qualita.js. Le qualita' vanno dalla piu' bassa alla piu' alta.
     *  known: la linea che si sapeva (kbit/s). */
    class Conti(known: Double) {
        class Level(val height: Int, val bitrate: Int)

        /** Fra queste si sceglie. Se lo schermo cambia misura (risparmio energetico, telefono piegato) non sono piu' le stesse,
         *  perche' il lettore toglie quelle troppo grandi: di quella di adesso allora non si sa piu' niente. */
        var levels = emptyList<Level>()
            set(new) {
                val same = new.size == field.size
                field = new
                if (same) return
                level = -1
                forget()
                if (now >= 0) now = best()
            }
        var now = -1                          // la qualita' da chiedere, un numero di levels
        private var bits = known * 300        // la linea: bits arrivati in ms millisecondi...
        private var ms = if (known > 0) 300.0 else 0.0
        private var net = ms                  // ...o in net, se non si conta l'attesa del primo byte
        private var last = 0L                 // l'ultimo pezzo, dal primo byte alla fine
        private var own = 0.0                 // la qualita' di adesso (level): bits per sec secondi di video...
        private var sec = 0.0
        private var pc = 0.0                  // ...e pc millisecondi d'attesa del PC per made secondi
        private var made = 0.0
        private var level = -1
        private var sn = -1L

        private fun forget() { own = 0.0; sec = 0.0; pc = 0.0; made = 0.0 }

        /** In quanti millisecondi arriva un secondo di video a quella qualita'. */
        private fun takes(i: Int): Double {
            var weight = levels[i].bitrate.toDouble()
            var wait = 0.0
            if (sec > 0) {
                val more = levels[i].height.toDouble() / levels[level].height
                if (i == level || i > 0 && levels[i].height > levels[i - 1].height)
                    weight = minOf(weight, own / sec * Math.pow(more, 1.6))
                if (made > 3) wait = pc / made * more
            }
            return weight * ms / bits + wait
        }

        /** La piu' alta che arriva in tempo, con margine. */
        fun best(): Int {
            var i = levels.lastIndex
            while (i > 0 && !(takes(i) < 870)) i--
            return i
        }

        /** E' arrivato un pezzo di qualita' 'at', e ne restano 'ahead' secondi di scorta. */
        fun pieceIn(at: Int, n: Long, seconds: Double, size: Long, start: Long, first: Long, end: Long, ahead: Double) {
            val wait = maxOf(0L, first - start - 300).toDouble()
            val time = end - start - wait
            val old = Math.pow(0.5, time / 2000)
            bits = bits * old + size * 8
            ms = ms * old + time
            last = end - first
            net = net * old + last
            if (level != at) forget()
            else if (sn == n - 1) {            // (il primo pezzo di una conversione si aspetta sempre: non conta)
                pc = pc * 0.9 + wait
                made = made * 0.9 + seconds
            }
            own = own * 0.9 + size * 8
            sec = sec * 0.9 + seconds
            level = at
            sn = n
            val i = best()
            val late = takes(now) - 950
            val down = i < now && late > 0 && ahead < 4 + late / 50
            val up = i > now && made > 3 && ahead > 6 &&
                (levels[i].height > levels[now].height || own / sec > levels[now].bitrate * 0.8)
            if (down || up) now = i
        }

        /** Un salto e' comunque una conversione da capo. (All'inizio no: si parte da quella che il server prepara gia') */
        fun jumped() { if (level >= 0) now = best() }

        /** Quanto va la linea (kbit/s; known: prima dell'ultimo pezzo), anche per il prossimo video. */
        fun line(known: Double): Double {
            val least = bits / ms
            val most = bits / net
            return if (last > 500) { if (known > least && known < most) known else most } else maxOf(known, least)
        }

        /** La linea e' crollata a meta' di un pezzo, e finirlo prende piu' della scorta: se ne chiede subito uno piu' leggero?
         *  size: quanto ne e' arrivato nell'ultimo secondo (passed), left: quanto ne manca. */
        fun pieceLate(size: Long, passed: Long, left: Long, ahead: Double): Boolean {
            if (ahead > 5 || left.toDouble() / size * passed < maxOf(3000.0, ahead * 1000)) return false
            bits = size * 8.0
            ms = passed.toDouble()
            net = ms
            val i = best()
            if (i >= now) return false
            now = i
            return true
        }
    }

    /** Un pezzo di video. Lo segue chi lo scarica, lo legge chi sceglie: sono due thread. */
    private class Piece(val start: Long) {
        @Volatile var first = 0L
        @Volatile var end = 0L
        @Volatile var size = 0L
        @Volatile var total = 0L
        var seen = 0L                         // quanto ne era arrivato l'ultima volta che si e' guardato...
        var seenAt = 0L                       // ...e quando
    }

    /** Gli ultimi, di qualunque video. */
    private val pieces = Collections.synchronizedMap(object : LinkedHashMap<Uri, Piece>(8, 0.75f, true) {
        override fun removeEldestEntry(oldest: Map.Entry<Uri, Piece>) = size > 4
    })
    // Mentre la puntata dopo si apre in anticipo (Prossima) i video sono due, ognuno coi suoi conti
    private val videos = LinkedHashMap<MediaItem, Conti>()
    private var since = 0L                    // i pezzi cominciati prima non si contano (piu')
    private var goes = false                  // il video va, o sta caricando: non e' in pausa
    private var server = ""
    private var line = 0

    /** Il prossimo video: da che server arriva e la linea che si sa (kbit/s). Poi la misurano i pezzi, anche per chi viene dopo (Net.line). */
    fun next(server: String, kbps: Int) { this.server = server; line = kbps }

    override fun onTransferInitializing(source: DataSource, spec: DataSpec, isNetwork: Boolean) {
        if (spec.uri.path?.endsWith(".ts") == true) pieces[spec.uri] = Piece(SystemClock.elapsedRealtime())
    }

    override fun onTransferStart(source: DataSource, spec: DataSpec, isNetwork: Boolean) {
        val p = pieces[spec.uri] ?: return
        p.total = source.responseHeaders.entries.firstOrNull { it.key.equals("Content-Length", true) }?.value?.firstOrNull()?.toLongOrNull() ?: 0
        p.first = SystemClock.elapsedRealtime()
    }

    override fun onBytesTransferred(source: DataSource, spec: DataSpec, isNetwork: Boolean, bytes: Int) {
        pieces[spec.uri]?.let { it.size += bytes }
    }

    override fun onTransferEnd(source: DataSource, spec: DataSpec, isNetwork: Boolean) {
        pieces[spec.uri]?.let { it.end = SystemClock.elapsedRealtime() }
    }

    override fun createTrackSelections(
        definitions: Array<ExoTrackSelection.Definition?>, meter: BandwidthMeter, id: MediaPeriodId, timeline: Timeline
    ): Array<ExoTrackSelection?> =
        TrackSelectionUtil.createTrackSelectionsForDefinitions(definitions) {
            Choice(it.group, it.tracks, it.type, timeline.getWindow(0, Timeline.Window()).mediaItem)
        }

    /** La scelta dentro al lettore. Lui ne chiede una nuova anche a meta' video (accesi i sottotitoli), o passando a quello
     *  aperto in anticipo: si va avanti da dove si era. */
    private inner class Choice(group: TrackGroup, tracks: IntArray, type: Int, video: MediaItem) : BaseTrackSelection(group, tracks, type) {
        // Lui le mette in ordine di peso, i conti le vogliono prima per altezza: il suo numero di ognuna
        private val index = (0 until length).sortedWith(compareBy({ getFormat(it).height }, { getFormat(it).bitrate }))
        private val sums = videos.getOrPut(video) { Conti(line.toDouble()) }
        private var asked = 0                 // quella che il lettore chiede. Resta anche dopo una scelta nuova: gli serve per lasciarla

        init {
            if (videos.size > 2) videos.remove(videos.keys.first())
            since = SystemClock.elapsedRealtime()          // (quello aperto in anticipo ha diviso la linea con la fine dell'altro)
            sums.levels = index.map { Conti.Level(getFormat(it).height, getFormat(it).bitrate) }
            // Si parte dalla prima dell'elenco, che il server sta gia' convertendo
            if (sums.now !in index.indices) sums.now = index.indexOf(indexOf(0)).let { if (it < 0) sums.best() else it }
            asked = index[sums.now]
        }

        override fun getSelectedIndex() = asked
        override fun getSelectionReason() = C.SELECTION_REASON_ADAPTIVE
        override fun getSelectionData(): Any? = null
        override fun onPlayWhenReadyChanged(playWhenReady: Boolean) { goes = playWhenReady }

        override fun updateSelectedTrack(
            playbackPositionUs: Long, bufferedDurationUs: Long, availableDurationUs: Long,
            queue: List<MediaChunk>, iterators: Array<MediaChunkIterator>
        ) {
            val c = queue.lastOrNull()
            val p = c?.takeIf { it.isLoadCompleted }?.let { pieces[it.dataSpec.uri] }
            if (c == null) sums.jumped()
            else if (p != null && p.end > 0 && p.start >= since) {
                since = p.start + 1
                // (i formati qui sono copie, e coi sottotitoli hanno un altro nome)
                val of = index.indexOfFirst { getFormat(it).height == c.trackFormat.height && getFormat(it).bitrate == c.trackFormat.bitrate }
                sums.pieceIn(of, c.chunkIndex, c.durationUs / 1e6, p.size, p.start, p.first, p.end, bufferedDurationUs / 1e6)
                Net.setLine(server, sums.line(Net.line(server).toDouble()).toInt())
            }
            // Una che ha dato errore si lascia stare per un po'
            val now = SystemClock.elapsedRealtime()
            if (isTrackExcluded(index[sums.now], now))
                sums.now = ((sums.now downTo 0) + (sums.now until length)).firstOrNull { !isTrackExcluded(index[it], now) } ?: sums.now
            asked = index[sums.now]
        }

        override fun shouldCancelChunkLoad(playbackPositionUs: Long, loadingChunk: Chunk, queue: List<MediaChunk>): Boolean {
            val p = pieces[loadingChunk.dataSpec.uri] ?: return false
            val size = p.size
            if (!goes || size == 0L || p.end > 0 || p.total == 0L) return false
            val now = SystemClock.elapsedRealtime()
            val passed = now - maxOf(p.first, p.seenAt)
            if (passed < 900) return false
            val more = size - p.seen
            p.seen = size
            p.seenAt = now
            return sums.pieceLate(more, passed, p.total - size, (loadingChunk.startTimeUs - playbackPositionUs) / 1e6)
        }
    }
}
