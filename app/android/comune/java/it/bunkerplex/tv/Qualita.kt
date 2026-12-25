package it.bunkerplex.tv

import android.net.Uri
import android.os.SystemClock
import androidx.media3.common.C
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

/**
 * Che qualita' chiedere da fuori casa, un pezzo dopo l'altro: la regola dell'app web (server/web/player/qualita.js,
 * dove e' spiegata) al posto di quella del lettore. Lui tiene libero un terzo della linea, conta ogni qualita' per il
 * massimo che puo' pesare, e non sa che un pezzo il PC lo deve prima convertire.
 */
class Qualita : TransferListener, ExoTrackSelection.Factory {
    /** I conti, coi nomi di st.load in qualita.js. Le qualita' vanno dalla piu' bassa alla piu' alta. */
    class Conti {
        class Level(val height: Int, val bitrate: Int)

        var levels = emptyList<Level>()
        private var bits = 0.0                // la linea: bits arrivati in ms millisecondi...
        private var ms = 0.0
        private var net = 0.0                 // ...o in net, se non si conta l'attesa del primo byte
        private var last = 0L                 // l'ultimo pezzo, dal primo byte alla fine
        private var own = 0.0                 // la qualita' di adesso (level): bits per sec secondi di video...
        private var sec = 0.0
        private var pc = 0.0                  // ...e pc millisecondi d'attesa del PC per made secondi
        private var made = 0.0
        private var level = -1
        private var sn = -1L

        /** Un video nuovo, con la linea che si sapeva (kbit/s). */
        fun begin(line: Double) {
            bits = line * 300
            ms = if (line > 0) 300.0 else 0.0
            net = ms
            own = 0.0; sec = 0.0; pc = 0.0; made = 0.0
        }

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

        /** E' arrivato un pezzo di qualita' 'at', e ne restano 'ahead' secondi di scorta: quale chiedere adesso (now: quella di prima). */
        fun pieceIn(at: Int, n: Long, seconds: Double, size: Long, start: Long, first: Long, end: Long, now: Int, ahead: Double): Int {
            val wait = maxOf(0L, first - start - 300).toDouble()
            val time = end - start - wait
            val old = Math.pow(0.5, time / 2000)
            bits = bits * old + size * 8
            ms = ms * old + time
            last = end - first
            net = net * old + last
            if (level != at) { own = 0.0; sec = 0.0; pc = 0.0; made = 0.0 }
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
            return if (down || up) i else now
        }

        /** Quanto va la linea (kbit/s; known: prima dell'ultimo pezzo), anche per il prossimo video. */
        fun line(known: Double): Double {
            val least = bits / ms
            val most = bits / net
            return if (last > 500) { if (known > least && known < most) known else most } else maxOf(known, least)
        }

        /** La linea e' crollata a meta' di un pezzo, e finirlo prende piu' della scorta: quale chiedere subito al suo posto
         *  (now: nessuna). size: quanto ne e' arrivato nell'ultimo secondo (passed), left: quanto ne manca. */
        fun pieceLate(size: Long, passed: Long, left: Long, now: Int, ahead: Double): Int {
            if (ahead > 5 || left.toDouble() / size * passed < maxOf(3000.0, ahead * 1000)) return now
            bits = size * 8.0
            ms = passed.toDouble()
            net = ms
            return minOf(best(), now)
        }
    }

    /** Un pezzo di video per strada. Lo segue chi lo scarica, lo legge chi sceglie: sono due thread. */
    private class Piece(val uri: Uri, val start: Long) {
        @Volatile var first = 0L
        @Volatile var end = 0L
        @Volatile var size = 0L
        @Volatile var total = 0L
        var seen = 0L                         // quanto ne era arrivato l'ultima volta che si e' guardato...
        var seenAt = 0L                       // ...e quando
    }

    private val sums = Conti()
    @Volatile private var piece: Piece? = null
    private var server = ""
    private var line = 0
    private var video: Any? = null            // il video a cui si riferisce quello che segue
    private var seen: Piece? = null           // l'ultimo pezzo contato
    private var at = 0                        // la qualita' scelta, un numero di sums.levels

    /** Il prossimo video: da che server arriva e la linea che si sa (kbit/s). Poi la misurano i pezzi, anche per chi viene dopo (Net.line). */
    fun next(server: String, kbps: Int) { this.server = server; line = kbps }

