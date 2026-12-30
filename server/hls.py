"""Il video a pezzi: per iPhone e iPad, e a qualita' adattiva per chi guarda da fuori casa."""
import asyncio
import collections
import functools
import itertools
import math
import os
import re
import shutil
import signal
import subprocess
import tempfile
import threading
import time
from pathlib import Path

from fastapi import HTTPException
from fastapi.responses import FileResponse, Response

import registro
from accounts import CURRENT
from base import app, db, in_thread
from video import TO_SDR
from catalogo import file_info, get_video, next_episode
from streaming import (
    audio_tracks, first_audio, guest_cap_height, item_problem, needs_sdr, pc_height, run_transcode, SLOW_PC, SLOW_START,
    stereo_args, stream_limits, video_problem, X264)


# ---- iPhone e iPad: la conversione arriva in HLS -----------------------------------
# Safari su iPhone non riproduce un MP4 di cui non conosce la lunghezza (vuole
# poterlo chiedere a pezzi, con Range), quindi il flusso di /api/transcode non
# gli va. Per lui lo stesso flusso viene tagliato in pezzi da 4-10 secondi
# (HLS, il formato di Apple): un secondo ffmpeg copia senza ricodificare,
# quindi il lavoro per il PC e' lo stesso. Per spostarsi il player chiede una
# nuova sessione con un altro 'start', come per l'MP4.
# Indirizzi: /api/hls/<id>/<player>-<n>/index.m3u8?start=... e i pezzi accanto.
# <player> e' casuale per ogni finestra del player: una sessione nuova dello
# stesso player chiude la precedente (niente conversioni dimenticate accese).
HLS_DIR = Path(os.environ.get("HLS_DIR", "/tmp/bunkerplex-hls"))
HLS_TOK = re.compile(r"^([A-Za-z0-9]{8,32})-\d{1,6}$")
HLS_FILE = re.compile(r"^(index\.m3u8|init\.mp4|s(\d{5})\.m4s)$")
HLS_MAX = 4                      # sessioni insieme sul PC (la piu' vecchia lascia il posto)
HLS_BEHIND = 90                  # pezzi gia' visti da tenere (dietro all'ultimo chiesto)
HLS_AHEAD = 15                   # pezzi pronti oltre l'ultimo chiesto: poi la conversione aspetta
HLS_DISK = 3 * 1024 ** 3         # oltre questo per conversione si cancellano i pezzi vecchi
HLS_IDLE = 3600                  # secondi senza richieste: si chiude, e i suoi pezzi si cancellano. Un'ora: e' la pausa
                                 # dopo la quale il player riapre tutto da se' (asleep, in player/flusso.js)
hls_sessions = {}                # (id, tok) -> sessione
hls_janitor = None


def pieces_dir(item_id):
    """Una cartella nuova per i pezzi di una conversione."""
    HLS_DIR.mkdir(parents=True, exist_ok=True)
    return Path(tempfile.mkdtemp(prefix=f"{item_id}-", dir=HLS_DIR))


def wipe(folder):
    """Cancella i pezzi di una conversione (anche qualche GB) senza far aspettare nessuno."""
    threading.Thread(target=shutil.rmtree, args=(folder, True), daemon=True).start()


def hls_stop(key):
    s = hls_sessions.pop(key, None)
    if not s:
        return
    if s["task"]:
        s["task"].cancel()
    try:
        s["proc"].kill()
    except (ProcessLookupError, AttributeError):
        pass
    wipe(s["dir"])


def prune(folder, last):
    """Una conversione che occupa troppo disco: via i pezzi visti da un po' (chi guarda e' al
    pezzo `last`). Torna il primo pezzo tenuto, 0 se non si e' tolto niente."""
    keep = last - HLS_BEHIND
    try:
        files = list(folder.glob("s*.*"))
        if keep <= 0 or sum(f.stat().st_size for f in files) < HLS_DISK:
            return 0
        for f in files:
            if f.stem[1:].isdigit() and int(f.stem[1:]) < keep:
                f.unlink(missing_ok=True)
    except OSError:
        pass                      # (la conversione si e' chiusa intanto)
    return max(0, keep)


async def hls_clean_loop():
    while True:
        await asyncio.sleep(20)
        now = time.monotonic()
        for key, s in list(hls_sessions.items()):
            if now - s["seen"] > HLS_IDLE:
                hls_stop(key)
            else:
                await asyncio.to_thread(prune, s["dir"], s["last"])


