package it.bunkerplex.tv

import androidx.annotation.OptIn
import androidx.media3.common.Format
import androidx.media3.common.MimeTypes
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.audio.AudioSink
import androidx.media3.exoplayer.audio.ForwardingAudioSink

/**
 * L'audio Dolby o DTS alla TV va cosi' com'e', se lo sa leggere: il 5.1 deve arrivare intero
 * alla soundbar. Con due canali non c'e' niente da far arrivare intero, e su qualche TV l'uscita
 * audio si inceppa a meta' video (TCL, AC3 2.0, 23/12/2026): lo stereo le arriva gia' decodificato.
 */
@OptIn(UnstableApi::class)
class StereoDecodificato(sink: AudioSink) : ForwardingAudioSink(sink) {

    private fun toDecode(format: Format) =
        format.sampleMimeType != MimeTypes.AUDIO_RAW && format.channelCount in 1..2

    override fun supportsFormat(format: Format): Boolean = !toDecode(format) && super.supportsFormat(format)

    override fun getFormatSupport(format: Format): Int =
        if (toDecode(format)) AudioSink.SINK_FORMAT_UNSUPPORTED else super.getFormatSupport(format)
}
