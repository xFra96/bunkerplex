"""Il video verso chi guarda: il file com'e', o convertito al volo."""
import asyncio
import mimetypes
import os
import re
import subprocess
import time
from pathlib import Path

from fastapi import HTTPException, Request
from fastapi.responses import Response, StreamingResponse

import registro
from accounts import CURRENT
from base import app, config, DATA, db, MIME
from video import is_hdr, LANGS, TO_SDR
from catalogo import file_tracks, get_item, get_video, quality, subtitle_files


# ---- Quanto puo' ricevere un amico -------------------------------------------------
# La decide chi condivide (Francesco 09/12): i video viaggiano sulla sua linea di casa.
# Sopra il tetto il video arriva convertito; sotto, il file com'e'. Vale per gli ospiti
# da fuori casa, da qualsiasi app guardino. Sulla stessa rete del server la linea non c'entra:
# l'originale si vede meglio, parte prima e non fa lavorare il PC.
GUEST_QUALITIES = ("720", "1080", "orig")


def guest_quality():
    q = str(config.get("guest_quality") or "1080")
    return q if q in GUEST_QUALITIES else "1080"


def guest_cap_height(u=None):
    """L'altezza massima per chi chiede (0 = nessun tetto)."""
    u = CURRENT.get() if u is None else u
    if u is None or not u.get("guest") or u.get("lan"):
        return 0
    q = guest_quality()
    return 0 if q == "orig" else int(q)


def guest_over_cap(r, cap):
    rank = {"SD": 480, "720p": 720, "1080p": 1080, "4K": 2160}
    return bool(cap) and rank.get(quality(r), 2160) > cap


# ---- Il file com'e' ----------------------------------------------------------------

@app.api_route("/api/stream/{item_id}", methods=["GET", "HEAD"])
def stream(item_id: int, request: Request):
    """File originale, con supporto Range (serve per andare avanti/indietro)."""
    con = db()
    try:
        row = get_item(con, item_id)
        path = row["path"]
    finally:
        con.close()
    if guest_over_cap(row, guest_cap_height()):
        raise HTTPException(403, "Il proprietario manda i video agli altri utenti convertiti: si guarda con la conversione")
    if not os.path.isfile(path):
        raise HTTPException(404, "File non trovato sul disco")
    size = os.path.getsize(path)
    ctype = MIME.get(Path(path).suffix.lower()) or mimetypes.guess_type(path)[0] \
        or "application/octet-stream"
    start, end, status = 0, size - 1, 200
    rng = request.headers.get("range")
    if rng:
        m = re.match(r"bytes=(\d*)-(\d*)", rng)
        if m and (m.group(1) or m.group(2)):
            if m.group(1):
                start = int(m.group(1))
                if m.group(2):
                    end = min(int(m.group(2)), size - 1)
            else:
                start = max(0, size - int(m.group(2)))
            if start > end or start >= size:
                return Response(status_code=416, headers={"Content-Range": f"bytes */{size}"})
            status = 206
    length = end - start + 1
    headers = {"Accept-Ranges": "bytes", "Content-Length": str(length)}
    if status == 206:
        headers["Content-Range"] = f"bytes {start}-{end}/{size}"
    if request.method == "HEAD":
        return Response(status_code=status, headers=headers, media_type=ctype)

    def body():
        remaining = length
        with open(path, "rb") as f:
            f.seek(start)
            while remaining > 0:
                chunk = f.read(min(1024 * 1024, remaining))
                if not chunk:
                    break
                remaining -= len(chunk)
                yield chunk

    return StreamingResponse(body(), status_code=status, headers=headers, media_type=ctype)


# ---- Sottotitoli insieme al video --------------------------------------------------

def srt_to_vtt(text):
    text = text.replace("\r\n", "\n").replace("\r", "\n").lstrip("﻿")
    text = re.sub(r"(\d{2}:\d{2}:\d{2}),(\d{3})", r"\1.\2", text)
    return "WEBVTT\n\n" + text


# Le ore sono facoltative: ffmpeg scrive i WebVTT sotto l'ora come 00:05.297
TS = re.compile(r"(?<![\d:])(?:(\d+):)?(\d{2}):(\d{2})[.,](\d{3})")


def ts_sec(h, m, s, ms):
    return int(h or 0) * 3600 + int(m) * 60 + int(s) + int(ms) / 1000


