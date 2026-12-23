"""I sottotitoli dentro il file (MKV): testo, e immagini dei Blu-ray lette come testo (pgs.py)."""
import concurrent.futures
import os
import shutil
import subprocess
import threading

from fastapi import HTTPException
from fastapi.responses import Response

import pgs
from base import app
from video import LANGS
from catalogo import esub_dir, file_tracks, get_video
from scansione import esub_jobs
from streaming import real_start, shift_vtt

# Quando il video arriva convertito (qualita' adattiva, conversione, browser) le tracce
# di sottotitoli del file non viaggiano con lui. Il PC le estrae una volta (una sola
# lettura del file per tutte), le converte in WebVTT e le tiene in data/esubs/<id>/:
# quelle di testo cosi' come sono, quelle a immagini (PGS) lette con tesseract.
ESUB_TEXT = {"subrip", "srt", "ass", "ssa", "mov_text", "webvtt", "text"}
ESUB_IMAGE = {"hdmv_pgs_subtitle"}
esub_lock = threading.Lock()
esub_pool = concurrent.futures.ThreadPoolExecutor(max_workers=1)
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


def esub_prepare(r):
    """Avvia (una volta) l'estrazione delle tracce del file che mancano."""
    want = esub_wanted(r)
    if not want:
        return
    have = esub_ready(r)
    if all(t["n"] in have for t in want):
        return
    with esub_lock:
        if esub_jobs.get(r["id"]) == "in corso":
            return
        esub_jobs[r["id"]] = "in corso"
    esub_pool.submit(esub_job, dict(r), want)


def esub_job(r, want):
    d = esub_dir(r["id"])
    try:
        stamp = esub_stamp(r["path"])
        old = esub_ready(r)
        if not old:
            shutil.rmtree(d, ignore_errors=True)
        d.mkdir(parents=True, exist_ok=True)
        todo = [t for t in want if t["n"] not in old]
        # Una sola lettura del file: tutte le tracce insieme (testo -> .vtt, PGS -> .sup)
        cmd = ["nice", "-n", "15", "ffmpeg", "-v", "error", "-nostdin", "-y", "-i", r["path"], "-vn", "-an", "-dn"]
        for t in todo:
            if t["kind"] == "text":
                cmd += ["-map", f"0:s:{t['n']}", "-c:s", "webvtt", str(d / f"{t['n']}.tmp.vtt")]
            else:
                cmd += ["-map", f"0:s:{t['n']}", "-c:s", "copy", "-f", "sup", str(d / f"{t['n']}.sup")]
        subprocess.run(cmd, capture_output=True, timeout=4 * 3600)
        (d / "stamp").write_text(stamp)
        for t in todo:
            if t["kind"] == "text":
                tmp = d / f"{t['n']}.tmp.vtt"
                if tmp.is_file():
                    tmp.replace(d / f"{t['n']}.vtt")
        for t in todo:
            sup = d / f"{t['n']}.sup"
            if t["kind"] != "image" or not sup.is_file():
                continue
            vtt = pgs.sup_to_vtt(sup.read_bytes(), pgs.lang_for(t["lang"], pgs.tess_langs()))
            (d / f"{t['n']}.vtt.tmp").write_text(vtt, encoding="utf-8")
            (d / f"{t['n']}.vtt.tmp").replace(d / f"{t['n']}.vtt")
            sup.unlink(missing_ok=True)
        with esub_lock:
            esub_jobs.pop(r["id"], None)
    except Exception as ex:
        print(f"[sottotitoli] {r['path']}: {ex}", flush=True)
        with esub_lock:
            esub_jobs[r["id"]] = "errore"


def esub_info(r):
    """Per il player: le tracce pronte (come i sottotitoli accanto al video) e quante mancano."""
    try:
        want = esub_wanted(r)
    except Exception:
        return [], 0
    have = esub_ready(r) if want else {}
    out = []
    for t in want:
        if t["n"] not in have:
            continue
        name = LANGS.get(t["lang"], t["lang"].upper() if t["lang"] and t["lang"] != "und" else "Sottotitoli")
        out.append({"url": f"/api/esubs/{r['id']}/{t['n']}", "label": name + (" · forzati" if t["forced"] else "")
                    + (" · " + t["title"] if t["title"] and not t["forced"] and len(t["title"]) < 30 else "")
                    + " · nel file", "lang": t["lang"][:2] if t["lang"] in LANGS else "", "online": False,
                    "forced": t["forced"], "embedded": True})
    pending = 0 if esub_jobs.get(r["id"]) == "errore" else len([t for t in want if t["n"] not in have])
    return out, pending


@app.get("/api/esubs/{item_id}")
def esubs_list(item_id: int):
    r = get_video(item_id)
    subs, pending = esub_info(r)
    if pending:
        esub_prepare(r)
    return {"subs": subs, "pending": pending}


@app.get("/api/esubs/{item_id}/{n}")
def esubs_file(item_id: int, n: int, offset: float = 0, vcopy: int = 0, height: int = 0):
    r = get_video(item_id)
    f = esub_ready(r).get(n)
    if not f:
        raise HTTPException(404, "Sottotitoli non ancora pronti")
    text = f.read_text(encoding="utf-8", errors="replace")
    offset = real_start(r, offset, vcopy, height)
    if offset > 0:
        text = shift_vtt(text, offset)
    return Response(text, media_type="text/vtt; charset=utf-8", headers={"Cache-Control": "no-store"})
