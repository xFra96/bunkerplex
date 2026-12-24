"""Le cartelle delle raccolte e i dischi che le tengono: dove sono, se sono collegati, se si sono spostate."""
import json
import os
import re
import time
from pathlib import Path

from fastapi import HTTPException

from accounts import CURRENT
from base import config, config_lock, save_config
from utenti import watch_only

# I dischi del computer si vedono in sola lettura sotto /host, collegati una volta
# per tutte da "Installa BunkerPlex":
#   - Windows: /host/c, /host/g, ... (tutti i dischi che Docker Desktop vede; quelli
#     collegati dopo li aggiunge al volo l'aiutante strumenti/Agente.ps1);
#   - Mac: /host/Volumes/<nome disco> e /host/Users.
# Da li' l'app puo' sfogliare e scegliere le cartelle.
HOST_ROOT = Path(os.environ.get("HOST_ROOT", "/host"))

# Cartelle di servizio di Docker Desktop che stanno accanto ai dischi di Windows
HOST_SKIP = {"wsl", "wslg"}


def has_content(path):
    # Basta il primo elemento: sui dischi condivisi con Docker (Windows, Mac) leggere
    # tutta la cartella per sapere se e' vuota costa decine di millisecondi.
    try:
        with os.scandir(path) as it:
            return next(it, None) is not None
    except OSError:
        return False


def get_libraries():
    """Le raccolte: [{id, name, folders: [percorsi]}].
    Il nome lo sceglie l'utente; ogni raccolta puo' avere piu' cartelle e puo'
    contenere sia film sia serie (vengono riconosciuti da soli)."""
    with config_lock:
        if "libraries" not in config:
            # Passaggio dalla versione precedente (elenco semplice di cartelle)
            old = config.pop("folders", [])
            libs = []
            for kind, name in (("movies", "Film"), ("shows", "Serie TV")):
                paths = [f["path"] for f in old if f.get("kind") == kind]
                if paths:
                    libs.append({"id": len(libs) + 1, "name": name, "folders": paths})
            config["libraries"] = libs
            save_config()
        out = json.loads(json.dumps(config["libraries"]))
    # Con gli account ognuno vede le sue raccolte (e quelle che gli altri account
    # di questo PC hanno condiviso). Le letture in sottofondo vedono tutto.
    u = CURRENT.get()
    if u is not None and u.get("guest"):         # amico entrato qui: quelle del proprietario
        ids = set(u.get("libs") or [])
        out = [dict(lib, mine=False) for lib in out if lib["id"] in ids]
    elif u is not None:
        out = [lib for lib in out if lib.get("owner") == u["id"] or lib.get("shared")]
        for lib in out:
            lib["mine"] = lib.get("owner") == u["id"]
    return out


def display_path(path):
    """/host/G/Video/Film -> G:\\Video\\Film"""
    s = str(path)
    root = str(HOST_ROOT)
    if s == root:
        return "Questo PC"
    if s.startswith(root + "/"):
        parts = s[len(root) + 1:].split("/")
        if len(parts[0]) == 1:
            return parts[0].upper() + ":\\" + "\\".join(parts[1:])
        return "/" + "/".join(parts)
    return s


def where_is(path):
    """Il percorso da mostrare in una scheda: a chi guarda e basta solo il nome del file."""
    return os.path.basename(path) if watch_only(CURRENT.get()) else display_path(path)


def disk_of(path):
    """Il disco su cui sta un percorso: ('G:', /host/g) su Windows, ('Nome', /host/Volumes/Nome)
    sul Mac; ('', None) se non e' su un disco riconoscibile."""
    s, root = str(path), str(HOST_ROOT)
    if s.startswith(root + "/"):
        parts = s[len(root) + 1:].split("/")
        if len(parts[0]) == 1:
            return parts[0].upper() + ":", HOST_ROOT / parts[0]
        if parts[0] == "Volumes" and len(parts) > 1:
            return parts[1], HOST_ROOT / "Volumes" / parts[1]
    return "", None


_offline = {"at": 0.0, "roots": []}


def offline_roots():
    """Le cartelle delle raccolte che adesso non si raggiungono (di solito un disco
    esterno scollegato). I loro video restano in catalogo: servono a dire dove sono.
    Si ricontrolla al massimo ogni 10 secondi, cosi' gli elenchi lunghi non pesano."""
    now = time.time()
    if now - _offline["at"] > 10:
        with config_lock:
            folders = [p for lib in config.get("libraries") or [] for p in lib.get("folders") or []]
        _offline["roots"] = [f for f in folders if not has_content(Path(f))]
        _offline["at"] = now
    return _offline["roots"]


def is_offline(path):
    return any(path.startswith(root + "/") for root in offline_roots())


