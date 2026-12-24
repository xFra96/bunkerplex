"""I sottotitoli dentro il file (MKV): testo, e immagini dei Blu-ray lette come testo (pgs.py)."""
import concurrent.futures
import os
import shutil
import subprocess
import tempfile
import threading
from pathlib import Path

from fastapi import HTTPException
from fastapi.responses import Response

import mkv
import pgs
from base import app
from video import LANGS
from catalogo import esub_dir, file_tracks, get_video
from scansione import esub_jobs
from streaming import real_start, shift_vtt

# Il browser non vede le tracce di sottotitoli dentro il file, e col video convertito non viaggiano: il PC le
# trasforma in WebVTT la prima volta che uno le accende, e le tiene in data/esubs/<id>/. Quelle di testo cosi'
# come sono, quelle a immagini (PGS) lette con tesseract.
ESUB_TEXT = {"subrip", "srt", "ass", "ssa", "mov_text", "webvtt", "text"}
ESUB_IMAGE = {"hdmv_pgs_subtitle"}
ESUB_FIRST = 300                 # secondi di film dati subito, mentre il resto si prepara
esub_on = {}                     # video -> la traccia che ci si e' accesa (vedi esub_ahead)
esub_lock = threading.Lock()
esub_pool = concurrent.futures.ThreadPoolExecutor(max_workers=2)
ocr_state = {"tried": False}


def sub_streams(r):
    """Le tracce di sottotitoli del file, nell'ordine di ffmpeg (0:s:N), con il tipo."""
    return [{"n": i, "codec": t["codec"], "lang": t["lang"], "title": t["title"],
             "kind": "text" if t["codec"] in ESUB_TEXT else "image" if t["codec"] in ESUB_IMAGE else "",
             "forced": t["forced"] or "forced" in t["title"].lower()}
            for i, t in enumerate(file_tracks(r, "subs"))]


def esub_stamp(path):
    try:
        st = os.stat(path)
        return f"{st.st_size}-{int(st.st_mtime)}"
    except OSError:
        return ""


def esub_ready(r):
    """Le tracce gia' pronte (numero -> file .vtt) se il file e' sempre quello."""
    d = esub_dir(r["id"])
    try:
        if (d / "stamp").read_text().strip() != esub_stamp(r["path"]):
            return {}
    except OSError:
        return {}
    return {int(f.stem): f for f in d.glob("*.vtt") if f.stem.isdigit()}


def ocr_ok():
    """tesseract c'e' (se manca, nel container si prova a installarlo una volta)."""
    if pgs.tesseract():
        return True
    with esub_lock:
        if ocr_state["tried"]:
            return False
        ocr_state["tried"] = True
    if os.name == "posix" and hasattr(os, "geteuid") and os.geteuid() == 0 and shutil.which("apt-get"):
        def install():
            pk = ["tesseract-ocr"] + [f"tesseract-ocr-{x}" for x in ("ita", "eng", "spa", "fra", "deu")]
            try:
                subprocess.run(["apt-get", "update"], capture_output=True, timeout=600)
                subprocess.run(["apt-get", "install", "-y", "--no-install-recommends"] + pk,
                               capture_output=True, timeout=1800)
            except Exception:
                pass
        threading.Thread(target=install, daemon=True).start()
    return False


def esub_wanted(r):
    """Le tracce che si possono offrire come testo."""
    ocr = ocr_ok()
    return [t for t in sub_streams(r) if t["kind"] == "text" or (t["kind"] == "image" and ocr)]


def film_start(path):
    """L'orario del primo fotogramma, che non sempre e' zero: ffmpeg e i player contano da li'."""
    try:
        return float(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=start_time", "-of", "csv=p=0",
                                     path], capture_output=True, text=True, timeout=60).stdout)
    except ValueError:                       # «N/A»: non lo dice
        return 0.0


def esub_make(r, tracks, at=None):
    """Le tracce del file in WebVTT: {numero: testo}. Con «at» solo i minuti dopo quel punto."""
    zero = film_start(r["path"])
    start, end = (0, float("inf")) if at is None else (max(0, at - 10), at + ESUB_FIRST)
    try:                         # dall'indice del file: pochi secondi
        data, source = mkv.only_subs(r["path"], [t["n"] for t in tracks], zero + start, zero + end), ["-i", "pipe:0"]
    except mkv.NoIndex:          # si legge il film
        data, source = None, ["-ss", str(start), "-i", r["path"]]
    if data == b"":              # in quei minuti non parla nessuno (i «forzati» sono poche battute in tutto il film)
        return {t["n"]: "WEBVTT\n" for t in tracks}
    with tempfile.TemporaryDirectory() as d:
        cmd = ["nice", "-n", "15", "ffmpeg", "-v", "error", "-nostdin", "-copyts", "-itsoffset", str(-zero)] + source
        for t in tracks:
            cmd += ["-map", f"0:s:{t['n']}"] + ([] if at is None else ["-to", str(end)])
            cmd += ["-c:s", "webvtt", f"{d}/{t['n']}.vtt"] if t["kind"] == "text" else ["-c:s", "copy", f"{d}/{t['n']}.sup"]
        job = subprocess.run(cmd, input=data, capture_output=True, timeout=4 * 3600)
        if len(os.listdir(d)) < len(tracks):
            raise OSError("ffmpeg: " + job.stderr.decode("utf-8", "replace").strip()[-300:])
        return {t["n"]: Path(d, f"{t['n']}.vtt").read_text(encoding="utf-8", errors="replace") if t["kind"] == "text"
                else pgs.sup_to_vtt(Path(d, f"{t['n']}.sup").read_bytes(), pgs.lang_for(t["lang"], pgs.tess_langs()))
                for t in tracks}


