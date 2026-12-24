"""Le raccolte: crearle, cambiarle, guardarci dentro."""
import asyncio
import os
import re
import time
import urllib.error
from pathlib import Path

from fastapi import HTTPException

from accounts import CURRENT
from base import app, config, config_lock, db, JSON_BODY, save_config, VIDEO_EXT
from utenti import put_user_setting, watch_only
from dischi import (
    browse_path, display_path, drive_roots, folder_from_input, get_libraries, has_content, HOST_ROOT, HOST_SKIP,
    moved_folder)
from schede import tmdb
from catalogo import item_json, show_json
from scansione import scan_async
from sincronia import lib_changed, push_libraries


# ---- Prime raccolte: le cartelle con video trovate sui dischi ----------------------
# Chi ha appena installato il server non deve cercare le cartelle una per una: si
# guardano i dischi (pochi secondi al massimo) e si propongono le cartelle con video,
# gia' divise in film e serie. Si sceglie con una spunta (vedi «Scegli i tuoi video»).
SUGGEST_SKIP = {"windows", "program files", "program files (x86)", "programdata", "appdata", "$recycle.bin",
                "system volume information", "recovery", "perflogs", "msocache", "node_modules", ".git",
                "library", "applications", "system", "private", "cores", "bunkerplex", "data", "$windows.~bt",
                "$windows.~ws", "windows.old", "temp", "tmp", "cache", "steamapps", "xboxgames", "onedrivetemp"}
SUGGEST_MEDIA = re.compile(r"(film|movie|serie|series|tv|show|video|cartoni|anime|documentar|cinema|telefilm|plex|media)", re.I)
EPISODE_RE = re.compile(r"(?:^|[^a-z0-9])(?:s\d{1,2}[ ._-]?e\d{1,3}|\d{1,2}x\d{2,3})(?:[^0-9]|$)", re.I)
SUGGEST_TITLE = re.compile(r"(19|20)\d\d|s\d{1,2}e\d", re.I)     # «The Truman Show (1998)»: un titolo
SUGGEST_MIN = 30 * 1024 * 1024       # sotto: campioni, trailer, clip del telefono


def suggest_root(rel):
    """La cartella da proporre per un video (rel = parti del percorso dopo il disco):
    la prima con un nome da video (Film, Serie TV...), se no quella al primo livello
    (dentro Users/<nome> per le cartelle personali). () = il disco intero."""
    base = 2 if len(rel) > 2 and rel[0].lower() == "users" else 0
    best = None
    # La piu' interna tra le prime (Video/Serie TV -> Serie TV), non il titolo di un film
    for i in range(base, min(len(rel) - 1, base + 3)):
        if SUGGEST_MEDIA.search(rel[i]) and not SUGGEST_TITLE.search(rel[i]) and len(rel[i]) <= 24:
            best = i
    if best is not None:
        return rel[:best + 1]
    return rel[:base + 1] if len(rel) > base + 1 else rel[:base]


def suggest_folders(budget=8.0, max_dirs=40000):
    started, seen = time.time(), 0
    with config_lock:
        taken = [p for lib in config.get("libraries") or [] for p in lib.get("folders") or []]
    groups = {}
    for drive in drive_roots():
        stack = [(drive, ())]
        while stack and time.time() - started < budget and seen < max_dirs:
            d, rel = stack.pop()
            seen += 1
            try:
                with os.scandir(d) as it:
                    entries = list(it)
            except OSError:
                continue
            for e in entries:
                name = e.name
                if name.startswith((".", "$", "~")):
                    continue
                try:
                    if e.is_dir(follow_symlinks=False):
                        if name.lower() not in SUGGEST_SKIP and len(rel) < 8:
                            stack.append((Path(e.path), rel + (name,)))
                    elif Path(name).suffix.lower() in VIDEO_EXT and e.stat().st_size >= SUGGEST_MIN:
                        root = suggest_root(rel + (name,))
                        g = groups.setdefault((str(drive), root), {"n": 0, "ep": 0})
                        g["n"] += 1
                        if EPISODE_RE.search(name):
                            g["ep"] += 1
                except OSError:
                    continue
    out = []
    for (drive, root), g in groups.items():
        path = str(Path(drive).joinpath(*root))
        if g["n"] < 2 or any(path == t or path.startswith(t.rstrip("/") + "/") for t in taken):
            continue
        shows = g["ep"] * 2 > g["n"]
        label = root[-1] if root else display_path(drive)
        out.append({"path": path, "where": display_path(path), "count": g["n"], "kind": "shows" if shows else "movies",
                    "name": label if root and SUGGEST_MEDIA.search(label) else ("Serie TV" if shows else "Film")})
    out.sort(key=lambda x: -x["count"])
    return {"folders": out[:12]}