def shift_vtt(text, offset):
    """Anticipa i sottotitoli di 'offset' secondi (serve quando il video
    convertito riparte da meta' film e il suo orologio ricomincia da zero)."""
    def fmt(sec):
        ms = int(round(sec * 1000))
        return f"{ms // 3600000:02d}:{ms // 60000 % 60:02d}:{ms // 1000 % 60:02d}.{ms % 1000:03d}"

    out = []
    for block in text.split("\n\n"):
        times = TS.findall(block)
        if len(times) < 2:
            out.append(block)
            continue
        a, b = (ts_sec(*t) - offset for t in times[:2])
        if b <= 0:
            continue
        values = iter((fmt(max(0, a)), fmt(b)))
        out.append(TS.sub(lambda _m: next(values, _m.group(0)), block, count=2))
    return "\n\n".join(out)


@app.get("/api/subs/{item_id}/{index}")
def subs(item_id: int, index: int, offset: float = 0, vcopy: int = 0, height: int = 0):
    r = get_video(item_id)
    files = subtitle_files(r["path"], item_id)
    if index < 0 or index >= len(files):
        raise HTTPException(404)
    f = files[index][0]
    raw = f.read_bytes()
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        text = raw.decode("cp1252", errors="replace")
    if f.suffix.lower() == ".srt":
        text = srt_to_vtt(text)
    else:
        text = text.replace("\r\n", "\n")
    offset = real_start(r, offset, vcopy, height)
    if offset > 0:
        text = shift_vtt(text, offset)
    # Quello da internet si puo' cambiare restando allo stesso indirizzo: niente copie vecchie
    return Response(text, media_type="text/vtt; charset=utf-8", headers={"Cache-Control": "no-store"})


# ---- Da dove si riparte dopo un salto ----------------------------------------------
keyframe_cache = {}               # (file, secondo) -> keyframe da cui parte il video copiato


def keyframe_before(path, t):
    """Il keyframe da cui parte davvero il video copiato quando si salta a t: non si puo' partire
    in mezzo, e ffmpeg riparte da quello prima (anche qualche secondo). I sottotitoli vanno
    spostati da li', non da t. Si chiede a ffmpeg stesso, con lo stesso salto della conversione."""
    key = (str(path), round(t, 1))
    if key in keyframe_cache:
        return keyframe_cache[key]
    try:
        out = subprocess.run(
            ["ffmpeg", "-v", "error", "-nostdin", "-fflags", "+genpts", "-ss", f"{t:.2f}", "-noaccurate_seek",
             "-i", str(path), "-map", "0:v:0", "-c", "copy", "-copyts", "-start_at_zero", "-frames:v", "1",
             "-f", "framecrc", "-"], capture_output=True, timeout=20).stdout.decode()
        num, den, pts = map(int, re.search(r"#tb 0: (\d+)/(\d+)\n(?:.*\n)*?0, *-?\d+, *(-?\d+),", out).groups())
        k = pts * num / den
    except (OSError, subprocess.SubprocessError, AttributeError):
        k = t
    if len(keyframe_cache) > 2000:
        keyframe_cache.clear()
    keyframe_cache[key] = k
    return k


def stream_limits(height, vcopy):
    """Qualita' e copia del video come le applica davvero la conversione (tetto ospiti)."""
    height = height if height in HEIGHTS_OK else 0
    cap = guest_cap_height()
    if cap:
        return min(height or cap, cap), 0  # col tetto il video si rifa' sempre
    return height, vcopy


def real_start(r, start, vcopy, height=0):
    """Da dove parte davvero il video convertito chiesto dal secondo 'start' (stessi 'vcopy' e
    'height' chiesti per il video): da li' si contano i sottotitoli e l'orario del player."""
    height, vcopy = stream_limits(height, vcopy)
    plan = uplink_plan(r, height, bool(vcopy)) if height else transcode_plan(r, bool(vcopy))
    if start <= 0 or plan[1]:
        return start                     # video ricodificato: parte dal punto esatto
    return keyframe_before(r["path"], start)


@app.get("/api/keyframe/{item_id}")
def keyframe(item_id: int, start: float, vcopy: int = 0, height: int = 0):
    """Da dove parte davvero /api/transcode (o /api/hls) con gli stessi parametri."""
    return {"start": real_start(get_video(item_id), start, vcopy, height)}


# ---- Tracce audio ------------------------------------------------------------------
CHANNELS = {1: "mono", 2: "stereo", 6: "5.1", 7: "6.1", 8: "7.1"}