def esub_prepare(r, n=None):
    """Prepara in sottofondo la traccia «n», o tutte (le app fino alla 3.38 le chiedono insieme)."""
    have = esub_ready(r)
    todo = [t for t in esub_wanted(r) if n in (None, t["n"]) and t["n"] not in have]
    with esub_lock:
        jobs = esub_jobs.setdefault(r["id"], {})
        todo = [t for t in todo if jobs.get(t["n"]) != "in corso"]
        jobs.update((t["n"], "in corso") for t in todo)
    if todo:
        esub_pool.submit(esub_job, dict(r), todo)


def esub_job(r, tracks):
    done = {}
    try:
        stamp, d = esub_stamp(r["path"]), esub_dir(r["id"])
        done = esub_make(r, tracks)
        if esub_stamp(r["path"]) != stamp:
            raise OSError("il file e' cambiato, o il suo disco si e' staccato")
        with esub_lock:
            if not esub_ready(r):
                shutil.rmtree(d, ignore_errors=True)         # quelle del file di prima
                d.mkdir(parents=True)
            for n, text in done.items():
                (d / f"{n}.tmp").write_text(text, encoding="utf-8")
                (d / f"{n}.tmp").replace(d / f"{n}.vtt")
            (d / "stamp").write_text(stamp)
    except Exception as ex:
        done = {}
        print(f"[sottotitoli] {r['path']}: {ex}", flush=True)
    with esub_lock:
        jobs = esub_jobs.setdefault(r["id"], {})
        for t in tracks:
            jobs.pop(t["n"], None)
            if t["n"] not in done:
                jobs[t["n"]] = "errore"


def esub_label(t):
    name = LANGS.get(t["lang"], t["lang"].upper() if t["lang"] and t["lang"] != "und" else "Sottotitoli")
    return (name + (" · forzati" if t["forced"] else "")
            + (" · " + t["title"] if t["title"] and not t["forced"] and len(t["title"]) < 30 else "") + " · nel file")


def esub_info(r):
    """Le tracce del file da offrire, come i sottotitoli accanto al video. ready: gia' in testo."""
    out = []
    try:
        have = esub_ready(r)
        for t in esub_wanted(r):
            f = have.get(t["n"])
            if f and f.stat().st_size < 12:
                continue                     # una traccia vuota: c'e', ma senza nemmeno una battuta
            out.append({"url": f"/api/esubs/{r['id']}/{t['n']}", "label": esub_label(t),
                        "lang": t["lang"][:2] if t["lang"] in LANGS else "", "online": False, "forced": t["forced"],
                        "embedded": True, "ready": bool(f)})
    except Exception as ex:
        print(f"[sottotitoli] {r['path']}: {ex}", flush=True)
    return out


def esub_ahead(r, after):
    """Fra poco comincia l'episodio dopo: i sottotitoli accesi in questo si preparano gia' anche per quello."""
    n = esub_on.pop(r["id"], None)
    if n is None or not after:
        return
    this = next((t for t in sub_streams(r) if t["n"] == n), None)
    same = [t for t in esub_wanted(after) if this and (t["lang"], t["forced"]) == (this["lang"], this["forced"])]
    if same:
        esub_prepare(after, next((t for t in same if t["title"] == this["title"]), same[0])["n"])


@app.get("/api/esubs/{item_id}")
def esubs_list(item_id: int):
    """Le app fino alla 3.38: si preparano tutte insieme, e si richiede quali sono pronte."""
    r = get_video(item_id)
    tracks = esub_info(r)
    ready = [t for t in tracks if t["ready"]]
    if len(ready) == len(tracks) or "errore" in esub_jobs.get(r["id"], {}).values():
        return {"subs": ready, "pending": 0}
    esub_prepare(r)
    return {"subs": ready, "pending": len(tracks) - len(ready)}


@app.get("/api/esubs/{item_id}/{n}")
def esubs_file(item_id: int, n: int, offset: float = 0, vcopy: int = 0, height: int = 0, at: float = -1):
    """Una traccia. La prima volta il PC la deve ancora preparare: risponde 202 coi soli minuti dopo «at»
    (o niente), e chi guarda la richiede finche' non c'e' tutta."""
    r = get_video(item_id)
    esub_on[item_id] = n
    f, text, status = esub_ready(r).get(n), "", 200
    if f:
        text = f.read_text(encoding="utf-8", errors="replace")
    else:
        t = next((t for t in esub_wanted(r) if t["n"] == n), None)
        jobs = esub_jobs.get(r["id"], {})
        if not t or jobs.get(n) == "errore":
            jobs.pop(n, None)                # chi li riaccende ci riprova
            raise HTTPException(404, "Questi sottotitoli non si leggono")
        status = 202
        if at >= 0:
            try:
                text = esub_make(r, [t], at)[n]
            except Exception as ex:
                print(f"[sottotitoli] {r['path']}: {ex}", flush=True)
        esub_prepare(r, n)
    offset = real_start(r, offset, vcopy, height)
    if offset > 0:
        text = shift_vtt(text, offset)
    return Response(text, status, media_type="text/vtt; charset=utf-8", headers={"Cache-Control": "no-store"})