@app.get("/api/setup/suggest")
async def setup_suggest():
    u = CURRENT.get()
    if u is None or u.get("guest"):
        raise HTTPException(403, "Le raccolte le sceglie chi gestisce il server")
    return await asyncio.to_thread(suggest_folders)


# ---- Raccolte ----------------------------------------------------------------------

def _library(lib_id):
    """La raccolta dentro config (da usare tenendo config_lock)."""
    u = CURRENT.get()
    for lib in config["libraries"]:
        if lib["id"] == lib_id:
            if u is not None and lib.get("owner") != u["id"]:
                raise HTTPException(403, "Questa raccolta è di un altro account: può cambiarla solo lui")
            return lib
    raise HTTPException(404, "Raccolta non trovata")


def _clean_name(raw):
    name = re.sub(r"\s+", " ", str(raw or "")).strip()[:40]
    if not name:
        raise HTTPException(400, "Scrivi un nome per la raccolta")
    return name


def _named(name):
    """La raccolta di questo account che si chiama gia' cosi', se c'e' (da usare tenendo config_lock)."""
    u = CURRENT.get()
    return next((x for x in config["libraries"]
                 if x["name"].lower() == name.lower() and (u is None or x.get("owner") == u["id"])), None)


def _paths(raw):
    """Le cartelle chieste. Si guardano sul disco prima di prendere config_lock: uno che dorme ci mette
    secondi, e intanto aspetterebbe ogni richiesta."""
    return [folder_from_input(p) for p in ([raw] if isinstance(raw, str) else raw or [])]


def _add_folders(lib, paths):
    """Aggiunge cartelle a una raccolta (tutte o nessuna); restituisce quelle che non c'erano."""
    u = CURRENT.get()
    new = [p for p in dict.fromkeys(paths) if p not in lib["folders"]]
    for path in new:
        for other in config["libraries"]:
            if path in other["folders"]:
                if u is not None and other.get("owner") != u["id"]:
                    raise HTTPException(409, f"{display_path(path)} è già in una raccolta di un altro account "
                                             "di questo PC: chiedigli di condividerla")
                raise HTTPException(409, f"{display_path(path)} è già nella raccolta «{other['name']}»")
    lib["folders"] += new
    return [display_path(p) for p in new]


def folder_state(path):
    """Dove sta adesso una cartella della libreria."""
    online = has_content(Path(path))
    moved = None if online else moved_folder(path)
    return {"path": path, "display": display_path(path), "online": online,
            "moved_to": moved, "moved_display": display_path(moved) if moved else None}


@app.get("/api/libraries")
def libraries_list():
    con = db()
    try:
        files, movies = {}, {}
        for r in con.execute("SELECT library_id, path, kind FROM items"):
            files.setdefault(r["library_id"], []).append(r["path"])
            if r["kind"] == "movie":
                movies[r["library_id"]] = movies.get(r["library_id"], 0) + 1
        shows = {r[0]: r[1] for r in con.execute("SELECT library_id, COUNT(*) FROM shows GROUP BY library_id")}
    finally:
        con.close()
    out = []
    states = {}

    def state(p):   # una volta sola per cartella: ogni controllo tocca il disco
        if p not in states:
            states[p] = folder_state(p)
        return states[p]

    no_folders = watch_only(CURRENT.get())       # le cartelle del PC non sono cosa sua
    for lib in get_libraries():
        paths = files.get(lib["id"], [])
        out.append({
            "id": lib["id"], "name": lib["name"], "sync": lib.get("sync_id") or "",
            "mine": lib.get("mine", True), "shared": bool(lib.get("shared")),
            "movies": movies.get(lib["id"], 0), "shows": shows.get(lib["id"], 0),
            "folders": [] if no_folders else [dict(state(p), count=sum(1 for x in paths if x.startswith(p + "/")))
                                              for p in lib["folders"]],
            # cartelle della raccolta che stanno su un altro PC dell'account
            "missing": [m.get("display") or m.get("path") for m in lib.get("missing") or []],
        })
    return out


def slim(d):
    """Per le griglie e la ricerca: senza trama, frase di lancio e voti dell'FRC uno per uno, che si
    leggono solo nella scheda, e senza le voci vuote. L'elenco pesa la meta' e la TV lo legge prima."""
    if d["frc"]:
        d["frc"] = {"value": d["frc"]["value"]}
    return {k: v for k, v in d.items() if v is not None and k not in ("overview", "tagline")}


