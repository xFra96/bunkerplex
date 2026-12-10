"""Sigle degli episodi: dove inizia e finisce quella iniziale, dove inizia quella
finale (i titoli di coda) e dove sta il riassunto («Nelle puntate precedenti»).
Servono al player per «Salta intro», «Salta riassunto» e per proporre il
prossimo episodio appena parte la sigla di chiusura.

Due fonti, in quest'ordine:
  1. i capitoli del file, quando hanno un nome chiaro ("Opening", "Intro",
     "Ending", "Credits"...): sono esatti;
  2. l'audio: la sigla e' uguale in tutti gli episodi della stagione. Si prende
     l'"impronta" (chromaprint, dentro ffmpeg) dell'inizio e della fine di ogni
     episodio e si cerca il tratto che due episodi hanno in comune.

Il riassunto e' fatto di spezzoni degli episodi prima: si cerca all'inizio
dell'episodio un gruppo di tratti brevi, ognuno uguale a un punto diverso
degli episodi precedenti (impronta di tutto il loro audio).

Le impronte restano in una cartella (si rifanno solo se il file cambia), cosi'
un episodio aggiunto dopo si confronta subito con quelli che c'erano.
Solo libreria standard: niente dipendenze.
"""
import gzip
import json
import os
import re
import shutil
import struct
import subprocess
import tempfile
from collections import Counter
from pathlib import Path

POINT = 4096 / 3 / 11025        # secondi coperti da un punto dell'impronta (~0,124)
HEAD = 600                      # si guarda la sigla iniziale nei primi 10 minuti...
HEAD_SHARE = 0.4                # ...ma non oltre il 40% dell'episodio
TAIL = 420                      # la sigla finale negli ultimi 7 minuti
TAIL_SHARE = 0.35
MAX_BITS = 6                    # bit diversi (su 32) perche' due punti siano "uguali"
GAP = int(3.5 / POINT)          # buchi piu' corti di cosi' non spezzano un tratto in comune
INTRO_MIN, INTRO_MAX = 12, 150
CREDITS_MIN = 15
RECAP_CLIP = int(2 / POINT)     # spezzone piu' corto che conta (2 s)
RECAP_JOIN = 8                  # spezzoni a meno di 8 s l'uno dall'altro: stesso riassunto
RECAP_MIN, RECAP_MAX = 15, 300  # durata del riassunto
RECAP_START = 45                # inizia entro 45 s dall'inizio (o dalla fine della sigla)
MIN_EPISODE = 8 * 60            # episodi piu' corti: niente ricerca nell'audio

INTRO_NAMES = re.compile(
    r"^\s*(op(ening)?(\s*\d+)?|intro(duction)?|sigla(\s+(iniziale|di\s+apertura))?|"
    r"title\s+sequence|opening\s+(credits|titles|song|theme)|main\s+titles?|generique(\s+debut)?)\s*$", re.I)
RECAP_NAMES = re.compile(
    r"^\s*(recap|previously(\s+on.*)?|riassunto|nelle\s+puntate\s+precedenti|"
    r"nell['’]?\s*episodio\s+precedente|zuvor|anteriormente|precedemment|resume)\s*$", re.I)
CREDITS_NAMES = re.compile(
    r"^\s*(ed(\s*\d+)?|ending(\s*\d+)?|end(ing)?\s+(credits|titles|song|theme)|credits|outro|"
    r"titoli\s+di\s+coda|sigla\s+(finale|di\s+chiusura)|closing(\s+credits)?|generique(\s+fin)?)\s*$", re.I)


# ---- Capitoli -----------------------------------------------------------------

def from_chapters(path):
    """{'intro': (inizio, fine) | None, 'credits': inizio | None,
    'recap': (inizio, fine) | None} dai capitoli del file."""
    out = {"intro": None, "credits": None, "recap": None}
    try:
        res = subprocess.run(["ffprobe", "-v", "error", "-show_chapters", "-of", "json", str(path)],
                             capture_output=True, text=True, timeout=60)
        chapters = json.loads(res.stdout or "{}").get("chapters") or []
    except Exception:
        return out
    for c in chapters:
        name = str((c.get("tags") or {}).get("title") or "")
        try:
            start, end = float(c.get("start_time")), float(c.get("end_time"))
        except (TypeError, ValueError):
            continue
        if out["intro"] is None and INTRO_NAMES.match(name) and 5 <= end - start <= 240:
            out["intro"] = (start, end)
        elif out["recap"] is None and RECAP_NAMES.match(name) and 5 <= end - start <= 420:
            out["recap"] = (start, end)
        elif out["credits"] is None and CREDITS_NAMES.match(name) and end - start >= 5:
            out["credits"] = start
    return out


