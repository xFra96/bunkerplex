package it.bunkerplex.tv

import androidx.media3.common.MediaItem
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.MediaSource
import androidx.media3.exoplayer.source.preload.PreloadException
import androidx.media3.exoplayer.source.preload.PreloadMediaSource
import androidx.media3.exoplayer.upstream.Allocator
import androidx.media3.exoplayer.upstream.BandwidthMeter
import org.json.JSONObject

/**
 * La puntata dopo, aperta mentre questa finisce: quando ci si passa il lettore ne ha gia' i primi 2 secondi.
 * d: quello che ne dice il server. abr, audio, name: come la si legge (abrMode, serverAudio e abrName di PlayerActivity).
 */
class Prossima(val d: JSONObject, val abr: Boolean, val audio: Int, val name: String) : PreloadMediaSource.PreloadControl {
    private lateinit var source: PreloadMediaSource
    @Volatile private var failed = false

    /** Vale per questo lettore solo: scelta delle tracce, memoria e thread sono i suoi. */
    fun open(player: ExoPlayer, sources: MediaSource.Factory, memory: Allocator, meter: BandwidthMeter, item: MediaItem) = apply {
        source = PreloadMediaSource.Factory(sources, this, player.trackSelector!!, meter,
            Array(player.rendererCount) { player.getRenderer(it).capabilities }, memory, player.playbackLooper).createMediaSource(item)
        source.preload(0)
    }

    /** Da dare al lettore, dall'inizio (null: non si e' aperta). */
    fun take(): MediaSource? = source.takeIf { !failed }

    /** Non serve piu', o il lettore l'ha gia' guardata: senza, resterebbe aperta. Il lettore non deve essere gia' chiuso. */
    fun drop() = source.releasePreloadMediaSource()

    override fun onSourcePrepared(source: PreloadMediaSource) = true
    override fun onTracksSelected(source: PreloadMediaSource) = true
    override fun onContinueLoadingRequested(source: PreloadMediaSource, bufferedDurationUs: Long) = bufferedDurationUs < 2_000_000
    override fun onUsedByPlayer(source: PreloadMediaSource) {}
    override fun onPreloadError(error: PreloadException, source: PreloadMediaSource) { failed = true }
}