async def hls_start(item_id, tok, start, vcopy, audio, height, aout):
    global hls_janitor
    if hls_janitor is None:
        hls_janitor = asyncio.get_running_loop().create_task(hls_clean_loop())
    player = HLS_TOK.match(tok).group(1)
    for key, s in list(hls_sessions.items()):
        if s["player"] == player:
            hls_stop(key)
    while len(hls_sessions) >= HLS_MAX:
        hls_stop(min(hls_sessions, key=lambda k: hls_sessions[k]["seen"]))
    src = await asyncio.to_thread(run_transcode, item_id, start, vcopy, audio, height, aout)
    d = pieces_dir(item_id)
    cmd = ["ffmpeg", "-v", "error", "-nostdin", "-i", "pipe:0", "-map", "0", "-c", "copy",
           "-f", "hls", "-hls_time", "4", "-hls_list_size", "0", "-hls_playlist_type", "event",
           "-hls_segment_type", "fmp4", "-hls_fmp4_init_filename", "init.mp4",
           "-hls_segment_filename", str(d / "s%05d.m4s"),
           "-hls_flags", "independent_segments+temp_file", str(d / "index.m3u8")]
    errors = registro.stderr_file()
    proc = await asyncio.create_subprocess_exec(*cmd, stdin=subprocess.PIPE,
                                                stdout=subprocess.DEVNULL, stderr=errors)
    s = {"proc": proc, "errors": errors, "dir": d, "player": player, "seen": time.monotonic(), "last": 0, "task": None}

    async def pump():
        it = src.body_iterator
        try:
            async for chunk in it:
                # Il passo lo da' chi guarda: se e' in pausa o ha chiuso l'app non si va avanti, e il disco
                # non si riempie con tutto il film. (Non -readrate: ffmpeg 8.0 ne ignora la partenza veloce.)
                while (d / f"s{s['last'] + HLS_AHEAD:05d}.m4s").exists():
                    await asyncio.sleep(0.5)
                proc.stdin.write(chunk)
                await proc.stdin.drain()
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            try:
                proc.stdin.close()
            except Exception:
                pass
            await it.aclose()             # ferma la conversione

    s["task"] = asyncio.get_running_loop().create_task(pump())
    hls_sessions[(item_id, tok)] = s
    return s


@app.get("/api/hls/{item_id}/{tok}/{name}")
async def hls(item_id: int, tok: str, name: str, start: float = 0, vcopy: int = 0, audio: int = 0,
              height: int = 0, aout: str = ""):
    height, vcopy = stream_limits(height, vcopy)
    m = HLS_FILE.match(name)
    if not HLS_TOK.match(tok) or not m:
        raise HTTPException(404)
    key = (item_id, tok)
    s = hls_sessions.get(key)
    if s is None:
        if name != "index.m3u8":
            raise HTTPException(404, "Sessione finita")
        # Aprirne una vuole chi e' entrato; poi basta l'indirizzo, che e' casuale
        # (il player di Safari non sempre manda il cookie a ogni pezzo).
        if CURRENT.get() is None:
            raise HTTPException(401, "Scegli chi guarda per continuare")
        s = await hls_start(item_id, tok, start, vcopy, audio, height, aout)
    s["seen"] = time.monotonic()
    path = s["dir"] / name
    if name == "index.m3u8":
        # La prima volta si aspettano due pezzi (la conversione parte da zero): la lista il lettore la
        # richiede solo dopo la durata di un pezzo, e con uno solo arriverebbe in fondo senza avere il
        # secondo. Col video copiato e' un attimo; se il PC e' lento dopo un po' si va con quello che c'e'
        late = 0
        for _ in range(600):
            try:
                text = path.read_text()
            except OSError:
                text = ""
            pieces = text.count("#EXTINF")
            late += pieces > 0
            if pieces >= 2 or late > 15 or "#EXT-X-ENDLIST" in text:
                # Finche' la conversione va avanti la lista e' «in diretta»: senza
                # questa riga Safari partirebbe dagli ultimi pezzi invece che dall'inizio.
                if "#EXT-X-START" not in text:
                    text = text.replace("#EXTM3U\n", "#EXTM3U\n#EXT-X-START:TIME-OFFSET=0,PRECISE=YES\n", 1)
                return Response(text, media_type="application/vnd.apple.mpegurl",
                                headers={"Cache-Control": "no-store"})
            if s["proc"].returncode is not None or hls_sessions.get(key) is not s:
                break
            await asyncio.sleep(0.1)
        if hls_sessions.get(key) is s:    # altrimenti l'ha chiusa il player, passando ad altro
            await asyncio.to_thread(item_problem, "HLS: il primo pezzo non arriva", item_id,
                                    code=s["proc"].returncode, height=height, vcopy=vcopy,
                                    ffmpeg=registro.stderr_tail(s["errors"]))
        hls_stop(key)
        raise HTTPException(502, "Conversione non riuscita")
    if m.group(2):
        s["last"] = max(s["last"], int(m.group(2)))
    if not path.is_file():
        raise HTTPException(404)
    return FileResponse(path, media_type="video/mp4", headers={"Cache-Control": "no-store"})