def audio_tracks(r):
    """Le tracce audio del file, nell'ordine in cui le conta ffmpeg (0:a:N)."""
    out = []
    for i, t in enumerate(file_tracks(r, "audio")):
        name = LANGS.get(t["lang"]) or (t["lang"].upper() if t["lang"] and t["lang"] != "und" else f"Traccia {i + 1}")
        detail = " ".join(x for x in (t["codec"].upper(), CHANNELS.get(t["channels"], "")) if x)
        out.append(dict(t, index=i, label=name + (f" · {detail}" if detail else "")))
    return out


def first_audio(tracks):
    """La traccia con cui si parte finche' nessuno sceglie: l'italiano, dovunque stia nel file."""
    return next((t["index"] for t in tracks if t["lang"] in ("ita", "it")), 0)


@app.get("/api/tracks/{item_id}")
def tracks(item_id: int):
    """Tracce audio tra cui scegliere nel player (lingua)."""
    r = get_video(item_id)
    return {"audio": audio_tracks(r), "vcodec": r["vcodec"] or "", "acodec": r["acodec"] or "",
            "width": r["width"] or 0, "height": r["height"] or 0, "size": r["size"] or 0}


# ---- Convertire --------------------------------------------------------------------
# Un PC con pochi processori non regge la ricodifica a 1080p: si scende a 720p
# con il profilo piu' leggero che esiste.
CORES = os.cpu_count() or 4
SLOW_PC = CORES <= 4
# Ogni processore in piu' alla codifica trattiene un fotogramma in piu' prima di mandare il primo:
# oltre 6 il video parte dopo senza andare piu' veloce (misurato con 12 processori, 23/12/2026)
X264 = ["-c:v", "libx264", "-threads", str(min(6, CORES)), "-preset"]


def fit_box(height):
    """Rimpicciolisce (mai ingrandisce) dentro un riquadro 16:9 alto 'height', con le
    proporzioni del file. Conta anche la larghezza: guardando solo l'altezza un film 4K in
    2,35:1 (3840x1632) diventava 2540x1080, che una TV Full HD non decodifica."""
    width = int(round(height * 16 / 9 / 2.0)) * 2
    return (f"scale=w=min({width}\\,iw):h=min({height}\\,ih):force_original_aspect_ratio=decrease"
            ":force_divisible_by=2:flags=fast_bilinear")


def needs_sdr(r):
    """Va convertito anche nei colori? (Sui PC lenti si rinuncia: colori spenti ma niente scatti)"""
    return "10" in (r["pix"] or "") and is_hdr(r) and not SLOW_PC


def pc_height(r):
    """Fin dove questo PC converte alla velocita' di visione. I colori HDR raddoppiano il
    lavoro: a 1080p solo sui PC potenti, sugli altri a 720p."""
    return 720 if SLOW_PC or (needs_sdr(r) and CORES < 12) else 1080


def transcode_plan(r, vcopy=False):
    """Come convertire spendendo meno processore possibile.
    La parte pesante e' ricodificare il video: si evita ogni volta che si puo'.
    - Video H.264 fino a 1080p: si copia sempre cosi' com'e', lo leggono tutti. In 4K
      solo con 'vcopy': una TV Full HD non lo decodifica, e la copia non le serviva.
    - 'vcopy': il dispositivo ha detto di saper decodificare il video originale
      (es. H.265 4K HDR) e gli serve solo un altro contenitore o un altro audio:
      si copia, quindi la qualita' resta quella del file, HDR compreso.
    L'audio lo sceglie audio_plan.
    Restituisce (argomenti video, True se il video viene ricodificato)."""
    vcodec, pix = r["vcodec"] or "", r["pix"] or ""
    if vcodec == "h264" and pix in ("yuv420p", "yuvj420p") and quality(r) != "4K":
        vargs, heavy = ["-c:v", "copy"], False
    elif vcopy and vcodec == "hevc":
        vargs, heavy = ["-c:v", "copy", "-tag:v", "hvc1"], False
    elif vcopy and vcodec in ("h264", "av1", "vp9"):
        vargs, heavy = ["-c:v", "copy"], False
    else:
        # Prima si rimpicciolisce (mai oltre 1080p), poi si lavora sul fotogramma piccolo.
        chain = fit_box(pc_height(r)) + (TO_SDR if needs_sdr(r) else "")
        vargs, heavy = X264 + ["ultrafast" if SLOW_PC else "superfast", "-crf", "23" if SLOW_PC else "21",
                               "-vf", chain + ",format=yuv420p", "-g", "96", "-sc_threshold", "0"], True
    return vargs, heavy


