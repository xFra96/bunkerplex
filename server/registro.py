"""Registro dei problemi di riproduzione.

Ogni volta che un video non parte, si ferma o va convertito per forza, resta una riga
con chi guardava, da quale dispositivo, cosa si e' provato e l'errore vero: quello del
player (lo manda l'app o il browser) e quello di ffmpeg (la conversione sul PC).
Le righe con "info" non sono problemi: dicono quale video si e' aperto, come arrivava e quanto
ci ha messo a partire.
Sta in DATA/registro-video.jsonl, una riga JSON per evento, le piu' vecchie si tolgono
da sole; ogni riga esce anche nel log del server (docker logs bunkerplex).
"""
import json
import statistics
import tempfile
import threading
import time

KEEP = 3000                 # righe tenute
TRIM_AT = 1024 * 1024       # oltre questa grandezza il file si accorcia alle ultime KEEP
_lock = threading.Lock()


def _path(data):
    return data / "registro-video.jsonl"


def add(data, ev, **fields):
    """Aggiunge una riga. Il registro non deve mai fermare la riproduzione."""
    row = {"t": int(time.time()), "ev": ev}
    row.update({k: v for k, v in fields.items() if v not in (None, "", [])})
    line = json.dumps(row, ensure_ascii=False)
    print("Riproduzione:", line, flush=True)
    path = _path(data)
    try:
        with _lock:
            if path.is_file() and path.stat().st_size > TRIM_AT:
                kept = path.read_text(encoding="utf-8", errors="replace").splitlines()[-KEEP // 2:]
                path.write_text("\n".join(kept) + "\n", encoding="utf-8")
            with path.open("a", encoding="utf-8") as f:
                f.write(line + "\n")
    except OSError as ex:
        print("Registro dei video non scritto:", repr(ex), flush=True)


def rows(data, limit=200, problems=False):
    """Le ultime righe, dalla piu' recente. 'problems': senza le righe di servizio (info)."""
    try:
        with _lock:
            lines = _path(data).read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return []
    out = []
    for line in reversed(lines[-KEEP:]):
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if problems and row.get("info"):
            continue
        out.append(row)
        if len(out) >= limit:
            break
    return out


def starts(data, days=30):
    """Quanto ci mettono i video a partire (secondi dal tocco su Play alla prima immagine), per
    dispositivo e per strada: il tempo di mezzo e il peggiore."""
    since, found = time.time() - days * 86400, {}
    for x in rows(data, KEEP):
        if x["ev"] == "video partito" and x["t"] > since:
            found.setdefault((x.get("device", ""), bool(x.get("net"))), []).append(x["seconds"])
    return sorted(({"device": device, "net": net, "count": len(s), "seconds": round(statistics.median(s), 1),
                    "worst": max(s)} for (device, net), s in found.items()), key=lambda x: -x["count"])


def stderr_file():
    """Dove ffmpeg scrive i suoi errori (un file senza nome: sparisce da solo)."""
    return tempfile.TemporaryFile()


def stderr_tail(f, size=600):
    """Gli ultimi errori scritti da ffmpeg."""
    try:
        end = f.seek(0, 2)
        f.seek(max(0, end - size))
        return f.read().decode("utf-8", "replace").strip()
    except (OSError, ValueError):
        return ""