# ---- Qualita' adattiva per chi guarda da fuori casa --------------------------------
# Fuori casa il collo di bottiglia e' la linea: il player nativo (ExoPlayer nell'app
# Android, il lettore di Safari, ...) riceve un elenco HLS con piu' qualita' e sceglie
# da solo, pezzo per pezzo, quella che la connessione regge: niente attese, e cambia
# senza fermare il video. Il PC converte solo la qualita' chiesta in quel momento,
# a pezzi di ABR_SEG secondi allineati su una griglia fissa: un salto o un cambio di
# qualita' riparte da quel pezzo. Tempi del file originali (-copyts): le qualita' si
# danno il cambio senza scalini, e i sottotitoli non hanno bisogno di spostamenti.
# Pezzi MPEG-TS e non fMP4: l'MP4 riporta ogni ripartenza a zero, il TS tiene i tempi veri.
ABR_SEG = 2                      # secondi: il primo pezzo e' l'attesa di chi preme Play
# Altezza -> kbit/s massimi del video. Un film di solito pesa molto meno (a 1080p 1.900, a 720p 900, a 480p 500:
# 79 titoli, 25/12/2026): il tetto taglia solo le scene piu' piene. A pari peso si vede quasi sempre meglio la
# misura piu' alta: per questo ognuna comincia gia' da pochi kbit/s.
ABR_RUNGS = {1080: (8000, 4500, 2800), 720: (4000, 1500), 480: (1500, 800), 360: (500,)}
ABR_AHEAD = 60                   # pezzi pronti oltre l'ultimo chiesto: poi la conversione si mette in pausa
QUIET = 20                       # secondi senza richieste (in pausa, o se n'e' andato): allora bastano ABR_WAIT pezzi
ABR_WAIT = 6                     # pezzi: piu' avanti di cosi' non si aspetta la conversione, si riparte da li'
ABR_IDLE = 300                   # secondi senza richieste: conversione ferma e pezzi cancellati
ABR_NEXT = 30                    # secondi dalla fine: si prepara la puntata dopo (o prima, se ci sono i titoli di coda)
ABR_READY = 3                    # conversioni preparate che nessuno guarda ancora: di piu' non se ne tengono
ABR_TOKEN = 6 * 3600             # ...ma al Play dopo una lunga pausa riparte da li': il gettone vale ancora
ABR_VARIANT = re.compile(r"^a(\d{1,2})-v(\d{3,4})-(\d{3,4})$")      # audio, altezza, kbit/s
ABR_FILE = re.compile(r"^(index\.m3u8|s(\d{5})\.ts)$")
abr_tokens = {}                  # gettone del player -> {item, row, user, seen}
abr_left = collections.deque(maxlen=100)      # i player appena usciti: una loro richiesta puo' arrivare dopo
# Conversioni in corso. Chi guarda lo stesso titolo con la stessa qualita' piu' o meno nello stesso
# punto usa la stessa: due che guardano insieme un 4K costano al PC quanto uno solo.
abr_runs = []                    # {key: (item, audio, altezza, kbit/s), who: {player: (ultimo pezzo, quando)}, begun: si guarda, proc, dir, start, ...}
abr_lock = asyncio.Lock()        # due pezzi chiesti insieme non fanno partire due conversioni
abr_janitor = None


def abr_ok(r):
    return bool(r and r["vcodec"] and (r["duration"] or 0) > 0)


