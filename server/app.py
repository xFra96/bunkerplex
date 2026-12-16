"""BunkerPlex - media server casalingo.

Scansiona le cartelle di Film e Serie TV, cataloga tutto in SQLite
(locandine, trama, anno, regista, generi, cast, voto da TMDB) e manda
i video in streaming.
"""
import asyncio
import calendar
import collections
import concurrent.futures
import datetime
import difflib
import gzip
import hashlib
import hmac
import http.client
import io
import ipaddress
import base64
import json
import math
import mimetypes
import os
import platform
import random
import re
import secrets
import shutil
import signal
import socket
import sqlite3
import ssl
import struct
import subprocess
import tarfile
import threading
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import zlib
import zipfile
from pathlib import Path

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Query, Request
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.staticfiles import StaticFiles

import contextvars

try:
    import pgs          # sottotitoli PGS dei Blu-ray letti come testo
except ImportError:     # file del programma incompleti: solo senza quella funzione
    pgs = None

import accounts
import backup
import cast
import sigle
import samsunginstall
import tvinstall
import updater
import migrazioni
from accounts import CURRENT

# Entrato offline senza account (PC dove nessun account e' mai entrato): tutto come prima degli account

VERSION = "1.2"
# Livello delle API che le app usano (/api/info "api"). Le app si aggiornano da
# sole dalle loro release e sanno qual e' il livello minimo che serve a loro
# (Releases.MIN_SERVER_API in app/android/comune): se il server e' piu' vecchio
# avvisano di aggiornarlo. Va alzato solo quando le API cambiano in un modo che
# le app vecchie o nuove devono sapere; aggiungere campi o rotte non conta.
API_LEVEL = 1
DATA = Path(os.environ.get("DATA_DIR", "/data"))
TMDB_LANG = os.environ.get("TMDB_LANG", "it-IT")
SCAN_INTERVAL_MIN = int(os.environ.get("SCAN_INTERVAL_MIN", "30") or 30)
# Ogni quanti secondi si guarda se nelle raccolte sono comparsi video nuovi (0 = mai:
# solo il controllo completo ogni SCAN_INTERVAL_MIN). Vedi watch_loop.
WATCH_INTERVAL_SEC = int(os.environ.get("WATCH_INTERVAL_SEC", "60") or 0)
FRESH_FILE_SEC = 60              # un video modificato da meno di cosi' si sta ancora copiando
SERVER_NAME = os.environ.get("SERVER_NAME", "BunkerPlex")

IMG = DATA / "images"
# Il catalogo (questa cartella) viaggia sul disco insieme ai video: "Installa
# BunkerPlex" ci mette un segnaposto prima di accendere il server. Se il
# segnaposto manca, il disco non e' collegato a Docker: invece di creare un
# catalogo vuoto da un'altra parte, il server si ferma e lo dice.
MARKER = DATA / ".bunkerplex"
DB_PATH = DATA / "bunkerplex.db"


def rename_old_catalog():
    """Fino alla versione di novembre 2026 segnaposto e database avevano il nome
    vecchio del progetto: si rinominano una volta, prima di aprire il catalogo."""
    old = "francoplex"     # il nome di prima
    pairs = [(DATA / f".{old}", MARKER)] + [
        (DATA / f"{old}.db{x}", DB_PATH.with_name(DB_PATH.name + x)) for x in ("", "-wal", "-shm")]
    if DB_PATH.exists():
        pairs = pairs[:1]          # catalogo gia' rinominato: il database vecchio non si tocca
    for src, dst in pairs:
        try:
            if src.exists() and not dst.exists():
                os.replace(src, dst)
            elif src.exists() and src.name.startswith("."):
                src.unlink()
        except OSError as ex:
            print("Rinomina del catalogo non riuscita:", src.name, repr(ex), flush=True)


rename_old_catalog()
# Un ripristino da backup preparato prima di riaccendere: si applica qui, prima di
# aprire il catalogo e leggere le impostazioni (vedi backup.py)
RESTORED = backup.apply_pending(DATA) if (DATA / backup.DB_NAME).exists() or (DATA / "ripristino").is_dir() else False


def data_problem():
    if os.environ.get("DATA_CHECK", "1") != "0" and not MARKER.is_file():
        return ("Il disco con il catalogo non è collegato al server. "
                "Collegalo: BunkerPlex riparte da solo. Se non succede, rilancia «Installa BunkerPlex».")
    try:
        IMG.mkdir(parents=True, exist_ok=True)
        test = DATA / ".scrittura"
        test.write_text("ok")
        test.unlink()
    except OSError:
        return ("Non riesco a scrivere nella cartella del catalogo. "
                "Rilancia «Installa BunkerPlex» sul computer.")
    return ""


DATA_PROBLEM = data_problem()
CONFIG_PATH = DATA / "config.json"
SUBS_DIR = DATA / "subs"            # sottotitoli scaricati da internet, uno per lingua e video
APK_PATH = Path(os.environ.get("APK_PATH", "/apk/BunkerPlex.apk"))

VIDEO_EXT = {".mp4", ".mkv", ".avi", ".mov", ".m4v", ".webm", ".ts", ".wmv",
             ".flv", ".mpg", ".mpeg", ".m2ts"}
SUB_EXT = {".srt", ".vtt"}
ART_EXT = (".jpg", ".jpeg", ".png", ".webp")
MIME = {".mkv": "video/x-matroska", ".mp4": "video/mp4", ".m4v": "video/mp4",
        ".webm": "video/webm", ".avi": "video/x-msvideo", ".mov": "video/quicktime",
        ".ts": "video/mp2t", ".m2ts": "video/mp2t"}


def load_config():
    try:
        return json.loads(CONFIG_PATH.read_text("utf-8"))
    except Exception:
        return {}


config = load_config()


def tmdb_key():
    """La chiave TMDB: quella dell'account che fa la richiesta; per le letture in
    sottofondo (o se l'account non ne ha) quella del PC o di un altro account."""
    u = CURRENT.get()
    own = user_setting(u["id"], "tmdb_key") if u else ""
    return (own or config.get("tmdb_key") or os.environ.get("TMDB_API_KEY", "")
            or any_user_setting("tmdb_key") or config.get("tmdb_shared") or "").strip()


def tmdb_shared_only():
    """Locandine e schede con la chiave comune del servizio (nessuna chiave propria)."""
    key = tmdb_key()
    return bool(key) and key == (config.get("tmdb_shared") or "")


def tmdb_shared_refresh():
    """La chiave TMDB comune dal servizio account (GET /server/tmdb, con la credenziale
    del server): chi installa un server ha subito locandine e schede, senza crearsi un
    account su themoviedb.org. Una chiave propria (Impostazioni) resta prima."""
    cred = server_cred()
    if not cred:
        return
    try:
        res = accounts.call("GET", "/server/tmdb", None, cred["secret"], 8)
    except Exception:
        return
    key = str(res.get("key") or "")
    if not re.fullmatch(r"[0-9a-f]{32}", key):
        key = ""
    subs_shared_store(res)
    with config_lock:
        if (config.get("tmdb_shared") or "") == key:
            return
        if key:
            config["tmdb_shared"] = key
        else:
            config.pop("tmdb_shared", None)
        save_config()
    if key:
        scan_async()          # i titoli senza scheda la prendono adesso


def subs_shared_store(res):
    """Chiavi comuni dei sottotitoli da internet (Subdl e OpenSubtitles), arrivate con
    quella TMDB: nessuno deve crearsi un account per scaricare i sottotitoli."""
    changed = False
    with config_lock:
        for name, conf_key in (("subdl", "subdl_shared"), ("opensubtitles", "os_shared")):
            v = str(res.get(name) or "").strip()
            if not re.fullmatch(r"[A-Za-z0-9_\-]{8,128}", v):
                v = ""
            if (config.get(conf_key) or "") != v:
                changed = True
                if v:
                    config[conf_key] = v
                else:
                    config.pop(conf_key, None)
        if changed:
            save_config()


def tmdb_shared_loop():
    while True:
        tmdb_shared_refresh()
        time.sleep(6 * 3600)


# --------------------------------------------------------------------------
# Cartelle della libreria (scelte dall'app, quante se ne vogliono)
# --------------------------------------------------------------------------

# I dischi del computer si vedono in sola lettura sotto /host, collegati una volta
# per tutte da "Installa BunkerPlex":
#   - Windows: /host/c, /host/g, ... (tutti i dischi che Docker Desktop vede; quelli
#     collegati dopo li aggiunge al volo l'aiutante strumenti/Agente.ps1);
#   - Mac: /host/Volumes/<nome disco> e /host/Users.
# Da li' l'app puo' sfogliare e scegliere le cartelle.
HOST_ROOT = Path(os.environ.get("HOST_ROOT", "/host"))
HIDDEN_DIRS = {"system volume information", "config.msi", "recovery", "perflogs",
               "documents and settings", "msocache"}
# Cartelle di servizio di Docker Desktop che stanno accanto ai dischi di Windows
HOST_SKIP = {"wsl", "wslg"}
config_lock = threading.Lock()


def save_config():
    # Prima su un file a parte, poi lo scambio: se il disco viene staccato a
    # meta' scrittura non resta un config.json troncato.
    tmp = CONFIG_PATH.with_suffix(".tmp")
    tmp.write_text(json.dumps(config, ensure_ascii=False, indent=1), "utf-8")
    os.replace(tmp, CONFIG_PATH)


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
    if u is not None and u.get("friend"):        # un amico: solo le raccolte di quel profilo
        out = [lib for lib in out if lib.get("owner") == u["id"]]
    elif u is not None and u.get("guest"):       # amico entrato qui: quelle del proprietario
        ids = set(u.get("libs") or [])
        out = [dict(lib, mine=False) for lib in out if lib["id"] in ids]
    elif u is not None:
        out = [lib for lib in out if lib.get("owner") == u["id"] or lib.get("shared")]
        if u.get("kids"):
            out = [lib for lib in out if lib.get("kids")]
        for lib in out:
            lib["mine"] = lib.get("owner") == u["id"]
    return out


def guest_libs():
    """Cosa vede un amico entrato qui come ospite: le raccolte del proprietario,
    se il proprietario le condivide con gli amici."""
    owner = server_owner()
    if owner is None or not friends_shared(owner):
        return []
    with config_lock:
        return [lib["id"] for lib in config.get("libraries") or [] if lib.get("owner") == owner]


def visible_libs(uid):
    with config_lock:
        return [lib["id"] for lib in config.get("libraries") or []
                if lib.get("owner") == uid or lib.get("shared")]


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


def missing_file(path):
    """None se il file c'e'; altrimenti dove dovrebbe trovarsi e perche' non si trova:
    {"where": 'G:\\Film\\Matrix.mkv', "disk": 'G:', "unplugged": True/False, "message": ...}"""
    if os.path.isfile(path):
        return None
    where = display_path(path)
    disk, root = disk_of(path)
    unplugged = bool(root) and not has_content(root)
    if unplugged:
        msg = f"Il disco {disk} non è collegato. Collegalo: il file dovrebbe trovarsi in {where}"
    else:
        msg = f"Il file non è al suo posto: dovrebbe trovarsi in {where}"
    return {"where": where, "disk": disk, "unplugged": unplugged, "message": msg}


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


def folder_state(path):
    """Dove sta adesso una cartella della libreria."""
    online = has_content(Path(path))
    moved = None if online else moved_folder(path)
    return {"path": path, "display": display_path(path), "online": online,
            "moved_to": moved, "moved_display": display_path(moved) if moved else None}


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


# --------------------------------------------------------------------------
# Database
# --------------------------------------------------------------------------

def db(raw=False):
    """Connessione al catalogo. Durante una richiesta di un account, 'items' e
    'shows' diventano viste che mostrano solo le sue raccolte e i suoi visti,
    punti di ripresa e lista (raw=True: le tabelle vere, per scrivere le schede)."""
    con = sqlite3.connect(DB_PATH, timeout=30)
    con.row_factory = sqlite3.Row
    try:
        con.execute("PRAGMA journal_mode=WAL")
    except sqlite3.OperationalError:
        # Alcuni dischi esterni non reggono la modalita' WAL: si usa quella classica
        con.execute("PRAGMA journal_mode=DELETE")
    u = None if raw else CURRENT.get()
    if u is not None:
        user_views(con, u)
    return con


STATE_COLS = {"items": ("position", "watched", "last_played", "fav"), "shows": ("fav",)}
_table_cols = {}


def user_views(con, u):
    """Viste temporanee con lo stesso nome delle tabelle: in SQLite quelle
    temporanee vincono, quindi tutte le letture del catalogo valgono per l'account."""
    uid = int(u.get("sid") or u["id"])
    libs = ",".join(str(int(x)) for x in u["libs"]) or "-1"
    cols = {}
    for table in ("items", "shows"):
        if table not in _table_cols:
            _table_cols[table] = [r[1] for r in con.execute(f"PRAGMA main.table_info({table})")]
        cols[table] = ", ".join(f"m.{c} AS {c}" for c in _table_cols[table] if c not in STATE_COLS[table])
    con.executescript(
        f"CREATE TEMP VIEW items AS SELECT {cols['items']}, COALESCE(u.position, 0) AS position, "
        f"COALESCE(u.watched, 0) AS watched, COALESCE(u.last_played, 0) AS last_played, "
        f"COALESCE(u.fav, 0) AS fav FROM main.items m LEFT JOIN main.user_items u "
        f"ON u.item_id = m.id AND u.user_id = {uid} WHERE m.library_id IN ({libs});"
        f"CREATE TEMP VIEW shows AS SELECT {cols['shows']}, COALESCE(u.fav, 0) AS fav "
        f"FROM main.shows m LEFT JOIN main.user_shows u ON u.show_id = m.id AND u.user_id = {uid} "
        f"WHERE m.library_id IN ({libs});")


def init_db():
    con = db()
    con.executescript("""
    CREATE TABLE IF NOT EXISTS shows(
        id INTEGER PRIMARY KEY, folder TEXT UNIQUE, title TEXT, original_title TEXT,
        year INT, overview TEXT, poster TEXT, backdrop TEXT, tmdb_id INT,
        genres TEXT, director TEXT, actors TEXT, rating REAL,
        meta_done INT DEFAULT 0, added_at REAL);
    CREATE TABLE IF NOT EXISTS items(
        id INTEGER PRIMARY KEY, kind TEXT, path TEXT UNIQUE, show_id INT,
        season INT, episode INT, title TEXT, original_title TEXT, year INT,
        overview TEXT, tagline TEXT, poster TEXT, backdrop TEXT, tmdb_id INT,
        genres TEXT, director TEXT, actors TEXT, rating REAL,
        duration REAL, size INT, vcodec TEXT, acodec TEXT, pix TEXT,
        width INT, height INT, added_at REAL, meta_done INT DEFAULT 0,
        position REAL DEFAULT 0, watched INT DEFAULT 0, last_played REAL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS items_show ON items(show_id, season, episode);
    CREATE TABLE IF NOT EXISTS aliases(key TEXT PRIMARY KEY, show_id INT);
    CREATE TABLE IF NOT EXISTS collections(
        id INTEGER PRIMARY KEY, name TEXT, overview TEXT, poster TEXT, backdrop TEXT,
        parts TEXT, updated REAL);
    -- Titoli degli amici: visto e punto di ripresa restano qui (sul server dell'amico non si scrive nulla)
    CREATE TABLE IF NOT EXISTS friend_state(
        friend INT, item INT, show INT, position REAL DEFAULT 0, watched INT DEFAULT 0,
        last_played REAL DEFAULT 0, PRIMARY KEY(friend, item));
    -- Amici registrati su questo server (chi puo' guardare le raccolte da fuori) e i loro gettoni
    CREATE TABLE IF NOT EXISTS accounts(
        id INTEGER PRIMARY KEY, name TEXT UNIQUE COLLATE NOCASE, salt BLOB, hash BLOB,
        approved INT DEFAULT 0, created REAL, last_seen REAL DEFAULT 0,
        back_url TEXT, back_token TEXT);
    CREATE TABLE IF NOT EXISTS share_sessions(token TEXT PRIMARY KEY, account INT, created REAL);
    -- Account di chi usa questo PC (copia locale di quelli del servizio account)
    CREATE TABLE IF NOT EXISTS users(
        id INTEGER PRIMARY KEY, cloud_id INT UNIQUE, name TEXT COLLATE NOCASE, admin INT DEFAULT 0,
        must_change INT DEFAULT 0, token TEXT, vsalt TEXT, vcheck TEXT, state_rev INT DEFAULT 0,
        tv_quick INT DEFAULT 1, created REAL, last_login REAL);
    CREATE TABLE IF NOT EXISTS user_sessions(
        token TEXT PRIMARY KEY, user_id INT, device TEXT, created REAL, last_seen REAL);
    -- Profili dentro un account («Chi guarda?» dopo il login): ognuno con i suoi visti,
    -- punti di ripresa e lista. In user_items / user_shows stanno con user_id = -id
    CREATE TABLE IF NOT EXISTS profiles(
        id INTEGER PRIMARY KEY, user_id INT, name TEXT COLLATE NOCASE, created REAL);
    -- Visti, punti di ripresa e lista di ogni account. dirty: da mandare al servizio
    CREATE TABLE IF NOT EXISTS user_items(
        user_id INT, item_id INT, position REAL DEFAULT 0, watched INT DEFAULT 0,
        last_played REAL DEFAULT 0, fav REAL DEFAULT 0, t REAL DEFAULT 0, dirty INT DEFAULT 0,
        PRIMARY KEY(user_id, item_id));
    CREATE TABLE IF NOT EXISTS user_shows(
        user_id INT, show_id INT, fav REAL DEFAULT 0, t REAL DEFAULT 0, dirty INT DEFAULT 0,
        PRIMARY KEY(user_id, show_id));
    CREATE TABLE IF NOT EXISTS user_settings(
        user_id INT, k TEXT, v TEXT, t REAL, dirty INT DEFAULT 0, PRIMARY KEY(user_id, k));
    -- Ultima copia dei visti dal servizio (per titolo TMDB): vale anche per i titoli
    -- che su questo PC arrivano dopo
    CREATE TABLE IF NOT EXISTS cloud_state(
        user_id INT, k TEXT, kind TEXT, a INT, b INT, c INT, pos REAL, w INT, fav REAL, lp REAL, t REAL,
        PRIMARY KEY(user_id, k));
    CREATE INDEX IF NOT EXISTS cloud_state_a ON cloud_state(user_id, kind, a);
    -- Consigli «Perche' hai visto…»: i titoli che TMDB consiglia per un titolo (k = m<id>/s<id>)
    CREATE TABLE IF NOT EXISTS recs_cache(k TEXT PRIMARY KEY, title TEXT, data TEXT, t REAL);
    -- Avvisi da mandare al servizio account (notifiche su telefoni e tablet): partono
    -- alla prossima sincronizzazione, anche se intanto mancava Internet
    -- Uscite gia' segnalate (episodi e film delle saghe, vedi releases_check)
    CREATE TABLE IF NOT EXISTS release_alerts(k TEXT PRIMARY KEY, t REAL);
    CREATE TABLE IF NOT EXISTS notice_out(
        id INTEGER PRIMARY KEY, user_id INT, body TEXT, t REAL);
    -- Titoli nuovi in attesa di avviso: si raccolgono finche' i file smettono di arrivare
    -- (una stagione copiata un po' alla volta = un avviso solo, vedi flush_new_titles)
    CREATE TABLE IF NOT EXISTS notice_wait(item_id INTEGER PRIMARY KEY, user_id INT, t REAL);
    -- Titoli gia' passati dal catalogo, anche se poi tolti (m:<tmdb>, e:<serie>:<s>:<e>,
    -- f:<nome file>): un titolo riletto (disco sostituito, nuova scansione) non e' una novita'
    CREATE TABLE IF NOT EXISTS seen_titles(k TEXT PRIMARY KEY, t REAL);
    -- (la copia del catalogo nell'account non c'e' piu': il catalogo resta sui dischi)
    DROP TABLE IF EXISTS cloud_catalog;
    """)
    # library_id: la raccolta a cui appartiene il titolo (aggiunta in un secondo momento)
    # collection_id: la saga TMDB di cui il film fa parte (id della tabella collections);
    # coll_done: 1 quando si e' gia' controllato se il film appartiene a una saga.
    # fav: "La mia lista". 0 = no, altrimenti il momento in cui il titolo e' stato aggiunto.
    for table, column in (("items", "library_id INT"), ("shows", "library_id INT"),
                          ("items", "collection_id INT"), ("items", "coll_done INT DEFAULT 0"),
                          ("items", "fav REAL DEFAULT 0"), ("shows", "fav REAL DEFAULT 0"),
                          # people: il cast con ruolo e foto (JSON). NULL = ancora da scaricare.
                          ("items", "people TEXT"), ("shows", "people TEXT"),
                          # back_pin: impronta del certificato dell'amico che ha mandato la richiesta
                          ("accounts", "back_pin TEXT"),
                          # offline_since: modifiche fatte offline, da mandare o scartare al rientro
                          ("users", "offline_since REAL DEFAULT 0"), ("users", "last_sync REAL DEFAULT 0"),
                          # offline: entrato senza password perche' il servizio account non rispondeva
                          ("user_sessions", "offline INT DEFAULT 0"),
                          # Aggiornamento delle schede (vedi plan_refresh): meta_at = ultima volta
                          # che si e' chiesto a TMDB, meta_tries = tentativi andati a vuoto,
                          # released / status / next_air / last_air = date per decidere quando ricontrollare
                          ("items", "meta_at REAL"), ("items", "meta_tries INT DEFAULT 0"),
                          ("items", "released TEXT"),
                          ("shows", "meta_at REAL"), ("shows", "meta_tries INT DEFAULT 0"),
                          ("shows", "status TEXT"), ("shows", "next_air TEXT"), ("shows", "last_air TEXT"),
                          # Amici entrati con l'account (vedi share_ticket): cloud_from = il suo
                          # account, profile = il profilo di qui che lo ha come amico (vede solo
                          # le raccolte di quel profilo). NULL: vecchio collegamento con password
                          ("accounts", "cloud_from INT"), ("accounts", "profile INT"),
                          # manual = quando la scheda e' stata scelta a mano con «Correggi scheda»
                          # (0: trovata da sola). fp, catalog_rev, catalog_at: della vecchia copia
                          # del catalogo nell'account, non piu' usati
                          ("items", "fp TEXT"), ("items", "manual REAL DEFAULT 0"),
                          ("shows", "manual REAL DEFAULT 0"),
                          ("users", "catalog_rev INT DEFAULT 0"), ("users", "catalog_at REAL DEFAULT 0"),
                          # Sigle degli episodi (vedi sigle_loop), in secondi: intro_s / intro_e = sigla
                          # iniziale, credits_s = inizio della sigla finale; marks_v = versione del
                          # riconoscimento con cui l'episodio e' stato guardato (0: ancora da fare)
                          ("items", "intro_s REAL"), ("items", "intro_e REAL"), ("items", "credits_s REAL"),
                          ("items", "marks_v INT DEFAULT 0"),
                          # Riassunto «Nelle puntate precedenti» (vedi sigle_recap); recap_v come marks_v
                          ("items", "recap_s REAL"), ("items", "recap_e REAL"),
                          ("items", "recap_v INT DEFAULT 0"),
                          # Fotogrammi al secondo del video: l'app TV porta lo schermo alla stessa
                          # frequenza (dall'MKV il player non li legge). NULL: ancora da misurare
                          ("items", "fps REAL"),
                          # Email dell'account Google collegato all'account («Entra con Google»)
                          ("users", "google TEXT"),
                          # Email con cui l'account entra (al posto del nome utente)
                          ("users", "email TEXT"),
                          # 1 = disattivato dall'amministratore (da Amministrazione): qui non si entra
                          ("users", "disabled INT DEFAULT 0"),
                          # 1 = amico del proprietario: entra su questo server come ospite e vede
                          # le raccolte del proprietario (solo finche' restano amici)
                          ("users", "guest INT DEFAULT 0"),
                          # Il profilo scelto su questo dispositivo: NULL = ancora da scegliere,
                          # 0 = quello principale (l'account), altrimenti l'id in profiles
                          ("user_sessions", "profile INT"),
                          # 1 = entrato senza password dalla rete di casa mentre mancava Internet
                          # (vedi auth_home): vale solo finche' la rete non torna
                          ("user_sessions", "home INT DEFAULT 0"),
                          # Id IMDb della scheda (tt...), da TMDB o dai nomi / file .nfo
                          ("items", "imdb_id TEXT"), ("shows", "imdb_id TEXT"),
                          # Voto IMDb e numero di voti (vedi imdb_ratings), NULL = non ancora letto
                          ("items", "imdb_rating REAL"), ("items", "imdb_votes INT"),
                          ("shows", "imdb_rating REAL"), ("shows", "imdb_votes INT"),
                          # Locandina TMDB scelta a mano con «Cambia locandina» (percorso TMDB):
                          # gli aggiornamenti della scheda la tengono
                          ("items", "poster_pick TEXT"), ("shows", "poster_pick TEXT"),
                          # Profili nel servizio account (vedi sync_profiles): cloud_pid = id del
                          # profilo nell'account, state_rev = contatore dei suoi visti; avatar, colore,
                          # kids (solo raccolte per bambini), pin (1 = chiede il PIN)
                          ("profiles", "cloud_pid INT"), ("profiles", "avatar TEXT"), ("profiles", "color TEXT"),
                          ("profiles", "kids INT DEFAULT 0"), ("profiles", "pin INT DEFAULT 0"),
                          ("profiles", "state_rev INT DEFAULT 0"),
                          # Il profilo principale dell'account (id 0): nome, avatar, colore, PIN
                          ("users", "p_name TEXT"), ("users", "p_avatar TEXT"), ("users", "p_color TEXT"),
                          ("users", "p_pin INT DEFAULT 0"),
                          # FRC Meter 0-100 (vedi frc_index), NULL = non ancora calcolato;
                          # frc_parts = i voti 0-10 dei singoli criteri (JSON)
                          ("items", "frc INT"), ("items", "frc_parts TEXT"),
                          ("shows", "frc INT"), ("shows", "frc_parts TEXT"),
                          # Per i filtri delle raccolte (vedi tracks_fill): hdr = '' (niente),
                          # 'HDR10', 'HLG', 'DV' (anche 'DV,HDR10'); lingue audio e sottotitoli del
                          # file come codici ISO separati da virgole. NULL = file non ancora letto
                          ("items", "hdr TEXT"), ("items", "alangs TEXT"), ("items", "slangs TEXT")):
        if column.split()[0] not in {r[1] for r in con.execute(f"PRAGMA table_info({table})")}:
            con.execute(f"ALTER TABLE {table} ADD COLUMN {column}")
    con.execute("CREATE INDEX IF NOT EXISTS items_collection ON items(collection_id)")
    con.execute("CREATE INDEX IF NOT EXISTS items_tmdb ON items(tmdb_id)")
    con.execute("CREATE INDEX IF NOT EXISTS items_fp ON items(fp)")
    con.execute("CREATE INDEX IF NOT EXISTS shows_tmdb ON shows(tmdb_id)")
    con.commit()
    con.close()


# --------------------------------------------------------------------------
# Lettura dei nomi dei file
# --------------------------------------------------------------------------

JUNK = re.compile(
    r"\b(2160p|1080p|1080i|720p|576p|480p|4k|uhd|hdr10|hdr|bluray|blu-ray|brrip|"
    r"bdrip|bdremux|remux|webrip|web-dl|webdl|hdtv|dvdrip|dvd|x264|x265|h264|h265|"
    r"hevc|avc|xvid|divx|aac|ac3|eac3|dts|ddp?5 ?1|10bit|ita|eng|multi|subs?|"
    r"extended|remastered|proper|repack|unrated)\b.*", re.I)
YEAR = re.compile(r"(?<!\d)((?:19|20)\d{2})(?!\d)")
EP_PATTERNS = [re.compile(r"[Ss](\d{1,2})[\s._-]*[Ee](\d{1,3})"),
               re.compile(r"(?<!\d)(\d{1,2})x(\d{2,3})(?!\d)"),
               # 'House of Cards - S01 - 01 - Capitolo 1': stagione ed episodio separati da un trattino
               re.compile(r"(?<![A-Za-z0-9])[Ss](\d{1,2})[\s._]*-[\s._]*(\d{1,3})(?!\d)")]
SEASON_DIR = re.compile(r"^(?:(?:season|stagione|staffel|serie|s)\s*(\d{1,2})|"
                        r"(\d{1,2})\s*(?:\^|a|°|ª|st|nd|rd|th)?\s*(?:season|stagione|staffel|serie)|"
                        r"specials?|speciali)$", re.I)
# Id IMDb nel nome di un file o di una cartella ('Film {imdb-tt0111161}', '[tt0111161]')
# o dentro un file .nfo (Kodi, Plex, Jellyfin): e' la chiave piu' sicura per abbinare la scheda
IMDB_ID = re.compile(r"(?<![a-z0-9])(tt\d{7,9})(?!\d)", re.I)
SEASON_TAIL = re.compile(r"\s+(?:s\d{1,2}|(?:season|stagione|staffel|serie)\s*\d{1,2}|complet[ae])\b.*$", re.I)
EP_WORD = re.compile(r"(?:^|[\s._\-\[(])(?:ep|episodio|episode|puntata)[\s._-]*(\d{1,3})(?!\d)", re.I)


def clean(s):
    s = re.sub(r"\[[^\]]*\]|\{[^}]*\}", " ", s)
    s = IMDB_ID.sub(" ", s)
    s = re.sub(r"[._]+", " ", s)
    return re.sub(r"\s+", " ", s).strip(" -")


JUNK_STRONG = re.compile(
    r"\b(2160p|1080p|1080i|720p|576p|480p|4k|uhd|hdr10|hdr|bluray|blu-ray|brrip|bdrip|"
    r"bdremux|remux|webrip|web-dl|webdl|hdtv|dvdrip|x264|x265|h264|h265|hevc|xvid|divx|"
    r"aac|ac3|eac3|dts|10bit)\b.*", re.I)


LEADING_YEAR = re.compile(r"^\s*[\[(]((?:19|20)\d{2})[\])]\s*[-.]?\s*")


def parse_title(name):
    """'Il.Padrino.1972.1080p.BluRay' -> ('Il Padrino', 1972)
    'Blade Runner 2049 (2017)'     -> ('Blade Runner 2049', 2017)
    '[1999] Eyes Wide Shut [1080p] (by.tizio)' -> ('Eyes Wide Shut', 1999)"""
    lead = LEADING_YEAR.match(name)
    name = re.sub(r"\(\s*by[\s.][^)]*\)?", " ", name[lead.end():] if lead else name, flags=re.I)
    s = clean(name)
    if lead and not YEAR.search(s):
        title = re.sub(r"[\s(\[\-]+$", "", JUNK.sub("", s)).strip()
        return (title or s), int(lead.group(1))
    tags = JUNK_STRONG.search(s)
    limit = time.localtime().tm_year + 1
    years = [m for m in YEAR.finditer(s) if m.start() > 0 and int(m.group(1)) <= limit]
    before_tags = [m for m in years if not tags or m.start() < tags.start()]
    years = before_tags or years
    # L'anno tra parentesi vince; altrimenti l'ultimo (il titolo puo' contenere un numero simile)
    in_brackets = [m for m in years if s[m.start() - 1] in "(["]
    m = in_brackets[-1] if in_brackets else (years[-1] if years else None)
    if m:
        title, year = JUNK_STRONG.sub("", s[:m.start()]), int(m.group(1))
    else:
        title, year = JUNK.sub("", s), None
    title = re.sub(r"[\s(\[\-]+$", "", title).strip()
    # 'High Noon (Zinnemann, Fred 1952' -> 'High Noon': la parentesi rimasta aperta conteneva l'anno
    title = re.sub(r"\s*\([^)]*$", "", title).strip(" -") or title
    return (title or s), year


def show_key(title):
    """Chiave che riunisce gli episodi della stessa serie anche se stanno in
    cartelle diverse: 'Breaking.Bad' e 'Breaking Bad' sono la stessa cosa."""
    plain = unicodedata.normalize("NFD", title.lower())
    return "show:" + re.sub(r"[^a-z0-9]+", "", plain)


def numbered_siblings(folder, cache):
    """Quanti video della cartella hanno 'Episodio N' / 'Ep N' nel nome."""
    key = str(folder)
    if key not in cache:
        try:
            cache[key] = sum(1 for f in os.scandir(folder)
                             if os.path.splitext(f.name)[1].lower() in VIDEO_EXT
                             and EP_WORD.search(os.path.splitext(f.name)[0]))
        except OSError:
            cache[key] = 0
    return cache[key]


SEQUENCE = re.compile(r"^(.*?)(?<!\d)(\d{1,4})(?!\d)")
SEQ_WORD = re.compile(r"(?:\b(?:ep|episodio|episode|puntata|parte|part|vol|n|nr)\.?)$", re.I)


SERIES_DIR = re.compile(r"\b(?:serie|series|tv|telefilm|shows?|anime|miniserie|miniseries|sceneggiati?)\b", re.I)


def numbered_series(folder, cache, max_minutes=55):
    """Riconosce le serie numerate senza S01E01: almeno tre file della stessa
    cartella con lo stesso nome seguito da un numero ('Dragon Ball 001 ...',
    'Dragon Ball 002 ...'). Per non scambiare una saga di film ('Rocky 1, 2, 3')
    per una serie, guarda anche la durata: gli episodi durano meno di 55 minuti
    ('max_minutes': di piu' se la cartella e' dichiaratamente di serie, perche'
    le miniserie come Band of Brothers hanno puntate di oltre un'ora).
    Restituisce {nome file: (serie, numero, resto del nome)}."""
    key = f"seq{max_minutes}:{folder}"
    if key in cache:
        return cache[key]
    groups = {}
    try:
        names = sorted(f.name for f in os.scandir(folder)
                       if os.path.splitext(f.name)[1].lower() in VIDEO_EXT)
    except OSError:
        names = []
    for name in names:
        text = clean(os.path.splitext(name)[0])
        m = SEQUENCE.match(text)
        if not m or EXTRA_FILE.search(text):
            continue
        number = int(m.group(2))
        if len(m.group(2)) == 4 and 1900 <= number <= 2100:    # e' un anno, non un numero di episodio
            continue
        prefix = SEQ_WORD.sub("", m.group(1).strip(" -#")).strip(" -#")
        groups.setdefault(show_key(prefix), []).append((name, prefix, number, text[m.end():]))
    result = {}
    for group in groups.values():
        if len(group) < 3 or len({g[2] for g in group}) < 3:
            continue
        lengths = [probe(os.path.join(str(folder), g[0]))["duration"] for g in group[:2]]
        if all(0 < d < max_minutes * 60 for d in lengths):
            for name, prefix, number, rest in group:
                result[name] = (prefix, number, rest)
    cache[key] = result
    return result


def classify(path, root, cache):
    """Capisce da solo se un file e' un film o un episodio.
    Film -> None.  Episodio -> (serie, anno, stagione, episodio, titolo episodio).

    E' un episodio se il nome contiene S01E02 o 1x02, se sta dentro una cartella
    'Stagione N' / 'Season N', oppure se si chiama 'Episodio N' insieme ad
    almeno altri due file della stessa cartella (e non ha un anno nel nome:
    'Star Wars Episodio 1 (1999)' resta un film)."""
    name = path.stem
    folders = path.relative_to(root).parts[:-1]
    season_dir = None
    for part in folders:
        m = SEASON_DIR.match(clean(part))
        if m:
            n = m.group(1) or m.group(2)
            season_dir = int(n) if n else 0

    title = year = ep_title = None
    for rx in EP_PATTERNS:
        m = rx.search(name)
        if m:
            season, episode = int(m.group(1)), int(m.group(2))
            ep_title = JUNK.sub("", clean(name[m.end():])).strip(" -") or None
            if clean(name[:m.start()]):
                title, year = parse_title(name[:m.start()])
            break
    else:
        m = EP_WORD.search(name)
        if m and (season_dir is not None or
                  (not YEAR.search(name) and numbered_siblings(path.parent, cache) >= 3)):
            season, episode = (season_dir if season_dir is not None else 1), int(m.group(1))
            if clean(name[:m.start()]):
                title, year = parse_title(name[:m.start()])
        elif season_dir is not None:
            season = season_dir
            m = re.search(r"(?<!\d)(\d{1,3})(?!\d)", name)
            episode = int(m.group(1)) if m else 0
        else:
            # In una cartella di serie ('Serie TV/...') le puntate possono durare di piu'
            in_series = any(SERIES_DIR.search(clean(p)) for p in (root.name,) + folders)
            numbered = numbered_series(path.parent, cache, 100 if in_series else 55).get(path.name)
            if not numbered:
                return None
            season, episode = 1, numbered[1]
            ep_title = JUNK.sub("", numbered[2]).strip(" -") or None
            if numbered[0]:
                title, year = parse_title(numbered[0])

    if not title:
        # Il nome della serie viene dalla cartella piu' vicina che non sia "Stagione N"
        for part in reversed(folders):
            if SEASON_DIR.match(clean(part)):
                continue
            title, year = parse_title(part)
            title = SEASON_TAIL.sub("", title).strip(" -") or title
            break
        else:
            title, year = parse_title(root.name)
    else:
        # Il nome del file non ha l'anno, ma la cartella della stessa serie si':
        # 'Dragon Ball (1986) 1080p/Dragon Ball 1x001.mkv' -> anno 1986.
        # Distingue serie omonime (Dragon Ball del 1986 da Dragon Ball Z del 1989).
        # Se il nome nel file ha un errore di battitura rispetto alla cartella
        # ('True Detective/True.Detectives.S02E01'), vale quello della cartella:
        # altrimenti la stagione finisce in una serie a parte, abbinata a un'altra.
        for t, y in folder_titles(folders):
            if show_key(t) == show_key(title):
                year = year or y
                break
            if typo_of(title, t):
                title, year = t, year or y
                break
    return (title.strip(" -") or title), year, season, episode, ep_title


def typo_of(a, b):
    """'True Detectives' e 'True Detective': stesso numero di parole e una sola
    parola appena diversa (non un numero). 'Dragon Ball Z' e 'Dragon Ball' no."""
    wa, wb = norm_title(a).split(), norm_title(b).split()
    if len(wa) != len(wb) or wa == wb:
        return False
    diff = [(x, y) for x, y in zip(wa, wb) if x != y]
    if len(diff) != 1:
        return False
    x, y = diff[0]
    return (min(len(x), len(y)) >= 4 and not re.search(r"\d", x + y)
            and difflib.SequenceMatcher(None, x, y).ratio() >= 0.8)


def folder_titles(folders):
    """(titolo, anno) delle cartelle che contengono un video, dalla piu' vicina,
    saltando quelle tipo 'Stagione 2'."""
    out = []
    for part in reversed(folders):
        if SEASON_DIR.match(clean(part)):
            continue
        t, y = parse_title(part)
        t = SEASON_TAIL.sub("", t).strip(" -") or t
        if t and (t, y) not in out:
            out.append((t, y))
    return out


# Contenuti speciali, trailer e spezzoni di prova: non vanno in catalogo
EXTRA_DIRS = {"extra", "extras", "featurette", "featurettes", "bonus", "bonus features",
              "trailer", "trailers", "behind the scenes", "deleted scenes", "interviews",
              "sample", "samples", "contenuti speciali", "contenuti extra", "dietro le quinte"}
EXTRA_FILE = re.compile(
    r"^(?:extras?|trailer|sample|featurette|bonus)\s*[-_.:]\s*\S"
    r"|[-_. ](?:trailer|sample|featurette)$|\bsample\b", re.I)


def walk_videos(root, exclude=()):
    """Tutti i video sotto 'root'. 'exclude': sottocartelle che appartengono a
    un'altra cartella della libreria (es. le Serie dentro la cartella Video)."""
    for base, dirs, files in os.walk(root, followlinks=True):
        dirs[:] = sorted(d for d in dirs if not d.startswith((".", "@", "$"))
                         and d.lower() not in EXTRA_DIRS
                         and os.path.join(base, d) not in exclude)
        for f in sorted(files):
            p = Path(base) / f
            if p.suffix.lower() in VIDEO_EXT and not f.startswith("."):
                if EXTRA_FILE.search(p.stem):
                    continue
                yield p


def local_art(video=None, folder=None):
    """Locandina salvata accanto al video (poster.jpg, folder.jpg, <nome>.jpg...)."""
    names = []
    if video is not None:
        names += [(video.parent, video.stem + suffix) for suffix in ("-poster", ".poster", "")]
    if folder is not None:
        names += [(folder, n) for n in ("poster", "folder", "cover", "locandina")]
    for base, stem in names:
        for ext in ART_EXT:
            f = base / (stem + ext)
            if f.is_file():
                return f
    return None


def store_local_art(src, prefix, row_id):
    name = f"local_{prefix}{row_id}{src.suffix.lower()}"
    try:
        shutil.copyfile(src, IMG / name)
        return name
    except OSError:
        return None


# --------------------------------------------------------------------------
# TMDB
# --------------------------------------------------------------------------

def tmdb(path, _key=None, **params):
    key = _key or tmdb_key()
    params.setdefault("language", TMDB_LANG)
    headers = {"accept": "application/json", "User-Agent": "media-server"}
    if len(key) > 40:
        headers["Authorization"] = "Bearer " + key
    else:
        params["api_key"] = key
    url = "https://api.themoviedb.org/3" + path + "?" + urllib.parse.urlencode(params)
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=15) as r:
        return json.load(r)


def fetch_image(tmdb_path, size):
    if not tmdb_path:
        return None
    name = size + "_" + tmdb_path.strip("/").replace("/", "_")
    target = IMG / name
    if not target.exists():
        try:
            req = urllib.request.Request(
                f"https://image.tmdb.org/t/p/{size}{tmdb_path}",
                headers={"User-Agent": "media-server"})
            with urllib.request.urlopen(req, timeout=20) as r:
                target.write_bytes(r.read())
        except Exception:
            return None
    return name


def cast_people(credits):
    """I primi interpreti di un film o di una serie, con ruolo e foto (scaricata
    una volta sola: lo stesso attore serve a tutti i suoi titoli)."""
    out = []
    for c in (credits or {}).get("cast", [])[:8]:
        if c.get("name"):
            out.append({"name": c["name"], "role": c.get("character") or "",
                        "photo": fetch_image(c.get("profile_path"), "w185")})
    return json.dumps(out, ensure_ascii=False)


# --------------------------------------------------------------------------
# FRC Meter: quanto un film o una serie e' "romantico/leggero", da 0 a 100
# --------------------------------------------------------------------------
# Sette criteri, ognuno da 0 a 10, letti dai dati TMDB (generi, parole chiave,
# sesso dei primi interpreti, divieto d'eta'); poi i positivi danno il voto e i negativi lo abbassano.
# Le parole chiave TMDB sono sempre in inglese, i generi si leggono per id.

# Il voto nasce solo dai criteri "positivi" (amore, donne, musical, poca azione);
# quelli "negativi" (erotismo, bromance, violenza) lo possono solo abbassare.
# Cosi' un film senza amore e senza donne resta basso anche se non e' violento.
FRC_PLUS = {"amore": 25, "donne": 20, "musical": 15, "poca_azione": 15, "valori": 10, "non_capolavoro": 15}
FRC_MINUS = {"niente_erotismo": 40, "niente_violenza": 40, "niente_bromance": 20}
FRC_VERSION = 7       # sale quando cambia il calcolo: i voti si rifanno da soli

_G_ACTION, _G_ADVENTURE, _G_CRIME, _G_HORROR = 28, 12, 80, 27
_G_MUSIC, _G_ROMANCE, _G_THRILLER, _G_WAR, _G_WESTERN = 10402, 10749, 53, 10752, 37
_G_TV_ACTION, _G_TV_SOAP, _G_TV_WAR = 10759, 10766, 10768


def _frc_re(words):
    return re.compile(r"\b(?:" + "|".join(words) + r")\b", re.I)


FRC_LOVE = _frc_re(["love", "love affair", "romance", "interspecies romance", "romantic", "romcom", "wedding", "marriage", "lovers?",
                    "dating", "first love", "love triangle", "boyfriend", "girlfriend", "kiss",
                    "marriage proposal", "honeymoon", "soulmates?", "couple", "relationship"])
FRC_ACTION = _frc_re(["martial arts", "fight", "fighting", "car chase", "chase", "explosion",
                      "superhero", "battle", "fistfight", "hand to hand combat", "action hero",
                      "one man army", "special forces", "mercenary", "heist"])
FRC_MUSICAL = _frc_re(["musical"])
FRC_MUSIC = _frc_re(["singing", "singer", "song", "dance", "dancing", "dancer", "band",
                     "concert", "broadway", "choir", "ballet", "jukebox musical"])
FRC_EROTIC = _frc_re(["erotic", "erotica", "erotic thriller", "sex", "sex scene", "sexuality",
                      "nudity", "female nudity", "male nudity", "full frontal", "striptease",
                      "stripper", "prostitution", "prostitute", "softcore", "lust", "seduction",
                      "sexual obsession", "brothel", "orgy"])
# Valori: ambiente, antirazzismo, diritti, temi sociali (alzano il meter)
FRC_VALUES = _frc_re(["environmentalism", "environmental", "environment", "ecology", "ecological", "nature",
                      "deforestation", "pollution", "climate change", "global warming", "racism",
                      "anti racism", "racial", "racial segregation", "discrimination", "prejudice",
                      "colonialism", "colonization", "indigenous", "native", "natives", "tribe",
                      "culture clash", "civil rights", "equality", "tolerance", "feminism", "feminist",
                      "women's rights", "lgbt", "gay", "lesbian", "transgender", "pacifism", "pacifist",
                      "anti war", "peace", "animal rights", "social justice", "immigration", "refugee",
                      "slavery", "inclusion", "diversity", "acceptance", "empathy",
                      # sensibilita': poesia, arte, crescita, scuola e insegnanti
                      "poetry", "poet", "poem", "poems", "art", "artist", "painter", "theater", "theatre",
                      "coming of age", "inspirational", "individuality", "nonconformity", "self discovery",
                      "teacher", "student", "boarding school", "education", "sensitivity", "carpe diem"])
FRC_BROMANCE = _frc_re(["bromance", "buddy", "buddy cop", "buddy comedy", "male friendship",
                        "brotherhood", "brothers in arms", "male bonding", "bro"])
FRC_VIOLENCE = _frc_re(["murder", "gun", "guns", "shootout", "gunfight", "shooting", "violence",
                        "brutality", "blood", "gore", "splatter", "gangster", "mafia", "mob",
                        "drug", "drugs", "drug cartel", "cartel", "serial killer", "killer",
                        "assassin", "hitman", "revenge", "torture", "crime", "massacre",
                        "kidnapping", "organized crime", "criminal", "police", "war", "terrorism"])


def _frc_hits(rx, keywords, cap):
    return min(cap, sum(1 for k in keywords if rx.search(k)))


def frc_top(rating, votes):
    """Quanto un titolo e' un "capolavoro", 0-10: per 2/3 il voto (6 -> 0, 9 -> 1),
    per 1/3 l'importanza, cioe' quante persone l'hanno votato (10 mila -> 0, 2 milioni -> 1)."""
    if not rating:
        return 5.0
    q = max(0.0, min(1.0, (rating - 6) / 3))
    imp = max(0.0, min(1.0, (math.log10(votes) - 4) / 2.3)) if votes and votes > 1 else 0.5
    return 10 * (0.65 * q + 0.35 * imp)


FRC_SUPERHERO = _frc_re(["superhero", "superheroes", "marvel cinematic universe", "mcu",
                         "dc extended universe", "dceu", "shared universe", "superhero team"])


def frc_index(genre_ids, keywords, cast, certs=(), adult=False, rating=None, votes=None, year=None):
    """FRC Meter di un titolo. genre_ids = id dei generi TMDB, keywords = nomi delle
    parole chiave, cast = interpreti in ordine (col campo 'gender' TMDB: 1 donna,
    2 uomo, 3 non binario, 0 non noto), certs = divieti d'eta' (es. 'R', 'TV-MA').
    rating/votes = voto (IMDb, se no TMDB) e numero di voti: piu' il titolo e' un
    capolavoro importante, piu' l'indice scende.
    Torna (indice 0-100, {criterio: voto 0-10})."""
    g = set(genre_ids or ())
    kw = [str(k).lower() for k in keywords or () if k]
    certs = {str(c).strip().upper() for c in certs or () if c}
    clamp = lambda v: max(0.0, min(10.0, v))

    amore = (6 if _G_ROMANCE in g else 0) + (4 if _G_TV_SOAP in g else 0)
    amore += 2 * _frc_hits(FRC_LOVE, kw, 3)

    azione = 10 - (5 if _G_ACTION in g else 0) - (6 if _G_TV_ACTION in g else 0) \
        - (2 if _G_ADVENTURE in g else 0) - (6 if _G_WAR in g else 0) - (4 if _G_TV_WAR in g else 0) \
        - (2 if _G_THRILLER in g else 0) - (2 if _G_WESTERN in g else 0) \
        - _frc_hits(FRC_ACTION, kw, 3)

    # Quota di donne tra i primi 6 interpreti (chi e' piu' in alto pesa di piu')
    num = den = 0.0
    males = []
    for i, c in enumerate([c for c in cast or () if (c.get("gender") or 0) in (1, 2, 3)][:6]):
        w = 6 - i
        sex = c.get("gender")
        num += w * (1 if sex == 1 else 0.5 if sex == 3 else 0)
        den += w
        males.append(sex == 2)
    donne = 10 * num / den if den else 5

    musical = (7 if _G_MUSIC in g else 0) + (6 if _frc_hits(FRC_MUSICAL, kw, 1) else 0) \
        + 2 * _frc_hits(FRC_MUSIC, kw, 2)

    erotismo = 10 - 3 * _frc_hits(FRC_EROTIC, kw, 3)
    if certs & {"NC-17", "X"}:
        erotismo -= 4
    elif certs & {"R", "TV-MA"}:
        erotismo -= 1
    if adult:
        erotismo = 0

    bromance = 10 - 3 * _frc_hits(FRC_BROMANCE, kw, 3)
    if len(males) >= 4 and all(males[:4]):     # i primi quattro tutti uomini
        bromance -= 3
    if any(k == "friendship" for k in kw) and len(males) >= 2 and males[0] and males[1]:
        bromance -= 2

    violenza = 10 - (3 if _G_CRIME in g else 0) - (4 if _G_WAR in g else 0) \
        - (3 if _G_TV_WAR in g else 0) - (3 if _G_HORROR in g else 0) - (3 if _G_WESTERN in g else 0) \
        - (1 if _G_THRILLER in g else 0) - (1 if _G_ACTION in g or _G_TV_ACTION in g else 0) \
        - _frc_hits(FRC_VIOLENCE, kw, 5)

    parts = {"amore": amore, "poca_azione": azione, "donne": donne, "musical": musical,
             "niente_erotismo": erotismo, "niente_bromance": bromance, "niente_violenza": violenza,
             "valori": 2.5 * _frc_hits(FRC_VALUES, kw, 4),
             "non_capolavoro": 10 - frc_top(rating, votes)}
    parts = {k: round(clamp(v), 1) for k, v in parts.items()}
    plus = sum(parts[k] * w for k, w in FRC_PLUS.items()) / sum(FRC_PLUS.values())
    minus = sum(parts[k] * w for k, w in FRC_MINUS.items()) / sum(FRC_MINUS.values())
    total = 13.5 * plus * (0.3 + 0.7 * minus / 10) * (0.45 + 0.055 * parts["non_capolavoro"])
    # I grandi classici scendono ancora: fino a -16 punti per un capolavoro famoso
    total -= 4 * max(0.0, 10 - parts["non_capolavoro"] - 6)
    total += 2.5 * parts["valori"]      # ambiente, antirazzismo, diritti: fino a +25
    if 16 in g:                          # animazione: alza un po'
        total += 10
    if year and year >= 2012 and _frc_hits(FRC_SUPERHERO, kw, 1):
        total += 40                      # cinecomic moderni (non quelli dei primi anni 2000)
    return int(round(max(0.0, min(100.0, total)))), parts


def frc_from_tmdb(m, kind, imdb=None):
    """FRC Meter da una scheda TMDB scaricata con keywords, credits e (film)
    release_dates o (serie) content_ratings."""
    k = m.get("keywords") or {}
    keywords = [x.get("name") for x in (k.get("keywords") or k.get("results") or [])]
    if kind == "movie":
        certs = [d.get("certification") for r in (m.get("release_dates") or {}).get("results", [])
                 if r.get("iso_3166_1") == "US" for d in r.get("release_dates", [])]
    else:     # divieti statunitensi: gli unici che TMDB ha per quasi tutti i titoli
        certs = [r.get("rating") for r in (m.get("content_ratings") or {}).get("results", [])
                 if r.get("iso_3166_1") == "US"]
    rating, votes = imdb if imdb and imdb[0] else (m.get("vote_average"), m.get("vote_count"))
    date = m.get("release_date") or m.get("first_air_date") or ""
    return frc_index([x.get("id") for x in m.get("genres") or []], keywords,
                     (m.get("credits") or {}).get("cast") or [], certs, bool(m.get("adult")),
                     rating, votes, int(date[:4]) if date[:4].isdigit() else None)


def frc_save(con, table, row_id, m, kind):
    try:
        row = con.execute(f"SELECT imdb_rating, imdb_votes FROM {table} WHERE id=?", (row_id,)).fetchone()
        val, parts = frc_from_tmdb(m, kind, (row["imdb_rating"], row["imdb_votes"]) if row else None)
    except Exception as ex:
        print("FRC Meter non calcolato:", repr(ex), flush=True)
        return
    con.execute(f"UPDATE {table} SET frc=?, frc_parts=? WHERE id=?",
                (val, json.dumps(parts), row_id))


def frc_fill(limit=600):
    """Calcola l'FRC Meter dei titoli che ancora non l'hanno (quelli gia' in catalogo
    prima che esistesse): qualche decina per giro di scansione, senza fretta."""
    con = db()
    try:
        if (config.get("frc_version") or 0) < FRC_VERSION:   # calcolo cambiato: si rifanno tutti
            con.execute("UPDATE items SET frc=NULL, frc_parts=NULL WHERE frc IS NOT NULL")
            con.execute("UPDATE shows SET frc=NULL, frc_parts=NULL WHERE frc IS NOT NULL")
            con.commit()
            with config_lock:
                config["frc_version"] = FRC_VERSION
                save_config()
        todo = [("shows", "tv", r["id"], r["tmdb_id"]) for r in con.execute(
            "SELECT id, tmdb_id FROM shows WHERE tmdb_id IS NOT NULL AND frc IS NULL LIMIT ?", (limit,))]
        todo += [("items", "movie", r["id"], r["tmdb_id"]) for r in con.execute(
            "SELECT id, tmdb_id FROM items WHERE kind='movie' AND tmdb_id IS NOT NULL AND frc IS NULL "
            "LIMIT ?", (limit,))]
        for table, kind, row_id, tmdb_id in todo[:limit]:
            extra = "release_dates" if kind == "movie" else "content_ratings"
            try:
                m = tmdb(f"/{kind}/{tmdb_id}", append_to_response="keywords,credits," + extra)
            except urllib.error.HTTPError as ex:
                if ex.code == 404:     # non piu' su TMDB: non si riprova a ogni giro
                    con.execute(f"UPDATE {table} SET frc=-1 WHERE id=?", (row_id,))
                continue
            frc_save(con, table, row_id, m, "movie" if kind == "movie" else "show")
            con.commit()
            time.sleep(0.1)
    finally:
        con.close()


def people_json(text):
    return [{"name": p.get("name") or "", "role": p.get("role") or "", "photo": img_url(p.get("photo"))}
            for p in jlist(text) if isinstance(p, dict)]


def _year(date, fallback):
    return int(date[:4]) if date and date[:4].isdigit() else fallback


SAGA_TAIL = re.compile(r"[\s\-\u2013:(]*\b(?:la\s+)?(?:collezione|collection|raccolta)\b\)?\s*$", re.I)
SAGA_REFRESH = 30 * 86400


def saga_name(name):
    """'Harry Potter - Collezione' -> 'Harry Potter'"""
    name = (name or "").strip()
    return SAGA_TAIL.sub("", name).strip() or name


def set_collection(con, item_id, movie):
    """Segna a quale saga appartiene un film ('movie' e' la scheda TMDB del film).
    La scheda della saga (trama, locandina, elenco completo dei film) si scarica
    la prima volta che la si incontra e poi una volta al mese, per i film nuovi."""
    c = movie.get("belongs_to_collection") or None
    if c:
        known = con.execute("SELECT updated FROM collections WHERE id=?", (c["id"],)).fetchone()
        if not known or time.time() - (known["updated"] or 0) > SAGA_REFRESH:
            try:
                full = tmdb(f"/collection/{c['id']}")
            except urllib.error.HTTPError:
                full = {}
            overview = full.get("overview") or ""
            if full and not overview:
                try:
                    overview = tmdb(f"/collection/{c['id']}", language="en-US").get("overview") or ""
                except Exception:
                    pass
            parts = sorted(({"id": p["id"], "title": p.get("title") or "", "date": p.get("release_date") or ""}
                            for p in full.get("parts", [])), key=lambda p: (p["date"] or "9999", p["title"]))
            con.execute(
                "INSERT OR REPLACE INTO collections(id, name, overview, poster, backdrop, parts, updated) "
                "VALUES(?,?,?,?,?,?,?)",
                (c["id"], full.get("name") or c.get("name") or "", overview,
                 fetch_image(full.get("poster_path") or c.get("poster_path"), "w500"),
                 fetch_image(full.get("backdrop_path") or c.get("backdrop_path"), "w1280"),
                 json.dumps(parts, ensure_ascii=False), time.time() if full else 0))
    con.execute("UPDATE items SET collection_id=?, coll_done=1 WHERE id=?",
                (c["id"] if c else None, item_id))


def apply_movie(con, item_id, tmdb_id):
    """Scarica la scheda completa di un film e la salva."""
    m = tmdb(f"/movie/{tmdb_id}", append_to_response="credits,keywords,release_dates")
    overview = m.get("overview") or ""
    if not overview:
        try:
            overview = tmdb(f"/movie/{tmdb_id}", language="en-US").get("overview") or ""
        except Exception:
            pass
    credits = m.get("credits") or {}
    directors = [c["name"] for c in credits.get("crew", []) if c.get("job") == "Director"]
    actors = [c["name"] for c in credits.get("cast", [])[:8]]
    row = con.execute("SELECT poster, year, title, poster_pick, tmdb_id FROM items WHERE id=?", (item_id,)).fetchone()
    if row["tmdb_id"] != m["id"]:     # abbinato a un altro film: la scelta di prima non vale piu'
        con.execute("UPDATE items SET poster_pick=NULL WHERE id=?", (item_id,))
        row = dict(row, poster_pick=None)
    poster = row["poster"] if (row["poster"] or "").startswith("local_") \
        else fetch_image(row["poster_pick"] or m.get("poster_path"), "w500")
    con.execute(
        "UPDATE items SET title=?, original_title=?, year=?, overview=?, tagline=?, poster=?, "
        "backdrop=?, tmdb_id=?, genres=?, director=?, actors=?, rating=?, people=?, meta_done=1, "
        "meta_at=?, meta_tries=0, released=?, imdb_rating=CASE WHEN imdb_id IS ? THEN imdb_rating END, "
        "imdb_id=? WHERE id=?",
        (m.get("title") or row["title"], m.get("original_title"),
         _year(m.get("release_date"), row["year"]), overview, m.get("tagline") or "",
         poster, fetch_image(m.get("backdrop_path"), "w1280"), m["id"],
         json.dumps([g["name"] for g in m.get("genres", [])], ensure_ascii=False),
         ", ".join(directors), json.dumps(actors, ensure_ascii=False),
         round(m.get("vote_average") or 0, 1), cast_people(credits), time.time(),
         m.get("release_date") or None, m.get("imdb_id") or "", m.get("imdb_id") or "", item_id))
    frc_save(con, "items", item_id, m, "movie")
    con.commit()                  # la saga puo' voler scaricare: il database non resta bloccato intanto
    set_collection(con, item_id, m)


def show_poster(m):
    """La locandina di una serie. Quella 'principale' che TMDB indica per l'italiano
    a volte e' di una sola stagione (True Detective -> la stagione 4, Night Country),
    caricata da qualcuno e mai votata. Si prende l'italiana piu' votata, se ha voti;
    se no, quando la principale non ha voti ma ce n'e' una in inglese (o senza
    scritte) votata da piu' persone, quella."""
    posters = (m.get("images") or {}).get("posters") or []
    main = m.get("poster_path")
    lang = TMDB_LANG[:2]

    def rank(p):
        return (p.get("vote_average") or 0, p.get("vote_count") or 0)
    local = [p for p in posters if p.get("iso_639_1") == lang and (p.get("vote_count") or 0) > 0]
    if local:
        return max(local, key=rank)["file_path"]
    cur = next((p for p in posters if p.get("file_path") == main), None)
    other = [p for p in posters if p.get("iso_639_1") in ("en", None) and (p.get("vote_count") or 0) >= 2]
    if other and (cur is None or not cur.get("vote_count")) and (cur is None or cur.get("iso_639_1") == lang):
        return max(other, key=rank)["file_path"]
    return main


def apply_show(con, show_id, tmdb_id):
    m = tmdb(f"/tv/{tmdb_id}", append_to_response="credits,external_ids,images,keywords,content_ratings",
             include_image_language=TMDB_LANG[:2] + ",en,null")
    overview = m.get("overview") or ""
    if not overview:
        try:
            overview = tmdb(f"/tv/{tmdb_id}", language="en-US").get("overview") or ""
        except Exception:
            pass
    actors = [c["name"] for c in (m.get("credits") or {}).get("cast", [])[:8]]
    row = con.execute("SELECT poster, year, title, poster_pick, tmdb_id FROM shows WHERE id=?", (show_id,)).fetchone()
    if row["tmdb_id"] != m["id"]:     # abbinata a un'altra serie: la scelta di prima non vale piu'
        con.execute("UPDATE shows SET poster_pick=NULL WHERE id=?", (show_id,))
        row = dict(row, poster_pick=None)
    poster = row["poster"] if (row["poster"] or "").startswith("local_") \
        else fetch_image(row["poster_pick"] or show_poster(m), "w500")
    con.execute(
        "UPDATE shows SET title=?, original_title=?, year=?, overview=?, poster=?, backdrop=?, "
        "tmdb_id=?, genres=?, director=?, actors=?, rating=?, people=?, meta_done=1, "
        "meta_at=?, meta_tries=0, status=?, next_air=?, last_air=?, "
        "imdb_rating=CASE WHEN imdb_id IS ? THEN imdb_rating END, imdb_id=? WHERE id=?",
        (m.get("name") or row["title"], m.get("original_name"),
         _year(m.get("first_air_date"), row["year"]), overview, poster,
         fetch_image(m.get("backdrop_path"), "w1280"), m["id"],
         json.dumps([g["name"] for g in m.get("genres", [])], ensure_ascii=False),
         ", ".join(c["name"] for c in m.get("created_by", [])),
         json.dumps(actors, ensure_ascii=False),
         round(m.get("vote_average") or 0, 1), cast_people(m.get("credits")), time.time(),
         m.get("status") or None, (m.get("next_episode_to_air") or {}).get("air_date") or None,
         m.get("last_air_date") or None, (m.get("external_ids") or {}).get("imdb_id") or "",
         (m.get("external_ids") or {}).get("imdb_id") or "", show_id))
    frc_save(con, "shows", show_id, m, "show")
    con.execute("UPDATE items SET meta_done=0 WHERE show_id=?", (show_id,))


def search_tmdb(kind, title, year=None, both=False):
    """Risultati TMDB. Con 'both' unisce la ricerca con l'anno e quella senza:
    l'anno preso da una cartella puo' essere quello di una stagione, non della serie."""
    path = "/search/movie" if kind == "movie" else "/search/tv"
    year_param = "year" if kind == "movie" else "first_air_date_year"
    res = []
    if year:
        res = tmdb(path, query=title, **{year_param: year}).get("results", [])
    if not res or both:
        ids = {r["id"] for r in res}
        res += [r for r in tmdb(path, query=title).get("results", []) if r["id"] not in ids]
    return res


def norm_title(s):
    s = unicodedata.normalize("NFKD", s or "").encode("ascii", "ignore").decode().lower()
    return re.sub(r"[^a-z0-9]+", " ", s.replace("&", " and ")).strip()


def name_score(query, r):
    """Somiglianza tra il nome cercato e quello (italiano o originale) del risultato."""
    q = norm_title(query)
    best = 0.0
    for k in ("title", "name", "original_title", "original_name"):
        n = norm_title(r.get(k))
        if not n or not q:
            continue
        if n.replace(" ", "") == q.replace(" ", ""):
            s = 1.1
        else:
            s = difflib.SequenceMatcher(None, q, n).ratio()
            if n.startswith(q + " "):     # 'Birdman' -> 'Birdman o (L'imprevedibile virtu'...)'
                s = max(s, 0.9)
        best = max(best, s)
    return best


def match_score(query, year, r, first=False):
    """Quanto un risultato TMDB e' quello giusto (circa 0-1.8).
    Serve a non prendere alla cieca il primo risultato: cercando 'Dragon Ball'
    TMDB mette prima 'Dragon Ball Z', che e' piu' popolare.
    Contano il nome, l'anno, quanto il titolo e' conosciuto (a parita' di nome
    vince quello famoso, non l'omonimo che nessuno ha visto) e, un po', il fatto
    di essere il primo risultato di TMDB ('first')."""
    score = name_score(query, r)
    ry = _year(r.get("release_date") or r.get("first_air_date"), None)
    if year and ry:
        d = abs(ry - year)
        if "title" in r:   # film: l'anno nel nome del file e' quello giusto ('Il Padrino 2 (1974)' non e' il primo)
            score += 0.3 if d == 0 else 0.15 if d == 1 else -0.3
        else:              # serie: l'anno puo' essere quello di una stagione
            score += 0.3 if d == 0 else 0.15 if d == 1 else -0.25 if d > 3 else 0
    score += min(math.log10((r.get("vote_count") or 0) + 1), 4) / 16
    return score + (0.1 if first else 0)


EDITION = re.compile(
    r"\b(?:imax|extended(?: (?:edition|cut|version))?|director'?s cut|final cut|theatrical(?: cut)?|"
    r"uncut|unrated|remastered|restored|open matte|criterion|special edition|collector'?s edition|"
    r"ultimate edition|\d+(?:th|st|nd|rd)? anniversary(?: edition)?|"
    r"versione (?:estesa|integrale|restaurata)|edizione (?:speciale|integrale|estesa)|"
    r"mircrew|by \w+)\b", re.I)


LEET = str.maketrans("4013579", "aoiestg")


def search_variants(title, weight=1.0):
    """Modi via via piu' larghi di cercare un titolo scritto in modo 'sporco':
    'Il Cavaliere Oscuro - The Dark Knight IMAX', 'Eyes Wide Shut (by tizio) GRUPPO',
    'L4 D0lc3 V1t4'... Ogni variante ha un peso: quelle che tagliano parole
    valgono meno, cosi' un titolo mozzato non vince su uno intero."""
    out = []

    def add(text, w):
        text = re.sub(r"\s+", " ", text).strip(" -,.")
        if len(text) >= 2 and text.lower() not in [x[0].lower() for x in out]:
            out.append((text, w * weight))

    add(title, 1)
    base = re.sub(r"\([^)]*\)?", " ", title)           # parentesi, anche lasciate aperte
    base = re.sub(r"\s+", " ", EDITION.sub(" ", base)).strip(" -,.")
    add(base, 1)
    parts = [base]
    if " - " in base:                                     # titolo italiano - titolo originale
        parts += [p for p in sorted({x.strip() for x in base.split(" - ")}, key=len, reverse=True)
                  if len(p) >= 3 and not p.isdigit()]
    for part in parts[1:]:
        add(part, 1)
    if "-" in base and " - " not in base:                 # 'Audition-Odishon'
        for part in base.split("-"):
            if len(part.strip()) >= 4:
                add(part, 0.95)
    for part in parts:                                    # 'Harry Potter 4 il calice...' senza il numero
        add(re.sub(r"(?<!\w)\d(?!\w)", " ", part), 0.95)
    if re.search(r"[a-z][0-9]|[0-9][a-z]", base, re.I):   # scritto 'in codice': L4 D0lc3 V1t4
        add(" ".join(w.translate(LEET) if re.search(r"[a-z]", w, re.I) else w
                     for w in base.split()), 1)
    words = base.split()
    if len(words) >= 3:                                   # sigla in fondo al nome
        add(" ".join(words[:-1]), 0.8)
    if len(words) >= 4:
        add(" ".join(words[:-2]), 0.75)
    return out


GOOD_MATCH = 0.9


def find_tmdb(kind, title, year=None, extra=()):
    """Cerca la scheda provando il titolo e le sue varianti, poi gli altri nomi
    possibili in 'extra' (es. le cartelle che lo contengono: [(titolo, anno, peso)]).
    Si ferma al primo risultato che somiglia davvero al nome cercato; se nessuno
    convince, restituisce i risultati della variante andata meglio.
    Il primo elemento della lista e' quello scelto."""
    queries = [(v, w, year) for v, w in search_variants(title)]
    for t, y, w in extra:
        queries += [(v, vw, y or year) for v, vw in search_variants(t, w)]
    # Prima le varianti intere (anche quelle delle cartelle), poi quelle mozzate
    queries.sort(key=lambda q: -q[1])
    best, best_score, done = [], -1.0, set()
    for variant, weight, y in queries:
        if (variant.lower(), y) in done:
            continue
        done.add((variant.lower(), y))
        res = search_tmdb(kind, variant, y, both=True)
        if not res:
            continue
        top = res[0]["id"]
        ranked = sorted(res, key=lambda r: -match_score(variant, y, r, r["id"] == top))
        score = match_score(variant, y, ranked[0], ranked[0]["id"] == top) * weight
        if score > best_score:
            best, best_score = ranked, score
        # Ci si ferma solo se anche il nome corrisponde: un primo risultato con
        # l'anno giusto ma un altro nome ('Madagascar 1' -> 'I pinguini di...') non basta
        if score >= GOOD_MATCH and name_score(variant, ranked[0]) >= 0.9:
            break
    return best


def library_root(path):
    for lib in get_libraries():
        for folder in lib["folders"]:
            if path.startswith(folder.rstrip("/") + "/"):
                return Path(folder)
    return None


def folder_candidates(path):
    """Le cartelle che contengono il video, come nomi alternativi da cercare:
    'Breaking Bad/Breaking Bed S01/...' -> 'Breaking Bad'. La piu' vicina conta di piu'."""
    p = Path(path)
    root = library_root(path)
    folders = p.relative_to(root).parts[:-1] if root else p.parts[-3:-1]
    return [(t, y, 1.0 if i == 0 else 0.9) for i, (t, y) in enumerate(folder_titles(folders))]


def imdb_in_path(path, kind):
    """Id IMDb scritto nel nome del video o delle sue cartelle, o in un file .nfo
    (Kodi, Plex, Jellyfin): 'Film.nfo' / 'movie.nfo' accanto al film, 'tvshow.nfo'
    nella cartella della serie o in quelle sopra, fino alla libreria."""
    p = Path(path)
    root = library_root(path)
    dirs = [p.parent]
    while root is not None and dirs[-1] != root and dirs[-1].parent != dirs[-1] and len(dirs) < 6:
        dirs.append(dirs[-1].parent)
    dirs = [d for d in dirs if d != root]
    # Film: il nome del file e la sua cartella. Serie: le cartelle (il file puo'
    # avere l'id del singolo episodio, che non e' quello della serie)
    names = [p.name] + [d.name for d in dirs[:1]] if kind == "movie" else [d.name for d in dirs]
    nfos = [p.with_suffix(".nfo"), p.parent / "movie.nfo"] if kind == "movie" \
        else [d / "tvshow.nfo" for d in dirs]
    for n in names:
        m = IMDB_ID.search(n)
        if m:
            return m.group(1).lower()
    for nfo in nfos:
        try:
            if nfo.is_file() and nfo.stat().st_size < 1_000_000:
                m = IMDB_ID.search(nfo.read_text("utf-8", "ignore"))
                if m:
                    return m.group(1).lower()
        except OSError:
            pass
    return None


def tmdb_by_imdb(kind, imdb_id):
    """La scheda TMDB che corrisponde a un id IMDb (lista vuota se TMDB non ce l'ha)."""
    if not imdb_id:
        return []
    try:
        res = tmdb(f"/find/{imdb_id}", external_source="imdb_id")
    except urllib.error.HTTPError:
        return []
    return res.get("movie_results" if kind == "movie" else "tv_results") or []


def find_show(con, show):
    row = con.execute("SELECT path FROM items WHERE show_id=? ORDER BY path LIMIT 1",
                      (show["id"],)).fetchone()
    found = tmdb_by_imdb("show", imdb_in_path(row["path"], "show")) if row else []
    if found:
        return found
    extra = [c for c in folder_candidates(row["path"]) if show_key(c[0]) != show_key(show["title"])] \
        if row else []
    return find_tmdb("show", show["title"], show["year"], extra)


def find_movie(r):
    return tmdb_by_imdb("movie", imdb_in_path(r["path"], "movie")) or find_tmdb("movie", r["title"], r["year"])


def merge_duplicate_show(con, show_id):
    """Se la stessa serie e' finita in catalogo due volte con nomi diversi
    ('Griffin' e 'I Griffin'), riunisce gli episodi sotto la prima."""
    s = con.execute("SELECT * FROM shows WHERE id=?", (show_id,)).fetchone()
    if not s or not s["tmdb_id"]:
        return show_id
    keep = con.execute(
        "SELECT id FROM shows WHERE tmdb_id=? AND id<>? AND library_id IS ? ORDER BY id LIMIT 1",
        (s["tmdb_id"], show_id, s["library_id"])).fetchone()
    if not keep:
        return show_id
    con.execute("UPDATE items SET show_id=?, meta_done=0 WHERE show_id=?", (keep["id"], show_id))
    con.execute("UPDATE aliases SET show_id=? WHERE show_id=?", (keep["id"], show_id))
    con.execute("INSERT OR REPLACE INTO aliases(key, show_id) VALUES(?,?)", (s["folder"], keep["id"]))
    con.execute("DELETE FROM shows WHERE id=?", (show_id,))
    return keep["id"]


GENERIC_EP = re.compile(r"^(?:episodio|episode|ep\.?|folge|épisode)\s*\d+$", re.I)


def map_absolute(con, show):
    """Anime numerati di fila ('Dragon Ball Z 001'...'291'): TMDB li divide in
    stagioni. Un 'episodio 45 della stagione 1' quando la stagione 1 ne ha 39
    diventa stagione 2, episodio 6."""
    rows = con.execute("SELECT id, episode FROM items WHERE show_id=? AND season=1 AND meta_done=0",
                       (show["id"],)).fetchall()
    if not rows:
        return
    counts = [(s["season_number"], s.get("episode_count") or 0)
              for s in tmdb(f"/tv/{show['tmdb_id']}").get("seasons", []) if s.get("season_number", 0) > 0]
    counts.sort()
    if not counts or counts[0][0] != 1 or max(r["episode"] for r in rows) <= counts[0][1]:
        return
    total = sum(c for _, c in counts)
    taken = {(r["season"], r["episode"]) for r in con.execute(
        "SELECT season, episode FROM items WHERE show_id=? AND season>1", (show["id"],))}
    for r in rows:
        n = r["episode"]
        if n <= counts[0][1] or n > total:
            continue
        for season, count in counts:
            if n <= count:
                if (season, n) in taken:
                    break     # c'e' gia' il file vero: 'Lost 1x25' non e' l'episodio 2x01
                con.execute("UPDATE items SET season=?, episode=? WHERE id=?", (season, n, r["id"]))
                break
            n -= count


def enrich_episodes(con, show):
    try:
        map_absolute(con, show)
    except urllib.error.HTTPError:
        pass
    todo = con.execute(
        "SELECT id, season, episode, title FROM items WHERE show_id=? AND meta_done=0",
        (show["id"],)).fetchall()
    for season in sorted({r["season"] for r in todo}):
        try:
            eps = {e["episode_number"]: e for e in
                   tmdb(f"/tv/{show['tmdb_id']}/season/{season}").get("episodes", [])}
        except urllib.error.HTTPError:
            eps = {}
        for r in todo:
            if r["season"] != season:
                continue
            e = eps.get(r["episode"])
            if e:
                name = e.get("name") or ""
                if (not name or GENERIC_EP.match(name.strip())) and r["title"]:
                    name = r["title"]   # TMDB non ha il titolo italiano: si tiene quello del file
                con.execute(
                    "UPDATE items SET title=?, overview=?, poster=?, tmdb_id=?, rating=?, meta_done=1, "
                    "meta_at=?, meta_tries=0, released=? WHERE id=?",
                    (name, e.get("overview"),
                     fetch_image(e.get("still_path"), "w300"), e.get("id"),
                     round(e.get("vote_average") or 0, 1), time.time(), e.get("air_date") or None, r["id"]))
            else:                   # TMDB non ha ancora questo episodio: si riprova piu' avanti
                not_found(con, "items", r["id"])
        con.commit()


# --------------------------------------------------------------------------
# Aggiornamento delle schede
# --------------------------------------------------------------------------
# Una scheda non si scarica una volta per sempre: TMDB corregge trame, aggiunge
# traduzioni, locandine e voti, e le serie in corso hanno episodi nuovi. A ogni
# giro della scansione (ogni SCAN_INTERVAL_MIN) si rimettono in coda, al massimo
# REFRESH_BUDGET alla volta e mai mentre qualcuno guarda, le schede che:
#  1. sono cambiate su TMDB (elenco «changes», chiesto una volta al giorno), ma
#     non piu' di una volta ogni CHANGES_GAP;
#  2. sono di serie in corso: il giorno dopo l'uscita di un episodio, altrimenti
#     ogni settimana;
#  3. sono «scadute» secondo l'eta' del titolo: uscito da meno di 6 mesi ogni
#     settimana, da meno di 2 anni ogni mese, piu' vecchio ogni 6 mesi;
#  4. non sono state riconosciute: si riprova dopo 1, 3, 7 giorni, poi ogni mese
#     (TMDB aggiunge titoli di continuo). Lo stesso per gli episodi che TMDB non
#     ha ancora.
# Se cambia la lingua delle schede (TMDB_LANG) tutte tornano in coda, piano piano.
# Un aggiornamento riusa lo stesso ID TMDB (le correzioni fatte con «Correggi
# scheda» restano), non tocca le locandine locali (poster.jpg) e riscarica
# un'immagine solo se su TMDB e' cambiata. Se TMDB non risponde resta tutto com'e'.

DAY = 86400
REFRESH_BUDGET = 40              # schede gia' riconosciute da ricontrollare per giro
RETRY_BUDGET = 10                # titoli non riconosciuti da ricercare per giro (costano piu' chiamate)
RETRY_DAYS = (1, 3, 7, 30)
CHANGES_GAP = 7 * DAY              # i titoli famosi cambiano su TMDB quasi ogni giorno
CHANGES_PAGES = 100              # pagine dell'elenco «changes» (100 titoli l'una) al giorno, per tipo
ONGOING = {"Returning Series", "In Production", "Planned", "Pilot"}
refresh_state = {"due": 0, "queued": 0, "at": 0.0}


def day_ts(text):
    try:
        return calendar.timegm(time.strptime(str(text)[:10], "%Y-%m-%d"))
    except (TypeError, ValueError):
        return None


def age_ttl(date, year, now):
    """Ogni quanto ricontrollare un titolo uscito il giorno 'date' (o nell'anno 'year')."""
    ts = day_ts(date) or (calendar.timegm((int(year), 1, 1, 0, 0, 0)) if year else None)
    if ts is None:
        return 90 * DAY
    age = now - ts
    if age < 183 * DAY:              # anche se non e' ancora uscito
        return 7 * DAY
    if age < 730 * DAY:
        return 30 * DAY
    return 180 * DAY


def retry_after(tries):
    return RETRY_DAYS[min(max(tries, 1), len(RETRY_DAYS)) - 1] * DAY


def show_due(r, now):
    """Quando ricontrollare una serie gia' riconosciuta (e i suoi episodi)."""
    at = r["meta_at"] or 0
    if r["status"] in ONGOING:
        nxt = day_ts(r["next_air"])
        if nxt and at < nxt + DAY:
            return nxt + DAY             # il giorno dopo l'uscita del prossimo episodio
        return at + 7 * DAY
    if not r["status"]:                  # scheda di prima che si salvasse lo stato
        return at + 30 * DAY
    return at + age_ttl(r["last_air"], r["year"], now)


def not_found(con, table, row_id):
    """Nessuna scheda (o episodio non ancora su TMDB): si riprova piu' avanti."""
    con.execute(f"UPDATE {table} SET meta_done=1, meta_at=?, meta_tries=COALESCE(meta_tries, 0)+1 WHERE id=?",
                (time.time(), row_id))


def kept_as_is(con, table, row_id):
    """TMDB non ha piu' questo titolo: resta la scheda che c'era, si riguarda al prossimo giro lungo."""
    con.execute(f"UPDATE {table} SET meta_done=1, meta_at=? WHERE id=?", (time.time(), row_id))


def spread(row_id):
    """Un numero tra 0 e 1 fisso per ogni titolo: serve a non riscaricare tutto lo stesso giorno."""
    return (row_id * 2654435761 % 1000) / 1000


def stamp_unknown(con, now):
    """Schede scaricate prima di questo sistema (meta_at vuoto): ricevono una data
    sparsa nel loro intervallo, cosi' tornano in coda un po' alla volta."""
    for r in con.execute("SELECT id, tmdb_id, year, released FROM items WHERE kind='movie' "
                         "AND meta_done=1 AND meta_at IS NULL").fetchall():
        if r["tmdb_id"]:
            con.execute("UPDATE items SET meta_at=? WHERE id=?",
                        (now - spread(r["id"]) * age_ttl(r["released"], r["year"], now), r["id"]))
        else:
            con.execute("UPDATE items SET meta_at=?, meta_tries=1 WHERE id=?", (now - spread(r["id"]) * DAY, r["id"]))
    for r in con.execute("SELECT id, tmdb_id FROM shows WHERE meta_done=1 AND meta_at IS NULL").fetchall():
        if r["tmdb_id"]:
            con.execute("UPDATE shows SET meta_at=? WHERE id=?", (now - spread(r["id"]) * 30 * DAY, r["id"]))
        else:
            con.execute("UPDATE shows SET meta_at=?, meta_tries=1 WHERE id=?", (now - spread(r["id"]) * DAY, r["id"]))
    con.execute("UPDATE items SET meta_at=?-((id*2654435761)%1000)/1000.0*86400, meta_tries=1 "
                "WHERE kind='episode' AND meta_done=1 AND meta_at IS NULL AND tmdb_id IS NULL", (now,))
    con.commit()


def lang_check(con):
    """Cambiata la lingua delle schede: tutte tornano in coda (un po' alla volta)."""
    with config_lock:
        old = config.get("meta_lang")
        if old == TMDB_LANG:
            return
        config["meta_lang"] = TMDB_LANG
        save_config()
    if old:
        print("Lingua delle schede cambiata:", old, "->", TMDB_LANG, flush=True)
        con.execute("UPDATE items SET meta_at=0 WHERE kind='movie' AND tmdb_id IS NOT NULL")
        con.execute("UPDATE shows SET meta_at=0 WHERE tmdb_id IS NOT NULL")
        con.commit()


def tmdb_changes(con, now):
    """Una volta al giorno: quali titoli del catalogo sono cambiati su TMDB.
    Quelli non ricontrollati da almeno CHANGES_GAP vanno in testa alla coda."""
    last = float(config.get("tmdb_changes_at") or 0)
    if now - last < DAY:
        return
    start = time.strftime("%Y-%m-%d", time.gmtime(max(last, now - 13 * DAY) if last else now - DAY))
    end = time.strftime("%Y-%m-%d", time.gmtime(now))
    found = 0
    for path, table, kind in (("/movie/changes", "items", "AND kind='movie'"), ("/tv/changes", "shows", "")):
        mine = {r[0] for r in con.execute(f"SELECT tmdb_id FROM {table} WHERE tmdb_id IS NOT NULL {kind}")}
        if not mine:
            continue
        changed, page, pages = set(), 1, 1
        while page <= min(pages, CHANGES_PAGES):
            res = tmdb(path, start_date=start, end_date=end, page=page)
            pages = int(res.get("total_pages") or 1)
            changed |= {r["id"] for r in res.get("results") or [] if r.get("id") in mine}
            page += 1
        for tid in changed:
            found += con.execute(f"UPDATE {table} SET meta_at=0 WHERE tmdb_id=? {kind} AND meta_done=1 "
                                 f"AND COALESCE(meta_at, 0) < ?", (tid, now - CHANGES_GAP)).rowcount
    con.commit()
    with config_lock:
        config["tmdb_changes_at"] = now
        save_config()
    if found:
        print(f"Schede cambiate su TMDB: {found}", flush=True)


def plan_refresh(con):
    """Rimette in coda (meta_done=0) le schede da ricontrollare: la scansione le scarica."""
    if updater.busy():               # qualcuno sta guardando: niente lavoro in piu'
        return
    now = time.time()
    lang_check(con)
    stamp_unknown(con, now)
    try:
        tmdb_changes(con, now)
    except Exception as ex:          # rete o TMDB giu': restano i controlli per eta'
        print("Novita' da TMDB non lette:", repr(ex), flush=True)
    fresh, retry, eps = [], [], []
    for r in con.execute("SELECT id, tmdb_id, year, released, meta_at, meta_tries FROM items "
                         "WHERE kind='movie' AND meta_done=1").fetchall():
        at = r["meta_at"] or 0
        if r["tmdb_id"]:
            due = at + age_ttl(r["released"], r["year"], now)
            if due <= now:
                fresh.append((1, due, "items", r["id"]))
        elif at + retry_after(r["meta_tries"]) <= now:
            retry.append((at, "items", r["id"]))
    for r in con.execute("SELECT id, tmdb_id, year, status, next_air, last_air, meta_at, meta_tries FROM shows "
                         "WHERE meta_done=1").fetchall():
        if r["tmdb_id"]:
            due = show_due(r, now)
            if due <= now:
                airing = r["status"] in ONGOING and (r["meta_at"] or 0) > 0
                fresh.append((0 if airing else 1, due, "shows", r["id"]))
        elif (r["meta_at"] or 0) + retry_after(r["meta_tries"]) <= now:
            retry.append((r["meta_at"] or 0, "shows", r["id"]))
    for r in con.execute("SELECT i.id, i.meta_at, i.meta_tries FROM items i JOIN shows s ON s.id=i.show_id "
                         "WHERE i.kind='episode' AND i.meta_done=1 AND i.tmdb_id IS NULL "
                         "AND s.tmdb_id IS NOT NULL").fetchall():
        if (r["meta_at"] or 0) + retry_after(r["meta_tries"]) <= now:
            eps.append(r["id"])
    fresh.sort()
    retry.sort()
    picked = [(t, i) for _, _, t, i in fresh[:REFRESH_BUDGET]] + [(t, i) for _, t, i in retry[:RETRY_BUDGET]]
    for table, row_id in picked:
        con.execute(f"UPDATE {table} SET meta_done=0 WHERE id=?", (row_id,))
    con.executemany("UPDATE items SET meta_done=0 WHERE id=?", [(i,) for i in eps[:300]])
    con.commit()
    refresh_state.update(due=len(fresh) + len(retry) - len(picked), queued=len(picked), at=now)
    if picked:
        print(f"Schede da ricontrollare: {len(picked)} (in attesa: {refresh_state['due']})", flush=True)


def catalog_status(con):
    """Per Impostazioni → Catalogo: come procede l'aggiornamento delle schede."""
    now = time.time()
    week = now - 7 * DAY
    retry = [(r["meta_at"] or 0) + retry_after(r["meta_tries"]) for r in con.execute(
        "SELECT meta_at, meta_tries FROM items WHERE kind='movie' AND tmdb_id IS NULL AND meta_done=1 "
        "UNION ALL SELECT meta_at, meta_tries FROM shows WHERE tmdb_id IS NULL AND meta_done=1")]
    today = time.strftime("%Y-%m-%d", time.gmtime(now))
    nxt = con.execute("SELECT title, next_air FROM shows WHERE status IN ({}) AND next_air >= ? "
                      "ORDER BY next_air LIMIT 1".format(",".join("?" * len(ONGOING))),
                      (*ONGOING, today)).fetchone()
    return {
        "changes_at": float(config.get("tmdb_changes_at") or 0),
        "refreshed": con.execute("SELECT (SELECT COUNT(*) FROM items WHERE kind='movie' AND tmdb_id IS NOT NULL "
                                 "AND meta_at > ?) + (SELECT COUNT(*) FROM shows WHERE tmdb_id IS NOT NULL "
                                 "AND meta_at > ?)", (week, week)).fetchone()[0],
        "waiting": refresh_state["due"],
        "unmatched_shows": con.execute("SELECT COUNT(*) FROM shows WHERE tmdb_id IS NULL").fetchone()[0],
        "next_retry": min(retry) if retry else 0,
        "ongoing": con.execute("SELECT COUNT(*) FROM shows WHERE status IN ({})".format(
            ",".join("?" * len(ONGOING))), tuple(ONGOING)).fetchone()[0],
        "next_episode": {"title": nxt["title"], "date": nxt["next_air"]} if nxt else None,
    }


# --------------------------------------------------------------------------
# Scansione libreria
# --------------------------------------------------------------------------

state = {"scanning": False, "last_scan": 0.0, "message": ""}
scan_lock = threading.Lock()


def frame_rate(stream):
    """Fotogrammi al secondo di un flusso video di ffprobe (24000/1001 -> 23.976); 0 se non si sa."""
    for key in ("avg_frame_rate", "r_frame_rate"):
        try:
            num, _, den = str(stream.get(key) or "").partition("/")
            fps = float(num) / float(den or 1)
        except (ValueError, ZeroDivisionError):
            continue
        if 10 <= fps <= 121:
            return round(fps, 3)
    return 0


def video_fps(con, r):
    """Fps del file, misurati la prima volta che serve (i file analizzati prima non li hanno)."""
    if r["fps"] is not None:
        return r["fps"] or 0
    fps = 0
    try:
        out = subprocess.run(
            ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
             "stream=avg_frame_rate,r_frame_rate", "-of", "json", r["path"]],
            capture_output=True, text=True, timeout=15).stdout
        streams = json.loads(out).get("streams") or []
        fps = frame_rate(streams[0]) if streams else 0
    except Exception:
        return 0                     # disco lento o scollegato: si riprova la prossima volta
    con.execute("UPDATE main.items SET fps=? WHERE id=?", (fps, r["id"]))   # items qui e' la vista dell'account
    con.commit()
    return fps


def probe(path):
    """Durata, codec, risoluzione e fps del file."""
    info = {"duration": 0, "vcodec": "", "acodec": "", "pix": "", "width": 0, "height": 0, "fps": 0}
    try:
        out = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries",
             "format=duration:stream=codec_type,codec_name,pix_fmt,width,height,avg_frame_rate,r_frame_rate",
             "-of", "json", path],
            capture_output=True, text=True, timeout=60).stdout
        data = json.loads(out)
        info["duration"] = float(data.get("format", {}).get("duration") or 0)
        for s in data.get("streams", []):
            if s.get("codec_type") == "video" and not info["vcodec"] \
                    and s.get("codec_name") not in ("mjpeg", "png"):
                info.update(vcodec=s.get("codec_name", ""), pix=s.get("pix_fmt", ""),
                            width=s.get("width") or 0, height=s.get("height") or 0,
                            fps=frame_rate(s))
            elif s.get("codec_type") == "audio" and not info["acodec"]:
                info["acodec"] = s.get("codec_name", "")
    except Exception:
        pass
    return info


SUB_EXTS = (".srt", ".ass", ".ssa", ".vtt", ".sub")
LANG3 = {"it": "ita", "en": "eng", "es": "spa", "fr": "fre", "de": "ger", "ja": "jpn", "ko": "kor", "zh": "chi",
         "pt": "por", "ru": "rus", "nl": "dut", "sv": "swe", "da": "dan", "no": "nor", "fi": "fin", "pl": "pol",
         "tr": "tur", "ar": "ara", "el": "gre", "he": "heb", "cs": "cze", "hu": "hun", "ro": "rum"}
LANG_ALIAS = {"fra": "fre", "deu": "ger", "zho": "chi", "nld": "dut", "ell": "gre", "ces": "cze", "ron": "rum",
              "ita": "ita", "eng": "eng"}


def _lang(code):
    c = (code or "").strip().lower()
    if len(c) == 2:
        c = LANG3.get(c, c)
    c = LANG_ALIAS.get(c, c)
    return c if c.isalpha() and 2 <= len(c) <= 3 and c != "und" else ""


def probe_tracks(path):
    """HDR / Dolby Vision e lingue di audio e sottotitoli (anche dei file .srt accanto al video).
    None se il file non si legge."""
    try:
        out = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries",
             "stream=codec_type,codec_tag_string,color_transfer:stream_tags=language:stream_side_data=side_data_type",
             "-of", "json", path], capture_output=True, text=True, timeout=60)
        if out.returncode != 0:
            return None
        streams = json.loads(out.stdout or "{}").get("streams", [])
    except Exception:
        return None
    hdr, audio, subs = [], [], []
    for st in streams:
        kind = st.get("codec_type")
        lang = _lang((st.get("tags") or {}).get("language"))
        if kind == "video" and not hdr:
            side = " ".join(d.get("side_data_type", "") for d in st.get("side_data_list") or [])
            if "DOVI" in side.upper() or st.get("codec_tag_string") in ("dvh1", "dvhe", "dva1", "dvav"):
                hdr.append("DV")
            tr = st.get("color_transfer") or ""
            if tr == "smpte2084":
                hdr.append("HDR10")
            elif tr == "arib-std-b67":
                hdr.append("HLG")
        elif kind == "audio" and lang and lang not in audio:
            audio.append(lang)
        elif kind == "subtitle" and lang and lang not in subs:
            subs.append(lang)
    # Sottotitoli esterni: Film.it.srt, Film.ita.forced.srt...
    try:
        base = os.path.splitext(os.path.basename(path))[0].lower()
        for name in os.listdir(os.path.dirname(path)):
            low = name.lower()
            if low.endswith(SUB_EXTS) and low.startswith(base):
                for part in low[len(base):].split(".")[:-1]:
                    lang = _lang(part) if len(part) in (2, 3) else ""
                    if lang and lang not in subs:
                        subs.append(lang)
    except OSError:
        pass
    return {"hdr": ",".join(hdr), "alangs": ",".join(audio), "slangs": ",".join(subs)}


def tracks_fill(limit=400):
    """Legge HDR e lingue dei file che ancora non li hanno (quelli gia' in catalogo
    prima dei filtri): qualche centinaio per giro, saltando i dischi scollegati."""
    con = db(raw=True)
    try:
        rows = con.execute("SELECT id, path FROM items WHERE hdr IS NULL AND kind IN ('movie', 'episode') "
                           "ORDER BY added_at DESC LIMIT ?", (limit,)).fetchall()
        for r in rows:
            if is_offline(r["path"]):
                continue
            t = probe_tracks(r["path"])
            if t is None:
                if not os.path.exists(r["path"]):
                    continue
                t = {"hdr": "", "alangs": "", "slangs": ""}   # file che ffprobe non legge: non si riprova
            con.execute("UPDATE items SET hdr=?, alangs=?, slangs=? WHERE id=?",
                        (t["hdr"], t["alangs"], t["slangs"], r["id"]))
            con.commit()
    finally:
        con.close()


def scan():
    if not scan_lock.acquire(blocking=False):
        return
    state["scanning"] = True
    con = db()
    new_ids, lib_before, gone_names = [], {}, set()
    announced = False

    def announce():
        # Gli avvisi dei titoli nuovi partono appena film e serie hanno la scheda,
        # senza aspettare i lavori lunghi su tutto il catalogo (titoli degli
        # episodi, cast, IMDb) che vengono dopo
        nonlocal announced
        if announced:
            return
        announced = True
        try:
            if new_ids:
                announce_new(new_ids, lib_before, gone_names)
            remember_titles()
        except Exception as ex:
            print("Notifiche dei titoli nuovi non preparate:", repr(ex), flush=True)

    try:
        now = time.time()
        remember_titles()   # prima di togliere i file spariti: restano «gia' visti»
        seen = set()
        known = {r["path"]: r["library_id"] for r in con.execute("SELECT path, library_id FROM items")}
        libs = get_libraries()
        roots = [(Path(p), lib["id"]) for lib in libs for p in lib["folders"]]
        every_root = {str(r) for r, _ in roots}
        show_ids = {r["folder"]: r["id"] for r in con.execute("SELECT id, folder FROM shows")}
        # Nomi diversi della stessa serie ("Griffin" e "I Griffin") gia' riuniti in passato
        show_ids.update({r["key"]: r["show_id"] for r in con.execute(
            "SELECT key, show_id FROM aliases WHERE show_id IN (SELECT id FROM shows)")})
        sibling_cache = {}
        found = 0
        # Per le notifiche: i titoli nuovi di questo giro, e quanti ne aveva gia' ogni raccolta
        for lib_id in known.values():
            lib_before[lib_id] = lib_before.get(lib_id, 0) + 1

        for root, lib_id in roots:
            if not root.is_dir():
                continue
            state["message"] = f"Leggo {display_path(root)}..."
            for p in walk_videos(root, every_root - {str(root)}):
                sp = str(p)
                seen.add(sp)
                if sp in known:
                    if known[sp] != lib_id:   # la cartella e' passata a un'altra raccolta
                        con.execute("UPDATE items SET library_id=? WHERE path=?", (lib_id, sp))
                        con.execute("UPDATE shows SET library_id=? WHERE id=(SELECT show_id FROM items WHERE path=?)",
                                    (lib_id, sp))
                        known[sp] = lib_id
                    continue
                st = p.stat()
                if now - st.st_mtime < FRESH_FILE_SEC:
                    continue          # si sta ancora copiando: lo prende il prossimo giro (vedi watch_loop)
                added = min(st.st_mtime, now)
                episode = classify(p, root, sibling_cache)
                if episode is None:
                    # Film
                    title, year = parse_title(p.stem)
                    if year is None and p.parent != root:
                        t2, y2 = parse_title(p.parent.name)
                        if y2:
                            title, year = t2, y2
                    cur = con.execute(
                        "INSERT INTO items(kind, path, title, year, size, added_at, library_id) "
                        "VALUES('movie',?,?,?,?,?,?)", (sp, title, year, st.st_size, added, lib_id))
                    new_ids.append(cur.lastrowid)
                    art = local_art(video=p, folder=p.parent if p.parent != root else None)
                    if art:
                        con.execute("UPDATE items SET poster=? WHERE id=?",
                                    (store_local_art(art, "m", cur.lastrowid), cur.lastrowid))
                else:
                    # Episodio: la serie viene creata la prima volta che la si incontra
                    title, year, season, number, ep_title = episode
                    key = show_key(title)
                    if key not in show_ids:
                        cur = con.execute(
                            "INSERT INTO shows(folder, title, year, added_at, library_id) VALUES(?,?,?,?,?)",
                            (key, title, year, now, lib_id))
                        show_ids[key] = cur.lastrowid
                    new_ids.append(con.execute(
                        "INSERT INTO items(kind, path, show_id, season, episode, title, size, added_at, library_id) "
                        "VALUES('episode',?,?,?,?,?,?,?,?)",
                        (sp, show_ids[key], season, number, ep_title, st.st_size, added, lib_id)).lastrowid)
                known[sp] = lib_id
                found += 1
                if found % 25 == 0:   # i titoli compaiono nell'app man mano, non tutti alla fine
                    con.commit()
                    state["message"] = f"Leggo {display_path(root)}... {found} nuovi video"
            con.commit()

        # Toglie dalla libreria i file spariti. Se pero' la loro cartella non e'
        # raggiungibile (disco esterno scollegato) restano, per non perdere la libreria.
        # Se intanto le cartelle sono cambiate (aggiunte, tolte, percorso aggiornato)
        # questo giro non toglie niente: l'elenco letto all'inizio non vale piu',
        # e subito dopo parte un nuovo controllo.
        changed = get_libraries() != libs
        online = [(str(r), has_content(r)) for r, _ in roots]
        for r in con.execute("SELECT id, path, kind FROM items").fetchall():
            if r["path"] in seen or changed:
                continue
            owners = [ok for root, ok in online if r["path"].startswith(root + "/")]
            if not owners or any(owners):
                con.execute("DELETE FROM items WHERE id=?", (r["id"],))
                gone_names.add(os.path.basename(r["path"]).lower())
                (IMG / f"thumb_{r['id']}.jpg").unlink(missing_ok=True)
        con.execute("DELETE FROM shows WHERE id NOT IN "
                    "(SELECT DISTINCT show_id FROM items WHERE show_id IS NOT NULL)")
        con.execute("DELETE FROM aliases WHERE show_id NOT IN (SELECT id FROM shows)")
        con.commit()

        state["message"] = "Analizzo i file video..."
        for r in con.execute("SELECT id, path FROM items WHERE duration IS NULL").fetchall():
            i = probe(r["path"])
            con.execute(
                "UPDATE items SET duration=?, vcodec=?, acodec=?, pix=?, width=?, height=?, fps=? WHERE id=?",
                (i["duration"], i["vcodec"], i["acodec"], i["pix"], i["width"], i["height"], i["fps"], r["id"]))
            con.commit()

        con.commit()

        if tmdb_key():
            state["message"] = "Scarico locandine e schede..."
            try:
                plan_refresh(con)    # schede da ricontrollare: rimesse in coda (meta_done=0)
                todo = con.execute("SELECT * FROM items WHERE kind='movie' AND meta_done=0").fetchall()
                for n, r in enumerate(todo, 1):
                    state["message"] = f"Scarico locandine e schede dei film... {n} di {len(todo)}"
                    tmdb_id = r["tmdb_id"]   # gia' abbinato: si riscarica la stessa scheda
                    if not tmdb_id:
                        res = find_movie(r)
                        tmdb_id = res[0]["id"] if res else None
                    if tmdb_id:
                        try:
                            apply_movie(con, r["id"], tmdb_id)
                        except urllib.error.HTTPError as ex:
                            if ex.code != 404:
                                raise
                            kept_as_is(con, "items", r["id"])   # tolto da TMDB: resta la scheda che c'era
                    else:
                        not_found(con, "items", r["id"])
                    con.commit()
                # Saghe: i film che avevano gia' la scheda prima che esistessero le saghe
                todo = con.execute("SELECT id, tmdb_id FROM items WHERE kind='movie' "
                                   "AND tmdb_id IS NOT NULL AND coll_done=0").fetchall()
                for n, r in enumerate(todo, 1):
                    state["message"] = f"Riunisco i film in saghe... {n} di {len(todo)}"
                    try:
                        m = tmdb(f"/movie/{r['tmdb_id']}")
                    except urllib.error.HTTPError as ex:
                        if ex.code != 404:
                            raise
                        m = {}
                    set_collection(con, r["id"], m)
                    con.commit()
                state["message"] = "Scarico le schede delle serie..."
                for r in con.execute("SELECT * FROM shows WHERE meta_done=0").fetchall():
                    tmdb_id = r["tmdb_id"]
                    if not tmdb_id:
                        res = find_show(con, r)
                        tmdb_id = res[0]["id"] if res else None
                    if tmdb_id:
                        try:
                            apply_show(con, r["id"], tmdb_id)
                            merge_duplicate_show(con, r["id"])
                        except urllib.error.HTTPError as ex:
                            if ex.code != 404:
                                raise
                            kept_as_is(con, "shows", r["id"])
                    else:
                        not_found(con, "shows", r["id"])
                    con.commit()
                announce()
                todo = con.execute("SELECT * FROM shows WHERE tmdb_id IS NOT NULL").fetchall()
                for n, r in enumerate(todo, 1):
                    state["message"] = f"Scarico i titoli degli episodi... serie {n} di {len(todo)}"
                    enrich_episodes(con, r)
                # Foto del cast: i titoli che avevano gia' la scheda prima che esistessero
                todo = [("items", "movie", r) for r in con.execute(
                    "SELECT id, tmdb_id FROM items WHERE kind='movie' AND tmdb_id IS NOT NULL "
                    "AND people IS NULL").fetchall()]
                todo += [("shows", "tv", r) for r in con.execute(
                    "SELECT id, tmdb_id FROM shows WHERE tmdb_id IS NOT NULL AND people IS NULL").fetchall()]
                for n, (table, kind, r) in enumerate(todo, 1):
                    state["message"] = f"Scarico le foto del cast... {n} di {len(todo)}"
                    try:
                        credits = tmdb(f"/{kind}/{r['tmdb_id']}/credits")
                    except urllib.error.HTTPError as ex:
                        if ex.code != 404:
                            raise
                        credits = {}
                    con.execute(f"UPDATE {table} SET people=? WHERE id=?", (cast_people(credits), r["id"]))
                    con.commit()
                # Id IMDb: i titoli che avevano gia' la scheda prima che si salvasse
                # ('' = TMDB non lo conosce, non si richiede piu')
                todo = [("items", "movie", r) for r in con.execute(
                    "SELECT id, tmdb_id FROM items WHERE kind='movie' AND tmdb_id IS NOT NULL "
                    "AND imdb_id IS NULL").fetchall()]
                todo += [("shows", "tv", r) for r in con.execute(
                    "SELECT id, tmdb_id FROM shows WHERE tmdb_id IS NOT NULL AND imdb_id IS NULL").fetchall()]
                for n, (table, kind, r) in enumerate(todo, 1):
                    state["message"] = f"Collego le schede a IMDb... {n} di {len(todo)}"
                    try:
                        ext = tmdb(f"/{kind}/{r['tmdb_id']}/external_ids")
                    except urllib.error.HTTPError as ex:
                        if ex.code != 404:
                            raise
                        ext = {}
                    con.execute(f"UPDATE {table} SET imdb_id=? WHERE id=?", (ext.get("imdb_id") or "", r["id"]))
                    con.commit()
            except Exception as ex:  # rete assente, chiave errata...
                state["message"] = f"TMDB non raggiungibile: {ex}"
                print("TMDB error:", repr(ex), flush=True)
                return
        state["message"] = ""
    except Exception as ex:
        state["message"] = f"Errore scansione: {ex}"
        print("Scan error:", repr(ex), flush=True)
    finally:
        con.close()
        announce()
        state["last_scan"] = time.time()
        again = state.pop("again", False)
        state["scanning"] = again
        scan_lock.release()
        if again:   # nel frattempo sono cambiate le cartelle: si ricontrolla subito
            threading.Thread(target=scan, daemon=True).start()


def scan_async():
    if state["scanning"]:
        state["again"] = True
    else:
        state["scanning"] = True
    threading.Thread(target=scan, daemon=True).start()


def split_merged_shows():
    """Una volta sola, dopo il miglioramento degli abbinamenti: le serie diverse
    finite insieme per errore (Dragon Ball e Dragon Ball Z, abbinate entrambe a
    DBZ e poi riunite) vengono separate. Si separa un gruppo di episodi solo se
    il nuovo abbinamento e' sicuro: le correzioni fatte a mano restano.
    Visti e punto di ripresa non si perdono: gli episodi cambiano solo serie."""
    if config.get("classifier", 1) >= 3 or not tmdb_key():
        return
    con = db()
    try:
        cache = {}
        for show in con.execute("SELECT * FROM shows WHERE tmdb_id IS NOT NULL").fetchall():
            groups = {}
            for it in con.execute("SELECT id, path FROM items WHERE show_id=?", (show["id"],)).fetchall():
                root = library_root(it["path"])
                ep = classify(Path(it["path"]), root, cache) if root else None
                if ep:
                    groups.setdefault(show_key(ep[0]), {"title": ep[0], "year": ep[1], "items": []}
                                      )["items"].append((it["id"], ep[4], it["path"]))
            if len(groups) < 2:
                continue
            # A quale scheda TMDB va ogni gruppo: una nuova solo se sicura, se no resta dov'e'
            for key, g in groups.items():
                first = sorted(g["items"], key=lambda x: x[2])[0][2]
                extra = [c for c in folder_candidates(first) if show_key(c[0]) != key]
                res = find_tmdb("show", g["title"], g["year"], extra)
                sure = res and max(name_score(t, res[0]) * w
                                   for t, y, w in [(g["title"], g["year"], 1)] + extra) >= GOOD_MATCH
                g["tmdb"] = res[0]["id"] if sure else show["tmdb_id"]
            if len({g["tmdb"] for g in groups.values()}) < 2:
                continue
            main = groups.get(show["folder"]) or next(iter(groups.values()))
            targets = {main["tmdb"]: show["id"]}
            if main["tmdb"] != show["tmdb_id"]:
                con.execute("UPDATE shows SET title=?, year=?, tmdb_id=?, poster=NULL, backdrop=NULL, "
                            "meta_done=0 WHERE id=?", (main["title"], main["year"], main["tmdb"], show["id"]))
            for key, g in groups.items():
                if g["tmdb"] not in targets:
                    con.execute("DELETE FROM aliases WHERE key=?", (key,))
                    targets[g["tmdb"]] = con.execute(
                        "INSERT INTO shows(folder, title, year, tmdb_id, added_at, library_id, meta_done) "
                        "VALUES(?,?,?,?,?,?,0)",
                        (key, g["title"], g["year"], g["tmdb"], show["added_at"], show["library_id"])).lastrowid
                elif g is not main:
                    con.execute("INSERT OR REPLACE INTO aliases(key, show_id) VALUES(?,?)",
                                (key, targets[g["tmdb"]]))
                print(f"«{g['title']}»: {len(g['items'])} episodi -> TMDB {g['tmdb']}", flush=True)
                for item_id, ep_title, _ in g["items"]:
                    con.execute("UPDATE items SET show_id=?, title=?, poster=NULL, tmdb_id=NULL, "
                                "overview=NULL, meta_done=0 WHERE id=?", (targets[g["tmdb"]], ep_title, item_id))
            con.commit()
        # Film con una scheda che non c'entra col nome del file ('Ran (Kurosawa 1985)'
        # abbinato a un documentario su Kurosawa): si correggono se ora il risultato e' sicuro.
        # Quelli il cui nome somiglia gia' alla scheda (o corretti a mano) non si toccano.
        for r in con.execute("SELECT * FROM items WHERE kind='movie' AND tmdb_id IS NOT NULL").fetchall():
            p, root = Path(r["path"]), library_root(r["path"])
            title, year = parse_title(p.stem)
            if year is None and root and p.parent != root:
                t2, y2 = parse_title(p.parent.name)
                if y2:
                    title, year = t2, y2
            if max(name_score(v, {"title": r["title"], "original_title": r["original_title"]})
                   for v, _ in search_variants(title)) >= 0.75:
                continue
            res = find_tmdb("movie", title, year)
            if res and res[0]["id"] != r["tmdb_id"] and name_score(title, res[0]) >= 0.9                     and (not year or abs(_year(res[0].get("release_date"), year) - year) <= 1):
                print(f"Correggo «{r['title']}» -> «{res[0].get('title')}» ({p.name})", flush=True)
                apply_movie(con, r["id"], res[0]["id"])
                con.commit()
    finally:
        con.close()
    with config_lock:
        config["classifier"] = 3
        save_config()


def reclassify_catalog():
    """Una volta sola, dopo il miglioramento del riconoscimento delle serie
    (miniserie con puntate lunghe come Band of Brothers, nomi di file con un
    errore di battitura come 'True.Detectives.S02E01', poi stagione ed episodio
    separati da un trattino come 'House of Cards - S01 - 01'): si rilegge ogni video gia'
    in catalogo e quelli che ora risultano altro cambiano posto. Gli id dei
    video restano gli stessi, quindi visti e punti di ripresa non si perdono."""
    if config.get("classifier", 1) not in (3, 4, 5):   # prima va fatta la separazione delle serie
        return
    con = db()
    missing = False
    try:
        show_ids = {r["folder"]: r["id"] for r in con.execute("SELECT id, folder FROM shows")}
        show_ids.update({r["key"]: r["show_id"] for r in con.execute(
            "SELECT key, show_id FROM aliases WHERE show_id IN (SELECT id FROM shows)")})
        cache, touched = {}, set()
        rows = con.execute("SELECT id, kind, path, show_id, season, episode, library_id FROM items").fetchall()
        # Quanti file ha ogni episodio salvato: due file sullo stesso episodio con nomi diversi
        # ('S01 - 02' letto 1x01 dalla vecchia versione) vanno riletti
        slots = collections.Counter((r["show_id"], r["season"], r["episode"]) for r in rows if r["kind"] == "episode")
        for it in rows:
            p, root = Path(it["path"]), library_root(it["path"])
            if root is None or not p.is_file():
                missing = missing or root is not None
                continue
            ep = classify(p, root, cache)
            if ep is None:
                continue          # da episodio a film non succede con queste modifiche
            title, year, season, number, ep_title = ep
            key = show_key(title)
            if it["kind"] == "episode" and show_ids.get(key) == it["show_id"]:
                if (it["season"], it["episode"]) != (season, number) and \
                        slots[(it["show_id"], it["season"], it["episode"])] > 1:
                    print(f"Correggo {p.name} -> {season}x{number:02d}", flush=True)
                    con.execute("UPDATE items SET season=?, episode=?, meta_done=0 WHERE id=?",
                                (season, number, it["id"]))
                continue
            if key not in show_ids:
                show_ids[key] = con.execute(
                    "INSERT INTO shows(folder, title, year, added_at, library_id) VALUES(?,?,?,?,?)",
                    (key, title, year, time.time(), it["library_id"])).lastrowid
            print(f"Riclassifico {p.name} -> «{title}» {season}x{number:02d}", flush=True)
            con.execute(
                "UPDATE items SET kind='episode', show_id=?, season=?, episode=?, title=?, "
                "original_title=NULL, year=NULL, overview=NULL, tagline=NULL, poster=NULL, backdrop=NULL, "
                "tmdb_id=NULL, imdb_id=NULL, imdb_rating=NULL, frc=NULL, frc_parts=NULL, poster_pick=NULL, genres=NULL, director=NULL, actors=NULL, people=NULL, rating=NULL, "
                "collection_id=NULL, meta_done=0 WHERE id=?",
                (show_ids[key], season, number, ep_title, it["id"]))
            (IMG / f"thumb_{it['id']}.jpg").unlink(missing_ok=True)
            touched.add(it["show_id"])
        # Le serie rimaste senza episodi (es. 'True Detectives' del 1990) spariscono
        for show_id in touched - {None}:
            if not con.execute("SELECT 1 FROM items WHERE show_id=? LIMIT 1", (show_id,)).fetchone():
                con.execute("DELETE FROM aliases WHERE show_id=?", (show_id,))
                con.execute("DELETE FROM user_shows WHERE show_id=?", (show_id,))
                con.execute("DELETE FROM shows WHERE id=?", (show_id,))
        con.commit()
    finally:
        con.close()
    if not missing:           # un disco scollegato: si riprova al prossimo avvio
        with config_lock:
            config["classifier"] = 6
            save_config()


def auto_relocate():
    """Su un altro PC il disco puo' avere un'altra lettera: se una cartella della
    libreria non c'e' piu' ma la stessa cartella (stesso percorso, e dentro almeno
    uno dei video gia' in catalogo) sta su un altro disco, il percorso viene
    aggiornato da solo. Schede, visti e punti di ripresa restano."""
    get_libraries()
    with config_lock:
        con = db()
        try:
            changed = False
            for lib in config["libraries"]:
                for n, old in enumerate(list(lib["folders"])):
                    if has_content(Path(old)):
                        continue
                    new = moved_folder(old)
                    if not new or any(new in other["folders"] for other in config["libraries"]):
                        continue
                    sample = [r["path"] for r in con.execute(
                        "SELECT path FROM items WHERE substr(path, 1, ?) = ? LIMIT 8",
                        (len(old) + 1, old + "/"))]
                    if sample and not any(os.path.isfile(new + p[len(old):]) for p in sample):
                        continue
                    con.execute("UPDATE OR REPLACE items SET path = ? || substr(path, ?) "
                                "WHERE substr(path, 1, ?) = ?",
                                (new, len(old) + 1, len(old) + 1, old + "/"))
                    lib["folders"][n] = new
                    changed = True
                    print(f"Percorso aggiornato: {display_path(old)} -> {display_path(new)}", flush=True)
            if changed:
                con.commit()
                save_config()
        finally:
            con.close()


def drives_loop():
    """Segue i dischi del computer: quando se ne collega o stacca uno, le cartelle
    che si erano spostate (altra lettera, altro computer) si riallineano e le
    raccolte si rileggono subito, senza aspettare il controllo periodico."""
    seen = None
    while True:
        time.sleep(15)
        try:
            now = {str(d) for d in drive_roots() if has_content(d)}
            if seen is not None and now != seen:
                print("Dischi cambiati:", ", ".join(sorted(display_path(d) for d in now)) or "nessuno", flush=True)
                auto_relocate()
                scan_async()
            seen = now
        except Exception as ex:
            print("Controllo dischi non riuscito:", repr(ex), flush=True)


def new_videos():
    """I video nelle cartelle delle raccolte che la libreria non ha ancora, con
    dimensione e data di modifica (per capire se si stanno ancora copiando)."""
    roots = [Path(p) for lib in get_libraries() for p in lib["folders"]]
    every_root = {str(r) for r in roots}
    con = db(raw=True)
    try:
        known = {r[0] for r in con.execute("SELECT path FROM items")}
    finally:
        con.close()
    out = {}
    for root in roots:
        if not root.is_dir():
            continue
        for p in walk_videos(root, every_root - {str(root)}):
            sp = str(p)
            if sp not in known:
                try:
                    st = p.stat()
                except OSError:
                    continue
                out[sp] = (st.st_size, st.st_mtime)
    return out


def watch_loop():
    """Si accorge in fretta dei video nuovi (e quindi li avvisa presto sul telefono),
    senza aspettare il controllo completo ogni SCAN_INTERVAL_MIN. Ogni minuto
    rilegge solo l'elenco dei file; quando ne compare uno nuovo e ha smesso di
    crescere (stessa dimensione e data del giro prima: copia o download finiti)
    parte la lettura delle raccolte. Un file che la lettura non riesce a prendere
    non la fa ripartire all'infinito: al massimo WATCH_TRIES volte."""
    WATCH_TRIES = 3
    prev, tries = {}, {}
    time.sleep(90)                    # all'avvio la lettura completa la fa gia' scan_loop
    while True:
        time.sleep(WATCH_INTERVAL_SEC)
        try:
            now = new_videos()
            ready = [p for p, sig in now.items()
                     if prev.get(p) == sig and time.time() - sig[1] >= FRESH_FILE_SEC
                     and tries.get(p, 0) < WATCH_TRIES]
            prev = now
            tries = {p: n for p, n in tries.items() if p in now}
            if ready and not state["scanning"]:
                for p in ready:
                    tries[p] = tries.get(p, 0) + 1
                print(f"Video nuovi nelle raccolte: {len(ready)}, li leggo", flush=True)
                scan_async()
        except Exception as ex:
            print("Controllo dei video nuovi non riuscito:", repr(ex), flush=True)


IMDB_RATINGS_URL = "https://datasets.imdbws.com/title.ratings.tsv.gz"


def imdb_ratings(force=False):
    """Voti IMDb dei titoli in catalogo. IMDb non ha un'API gratuita, ma pubblica
    ogni giorno un file con tutti i voti (title.ratings.tsv.gz, circa 8 MB, uso
    personale): si scarica al massimo una volta al giorno (prima, se ci sono titoli
    nuovi ancora senza voto, ogni 6 ore) e si tengono solo i titoli che ci sono qui."""
    con = db()
    try:
        want = {}
        for table in ("items", "shows"):
            for r in con.execute(f"SELECT id, imdb_id, imdb_rating FROM {table} WHERE imdb_id LIKE 'tt%'"):
                want.setdefault(r["imdb_id"], []).append((table, r["id"], r["imdb_rating"]))
        if not want:
            return
        last = float(config.get("imdb_ratings_at") or 0)
        fresh = any(v[2] is None for refs in want.values() for v in refs)
        if not force and time.time() - last < (6 if fresh else 24) * 3600:
            return
        found = {}
        req = urllib.request.Request(IMDB_RATINGS_URL, headers={"User-Agent": "media-server"})
        with urllib.request.urlopen(req, timeout=60) as r, gzip.GzipFile(fileobj=r) as gz:
            for line in io.TextIOWrapper(gz, "utf-8"):
                tconst, _, rest = line.partition("\t")
                if tconst in want:
                    rating, _, votes = rest.strip().partition("\t")
                    try:
                        found[tconst] = (float(rating), int(votes))
                    except ValueError:
                        pass
        for tconst, refs in want.items():
            rating, votes = found.get(tconst, (0, 0))   # 0: IMDb non ha ancora voti per questo titolo
            for table, row_id, _ in refs:
                con.execute(f"UPDATE {table} SET imdb_rating=?, imdb_votes=? WHERE id=?", (rating, votes, row_id))
        con.commit()
        print(f"Voti IMDb aggiornati: {len(found)} titoli su {len(want)}", flush=True)
    finally:
        con.close()
    with config_lock:
        config["imdb_ratings_at"] = time.time()
        save_config()


def scan_loop():
    try:
        split_merged_shows()
    except Exception as ex:   # rete assente: si riprova al prossimo avvio
        print("Separazione serie non riuscita:", repr(ex), flush=True)
    try:
        reclassify_catalog()
    except Exception as ex:
        print("Riclassificazione non riuscita:", repr(ex), flush=True)
    if config.get("show_posters", 0) < 1:
        # Una volta sola: le serie riprendono la scheda con la nuova scelta della
        # locandina (vedi show_poster), al prossimo giro della scansione
        con = db(raw=True)
        try:
            con.execute("UPDATE shows SET meta_done=0 WHERE tmdb_id IS NOT NULL")
            con.commit()
        finally:
            con.close()
        with config_lock:
            config["show_posters"] = 1
            save_config()
    while True:
        try:
            auto_relocate()
        except Exception as ex:
            print("Aggiornamento percorsi non riuscito:", repr(ex), flush=True)
        scan()
        try:
            imdb_ratings()
        except Exception as ex:   # IMDb non raggiungibile: si riprova al prossimo giro
            print("Voti IMDb non scaricati:", repr(ex), flush=True)
        try:
            frc_fill()
        except Exception as ex:   # TMDB non raggiungibile: si riprova al prossimo giro
            print("FRC Meter non calcolati:", repr(ex), flush=True)
        try:
            tracks_fill()
        except Exception as ex:
            print("HDR e lingue dei file non letti:", repr(ex), flush=True)
        time.sleep(max(1, SCAN_INTERVAL_MIN) * 60)


# --------------------------------------------------------------------------
# Serializzazione
# --------------------------------------------------------------------------

def img_url(name):
    return f"/api/image/{name}" if name else None


def jlist(text):
    try:
        return json.loads(text) if text else []
    except ValueError:
        return []


def quality(r):
    w, h = r["width"] or 0, r["height"] or 0
    if w >= 3800 or h >= 2000:
        return "4K"
    if w >= 1900 or h >= 1000:
        return "1080p"
    if w >= 1260 or h >= 700:
        return "720p"
    return "SD" if (w or h) else ""


def frc_json(r):
    """FRC Meter per le app: {"value": 0-100, "parts": {criterio: 0-10}} o None."""
    v = r["frc"] if "frc" in r.keys() else None
    if v is None or v < 0:
        return None
    parts = r["frc_parts"] if "frc_parts" in r.keys() else None
    try:
        parts = json.loads(parts) if parts else {}
    except ValueError:
        parts = {}
    return {"value": v, "parts": parts}


def item_json(r, show=None):
    d = {k: r[k] for k in ("id", "kind", "title", "original_title", "year", "overview",
                           "tagline", "duration", "position", "watched", "season",
                           "episode", "show_id", "added_at", "director", "rating",
                           "library_id")}
    d["watched"] = bool(d["watched"])
    d["fav"] = bool(r["fav"])
    d["genres"] = jlist(r["genres"])
    d["actors"] = jlist(r["actors"])
    d["quality"] = quality(r)
    d["thumb"] = img_url(r["poster"]) if r["kind"] == "episode" and r["poster"] else f"/api/thumb/{r['id']}"
    d["poster"] = img_url(r["poster"]) if r["kind"] == "movie" else None
    d["backdrop"] = img_url(r["backdrop"])
    d["matched"] = bool(r["tmdb_id"])
    # Il titolo TMDB dei film: per le liste dell'account, uguali su ogni server
    d["tmdb"] = r["tmdb_id"] if r["kind"] == "movie" and r["tmdb_id"] else None
    d["imdb"] = (r["imdb_id"] if "imdb_id" in r.keys() else None) or None
    d["imdb_rating"] = (r["imdb_rating"] if "imdb_rating" in r.keys() else None) or None
    d["frc"] = frc_json(r)
    keys = r.keys()
    for k in ("hdr", "alangs", "slangs"):   # None = file non ancora letto
        d[k] = r[k] if k in keys else None
    # Su un disco scollegato: la scheda resta, con il posto dove dovrebbe trovarsi il file
    path = r["path"] if "path" in r.keys() else None
    if path and is_offline(path):
        d["offline"] = True
        d["where"] = display_path(path)
        d["disk"] = disk_of(path)[0]
    if r["kind"] == "episode":
        if not d["title"]:
            d["title"] = f"Episodio {r['episode']}"
        if show is not None:
            d["show_title"] = show["title"]
            d["poster"] = img_url(show["poster"])
            d["backdrop"] = img_url(show["backdrop"])
    return d


def show_json(con, r):
    d = {k: r[k] for k in ("id", "title", "original_title", "year", "overview",
                           "added_at", "director", "rating", "library_id")}
    d["kind"] = "show"
    d["imdb"] = (r["imdb_id"] if "imdb_id" in r.keys() else None) or None
    d["imdb_rating"] = (r["imdb_rating"] if "imdb_rating" in r.keys() else None) or None
    d["frc"] = frc_json(r)
    d["fav"] = bool(r["fav"])
    d["genres"] = jlist(r["genres"])
    d["actors"] = jlist(r["actors"])
    d["poster"] = img_url(r["poster"])
    d["backdrop"] = img_url(r["backdrop"])
    d["matched"] = bool(r["tmdb_id"])
    d["tmdb"] = r["tmdb_id"] or None
    c = con.execute(
        "SELECT COUNT(*) n, SUM(watched) w, MIN(id) first, MAX(added_at) latest, "
        "COUNT(DISTINCT season) s, MAX(width) width, MAX(height) height, "
        "AVG(CASE WHEN duration>0 THEN duration END) ep, COUNT(hdr) probed, "
        "GROUP_CONCAT(NULLIF(hdr, '')) hdr, GROUP_CONCAT(NULLIF(alangs, '')) al, GROUP_CONCAT(NULLIF(slangs, '')) sl "
        "FROM items WHERE show_id=?", (r["id"],)).fetchone()
    d["episodes"] = c["n"]
    d["seasons_count"] = c["s"]
    d["unwatched"] = c["n"] - (c["w"] or 0)
    d["watched"] = c["n"] > 0 and d["unwatched"] == 0
    d["latest"] = c["latest"]
    d["quality"] = quality(c)  # la migliore tra gli episodi
    d["ep_duration"] = round(c["ep"]) if c["ep"] else 0   # durata media di una puntata (secondi)
    # HDR e lingue: l'unione di quelle degli episodi gia' letti (None = nessuno ancora letto)
    def union(text):
        out = []
        for v in (text or "").split(","):
            if v and v not in out:
                out.append(v)
        return ",".join(out)
    probed = c["probed"] if "probed" in c.keys() else 0
    d["hdr"] = union(c["hdr"]) if probed else None
    d["alangs"] = union(c["al"]) if probed else None
    d["slangs"] = union(c["sl"]) if probed else None
    d["thumb"] = f"/api/thumb/{c['first']}" if c["first"] else None
    return d


def collection_rows(con, only=0):
    """Le saghe di cui in catalogo ci sono almeno due film (una sola se 'only')."""
    return con.execute(
        "SELECT c.*, COUNT(DISTINCT i.tmdb_id) n, COUNT(DISTINCT CASE WHEN i.watched=0 THEN i.tmdb_id END) todo, "
        "MIN(i.year) y1, MAX(i.year) y2, MAX(i.added_at) latest, AVG(NULLIF(i.rating, 0)) rating, "
        "MIN(i.id) first FROM collections c JOIN items i ON i.collection_id=c.id AND i.kind='movie' "
        "WHERE (?=0 OR c.id=?) GROUP BY c.id HAVING COUNT(DISTINCT i.tmdb_id)>=2 "
        "ORDER BY c.name COLLATE NOCASE", (only, only)).fetchall()


def collection_json(con, r):
    poster = r["poster"]
    if not poster:   # la saga non ha una locandina sua: si usa quella del primo film
        first = con.execute("SELECT poster FROM items WHERE collection_id=? AND poster IS NOT NULL "
                            "ORDER BY year LIMIT 1", (r["id"],)).fetchone()
        poster = first["poster"] if first else None
    today = time.strftime("%Y-%m-%d")
    released = [p for p in jlist(r["parts"]) if p.get("date") and p["date"] <= today]
    return {"id": r["id"], "kind": "collection", "title": saga_name(r["name"]),
            "overview": r["overview"] or "", "poster": img_url(poster),
            "backdrop": img_url(r["backdrop"]), "thumb": f"/api/thumb/{r['first']}",
            "count": r["n"], "total": max(len(released), r["n"]), "unwatched": r["todo"],
            "watched": r["todo"] == 0, "year": r["y1"], "year_to": r["y2"],
            "rating": round(r["rating"], 1) if r["rating"] else 0, "latest": r["latest"],
            "genres": []}


def get_item(con, item_id):
    r = con.execute("SELECT * FROM items WHERE id=?", (item_id,)).fetchone()
    if not r:
        raise HTTPException(404, "Elemento non trovato")
    return r


def get_show(con, show_id):
    return con.execute("SELECT * FROM shows WHERE id=?", (show_id,)).fetchone()


def next_episode(con, r):
    if r["kind"] != "episode":
        return None
    return con.execute(
        "SELECT * FROM items WHERE show_id=? AND (season>? OR (season=? AND episode>?)) "
        "ORDER BY season, episode LIMIT 1",
        (r["show_id"], r["season"], r["season"], r["episode"])).fetchone()


SUB_TAGS = {"forced", "forzati", "forzato", "sdh", "hi", "cc", "full", "default"}


def _sub_words(name):
    """Parole di un nome file, senza punteggiatura: 'Toro.Scatenato_1980' -> ['toro', 'scatenato', '1980']."""
    return [w for w in re.split(r"[^0-9a-z]+", name.lower()) if w]


def _sub_split(stem):
    """Separa il nome del film dalla coda di lingua e tipo:
    'Toro.Scatenato_ita_forced' -> ('Toro.Scatenato', 'ita_forced')."""
    parts = re.split(r"([._\- ]+)", stem)
    cut = len(parts)
    while cut >= 1 and (parts[cut - 1].lower() in LANGS or parts[cut - 1].lower() in SUB_TAGS):
        cut -= 2
    cut = max(cut, 0)
    base = "".join(parts[:cut])
    return base, "".join(parts[cut:]).strip(" .-_")


def subtitle_files(path, item_id=None):
    """I sottotitoli accanto al video e, dopo, quelli scaricati da internet
    (in data/subs/<id>/, perche' i dischi dei video sono in sola lettura).
    L'ordine conta: /api/subs/<id>/<n> li indica per posizione."""
    p = Path(path)
    out = []
    try:
        files = sorted(p.parent.iterdir())
    except OSError:
        files = []
    subs = [f for f in files if f.suffix.lower() in SUB_EXT]
    # Un solo video nella cartella: i sottotitoli sono suoi anche se hanno un altro nome
    alone = sum(1 for f in files if f.suffix.lower() in VIDEO_EXT) == 1
    video = _sub_words(p.stem)
    for f in subs:
        if f.stem.lower().startswith(p.stem.lower()):
            out.append((f, f.stem[len(p.stem):].strip(" .-_")))
            continue
        # Nome diverso (Toro.Scatenato_ita_forced.srt per Toro Scatenato (1980).mkv):
        # tolti lingua e "forced" in coda, il resto deve stare all'inizio del video
        # (o viceversa), ignorando punti, trattini, maiuscole e simili
        base, tag = _sub_split(f.stem)
        words = _sub_words(base)
        if alone or (words and video and (video[:len(words)] == words
                                          or words[:len(video)] == video)):
            out.append((f, tag))
    if item_id is not None:
        try:
            for f in sorted((SUBS_DIR / str(int(item_id))).iterdir()):
                if f.suffix.lower() in SUB_EXT:
                    out.append((f, f.stem + ".online"))
        except OSError:
            pass
    return out


LANGS = {"it": "Italiano", "ita": "Italiano", "en": "English", "eng": "English",
         "es": "Español", "spa": "Español", "fr": "Français", "fre": "Français",
         "de": "Deutsch", "ger": "Deutsch"}
BROWSER_VIDEO = {"h264", "vp8", "vp9", "av1"}
BROWSER_AUDIO = {"", "aac", "mp3", "opus", "vorbis", "flac"}
BROWSER_EXT = {".mp4", ".m4v", ".webm", ".mkv", ".mov"}


def play_info(con, r):
    show = get_show(con, r["show_id"]) if r["show_id"] else None
    title = r["title"] or ""
    subtitle = str(r["year"] or "")
    if r["kind"] == "episode":
        subtitle = f"S{r['season']} · E{r['episode']}  {r['title'] or ''}".strip()
        title = show["title"] if show else title
    subs = []
    for i, (_, tag) in enumerate(subtitle_files(r["path"], r["id"])):
        code = (re.split(r"[._\- ]", tag)[0] or "").lower()     # it.forced, ita_forced, ITA-sdh
        online = tag.endswith(".online")
        label = LANGS.get(code, code.upper() if online else (tag or "Sottotitoli"))
        # Forzati (Film.it.forced.srt): traducono solo cartelli e frasi in un'altra
        # lingua, e i player li accendono da soli
        forced = any(w in tag.lower() for w in ("forced", "forzat"))
        subs.append({"url": f"/api/subs/{r['id']}/{i}",
                     "label": label + (" · forzati" if forced and code in LANGS else "")
                              + (" · da internet" if online else ""),
                     "lang": code[:2] if code in LANGS else "", "online": online, "forced": forced})
    nxt = next_episode(con, r)
    saga = saga_next(con, r)
    # Gruppo per ricordare lingua audio e sottotitoli: la serie (episodi), la saga o
    # tutti i film. Per nome, cosi' vale anche per le serie degli amici.
    group = ""
    if r["kind"] == "episode" and (show or r["title"]):
        group = "show:" + ((show["title"] if show else "") or r["title"] or "").strip().lower()
    elif r["collection_id"]:
        c = con.execute("SELECT name FROM collections WHERE id=?", (r["collection_id"],)).fetchone()
        if c and c["name"]:
            group = "saga:" + saga_name(c["name"]).lower()
    if not group and r["kind"] == "movie":
        group = "film"            # film fuori da una saga: la scelta vale per gli altri film
    vcodec, pix = r["vcodec"] or "", r["pix"] or ""
    direct = (Path(r["path"]).suffix.lower() in BROWSER_EXT
              and vcodec in BROWSER_VIDEO
              and (vcodec != "h264" or pix in ("yuv420p", "yuvj420p"))
              and (r["acodec"] or "") in BROWSER_AUDIO)
    return {"id": r["id"], "title": title, "subtitle": subtitle,
            # Qualita' del file (4K, 1080p...), nel player accanto all'anno
            "quality": quality(r),
            # Fps del video: l'app TV ci accorda la frequenza dello schermo
            "fps": video_fps(con, r),
            # Episodio di una serie: il player ricorda la traccia audio scelta per tutta la serie
            "show_id": r["show_id"] or 0,
            "group": group,
            "url": f"/api/stream/{r['id']}", "transcode": f"/api/transcode/{r['id']}",
            # Qualita' adattiva online: + /<gettone del player>/master.m3u8?audio=N
            "abr": f"/api/abr/{r['id']}" if abr_ok(r) else "",
            "browser_direct": direct, "vcodec": vcodec, "bits": 10 if "10" in pix else 8,
            # Video HDR: il player lo scrive accanto alla qualita' quando arriva com'e' allo schermo
            "hdr": "10" in pix and is_hdr(r["path"]),
            # Audio del file: l'app Samsung (lettore della TV) legge l'originale se non e' DTS/TrueHD
            "acodec": r["acodec"] or "",
            "start": 0 if r["watched"] else (r["position"] or 0),
            "duration": r["duration"] or 0, "subs": subs,
            # Bitrate del file (kbit/s): online, se la linea regge, si guarda l'originale
            "kbps": int((r["size"] or 0) * 8 / 1000 / r["duration"]) if r["duration"] else 0, "orig_ok": True,
            # Si possono cercare sottotitoli su internet (chiavi comuni o propria)
            "subs_online": subs_available(),
            "next": nxt["id"] if nxt else 0,
            # Cosa mostrare nel conto alla rovescia di fine episodio
            "next_label": (f"S{nxt['season']} · E{nxt['episode']}  {nxt['title'] or ''}".strip()
                           if nxt else ""),
            # Il film che viene dopo nella stessa saga: il player lo propone, non parte da solo
            "saga": saga,
            # Sigle: «Salta intro» e il prossimo episodio appena partono i titoli di coda
            **marks_info(r),
            # Il player della TV non ha i cookie della pagina: entra con questo gettone
            "session": (CURRENT.get() or {}).get("session") or ""}


def saga_next(con, r):
    """Per un film che fa parte di una saga: il film successivo in ordine di uscita
    tra quelli in catalogo. None se non c'e' una saga o questo e' l'ultimo."""
    if r["kind"] != "movie" or not r["collection_id"]:
        return None
    c = con.execute("SELECT * FROM collections WHERE id=?", (r["collection_id"],)).fetchone()
    if not c:
        return None
    order = {p["id"]: n for n, p in enumerate(jlist(c["parts"]))}
    items = con.execute("SELECT * FROM items WHERE collection_id=? AND kind='movie'",
                        (r["collection_id"],)).fetchall()
    items.sort(key=lambda x: (order.get(x["tmdb_id"], len(order)), x["year"] or 9999, x["title"] or ""))
    ids = [x["id"] for x in items]
    at = ids.index(r["id"]) if r["id"] in ids else -1
    if at < 0 or at + 1 >= len(items):
        return None
    n = items[at + 1]
    return {"id": n["id"], "title": n["title"] or "", "year": n["year"] or 0,
            "name": saga_name(c["name"]), "number": at + 2, "count": len(items)}


# ---- Sigle degli episodi -------------------------------------------------------
# Un thread guarda episodio per episodio dove sono la sigla iniziale e quella
# finale (vedi sigle.py): prima quello appena avviato, poi le stagioni che si
# stanno guardando, poi tutte le altre, ma solo quando nessuno sta guardando
# (legge dal disco dei video e impegna un po' il processore).

MARKS_V = 1                           # aumentarlo fa rifare il riconoscimento a tutti
MOVIE_MARKS_V = 1                     # lo stesso per i titoli di coda dei film
RECAP_V = 1                           # lo stesso per il riassunto
RECAP_BACK = 3                        # episodi precedenti in cui cercare gli spezzoni del riassunto
SIGLE_DIR = DATA / "sigle"            # impronte dell'audio, per confrontare gli episodi aggiunti dopo
sigle_wake = threading.Event()
sigle_urgent = []                     # episodi appena avviati: hanno la precedenza
sigle_lock = threading.Lock()
sigle_skip = {}                       # (serie, stagione) con file non raggiungibili -> quando riprovare


def marks_missing(r):
    if r["kind"] == "movie":
        return (r["marks_v"] or 0) < MOVIE_MARKS_V
    return r["kind"] == "episode" and (r["marks_v"] or 0) < MARKS_V


def recap_missing(r):
    return r["kind"] == "episode" and (r["recap_v"] or 0) < RECAP_V


def marks_info(r):
    intro = r["intro_s"] is not None and r["intro_e"] and r["intro_e"] > r["intro_s"]
    recap = r["recap_s"] is not None and r["recap_e"] and r["recap_e"] > r["recap_s"]
    return {"recap_start": round(r["recap_s"], 2) if recap else 0,
            "recap_end": round(r["recap_e"], 2) if recap else 0,
            "intro_start": round(r["intro_s"], 2) if intro else 0,
            "intro_end": round(r["intro_e"], 2) if intro else 0,
            "credits": round(r["credits_s"], 2) if r["credits_s"] else 0,
            # Ancora da guardare: il player le richiede tra poco a /api/marks
            "marks_pending": marks_missing(r)}


def sigle_now(r):
    """Un episodio appena avviato: lo si analizza subito (con il successivo)."""
    with sigle_lock:
        if r["id"] not in sigle_urgent:
            sigle_urgent.append(r["id"])
    sigle_wake.set()


def sigle_key(r, part):
    """Nome dell'impronta: cambia se cambia il file."""
    return f"{r['id']}-{int(r['size'] or 0)}-{int(r['duration'] or 0)}-{part}"


def sigle_points(r, part, nice, stop=None):
    head, tail = sigle.windows(r["duration"] or 0)
    # "f": tutto l'audio (solo per gli spezzoni del riassunto, e solo senza fretta)
    start, length = head if part == "h" else tail if part == "t" else (0.0, float(r["duration"] or 0))
    return sigle.cached(SIGLE_DIR, sigle_key(r, part), r["path"], start, length, nice, stop)


def sigle_stop():
    """Il riconoscimento senza fretta si ferma se qualcuno guarda o c'e' un episodio urgente."""
    return bool(sigle_urgent) or updater.busy()


def sigle_recap(con, r):
    """Cerca il riassunto «Nelle puntate precedenti» dell'episodio r tra gli spezzoni
    degli episodi prima. Pesa sul disco (legge tutto l'audio di quegli episodi, una
    volta sola): gira solo senza fretta e si ferma se qualcuno inizia a guardare.
    False = interrotto, da riprendere; None = file non raggiungibile."""
    if not Path(r["path"]).is_file():
        return None
    dur = r["duration"] or 0
    found = None
    if dur >= sigle.MIN_EPISODE:
        prev = con.execute(
            "SELECT * FROM items WHERE show_id=? AND kind='episode' AND (season<? OR (season=? AND episode<?)) "
            "ORDER BY season DESC, episode DESC, id LIMIT 12",
            (r["show_id"], r["season"] or 0, r["season"] or 0, r["episode"] or 0)).fetchall()
        picked, seen = [], set()
        for o in prev:
            key = (o["season"], o["episode"])
            if key in seen or (o["duration"] or 0) < sigle.MIN_EPISODE or not Path(o["path"]).is_file():
                continue
            seen.add(key)
            picked.append(o)
            if len(picked) >= RECAP_BACK:
                break
        if picked:
            a = sigle_points(r, "h", True, sigle_stop)
            others = []
            for o in picked:
                b = sigle_points(o, "f", True, sigle_stop)
                if not b and sigle_stop():
                    return False
                skip = []
                if o["intro_s"] is not None and o["intro_e"]:
                    skip.append((o["intro_s"], o["intro_e"]))
                if o["credits_s"]:
                    skip.append((o["credits_s"], float(o["duration"] or 0) + 1))
                others.append((b, skip))
            intro = (r["intro_s"], r["intro_e"]) if r["intro_s"] is not None and r["intro_e"] else None
            found = sigle.find_recap(a, others, [intro] if intro else [], intro[1] if intro else 0.0)
    con.execute("UPDATE items SET recap_s=?, recap_e=?, recap_v=? WHERE id=?",
                (found[0] if found else None, found[1] if found else None, RECAP_V, r["id"]))
    con.commit()
    return True


def sigle_episode(con, r, season, nice):
    """Trova e salva le sigle dell'episodio r. 'season' = gli episodi della stessa
    stagione (righe del catalogo), in ordine. False se il file non si raggiunge."""
    if not Path(r["path"]).is_file():
        return False
    found = sigle.from_chapters(r["path"])
    intro, credits = found["intro"], found["credits"]
    if found["recap"]:            # capitolo «Recap»: esatto, niente da cercare nell'audio
        con.execute("UPDATE items SET recap_s=?, recap_e=?, recap_v=? WHERE id=?",
                    (found["recap"][0], found["recap"][1], RECAP_V, r["id"]))
    dur = r["duration"] or 0
    if dur >= sigle.MIN_EPISODE and (intro is None or credits is None):
        tail = sigle.windows(dur)[1]
        # Con chi confrontarlo: i vicini (stessa sigla quasi di sicuro), mai un altro
        # file dello stesso episodio (sarebbe tutto "in comune")
        at = next((k for k, x in enumerate(season) if x["id"] == r["id"]), 0)
        others = [season[k] for k in (at + 1, at - 1, at + 2, at - 2, at + 3)
                  if 0 <= k < len(season) and season[k]["episode"] != r["episode"]
                  and (season[k]["duration"] or 0) >= sigle.MIN_EPISODE
                  and Path(season[k]["path"]).is_file()][:3]
        mine = {}
        for o in others:
            if intro is None:
                a = mine.setdefault("h", sigle_points(r, "h", nice))
                intro = sigle.find_intro(a, sigle_points(o, "h", nice))
            if credits is None:
                a = mine.setdefault("t", sigle_points(r, "t", nice))
                c = sigle.find_credits(a, sigle_points(o, "t", nice), tail[0])
                # Un tratto in comune fin dall'inizio della finestra: due copie dello stesso video
                credits = c if c is not None and c > tail[0] + 2 else None
            if intro is not None and credits is not None:
                break
    # L'audio non basta (episodio da solo, sigla finale diversa): titoli dall'immagine
    if credits is None and dur >= sigle.MIN_EPISODE:
        credits = sigle.credits_by_image(r["path"], dur, True, window=sigle.windows(dur)[1][1])
    # Una sigla finale che parte a meta' episodio non e' una sigla finale
    if credits is not None and (credits < dur * 0.6 or credits > dur - 5):
        credits = None
    con.execute("UPDATE items SET intro_s=?, intro_e=?, credits_s=?, marks_v=? WHERE id=?",
                (intro[0] if intro else None, intro[1] if intro else None, credits, MARKS_V, r["id"]))
    con.commit()
    return True


def sigle_movie(con, r, stop=None):
    """Titoli di coda di un film: dal capitolo «Credits» se c'e', altrimenti
    dall'immagine. Sempre senza fretta (il film puo' essere in riproduzione: il disco
    e il processore restano a chi guarda). False se il file non si raggiunge o se ci
    si e' fermati a meta'."""
    if not Path(r["path"]).is_file():
        return False
    dur = float(r["duration"] or 0)
    credits = sigle.from_chapters(r["path"])["credits"]
    if credits is None and dur >= 20 * 60:
        credits = sigle.credits_by_image(r["path"], dur, True, stop)
        if credits is None and stop and stop():
            return False
    if credits is not None and (credits < dur * 0.6 or credits > dur - 5):
        credits = None
    con.execute("UPDATE items SET credits_s=?, marks_v=? WHERE id=?", (credits, MOVIE_MARKS_V, r["id"]))
    con.commit()
    return True


def sigle_film(con, r, stop=None):
    try:
        if not sigle_movie(con, r, stop) and not (stop and stop()):
            sigle_skip[("movie", r["id"])] = time.time() + 3600
    except Exception as ex:
        print("Titoli di coda non riconosciuti:", r["path"], repr(ex), flush=True)
        con.execute("UPDATE items SET marks_v=? WHERE id=?", (MOVIE_MARKS_V, r["id"]))
        con.commit()


def sigle_season(con, show_id, season_no, only=None, nice=True):
    """Analizza gli episodi ancora da fare di una stagione (o solo quelli in 'only').
    Si ferma se arriva un episodio con la precedenza o se qualcuno inizia a guardare."""
    season = con.execute("SELECT * FROM items WHERE show_id=? AND season IS ? AND kind='episode' "
                         "ORDER BY episode, id", (show_id, season_no)).fetchall()
    todo = [x for x in season if (x["id"] in only if only else marks_missing(x))]
    missing = False
    for r in todo:
        if only is None and (sigle_urgent or updater.busy()):
            return
        try:
            if not sigle_episode(con, r, season, nice):
                missing = True
        except Exception as ex:
            print("Sigle non riconosciute:", r["path"], repr(ex), flush=True)
            con.execute("UPDATE items SET marks_v=? WHERE id=?", (MARKS_V, r["id"]))
            con.commit()
    if only is not None:
        return
    # Poi il riassunto, con le sigle ormai trovate (servono per non scambiarle per spezzoni)
    for x in season:
        r = con.execute("SELECT * FROM items WHERE id=?", (x["id"],)).fetchone()
        if not r or not recap_missing(r) or marks_missing(r):
            continue
        if sigle_stop():
            return
        try:
            done = sigle_recap(con, r)
            if done is None:
                sigle_skip[(show_id, season_no)] = time.time() + 3600
            if not done:
                return
        except Exception as ex:
            print("Riassunto non riconosciuto:", r["path"], repr(ex), flush=True)
            con.execute("UPDATE items SET recap_v=? WHERE id=?", (RECAP_V, r["id"]))
            con.commit()
    if missing:
        sigle_skip[(show_id, season_no)] = time.time() + 3600


def sigle_loop():
    time.sleep(30)                    # prima lascia partire il resto del server
    while True:
        try:
            with sigle_lock:
                urgent = sigle_urgent.pop(0) if sigle_urgent else None
            con = db(raw=True)
            try:
                if urgent is not None:
                    r = con.execute("SELECT * FROM items WHERE id=?", (urgent,)).fetchone()
                    if r and r["kind"] == "movie" and marks_missing(r):
                        # Un film appena avviato: i titoli servono alla fine, c'e' tempo
                        sigle_film(con, r)
                    elif r and marks_missing(r):
                        sigle_season(con, r["show_id"], r["season"], only={r["id"]}, nice=False)
                        # Anche il prossimo episodio: sara' pronto quando parte
                        nxt = next_episode(con, r)
                        if nxt and marks_missing(nxt):
                            sigle_season(con, nxt["show_id"], nxt["season"], only={nxt["id"]}, nice=False)
                    continue
                if updater.busy():
                    sigle_wake.wait(120)
                    sigle_wake.clear()
                    continue
                now = time.time()
                # Prima le stagioni che qualcuno sta guardando, poi le aggiunte di recente.
                # Il riassunto (che legge episodi interi) solo nelle serie che si guardano
                rows = con.execute(
                    "SELECT i.show_id, i.season, MAX(COALESCE(u.lp, 0)) AS lp, MAX(i.id) AS last FROM items i "
                    "LEFT JOIN (SELECT item_id, MAX(last_played) AS lp FROM user_items GROUP BY item_id) u "
                    "ON u.item_id = i.id WHERE i.kind='episode' AND (COALESCE(i.marks_v, 0) < ? OR "
                    "(COALESCE(i.recap_v, 0) < ? AND i.show_id IN (SELECT DISTINCT j.show_id FROM items j "
                    "JOIN user_items w ON w.item_id = j.id WHERE w.last_played > 0))) "
                    "GROUP BY i.show_id, i.season ORDER BY lp DESC, last DESC", (MARKS_V, RECAP_V)).fetchall()
                pick = next((x for x in rows if sigle_skip.get((x["show_id"], x["season"]), 0) < now), None)
                if pick is None:
                    # Poi i film: prima quelli guardati di recente, poi gli ultimi aggiunti
                    films = con.execute(
                        "SELECT i.* FROM items i LEFT JOIN (SELECT item_id, MAX(last_played) AS lp FROM user_items "
                        "GROUP BY item_id) u ON u.item_id = i.id WHERE i.kind='movie' AND COALESCE(i.marks_v, 0) < ? "
                        "ORDER BY COALESCE(u.lp, 0) DESC, i.id DESC LIMIT 50", (MOVIE_MARKS_V,)).fetchall()
                    film = next((x for x in films if sigle_skip.get(("movie", x["id"]), 0) < now), None)
                    if film is not None:
                        sigle_film(con, film, sigle_stop)
                        continue
                if pick is None:
                    sigle_wake.wait(600)
                    sigle_wake.clear()
                    continue
                sigle_season(con, pick["show_id"], pick["season"])
            finally:
                con.close()
        except Exception as ex:
            print("Riconoscimento delle sigle non riuscito:", repr(ex), flush=True)
            time.sleep(60)


# --------------------------------------------------------------------------
# API
# --------------------------------------------------------------------------

app = FastAPI(title="BunkerPlex", docs_url=None, redoc_url=None, openapi_url=None)


class SmallAndFast:
    """Comprime elenchi e pagine (l'elenco di una raccolta pesa centinaia di KB:
    compresso arriva alla TV in un quinto del tempo). Video e immagini passano
    cosi' come sono: sono gia' compressi e devono restare 'saltabili'."""
    RAW = ("/api/stream", "/api/transcode", "/api/hls/", "/api/abr/", "/api/image", "/api/thumb", "/BunkerPlex.apk",
           "/api/share/stream", "/api/share/transcode", "/api/share/hls/",
           "/api/share/image", "/api/share/thumb", "/api/friend/")
    PLAYING = ("/api/stream", "/api/transcode", "/api/hls/", "/api/abr/", "/api/progress", "/api/share/stream",
               "/api/share/transcode", "/api/share/hls/")

    def __init__(self, inner):
        self.inner = inner
        self.gzip = GZipMiddleware(inner, minimum_size=2048, compresslevel=5)

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http" and (scope.get("server") or ("", 0))[1] != SHARE_PORT:
            learn_lan(scope)
        if scope["type"] == "http" and scope["path"].startswith(self.PLAYING):
            updater.playing()     # qualcuno sta guardando: l'aggiornamento automatico aspetta
        if scope["type"] == "http" and not scope["path"].startswith(self.RAW):
            await self.gzip(scope, receive, send)
        else:
            await self.inner(scope, receive, send)


app.add_middleware(SmallAndFast)


async def read_json(request):
    """Il corpo della richiesta come dizionario (400 se non e' JSON valido)."""
    try:
        body = await request.json()
    except ValueError:
        raise HTTPException(400, "Richiesta non valida")
    if not isinstance(body, dict):
        raise HTTPException(400, "Richiesta non valida")
    return body


def migrate_catalog():
    """Dopo un miglioramento del riconoscimento, i titoli rimasti senza scheda
    vengono tolti dal catalogo e riletti da capo (i file non si toccano)."""
    if config.get("classifier", 1) >= 2:
        return
    con = db()
    try:
        for r in con.execute("SELECT id FROM items WHERE kind='movie' AND tmdb_id IS NULL").fetchall():
            (IMG / f"thumb_{r['id']}.jpg").unlink(missing_ok=True)
        con.execute("DELETE FROM items WHERE kind='movie' AND tmdb_id IS NULL")
        con.execute("UPDATE shows SET meta_done=0 WHERE tmdb_id IS NULL")
        con.commit()
    finally:
        con.close()
    with config_lock:
        config["classifier"] = 2
        save_config()


NO_DATA_PAGE = """<!doctype html><html lang="it"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>BunkerPlex</title>
<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
background:#06100b;color:#effaf4;font-family:system-ui,sans-serif;text-align:center">
<div style="max-width:34rem;padding:2rem"><h1 style="color:#4cbf7f">Catalogo non raggiungibile</h1>
<p style="font-size:1.2rem;line-height:1.6">%s</p>
<p style="color:#9a9aa8">La tua libreria non è persa: è sul disco. Questa pagina si riaggiorna da sola.</p></div>
<script>setTimeout(function () { location.reload(); }, 8000);</script></body></html>"""


@app.middleware("http")
async def need_data(request: Request, call_next):
    """Senza il disco del catalogo il server resta acceso solo per dirlo."""
    if not DATA_PROBLEM:
        return await call_next(request)
    if request.url.path.startswith("/api/"):
        return Response(json.dumps({"detail": DATA_PROBLEM}), status_code=503,
                        media_type="application/json")
    return Response(NO_DATA_PAGE % DATA_PROBLEM, status_code=503,
                    media_type="text/html; charset=utf-8", headers={"Cache-Control": "no-store"})


@app.on_event("startup")
def startup():
    # Lavori una tantum dopo un aggiornamento (es. cartelle spostate): vedi migrazioni.py
    try:
        migrazioni.run()
    except Exception as ex:
        print("Migrazioni non riuscite:", repr(ex), flush=True)
    if DATA_PROBLEM:
        print("ATTENZIONE:", DATA_PROBLEM, flush=True)
        return
    init_db()
    migrate_catalog()
    ensure_identity()
    threading.Thread(target=note_update, daemon=True).start()
    threading.Thread(target=scan_loop, daemon=True).start()
    threading.Thread(target=drives_loop, daemon=True).start()
    if WATCH_INTERVAL_SEC > 0:
        threading.Thread(target=watch_loop, daemon=True).start()
    threading.Thread(target=sigle_loop, daemon=True).start()
    updater.resume()      # l'aiutante sul PC stava aggiornando (e ha riacceso il server)?
    threading.Thread(target=updater.loop, args=(auto_update, notice_update_available), daemon=True).start()
    threading.Thread(target=updater.apps_loop, daemon=True).start()   # copie delle app per la prima installazione
    threading.Thread(target=friends_loop, daemon=True).start()
    cast.scan_later()     # la lista di «Guarda su» pronta quando serve
    threading.Thread(target=sync_loop, daemon=True).start()
    threading.Thread(target=tmdb_shared_loop, daemon=True).start()
    threading.Thread(target=backup_loop, daemon=True).start()
    threading.Thread(target=catalog_loop, daemon=True).start()
    threading.Thread(target=releases_loop, daemon=True).start()
    if SECURE_PORT:
        threading.Thread(target=secure_loop, daemon=True).start()
    if SHARE_PORT:
        threading.Thread(target=share_listener, daemon=True).start()
        threading.Thread(target=public_listener, daemon=True).start()
        threading.Thread(target=portmap_loop, daemon=True).start()
        threading.Thread(target=tailnet_loop, daemon=True).start()


# ---- Account ------------------------------------------------------------------
# Chi guarda entra con il suo ACCOUNT: visti, punti di ripresa, lista, raccolte e
# impostazioni sono suoi. Niente profili: un account, una collezione.
# Finche' su questo PC non e' entrato nessun account (o senza servizio account)
# c'e' solo l'utente di questo PC («Casa»), in cui si entra da soli: funziona
# sempre, anche senza Internet. Il primo account che entra lo prende con tutto
# quello che ha (vedi store_user).
# Con l'account impostazioni, chiavi, visti, lista e raccolte lo seguono su ogni
# PC, e si sblocca la condivisione con gli amici. Le modifiche fatte senza
# Internet si uniscono da sole al ritorno della rete, voce per voce: vince la
# piu' recente.
# Utente di questo PC: cloud_id NULL. Account: cloud_id dell'account
# (token NULL = va ridata la password per riprendere la sincronizzazione).

SESSION_COOKIE = "bp_session"
SETUP_FILE = DATA / "cloud-setup.json"       # chiave per creare il primo amministratore
# /api/cast/media/: il video che apre una TV con «Guarda su» (vale solo col biglietto, vedi cast.py)
OPEN_PATHS = ("/api/auth/", "/api/share/", "/api/info", "/api/cast/media/", "/api/hls/", "/api/abr/")
user_cache = {}                  # impronta del gettone -> (dati dell'account, quando letti)
settings_cache = {}              # (account, chiave) -> valore
settings_lock = threading.Lock()
sync_wake = threading.Event()
cloud_status = {"at": 0.0, "ready": None}


def auth_on():
    """C'e' un servizio account?"""
    return bool(accounts.cloud_url()) and not DATA_PROBLEM


DEFAULT_USER = "Casa"


def merge_user(con, src, dst):
    """Tutto quello che ha src (visti, ripresa, lista, impostazioni, raccolte,
    dispositivi entrati) passa a dst, senza perdere niente; poi src non c'e' piu'.
    Per ogni titolo vince la ripresa piu' recente; visto e lista restano se uno dei
    due li aveva."""
    con.execute("INSERT INTO user_items(user_id, item_id, position, watched, last_played, fav, t, dirty) "
                "SELECT ?, item_id, position, watched, last_played, fav, t, 1 FROM user_items WHERE user_id=? "
                "ON CONFLICT(user_id, item_id) DO UPDATE SET "
                "position=CASE WHEN excluded.t>user_items.t THEN excluded.position ELSE user_items.position END, "
                "watched=MAX(user_items.watched, excluded.watched), "
                "last_played=MAX(user_items.last_played, excluded.last_played), "
                "fav=MAX(user_items.fav, excluded.fav), t=MAX(user_items.t, excluded.t), dirty=1", (dst, src))
    con.execute("INSERT INTO user_shows(user_id, show_id, fav, t, dirty) "
                "SELECT ?, show_id, fav, t, 1 FROM user_shows WHERE user_id=? "
                "ON CONFLICT(user_id, show_id) DO UPDATE SET fav=MAX(user_shows.fav, excluded.fav), "
                "t=MAX(user_shows.t, excluded.t), dirty=1", (dst, src))
    # Le impostazioni che dst non ha ancora (chiavi API comprese)
    con.execute("INSERT OR IGNORE INTO user_settings(user_id, k, v, t, dirty) "
                "SELECT ?, k, v, t, 1 FROM user_settings WHERE user_id=? AND k<>'libraries'", (dst, src))
    con.execute("UPDATE user_sessions SET user_id=? WHERE user_id=?", (dst, src))
    con.execute("UPDATE accounts SET profile=? WHERE profile=?", (dst, src))
    for table in ("user_items", "user_shows", "user_settings", "cloud_state"):
        con.execute(f"DELETE FROM {table} WHERE user_id=?", (src,))
    con.execute("DELETE FROM users WHERE id=?", (src,))
    with config_lock:
        changed = False
        for lib in config.get("libraries") or []:
            if lib.get("owner") == src:
                lib.update(owner=dst, synced=False)   # se dst ha l'account, le raccolte ci vanno
                changed = True
        if config.get("accounts_adopted") == src:
            config["accounts_adopted"] = dst
            changed = True
        if changed:
            save_config()
    with settings_lock:
        settings_cache.clear()
    user_cache.clear()


def ensure_identity():
    """Al primo avvio nasce l'utente di questo PC («Casa»), che prende raccolte, visti,
    lista e chiavi che c'erano prima. Arrivando dalla versione con i profili, i
    profili senza account si uniscono all'account principale di questo PC
    (l'amministratore, o il primo entrato); se di account non ce ne sono, al primo
    profilo. Gli account restano ognuno con la sua collezione."""
    con = db(raw=True)
    try:
        con.execute("DELETE FROM user_sessions WHERE user_id=0")   # vecchi ingressi «senza account»
        if not config.get("login_per_device"):
            # Prima si entrava scegliendo il nome, senza password, da qualunque telefono
            # di casa: si chiudono tutti gli ingressi, ogni dispositivo rientra con la password
            con.execute("DELETE FROM user_sessions")
            con.execute("UPDATE users SET tv_quick=0")
            with config_lock:
                config["login_per_device"] = 1
                save_config()
            print("Ingressi chiusi: ogni dispositivo rientra con la password", flush=True)
        con.commit()
        rows = con.execute("SELECT id, cloud_id, admin FROM users ORDER BY created, id").fetchall()
        if rows:
            local = [r["id"] for r in rows if r["cloud_id"] is None]
            linked = [r for r in rows if r["cloud_id"] is not None]
            if linked:
                main = next((r["id"] for r in linked if r["admin"]), linked[0]["id"])
                rest = local
            else:
                main, rest = local[0], local[1:]
            for src in rest:
                merge_user(con, src, main)
                con.commit()
                print("Profilo", src, "unito all'account", main, flush=True)
            if rest:
                sync_soon()
            return
        uid = con.execute("INSERT INTO users(name, created, last_login, tv_quick) VALUES(?,?,?,1)",
                          (DEFAULT_USER, time.time(), time.time())).lastrowid
        con.commit()
    finally:
        con.close()
    print("Creato l'utente", DEFAULT_USER, flush=True)
    adopt_legacy(uid)


def sync_soon():
    sync_wake.set()


def user_setting(uid, k):
    key = (uid, k)
    with settings_lock:
        if key in settings_cache:
            return settings_cache[key]
    con = db(raw=True)
    try:
        r = con.execute("SELECT v FROM user_settings WHERE user_id=? AND k=?", (uid, k)).fetchone()
    finally:
        con.close()
    value = json.loads(r[0]) if r and r[0] else None
    with settings_lock:
        settings_cache[key] = value
    return value


def any_user_setting(k):
    """La chiave di un account qualsiasi di questo PC (per le letture in sottofondo)."""
    key = (0, k)
    with settings_lock:
        if key in settings_cache:
            return settings_cache[key]
    con = db(raw=True)
    try:
        r = con.execute("SELECT v FROM user_settings WHERE k=? AND v NOT IN ('null', '\"\"') "
                        "ORDER BY t DESC LIMIT 1", (k,)).fetchone()
    except sqlite3.OperationalError:     # tabella non ancora creata
        r = None
    finally:
        con.close()
    value = json.loads(r[0]) if r and r[0] else None
    with settings_lock:
        settings_cache[key] = value
    return value


def put_user_setting(uid, k, value):
    con = db(raw=True)
    try:
        con.execute("INSERT INTO user_settings(user_id, k, v, t, dirty) VALUES(?,?,?,?,1) "
                    "ON CONFLICT(user_id, k) DO UPDATE SET v=excluded.v, t=excluded.t, dirty=1",
                    (uid, k, json.dumps(value), time.time()))
        con.commit()
    finally:
        con.close()
    with settings_lock:
        settings_cache.clear()
    sync_soon()


def cookie_value(scope, name):
    for k, v in scope.get("headers") or ():
        if k == b"cookie":
            for part in v.decode("latin-1").split(";"):
                key, _, val = part.strip().partition("=")
                if key == name:
                    return val
    return ""


def session_token(scope):
    for k, v in scope.get("headers") or ():
        if k == b"x-bp-session":
            return v.decode("latin-1").strip()
    return cookie_value(scope, SESSION_COOKIE)


def session_user(token):
    """Il profilo di un gettone (None se non vale piu'). Un ingresso resta valido
    con o senza Internet: la rete serve solo a sincronizzare."""
    if not token or len(token) > 100:
        return None
    key = token_hash(token)
    known = user_cache.get(key)
    if not known or time.time() - known[1] > 30:
        con = db(raw=True)
        try:
            r = con.execute("SELECT s.user_id, s.last_seen, s.profile, COALESCE(s.home, 0) AS home, "
                            "p.id AS pid, p.name AS pname, p.cloud_pid, COALESCE(p.kids, 0) AS kids, u.p_name, "
                            "u.id, u.name, u.admin, u.must_change, u.cloud_id, COALESCE(u.guest, 0) AS guest "
                            "FROM user_sessions s JOIN users u ON u.id=s.user_id "
                            "LEFT JOIN profiles p ON p.id=s.profile AND p.user_id=u.id WHERE s.token=? "
                            "AND COALESCE(u.disabled, 0)=0 AND (u.id=COALESCE((" + owner_sql() + "), u.id) "
                            "OR COALESCE(u.guest, 0)=1)",
                            (key,)).fetchone()
            if r and time.time() - (r["last_seen"] or 0) > 3600:
                con.execute("UPDATE user_sessions SET last_seen=? WHERE token=?", (time.time(), key))
                con.commit()
        finally:
            con.close()
        if len(user_cache) > 500:
            user_cache.clear()
        known = user_cache[key] = (dict(r) if r else None, time.time())
    r = known[0]
    if not r:
        return None
    # Entrato da casa senza Internet: quando il servizio account torna a rispondere
    # quell'ingresso finisce e si rientra come sempre (dal telefono)
    if r["home"] and cloud_link["online"] is True:
        con = db(raw=True)
        try:
            con.execute("DELETE FROM user_sessions WHERE token=?", (key,))
            con.commit()
        finally:
            con.close()
        user_cache.pop(key, None)
        return None
    linked = r["cloud_id"] is not None
    guest = bool(r["guest"])
    # Niente profili bambini (Francesco 09/12: non e' un'app per famiglie): i profili
    # segnati cosi' prima sono profili normali
    kids = False
    libs = guest_libs() if guest else visible_libs(r["id"])
    # sid: di chi sono visti, ripresa e lista (l'account, o -id del profilo scelto)
    return {"id": r["id"], "name": r["name"], "admin": linked and bool(r["admin"]) and not guest and not kids,
            "linked": linked, "guest": guest, "must_change": linked and bool(r["must_change"]),
            "libs": libs, "session": token, "kids": kids,
            "sid": -r["pid"] if r["pid"] else r["id"],
            "profile": profile_public_id(linked, r["pid"], r["cloud_pid"]) if r["pid"] else (0 if r["profile"] is not None else None),
            "pname": r["pname"] or r["p_name"] or r["name"], "home": bool(r["home"])}


def share_token_of(scope):
    for k, v in scope.get("headers") or ():
        if k == b"x-share-token":
            return v.decode("latin-1").strip()
    return ""


share_profiles = {}              # impronta del gettone di un amico -> (profilo o None, quando letto)


def share_viewer(token):
    """Chi e' l'amico che chiede: per uno entrato con l'account, un «utente» che vede
    solo le raccolte del profilo che lo ha come amico; None per i vecchi collegamenti."""
    if not token or len(token) > 100:
        return None
    key = token_hash(token)
    known = share_profiles.get(key)
    if not known or time.time() - known[1] > 30:
        con = db(raw=True)
        try:
            r = con.execute("SELECT a.profile FROM share_sessions s JOIN accounts a ON a.id=s.account "
                            "WHERE s.token=?", (key,)).fetchone()
        finally:
            con.close()
        if len(share_profiles) > 500:
            share_profiles.clear()
        known = share_profiles[key] = (r["profile"] if r else None, time.time())
    uid = known[0]
    if not uid:
        return None
    with config_lock:
        libs = [l["id"] for l in config.get("libraries") or [] if l.get("owner") == uid]
    return {"id": uid, "name": "", "admin": False, "linked": True, "must_change": False,
            "libs": libs, "session": "", "friend": True}


# ---- Senza Internet -------------------------------------------------------------
# Senza Internet (o con il servizio account fermo) ogni profilo va avanti con la
# sua copia su questo PC. Le modifiche restano segnate (dirty) e partono appena il
# servizio risponde; quelle arrivate intanto dagli altri PC si uniscono voce per
# voce (visto, punto di ripresa, lista, impostazione): vince la piu' recente.

cloud_link = {"online": None, "at": 0.0}     # il servizio account risponde? (None: non si sa ancora)


def mark_cloud(online):
    cloud_link.update(online=online, at=time.time())


def cloud_ping():
    try:
        info = accounts.call("GET", "/", timeout=6)
        cloud_status["google"] = bool(info.get("google"))   # «Entra con Google» attivo nel servizio?
        cloud_status["reset"] = bool(info.get("reset"))     # «Password dimenticata?» attivo?
        mark_cloud(True)
    except accounts.CloudError:
        mark_cloud(True)          # risponde, anche se con un errore
    except accounts.CloudOffline:
        mark_cloud(False)
    return cloud_link["online"]


def pending_changes(con, uid):
    """Modifiche fatte su questo PC e non ancora mandate all'account."""
    return (con.execute("SELECT COUNT(*) FROM user_items WHERE user_id=? AND dirty=1", (uid,)).fetchone()[0]
            + con.execute("SELECT COUNT(*) FROM user_shows WHERE user_id=? AND dirty=1", (uid,)).fetchone()[0]
            + con.execute("SELECT COUNT(*) FROM user_settings WHERE user_id=? AND dirty=1 "
                          "AND k NOT LIKE 'pending.%'", (uid,)).fetchone()[0])


class AuthGate:
    """Le API rispondono a chi e' entrato su questo PC (con o senza
    account, con o senza Internet). Restano aperte: «Chi guarda?» e
    l'accesso, la porta degli amici e /api/info (ridotta), che serve all'app
    della TV per riconoscere il server e aggiornarsi."""

    def __init__(self, inner):
        self.inner = inner

    async def __call__(self, scope, receive, send):
        port = (scope.get("server") or ("", 0))[1]
        if port and port in (PUBLIC_PORT, SECURE_PORT) and (scope["type"] != "http" or not auth_on()):
            # Da Internet solo con gli account (e i loro login): mai il PC aperto a tutti
            await self._reply(send, 403, "Non disponibile")
            return
        if scope["type"] != "http" or DATA_PROBLEM:
            await self.inner(scope, receive, send)
            return
        path = scope["path"]
        keyed = KEY_PATH.fullmatch(path)
        if keyed:
            # La PWA: video e immagini con la chiave nel percorso (vedi access_media).
            # Nel percorso, e non nella domanda, resta anche ai segmenti HLS relativi.
            scope = dict(scope, path=keyed.group(2), raw_path=keyed.group(2).encode())
            path = scope["path"]
        if path.startswith("/api/share/") or (scope.get("server") or ("", 0))[1] == SHARE_PORT:
            # Un amico: con l'account vede (in sola lettura) solo le raccolte del profilo
            # che lo ha come amico; con il vecchio collegamento a password, tutto il PC
            ctx = CURRENT.set(share_viewer(share_token_of(scope)))
            try:
                await self.inner(scope, receive, send)
            finally:
                CURRENT.reset(ctx)
            return
        # La porta interna dell'indirizzo pubblico (Funnel) arriva anche lei da 127.0.0.1
        from_funnel = (scope.get("server") or ("", 0))[1] == PUBLIC_PORT
        if tailnet_proc["p"] and not from_funnel and (scope.get("client") or ("",))[0] in ("127.0.0.1", "::1"):
            # Dentro il contenitore nessuno apre la 32500 da 127.0.0.1: chi arriva cosi'
            # viene dalla rete Tailscale, dove agli amici spetta solo la 32501
            await self._reply(send, 403, "Non disponibile")
            return
        user = session_user(session_token(scope))
        if user is None:
            bearer = bearer_of(scope)
            if bearer:                   # gettone d'accesso del servizio account (vedi access_user)
                user = await asyncio.to_thread(access_user, bearer)
            elif keyed and scope.get("method") in ("GET", "HEAD"):
                user = await asyncio.to_thread(media_user, keyed.group(1))
            elif media_key_of(scope):    # chiave dei video (vedi access_media)
                user = await asyncio.to_thread(media_user, media_key_of(scope))
        ctx = CURRENT.set(user)
        try:
            if path.startswith("/api/") and not path.startswith(OPEN_PATHS) and user is None:
                await self._reply(send, 401, "Scegli chi guarda per continuare")
                return
            await self.inner(scope, receive, send)
        finally:
            CURRENT.reset(ctx)

    @staticmethod
    async def _reply(send, status, detail):
        body = json.dumps({"detail": detail, "login": True}).encode()
        await send({"type": "http.response.start", "status": status,
                    "headers": [(b"content-type", b"application/json"),
                                (b"content-length", str(len(body)).encode()),
                                (b"cache-control", b"no-store")]})
        await send({"type": "http.response.body", "body": body})


app.add_middleware(AuthGate)


def cloud_ready():
    """Il servizio account ha gia' un amministratore? (None se non si raggiunge)"""
    if time.time() - cloud_status["at"] > 60 or cloud_status["ready"] is None:
        try:
            info = accounts.call("GET", "/", timeout=6)
            cloud_status["ready"] = bool(info.get("ready"))
            cloud_status["google"] = bool(info.get("google"))
            cloud_status["reset"] = bool(info.get("reset"))
        except Exception:
            cloud_status["ready"] = None
        cloud_status["at"] = time.time()
    return cloud_status["ready"]


async def cloud(method, path, body=None, token=None):
    """Chiamata al servizio account, con gli errori tradotti per la pagina."""
    try:
        return await asyncio.to_thread(accounts.call, method, path, body, token)
    except accounts.CloudOffline as ex:
        raise HTTPException(503, str(ex))
    except accounts.CloudError as ex:
        raise HTTPException(ex.status if ex.status in (400, 401, 403, 404, 409, 429) else 502, ex.detail)


def user_json(u):
    linked = u["cloud_id"] is not None
    admin = linked and bool(u["admin"])
    guest = bool(u["guest"]) if "guest" in u.keys() else False
    admin = admin and not guest
    return {"id": u["id"], "name": u["name"], "linked": linked, "admin": admin, "guest": guest,
            "role": "admin" if admin else "base", "must_change": linked and bool(u["must_change"]) and not guest}


def login_fields(body, key="password"):
    name = str(body.get("username") or "").strip()
    password = str(body.get(key) or "")
    if not name or not password:
        raise HTTPException(400, "Scrivi nome utente e password")
    return name, password


async def login_name(name):
    """Si entra con il nome utente o con l'email. L'impronta della password si calcola
    sul nome utente: per un'email lo chiede prima al servizio (senza Internet: l'email
    di un account gia' entrato su questo PC)."""
    if "@" not in name:
        return name
    try:
        return (await asyncio.to_thread(accounts.call, "POST", "/resolve", {"email": name}))["username"]
    except accounts.CloudError as ex:
        raise HTTPException(ex.status if ex.status in (400, 429) else 502, ex.detail)
    except accounts.CloudOffline:
        con = db(raw=True)
        try:
            r = con.execute("SELECT name FROM users WHERE cloud_id IS NOT NULL AND email=?",
                            (name.lower(),)).fetchone()
        finally:
            con.close()
        return r["name"] if r else name


def check_new_password(password):
    if len(password) < 8:
        raise HTTPException(400, "La password deve avere almeno 8 caratteri")
    if len(password) > 200:
        raise HTTPException(400, "Password troppo lunga")


def with_session(data, token):
    resp = JSONResponse(data)
    resp.set_cookie(SESSION_COOKIE, token, max_age=365 * 86400, httponly=True, samesite="lax", path="/")
    return resp


def owner_sql(cols="id"):
    """Il proprietario di questo server: l'account a cui il server e' collegato nel
    servizio (credenziale del server, vedi «Collegamento all'account»); prima del
    collegamento, il primo account entrato."""
    cred = server_cred()
    first = f"(cloud_id={int(cred['owner'])}) DESC, " if cred and isinstance(cred.get("owner"), int) else ""
    return f"SELECT {cols} FROM users WHERE cloud_id IS NOT NULL ORDER BY {first}created, id LIMIT 1"


def owner_row(con):
    """Il proprietario di questo server (None se nessuno)."""
    return con.execute(owner_sql("id, name, cloud_id")).fetchone()


def owner_only_error(owner):
    return HTTPException(403, "Su questo server entra solo il suo proprietario, " + owner["name"] +
                         ". Entra dal tuo server BunkerPlex: i video che ti condivide li vedi da lì, come ospite.")


def open_session(con, uid, device):
    """Un ingresso nuovo per un dispositivo. Su un server con il proprietario entra
    lui e, come ospiti, i suoi amici (users.guest, vedi complete_login)."""
    owner = owner_row(con)
    if owner and owner["id"] != uid:
        g = con.execute("SELECT guest FROM users WHERE id=?", (uid,)).fetchone()
        if not g or not g["guest"]:
            raise owner_only_error(owner)
    token = secrets.token_urlsafe(32)
    con.execute("INSERT INTO user_sessions(token, user_id, device, created, last_seen) VALUES(?,?,?,?,?)",
                (token_hash(token), uid, str(device or "")[:60], time.time(), time.time()))
    return token


KEY_SETTINGS = ("tmdb_key", "opensubtitles")


def store_user(con, cloud_user, token, ver, guest=False):
    """Copia locale dell'account appena entrato (con l'impronta per entrare anche offline).
    Se l'account su questo PC non c'e' ancora e c'e' l'utente di questo PC (senza
    account), l'account prende quello con tutto quello che ha. Torna l'id.
    guest: un amico del proprietario. Gettone NULL: le sue raccolte e impostazioni restano
    sul suo server; visti e ripresa vanno nel suo account con la credenziale di questo
    server (sync_guest_state)."""
    owner = owner_row(con)
    if owner and owner["cloud_id"] != cloud_user["id"] and not guest:
        raise owner_only_error(owner)
    if guest:
        token = None
    row = con.execute("SELECT id, vsalt, vcheck FROM users WHERE cloud_id=?", (cloud_user["id"],)).fetchone()
    if ver:
        vsalt = secrets.token_hex(16)
        vcheck = hashlib.sha256((vsalt + ver).encode()).hexdigest()
    else:                        # entrato con Google: resta l'ultima password usata qui (per entrare offline)
        vsalt, vcheck = (row["vsalt"], row["vcheck"]) if row else (None, None)
    fields = (cloud_user["username"], int(cloud_user["admin"]), int(cloud_user["must_change"]),
              token, vsalt, vcheck, time.time(), cloud_user.get("google") or None,
              (cloud_user.get("email") or "").lower() or None)
    if not row and not guest:
        row = con.execute("SELECT id FROM users WHERE cloud_id IS NULL ORDER BY created, id LIMIT 1").fetchone()
        if row:
            link_local(con, row["id"], cloud_user["id"])
    if row:
        con.execute("UPDATE users SET name=?, admin=?, must_change=?, token=?, vsalt=?, vcheck=?, last_login=?, "
                    "google=?, email=?, disabled=0, guest=? WHERE id=?", (*fields, int(guest), row["id"]))
        uid = row["id"]
    else:
        uid = con.execute("INSERT INTO users(name, admin, must_change, token, vsalt, vcheck, last_login, "
                          "google, email, cloud_id, created, guest) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                          (*fields, cloud_user["id"], time.time(), int(guest))).lastrowid
    con.commit()
    user_cache.clear()
    if not guest:
        adopt_legacy(uid)
    return uid


def link_local(con, uid, cloud_id):
    """L'utente di questo PC diventa un account. Visti, lista e raccolte di qui si
    uniranno a quelli dell'account (vince la modifica piu' recente); le chiavi API
    invece, se l'account ne ha gia' di diverse, si chiede quali tenere."""
    con.execute("UPDATE users SET cloud_id=?, state_rev=0 WHERE id=?", (cloud_id, uid))
    con.execute("DELETE FROM cloud_state WHERE user_id=?", (uid,))
    # L'elenco delle raccolte arriva dall'account; quelle di qui ci si aggiungono (sync_libraries)
    con.execute("DELETE FROM user_settings WHERE user_id=? AND k='libraries'", (uid,))
    con.execute("UPDATE user_items SET dirty=1 WHERE user_id=?", (uid,))
    con.execute("UPDATE user_shows SET dirty=1 WHERE user_id=?", (uid,))
    con.execute("UPDATE user_settings SET dirty=1 WHERE user_id=? AND k NOT LIKE 'pending.%'", (uid,))
    for k in KEY_SETTINGS:
        r = con.execute("SELECT v FROM user_settings WHERE user_id=? AND k=?", (uid, k)).fetchone()
        v = json.loads(r["v"]) if r and r["v"] else None
        con.execute("DELETE FROM user_settings WHERE user_id=? AND k=?", (uid, k))
        if v and not (isinstance(v, dict) and not v.get("key")):
            con.execute("INSERT OR REPLACE INTO user_settings(user_id, k, v, t, dirty) VALUES(?,?,?,?,0)",
                        (uid, "pending." + k, json.dumps(v), time.time()))
    with settings_lock:
        settings_cache.clear()


def adopt_legacy(uid):
    """Il primo account che entra su questo PC prende cio' che c'era prima degli
    account: raccolte, visti, punti di ripresa, lista e chiavi API."""
    with config_lock:
        if config.get("accounts_adopted"):
            return
        for lib in config.get("libraries") or []:
            lib.setdefault("owner", uid)
        config["accounts_adopted"] = uid
        save_config()
    con = db(raw=True)
    try:
        con.execute("INSERT OR IGNORE INTO user_items(user_id, item_id, position, watched, last_played, fav, t, dirty) "
                    "SELECT ?, id, position, watched, last_played, fav, MAX(last_played, fav, 1), 1 FROM items "
                    "WHERE position>0 OR watched=1 OR fav>0", (uid,))
        con.execute("INSERT OR IGNORE INTO user_shows(user_id, show_id, fav, t, dirty) "
                    "SELECT ?, id, fav, fav, 1 FROM shows WHERE fav>0", (uid,))
        con.commit()
    finally:
        con.close()
    # Le chiavi di questo PC non vanno subito nell'account: se l'account ne ha gia'
    # di diverse, al primo accesso si chiede quali tenere (vedi settings_conflicts)
    local = {}
    if config.get("tmdb_key"):
        local["tmdb_key"] = config["tmdb_key"]
    if (config.get("opensubtitles") or {}).get("key"):
        local["opensubtitles"] = config["opensubtitles"]
    if local:
        con = db(raw=True)
        try:
            con.executemany("INSERT OR REPLACE INTO user_settings(user_id, k, v, t, dirty) VALUES(?,?,?,?,0)",
                            [(uid, "pending." + k, json.dumps(v), time.time()) for k, v in local.items()])
            con.commit()
        finally:
            con.close()


SETTING_LABELS = {"tmdb_key": "Chiave TMDB (locandine e schede)",
                  "opensubtitles": "OpenSubtitles (sottotitoli da internet)"}


def setting_preview(k, v):
    """Come mostrare un'impostazione senza scrivere la chiave per intero."""
    if k == "tmdb_key":
        return "chiave …" + str(v)[-4:] if v else "nessuna"
    if k == "opensubtitles":
        v = v or {}
        if not v.get("key"):
            return "nessuna"
        return "chiave …" + str(v["key"])[-4:] + (" · account " + v["user"] if v.get("user") else "")
    return json.dumps(v, ensure_ascii=False)[:60]


def pending_settings(con, uid):
    return {r["k"][8:]: json.loads(r["v"]) for r in con.execute(
        "SELECT k, v FROM user_settings WHERE user_id=? AND k LIKE 'pending.%'", (uid,))}


def settings_conflicts(uid, token):
    """Primo accesso su questo PC: le impostazioni che c'erano qui e quelle
    dell'account. Se l'account non le ha, entrano nell'account; se sono uguali,
    niente; se sono diverse, si chiede (/api/auth/resolve)."""
    con = db(raw=True)
    try:
        pending = pending_settings(con, uid)
    finally:
        con.close()
    if not pending:
        return []
    pull_settings(uid, token)          # quelle dell'account, per confrontarle
    out, settled = [], []
    for k, local in pending.items():
        cloud = user_setting(uid, k)
        empty = not cloud or (isinstance(cloud, dict) and not cloud.get("key"))
        if empty:
            put_user_setting(uid, k, local)
            settled.append(k)
        elif cloud == local:
            settled.append(k)
        else:
            out.append({"key": k, "label": SETTING_LABELS.get(k, k),
                        "local": setting_preview(k, local), "cloud": setting_preview(k, cloud)})
    if settled:
        con = db(raw=True)
        try:
            con.executemany("DELETE FROM user_settings WHERE user_id=? AND k=?",
                            [(uid, "pending." + k) for k in settled])
            con.commit()
        finally:
            con.close()
    return out


async def first_login_conflicts(uid, token):
    try:
        return await asyncio.to_thread(settings_conflicts, uid, token)
    except Exception as ex:            # senza Internet si chiede al prossimo accesso
        print("Confronto impostazioni:", repr(ex), flush=True)
        return []


@app.post("/api/auth/resolve")
async def auth_resolve(request: Request):
    """Risposta alla domanda del primo accesso: tenere le impostazioni di questo PC
    (e scriverle nell'account) oppure quelle dell'account."""
    u = CURRENT.get()
    if u is None:
        raise HTTPException(401, "Accedi con il tuo account per continuare")
    body = await read_json(request)
    keep_local = body.get("keep") == "local"
    con = db(raw=True)
    try:
        pending = pending_settings(con, u["id"])
        con.execute("DELETE FROM user_settings WHERE user_id=? AND k LIKE 'pending.%'", (u["id"],))
        con.commit()
    finally:
        con.close()
    if keep_local:
        for k, v in pending.items():
            put_user_setting(u["id"], k, v)
    return {"ok": True}


# ---- Raccolte nell'account ------------------------------------------------------
# L'elenco delle raccolte (nome, cartelle, condivisa o no) segue l'account: su un
# altro PC le raccolte compaiono gia' create. Le cartelle che li' esistono con lo
# stesso percorso (anche su un disco con un'altra lettera) si collegano da sole;
# le altre restano «su un altro PC» finche' non si sceglie dove stanno qui.
# Ogni raccolta ha un sync_id che la riconosce su tutti i PC.

def lib_export(uid):
    out, changed = [], False
    with config_lock:
        for lib in config.get("libraries") or []:
            if lib.get("owner") != uid:
                continue
            if not lib.get("sync_id"):
                lib["sync_id"] = secrets.token_hex(8)
                changed = True
            folders = [{"path": p, "display": display_path(p)} for p in lib["folders"]]
            folders += [m for m in lib.get("missing") or [] if m not in folders]
            out.append({"id": lib["sync_id"], "name": lib["name"], "shared": bool(lib.get("shared")),
                        "kids": bool(lib.get("kids")), "folders": folders})
            if not lib.get("synced"):
                lib["synced"] = True
                changed = True
        if changed:
            save_config()
    return out


def push_libraries(uid):
    put_user_setting(uid, "libraries", lib_export(uid))


def lib_changed():
    """Una raccolta e' cambiata da questo PC: l'elenco va nell'account (se il profilo ne ha uno)."""
    u = CURRENT.get()
    if u is not None and u.get("linked"):
        push_libraries(u["id"])


def resolve_folder(entry, taken):
    """Dove sta su questo PC una cartella dell'account (None se qui non c'e')."""
    path = entry.get("path") or ""
    if path and path not in taken and has_content(Path(path)):
        return path
    try:
        found = folder_from_input(entry.get("display") or "")
        if found not in taken and has_content(Path(found)):
            return found
    except HTTPException:
        pass
    moved = moved_folder(path) if path else None
    if moved and moved not in taken:
        return moved
    return None


def reconcile_libraries(uid):
    """Allinea le raccolte di questo PC all'elenco dell'account. Le raccolte nate qui
    e mai sincronizzate restano (e poi vanno nell'account); quelle tolte su un altro PC
    spariscono anche qui."""
    cloud = user_setting(uid, "libraries")
    if not isinstance(cloud, list):
        return False
    changed = False
    with config_lock:
        libs = config.setdefault("libraries", [])
        by_sync = {l["sync_id"]: l for l in libs if l.get("owner") == uid and l.get("sync_id")}
        seen = set()
        for c in cloud:
            sid = str(c.get("id") or "")
            if not sid or not isinstance(c.get("folders"), list):
                continue
            seen.add(sid)
            lib = by_sync.get(sid)
            extra = []
            if lib is None:
                # Un profilo locale appena collegato: la sua raccolta con le stesse
                # cartelle di una dell'account diventa quella (niente doppioni)
                where = {f.get(k) for f in c["folders"] if isinstance(f, dict) for k in ("path", "display")}
                lib = next((l for l in libs if l.get("owner") == uid and not l.get("sync_id")
                            and any(p in where or display_path(p) in where for p in l["folders"])), None)
                if lib is not None:
                    extra = list(lib["folders"])      # le cartelle che l'account non ha restano
                    lib.update(sync_id=sid, synced=False)
                    by_sync[sid] = lib
                    changed = True
            if lib is None:
                lib = {"id": max([x["id"] for x in libs] + [0]) + 1, "name": "", "folders": [],
                       "owner": uid, "sync_id": sid, "synced": True}
                libs.append(lib)
                changed = True
            name = re.sub(r"\s+", " ", str(c.get("name") or "")).strip()[:40] or "Raccolta"
            if lib["name"] != name:
                lib["name"] = name
                changed = True
            if bool(lib.get("shared")) != bool(c.get("shared")):
                lib["shared"] = bool(c.get("shared"))
                changed = True
            if bool(lib.get("kids")) != bool(c.get("kids")):
                lib["kids"] = bool(c.get("kids"))
                changed = True
            taken = {p for other in libs if other is not lib for p in other["folders"]}
            folders, missing = [], []
            for f in c["folders"]:
                if not isinstance(f, dict):
                    continue
                here = next((p for p in lib["folders"]
                             if p == f.get("path") or display_path(p) == f.get("display")), None)
                if here is None:
                    here = resolve_folder(f, taken | set(folders))
                if here and here not in folders:
                    folders.append(here)
                elif not here:
                    missing.append({"path": f.get("path") or "", "display": f.get("display") or ""})
            folders += [p for p in extra if p not in folders]
            if folders != lib["folders"] or missing != (lib.get("missing") or []):
                lib["folders"], lib["missing"] = folders, missing
                changed = True
        for sid, lib in by_sync.items():
            if sid not in seen and lib.get("synced"):
                libs.remove(lib)        # tolta su un altro PC
                changed = True
        if changed:
            save_config()
    if changed:
        scan_async()
    return changed


def sync_libraries(uid):
    """Dopo aver ricevuto le impostazioni: raccolte dell'account qui, raccolte nuove di qui nell'account."""
    reconcile_libraries(uid)
    with config_lock:
        fresh = any(l.get("owner") == uid and not l.get("synced") for l in config.get("libraries") or [])
    if fresh:
        push_libraries(uid)


def drop_cloud_token(uid):
    """Il servizio non riconosce piu' questo PC per l'account (password cambiata
    altrove, password provvisoria nuova, account eliminato). La copia di qui resta e si
    usa come prima; per riprendere la sincronizzazione va ridata la password."""
    con = db(raw=True)
    try:
        con.execute("UPDATE users SET token=NULL WHERE id=?", (uid,))
        con.commit()
    finally:
        con.close()
    user_cache.clear()


async def finish_login(res, ver, device):
    if res.get("need_2fa"):
        return need_code(res, ver, device)
    u, token, conflicts = await complete_login(res, ver, device)
    out = {"ok": True, "user": user_json(u), "conflicts": conflicts}
    if res.get("trust"):
        out["trust"] = res["trust"]          # il browser lo ricorda per i prossimi accessi
    return with_session(out, token)


# Verifica in due passaggi: la password era giusta, manca il codice dell'app di
# autenticazione (o uno di recupero). Il biglietto del servizio resta qui, con la
# verifica della password (serve per entrare anche offline la volta dopo); il browser
# ha solo il suo id e manda il codice a /api/auth/login/2fa.
twofa = {}                       # id -> {"at", "ticket", "ver", "device"}
twofa_lock = threading.Lock()
TWOFA_TTL = 290


def need_code(res, ver, device):
    fid = secrets.token_urlsafe(16)
    with twofa_lock:
        for k in [k for k, f in twofa.items() if time.time() - f["at"] > TWOFA_TTL]:
            twofa.pop(k, None)
        if len(twofa) > 50:
            twofa.pop(min(twofa, key=lambda k: twofa[k]["at"]), None)
        twofa[fid] = {"at": time.time(), "ticket": res["ticket"], "ver": ver, "device": device}
    return JSONResponse({"detail": "Scrivi il codice dell'app di autenticazione", "need_2fa": fid,
                         "user": (res.get("user") or {}).get("username", "")}, status_code=401)


@app.post("/api/auth/login/2fa")
async def auth_login_2fa(request: Request):
    """Il secondo passo dell'accesso: il codice dell'app (o uno di recupero)."""
    body = await read_json(request)
    fid = str(body.get("t") or "")
    with twofa_lock:
        f = twofa.get(fid)
    if not f or time.time() - f["at"] > TWOFA_TTL:
        raise HTTPException(401, "Tempo scaduto: rientra con la password")
    try:
        res = await asyncio.to_thread(accounts.call, "POST", "/login/2fa",
                                      {"ticket": f["ticket"], "code": str(body.get("code") or "")[:20],
                                       "remember": bool(body.get("remember")), "device": SERVER_NAME})
    except accounts.CloudError as ex:
        if "Codice sbagliato" not in str(ex.detail):     # scaduto o troppi tentativi: si ricomincia
            with twofa_lock:
                twofa.pop(fid, None)
        raise HTTPException(ex.status if ex.status in (400, 401, 403, 429) else 502, ex.detail)
    except accounts.CloudOffline:
        raise HTTPException(503, "Il servizio account non risponde: riprova tra poco")
    with twofa_lock:
        twofa.pop(fid, None)
    return await finish_login(res, f["ver"], f["device"])


class NeedFriend(Exception):
    """Un account che non e' del proprietario e non e' (ancora) suo amico."""
    def __init__(self, data):
        self.data = data


@app.exception_handler(NeedFriend)
async def need_friend_reply(request, ex):
    return JSONResponse({"detail": "Questo server è di " + ex.data["owner"] +
                         ": per vederlo entra con il tuo account BunkerPlex.", "ask": ex.data}, status_code=403)


ASK_TTL = 1800
asks = {}                        # biglietto -> {"at", "res", "ver", "device", "owner", "owner_cloud"}
asks_lock = threading.Lock()


def friend_status_with(token, cloud_id):
    """Com'e' l'amicizia tra l'account del gettone e cloud_id: ok, sent, received o ''."""
    res = accounts.call("GET", "/friends", token=token)
    for f in res.get("friends") or []:
        if isinstance(f, dict) and f.get("id") == cloud_id:
            return str(f.get("status") or "")
    return ""


async def guest_check(res, ver, device):
    """Entra un account che non e' il proprietario: se e' suo amico entra come ospite,
    altrimenti si prepara la richiesta d'amicizia (NeedFriend)."""
    con = db(raw=True)
    try:
        owner = owner_row(con)
    finally:
        con.close()
    if not owner or owner["cloud_id"] == res["user"]["id"]:
        return False
    try:
        status = await asyncio.to_thread(friend_status_with, res["token"], owner["cloud_id"])
    except accounts.CloudError as ex:
        raise HTTPException(502, ex.detail)
    except accounts.CloudOffline:
        raise HTTPException(503, "Il server non raggiunge il servizio account: riprova tra poco")
    if status == "ok":
        return True
    ticket = secrets.token_urlsafe(18)
    with asks_lock:
        for k in [k for k, a in asks.items() if time.time() - a["at"] > ASK_TTL]:
            asks.pop(k, None)
        if len(asks) > 50:
            asks.pop(min(asks, key=lambda k: asks[k]["at"]), None)
        asks[ticket] = {"at": time.time(), "res": res, "ver": ver, "device": device,
                        "owner": owner["name"], "owner_cloud": owner["cloud_id"]}
    raise NeedFriend({"ticket": ticket, "owner": owner["name"], "server": pc_name(),
                      "user": res["user"].get("username") or "", "status": status})


async def complete_login(res, ver, device):
    """Account entrato: copia locale, ingresso, impostazioni da confrontare."""
    guest = await guest_check(res, ver, device)
    con = db(raw=True)
    try:
        uid = store_user(con, res["user"], res["token"], ver, guest=guest)
        token = open_session(con, uid, device)
        con.commit()
        u = con.execute("SELECT * FROM users WHERE id=?", (uid,)).fetchone()
    finally:
        con.close()
    conflicts = []
    if guest:
        return u, token, conflicts
    if not u["must_change"]:
        try:                       # impostazioni e raccolte subito; visti in sottofondo
            await asyncio.to_thread(pull_settings, uid, res["token"])
            await asyncio.to_thread(sync_libraries, uid)
        except Exception:
            pass
        conflicts = await first_login_conflicts(uid, res["token"])
    mark_cloud(True)
    sync_soon()
    return u, token, conflicts


@app.get("/api/auth/state")
def auth_state():
    """Chi sta guardando, gli account entrati su questo PC (profiles, per «Chi guarda?»)
    e com'e' messo il collegamento con il servizio account."""
    u = CURRENT.get()
    cloud_on = auth_on()
    if cloud_on and (cloud_link["online"] is None or time.time() - cloud_link["at"] > 60):
        cloud_ping()
    offline = cloud_on and cloud_link["online"] is False
    con = db(raw=True)
    try:
        # Con il servizio account si entra sempre con la password, da ogni dispositivo;
        # in «Chi guarda?» c'e' solo il proprietario (gli altri non entrano qui)
        owner = owner_row(con)
        profiles = [{"id": r["id"], "name": r["name"], "linked": r["cloud_id"] is not None,
                     "quick": not cloud_on}
                    for r in con.execute("SELECT id, name, cloud_id FROM users "
                                         "WHERE COALESCE(disabled, 0)=0 ORDER BY created, id")
                    if not owner or r["id"] == owner["id"]]
        me = con.execute("SELECT * FROM users WHERE id=?", (u["id"],)).fetchone() if u else None
        user = None
        if me:
            linked = me["cloud_id"] is not None
            user = dict(user_json(me), tv_quick=bool(me["tv_quick"]), online=linked and bool(me["token"]),
                        manager=not me["guest"] and can_manage(me["id"], linked and bool(me["admin"])),
                        google=me["google"] or "", email=me["email"] or "",
                        last_sync=me["last_sync"] or 0,
                        pending=pending_changes(con, me["id"]) if linked else 0,
                        # «Chi guarda?» dopo il login: i profili dell'account e quello scelto qui
                        watchers=profiles_of(con, me), watcher=u.get("profile"), kids=bool(u.get("kids")),
                        profiles_cloud=linked, home=bool(u.get("home")))
            if user["kids"]:
                user["manager"] = False
    finally:
        con.close()
    return {"on": True, "cloud": cloud_on, "user": user, "offline": offline, "profiles": profiles,
            # Senza Internet si puo' entrare senza password dalla rete di casa (vedi auth_home)
            "home": offline and bool(owner) and home_offline_on(), "home_offline": home_offline_on(),
            "setup": cloud_on and SETUP_FILE.is_file() and cloud_ready() is False,
            "google": cloud_on and bool(cloud_status.get("google")),
            "reset": cloud_on and bool(cloud_status.get("reset")),
            "server": SERVER_NAME, "pc": pc_name(), "owner": owner["name"] if owner else "",
            "claim": claim_info() if cloud_on else None,
            # La PWA centrale: l'indirizzo da aprire nel browser di una smart TV (Samsung, LG...)
            "central": accounts.cloud_url() if cloud_on else ""}


# ---- Profili dell'account («Chi guarda?», come Netflix) ------------------------------
# Un account ha fino a 6 profili: il principale (id 0, l'account stesso) e fino a 5
# aggiunti, con nome, avatar, colore, PIN facoltativo e «bambini» (solo le raccolte
# per bambini, niente impostazioni). Con l'account i profili stanno nel servizio
# account e sono gli stessi su ogni server, TV e telefono: visti, ripresa e lista di
# ogni profilo si sincronizzano come quelli dell'account (vedi sync_profiles).
# Qui ne resta una copia (tabella profiles, cloud_pid = id nel servizio) per i visti
# di questo PC (user_items con user_id = -id locale). Gli id che vedono le app sono
# quelli del servizio; senza account (utente «Casa») restano quelli di qui.
# Si sceglie il profilo solo DOPO essere entrati con l'account: non e' mai un modo
# per entrare senza password. Con il PIN serve il PIN (o il biglietto del servizio).

MAX_PROFILES = 5                 # oltre al principale
PROFILE_FIELDS = ("name", "avatar", "color", "kids", "pin")


def profile_name(raw):
    name = re.sub(r"\s+", " ", str(raw or "")).strip()
    if not name:
        raise HTTPException(400, "Scrivi un nome")
    if len(name) > 24:
        raise HTTPException(400, "Nome troppo lungo (al massimo 24 caratteri)")
    return name


def profile_public_id(linked, lid, cloud_pid):
    """L'id che vedono le app: quello del servizio; -id locale se non ancora sincronizzato."""
    if not linked:
        return lid
    return cloud_pid if cloud_pid else -lid


def profiles_of(con, me):
    """I profili dell'account: il principale (id 0, l'account) e quelli aggiunti."""
    linked = me["cloud_id"] is not None if "cloud_id" in me.keys() else False
    full = con.execute("SELECT * FROM users WHERE id=?", (me["id"],)).fetchone()
    main = {"id": 0, "name": (full["p_name"] if full else None) or me["name"], "main": True,
            "avatar": (full["p_avatar"] if full else None) or "", "color": (full["p_color"] if full else None) or "",
            "kids": False, "pin": bool(full and full["p_pin"])}
    return [main] + [
        {"id": profile_public_id(linked, r["id"], r["cloud_pid"]), "name": r["name"], "main": False,
         "avatar": r["avatar"] or "", "color": r["color"] or "", "kids": bool(r["kids"]), "pin": bool(r["pin"]),
         "synced": bool(r["cloud_pid"]) or not linked}
        for r in con.execute("SELECT * FROM profiles WHERE user_id=? ORDER BY created, id", (me["id"],))]


def local_profile(con, uid, linked, pub):
    """La riga di qui di un profilo (id delle app); None per il principale."""
    if not pub:
        return None
    if linked and pub > 0:
        r = con.execute("SELECT * FROM profiles WHERE user_id=? AND cloud_pid=?", (uid, pub)).fetchone()
    else:
        r = con.execute("SELECT * FROM profiles WHERE user_id=? AND id=?", (uid, abs(pub))).fetchone()
    if not r:
        raise HTTPException(404, "Questo profilo non c'è più")
    return r


def drop_profile_state(con, pid):
    for table in ("user_items", "user_shows", "cloud_state"):
        con.execute(f"DELETE FROM {table} WHERE user_id=?", (-pid,))
    con.execute("UPDATE user_sessions SET profile=NULL WHERE profile=?", (pid,))


def profile_owner(manage=False):
    """L'account che chiede (gia' entrato con la password su questo dispositivo).
    manage: per aggiungere, cambiare, togliere (mai da un profilo bambini)."""
    u = CURRENT.get()
    if u is None or u.get("friend") or not u.get("session"):
        raise HTTPException(401, "Entra con il tuo account per continuare")
    if manage and (u.get("kids") or u.get("guest")):
        raise HTTPException(403, "Da questo profilo i profili non si cambiano")
    return u


def profile_name_free(con, uid, name, but=0):
    me = con.execute("SELECT name, p_name FROM users WHERE id=?", (uid,)).fetchone()
    if (me and (me["p_name"] or me["name"]).lower() == name.lower()) or con.execute(
            "SELECT 1 FROM profiles WHERE user_id=? AND name=? AND id<>?", (uid, name, but)).fetchone():
        raise HTTPException(409, "C'è già un profilo con questo nome")


def profiles_reply(con, u, current):
    me = con.execute("SELECT id, name, cloud_id FROM users WHERE id=?", (u["id"],)).fetchone()
    return {"ok": True, "profiles": profiles_of(con, me), "current": current,
            "cloud": me["cloud_id"] is not None, "max": MAX_PROFILES + 1}


def account_token(uid):
    """Con che cosa parlare al servizio per questo account: il suo gettone, oppure (solo
    per il proprietario entrato dalla PWA o dalla TV) la credenziale del server.
    Torna (gettone, e' la credenziale) o (None, False)."""
    con = db(raw=True)
    try:
        r = con.execute("SELECT token, cloud_id FROM users WHERE id=?", (uid,)).fetchone()
    finally:
        con.close()
    if r and r["token"]:
        return r["token"], False
    cred = server_cred()
    if r and cred and r["cloud_id"] == cred["owner"]:
        return cred["secret"], True
    return None, False


def sync_profiles(uid, token, via_cred=False):
    """I profili dell'account qui: quelli nuovi del servizio arrivano, quelli tolti se ne
    vanno (con i loro visti di qui), quelli nati qui prima della sincronizzazione salgono
    nel servizio (con i loro visti). Torna [(id locale, id nel servizio)]."""
    res = accounts.call("GET", "/profiles", token=token)
    cloud = [p for p in res.get("profiles") or [] if isinstance(p, dict) and isinstance(p.get("id"), int)]
    main = next((p for p in cloud if p.get("main")), None)
    extra = [p for p in cloud if not p.get("main")]
    con = db(raw=True)
    try:
        if main:
            con.execute("UPDATE users SET p_name=?, p_avatar=?, p_color=?, p_pin=? WHERE id=?",
                        (str(main.get("name") or "")[:24] or None, str(main.get("avatar") or ""),
                         str(main.get("color") or ""), int(bool(main.get("pin"))), uid))
        rows = con.execute("SELECT * FROM profiles WHERE user_id=? ORDER BY created, id", (uid,)).fetchall()
        linked = {r["cloud_pid"] for r in rows if r["cloud_pid"]}
        for r in rows:
            if r["cloud_pid"]:
                continue
            # Nato qui (versione di prima, o senza Internet): si unisce a quello con lo
            # stesso nome nel servizio, altrimenti si crea li'
            match = next((p for p in extra if p["id"] not in linked and str(p.get("name", "")).lower() == r["name"].lower()), None)
            if not match and not via_cred and len(extra) < MAX_PROFILES:
                try:
                    made = accounts.call("POST", "/profiles", {"name": r["name"], "avatar": r["avatar"] or "",
                                                               "color": r["color"] or "", "kids": bool(r["kids"])}, token)
                    match = made.get("profile")
                    if match:
                        extra.append(match)
                except accounts.CloudError as ex:
                    print("Profilo", r["name"], "non portato nell'account:", ex.detail, flush=True)
            if match:
                con.execute("UPDATE profiles SET cloud_pid=?, state_rev=0 WHERE id=?", (match["id"], r["id"]))
                con.execute("UPDATE user_items SET dirty=1 WHERE user_id=?", (-r["id"],))
                con.execute("UPDATE user_shows SET dirty=1 WHERE user_id=?", (-r["id"],))
                linked.add(match["id"])
        for p in extra:
            vals = (str(p.get("name") or "Profilo")[:24], str(p.get("avatar") or ""), str(p.get("color") or ""),
                    int(bool(p.get("kids"))), int(bool(p.get("pin"))))
            if p["id"] in linked:
                con.execute("UPDATE profiles SET name=?, avatar=?, color=?, kids=?, pin=? WHERE user_id=? AND cloud_pid=?",
                            (*vals, uid, p["id"]))
            else:
                con.execute("INSERT INTO profiles(user_id, name, avatar, color, kids, pin, cloud_pid, created) "
                            "VALUES(?,?,?,?,?,?,?,?)", (uid, *vals, p["id"], time.time()))
        ids = {p["id"] for p in extra}
        for r in con.execute("SELECT id, cloud_pid FROM profiles WHERE user_id=? AND cloud_pid IS NOT NULL",
                             (uid,)).fetchall():
            if r["cloud_pid"] not in ids:
                drop_profile_state(con, r["id"])
                con.execute("DELETE FROM profiles WHERE id=?", (r["id"],))
        con.commit()
        out = [(r["id"], r["cloud_pid"]) for r in con.execute(
            "SELECT id, cloud_pid FROM profiles WHERE user_id=? AND cloud_pid IS NOT NULL", (uid,))]
    finally:
        con.close()
    user_cache.clear()
    return out


def profiles_cloud_call(u, method, path, body=None):
    """Una modifica ai profili nel servizio, poi la copia di qui si allinea."""
    token, via_cred = account_token(u["id"])
    if not token:
        raise HTTPException(401, "Rientra con la password per cambiare i profili")
    try:
        res = accounts.call(method, path, body, token)
        sync_profiles(u["id"], token, via_cred)
    except accounts.CloudOffline:
        raise HTTPException(503, "Serve Internet per cambiare i profili")
    except accounts.CloudError as ex:
        raise HTTPException(ex.status if 400 <= ex.status < 500 else 502, ex.detail)
    return res


def profile_body(body, local=False):
    out = {}
    if "name" in body:
        out["name"] = profile_name(body.get("name"))
    for k in ("avatar", "color"):
        if k in body:
            out[k] = str(body.get(k) or "")[:40]
    if "kids" in body:
        out["kids"] = bool(body.get("kids"))
    if "pin" in body:
        if local:
            raise HTTPException(400, "Il PIN si mette con l'account")
        out["pin"] = str(body.get("pin") or "")
    return out


@app.get("/api/profiles")
def profiles_list():
    u = profile_owner()
    con = db(raw=True)
    try:
        return profiles_reply(con, u, u.get("profile"))
    finally:
        con.close()


@app.post("/api/profiles/refresh")
async def profiles_refresh():
    """I profili sono cambiati nel servizio (dalla PWA o dalla TV): si rileggono subito."""
    u = profile_owner()
    if u.get("linked"):
        token, via_cred = account_token(u["id"])
        if token:
            try:
                await asyncio.to_thread(sync_profiles, u["id"], token, via_cred)
            except (accounts.CloudOffline, accounts.CloudError):
                pass
    return profiles_list()


@app.post("/api/profiles")
async def profiles_add(request: Request):
    """Un profilo nuovo nell'account (visti, ripresa e lista partono da zero)."""
    u = profile_owner(manage=True)
    body = await read_json(request)
    if u.get("linked"):
        data = profile_body(dict(body, name=body.get("name")))
        await asyncio.to_thread(profiles_cloud_call, u, "POST", "/profiles", data)
        sync_soon()
        return profiles_list()
    data = profile_body(dict(body, name=body.get("name")), local=True)
    con = db(raw=True)
    try:
        if con.execute("SELECT COUNT(*) FROM profiles WHERE user_id=?", (u["id"],)).fetchone()[0] >= MAX_PROFILES:
            raise HTTPException(400, f"Al massimo {MAX_PROFILES + 1} profili per account")
        profile_name_free(con, u["id"], data["name"])
        con.execute("INSERT INTO profiles(user_id, name, avatar, color, kids, created) VALUES(?,?,?,?,?,?)",
                    (u["id"], data["name"], data.get("avatar", ""), data.get("color", ""), int(data.get("kids", False)),
                     time.time()))
        con.commit()
        return profiles_reply(con, u, u.get("profile"))
    finally:
        con.close()


async def profile_change(pid, body):
    u = profile_owner(manage=True)
    if u.get("linked"):
        if pid < 0:
            raise HTTPException(409, "Questo profilo si sta ancora copiando nell'account: riprova tra poco")
        await asyncio.to_thread(profiles_cloud_call, u, "PUT", f"/profiles/{pid}", profile_body(body))
        return profiles_list()
    data = profile_body(body, local=True)
    con = db(raw=True)
    try:
        if not pid:
            if "name" in data:
                profile_name_free(con, u["id"], data["name"])
            con.execute("UPDATE users SET p_name=COALESCE(?, p_name), p_avatar=COALESCE(?, p_avatar), "
                        "p_color=COALESCE(?, p_color) WHERE id=?",
                        (data.get("name"), data.get("avatar"), data.get("color"), u["id"]))
        else:
            r = local_profile(con, u["id"], False, pid)
            if "name" in data:
                profile_name_free(con, u["id"], data["name"], r["id"])
            con.execute("UPDATE profiles SET name=COALESCE(?, name), avatar=COALESCE(?, avatar), "
                        "color=COALESCE(?, color), kids=COALESCE(?, kids) WHERE id=?",
                        (data.get("name"), data.get("avatar"), data.get("color"),
                         None if "kids" not in data else int(data["kids"]), r["id"]))
        con.commit()
        user_cache.clear()
        return profiles_reply(con, u, u.get("profile"))
    finally:
        con.close()


@app.put("/api/profiles/{pid}")
async def profiles_update(pid: int, request: Request):
    """Nome, avatar, colore, bambini, PIN ("" lo toglie) di un profilo (0 = principale)."""
    return await profile_change(pid, await read_json(request))


@app.post("/api/profiles/{pid}/rename")
async def profiles_rename(pid: int, request: Request):
    return await profile_change(pid, {"name": (await read_json(request)).get("name")})


@app.delete("/api/profiles/{pid}")
async def profiles_delete(pid: int):
    """Toglie un profilo con i suoi visti, ripresa e lista (non tocca l'account)."""
    u = profile_owner(manage=True)
    if not pid:
        raise HTTPException(400, "Il profilo principale è l'account: non si toglie")
    if u.get("linked") and pid > 0:
        await asyncio.to_thread(profiles_cloud_call, u, "DELETE", f"/profiles/{pid}")
        return profiles_list()
    con = db(raw=True)
    try:
        r = local_profile(con, u["id"], u.get("linked"), pid)
        drop_profile_state(con, r["id"])
        con.execute("DELETE FROM profiles WHERE id=?", (r["id"],))
        con.commit()
        user_cache.clear()
        return profiles_reply(con, u, None if u.get("profile") == pid else u.get("profile"))
    finally:
        con.close()


def profile_ticket_ok(ticket, cloud_uid, pid):
    """Il biglietto del servizio per quel profilo (POST /profiles/<id>/open) e' valido?"""
    if not ticket or len(ticket) > 2000 or ticket.count(".") != 2:
        return False
    try:
        h, p, s = ticket.split(".")
        head, claims, sig = json.loads(b64url(h)), json.loads(b64url(p)), b64url(s)
    except Exception:
        return False
    if (not isinstance(head, dict) or not isinstance(claims, dict) or head.get("alg") != "ES256"
            or claims.get("iss") != "bunkerplex" or claims.get("typ") != "profile"
            or str(claims.get("sub")) != str(cloud_uid) or claims.get("pid") != pid
            or not isinstance(claims.get("exp"), (int, float)) or claims["exp"] < time.time()):
        return False
    pub = access_key(str(head.get("kid") or ""))
    if pub is not None:
        if len(sig) != 64:
            return False
        try:
            pub.verify(encode_dss_signature(int.from_bytes(sig[:32], "big"), int.from_bytes(sig[32:], "big")),
                       (h + "." + p).encode(), ec.ECDSA(hashes.SHA256()))
            return True
        except InvalidSignature:
            return False
    cred = server_cred()
    if not cred:
        return False
    try:
        res = accounts.call("POST", "/server/verify", {"token": ticket}, cred["secret"], timeout=8)
    except Exception:
        return False
    return (res.get("claims") or {}).get("jti") == claims.get("jti")


def profile_unlock(u, pid, pin, ticket):
    """Un profilo con il PIN si apre con il biglietto del servizio o con il PIN giusto."""
    if ticket and profile_ticket_ok(ticket, cloud_id_of(u["id"]), pid):
        return
    if not pin:
        raise HTTPException(412, "Questo profilo ha un PIN")
    token, _ = account_token(u["id"])
    if not token:
        raise HTTPException(401, "Rientra con la password per aprire questo profilo")
    try:
        accounts.call("POST", f"/profiles/{pid}/open", {"pin": str(pin)}, token, 8)
    except accounts.CloudOffline:
        raise HTTPException(503, "Serve Internet per controllare il PIN")
    except accounts.CloudError as ex:
        raise HTTPException(ex.status if ex.status in (401, 404, 412, 429) else 502, ex.detail)


def select_profile(con, u, session, pub):
    """Mette il profilo (id delle app) sull'ingresso di questo dispositivo."""
    r = local_profile(con, u["id"], u.get("linked"), pub)
    con.execute("UPDATE user_sessions SET profile=? WHERE token=? AND user_id=?",
                (r["id"] if r else 0, token_hash(session), u["id"]))
    con.commit()
    user_cache.pop(token_hash(session), None)
    return r


@app.post("/api/profiles/select")
async def profiles_select(request: Request):
    """Chi guarda su questo dispositivo (resta finche' non si cambia o si esce).
    {id, pin?, ticket?}: per un profilo con il PIN serve il PIN o il biglietto."""
    u = profile_owner()
    body = await read_json(request)
    pid = int(body.get("id") or 0)
    con = db(raw=True)
    try:
        r = local_profile(con, u["id"], u.get("linked"), pid)
        locked = bool(r["pin"]) if r else bool(con.execute("SELECT p_pin FROM users WHERE id=?", (u["id"],)).fetchone()["p_pin"])
    finally:
        con.close()
    if locked and u.get("linked") and pid >= 0:
        await asyncio.to_thread(profile_unlock, u, pid, body.get("pin"), str(body.get("ticket") or ""))
    con = db(raw=True)
    try:
        select_profile(con, u, u["session"], pid)
        return profiles_reply(con, u, pid)
    finally:
        con.close()


@app.post("/api/auth/profile")
async def auth_profile(request: Request):
    """«Chi guarda?»: senza password solo quando non c'e' il servizio account (l'utente
    di questo PC). Con gli account ogni dispositivo entra con nome e password."""
    body = await read_json(request)
    con = db(raw=True)
    try:
        u = con.execute("SELECT * FROM users WHERE id=?", (int(body.get("id") or 0),)).fetchone()
        if not u:
            raise HTTPException(404, "Questo account non c'è più su questo PC")
        if u["disabled"]:
            raise HTTPException(403, "Questo account è disattivato: chiedi all'amministratore")
        if auth_on():
            raise HTTPException(403, "Questo account si apre con la sua password")
        token = open_session(con, u["id"], body.get("device") or "tv")
        con.execute("UPDATE users SET last_login=? WHERE id=?", (time.time(), u["id"]))
        con.commit()
    finally:
        con.close()
    return with_session({"ok": True, "user": user_json(u)}, token)


@app.delete("/api/auth/profile")
async def auth_profile_delete(request: Request):
    """Toglie da questo PC l'account in cui si e' entrati (l'account resta online).
    Le sue raccolte passano al primo degli altri account di qui: i video restano."""
    u = CURRENT.get()
    if u is None:
        raise HTTPException(401, "Scegli chi guarda per continuare")
    await remove_local_user(u["id"])
    resp = JSONResponse({"ok": True})
    resp.delete_cookie(SESSION_COOKIE, path="/")
    return resp


async def remove_local_user(uid):
    """Toglie un account da questo PC (l'account resta online): le sue raccolte
    passano al primo degli altri account di qui, i video restano."""
    con = db(raw=True)
    try:
        row = con.execute("SELECT token FROM users WHERE id=?", (uid,)).fetchone()
        if not row:
            raise HTTPException(404, "Questo account non c'è più su questo PC")
        heir = con.execute("SELECT id FROM users WHERE id<>? ORDER BY created, id LIMIT 1", (uid,)).fetchone()
        if not heir:
            raise HTTPException(400, "È l'unico account di questo PC: non si può togliere")
        token = row["token"]
        for table in ("user_items", "user_shows", "user_settings", "cloud_state", "user_sessions"):
            con.execute(f"DELETE FROM {table} WHERE user_id=?", (uid,))
        for p in con.execute("SELECT id FROM profiles WHERE user_id=?", (uid,)).fetchall():
            drop_profile_state(con, p["id"])
        con.execute("DELETE FROM profiles WHERE user_id=?", (uid,))
        con.execute("DELETE FROM users WHERE id=?", (uid,))
        con.commit()
    finally:
        con.close()
    with config_lock:
        for lib in config.get("libraries") or []:
            if lib.get("owner") == uid:
                lib.update(owner=heir["id"], synced=False)
        save_config()
    user_cache.clear()
    await asyncio.to_thread(forget_account_friends, uid, token)
    if token:
        try:
            await asyncio.to_thread(accounts.call, "POST", "/logout", {}, token, 6)
        except Exception:
            pass


def forget_account_friends(uid, token):
    """L'account non c'e' piu' su questo PC: via i
    collegamenti ai suoi amici, gli ingressi dei suoi amici e il suo indirizzo nella rubrica."""
    for f in [f for f in get_friends() if f.get("via") == "account" and f.get("owner") == uid]:
        friend_drop(f["n"])
    con = db(raw=True)
    try:
        gone = [r["id"] for r in con.execute("SELECT id FROM accounts WHERE profile=?", (uid,))]
    finally:
        con.close()
    for a in gone:
        account_drop(a)
    with config_lock:
        had = (config.get("presence") or {}).pop(str(uid), None)
        if had:
            save_config()
    cred = server_cred()
    if cred:
        con = db(raw=True)
        try:
            others = con.execute("SELECT 1 FROM users WHERE cloud_id=? AND id<>?", (cred["owner"], uid)).fetchone()
        finally:
            con.close()
        if not others:               # era il proprietario: il server esce dall'account
            drop_server_cred()
    if had and token:
        try:
            accounts.call("DELETE", f"/servers/{pc_id()}", token=token, timeout=6)
        except Exception:
            pass
    friends_cloud.pop(uid, None)


@app.post("/api/auth/setup")
async def auth_setup(request: Request):
    """Il primo account (amministratore), solo sul PC che ha la chiave di installazione."""
    body = await read_json(request)
    name, password = login_fields(body)
    check_new_password(password)
    try:
        key = json.loads(SETUP_FILE.read_text("utf-8")).get("setup_key") or ""
    except (OSError, ValueError):
        raise HTTPException(400, "Su questo PC non c'è la chiave per creare l'amministratore")
    ver = await asyncio.to_thread(accounts.verifier, name, password)
    res = await cloud("POST", "/setup", {"setup_key": key, "username": name, "verifier": ver,
                                         "device": SERVER_NAME, "kind": "server"})
    SETUP_FILE.unlink(missing_ok=True)
    cloud_status["at"] = 0.0
    return await finish_login(res, ver, body.get("device") or "browser")


@app.post("/api/auth/login")
async def auth_login(request: Request):
    """Accesso con un account. La prima volta su questo PC prende l'utente di qui
    senza account, se c'e' (vedi store_user); altrimenti nasce la sua copia."""
    body = await read_json(request)
    name, password = login_fields(body)
    name = await login_name(name)
    ver = await asyncio.to_thread(accounts.verifier, name, password)
    try:
        # trust: «Ricorda questo dispositivo» della verifica in due passaggi (lo tiene il browser)
        res = await asyncio.to_thread(accounts.call, "POST", "/login",
                                      {"username": name, "verifier": ver, "device": SERVER_NAME, "kind": "server",
                                       "trust": str(body.get("trust") or "")[:64]})
    except accounts.CloudError as ex:
        raise HTTPException(ex.status if ex.status in (400, 401, 403, 429) else 502, ex.detail)
    except accounts.CloudOffline:
        # Senza Internet: vale l'ultima password usata su questo PC
        mark_cloud(False)
        con = db(raw=True)
        try:
            u = con.execute("SELECT * FROM users WHERE name=? AND cloud_id IS NOT NULL AND vcheck IS NOT NULL",
                            (name,)).fetchone()
            ok = u and hmac.compare_digest(hashlib.sha256((u["vsalt"] + ver).encode()).hexdigest(), u["vcheck"])
            if not ok:
                raise HTTPException(503, "Il servizio account non risponde e su questo PC non risulta "
                                         "questo accesso: controlla la connessione del PC")
            if u["disabled"]:
                raise HTTPException(403, "Questo account è disattivato: chiedi all'amministratore")
            token = open_session(con, u["id"], body.get("device"))
            con.commit()
        finally:
            con.close()
        return with_session({"ok": True, "user": user_json(u), "offline": True}, token)
    return await finish_login(res, ver, body.get("device") or "browser")


def reset_email(body):
    email = str(body.get("email") or "").strip().lower()
    if "@" not in email:
        raise HTTPException(400, "Scrivi l'email del tuo account")
    return email


@app.post("/api/auth/reset/start")
async def auth_reset_start(request: Request):
    """«Password dimenticata?»: il servizio account manda un codice all'email dell'account."""
    email = reset_email(await read_json(request))
    await cloud("POST", "/reset/start", {"email": email})
    return {"ok": True}


@app.post("/api/auth/reset/finish")
async def auth_reset_finish(request: Request):
    """Codice dell'email + password nuova: si entra subito con quella."""
    body = await read_json(request)
    email = reset_email(body)
    code = re.sub(r"\D", "", str(body.get("code") or ""))
    if len(code) != 6:
        raise HTTPException(400, "Il codice ha 6 cifre: lo trovi nell'email")
    password = str(body.get("password") or "")
    check_new_password(password)
    name = await login_name(email)
    ver = await asyncio.to_thread(accounts.verifier, name, password)
    res = await cloud("POST", "/reset/finish", {"email": email, "code": code, "verifier": ver,
                                                "device": SERVER_NAME, "kind": "server"})
    return await finish_login(res, ver, body.get("device") or "browser")


def pending_name(name):
    """Nome provvisorio di un account invitato da Amministrazione: al primo accesso si sceglie il suo."""
    return bool(re.fullmatch(r"invito-[0-9a-f]{6}", str(name or ""), re.I))


@app.post("/api/auth/password")
async def auth_password(request: Request):
    u = CURRENT.get()
    if u is None or not u["linked"]:
        raise HTTPException(400, "Qui non sei entrato con un account")
    body = await read_json(request)
    old, new = str(body.get("old") or ""), str(body.get("new") or "")
    check_new_password(new)
    if old == new:
        raise HTTPException(400, "La password nuova deve essere diversa da quella di prima")
    con = db(raw=True)
    try:
        row = con.execute("SELECT * FROM users WHERE id=?", (u["id"],)).fetchone()
    finally:
        con.close()
    if not row["token"]:
        raise HTTPException(401, "Rientra con il tuo account per cambiare la password")
    # Primo accesso di un invitato: sceglie anche il suo nome (la verifica nuova si calcola su quello)
    name = row["name"]
    payload = {}
    if pending_name(row["name"]):
        name = str(body.get("name") or "").strip()
        if not name:
            raise HTTPException(400, "Al primo accesso scegli il tuo nome (dal browser o dal telefono)")
        if not re.fullmatch(r"[A-Za-z0-9._-]{2,32}", name) or name.lower().startswith("invito-"):
            raise HTTPException(400, "Nome: da 2 a 32 caratteri tra lettere, numeri, punto, trattino e trattino basso")
        payload["new_username"] = name
    v_old = await asyncio.to_thread(accounts.verifier, row["name"], old)
    v_new = await asyncio.to_thread(accounts.verifier, name, new)
    try:
        await cloud("POST", "/password", {"verifier": v_old, "new_verifier": v_new, **payload}, row["token"])
    except HTTPException as ex:
        if ex.status_code == 401 and "password" in str(ex.detail).lower():
            raise HTTPException(400, "La password provvisoria non è giusta" if row["must_change"]
                                else "La password attuale non è giusta")
        raise
    vsalt = secrets.token_hex(16)
    con = db(raw=True)
    try:
        con.execute("UPDATE users SET name=?, must_change=0, vsalt=?, vcheck=? WHERE id=?",
                    (name, vsalt, hashlib.sha256((vsalt + v_new).encode()).hexdigest(), u["id"]))
        con.commit()
    finally:
        con.close()
    user_cache.clear()
    # Primo accesso con la password provvisoria: ora si possono confrontare le impostazioni
    conflicts = []
    if row["must_change"]:
        try:
            await asyncio.to_thread(pull_settings, u["id"], row["token"])
            await asyncio.to_thread(sync_libraries, u["id"])
        except Exception:
            pass
        conflicts = await first_login_conflicts(u["id"], row["token"])
    sync_soon()
    return {"ok": True, "conflicts": conflicts}


@app.post("/api/auth/logout")
def auth_logout(request: Request):
    """«Esci»: si esce dall'account su questo dispositivo (l'account resta, anche su questo PC)."""
    token = request.headers.get("x-bp-session") or request.cookies.get(SESSION_COOKIE) or ""
    if token:
        con = db(raw=True)
        try:
            con.execute("DELETE FROM user_sessions WHERE token=?", (token_hash(token),))
            con.commit()
        finally:
            con.close()
        user_cache.pop(token_hash(token), None)
    resp = JSONResponse({"ok": True})
    resp.delete_cookie(SESSION_COOKIE, path="/")
    return resp


@app.post("/api/auth/options")
async def auth_options(request: Request):
    u = CURRENT.get()
    if u is None:
        raise HTTPException(401, "Scegli chi guarda per continuare")
    body = await read_json(request)
    con = db(raw=True)
    try:
        if body.get("tv_quick"):
            # Entrare senza password non c'e' piu': ogni dispositivo entra con la sua password
            raise HTTPException(400, "Ogni dispositivo entra con la password dell'account")
        con.commit()
    finally:
        con.close()
    return {"ok": True}


# ---- Senza Internet: chi e' in casa entra senza password -----------------------
# Con il servizio account si entra sempre con l'account (dalla TV: dal telefono).
# Senza Internet non si puo': allora un dispositivo della rete di casa entra senza
# password come il proprietario di questo server. Solo se:
# - il PC non raggiunge davvero Internet (ne' il servizio account ne' altri indirizzi
#   noti): senza Internet nessuno da fuori arriva fin qui, nemmeno dalla porta aperta;
# - chi chiede ha un indirizzo della rete di casa (o e' questo PC);
# - il proprietario non l'ha spento (Impostazioni → Account).
# L'ingresso e' segnato (user_sessions.home): non cambia le impostazioni e finisce
# quando il servizio torna a rispondere (vedi session_user).

def home_offline_on():
    return config.get("home_offline", True) is not False


def internet_reachable():
    """Il PC raggiunge Internet? (Indirizzi noti, oltre al servizio account.)"""
    for host, port in (("1.1.1.1", 443), ("8.8.8.8", 53), ("9.9.9.9", 443)):
        try:
            socket.create_connection((host, port), timeout=2).close()
            return True
        except OSError:
            continue
    return False


def home_client(request):
    """Chi chiede e' nella rete di casa (indirizzo privato) o su questo PC? Mai dalla
    porta dell'indirizzo pubblico (Funnel), che arriva anche lei da 127.0.0.1."""
    if (request.scope.get("server") or ("", 0))[1] in (PUBLIC_PORT, SHARE_PORT):
        return False
    try:
        a = ipaddress.ip_address(request.client.host if request.client else "")
    except ValueError:
        return False
    if a.version == 6 and a.ipv4_mapped:
        a = a.ipv4_mapped
    return a.is_loopback or a.is_private


@app.post("/api/auth/home")
async def auth_home(request: Request):
    body = await read_json(request)
    if not auth_on():
        raise HTTPException(400, "Qui non serve: scegli chi guarda")
    if not home_offline_on():
        raise HTTPException(403, "Il proprietario di questo server ha spento l'ingresso senza Internet")
    if not home_client(request):
        raise HTTPException(403, "Senza password si entra solo dalla rete di casa")
    if await asyncio.to_thread(cloud_ping):
        raise HTTPException(409, "C'è Internet: entra con il tuo account dal telefono")
    if await asyncio.to_thread(internet_reachable):
        raise HTTPException(503, "Il servizio account non risponde, ma Internet sì: riprova tra poco")
    con = db(raw=True)
    try:
        owner = owner_row(con)
        if not owner:
            raise HTTPException(404, "Questo server non ha ancora un proprietario: la prima volta serve Internet")
        u = con.execute("SELECT * FROM users WHERE id=?", (owner["id"],)).fetchone()
        if u["disabled"]:
            raise HTTPException(403, "Questo account è disattivato: chiedi all'amministratore")
        token = open_session(con, u["id"], body.get("device") or "tv")
        con.execute("UPDATE user_sessions SET home=1 WHERE token=?", (token_hash(token),))
        con.commit()
    finally:
        con.close()
    return with_session({"ok": True, "user": user_json(u), "offline": True, "home": True}, token)


@app.post("/api/auth/home-offline")
async def auth_home_offline(request: Request):
    """Acceso o spento: senza Internet, chi e' in casa entra senza password."""
    manager_only()
    on = bool((await read_json(request)).get("on"))
    with config_lock:
        config["home_offline"] = on
        save_config()
    return {"ok": True, "home_offline": on}


# ---- Accesso dalla TV con il telefono ------------------------------------------
# Sulla TV scrivere nome e password col telecomando e' scomodo: la TV mostra un
# codice (e il suo QR), il telefono di casa apre l'indirizzo e scrive li' nome e
# password. Quando l'accesso riesce la TV entra da sola (chiede ogni 2 secondi).
# Serve per gli account che su questo PC non sono ancora entrati: quelli che
# ci sono gia' si scelgono in «Chi guarda?».

def ask_get(ticket):
    with asks_lock:
        a = asks.get(str(ticket or ""))
    if not a or time.time() - a["at"] > ASK_TTL:
        raise HTTPException(404, "Richiesta scaduta: rientra con il tuo account")
    return a


@app.post("/api/auth/ask/{ticket}")
async def auth_ask_send(ticket: str):
    """Dalla pagina «Questo server è di ...»: manda la richiesta d'amicizia al proprietario."""
    a = ask_get(ticket)
    try:
        r = await asyncio.to_thread(accounts.call, "POST", "/friends", {"username": a["owner"]}, a["res"]["token"])
    except accounts.CloudError as ex:
        raise HTTPException(ex.status if ex.status in (400, 404, 409, 429) else 502, ex.detail)
    except accounts.CloudOffline:
        raise HTTPException(503, "Il server non raggiunge il servizio account: riprova tra poco")
    status = str((r or {}).get("status") or "sent")
    if status == "ok":
        return await auth_ask_poll(ticket)
    return {"done": False, "status": status}


@app.get("/api/auth/ask/{ticket}")
async def auth_ask_poll(ticket: str):
    """Il proprietario ha accettato? Allora si entra come ospite (una volta sola)."""
    a = ask_get(ticket)
    try:
        status = await asyncio.to_thread(friend_status_with, a["res"]["token"], a["owner_cloud"])
    except (accounts.CloudError, accounts.CloudOffline):
        return {"done": False, "status": "", "retry": True}
    if status != "ok":
        return {"done": False, "status": status}
    with asks_lock:
        asks.pop(ticket, None)
    u, token, conflicts = await complete_login(a["res"], a["ver"], a["device"])
    return with_session({"done": True, "ok": True, "user": user_json(u), "conflicts": conflicts}, token)


PAIR_TTL = 600
PAIR_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
pairs = {}                       # codice -> {"at", "token", "user", "conflicts", "name"}
pairs_lock = threading.Lock()


def pair_get(code):
    code = re.sub(r"[^A-Z0-9]", "", str(code or "").upper())
    with pairs_lock:
        for k in [k for k, p in pairs.items() if time.time() - p["at"] > PAIR_TTL]:
            pairs.pop(k, None)
        p = pairs.get(code)
    if not p:
        raise HTTPException(404, "Codice scaduto o sbagliato: sulla TV ne compare uno nuovo")
    return code, p


def qr_svg(url):
    try:
        import io
        import segno
        buf = io.BytesIO()
        segno.make(url, error="m").save(buf, kind="svg", scale=1, border=2, dark="#06100b",
                                        light="#effaf4", xmldecl=False, omitsize=True, nl=False)
        return buf.getvalue().decode("utf-8")
    except Exception as ex:          # pacchetto non ancora installato (immagine vecchia)
        print("QR non disponibile:", repr(ex), flush=True)
        return ""


@app.post("/api/auth/pair")
def auth_pair_start(request: Request):
    """La TV chiede un codice da mostrare."""
    if not auth_on():
        raise HTTPException(400, "Il servizio account non è configurato su questo PC")
    code = "".join(secrets.choice(PAIR_CHARS) for _ in range(6))
    with pairs_lock:
        if len(pairs) > 30:
            pairs.pop(min(pairs, key=lambda k: pairs[k]["at"]), None)
        pairs[code] = {"at": time.time(), "token": None}
    host = request.headers.get("host", "")
    port = host.rsplit(":", 1)[1] if ":" in host and not host.endswith("]") else "32500"
    ip = private_ip(host)
    # Il browser di una smart TV (Samsung, LG...) a casa di un amico apre il server dal
    # suo indirizzo pubblico: il QR porta li', non alla rete di casa del PC
    name = host.rsplit(":", 1)[0].strip("[]").lower()
    base = f"https://{name}" if name.endswith(".ts.net") else (f"http://{ip}:{port}" if ip else "")
    url = f"{base}/#/pair/{code}" if base else ""
    return {"code": code, "url": url, "base": base,
            "svg": qr_svg(url) if url else "", "ttl": PAIR_TTL}


@app.get("/api/auth/pair/{code}")
def auth_pair_poll(code: str):
    """La TV chiede se il telefono ha finito. Quando si', entra (una volta sola)."""
    code, p = pair_get(code)
    if not p["token"]:
        return {"done": False, "seen": bool(p.get("seen"))}   # seen: aperto sul telefono
    with pairs_lock:
        pairs.pop(code, None)
    return with_session({"done": True, "ok": True, "user": p["user"], "conflicts": p["conflicts"]}, p["token"])


@app.post("/api/auth/pair/{code}/seen")
def auth_pair_seen(code: str):
    """Il telefono ha aperto il QR o il codice: la TV lo dice («Continua sul telefono»)."""
    code, p = pair_get(code)
    with pairs_lock:
        p["seen"] = True
    return {"ok": True}


@app.post("/api/auth/pair/{code}")
async def auth_pair_finish(code: str, request: Request):
    """Dal telefono: nome e password (e, se la password e' provvisoria, quella nuova) per la TV."""
    code, p = pair_get(code)
    if p["token"]:
        return {"ok": True, "name": p["name"]}
    body = await read_json(request)
    me = CURRENT.get()
    if me is not None and body.get("session") and not body.get("password"):
        # Dal telefono o dal PC gia' entrati: basta il codice, la TV entra con lo stesso account
        con = db(raw=True)
        try:
            token = open_session(con, me["id"], "tv")
            con.commit()
            u = con.execute("SELECT * FROM users WHERE id=?", (me["id"],)).fetchone()
        finally:
            con.close()
        with pairs_lock:
            p.update(token=token, user=user_json(u), conflicts=[], name=u["name"])
        return {"ok": True, "name": u["name"]}
    name, password = login_fields(body)
    name = await login_name(name)
    new = str(body.get("new") or "")
    ver = await asyncio.to_thread(accounts.verifier, name, password)
    try:
        res = await asyncio.to_thread(accounts.call, "POST", "/login",
                                      {"username": name, "verifier": ver, "device": SERVER_NAME, "kind": "server"})
        if res.get("need_2fa"):
            code = str(body.get("code") or "")[:20]
            if not code:
                return JSONResponse({"detail": "Scrivi il codice dell'app di autenticazione", "need_2fa": "pair"},
                                    status_code=401)
            res = await asyncio.to_thread(accounts.call, "POST", "/login/2fa", {"ticket": res["ticket"], "code": code})
        if res["user"].get("must_change"):
            if not new:
                raise HTTPException(409, "La password è provvisoria: scegline una tua")
            check_new_password(new)
            if new == password:
                raise HTTPException(400, "La password nuova deve essere diversa da quella provvisoria")
            v_new = await asyncio.to_thread(accounts.verifier, name, new)
            await asyncio.to_thread(accounts.call, "POST", "/password",
                                    {"verifier": ver, "new_verifier": v_new}, res["token"])
            res["user"]["must_change"] = False     # il gettone appena avuto resta valido
            ver = v_new
    except accounts.CloudError as ex:
        raise HTTPException(ex.status if ex.status in (400, 401, 403, 429) else 502, ex.detail)
    except accounts.CloudOffline:
        # Senza Internet: come /api/auth/login, vale l'ultima password usata su questo PC
        # (la TV non scrive mai la password: senza questo, offline non entrerebbe)
        mark_cloud(False)
        con = db(raw=True)
        try:
            u = con.execute("SELECT * FROM users WHERE name=? AND cloud_id IS NOT NULL AND vcheck IS NOT NULL",
                            (name,)).fetchone()
            ok = u and hmac.compare_digest(hashlib.sha256((u["vsalt"] + ver).encode()).hexdigest(), u["vcheck"])
            if not ok:
                raise HTTPException(503, "Il PC non raggiunge il servizio account e su questo PC non risulta "
                                         "questo accesso: serve Internet")
            if u["disabled"]:
                raise HTTPException(403, "Questo account è disattivato: chiedi all'amministratore")
            token = open_session(con, u["id"], "tv")
            con.commit()
        finally:
            con.close()
        with pairs_lock:
            p.update(token=token, user=user_json(u), conflicts=[], name=u["name"])
        return {"ok": True, "name": u["name"]}
    u, token, conflicts = await complete_login(res, ver, "tv")
    with pairs_lock:
        p.update(token=token, user=user_json(u), conflicts=conflicts, name=u["name"])
    return {"ok": True, "name": u["name"]}


# «Entra con Google». Google parla solo con il servizio account (un indirizzo fisso
# registrato da Google): qui si chiede un codice, si mostra l'indirizzo (e il QR,
# per la TV) e intanto si domanda al servizio se Google ha risposto. Quando si',
# l'account entra come con la password. link: collega Google all'account di chi chiede.
gflows = {}                      # id -> {"at", "poll", "link", "uid", "kind"}
gflows_lock = threading.Lock()


def user_cloud_token(uid):
    con = db(raw=True)
    try:
        r = con.execute("SELECT token FROM users WHERE id=?", (uid,)).fetchone()
    finally:
        con.close()
    if not r or not r["token"]:
        raise HTTPException(401, "Rientra con la password del tuo account (serve Internet)")
    return r["token"]


@app.post("/api/auth/google")
async def auth_google_start(request: Request):
    if not auth_on():
        raise HTTPException(400, "Il servizio account non è configurato su questo PC")
    body = await read_json(request)
    kind = body.get("device") if body.get("device") in ("tv", "phone", "browser") else "browser"
    link, token = bool(body.get("link")), None
    u = CURRENT.get()
    if link:
        if u is None or not u["linked"]:
            raise HTTPException(400, "Prima entra con un account")
        token = user_cloud_token(u["id"])
    # hint: l'email gia' scritta (Google propone quell'account); back: la pagina da cui
    # si e' partiti, per tornarci dopo Google (stesso dispositivo)
    hint = str(body.get("hint") or "").strip()[:120]
    back = str(body.get("back") or "")[:300]
    res = await cloud("POST", "/google/start", {"link": link, "device": SERVER_NAME, "kind": kind,
                                                "hint": hint, "back": back}, token)
    fid = secrets.token_urlsafe(16)
    with gflows_lock:
        for k in [k for k, f in gflows.items() if time.time() - f["at"] > 900]:
            gflows.pop(k, None)
        if len(gflows) > 50:
            gflows.pop(min(gflows, key=lambda k: gflows[k]["at"]), None)
        gflows[fid] = {"at": time.time(), "poll": res["poll"], "link": link, "uid": u["id"] if link else None,
                       "kind": kind}
    code = res["code"]
    return {"id": fid, "url": res["url"], "short": res["short"], "code": code[:4] + "-" + code[4:],
            "svg": qr_svg(res["url"]), "ttl": res.get("ttl", 600)}


@app.get("/api/auth/google/{fid}")
async def auth_google_poll(fid: str):
    with gflows_lock:
        f = gflows.get(fid)
    if not f:
        raise HTTPException(404, "Codice scaduto: ricomincia da «Entra con Google»")
    try:
        res = await asyncio.to_thread(accounts.call, "POST", "/google/poll", {"poll": f["poll"]}, None, 10)
    except accounts.CloudOffline:
        return {"done": False, "offline": True}   # si riprova al giro dopo
    except accounts.CloudError as ex:
        with gflows_lock:
            gflows.pop(fid, None)
        raise HTTPException(ex.status if ex.status in (400, 403, 404, 409, 429) else 502, ex.detail)
    if not res.get("done"):
        # seen: il codice e' stato aperto sul telefono; note: l'ultimo tentativo non riuscito
        return {"done": False, "seen": bool(res.get("seen")), "note": res.get("note") or ""}
    with gflows_lock:
        gflows.pop(fid, None)
    if f["link"]:
        con = db(raw=True)
        try:
            con.execute("UPDATE users SET google=? WHERE id=?", (res["user"].get("google") or None, f["uid"]))
            con.commit()
        finally:
            con.close()
        return {"done": True, "linked": True, "google": res["user"].get("google") or ""}
    u, token, conflicts = await complete_login(res, None, f["kind"])
    return with_session({"done": True, "ok": True, "user": user_json(u), "conflicts": conflicts}, token)


# Sicurezza dell'accesso (Impostazioni → Account) anche da qui: la verifica in due
# passaggi sta nel servizio account; il server la chiede con il gettone dell'account
# di chi e' entrato. «Conferma che sei tu» con la password: la verifica si calcola qui
# (la password non va al servizio).
SEC_PATHS = re.compile(r"^(sec|reauth|2fa|2fa/(setup|enable|disable|recovery|trust))$")


@app.api_route("/api/auth/sec/{path:path}", methods=["GET", "POST", "PATCH", "DELETE"])
async def auth_security(path: str, request: Request):
    u = CURRENT.get()
    if u is None or not u["linked"]:
        raise HTTPException(400, "Qui non sei entrato con un account")
    if not SEC_PATHS.match(path):
        raise HTTPException(404, "Non trovato")
    token = user_cloud_token(u["id"])
    body = None if request.method in ("GET", "DELETE") else await read_json(request)
    if path == "reauth" and body and body.get("password"):
        body = {"verifier": await asyncio.to_thread(accounts.verifier, u["name"], str(body["password"]))}
    try:
        res = await asyncio.to_thread(accounts.call, request.method, "/" + path, body, token, 15)
    except accounts.CloudError as ex:
        # Passa anche i campi in piu' (es. «reauth»: prima conferma che sei tu)
        return JSONResponse({**(ex.data or {}), "detail": ex.detail},
                            status_code=ex.status if ex.status in (400, 401, 403, 404, 409, 429) else 502)
    except accounts.CloudOffline:
        raise HTTPException(503, "Il servizio account non risponde: riprova tra poco")
    return res


@app.delete("/api/auth/google")
async def auth_google_unlink():
    u = CURRENT.get()
    if u is None or not u["linked"]:
        raise HTTPException(400, "Qui non sei entrato con un account")
    await cloud("DELETE", "/google", None, user_cloud_token(u["id"]))
    con = db(raw=True)
    try:
        con.execute("UPDATE users SET google=NULL WHERE id=?", (u["id"],))
        con.commit()
    finally:
        con.close()
    return {"ok": True}


@app.put("/api/auth/email")
async def auth_email(request: Request):
    """La propria email per entrare con email e password (vuota: la toglie)."""
    u = CURRENT.get()
    if u is None or not u["linked"]:
        raise HTTPException(400, "Qui non sei entrato con un account")
    body = await read_json(request)
    res = await cloud("PUT", "/email", {"email": str(body.get("email") or "").strip()}, user_cloud_token(u["id"]))
    email = (res.get("user") or {}).get("email") or ""
    con = db(raw=True)
    try:
        con.execute("UPDATE users SET email=? WHERE id=?", (email.lower() or None, u["id"]))
        con.commit()
    finally:
        con.close()
    return {"ok": True, "email": email}


# Preferenze di visione (animazioni, locandine, sottotitoli, velocita'...): nell'account
PREF_KEYS = ("device", "player", "langs")    # langs: lingua audio e sottotitoli per serie o saga


@app.get("/api/me/prefs")
def me_prefs():
    u = CURRENT.get()
    if u is None:
        return {}
    return {k: user_setting(u["id"], k) or {} for k in PREF_KEYS}


@app.post("/api/me/prefs")
async def me_prefs_save(request: Request):
    u = CURRENT.get()
    body = await read_json(request)
    if u is None:
        return {"ok": False}
    for k in PREF_KEYS:
        if isinstance(body.get(k), dict) and len(json.dumps(body[k])) < (40000 if k == "langs" else 8000):
            put_user_setting(u["id"], k, body[k])
    return {"ok": True}


# ---- Gestione degli account (solo amministratori) ----------------------------

def admin_token():
    u = CURRENT.get()
    if u is None or not u["admin"]:
        raise HTTPException(403, "Solo l'amministratore può gestire gli account")
    con = db(raw=True)
    try:
        r = con.execute("SELECT token FROM users WHERE id=?", (u["id"],)).fetchone()
    finally:
        con.close()
    if not r or not r["token"]:
        raise HTTPException(401, "Rientra con il tuo account (serve Internet) per gestire gli account")
    return r["token"]


@app.get("/api/accounts")
async def accounts_list():
    return (await cloud("GET", "/admin/users", token=admin_token()))["users"]


@app.post("/api/accounts")
async def accounts_create(request: Request):
    """Invito: gli account li crea solo l'amministratore, con l'email. L'account nasce con un
    nome provvisorio; la password provvisoria parte per email e al primo accesso la persona
    sceglie il suo nome e la sua password."""
    token = admin_token()
    body = await read_json(request)
    email = str(body.get("email") or "").strip().lower()
    if not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", email):
        raise HTTPException(400, "Scrivi l'email della persona da invitare")
    password = str(body.get("password") or "") or "-".join(secrets.token_hex(2) for _ in range(3))
    check_new_password(password)
    name = "invito-" + secrets.token_hex(3)
    ver = await asyncio.to_thread(accounts.verifier, name, password)
    res = await cloud("POST", "/admin/users", {"username": name, "verifier": ver, "email": email,
                                               "password": password, "admin": bool(body.get("admin"))}, token)
    return {"ok": True, "username": name, "email": email, "mailed": bool(res.get("mailed")),
            # Se l'email non e' partita la password la comunica l'amministratore
            "password": None if res.get("mailed") else password}


@app.put("/api/accounts/{cloud_id}/email")
async def accounts_email(cloud_id: int, request: Request):
    """L'email con cui l'account entra al posto del nome utente (vuota: la toglie)."""
    token = admin_token()
    body = await read_json(request)
    return await cloud("PUT", f"/admin/users/{cloud_id}/email", {"email": body.get("email") or ""}, token)


@app.put("/api/accounts/{cloud_id}/google")
async def accounts_google(cloud_id: int, request: Request):
    """L'email Google con cui l'account potra' entrare (vuota: la toglie)."""
    token = admin_token()
    body = await read_json(request)
    return await cloud("PUT", f"/admin/users/{cloud_id}/google", {"google": body.get("google") or ""}, token)


@app.post("/api/accounts/{cloud_id}/password")
async def accounts_reset(cloud_id: int, request: Request):
    token = admin_token()
    body = await read_json(request)
    name, password = login_fields(body)
    check_new_password(password)
    ver = await asyncio.to_thread(accounts.verifier, name, password)
    res = await cloud("POST", f"/admin/users/{cloud_id}/password", {"verifier": ver, "password": password}, token)
    return {"ok": True, "mailed": bool(res.get("mailed"))}


@app.post("/api/accounts/{cloud_id}/link")
async def accounts_link(cloud_id: int):
    """Il link di attivazione di un account invitato, da mandare a mano (vale 14 giorni)."""
    return await cloud("POST", f"/admin/users/{cloud_id}/link", {}, admin_token())


@app.delete("/api/accounts/{cloud_id}")
async def accounts_delete(cloud_id: int, confirm: str = ""):
    """Eliminazione completa: per conferma serve il nome dell'account (un invito no)."""
    q = "?confirm=" + urllib.parse.quote(confirm[:80]) if confirm else ""
    return await cloud("DELETE", f"/admin/users/{cloud_id}{q}", token=admin_token())


@app.get("/api/accounts/{cloud_id}/detail")
async def accounts_detail(cloud_id: int):
    """La scheda completa di un account per la Plancia (registro, accessi, visioni...)."""
    return await cloud("GET", f"/admin/users/{cloud_id}/detail", token=admin_token())


@app.post("/api/accounts/{cloud_id}/logout-all")
async def accounts_logout_all(cloud_id: int):
    return await cloud("POST", f"/admin/users/{cloud_id}/logout-all", {}, admin_token())


@app.delete("/api/accounts/{cloud_id}/totp")
async def accounts_totp_off(cloud_id: int):
    return await cloud("DELETE", f"/admin/users/{cloud_id}/totp", token=admin_token())


@app.delete("/api/admin/comments/{cid}")
async def admin_comment_drop(cid: int):
    return await cloud("DELETE", f"/admin/comments/{cid}", token=admin_token())


# ---- Amministrazione -----------------------------------------------------------
# Due ruoli per tutta BunkerPlex (li tiene il servizio account):
# - base: guarda, gestisce le sue raccolte, la sua lista, i suoi amici;
# - amministratore: in piu' gestisce gli account (ruoli, attivazioni, password),
#   gli accessi di ogni PC/TV/telefono, i server pubblicati e la rete.
# Su un singolo server le impostazioni comuni (condivisione, nome del PC, amici
# che entrano) le cambia chi lo gestisce: il proprietario (vedi server_owner) o un
# amministratore. L'aggiornamento resta del solo proprietario (update_owner_only).

def can_manage(uid, admin):
    owner = server_owner()
    return owner is None or bool(admin) or uid == owner


def manager_only():
    u = CURRENT.get()
    if u is not None and u.get("home"):
        raise HTTPException(403, "Senza Internet, entrati da casa, si guarda soltanto: le impostazioni si cambiano quando torna la rete")
    if u is None or u.get("friend") or u.get("guest") or u.get("kids") or not can_manage(u["id"], u.get("admin")):
        raise HTTPException(403, "Solo un amministratore o il proprietario di questo server può cambiarlo")
    return u


@app.put("/api/accounts/{cloud_id}/role")
async def accounts_role(cloud_id: int, request: Request):
    token = admin_token()
    role = "admin" if (await read_json(request)).get("role") == "admin" else "base"
    res = await cloud("PUT", f"/admin/users/{cloud_id}/role", {"role": role}, token)
    con = db(raw=True)
    try:
        con.execute("UPDATE users SET admin=? WHERE cloud_id=?", (int(role == "admin"), cloud_id))
        con.commit()
    finally:
        con.close()
    user_cache.clear()
    return res


@app.put("/api/accounts/{cloud_id}/active")
async def accounts_active(cloud_id: int, request: Request):
    token = admin_token()
    on = bool((await read_json(request)).get("active"))
    res = await cloud("PUT", f"/admin/users/{cloud_id}/active", {"active": on}, token)
    await asyncio.to_thread(set_disabled, cloud_id, None, not on)
    return res


@app.get("/api/admin/stats")
async def admin_stats(days: int = 30):
    """Plancia → Statistiche: i numeri di ogni account e di tutta BunkerPlex."""
    return await cloud("GET", f"/admin/stats?days={int(days)}", token=admin_token())


@app.get("/api/admin/stats/{cloud_id}")
async def admin_stats_user(cloud_id: int, days: int = 30):
    """Le statistiche di un account, per l'amministratore."""
    return await cloud("GET", f"/stats?days={int(days)}&user={int(cloud_id)}", token=admin_token())


@app.get("/api/admin/sessions")
async def admin_sessions(user: int = 0):
    return await cloud("GET", "/admin/sessions" + (f"?user={user}" if user else ""), token=admin_token())


@app.delete("/api/admin/sessions/{sid}")
async def admin_session_drop(sid: int):
    return await cloud("DELETE", f"/admin/sessions/{sid}", token=admin_token())


@app.delete("/api/admin/servers/{uid}/{sid}")
async def admin_server_drop(uid: int, sid: str):
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", sid):
        raise HTTPException(400, "Richiesta non valida")
    return await cloud("DELETE", f"/admin/servers/{uid}/{sid}", token=admin_token())


@app.delete("/api/admin/friends/{a}/{b}")
async def admin_friend_drop(a: int, b: int):
    return await cloud("DELETE", f"/admin/friends/{a}/{b}", token=admin_token())


def local_overview():
    """Questo server: account entrati qui, accessi aperti (browser, TV, telefoni),
    amici che entrano da fuori."""
    owner = server_owner()
    con = db(raw=True)
    try:
        users = [{"id": r["id"], "name": r["name"], "linked": r["cloud_id"] is not None,
                  "cloud_id": r["cloud_id"], "admin": r["cloud_id"] is not None and bool(r["admin"]),
                  "owner": r["id"] == owner, "online": bool(r["token"]), "last_login": r["last_login"] or 0,
                  "disabled": bool(r["disabled"]),
                  "sessions": r["n"]}
                 for r in con.execute("SELECT u.*, (SELECT COUNT(*) FROM user_sessions s WHERE s.user_id=u.id) n "
                                      "FROM users u ORDER BY created, id")]
        sessions = [{"id": r["rowid"], "user_id": r["user_id"], "name": r["name"] or "", "device": r["device"] or "",
                     "created": r["created"] or 0, "last_seen": r["last_seen"] or 0}
                    for r in con.execute("SELECT s.rowid, s.user_id, s.device, s.created, s.last_seen, u.name "
                                         "FROM user_sessions s LEFT JOIN users u ON u.id=s.user_id "
                                         "ORDER BY s.last_seen DESC LIMIT 300")]
        guests = [{"id": r["id"], "name": r["name"], "approved": bool(r["approved"]), "last_seen": r["last_seen"] or 0}
                  for r in con.execute("SELECT id, name, approved, last_seen FROM accounts ORDER BY approved, name COLLATE NOCASE")]
    finally:
        con.close()
    with config_lock:
        nlibs = len(config.get("libraries") or [])
    upd = updater.snapshot()
    return {"name": pc_name(), "release": upd.get("release") or "", "update": bool(upd.get("enabled") and upd.get("available")) and sees_updates(),
            "auto_update": auto_update(), "share": share_on(), "libraries": nlibs,
            "users": users, "sessions": sessions, "guests": guests}


@app.get("/api/admin/overview")
async def admin_overview():
    u = CURRENT.get()
    if u is None or u.get("friend") or not u.get("admin"):
        raise HTTPException(403, "Amministrazione è solo per gli amministratori")
    out = {"server": await asyncio.to_thread(local_overview), "cloud": None, "cloud_error": ""}
    try:
        out["cloud"] = await cloud("GET", "/admin/overview", token=admin_token())
    except HTTPException as ex:
        out["cloud_error"] = ("Il servizio account va aggiornato per Amministrazione completa"
                              if ex.status_code == 404 else str(ex.detail))
    return out


@app.delete("/api/admin/local-sessions/{sid}")
def admin_local_session_drop(sid: int):
    """Chiude un accesso a questo server (un browser, una TV, un telefono)."""
    manager_only()
    u = CURRENT.get()
    con = db(raw=True)
    try:
        r = con.execute("SELECT token FROM user_sessions WHERE rowid=?", (sid,)).fetchone()
        if not r:
            raise HTTPException(404, "Accesso non trovato")
        if u and u.get("session") and r["token"] == token_hash(u["session"]):
            raise HTTPException(400, "È l'accesso che stai usando adesso")
        con.execute("DELETE FROM user_sessions WHERE rowid=?", (sid,))
        con.commit()
    finally:
        con.close()
    user_cache.clear()
    return {"ok": True}


@app.delete("/api/admin/local-users/{uid}")
async def admin_local_user_drop(uid: int):
    """Toglie un account da questo server (l'account resta: puo' rientrare)."""
    me = manager_only()
    if uid == me["id"]:
        raise HTTPException(400, "Per togliere il tuo account usa Impostazioni → Account")
    if uid == server_owner():
        raise HTTPException(400, "Il proprietario di questo server non si può togliere")
    await remove_local_user(uid)
    return {"ok": True}


# ---- Sincronizzazione con il servizio account --------------------------------

SYNC_ROWS = 40                   # righe per chiamata (limite del piano gratuito di Cloudflare)


def chunks(rows, n=SYNC_ROWS):
    for i in range(0, len(rows), n):
        yield rows[i:i + n]


# ---- Doppioni ------------------------------------------------------------------------
# Lo stesso film (stessa scheda TMDB) o lo stesso episodio (serie, stagione, episodio)
# in piu' file. La campanella lo segnala a chi gestisce il server; dalla pagina
# «Doppioni» si sceglie quale copia togliere. I dischi sono collegati a Docker in
# sola lettura: il file lo sposta nel Cestino di Windows l'aiutante sul PC
# (strumenti\Agente.ps1), cosi' si puo' sempre recuperare. Un gruppo si puo' anche
# ignorare (es. versione estesa e versione al cinema).

TRASH_REQUEST = updater.TOOLS / "richiesta-cestino.json"
TRASH_RESULT = updater.TOOLS / "esito-cestino.json"
trash_lock = threading.Lock()


def duplicate_groups(con):
    ignored = set(config.get("dup_ignore") or [])
    groups = {}
    for r in con.execute(
            "SELECT i.id, i.kind, i.path, i.title, i.year, i.tmdb_id, i.show_id, i.season, i.episode, i.size, "
            "i.width, i.height, i.vcodec, i.duration, i.library_id, s.title AS show FROM items i "
            "LEFT JOIN shows s ON s.id = i.show_id WHERE (i.kind='movie' AND i.tmdb_id IN "
            "(SELECT tmdb_id FROM items WHERE kind='movie' AND tmdb_id IS NOT NULL GROUP BY tmdb_id HAVING COUNT(*) > 1)) "
            "OR (i.kind='episode' AND i.season IS NOT NULL AND i.episode IS NOT NULL AND "
            "(i.show_id, i.season, i.episode) IN (SELECT show_id, season, episode FROM items WHERE kind='episode' "
            "AND season IS NOT NULL AND episode IS NOT NULL GROUP BY show_id, season, episode HAVING COUNT(*) > 1)) "
            "ORDER BY i.id"):
        key = f"m{r['tmdb_id']}" if r["kind"] == "movie" else f"e{r['show_id']}-{r['season']}-{r['episode']}"
        if key in ignored:
            continue
        if key not in groups:
            title = (r["title"] + (f" ({r['year']})" if r["year"] else "")) if r["kind"] == "movie" \
                else f"{r['show']} · stagione {r['season']}, episodio {r['episode']}"
            groups[key] = {"key": key, "title": title, "items": []}
        groups[key]["items"].append(r)
    return [g for g in groups.values() if len(g["items"]) > 1]


def duplicates_count():
    con = db(raw=True)
    try:
        return len(duplicate_groups(con))
    finally:
        con.close()


def windows_path(path):
    """/host/g/Video/x.mkv -> G:\\Video\\x.mkv (None se non e' su un disco di Windows)."""
    p = display_path(path)
    return p if re.fullmatch(r"[A-Z]:\\[^<>\"|?*\x00-\x1f]+", p) else None


@app.get("/api/duplicates")
async def duplicates_list():
    manager_only()

    def work():
        con = db(raw=True)
        try:
            groups = duplicate_groups(con)
        finally:
            con.close()
        with config_lock:
            names = {lib["id"]: lib.get("name") or "" for lib in config.get("libraries") or []}
        out = []
        for g in groups:
            out.append({"key": g["key"], "title": g["title"], "items": [{
                "id": r["id"], "path": display_path(r["path"]), "size": r["size"] or 0,
                "width": r["width"], "height": r["height"], "vcodec": r["vcodec"] or "",
                "duration": r["duration"] or 0, "library": names.get(r["library_id"], ""),
                "exists": os.path.isfile(r["path"]), "trash": bool(windows_path(r["path"]))} for r in g["items"]]})
        return {"groups": out, "agent": updater.agent()}

    return await in_thread(work)


@app.post("/api/duplicates/ignore")
async def duplicates_ignore(request: Request):
    manager_only()
    key = str((await read_json(request)).get("key") or "")
    if not re.fullmatch(r"m\d+|e\d+-\d+-\d+", key):
        raise HTTPException(400, "Richiesta non valida")
    with config_lock:
        lst = config.setdefault("dup_ignore", [])
        if key not in lst:
            lst.append(key)
            del lst[:-500]
        save_config()
    return {"ok": True}


@app.post("/api/duplicates/trash")
async def duplicates_trash(request: Request):
    """Sposta nel Cestino di Windows una copia di un doppione: solo se un'altra
    copia dello stesso titolo resta al suo posto."""
    manager_only()
    item = (await read_json(request)).get("id")
    if not isinstance(item, int) or isinstance(item, bool):
        raise HTTPException(400, "Richiesta non valida")
    if not updater.agent():
        raise HTTPException(409, "Sul PC non è acceso l'aiutante di BunkerPlex: rilancia «Installa BunkerPlex», "
                                 "oppure elimina il file a mano")

    def work():
        con = db(raw=True)
        try:
            group = next((g for g in duplicate_groups(con) if any(r["id"] == item for r in g["items"])), None)
        finally:
            con.close()
        if group is None:
            raise HTTPException(404, "Questo file non è più un doppione")
        target = next(r for r in group["items"] if r["id"] == item)
        others = [r for r in group["items"] if r["id"] != item and os.path.isfile(r["path"])]
        if not others:
            raise HTTPException(409, "L'altra copia non è raggiungibile adesso: non tolgo l'unica rimasta")
        win = windows_path(target["path"])
        if not win:
            raise HTTPException(409, "Questo file non sta su un disco di Windows: eliminalo a mano")
        if not trash_lock.acquire(blocking=False):
            raise HTTPException(409, "Sto già spostando un file nel Cestino: riprova tra poco")
        try:
            rid = secrets.token_hex(8)
            TRASH_RESULT.unlink(missing_ok=True)
            part = TRASH_REQUEST.with_name(TRASH_REQUEST.name + ".nuovo")
            part.write_text(json.dumps({"id": rid, "files": [win]}), encoding="utf-8")
            os.replace(part, TRASH_REQUEST)
            for _ in range(60):                  # l'aiutante guarda ogni 3 secondi
                time.sleep(0.5)
                try:
                    res = json.loads(TRASH_RESULT.read_text(encoding="utf-8-sig"))
                except (OSError, ValueError):
                    continue
                if res.get("id") == rid:
                    break
            else:
                TRASH_REQUEST.unlink(missing_ok=True)
                raise HTTPException(504, "L'aiutante sul PC non ha risposto: riprova tra poco")
        finally:
            trash_lock.release()
        if not res.get("ok"):
            raise HTTPException(409, str(res.get("message") or "Non sono riuscito a spostare il file nel Cestino"))
        print("Doppione spostato nel Cestino:", win, flush=True)
        scan_async()
        return {"ok": True, "path": win}

    return await in_thread(work)


# ---- Notifiche su telefoni e tablet ------------------------------------------------
# Gli avvisi (nuovi film ed episodi, aggiornamento disponibile) partono da qui verso
# il servizio account, che li gira ai telefoni e tablet dell'account: push web per
# iPhone/iPad (la pagina «BunkerPlex Avvisi» del servizio), controllo periodico
# per l'app Android. Le richieste di amicizia le avvisa direttamente il servizio.
# Senza Internet gli avvisi aspettano in notice_out e partono alla prossima
# sincronizzazione (al massimo dopo due giorni si buttano: non sono piu' novita').

NOTICE_MAX_AGE = 2 * DAY
NOTICE_SCAN_MAX = 5              # avvisi al massimo per ogni lettura delle raccolte
NOTICE_QUIET = 20 * 60           # titoli nuovi: si avvisa dopo 20 minuti senza altri arrivi...
NOTICE_WAIT_MAX = 4 * 3600       # ...o al massimo 4 ore dopo il primo (copie lunghe tutta la notte)
notices_cloud = {}               # account -> {"at": quando, "notices": ultimi avvisi}


def queue_notice(uid, body):
    if uid is None:
        return
    con = db(raw=True)
    try:
        con.execute("INSERT INTO notice_out(user_id, body, t) VALUES(?,?,?)",
                    (uid, json.dumps(body, ensure_ascii=False), time.time()))
        con.commit()
    finally:
        con.close()
    sync_soon()


def _names(names, n=3):
    out = ", ".join(names[:n])
    return out + (f" e altri {len(names) - n}" if len(names) > n else "")


def _runs(nums):
    """1,2,3,5,7,8 -> «1–3, 5, 7–8»: gli episodi che mancano non finiscono in mezzo a un intervallo."""
    nums = sorted(set(nums))
    out, i = [], 0
    while i < len(nums):
        j = i
        while j + 1 < len(nums) and nums[j + 1] == nums[j] + 1:
            j += 1
        out.append(str(nums[i]) if i == j else f"{nums[i]}–{nums[j]}")
        i = j + 1
    return ", ".join(out)


def _episodes_text(rows):
    seasons = sorted({r["season"] or 0 for r in rows})
    if len(rows) == 1:
        r = rows[0]
        t = f"Stagione {r['season'] or 0}, episodio {r['episode'] or 0}"
        return t + (f" · {r['title']}" if r["title"] else "")
    if len(seasons) == 1:
        return f"Stagione {seasons[0]}, episodi {_runs(r['episode'] or 0 for r in rows)}"
    return f"Stagioni {seasons[0]}–{seasons[-1]}"


def notice_link(route):
    """Dove porta l'avviso toccato: una pagina di questo server (es. #/item/12), che
    l'app apre anche da fuori, collegandosi prima a questo server (noticeGo in app.js)."""
    return f"@{pc_id()}/{route}"


def new_titles_notices(rows):
    """Gli avvisi per i titoli appena arrivati: un avviso per i film, uno per ogni
    serie (al massimo tre, le altre insieme). Ognuno con la pagina che apre:
    la scheda del film o della serie, la Home se sono tanti."""
    out = []
    movies = [r for r in rows if r["kind"] == "movie"]
    if movies:
        names = [r["title"] + (f" ({r['year']})" if r["year"] else "") for r in movies]
        if len(movies) == 1:
            out.append(("Nuovo film", names[0], f"#/item/{movies[0]['id']}"))
        else:
            out.append((f"{len(movies)} nuovi film", _names(names), "#/home"))
    shows = {}
    for r in rows:
        if r["kind"] == "episode" and r["show"]:
            shows.setdefault(r["show"], []).append(r)
    ordered = sorted(shows.items(), key=lambda kv: -len(kv[1]))
    for show, eps in ordered[:3]:
        sid = eps[0]["show_id"] if "show_id" in eps[0].keys() else None
        season = sorted({e["season"] for e in eps if e["season"] is not None})
        route = (f"#/show/{sid}" + (f"?season={season[0]}" if len(season) == 1 else "")) if sid else "#/home"
        out.append((f"{show}: " + ("nuovo episodio" if len(eps) == 1 else f"{len(eps)} nuovi episodi"),
                    _episodes_text(eps), route))
    rest = ordered[3:]
    if rest:
        out.append((f"Episodi nuovi in altre {len(rest)} serie" if len(rest) > 1 else f"Episodi nuovi in {rest[0][0]}",
                    _names([s for s, _ in rest]), "#/home"))
    return out[:NOTICE_SCAN_MAX]


_SEEN_SQL = (
    "SELECT i.kind, i.path, i.season, i.episode, i.tmdb_id, s.tmdb_id AS show_tmdb, s.folder AS show_key "
    "FROM items i LEFT JOIN shows s ON s.id = i.show_id")


def title_keys(r):
    """Chiavi con cui si riconosce un titolo gia' passato dal catalogo: la scheda TMDB
    (film, o serie + stagione + episodio) e, per i film, anche il nome del file."""
    keys = []
    if r["kind"] == "movie":
        if r["tmdb_id"]:
            keys.append(f"m:{r['tmdb_id']}")
        keys.append("f:" + os.path.basename(r["path"]).lower())
    elif r["kind"] == "episode" and r["season"] is not None and r["episode"] is not None:
        if r["show_tmdb"]:
            keys.append(f"e:{r['show_tmdb']}:{r['season']}:{r['episode']}")
        if r["show_key"]:
            keys.append(f"e:{r['show_key']}:{r['season']}:{r['episode']}")
    return keys


def remember_titles():
    """Segna come gia' visti tutti i titoli ora in catalogo (anche quelli che poi
    spariranno), cosi' se tornano non si annunciano di nuovo."""
    t = time.time()
    con = db(raw=True)
    try:
        rows = con.execute(_SEEN_SQL).fetchall()
        con.executemany("INSERT OR IGNORE INTO seen_titles(k, t) VALUES(?,?)",
                        [(k, t) for r in rows for k in title_keys(r)])
        con.commit()
    finally:
        con.close()


def already_seen(con, rows):
    """Gli id dei titoli che il catalogo aveva gia' avuto in passato."""
    keys = {r["id"]: title_keys(r) for r in rows}
    every = list({k for ks in keys.values() for k in ks})
    known = set()
    for part in chunks(every, 400):
        known.update(x["k"] for x in con.execute(
            f"SELECT k FROM seen_titles WHERE k IN ({','.join('?' * len(part))})", part))
    return {i for i, ks in keys.items() if any(k in known for k in ks)}


def announce_new(ids, lib_before, gone_names):
    """Fine della lettura delle raccolte: avvisa il padrone di ogni raccolta (e i suoi
    amici, se condivide) dei titoli nuovi. Niente avvisi per una raccolta appena
    creata (sarebbero tutti i suoi titoli), per i file solo spostati di cartella, ne'
    per i titoli che il catalogo aveva gia' avuto (riletti dopo un disco sostituito o
    una nuova scansione): solo cose davvero nuove."""
    con = db(raw=True)
    try:
        rows = []
        for part in chunks(ids, 400):
            rows += con.execute(
                "SELECT i.id, i.kind, i.path, i.title, i.year, i.season, i.episode, i.library_id, i.tmdb_id, "
                "i.show_id, s.title AS show, s.tmdb_id AS show_tmdb, s.folder AS show_key "
                "FROM items i LEFT JOIN shows s ON s.id = i.show_id "
                f"WHERE i.id IN ({','.join('?' * len(part))})", part).fetchall()
        old = already_seen(con, rows)
        rows = [r for r in rows if r["id"] not in old]
    finally:
        con.close()
    with config_lock:
        owners = {lib["id"]: lib.get("owner") for lib in config.get("libraries") or []}
    wait, t = [], time.time()
    for r in rows:
        if not lib_before.get(r["library_id"]) or os.path.basename(r["path"]).lower() in gone_names:
            continue
        uid = owners.get(r["library_id"])
        if uid is not None:
            wait.append((r["id"], uid, t))
    if not wait:
        return
    # Non si avvisa subito: i file di una stagione arrivano uno o due alla volta (download,
    # copia) e ogni lettura ne trova pochi. Si aspetta che smettano (flush_new_titles)
    con = db(raw=True)
    try:
        con.executemany("INSERT OR IGNORE INTO notice_wait(item_id, user_id, t) VALUES(?,?,?)", wait)
        con.commit()
    finally:
        con.close()


def flush_new_titles(force=False):
    """Gli avvisi dei titoli nuovi raccolti in notice_wait: partono quando da NOTICE_QUIET
    non arriva altro (o NOTICE_WAIT_MAX dopo il primo), un avviso per i film e uno per
    serie con tutti gli episodi arrivati intanto. I file tolti nel frattempo non contano."""
    con = db(raw=True)
    try:
        span = con.execute("SELECT MIN(t) a, MAX(t) b FROM notice_wait").fetchone()
        if not span or span["a"] is None:
            return
        now = time.time()
        if not force and now - span["b"] < NOTICE_QUIET and now - span["a"] < NOTICE_WAIT_MAX:
            return
        waiting = con.execute("SELECT item_id, user_id FROM notice_wait").fetchall()
        con.execute("DELETE FROM notice_wait WHERE item_id IN (SELECT item_id FROM notice_wait WHERE t <= ?)", (span["b"],))
        con.commit()
        uid_of = {w["item_id"]: w["user_id"] for w in waiting}
        rows = []
        for part in chunks(list(uid_of), 400):
            rows += con.execute(
                "SELECT i.id, i.kind, i.path, i.title, i.year, i.season, i.episode, i.library_id, i.tmdb_id, "
                "i.show_id, s.title AS show FROM items i LEFT JOIN shows s ON s.id = i.show_id "
                f"WHERE i.id IN ({','.join('?' * len(part))})", part).fetchall()
    finally:
        con.close()
    per_owner = {}
    for r in sorted(rows, key=lambda r: (r["season"] or 0, r["episode"] or 0)):
        per_owner.setdefault(uid_of[r["id"]], []).append(r)
    where = pc_name()
    for uid, items in per_owner.items():
        friends = bool(friends_shared(uid) and share_on())
        for title, text, route in new_titles_notices(items):
            body = {"kind": "titles", "title": title, "body": f"{text} · su {where}", "link": notice_link(route)}
            if friends:
                body.update(friends=True, friends_title=f"Novità su {where}", friends_body=f"{title}: {text}")
            queue_notice(uid, body)


def notice_update_available():
    """Versione nuova trovata: lo si dice al padrone del server, una volta per ogni
    versione. Manuale: la installa lui dalle impostazioni del server aperte in casa. Automatico:
    parte da sola, e a installazione finita arriva «BunkerPlex aggiornato»
    (notice_updated). La chiama anche il giro degli aggiornamenti prima di
    installare, cosi' l'avviso c'e' anche quando il server si riavvia subito."""
    snap = updater.snapshot()
    remote = snap.get("remote") or ""
    if not snap.get("available") or not remote or config.get("notified_update") == remote:
        return
    owner = server_owner()
    if owner is None:
        return
    with config_lock:
        config["notified_update"] = remote
        save_config()
    ver = updater.announced_version(remote)
    what = f"la versione {ver} del server" if ver else "una versione nuova del server"
    # Due sole notifiche del server: «disponibile» (qui) e «aggiornato» (notice_updated).
    # Il soggetto sempre in testa: sul telefono arrivano anche le notifiche delle app
    how = ("si installa da sola appena nessuno sta guardando, e ti avviso quando ha finito." if auto_update()
           else "installala dalle impostazioni del server, aperte sul PC del server o in casa.")
    queue_notice(owner, {"kind": "update", "title": "Server BunkerPlex: aggiornamento disponibile",
                         "body": f"Per «{pc_name()}» c'è {what}: {how}", "link": notice_link("#/settings/updates")})


def sync_notices(uid, token):
    con = db(raw=True)
    try:
        con.execute("DELETE FROM notice_out WHERE t < ?", (time.time() - NOTICE_MAX_AGE,))
        con.commit()
        rows = con.execute("SELECT id, body FROM notice_out WHERE user_id=? ORDER BY id LIMIT 20", (uid,)).fetchall()
    finally:
        con.close()
    for r in rows:
        try:
            accounts.call("POST", "/notices", json.loads(r["body"]), token)
        except accounts.CloudError as ex:
            if ex.status in (429, 401) or ex.status >= 500:
                break                # si riprova al prossimo giro
            # 404: servizio account di prima, senza notifiche; 400: avviso non valido
        con = db(raw=True)
        try:
            con.execute("DELETE FROM notice_out WHERE id=?", (r["id"],))
            con.commit()
        finally:
            con.close()
    try:
        res = accounts.call("GET", "/notices", token=token)
        notices_cloud[uid] = notices_entry(res)
    except accounts.CloudError as ex:
        if ex.status == 404:
            notices_cloud[uid] = {"at": time.time(), "notices": [], "supported": False}


def notices_entry(res):
    """Gli avvisi dell'account e le segnalazioni gia' viste, come li manda il servizio account."""
    seen = [k for k in res.get("seen") or [] if isinstance(k, str)]
    return {"at": time.time(), "notices": res.get("notices") or [], "seen": seen, "supported": True}


notices_refreshing = set()


def refresh_notices_soon(uid):
    """La campanella resta uguale su ogni dispositivo: se gli avvisi qui hanno piu' di 30 secondi,
    si rileggono dal servizio account (in sottofondo, la risposta non aspetta)."""
    info = notices_cloud.get(uid)
    if uid is None or uid in notices_refreshing or (info and (not info.get("supported")
                                                              or time.time() - info.get("at", 0) < 30)):
        return
    con = db(raw=True)
    try:
        r = con.execute("SELECT token FROM users WHERE id=?", (uid,)).fetchone()
    finally:
        con.close()
    if not r or not r["token"]:
        return
    notices_refreshing.add(uid)

    def run(token=r["token"]):
        try:
            notices_cloud[uid] = notices_entry(accounts.call("GET", "/notices", token=token))
        except Exception:
            if uid in notices_cloud:
                notices_cloud[uid]["at"] = time.time()
        finally:
            notices_refreshing.discard(uid)
    threading.Thread(target=run, daemon=True).start()


def recent_notices(uid):
    """Gli avvisi dell'account (per la campanella, letti e non letti), dall'ultima sincronizzazione."""
    info = notices_cloud.get(uid) or {}
    return [n for n in info.get("notices") or [] if isinstance(n, dict)][:30]


@app.post("/api/notices/read")
async def notices_read(request: Request):
    """Segna letti alcuni avvisi ({"ids": [...]}) o tutti ({"all": true}), e le segnalazioni
    della campanella aperte ({"seen": [chiavi]}): valgono per l'account, su ogni dispositivo."""
    uid, token = profile_token()
    body = await read_json(request)
    ids = [int(i) for i in body.get("ids") or [] if isinstance(i, int) and not isinstance(i, bool)][:100]
    every = body.get("all") is True
    seen = [k for k in body.get("seen") or [] if isinstance(k, str) and 0 < len(k) <= 200][:100]
    res = await cloud("POST", "/notices/read", {"ids": ids, "all": every, "seen": seen}, token)
    info = notices_cloud.get(uid) or {}
    for n in info.get("notices") or []:
        if every or n.get("id") in ids:
            n["read"] = True
    if info:
        info["seen"] = [k for k in res.get("seen") or [] if isinstance(k, str)] if isinstance(res, dict) and \
            isinstance(res.get("seen"), list) else list(dict.fromkeys((info.get("seen") or []) + seen))
    return res


@app.get("/api/notices")
async def notices_get():
    u = CURRENT.get()
    if u is None or u.get("friend") or not u["linked"]:
        return {"linked": False}
    uid, token = profile_token()
    prefs, devices = await asyncio.gather(cloud("GET", "/notices/prefs", None, token),
                                          cloud("GET", "/notices/devices", None, token))
    try:
        res = await cloud("GET", "/notices", None, token)
        notices_cloud[uid] = notices_entry(res)
    except HTTPException:
        pass
    owner_view = sees_updates(u)
    return {"linked": True, "prefs": prefs.get("prefs") or {}, "devices": devices.get("devices") or [],
            "notices": [n for n in (notices_cloud.get(uid) or {}).get("notices") or []
                        if owner_view or not isinstance(n, dict) or n.get("kind") != "update"],
            "updates": owner_view, "cloud": accounts.cloud_url()}


@app.put("/api/notices/prefs")
async def notices_prefs(request: Request):
    _, token = profile_token()
    body = await read_json(request)
    return await cloud("PUT", "/notices/prefs", {k: bool(v) for k, v in body.items()
                                                 if k in ("titles", "friends_titles", "watchlist", "releases",
                                                          "friends", "update")}, token)


@app.post("/api/notices/devices")
async def notices_device_add(request: Request):
    """Un telefono o tablet si iscrive: il servizio account gli da' il suo gettone."""
    _, token = profile_token()
    body = await read_json(request)
    kind = body.get("kind") if body.get("kind") in ("ios", "android", "web") else "web"
    label = re.sub(r"\s+", " ", str(body.get("label") or "")).strip()[:60]
    opener = str(body.get("open") or "")
    if not re.fullmatch(r"https?://[^\s\"'<>]{3,200}", opener):
        opener = ""
    return await cloud("POST", "/notices/devices", {"kind": kind, "label": label, "open": opener}, token)


@app.delete("/api/notices/devices/{dev_id}")
async def notices_device_remove(dev_id: int):
    _, token = profile_token()
    return await cloud("DELETE", f"/notices/devices/{dev_id}", None, token)


def sync_loop():
    """Ogni pochi minuti, e subito dopo una modifica, manda e riceve impostazioni e visti."""
    first = True
    while True:
        if not first:             # offline si riprova ogni minuto, per accorgersi presto che e' tornata la rete
            sync_wake.wait(60 if cloud_link["online"] is False else 180)
        first = False
        time.sleep(3)             # raccoglie le modifiche fatte una dopo l'altra
        sync_wake.clear()
        if not auth_on() or not cloud_ping():
            continue
        try:
            ensure_cred_owner()       # collegato con il codice: il proprietario ha la sua copia qui
        except Exception as ex:
            print("Proprietario del server:", repr(ex), flush=True)
        try:
            notice_update_available()
        except Exception as ex:
            print("Avviso dell'aggiornamento non preparato:", repr(ex), flush=True)
        try:
            flush_new_titles()
        except Exception as ex:
            print("Avvisi dei titoli nuovi non preparati:", repr(ex), flush=True)
        try:
            con = db(raw=True)
            try:
                users = [(r["id"], r["token"], False) for r in con.execute(
                    "SELECT id, token FROM users WHERE cloud_id IS NOT NULL AND token IS NOT NULL AND must_change=0")]
                cred = server_cred()
                if cred:
                    r = con.execute("SELECT id FROM users WHERE cloud_id=? AND token IS NULL "
                                    "AND COALESCE(guest, 0)=0", (cred["owner"],)).fetchone()
                    if r:
                        users.append((r["id"], cred["secret"], True))
            finally:
                con.close()
        except sqlite3.Error:
            continue
        guests = []
        try:
            con = db(raw=True)
            try:
                if cred:
                    # Gli ospiti passati di qui nell'ultimo mese: visti e ripresa nel loro account
                    guests = [(r["id"], r["cloud_id"]) for r in con.execute(
                        "SELECT id, cloud_id FROM users WHERE COALESCE(guest, 0)=1 AND cloud_id IS NOT NULL "
                        "AND COALESCE(last_login, 0) > ?", (time.time() - 30 * 86400,))]
            finally:
                con.close()
        except sqlite3.Error:
            guests = []
        for uid, cid in guests:
            try:
                sync_guest_state(uid, cid, cred["secret"])
            except accounts.CloudOffline:
                break
            except Exception as ex:
                print("Visti dell'ospite non sincronizzati:", repr(ex), flush=True)
        for uid, token, via_cred in users:
            u = {"id": uid}
            try:
                # Le modifiche fatte senza Internet partono ora e si uniscono a quelle
                # degli altri PC voce per voce (vince la piu' recente): niente da scegliere
                sync_user(uid, token, via_cred)
            except accounts.CloudOffline:
                mark_cloud(False)
                break             # niente Internet: si riprova al prossimo giro
            except accounts.CloudError as ex:
                if ex.status == 401 and not via_cred:
                    drop_cloud_token(u["id"])
                elif ex.status == 403 and "disattivato" in str(ex.detail):
                    set_disabled(uid=u["id"])
                elif ex.status != 403:
                    print("Sincronizzazione account:", ex.detail, flush=True)
            except Exception as ex:
                print("Sincronizzazione account:", repr(ex), flush=True)


def refresh_role(uid, token):
    """Ruolo (base / amministratore) e password provvisoria come li vede adesso il
    servizio: un cambio fatto da Amministrazione arriva qui senza dover rientrare."""
    me = (accounts.call("GET", "/me", token=token) or {}).get("user") or {}
    if "admin" not in me:
        return
    con = db(raw=True)
    try:
        done = con.execute("UPDATE users SET admin=?, must_change=?, disabled=0 WHERE id=? "
                           "AND (admin<>? OR must_change<>? OR COALESCE(disabled, 0)<>0)",
                           (int(bool(me["admin"])), int(bool(me.get("must_change"))), uid,
                            int(bool(me["admin"])), int(bool(me.get("must_change"))))).rowcount
        con.commit()
    finally:
        con.close()
    if done:
        user_cache.clear()


def set_disabled(cloud_id=None, uid=None, off=True):
    """Account disattivato (o riattivato) da Amministrazione: su questo PC non si entra
    piu', e chi ci sta dentro torna a «Chi guarda?»."""
    con = db(raw=True)
    try:
        where, arg = ("cloud_id=?", cloud_id) if cloud_id is not None else ("id=?", uid)
        con.execute(f"UPDATE users SET disabled=? WHERE {where}", (int(off), arg))
        if off:
            con.execute(f"DELETE FROM user_sessions WHERE user_id IN (SELECT id FROM users WHERE {where})", (arg,))
        con.commit()
    finally:
        con.close()
    user_cache.clear()


def sync_guest_state(uid, cloud_id, secret):
    """Un amico guarda da ospite: i suoi visti e la ripresa sui titoli di qui vanno nel suo
    account (e lo seguono su ogni server e dispositivo), quelli dell'account valgono qui."""
    push_state(uid, secret, guest=cloud_id)
    pull_state(uid, secret, guest=cloud_id)
    apply_cloud_state(uid)


def sync_user(uid, token, via_cred=False):
    """via_cred: il proprietario non ha dato la password su questo PC (e' entrato dalla
    PWA o dalla TV): si sincronizza con la credenziale del server impostazioni, visti,
    profili e avvisi (nuovi titoli, aggiornamenti); gli amici aspettano che entri con la password."""
    refresh_role(uid, token)
    push_settings(uid, token)
    pull_settings(uid, token)
    sync_libraries(uid)               # raccolte dell'account qui, e quelle nuove di qui nell'account
    push_settings(uid, token)
    push_state(uid, token)
    pull_state(uid, token)
    apply_cloud_state(uid)
    try:
        profs = sync_profiles(uid, token, via_cred)
    except accounts.CloudError as ex:
        if ex.status != 404:          # servizio di prima: niente profili nell'account
            raise
        profs = []
    for lid, cpid in profs:           # visti, ripresa e lista di ogni profilo
        push_state(-lid, token, cpid)
        pull_state(-lid, token, cpid)
        apply_cloud_state(-lid)
    if via_cred:
        publish_presence(uid, token)
    else:
        sync_friends(uid, token)      # amici dell'account (un servizio di prima risponde 404: niente)
    sync_notices(uid, token)          # avvisi per telefoni e tablet: partono quelli in coda, arrivano gli ultimi
    con = db(raw=True)
    try:
        con.execute("UPDATE users SET last_sync=? WHERE id=?", (time.time(), uid))
        con.commit()
    finally:
        con.close()
    mark_cloud(True)


def push_settings(uid, token):
    con = db(raw=True)
    try:
        rows = con.execute("SELECT k, v, t FROM user_settings WHERE user_id=? AND dirty=1", (uid,)).fetchall()
        for part in chunks(rows):
            accounts.call("PUT", "/settings", {"data": {r["k"]: {"v": json.loads(r["v"]) if r["v"] else None,
                                                                 "t": r["t"]} for r in part}}, token)
            con.executemany("UPDATE user_settings SET dirty=0 WHERE user_id=? AND k=? AND t=?",
                            [(uid, r["k"], r["t"]) for r in part])
            con.commit()
    finally:
        con.close()


def pull_settings(uid, token):
    data = accounts.call("GET", "/settings", token=token).get("data") or {}
    con = db(raw=True)
    try:
        con.executemany("INSERT INTO user_settings(user_id, k, v, t, dirty) VALUES(?,?,?,?,0) "
                        "ON CONFLICT(user_id, k) DO UPDATE SET v=excluded.v, t=excluded.t, dirty=0 "
                        "WHERE excluded.t > user_settings.t",
                        [(uid, k, json.dumps(e.get("v")), float(e.get("t") or 0)) for k, e in data.items()])
        con.commit()
    finally:
        con.close()
    with settings_lock:
        settings_cache.clear()


STATE_KEY = re.compile(r"^(m|s)(\d+)$|^e(\d+):(\d+):(\d+)$")


def parse_state_key(k):
    m = STATE_KEY.match(k or "")
    if not m:
        return None
    if m.group(1):
        return m.group(1), int(m.group(2)), None, None
    return "e", int(m.group(3)), int(m.group(4)), int(m.group(5))


def remember_cloud(con, uid, rows):
    """Quello che si e' mandato (o ricevuto) resta come copia del servizio."""
    out = []
    for r in rows:
        parsed = parse_state_key(r["k"])
        if parsed:
            out.append((uid, r["k"], *parsed, r.get("pos", 0), 1 if r.get("w") else 0,
                        r.get("fav", 0), r.get("lp", 0), r["t"]))
    con.executemany("INSERT INTO cloud_state(user_id, k, kind, a, b, c, pos, w, fav, lp, t) "
                    "VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(user_id, k) DO UPDATE SET pos=excluded.pos, "
                    "w=excluded.w, fav=excluded.fav, lp=excluded.lp, t=excluded.t WHERE excluded.t > cloud_state.t",
                    out)


def state_path(profile, guest=None):
    """guest: id nel servizio di un ospite (amico del proprietario). I suoi visti passano
    dalla credenziale del server e vanno nel suo account (/server/state)."""
    base = f"/server/state?user={int(guest)}" if guest else "/state"
    if profile:
        base += ("&" if "?" in base else "?") + f"profile={int(profile)}"
    return base


def push_state(uid, token, profile=None, guest=None):
    """Visti e lista cambiati su questo PC, per titolo TMDB (i titoli senza scheda restano qui).
    uid: di chi sono in user_items (-id locale per un profilo), profile: id nel servizio."""
    con = db(raw=True)
    try:
        con.execute("UPDATE user_items SET dirty=0 WHERE user_id=? AND dirty=1 "
                    "AND item_id NOT IN (SELECT id FROM items)", (uid,))
        rows, done_items, done_shows = [], [], []
        for r in con.execute(
                "SELECT u.item_id, u.position, u.watched, u.last_played, u.fav, u.t, i.kind, i.tmdb_id, "
                "i.season, i.episode, s.tmdb_id AS show_tmdb FROM user_items u JOIN items i ON i.id=u.item_id "
                "LEFT JOIN shows s ON s.id=i.show_id WHERE u.user_id=? AND u.dirty=1", (uid,)).fetchall():
            key = None
            if r["kind"] == "movie" and r["tmdb_id"]:
                key = f"m{r['tmdb_id']}"
            elif r["kind"] == "episode" and r["show_tmdb"] and r["season"] is not None and r["episode"] is not None:
                key = f"e{r['show_tmdb']}:{r['season']}:{r['episode']}"
            done_items.append((uid, r["item_id"], r["t"]))
            if key:
                rows.append({"k": key, "pos": r["position"] or 0, "w": 1 if r["watched"] else 0,
                             "fav": r["fav"] or 0 if r["kind"] == "movie" else 0,
                             "lp": r["last_played"] or 0, "t": r["t"] or time.time()})
        for r in con.execute("SELECT u.show_id, u.fav, u.t, s.tmdb_id FROM user_shows u JOIN shows s "
                             "ON s.id=u.show_id WHERE u.user_id=? AND u.dirty=1", (uid,)).fetchall():
            done_shows.append((uid, r["show_id"], r["t"]))
            if r["tmdb_id"]:
                rows.append({"k": f"s{r['tmdb_id']}", "pos": 0, "w": 0, "fav": r["fav"] or 0, "lp": 0,
                             "t": r["t"] or time.time()})
        for part in chunks(rows):
            accounts.call("POST", state_path(profile, guest), {"rows": part}, token)
            remember_cloud(con, uid, part)
            con.commit()
        con.executemany("UPDATE user_items SET dirty=0 WHERE user_id=? AND item_id=? AND t=?", done_items)
        con.executemany("UPDATE user_shows SET dirty=0 WHERE user_id=? AND show_id=? AND t=?", done_shows)
        con.commit()
    finally:
        con.close()


def pull_state(uid, token, profile=None, guest=None):
    # Il contatore: dell'account (users) o del profilo (profiles, uid = -id locale)
    table, rid = ("profiles", -uid) if uid < 0 else ("users", uid)
    con = db(raw=True)
    try:
        last = con.execute(f"SELECT state_rev FROM {table} WHERE id=?", (rid,)).fetchone()["state_rev"] or 0
        # Un po' di margine: due PC possono scrivere nello stesso istante
        since, top = max(0, last - 5000), last
        while True:
            path = state_path(profile, guest)
            res = accounts.call("GET", path + ("&" if "?" in path else "?") + f"since={since}", token=token)
            rows = res.get("rows") or []
            remember_cloud(con, uid, rows)
            con.commit()
            if rows:
                top = max(top, max(int(r["rev"]) for r in rows))
            if not res.get("more") or not rows:
                break
            since = max(int(r["rev"]) for r in rows)
        con.execute(f"UPDATE {table} SET state_rev=? WHERE id=?", (top, rid))
        con.commit()
    finally:
        con.close()


def apply_cloud_state(uid):
    """I visti arrivati dagli altri PC valgono per i titoli che ci sono anche qui
    (stesso film o stesso episodio secondo TMDB). Vince la modifica piu' recente."""
    con = db(raw=True)
    try:
        con.execute(
            "INSERT INTO user_items(user_id, item_id, position, watched, last_played, fav, t, dirty) "
            "SELECT ?, i.id, c.pos, c.w, c.lp, c.fav, c.t, 0 FROM cloud_state c JOIN items i "
            "ON i.tmdb_id=c.a AND i.kind='movie' WHERE c.user_id=? AND c.kind='m' "
            "ON CONFLICT(user_id, item_id) DO UPDATE SET position=excluded.position, watched=excluded.watched, "
            "last_played=excluded.last_played, fav=excluded.fav, t=excluded.t, dirty=0 "
            "WHERE excluded.t > user_items.t", (uid, uid))
        con.execute(
            "INSERT INTO user_items(user_id, item_id, position, watched, last_played, fav, t, dirty) "
            "SELECT ?, i.id, c.pos, c.w, c.lp, 0, c.t, 0 FROM cloud_state c JOIN shows s ON s.tmdb_id=c.a "
            "JOIN items i ON i.show_id=s.id AND i.season=c.b AND i.episode=c.c "
            "WHERE c.user_id=? AND c.kind='e' "
            "ON CONFLICT(user_id, item_id) DO UPDATE SET position=excluded.position, watched=excluded.watched, "
            "last_played=excluded.last_played, t=excluded.t, dirty=0 WHERE excluded.t > user_items.t",
            (uid, uid))
        con.execute(
            "INSERT INTO user_shows(user_id, show_id, fav, t, dirty) "
            "SELECT ?, s.id, c.fav, c.t, 0 FROM cloud_state c JOIN shows s ON s.tmdb_id=c.a "
            "WHERE c.user_id=? AND c.kind='s' "
            "ON CONFLICT(user_id, show_id) DO UPDATE SET fav=excluded.fav, t=excluded.t, dirty=0 "
            "WHERE excluded.t > user_shows.t", (uid, uid))
        con.commit()
    finally:
        con.close()


# ---- Questo PC ---------------------------------------------------------------

def pc_id():
    """Un nome breve e fisso per questa installazione (lo usano gli amici per riconoscerla)."""
    with config_lock:
        if not config.get("pc_id"):
            config["pc_id"] = secrets.token_hex(4)
            save_config()
        return config["pc_id"]


def pc_name():
    """Come si chiama questo PC per gli amici (si cambia da Impostazioni → Amici)."""
    if config.get("pc_name"):
        return config["pc_name"]
    return SERVER_NAME if SERVER_NAME != "BunkerPlex" else "PC " + pc_id()[:4].upper()



# ---- Aggiornamenti da GitHub ----------------------------------------------
# Il lavoro lo fa updater.py: controllo appena esce una release (avviso dal servizio
# account nella presenza; senza avvisi ogni 12 ore), installazione automatica
# quando nessuno sta guardando (si puo' spegnere) oppure a richiesta, da PC o TV.

def auto_update():
    return config.get("auto_update", True) is not False


# Dopo un aggiornamento: la notifica «BunkerPlex aggiornato», con le novita',
# resta nella campanella per una settimana (ogni dispositivo la vede una volta).
NOTICE_DAYS = 7


def note_update():
    """All'avvio: se il programma non e' piu' quello dell'ultima volta, e' stato
    aggiornato. Le novita' sono i messaggi dei commit nel mezzo (da GitHub)."""
    now = updater.current_commit()
    if not now:
        return
    with config_lock:
        before = config.get("seen_commit")
        if before == now:
            return
        config["seen_commit"] = now
        if before:
            config["update_notice"] = {"from": before, "to": now, "at": time.time(), "changes": None}
        save_config()
    if not before:
        return                     # prima installazione: niente da annunciare
    print("BunkerPlex aggiornato:", before[:7], "->", now[:7], flush=True)
    try:
        notice_updated()
    except Exception as ex:
        print("Avviso dell'aggiornamento fatto non preparato:", repr(ex), flush=True)
    for wait in (0, 60, 600):      # la rete puo' non essere ancora pronta
        time.sleep(wait)
        try:
            found = updater.changes(before, now)
        except Exception as ex:
            print("Novita' dell'aggiornamento non lette:", repr(ex), flush=True)
            continue
        with config_lock:
            n = config.get("update_notice") or {}
            if n.get("to") == now:
                n["changes"] = found
                save_config()
        return


def notice_updated():
    """Notifica sul telefono del padrone: il server si e' aggiornato (anche da solo,
    di notte). Parte alla prossima sincronizzazione con il servizio account."""
    owner = server_owner()
    if owner is None:
        return
    ver = ""
    for _ in range(10):            # il nome della versione puo' arrivare da GitHub tra poco
        ver = updater.release()
        if ver:
            break
        time.sleep(3)
    what = f"alla versione {ver} del server" if ver else "all'ultima versione del server"
    queue_notice(owner, {"kind": "update", "title": "Server BunkerPlex aggiornato",
                         "body": f"«{pc_name()}» è passato {what}.", "link": notice_link("#/news")})


def update_notice():
    n = config.get("update_notice")
    if not n or time.time() - float(n.get("at") or 0) > NOTICE_DAYS * DAY:
        return None
    return {"to": str(n.get("to") or "")[:7], "at": n.get("at"), "changes": n.get("changes") or []}


# ---- Chi aggiorna il server ----------------------------------------------------
# Solo il padrone del server: il primo account entrato su questo PC (quello che ha
# preso il posto di «Casa»). Gli altri account di casa vedono lo stato ma non
# lanciano l'installazione; gli amici non arrivano mai qui. Senza account
# (solo «Casa») decide chi e' davanti al server, come prima.
# E solo dalle impostazioni del server aperte in casa (sul PC del server o nella
# stessa rete, vedi home_client): mai dalle app, da fuori casa, dal servizio
# account o dalla porta 32501 degli amici e degli altri tuoi PC. Per il resto il
# server si aggiorna da solo (aggiornamento automatico).

def server_owner():
    """L'id del padrone di questo server, o None se non c'e' ancora nessun account."""
    con = db(raw=True)
    try:
        r = con.execute(owner_sql()).fetchone()
    finally:
        con.close()
    return r["id"] if r else None


def can_update(uid):
    owner = server_owner()
    return owner is None or uid == owner


def sees_updates(u=None):
    """Gli avvisi «aggiornamento del server» (campanella, banner, Novita') li vede
    solo il padrone del server: non gli amici, non gli ospiti, non i profili bimbi,
    non gli altri account di casa. Gli avvisi dell'app del dispositivo restano a tutti."""
    u = CURRENT.get() if u is None else u
    if u is None:
        return server_owner() is None
    if u.get("friend") or u.get("guest") or u.get("kids"):
        return False
    return can_update(u.get("id"))


def update_json(uid=None, request=None):
    out = updater.snapshot()
    out["auto"] = auto_update()
    out["changelog"] = updater.changelog()
    if uid is None:
        u = CURRENT.get()
        uid = u["id"] if u is not None and not u.get("friend") else -1
    out["can_update"] = can_update(uid)
    # Aggiorna solo il proprietario (Francesco 09/12: niente piu' eccezione per gli amici)
    out["can_install"] = out["can_update"]
    # Da qui si puo' aggiornare? Solo dalla rete di casa (o dal PC del server)
    out["local"] = bool(request is not None and home_client(request))
    return out


def update_owner_only(request):
    """Solo il proprietario, e solo dalla rete di casa (Francesco 09/12: anche
    l'aggiornamento manuale, niente piu' eccezione per gli amici)."""
    u = CURRENT.get()
    if u is None or u.get("friend") or u.get("guest") or u.get("kids") or not can_update(u["id"]):
        raise HTTPException(403, "Solo il proprietario di questo server può aggiornarlo")
    if not home_client(request):
        raise HTTPException(403, "Il server si aggiorna dalle sue impostazioni aperte in casa, "
                                 "sul PC del server o nella stessa rete")


@app.get("/api/update")
def update_status(request: Request):
    return update_json(request=request)


@app.post("/api/update/check")
def update_check(request: Request):
    updater.check()
    return update_json(request=request)


@app.post("/api/update/install")
def update_install(request: Request):
    update_owner_only(request)
    if not updater.start_install():
        raise HTTPException(409, "C'è già un aggiornamento in corso")
    return update_json(request=request)


@app.post("/api/update/auto")
async def update_auto(request: Request):
    update_owner_only(request)
    body = await read_json(request)
    auto = bool(body.get("auto"))
    with config_lock:
        config["auto_update"] = auto
        config.pop("notified_update", None)      # tornando al manuale si riavvisa
        save_config()
    if auto:
        updater.wake()          # se c'e' gia' una versione nuova si installa adesso
    return update_json(request=request)


# ---- Backup del server -----------------------------------------------------------
# Ogni giorno una copia di visti, raccolte, profili e impostazioni (mai i video) in
# data/backup e, cifrata, nell'account del proprietario. Vedi backup.py.
backup_lock = threading.Lock()
backup_now = {"running": False}


def backup_info():
    with config_lock:
        return dict(config.get("backup") or {})


def backup_note(**kw):
    with config_lock:
        b = dict(config.get("backup") or {})
        b.update(kw)
        config["backup"] = b
        save_config()


def backup_key():
    with config_lock:
        key = config.get("backup_key")
        if not (isinstance(key, str) and re.fullmatch(r"[0-9a-f]{64}", key)):
            key = config["backup_key"] = backup.new_key()
            save_config()
        return key


def backup_upload(path):
    """La copia nell'account del proprietario: "" se e' andata, altrimenti il perche'."""
    cred = server_cred()
    if not cred:
        return "il server non è ancora collegato a un account"
    blob = path.read_bytes()
    if len(blob) > backup.CLOUD_MAX:
        return "il backup è troppo grande per l'account: resta solo sul PC"
    key = backup_key()
    data = base64.b64encode(backup.encrypt(key, blob)).decode("ascii")
    try:
        accounts.call("POST", "/server/backup", {"name": path.name, "size": len(blob), "key": key,
                                                 "server_name": pc_name(),
                                                 "data": data}, cred["secret"], timeout=180)
        return ""
    except accounts.CloudError as ex:
        return ex.detail
    except accounts.CloudOffline:
        return "manca Internet: riprovo più tardi"


def backup_run(label=""):
    if not backup_lock.acquire(blocking=False):
        return False
    backup_now["running"] = True
    try:
        try:
            path = backup.make(DATA, label)
            backup.prune(DATA)
            backup_note(last=time.time(), last_size=path.stat().st_size, error="")
        except Exception as ex:
            backup_note(error="Backup non riuscito: " + str(ex)[:200], error_at=time.time())
            return False
        err = backup_upload(path)
        if err:
            backup_note(cloud_error=err, cloud_tried=time.time())
        else:
            backup_note(cloud_last=time.time(), cloud_error="", cloud_tried=time.time())
        return True
    finally:
        backup_now["running"] = False
        backup_lock.release()


def backup_loop():
    time.sleep(600)            # dopo l'avvio, a server tranquillo
    while True:
        b = backup_info()
        now = time.time()
        if now - float(b.get("last") or 0) >= backup.EVERY:
            backup_run()
        elif b.get("cloud_error") and server_cred() and now - float(b.get("cloud_tried") or 0) >= 3 * 3600:
            # La copia nell'account non era andata (es. senza Internet): si riprova con l'ultima
            rows = backup.listing(DATA)
            if rows:
                err = backup_upload(backup.folder(DATA) / rows[0]["name"])
                backup_note(cloud_error=err, cloud_tried=now, **({} if err else {"cloud_last": now}))
        time.sleep(3600)


def backup_owner_only(request, home=True):
    """Backup e ripristino: solo il proprietario, e il ripristino solo da casa."""
    u = CURRENT.get()
    if u is None or u.get("friend") or u.get("guest") or u.get("kids") or not can_update(u["id"]):
        raise HTTPException(403, "Solo il proprietario di questo server può gestire i backup")
    if home and not home_client(request):
        raise HTTPException(403, "Il backup si ripristina dalle impostazioni aperte in casa, "
                                 "sul PC del server o nella stessa rete")


def backup_cloud_list():
    cred = server_cred()
    if not cred:
        return None, "Collega il server al tuo account per avere la copia anche nell'account"
    try:
        r = accounts.call("GET", "/server/backups", None, cred["secret"], timeout=15)
        return r.get("backups") or [], ""
    except accounts.CloudError as ex:
        return None, ex.detail
    except accounts.CloudOffline:
        return None, "Manca Internet: le copie nell'account ora non si vedono"


def backup_json(request, cloud=True):
    b = backup_info()
    out = {"last": b.get("last") or 0, "last_size": b.get("last_size") or 0, "error": b.get("error") or "",
           "cloud_last": b.get("cloud_last") or 0, "cloud_error": b.get("cloud_error") or "",
           "restored": b.get("restored") or 0, "running": backup_now["running"],
           "local": backup.listing(DATA), "home": home_client(request), "every_hours": backup.EVERY // 3600}
    if cloud:
        out["cloud"], out["cloud_list_error"] = backup_cloud_list()
    return out


@app.get("/api/backup")
async def backup_status(request: Request):
    backup_owner_only(request, home=False)
    return await asyncio.to_thread(backup_json, request)


@app.post("/api/backup/now")
async def backup_make_now(request: Request):
    backup_owner_only(request, home=False)
    if not await asyncio.to_thread(backup_run):
        b = backup_info()
        if b.get("error"):
            raise HTTPException(500, b["error"])
        raise HTTPException(409, "C'è già un backup in corso")
    return await asyncio.to_thread(backup_json, request)


def backup_restart():
    time.sleep(2.5)
    os._exit(0)          # Docker riaccende il server, che applica il ripristino (backup.apply_pending)


@app.post("/api/backup/restore")
async def backup_restore(request: Request):
    backup_owner_only(request)
    body = await read_json(request)
    name, cid = body.get("local"), body.get("cloud")
    if isinstance(name, str) and name:
        rows = {r["name"] for r in backup.listing(DATA)}
        if name not in rows:
            raise HTTPException(404, "Backup non trovato")
        blob = (backup.folder(DATA) / name).read_bytes()
    elif isinstance(cid, int) and cid > 0:
        cred = server_cred()
        if not cred:
            raise HTTPException(400, "Il server non è collegato a un account")
        try:
            r = await asyncio.to_thread(accounts.call, "GET", f"/server/backup?id={cid}", None, cred["secret"], 180)
            blob = backup.decrypt(r["key"], base64.b64decode(r["data"]))
        except accounts.CloudError as ex:
            raise HTTPException(ex.status if 400 <= ex.status < 500 else 502, ex.detail)
        except accounts.CloudOffline as ex:
            raise HTTPException(503, str(ex))
        except Exception:
            raise HTTPException(400, "Non riesco ad aprire questo backup")
    else:
        raise HTTPException(400, "Scegli il backup da ripristinare")
    try:
        await asyncio.to_thread(backup.prepare, DATA, blob)
    except ValueError as ex:
        raise HTTPException(400, "Backup non valido: " + str(ex))
    threading.Thread(target=backup_restart, daemon=True).start()
    return {"ok": True}


@app.post("/api/update/token")
async def update_token(request: Request):
    """Salva il token di sola lettura per il repository privato (dopo averlo provato)."""
    update_owner_only(request)
    body = await read_json(request)
    if not await asyncio.to_thread(updater.set_token, str(body.get("token") or "")):
        raise HTTPException(400, "Con questo token GitHub non dà accesso al repository degli aggiornamenti")
    await asyncio.to_thread(updater.check)
    return update_json(request=request)


_apk_seen = {}


def _axml_string(data, pool, index):
    """La stringa numero 'index' della tabella delle stringhe di un XML binario Android."""
    count, _, flags, strings_start = struct.unpack_from("<4I", data, pool + 8)
    if index < 0 or index >= count:
        return ""
    header_size = struct.unpack_from("<H", data, pool + 2)[0]
    pos = pool + strings_start + struct.unpack_from("<I", data, pool + header_size + 4 * index)[0]
    if flags & 0x100:   # UTF-8: lunghezza in caratteri, poi in byte
        for _ in range(2):
            n = data[pos]
            pos += 1
            if n & 0x80:
                n = ((n & 0x7F) << 8) | data[pos]
                pos += 1
        return data[pos:pos + n].decode("utf-8", "replace")
    n = struct.unpack_from("<H", data, pos)[0]
    pos += 2
    if n & 0x8000:
        n = ((n & 0x7FFF) << 16) | struct.unpack_from("<H", data, pos)[0]
        pos += 2
    return data[pos:pos + 2 * n].decode("utf-16-le", "replace")


def read_apk_version(path):
    """(numero di versione, nome della versione) scritti dentro un APK."""
    with zipfile.ZipFile(path) as z:
        data = z.read("AndroidManifest.xml")
    pool, res_map, pos = None, [], 8
    while pos + 8 <= len(data):
        kind, header_size, size = struct.unpack_from("<HHI", data, pos)
        if size < 8:
            break
        if kind == 0x0001:        # tabella delle stringhe
            pool = pos
        elif kind == 0x0180:      # a quale attributo Android corrisponde ogni nome
            res_map = struct.unpack_from(f"<{(size - header_size) // 4}I", data, pos + header_size)
        elif kind == 0x0102:      # il primo elemento e' <manifest>
            attr_start, attr_size, attr_count = struct.unpack_from("<3H", data, pos + header_size + 8)
            code, name = 0, ""
            for n in range(attr_count):
                at = pos + header_size + attr_start + n * attr_size
                name_idx = struct.unpack_from("<I", data, at + 4)[0]
                value_type, value = struct.unpack_from("<BI", data, at + 15)
                res_id = res_map[name_idx] if name_idx < len(res_map) else 0
                if res_id == 0x0101021B:      # android:versionCode
                    code = value
                elif res_id == 0x0101021C:    # android:versionName
                    name = _axml_string(data, pool, value) if value_type == 3 and pool is not None else str(value)
            return code, name
        pos += size
    return 0, ""


def apk_version(path=None):
    """Versione dell'APK che sta sul PC: l'app sulla TV la confronta con la
    propria per sapere se c'e' un aggiornamento. Riletta solo se il file cambia."""
    path = path or APK_PATH
    try:
        st = path.stat()
    except OSError:
        return 0, ""
    stamp = (st.st_mtime_ns, st.st_size)
    seen = _apk_seen.setdefault(str(path), {"stamp": None, "version": None})
    if seen["stamp"] != stamp:
        try:
            version = read_apk_version(path)
        except Exception as ex:   # file copiato a meta', APK rovinato...
            print("Versione APK non leggibile:", repr(ex), flush=True)
            return 0, ""
        seen.update(stamp=stamp, version=version)
    return seen["version"]


def other_addresses():
    """Gli altri indirizzi da cui l'app raggiunge questo PC fuori casa: quello del
    Tailscale installato sul computer (la tua rete Tailscale, solo i tuoi dispositivi)."""
    ts = tailscale_ip()
    return [f"http://{ts}:32500"] if ts else []


@app.get("/api/info")
def info():
    apk_code, apk_name = apk_version()
    if CURRENT.get() is None:
        # Prima dell'accesso: quanto basta all'app per riconoscere il server (setup.html)
        return {"app": "bunkerplex", "name": SERVER_NAME, "version": VERSION, "api": API_LEVEL, "login": True,
                "release": updater.release(), "commit": updater.current_commit()[:7],
                "apk": APK_PATH.is_file(), "apk_version": apk_code, "apk_version_name": apk_name,
                "addresses": other_addresses(), "cloud": accounts.cloud_url(), "sid": pc_id()}
    me = CURRENT.get()
    if me.get("linked") and not me.get("friend"):
        refresh_notices_soon(me.get("id"))     # letti/non letti come sugli altri dispositivi
    con = db()
    owner_view = sees_updates()
    try:
        key = tmdb_key()
        return {
            "app": "bunkerplex", "name": SERVER_NAME, "version": VERSION, "api": API_LEVEL,
            # Numero di versione del programma (es. 2026.11.23.2) e commit installato
            "release": updater.release(), "commit": updater.current_commit()[:7],
            "addresses": other_addresses(), "cloud": accounts.cloud_url(), "sid": pc_id(),
            # Questo PC non entra nella rete di BunkerPlex: l'account ha gia' 4 dispositivi
            "devices_full": tailnet["limit"] is not None,
            "movies": con.execute("SELECT COUNT(*) FROM items WHERE kind='movie'").fetchone()[0],
            "shows": con.execute("SELECT COUNT(*) FROM shows").fetchone()[0],
            "episodes": con.execute("SELECT COUNT(*) FROM items WHERE kind='episode'").fetchone()[0],
            "unmatched": con.execute(
                "SELECT COUNT(*) FROM items WHERE kind='movie' AND tmdb_id IS NULL").fetchone()[0],
            "scanning": state["scanning"], "message": state["message"],
            "last_scan": state["last_scan"],
            "tmdb": bool(key), "tmdb_hint": ("…" + key[-4:]) if key and not tmdb_shared_only() else "",
            "tmdb_shared": tmdb_shared_only(),
            "subs_online": subs_available(), "subs_own": bool(os_own_conf()["key"]),
            "subs_shared": bool(subdl_key() or config.get("os_shared")),
            "subs_user": os_conf()["user"],
            "libraries": len(get_libraries()), "apk": APK_PATH.is_file(),
            "apk_version": apk_code, "apk_version_name": apk_name,
            # Aggiornamento del server: solo per il padrone (vedi sees_updates)
            "update": updater.available() if owner_view else False,
            "update_auto": auto_update() if owner_view else False,
            # Richieste di amicizia arrivate all'account di chi guarda
            "friend_requests": sum(1 for f in (friends_cloud.get((CURRENT.get() or {}).get("id")) or {})
                                   .get("friends", []) if f.get("status") == "received"),
            "updated": update_notice() if owner_view else None,      # appena aggiornato: le novita'
            # Doppioni da sistemare (solo per chi gestisce il server)
            "duplicates": duplicates_count() if (CURRENT.get() or {}).get("id") is not None
                and not (CURRENT.get() or {}).get("friend")
                and can_manage(CURRENT.get()["id"], CURRENT.get().get("admin")) else 0,
            # Gli ultimi avvisi dell'account (nuovi titoli, amici...), anche per la campanella
            "notices": [] if (CURRENT.get() or {}).get("friend") else [
                n for n in recent_notices((CURRENT.get() or {}).get("id"))
                if owner_view or n.get("kind") != "update"],
            # Le segnalazioni della campanella gia' aperte, da qualunque dispositivo dell'account
            "notices_seen": [] if (CURRENT.get() or {}).get("friend") else
                (notices_cloud.get((CURRENT.get() or {}).get("id")) or {}).get("seen") or [],
            # Richieste di condivisione degli amici ancora da approvare
            "share_requests": con.execute(
                "SELECT COUNT(*) FROM accounts WHERE approved=0").fetchone()[0] if share_on() else 0,
            # Come procede l'aggiornamento delle schede (Impostazioni → Catalogo)
            "catalog": catalog_status(con),
        }
    finally:
        con.close()


# ---- Raccolte ------------------------------------------------------------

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


def _add_folders(lib, raw_paths):
    """Aggiunge cartelle a una raccolta; restituisce quelle davvero aggiunte."""
    added = []
    if isinstance(raw_paths, str):
        raw_paths = [raw_paths]
    for raw in raw_paths:
        path = folder_from_input(raw)
        for other in config["libraries"]:
            if path in other["folders"]:
                if other is lib:
                    break
                u = CURRENT.get()
                if u is not None and other.get("owner") != u["id"]:
                    raise HTTPException(409, f"{display_path(path)} è già in una raccolta di un altro account "
                                             "di questo PC: chiedigli di condividerla")
                raise HTTPException(409, f"{display_path(path)} è già nella raccolta «{other['name']}»")
        else:
            lib["folders"].append(path)
            added.append(display_path(path))
    return added


# ---- Prime raccolte: le cartelle con video trovate sui dischi -------------------------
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
    return {"folders": out[:12], "partial": time.time() - started >= budget or seen >= max_dirs}


@app.get("/api/setup/suggest")
async def setup_suggest():
    u = CURRENT.get()
    if u is None or u.get("kids") or u.get("guest") or u.get("friend"):
        raise HTTPException(403, "Le raccolte le sceglie chi gestisce il server")
    return await asyncio.to_thread(suggest_folders)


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
    elsewhere = self_synced()
    states = {}

    def state(p):   # una volta sola per cartella: ogni controllo tocca il disco
        if p not in states:
            states[p] = folder_state(p)
        return states[p]

    for lib in get_libraries():
        paths = files.get(lib["id"], [])
        out.append({
            "id": lib["id"], "name": lib["name"], "sync": lib.get("sync_id") or "",
            # tutta su un altro tuo PC, che la fa vedere da lì: nel menu c'è già sotto quel PC
            "remote": bool(lib.get("sync_id")) and lib["sync_id"] in elsewhere
                      and not any(state(p).get("online") for p in lib["folders"]),
            "mine": lib.get("mine", True), "shared": bool(lib.get("shared")), "kids": bool(lib.get("kids")),
            "movies": movies.get(lib["id"], 0), "shows": shows.get(lib["id"], 0),
            "folders": [dict(state(p), count=sum(1 for x in paths if x.startswith(p + "/")))
                        for p in lib["folders"]],
            # cartelle della raccolta che stanno su un altro PC dell'account
            "missing": [m.get("display") or m.get("path") for m in lib.get("missing") or []],
        })
    return out


def slim(d):
    """Per le griglie e la ricerca: senza trama e frase di lancio, che si leggono solo
    nella scheda. L'elenco di una raccolta pesa quasi la meta' e la TV lo legge prima."""
    d.pop("overview", None)
    d.pop("tagline", None)
    return d


@app.get("/api/libraries/{lib_id}/items")
def library_items(lib_id: int):
    """Tutto il contenuto di una raccolta: film e serie insieme."""
    if lib_id >= FRIEND_BASE:
        return friend_library_items(lib_id)
    return [slim(x) for x in all_library_items(lib_id)]


def all_library_items(lib_id):
    """Con le trame: agli amici servono per la loro Home (l'anteprima in alto)."""
    con = db()
    try:
        out = [item_json(r) for r in con.execute(
            "SELECT * FROM items WHERE kind='movie' AND library_id=?", (lib_id,))]
        out += [show_json(con, r) for r in con.execute(
            "SELECT * FROM shows WHERE library_id=?", (lib_id,)).fetchall()]
        return out
    finally:
        con.close()


@app.post("/api/libraries")
async def libraries_create(request: Request):
    body = await read_json(request)
    name = _clean_name(body.get("name"))
    get_libraries()
    u = CURRENT.get()
    with config_lock:
        lib = {"id": max([x["id"] for x in config["libraries"]] + [0]) + 1,
               "name": name, "folders": []}
        if u is not None:
            lib["owner"] = u["id"]
            u["libs"].append(lib["id"])
        config["libraries"].append(lib)
        try:
            _add_folders(lib, body.get("folders") or [])
        except HTTPException:
            config["libraries"].remove(lib)
            raise
        save_config()
    lib_changed()
    scan_async()
    return {"ok": True, "id": lib["id"]}


@app.patch("/api/libraries/{lib_id}")
async def libraries_rename(lib_id: int, request: Request):
    body = await read_json(request)
    u = CURRENT.get()
    if u is not None and (u.get("kids") or u.get("guest") or u.get("friend")):
        raise HTTPException(403, "Da questo profilo le raccolte non si cambiano")
    get_libraries()
    with config_lock:
        lib = _library(lib_id)
        if "name" in body:
            lib["name"] = _clean_name(body.get("name"))
        if "shared" in body:      # visibile anche agli altri account di questo PC
            lib["shared"] = bool(body.get("shared"))
        if "kids" in body:        # per bambini: la vedono anche i profili bambini
            lib["kids"] = bool(body.get("kids"))
            user_cache.clear()
        save_config()
    lib_changed()
    return {"ok": True}


@app.delete("/api/libraries/{lib_id}")
def libraries_delete(lib_id: int):
    get_libraries()
    with config_lock:
        config["libraries"].remove(_library(lib_id))
        save_config()
    lib_changed()
    scan_async()   # i suoi titoli escono dal catalogo; i file sul disco non si toccano
    return {"ok": True}


@app.post("/api/libraries/{lib_id}/folders")
async def libraries_add_folders(lib_id: int, request: Request):
    body = await read_json(request)
    raw = body.get("paths") or ([body["path"]] if body.get("path") else [])
    if not raw:
        raise HTTPException(400, "Nessuna cartella indicata")
    get_libraries()
    with config_lock:
        lib = _library(lib_id)
        added = _add_folders(lib, raw)
        if body.get("replace"):   # e' la cartella che sugli altri PC sta altrove: qui sta in questo posto
            lib["missing"] = [m for m in lib.get("missing") or [] if m.get("display") != body["replace"]]
        save_config()
    lib_changed()
    scan_async()
    return {"ok": True, "added": added}


@app.post("/api/libraries/{lib_id}/folders/remove")
async def libraries_remove_folder(lib_id: int, request: Request):
    body = await read_json(request)
    get_libraries()
    with config_lock:
        lib = _library(lib_id)
        if body.get("path") not in lib["folders"]:
            raise HTTPException(404, "Cartella non trovata")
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
    removed_folders = removed_libs = 0
    with config_lock:
        libs = config.get("libraries") or []
        for lib in list(libs):
            if lib.get("owner") != u["id"]:
                continue
            gone = len(lib.get("missing") or [])
            if gone and not lib["folders"]:
                libs.remove(lib)        # c'era solo su altri PC
                removed_libs += 1
                continue
            removed_folders += gone
            lib["missing"] = []
        save_config()
    push_libraries(u["id"])           # con l'ora di adesso: vince su quello che c'e' online
    return {"ok": True, "removed_folders": removed_folders, "removed_libraries": removed_libs}


@app.post("/api/libraries/{lib_id}/missing/remove")
async def libraries_remove_missing(lib_id: int, request: Request):
    """Toglie dalla raccolta (su tutti i PC dell'account) una cartella che su questo PC non c'e'."""
    body = await read_json(request)
    get_libraries()
    with config_lock:
        lib = _library(lib_id)
        before = len(lib.get("missing") or [])
        lib["missing"] = [m for m in lib.get("missing") or [] if m.get("display") != body.get("display")]
        if len(lib["missing"]) == before:
            raise HTTPException(404, "Cartella non trovata")
        save_config()
    lib_changed()
    return {"ok": True}


@app.post("/api/libraries/{lib_id}/folders/relocate")
async def libraries_relocate_folder(lib_id: int, request: Request):
    """La cartella e' la stessa ma ha cambiato percorso (disco con un'altra
    lettera): si aggiorna il percorso senza perdere schede, visti e punti di ripresa."""
    body = await read_json(request)
    old = body.get("path")
    get_libraries()
    with config_lock:
        lib = _library(lib_id)
        if old not in lib["folders"]:
            raise HTTPException(404, "Cartella non trovata")
        new = folder_from_input(body.get("to"))
        if not has_content(Path(new)):
            raise HTTPException(400, f"La cartella {display_path(new)} è vuota o non raggiungibile")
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
async def save_settings(request: Request):
    """Salva la chiave TMDB (dopo averla provata) e ricataloga cio' che manca."""
    body = await read_json(request)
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


@app.get("/api/tmdb/search")
def tmdb_search(kind: str, q: str, year: int = 0):
    """Risultati TMDB per correggere a mano un abbinamento sbagliato."""
    if not tmdb_key():
        raise HTTPException(400, "Chiave TMDB non impostata")
    try:
        kind = "movie" if kind == "movie" else "show"
        imdb = IMDB_ID.search(q)          # incollato un link o un id IMDb: si va a colpo sicuro
        res = tmdb_by_imdb(kind, imdb.group(1).lower()) if imdb else search_tmdb(kind, q, year or None)
    except Exception:
        raise HTTPException(502, "Non riesco a contattare TMDB")
    out = []
    for m in res[:12]:
        date = m.get("release_date") or m.get("first_air_date") or ""
        out.append({"tmdb_id": m["id"], "title": m.get("title") or m.get("name"),
                    "year": _year(date, None), "overview": m.get("overview") or "",
                    "poster": f"https://image.tmdb.org/t/p/w185{m['poster_path']}"
                    if m.get("poster_path") else None})
    return out


@app.post("/api/match")
async def match(request: Request):
    body = await read_json(request)
    check = db()                  # il titolo deve essere in una raccolta che vedi
    try:
        if body.get("kind") == "movie":
            get_item(check, int(body["id"]))
        elif not get_show(check, int(body["id"])):
            raise HTTPException(404, "Serie non trovata")
    finally:
        check.close()
    con = db(raw=True)
    try:
        # manual: scelta a mano, da riprendere su un'installazione nuova o sugli altri PC (copia del catalogo)
        if body.get("kind") == "movie":
            apply_movie(con, int(body["id"]), int(body["tmdb_id"]))
            con.execute("UPDATE items SET manual=? WHERE id=?", (time.time(), int(body["id"])))
        else:
            apply_show(con, int(body["id"]), int(body["tmdb_id"]))
            kept = merge_duplicate_show(con, int(body["id"]))
            con.execute("UPDATE shows SET manual=? WHERE id=?", (time.time(), kept))
            con.commit()
            enrich_episodes(con, get_show(con, kept))
        con.commit()
        return {"ok": True}
    except (urllib.error.URLError, TimeoutError):
        raise HTTPException(502, "Non riesco a contattare TMDB")
    finally:
        con.close()


@app.get("/api/posters")
def posters(kind: str, id: int):
    """Le locandine che TMDB ha per un film o una serie, per sceglierla a mano."""
    con = db()
    try:
        r = get_item(con, id) if kind == "movie" else get_show(con, id)
        if not r:
            raise HTTPException(404, "Titolo non trovato")
        if not r["tmdb_id"]:
            raise HTTPException(400, "Prima serve la scheda: usa «Correggi scheda»")
        tmdb_id = r["tmdb_id"]
    finally:
        con.close()
    try:
        res = tmdb(f"/{'movie' if kind == 'movie' else 'tv'}/{tmdb_id}/images",
                   include_image_language=TMDB_LANG[:2] + ",en,null")
    except Exception:
        raise HTTPException(502, "Non riesco a contattare TMDB")
    lang = TMDB_LANG[:2]
    out = sorted(res.get("posters") or [], key=lambda p: (
        p.get("iso_639_1") != lang, -(p.get("vote_average") or 0), -(p.get("vote_count") or 0)))
    return [{"path": p["file_path"], "url": f"https://image.tmdb.org/t/p/w342{p['file_path']}",
             "lang": p.get("iso_639_1") or "", "votes": p.get("vote_count") or 0} for p in out[:40]]


@app.post("/api/poster")
async def set_poster(request: Request):
    """Cambia locandina: la scelta resta anche quando la scheda si aggiorna."""
    body = await read_json(request)
    kind, row_id, path = body.get("kind"), int(body.get("id") or 0), str(body.get("path") or "")
    if not re.fullmatch(r"/[A-Za-z0-9_\-]+\.(?:jpg|png)", path):
        raise HTTPException(400, "Locandina non valida")
    check = db()
    try:
        if not (get_item(check, row_id) if kind == "movie" else get_show(check, row_id)):
            raise HTTPException(404, "Titolo non trovato")
    finally:
        check.close()
    name = fetch_image(path, "w500")
    if not name:
        raise HTTPException(502, "Non riesco a scaricare la locandina")
    con = db(raw=True)
    try:
        con.execute(f"UPDATE {'items' if kind == 'movie' else 'shows'} SET poster=?, poster_pick=? WHERE id=?",
                    (name, path, row_id))
        con.commit()
    finally:
        con.close()
    return {"ok": True}


@app.post("/api/refresh")
async def refresh(request: Request):
    """Riscarica locandine e schede. Di un solo titolo: subito.
    Di una raccolta o di tutto il catalogo: in sottofondo, insieme a una nuova lettura delle cartelle."""
    body = await read_json(request)
    if not tmdb_key():
        raise HTTPException(400, "Per le schede serve la chiave TMDB: inseriscila in Impostazioni")
    check = db()                  # il titolo deve essere in una raccolta che vedi
    try:
        if body.get("item"):
            get_item(check, int(body["item"]))
        elif body.get("show") and not get_show(check, int(body["show"])):
            raise HTTPException(404, "Serie non trovata")
    finally:
        check.close()
    con = db(raw=True)
    try:
        if body.get("item") or body.get("show"):
            try:
                if body.get("item"):
                    r = get_item(con, int(body["item"]))
                    tmdb_id = r["tmdb_id"]
                    if not tmdb_id:
                        res = find_movie(r)
                        tmdb_id = res[0]["id"] if res else None
                    if not tmdb_id:
                        raise HTTPException(404, "Nessuna scheda trovata: prova «Correggi scheda»")
                    apply_movie(con, r["id"], tmdb_id)
                else:
                    s = get_show(con, int(body["show"]))
                    if not s:
                        raise HTTPException(404, "Serie non trovata")
                    tmdb_id = s["tmdb_id"]
                    if not tmdb_id:
                        res = find_show(con, s)
                        tmdb_id = res[0]["id"] if res else None
                    if not tmdb_id:
                        raise HTTPException(404, "Nessuna scheda trovata: prova «Correggi scheda»")
                    apply_show(con, s["id"], tmdb_id)
                    kept = merge_duplicate_show(con, s["id"])
                    con.commit()
                    enrich_episodes(con, get_show(con, kept))
            except (urllib.error.URLError, TimeoutError):
                raise HTTPException(502, "Non riesco a contattare TMDB")
            con.commit()
            return {"ok": True}
        where, args = ("WHERE library_id=?", (int(body["library"]),)) if body.get("library") else ("", ())
        u = CURRENT.get()
        if u is not None:         # solo le raccolte che l'account vede
            libs = [x for x in u["libs"] if not body.get("library") or x == int(body["library"])] or [-1]
            where, args = f"WHERE library_id IN ({','.join('?' * len(libs))})", tuple(libs)
        con.execute(f"UPDATE items SET meta_done=0 {where}", args)
        con.execute(f"UPDATE shows SET meta_done=0 {where}", args)
        con.commit()
    finally:
        con.close()
    scan_async()
    return {"ok": True}


@app.post("/api/shows/{show_id}/watched")
async def show_watched(show_id: int, request: Request):
    """Segna tutta la serie (o, con 'season', una sola stagione) come vista / da vedere."""
    body = await read_json(request)
    season = body.get("season")
    season = season if isinstance(season, int) and not isinstance(season, bool) else None
    if show_id >= FRIEND_BASE:
        return await in_thread(friend_show_watched, show_id, bool(body.get("watched")), season)
    con = db()
    try:
        if season is None:
            ids = [r[0] for r in con.execute("SELECT id FROM items WHERE show_id=?", (show_id,))]
        else:
            ids = [r[0] for r in con.execute("SELECT id FROM items WHERE show_id=? AND season=?",
                                             (show_id, season))]
        if body.get("watched"):
            set_state(con, ids, watched=1, position=0)
        else:
            set_state(con, ids, watched=0, position=0, last_played=0)
        con.commit()
        return {"ok": True}
    finally:
        con.close()


def set_state(con, item_ids, **fields):
    """Visto, punto di ripresa, lista: dell'account che fa la richiesta (e poi
    mandati al servizio account), oppure del catalogo se gli account sono spenti."""
    if not item_ids:
        return
    names = list(fields)
    sets = ", ".join(f"{k}=?" for k in names)
    values = [fields[k] for k in names]
    u = CURRENT.get()
    if u is None:
        con.executemany(f"UPDATE items SET {sets} WHERE id=?", [(*values, i) for i in item_ids])
        return
    # Un profilo (sid negativo) va nel servizio come l'account (vedi sync_profiles)
    sid = u.get("sid") or u["id"]
    con.executemany("INSERT OR IGNORE INTO user_items(user_id, item_id) VALUES(?,?)",
                    [(sid, i) for i in item_ids])
    con.executemany(f"UPDATE user_items SET {sets}, t=?, dirty=1 WHERE user_id=? AND item_id=?",
                    [(*values, time.time(), sid, i) for i in item_ids])
    sync_soon()


def set_show_fav(con, show_id, fav):
    u = CURRENT.get()
    if u is None:
        return con.execute("UPDATE shows SET fav=? WHERE id=?", (fav, show_id)).rowcount
    if not get_show(con, show_id):
        return 0
    sid = u.get("sid") or u["id"]
    con.execute("INSERT INTO user_shows(user_id, show_id, fav, t, dirty) VALUES(?,?,?,?,1) "
                "ON CONFLICT(user_id, show_id) DO UPDATE SET fav=excluded.fav, t=excluded.t, dirty=1",
                (sid, show_id, fav, time.time()))
    sync_soon()
    return 1


@app.get("/api/home")
def home(src: str = ""):
    """src: il server scelto all'apertura. "here" = solo questo, "f<n>" = solo quello
    dell'amico (o il tuo altro PC) n; vuoto = tutto insieme."""
    if src.startswith("f") and src[1:].isdigit():
        return friend_home(int(src[1:]))
    con = db()
    try:
        shows = {r["id"]: r for r in con.execute("SELECT * FROM shows")}

        def j(r):
            return item_json(r, shows.get(r["show_id"]))

        cont = [dict(j(r), last_played=r["last_played"]) for r in con.execute(
            "SELECT * FROM items WHERE position>20 AND watched=0 ORDER BY last_played DESC LIMIT 20")]
        cont_ids = {c["id"] for c in cont}

        # Prossimo episodio delle serie che stai seguendo
        nextup = []
        for s in con.execute(
                "SELECT show_id, MAX(last_played) lp FROM items WHERE show_id IS NOT NULL "
                "AND last_played>0 GROUP BY show_id ORDER BY lp DESC LIMIT 20").fetchall():
            last = con.execute(
                "SELECT * FROM items WHERE show_id=? ORDER BY last_played DESC LIMIT 1",
                (s["show_id"],)).fetchone()
            if last["watched"]:
                n = next_episode(con, last)
                if n and not n["watched"] and n["id"] not in cont_ids:
                    nextup.append(j(n))

        top_movies = [j(r) for r in con.execute(
            "SELECT * FROM items WHERE kind='movie' AND rating>=7 AND watched=0 "
            "ORDER BY rating DESC LIMIT 24")]

        # Una fila "aggiunti di recente" per ogni raccolta, nell'ordine scelto dall'utente
        libs = get_libraries()
        rows = []
        for lib in libs:
            recent = [(r["added_at"], j(r)) for r in con.execute(
                "SELECT * FROM items WHERE kind='movie' AND library_id=? "
                "ORDER BY added_at DESC LIMIT 24", (lib["id"],))]
            recent += [(r["a"], show_json(con, shows[r["show_id"]])) for r in con.execute(
                "SELECT show_id, MAX(added_at) a FROM items WHERE show_id IS NOT NULL "
                "AND library_id=? GROUP BY show_id ORDER BY a DESC LIMIT 24",
                (lib["id"],)).fetchall() if r["show_id"] in shows]
            recent.sort(key=lambda pair: pair[0] or 0, reverse=True)
            if recent:
                rows.append({"id": lib["id"], "name": lib["name"],
                             "items": [x for _, x in recent[:24]]})
        sagas = sorted((collection_json(con, r) for r in collection_rows(con)),
                       key=lambda c: c["latest"] or 0, reverse=True)[:24]
        if src != "here":
            cont = friend_continue(con, cont)
            rows += friend_home_rows()
        return {"continue": cont, "nextup": nextup, "libraries": rows, "collections": sagas,
                "top_movies": top_movies, "mylist": my_list(con)[:24], "has_libraries": bool(libs)}
    finally:
        con.close()


def my_list(con):
    """"La mia lista": film e serie messi da parte, dall'ultimo aggiunto."""
    found = [(r["fav"], item_json(r)) for r in con.execute(
        "SELECT * FROM items WHERE kind='movie' AND fav>0")]
    found += [(r["fav"], show_json(con, r)) for r in con.execute(
        "SELECT * FROM shows WHERE fav>0").fetchall()]
    found.sort(key=lambda pair: pair[0], reverse=True)
    return [x for _, x in found]


# ---- Consigli «Perché hai visto…» ------------------------------------------
# Dagli ultimi titoli guardati (qui e su ogni altro server: i visti stanno nell'account)
# si chiedono a TMDB i titoli consigliati. Quelli che ci sono qui diventano schede
# normali; gli altri tornano con i dati di TMDB e l'app cerca (nel servizio account)
# se ci sono su un altro server tuo o di un amico. Mai titoli gia' visti o iniziati.
RECS_TTL = 7 * 86400
RECS_SEEDS = 6
RECS_PER_SEED = 24
TMDB_IMG = "https://image.tmdb.org/t/p/"
recs_busy = set()
recs_lock = threading.Lock()


def recs_fetch(key):
    """I consigli di TMDB per un titolo (m<id> film, s<id> serie), poi in cache per una settimana."""
    with recs_lock:
        if key in recs_busy:
            return
        recs_busy.add(key)
    try:
        kind, tid = ("movie" if key[0] == "m" else "tv"), int(key[1:])
        found = tmdb(f"/{kind}/{tid}/recommendations").get("results") or []
        if len(found) < 12:       # pochi consigli: si aggiungono i titoli simili
            ids = {r.get("id") for r in found}
            found += [r for r in tmdb(f"/{kind}/{tid}/similar").get("results") or [] if r.get("id") not in ids]
        about = tmdb(f"/{kind}/{tid}")
        out = []
        for r in found:
            if not isinstance(r, dict) or not r.get("id") or r.get("adult"):
                continue
            if (r.get("vote_count") or 0) < 15:       # quasi sconosciuti: consigli poco utili
                continue
            out.append({"k": ("m" if kind == "movie" else "s") + str(int(r["id"])),
                        "kind": "movie" if kind == "movie" else "show",
                        "title": r.get("title") or r.get("name") or "",
                        "year": _year(r.get("release_date") or r.get("first_air_date"), None),
                        "overview": r.get("overview") or "",
                        "poster": TMDB_IMG + "w342" + r["poster_path"] if r.get("poster_path") else None,
                        "backdrop": TMDB_IMG + "w1280" + r["backdrop_path"] if r.get("backdrop_path") else None,
                        "rating": round(float(r.get("vote_average") or 0), 1) or None})
        title = about.get("title") or about.get("name") or ""
        con = db(raw=True)
        try:
            con.execute("INSERT OR REPLACE INTO recs_cache(k, title, data, t) VALUES(?,?,?,?)",
                        (key, title, json.dumps(out[:40]), time.time()))
            con.commit()
        finally:
            con.close()
    finally:
        with recs_lock:
            recs_busy.discard(key)


def recs_seen(con, uid):
    """Cosa l'account ha gia' guardato o iniziato (m<id>, s<id>), dal piu' recente.
    Sia su questo PC sia sugli altri server (la copia dei visti dell'account)."""
    order, done = {}, set()

    def note(key, lp, watched):
        if lp:
            order[key] = max(order.get(key, 0), lp)
        if lp or watched:
            done.add(key)

    for r in con.execute("SELECT i.kind, i.tmdb_id, s.tmdb_id AS st, i.last_played, i.watched FROM items i "
                         "LEFT JOIN shows s ON s.id=i.show_id WHERE i.last_played>0 OR i.watched=1"):
        if r["kind"] == "movie" and r["tmdb_id"]:
            note(f"m{r['tmdb_id']}", r["last_played"] or 0, r["watched"])
        elif r["kind"] == "episode" and r["st"]:
            note(f"s{r['st']}", r["last_played"] or 0, r["watched"])
    if uid is not None:
        for r in con.execute("SELECT kind, a, lp, w FROM cloud_state WHERE user_id=? AND kind IN ('m','e') "
                             "AND (lp>0 OR w=1)", (uid,)):
            note(("m" if r["kind"] == "m" else "s") + str(r["a"]), r["lp"] or 0, r["w"])
    seeds = sorted(order, key=order.get, reverse=True)
    return seeds, done


@app.get("/api/recs")
def recs():
    """Le file «Perché hai visto…». rows: [{seed: {k, title}, items: [schede di qui],
    others: [titoli che qui non ci sono, con i dati di TMDB]}]."""
    if not tmdb_key():
        return {"rows": []}
    u = CURRENT.get()
    uid = (u.get("sid") or u["id"]) if u is not None else None
    con = db()
    try:
        seeds, done = recs_seen(con, uid)
        seeds = seeds[:RECS_SEEDS]
        cached = {}
        if seeds:
            q = ",".join("?" * len(seeds))
            cached = {r["k"]: r for r in con.execute(f"SELECT * FROM recs_cache WHERE k IN ({q})", seeds)}
        stale = [k for k in seeds if k not in cached or time.time() - (cached[k]["t"] or 0) > RECS_TTL]
    finally:
        con.close()
    if stale:
        # I consigli che mancano si chiedono insieme; quelli scaduti restano buoni intanto
        missing = [k for k in stale if k not in cached]
        threads = [threading.Thread(target=recs_try, args=(k,), daemon=True) for k in stale]
        for t in threads:
            t.start()
        until = time.time() + 10
        for t, k in zip(threads, stale):
            if k in missing:
                t.join(max(0.0, until - time.time()))
        if missing:
            con = db()
            try:
                q = ",".join("?" * len(missing))
                for r in con.execute(f"SELECT * FROM recs_cache WHERE k IN ({q})", missing):
                    cached[r["k"]] = r
            finally:
                con.close()
    con = db()
    try:
        shows = {r["id"]: r for r in con.execute("SELECT * FROM shows WHERE tmdb_id IS NOT NULL")}
        by_show = {}
        for r in shows.values():
            by_show.setdefault(r["tmdb_id"], r)
        by_movie = {}
        for r in con.execute("SELECT * FROM items WHERE kind='movie' AND tmdb_id IS NOT NULL ORDER BY id"):
            by_movie.setdefault(r["tmdb_id"], r)
        rows = []
        for key in seeds:
            c = cached.get(key)
            if not c:
                continue
            items, others = [], []
            for x in jlist(c["data"]):
                k = x.get("k") or ""
                if k in done or k == key or not re.fullmatch(r"[ms]\d+", k):
                    continue
                here = by_movie.get(int(k[1:])) if k[0] == "m" else by_show.get(int(k[1:]))
                if here is not None:
                    items.append(dict(item_json(here) if k[0] == "m" else show_json(con, here), rk=k))
                else:
                    others.append(x)
                if len(items) + len(others) >= RECS_PER_SEED * 2:
                    break
            if items or others:
                rows.append({"seed": {"k": key, "title": c["title"] or ""}, "items": items[:RECS_PER_SEED],
                             "others": others[:RECS_PER_SEED]})
        return {"rows": rows}
    finally:
        con.close()


def recs_try(key):
    try:
        recs_fetch(key)
    except Exception as ex:
        print("Consigli:", key, ex, flush=True)


# ---- «Cosa guardo?»: poche domande, un punteggio sui titoli di questo catalogo ----
# Ogni risposta e' un vincolo preciso (fascia di durata, durata delle puntate, numero
# di stagioni, epoca, voto minimo, genere): i titoli che li rispettano tutti vengono
# prima; se sono pochi si aggiungono quelli che ci vanno vicino, con scritto cosa manca.
# Dentro, l'ordine lo danno il genere, chi guarda, il voto e un po' di caso (seed),
# cosi' «Altre idee» fa uscire titoli diversi.
QUIZ_MOODS = {   # voglia: (generi giusti, generi vicini, generi da evitare)
    "ridere": ({"Commedia"}, {"Animazione", "Famiglia", "Romance"}, {"Horror", "Guerra"}),
    "emozionarmi": ({"Dramma"}, {"Romance", "Musica", "Storia"}, {"Horror"}),
    "romantico": ({"Romance"}, {"Commedia", "Dramma", "Soap"}, {"Horror", "Guerra"}),
    "tensione": ({"Thriller", "Mistero", "Crimine", "Crime"}, {"Giallo", "Azione"}, set()),
    "paura": ({"Horror"}, {"Thriller", "Mistero"}, {"Animazione", "Famiglia", "Kids"}),
    "azione": ({"Azione", "Avventura", "Action & Adventure"}, {"Guerra", "Western", "War & Politics"}, set()),
    "fantascienza": ({"Fantascienza", "Sci-Fi & Fantasy"}, {"Avventura", "Azione"}, set()),
    "fantasy": ({"Fantasy", "Sci-Fi & Fantasy"}, {"Avventura", "Animazione", "Famiglia"}, set()),
    "animazione": ({"Animazione"}, {"Famiglia", "Kids"}, set()),
    "scoprire": ({"Documentario", "Storia", "War & Politics"}, {"Dramma", "Guerra"}, {"Fantasy", "Fantascienza"}),
    # (vecchio nome della risposta, prima del 13/12/2026)
    "sognare": ({"Fantascienza", "Fantasy", "Sci-Fi & Fantasy"}, {"Animazione", "Avventura"}, set()),
}
KIDS = {"Animazione", "Famiglia", "Kids"}
QUIZ_WITH = {   # con chi: (generi adatti, generi da evitare)
    "bambini": (KIDS, {"Horror", "Thriller", "Crime", "Crimine", "Guerra", "War & Politics"}),
    "famiglia": (KIDS | {"Avventura", "Commedia", "Fantasy"}, {"Horror"}),
    "coppia": ({"Romance", "Commedia", "Dramma"}, set()),
    "amici": ({"Commedia", "Azione", "Horror", "Action & Adventure"}, {"Documentario"}),
    "solo": (set(), set()),
}
QUIZ_TIME = {   # minuti del film: (da, a); per le serie conta la durata di una puntata
    "corto": (0, 95), "medio": (90, 125), "due": (120, 155), "lungo": (150, 0),   # ~5 min di tolleranza
    "breve": (0, 105), "normale": (0, 135), "lunga": (0, 0),          # vecchie risposte
}
QUIZ_EP = {"corti": (0, 32), "medi": (33, 55), "lunghi": (50, 0)}   # minuti di una puntata
QUIZ_SEASONS = {"mini": (1, 1), "poche": (2, 3), "tante": (4, 0)}
QUIZ_RATING = {"top": 7.5, "buoni": 6.8}


def quiz_era(era, year):
    """True se l'anno va bene per la risposta sull'epoca (anno ignoto: va bene)."""
    if not era or not year:
        return True
    now = time.localtime().tm_year
    return {"nuovo": year >= now - 3, "recente": year >= 2010,
            "duemila": 1990 <= year < 2010, "classico": year < 1990}.get(era, True)


def in_band(minutes, band):
    lo, hi = band
    return minutes >= lo and (not hi or minutes <= hi)


def fmt_minutes(sec):
    h, m = divmod(int(round(sec / 60)), 60)
    return f"{h} h {m:02d} min" if h else f"{m} min"


def quiz_score(x, a, rnd):
    """Punteggio di un titolo per le risposte 'a' (kind, time, ep, seasons, era, mood, who,
    rating). Torna (punteggio, vincoli mancati, perche', cosa manca)."""
    genres = set(x.get("genres") or [])
    is_show = x["kind"] == "show"
    score, why, miss = 0.0, [], []
    mood, who = a.get("mood", ""), a.get("who", "")
    if mood in QUIZ_MOODS:
        main, near, avoid = QUIZ_MOODS[mood]
        hit = genres & main
        if hit:
            score += 4 + len(hit)
            why.append(sorted(hit)[0])
        elif genres & near:
            score += 1
            why.append(sorted(genres & near)[0])
            miss.append("genere vicino")
        else:
            miss.append("altro genere")
        if genres & avoid:
            score -= 4
    elif genres:
        why.append(sorted(genres)[0])
    if who in QUIZ_WITH:
        good, bad = QUIZ_WITH[who]
        score += 1.2 * len(genres & good)
        if genres & bad:
            score -= 3
        if who == "bambini":
            if genres & KIDS and not genres & bad:
                score += 3
            else:
                miss.append("non per bambini")
    dur = x.get("duration") or 0                 # film: tutto; serie: una puntata
    mins = dur / 60
    t = QUIZ_TIME.get(a.get("time", ""))
    if t and dur:
        if in_band(mins, t):
            score += 1.5
        elif is_show and mins <= (t[1] or 999):
            pass                                  # una puntata ci sta comunque
        else:
            miss.append(("dura " if not is_show else "puntate da ") + fmt_minutes(dur))
    if is_show:
        ep = QUIZ_EP.get(a.get("ep", ""))
        if ep and dur and not in_band(mins, ep):
            miss.append("puntate da " + fmt_minutes(dur))
        seasons = x.get("seasons_count") or 0
        started = 0 < x.get("unwatched", 0) < x.get("episodes", 0)
        want = a.get("seasons", "")
        if want == "iniziata":
            if not started:
                miss.append("non ancora iniziata")
        elif want in QUIZ_SEASONS and seasons and not in_band(seasons, QUIZ_SEASONS[want]):
            miss.append(f"{seasons} stagion{'e' if seasons == 1 else 'i'}")
        if started:
            score += 1
    year = x.get("year") or 0
    if not quiz_era(a.get("era", ""), year):
        miss.append(f"del {year}")
    rating = x.get("rating") or 0
    need = QUIZ_RATING.get(a.get("rating", ""))
    if need and rating < need:
        miss.append("voto " + (f"{rating:.1f}".replace(".", ",") if rating else "assente"))
    if rating:
        score += (rating - 6.5) * 0.9
    if x.get("fav"):
        score += 1.5
    score += rnd.random() * 2.2
    # Il perche', preciso: genere, durata (o puntate e stagioni), voto, anno
    if is_show:
        if dur:
            why.append("puntate da " + fmt_minutes(dur))
        seasons = x.get("seasons_count") or 0
        if 0 < x.get("unwatched", 0) < x.get("episodes", 0):
            why.append("da continuare")
        elif seasons:
            why.append(f"{seasons} stagion{'e' if seasons == 1 else 'i'}")
    elif dur:
        why.append(fmt_minutes(dur))
    if rating >= 7:
        why.append("voto " + f"{rating:.1f}".replace(".", ","))
    elif year:
        why.append(str(year))
    return score, len(miss), " · ".join(why[:3]), ", ".join(miss[:2])


@app.get("/api/stasera")
def stasera(kind: str = "", time_: str = Query("", alias="time"), mood: str = "", who: str = "",
            ep: str = "", seasons: str = "", era: str = "", rating: str = "",
            seen: str = "", seed: int = 0):
    """Le idee per stasera. kind movie/show/'' (tutto); time corto/medio/due/lungo (minuti
    del film, vedi QUIZ_TIME); ep corti/medi/lunghi e seasons mini/poche/tante/iniziata
    (serie); era nuovo/recente/duemila/classico; mood (QUIZ_MOODS); who solo/coppia/amici/
    famiglia/bambini; rating top/buoni; seen=1 anche i gia' visti.
    'exact': quanti titoli rispettano tutte le risposte (gli altri hanno 'miss')."""
    con = db()
    try:
        pool = []
        if kind in ("", "movie"):
            pool += [item_json(r) for r in con.execute("SELECT * FROM items WHERE kind='movie'")]
        if kind in ("", "show"):
            eps = {r[0]: r[1] for r in con.execute(
                "SELECT show_id, AVG(duration) FROM items WHERE kind='episode' AND duration>0 GROUP BY show_id")}
            for r in con.execute("SELECT * FROM shows").fetchall():
                d = show_json(con, r)
                d["duration"] = eps.get(r["id"]) or 0
                pool.append(d)
    finally:
        con.close()
    a = {"time": time_, "mood": mood, "who": who, "ep": ep, "seasons": seasons, "era": era, "rating": rating}
    rnd = random.Random(seed)
    scored = []
    for x in pool:
        if x.get("offline"):
            continue
        if not seen and x.get("watched"):
            continue
        sc, misses, why, miss = quiz_score(x, a, rnd)
        scored.append((misses, -sc, rnd.random(), x, why, miss))
    scored.sort(key=lambda t: t[:3])
    exact = sum(1 for t in scored if t[0] == 0)
    out = []
    for misses, _, _, x, why, miss in scored[:max(12, min(exact, 24))]:
        if misses and len(out) >= 12:
            break
        d = dict(x, why=why)
        if misses:
            d["miss"] = miss
        out.append(d)
    return {"items": out, "total": len(pool), "exact": exact}


# ---- Quali titoli ci sono qui, per i consigli sugli altri server -----------
# Al servizio account va solo l'elenco degli id TMDB (niente nomi, cartelle o file):
# quelli che vede il proprietario e quelli che vedono i suoi amici.
CATALOG_EVERY = 15 * 60
catalog_sent = {"sig": "", "at": 0.0}


def catalog_keys(libs):
    if not libs:
        return []
    q = ",".join("?" * len(libs))
    con = db(raw=True)
    try:
        keys = [f"m{r[0]}" for r in con.execute(
            f"SELECT DISTINCT tmdb_id FROM items WHERE kind='movie' AND tmdb_id IS NOT NULL AND library_id IN ({q})", libs)]
        keys += [f"s{r[0]}" for r in con.execute(
            f"SELECT DISTINCT tmdb_id FROM shows WHERE tmdb_id IS NOT NULL AND library_id IN ({q})", libs)]
    finally:
        con.close()
    return sorted(keys)


def catalog_push(force=False):
    cred = server_cred()
    owner = server_owner()
    if not cred or owner is None:
        return False
    own = catalog_keys(visible_libs(owner))
    shared = catalog_keys(guest_libs()) if share_on() else []
    sig = hashlib.sha256((" ".join(own) + "|" + " ".join(shared)).encode()).hexdigest()
    if not force and sig == catalog_sent["sig"] and time.time() - catalog_sent["at"] < 12 * 3600:
        return False
    accounts.call("POST", "/server/catalog", {"own": own, "shared": shared}, cred["secret"], 30)
    catalog_sent.update(sig=sig, at=time.time())
    return True


# ---- Uscite: nuovi episodi e nuovi film delle saghe ---------------------------
# Due volte al giorno si chiede a TMDB (chiave comune) cosa e' uscito per le serie
# delle raccolte e per le saghe di cui c'e' almeno un film: un episodio andato in
# onda negli ultimi giorni che sul server non c'e' ancora, un film della saga
# uscito, o un film nuovo appena annunciato. L'avviso va al padrone della raccolta
# (tipo 'releases'), una volta sola per ogni episodio o film (release_alerts).
# Il primo giro su un server non avvisa: segna soltanto quello che c'e' gia'.

RELEASES_EVERY = 12 * 3600
RELEASES_WINDOW = 7              # giorni: uscite piu' vecchie non sono piu' novita'
RELEASES_SAGA_EVERY = 2 * DAY    # ogni quanto si rilegge l'elenco dei film di una saga
RELEASES_MAX = 5                 # avvisi al massimo per account a ogni giro
SHOW_DONE = ("Ended", "Canceled")


def _rel_date(s):
    try:
        return datetime.date.fromisoformat((s or "")[:10])
    except ValueError:
        return None


def _rel_when(d, today):
    days = (today - d).days
    if days == 0:
        return "oggi"
    if days == 1:
        return "ieri"
    if days < 0:
        return f"il {d.day}/{d.month}/{d.year}"
    return f"il {d.day}/{d.month}"


def _rel_mark(con, k):
    """True se la chiave e' nuova (e da ora e' segnata)."""
    cur = con.execute("INSERT OR IGNORE INTO release_alerts(k, t) VALUES(?, ?)", (k, time.time()))
    return cur.rowcount == 1


def releases_shows(con, owners, today, notify):
    """Episodi usciti da poco, per serie ancora in corso. Risposta: [(uid, nome, titolo, testo, pagina)]."""
    out = []
    rows = con.execute(
        "SELECT s.id, s.title, s.tmdb_id, s.library_id FROM shows s WHERE s.tmdb_id IS NOT NULL "
        "AND (s.status IS NULL OR s.status NOT IN (?, ?)) "
        "AND EXISTS(SELECT 1 FROM items i WHERE i.show_id = s.id)", SHOW_DONE).fetchall()
    for s in rows:
        uid = owners.get(s["library_id"])
        if uid is None:
            continue
        try:
            m = tmdb(f"/tv/{s['tmdb_id']}")
        except urllib.error.HTTPError:
            continue
        con.execute("UPDATE shows SET status=?, next_air=?, last_air=? WHERE id=?",
                    (m.get("status") or None, (m.get("next_episode_to_air") or {}).get("air_date") or None,
                     m.get("last_air_date") or None, s["id"]))
        last = m.get("last_episode_to_air") or {}
        d = _rel_date(last.get("air_date"))
        if not d or (today - d).days > RELEASES_WINDOW or (today - d).days < 0:
            continue
        season = last.get("season_number")
        if season is None:
            continue
        if con.execute("SELECT 1 FROM release_alerts WHERE k=?",
                       (f"tv:{s['tmdb_id']}:{season}:{last.get('episode_number')}",)).fetchone():
            continue                 # gia' visto a un giro di prima
        try:
            eps = tmdb(f"/tv/{s['tmdb_id']}/season/{season}").get("episodes") or []
        except urllib.error.HTTPError:
            eps = [last]
        have = {r["episode"] for r in con.execute(
            "SELECT episode FROM items WHERE show_id=? AND season=?", (s["id"], season))}
        fresh = []
        for e in eps:
            ed = _rel_date(e.get("air_date"))
            n = e.get("episode_number")
            if not ed or n is None or not 0 <= (today - ed).days <= RELEASES_WINDOW:
                continue
            if not _rel_mark(con, f"tv:{s['tmdb_id']}:{season}:{n}") or n in have:
                continue
            fresh.append((n, e.get("name") or "", ed))
        if not fresh or not notify:
            continue
        fresh.sort()
        name = s["title"] or m.get("name") or ""
        whole = len(fresh) > 2 and fresh[0][0] == 1 and len(fresh) == len(eps)
        if whole:
            title = f"{name}: è uscita la stagione {season}"
            text = f"{len(fresh)} episodi, usciti {_rel_when(fresh[-1][2], today)}"
        elif len(fresh) == 1:
            n, ename, ed = fresh[0]
            title = f"{name}: nuovo episodio uscito"
            text = f"Stagione {season}, episodio {n}" + (f" «{ename}»" if ename and not ename.lower().startswith("episodio") else "") \
                + f", uscito {_rel_when(ed, today)}"
        else:
            title = f"{name}: {len(fresh)} nuovi episodi usciti"
            text = f"Stagione {season}, episodi {fresh[0][0]}–{fresh[-1][0]}"
        out.append((uid, name, title, text, f"#/show/{s['id']}?season={season}"))
    return out


def releases_sagas(con, owners, today, notify):
    """Film delle saghe usciti da poco o appena annunciati, che sul server non ci sono."""
    out = []
    rows = con.execute(
        "SELECT c.id, c.name, c.parts, c.updated, MIN(i.library_id) lib FROM collections c "
        "JOIN items i ON i.collection_id = c.id AND i.kind = 'movie' GROUP BY c.id").fetchall()
    for c in rows:
        uid = owners.get(c["lib"])
        if uid is None or time.time() - (c["updated"] or 0) < RELEASES_SAGA_EVERY:
            continue
        try:
            full = tmdb(f"/collection/{c['id']}")
        except urllib.error.HTTPError:
            continue
        try:
            old = {p["id"] for p in json.loads(c["parts"] or "[]")}
        except (ValueError, TypeError, KeyError):
            old = set()
        parts = sorted(({"id": p["id"], "title": p.get("title") or "", "date": p.get("release_date") or ""}
                        for p in full.get("parts", [])), key=lambda p: (p["date"] or "9999", p["title"]))
        if not parts:
            continue
        con.execute("UPDATE collections SET parts=?, updated=? WHERE id=?",
                    (json.dumps(parts, ensure_ascii=False), time.time(), c["id"]))
        have = {r["tmdb_id"] for r in con.execute(
            "SELECT tmdb_id FROM items WHERE kind='movie' AND tmdb_id IS NOT NULL AND collection_id=?", (c["id"],))}
        saga = saga_name(full.get("name") or c["name"] or "")
        for p in parts:
            if p["id"] in have:
                continue
            d = _rel_date(p["date"])
            if d and 0 <= (today - d).days <= RELEASES_WINDOW:
                if _rel_mark(con, f"movie:{p['id']}:out") and notify:
                    out.append((uid, p["title"], f"Nuovo film della saga «{saga}»",
                                f"«{p['title']}» è uscito {_rel_when(d, today)}", f"#/saga/{c['id']}"))
            elif old and p["id"] not in old and (not d or d > today):
                if _rel_mark(con, f"movie:{p['id']}:new") and notify:
                    out.append((uid, p["title"], f"Nuovo film annunciato nella saga «{saga}»",
                                f"«{p['title']}»" + (f", esce {_rel_when(d, today)}" if d else ""), f"#/saga/{c['id']}"))
    return out


def releases_check(notify=True):
    if not tmdb_key():
        return 0
    with config_lock:
        owners = {lib["id"]: lib.get("owner") for lib in config.get("libraries") or []}
    today = datetime.date.today()
    con = db(raw=True)
    try:
        found = releases_shows(con, owners, today, notify)
        con.commit()
        found += releases_sagas(con, owners, today, notify)
        con.execute("DELETE FROM release_alerts WHERE t < ?", (time.time() - 400 * DAY,))
        con.commit()
    finally:
        con.close()
    where = pc_name()
    per_owner = {}
    for uid, name, title, text, route in found:
        per_owner.setdefault(uid, []).append((name, title, text, route))
    for uid, news in per_owner.items():
        if len(news) > RELEASES_MAX:
            rest = news[RELEASES_MAX - 1:]
            news = news[:RELEASES_MAX - 1] + [("", f"Altre {len(rest)} uscite nuove", _names([n for n, _, _, _ in rest]), "#/home")]
        for _, title, text, route in news:
            queue_notice(uid, {"kind": "releases", "title": title,
                               "body": f"{text} · non ancora su {where}", "link": notice_link(route)})
    return len(found)


def releases_loop():
    time.sleep(15 * 60)          # dopo la prima lettura delle raccolte e delle schede
    while True:
        try:
            first = not config.get("releases_seeded")
            releases_check(notify=not first)
            if first:
                with config_lock:
                    config["releases_seeded"] = True
                    save_config()
        except Exception as ex:
            print("Uscite nuove:", ex, flush=True)
        time.sleep(RELEASES_EVERY)


def catalog_loop():
    time.sleep(90)            # dopo la prima lettura delle raccolte
    while True:
        try:
            catalog_push()
        except Exception as ex:
            print("Consigli (elenco titoli):", ex, flush=True)
        time.sleep(CATALOG_EVERY)


@app.get("/api/mylist")
def mylist():
    con = db()
    try:
        return my_list(con)
    finally:
        con.close()


@app.get("/api/bytmdb")
def by_tmdb(keys: str = ""):
    """I titoli delle liste dell'account che ci sono su questo server.
    keys: m<tmdb> film, s<tmdb> serie, separati da virgole. Risposta: {chiave: {kind, id}}."""
    movies, shows = [], []
    for k in keys.split(",")[:1000]:
        k = k.strip()
        if len(k) > 1 and k[1:].isdigit():
            (movies if k[0] == "m" else shows if k[0] == "s" else []).append(int(k[1:]))
    out = {}
    con = db()
    try:
        for part in chunks(movies, 400):
            for r in con.execute("SELECT tmdb_id, MIN(id) id FROM items WHERE kind='movie' AND tmdb_id IN (%s) "
                                 "GROUP BY tmdb_id" % ",".join("?" * len(part)), part):
                out[f"m{r['tmdb_id']}"] = {"kind": "movie", "id": r["id"]}
        for part in chunks(shows, 400):
            for r in con.execute("SELECT tmdb_id, MIN(id) id FROM shows WHERE tmdb_id IN (%s) "
                                 "GROUP BY tmdb_id" % ",".join("?" * len(part)), part):
                out[f"s{r['tmdb_id']}"] = {"kind": "show", "id": r["id"]}
        return out
    finally:
        con.close()


@app.post("/api/fav")
async def set_fav(request: Request):
    """Aggiunge o toglie un film o una serie dalla lista."""
    body = await read_json(request)
    table = {"movie": "items", "show": "shows"}.get(body.get("kind"))
    if not table:
        raise HTTPException(400, "Richiesta non valida")
    try:
        target = int(body.get("id"))
    except (TypeError, ValueError):
        raise HTTPException(400, "Richiesta non valida")
    if target >= FRIEND_BASE:
        raise HTTPException(400, "«La mia lista» vale solo per i titoli di questo server")
    con = db()
    try:
        fav = time.time() if body.get("fav") else 0
        if table == "items":
            found = con.execute("SELECT id FROM items WHERE id=? AND kind='movie'", (target,)).fetchone()
            if found:
                set_state(con, [target], fav=fav)
        else:
            found = set_show_fav(con, target, fav)
        con.commit()
        if not found:
            raise HTTPException(404, "Elemento non trovato")
        return {"ok": True}
    finally:
        con.close()


@app.get("/api/movies")
def movies(library: int = 0):
    con = db()
    try:
        return [slim(item_json(r)) for r in con.execute(
            "SELECT * FROM items WHERE kind='movie' AND (?=0 OR library_id=?) "
            "ORDER BY title COLLATE NOCASE", (library, library))]
    finally:
        con.close()


@app.get("/api/collections")
def collections_list():
    """Le saghe: film della stessa serie cinematografica, riuniti da soli."""
    con = db()
    try:
        return [collection_json(con, r) for r in collection_rows(con)]
    finally:
        con.close()


@app.get("/api/collections/{coll_id}")
def collection_detail(coll_id: int):
    if coll_id >= FRIEND_BASE:
        return friend_collection(coll_id)
    con = db()
    try:
        rows = collection_rows(con, coll_id)
        if not rows:
            raise HTTPException(404, "Collezione non trovata")
        d = collection_json(con, rows[0])
        parts = jlist(rows[0]["parts"])
        order = {p["id"]: n for n, p in enumerate(parts)}
        items = con.execute("SELECT * FROM items WHERE collection_id=? AND kind='movie'",
                            (coll_id,)).fetchall()
        # Nell'ordine di uscita al cinema
        items.sort(key=lambda r: (order.get(r["tmdb_id"], len(order)), r["year"] or 9999, r["title"] or ""))
        d["items"] = [item_json(r) for r in items]
        owned = {r["tmdb_id"] for r in items}
        today = time.strftime("%Y-%m-%d")
        d["missing"] = [{"title": p["title"], "year": _year(p["date"], None)} for p in parts
                        if p["id"] not in owned and p.get("date") and p["date"] <= today]
        started = [x for x in d["items"] if x["position"] > 20 and not x["watched"]]
        unwatched = [x for x in d["items"] if not x["watched"]]
        d["up_next"] = started[0] if started else (unwatched[0] if unwatched else d["items"][0])
        return d
    finally:
        con.close()


@app.get("/api/shows")
def shows_list(library: int = 0):
    con = db()
    try:
        return [slim(show_json(con, r)) for r in con.execute(
            "SELECT * FROM shows WHERE (?=0 OR library_id=?) ORDER BY title COLLATE NOCASE",
            (library, library)).fetchall()]
    finally:
        con.close()


@app.get("/api/shows/{show_id}")
def show_detail(show_id: int):
    if show_id >= FRIEND_BASE:
        return friend_show(show_id)
    con = db()
    try:
        s = get_show(con, show_id)
        if not s:
            raise HTTPException(404, "Serie non trovata")
        d = show_json(con, s)
        d["cast"] = people_json(s["people"])
        eps = [item_json(r, s) for r in con.execute(
            "SELECT * FROM items WHERE show_id=? ORDER BY season, episode, path", (show_id,))]
        seasons = {}
        for e in eps:
            seasons.setdefault(e["season"], []).append(e)
        d["seasons"] = [{"season": k, "episodes": v} for k, v in sorted(seasons.items())]
        # Episodio da proporre: quello in corso, altrimenti il primo non visto
        started = [e for e in eps if e["position"] > 20 and not e["watched"]]
        unwatched = [e for e in eps if not e["watched"]]
        up = started[0] if started else (unwatched[0] if unwatched else (eps[0] if eps else None))
        d["up_next"] = up
        return d
    finally:
        con.close()


@app.get("/api/items/{item_id}")
def item_detail(item_id: int):
    if item_id >= FRIEND_BASE:
        return friend_item(item_id)
    con = db()
    try:
        r = get_item(con, item_id)
        show = get_show(con, r["show_id"]) if r["show_id"] else None
        d = item_json(r, show)
        d["cast"] = people_json(r["people"])
        d["collection"] = None
        if r["collection_id"]:
            saga = collection_rows(con, r["collection_id"])
            if saga:
                d["collection"] = {"id": saga[0]["id"], "title": saga_name(saga[0]["name"]),
                                   "count": saga[0]["n"]}
        d["filename"] = Path(r["path"]).name
        d["size"] = r["size"]
        d["vcodec"] = r["vcodec"]
        d["acodec"] = r["acodec"]
        gone = missing_file(r["path"])   # qui si guarda il file vero, non solo la cartella
        d["offline"] = bool(gone)
        if gone:
            d.update(where=gone["where"], disk=gone["disk"], unplugged=gone["unplugged"])
        else:
            d.pop("where", None)
            d.pop("disk", None)
        return d
    finally:
        con.close()


@app.get("/api/play/{item_id}")
def play(item_id: int):
    if item_id >= FRIEND_BASE:
        return friend_play(item_id)
    con = db()
    try:
        r = get_item(con, item_id)
        gone = missing_file(r["path"])
        if gone:   # disco scollegato: si dice quale e dove dovrebbe stare il file
            return JSONResponse({"detail": gone["message"], "missing": gone}, status_code=404)
        if marks_missing(r):
            sigle_now(r)
        out = guest_cap(play_info(con, r), r)
        # Sottotitoli dentro il file, come testo: servono quando il video arriva convertito
        out["esubs"], out["esubs_pending"] = esub_info(r)
        if out["esubs_pending"]:
            esub_prepare(r)
        return out
    finally:
        con.close()


# ---- Qualita' per gli amici (ospiti) -----------------------------------------------
# La decide chi condivide (Francesco 09/12): i video viaggiano sulla sua linea di casa.
# Sopra il tetto il video arriva convertito; sotto, il file com'e'. Vale per gli ospiti
# su questo server, da qualsiasi app guardino.
GUEST_QUALITIES = ("720", "1080", "orig")


def guest_quality():
    q = str(config.get("guest_quality") or "1080")
    return q if q in GUEST_QUALITIES else "1080"


def guest_cap_height(u=None):
    """L'altezza massima per chi chiede (0 = nessun tetto)."""
    u = CURRENT.get() if u is None else u
    if u is None or not u.get("guest"):
        return 0
    q = guest_quality()
    return 0 if q == "orig" else int(q)


def guest_over_cap(r, cap):
    rank = {"SD": 480, "720p": 720, "1080p": 1080, "4K": 2160}
    return bool(cap) and rank.get(quality(r), 2160) > cap


def guest_cap(out, r):
    cap = guest_cap_height()
    if not guest_over_cap(r, cap):
        return out
    out["quality"] = f"{cap}p"
    out["guest_quality"] = str(cap)
    out["orig_ok"] = False
    # Come per gli amici di prima: il browser lo capisce da 'browser_direct', l'app TV
    # prova 'url', trova un file che non e' un video e passa da sola alla conversione
    out.update(browser_direct=False, url="/api/friend/convert", vcodec="h264", bits=8, hdr=False)
    return out


@app.get("/api/marks/{item_id}")
def marks(item_id: int):
    """Le sigle di un episodio (o i titoli di coda di un film): il player le richiede
    se all'avvio non erano pronte."""
    if item_id >= FRIEND_BASE:
        return {"marks_pending": False}
    con = db()
    try:
        return marks_info(get_item(con, item_id))
    finally:
        con.close()


@app.post("/api/progress/{item_id}")
async def progress(item_id: int, request: Request):
    body = await read_json(request)
    pos = float(body.get("position") or 0)
    dur = float(body.get("duration") or 0)
    if item_id >= FRIEND_BASE:
        return await in_thread(friend_progress, item_id, pos, dur, bool(body.get("ended")))
    return save_progress(item_id, pos, dur, bool(body.get("ended")))


def save_progress(item_id, pos, dur, ended=False):
    """Punto di ripresa dell'account (CURRENT); a fine titolo lo segna come visto."""
    con = db()
    try:
        r = get_item(con, item_id)
        dur = dur or (r["duration"] or 0)
        finished = ended or (dur > 0 and pos / dur > 0.93)
        # Arrivati ai titoli di coda l'episodio e' finito (come su Netflix)
        if r["credits_s"] and dur and r["credits_s"] > dur * 0.6 and pos >= r["credits_s"] - 1:
            finished = True
        if finished:
            set_state(con, [item_id], watched=1, position=0, last_played=time.time())
        else:
            set_state(con, [item_id], position=pos, last_played=time.time())
        con.commit()
        show = get_show(con, r["show_id"]) if r["kind"] == "episode" and r["show_id"] else None
        note_playing({"id": r["id"], "kind": r["kind"], "title": r["title"] or "", "year": r["year"],
                      "show": show["title"] if show else "", "show_id": r["show_id"] if show else None,
                      "season": r["season"], "episode": r["episode"], "lib": r["library_id"],
                      # per le statistiche dell'account: id TMDB e generi (della serie, per gli episodi)
                      "tmdb": (show or r)["tmdb_id"], "genres": jlist((show or r)["genres"])},
                     pos, dur, finished)
        return {"ok": True, "watched": finished}
    finally:
        con.close()


# ---- Cosa si sta guardando adesso: gli amici lo vedono accanto al tuo nome ----
# Il player manda il punto di ripresa ogni 10 secondi (anche in pausa): chi non si
# fa sentire da 40 secondi ha smesso. Solo in memoria, mai sul disco.
NOW_SECONDS = 40
now_playing = {}                 # (account, profilo) -> {cosa, quando, posizione}
now_lock = threading.Lock()


def note_playing(what, pos, dur, ended):
    u = CURRENT.get()
    if u is not None and u.get("friend"):
        return
    key = (u["id"], u.get("sid") or u["id"]) if u else (None, None)
    t = time.time()
    with now_lock:
        for k in [k for k, v in now_playing.items() if t - v["t"] > NOW_SECONDS]:
            del now_playing[k]
        if ended:
            now_playing.pop(key, None)
        else:
            old = now_playing.get(key)
            same = old and old["what"].get("id") == what.get("id") and old["what"].get("friend") == what.get("friend")
            # In pausa: il punto di ripresa non si muove tra un giro e l'altro
            paused = bool(same and abs(pos - old["pos"]) < 1)
            now_playing[key] = {"what": what, "t": t, "pos": pos, "dur": dur, "paused": paused,
                                "since": old["since"] if same else t}
    if key[0] is not None:
        activity_push(key[0])


# «Cosa sta guardando» nel servizio account: lo vedono gli amici dell'account, su
# qualsiasi server si guardi (anche gli ospiti qui). Se mostrarlo lo decide l'account
# (Il tuo account → Amici), non questo server. Si manda quando cambia il titolo o la
# pausa, e ogni ACTIVITY_EVERY secondi mentre si guarda (il servizio lo dimentica dopo 90).
ACTIVITY_EVERY = 45
activity_sent = {}               # account -> (firma, quando)


def activity_entries(uid):
    t = time.time()
    with now_lock:
        rows = [v for k, v in now_playing.items() if k[0] == uid and t - v["t"] <= NOW_SECONDS]
    out = []
    for v in sorted(rows, key=lambda v: v["since"]):
        w = v["what"]
        d = {"title": str(w.get("title") or "")[:120], "kind": w.get("kind") if w.get("kind") in ("movie", "episode") else "movie",
             "show": str(w.get("show") or "")[:120], "paused": v["paused"],
             "position": int(v["pos"]), "duration": int(v["dur"] or 0)}
        for k in ("year", "season", "episode", "tmdb"):
            if isinstance(w.get(k), int):
                d[k] = w[k]
        if w.get("genres"):
            d["genres"] = [str(g)[:40] for g in w["genres"][:6]]
        out.append(d)
    return out


def activity_push(uid):
    now = activity_entries(uid)
    sig = json.dumps([[d["title"], d["show"], d.get("season"), d.get("episode"), d["paused"]] for d in now])
    t = time.time()
    last = activity_sent.get(uid)
    if last and last[0] == sig and (not now or t - last[1] < ACTIVITY_EVERY):
        return
    activity_sent[uid] = (sig, t)
    threading.Thread(target=activity_send, args=(uid, now), daemon=True).start()


def activity_send(uid, now):
    cred = server_cred()
    if not cred:
        return
    try:
        cid = cloud_id_of(uid)
        if cid:
            accounts.call("POST", "/server/activity", {"user": cid, "now": now}, cred["secret"])
    except Exception:
        activity_sent.pop(uid, None)            # si riprova al prossimo giro


def watching_now(uid, libs=None):
    """Cosa guardano adesso i profili dell'account uid (None: PC senza account).
    libs: le raccolte che chi chiede puo' aprire (solo per quelle l'id del titolo)."""
    if uid is not None and user_setting(uid, "share_activity") is False:
        return []
    t = time.time()
    out = []
    with now_lock:
        rows = [v for k, v in now_playing.items() if k[0] == uid and t - v["t"] <= NOW_SECONDS]
    rows.sort(key=lambda v: v["since"])
    for v in rows:
        w = v["what"]
        d = {"title": str(w.get("title") or "")[:120], "kind": w.get("kind") if w.get("kind") in ("movie", "episode") else "movie",
             "show": str(w.get("show") or "")[:120], "paused": v["paused"],
             "position": int(v["pos"]), "duration": int(v["dur"] or 0)}
        for k in ("year", "season", "episode"):
            if isinstance(w.get(k), int):
                d[k] = w[k]
        if not w.get("friend") and (libs is None or w.get("lib") in libs):
            d["id"] = w["id"]
            if w.get("show_id"):
                d["show_id"] = w["show_id"]
        out.append(d)
    return out


@app.post("/api/watched/{item_id}")
async def set_watched(item_id: int, request: Request):
    body = await read_json(request)
    if item_id >= FRIEND_BASE:
        return await in_thread(friend_set_watched, item_id, bool(body.get("watched")))
    con = db()
    try:
        get_item(con, item_id)
        if body.get("watched"):
            set_state(con, [item_id], watched=1, position=0)
        else:
            # Non visto: come mai iniziato, sparisce da «Continua a guardare» e
            # non conta piu' come ultimo episodio guardato della serie
            set_state(con, [item_id], watched=0, position=0, last_played=0)
        con.commit()
        return {"ok": True}
    finally:
        con.close()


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
SMALL_SIZES = (342, 780)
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


thumb_slots = threading.Semaphore(2)


@app.get("/api/thumb/{item_id}")
def thumb(item_id: int):
    """Fotogramma del video, usato quando non c'e' una locandina."""
    if item_id >= FRIEND_BASE:
        return friend_thumb(item_id)
    target = IMG / f"thumb_{item_id}.jpg"
    if not target.exists():
        con = db()
        try:
            r = get_item(con, item_id)
        finally:
            con.close()
        # Aprendo una serie con centinaia di episodi partivano decine di ffmpeg insieme:
        # ora due alla volta, a bassa priorita', leggendo solo un fotogramma chiave.
        with thumb_slots:
            for seek in ((r["duration"] or 0) * 0.15, 0):
                if target.exists() and target.stat().st_size > 0:
                    break
                subprocess.run(
                    ["nice", "-n", "15", "ffmpeg", "-v", "error", "-nostdin", "-y", "-threads", "2",
                     "-skip_frame", "nokey", "-ss", f"{seek:.2f}", "-i", r["path"], "-an", "-sn",
                     "-frames:v", "1", "-vf", "scale=640:-2", "-q:v", "4", str(target)],
                    capture_output=True, timeout=120)
    if not target.exists() or target.stat().st_size == 0:
        raise HTTPException(404)
    return FileResponse(target, headers={"Cache-Control": "public, max-age=86400"})


def srt_to_vtt(text):
    text = text.replace("\r\n", "\n").replace("\r", "\n").lstrip("﻿")
    text = re.sub(r"(\d{2}:\d{2}:\d{2}),(\d{3})", r"\1.\2", text)
    return "WEBVTT\n\n" + text


TS = re.compile(r"(\d+):(\d{2}):(\d{2})[.,](\d{3})")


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
        a, b = (int(h) * 3600 + int(m) * 60 + int(s) + int(ms) / 1000 - offset
                for h, m, s, ms in times[:2])
        if b <= 0:
            continue
        values = iter((fmt(max(0, a)), fmt(b)))
        out.append(TS.sub(lambda _m: next(values, _m.group(0)), block, count=2))
    return "\n\n".join(out)


@app.get("/api/subs/{item_id}/{index}")
def subs(item_id: int, index: int, offset: float = 0):
    if item_id >= FRIEND_BASE:
        return friend_subs(item_id, index, offset)
    con = db()
    try:
        r = get_item(con, item_id)
    finally:
        con.close()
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
    if offset > 0:
        text = shift_vtt(text, offset)
    # Quello da internet si puo' cambiare restando allo stesso indirizzo: niente copie vecchie
    return Response(text, media_type="text/vtt; charset=utf-8", headers={"Cache-Control": "no-store"})


# --------------------------------------------------------------------------
# Sottotitoli dentro il file (MKV): testo e PGS dei Blu-ray
# --------------------------------------------------------------------------
# Quando il video arriva convertito (qualita' adattiva, conversione, browser) le tracce
# di sottotitoli del file non viaggiano con lui. Il PC le estrae una volta (una sola
# lettura del file per tutte), le converte in WebVTT e le tiene in data/esubs/<id>/:
# quelle di testo cosi' come sono, quelle a immagini (PGS) lette con tesseract.

ESUBS_DIR = DATA / "esubs"
ESUB_TEXT = {"subrip", "srt", "ass", "ssa", "mov_text", "webvtt", "text"}
ESUB_IMAGE = {"hdmv_pgs_subtitle"}
esub_cache = {}                  # percorso -> tracce di sottotitoli del file
esub_jobs = {}                   # id del titolo -> "in corso" / "errore"
esub_lock = threading.Lock()
esub_pool = concurrent.futures.ThreadPoolExecutor(max_workers=1)
ocr_state = {"tried": False}


def sub_streams(path):
    """Le tracce di sottotitoli del file, nell'ordine di ffmpeg (0:s:N), con il tipo."""
    if path in esub_cache:
        return esub_cache[path]
    out = []
    try:
        raw = subprocess.run(
            ["ffprobe", "-v", "error", "-select_streams", "s", "-show_entries",
             "stream=codec_name:stream_tags=language,title:stream_disposition=forced", "-of", "json", path],
            capture_output=True, text=True, timeout=30).stdout
        for i, st in enumerate(json.loads(raw).get("streams", [])):
            codec = st.get("codec_name") or ""
            kind = "text" if codec in ESUB_TEXT else "image" if codec in ESUB_IMAGE else ""
            tags = st.get("tags") or {}
            out.append({"n": i, "codec": codec, "kind": kind, "lang": (tags.get("language") or "").lower(),
                        "title": tags.get("title") or "",
                        "forced": bool((st.get("disposition") or {}).get("forced"))
                        or "forced" in (tags.get("title") or "").lower()})
    except Exception:
        return out
    if len(esub_cache) > 500:
        esub_cache.clear()
    esub_cache[path] = out
    return out


def esub_dir(item_id):
    return ESUBS_DIR / str(int(item_id))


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
    if not pgs:
        return False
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
    return [t for t in sub_streams(r["path"]) if t["kind"] == "text" or (t["kind"] == "image" and ocr)]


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
    con = db()
    try:
        r = get_item(con, item_id)
    finally:
        con.close()
    subs, pending = esub_info(r)
    if pending:
        esub_prepare(r)
    return {"subs": subs, "pending": pending}


@app.get("/api/esubs/{item_id}/{n}")
def esubs_file(item_id: int, n: int, offset: float = 0):
    con = db()
    try:
        r = get_item(con, item_id)
    finally:
        con.close()
    f = esub_ready(r).get(n)
    if not f:
        raise HTTPException(404, "Sottotitoli non ancora pronti")
    text = f.read_text(encoding="utf-8", errors="replace")
    if offset > 0:
        text = shift_vtt(text, offset)
    return Response(text, media_type="text/vtt; charset=utf-8", headers={"Cache-Control": "no-store"})


# --------------------------------------------------------------------------
# Sottotitoli da internet (Subdl + OpenSubtitles)
# --------------------------------------------------------------------------
# Nessuno deve crearsi una chiave: il servizio account passa a ogni server le
# chiavi comuni (segreti SUBDL_KEY e OPENSUBTITLES_KEY del Worker, insieme a
# quella TMDB). Subdl (piano gratuito): 2000 ricerche e 50 download al giorno in
# tutto, con la chiave; OpenSubtitles senza account: 5 download al giorno per casa.
# Chi vuole puo' ancora mettere un proprio account OpenSubtitles (piu' download). Il sottotitolo scelto finisce in data/subs/<id>/<lingua>.srt
# e da li' lo vedono tutti i dispositivi (e gli amici).

OS_API = "https://api.opensubtitles.com/api/v1"
OS_UA = "BunkerPlex v1.0"
OS_LANGS = ["it", "en", "es", "fr", "de"]
os_sessions = {}                   # nome utente OpenSubtitles -> {token, base, at}
os_lock = threading.Lock()

SUBDL_API = "https://api.subdl.com/api/v1/subtitles"
SUBDL_DL = "https://dl.subdl.com"
FORCED_RE = re.compile(r"forced|forzat|foreign.?parts", re.I)
# I risultati di Subdl non hanno un numero: se ne fa uno (le app mandano file_id come
# numero) e si ricorda a cosa corrisponde, fino al download.
SUBDL_BASE_ID = 9_000_000_000_000
subs_refs = {}                     # file_id -> {"src", "url", "forced", "at"} (anche OpenSubtitles)
subs_refs_lock = threading.Lock()
subs_shared_asked = [0.0]          # ultima volta che si sono chieste le chiavi comuni
SUBS_NAMES = {"subdl": "Subdl", "opensubtitles": "OpenSubtitles"}
quota_cache = {}                   # "subdl" / "os:<utente>" -> (quando, {remaining, limit, ...})
quota_lock = threading.Lock()


class SubsError(Exception):
    pass


def os_own_conf():
    """Chiave e account OpenSubtitles propri: dell'account che fa la richiesta o del PC."""
    u = CURRENT.get()
    c = (user_setting(u["id"], "opensubtitles") if u else None) or config.get("opensubtitles") or {}
    return {"key": (c.get("key") or os.environ.get("OPENSUBTITLES_API_KEY", "")).strip(),
            "user": (c.get("user") or "").strip(), "password": c.get("password") or ""}


def os_conf():
    """La chiave propria se c'e', se no quella comune del servizio (download senza account)."""
    c = os_own_conf()
    if not c["key"]:          # anche un account senza chiave propria va bene con quella comune
        c["key"] = (config.get("os_shared") or "").strip()
    return c


def subdl_key():
    return (os.environ.get("SUBDL_API_KEY", "") or config.get("subdl_shared") or "").strip()


def subs_available():
    return bool(subdl_key() or os_conf()["key"])


def os_call(method, path, params=None, body=None, conf=None, token="", base=""):
    conf = conf or os_conf()
    if not conf["key"]:
        raise SubsError("OpenSubtitles non e' disponibile in questo momento")
    url = (f"https://{base}/api/v1" if base else OS_API) + path
    if params:   # OpenSubtitles vuole i parametri in ordine alfabetico (se no reindirizza)
        url += "?" + urllib.parse.urlencode(sorted((k, str(v)) for k, v in params.items()))
    headers = {"Api-Key": conf["key"], "User-Agent": OS_UA, "Accept": "application/json"}
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    if token:
        headers["Authorization"] = "Bearer " + token
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return json.load(r)
    except urllib.error.HTTPError as ex:
        try:
            detail = json.loads(ex.read().decode("utf-8", "replace"))
            msg = detail.get("message") or detail.get("error") or ""
        except Exception:
            msg = ""
        if ex.code in (401, 403):
            msg = ("chiave API o account non validi (controllali in Impostazioni)"
                   if os_own_conf()["key"] else "servizio non disponibile in questo momento")
        if ex.code in (406, 429) and not msg:
            msg = "limite di download di oggi raggiunto"
        raise SubsError(f"OpenSubtitles: {msg or 'errore ' + str(ex.code)}")
    except Exception:
        raise SubsError("Non riesco a contattare OpenSubtitles: controlla la connessione del PC")


def os_login(conf=None, force=False):
    """Token dell'account (se ci sono nome e password), ricordato per 12 ore."""
    conf = conf or os_conf()
    if not conf["user"] or not conf["password"]:
        return "", ""
    with os_lock:
        # Un accesso per ogni account OpenSubtitles (sullo stesso PC ce ne possono essere piu')
        sess = os_sessions.setdefault(conf["user"].lower(), {"token": "", "base": "", "at": 0.0})
        if not force and sess["token"] and time.time() - sess["at"] < 12 * 3600:
            return sess["token"], sess["base"]
        res = os_call("POST", "/login", body={"username": conf["user"], "password": conf["password"]}, conf=conf)
        base = (res.get("base_url") or "").strip().strip("/")
        base = re.sub(r"^https?://", "", base).split("/")[0]
        sess.update(token=res.get("token") or "", base=base, at=time.time())
        return sess["token"], sess["base"]


def os_hash(path):
    """Impronta di OpenSubtitles: dimensione + somma dei primi e ultimi 64 KB."""
    try:
        size = os.path.getsize(path)
        if size < 65536 * 2:
            return ""
        h = size
        with open(path, "rb") as f:
            for at in (0, size - 65536):
                f.seek(at)
                for (v,) in struct.iter_unpack("<Q", f.read(65536)):
                    h = (h + v) & 0xFFFFFFFFFFFFFFFF
        return f"{h:016x}"
    except OSError:
        return ""


def os_lang(code):
    code = (code or "").lower()
    return {"pt-pt": "pt", "pt-br": "pt", "ze": "zh", "zh-cn": "zh", "zh-tw": "zh"}.get(code, code)[:3]


def os_search(r, show, want):
    """Sottotitoli su OpenSubtitles (prima quelli fatti per questo file, dall'impronta)."""
    params = {"languages": ",".join(sorted(want))}
    if r["kind"] == "episode":
        if show and show["tmdb_id"]:
            params["parent_tmdb_id"] = show["tmdb_id"]
        else:
            params["query"] = (show["title"] if show else r["title"]) or Path(r["path"]).stem
        params["season_number"] = r["season"] or 0
        params["episode_number"] = r["episode"] or 0
    elif r["tmdb_id"]:
        params["tmdb_id"] = r["tmdb_id"]
    else:
        params["query"] = r["title"] or Path(r["path"]).stem
        if r["year"]:
            params["year"] = r["year"]
    mh = os_hash(r["path"])
    found = os_call("GET", "/subtitles", dict(params, moviehash=mh) if mh else params).get("data") or []
    if not found and mh:
        found = os_call("GET", "/subtitles", params).get("data") or []
    out = []
    for s in found:
        a = s.get("attributes") or {}
        files = a.get("files") or []
        if not files or not files[0].get("file_id"):
            continue
        lang = os_lang(a.get("language"))
        forced = bool(a.get("foreign_parts_only")) or bool(FORCED_RE.search(a.get("release") or ""))
        subs_remember(files[0]["file_id"], "opensubtitles", forced=forced)
        out.append({
            "file_id": files[0]["file_id"], "lang": lang, "src": "opensubtitles", "forced": forced,
            "release": (a.get("release") or files[0].get("file_name") or "").strip()[:120],
            "downloads": a.get("download_count") or 0,
            "match": bool(a.get("moviehash_match")),
            "hi": bool(a.get("hearing_impaired")),
            "machine": bool(a.get("machine_translated") or a.get("ai_translated")),
            "trusted": bool(a.get("from_trusted"))})
    return out


def subs_remember(fid, src, url="", forced=False):
    with subs_refs_lock:
        if len(subs_refs) > 5000:            # si tengono solo le ricerche recenti
            for k in sorted(subs_refs, key=lambda k: subs_refs[k]["at"])[:2500]:
                subs_refs.pop(k, None)
        subs_refs[fid] = {"src": src, "url": url, "forced": forced, "at": time.time()}


def subs_norm(name):
    """Nome di file/release ridotto all'osso, per capire se e' proprio questa versione."""
    name = re.sub(r"\.(mkv|mp4|avi|m4v|ts|srt|sub|zip)$", "", (name or "").lower())
    return re.sub(r"[^a-z0-9]+", "", name)


def subdl_call(params):
    key = subdl_key()
    if not key:
        raise SubsError("Subdl non e' disponibile in questo momento")
    q = dict(params, api_key=key, subs_per_page=30)
    req = urllib.request.Request(SUBDL_API + "?" + urllib.parse.urlencode(q),
                                 headers={"User-Agent": OS_UA, "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            res = json.load(resp)
    except urllib.error.HTTPError as ex:
        if ex.code == 429:
            raise SubsError("Subdl: troppe ricerche oggi, riprova piu' tardi")
        raise SubsError(f"Subdl: errore {ex.code}")
    except Exception:
        raise SubsError("Non riesco a contattare Subdl: controlla la connessione del PC")
    if not isinstance(res, dict):
        return []
    if res.get("status") is False:
        err = str(res.get("error") or "")
        if "find" in err.lower() or "not found" in err.lower():
            return []                      # «can't find movie or tv»: niente, non e' un errore
        raise SubsError("Subdl: " + (err[:120] or "ricerca non riuscita"))
    return res.get("subtitles") or []


def subdl_search(r, show, want):
    """Sottotitoli su Subdl, dall'id TMDB/IMDb (o dal titolo) e dalla puntata."""
    base = {"languages": ",".join(l.upper() for l in want)}
    ep = r["kind"] == "episode"
    src = show if ep and show else r
    if src["imdb_id"]:
        base["imdb_id"] = src["imdb_id"]
    elif src["tmdb_id"]:
        base["tmdb_id"] = src["tmdb_id"]
    else:
        base["film_name"] = re.sub(r"""[<>{}\[\]'"`´’;\\/]""", " ",
                                   (src["original_title"] or src["title"] or Path(r["path"]).stem)).strip()
        if not ep and r["year"]:
            base["year"] = r["year"]
    if ep:
        base.update(type="tv", season_number=r["season"] or 0, episode_number=r["episode"] or 0)
    else:
        base["type"] = "movie"
    items = subdl_call(base)
    mine = subs_norm(Path(r["path"]).name)
    out = []
    for it in items:
        # Il link arriva con la chiave dentro: la si toglie, al download va nell'intestazione
        url = str(it.get("url") or "").split("?")[0]
        if not re.fullmatch(r"/subtitle/[\w\-]+\.zip", url):
            continue
        if ep:
            # Pacchetti di stagione: si apre lo zip e si prende la puntata (subs_fetch_subdl)
            if str(it.get("season") or r["season"] or 0) != str(r["season"] or 0):
                continue
            if not it.get("full_season") and str(it.get("episode") or "") not in ("", str(r["episode"])):
                continue
        lang = os_lang(str(it.get("language") or it.get("lang") or ""))[:2]
        if lang not in want:
            continue
        releases = [x for x in (it.get("releases") or []) if isinstance(x, str)]
        release = (it.get("release_name") or (releases[0] if releases else "") or it.get("name") or "")
        fid = SUBDL_BASE_ID + (zlib.crc32(url.encode()) & 0xFFFFFFFF)
        forced = bool(FORCED_RE.search(" ".join([str(release), str(it.get("name") or "")] + releases)))
        subs_remember(fid, "subdl", url, forced)
        out.append({
            "file_id": fid, "lang": lang, "src": "subdl", "forced": forced,
            "pack": bool(ep and it.get("full_season")),
            "release": str(release).strip()[:120], "downloads": 0,
            "match": bool(mine) and any(subs_norm(x) == mine for x in releases + [release]),
            "hi": bool(it.get("hi")), "machine": bool(it.get("ai_translated")), "trusted": False})
    return out


def quota_get(key, fetch, ttl=90, force=False):
    with quota_lock:
        hit = quota_cache.get(key)
    if hit and not force and time.time() - hit[0] < ttl:
        return hit[1]
    try:
        val = fetch()
    except Exception:
        val = hit[1] if hit else None
    with quota_lock:
        quota_cache[key] = (time.time(), val)
    return val


def quota_set(key, **kw):
    """Aggiorna il conto dopo un download, senza richiederlo al sito."""
    with quota_lock:
        hit = quota_cache.get(key)
        if hit and hit[1]:
            hit[1].update(kw)


def subdl_quota(force=False):
    """Download Subdl rimasti oggi a tutti (chiave comune): da /api/v1/me."""
    key = subdl_key()
    if not key:
        return None

    def fetch():
        req = urllib.request.Request("https://api.subdl.com/api/v1/me?" + urllib.parse.urlencode({"api_key": key}),
                                     headers={"User-Agent": OS_UA, "Accept": "application/json"})
        with urllib.request.urlopen(req, timeout=10) as resp:
            d = ((json.load(resp).get("apiAccount") or {}).get("downloads") or {})
        lim = int(d.get("limit") or 0)
        left = d.get("remaining")
        left = int(left) if left is not None else max(0, lim - int(d.get("today") or 0))
        return {"remaining": left, "limit": lim, "shared": True}
    return quota_get("subdl", fetch, force=force)


def os_quota(force=False):
    """Download OpenSubtitles rimasti oggi: dell'account proprio se c'e', se no della
    casa (senza account: 5 al giorno per indirizzo, si sa dopo il primo download)."""
    conf = os_conf()
    if not conf["key"]:
        return None
    if not (conf["user"] and conf["password"]):
        with quota_lock:
            hit = quota_cache.get("os:")
        day = time.strftime("%Y-%m-%d", time.gmtime())
        if hit and hit[1] and hit[1].get("day") == day:
            return dict(hit[1])
        return {"remaining": None, "limit": 5, "account": False}

    def fetch():
        token, base = os_login(conf)
        d = os_call("GET", "/infos/user", conf=conf, token=token, base=base).get("data") or {}
        return {"remaining": int(d.get("remaining_downloads") or 0),
                "limit": int(d.get("allowed_downloads") or 0), "account": True}
    return quota_get("os:" + conf["user"].lower(), fetch, force=force)


def subs_quota_all(force=False):
    out = {}
    for name, fn in (("subdl", subdl_quota), ("opensubtitles", os_quota)):
        q = fn(force)
        if q is not None:
            q = dict(q, name=SUBS_NAMES[name])
            q.pop("day", None)
        out[name] = q
    return out


@app.get("/api/subs-online-quota")
def subs_online_quota():
    """Quanti sottotitoli si possono ancora scaricare oggi, per sito (Impostazioni)."""
    q = subs_quota_all()
    return {"ok": True, "quota": q, "own": bool(os_own_conf()["user"] or os_own_conf()["key"]),
            "resets": "01:00"}


@app.get("/api/subs-online/{item_id}")
def subs_online_search(item_id: int, langs: str = ""):
    """Sottotitoli disponibili su internet per questo video (Subdl e OpenSubtitles
    insieme), i piu' adatti prima."""
    if item_id >= FRIEND_BASE:
        return {"ok": False, "error": "Si scaricano solo per i video di questo PC: chiedilo al proprietario"}
    con = db()
    try:
        r = get_item(con, item_id)
        show = get_show(con, r["show_id"]) if r["show_id"] else None
    finally:
        con.close()
    want = [x for x in (langs or ",".join(OS_LANGS[:2])).lower().split(",") if x in OS_LANGS] or OS_LANGS[:2]
    # Chiave comune Subdl non ancora arrivata (si chiede ogni 6 ore): la si chiede adesso,
    # al massimo ogni 10 minuti, cosi' una chiave nuova vale subito
    if not subdl_key() and time.time() - subs_shared_asked[0] > 600:
        subs_shared_asked[0] = time.time()
        tmdb_shared_refresh()
    jobs = []
    if subdl_key():
        jobs.append(subdl_search)
    if os_conf()["key"]:
        jobs.append(os_search)
    if not jobs:
        return {"ok": False, "error": "Sottotitoli da internet non disponibili in questo momento: riprova piu' tardi"}
    out, errors, sources = [], [], []
    quota = {}
    with concurrent.futures.ThreadPoolExecutor(len(jobs) + 1) as ex:
        # Ogni ricerca col contesto di chi chiede (CURRENT): l'account OpenSubtitles e' suo
        qf = ex.submit(contextvars.copy_context().run, subs_quota_all)
        for j, fut in [(j, ex.submit(contextvars.copy_context().run, j, r, show, want)) for j in jobs]:
            src = "subdl" if j is subdl_search else "opensubtitles"
            st = {"src": src, "name": SUBS_NAMES[src], "ok": True, "error": "", "count": 0}
            try:
                found = fut.result()
                st["count"] = len(found)
                out += found
            except SubsError as e:
                st.update(ok=False, error=str(e))
                errors.append(str(e))
            except Exception as e:           # una fonte rotta non deve fermare l'altra
                print("Sottotitoli da internet:", repr(e), flush=True)
                st.update(ok=False, error="Ricerca non riuscita")
                errors.append("Ricerca non riuscita")
            sources.append(st)
        try:
            quota = qf.result()
        except Exception:
            quota = {}
    for st in sources:
        q = quota.get(st["src"]) or {}
        st["remaining"], st["limit"] = q.get("remaining"), q.get("limit")
        st["account"] = bool(q.get("account"))
    # Subdl senza download rimasti oggi: i suoi risultati non si possono prendere
    if (quota.get("subdl") or {}).get("remaining") == 0:
        out = [x for x in out if x["src"] != "subdl"]
        for st in sources:
            if st["src"] == "subdl":
                st.update(ok=False, error="Subdl: download di oggi finiti per tutti")
                errors.append(st["error"])
    if not out and errors:
        return {"ok": False, "error": errors[0], "sources": sources}
    for x in out:
        x["language"] = LANGS.get(x["lang"], x["lang"].upper()) + (" · forzati" if x["forced"] else "")
        x["source"] = SUBS_NAMES[x["src"]]
        x["downloads_known"] = x["src"] == "opensubtitles"
        if x["forced"] and not FORCED_RE.search(x["release"]):
            x["release"] = ("Forzati · " + x["release"])[:120]   # le app mostrano la release
    # Lingua scelta (italiano prima), i forzati (solo cartelli e parti in altra lingua)
    # dopo i completi, poi dai piu' scaricati ai meno (Subdl non dice quanti: in fondo)
    order = {l: i for i, l in enumerate(want)}
    out.sort(key=lambda x: (order.get(x["lang"], 99), x["forced"],
                            -(x["downloads"] if x["downloads_known"] else -1),
                            not x["match"], x["machine"], x.get("pack", False)))
    out = out[:50]
    # Quelli gia' scaricati per questo video: segnati «in uso», per cambiarli con un altro
    used = online_meta(item_id)
    for x in out:
        slot = x["lang"] + (".forced" if x["forced"] else "")
        x["current"] = (used.get(slot) or {}).get("file_id") == x["file_id"]
    return {"ok": True, "results": out, "langs": want, "sources": sources,
            "downloaded": sorted({k.split(".")[0] for k in used})}


def subs_fetch_os(file_id):
    """Testo del sottotitolo da OpenSubtitles (e quanti download restano oggi)."""
    conf = os_conf()
    token, base = os_login(conf)
    try:
        res = os_call("POST", "/download", body={"file_id": file_id}, conf=conf, token=token, base=base)
    except SubsError:
        if not token:
            raise
        token, base = os_login(conf, force=True)    # token scaduto: si rientra una volta
        res = os_call("POST", "/download", body={"file_id": file_id}, conf=conf, token=token, base=base)
    link = res.get("link")
    if not link or not link.startswith("https://"):
        raise SubsError("OpenSubtitles: " + (res.get("message") or "download non riuscito"))
    try:
        req = urllib.request.Request(link, headers={"User-Agent": OS_UA})
        with urllib.request.urlopen(req, timeout=30) as resp:
            raw = resp.read(5_000_000)
    except Exception:
        raise SubsError("Il file del sottotitolo non e' arrivato: riprova")
    if raw[:2] == b"\x1f\x8b":
        try:
            raw = gzip.decompress(raw)
        except Exception:
            raise SubsError("Il file scaricato e' rovinato: riprova")
    return raw, res.get("remaining")


def subs_fetch_subdl(ref, episode=None):
    """Testo del sottotitolo da Subdl: arriva in uno zip, si prende il .srt giusto."""
    try:
        # Senza chiave Subdl non da' piu' i file: si scarica con quella comune
        req = urllib.request.Request(SUBDL_DL + ref["url"],
                                     headers={"User-Agent": OS_UA, "x-api-key": subdl_key()})
        with urllib.request.urlopen(req, timeout=30) as resp:
            raw = resp.read(20_000_000)
    except urllib.error.HTTPError as ex:
        if ex.code in (402, 403, 429):
            raise SubsError("Subdl: download di oggi finiti, prova uno di OpenSubtitles o riprova domani")
        raise SubsError("Il file del sottotitolo non e' arrivato: riprova")
    except Exception:
        raise SubsError("Il file del sottotitolo non e' arrivato: riprova")
    if raw[:4] != b"PK\x03\x04":
        if b"-->" in raw[:4000]:
            return raw                     # gia' un .srt
        raise SubsError("Questo sottotitolo e' in un formato che non so aprire: scegline un altro")
    try:
        with zipfile.ZipFile(io.BytesIO(raw)) as z:
            names = [n for n in z.namelist() if n.lower().endswith((".srt", ".vtt")) and not n.endswith("/")]
            if not names:
                raise SubsError("Nello zip non c'e' un sottotitolo che so leggere: scegline un altro")
            if episode and len(names) > 1:
                # Pacchetto di stagione: il file della puntata (S01E02, 1x02, E02, Ep 2)
                pat = re.compile(rf"(?:(?<=\d)e|(?<=\d)x|(?<![a-z])ep?\.?\s?)0*{int(episode)}(?!\d)", re.I)
                names = [n for n in names if pat.search(Path(n).name)]
                if not names:
                    raise SubsError("In questo pacchetto non trovo la puntata: scegline un altro")
            names.sort(key=lambda n: -z.getinfo(n).file_size)
            return z.read(names[0])[:5_000_000]
    except zipfile.BadZipFile:
        raise SubsError("Il file scaricato e' rovinato: riprova")


def online_meta(item_id):
    """Lingua -> {file_id, release} dei sottotitoli scaricati per questo video."""
    out = {}
    try:
        for f in (SUBS_DIR / str(int(item_id))).glob("*.json"):
            try:
                m = json.loads(f.read_text("utf-8"))
            except (OSError, ValueError):
                continue
            if isinstance(m, dict):
                out[f.stem] = m
    except OSError:
        pass
    return out


@app.post("/api/subs-online/{item_id}")
async def subs_online_get(item_id: int, request: Request):
    """Scarica il sottotitolo scelto e lo mette tra quelli del video
    (sostituisce quello gia' scaricato nella stessa lingua)."""
    body = await read_json(request)
    try:
        file_id = int(body.get("file_id") or 0)
    except (TypeError, ValueError):
        file_id = 0
    lang = re.sub(r"[^a-z]", "", str(body.get("lang") or "").lower())[:3] or "xx"
    release = str(body.get("release") or "")[:120]
    if body.get("remove"):
        return await asyncio.to_thread(subs_online_remove, item_id, lang)
    if item_id >= FRIEND_BASE or file_id <= 0:
        return {"ok": False, "error": "Richiesta non valida"}

    with subs_refs_lock:
        ref = subs_refs.get(file_id)
    # I forzati stanno accanto ai completi della stessa lingua (it.srt e it.forced.srt)
    slot = lang + (".forced" if ref and ref.get("forced") else "")

    def work():
        remaining = None
        if file_id >= SUBDL_BASE_ID:
            if not ref:
                raise SubsError("Rifai la ricerca e scegli di nuovo il sottotitolo")
            con = db()
            try:
                episode = get_item(con, item_id)["episode"]
            finally:
                con.close()
            raw = subs_fetch_subdl(ref, episode)
            q = subdl_quota(force=True)
            remaining = q.get("remaining") if q else None
        else:
            raw, remaining = subs_fetch_os(file_id)
            if isinstance(remaining, int):
                conf = os_conf()
                if conf["user"] and conf["password"]:
                    quota_set("os:" + conf["user"].lower(), remaining=remaining)
                else:
                    with quota_lock:
                        quota_cache["os:"] = (time.time(), {"remaining": remaining, "limit": 5, "account": False,
                                                            "day": time.strftime("%Y-%m-%d", time.gmtime())})
        try:
            text = raw.decode("utf-8-sig")
        except UnicodeDecodeError:
            text = raw.decode("cp1252", errors="replace")
        text = text.replace("\r\n", "\n").replace("\r", "\n")
        if "-->" not in text:
            raise SubsError("Il file scaricato non sembra un sottotitolo")
        ext = ".vtt" if text.lstrip().startswith("WEBVTT") else ".srt"
        folder = SUBS_DIR / str(item_id)
        folder.mkdir(parents=True, exist_ok=True)
        for old in subs_slot_files(folder, slot):
            old.unlink()
        tmp = folder / (slot + ext + ".tmp")
        tmp.write_text(text, "utf-8")
        os.replace(tmp, folder / (slot + ext))
        (folder / (slot + ".json")).write_text(
            json.dumps({"file_id": file_id, "release": release}), "utf-8")
        return remaining

    try:
        remaining = await asyncio.to_thread(work)
    except SubsError as ex:
        return {"ok": False, "error": str(ex)}
    except OSError:
        return {"ok": False, "error": "Non riesco a salvare il sottotitolo nella cartella del catalogo"}
    con = db()
    try:
        info = play_info(con, get_item(con, item_id))
    finally:
        con.close()
    index = next((i for i, s in enumerate(info["subs"]) if s["online"] and s["lang"] == lang[:2]
                  and s["forced"] == slot.endswith(".forced")),
                 len(info["subs"]) - 1)
    return {"ok": True, "subs": info["subs"], "index": index,
            "remaining": remaining if isinstance(remaining, int) else None,
            "source": "Subdl" if file_id >= SUBDL_BASE_ID else "OpenSubtitles"}


def subs_slot_files(folder, slot):
    """I file di un posto (it = completi, it.forced = forzati): sottotitolo e scheda."""
    try:
        return [f for f in folder.iterdir()
                if f.name.startswith(slot + ".") and f.name[len(slot) + 1:] in ("srt", "vtt", "json")]
    except OSError:
        return []


def subs_online_remove(item_id: int, lang: str = ""):
    """Toglie il sottotitolo scaricato da internet in quella lingua (sbagliato o non serve)."""
    lang = re.sub(r"[^a-z]", "", lang.lower())[:3]
    if item_id >= FRIEND_BASE or not lang or lang == "xx":
        return {"ok": False, "error": "Richiesta non valida"}
    folder = SUBS_DIR / str(item_id)
    try:
        for old in subs_slot_files(folder, lang) + subs_slot_files(folder, lang + ".forced"):
            old.unlink()
    except OSError:
        return {"ok": False, "error": "Non riesco a togliere il sottotitolo"}
    con = db()
    try:
        info = play_info(con, get_item(con, item_id))
    finally:
        con.close()
    return {"ok": True, "subs": info["subs"]}


@app.post("/api/settings/opensubtitles")
async def save_opensubtitles(request: Request):
    """Salva chiave (e, se ci sono, nome e password) dopo averle provate."""
    body = await read_json(request)
    old = os_own_conf()
    shared = (config.get("os_shared") or "").strip()
    conf = {"key": (body.get("key") or "").strip() or old["key"],
            "user": (body.get("user") or "").strip(),
            "password": body.get("password") or ""}
    if body.get("remove"):
        conf = {"key": "", "user": "", "password": ""}
    elif not conf["key"] and not shared:
        raise HTTPException(400, "Incolla la chiave API di OpenSubtitles")
    elif not conf["key"] and not conf["user"]:
        raise HTTPException(400, "Scrivi nome utente e password del tuo account OpenSubtitles")
    elif conf["user"] and not conf["password"] and conf["user"] == old["user"]:
        conf["password"] = old["password"]      # nome invariato e password lasciata vuota: si tiene
    if not body.get("remove"):
        # Senza chiave propria l'account si prova (e poi si usa) con la chiave comune
        test = dict(conf, key=conf["key"] or shared)
        try:
            if test["user"] and test["password"]:
                await asyncio.to_thread(os_login, test, True)
            else:
                await asyncio.to_thread(os_call, "GET", "/infos/formats", None, None, test)
        except SubsError as ex:
            raise HTTPException(400, str(ex))
    u = CURRENT.get()
    if u is not None:             # nell'account: arriva su tutti i PC dove entri
        put_user_setting(u["id"], "opensubtitles", conf)
    else:
        with config_lock:
            config["opensubtitles"] = conf
            save_config()
    with os_lock:
        if conf["user"]:
            os_sessions.pop(conf["user"].lower(), None)
    return {"ok": True}


@app.api_route("/api/stream/{item_id}", methods=["GET", "HEAD"])
def stream(item_id: int, request: Request):
    """File originale, con supporto Range (serve per andare avanti/indietro)."""
    if item_id >= FRIEND_BASE:
        return friend_stream(item_id, request)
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


CHANNELS = {1: "mono", 2: "stereo", 6: "5.1", 7: "6.1", 8: "7.1"}
tracks_cache = {}


def audio_tracks(path):
    """Le tracce audio del file, nell'ordine in cui le conta ffmpeg (0:a:N)."""
    if path in tracks_cache:
        return tracks_cache[path]
    out = []
    try:
        raw = subprocess.run(
            ["ffprobe", "-v", "error", "-select_streams", "a", "-show_entries",
             "stream=codec_name,channels,channel_layout:stream_tags=language,title", "-of", "json", path],
            capture_output=True, text=True, timeout=30).stdout
        for i, s in enumerate(json.loads(raw).get("streams", [])):
            tags = s.get("tags") or {}
            code = (tags.get("language") or "").lower()
            name = LANGS.get(code) or (code.upper() if code and code != "und" else f"Traccia {i + 1}")
            detail = " ".join(x for x in ((s.get("codec_name") or "").upper(),
                                          CHANNELS.get(s.get("channels") or 0, "")) if x)
            out.append({"index": i, "lang": code, "codec": s.get("codec_name") or "",
                        "channels": s.get("channels") or 0, "layout": s.get("channel_layout") or "",
                        "label": name + (f" · {detail}" if detail else ""),
                        "title": tags.get("title") or ""})
    except Exception:
        return out          # non si ricorda un errore: il disco potrebbe tornare
    if len(tracks_cache) > 500:
        tracks_cache.clear()
    tracks_cache[path] = out
    return out


@app.get("/api/tracks/{item_id}")
def tracks(item_id: int):
    """Tracce audio tra cui scegliere nel player (lingua)."""
    if item_id >= FRIEND_BASE:
        return friend_tracks(item_id)
    con = db()
    try:
        r = get_item(con, item_id)
    finally:
        con.close()
    return {"audio": audio_tracks(r["path"]), "vcodec": r["vcodec"] or "", "acodec": r["acodec"] or "",
            "width": r["width"] or 0, "height": r["height"] or 0, "size": r["size"] or 0}


hdr_cache = {}


def is_hdr(path):
    """True se il video e' HDR (HDR10, HDR10+, Dolby Vision con base HDR10, HLG).
    Si controlla una volta sola per file: a ogni salto la conversione riparte
    e rileggere il file ogni volta allungava l'attesa."""
    if path not in hdr_cache:
        if len(hdr_cache) > 500:
            hdr_cache.clear()
        hdr_cache[path] = _is_hdr(path)
    return hdr_cache[path]


def _is_hdr(path):
    try:
        out = subprocess.run(
            ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
             "stream=color_transfer", "-of", "csv=p=0", path],
            capture_output=True, text=True, timeout=30).stdout
        return any(t in out for t in ("smpte2084", "arib-std-b67"))
    except Exception:
        return False


# Un PC con pochi processori non regge la ricodifica a 1080p: si scende a 720p
# con il profilo piu' leggero che esiste.
CORES = os.cpu_count() or 4
SLOW_PC = CORES <= 4


def transcode_plan(r, vcopy=False):
    """Come convertire spendendo meno processore possibile.
    La parte pesante e' ricodificare il video: si evita ogni volta che si puo'.
    - Video H.264 normale: si copia sempre cosi' com'e'.
    - 'vcopy': il dispositivo ha detto di saper decodificare il video originale
      (es. H.265 4K HDR) e gli serve solo un altro contenitore o un altro audio:
      si copia, quindi la qualita' resta quella del file, HDR compreso.
    L'audio lo sceglie audio_plan.
    Restituisce (argomenti video, True se il video viene ricodificato)."""
    vcodec, pix = r["vcodec"] or "", r["pix"] or ""
    if vcodec == "h264" and pix in ("yuv420p", "yuvj420p"):
        vargs, heavy = ["-c:v", "copy"], False
    elif vcopy and vcodec == "hevc":
        vargs, heavy = ["-c:v", "copy", "-tag:v", "hvc1"], False
    elif vcopy and vcodec in ("h264", "av1", "vp9"):
        vargs, heavy = ["-c:v", "copy"], False
    else:
        hdr = "10" in pix and is_hdr(r["path"])
        # La conversione dei colori HDR raddoppia il lavoro: a 1080p solo sui PC potenti,
        # a 720p su quelli medi; su quelli lenti si rinuncia (colori spenti ma niente scatti).
        height = 720 if SLOW_PC or (hdr and CORES < 12) else 1080
        # Prima si rimpicciolisce (mai oltre 1080p), poi si lavora sul fotogramma piccolo.
        chain = f"scale=-2:min({height}\\,ih):flags=fast_bilinear"
        if hdr and not SLOW_PC:
            # HDR -> schermo normale: senza questa conversione i colori escono
            # grigi e slavati. Si fa dopo aver rimpicciolito, cosi' costa meno.
            chain += (",zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,"
                      "tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv")
        vargs, heavy = ["-c:v", "libx264", "-preset", "ultrafast" if SLOW_PC else "superfast",
                        "-crf", "23" if SLOW_PC else "21", "-vf", chain + ",format=yuv420p",
                        "-g", "96", "-sc_threshold", "0"], True
    return vargs, heavy


# Che audio vuole chi chiede la conversione ('aout'):
#   ""     browser e app TV vecchie: stereo AAC (l'AAC originale si copia).
#   "tv"   app TV: l'audio che la TV legge (AAC, AC3, E-AC3, Atmos compreso) si copia
#          cosi' com'e'; DTS, TrueHD e il resto diventano AC3 5.1, il Dolby che ogni
#          TV passa alla soundbar. Prima diventava stereo: niente surround e niente bassi.
#   "ac3"  app TV a cui l'audio originale non e' andato: si converte sempre (AC3 5.1).
#   "aac"  app TV che non legge neanche l'AC3: AAC, fino a 5.1.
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
        return sync + ["-c:a", "aac", "-b:a", "384k"] + (["-ac", "6"] if ch > 6 else [])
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
        hdr = "10" in pix and is_hdr(r["path"])
        chain = f"scale=-2:min({height}\\,ih):flags=fast_bilinear"
        if hdr and not SLOW_PC:
            chain += (",zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,"
                      "tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv")
        vargs, heavy = ["-c:v", "libx264", "-preset", "ultrafast" if SLOW_PC else "superfast",
                        "-crf", "23", "-maxrate", f"{cap}k", "-bufsize", f"{cap * 2}k",
                        "-vf", chain + ",format=yuv420p", "-g", "96", "-sc_threshold", "0"], True
    return vargs, heavy


@app.get("/api/transcode/{item_id}")
def transcode(item_id: int, start: float = 0, vcopy: int = 0, audio: int = 0, aout: str = "", height: int = 0):
    """Conversione al volo in MP4 per i dispositivi che non leggono il file
    originale. Non si puo' saltare dentro il flusso: per spostarsi il player
    richiede di nuovo l'indirizzo con un altro 'start'.
    'vcopy=1': il dispositivo sa decodificare il video, va cambiato solo il resto.
    'aout': che audio vuole il dispositivo (vedi AOUTS).
    'height' HEIGHTS_OK: qualita' adattiva scelta dal player in base alla banda
    misurata: video rimpicciolito con tetto ai dati al secondo (0 = qualita' piena)."""
    aout = aout if aout in AOUTS else ""
    if item_id >= FRIEND_BASE:
        return friend_transcode(item_id, start, vcopy, audio, aout)
    height = height if height in HEIGHTS_OK else 0
    cap = guest_cap_height()
    if cap:
        height = min(height or cap, cap)
        vcopy = 0                      # col tetto il video si rifa' sempre
    return run_transcode(item_id, start, vcopy, audio, height, aout)


_BW_BLOB = os.urandom(4 * 1024 * 1024)  # casuale: la compressione gzip non lo accorcia


@app.get("/api/bwtest")
def bwtest(kb: int = 512):
    """Dati a vuoto per misurare la banda tra il dispositivo e il PC (qualita' adattiva)."""
    kb = max(16, min(kb, 4096))           # 4 MB: per decidere se l'originale regge online
    return Response(_BW_BLOB[:kb * 1024], media_type="application/octet-stream",
                    headers={"Cache-Control": "no-store"})


def run_transcode(item_id, start=0.0, vcopy=0, audio=0, height=0, aout=""):
    con = db()
    try:
        r = get_item(con, item_id)
    finally:
        con.close()
    path = r["path"]
    if not os.path.isfile(path):
        raise HTTPException(404, "File non trovato sul disco")
    vargs, heavy = uplink_plan(r, height, bool(vcopy)) if height else transcode_plan(r, bool(vcopy))
    audio = max(0, audio)
    # Formato e canali della lingua scelta (ogni traccia puo' essere diversa)
    found = audio_tracks(path)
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
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)

    async def body():
        # Generatore asincrono: quando il dispositivo chiude il video o salta in un
        # altro punto, il 'finally' parte subito e ferma ffmpeg. (Con quello normale
        # il processo restava appeso sul PC a ogni salto.)
        loop = asyncio.get_running_loop()
        try:
            while True:
                chunk = await loop.run_in_executor(None, proc.stdout.read1, 256 * 1024)
                if not chunk:
                    break
                yield chunk
        finally:
            proc.kill()
            proc.wait()

    return StreamingResponse(body(), media_type="video/mp4",
                             headers={"Cache-Control": "no-store"})


# ---- iPhone e iPad: la conversione arriva in HLS -----------------------------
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
HLS_IDLE_RUN = 300               # secondi senza richieste: conversione ferma e pezzi cancellati
HLS_IDLE_DONE = 1800             # ...quando ha gia' finito occupa solo disco
HLS_BEHIND = 90                  # pezzi gia' visti da tenere (dietro all'ultimo chiesto)
HLS_DISK = 3 * 1024 ** 3         # oltre questo per sessione si cancellano i pezzi vecchi
hls_sessions = {}                # (id, tok) -> sessione
hls_janitor = None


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
    shutil.rmtree(s["dir"], ignore_errors=True)


def hls_prune(s):
    """Pezzi gia' visti da un pezzo: via, se la sessione occupa troppo disco."""
    try:
        files = sorted(s["dir"].glob("s*.m4s"))
        if sum(f.stat().st_size for f in files) < HLS_DISK:
            return
        for f in files:
            m = HLS_FILE.match(f.name)
            if m and int(m.group(2)) < s["last"] - HLS_BEHIND:
                f.unlink(missing_ok=True)
    except OSError:
        pass


async def hls_clean_loop():
    while True:
        await asyncio.sleep(20)
        now = time.monotonic()
        for key, s in list(hls_sessions.items()):
            done = s["proc"].returncode is not None
            if now - s["seen"] > (HLS_IDLE_DONE if done else HLS_IDLE_RUN):
                hls_stop(key)
            else:
                await asyncio.to_thread(hls_prune, s)


async def hls_start(item_id, tok, start, vcopy, audio, make_src=None, height=0):
    global hls_janitor
    if hls_janitor is None:
        shutil.rmtree(HLS_DIR, ignore_errors=True)        # avanzi di prima dell'avvio
        hls_janitor = asyncio.get_running_loop().create_task(hls_clean_loop())
    player = HLS_TOK.match(tok).group(1)
    for key, s in list(hls_sessions.items()):
        if s["player"] == player:
            hls_stop(key)
    while len(hls_sessions) >= HLS_MAX:
        hls_stop(min(hls_sessions, key=lambda k: hls_sessions[k]["seen"]))
    # Lo stesso flusso MP4 di sempre (anche dai PC degli amici), con audio AAC
    src = await asyncio.to_thread(make_src) if make_src else \
        await asyncio.to_thread(transcode, item_id, start, vcopy, audio, "aac", height)
    if not isinstance(src, StreamingResponse):
        raise HTTPException(502, "Il video non arriva")
    d = HLS_DIR / f"{item_id}-{tok}"
    shutil.rmtree(d, ignore_errors=True)
    d.mkdir(parents=True)
    # -readrate: si taglia poco piu' veloce di quanto si guarda, cosi' il disco non si
    # riempie con tutto il film (e il PC non lavora per pezzi che nessuno vedra').
    cmd = ["ffmpeg", "-v", "error", "-nostdin", "-readrate", "1.5", "-readrate_initial_burst", "60",
           "-i", "pipe:0", "-map", "0", "-c", "copy",
           "-f", "hls", "-hls_time", "4", "-hls_list_size", "0", "-hls_playlist_type", "event",
           "-hls_segment_type", "fmp4", "-hls_fmp4_init_filename", "init.mp4",
           "-hls_segment_filename", str(d / "s%05d.m4s"),
           "-hls_flags", "independent_segments+temp_file", str(d / "index.m3u8")]
    proc = await asyncio.create_subprocess_exec(*cmd, stdin=subprocess.PIPE,
                                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    s = {"proc": proc, "dir": d, "player": player, "seen": time.monotonic(), "last": 0, "task": None}

    async def pump():
        it = src.body_iterator
        try:
            async for chunk in it:
                proc.stdin.write(chunk)
                await proc.stdin.drain()
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            try:
                proc.stdin.close()
            except Exception:
                pass
            if hasattr(it, "aclose"):
                await it.aclose()         # ferma la conversione (o il collegamento con l'amico)

    s["task"] = asyncio.get_running_loop().create_task(pump())
    hls_sessions[(item_id, tok)] = s
    return s


@app.get("/api/hls/{item_id}/{tok}/{name}")
async def hls(item_id: int, tok: str, name: str, start: float = 0, vcopy: int = 0, audio: int = 0,
              height: int = 0):
    cap = guest_cap_height()
    if cap:
        height, vcopy = min(height if height in HEIGHTS_OK else cap, cap), 0
    return await hls_serve(item_id, tok, name, start, vcopy, audio, height=height)


async def hls_serve(item_id, tok, name, start=0, vcopy=0, audio=0, make_src=None, shared=False, height=0):
    """shared: la chiede un amico (o l'app iPhone fuori casa) da /api/share/hls:
    chi e' lo dice gia' il gettone, controllato da share_guard."""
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
        if not shared and CURRENT.get() is None:
            raise HTTPException(401, "Scegli chi guarda per continuare")
        s = await hls_start(item_id, tok, start, vcopy, audio, make_src, height if height in HEIGHTS_OK else 0)
    s["seen"] = time.monotonic()
    path = s["dir"] / name
    if name == "index.m3u8":
        # La prima volta si aspetta il primo pezzo (la conversione parte da zero)
        for _ in range(600):
            try:
                text = path.read_text()
            except OSError:
                text = ""
            if "#EXTINF" in text:
                # Finche' la conversione va avanti la lista e' «in diretta»: senza
                # questa riga Safari partirebbe dagli ultimi pezzi invece che dall'inizio.
                if "#EXT-X-START" not in text:
                    text = text.replace("#EXTM3U\n", "#EXTM3U\n#EXT-X-START:TIME-OFFSET=0,PRECISE=YES\n", 1)
                return Response(text, media_type="application/vnd.apple.mpegurl",
                                headers={"Cache-Control": "no-store"})
            if s["proc"].returncode is not None or hls_sessions.get(key) is not s:
                break
            await asyncio.sleep(0.1)
        hls_stop(key)
        raise HTTPException(502, "Conversione non riuscita")
    if m.group(2):
        s["last"] = max(s["last"], int(m.group(2)))
    if not path.is_file():
        raise HTTPException(404)
    return FileResponse(path, media_type="video/mp4", headers={"Cache-Control": "no-store"})


# ---- Qualita' adattiva per chi guarda online (Francesco 09/12) -------------------
# Fuori casa il collo di bottiglia e' la linea: il player nativo (ExoPlayer nell'app
# Android, il lettore di Safari, ...) riceve un elenco HLS con piu' qualita' e sceglie
# da solo, pezzo per pezzo, quella che la connessione regge: niente attese, e cambia
# senza fermare il video. Il PC converte solo la qualita' chiesta in quel momento,
# a pezzi di ABR_SEG secondi allineati su una griglia fissa: un salto o un cambio di
# qualita' riparte da quel pezzo. Tempi del file originali (-copyts): le qualita' si
# danno il cambio senza scalini, e i sottotitoli non hanno bisogno di spostamenti.
# Pezzi MPEG-TS e non fMP4: l'MP4 riporta ogni ripartenza a zero, il TS tiene i tempi veri.
ABR_SEG = 4
ABR_RUNGS = {1080: 8000, 720: 4000, 480: 1500}          # altezza -> kbit/s massimi del video
ABR_AHEAD = 30                   # pezzi pronti oltre l'ultimo chiesto: poi la conversione si mette in pausa
ABR_IDLE = 300                   # secondi senza richieste: conversione ferma e pezzi cancellati
ABR_VARIANT = re.compile(r"^a(\d{1,2})-v(\d{3,4})$")
ABR_FILE = re.compile(r"^(index\.m3u8|s(\d{5})\.ts)$")
abr_tokens = {}                  # gettone del player -> {item, user, seen}
abr_runs = {}                    # (item, gettone, audio, altezza) -> conversione in corso
abr_janitor = None


def abr_ok(r):
    return bool(r and r["vcodec"] and (r["duration"] or 0) > 0)


def abr_class(r):
    """L'altezza «da 16:9» del file: un film 1920x800 (2,40:1) e' un 1080p."""
    w, h = r["width"] or 0, r["height"] or 0
    return max(h, w * 9 // 16) or 1080


def abr_rungs(r, cap=0):
    src = abr_class(r)
    out = [h for h in sorted(ABR_RUNGS, reverse=True) if h <= src + 8 and (not cap or h <= cap)]
    return out or [min(ABR_RUNGS)]


def abr_size(r, h):
    """Dentro un riquadro 16:9 alto h, con le proporzioni del file."""
    w0, h0 = r["width"] or 16, r["height"] or 9
    bw = int(round(h * 16 / 9 / 2.0)) * 2
    f = min(bw / w0, h / h0)
    return int(round(w0 * f / 2.0)) * 2, int(round(h0 * f / 2.0)) * 2


def abr_master(r, audio, cap=0):
    rungs = abr_rungs(r, cap)
    # La prima e' quella da cui parte Safari: una di mezzo, poi sale o scende da solo
    first = rungs[1] if len(rungs) > 1 else rungs[0]
    lines = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-INDEPENDENT-SEGMENTS"]
    for h in [first] + [x for x in rungs if x != first]:
        w, hh = abr_size(r, h)
        peak = (ABR_RUNGS[h] + 192) * 1000
        lines += [f'#EXT-X-STREAM-INF:BANDWIDTH={peak},AVERAGE-BANDWIDTH={peak * 6 // 10},'
                  f'RESOLUTION={w}x{hh},CODECS="avc1.640028,mp4a.40.2"', f"a{audio}-v{h}/index.m3u8"]
    return "\n".join(lines) + "\n"


def abr_playlist(r):
    dur = float(r["duration"])
    n = max(1, math.ceil(dur / ABR_SEG - 0.001))
    lines = ["#EXTM3U", "#EXT-X-VERSION:3", f"#EXT-X-TARGETDURATION:{ABR_SEG + 1}", "#EXT-X-MEDIA-SEQUENCE:0",
             "#EXT-X-PLAYLIST-TYPE:VOD", "#EXT-X-INDEPENDENT-SEGMENTS"]
    for k in range(n):
        lines += [f"#EXTINF:{min(ABR_SEG, dur - k * ABR_SEG):.3f},", f"s{k:05d}.ts"]
    return "\n".join(lines + ["#EXT-X-ENDLIST"]) + "\n"


def abr_cmd(r, d, k, h, audio):
    t0 = k * ABR_SEG
    pix = r["pix"] or ""
    w, hh = abr_size(r, h)
    chain = f"scale={w}:{hh}:flags=bicubic"
    if "10" in pix and is_hdr(r["path"]) and not SLOW_PC:
        chain += (",zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,"
                  "tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv")
    found = audio_tracks(r["path"])
    track = found[audio] if audio < len(found) else {"codec": r["acodec"] or ""}
    aargs = [a.replace("aresample=async=1:first_pts=0", "aresample=async=1") for a in stereo_args(track, 160)]
    kb = ABR_RUNGS[h]
    return (["nice", "-n", "10", "ffmpeg", "-v", "error", "-nostdin", "-ss", f"{t0:.3f}", "-i", r["path"],
             "-copyts", "-start_at_zero", "-avoid_negative_ts", "disabled", "-map", "0:v:0", "-map", f"0:a:{audio}?", "-sn", "-dn", "-map_chapters", "-1",
             "-c:v", "libx264", "-preset", "ultrafast" if SLOW_PC else "veryfast", "-profile:v", "high", "-level:v", "4.0",
             "-crf", "23", "-maxrate", f"{kb}k", "-bufsize", f"{kb * 2}k", "-vf", chain + ",format=yuv420p",
             "-force_key_frames", f"expr:gte(t,n_forced*{ABR_SEG})", "-sc_threshold", "0"] + aargs +
            ["-f", "hls", "-hls_time", str(ABR_SEG), "-hls_list_size", "0", "-start_number", str(k),
             "-hls_segment_type", "mpegts", "-hls_segment_filename", str(d / "s%05d.ts"),
             "-hls_flags", "independent_segments+temp_file",
             str(d / f"ff{k:05d}.m3u8")])


def abr_stop(key, wipe=True):
    run = abr_runs.pop(key, None)
    if not run:
        return
    try:
        run["proc"].kill()
    except ProcessLookupError:
        pass
    if wipe:
        shutil.rmtree(run["dir"], ignore_errors=True)


def abr_made(run):
    """L'ultimo pezzo pronto della conversione in corso (-1 se nessuno)."""
    k = run["start"] - 1
    while (run["dir"] / f"s{k + 1:05d}.ts").is_file():
        k += 1
    return k


async def abr_loop():
    """Ogni 2 s: ferma la conversione troppo avanti (riparte quando il player si avvicina),
    chiude quelle che nessuno guarda piu'."""
    while True:
        await asyncio.sleep(2)
        now = time.monotonic()
        for key, run in list(abr_runs.items()):
            if now - run["seen"] > ABR_IDLE:
                abr_stop(key)
                continue
            if run["proc"].returncode is not None:
                continue
            ahead = await asyncio.to_thread(abr_made, run) - run["last"]
            pause = ahead > ABR_AHEAD
            if pause != run["paused"]:
                try:
                    run["proc"].send_signal(signal.SIGSTOP if pause else signal.SIGCONT)
                    run["paused"] = pause
                except ProcessLookupError:
                    pass
        for tok, t in list(abr_tokens.items()):
            if now - t["seen"] > ABR_IDLE * 2:
                abr_tokens.pop(tok, None)


async def abr_start(key, r, k):
    global abr_janitor
    if abr_janitor is None:
        abr_janitor = asyncio.get_running_loop().create_task(abr_loop())
    item, tok, audio, h = key
    old = abr_runs.get(key)
    # Un solo lavoro per player: cambiando qualita' o lingua la conversione di prima si ferma
    for other in [x for x in abr_runs if x[1] == tok and x != key]:
        abr_stop(other)
    d = HLS_DIR / f"abr-{item}-{tok}-a{audio}-{h}"
    if old:
        try:
            old["proc"].kill()
        except ProcessLookupError:
            pass
    d.mkdir(parents=True, exist_ok=True)
    proc = await asyncio.create_subprocess_exec(*abr_cmd(r, d, k, h, audio), stdin=subprocess.DEVNULL,
                                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    run = {"proc": proc, "dir": d, "start": k, "last": k, "seen": time.monotonic(), "paused": False}
    abr_runs[key] = run
    return run


@app.get("/api/abr/{item_id}/{tok}/master.m3u8")
def abr_master_get(item_id: int, tok: str, audio: int = 0):
    u = CURRENT.get()
    if u is None:
        raise HTTPException(401, "Scegli chi guarda per continuare")
    if item_id >= FRIEND_BASE or not HLS_TOK.match(tok):
        raise HTTPException(404)
    con = db()
    try:
        r = get_item(con, item_id)
    finally:
        con.close()
    if not abr_ok(r):
        raise HTTPException(404, "Qualità automatica non disponibile per questo titolo")
    abr_tokens[tok] = {"item": item_id, "user": u, "seen": time.monotonic()}
    return Response(abr_master(r, max(0, audio), guest_cap_height(u)), media_type="application/vnd.apple.mpegurl",
                    headers={"Cache-Control": "no-store"})


@app.get("/api/abr/{item_id}/{tok}/{variant}/{name}")
async def abr_get(item_id: int, tok: str, variant: str, name: str):
    t = abr_tokens.get(tok)
    vm, fm = ABR_VARIANT.match(variant), ABR_FILE.match(name)
    if not t or t["item"] != item_id or not vm or not fm:
        raise HTTPException(404, "Sessione finita")
    t["seen"] = time.monotonic()
    audio, h = int(vm.group(1)), int(vm.group(2))
    cap = guest_cap_height(t["user"])
    if h not in ABR_RUNGS or (cap and h > cap):
        raise HTTPException(403, "Qualità non disponibile")
    con = db()
    try:
        r = get_item(con, item_id)
    finally:
        con.close()
    if name == "index.m3u8":
        return Response(abr_playlist(r), media_type="application/vnd.apple.mpegurl",
                        headers={"Cache-Control": "no-store"})
    key = (item_id, tok, audio, h)
    run = abr_runs.get(key)
    k = int(fm.group(2))
    if run:
        run["seen"] = time.monotonic()
    path = (run["dir"] if run else HLS_DIR / "-") / name
    if not path.is_file():
        # Fuori dal tratto che si sta convertendo (salto, cambio di qualita'): si riparte da qui
        made = await asyncio.to_thread(abr_made, run) if run else -2
        if not run or k < run["start"] or k > made + 3 or run["proc"].returncode is not None:
            run = await abr_start(key, r, k)
        path = run["dir"] / name
    run["last"] = max(k, run["last"])
    if run["paused"]:
        try:
            run["proc"].send_signal(signal.SIGCONT)
            run["paused"] = False
        except ProcessLookupError:
            pass
    for _ in range(900):
        if path.is_file():
            break
        if abr_runs.get(key) is not run or run["proc"].returncode not in (None, 0):
            break
        await asyncio.sleep(0.1)
    if not path.is_file():
        raise HTTPException(502, "Conversione non riuscita")
    return FileResponse(path, media_type="video/mp2t", headers={"Cache-Control": "no-store"})


# --------------------------------------------------------------------------
# Amici: due BunkerPlex in case diverse si mostrano a vicenda le raccolte
# --------------------------------------------------------------------------
# Chi offre: accende la condivisione; gli amici si registrano (nome + password)
# dal loro BunkerPlex e aspettano che il padrone di casa li approvi. Da li' in
# poi le loro richieste portano un gettone e possono SOLO leggere il catalogo e
# guardare i video, e solo sotto /api/share/. Tutto il resto del server resta
# com'era (senza password, pensato per la rete di casa) e NON va esposto:
# per questo c'e' una seconda porta (SHARE_PORT) che risponde soltanto a
# /api/share/ ed e' l'unica da far raggiungere agli amici.
# Chi guarda: il suo server fa da tramite (catalogo, immagini, video), quindi
# TV e browser continuano a parlare solo con il server di casa propria.

SHARE_PORT = int(os.environ.get("SHARE_PORT", "32501") or 0)
FRIEND_BASE = 1_000_000_000      # da qui in su un id e' di un amico: base + posto dell'amico + id suo
FRIEND_SPAN = 50_000_000
FRIEND_MAX = 20                  # 20 amici: gli id restano dentro un intero a 32 bit (app TV)
FRIENDS_DIR = DATA / "friends"   # copia locale di catalogo e immagini: si sfoglia anche se l'amico e' spento
QUALITIES = ("720", "1080", "orig")


async def in_thread(fn, *args):
    return await asyncio.to_thread(fn, *args)     # to_thread porta con se' l'account della richiesta


# ---- Lato di chi offre: account degli amici --------------------------------

share_tokens = {}                # impronta del gettone -> (account, approvato, quando controllato)
login_fails = {}                 # nome -> [errori, fermo fino a]
register_times = []              # registrazioni recenti (freno contro chi ci prova a raffica)
ACCOUNT_NAME = re.compile(r"^[\w .\-]{2,30}$")


def share_on():
    """La porta degli amici e' aperta: con gli account basta che un profilo condivida
    con i suoi amici (un solo interruttore, «Condividi con gli amici»); l'interruttore
    del server resta per i vecchi collegamenti con indirizzo e password."""
    return bool((config.get("share") or {}).get("on")) or any(friends_shared(i) for i in linked_ids())


_linked = {"at": 0.0, "ids": []}


def linked_ids():
    """I profili collegati a un account su questo PC (ricontati ogni 5 secondi: si
    chiede a ogni richiesta degli amici)."""
    if not auth_on():
        return []
    if time.time() - _linked["at"] > 5:
        con = db(raw=True)
        try:
            ids = [r[0] for r in con.execute("SELECT id FROM users WHERE cloud_id IS NOT NULL AND token IS NOT NULL")]
        finally:
            con.close()
        _linked.update(at=time.time(), ids=ids)
    return list(_linked["ids"])


# ---- I propri PC: da ogni server dove sei entrato con l'account si arriva agli
# altri tuoi server accesi (rete di casa se ci sei, altrimenti Tailscale), anche
# se non condividi con gli amici. Sempre: il tuo server e' sempre tuo, in casa e fuori.

def self_reach(uid):
    return True


def self_wanted():
    """C'e' qui almeno un account collegato: i suoi altri PC (e le sue app fuori
    casa) lo raggiungono sempre, quindi servono la porta 32501 e Tailscale."""
    return bool(linked_ids())


def share_open():
    """La porta 32501 risponde: per gli amici (share_on) o per gli altri PC dell'account."""
    return share_on() or self_wanted()


def token_hash(token):
    return hashlib.sha256(token.encode("utf-8", "replace")).hexdigest()


def password_hash(password, salt):
    return hashlib.scrypt(password.encode("utf-8"), salt=salt, n=2 ** 14, r=8, p=1, dklen=32)


def new_session(con, account):
    """Un gettone nuovo per l'account (sul disco resta solo la sua impronta)."""
    token = secrets.token_urlsafe(32)
    con.execute("INSERT INTO share_sessions(token, account, created) VALUES(?,?,?)",
                (token_hash(token), account, time.time()))
    # Al massimo 10 dispositivi per account: i piu' vecchi decadono
    con.execute("DELETE FROM share_sessions WHERE account=? AND token NOT IN "
                "(SELECT token FROM share_sessions WHERE account=? ORDER BY created DESC LIMIT 10)",
                (account, account))
    return token


def share_guard(request: Request):
    """Chi puo' usare /api/share/...: solo un amico registrato e approvato (o un
    altro PC dello stesso account)."""
    if not LEGACY_FRIENDS:
        raise HTTPException(410, "Gli altri server si aprono dall'app BunkerPlex, con il tuo account")
    if not share_open():
        raise HTTPException(403, "La condivisione è spenta su questo server")
    token = request.headers.get("x-share-token", "")
    if not token:
        raise HTTPException(401, "Accesso riservato agli amici registrati")
    key = token_hash(token)
    known = share_tokens.get(key)
    if not known or time.time() - known[2] > 30:
        con = db()
        try:
            r = con.execute("SELECT a.id, a.approved, a.last_seen, a.cloud_from, a.profile, u.cloud_id FROM share_sessions s "
                            "JOIN accounts a ON a.id=s.account LEFT JOIN users u ON u.id=a.profile "
                            "WHERE s.token=?", (key,)).fetchone()
            if r and r["approved"] and time.time() - (r["last_seen"] or 0) > 300:
                con.execute("UPDATE accounts SET last_seen=? WHERE id=?", (time.time(), r["id"]))
                con.commit()
        finally:
            con.close()
        if not r:
            raise HTTPException(401, "Accesso non valido: ripeti l'accesso")
        if len(share_tokens) > 500:
            share_tokens.clear()
        mine = bool(r["cloud_from"]) and r["cloud_from"] == r["cloud_id"]     # un altro PC dello stesso account
        known = share_tokens[key] = (r["id"], bool(r["approved"]), time.time(), mine, r["profile"] if mine else None)
        if r["approved"]:
            friend_nudge(r["id"])
    if not known[1]:
        raise HTTPException(403, "Registrazione in attesa di approvazione")
    if not known[3] and not share_on():
        raise HTTPException(403, "La condivisione è spenta su questo server")
    request.state.share_account = known[0]
    request.state.share_self = known[4]     # un altro PC (o l'app) dello stesso account: il suo profilo qui


def friend_nudge(account):
    """L'amico si e' appena fatto vivo qui: vuol dire che il suo PC e' acceso. Se da
    questa parte risultava spento (o in attesa), si riprova subito invece di aspettare."""
    for f in get_friends():
        if f.get("account") == account and (friend_status.get(f["n"]) or {}).get("online") is not True:
            threading.Thread(target=friend_sync, args=(f,), daemon=True).start()


def _credentials(body):
    name = re.sub(r"\s+", " ", str(body.get("name") or "")).strip()
    password = str(body.get("password") or "")
    if not ACCOUNT_NAME.match(name):
        raise HTTPException(400, "Nome non valido: da 2 a 30 lettere, numeri o spazi")
    if not 8 <= len(password) <= 200:
        raise HTTPException(400, "La password deve avere almeno 8 caratteri")
    return name, password


@app.post("/api/share/register")
async def share_register(request: Request):
    """Un amico chiede di entrare: l'account nasce spento, lo accende il padrone di casa."""
    if not share_on():
        raise HTTPException(403, "La condivisione è spenta su questo server")
    body = await read_json(request)
    name, password = _credentials(body)
    # 'back': chi chiede offre gia' le sue raccolte (indirizzo + gettone per entrare da lui).
    # Si usano solo se e quando il padrone di casa approva la richiesta.
    back = body.get("back") if isinstance(body.get("back"), dict) else {}
    back_url = back_token = back_pin = ""
    if isinstance(back.get("token"), str) and 20 <= len(back["token"]) <= 200:
        try:
            back_url, back_token = friend_address(back.get("url")), back["token"]
            if re.fullmatch(r"[0-9a-f]{64}", str(back.get("pin") or "")):
                back_pin = back["pin"]
        except HTTPException:
            pass
    now = time.time()
    register_times[:] = [t for t in register_times if now - t < 3600]
    if len(register_times) >= 10:
        raise HTTPException(429, "Troppe registrazioni: riprova più tardi")
    register_times.append(now)

    def work():
        con = db()
        try:
            if con.execute("SELECT 1 FROM accounts WHERE name=? COLLATE NOCASE", (name,)).fetchone():
                raise HTTPException(409, "Questo nome è già registrato: scegline un altro, oppure usa «Accedi»")
            if con.execute("SELECT COUNT(*) FROM accounts WHERE approved=0").fetchone()[0] >= 30:
                raise HTTPException(429, "Troppe richieste in attesa: riprova più tardi")
            salt = secrets.token_bytes(16)
            cur = con.execute("INSERT INTO accounts(name, salt, hash, approved, created, back_url, back_token, "
                              "back_pin) VALUES(?,?,?,0,?,?,?,?)",
                              (name, salt, password_hash(password, salt), now, back_url, back_token, back_pin))
            token = new_session(con, cur.lastrowid)
            con.commit()
            return {"ok": True, "token": token, "approved": False, "server": SERVER_NAME}
        finally:
            con.close()

    return await in_thread(work)


@app.post("/api/share/login")
async def share_login(request: Request):
    """Accesso con un account gia' registrato (per esempio da un altro PC)."""
    if not share_on():
        raise HTTPException(403, "La condivisione è spenta su questo server")
    name, password = _credentials(await read_json(request))
    fail = login_fails.get(name.lower())
    if fail and fail[0] >= 5 and time.time() < fail[1]:
        raise HTTPException(429, "Troppi tentativi: riprova tra qualche minuto")

    def work():
        con = db()
        try:
            r = con.execute("SELECT * FROM accounts WHERE name=? COLLATE NOCASE", (name,)).fetchone()
            # Il conto si fa anche se il nome non esiste: stessi tempi, stessa risposta
            good = hmac.compare_digest(password_hash(password, r["salt"] if r else b"0" * 16),
                                       r["hash"] if r else b"")
            if not r or not good:
                if len(login_fails) > 1000:
                    login_fails.clear()
                count = (fail[0] if fail else 0) + 1
                login_fails[name.lower()] = [count, time.time() + min(900, 30 * count)]
                raise HTTPException(401, "Nome o password sbagliati")
            login_fails.pop(name.lower(), None)
            token = new_session(con, r["id"])
            con.commit()
            return {"ok": True, "token": token, "approved": bool(r["approved"]), "server": SERVER_NAME}
        finally:
            con.close()

    return await in_thread(work)


@app.post("/api/share/ticket")
async def share_ticket(request: Request):
    """Un amico dell'account entra con un biglietto del servizio account: lo si fa
    controllare li' (vale una volta sola, solo tra amici, solo per questo server) e
    l'amico riceve un gettone come quelli dei vecchi collegamenti, ma vede solo le
    raccolte del profilo di cui e' amico. Lo stesso vale per un altro PC dello
    stesso account (biglietto da te a te)."""
    if not share_open():
        raise HTTPException(403, "La condivisione è spenta su questo server")
    body = await read_json(request)
    ticket, to = str(body.get("ticket") or ""), body.get("to")
    if not re.fullmatch(r"[0-9a-f]{64}", ticket) or not isinstance(to, int):
        raise HTTPException(400, "Richiesta non valida")
    con = db(raw=True)
    try:
        p = con.execute("SELECT id, token FROM users WHERE cloud_id=? AND token IS NOT NULL", (to,)).fetchone()
    finally:
        con.close()
    if not p or not ((friends_shared(p["id"]) and share_on()) or self_reach(p["id"])):
        raise HTTPException(404, "Su questo server quell'account non condivide")
    try:
        res = await asyncio.to_thread(accounts.call, "POST", "/tickets/check",
                                      {"ticket": ticket, "sid": pc_id()}, p["token"])
    except accounts.CloudOffline:
        raise HTTPException(503, "Il server non raggiunge il servizio account")
    except accounts.CloudError as ex:
        raise HTTPException(403, ex.detail)
    who = res.get("from") or {}
    if not isinstance(who.get("id"), int):
        raise HTTPException(403, "Biglietto non valido")
    if who["id"] == to:
        if not self_reach(p["id"]):
            raise HTTPException(403, "Questo PC non si fa raggiungere dagli altri tuoi PC")
    elif not (friends_shared(p["id"]) and share_on()):
        raise HTTPException(404, "Su questo server quell'account non condivide")
    return await in_thread(lambda: share_account_token(who, p["id"]))


def share_account_token(who, profile):
    """Ingresso (gettone /api/share) per un account amico, o per un altro PC o app dello
    stesso account, dopo un biglietto o un gettone d'accesso del servizio account."""
    con = db(raw=True)
    try:
        r = con.execute("SELECT id FROM accounts WHERE cloud_from=? AND profile=?", (who["id"], profile)).fetchone()
        if r:
            account = r["id"]
            con.execute("UPDATE accounts SET approved=1 WHERE id=?", (account,))
        else:
            base = "@" + re.sub(r"[^\w.\-]", "", str(who.get("username") or ""))[:24]
            name, i = base, 1
            while con.execute("SELECT 1 FROM accounts WHERE name=? COLLATE NOCASE", (name,)).fetchone():
                i += 1
                name = f"{base} {i}"
            salt = secrets.token_bytes(16)   # nessuna password: si entra solo con i biglietti
            account = con.execute(
                "INSERT INTO accounts(name, salt, hash, approved, created, cloud_from, profile) "
                "VALUES(?,?,?,1,?,?,?)", (name, salt, password_hash(secrets.token_urlsafe(24), salt),
                                          time.time(), who["id"], profile)).lastrowid
        token = new_session(con, account)
        con.commit()
        return {"ok": True, "token": token, "approved": True, "server": pc_name()}
    finally:
        con.close()


@app.post("/api/share/access")
async def share_access(request: Request):
    """Come /api/share/ticket, ma con un gettone d'accesso del servizio account
    (POST /servers/<sid>/access): firmato, si controlla qui (vedi access_claims)."""
    if not share_open():
        raise HTTPException(403, "La condivisione è spenta su questo server")
    body = await read_json(request)
    c = await asyncio.to_thread(access_claims, str(body.get("token") or ""))
    if not c:
        raise HTTPException(403, "Gettone non valido o scaduto")
    con = db(raw=True)
    try:
        p = con.execute("SELECT id FROM users WHERE cloud_id=?", (c["own"],)).fetchone()
    finally:
        con.close()
    if not p:
        raise HTTPException(404, "Su questo server quell'account non c'è")
    who = {"id": int(c["sub"]), "username": str(c.get("name") or "")}
    if who["id"] == c["own"]:
        if not self_reach(p["id"]):
            raise HTTPException(403, "Questo PC non si fa raggiungere dagli altri tuoi PC")
    elif c["role"] != "friend" or not (friends_shared(p["id"]) and share_on()):
        raise HTTPException(404, "Su questo server quell'account non condivide")
    return await in_thread(lambda: share_account_token(who, p["id"]))


@app.post("/api/auth/access")
async def auth_access(request: Request):
    """La PWA centrale: un gettone d'accesso del servizio account (del proprietario)
    in cambio di una sessione di questo server, da mandare come X-BP-Session.
    Cosi' valgono come sempre «Chi guarda?», Esci e il resto."""
    body = await read_json(request)
    c = await asyncio.to_thread(access_claims, str(body.get("token") or ""))
    owner_tok = bool(c) and c["role"] == "owner" and str(c["own"]) == str(c["sub"])
    friend_tok = bool(c) and c["role"] == "friend" and str(c["own"]) != str(c["sub"])
    if not owner_tok and not friend_tok:
        raise HTTPException(403, "Gettone non valido o scaduto")

    def work():
        con = db(raw=True)
        try:
            if friend_tok:
                # Un amico del proprietario (il servizio ha gia' controllato l'amicizia):
                # entra come ospite e vede le raccolte che il proprietario condivide
                owner = owner_row(con)
                if not owner or not friends_shared(owner["id"]):
                    raise HTTPException(403, "Su questo server il proprietario non condivide")
                friend = {"id": int(c["sub"]), "username": str(c.get("name") or "Amico")[:40],
                          "admin": False, "must_change": False}
                uid = store_user(con, friend, None, None, guest=True)
                u = con.execute("SELECT * FROM users WHERE id=?", (uid,)).fetchone()
            else:
                u = con.execute("SELECT * FROM users WHERE cloud_id=? AND COALESCE(disabled, 0)=0", (c["own"],)).fetchone()
                cred = server_cred()
                if not u and cred and cred["owner"] == c["own"]:
                    # Collegato con il codice, mai entrato qui con la password: la sua copia nasce ora
                    con.close()
                    ensure_cred_owner()
                    con2 = db(raw=True)
                    u = con2.execute("SELECT * FROM users WHERE cloud_id=?", (c["own"],)).fetchone()
                    return finish(con2, u)
            return finish(con, u)
        finally:
            try:
                con.close()
            except Exception:
                pass

    def finish(con, u):
        try:
            if not u:
                raise HTTPException(404, "Su questo server il tuo account non c'è: entra una volta dal server")
            token = open_session(con, u["id"], str(body.get("device") or "PWA"))
            con.execute("UPDATE users SET last_login=? WHERE id=?", (time.time(), u["id"]))
            con.commit()
            out = {"ok": True, "session": token, "user": user_json(u)}
            # Il profilo gia' scelto sulla PWA o sulla TV (biglietto del servizio)
            pid, ticket = body.get("profile"), str(body.get("profile_ticket") or "")
            if owner_tok and isinstance(pid, int) and pid >= 0 and ticket and profile_ticket_ok(ticket, c["own"], pid):
                if pid and not con.execute("SELECT 1 FROM profiles WHERE user_id=? AND cloud_pid=?",
                                           (u["id"], pid)).fetchone():
                    tok, via = account_token(u["id"])
                    if tok:
                        try:
                            sync_profiles(u["id"], tok, via)
                        except Exception:
                            pass
                try:
                    me = {"id": u["id"], "linked": True}
                    select_profile(con, me, token, pid)
                    out["profile"] = pid
                except HTTPException:
                    pass
            return out
        finally:
            con.close()
    return await in_thread(work)


# ---- Gettoni d'accesso del servizio account ----------------------------------------
# Firmati ES256 dal servizio account (POST /servers/<sid>/access), validi poche ore,
# solo per questo server (sid). Si controllano qui con la chiave pubblica (GET /keys)
# se c'e' il pacchetto cryptography; nelle immagini Docker di prima lo fa il servizio
# account (POST /server/verify, con la credenziale del server).

try:
    from cryptography.exceptions import InvalidSignature
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature
except ImportError:
    ec = None

access_keys = {"at": 0.0, "keys": {}}
access_seen = {}                 # impronta del gettone -> (dati, scadenza)


def b64url(text):
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def access_key(kid):
    """La chiave pubblica del servizio account con quel kid (None se non c'e' o se
    manca cryptography). Una chiave nuova si va a prendere al massimo una volta al minuto."""
    if ec is None or not kid:
        return None
    if kid not in access_keys["keys"] and time.time() - access_keys["at"] > 60:
        access_keys["at"] = time.time()
        try:
            res = accounts.call("GET", "/keys", timeout=6)
            keys = {}
            for k in res.get("keys") or []:
                if isinstance(k, dict) and k.get("kty") == "EC" and k.get("crv") == "P-256" and k.get("kid"):
                    x, y = (int.from_bytes(b64url(k[c]), "big") for c in ("x", "y"))
                    keys[str(k["kid"])] = ec.EllipticCurvePublicNumbers(x, y, ec.SECP256R1()).public_key()
            access_keys["keys"] = keys
        except Exception:
            pass
    return access_keys["keys"].get(kid)


def access_claims(token):
    """I dati di un gettone d'accesso valido per questo server, o None."""
    if not token or len(token) > 2000 or token.count(".") != 2:
        return None
    key = token_hash(token)
    hit = access_seen.get(key)
    if hit and hit[1] > time.time():
        return hit[0]
    try:
        h, p, s = token.split(".")
        head, claims, sig = json.loads(b64url(h)), json.loads(b64url(p)), b64url(s)
    except Exception:
        return None
    if not isinstance(head, dict) or not isinstance(claims, dict) or head.get("alg") != "ES256":
        return None
    exp = claims.get("exp")
    if (claims.get("iss") != "bunkerplex" or claims.get("sid") != pc_id() or claims.get("role") not in ("owner", "friend")
            or not isinstance(exp, (int, float)) or exp < time.time() or not str(claims.get("sub") or "").isdigit()):
        return None
    cred = server_cred()
    owner = cred["owner"] if cred else cloud_id_of(server_owner())
    if owner is None or claims.get("own") != owner:
        return None
    pub = access_key(str(head.get("kid") or ""))
    if pub is not None:
        if len(sig) != 64:
            return None
        try:
            pub.verify(encode_dss_signature(int.from_bytes(sig[:32], "big"), int.from_bytes(sig[32:], "big")),
                       (h + "." + p).encode(), ec.ECDSA(hashes.SHA256()))
        except InvalidSignature:
            return None
    else:
        if not cred:
            return None
        try:
            res = accounts.call("POST", "/server/verify", {"token": token}, cred["secret"], timeout=8)
        except Exception:
            return None
        if (res.get("claims") or {}).get("jti") != claims.get("jti"):
            return None
    if len(access_seen) > 500:
        access_seen.clear()
    access_seen[key] = (claims, exp)
    return claims


def bearer_of(scope):
    for k, v in scope.get("headers") or ():
        if k == b"authorization":
            m = re.fullmatch(r"Bearer\s+([\w-]+\.[\w-]+\.[\w-]+)", v.decode("latin-1").strip())
            return m.group(1) if m else ""
    return ""


def access_user(token):
    """Il proprietario di questo server entrato con un gettone d'accesso (come una
    sessione: stesse raccolte e permessi), o None."""
    c = access_claims(token)
    if not c or c["role"] != "owner" or str(c["own"]) != str(c["sub"]):
        return None
    return owner_user("cloud_id=?", c["own"])


def owner_user(where, value):
    """Il proprietario di questo server (account attivo) come «utente» della
    richiesta, senza sessione: per i gettoni d'accesso e le chiavi dei video."""
    con = db(raw=True)
    try:
        r = con.execute("SELECT id, name, admin, must_change FROM users WHERE " + where + " AND COALESCE(disabled, 0)=0 "
                        "AND cloud_id IS NOT NULL AND id=(" + owner_sql() + ")", (value,)).fetchone()
    finally:
        con.close()
    if not r:
        return None
    return {"id": r["id"], "name": r["name"], "admin": bool(r["admin"]), "linked": True, "guest": False,
            "must_change": bool(r["must_change"]), "libs": visible_libs(r["id"]), "session": "",
            "sid": r["id"], "profile": None, "pname": r["name"], "access": True}


# ---- Chiavi dei video ---------------------------------------------------------------
# <video> e <img> non mandano l'intestazione Authorization: la PWA chiede qui una
# chiave breve (6 ore, firmata con un segreto di questo PC) e la aggiunge agli
# indirizzi dei video e delle immagini come ?bpk=... (solo richieste GET).

MEDIA_TTL = 6 * 3600


def media_secret():
    with config_lock:
        if not config.get("media_secret"):
            config["media_secret"] = secrets.token_hex(32)
            save_config()
        return config["media_secret"]


def media_sign(msg):
    return hmac.new(media_secret().encode(), msg.encode(), hashlib.sha256).hexdigest()[:32]


@app.post("/api/access/media")
def access_media():
    u = CURRENT.get()
    if not u or u.get("friend") or not u.get("linked"):
        raise HTTPException(403, "Chiavi dei video solo per il proprietario e chi vede i server condivisi")
    exp = int(time.time()) + MEDIA_TTL
    msg = f"{u['id']}.{exp}"
    # ttl: la PWA conta la scadenza col suo orologio (quello della TV puo' essere sbagliato)
    return {"key": f"{msg}.{media_sign(msg)}", "exp": exp, "ttl": MEDIA_TTL, "param": "bpk"}


def media_user(key):
    m = re.fullmatch(r"(\d{1,12})\.(\d{10})\.([0-9a-f]{32})", key or "")
    if not m or int(m.group(2)) < time.time():
        return None
    if not hmac.compare_digest(m.group(3), media_sign(f"{m.group(1)}.{m.group(2)}")):
        return None
    return owner_user("id=?", int(m.group(1))) or guest_user(int(m.group(1)))


def guest_user(uid):
    """Un amico del proprietario entrato qui (ospite) come «utente» della richiesta,
    per le chiavi dei video: vede solo le raccolte condivise dal proprietario."""
    con = db(raw=True)
    try:
        r = con.execute("SELECT id, name FROM users WHERE id=? AND COALESCE(guest, 0)=1 "
                        "AND COALESCE(disabled, 0)=0 AND cloud_id IS NOT NULL", (uid,)).fetchone()
    finally:
        con.close()
    if not r:
        return None
    return {"id": r["id"], "name": r["name"], "admin": False, "linked": True, "guest": True,
            "must_change": False, "libs": guest_libs(), "session": "",
            "sid": r["id"], "profile": None, "pname": r["name"], "access": True}


KEY_PATH = re.compile(r"/k/(\d{1,12}\.\d{10}\.[0-9a-f]{32})(/api/.*)")


def media_key_of(scope):
    if scope.get("method") not in ("GET", "HEAD"):
        return ""
    for k, v in urllib.parse.parse_qsl((scope.get("query_string") or b"").decode("latin-1")):
        if k == "bpk":
            return v
    return ""


# ---- HTTPS valido nella rete di casa -------------------------------------------------
# Il servizio account da' a questo server un nome nella rete di casa
# (<ip-con-trattini>.<pc_id>.<dominio>) e un certificato vero *.<pc_id>.<dominio>:
# la chiave resta qui, al servizio va solo la richiesta (CSR). Con quello BunkerPlex
# risponde in https sulla porta SECURE_PORT (tutto BunkerPlex, come la 32500), e la
# PWA ci arriva da una pagina https. Serve il pacchetto cryptography e un servizio
# account con il dominio configurato (vedi cloud/worker.js, «Nomi e certificati»).
# La porta non si apre sul router: solo rete di casa (e Tailscale).

SECURE_PORT = int(os.environ.get("SECURE_PORT", "32443") or 0)
TLS_DIR = DATA / "tls"
secure = {"domain": "", "names": {}, "on": False, "exp": 0.0, "error": "", "ctx": None}
secure_wake = threading.Event()
SECURE_RENEW = 30 * 86400        # si rinnova a 30 giorni dalla scadenza


def secure_files():
    return TLS_DIR / "secure.key", TLS_DIR / "secure.crt"


def secure_name():
    return f"*.{pc_id()}.{secure['domain']}" if secure["domain"] else ""


def secure_cert_info():
    """(scadenza, nomi) del certificato salvato, o None."""
    kf, cf = secure_files()
    if ec is None or not kf.exists() or not cf.exists():
        return None
    from cryptography import x509
    try:
        cert = x509.load_pem_x509_certificate(cf.read_bytes())
        names = cert.extensions.get_extension_for_class(x509.SubjectAlternativeName).value.get_values_for_type(x509.DNSName)
        return cert.not_valid_after_utc.timestamp(), names
    except Exception:
        return None


def secure_request(cred):
    """Chiede un certificato nuovo al servizio account (ci vuole al massimo qualche minuto)."""
    from cryptography import x509
    from cryptography.hazmat.primitives import serialization
    from cryptography.x509.oid import NameOID
    name = secure_name()
    key = ec.generate_private_key(ec.SECP256R1())
    csr = (x509.CertificateSigningRequestBuilder()
           .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, name)]))
           .add_extension(x509.SubjectAlternativeName([x509.DNSName(name)]), critical=False)
           .sign(key, hashes.SHA256()))
    der = base64.urlsafe_b64encode(csr.public_bytes(serialization.Encoding.DER)).rstrip(b"=").decode()
    res = accounts.call("POST", "/server/cert/start", {"csr": der}, cred["secret"])
    deadline = time.time() + 600
    while res.get("status") != "valid":
        if res.get("status") == "invalid":
            raise RuntimeError(res.get("error") or "certificato rifiutato")
        if time.time() > deadline:
            raise RuntimeError("il certificato non è arrivato in tempo")
        time.sleep(min(30, max(3, int(res.get("retry") or 10))))
        res = accounts.call("POST", "/server/cert/poll", {}, cred["secret"])
    pem = str(res.get("cert") or "")
    if "BEGIN CERTIFICATE" not in pem:
        raise RuntimeError("certificato non valido")
    TLS_DIR.mkdir(parents=True, exist_ok=True)
    kf, cf = secure_files()
    tmp = kf.with_suffix(".tmp")
    tmp.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                      serialization.NoEncryption()))
    os.replace(tmp, kf)
    tmp = cf.with_suffix(".tmp")
    tmp.write_text(pem, "ascii")
    os.replace(tmp, cf)


def secure_check():
    """Certificato presente, giusto e non in scadenza; poi la porta https accesa."""
    if not SECURE_PORT or ec is None:
        return
    cred = server_cred()
    if not cred or not secure["domain"]:
        return
    info = secure_cert_info()
    if not info or secure_name() not in info[1] or info[0] - time.time() < SECURE_RENEW:
        secure_request(cred)
        info = secure_cert_info()
        if not info:
            raise RuntimeError("certificato salvato ma illeggibile")
    kf, cf = secure_files()
    ctx = ssl.create_default_context(ssl.Purpose.CLIENT_AUTH)
    ctx.load_cert_chain(str(cf), str(kf))
    secure.update(ctx=ctx, exp=info[0], error="")
    if not secure["on"]:
        secure["on"] = True
        threading.Thread(target=secure_listener, daemon=True).start()
        sync_soon()                  # la porta https va detta subito al servizio account


def secure_listener():
    try:
        import uvicorn
        kf, cf = secure_files()
        cfg = uvicorn.Config(app, host="0.0.0.0", port=SECURE_PORT, lifespan="off", log_level="warning",
                             ssl_certfile=str(cf), ssl_keyfile=str(kf))
        cfg.load()

        def sni(sslobj, server_name, ctx):
            if secure["ctx"] is not None:     # certificato rinnovato: si usa quello nuovo senza riaccendere
                sslobj.context = secure["ctx"]
        cfg.ssl.sni_callback = sni
        uvicorn.Server(cfg).run()
    except BaseException as ex:
        print("Porta https non disponibile:", SECURE_PORT, ex, flush=True)
    secure.update(on=False, error=f"porta {SECURE_PORT} non disponibile")


def secure_loop():
    while True:
        try:
            secure_check()
        except Exception as ex:
            secure["error"] = str(ex)[:200]
            print("Certificato https:", secure["error"], flush=True)
        secure_wake.wait(6 * 3600 if secure["on"] else 1800)
        secure_wake.clear()


# ---- Chiamate dalla PWA (CORS) ---------------------------------------------------
# La PWA sta su un altro indirizzo (quello del servizio account, o quelli in
# BUNKERPLEX_PWA_ORIGINS separati da virgole): il browser le lascia leggere le
# risposte di questo server solo con queste intestazioni. Niente cookie tra siti
# diversi: la PWA entra con il gettone (Authorization) e la chiave dei video.

cors_cache = {"at": 0.0, "origins": frozenset()}


def cors_origins():
    if time.time() - cors_cache["at"] > 60:
        out = set()
        base = accounts.cloud_url()
        if base:
            u = urllib.parse.urlsplit(base)
            out.add(f"{u.scheme}://{u.netloc}")
        for o in os.environ.get("BUNKERPLEX_PWA_ORIGINS", "").split(","):
            if o.strip():
                out.add(o.strip().rstrip("/"))
        cors_cache.update(at=time.time(), origins=frozenset(out))
    return cors_cache["origins"]


def header_of(scope, name):
    for k, v in scope.get("headers") or ():
        if k == name:
            return v.decode("latin-1").strip()
    return ""


class Cors:
    def __init__(self, inner):
        self.inner = inner

    async def __call__(self, scope, receive, send):
        origin = header_of(scope, b"origin") if scope["type"] == "http" else ""
        if not origin or origin not in cors_origins():
            await self.inner(scope, receive, send)
            return
        extra = [(b"access-control-allow-origin", origin.encode("latin-1")), (b"vary", b"Origin")]
        if scope["method"] == "OPTIONS" and header_of(scope, b"access-control-request-method"):
            headers = extra + [(b"access-control-allow-methods", b"GET, POST, PUT, PATCH, DELETE, OPTIONS"),
                               (b"access-control-allow-headers",
                                b"Authorization, Content-Type, X-Share-Token, X-BP-Session, Range"),
                               (b"access-control-max-age", b"600"), (b"content-length", b"0")]
            if header_of(scope, b"access-control-request-private-network") == "true":
                headers.append((b"access-control-allow-private-network", b"true"))
            await send({"type": "http.response.start", "status": 204, "headers": headers})
            await send({"type": "http.response.body", "body": b""})
            return

        async def send_cors(m):
            if m["type"] == "http.response.start":
                m = dict(m)
                m["headers"] = list(m.get("headers") or []) + extra + [
                    (b"access-control-expose-headers", b"Content-Range, Content-Length, Accept-Ranges")]
            await send(m)
        await self.inner(scope, receive, send_cors)


app.add_middleware(Cors)


@app.get("/api/sharing")
def sharing_status():
    """Per Impostazioni (rete di casa): stato della condivisione e amici registrati."""
    manager_only()
    con = db()
    try:
        accounts = [{"id": r["id"], "name": r["name"], "approved": bool(r["approved"]),
                     "created": r["created"], "last_seen": r["last_seen"] or 0,
                     "back_url": r["back_url"] or "", "via": "account" if r["cloud_from"] else ""}
                    for r in con.execute("SELECT * FROM accounts ORDER BY approved, name COLLATE NOCASE")]
    finally:
        con.close()
    sh = config.get("share") or {}
    return {"on": share_on(), "port": SHARE_PORT, "accounts": accounts, "guest_quality": guest_quality(),
            "address": my_address(), "manual": bool(sh.get("manual") and sh.get("address")),
            "tls": share_tls["on"], "auto_port": sh.get("auto_port", True) is not False,
            "tailscale": tailscale_ip(), "lan": lan["ip"],
            "portmap": {k: portmap[k] for k in ("ok", "method", "ip", "port", "public", "error", "at")},
            "tailnet": {"on": tailnet_on(), "ip": tailnet["ip"], "error": tailnet["error"],
                        "running": bool(tailnet_proc["p"]), "supported": tailnet["supported"],
                        "limit": tailnet["limit"]}}


@app.post("/api/sharing")
async def sharing_set(request: Request):
    manager_only()
    body = await read_json(request)
    u = CURRENT.get()
    if body.get("on") and auth_on() and not (u and u["linked"]):
        raise HTTPException(403, "Per condividere con gli altri utenti entra con un account (Impostazioni → Account)")
    address = friend_address(body["address"]) if body.get("address") else None
    with config_lock:
        sh = config.setdefault("share", {})
        if "on" in body:
            sh["on"] = bool(body["on"])
        if "auto_port" in body:
            sh["auto_port"] = bool(body["auto_port"])
        if address:
            sh.update(address=address, manual=True)
        elif "address" in body:          # campo svuotato: si torna all'indirizzo trovato da solo
            sh["manual"] = False
        if str(body.get("guest_quality") or "") in GUEST_QUALITIES:
            config["guest_quality"] = str(body["guest_quality"])
        save_config()
    portmap_wake.set()                   # apre o richiude subito la porta sul router
    tailnet_wake.set()
    return {"ok": True, "on": share_on()}


@app.post("/api/sharing/accounts/{account}")
async def sharing_approve(account: int, request: Request):
    """Accetta (o sospende) la richiesta di un amico. Accettando, lo scambio e'
    reciproco: se lui ha offerto le sue raccolte, compaiono qui da sole."""
    manager_only()
    body = await read_json(request)
    con = db()
    try:
        done = con.execute("UPDATE accounts SET approved=? WHERE id=?",
                           (1 if body.get("approved") else 0, account))
        con.commit()
        r = con.execute("SELECT * FROM accounts WHERE id=?", (account,)).fetchone()
    finally:
        con.close()
    share_tokens.clear()
    if not done.rowcount:
        raise HTTPException(404, "Account non trovato")
    linked = False
    if body.get("approved") and r["back_url"] and r["back_token"]:
        friends = get_friends()
        if not any(f["url"] == r["back_url"] for f in friends) and len(friends) < FRIEND_MAX:
            friend_store(r["name"], r["back_url"], "", r["back_token"], account, r["back_pin"])
            linked = True
    return {"ok": True, "linked": linked}


@app.delete("/api/sharing/accounts/{account}")
def sharing_remove(account: int):
    """Toglie un amico: non entra piu' qui, e le sue raccolte spariscono da questo server."""
    manager_only()
    con = db()
    try:
        r = con.execute("SELECT back_url FROM accounts WHERE id=?", (account,)).fetchone()
    finally:
        con.close()
    account_drop(account)
    for f in get_friends():
        if f.get("account") == account or (r and r["back_url"] and f["url"] == r["back_url"]):
            friend_drop(f["n"])
    return {"ok": True}


def account_drop(account):
    con = db()
    try:
        con.execute("DELETE FROM share_sessions WHERE account=?", (account,))
        con.execute("DELETE FROM accounts WHERE id=?", (account,))
        con.commit()
    finally:
        con.close()
    share_tokens.clear()


def account_for_friend(label):
    """L'account con cui l'amico a cui si manda una richiesta potra' entrare qui
    (gia' approvato: la richiesta parte da noi). Restituisce (id, gettone)."""
    con = db()
    try:
        base = re.sub(r"[^\w .\-]", " ", label).strip()[:24] or "Amico"
        name, i = base, 1
        while len(name) < 2 or con.execute("SELECT 1 FROM accounts WHERE name=? COLLATE NOCASE", (name,)).fetchone():
            i += 1
            name = f"{base} {i}"
        salt = secrets.token_bytes(16)       # password a caso: si entra solo con il gettone
        cur = con.execute("INSERT INTO accounts(name, salt, hash, approved, created) VALUES(?,?,?,1,?)",
                          (name, salt, password_hash(secrets.token_urlsafe(24), salt), time.time()))
        token = new_session(con, cur.lastrowid)
        con.commit()
        return cur.lastrowid, token
    finally:
        con.close()


# ---- Lato di chi offre: cosa puo' leggere un amico -------------------------
# Solo lettura del catalogo e video. Niente impostazioni, cartelle, scansioni,
# aggiornamenti, "visto", lista: quelle strade qui sotto non esistono.

share = APIRouter(prefix="/api/share", dependencies=[Depends(share_guard)])


def _own(i):
    """Un amico vede solo i titoli di questo server, non quelli degli amici di questo server."""
    if i < 0 or i >= FRIEND_BASE:
        raise HTTPException(404, "Elemento non trovato")
    return i


def scrub(x):
    """Toglie dal catalogo cio' che riguarda chi abita qui (visto, ripresa, lista)."""
    if isinstance(x, list):
        for v in x:
            scrub(v)
    elif isinstance(x, dict):
        for k in ("position", "start"):
            if k in x:
                x[k] = 0
        for k in ("watched", "fav"):
            if k in x:
                x[k] = False
        for k in ("where", "disk", "unplugged"):   # i percorsi dei dischi restano a casa
            x.pop(k, None)
        if x.get("kind") == "show" and "episodes" in x:
            x["unwatched"] = x["episodes"]
        elif x.get("kind") == "collection" and "count" in x:
            x["unwatched"] = x["count"]
        for v in x.values():
            scrub(v)
    return x


@share.get("/info")
def share_info():
    return {"app": "bunkerplex", "name": SERVER_NAME, "version": VERSION, "share": 1}


@share.get("/libraries")
def share_libraries():
    """Le raccolte, senza i percorsi delle cartelle."""
    return [{"id": l["id"], "name": l["name"], "movies": l["movies"], "shows": l["shows"], "sync": l["sync"]}
            for l in libraries_list()]


@share.get("/libraries/{lib_id}/items")
def share_library_items(lib_id: int):
    return scrub(all_library_items(_own(lib_id)))


@share.get("/shows/{show_id}")
def share_show(show_id: int):
    return scrub(show_detail(_own(show_id)))


@share.get("/items/{item_id}")
def share_item(item_id: int):
    return scrub(item_detail(_own(item_id)))


@share.get("/collections/{coll_id}")
def share_collection(coll_id: int):
    return scrub(collection_detail(_own(coll_id)))


@share.get("/play/{item_id}")
def share_play(item_id: int):
    p = play(_own(item_id))
    if isinstance(p, Response):   # file su un disco scollegato: agli amici niente percorsi
        raise HTTPException(404, "Questo titolo adesso non è disponibile: è su un disco non collegato")
    return scrub(p)


@share.get("/tracks/{item_id}")
def share_tracks(item_id: int):
    return tracks(_own(item_id))


@share.get("/image/{name}")
def share_image(name: str):
    return image(name)


@share.get("/thumb/{item_id}")
def share_thumb(item_id: int):
    return thumb(_own(item_id))


@share.get("/subs/{item_id}/{index}")
def share_subs(item_id: int, index: int, offset: float = 0):
    return subs(_own(item_id), index, offset)


@share.api_route("/stream/{item_id}", methods=["GET", "HEAD"])
def share_stream(item_id: int, request: Request):
    return stream(_own(item_id), request)


@share.get("/transcode/{item_id}")
def share_transcode(item_id: int, start: float = 0, vcopy: int = 0, audio: int = 0, height: int = 0,
                    aout: str = ""):
    """'height' (720 o 1080): conversione leggera, a misura della linea di casa."""
    return run_transcode(_own(item_id), start, vcopy, audio, height if height in HEIGHTS_OK else 0,
                         aout if aout in AOUTS else "")


@share.get("/hls/{item_id}/{tok}/{name}")
async def share_hls(item_id: int, tok: str, name: str, start: float = 0, vcopy: int = 0, audio: int = 0,
                    height: int = 0):
    """La conversione di /api/share/transcode in HLS, per il player dell'iPhone
    (AVPlayer vuole HLS o un file intero, non un MP4 a flusso)."""
    item_id = _own(item_id)
    height = height if height in HEIGHTS_OK else 0
    return await hls_serve(item_id, tok, name, start, vcopy, audio, shared=True,
                           make_src=lambda: run_transcode(item_id, start, vcopy, audio, height, "aac"))


@share.get("/now")
def share_now():
    """Cosa sta guardando adesso l'amico che ti ha tra i suoi amici (o tu, su un
    altro tuo PC). Si spegne con «Mostra agli amici cosa stai guardando»."""
    v = CURRENT.get()
    return {"watching": watching_now(v["id"] if v else None, set(v.get("libs") or []) if v else None)}


@share.post("/hello")
async def share_hello(request: Request):
    """L'amico avvisa che il suo indirizzo e' cambiato (capita con le linee di
    casa). Vale solo per il collegamento di ritorno verso di lui: e' l'unica cosa
    che un amico puo' scrivere qui."""
    body = await read_json(request)
    url = friend_address(body.get("url"))
    account = request.state.share_account
    changed = None
    with config_lock:
        for f in config.get("friends") or []:
            if f.get("account") == account and f["url"] != url:
                f["url"] = url
                changed = f["n"]
                save_config()
    if changed:
        friend_status.pop(changed, None)
    return {"ok": True}


app.include_router(share)


class ShareOnly:
    """La porta per gli amici: lascia passare soltanto /api/share/..."""

    def __init__(self, inner):
        self.inner = inner

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return
        if scope["path"].startswith("/api/share/"):
            await self.inner(scope, receive, send)
            return
        body = json.dumps({"detail": "Non disponibile"}).encode()
        await send({"type": "http.response.start", "status": 404,
                    "headers": [(b"content-type", b"application/json"),
                                (b"content-length", str(len(body)).encode())]})
        await send({"type": "http.response.body", "body": body})


def share_listener():
    try:
        import uvicorn
        cert = share_cert()
        tls = {"ssl_certfile": cert[0], "ssl_keyfile": cert[1]} if cert else {}
        uvicorn.run(ShareOnly(app), host="0.0.0.0", port=SHARE_PORT, lifespan="off",
                    log_level="warning", **tls)
    except BaseException as ex:      # porta occupata: il resto del server va avanti lo stesso
        print("Porta per gli amici non disponibile:", SHARE_PORT, ex, flush=True)


# ---- Da ovunque: BunkerPlex su un indirizzo https pubblico (Tailscale Funnel) ----
# Il proprietario lo accende in Impostazioni → App: il Tailscale del contenitore
# pubblica https://bunkerplex-<id>.<rete>.ts.net, e quell'indirizzo porta a una
# porta interna (PUBLIC_PORT, solo 127.0.0.1) con tutto BunkerPlex. Il login resta
# obbligatorio come in casa (AuthGate); serve per la web app di iPhone e iPad (e
# per qualsiasi browser) fuori casa, senza installare niente.
# La rete di BunkerPlex deve permetterlo: nella policy di Tailscale l'attributo
# "funnel" per tag:bunkerplex e i certificati HTTPS accesi (pagina DNS).
PUBLIC_PORT = int(os.environ.get("PUBLIC_PORT", "32502") or 0)
public = {"on": False, "url": "", "error": "", "at": 0.0}


def public_wanted():
    """L'indirizzo pubblico e' sempre acceso quando qui c'e' un account: il proprietario
    raggiunge il suo server da ovunque, e gli amici se condivide. Non c'e' piu' un
    interruttore; BUNKERPLEX_PUBLIC=0 lo spegne per chi proprio non lo vuole."""
    return (bool(PUBLIC_PORT) and os.environ.get("BUNKERPLEX_PUBLIC", "1") != "0"
            and bool(linked_ids()))


def public_listener():
    if not PUBLIC_PORT:
        return
    try:
        import uvicorn
        uvicorn.run(app, host="127.0.0.1", port=PUBLIC_PORT, lifespan="off", log_level="warning",
                    proxy_headers=False)
    except BaseException as ex:
        print("Porta per l'indirizzo pubblico non disponibile:", PUBLIC_PORT, ex, flush=True)


def public_sync():
    """Accende o spegne il Funnel come chiesto (dentro tailnet_loop, Tailscale acceso)."""
    want = public_wanted()
    try:
        st = json.loads(tailnet_cli("funnel", "status", "--json", timeout=15).stdout or "{}")
    except (ValueError, OSError, subprocess.SubprocessError):
        st = {}
    active = any(st.get("AllowFunnel") or {})
    if want and not active:
        out = tailnet_cli("funnel", "--bg", "--yes", f"http://127.0.0.1:{PUBLIC_PORT}", timeout=60)
        if out.returncode:
            msg = (out.stderr or out.stdout or "").strip()
            if "funnel" in msg.lower() and ("not enabled" in msg.lower() or "nodeattr" in msg.lower()
                                             or "login.tailscale.com" in msg):
                msg = "La rete di BunkerPlex non permette ancora l'indirizzo pubblico (Funnel): va acceso nella policy di Tailscale"
            elif "https" in msg.lower() and "cert" in msg.lower():
                msg = "Nella rete di BunkerPlex mancano i certificati HTTPS (Tailscale → DNS → HTTPS Certificates)"
            public.update(on=False, url="", error=msg[:300], at=time.time())
            return
        active = True
    elif not want and active:
        tailnet_cli("serve", "reset", timeout=30)
        active = False
    url = ""
    if active:
        try:
            me = json.loads(tailnet_cli("status", "--json", "--peers=false", timeout=15).stdout or "{}")
            name = str((me.get("Self") or {}).get("DNSName") or "").rstrip(".")
            if re.fullmatch(r"[a-z0-9-]+(\.[a-z0-9-]+)+", name):
                url = "https://" + name
        except (ValueError, OSError, subprocess.SubprocessError):
            pass
    public.update(on=active, url=url, error="" if active or not want else public["error"], at=time.time())


@app.get("/api/public")
def public_state():
    url = public["url"] if public["on"] else ""
    return {"wanted": public_wanted(), "on": bool(url), "url": url, "error": public["error"],
            "svg": qr_svg(url) if url else "", "available": bool(PUBLIC_PORT) and auth_on(),
            "tailnet": tailnet_on()}


@app.post("/api/public")
async def public_set(request: Request):
    """Di prima («Da ovunque» a scelta): ora l'indirizzo pubblico e' sempre acceso.
    Resta per le app vecchie, e serve solo a riprovare subito dopo un errore."""
    manager_only()
    public.update(error="")
    tailnet_wake.set()
    return {"ok": True, "wanted": public_wanted()}


# ---- Lato di chi guarda: collegamento con il server dell'amico -------------

friend_status = {}               # posto dell'amico -> {online, tried, error, synced}
friend_locks = {}
fc_memory = {}                   # file della copia locale -> (data di modifica, contenuto)


class FriendDown(Exception):
    def __init__(self, message, code=0):
        super().__init__(message)
        self.code = code


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):     # il gettone non segue mai un reindirizzamento
        return None


friend_opener = urllib.request.build_opener(_NoRedirect)


# ---- Porta per gli amici: cifratura e apertura sul router ------------------
# Perche' un amico arrivi da Internet senza installare nulla servono due cose,
# e il server le fa da solo:
# 1. la porta per gli amici parla HTTPS con un certificato creato qui; ogni
#    amico ne ricorda l'impronta al primo collegamento e da li' in poi non
#    accetta altro (password, gettone e video non viaggiano in chiaro);
# 2. il server chiede al router di casa di aprire quella sola porta (NAT-PMP,
#    poi UPnP), come fanno Plex e le console. Se il router non lo permette o
#    l'operatore non da' un indirizzo pubblico, lo dice e resta la strada di
#    Tailscale. Niente servizi esterni: si parla solo con il proprio router.

SHARE_CERT = DATA / "share_cert.pem"
SHARE_KEY = DATA / "share_key.pem"
NATPMP_PORT = int(os.environ.get("NATPMP_PORT", "5351"))
SSDP_PORT = int(os.environ.get("SSDP_PORT", "1900"))
IN_DOCKER = Path("/.dockerenv").exists()
# Gli indirizzi che i router di casa usano quasi sempre
ROUTERS = ("192.168.1.1", "192.168.0.1", "192.168.1.254", "192.168.178.1", "192.168.100.1",
           "192.168.2.1", "192.168.8.1", "192.168.50.1", "192.168.68.1", "192.168.88.1",
           "192.168.10.1", "192.168.3.1", "192.168.0.254", "192.168.4.1", "192.168.5.1",
           "192.168.11.1", "192.168.31.1", "192.168.123.254", "10.0.0.1", "10.0.0.138",
           "10.0.1.1", "10.1.1.1", "172.16.0.1")
share_tls = {"on": False, "pin": ""}
lan = {"ip": ""}                 # l'indirizzo di questo PC in casa (lo si impara da chi apre l'app)
portmap = {"ok": False, "method": "", "router": "", "ip": "", "port": 0, "public": False,
           "error": "", "at": 0.0}
portmap_wake = threading.Event()
LAN_NET = re.compile(r"^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)\d")
# Gli indirizzi di Tailscale (100.64.0.0/10)
TS_NET = re.compile(r"^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$")
TLS_ANY = ssl.create_default_context()
TLS_ANY.check_hostname = False
TLS_ANY.verify_mode = ssl.CERT_NONE      # non ci si fida di un ente: si confronta l'impronta ricordata


def share_cert():
    """Il certificato della porta per gli amici (creato una volta, resta con il
    catalogo). None se non si riesce a crearlo: la porta resta in chiaro."""
    try:
        if not (SHARE_CERT.is_file() and SHARE_KEY.is_file()):
            subprocess.run(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt",
                            "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", str(SHARE_KEY),
                            "-out", str(SHARE_CERT), "-days", "7300", "-subj", "/CN=BunkerPlex"],
                           capture_output=True, timeout=60, check=True)
        der = ssl.PEM_cert_to_DER_cert(SHARE_CERT.read_text("ascii"))
        share_tls.update(on=True, pin=hashlib.sha256(der).hexdigest())
        return str(SHARE_CERT), str(SHARE_KEY)
    except Exception as ex:
        print("Certificato per gli amici non creato (la porta resta non cifrata):", repr(ex), flush=True)
        return None


def learn_lan(scope):
    """Chi apre BunkerPlex da casa scrive l'indirizzo di questo PC (es. 192.168.1.50):
    dentro Docker e' l'unico modo per conoscerlo, e serve per parlare con il router."""
    for k, v in scope.get("headers") or ():
        if k == b"host":
            host = v.decode("latin-1").rsplit(":", 1)[0]
            if LAN_NET.match(host) and re.fullmatch(r"[\d.]{7,15}", host) and host != lan["ip"]:
                lan["ip"] = host
                portmap_wake.set()
            elif TS_NET.match(host) and host not in (tailscale_ip(), tailnet["ip"]):
                learn_tailscale(host)
            return


def tailscale_ip():
    """L'indirizzo Tailscale di questo PC: lo passa "Installa BunkerPlex" oppure
    lo si impara da chi apre l'app passando da Tailscale. Vuoto = niente Tailscale."""
    env = os.environ.get("BUNKERPLEX_TAILSCALE_IP", "").strip()
    if TS_NET.match(env):
        return env
    return (config.get("share") or {}).get("tailscale", "")


def learn_tailscale(ip):
    with config_lock:
        config.setdefault("share", {})["tailscale"] = ip
        save_config()
    portmap_wake.set()                   # con Tailscale la porta sul router si richiude
    for f in get_friends():              # indirizzo nuovo: lo si dice subito agli amici
        threading.Thread(target=friend_sync, args=(f,), daemon=True).start()


def auto_port():
    """Si apre la porta sul router solo se non c'e' Tailscale: con Tailscale gli
    amici entrano da li' e l'indirizzo pubblico di casa non si da' a nessuno."""
    return (config.get("share") or {}).get("auto_port", True) is not False and not tailscale_ip()


def my_address():
    """L'indirizzo con cui un amico raggiunge questo server: quello scritto a
    mano, poi quello del Tailscale dentro BunkerPlex, poi quello di un Tailscale
    installato sul computer, poi quello pubblico trovato aprendo la porta sul router."""
    sh = config.get("share") or {}
    if sh.get("manual") and sh.get("address"):
        return sh["address"]
    if tailnet_on() and SHARE_PORT:
        return f"{'https' if share_tls['on'] else 'http'}://{tailnet['ip']}:{SHARE_PORT}"
    if tailscale_ip() and SHARE_PORT:
        return f"{'https' if share_tls['on'] else 'http'}://{tailscale_ip()}:{SHARE_PORT}"
    if portmap["ok"] and portmap["public"]:
        return f"{'https' if share_tls['on'] else 'http'}://{portmap['ip']}:{portmap['port']}"
    return sh.get("address") or ""


def router_candidates():
    fixed = os.environ.get("ROUTER_IP", "")
    if fixed:                    # router indicato a mano: non si cerca altrove
        return [fixed]
    out = [(config.get("share") or {}).get("router", "")]
    if lan["ip"]:
        net = lan["ip"].rsplit(".", 1)[0]
        out += [net + ".1", net + ".254"]
    out += ROUTERS
    seen = []
    for r in out:
        if r and r not in seen:
            seen.append(r)
    return seen


def natpmp_scan(routers):
    """Chi tra i possibili router risponde a NAT-PMP: [(router, indirizzo pubblico)]."""
    found = []
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.settimeout(0.3)
        for attempt in range(2):
            for r in routers:
                try:
                    s.sendto(b"\x00\x00", (r, NATPMP_PORT))
                except OSError:
                    pass
            end = time.time() + 0.7
            while time.time() < end:
                try:
                    data, addr = s.recvfrom(64)
                except socket.timeout:
                    continue
                except OSError:      # su Windows: "porta irraggiungibile" di un indirizzo vuoto
                    continue
                if len(data) >= 12 and data[1] == 128 and data[2:4] == b"\x00\x00" \
                        and addr[0] in routers and addr[0] not in [f[0] for f in found]:
                    found.append((addr[0], socket.inet_ntoa(data[8:12])))
            if found:
                break
    finally:
        s.close()
    return found


def natpmp_map(router, port, lifetime):
    """Chiede al router di girare la porta 'port' a questo PC. Restituisce la
    porta pubblica ottenuta, None se rifiuta. lifetime=0 la richiude."""
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.settimeout(0.8)
        ask = struct.pack("!BBHHHI", 0, 2, 0, port, port if lifetime else 0, lifetime)
        for attempt in range(3):
            try:
                s.sendto(ask, (router, NATPMP_PORT))
                data, _ = s.recvfrom(64)
            except OSError:
                continue
            if len(data) >= 16 and data[1] == 130:
                _, _, result, _, _, external, _ = struct.unpack("!BBHIHHI", data[:16])
                return (external or port) if result == 0 else None
    finally:
        s.close()
    return None


LOCAL_HTTP = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect)
IGD_SERVICES = ("WANIPConnection", "WANPPPConnection")


def ssdp_find(routers):
    """Cerca il router che parla UPnP: prima con la ricerca normale (funziona
    quando il server gira direttamente sul PC), poi chiedendo uno per uno agli
    indirizzi probabili (dentro Docker la ricerca normale non esce).
    Restituisce gli indirizzi delle descrizioni trovate."""
    found = []
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.settimeout(0.3)
        for st in ("urn:schemas-upnp-org:device:InternetGatewayDevice:1",
                   "urn:schemas-upnp-org:device:InternetGatewayDevice:2", "upnp:rootdevice"):
            msg = ("M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: \"ssdp:discover\"\r\n"
                   f"MX: 1\r\nST: {st}\r\n\r\n").encode()
            for target in ([] if os.environ.get("ROUTER_IP") else ["239.255.255.250"]) + list(routers):
                try:
                    s.sendto(msg, (target, 1900 if target.startswith("239.") else SSDP_PORT))
                except OSError:
                    pass
        end = time.time() + 1.6
        while time.time() < end:
            try:
                data, addr = s.recvfrom(2048)
            except OSError:
                continue
            m = re.search(rb"(?im)^location:\s*(http://\S+)", data)
            if m:
                loc = m.group(1).decode("latin-1")
                host = urllib.parse.urlsplit(loc).hostname or ""
                # La descrizione deve stare sul dispositivo che ha risposto, in casa
                if host == addr[0] and (LAN_NET.match(host) or host in routers) and loc not in found:
                    found.append(loc)
    finally:
        s.close()
    return found


def upnp_service(location):
    """Dalla descrizione del router: (indirizzo dei comandi, tipo di servizio)."""
    with LOCAL_HTTP.open(location, timeout=4) as r:
        xml = r.read(1 << 20)
    import xml.etree.ElementTree as ET
    root = ET.fromstring(xml)
    base = location
    for el in root.iter():
        tag = el.tag.rsplit("}", 1)[-1]
        if tag == "URLBase" and (el.text or "").strip().startswith("http://"):
            base = el.text.strip()
        if tag == "service":
            fields = {c.tag.rsplit("}", 1)[-1]: (c.text or "").strip() for c in el}
            if any(name in fields.get("serviceType", "") for name in IGD_SERVICES) and fields.get("controlURL"):
                control = urllib.parse.urljoin(base, fields["controlURL"])
                if urllib.parse.urlsplit(control).hostname == urllib.parse.urlsplit(location).hostname:
                    return control, fields["serviceType"]
    return None


def upnp_call(control, service, action, args):
    body = ('<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" '
            's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>'
            f'<u:{action} xmlns:u="{service}">' +
            "".join(f"<{k}>{v}</{k}>" for k, v in args) + f"</u:{action}></s:Body></s:Envelope>").encode()
    req = urllib.request.Request(control, data=body, method="POST", headers={
        "Content-Type": 'text/xml; charset="utf-8"', "SOAPAction": f'"{service}#{action}"'})
    try:
        with LOCAL_HTTP.open(req, timeout=5) as r:
            return r.read(1 << 16).decode("utf-8", "replace")
    except urllib.error.HTTPError as ex:
        text = ex.read(1 << 16).decode("utf-8", "replace")
        ex.close()
        m = re.search(r"<errorCode>(\d+)</errorCode>", text)
        raise OSError(f"UPnP {m.group(1) if m else ex.code}")


def upnp_map(location, port):
    """Apre la porta con UPnP. Restituisce (comandi, servizio, indirizzo pubblico)."""
    found = upnp_service(location)
    if not found:
        raise OSError("il router non offre l'apertura delle porte")
    control, service = found
    client = lan["ip"]
    if not client and not IN_DOCKER:     # server direttamente sul PC: l'indirizzo e' quello della scheda di rete
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            s.connect((urllib.parse.urlsplit(control).hostname, 9))
            client = s.getsockname()[0]
        finally:
            s.close()
    if not client:
        raise OSError("apri una volta BunkerPlex dalla TV o dal telefono: serve per conoscere l'indirizzo di questo PC")
    args = [("NewRemoteHost", ""), ("NewExternalPort", port), ("NewProtocol", "TCP"),
            ("NewInternalPort", port), ("NewInternalClient", client), ("NewEnabled", 1),
            ("NewPortMappingDescription", "BunkerPlex amici"), ("NewLeaseDuration", 7200)]
    try:
        upnp_call(control, service, "AddPortMapping", args)
    except OSError as ex:
        if "725" not in str(ex):         # 725: il router accetta solo aperture senza scadenza
            raise
        upnp_call(control, service, "AddPortMapping", args[:-1] + [("NewLeaseDuration", 0)])
    text = upnp_call(control, service, "GetExternalIPAddress", [])
    m = re.search(r"<NewExternalIPAddress>\s*([\d.]+)\s*</NewExternalIPAddress>", text)
    return control, service, m.group(1) if m else ""


def is_public(ip):
    try:
        return ipaddress.ip_address(ip).is_global
    except ValueError:
        return False


def portmap_open():
    """Apre (o rinnova) la porta per gli amici sul router di casa."""
    port = SHARE_PORT
    before = my_address()
    routers = router_candidates()
    done, error = None, "il router non risponde: attiva UPnP (o NAT-PMP) nelle sue impostazioni, oppure usa Tailscale"
    for router, ip in natpmp_scan(routers):
        external = natpmp_map(router, port, 7200)
        if external:
            done = {"method": "NAT-PMP", "router": router, "ip": ip, "port": external}
            break
    if not done:
        for location in ssdp_find(routers):
            try:
                control, service, ip = upnp_map(location, port)
                done = {"method": "UPnP", "router": urllib.parse.urlsplit(location).hostname, "ip": ip,
                        "port": port, "control": control, "service": service}
                break
            except Exception as ex:
                error = f"il router ha rifiutato ({ex})"
    if not done:
        portmap.update(ok=False, public=False, error=error, at=time.time())
        return
    public = is_public(done["ip"])
    portmap.update(done, ok=True, public=public, at=time.time(),
                   error="" if public else "il router ha aperto la porta, ma il tuo operatore non ti dà un "
                                           "indirizzo pubblico (o c'è un secondo router davanti): da fuori non ci si arriva. Usa Tailscale")
    with config_lock:
        sh = config.setdefault("share", {})
        if sh.get("router") != done["router"]:
            sh["router"] = done["router"]
            save_config()
    if my_address() != before:
        # Indirizzo nuovo (per esempio l'operatore l'ha cambiato): lo si dice subito agli amici
        for f in get_friends():
            threading.Thread(target=friend_sync, args=(f,), daemon=True).start()


def portmap_close():
    try:
        if portmap["method"] == "NAT-PMP":
            natpmp_map(portmap["router"], SHARE_PORT, 0)
        elif portmap["method"] == "UPnP":
            upnp_call(portmap["control"], portmap["service"], "DeletePortMapping",
                      [("NewRemoteHost", ""), ("NewExternalPort", portmap["port"]), ("NewProtocol", "TCP")])
    except Exception:
        pass
    portmap.update(ok=False, public=False, method="", error="", at=time.time())


def portmap_loop():
    """Tiene aperta la porta finche' la condivisione e' accesa: rinnovo ogni 25
    minuti, nuovo tentativo ogni 5 se il router non ha risposto."""
    while True:
        try:
            if SHARE_PORT and share_on() and auto_port() and not tailnet_on():
                portmap_open()
            elif portmap["ok"]:
                portmap_close()
            else:
                portmap.update(error="", at=time.time())
        except Exception as ex:
            portmap.update(ok=False, public=False, error="errore: " + str(ex)[:120], at=time.time())
        portmap_wake.wait(1500 if portmap["ok"] else 300)
        portmap_wake.clear()
        time.sleep(1)


# ---- Tailscale dentro BunkerPlex --------------------------------------------
# Per far arrivare un amico senza toccare router, firewall o porte, BunkerPlex
# porta con se' Tailscale: il server scarica da solo il programma ufficiale
# (pkgs.tailscale.com, impronta controllata), lo fa girare dentro Docker in modalita'
# "userspace" (niente driver, niente permessi speciali) ed entra nella rete
# Tailscale di BunkerPlex con una chiave monouso che gli da' il servizio account.
# Il collegamento parte da qui verso l'esterno: va bene anche dietro il firewall
# di Windows, il doppio router o l'operatore senza indirizzo pubblico. Tra due PC
# il traffico e' diretto quando si puo' (altrimenti passa dai relay di Tailscale),
# sempre cifrato; sopra resta la porta 32501 in HTTPS con l'impronta ricordata.
# Nella rete di BunkerPlex le regole lasciano passare solo la 32501.
# Gira solo se serve: quando questo PC condivide o ha amici dell'account.

TS_DIR = DATA / "tailscale"
TS_RUN = Path(os.environ.get("TS_RUN_DIR", "/tmp/bunkerplex-tailscale"))
TS_SOCK = TS_RUN / "tailscaled.sock"
TS_PROXY = int(os.environ.get("TS_PROXY_PORT", "32510"))
TS_PKGS = "https://pkgs.tailscale.com/stable/"
TS_ARCH = {"x86_64": "amd64", "amd64": "amd64", "aarch64": "arm64", "arm64": "arm64",
           "armv7l": "arm", "armv6l": "arm", "i686": "386", "i386": "386"}
tailnet = {"state": "", "ip": "", "error": "", "at": 0.0, "supported": None, "version": "",
           # Al limite dei dispositivi dell'account: l'elenco, per chiedere quale togliere
           "limit": None, "replace": ""}
tailnet_wake = threading.Event()
tailnet_proc = {"p": None}


def tailnet_on():
    """Tailscale e' acceso e questo PC ha il suo indirizzo 100.x."""
    return tailnet["state"] == "Running" and bool(tailnet["ip"])


def tailnet_wanted():
    if os.environ.get("BUNKERPLEX_TAILSCALE", "1") == "0" or not auth_on():
        return False
    if public_wanted():
        return True
    if tailnet["supported"] is False and time.time() - tailnet["at"] < 6 * 3600:
        return False                 # il servizio account non da' chiavi: si riprova piu' tardi
    sh = config.get("share") or {}
    if share_on() and not (sh.get("manual") and sh.get("address")):
        return True
    with config_lock:
        if any(f.get("via") == "account" for f in config.get("friends") or []):
            return True
    return self_wanted() and not (sh.get("manual") and sh.get("address"))


def tailnet_binaries():
    """tailscale e tailscaled nella cartella del catalogo: scaricati una volta e
    rinnovati ogni mese (Tailscale smette di accettare le versioni molto vecchie)."""
    arch = TS_ARCH.get(platform.machine().lower())
    if not arch:
        raise OSError("processore non supportato: " + platform.machine())
    bindir = TS_DIR / "bin"
    have = all((bindir / n).is_file() for n in ("tailscale", "tailscaled"))
    if have and time.time() - (bindir / "tailscaled").stat().st_mtime < 30 * 86400:
        return bindir
    try:
        with urllib.request.urlopen(TS_PKGS + "?mode=json", timeout=20) as r:
            name = str(json.load(r)["Tarballs"][arch])
        if not re.fullmatch(r"tailscale_[\d.]+_[\w]+\.tgz", name):
            raise OSError("risposta inattesa da pkgs.tailscale.com")
        with urllib.request.urlopen(TS_PKGS + name + ".sha256", timeout=20) as r:
            want = r.read(200).decode("ascii", "replace").split()[0].lower()
        with urllib.request.urlopen(TS_PKGS + name, timeout=600) as r:
            blob = r.read(300 << 20)
        if not re.fullmatch(r"[0-9a-f]{64}", want) or hashlib.sha256(blob).hexdigest() != want:
            raise OSError("il file scaricato non corrisponde all'impronta pubblicata")
        tmp = TS_DIR / "bin.nuovo"
        shutil.rmtree(tmp, ignore_errors=True)
        tmp.mkdir(parents=True)
        with tarfile.open(fileobj=io.BytesIO(blob), mode="r:gz") as tar:
            for m in tar.getmembers():
                base = m.name.rsplit("/", 1)[-1]
                if m.isfile() and base in ("tailscale", "tailscaled"):
                    (tmp / base).write_bytes(tar.extractfile(m).read())
                    os.chmod(tmp / base, 0o755)
        if not all((tmp / n).is_file() for n in ("tailscale", "tailscaled")):
            raise OSError("pacchetto di Tailscale incompleto")
        shutil.rmtree(bindir, ignore_errors=True)
        tmp.rename(bindir)
        tailnet["version"] = name.split("_")[1]
        return bindir
    except Exception:
        if have:                     # niente Internet o sito fermo: va bene la copia di prima
            return bindir
        raise


def tailnet_cli(*args, timeout=30):
    exe = TS_RUN / "tailscale"
    return subprocess.run([str(exe), "--socket", str(TS_SOCK), *args],
                          capture_output=True, text=True, timeout=timeout)


def tailnet_start():
    """Accende tailscaled. I programmi girano da una copia dentro il contenitore
    (dalla cartella del catalogo, su un disco di Windows, non sempre si possono avviare)."""
    bindir = tailnet_binaries()
    TS_RUN.mkdir(parents=True, exist_ok=True)
    for n in ("tailscale", "tailscaled"):
        shutil.copy2(bindir / n, TS_RUN / n)
        os.chmod(TS_RUN / n, 0o755)
    (TS_DIR / "stato").mkdir(parents=True, exist_ok=True)
    log = open(TS_RUN / "tailscaled.log", "ab")
    tailnet_proc["p"] = subprocess.Popen(
        [str(TS_RUN / "tailscaled"), "--tun=userspace-networking", "--statedir", str(TS_DIR / "stato"),
         "--socket", str(TS_SOCK), "--port", "0", "--no-logs-no-support",
         "--outbound-http-proxy-listen", f"127.0.0.1:{TS_PROXY}"],
        stdout=log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL)
    log.close()
    for _ in range(40):
        if TS_SOCK.exists():
            break
        time.sleep(0.25)


def tailnet_stop():
    p = tailnet_proc["p"]
    if p and p.poll() is None:
        p.terminate()
        try:
            p.wait(10)
        except subprocess.TimeoutExpired:
            p.kill()
    tailnet_proc["p"] = None
    tailnet.update(state="", ip="")


def tailnet_key():
    """Una chiave monouso per entrare nella rete di BunkerPlex, dal servizio
    account (con il gettone di un profilo collegato di questo PC)."""
    con = db(raw=True)
    try:
        rows = con.execute("SELECT id, token FROM users WHERE cloud_id IS NOT NULL AND token IS NOT NULL "
                           "AND must_change=0").fetchall()
    finally:
        con.close()
    if not rows:
        raise FriendDown("serve essere entrati con un account")
    rows = sorted(rows, key=lambda r: not friends_shared(r["id"]))
    body = {"sid": pc_id(), "host": "bunkerplex-" + pc_id(), "kind": "pc", "label": pc_name()}
    if tailnet["replace"]:
        body["replace"] = tailnet["replace"]
    try:
        got = accounts.call("POST", "/tailscale/key", body, rows[0]["token"])
    except accounts.CloudError as ex:
        if ex.status == 404:
            tailnet.update(supported=False)
        if ex.status == 409 and isinstance(ex.data.get("devices"), list):
            # Troppi dispositivi nell'account: l'interfaccia chiede quale togliere
            tailnet.update(limit={"limit": ex.data.get("limit") or 4, "devices": ex.data["devices"]})
        tailnet["replace"] = ""
        raise FriendDown(ex.detail, ex.status)
    except accounts.CloudOffline:
        raise FriendDown("niente Internet")
    tailnet.update(limit=None, replace="")
    key = str(got.get("key") or "")
    if not key.startswith("tskey-"):
        raise FriendDown("risposta non valida dal servizio account")
    tailnet["supported"] = True
    return key


def tailnet_check():
    """Legge lo stato di tailscaled; se va fatto l'ingresso nella rete, lo fa."""
    out = tailnet_cli("status", "--json", "--peers=false", timeout=15)
    st = json.loads(out.stdout or "{}")
    state = str(st.get("BackendState") or "")
    if state in ("NeedsLogin", "Stopped", "NoState"):
        key = tailnet_key()
        up = tailnet_cli("up", "--authkey", key, "--hostname", "bunkerplex-" + pc_id(),
                         "--accept-dns=false", "--accept-routes=false", "--reset", timeout=90)
        if up.returncode:
            raise FriendDown((up.stderr or up.stdout or "ingresso non riuscito").strip()[:200])
        st = json.loads(tailnet_cli("status", "--json", "--peers=false", timeout=15).stdout or "{}")
        state = str(st.get("BackendState") or "")
    ips = [ip for ip in (st.get("Self") or {}).get("TailscaleIPs") or [] if TS_NET.match(str(ip))]
    return state, (ips[0] if ips else "")


def tailnet_loop():
    """Tiene acceso Tailscale finche' serve. Quando cambia l'indirizzo 100.x lo
    si pubblica subito nella rubrica degli amici."""
    wait = 20
    while True:
        before = my_address()
        try:
            if tailnet_wanted():
                p = tailnet_proc["p"]
                if p is None or p.poll() is not None:
                    tailnet_start()
                state, ip = tailnet_check()
                tailnet.update(state=state, ip=ip if state == "Running" else "", error="", at=time.time())
                wait = 60 if tailnet_on() else 20
                if tailnet_on():
                    public_sync()
            elif tailnet_proc["p"]:
                tailnet_stop()
                public.update(url="", on=False)
        except Exception as ex:
            msg = str(ex) if isinstance(ex, (FriendDown, OSError)) else repr(ex)
            tailnet.update(state="", ip="", error=msg[:200], at=time.time())
            print("Tailscale:", msg[:300], flush=True)
            wait = min(max(wait * 2, 60), 1800)
        if my_address() != before:
            portmap_wake.set()           # con Tailscale la porta sul router non serve piu'
            sync_soon()                  # indirizzo nuovo nella rubrica degli amici
            for f in get_friends():
                if f.get("via") != "account":
                    threading.Thread(target=friend_sync, args=(f,), daemon=True).start()
        tailnet_wake.wait(wait)
        tailnet_wake.clear()


def via_tailnet(url):
    """Un indirizzo della rete di BunkerPlex: ci si arriva solo passando da Tailscale."""
    try:
        return bool(TS_NET.match(urllib.parse.urlsplit(url).hostname or ""))
    except ValueError:
        return False


def tailnet_proxy():
    if not tailnet_on():
        raise FriendDown("collegamento con gli amici in preparazione")
    return urllib.request.ProxyHandler({"http": f"http://127.0.0.1:{TS_PROXY}",
                                        "https": f"http://127.0.0.1:{TS_PROXY}"})


# Il vecchio canale tra server (amici e altri tuoi PC dentro il tuo server, porta 32501)
# e' spento (Francesco 09/12, «un solo BunkerPlex»): gli amici e gli altri server si
# aprono dall'app, direttamente, con l'account. Si riaccende solo per prova con
# BUNKERPLEX_LEGACY_FRIENDS=1.
LEGACY_FRIENDS = os.environ.get("BUNKERPLEX_LEGACY_FRIENDS", "") == "1"


def get_friends():
    """I collegamenti agli amici. Dentro la richiesta di un profilo, solo quelli che
    vede lui: i vecchi (del PC) e quelli degli amici del suo account."""
    if not LEGACY_FRIENDS:
        return []
    with config_lock:
        out = json.loads(json.dumps(config.get("friends") or []))
    u = CURRENT.get()
    if u is not None and u.get("guest"):
        return []                    # gli amici del proprietario non sono suoi
    if u is not None and not u.get("friend"):
        out = [f for f in out if not f.get("owner") or f["owner"] == u["id"]]
    return out


def friend_by_n(n):
    for f in get_friends():
        if f["n"] == n:
            return f
    return None


def fvid(n, rid):
    return FRIEND_BASE + (n - 1) * FRIEND_SPAN + rid


def friend_of(vid):
    """Da un id 'di un amico' a (amico, id sul suo server)."""
    n, rid = divmod(vid - FRIEND_BASE, FRIEND_SPAN)
    f = friend_by_n(n + 1)
    if not f:
        raise HTTPException(404, "Questo amico non è più tra i tuoi collegamenti")
    return f, rid


def friend_quality():
    q = str(config.get("friend_quality") or "720")
    return q if q in QUALITIES else "720"


def friend_mark(n, online, error=""):
    if n:
        friend_status.setdefault(n, {}).update(online=online, tried=time.time(), error=error)


def friend_usable(n):
    """Un amico appena trovato spento non si riprova a ogni richiesta: per 30
    secondi si risponde subito con la copia locale (la Home non deve aspettare)."""
    s = friend_status.get(n) or {}
    return s.get("online") is not False or time.time() - s.get("tried", 0) > 30


lan_fails = {}                   # indirizzo di casa -> quando non ha risposto


def friend_open(f, path, timeout=5, headers=None, method="GET", data=None):
    """Un altro tuo PC si prova prima nella rete di casa (se ci sei e' piu' veloce
    e va anche senza Internet), poi da Tailscale. Per 2 minuti dopo un tentativo a
    vuoto l'indirizzo di casa si salta, cosi' fuori casa non si aspetta."""
    lan_ = f.get("lan") or ""
    if lan_ and lan_ != f["url"] and time.time() - lan_fails.get(lan_, 0) > 120:
        try:
            r = friend_open_at(f, lan_, path, min(timeout, 2), headers, method, data)
            if f.get("n"):
                friend_status.setdefault(f["n"], {})["route"] = "lan"
            return r
        except urllib.error.HTTPError:
            raise                        # il PC risponde: l'errore e' suo, non della strada
        except Exception:
            lan_fails[lan_] = time.time()
    r = friend_open_at(f, f["url"], path, timeout, headers, method, data)
    if f.get("n"):
        friend_status.setdefault(f["n"], {})["route"] = "tailscale" if via_tailnet(f["url"]) else "internet"
    return r


def friend_open_at(f, base, path, timeout=5, headers=None, method="GET", data=None):
    h = {"X-Share-Token": f.get("token") or "", "User-Agent": "BunkerPlex/" + VERSION}
    h.update(headers or {})
    req = urllib.request.Request(base + "/api/share" + path, data=data, headers=h, method=method)
    # Verso un 100.x si passa dal Tailscale dentro BunkerPlex, se e' acceso
    # (altrimenti, come prima, dal Tailscale eventualmente installato sul computer)
    extra = [tailnet_proxy()] if via_tailnet(base) and tailnet_on() else []
    if not base.startswith("https://"):
        if extra:
            return urllib.request.build_opener(_NoRedirect, *extra).open(req, timeout=timeout)
        return friend_opener.open(req, timeout=timeout)
    pin = f.get("pin")

    class Pinned(http.client.HTTPSConnection):
        """Collegamento cifrato che accetta solo il certificato ricordato per questo
        amico (al primo collegamento non c'e' ancora: lo si prende e lo si ricorda)."""

        def connect(self):
            super().connect()
            got = hashlib.sha256(self.sock.getpeercert(True)).hexdigest()
            if pin and not hmac.compare_digest(got, pin):
                self.close()
                raise ssl.SSLError("certificato cambiato")
            f["_pin"] = got

    class Handler(urllib.request.HTTPSHandler):
        def https_open(self, r):
            return self.do_open(Pinned, r, context=TLS_ANY)

    return urllib.request.build_opener(_NoRedirect, Handler, *extra).open(req, timeout=timeout)


def friend_set(n, **fields):
    with config_lock:
        for f in config.get("friends") or []:
            if f["n"] == n:
                f.update(fields)
                save_config()
                return


def http_detail(ex):
    try:
        return str(json.loads(ex.read(4096)).get("detail") or "")[:200]
    except Exception:
        return ""


def friend_json(f, path, timeout=5, body=None):
    """Una risposta JSON dal server dell'amico. FriendDown se non si arriva a lui
    o se rifiuta l'accesso; mai attese lunghe."""
    n = f.get("n")
    headers = {"Accept-Encoding": "gzip"}
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    try:
        with friend_open(f, path, timeout, headers, "POST" if data else "GET", data) as r:
            raw = r.read(64 << 20)
            if (r.headers.get("Content-Encoding") or "").lower() == "gzip":
                raw = gzip.decompress(raw)
            out = json.loads(raw)
    except urllib.error.HTTPError as ex:
        detail = http_detail(ex)
        ex.close()
        if ex.code == 404 and body is None:
            friend_mark(n, True)
            raise HTTPException(404, "Questo titolo non c'è più su quel server")
        friend_mark(n, False, detail or f"errore {ex.code}")
        raise FriendDown(detail or f"errore {ex.code}", ex.code)
    except Exception as ex:
        why = "non raggiungibile"
        if "certificato cambiato" in str(ex):
            why = ("il certificato del suo server è cambiato: se ha reinstallato BunkerPlex, "
                   "togli l'amico e rimanda la richiesta")
        friend_mark(n, False, why)
        raise FriendDown(why)
    friend_mark(n, True)
    if n and f.get("_pin") and not f.get("pin"):     # primo collegamento cifrato: da ora vale solo questo certificato
        f["pin"] = f["_pin"]
        friend_set(n, pin=f["pin"])
    return out


def friend_bytes(f, path, timeout=6, limit=8 << 20, mark=True):
    """Un file piccolo (immagine, sottotitoli) dall'amico; None se non arriva."""
    n = f["n"]
    if not friend_usable(n):
        return None
    try:
        with friend_open(f, path, timeout) as r:
            data = r.read(limit + 1)
    except urllib.error.HTTPError as ex:
        ex.close()
        return None
    except Exception:
        if mark:
            friend_mark(n, False, "non raggiungibile")
        return None
    return data if 0 < len(data) <= limit else None


# ---- Copia locale del catalogo dell'amico ----------------------------------

def fc_path(n, name):
    return FRIENDS_DIR / str(n) / name


def fc_load(n, name):
    """(contenuto, eta' in secondi) di un file della copia locale; (None, 0) se manca."""
    p = fc_path(n, name)
    try:
        mtime = p.stat().st_mtime
    except OSError:
        return None, 0
    known = fc_memory.get(str(p))
    if not known or known[0] != mtime:
        try:
            known = (mtime, json.loads(p.read_text("utf-8")))
        except (OSError, ValueError):
            return None, 0
        if len(fc_memory) > 300:
            fc_memory.clear()
        fc_memory[str(p)] = known
    return known[1], max(0, time.time() - mtime)


def fc_save(n, name, data):
    if not friend_by_n(n):           # tolto nel frattempo: non si ricrea la sua cartella
        return
    p = fc_path(n, name)
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(".tmp%d" % threading.get_ident())
    tmp.write_text(json.dumps(data, ensure_ascii=False), "utf-8")
    os.replace(tmp, p)


def friend_data(f, name, path, max_age=600, timeout=5):
    """Catalogo dell'amico: la copia locale se e' fresca, altrimenti si chiede a
    lui (attesa breve); se non risponde va bene anche la copia vecchia."""
    n = f["n"]
    cached, age = fc_load(n, name)
    if cached is not None and age < max_age:
        return cached
    if friend_usable(n):
        try:
            data = friend_json(f, path, timeout)
            fc_save(n, name, data)
            return data
        except FriendDown:
            pass
    if cached is not None:
        return cached
    raise HTTPException(502, f"«{f['name']}» non è raggiungibile e questa pagina non è ancora in memoria")


def friend_sync(f):
    """Aggiorna la copia locale di raccolte ed elenchi (in sottofondo)."""
    n = f["n"]
    lock = friend_locks.setdefault(n, threading.Lock())
    if not lock.acquire(blocking=False):
        return
    try:
        if f.get("via") == "account" and not f.get("token"):
            friend_ticket_login(f)       # amico dell'account: si entra col biglietto
        try:
            libs = friend_json(f, "/libraries", timeout=6)
        except FriendDown as ex:
            if f.get("via") != "account" or ex.code != 401:
                raise
            friend_ticket_login(f)       # gettone non piu' valido: biglietto nuovo
            libs = friend_json(f, "/libraries", timeout=6)
        clean = []
        for l in libs if isinstance(libs, list) else []:
            if isinstance(l, dict) and _is_id(l.get("id")):
                clean.append({"id": l["id"], "name": str(l.get("name") or "Raccolta")[:40],
                              "movies": int(_num(l.get("movies"))), "shows": int(_num(l.get("shows"))),
                              "sync": l["sync"] if re.fullmatch(r"[0-9a-f]{16}", str(l.get("sync") or "")) else ""})
        fc_save(n, "libraries.json", clean)
        everything = []
        for l in clean:
            items = friend_json(f, f"/libraries/{l['id']}/items", timeout=20)
            if isinstance(items, list):
                fc_save(n, f"lib_{l['id']}.json", items)
                everything += items
        friend_status.setdefault(n, {})["synced"] = time.time()
        friend_hello(f)
        # Le locandine: scaricate una volta, poi si vedono anche con l'amico spento
        for x in everything:
            m = F_IMG.match(x.get("poster") or "") if isinstance(x, dict) else None
            if m and not fc_path(n, "img/" + m.group(1)).exists():
                if not friend_by_n(n) or not friend_image_file(f, m.group(1)):
                    break
                time.sleep(0.05)
    except FriendDown as ex:
        if f.get("via") == "account" and (friend_status.get(n) or {}).get("online") is not False:
            friend_mark(n, False, str(ex))
    except Exception as ex:
        print("Amico", f.get("name"), "- aggiornamento non riuscito:", ex, flush=True)
    finally:
        lock.release()


def friend_hello(f):
    """Dice all'amico a quale indirizzo trova questo server, se e' cambiato
    dall'ultima volta (cosi' il collegamento di ritorno non si perde)."""
    mine = my_address()
    if not mine or not f.get("account") or f.get("told") == mine:
        return
    try:
        with friend_open(f, "/hello", 6, {"Content-Type": "application/json"}, "POST",
                         json.dumps({"url": mine}).encode()) as r:
            r.read(4096)
        friend_set(f["n"], told=mine)
    except Exception:
        pass                     # si riprova al prossimo giro


def friends_loop():
    """Tiene aggiornata la copia locale: ogni 10 minuti se l'amico risponde,
    un tentativo al minuto se e' spento. Mai dentro una richiesta dell'utente."""
    while True:
        time.sleep(15)
        try:
            for f in get_friends():
                s = friend_status.get(f["n"]) or {}
                due = 600 if s.get("online") and s.get("synced") else 60
                if time.time() - max(s.get("tried", 0) if not s.get("online") else 0,
                                     s.get("synced", 0)) >= due:
                    friend_sync(f)
        except Exception as ex:
            print("Amici:", ex, flush=True)


# ---- Dal catalogo dell'amico a quello che l'interfaccia si aspetta ---------

F_IMG = re.compile(r"^/api/image/([\w.\-]{1,120}\.(?:jpg|jpeg|png|webp))$", re.I)
F_REF = re.compile(r"^/api/(thumb|stream|transcode)/(\d{1,8})$")
F_SUB = re.compile(r"^/api/subs/(\d{1,8})/(\d{1,3})$")
F_ID = {"id", "show_id", "library_id", "next"}
F_URL = {"poster", "backdrop", "thumb", "photo", "url", "transcode"}
F_NUM = {"year", "year_to", "season", "episode", "count", "total", "episodes", "seasons_count",
         "unwatched", "number", "bits", "size", "index", "duration", "position", "added_at",
         "latest", "rating", "start", "width", "height", "intro_start", "intro_end", "credits",
         "recap_start", "recap_end"}
F_CODE = {"vcodec", "acodec", "codec", "lang"}
F_KINDS = ("movie", "episode", "show", "collection")


def _is_id(v):
    return isinstance(v, int) and not isinstance(v, bool) and 0 < v < FRIEND_SPAN


def _num(v):
    return v if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) else 0


def f_url(n, v):
    """Gli indirizzi dentro il catalogo dell'amico diventano indirizzi di questo
    server (che fa da tramite). Qualsiasi altra cosa viene scartata."""
    if not isinstance(v, str):
        return None
    m = F_IMG.match(v)
    if m:
        return f"/api/friend/{n}/image/{m.group(1)}"
    m = F_REF.match(v)
    if m:
        return f"/api/{m.group(1)}/{fvid(n, int(m.group(2)))}"
    m = F_SUB.match(v)
    if m:
        return f"/api/subs/{fvid(n, int(m.group(1)))}/{m.group(2)}"
    return None


def friend_states(n):
    """Visto e punto di ripresa dei titoli di un amico (tenuti qui, in locale)."""
    con = db()
    try:
        rows = {r["item"]: r for r in con.execute("SELECT * FROM friend_state WHERE friend=?", (n,))}
    finally:
        con.close()
    seen = {}
    for r in rows.values():
        if r["watched"] and r["show"]:
            seen[r["show"]] = seen.get(r["show"], 0) + 1
    return rows, seen


def f_adapt(f, x, st=None):
    """Ricopia un pezzo di catalogo dell'amico: id e indirizzi tradotti, tipi
    controllati (non ci si fida alla cieca di un altro server), stato locale."""
    n = f["n"]
    if isinstance(x, list):
        return [f_adapt(f, v, st) for v in x]
    if not isinstance(x, dict):
        return x if isinstance(x, (str, bool)) or x is None else (_num(x) if _num(x) == x else None)
    out = {}
    for k, v in x.items():
        if k in F_ID:
            out[k] = fvid(n, v) if _is_id(v) else (0 if k == "next" else None)
        elif k in F_URL:
            out[k] = f_url(n, v)
        elif k in F_NUM and not isinstance(v, list):    # 'episodes' e' un numero nella serie, un elenco nella stagione
            out[k] = v if v is not None and _num(v) == v and not isinstance(v, bool) else None
        elif k in F_CODE:
            out[k] = re.sub(r"[^a-z0-9_]", "", str(v or "").lower())[:20]
        elif k == "quality":
            out[k] = v if v in ("4K", "1080p", "720p", "SD") else ""
        elif k == "kind":
            out[k] = v if v in F_KINDS else "movie"
        else:
            out[k] = f_adapt(f, v, st)
    kind = out.get("kind")
    if kind:
        out["friend"] = f["name"]
        out["friend_self"] = bool(f.get("self"))       # un altro tuo PC, non un amico
        out["fav"] = False
        for k in ("genres", "actors"):
            if not isinstance(out.get(k), list):
                out[k] = []
        rid = x.get("id")
        if kind in ("movie", "episode"):
            s = st[0].get(rid) if st else None
            out["watched"] = bool(s and s["watched"])
            out["position"] = s["position"] if s and not s["watched"] else 0
        elif kind == "show":
            eps = int(out.get("episodes") or 0)
            done = min(eps, st[1].get(rid, 0)) if st else 0
            out["unwatched"] = eps - done
            out["watched"] = eps > 0 and done == eps
        else:
            out["unwatched"] = int(out.get("count") or 0)
            out["watched"] = False
    return out


def _up_next(items):
    started = [e for e in items if (e.get("position") or 0) > 20 and not e.get("watched")]
    unwatched = [e for e in items if not e.get("watched")]
    return started[0] if started else (unwatched[0] if unwatched else (items[0] if items else None))


def friend_library_items(vid):
    f, rid = friend_of(vid)
    # Sempre dalla copia locale se c'e' (la rinfresca friends_loop): risposta immediata
    items = friend_data(f, f"lib_{rid}.json", f"/libraries/{rid}/items", max_age=10 ** 9, timeout=15)
    return f_adapt(f, [x for x in items if isinstance(x, dict)] if isinstance(items, list) else [],
                   friend_states(f["n"]))


def _detail(f, name, path):
    d = friend_data(f, name, path)
    if not isinstance(d, dict):
        raise HTTPException(502, f"Risposta non valida dal server di «{f['name']}»")
    return f_adapt(f, d, friend_states(f["n"]))


def friend_show(vid):
    f, rid = friend_of(vid)
    d = _detail(f, f"show_{rid}.json", f"/shows/{rid}")
    seasons = [s for s in d.get("seasons") or [] if isinstance(s, dict) and isinstance(s.get("episodes"), list)]
    d["seasons"] = seasons
    eps = [e for s in seasons for e in s["episodes"] if isinstance(e, dict)]
    d["episodes"] = len(eps)
    d["unwatched"] = sum(1 for e in eps if not e.get("watched"))
    d["watched"] = bool(eps) and d["unwatched"] == 0
    d["up_next"] = _up_next(eps)
    return d


def friend_item(vid):
    f, rid = friend_of(vid)
    return _detail(f, f"item_{rid}.json", f"/items/{rid}")


def friend_collection(vid):
    f, rid = friend_of(vid)
    d = _detail(f, f"coll_{rid}.json", f"/collections/{rid}")
    items = [x for x in d.get("items") or [] if isinstance(x, dict)]
    d["items"] = items
    d["missing"] = [m for m in d.get("missing") or [] if isinstance(m, dict)]
    d["unwatched"] = sum(1 for x in items if not x.get("watched"))
    d["watched"] = bool(items) and d["unwatched"] == 0
    d["up_next"] = _up_next(items)
    return d


def friend_item_meta(f, rid):
    """La scheda di un titolo dell'amico, cosi' com'e' arrivata (None se non si ha)."""
    try:
        d = friend_data(f, f"item_{rid}.json", f"/items/{rid}", max_age=7 * 86400, timeout=4)
    except HTTPException:
        return None
    return d if isinstance(d, dict) else None


def friend_put_state(n, rid, show, position, watched, played, forget=False):
    """forget: non visto, come mai iniziato (si azzera anche quando l'hai guardato)."""
    con = db()
    try:
        con.execute(
            "INSERT INTO friend_state(friend, item, show, position, watched, last_played) VALUES(?,?,?,?,?,?) "
            "ON CONFLICT(friend, item) DO UPDATE SET show=COALESCE(excluded.show, show), "
            "position=excluded.position, watched=excluded.watched, "
            "last_played=CASE WHEN excluded.last_played>0 THEN excluded.last_played ELSE last_played END",
            (n, rid, show, position, 1 if watched else 0, played))
        if forget:
            con.execute("UPDATE friend_state SET last_played=0 WHERE friend=? AND item=?", (n, rid))
        con.commit()
    finally:
        con.close()


def _show_of(meta):
    return meta["show_id"] if meta and _is_id(meta.get("show_id")) else None


def friend_progress(vid, pos, dur, ended):
    """Punto di ripresa di un titolo dell'amico: resta su questo server."""
    f, rid = friend_of(vid)
    meta = friend_item_meta(f, rid)
    dur = dur or _num((meta or {}).get("duration"))
    finished = ended or (dur > 0 and pos / dur > 0.93)
    friend_put_state(f["n"], rid, _show_of(meta), 0 if finished else pos, finished, time.time())
    m = meta or {}
    note_playing({"id": rid, "friend": f["n"], "kind": m.get("kind"), "title": m.get("title") or "",
                  "year": m.get("year"), "show": m.get("show_title") if isinstance(m.get("show_title"), str) else "",
                  "season": m.get("season"), "episode": m.get("episode")}, pos, dur, finished)
    return {"ok": True, "watched": finished}


def friend_set_watched(vid, on):
    f, rid = friend_of(vid)
    friend_put_state(f["n"], rid, _show_of(friend_item_meta(f, rid)), 0, on, 0, forget=not on)
    return {"ok": True}


def friend_show_watched(vid, on, season=None):
    f, rid = friend_of(vid)
    d = friend_data(f, f"show_{rid}.json", f"/shows/{rid}")
    for s in (d.get("seasons") or []) if isinstance(d, dict) else []:
        if not isinstance(s, dict) or (season is not None and s.get("season") != season):
            continue
        for e in s.get("episodes") or []:
            if isinstance(e, dict) and _is_id(e.get("id")):
                friend_put_state(f["n"], e["id"], rid, 0, on, 0, forget=not on)
    return {"ok": True}


def friend_play(vid):
    """Avvio di un titolo dell'amico. Per non intasare la sua linea, di norma il
    video arriva convertito (720p o 1080p): lo decide 'friend_quality'."""
    f, rid = friend_of(vid)
    try:
        p = friend_json(f, f"/play/{rid}", timeout=6)
    except FriendDown as ex:
        raise HTTPException(502, f"«{f['name']}» non è raggiungibile ({ex}): riprova più tardi")
    if not isinstance(p, dict):
        raise HTTPException(502, f"Risposta non valida dal server di «{f['name']}»")
    friend_item_meta(f, rid)         # la scheda serve poi a «Continua a guardare»
    out = f_adapt(f, p)
    out["friend"] = f["name"]
    out["friend_self"] = bool(f.get("self"))
    out["subs_online"] = False      # i video dell'amico non si toccano: li scarica lui
    out["subs"] = [s for s in out.get("subs") or [] if isinstance(s, dict) and s.get("url")]
    s = friend_states(f["n"])[0].get(rid)
    out["start"] = s["position"] if s and not s["watched"] else 0
    quality = friend_quality()
    if f.get("self") and (friend_status.get(f["n"]) or {}).get("route") == "lan":
        quality = "orig"             # un altro tuo PC nella rete di casa: il file com'e'
    out["friend_quality"] = quality
    if quality != "orig":
        # Arriva convertito: nel player conta la qualita' che vedi, non quella del file
        rank = ["SD", "720p", "1080p", "4K"]
        q = out.get("quality") or ""
        if q in rank and rank.index(q) > rank.index(quality + "p"):
            out["quality"] = quality + "p"
        # Sempre convertito. Il browser lo capisce da 'browser_direct'; l'app TV prova
        # prima 'url': li' trova un file che non e' un video e passa da sola alla conversione.
        out.update(browser_direct=False, url="/api/friend/convert", vcodec="h264", bits=8, hdr=False)
    return out


def friend_tracks(vid):
    f, rid = friend_of(vid)
    try:
        t = friend_json(f, f"/tracks/{rid}", timeout=8)
    except FriendDown:
        t = None
    t = f_adapt(f, t) if isinstance(t, dict) else {}
    t["audio"] = [a for a in t.get("audio") or [] if isinstance(a, dict)]
    return t


def friend_image_file(f, name):
    """Un'immagine dell'amico, dalla copia locale (scaricata la prima volta)."""
    target = fc_path(f["n"], "img/" + name)
    if target.is_file():
        return target
    data = friend_bytes(f, "/image/" + name)
    if not data:
        return None
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_suffix(".tmp%d" % threading.get_ident())
    tmp.write_bytes(data)
    os.replace(tmp, target)
    return target


@app.get("/api/friend/{n}/image/{name}")
def friend_image(n: int, name: str):
    f = friend_by_n(n)
    if not f or not F_IMG.match("/api/image/" + name):
        raise HTTPException(404)
    target = friend_image_file(f, name)
    if not target:
        raise HTTPException(404)
    return FileResponse(target, headers={"Cache-Control": "public, max-age=31536000, immutable",
                                         "X-Content-Type-Options": "nosniff"})


@app.get("/api/friend/convert")
def friend_convert():
    """Non e' un video, apposta: vedi friend_play."""
    return Response(b"BunkerPlex: questo titolo arriva convertito.\n" * 40,
                    media_type="application/octet-stream", headers={"Cache-Control": "no-store"})


def friend_thumb(vid):
    f, rid = friend_of(vid)
    target = fc_path(f["n"], f"img/thumb_{rid}.jpg")
    if not target.is_file():
        # Il fotogramma lo prepara il PC dell'amico: puo' volerci un po', e non dice nulla sul collegamento
        data = friend_bytes(f, f"/thumb/{rid}", timeout=20, mark=False)
        if not data or data[:2] != b"\xff\xd8":
            raise HTTPException(404)
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp = target.with_suffix(".tmp%d" % threading.get_ident())
        tmp.write_bytes(data)
        os.replace(tmp, target)
    return FileResponse(target, headers={"Cache-Control": "public, max-age=86400",
                                         "X-Content-Type-Options": "nosniff"})


def friend_subs(vid, index, offset):
    f, rid = friend_of(vid)
    data = friend_bytes(f, f"/subs/{rid}/{int(index)}?offset={max(0.0, offset):.1f}", timeout=8)
    if not data:
        raise HTTPException(404)
    return Response(data, media_type="text/vtt; charset=utf-8",
                    headers={"X-Content-Type-Options": "nosniff"})


def friend_pipe(f, path, request=None):
    """Fa passare un video dall'amico al dispositivo, senza tenerne copia."""
    headers, method = {}, "GET"
    if request is not None:
        method = request.method
        if request.headers.get("range"):
            headers["Range"] = request.headers["range"]
    try:
        up = friend_open(f, path, 30, headers, method)
    except urllib.error.HTTPError as ex:
        code, total = ex.code, ex.headers.get("Content-Range") or ""
        ex.close()
        if code == 416:
            return Response(status_code=416, headers={"Content-Range": total})
        raise HTTPException(404 if code == 404 else 502,
                            "File non trovato sul disco del server" if code == 404
                            else f"«{f['name']}» ha rifiutato la richiesta")
    except Exception:
        friend_mark(f["n"], False, "non raggiungibile")
        raise HTTPException(502, f"«{f['name']}» non è raggiungibile")
    keep = {k: up.headers[k] for k in ("Content-Length", "Content-Range", "Accept-Ranges")
            if up.headers.get(k)}
    keep["Cache-Control"] = "no-store"
    keep["X-Content-Type-Options"] = "nosniff"
    ctype = (up.headers.get("Content-Type") or "").split(";")[0].strip().lower()
    if not ctype.startswith(("video/", "audio/")):
        ctype = "application/octet-stream"
    if method == "HEAD":
        up.close()
        return Response(status_code=up.status, headers=keep, media_type=ctype)

    async def body():
        # Come per la conversione di casa: se il dispositivo chiude o salta, il
        # 'finally' chiude subito il collegamento e il PC dell'amico smette di lavorare.
        loop = asyncio.get_running_loop()
        try:
            while True:
                chunk = await loop.run_in_executor(None, up.read1, 256 * 1024)
                if not chunk:
                    break
                yield chunk
        finally:
            up.close()

    return StreamingResponse(body(), status_code=up.status, headers=keep, media_type=ctype)


def friend_stream(vid, request):
    f, rid = friend_of(vid)
    return friend_pipe(f, f"/stream/{rid}", request)


def friend_transcode(vid, start, vcopy, audio, aout=""):
    f, rid = friend_of(vid)
    q = {"start": f"{max(0.0, start):.2f}", "audio": max(0, audio)}
    quality = friend_quality()
    if quality == "orig":
        q["vcopy"] = 1 if vcopy else 0
        if aout:
            q["aout"] = aout
    else:
        q["height"] = quality
    return friend_pipe(f, f"/transcode/{rid}?" + urllib.parse.urlencode(q))


# ---- Home e menu: le raccolte degli amici ----------------------------------

def friend_home_rows():
    """Una fila per ogni raccolta di ogni amico. Solo dalla copia locale: la
    Home non aspetta mai la rete."""
    rows = []
    here = local_syncs()
    for f in get_friends():
        try:
            n = f["n"]
            libs, _ = fc_load(n, "libraries.json")
            st = None
            for l in libs or []:
                items, _ = fc_load(n, f"lib_{l['id']}.json")
                items = [x for x in items or [] if isinstance(x, dict)]
                if not items:
                    continue
                items.sort(key=lambda x: _num(x.get("latest")) or _num(x.get("added_at")), reverse=True)
                st = st or friend_states(n)
                if f.get("self") and l.get("sync") and l["sync"] in here:
                    continue             # c'e' anche qui: la fila e' quella della raccolta di qui
                rows.append({"id": fvid(n, l["id"]), "name": l["name"], "friend": f["name"],
                             "friend_self": bool(f.get("self")),
                             "offline": (friend_status.get(n) or {}).get("online") is False,
                             "items": f_adapt(f, items[:24], st)})
        except Exception as ex:
            print("Amici (Home):", ex, flush=True)
    return rows


def friend_n_of(vid):
    return (vid - FRIEND_BASE) // FRIEND_SPAN + 1 if isinstance(vid, int) and vid >= FRIEND_BASE else 0


def friend_home(n):
    """La Home di un solo server di un amico (o di un tuo altro PC)."""
    rows = [r for r in friend_home_rows() if friend_n_of(r["id"]) == n] if friend_by_n(n) else []
    con = db()
    try:
        cont = [c for c in friend_continue(con, []) if friend_n_of(c.get("id")) == n]
    finally:
        con.close()
    return {"continue": cont, "nextup": [], "libraries": rows, "collections": [], "top_movies": [],
            "mylist": [], "has_libraries": bool(rows), "friend": n}


def friend_continue(con, cont):
    """Aggiunge a «Continua a guardare» i titoli degli amici lasciati a meta'."""
    try:
        rows = con.execute("SELECT * FROM friend_state WHERE position>20 AND watched=0 "
                           "ORDER BY last_played DESC LIMIT 20").fetchall()
        states = {}
        for r in rows:
            f = friend_by_n(r["friend"])
            meta, _ = fc_load(r["friend"], f"item_{r['item']}.json") if f else (None, 0)
            if isinstance(meta, dict):
                if r["friend"] not in states:
                    states[r["friend"]] = friend_states(r["friend"])
                cont.append(dict(f_adapt(f, meta, states[r["friend"]]), last_played=r["last_played"]))
    except Exception as ex:
        print("Amici (Home):", ex, flush=True)
    cont.sort(key=lambda x: x.get("last_played") or 0, reverse=True)
    return cont[:20]


# ---- Impostazioni: aggiungere e togliere amici -----------------------------

def friend_address(raw):
    """Indirizzo scritto a mano -> https://host:porta (cifrato e sulla porta degli
    amici, se non e' scritto altro)."""
    raw = str(raw or "").strip()
    if not raw:
        raise HTTPException(400, "Scrivi l'indirizzo dell'amico")
    if "://" not in raw:
        raw = "https://" + raw
    try:
        u = urllib.parse.urlsplit(raw)
        port, host = u.port, u.hostname
    except ValueError:
        raise HTTPException(400, "Indirizzo non valido")
    if u.scheme not in ("http", "https") or not host:
        raise HTTPException(400, "Indirizzo non valido")
    if ":" in host:
        host = f"[{host}]"
    return f"{u.scheme}://{host}:{port or 32501}"


def local_syncs():
    """Le raccolte (sync_id) che qui hanno almeno una cartella raggiungibile: per
    quelle si usano i file di qui, non quelli di un altro tuo PC."""
    return {l["sync_id"] for l in get_libraries() if l.get("sync_id")
            and any(folder_state(p).get("online") for p in l["folders"])}


def self_synced():
    """Le raccolte (sync_id) che si vedono da un altro tuo PC."""
    out = set()
    if CURRENT.get() is None:
        return out
    for f in get_friends():
        if f.get("self"):
            libs, _ = fc_load(f["n"], "libraries.json")
            out.update(l.get("sync") for l in libs or [] if l.get("sync"))
    return out


@app.get("/api/friends")
def friends_list():
    out = []
    # Una raccolta che c'e' anche qui, con le sue cartelle: si usa quella di qui
    here = local_syncs()
    for f in get_friends():
        n = f["n"]
        s = friend_status.get(n) or {}
        libs, age = fc_load(n, "libraries.json")
        mine = bool(f.get("self"))
        out.append({"n": n, "name": f["name"], "url": f["url"], "user": f.get("user") or "", "via": f.get("via") or "",
                    "self": mine, "route": s.get("route") or "",
                    "online": s.get("online"), "error": s.get("error") or "",
                    "synced": time.time() - age if libs is not None else 0,
                    "libraries": [{"id": fvid(n, l["id"]), "name": l["name"],
                                   "movies": l["movies"], "shows": l["shows"]} for l in libs or []
                                  if not (mine and l.get("sync") and l["sync"] in here)]})
    return {"friends": out, "quality": friend_quality()}


friend_now_cache = {}            # posto dell'amico -> (quando, cosa guarda)


def friend_now(f):
    """Cosa guarda adesso l'amico (o il tuo altro PC). Domanda breve, senza segnarlo
    spento se non risponde: per quello c'e' gia' l'aggiornamento in sottofondo."""
    n = f["n"]
    hit = friend_now_cache.get(n)
    if hit and time.time() - hit[0] < 10:
        return hit[1]
    got = []
    if f.get("token") and (friend_status.get(n) or {}).get("online") is not False:
        try:
            with friend_open(f, "/now", 3, {"Accept-Encoding": "identity"}) as r:
                data = json.loads(r.read(64 << 10))
            for w in (data.get("watching") if isinstance(data, dict) else None) or []:
                if not isinstance(w, dict) or not isinstance(w.get("title"), str):
                    continue
                d = {"title": w["title"][:120], "kind": "episode" if w.get("kind") == "episode" else "movie",
                     "show": str(w.get("show") or "")[:120], "paused": bool(w.get("paused")),
                     "position": int(_num(w.get("position"))), "duration": int(_num(w.get("duration")))}
                for k in ("year", "season", "episode"):
                    if _is_id(w.get(k)):
                        d[k] = w[k]
                # Un titolo che si puo' aprire da qui: con l'id «dell'amico» di questo server
                if _is_id(w.get("id")):
                    d["id"] = fvid(n, w["id"])
                    if _is_id(w.get("show_id")):
                        d["show_id"] = fvid(n, w["show_id"])
                got.append(d)
                if len(got) >= 4:
                    break
        except Exception:
            got = []                 # server di prima (senza /now) o non raggiungibile adesso
    friend_now_cache[n] = (time.time(), got)
    return got


@app.get("/api/friends/now")
def friends_now():
    """Per il riquadro Amici: chi sta guardando cosa, sui server accesi."""
    fs = [f for f in get_friends() if f.get("token")]
    if not fs:
        return {"now": {}}
    with concurrent.futures.ThreadPoolExecutor(max_workers=min(8, len(fs))) as ex:
        res = list(ex.map(friend_now, fs))
    return {"now": {str(f["n"]): w for f, w in zip(fs, res) if w}}


@app.post("/api/friends")
async def friends_add(request: Request):
    """Collega il server di un amico: ci si registra da lui (o si accede con un
    account gia' fatto). La password non viene conservata: resta solo il gettone."""
    manager_only()
    body = await read_json(request)
    name = re.sub(r"\s+", " ", str(body.get("name") or "")).strip()[:30]
    url = friend_address(body.get("url"))
    user, password = _credentials({"name": body.get("user"), "password": body.get("password")})
    friends = get_friends()
    if any(f["url"] == url for f in friends):
        raise HTTPException(409, "Questo indirizzo è già tra i tuoi amici")
    if len(friends) >= FRIEND_MAX:
        raise HTTPException(400, f"Puoi collegare al massimo {FRIEND_MAX} amici")
    probe = {"url": url, "token": ""}
    ask = {"name": user, "password": password}
    account = None
    if body.get("register"):
        # Richiesta di condivisione reciproca: insieme alla richiesta si offre l'ingresso
        # qui. Serve sapere a quale indirizzo l'amico raggiunge questo server.
        typed = friend_address(body["my_url"]) if body.get("my_url") else ""
        if not share_on():
            # Prima richiesta: si accende la condivisione e si prova ad aprire la porta sul router
            with config_lock:
                config.setdefault("share", {})["on"] = True
                save_config()
            asked = time.time()
            portmap_wake.set()
            tailnet_wake.set()
            if not typed:
                for _ in range(40):
                    if portmap["at"] >= asked or tailnet_on():
                        break
                    await asyncio.sleep(0.25)
        if typed and typed != my_address():
            with config_lock:
                config.setdefault("share", {}).update(address=typed, manual=True)
                save_config()
        mine = typed or my_address()
        if not mine:
            raise HTTPException(400, "Non sono riuscito ad aprire la porta sul router ("
                                     + (portmap["error"] or "nessuna risposta") + "). Scrivi tu il tuo indirizzo, "
                                     "per esempio quello di Tailscale")
        account, token = await in_thread(account_for_friend, name or user)
        ask["back"] = {"url": mine, "token": token, "pin": share_tls["pin"]}
    path = "/register" if body.get("register") else "/login"
    try:
        try:
            got = await in_thread(friend_json, probe, path, 8, ask)
        except FriendDown as ex:
            # Indirizzo scritto senza http/https: se dall'altra parte la porta non e' cifrata si riprova in chiaro
            if ex.code or "://" in str(body.get("url")):
                raise
            probe = {"url": "http://" + url[len("https://"):], "token": ""}
            got = await in_thread(friend_json, probe, path, 8, ask)
            url = probe["url"]
    except FriendDown as ex:
        if account:
            account_drop(account)
        if ex.code:
            raise HTTPException(400, f"Il server dell'amico risponde: {ex}")
        raise HTTPException(502, "Non riesco a raggiungere questo indirizzo: controlla che sia giusto, "
                                 "che il PC dell'amico sia acceso e che la condivisione sia attiva")
    if not isinstance(got, dict) or not isinstance(got.get("token"), str) or not got["token"]:
        if account:
            account_drop(account)
        raise HTTPException(502, "A quell'indirizzo non risponde un BunkerPlex")
    n = friend_store(name or str(got.get("server") or "Amico")[:30], url, user, got["token"], account,
                     probe.get("_pin"))
    return {"ok": True, "n": n, "approved": bool(got.get("approved"))}


def friend_store(name, url, user, token, account=None, pin=None, extra=None):
    """Mette un amico tra i collegamenti e comincia subito a scaricarne gli elenchi."""
    with config_lock:
        current = config.setdefault("friends", [])
        used = {f["n"] for f in current}
        n = next(i for i in range(1, FRIEND_MAX + 2) if i not in used)
        f = {"n": n, "name": name, "url": url, "user": user, "token": token}
        if account:
            f["account"] = account       # l'account con cui lui entra qui: se ne va insieme a lui
        if pin:
            f["pin"] = pin               # impronta del suo certificato: si accetta solo quello
        f.update(extra or {})            # amico dell'account: via, owner, fid, sid
        current.append(f)
        save_config()
    shutil.rmtree(FRIENDS_DIR / str(n), ignore_errors=True)
    friend_status.pop(n, None)
    threading.Thread(target=friend_sync, args=(f,), daemon=True).start()
    return n


@app.delete("/api/friends/{n}")
def friends_remove(n: int):
    """Toglie un amico: spariscono le sue raccolte e lui non entra piu' qui."""
    manager_only()
    f = friend_by_n(n)
    if f and f.get("account"):
        account_drop(f["account"])
    return friend_drop(n)


def friend_drop(n):
    with config_lock:
        config["friends"] = [f for f in config.get("friends") or [] if f["n"] != n]
        save_config()
    con = db()
    try:
        con.execute("DELETE FROM friend_state WHERE friend=?", (n,))
        con.commit()
    finally:
        con.close()
    shutil.rmtree(FRIENDS_DIR / str(n), ignore_errors=True)
    friend_status.pop(n, None)
    fc_memory.clear()
    return {"ok": True}


@app.post("/api/friends/{n}/refresh")
def friends_refresh(n: int):
    """Riprova subito il collegamento e riscarica gli elenchi (in sottofondo)."""
    f = friend_by_n(n)
    if not f:
        raise HTTPException(404, "Amico non trovato")
    threading.Thread(target=friend_sync, args=(f,), daemon=True).start()
    return {"ok": True}


@app.post("/api/friends/quality")
async def friends_quality(request: Request):
    manager_only()
    body = await read_json(request)
    q = str(body.get("quality") or "")
    if q not in QUALITIES:
        raise HTTPException(400, "Richiesta non valida")
    with config_lock:
        config["friend_quality"] = q
        save_config()
    return {"ok": True}


# ---- Amici dell'account ------------------------------------------------------------
# Con un profilo collegato a un account gli amici sono quelli dell'account: si
# aggiungono col nome del loro account e accettano da qualsiasi loro PC. Il servizio
# account fa da rubrica: ogni server che condivide vi pubblica indirizzo e impronta
# del certificato, e gli amici li leggono da li' (anche quando l'indirizzo cambia).
# Per entrare si chiede al servizio un biglietto (vedi share_ticket). Ogni server
# di un amico diventa un collegamento come quelli di prima (config «friends», con
# via = "account" e owner = il profilo di qui), visibile solo a quel profilo.
# I vecchi collegamenti con indirizzo e password restano come sono.

friends_cloud = {}               # profilo -> {"at", "friends": [...], "supported"}


def friends_shared(uid):
    """Il profilo condivide le sue raccolte con i suoi amici (scelta dell'account)."""
    return user_setting(uid, "friends_share") is True


def presence_url():
    """L'indirizzo da pubblicare per gli amici: solo cifrato (con impronta da controllare)."""
    url = my_address()
    return url if url.startswith("https://") and share_tls["pin"] else ""


def lan_url():
    """L'indirizzo della porta 32501 nella rete di casa: gli altri tuoi PC lo provano
    per primo (piu' veloce, e funziona anche senza Internet)."""
    ip = os.environ.get("BUNKERPLEX_LAN_IP", "").strip() or lan["ip"]
    if not ip or not SHARE_PORT or not share_tls["on"] or not re.fullmatch(r"[\d.]{7,15}", ip):
        return ""
    return f"https://{ip}:{SHARE_PORT}"


# ---- Credenziale del server e presenza -------------------------------------------
# Il server ha una credenziale sua nel servizio account, presa una volta con il
# gettone del proprietario (POST /servers/<sid>/claim). Con quella manda presenza e
# indirizzi a ogni giro di sincronizzazione (POST /server/heartbeat) e fa verificare
# i gettoni d'accesso (vedi access_claims). Con il servizio account di prima (404)
# resta tutto come prima: PUT /servers con il gettone del proprietario.

CRED_KEY = "server_cred"
cloud_v2 = {"on": None, "error": ""}      # on: None = non si sa ancora, False = servizio di prima


def server_cred():
    with config_lock:
        c = config.get(CRED_KEY)
    return dict(c) if isinstance(c, dict) and c.get("secret") else None


def set_server_cred(cred):
    with config_lock:
        if cred:
            config[CRED_KEY] = cred
        else:
            config.pop(CRED_KEY, None)
        save_config()


def cloud_id_of(uid):
    if uid is None:
        return None
    con = db(raw=True)
    try:
        r = con.execute("SELECT cloud_id FROM users WHERE id=?", (uid,)).fetchone()
    finally:
        con.close()
    return r["cloud_id"] if r else None


def claim_cred(token):
    res = accounts.call("POST", f"/servers/{pc_id()}/claim", {"name": pc_name()}, token)
    owner = res.get("owner") or {}
    secret = str(res.get("credential") or "")
    if not re.fullmatch(r"s_[0-9a-f]{8}_[0-9a-f]{64}", secret) or not isinstance(owner.get("id"), int):
        raise accounts.CloudError(502, "Risposta non valida dal servizio account")
    cred = {"secret": secret, "owner": owner["id"], "owner_name": str(owner.get("username") or "")}
    set_server_cred(cred)
    return cred


def drop_server_cred():
    """Il server esce dall'account (cambio di proprietario, account tolto dal PC)."""
    cred = server_cred()
    if cred:
        try:
            accounts.call("DELETE", "/server", token=cred["secret"], timeout=6)
        except Exception:
            pass
    set_server_cred(None)


def release_local():
    """Il proprietario ha ceduto il server (confermato dalla sua email): esce dall'account
    e torna alla schermata di adozione. Restano video, raccolte e catalogo; vanno via gli
    account di questo PC (proprietario, ospiti, profili) con visti, sessioni e gettoni.
    Le raccolte le prende chi lo adotta dopo (vedi ensure_cred_owner)."""
    set_server_cred(None)
    con = db(raw=True)
    try:
        for table in ("user_items", "user_shows", "user_settings", "cloud_state", "user_sessions"):
            con.execute(f"DELETE FROM {table}")
        for p in con.execute("SELECT id FROM profiles").fetchall():
            drop_profile_state(con, p["id"])
        con.execute("DELETE FROM profiles")
        con.execute("DELETE FROM users")
        con.execute("DELETE FROM accounts")
        con.execute("DELETE FROM share_sessions")
        con.commit()
    finally:
        con.close()
    with config_lock:
        for lib in config.get("libraries") or []:
            lib.pop("owner", None)
            lib.pop("sync_id", None)
            lib["synced"] = False
        config["released_at"] = time.time()
        save_config()
    user_cache.clear()
    claim_state.update(code="", poll="", exp=0.0, need=True, error="")
    print("Server ceduto dal proprietario: torna alla schermata di adozione", flush=True)


def disk_report():
    """Lo spazio dei dischi che usa BunkerPlex (le raccolte e la cartella del catalogo),
    nella presenza: il servizio account avvisa il proprietario se uno si riempie.
    Ogni disco una volta sola; quelli scollegati no."""
    with config_lock:
        folders = [p for lib in config.get("libraries") or [] for p in lib.get("folders") or []]
    off = set(offline_roots())
    out = []
    for path in [f for f in folders if f not in off] + [str(DATA)]:
        try:
            u = shutil.disk_usage(path)
        except OSError:
            continue
        if u.total <= 0 or any(d["total"] == u.total and abs(d["free"] - u.free) < 2 ** 30 for d in out):
            continue
        name = disk_of(path)[0] if path != str(DATA) else ""
        out.append({"name": name or "di BunkerPlex", "free": u.free, "total": u.total})
    return out[:12]


def heartbeat_body(uid):
    friends = bool(friends_shared(uid) and share_on())
    pin = share_tls["pin"] if share_tls["on"] else ""
    return {"name": pc_name(), "machine": machine_id(), "url": presence_url() if (friends or self_reach(uid)) else "",
            "lan": lan_url() if pin else "", "pin": pin, "friends": friends, "version": VERSION,
            # Il programma installato: cosi' dall'account si vede quando si e' aggiornato
            "release": updater.release(), "commit": updater.current_commit()[:12],
            "secure_port": SECURE_PORT if secure["on"] else 0,
            # Da fuori casa: l'indirizzo pubblico (Funnel), se acceso. Lo usa la PWA.
            "public": public["url"] if public["on"] and public["url"].startswith("https://") else "",
            "disks": disk_report()}


# ---- Collegamento all'account --------------------------------------------------------
# Un server entra in un account quando lo si crea: chi entra qui con il suo account lo
# collega con un tocco (POST /api/server/claim, dandogli un nome). Dentro si usa il
# codice del servizio (/claim/start, confermato subito con il gettone di chi e' entrato,
# poi /claim/poll per la credenziale del server). Nessun codice da scrivere altrove.
# machine_id: impronta della macchina. Reinstallando BunkerPlex sullo stesso PC il
# servizio propone di sostituire il server di prima (spento): questo ne prende il sid,
# e con lui nome, aspetto, amici e nome DNS.

claim_state = {"code": "", "poll": "", "exp": 0.0, "error": "", "need": False}
claim_lock = threading.Lock()
# Il browser del PC che mostra il QR (vedi claim_screen): segno -> momento. Quando il
# proprietario conferma dal telefono, quel browser (solo lui) entra da solo.
claim_pcs = {}
claim_welcome = {}


def machine_id():
    """Impronta stabile della macchina (non dell'installazione). Dentro Docker la passa
    chi installa (BUNKERPLEX_MACHINE); poi resta salvata. "" = non si sa."""
    with config_lock:
        saved = config.get("machine_id") or ""
    raw = os.environ.get("BUNKERPLEX_MACHINE", "").strip()
    if not raw and not Path("/.dockerenv").exists():
        # /etc/machine-id dentro Docker e' del contenitore, non della macchina
        for p in ("/etc/machine-id", "/var/lib/dbus/machine-id"):
            try:
                raw = Path(p).read_text().strip()
            except OSError:
                continue
            if raw:
                break
    if not raw and os.name == "nt":
        try:
            import winreg
            with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\Cryptography") as k:
                raw = str(winreg.QueryValueEx(k, "MachineGuid")[0])
        except OSError:
            raw = ""
    if not raw:
        return saved
    mid = hashlib.sha256(("bunkerplex-machine:" + raw.lower()).encode()).hexdigest()[:32]
    if mid != saved:
        with config_lock:
            config["machine_id"] = mid
            save_config()
    return mid


def claim_start():
    """Un codice per collegare questo server (nuovo se non c'e' o sta per scadere)."""
    with claim_lock:
        if claim_state["code"] and claim_state["exp"] - time.time() > 60:
            return dict(claim_state)
        res = accounts.call("POST", "/claim/start", {"sid": pc_id(), "machine": machine_id(), "name": pc_name(),
                                                     "version": VERSION}, timeout=8)
        code, poll = str(res.get("code") or ""), str(res.get("poll") or "")
        if not re.fullmatch(r"[A-Z0-9]{8}", code) or not re.fullmatch(r"[0-9a-f]{64}", poll):
            raise accounts.CloudError(502, "Risposta non valida dal servizio account")
        claim_state.update(code=code, poll=poll, exp=float(res.get("exp") or time.time() + 900), error="")
    threading.Thread(target=claim_loop, args=(code,), daemon=True).start()
    return dict(claim_state)


def claim_loop(code):
    """Aspetta la conferma del proprietario (finche' il codice vale)."""
    while claim_state["code"] == code and time.time() < claim_state["exp"]:
        time.sleep(3)
        try:
            if claim_poll():
                return
        except accounts.CloudOffline:
            continue
        except accounts.CloudError as ex:
            if ex.status == 404:
                break
        except Exception as ex:
            print("Collegamento all'account:", repr(ex), flush=True)
    with claim_lock:
        if claim_state["code"] == code:
            claim_state.update(code="", poll="", exp=0.0)


def claim_poll():
    """True quando il proprietario ha confermato: credenziale salvata, server collegato."""
    with claim_lock:
        code, poll = claim_state["code"], claim_state["poll"]
    if not code:
        return bool(server_cred())
    res = accounts.call("POST", "/claim/poll", {"code": code, "poll": poll}, timeout=8)
    if res.get("status") != "done":
        return False
    secret, sid = str(res.get("credential") or ""), str(res.get("sid") or "")
    owner = res.get("owner") or {}
    if (not re.fullmatch(r"[0-9a-f]{8}", sid) or not re.fullmatch(r"s_" + sid + r"_[0-9a-f]{64}", secret)
            or not isinstance(owner.get("id"), int)):
        raise accounts.CloudError(502, "Risposta non valida dal servizio account")
    with config_lock:
        if sid != config.get("pc_id"):
            print("Questo server sostituisce quello di prima sulla stessa macchina:", sid, flush=True)
            config["pc_id"] = sid
        name = str(res.get("name") or "").strip()[:40]
        if name:
            config["pc_name"] = name
        save_config()
    set_server_cred({"secret": secret, "owner": owner["id"], "owner_name": str(owner.get("username") or "")})
    pc = str(res.get("pc") or "")
    with claim_lock:
        claim_state.update(code="", poll="", exp=0.0, need=False, error="")
        if pc and pc in claim_pcs:
            claim_welcome[pc] = time.time()
        claim_pcs.clear()
    ensure_cred_owner()
    sync_soon()
    threading.Thread(target=tmdb_shared_refresh, daemon=True).start()
    print("Server collegato all'account", owner.get("username"), flush=True)
    return True


def ensure_cred_owner():
    """Il proprietario (dalla credenziale) ha la sua copia su questo PC: se ci sono gia'
    i dati dell'utente di questo PC senza account («Casa»), li prende lui."""
    cred = server_cred()
    if not cred:
        return None
    con = db(raw=True)
    try:
        r = con.execute("SELECT id FROM users WHERE cloud_id=?", (cred["owner"],)).fetchone()
        if r:
            return r["id"]
        name = cred.get("owner_name") or "Proprietario"
        local = con.execute("SELECT id FROM users WHERE cloud_id IS NULL ORDER BY created, id LIMIT 1").fetchone()
        if local:
            link_local(con, local["id"], cred["owner"])
            con.execute("UPDATE users SET name=? WHERE id=?", (name, local["id"]))
            uid = local["id"]
        else:
            uid = con.execute("INSERT INTO users(name, admin, must_change, cloud_id, created, last_login, guest) "
                              "VALUES(?,0,0,?,?,?,0)", (name, cred["owner"], time.time(), time.time())).lastrowid
        con.commit()
    finally:
        con.close()
    user_cache.clear()
    adopt_legacy(uid)
    # Server ceduto e riadottato: le raccolte rimaste senza padrone le prende il nuovo
    with config_lock:
        orphans = [lib for lib in config.get("libraries") or [] if lib.get("owner") is None]
        for lib in orphans:
            lib.update(owner=uid, synced=False)
        if orphans:
            save_config()
    return uid


def claim_info():
    cred = server_cred()
    return {"claimed": bool(cred), "owner": (cred or {}).get("owner_name", ""),
            "need": not cred and bool(claim_state["need"]),
            "code": "" if cred else claim_state["code"], "exp": claim_state["exp"], "name": pc_name(),
            "sid": pc_id(), "machine": bool(machine_id())}


def claim_user_token():
    """Il gettone dell'account di chi chiede (entrato con la password su questo PC)."""
    u = CURRENT.get()
    if u is None or u.get("friend") or u.get("guest") or u.get("kids") or not u.get("linked"):
        raise HTTPException(401, "Entra con il tuo account per collegare il server")
    con = db(raw=True)
    try:
        r = con.execute("SELECT token FROM users WHERE id=?", (u["id"],)).fetchone()
    finally:
        con.close()
    if not r or not r["token"]:
        raise HTTPException(401, "Rientra con la password per collegare il server")
    return r["token"]


@app.get("/api/server/claim")
async def claim_preview():
    """Prima di collegare: i tuoi server sulla stessa macchina (da sostituire, se spenti)."""
    token = claim_user_token()
    if server_cred():
        return dict(claim_info(), same_machine=[])
    try:
        st = await asyncio.to_thread(claim_start)
        res = await asyncio.to_thread(accounts.call, "GET", f"/claim/{st['code']}", None, token, 8)
    except accounts.CloudOffline:
        raise HTTPException(503, "Serve Internet per collegare il server")
    except accounts.CloudError as ex:
        raise HTTPException(ex.status if ex.status in (403, 404, 409) else 502, ex.detail)
    return dict(claim_info(), same_machine=res.get("same_machine") or [], taken=bool(res.get("taken")))


@app.post("/api/server/claim")
async def claim_confirm(request: Request):
    """Collega questo server all'account di chi e' entrato qui: name, replace = sid del
    server di prima sulla stessa macchina da sostituire (facoltativo)."""
    token = claim_user_token()
    body = await read_json(request)
    if server_cred():
        raise HTTPException(409, "Questo server è già collegato")
    try:
        st = await asyncio.to_thread(claim_start)
        await asyncio.to_thread(accounts.call, "POST", f"/claim/{st['code']}",
                                {"name": str(body.get("name") or pc_name())[:40], "replace": body.get("replace") or None},
                                token, 8)
        await asyncio.to_thread(claim_poll)
    except accounts.CloudOffline:
        raise HTTPException(503, "Serve Internet per collegare il server")
    except accounts.CloudError as ex:
        raise HTTPException(ex.status if ex.status in (400, 403, 404, 409) else 502, ex.detail)
    return claim_info()


@app.post("/api/server/release")
async def release_request(request: Request):
    """«Cedi il server» dalla pagina del server: il servizio manda all'email del
    proprietario il link di conferma. Dopo la conferma il server esce dall'account
    (alla presenza successiva il servizio risponde 410, vedi release_local)."""
    u = CURRENT.get()
    if u is None or u.get("friend") or u.get("guest") or u.get("kids") or u["id"] != server_owner():
        raise HTTPException(403, "Solo il proprietario può cedere il server")
    if not server_cred():
        raise HTTPException(409, "Questo server non è collegato a un account")
    token = claim_user_token()
    try:
        res = await asyncio.to_thread(accounts.call, "POST", f"/servers/{pc_id()}/release", {}, token, 10)
    except accounts.CloudOffline:
        raise HTTPException(503, "Serve Internet per cedere il server")
    except accounts.CloudError as ex:
        raise HTTPException(ex.status if ex.status in (400, 403, 404, 409, 429) else 502, ex.detail)
    return {"ok": True, "to": str(res.get("to") or "")}


CLAIM_PC_RE = re.compile(r"[0-9a-f]{32}")


@app.get("/api/auth/claim-screen")
async def claim_screen(pc: str = ""):
    """La pagina di un server appena installato: QR e codice da confermare dal telefono
    (PWA centrale, #/collega/<codice>/<pc>). pc = segno casuale di questo browser: il QR lo
    porta al servizio e, a collegamento fatto, solo questo browser entra come proprietario
    (chi scrive il codice a mano conferma lo stesso, ma qui poi si entra con l'account)."""
    if not CLAIM_PC_RE.fullmatch(pc):
        raise HTTPException(400, "Segno non valido")
    if not auth_on():
        raise HTTPException(404, "Questo server non usa il servizio account")
    if server_cred():
        with claim_lock:
            at = claim_welcome.pop(pc, 0)
        if not at or time.time() - at > 600:
            return {"claimed": True, "name": pc_name()}

        def enter():
            uid = ensure_cred_owner()
            con = db(raw=True)
            try:
                token = open_session(con, uid, "Browser del server")
                con.execute("UPDATE users SET last_login=? WHERE id=?", (time.time(), uid))
                con.commit()
            finally:
                con.close()
            return token
        token = await asyncio.to_thread(enter)
        return with_session({"claimed": True, "entered": True, "name": pc_name()}, token)
    try:
        st = await asyncio.to_thread(claim_start)
    except accounts.CloudOffline:
        raise HTTPException(503, "Serve Internet per collegare il server")
    except accounts.CloudError as ex:
        raise HTTPException(502, ex.detail)
    with claim_lock:
        if pc not in claim_pcs and len(claim_pcs) >= 8:
            claim_pcs.pop(min(claim_pcs, key=claim_pcs.get))
        claim_pcs[pc] = time.time()
    url = accounts.cloud_url().rstrip("/") + "/#/collega/" + st["code"] + "/" + pc
    return {"claimed": False, "code": st["code"], "exp": st["exp"], "name": pc_name(), "url": url, "svg": qr_svg(url)}


def heartbeat(body, cred):
    res = accounts.call("POST", "/server/heartbeat", body, cred["secret"])
    domain = str(res.get("domain") or "")
    if not re.fullmatch(r"[a-z0-9.-]{3,200}", domain):
        domain = ""
    new = domain != secure["domain"]
    secure.update(domain=domain, names=res.get("names") if isinstance(res.get("names"), dict) else {})
    rel = res.get("release")
    if isinstance(rel, dict):
        updater.notify(str(rel.get("commit") or ""), str(rel.get("version") or ""))
    if new and domain:
        secure_wake.set()           # dominio nuovo: si chiede il certificato


def presence_v2(uid, token):
    """Presenza con la credenziale del server. False = va fatta come prima (PUT /servers).
    token: gettone dell'account, o la credenziale stessa (s_...) quando il proprietario
    e' entrato solo dalla PWA o dalla TV."""
    if cloud_v2["on"] is False or uid != server_owner():
        return False
    me = cloud_id_of(uid)
    cred = server_cred()
    user_token = token if token and not token.startswith("s_") else None
    try:
        if cred and cred["owner"] != me:
            drop_server_cred()                       # il PC ha cambiato proprietario
            cred = None
        if not cred:
            if not user_token:
                return True
            cred = claim_cred(user_token)
        body = heartbeat_body(uid)
        try:
            heartbeat(body, cred)
        except accounts.CloudError as ex:
            if ex.status != 401 or not user_token:
                raise
            set_server_cred(None)                    # credenziale persa o ripresa: si riprende
            cred = claim_cred(user_token)
            heartbeat(body, cred)
        claim_state.update(need=False)
    except accounts.CloudError as ex:
        if ex.status == 410:                         # il proprietario l'ha ceduto: si riadotta
            release_local()
            return True
        if ex.status == 428:                         # server nuovo: si collega con il codice
            claim_state.update(need=True)
            cloud_v2.update(on=True, error="")
            return True
        if ex.status == 404:                         # servizio account di prima
            cloud_v2.update(on=False, error="")
            return False
        cloud_v2.update(on=True, error=ex.detail)
        print("Presenza nel servizio account:", ex.detail, flush=True)
        return True
    cloud_v2.update(on=True, error="")
    return True


def publish_presence(uid, token):
    if presence_v2(uid, token):
        return
    want = None
    friends = friends_shared(uid) and share_on()
    if (friends or self_reach(uid)) and presence_url():
        want = {"sid": pc_id(), "name": pc_name(), "url": presence_url(), "pin": share_tls["pin"],
                "lan": lan_url(), "friends": friends}
    key = str(uid)
    with config_lock:
        had = (config.get("presence") or {}).get(key)
    if want == had:
        return
    if want:
        accounts.call("PUT", "/servers", want, token)
    elif had:
        accounts.call("DELETE", f"/servers/{pc_id()}", token=token)
    with config_lock:
        pres = config.setdefault("presence", {})
        if want:
            pres[key] = want
        else:
            pres.pop(key, None)
        save_config()


def look_of(raw):
    """L'aspetto di un server dal servizio account: icona (nome) e indirizzo dell'immagine."""
    if not isinstance(raw, dict):
        return {"icon": "", "image": ""}
    icon = str(raw.get("icon") or "")
    image = str(raw.get("image") or "")
    return {"icon": icon if re.fullmatch(r"[a-z]{1,12}", icon) else "",
            "image": image if image.startswith("https://") else ""}


def sync_friends(uid, token):
    """Dentro la sincronizzazione dell'account: amici, collegamenti ai loro server,
    chi puo' entrare qui, il proprio indirizzo nella rubrica."""
    try:
        res = accounts.call("GET", "/friends", token=token)
    except accounts.CloudError as ex:
        if ex.status != 404:
            raise
        friends_cloud[uid] = {"at": time.time(), "friends": [], "supported": False}
        return                   # servizio account di prima: niente amici dell'account
    lst = [f for f in res.get("friends") or [] if isinstance(f, dict) and isinstance(f.get("id"), int)]
    friends_cloud[uid] = {"at": time.time(), "friends": lst, "supported": True,
                          "mine": [{"sid": str(s.get("sid") or ""), "name": str(s.get("name") or ""),
                                    "look": look_of(s.get("look"))}
                                   for s in res.get("mine") or [] if isinstance(s, dict)],
                          "looks": {k: look_of(v) for k, v in (res.get("looks") or {}).items()
                                    if isinstance(k, str)} if isinstance(res.get("looks"), dict) else {}}
    ok = [f for f in lst if f.get("status") == "ok"]
    # 1. I collegamenti ai server degli amici
    wanted = {}
    for fr in ok:
        servers = [s for s in fr.get("servers") or [] if isinstance(s, dict) and s.get("sid") != pc_id()]
        for s in servers:
            try:
                url = friend_address(s.get("url"))
            except HTTPException:
                continue
            if not re.fullmatch(r"[0-9a-f]{64}", str(s.get("pin") or "")):
                continue
            name = str(fr.get("username") or "Amico") + (" · " + str(s["name"]) if len(servers) > 1 and s.get("name") else "")
            wanted[(fr["id"], s["sid"])] = {"name": name[:30], "url": url, "pin": s["pin"], "lan": ""}
    # 1b. Gli altri PC del tuo account (accesi e raggiungibili): le tue raccolte da lì
    me = res.get("me")
    mine_ok = isinstance(me, int) and not isinstance(me, bool) and self_reach(uid)
    if mine_ok:
        for s in res.get("mine") or []:
            if not isinstance(s, dict) or not re.fullmatch(r"[0-9a-f]{8}", str(s.get("sid") or "")) \
                    or s["sid"] == pc_id() or not re.fullmatch(r"[0-9a-f]{64}", str(s.get("pin") or "")):
                continue
            try:
                url = friend_address(s.get("url"))
            except HTTPException:
                continue
            try:
                lan_ = friend_address(s.get("lan")) if str(s.get("lan") or "").startswith("https://") else ""
            except HTTPException:
                lan_ = ""
            wanted[(me, s["sid"])] = {"name": str(s.get("name") or "Il tuo altro PC")[:30], "url": url,
                                      "pin": s["pin"], "lan": lan_, "self": True}
    for f in get_friends():
        if f.get("via") != "account" or f.get("owner") != uid:
            continue
        w = wanted.pop((f.get("fid"), f.get("sid")), None)
        if w is None:
            friend_drop(f["n"])          # non piu' amici (o quel server non condivide piu')
        elif (w["url"], w["pin"], w["name"], w["lan"]) != (f["url"], f.get("pin"), f["name"], f.get("lan") or ""):
            fields = {"url": w["url"], "name": w["name"], "lan": w["lan"]}
            if w["pin"] != f.get("pin"):
                fields.update(pin=w["pin"], token="")
            friend_set(f["n"], **fields)
            friend_status.pop(f["n"], None)
    for (fid, sid), w in wanted.items():
        if len(get_friends()) >= FRIEND_MAX:
            break
        extra = {"via": "account", "owner": uid, "fid": fid, "sid": sid}
        if w.get("self"):
            extra.update(self=True, lan=w["lan"])
        friend_store(w["name"], w["url"], "", "", None, w["pin"], extra=extra)
        tailnet_wake.set()               # per arrivare da lui serve Tailscale anche qui
    # 2. Chi entra qui con l'account: solo gli amici di adesso
    ids = {f["id"] for f in ok}
    if mine_ok:
        ids.add(me)                      # i tuoi altri PC
    con = db(raw=True)
    try:
        gone = [r["id"] for r in con.execute("SELECT id, cloud_from FROM accounts WHERE profile=?", (uid,))
                if r["cloud_from"] not in ids]
    finally:
        con.close()
    for a in gone:
        account_drop(a)
    # 2b. Gli amici entrati qui come ospiti: se il proprietario non e' piu' loro amico, fuori
    if uid == server_owner():
        friends_ok = {f["id"] for f in ok}
        con = db(raw=True)
        try:
            out = [r["id"] for r in con.execute("SELECT id, cloud_id FROM users WHERE guest=1")
                   if r["cloud_id"] not in friends_ok]
            for gid in out:
                con.execute("UPDATE users SET guest=0 WHERE id=?", (gid,))
                con.execute("DELETE FROM user_sessions WHERE user_id=?", (gid,))
            con.commit()
        finally:
            con.close()
        if out:
            user_cache.clear()
    # 3. Il proprio indirizzo nella rubrica (se il profilo condivide)
    publish_presence(uid, token)


def friend_ticket_login(f):
    """Entra dal server di un amico dell'account con un biglietto del servizio account."""
    con = db(raw=True)
    try:
        p = con.execute("SELECT token FROM users WHERE id=? AND token IS NOT NULL", (f.get("owner"),)).fetchone()
    finally:
        con.close()
    if not p:
        raise FriendDown("ridai la password del tuo account per vedere gli amici")
    try:
        ticket = accounts.call("POST", "/tickets", {"to": f["fid"], "sid": f["sid"]}, p["token"]).get("ticket")
    except accounts.CloudOffline:
        raise FriendDown("niente Internet")
    except accounts.CloudError as ex:
        raise FriendDown(ex.detail, ex.status)
    got = friend_json({"url": f["url"], "lan": f.get("lan") or "", "pin": f.get("pin"), "token": ""}, "/ticket", 8,
                      {"ticket": ticket, "to": f["fid"]})
    if not isinstance(got, dict) or not isinstance(got.get("token"), str) or not got["token"]:
        raise FriendDown("risposta non valida")
    f["token"] = got["token"]
    friend_set(f["n"], token=got["token"])


def self_pc(n):
    """Un altro PC del tuo account (collegamento «I tuoi PC»), o 404."""
    f = friend_by_n(n)
    u = CURRENT.get()
    if not f or not f.get("self") or u is None or f.get("owner") != u["id"]:
        raise HTTPException(404, "PC non trovato")
    return f


def profile_token():
    u = CURRENT.get()
    if u is None or not u["linked"]:
        raise HTTPException(400, "Per gli amici dell'account entra con un account")
    con = db(raw=True)
    try:
        r = con.execute("SELECT token FROM users WHERE id=?", (u["id"],)).fetchone()
    finally:
        con.close()
    if not r or not r["token"]:
        raise HTTPException(401, "Ridai la password del tuo account (Impostazioni → Account)")
    return u["id"], r["token"]


async def friends_cloud_call(method, path, body=None):
    uid, token = profile_token()
    res = await cloud(method, path, body, token)
    try:
        await asyncio.to_thread(sync_friends, uid, token)
    except Exception as ex:
        print("Amici dell'account:", repr(ex), flush=True)
    return res


@app.get("/api/account-friends")
async def account_friends():
    u = CURRENT.get()
    if u is None or not u["linked"]:
        return {"linked": False}
    info = friends_cloud.get(u["id"])
    if info is None or time.time() - info["at"] > 60:
        try:                         # prima apertura: si chiede subito al servizio
            uid, token = profile_token()
            await asyncio.to_thread(sync_friends, uid, token)
        except Exception:
            pass
        info = friends_cloud.get(u["id"]) or {}
    local = {(f.get("fid"), f.get("sid")): f for f in get_friends() if f.get("via") == "account"}
    out = []
    for fr in info.get("friends") or []:
        servers = []
        for s in fr.get("servers") or []:
            lf = local.get((fr["id"], s.get("sid")))
            st = (friend_status.get(lf["n"]) if lf else None) or {}
            servers.append({"name": str(s.get("name") or ""), "online": st.get("online"), "sid": s.get("sid"),
                            "error": st.get("error") or "", "n": lf["n"] if lf else None, "look": look_of(s.get("look"))})
        out.append({"id": fr["id"], "username": fr.get("username") or "", "status": fr.get("status"),
                    "servers": servers})
    mine = []
    for s in info.get("mine") or []:
        if s["sid"] == pc_id():
            continue
        lf = next((f for f in local.values() if f.get("self") and f.get("sid") == s["sid"]), None)
        st = (friend_status.get(lf["n"]) if lf else None) or {}
        mine.append({"name": s["name"], "online": st.get("online"), "error": st.get("error") or "",
                     "route": st.get("route") or "", "n": lf["n"] if lf else None, "look": s.get("look") or look_of(None)})
    return {"linked": True, "supported": info.get("supported"), "loaded": bool(info), "friends": out,
            "mine": mine, "self_reach": self_reach(u["id"]),
            "share_activity": user_setting(u["id"], "share_activity") is not False, "reachable": bool((config.get("presence") or {}).get(str(u["id"]))),
            "sharing": friends_shared(u["id"]), "address": presence_url(), "pc": pc_name(),
            "published": bool((config.get("presence") or {}).get(str(u["id"]))),
            "share_on": share_on(), "here_look": (info.get("looks") or {}).get(pc_id()) or look_of(None)}


# ---- I dispositivi dell'account nella rete di BunkerPlex (al massimo 4: lo decide
# il servizio account). Da qui si vedono e si tolgono; se questo PC non entra perche'
# sono gia' 4, l'interfaccia chiede quale togliere e il PC entra al suo posto.

@app.get("/api/devices")
async def devices_list():
    _, token = profile_token()
    res = await cloud("GET", "/tailscale/devices", None, token)
    me = "bunkerplex-" + pc_id()
    for d in res.get("devices") or []:
        d["this"] = d.get("host") == me
    res["waiting"] = tailnet["limit"] is not None      # questo PC aspetta un posto
    return res


@app.delete("/api/devices/{dev_id}")
async def devices_remove(dev_id: str):
    if not re.fullmatch(r"[A-Za-z0-9]{1,40}", dev_id):
        raise HTTPException(400, "Richiesta non valida")
    _, token = profile_token()
    res = await cloud("DELETE", f"/tailscale/devices/{dev_id}", None, token)
    if tailnet["limit"] is not None:     # si e' liberato un posto: questo PC riprova subito
        tailnet_wake.set()
    return res


@app.post("/api/devices/replace")
async def devices_replace(request: Request):
    """Questo PC entra nella rete al posto del dispositivo scelto (che viene tolto)."""
    dev_id = str((await read_json(request)).get("id") or "")
    if not re.fullmatch(r"[A-Za-z0-9]{1,40}", dev_id):
        raise HTTPException(400, "Richiesta non valida")
    profile_token()
    tailnet["replace"] = dev_id
    tailnet_wake.set()
    for _ in range(60):                  # si aspetta l'esito (al massimo mezzo minuto)
        await asyncio.sleep(0.5)
        if not tailnet["replace"]:
            break
    if tailnet["limit"] is not None:
        raise HTTPException(409, tailnet["error"] or "Il PC non è ancora entrato nella rete")
    return {"ok": True}


@app.post("/api/account-friends")
async def account_friends_add(request: Request):
    name = str((await read_json(request)).get("username") or "").strip()
    if not name:
        raise HTTPException(400, "Scrivi il nome dell'account del tuo amico")
    return await friends_cloud_call("POST", "/friends", {"username": name})


@app.post("/api/account-friends/{fid}/accept")
async def account_friends_accept(fid: int):
    return await friends_cloud_call("POST", f"/friends/{fid}/accept")


@app.delete("/api/account-friends/{fid}")
async def account_friends_remove(fid: int):
    return await friends_cloud_call("DELETE", f"/friends/{fid}")


@app.post("/api/account-friends/share")
async def account_friends_share(request: Request):
    """Condividi le tue raccolte con i tuoi amici: accende anche la porta degli amici."""
    uid, token = profile_token()
    on = bool((await read_json(request)).get("on"))
    put_user_setting(uid, "friends_share", on)
    if on:
        # Basta questo interruttore: la porta degli amici si apre da sola (vedi share_on)
        _linked["at"] = 0.0
        asked = time.time()
        portmap_wake.set()
        tailnet_wake.set()
        for _ in range(40):          # si aspetta un attimo il router o Tailscale: l'indirizzo va pubblicato
            if portmap["at"] >= asked or tailnet_on() or (config.get("share") or {}).get("manual"):
                break
            await asyncio.sleep(0.25)
    try:
        await asyncio.to_thread(sync_friends, uid, token)
    except Exception as ex:
        print("Amici dell'account:", repr(ex), flush=True)
    return {"ok": True, "address": presence_url()}


@app.post("/api/account-friends/activity")
async def account_friends_activity(request: Request):
    """Mostra agli amici (e agli altri tuoi PC) cosa stai guardando: vale per l'account."""
    u = CURRENT.get()
    if u is None or not u["linked"] or u.get("guest"):
        raise HTTPException(400, "Per gli amici dell'account entra con un account")
    put_user_setting(u["id"], "share_activity", bool((await read_json(request)).get("on")))
    return {"ok": True}


@app.post("/api/account-friends/self")
async def account_friends_self(request: Request):
    """I tuoi altri PC: da qui vedi le loro raccolte e loro vedono quelle di qui."""
    uid, token = profile_token()
    on = bool((await read_json(request)).get("on"))
    put_user_setting(uid, "self_reach", on)
    tailnet_wake.set()
    if on:
        for _ in range(40):          # si aspetta un attimo Tailscale: l'indirizzo va pubblicato
            if tailnet_on() or (config.get("share") or {}).get("manual"):
                break
            await asyncio.sleep(0.25)
    try:
        await asyncio.to_thread(sync_friends, uid, token)
    except Exception as ex:
        print("Amici dell'account:", repr(ex), flush=True)
    return {"ok": True}


@app.post("/api/pc-name")
async def set_pc_name(request: Request):
    """Il nome di questo PC per gli amici (quando un account ha piu' PC che condividono)."""
    manager_only()
    name = re.sub(r"\s+", " ", str((await read_json(request)).get("name") or "")).strip()[:30]
    with config_lock:
        config["pc_name"] = name
        save_config()
    sync_soon()                      # l'indirizzo nella rubrica si aggiorna col nome nuovo
    return {"ok": True, "pc": pc_name()}


@app.get("/BunkerPlex.apk")
def apk():
    """L'app Android, per installarla la prima volta da un telefono o una TV di casa
    (poi si aggiorna da sola dalle sue release su GitHub). Se il PC non ne ha
    ancora una copia la prende adesso."""
    if not APK_PATH.is_file() and not updater.refresh_apps(force=True):
        raise HTTPException(404, "App non ancora sul PC: riprova tra qualche minuto")
    return FileResponse(APK_PATH, media_type="application/vnd.android.package-archive",
                        filename="BunkerPlex.apk")


# ---- Indirizzi del PC e QR per scaricare l'app --------------------------------

LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1", "[::1]"}
public_ip = {"ip": "", "source": "", "at": 0.0}


def private_ip(host_header=""):
    """L'indirizzo di questo PC nella rete di casa: quello con cui e' stata aperta
    la pagina (se non e' localhost), poi quello che passa «Avvia», poi quello
    imparato dai dispositivi di casa."""
    host = (host_header or "").rsplit(":", 1)[0].strip("[]")
    if host and host not in LOCAL_HOSTS and re.fullmatch(r"[\d.]{7,15}", host):
        return host
    env = os.environ.get("BUNKERPLEX_LAN_IP", "").strip()
    if re.fullmatch(r"[\d.]{7,15}", env):
        return env
    return lan["ip"]


def find_public_ip():
    """L'indirizzo con cui la casa esce su Internet: lo dice il router (se la porta
    per gli amici e' aperta), altrimenti il servizio account. Ricordato 10 minuti."""
    if portmap.get("ok") and portmap.get("ip"):
        public_ip.update(ip=portmap["ip"], source="router", at=time.time())
        return public_ip
    if time.time() - public_ip["at"] < 600 and public_ip["ip"]:
        return public_ip
    try:
        ip = str(accounts.call("GET", "/ip", timeout=6).get("ip") or "")
        if re.fullmatch(r"[\d.]{7,15}|[0-9a-fA-F:]{3,45}", ip):
            public_ip.update(ip=ip, source="servizio account", at=time.time())
    except Exception:
        pass
    return public_ip


@app.get("/api/network")
async def network(request: Request):
    pub = await asyncio.to_thread(find_public_ip)
    return {"private": private_ip(request.headers.get("host", "")), "port": 32500,
            "public": pub["ip"], "public_source": pub["source"],
            "friends_port": SHARE_PORT, "friends_open": bool(portmap.get("ok") and portmap.get("public")),
            "tailnet": tailnet["ip"] if tailnet_on() else "",
            # Il Tailscale installato sul computer: da li' i tuoi dispositivi entrano anche dal browser
            "tailscale": tailscale_ip()}


@app.get("/api/apk-link")
def apk_link(request: Request):
    """L'indirizzo per scaricare l'app da un telefono di casa, con il suo QR (SVG)."""
    host = request.headers.get("host", "")
    port = host.rsplit(":", 1)[1] if ":" in host and not host.endswith("]") else "32500"
    if not APK_PATH.is_file():       # la copia per la prima installazione arriva tra poco
        threading.Thread(target=updater.refresh_apps, kwargs={"force": True}, daemon=True).start()
    ip = private_ip(host)
    if not ip:
        return {"url": "", "svg": "", "apk": APK_PATH.is_file()}
    url = f"http://{ip}:{port}/BunkerPlex.apk"
    svg = ""
    try:
        import io
        import segno
        buf = io.BytesIO()
        segno.make(url, error="m").save(buf, kind="svg", scale=1, border=2, dark="#06100b",
                                        light="#effaf4", xmldecl=False, omitsize=True, nl=False)
        svg = buf.getvalue().decode("utf-8")
    except Exception as ex:          # pacchetto non ancora installato (immagine vecchia)
        print("QR non disponibile:", repr(ex), flush=True)
    return {"url": url, "svg": svg, "apk": APK_PATH.is_file()}


# Installare l'app sulle TV di casa dal PC, con il debug di rete (server/tvinstall.py)
tvinstall.setup(private_ip, apk_version, APK_PATH, VERSION)
app.include_router(tvinstall.router)
# ...e sulle TV Samsung (Tizen), con sdb e la Modalita' sviluppatore (server/samsunginstall.py)
samsunginstall.setup(private_ip, lambda: (server_cred() or {}).get("secret", ""))
app.include_router(samsunginstall.router)


# ---- «Guarda su»: TV DLNA (Samsung, LG...) e Chromecast, senza app (server/cast.py) ----

cast_host = {"h": ""}                 # l'ultimo indirizzo di casa con cui e' stata aperta la pagina
CAST_NO_DTS = ("dts", "truehd", "mlp")   # audio che le TV di oggi non leggono piu' (Samsung dal 2018)


def tmdb_art(name, w=342):
    """Locandina presa da TMDB: la TV non ha l'accesso per /api/image."""
    m = re.match(r"(w\d+|original)_(.+)$", name or "")
    return f"https://image.tmdb.org/t/p/w{w}/{m.group(2)}" if m else ""


def cast_media(user, item_id, kind, audio=0, hint=None):
    if item_id >= FRIEND_BASE:
        if kind != "app" or not hint:
            raise cast.CastError("I titoli degli altri utenti si possono mandare solo a una TV con l'app BunkerPlex")
        # La TV con l'app lo apre da se' (come dal telefono): qui bastano titolo e locandina
        h = hint if isinstance(hint, dict) else {}
        return {"title": str(h.get("title") or "")[:200], "subtitle": str(h.get("subtitle") or "")[:200],
                "duration": float(h.get("duration") or 0), "size": 0, "mime": "video/mp4", "ext": ".mp4",
                "seekable": True, "plan": {"mode": "direct"}, "poster": "",
                "poster_path": str(h.get("poster") or "")[:500], "resume": 0, "next_title": "", "next_item": 0}
    tok = CURRENT.set(user)
    con = db()
    try:
        r = get_item(con, item_id)
        gone = missing_file(r["path"])
        if gone:
            raise cast.CastError(gone["message"])
        show = get_show(con, r["show_id"]) if r["show_id"] else None
        title, subtitle, poster = r["title"] or "", str(r["year"] or ""), r["poster"]
        if r["kind"] == "episode":
            title = show["title"] if show else title
            subtitle = f"S{r['season']} · E{r['episode']}  {r['title'] or ''}".strip()
            poster = show["poster"] if show else None
        ext = Path(r["path"]).suffix.lower()
        vc, ac, pix = r["vcodec"] or "", r["acodec"] or "", r["pix"] or ""
        h264 = vc == "h264" and pix in ("yuv420p", "yuvj420p")
        if kind == "app":
            plan = {"mode": "direct"}      # l'app sulla TV apre il titolo col suo player, come sempre
        elif kind == "dlna":
            # Le TV leggono da sole MKV, HEVC, HDR e quasi ogni audio: il file com'e'.
            # Solo DTS e TrueHD si convertono (in AC3), lasciando il video originale.
            plan = ({"mode": "transcode", "vcopy": 1, "aout": "ac3"} if ac in CAST_NO_DTS
                    else {"mode": "direct"})
        else:
            # Chromecast: MP4/WebM con H.264 o VP9 e audio AAC; il resto si converte
            ok = (ext in (".mp4", ".m4v", ".webm") and (h264 or vc in ("vp8", "vp9"))
                  and ac in ("aac", "mp3", "opus", "vorbis", ""))
            plan = {"mode": "direct"} if ok else {"mode": "transcode", "vcopy": 1 if h264 else 0, "aout": "aac"}
        audios, subs = [], []
        if kind != "app":
            # Lingue e sottotitoli tra cui scegliere dal telecomando del telefono. Una
            # lingua diversa dalla prima: la TV legge solo quella predefinita del file,
            # quindi l'audio si converte (il video resta quello originale se si puo').
            audios = [a["label"] + (f" ({a['title']})" if a.get("title") else "") for a in audio_tracks(r["path"])]
            subs = [x["label"] for x in play_info(con, r)["subs"]]
            if 0 < audio < len(audios):
                plan = ({"mode": "transcode", "vcopy": 1, "aout": "ac3"} if kind == "dlna"
                        else {"mode": "transcode", "vcopy": 1 if h264 else 0, "aout": "aac"})
            cap = guest_cap_height(user)
            if guest_over_cap(r, cap):
                # Ospite sopra il tetto deciso da chi condivide: sempre convertito a quell'altezza
                plan = {"mode": "transcode", "vcopy": 0, "height": cap,
                        "aout": "ac3" if kind == "dlna" else "aac"}
            if plan["mode"] == "transcode":
                plan["audio"] = audio if 0 <= audio < len(audios) else 0
        direct = plan["mode"] == "direct"
        nxt = next_episode(con, r)
        return {
            "title": title, "subtitle": subtitle, "duration": r["duration"] or 0,
            "size": os.path.getsize(r["path"]) if direct else 0,
            "mime": (MIME.get(ext) or mimetypes.guess_type(r["path"])[0] or "video/mp4") if direct else "video/mp4",
            "ext": ext if direct else ".mp4", "seekable": direct, "plan": plan,
            "poster": tmdb_art(poster), "poster_path": img_url(poster) or "",
            "resume": 0 if r["watched"] else float(r["position"] or 0),
            "next_title": f"S{nxt['season']} · E{nxt['episode']}" if nxt else "",
            "next_item": nxt["id"] if nxt else 0, "audios": audios, "subs": subs,
        }
    finally:
        con.close()
        CURRENT.reset(tok)


def cast_save(user, item_id, pos, dur, ended):
    tok = CURRENT.set(user)
    try:
        return save_progress(item_id, pos, dur, ended)["watched"]
    finally:
        CURRENT.reset(tok)


def cast_next(user, item_id):
    tok = CURRENT.set(user)
    con = db()
    try:
        nxt = next_episode(con, get_item(con, item_id))
        return nxt["id"] if nxt else 0
    finally:
        con.close()
        CURRENT.reset(tok)


def cast_lan_ip():
    return private_ip(cast_host["h"])


def cast_note_host(request):
    host = (request.headers.get("host") or "").rsplit(":", 1)[0]
    try:
        if ipaddress.ip_address(host).is_private and not ipaddress.ip_address(host).is_loopback:
            cast_host["h"] = host
    except ValueError:
        pass


def cast_launch(ip):
    """Apre l'app BunkerPlex sulla TV Android a 'ip' (debug di rete, come per installarla):
    il cast passa sempre dall'app, come nelle app di streaming."""
    target = f"{ip}:5555"
    code, out = tvinstall.adb("connect", target, timeout=6)
    if "connected" not in out or "cannot" in out or "failed" in out:
        print(f"Trasmetti: adb non collegato a {target}: {out[-200:]}", flush=True)
        return False
    code, out = tvinstall.adb("-s", target, "shell", "pm", "path", tvinstall.PACKAGE, timeout=8)
    if "package:" not in out:
        print(f"Trasmetti: su {target} l'app non c'e' o adb non e' autorizzato: {out[-200:]}", flush=True)
        return False
    # Collegarsi accende la TV (schermo in standby): poi si apre l'app
    tvinstall.adb("-s", target, "shell", "input", "keyevent", "KEYCODE_WAKEUP", timeout=6)
    for category in ("android.intent.category.LEANBACK_LAUNCHER", "android.intent.category.LAUNCHER"):
        c, o = tvinstall.adb("-s", target, "shell", "monkey", "-p", tvinstall.PACKAGE, "-c", category, "1", timeout=12)
        if c == 0 and "No activities found" not in o and "error" not in o.lower():
            return True
    return False


cast.setup(cast_lan_ip, cast_media, cast_save, cast_next, cast_launch)


def cast_here(request, u):
    """Le TV che il server trova sono quelle della SUA rete di casa: le vede e le comanda
    solo chi e' li' (stessa rete o questo PC) ed e' di casa. Un amico (ospite o dalla
    porta degli amici) o chi arriva da fuori (Tailscale, indirizzo pubblico) non deve mai
    vedere i dispositivi del proprietario: i suoi sono nella sua rete."""
    return bool(u) and not u.get("friend") and not u.get("guest") and home_client(request)


def cast_user(request):
    u = CURRENT.get()
    if not u:
        raise HTTPException(401, "Scegli chi guarda per continuare")
    if not cast_here(request, u):
        raise HTTPException(403, "Trasmettere si può solo dalla rete di casa di questo server: "
                                 "le TV che vedi sono sempre quelle di casa tua")
    return u


@app.get("/api/cast/devices")
def cast_devices(request: Request, refresh: int = 0):
    cast_note_host(request)
    cast_user(request)
    found = cast.scan(force=bool(refresh))
    return {"devices": found, "error": cast._scan["error"]}


@app.get("/api/cast/available")
def cast_available(request: Request):
    u = CURRENT.get()
    if not u:
        raise HTTPException(401, "Scegli chi guarda per continuare")
    if not cast_here(request, u):
        return {"any": False, "here": False}
    cast_note_host(request)
    # playing: le TV di casa che guardano qualcosa, il telefono ci si collega da solo
    return {"any": cast.available(), "here": True, "playing": cast.playing()}


@app.post("/api/cast/start")
async def cast_start(request: Request):
    cast_note_host(request)
    u = cast_user(request)
    body = await read_json(request)
    at = body.get("at")
    try:
        return await in_thread(cast.start, u, str(body.get("device") or ""), int(body.get("item") or 0),
                               None if at is None else float(at), body.get("hint"))
    except cast.CastError as ex:
        raise HTTPException(400, str(ex))


@app.post("/api/cast/control")
async def cast_control(request: Request):
    u = cast_user(request)
    body = await read_json(request)
    try:
        return await in_thread(cast.control, u["id"], str(body.get("device") or ""),
                               str(body.get("action") or ""), body.get("to"))
    except cast.CastError as ex:
        raise HTTPException(400, str(ex))


@app.post("/api/cast/app/poll")
async def cast_app_poll(request: Request):
    """La TV con l'app BunkerPlex (pagine o player) si fa viva: stato e comandi."""
    u = CURRENT.get()
    if not u:
        raise HTTPException(401, "Scegli chi guarda per continuare")
    # La TV di un amico (o fuori casa) non entra fra le TV di questa casa
    if not cast_here(request, u):
        return {"commands": [], "remotes": 0}
    body = await read_json(request)
    # L'indirizzo nella rete di casa: lo dice l'app (dentro Docker quello della richiesta
    # puo' essere quello del PC), altrimenti quello da cui arriva la richiesta
    # Solo indirizzi della rete di casa del PC: dentro Docker la richiesta puo' arrivare
    # dalla rete interna (172.x), che e' uguale per tutte le TV e non va mai presa
    ip = ""
    for cand in (str(body.get("ip") or ""), request.client.host if request.client else ""):
        if cast.same_lan(cand, cast_lan_ip()):
            ip = cand
            break
    cmds = await cast.app_poll(body, ip=ip)
    # Quanti telefoni fanno da telecomando a questa TV: la TV mostra l'icona col numero
    cid = re.sub(r"[^A-Za-z0-9_-]", "", str(body.get("id") or ""))[:40]
    return {"commands": cmds, "remotes": cast.remotes(f"app-{cid}")}


@app.post("/api/cast/attach")
async def cast_attach(request: Request):
    """Il telefono si collega a una TV: se sta gia' guardando qualcosa, ci si aggancia."""
    u = cast_user(request)
    body = await read_json(request)
    try:
        dev = str(body.get("device") or "")
        sess = await in_thread(cast.attach, u, dev, bool(body.get("wake")))
        return {"session": sess, "device": cast.device_for(dev)}
    except cast.CastError as ex:
        raise HTTPException(400, str(ex))


@app.get("/api/cast/status")
def cast_status(request: Request, device: str = "", client: str = "", bye: int = 0):
    u = cast_user(request)
    # Il telefono collegato a una TV lo dice a ogni controllo: la TV sa quanti telefoni ha
    if device and client:
        cast.note_remote(device, client, bool(bye))
    return {"sessions": cast.status(u["id"], device or None)}


@app.post("/api/cast/phone")
async def cast_phone(request: Request):
    """Trasmetti dal telefono (app Android) alle TV della SUA rete: quando il server non
    e' quello di casa (server di un amico, fuori casa) le TV le trova e le comanda il
    telefono; da qui servono solo il video e i sottotitoli, con un biglietto, e i dati
    del titolo. kind: 'chromecast' (MP4/H.264/AAC, sottotitoli VTT) o 'dlna' (SRT).
    Vale per chiunque guardi questo server, ospiti compresi."""
    u = CURRENT.get()
    if not u:
        raise HTTPException(401, "Scegli chi guarda per continuare")
    body = await read_json(request)
    kind = "dlna" if body.get("kind") == "dlna" else "chromecast"
    try:
        item = int(body.get("item") or 0)
        audio = int(body.get("audio") or 0)
    except (TypeError, ValueError):
        raise HTTPException(400, "Titolo non valido")
    if item <= 0 or item >= FRIEND_BASE:
        raise HTTPException(400, "Apri il server del proprietario per mandare i suoi titoli alla TV")
    try:
        media = await in_thread(cast_media, u, item, kind, audio, None)
    except cast.CastError as ex:
        raise HTTPException(400, str(ex))
    t = cast._new_ticket(u, item, media["plan"])
    base = f"/api/cast/media/{t}/"
    media.pop("plan", None)
    media.update(item=item, audio=audio if 0 <= audio < len(media.get("audios") or []) else 0,
                 video=base + ("video" + media["ext"] if media["seekable"] else "{start}/video.mp4"),
                 sub=base + "sub/{sub}/{start}/sub." + ("srt" if kind == "dlna" else "vtt"))
    return media


@app.api_route("/api/cast/media/{ticket}/{rest:path}", methods=["GET", "HEAD"])
def cast_media_file(ticket: str, rest: str, request: Request):
    """Il video per la TV di «Guarda su»: aperto, ma solo con il biglietto giusto."""
    tk = cast.ticket(ticket)
    if not tk:
        raise HTTPException(404)
    sm = re.match(r"sub/(\d{1,3})/(\d{1,6})/sub\.(vtt|srt)$", rest)
    if sm:
        return cast_sub(tk, int(sm.group(1)), float(sm.group(2)), sm.group(3))
    plan = tk["plan"]
    direct = plan["mode"] == "direct"
    dlna = {"contentFeatures.dlna.org": cast.dlna_flags(direct), "transferMode.dlna.org": "Streaming"}
    if not direct and request.method == "HEAD":
        return Response(status_code=200, media_type="video/mp4", headers=dlna)
    tok = CURRENT.set(tk["user"])
    try:
        if direct:
            resp = stream(tk["item"], request)
        else:
            m = re.match(r"(\d+)/", rest)
            resp = run_transcode(tk["item"], float(m.group(1)) if m else 0.0,
                                 plan["vcopy"], plan.get("audio", 0), height=plan.get("height", 0),
                                 aout=plan["aout"])
    finally:
        CURRENT.reset(tok)
    resp.headers.update(dlna)
    resp.headers["Access-Control-Allow-Origin"] = "*"      # il Chromecast legge anche da altri siti
    return resp


def vtt_to_srt(text):
    """Da WebVTT a SRT, per le TV DLNA (le Samsung leggono solo SRT)."""
    out, n = [], 0
    for block in re.split(r"\n\s*\n", text.replace("\r\n", "\n")):
        lines = [x for x in block.strip("\n").split("\n") if x.strip()]
        at = next((i for i, x in enumerate(lines) if "-->" in x), -1)
        if at < 0:
            continue
        a, b = [t.strip().split(" ")[0] for t in lines[at].split("-->")[:2]]
        fix = lambda t: (t if t.count(":") == 2 else "00:" + t).replace(".", ",")
        n += 1
        out.append(f"{n}\n{fix(a)} --> {fix(b)}\n" + "\n".join(lines[at + 1:]))
    return "\n\n".join(out) + "\n"


def cast_sub(tk, index, offset, fmt):
    """Il sottotitolo scelto dal telecomando, per la TV senza app (aperto, col biglietto)."""
    tok = CURRENT.set(tk["user"])
    try:
        resp = subs(tk["item"], index, offset)
    finally:
        CURRENT.reset(tok)
    text = bytes(resp.body).decode("utf-8")
    cors = {"Access-Control-Allow-Origin": "*"}       # il Chromecast lo legge dal suo lettore web
    if fmt == "srt":
        return Response(vtt_to_srt(text), media_type="application/x-subrip; charset=utf-8", headers=cors)
    return Response(text, media_type="text/vtt; charset=utf-8", headers=cors)


class UIFiles(StaticFiles):
    """L'interfaccia va sempre ricontrollata: dopo un aggiornamento del server
    browser e TV non devono restare con la versione vecchia in memoria."""

    async def get_response(self, path, scope):
        response = await super().get_response(path, scope)
        response.headers["Cache-Control"] = "no-cache"
        return response


app.mount("/", UIFiles(directory=Path(__file__).parent / "static", html=True), name="ui")