# Che audio vuole chi chiede la conversione ('aout'):
#   ""     browser, iPhone e iPad: stereo AAC.
#   "tv"   app TV: l'audio che la TV legge (AAC, AC3, E-AC3, Atmos compreso) si copia
#          cosi' com'e'; DTS, TrueHD e il resto diventano AC3 5.1, il Dolby che ogni
#          TV passa alla soundbar. Prima diventava stereo: niente surround e niente bassi.
#   "ac3"  app TV a cui l'audio originale non e' andato: si converte sempre (AC3 5.1).
#   "aac"  Chromecast, lettore delle TV Samsung e app TV che non legge neanche l'AC3: AAC, fino a 5.1.
AOUTS = ("", "tv", "ac3", "aac")
TV_COPY = {"aac", "ac3", "eac3"}


def stereo_args(track, kbps=192):
    """AAC stereo. Dal 5.1 e dal 7.1 con un mixaggio che tiene i bassi del canale
    LFE e mette in primo piano i dialoghi del centrale: quello di serie di ffmpeg
    butta via il canale dei bassi e abbassa tutto di quasi 8 dB, e con il centrale
    alla pari degli altri canali gli effetti coprivano le voci (14/12/2026). Il
    limitatore evita che i picchi sommati gracchino (non alza ne' abbassa il volume
    normale)."""
    ch, layout = track.get("channels") or 0, track.get("layout") or ""
    mix = ""
    if ch == 6 and layout in ("", "5.1", "5.1(side)"):        # FL FR FC LFE SL SR
        mix = ("pan=stereo|c0=0.6*c0+0.8*c2+0.5*c3+0.5*c4"
               "|c1=0.6*c1+0.8*c2+0.5*c3+0.5*c5")
    elif ch == 8 and layout in ("", "7.1"):                    # FL FR FC LFE BL BR SL SR
        mix = ("pan=stereo|c0=0.6*c0+0.8*c2+0.5*c3+0.35*c4+0.35*c6"
               "|c1=0.6*c1+0.8*c2+0.5*c3+0.35*c5+0.35*c7")
    # aresample=async: riallinea l'audio ai tempi del video (buchi o sfasamenti nel file
    # originale non si accumulano in un desync audio/video).
    sync = "aresample=async=1:first_pts=0"
    args = ["-af", mix + ",alimiter=limit=0.95:level=0," + sync] if mix else ["-af", sync, "-ac", "2"]
    return args + ["-c:a", "aac", "-b:a", f"{kbps}k"]


def audio_plan(track, aout=""):
    """Argomenti ffmpeg per la traccia audio scelta (vedi AOUTS)."""
    codec, ch = track.get("codec") or "", track.get("channels") or 0
    if aout == "tv" and codec in TV_COPY:
        return ["-c:a", "copy"]
    if aout in ("tv", "ac3") and ch > 2:
        return ["-c:a", "ac3", "-b:a", "640k"] + (["-ac", "6"] if ch > 6 else [])
    sync = ["-af", "aresample=async=1:first_pts=0"]      # riallinea l'audio al video
    if aout == "aac" and ch > 2:
        # Sempre -ac 6: AC3, E-AC3 e DTS si aprono come «5.1(side)», che in AAC ffmpeg scrive senza dire quanti
        # canali sono (0), e molti lettori non lo leggono. Cosi' e' il 5.1 di tutti, con gli stessi sei canali
        return sync + ["-c:a", "aac", "-b:a", "384k", "-ac", "6"]
    # Per il browser l'audio esce sempre stereo, anche dall'AAC 5.1: il 5.1 mandato al
    # browser andava fuori sincrono (es. Dr House in inglese) e un PC o un telefono
    # lo riducono comunque a due canali.
    # Per il browser l'audio si ricodifica sempre (anche l'AAC): copiarlo lasciava
    # l'offset di partenza del file e l'audio slittava rispetto al video. Ricodificando,
    # aresample lo riallinea; costa pochissimo processore.
    return stereo_args(track)


HEIGHTS_OK = (480, 720, 1080, 2160)     # qualita' chiedibili dal player