# ---- Impronte dell'audio ------------------------------------------------------

def windows(duration):
    """I due tratti da confrontare: (inizio, durata) all'inizio e alla fine."""
    head = min(HEAD, duration * HEAD_SHARE)
    tail = min(TAIL, duration * TAIL_SHARE)
    return (0.0, head), (max(0.0, duration - tail), tail)


def fingerprint(path, start, length, nice=True, stop=None):
    """L'impronta di un tratto di audio: un numero a 32 bit ogni ~0,124 s.
    stop(): se diventa vero (qualcuno inizia a guardare) si lascia perdere."""
    fd, tmp = tempfile.mkstemp(suffix=".fp")
    os.close(fd)
    try:
        cmd = ["ffmpeg", "-hide_banner", "-nostdin", "-v", "error", "-y"]
        if start > 0:
            cmd += ["-ss", f"{start:.2f}"]
        cmd += ["-t", f"{length:.2f}", "-i", str(path), "-map", "0:a:0", "-vn", "-sn", "-dn",
                "-ac", "1", "-f", "chromaprint", "-fp_format", "raw", tmp]
        if nice and hasattr(os, "nice"):
            cmd = ["nice", "-n", "15"] + cmd
            # Anche il disco: legge solo quando nessun altro lo sta usando
            if shutil.which("ionice"):
                cmd = ["ionice", "-c", "3"] + cmd
        proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        waited = 0.0
        while True:
            try:
                proc.wait(timeout=2)
                break
            except subprocess.TimeoutExpired:
                waited += 2
                if waited > max(120, length) or (stop and stop()):
                    proc.kill()
                    proc.wait()
                    return []
        raw = Path(tmp).read_bytes()
        return list(struct.unpack(f"<{len(raw) // 4}I", raw[:len(raw) // 4 * 4]))
    except Exception:
        return []
    finally:
        try:
            os.unlink(tmp)
        except OSError:
            pass


def cached(folder, key, path, start, length, nice=True, stop=None):
    """Come fingerprint(), ma tenendo da parte il risultato (key cambia se cambia il file)."""
    f = Path(folder) / f"{key}.fp.gz"
    try:
        raw = gzip.decompress(f.read_bytes())
        return list(struct.unpack(f"<{len(raw) // 4}I", raw))
    except (OSError, EOFError, struct.error, gzip.BadGzipFile):
        pass
    points = fingerprint(path, start, length, nice, stop)
    if points:
        try:
            f.parent.mkdir(parents=True, exist_ok=True)
            f.write_bytes(gzip.compress(struct.pack(f"<{len(points)}I", *points)))
        except OSError:
            pass
    return points


def common(a, b, min_len):
    """Il tratto piu' lungo che le due impronte hanno in comune, anche se in punti
    diversi dei due episodi (una scena prima della sigla, un riassunto...).
    Restituisce ((inizio_a, fine_a), (inizio_b, fine_b)) in secondi, oppure None."""
    if len(a) < 20 or len(b) < 20:
        return None
    where = {}
    for j, v in enumerate(b):
        where.setdefault(v, []).append(j)
    shifts = Counter()
    for i, v in enumerate(a):
        for j in where.get(v, ()):
            shifts[j - i] += 1
    best = None
    for shift, hits in shifts.most_common(40):
        if hits < 3:
            break
        lo, hi = max(0, -shift), min(len(a), len(b) - shift)
        run_start = last = -1
        for i in range(lo, hi):
            if (a[i] ^ b[i + shift]).bit_count() > MAX_BITS:
                continue
            if last < 0 or i - last > GAP:
                run_start = i
            last = i
            if best is None or last - run_start > best[1] - best[0]:
                best = (run_start, last, shift)
    if best is None or (best[1] - best[0]) * POINT < min_len:
        return None
    s, e, shift = best
    return (s * POINT, (e + 1) * POINT), ((s + shift) * POINT, (e + 1 + shift) * POINT)


def find_intro(a, b):
    """Sigla iniziale dell'episodio 'a' (impronta dei suoi primi minuti), confrontato con 'b'."""
    m = common(a, b, INTRO_MIN)
    if not m:
        return None
    (s, e), _ = m
    if e - s > INTRO_MAX:
        return None
    return s, e


def find_credits(a, b, a_start):
    """Inizio della sigla finale dell'episodio 'a' (impronta dei suoi ultimi minuti,
    che iniziano al secondo a_start), confrontato con 'b'."""
    m = common(a, b, CREDITS_MIN)
    if not m:
        return None
    (s, _), _ = m
    return a_start + s


def _runs(a, b, shift_hits):
    """Tratti di 'a' uguali a 'b', uno per spostamento: [(inizio, fine, spostamento)]
    in punti. Si parte dai punti identici e ci si allarga finche' resta simile."""
    out = []
    for shift, seeds in shift_hits.items():
        upto = -1
        for i in sorted(seeds):
            if i <= upto:
                continue
            good, first, last = 0, i, i
            k = i
            while k >= 0 and 0 <= k + shift < len(b) and i - k <= 4000:
                if (a[k] ^ b[k + shift]).bit_count() <= MAX_BITS:
                    first, good = k, good + 1
                elif first - k > RECAP_CLIP // 2:
                    break
                k -= 1
            k = i + 1
            while k < len(a) and k + shift < len(b):
                if (a[k] ^ b[k + shift]).bit_count() <= MAX_BITS:
                    last, good = k, good + 1
                elif k - last > RECAP_CLIP // 2:
                    break
                k += 1
            upto = last
            if last - first >= RECAP_CLIP and good >= (last - first + 1) * 0.5:
                out.append((first, last + 1, shift))
    return out


def find_recap(a, others, skip=(), after=0.0):
    """Riassunto all'inizio dell'episodio 'a' (impronta dei suoi primi minuti).
    others: [(impronta di tutto un episodio precedente, tratti da ignorare in quello)].
    skip: tratti di 'a' da ignorare (la sua sigla). after: fine della sigla, se il
    riassunto viene dopo. (inizio, fine) in secondi, oppure None."""
    if len(a) < 20:
        return None
    clips = []
    for b, b_skip in others:
        if len(b) < 20:
            continue
        where = {}
        for j, v in enumerate(b):
            where.setdefault(v, []).append(j)
        hits = {}
        for i, v in enumerate(a):
            js = where.get(v, ())
            if len(js) > 8:          # silenzio o rumore di fondo: uguale ovunque
                continue
            for j in js:
                hits.setdefault(j - i, []).append(i)
        for s, e, shift in _runs(a, b, hits):
            bs, be = (s + shift) * POINT, (e + shift) * POINT
            if any(min(be, y) - max(bs, x) > 1 for x, y in b_skip):
                continue
            clips.append((s * POINT, e * POINT, (shift * POINT) // 2))
    # (un secondo di margine: i punti dell'impronta non cadono proprio sul bordo)
    clips = [c for c in clips if not any(min(c[1], y) - max(c[0], x) > 1 for x, y in skip)
             and c[1] - c[0] <= 60]
    if not clips:
        return None
    clips.sort()
    groups, cur = [], None
    for s, e, sh in clips:
        if cur and s <= cur["e"] + RECAP_JOIN:
            cur["e"] = max(cur["e"], e)
            cur["got"].append((s, e))
            cur["shifts"].add(sh)
        else:
            cur = {"s": s, "e": e, "got": [(s, e)], "shifts": {sh}}
            groups.append(cur)
    for g in groups:
        span = g["e"] - g["s"]
        if not (g["s"] <= RECAP_START or (after and after - 5 <= g["s"] <= after + RECAP_START)):
            continue
        covered, end = 0.0, -1.0
        for s, e in sorted(g["got"]):
            s = max(s, end)
            if e > s:
                covered += e - s
                end = e
        # Piu' spezzoni presi da punti diversi: un riassunto, non una canzone ripetuta
        if RECAP_MIN <= span <= RECAP_MAX and covered >= span * 0.45 and len(g["shifts"]) >= 3:
            start = g["s"]
            if start <= 8:               # «Nelle puntate precedenti...» detto all'inizio
                start = 0.0
            elif after and start - after <= 8:
                start = after
            return start, g["e"]
    return None