@app.get("/api/libraries/{lib_id}/items")
def library_items(lib_id: int):
    """Tutto il contenuto di una raccolta: film e serie insieme, gia' per titolo (l'ordine di
    partenza della pagina: a una TV lenta resta poco da spostare)."""
    con = db()
    try:
        out = [slim(item_json(r)) for r in con.execute(
            "SELECT * FROM items WHERE kind='movie' AND library_id=? ORDER BY title COLLATE NOCASE", (lib_id,))]
        return out + [slim(show_json(con, r)) for r in con.execute(
            "SELECT * FROM shows WHERE library_id=? ORDER BY title COLLATE NOCASE", (lib_id,)).fetchall()]
    finally:
        con.close()


@app.post("/api/libraries")
def libraries_create(body: dict = JSON_BODY):
    """Una raccolta nuova. Se ce n'e' gia' una con quel nome e' quella: la risposta puo' perdersi per
    strada, e chi preme «Crea» di nuovo non deve trovarsene due uguali."""
    name, paths = _clean_name(body.get("name")), _paths(body.get("folders"))
    get_libraries()
    u = CURRENT.get()
    with config_lock:
        lib = _named(name)
        already = lib is not None
        if not already:
            lib = {"id": max([x["id"] for x in config["libraries"]] + [0]) + 1, "name": name, "folders": []}
            if u is not None:
                lib["owner"] = u["id"]
        _add_folders(lib, paths)
        if not already:
            config["libraries"].append(lib)
            if u is not None:
                u["libs"].append(lib["id"])
        save_config()
    lib_changed()
    scan_async()
    return {"ok": True, "id": lib["id"], "name": lib["name"], "already": already}


@app.patch("/api/libraries/{lib_id}")
def libraries_rename(lib_id: int, body: dict = JSON_BODY):
    u = CURRENT.get()
    if u is not None and u.get("guest"):
        raise HTTPException(403, "Da questo profilo le raccolte non si cambiano")
    get_libraries()
    with config_lock:
        lib = _library(lib_id)
        if "name" in body:
            name = _clean_name(body.get("name"))
            if _named(name) not in (None, lib):
                raise HTTPException(409, f"C'è già una raccolta «{name}»")
            lib["name"] = name
        if "shared" in body:      # visibile anche agli altri account di questo PC
            lib["shared"] = bool(body.get("shared"))
        save_config()
    lib_changed()
    return {"ok": True}


@app.delete("/api/libraries/{lib_id}")
def libraries_delete(lib_id: int):
    """Qui e per le cartelle: togliere cio' che non c'e' piu' va bene (la risposta di prima si era persa)."""
    get_libraries()
    with config_lock:
        if any(x["id"] == lib_id for x in config["libraries"]):
            config["libraries"].remove(_library(lib_id))
            save_config()
    lib_changed()
    scan_async()   # i suoi titoli escono dal catalogo; i file sul disco non si toccano
    return {"ok": True}


@app.post("/api/libraries/{lib_id}/folders")
def libraries_add_folders(lib_id: int, body: dict = JSON_BODY):
    paths = _paths(body.get("paths") or body.get("path"))
    if not paths:
        raise HTTPException(400, "Nessuna cartella indicata")
    get_libraries()
    with config_lock:
        lib = _library(lib_id)
        added = _add_folders(lib, paths)
        if body.get("replace"):   # e' la cartella che sugli altri PC sta altrove: qui sta in questo posto
            lib["missing"] = [m for m in lib.get("missing") or [] if m.get("display") != body["replace"]]
        save_config()
    lib_changed()
    scan_async()
    return {"ok": True, "added": added}


@app.post("/api/libraries/{lib_id}/folders/remove")
def libraries_remove_folder(lib_id: int, body: dict = JSON_BODY):
    get_libraries()
    with config_lock:
        lib = _library(lib_id)
        if body.get("path") in lib["folders"]:
            lib["folders"].remove(body["path"])
            save_config()
    lib_changed()
    scan_async()
    return {"ok": True}


@app.post("/api/libraries/push-local")
def libraries_push_local():
    """Le raccolte dell'account diventano quelle di questo PC: si tolgono dall'account le
    cartelle che qui non ci sono e le raccolte che qui non hanno nessuna cartella. Visti,
    punti di ripresa e lista non cambiano."""
    u = CURRENT.get()
    if u is None or not u.get("linked"):
        raise HTTPException(400, "Serve un account per sincronizzare le raccolte")
    with config_lock:
        libs = config.get("libraries") or []
        for lib in list(libs):
            if lib.get("owner") != u["id"]:
                continue
            if lib.get("missing") and not lib["folders"]:
                libs.remove(lib)        # c'era solo su altri PC
                continue
            lib["missing"] = []
        save_config()
    push_libraries(u["id"])           # con l'ora di adesso: vince su quello che c'e' online
    return {"ok": True}