    override fun onTransferInitializing(source: DataSource, spec: DataSpec, isNetwork: Boolean) {
        if (spec.uri.path?.endsWith(".ts") == true) piece = Piece(spec.uri, SystemClock.elapsedRealtime())
    }

    override fun onTransferStart(source: DataSource, spec: DataSpec, isNetwork: Boolean) {
        val p = piece?.takeIf { it.uri == spec.uri } ?: return
        p.total = source.responseHeaders.entries.firstOrNull { it.key.equals("Content-Length", true) }?.value?.firstOrNull()?.toLongOrNull() ?: 0
        p.first = SystemClock.elapsedRealtime()
    }

    override fun onBytesTransferred(source: DataSource, spec: DataSpec, isNetwork: Boolean, bytes: Int) {
        piece?.takeIf { it.uri == spec.uri }?.let { it.size += bytes }
    }

    override fun onTransferEnd(source: DataSource, spec: DataSpec, isNetwork: Boolean) {
        piece?.takeIf { it.uri == spec.uri }?.let { it.end = SystemClock.elapsedRealtime() }
    }

    override fun createTrackSelections(
        definitions: Array<ExoTrackSelection.Definition?>, meter: BandwidthMeter, id: MediaPeriodId, timeline: Timeline
    ): Array<ExoTrackSelection?> =
        TrackSelectionUtil.createTrackSelectionsForDefinitions(definitions) { Choice(it.group, it.tracks, it.type, id.periodUid) }

    /** La scelta dentro al lettore. Lui ne chiede una nuova anche a meta' video (accesi i sottotitoli): si va avanti da dove si era. */
    private inner class Choice(group: TrackGroup, tracks: IntArray, type: Int, uid: Any) : BaseTrackSelection(group, tracks, type) {
        // Lui le mette in ordine di peso, i conti le vogliono prima per altezza: il suo numero di ognuna
        private val index = (0 until length).sortedWith(compareBy({ getFormat(it).height }, { getFormat(it).bitrate }))

        init {
            sums.levels = index.map { Conti.Level(getFormat(it).height, getFormat(it).bitrate) }
            if (uid != video) {
                video = uid
                seen = null
                sums.begin(line.toDouble())
                // Si parte dalla prima dell'elenco, che il server sta gia' convertendo
                at = index.indexOf(indexOf(0)).let { if (it < 0) sums.best() else it }
            }
        }

        override fun getSelectedIndex() = index[at]
        override fun getSelectionReason() = if (seen == null) C.SELECTION_REASON_INITIAL else C.SELECTION_REASON_ADAPTIVE
        override fun getSelectionData(): Any? = null

        override fun updateSelectedTrack(
            playbackPositionUs: Long, bufferedDurationUs: Long, availableDurationUs: Long,
            queue: List<MediaChunk>, iterators: Array<MediaChunkIterator>
        ) {
            val p = piece
            val c = queue.lastOrNull()
            if (c != null && c.isLoadCompleted && p != null && p !== seen && p.end > 0 && p.uri == c.dataSpec.uri) {
                seen = p
                val of = index.indexOfFirst { getFormat(it).id == c.trackFormat.id }        // (i formati qui sono copie)
                at = sums.pieceIn(of, c.chunkIndex, c.durationUs / 1e6, p.size, p.start, p.first, p.end, at, bufferedDurationUs / 1e6)
                Net.setLine(server, sums.line(Net.line(server).toDouble()).toInt())
            } else if (c == null && seen != null) at = sums.best()     // un salto e' comunque una conversione da capo
            // Una che ha dato errore si lascia stare per un po'
            val now = SystemClock.elapsedRealtime()
            if (isTrackExcluded(index[at], now))
                at = ((at downTo 0) + (at until length)).firstOrNull { !isTrackExcluded(index[it], now) } ?: at
        }

        override fun shouldCancelChunkLoad(playbackPositionUs: Long, loadingChunk: Chunk, queue: List<MediaChunk>): Boolean {
            val p = piece ?: return false
            val size = p.size
            if (!playWhenReady || size == 0L || p.end > 0 || p.total == 0L || p.uri != loadingChunk.dataSpec.uri) return false
            val now = SystemClock.elapsedRealtime()
            val passed = now - maxOf(p.first, p.seenAt)
            if (passed < 900) return false
            val i = sums.pieceLate(size - p.seen, passed, p.total - size, at, (loadingChunk.startTimeUs - playbackPositionUs) / 1e6)
            p.seen = size
            p.seenAt = now
            if (i == at) return false
            at = i
            return true
        }
    }
}
