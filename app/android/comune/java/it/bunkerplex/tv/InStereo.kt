package it.bunkerplex.tv

import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.audio.AudioProcessor.AudioFormat
import androidx.media3.common.audio.AudioProcessor.UnhandledAudioFormatException
import androidx.media3.common.audio.BaseAudioProcessor
import androidx.media3.common.util.UnstableApi
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.abs
import kotlin.math.exp
import kotlin.math.pow

/**
 * L'audio 5.1/7.1 diventa stereo dentro l'app, quando a suonare sono le casse della TV.
 *
 * Lasciato fare ad Android (fino alla 12) esce a meta' volume e con gli altri canali piu' forti di
 * quello centrale: le voci, che stanno li', ci affogano. Qui il mix e' lo stesso della conversione
 * in stereo del server, con le voci davanti, e un limitatore evita che i picchi sommati gracchino.
 *
 * «Voci chiare» va oltre: il centrale pesa quasi il doppio degli altri canali e un compressore
 * avvicina le parti forti a quelle piano, poi alza tutto (come «Night mode» o «Dialoghi chiari»
 * delle soundbar).
 *
 * Lavora solo sull'audio a 16 bit con 6 o 8 canali (ordine Android: FL FR FC LFE BL BR
 * [SL SR]); lo stereo passa com'e'.
 */
@OptIn(UnstableApi::class)
class InStereo(private val voci: Boolean) : BaseAudioProcessor() {

    // Quanto pesa ogni canale. Senza «Voci chiare» come stereo_args nel server: lo controlla una prova
    private val front = if (voci) 0.45f else 0.6f
    private val centre = if (voci) 0.85f else 0.8f
    private val bass = if (voci) 0.25f else 0.5f
    private var surround = 0f
    private var channels = 0
    private var attack = 0f        // coefficienti per frame del gain che scende/sale
    private var release = 0f
    private var gain = 1f

    override fun onConfigure(inputAudioFormat: AudioFormat): AudioFormat {
        if (inputAudioFormat.encoding != C.ENCODING_PCM_16BIT) throw UnhandledAudioFormatException(inputAudioFormat)
        val ch = inputAudioFormat.channelCount
        if (ch != 6 && ch != 8) return AudioFormat.NOT_SET          // non serve: resta spento
        channels = ch
        surround = if (voci) 0.30f else if (ch == 6) 0.5f else 0.35f
        val sr = inputAudioFormat.sampleRate.toFloat()
        attack = 1f - exp(-1f / (0.005f * sr))      // 5 ms: scende subito sui colpi forti
        release = 1f - exp(-1f / (0.300f * sr))     // 300 ms: risale dolce, niente "pompaggio"
        return AudioFormat(inputAudioFormat.sampleRate, 2, C.ENCODING_PCM_16BIT)
    }

    override fun queueInput(inputBuffer: ByteBuffer) {
        val inBuf = inputBuffer.order(ByteOrder.nativeOrder())
        val frames = inBuf.remaining() / (2 * channels)
        if (frames == 0) return
        val out = replaceOutputBuffer(frames * 4)
        val n = channels
        for (f in 0 until frames) {
            val p = inBuf.position()
            val fl = inBuf.getShort(p) / 32768f
            val fr = inBuf.getShort(p + 2) / 32768f
            val fc = inBuf.getShort(p + 4) / 32768f
            val lfe = inBuf.getShort(p + 6) / 32768f
            val bl = inBuf.getShort(p + 8) / 32768f
            val br = inBuf.getShort(p + 10) / 32768f
            var sl = 0f
            var sr = 0f
            if (n == 8) {
                sl = inBuf.getShort(p + 12) / 32768f
                sr = inBuf.getShort(p + 14) / 32768f
            }
            inBuf.position(p + 2 * n)
            var l = front * fl + centre * fc + surround * (bl + sl) + bass * lfe
            var r = front * fr + centre * fc + surround * (br + sr) + bass * lfe
            val level = maxOf(abs(l), abs(r))
            var target = if (voci) MAKEUP else 1f
            // Compressore: sopra la soglia il livello cresce solo di 1/RATIO
            if (voci && level > THRESHOLD) target *= (THRESHOLD / level).pow(1f - 1f / RATIO)
            if (level * target > CEILING) target = CEILING / level        // limitatore
            gain += (target - gain) * (if (target < gain) attack else release)
            l = soft(l * gain)
            r = soft(r * gain)
            out.putShort((l * 32767f).toInt().toShort())
            out.putShort((r * 32767f).toInt().toShort())
        }
        out.flip()
    }

    override fun onFlush() {
        gain = 1f
    }

    override fun onReset() {
        channels = 0
        gain = 1f
    }

    /** Taglio morbido degli ultimi picchi sfuggiti al limitatore (sotto 0,9 non tocca). */
    private fun soft(x: Float): Float {
        val a = abs(x)
        if (a <= 0.9f) return x
        val y = 0.9f + 0.1f * (1f - exp(-(a - 0.9f) / 0.1f))
        return if (x < 0) -y else y
    }

    companion object {
        const val THRESHOLD = 0.08f     // circa -22 dBFS
        const val RATIO = 3f
        const val MAKEUP = 2.2f         // +7 dB sulle parti piano (i dialoghi)
        const val CEILING = 0.95f
    }
}