@app.post("/api/libraries/{lib_id}/missing/remove")
def libraries_remove_missing(lib_id: int, body: dict = JSON_BODY):
    """Toglie dalla raccolta (su tutti i PC dell'account) una cartella che su questo PC non c'e'."""
    get_libraries()
    with config_lock:
        lib = _library(lib_id)
        lib["missing"] = [m for m in lib.get("missing") or [] if m.get("display") != body.get("display")]
        save_config()
    lib_changed()
    return {"ok": True}


@app.post("/api/libraries/{lib_id}/folders/relocate")
def libraries_relocate_folder(lib_id: int, body: dict = JSON_BODY):
    """La cartella e' la stessa ma ha cambiato percorso (disco con un'altra
    lettera): si aggiorna il percorso senza perdere schede, visti e punti di ripresa."""
    old, new = body.get("path"), folder_from_input(body.get("to"))
    if not has_content(Path(new)):
        raise HTTPException(400, f"La cartella {display_path(new)} è vuota o non raggiungibile")
    get_libraries()
    with config_lock:
        lib = _library(lib_id)
        if old not in lib["folders"]:
            if new in lib["folders"]:
                return {"ok": True, "display": display_path(new)}
            raise HTTPException(404, "Cartella non trovata")
        for other in config["libraries"]:
            if new in other["folders"]:
                raise HTTPException(409, f"{display_path(new)} è già nella raccolta «{other['name']}»")
        con = db(raw=True)
        try:
            # OR REPLACE: se nel frattempo una scansione ha gia' letto il file nel
            # nuovo posto, vince la riga vecchia (ha scheda e visti).
            con.execute("UPDATE OR REPLACE items SET path = ? || substr(path, ?) "
                        "WHERE substr(path, 1, ?) = ?",
                        (new, len(old) + 1, len(old) + 1, old + "/"))
            con.commit()
        finally:
            con.close()
        lib["folders"][lib["folders"].index(old)] = new
        save_config()
    lib_changed()
    scan_async()
    return {"ok": True, "display": display_path(new)}


# ---- Cartelle del PC, lettura e impostazioni ---------------------------------------
HIDDEN_DIRS = {"system volume information", "config.msi", "recovery", "perflogs",
               "documents and settings", "msocache"}


@app.get("/api/browse")
def browse(path: str = ""):
    """Elenco delle sottocartelle, per scegliere una cartella dall'app."""
    p = browse_path(path)
    if not p.is_dir():
        raise HTTPException(404, "La cartella non esiste più")
    at_root = p == HOST_ROOT
    dirs, videos = [], 0
    try:
        entries = sorted(os.scandir(p), key=lambda e: e.name.lower())
    except OSError:
        raise HTTPException(403, "Non riesco a leggere questa cartella")
    for e in entries:
        try:
            if e.is_dir():
                if e.name.startswith((".", "$")) or e.name.lower() in HIDDEN_DIRS:
                    continue
                # In cima: niente cartelle di Docker Desktop e niente dischi staccati
                # (la loro lettera resta come cartella vuota finche' non tornano)
                if at_root and (e.name.lower() in HOST_SKIP or not has_content(Path(e.path))):
                    continue
                name = f"Disco {e.name.upper()}:" if at_root and len(e.name) == 1 else e.name
                dirs.append({"name": name, "path": e.path})
            elif os.path.splitext(e.name)[1].lower() in VIDEO_EXT:
                videos += 1
        except OSError:
            continue
    return {"path": str(p), "display": display_path(p), "root": at_root,
            "parent": None if at_root else str(p.parent), "dirs": dirs, "videos": videos}


@app.post("/api/scan")
def start_scan():
    scan_async()
    return {"ok": True}


@app.post("/api/settings")
def save_settings(body: dict = JSON_BODY):
    """Salva la chiave TMDB (dopo averla provata) e ricataloga cio' che manca."""
    key = (body.get("tmdb_key") or "").strip()
    if key:
        try:
            tmdb("/configuration", _key=key)
        except urllib.error.HTTPError as ex:
            raise HTTPException(400, "Chiave TMDB non valida" if ex.code == 401
                                else f"TMDB ha risposto con errore {ex.code}")
        except Exception:
            raise HTTPException(502, "Non riesco a contattare TMDB: controlla la connessione del PC")
    u = CURRENT.get()
    if u is not None:             # nell'account: arriva su tutti i PC dove entri
        put_user_setting(u["id"], "tmdb_key", key)
    else:
        with config_lock:
            config["tmdb_key"] = key
            save_config()
    con = db(raw=True)
    try:
        con.execute("UPDATE items SET meta_done=0 WHERE tmdb_id IS NULL")
        con.execute("UPDATE shows SET meta_done=0 WHERE tmdb_id IS NULL")
        con.commit()
    finally:
        con.close()
    scan_async()
    return {"ok": True}