def uplink_plan(r, height, vcopy=False):
    """Conversione per un amico che guarda da fuori casa: il collo di bottiglia
    e' la velocita' di caricamento di questa linea, quindi il video viene
    rimpicciolito a 'height' (720 o 1080) con un tetto ai dati al secondo.
    Se il file e' gia' H.264 leggero e non piu' grande, si copia senza lavoro."""
    cap = {480: 2500, 720: 6000, 1080: 16000, 2160: 40000}.get(height, 16000)          # kbit/s
    vcodec, pix = r["vcodec"] or "", r["pix"] or ""
    kbps = (r["size"] or 0) * 8 / 1000 / r["duration"] if r["duration"] else 0
    # Copia senza ricodificare se il video e' gia' leggero abbastanza per la qualita' chiesta
    # (H.265 e simili solo se il dispositivo ha detto di saperli decodificare).
    ok_codec = (vcodec == "h264" and pix in ("yuv420p", "yuvj420p")) or (vcopy and vcodec in ("hevc", "h264", "av1", "vp9"))
    if ok_codec and 0 < (r["height"] or 0) <= height + 8 and 0 < kbps <= cap * 1.25:
        vargs, heavy = ["-c:v", "copy"] + (["-tag:v", "hvc1"] if vcodec == "hevc" else []), False
    else:
        chain = fit_box(height) + (TO_SDR if needs_sdr(r) else "")
        vargs, heavy = X264 + ["ultrafast" if SLOW_PC else "superfast", "-crf", "23", "-maxrate", f"{cap}k",
                               "-bufsize", f"{cap * 2}k", "-vf", chain + ",format=yuv420p",
                               "-g", "96", "-sc_threshold", "0"], True
    return vargs, heavy


@app.get("/api/transcode/{item_id}")
def transcode(item_id: int, request: Request, start: float = 0, vcopy: int = 0, audio: int = 0, aout: str = "",
              height: int = 0):
    """Conversione al volo in MP4 per i dispositivi che non leggono il file
    originale. Non si puo' saltare dentro il flusso: per spostarsi il player
    richiede di nuovo l'indirizzo con un altro 'start'.
    'vcopy=1': il dispositivo sa decodificare il video, va cambiato solo il resto.
    'aout': che audio vuole il dispositivo (vedi AOUTS).
    'height' HEIGHTS_OK: qualita' adattiva scelta dal player in base alla banda
    misurata: video rimpicciolito con tetto ai dati al secondo (0 = qualita' piena)."""
    # Caduto il collegamento, Chrome richiede il video «dal byte N» e, se torna l'inizio, lo butta finche' non
    # arriva li': fermo per minuti (28/12/2026). Con un no il player lo riapre subito dal punto in cui era.
    # (Non 416: Chrome lo prende per la fine del film)
    if re.match(r"bytes=0*[1-9]", request.headers.get("range", "")):
        raise HTTPException(409, "Una conversione non si riprende a metà")
    height, vcopy = stream_limits(height, vcopy)
    return run_transcode(item_id, start, vcopy, audio, height, aout)


SLOW_START = 8                  # secondi: oltre, chi guarda pensa che non funzioni


def video_problem(ev, r, who=None, **fields):
    """Una riga nel registro dei problemi di riproduzione (vedi registro.py)."""
    who = who or CURRENT.get() or {}
    registro.add(DATA, ev, id=r["id"], title=os.path.basename(r["path"]), user=who.get("name"),
                 guest=bool(who.get("guest")) or None,
                 video=f"{r['vcodec']} {r['pix']} {r['width']}x{r['height']}", cores=CORES, **fields)


def item_problem(ev, item_id, who=None, **fields):
    con = db(raw=True)
    try:
        r = con.execute("SELECT * FROM items WHERE id=?", (item_id,)).fetchone()
    finally:
        con.close()
    if r:
        video_problem(ev, r, who, **fields)