# I titoli il cui file c'e' ma non e' un video intero: id -> com'era il file quando si e' provato (vedi read_broken)
broken = {}


def missing_file(r):
    """None se il titolo si puo' guardare; altrimenti dov'e' (o dovrebbe essere) il file e cosa non va:
    {"where": 'G:\\Film\\Matrix.mkv', "disk": 'G:', "unplugged": True/False, "broken": True/False, "message": ...}"""
    there = os.path.isfile(r["path"])
    if there and r["id"] not in broken:
        return None
    where = where_is(r["path"])
    disk, root = disk_of(r["path"])
    unplugged = not there and bool(root) and not has_content(root)
    if there:
        msg = f"Il file è rovinato o incompleto: serve una copia nuova di {where}"
    elif unplugged:
        msg = f"Il disco {disk} non è collegato. Collegalo: il file dovrebbe trovarsi in {where}"
    else:
        msg = f"Il file non è al suo posto: dovrebbe trovarsi in {where}"
    return {"where": where, "disk": disk, "unplugged": unplugged, "broken": there, "message": msg}


def browse_path(raw):
    """Accetta solo percorsi dentro i dischi montati."""
    p = Path(os.path.normpath(raw)) if raw else HOST_ROOT
    if p != HOST_ROOT and HOST_ROOT not in p.parents:
        raise HTTPException(400, "Percorso non valido")
    return p


def drive_roots():
    """I dischi che il server vede adesso: le lettere di Windows (/host/c) e, sul
    Mac, i volumi (/host/Volumes/<nome>) e /host/Users."""
    out = []
    try:
        for d in sorted(HOST_ROOT.iterdir()):
            if d.name.lower() in HOST_SKIP or d.name.startswith(".") or not d.is_dir():
                continue
            if d.name == "Volumes":
                out += sorted(v for v in d.iterdir() if v.is_dir() and not v.name.startswith("."))
            else:
                out.append(d)
    except OSError:
        pass
    return out


def split_drive(path):
    """/host/g/Video/Film -> (/host/g, ("Video", "Film"))
    /host/Volumes/Disco/Film -> (/host/Volumes/Disco, ("Film",)). ValueError se fuori da /host."""
    parts = Path(path).relative_to(HOST_ROOT).parts
    n = 2 if parts and parts[0] == "Volumes" else 1
    if len(parts) < n:
        raise ValueError(path)
    return HOST_ROOT.joinpath(*parts[:n]), parts[n:]


def moved_folder(path):
    """Se la cartella non e' piu' dove era stata scelta, la cerca con lo stesso
    percorso dentro gli altri dischi collegati: su questo computer il disco puo'
    avere un'altra lettera (da G: a H:), un'altra maiuscola (G -> g) o essere un
    Mac (G:/Film -> /Volumes/Disco/Film). None se non la trova."""
    try:
        drive, rest = split_drive(path)
    except ValueError:
        return None
    if not rest:
        return None
    # Prima la stessa lettera scritta diversa, poi gli altri dischi
    for other in sorted(drive_roots(), key=lambda d: d.name.lower() != drive.name.lower()):
        if other == drive:
            continue
        candidate = other.joinpath(*rest)
        if has_content(candidate):
            return str(candidate)
    return None


def folder_from_input(raw):
    """Accetta sia un percorso di Windows (G:\\Video\\Film, anche tra virgolette,
    come lo copia Esplora risorse) sia quello interno (/host/G/Video/Film)."""
    raw = (raw or "").strip().strip('"').strip()
    if raw.startswith("\\\\"):
        raise HTTPException(400, "Le cartelle di rete non sono supportate: usa una cartella su un disco del PC")
    m = re.match(r"^([A-Za-z]):(?:[\\/]+(.*))?$", raw)
    if m:
        letter = m.group(1)
        drive = next((d for d in (HOST_ROOT / letter.upper(), HOST_ROOT / letter.lower()) if d.is_dir()), None)
        if drive is None:
            raise HTTPException(400, f"Il disco {letter.upper()}: non è collegato al server. "
                                     "Collegalo e riprova tra qualche secondo")
        rest = (m.group(2) or "").replace("\\", "/").strip("/")
        path = browse_path(str(drive / rest) if rest else str(drive))
    else:
        # Percorso del Mac (/Volumes/Disco/Film, /Users/...): sta sotto /host
        if raw.startswith("/") and raw != str(HOST_ROOT) and not raw.startswith(str(HOST_ROOT) + "/"):
            raw = str(HOST_ROOT) + raw
        path = browse_path(raw)
    if path == HOST_ROOT:
        raise HTTPException(400, "Scegli una cartella")
    if not path.is_dir():
        raise HTTPException(404, f"La cartella {display_path(path)} non esiste")
    return str(path)
