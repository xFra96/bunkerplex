"""Locandine, anteprime degli episodi e fotogrammi."""
import os
import re
import subprocess
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

from fastapi import HTTPException
from fastapi.responses import FileResponse, Response

from base import app, db, IMG
from video import is_hdr, TO_SDR
from dischi import missing_file
from catalogo import get_item


@app.get("/api/image/{name}")
def image(name: str, size: int = 0):
    f = IMG / Path(name).name
    if not f.is_file():
        raise HTTPException(404)
    if size in SMALL_SIZES:   # versione leggera per le griglie (vedi small_image)
        f = small_image(f, size) or f
    return FileResponse(f, headers={"Cache-Control": "public, max-age=31536000, immutable"})


# Le griglie mostrano le locandine a circa 200 pixel: quelle da 500 (e gli sfondi da 1280)
# costano a TV e chiavette il doppio (o di piu') di memoria e di tempo per essere
# decodificate, ed e' cio' che rallenta lo scorrimento veloce. La versione piccola si
# scarica da TMDB la prima volta che serve; senza internet si usa quella grande.
# Quella da 300 serve alla Home per il colore dello sfondo (ambFrom, home.js).
SMALL_SIZES = (300, 342, 780)
small_slots = threading.Semaphore(4)
small_state = {"fail": set(), "down_until": 0.0}


def small_image(f, w):
    m = re.match(r"(w(\d+)|original)_(.+)$", f.name)
    if not m or (m.group(2) and int(m.group(2)) <= w):
        return None
    target = IMG / f"w{w}_{m.group(3)}"
    if target.is_file():
        return target
    if target.name in small_state["fail"] or time.time() < small_state["down_until"]:
        return None
    with small_slots:
        if target.is_file():
            return target
        try:
            req = urllib.request.Request(f"https://image.tmdb.org/t/p/w{w}/{m.group(3)}",
                                         headers={"User-Agent": "media-server"})
            with urllib.request.urlopen(req, timeout=5) as r:
                data = r.read()
            tmp = target.with_name(target.name + ".part")
            tmp.write_bytes(data)
            os.replace(tmp, target)
            return target
        except urllib.error.HTTPError:
            small_state["fail"].add(target.name)      # TMDB non ce l'ha: la grande va bene
        except Exception:
            small_state["down_until"] = time.time() + 600   # niente internet: riprova fra 10 minuti
        return None


# Due alla volta e a bassa priorita': aprendo una serie con centinaia di episodi senza
# immagine partivano decine di ffmpeg insieme
frame_slots = threading.Semaphore(2)


def frame_jpeg(r, t, width):
    """Il fotogramma chiave prima del secondo t, in JPEG (b'' se non si riesce). In due passaggi:
    prima si copia dal file quel fotogramma solo, poi lo si apre. In uno solo ffmpeg ne aspetta
    altri prima di dare il primo, e di un 4K leggeva mezzo minuto di film. genpts: gli AVI non
    dicono l'ora di ogni fotogramma, e senza la copia si rifiuta."""
    def run(args, data=None):
        try:
            return subprocess.run(
                ["nice", "-n", "15", "ffmpeg", "-v", "error", "-nostdin", "-probesize", "1M", "-analyzeduration", "0",
                 "-threads", "2", *args, "pipe:1"], input=data, capture_output=True, timeout=30).stdout
        except (OSError, subprocess.SubprocessError):
            return b""
    with frame_slots:
        one = run(["-fflags", "+genpts", "-ss", f"{t:.2f}", "-noaccurate_seek", "-i", r["path"],
                   "-map", "0:V:0", "-c", "copy", "-frames:v", "1", "-f", "matroska"])
        for colors in ([TO_SDR] if "10" in (r["pix"] or "") and is_hdr(r) else []) + [""]:
            pic = one and run(["-i", "pipe:0", "-frames:v", "1", "-vf", f"scale={width}:-2:flags=fast_bilinear" + colors,
                               "-q:v", "4", "-f", "mjpeg"], one)
            if pic:
                return pic
    return b""


@app.get("/api/thumb/{item_id}")
def thumb(item_id: int):
    """Fotogramma del video, usato quando non c'e' una locandina."""
    target = IMG / f"thumb_{item_id}.jpg"
    if not target.exists() or not target.stat().st_size:
        con = db()
        try:
            r = get_item(con, item_id)
        finally:
            con.close()
        pic = not missing_file(r) and (frame_jpeg(r, (r["duration"] or 0) * 0.15, 640) or frame_jpeg(r, 0, 640))
        if not pic:
            raise HTTPException(404)
        target.write_bytes(pic)
    # Vary: la Home la richiede anche per leggerne il colore, e la copia tenuta dal browser non le andrebbe
    return FileResponse(target, headers={"Cache-Control": "public, max-age=86400", "Vary": "Origin"})


@app.get("/api/frame/{item_id}")
def frame(item_id: int, t: float = 0):
    """L'anteprima sulla barra del tempo del player: com'e' il video al secondo t."""
    con = db()
    try:
        r = get_item(con, item_id)
    finally:
        con.close()
    pic = frame_jpeg(r, max(0.0, min(t, r["duration"] or 0)), 320)
    if not pic:
        raise HTTPException(404)
    return Response(pic, media_type="image/jpeg", headers={"Cache-Control": "private, max-age=86400"})