def run_transcode(item_id, start=0.0, vcopy=0, audio=0, height=0, aout=""):
    r, aout = get_video(item_id), aout if aout in AOUTS else ""
    path = r["path"]
    if not os.path.isfile(path):
        raise HTTPException(404, "File non trovato sul disco")
    vargs, heavy = uplink_plan(r, height, bool(vcopy)) if height else transcode_plan(r, bool(vcopy))
    audio = max(0, audio)
    # Formato e canali della lingua scelta (ogni traccia puo' essere diversa)
    found = audio_tracks(r)
    track = found[audio] if audio < len(found) else {"codec": "" if audio else (r["acodec"] or "")}
    # Per un amico fuori casa (height) conta la linea: stereo leggero
    aargs = stereo_args(track, 128) if height else audio_plan(track, aout)
    movflags = "frag_keyframe+empty_moov+default_base_moof"
    out_codec = aargs[aargs.index("-c:a") + 1]
    if (track.get("codec") if out_codec == "copy" else out_codec) in ("ac3", "eac3"):
        movflags += "+delay_moov"       # l'MP4 non sa scrivere l'intestazione AC3 prima del primo pezzo
    # nice: la conversione lascia sempre la precedenza al resto del PC.
    cmd = ["nice", "-n", "10", "ffmpeg", "-v", "error", "-nostdin"]
    if not heavy and start > 0:
        # Video copiato: non puo' partire da 'start' ma dal keyframe prima (anche 5-10 s
        # prima con gli HEVC). Con il salto preciso l'audio partiva invece da 'start' e
        # nel flusso restava un buco iniziale: il browser lo ignorava e suonava l'audio
        # in anticipo di quei secondi. Cosi' audio e video partono insieme dal keyframe
        # e l'audio non va piu' riallineato a zero (first_pts lo taglierebbe).
        cmd += ["-noaccurate_seek"]
        aargs = [a.replace("aresample=async=1:first_pts=0", "aresample=async=1") for a in aargs]
    if heavy:
        # Non corre piu' del necessario: converte i primi 30 secondi subito (partenza
        # rapida), poi tiene un passo poco sopra la velocita' di visione invece di
        # occupare tutti i processori per riempire in anticipo la memoria del player.
        cmd += ["-readrate", "1.5", "-readrate_initial_burst", "30"]
    # Con video copiato '-ss' parte dal keyframe precedente: i suoi tempi negativi in
    # un MP4 frammentato venivano tagliati e il video slittava rispetto all'audio.
    # make_zero sposta audio e video insieme, mantenendoli allineati.
    cmd += (["-fflags", "+genpts", "-ss", f"{max(0.0, start):.2f}", "-i", path,
             "-avoid_negative_ts", "make_zero",
             "-map", "0:v:0", "-map", f"0:a:{audio}?", "-sn", "-dn", "-map_chapters", "-1"] + vargs + aargs +
            # Un pezzo dell'MP4 al secondo, anche a meta' di un GOP: con il video copiato
            # (HEVC 4K, GOP da 6-8 s) il primo pezzo era di decine di MB e da fuori casa
            # il player restava fermo finche' non arrivava tutto.
            ["-movflags", movflags, "-frag_duration", "1000000", "-f", "mp4", "pipe:1"])
    video_problem("conversione avviata", r, info=True, start=round(start), heavy=heavy, height=height,
                  vcopy=vcopy, aout=aout)
    errors = registro.stderr_file()
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=errors)
    t0, who = time.monotonic(), CURRENT.get()

    async def body():
        # Generatore asincrono: quando il dispositivo chiude il video o salta in un
        # altro punto, il 'finally' parte subito e ferma ffmpeg. (Con quello normale
        # il processo restava appeso sul PC a ogni salto.)
        loop = asyncio.get_running_loop()
        sent, first, ended = 0, 0.0, False
        try:
            while True:
                chunk = await loop.run_in_executor(None, proc.stdout.read1, 256 * 1024)
                if not chunk:
                    ended = True
                    break
                first = first or time.monotonic() - t0
                sent += len(chunk)
                yield chunk
        finally:
            if not ended:                # il dispositivo ha chiuso: ffmpeg si ferma, non e' un errore
                proc.kill()
            code = proc.wait()
            if ended and code:
                video_problem("conversione fallita", r, who, code=code, sent=sent, start=round(start),
                              heavy=heavy, height=height, vcopy=vcopy, ffmpeg=registro.stderr_tail(errors))
            elif first > SLOW_START or (not sent and time.monotonic() - t0 > SLOW_START):
                video_problem("conversione lenta a partire", r, who, seconds=round(first or time.monotonic() - t0),
                              start=round(start), heavy=heavy, height=height, vcopy=vcopy)
            errors.close()

    return StreamingResponse(body(), media_type="video/mp4",
                             headers={"Cache-Control": "no-store"})


# ---- Misura della linea ------------------------------------------------------------
_BW_BLOB = os.urandom(4 * 1024 * 1024)  # casuale: la compressione gzip non lo accorcia


@app.get("/api/bwtest")
def bwtest(kb: int = 512):
    """Dati a vuoto per misurare la banda tra il dispositivo e il PC (qualita' adattiva)."""
    kb = max(16, min(kb, 4096))           # 4 MB: per decidere se l'originale regge online
    return Response(_BW_BLOB[:kb * 1024], media_type="application/octet-stream",
                    headers={"Cache-Control": "no-store"})