def abr_class(r):
    """L'altezza «da 16:9» del file: un film 1920x800 (2,40:1) e' un 1080p."""
    w, h = r["width"] or 0, r["height"] or 0
    return max(h, w * 9 // 16) or 1080


def abr_rungs(r, cap=0):
    """I gradini (altezza, kbit/s), dal piu' pesante. Fino alla qualita' del file, che li ha tutti; delle misure
    sotto basta il piu' leggero: con piu' linea si sale di misura. 480p e 360p ci sono sempre, per il telefono
    con poco campo."""
    top = max(480, min(abr_class(r) + 8, pc_height(r), cap or 9999))
    first, *below = (h for h in ABR_RUNGS if h <= top)
    return [(first, kb) for kb in ABR_RUNGS[first]] + [(h, ABR_RUNGS[h][-1]) for h in below]


def abr_audio(kb):
    """kbit/s dell'audio: con poco campo peserebbe quanto un quarto del video."""
    return 96 if kb < 1000 else 160


def abr_size(r, h):
    """Dentro un riquadro 16:9 alto h, con le proporzioni del file."""
    w0, h0 = r["width"] or 16, r["height"] or 9
    bw = int(round(h * 16 / 9 / 2.0)) * 2
    f = min(bw / w0, h / h0)
    return int(round(w0 * f / 2.0)) * 2, int(round(h0 * f / 2.0)) * 2


def abr_first(rungs, bw):
    """Da che qualita' si parte: la piu' alta che ci sta nella linea misurata dall'app (kbit/s),
    o una di mezzo se non si sa. Ogni cambio e' una conversione nuova: meglio azzeccarla."""
    if not bw:
        return rungs[(len(rungs) - 1) // 2]
    return next((x for x in rungs if x[1] * 1.3 <= bw), rungs[-1])


def abr_master(r, audio, cap=0, bw=0, at=0, first=None):
    rungs = abr_rungs(r, cap)
    first = first or abr_first(rungs, bw)     # in cima: da li' partono i lettori
    lines = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-INDEPENDENT-SEGMENTS"]
    if at > 0:                       # si riprende da meta': senza, il lettore chiedeva prima l'inizio
        lines.append(f"#EXT-X-START:TIME-OFFSET={at:.1f},PRECISE=YES")
    for h, kb in [first] + [x for x in rungs if x != first]:
        w, hh = abr_size(r, h)
        peak = (kb + abr_audio(kb) + 32) * 1000
        lines += [f'#EXT-X-STREAM-INF:BANDWIDTH={peak},AVERAGE-BANDWIDTH={peak * 6 // 10},'
                  # (senza NONE Android e Safari mettono fra i sottotitoli una traccia che non c'e')
                  f'RESOLUTION={w}x{hh},CODECS="avc1.640028,mp4a.40.2",CLOSED-CAPTIONS=NONE', f"a{audio}-v{h}-{kb}/index.m3u8"]
    return "\n".join(lines) + "\n"


def abr_playlist(r):
    dur = float(r["duration"])
    # Solo i pezzi dove comincia un'immagine: l'ultima dura al piu' 42 millesimi, cioe' 0.021 di un pezzo
    n = max(1, math.ceil(dur / ABR_SEG - 0.021))
    lines = ["#EXTM3U", "#EXT-X-VERSION:3", f"#EXT-X-TARGETDURATION:{ABR_SEG + 1}", "#EXT-X-MEDIA-SEQUENCE:0",
             "#EXT-X-PLAYLIST-TYPE:VOD", "#EXT-X-INDEPENDENT-SEGMENTS"]
    for k in range(n):
        lines += [f"#EXTINF:{min(ABR_SEG, dur - k * ABR_SEG):.3f},", f"s{k:05d}.ts"]
    return "\n".join(lines + ["#EXT-X-ENDLIST"]) + "\n"


def abr_cmd(r, d, k, h, kb, audio):
    t0 = k * ABR_SEG
    w, hh = abr_size(r, h)
    chain = f"scale={w}:{hh}:flags=bicubic" + (TO_SDR if needs_sdr(r) else "")
    found = audio_tracks(r)
    track = found[audio] if audio < len(found) else {"codec": r["acodec"] or ""}
    # L'audio copre tutto il tempo delle immagini, senno' il lettore si ferma dove manca (30/12/2026). Se comincia dopo, il suo
    # primo istante va all'inizio, e aresample mette silenzio in quel buco come in ogni altro; se finisce prima lo allunga apad
    fill = (f"asetpts=if(eq(N\\,0)*between(T\\,{t0}.1\\,{t0 + 30})\\,{t0}/TB\\,PTS),aresample=async=1,apad,"
            f"asetpts=if(isnan(PTS)\\,N+{t0}/TB\\,PTS),atrim=end={r['duration']:.3f}")
    aargs = [a.replace("aresample=async=1:first_pts=0", fill) for a in stereo_args(track, abr_audio(kb))]
    return (["nice", "-n", "10", "ffmpeg", "-v", "error", "-nostdin", "-ss", f"{t0:.3f}", "-i", r["path"],
             "-copyts", "-start_at_zero", "-avoid_negative_ts", "disabled", "-map", "0:v:0", "-map", f"0:a:{audio}?", "-sn", "-dn", "-map_chapters", "-1",
             *X264, "ultrafast" if SLOW_PC else "veryfast", "-profile:v", "high", "-level:v", "4.0",
             "-crf", "23", "-maxrate", f"{kb}k", "-bufsize", f"{kb * 2}k", "-vf", chain + ",format=yuv420p",
             "-force_key_frames", f"expr:gte(t,n_forced*{ABR_SEG})", "-sc_threshold", "0"] + aargs +
            ["-f", "hls", "-max_interleave_delta", "0", "-hls_time", str(ABR_SEG), "-hls_list_size", "0", "-start_number", str(k),
             "-hls_segment_type", "mpegts", "-hls_segment_filename", str(d / "s%05d.ts"),
             "-hls_flags", "independent_segments+temp_file",
             str(d / f"ff{k:05d}.m3u8")])


def abr_stop(run):
    if run not in abr_runs:
        return
    abr_runs.remove(run)
    try:
        run["proc"].kill()
    except ProcessLookupError:
        pass
    wipe(run["dir"])


def abr_made(run):
    """L'ultimo pezzo pronto della conversione in corso (-1 se nessuno)."""
    k = run["start"] - 1
    while (run["dir"] / f"s{k + 1:05d}.ts").is_file():
        k += 1
    return k


async def abr_loop():
    for turn in itertools.count(1):
        await asyncio.sleep(2)
        await abr_tidy(turn % 10 == 0)


async def abr_tidy(clean):
    """Ogni 2 s: ferma la conversione troppo avanti (riparte quando il player si avvicina) e
    chiude quelle che nessuno guarda piu'. Ogni tanto (`clean`) toglie i pezzi gia' visti."""
    now = time.monotonic()
    for run in list(abr_runs):
        run["who"] = {me: x for me, x in run["who"].items() if now - x[1] < ABR_IDLE}
        if not run["who"]:
            abr_stop(run)
            continue
        asked = [k for k, _ in run["who"].values()]
        if clean:
            run["start"] = max(run["start"], await asyncio.to_thread(prune, run["dir"], min(asked)))
        if run["proc"].returncode is not None:
            continue
        quiet = now - max(t for _, t in run["who"].values()) > QUIET
        pause = await asyncio.to_thread(abr_made, run) - max(asked) > (ABR_WAIT if quiet else ABR_AHEAD)
        if pause != run["paused"]:
            try:
                run["proc"].send_signal(signal.SIGSTOP if pause else signal.SIGCONT)
                run["paused"] = pause
            except ProcessLookupError:
                pass
    for tok, t in list(abr_tokens.items()):
        if now - t["seen"] > ABR_TOKEN:
            abr_tokens.pop(tok, None)


def abr_gives(run, k):
    """Il pezzo k c'e' gia', o arriva a momenti?"""
    if (run["dir"] / f"s{k:05d}.ts").is_file():
        return True
    return run["proc"].returncode is None and run["start"] <= k <= abr_made(run) + ABR_WAIT


async def abr_run(tok, r, k, audio, h, kb):
    """La conversione che da' il pezzo k a quel player: la sua, quella di un altro che guarda lo
    stesso punto, o una nuova. Ognuno ne usa una sola: quella che lascia, se resta senza nessuno,
    si ferma."""
    global abr_janitor
    if abr_janitor is None:
        abr_janitor = asyncio.get_running_loop().create_task(abr_loop())
    key = (r["id"], audio, h, kb)
    me = HLS_TOK.match(tok).group(1)       # il player (ogni volta che riapre il video cambia il numero in coda)
    async with abr_lock:
        if tok not in abr_tokens:
            raise HTTPException(404, "Sessione finita")          # se n'e' andato mentre aspettava
        run = None
        for x in sorted((x for x in abr_runs if x["key"] == key), key=lambda x: me not in x["who"]):
            if await asyncio.to_thread(abr_gives, x, k) and x in abr_runs:
                run = x
                break
        # Un salto di chi e' solo: la sua conversione riparte da li', e i pezzi gia' pronti restano
        old = None if run else next((x for x in abr_runs if x["key"] == key and list(x["who"]) == [me]), None)
        for x in list(abr_runs):
            if me in x["who"] and x is not run and x is not old:
                del x["who"][me]
                if not x["who"]:
                    abr_stop(x)
        if run is None:
            run = await abr_start(key, r, k, old)
        run["who"].pop("next", None)           # era quella preparata da abr_next: adesso ha chi la guarda
        # Chi ha chiesto solo il primo pezzo forse non guarda ancora, prepara: come con chi tace, ABR_WAIT pezzi bastano
        going = k > run["who"].get(me, (k,))[0]
        run["who"][me] = (k, time.monotonic() - (0 if going else QUIET))
        if going:
            run["begun"] = True
        return run


async def abr_start(key, r, k, old):
    if old:
        abr_runs.remove(old)
        try:
            old["proc"].kill()
        except ProcessLookupError:
            pass
    d = old["dir"] if old else pieces_dir(key[0])
    errors = registro.stderr_file()
    proc = await asyncio.create_subprocess_exec(*abr_cmd(r, d, k, *key[2:], key[1]), stdin=subprocess.DEVNULL,
                                                stdout=subprocess.DEVNULL, stderr=errors)
    run = {"key": key, "who": {}, "begun": bool(old and old["begun"]), "proc": proc, "errors": errors, "dir": d, "start": k, "paused": False}
    abr_runs.append(run)
    # Un telefono che si spegne non dice che se ne va, e una conversione in pausa tiene centinaia di MB
    for x in [x for x in abr_runs if not x["begun"]][:-ABR_READY]:
        abr_stop(x)
    return run


def next_video(r):
    con = db()
    try:
        after = next_episode(con, r)
    finally:
        con.close()
    return after and file_info(after)


def abr_weight(run):
    """Quanto pesa davvero questa qualita', kbit/s: lo dicono i pezzi fatti."""
    sizes = [f.stat().st_size for f in run["dir"].glob("s*.ts")]
    return sum(sizes) * 8 / 1000 / ABR_SEG / max(1, len(sizes))


async def abr_next(r, run):
    """Mentre una puntata finisce si preparano i primi pezzi di quella dopo, nella stessa lingua e alla stessa
    qualita': quando parte ci sono gia'. Se non la apre nessuno si chiude come le altre."""
    after = await in_thread(next_video, r)
    _, audio, h, kb = run["key"]
    if not abr_ok(after) or (h, kb) not in abr_rungs(after):
        return
    now, then = audio_tracks(r), audio_tracks(after)
    if [t["lang"] for t in now[audio:audio + 1]] != [t["lang"] for t in then[audio:audio + 1]]:
        audio = first_audio(then)
    key, weight = (after["id"], audio, h, kb), await in_thread(abr_weight, run)
    async with abr_lock:
        if all(x["key"] != key for x in abr_runs):
            ready = await abr_start(key, after, 0, None)
            ready["who"]["next"] = (0, time.monotonic() - QUIET)
            ready["weight"] = weight


def abr_ready(r, audio, rungs, bw):
    """La qualita' della puntata preparata, se la linea (bw; 0: non si sa) la regge: e' quella che andava un attimo fa."""
    return next((x["key"][2:] for x in abr_runs if x["key"][:2] == (r["id"], audio) and x["key"][2:] in rungs
                 and "weight" in x and (not bw or x["weight"] * 1.15 <= bw)), None)


async def abr_token(item_id, tok, user):
    """Da adesso quel player guarda quel titolo."""
    m = HLS_TOK.match(tok)
    if not m:
        raise HTTPException(404)
    r = await in_thread(get_video, item_id)
    if not abr_ok(r):
        raise HTTPException(404, "Qualità automatica non disponibile per questo titolo")
    if m.group(1) in abr_left:
        raise HTTPException(404, "Sessione finita")
    abr_tokens[tok] = t = {"item": item_id, "row": r, "user": user, "seen": time.monotonic()}
    return t


@app.get("/api/abr/{item_id}/{tok}/master.m3u8")
async def abr_master_get(item_id: int, tok: str, audio: int = 0, bw: int = 0, at: float = 0, top: int = 0, ready: int = 0):
    """bw: la linea misurata dall'app (kbit/s); at: da che secondo si guarda. Se l'app li dice, la
    conversione parte gia' adesso, mentre il lettore finisce di chiedere gli elenchi. top: non piu'
    di questa altezza, scelta da chi guarda. ready: non si guarda ancora, l'app si prepara."""
    u = CURRENT.get()
    if u is None:
        raise HTTPException(401, "Scegli chi guarda per continuare")
    r = (await abr_token(item_id, tok, u))["row"]
    audio, cap = max(0, audio), min((h for h in (guest_cap_height(u), top) if h > 0), default=0)
    if not ready:
        await in_thread(functools.partial(video_problem, "qualità automatica avviata", r, u, info=True, line=bw))
    rungs = abr_rungs(r, cap)
    first = abr_ready(r, audio, rungs, bw) or abr_first(rungs, bw)
    if bw and 0 <= at < r["duration"]:
        await abr_run(tok, r, int(at // ABR_SEG), audio, *first)
    return Response(abr_master(r, audio, cap, bw, at, first), media_type="application/vnd.apple.mpegurl",
                    headers={"Cache-Control": "no-store"})


@app.get("/api/abr/{item_id}/{tok}/{variant}/{name}")
async def abr_get(item_id: int, tok: str, variant: str, name: str):
    t, vm, fm = abr_tokens.get(tok), ABR_VARIANT.match(variant), ABR_FILE.match(name)
    if not t and CURRENT.get():      # era in pausa mentre il server si riavviava (un aggiornamento): va avanti da li'
        t = await abr_token(item_id, tok, CURRENT.get())
    if not t or t["item"] != item_id or not vm or not fm:
        raise HTTPException(404, "Sessione finita")
    t["seen"] = time.monotonic()
    audio, h, kb = map(int, vm.groups())
    cap = guest_cap_height(t["user"])
    if kb not in ABR_RUNGS.get(h, ()) or (cap and h > cap):
        raise HTTPException(403, "Qualità non disponibile")
    r = t["row"]
    if name == "index.m3u8":
        return Response(abr_playlist(r), media_type="application/vnd.apple.mpegurl",
                        headers={"Cache-Control": "no-store"})
    k = int(fm.group(2))
    run = await abr_run(tok, r, k, audio, h, kb)
    if "next" not in t and k * ABR_SEG >= (r["credits_s"] or r["duration"] - ABR_NEXT):
        t["next"] = asyncio.create_task(abr_next(r, run))
    path = run["dir"] / name
    if run["paused"]:
        try:
            run["proc"].send_signal(signal.SIGCONT)
            run["paused"] = False
        except ProcessLookupError:
            pass
    t0 = time.monotonic()
    for _ in range(900):
        if path.is_file():
            break
        if run not in abr_runs or run["proc"].returncode is not None:
            break
        await asyncio.sleep(0.1)
    waited = round(time.monotonic() - t0)
    if not path.is_file():
        # (la conversione non c'e' piu': il player e' passato a un'altra qualita'. Si dice solo se aspettava da tanto)
        if run in abr_runs or waited > SLOW_START:
            video_problem("qualità automatica: pezzo non arrivato", r, t["user"], height=h, piece=k, seconds=waited,
                          code=run["proc"].returncode, ffmpeg=registro.stderr_tail(run["errors"]))
        raise HTTPException(502, "Conversione non riuscita")
    if waited > SLOW_START:
        video_problem("qualità automatica: pezzo lento", r, t["user"], height=h, piece=k, seconds=waited)
    return FileResponse(path, media_type="video/mp2t", headers={"Cache-Control": "no-store"})


@app.post("/api/hls/{player}/stop")
async def hls_left(player: str):
    """Il player si e' chiuso, o legge il video in un altro modo: le sue conversioni non servono piu'.
    (Aperta a tutti come i pezzi: il nome del player e' casuale, e lo sa solo lui.)"""
    for key, s in list(hls_sessions.items()):
        if s["player"] == player:
            hls_stop(key)
    abr_left.append(player)
    async with abr_lock:                 # (una che sta partendo proprio adesso)
        for tok in [x for x in abr_tokens if x.startswith(player + "-")]:
            del abr_tokens[tok]
        for run in list(abr_runs):
            if run["who"].pop(player, None) and not run["who"]:
                abr_stop(run)
    return {"ok": True}
