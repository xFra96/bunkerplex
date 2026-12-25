"""Le fondamenta del server: impostazioni (config.json), database, forma delle risposte.

Ogni file del server usa quelli che vengono prima di lui e mai quelli dopo: base, utenti, dischi, video,
nomi, frc, schede, catalogo, notifiche, scansione, doppioni, sigle_giro, immagini, streaming, hls,
sottotitoli, sottotitoli_rete, guardare, indirizzi, installare, pubblico, servizio, sincronia, profili,
accesso, collegare, cancello, raccolte, titoli, consigli, uscite, manutenzione, trasmetti;
app.py li mette insieme e accende il server. Gli altri (accounts, backup, cast, diario, firme, ingresso, mkv,
pgs, sigle, updater...) non sanno niente di questi."""
import asyncio
import ctypes
import functools
import gzip
import hashlib
import json
import os
import sqlite3
import sys
import threading
import time
import traceback
from pathlib import Path

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse, Response
from fastapi.routing import APIRoute

import backup
from accounts import CURRENT

VERSION = "1.2"
# Livello delle API che le app usano (/api/info "api"). Le app si aggiornano da
# sole dalle loro release e sanno qual e' il livello minimo che serve a loro
# (Releases.MIN_SERVER_API in app/android/comune): se il server e' piu' vecchio
# avvisano di aggiornarlo. Va alzato solo quando le API cambiano in un modo che
# le app vecchie o nuove devono sapere; aggiungere campi o rotte non conta.
API_LEVEL = 1
DATA = Path(os.environ.get("DATA_DIR", "/data"))
TMDB_LANG = os.environ.get("TMDB_LANG", "it-IT")
SERVER_NAME = os.environ.get("SERVER_NAME", "BunkerPlex")

# La memoria dei lavori grossi (una raccolta intera, il catalogo da mandare) torna al sistema
# appena finiscono. Di suo la libreria C se ne tiene una scorta per ogni thread, e dopo qualche
# giorno il server occupava 750 MB.
try:
    _libc = ctypes.CDLL("libc.so.6")
    _libc.mallopt(-8, 2)                 # M_ARENA_MAX: due scorte in tutto
    _libc.mallopt(-3, 256 * 1024)        # M_MMAP_THRESHOLD: i blocchi grandi si restituiscono subito
except (OSError, AttributeError):        # Windows e Mac
    pass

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
# Prima di aprire il catalogo e leggere le impostazioni: quello dei due che si e' rovinato torna com'era
# nell'ultimo backup, e si applica il ripristino chiesto prima di riaccendere (vedi backup.py)
try:
    backup.mend(DATA)
except OSError as ex:            # disco pieno o che adesso non risponde: si riprova alla prossima riaccensione
    print("Non riesco a rimettere a posto il catalogo:", ex, flush=True)
backup.apply_pending(DATA)
CONFIG_PATH = DATA / "config.json"


def data_problem():
    if os.environ.get("DATA_CHECK", "1") != "0" and not MARKER.is_file():
        return ("Il disco con il catalogo non è collegato al server. "
                "Collegalo: BunkerPlex riparte da solo. Se non succede, rilancia «Installa BunkerPlex».")
    try:
        IMG.mkdir(parents=True, exist_ok=True)
        test = DATA / ".scrittura"
        test.write_text("ok")
        test.unlink()
        if CONFIG_PATH.exists():
            json.loads(CONFIG_PATH.read_bytes())       # senza impostazioni ripartirebbe come un server nuovo
    except (OSError, ValueError):
        return ("Non riesco a leggere o scrivere nella cartella del catalogo. "
                "Rilancia «Installa BunkerPlex» sul computer.")
    return ""


DATA_PROBLEM = data_problem()
SUBS_DIR = DATA / "subs"            # sottotitoli scaricati da internet, uno per lingua e video
APK_PATH = Path(os.environ.get("APK_PATH", "/apk/BunkerPlex.apk"))

VIDEO_EXT = {".mp4", ".mkv", ".avi", ".mov", ".m4v", ".webm", ".ts", ".wmv",
             ".flv", ".mpg", ".mpeg", ".m2ts"}

MIME = {".mkv": "video/x-matroska", ".mp4": "video/mp4", ".m4v": "video/mp4",
        ".webm": "video/webm", ".avi": "video/x-msvideo", ".mov": "video/quicktime",
        ".ts": "video/mp2t", ".m2ts": "video/mp2t"}


# ---- Impostazioni di questo PC (config.json) ---------------------------------------

config = json.loads(CONFIG_PATH.read_bytes()) if CONFIG_PATH.exists() and not DATA_PROBLEM else {}
config_lock = threading.Lock()


def save_config():
    backup.save_file(CONFIG_PATH, json.dumps(config, ensure_ascii=False, indent=1).encode("utf-8"))


# ---- Database ----------------------------------------------------------------------
# Le connessioni al catalogo restano aperte e si passano da una richiesta all'altra, con le
# pagine gia' lette in memoria. Con Docker su Windows la cartella dati sta sul disco di
# Windows: riaprire il catalogo a ogni richiesta costava 4-7 ms prima della prima riga, e
# leggere tutti i film 150 ms ogni volta invece di 3 (misurato su un NUC con 4.200 titoli).
DB_PAGE = 32768                  # pagine grandi: ogni pagina e' un viaggio fino al disco di Windows
DB_IDLE = 6                      # connessioni ferme da tenere pronte
db_idle = []                     # quelle pronte, l'ultima usata in fondo
db_lock = threading.Lock()


class Rows:
    """Le righe di una lettura, gia' tutte in memoria."""

    def __init__(self, rows):
        self.rows = iter(rows)

    def __iter__(self):
        return self.rows

    def fetchone(self):
        return next(self.rows, None)

    def fetchall(self):
        return list(self.rows)


# Prendere una riga cede ogni volta il turno di Python agli altri: otto raccolte lette insieme si
# aspettavano a ogni riga, 16 secondi. Le righe si prendono una lettura alla volta: meno di uno.
rows_turn = threading.Lock()


class Catalog:
    """Una connessione al catalogo in mano a chi l'ha chiesta: dopo close() torna tra quelle
    pronte e da qui non si usa piu'."""

    def __init__(self, con, views):
        self.con, self.views, self.since = con, views, 0.0
        self.executemany, self.executescript, self.commit = con.executemany, con.executescript, con.commit

    def execute(self, sql, args=()):
        if self.con is None:
            raise sqlite3.ProgrammingError("Connessione gia' chiusa")
        cur = self.con.execute(sql, args)
        if cur.description is None:      # una scrittura
            return cur
        with rows_turn:
            return Rows(cur.fetchall())

    def breathe(self):
        """A ogni passo di un lavoro lungo che legge i dischi: quello che si e' scritto da un po' si conferma.
        Fino a li' nessun altro puo' scrivere: chi segna un film visto aspetterebbe la fine del lavoro."""
        if not self.con.in_transaction:
            self.since = 0.0
        elif not self.since:
            self.since = time.monotonic()
        elif time.monotonic() - self.since > .2:
            self.con.commit()
            self.since = 0.0

    def close(self):
        con, self.con = self.con, None
        if con is None:
            return
        self.executemany = self.executescript = self.commit = None
        drop = []
        if isinstance(sys.exc_info()[1], sqlite3.Error):
            with db_lock:        # il disco ha dato errore: si riparte da connessioni nuove
                drop, db_idle[:] = [con] + [c for c, _ in db_idle], []
        else:
            if con.in_transaction:
                con.rollback()   # scritture mai confermate: si perdono, come chiudendo davvero
            with db_lock:
                db_idle.append((con, self.views))
                if len(db_idle) > DB_IDLE:
                    drop.append(db_idle.pop(0)[0])
        for c in drop:
            c.close()


def db(raw=False):
    """Connessione al catalogo. Durante una richiesta di un account, 'items' e
    'shows' diventano viste che mostrano solo le sue raccolte e i suoi visti,
    punti di ripresa e lista (raw=True: le tabelle vere, per scrivere le schede)."""
    u = None if raw else CURRENT.get()
    want = None if u is None else (int(u.get("sid") or u["id"]), tuple(int(x) for x in u["libs"]))
    with db_lock:
        # L'ultima usata con le stesse viste, altrimenti quella ferma da piu' tempo
        i = next((i for i in reversed(range(len(db_idle))) if db_idle[i][1] == want), 0)
        con, views = db_idle.pop(i) if db_idle else (None, None)
    if con is None:
        con = sqlite3.connect(DB_PATH, timeout=30, check_same_thread=False)      # una mano alla volta: vedi Catalog
        con.row_factory = sqlite3.Row
        con.execute(f"PRAGMA page_size={DB_PAGE}")       # vale solo per un catalogo che nasce adesso
        try:
            con.execute("PRAGMA journal_mode=WAL")
            con.execute("PRAGMA synchronous=NORMAL")
            con.execute(f"PRAGMA wal_autocheckpoint={4 * 1024 * 1024 // DB_PAGE}")
        except sqlite3.OperationalError:
            # Alcuni dischi esterni non reggono la modalita' WAL: si usa quella classica
            con.execute("PRAGMA journal_mode=DELETE")
        con.execute("PRAGMA cache_size=-32000")
        con.execute("PRAGMA temp_store=MEMORY")
    if views != want:
        user_views(con, want)
    return Catalog(con, want)


STATE_COLS = {"items": ("position", "watched", "last_played", "fav"), "shows": ("fav",)}
_table_cols = {}


def user_views(con, want):
    """Viste temporanee con lo stesso nome delle tabelle: in SQLite quelle
    temporanee vincono, quindi tutte le letture del catalogo valgono per l'account."""
    con.executescript("DROP VIEW IF EXISTS temp.items; DROP VIEW IF EXISTS temp.shows;")
    if want is None:
        return
    uid, libs = want[0], ",".join(map(str, want[1])) or "-1"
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


def big_pages():
    """Una volta sola, all'avvio: un catalogo nato con pagine da 4 KB passa a DB_PAGE (rileggerlo
    da capo: da 260 a 44 ms). Se non riesce resta com'e' e si riprova al prossimo avvio."""
    if not DB_PATH.exists():
        return
    con = sqlite3.connect(DB_PATH, timeout=5)
    try:
        if con.execute("PRAGMA page_size").fetchone()[0] != DB_PAGE:
            con.execute("PRAGMA journal_mode=DELETE")    # in WAL la misura non si cambia
            con.execute(f"PRAGMA page_size={DB_PAGE}")
            con.execute("VACUUM")
    except sqlite3.Error as ex:
        print("Catalogo non riordinato:", repr(ex), flush=True)
    finally:
        con.close()


def init_db():
    big_pages()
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
    -- Del vecchio canale amici (porta 32501, tolto il 18/12/2026)
    DROP TABLE IF EXISTS friend_state;
    DROP TABLE IF EXISTS share_sessions;
    DROP TABLE IF EXISTS accounts;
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
    -- Visti, punti di ripresa e «Da vedere» di ogni account. t: ora di visto e ripresa (fav ha la sua);
    -- dirty: da mandare al servizio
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
    -- Fino al 24/12/2026 il punto di un titolo gia' visto restava scritto ma non serviva a niente: non e' da riprendere
    UPDATE user_items SET position=0 WHERE watched=1 AND last_played<1798156800;
    -- (la copia del catalogo nell'account non c'e' piu': il catalogo resta sui dischi)
    DROP TABLE IF EXISTS cloud_catalog;
    """)
    # library_id: la raccolta a cui appartiene il titolo (aggiunta in un secondo momento)
    # collection_id: la saga TMDB di cui il film fa parte (id della tabella collections);
    # coll_done: 1 quando si e' gia' controllato se il film appartiene a una saga.
    # fav: «Da vedere». L'ora in cui il titolo e' stato messo, negativa se poi e' stato tolto; 0 = mai scelto.
    for table, column in (("items", "library_id INT"), ("shows", "library_id INT"),
                          ("items", "collection_id INT"), ("items", "coll_done INT DEFAULT 0"),
                          ("items", "fav REAL DEFAULT 0"), ("shows", "fav REAL DEFAULT 0"),
                          # people: il cast con ruolo e foto (JSON). NULL = ancora da scaricare.
                          ("items", "people TEXT"), ("shows", "people TEXT"),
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
                          # pin (1 = chiede il PIN)
                          ("profiles", "cloud_pid INT"), ("profiles", "avatar TEXT"), ("profiles", "color TEXT"),
                          ("profiles", "pin INT DEFAULT 0"),
                          ("profiles", "state_rev INT DEFAULT 0"),
                          # Il profilo principale dell'account (id 0): nome, avatar, colore, PIN
                          ("users", "p_name TEXT"), ("users", "p_avatar TEXT"), ("users", "p_color TEXT"),
                          ("users", "p_pin INT DEFAULT 0"),
                          # FRC Meter 0-100 (vedi frc_index), NULL = non ancora calcolato;
                          # frc_parts = i voti 0-10 dei singoli criteri (JSON)
                          ("items", "frc INT"), ("items", "frc_parts TEXT"),
                          ("shows", "frc INT"), ("shows", "frc_parts TEXT"),
                          # Trailer su YouTube (vedi trailer_of): '' = non c'e', NULL = non ancora chiesto
                          ("items", "trailer TEXT"), ("shows", "trailer TEXT"),
                          # Scene nei titoli di coda di un film (vedi stinger_of), NULL = non ancora chiesto
                          ("items", "stinger INT"),
                          # Per i filtri delle raccolte (vedi probe): hdr = '' (niente),
                          # 'HDR10', 'HLG', 'DV' (anche 'DV,HDR10'); lingue audio e sottotitoli del
                          # file come codici ISO separati da virgole. NULL = file non ancora letto
                          ("items", "hdr TEXT"), ("items", "alangs TEXT"), ("items", "slangs TEXT"),
                          # Tracce audio e sottotitoli del file (JSON, vedi probe), NULL = da leggere
                          ("items", "tracks TEXT"),
                          # Puntata divisa in piu' file (vedi mark_pieces): 1, 2...; 0 = tutta in uno
                          ("items", "piece INT DEFAULT 0"),
                          # Con quale READER e' stato letto il file (vedi reread)
                          ("items", "reader INT DEFAULT 0"),
                          # 1 = appena entrato, ancora da annunciare (vedi announce_new). Scritto qui, un riavvio
                          # a meta' della lettura non fa perdere gli avvisi
                          ("items", "fresh INT DEFAULT 0")):
        if column.split()[0] not in {r[1] for r in con.execute(f"PRAGMA table_info({table})")}:
            con.execute(f"ALTER TABLE {table} ADD COLUMN {column}")
    con.execute("CREATE INDEX IF NOT EXISTS items_collection ON items(collection_id)")
    con.execute("CREATE INDEX IF NOT EXISTS items_tmdb ON items(tmdb_id)")
    con.execute("CREATE INDEX IF NOT EXISTS items_fp ON items(fp)")
    con.execute("CREATE INDEX IF NOT EXISTS shows_tmdb ON shows(tmdb_id)")
    con.commit()
    con.close()


SYNC_ROWS = 40                   # righe per chiamata (limite del piano gratuito di Cloudflare)


def chunks(rows, n=SYNC_ROWS):
    for i in range(0, len(rows), n):
        yield rows[i:i + n]


# ---- Le risposte -------------------------------------------------------------------

class Json(JSONResponse):
    """JSON scritto direttamente. FastAPI di suo ripassa prima ogni valore, uno per uno
    (jsonable_encoder): su una raccolta di 3.000 titoli costava piu' della lettura dal
    catalogo, e intanto fermava i video di tutti. Qui ci passano solo i valori strani."""

    def render(self, content):
        return json.dumps(content, ensure_ascii=False, allow_nan=False, separators=(",", ":"),
                          default=jsonable_encoder).encode("utf-8")


def compact(res, headers):
    """Una risposta lunga: se il dispositivo ce l'ha gia' uguale basta dirglielo (304, lo fa da
    se' il browser), altrimenti parte compressa: un elenco arriva in un quinto del tempo."""
    tag = '"' + hashlib.blake2b(res.body, digest_size=12).hexdigest() + '"'
    res.headers.update({"ETag": tag, "Cache-Control": "private, no-cache", "Vary": "Accept-Encoding"})
    if tag in headers.get("if-none-match", ""):
        return Response(status_code=304, headers={k: res.headers[k] for k in ("ETag", "Cache-Control", "Vary")})
    if "gzip" in headers.get("accept-encoding", ""):
        res.body = gzip.compress(res.body, 4)
        res.headers.update({"Content-Encoding": "gzip", "Content-Length": str(len(res.body))})
    return res


class JsonRoute(APIRoute):
    """Le API tornano dizionari ed elenchi: diventano JSON, e si comprimono, nei thread che li
    hanno preparati e non nel ciclo che manda avanti i video."""

    def __init__(self, path, endpoint, **kw):
        if asyncio.iscoroutinefunction(endpoint):
            @functools.wraps(endpoint)
            async def run(*args, **kwargs):
                out = await endpoint(*args, **kwargs)
                return Json(out) if isinstance(out, (dict, list)) else out
        else:
            @functools.wraps(endpoint)
            def run(*args, **kwargs):
                out = endpoint(*args, **kwargs)
                return Json(out) if isinstance(out, (dict, list)) else out
        super().__init__(path, run, **kw)

    def get_route_handler(self):
        handler = super().get_route_handler()

        async def run(request):
            res = await handler(request)
            if type(res) is Json and request.method == "GET" and len(res.body) >= 2048:
                return await asyncio.to_thread(compact, res, request.headers)
            return res
        return run


app = FastAPI(title="BunkerPlex", docs_url=None, redoc_url=None, openapi_url=None)
app.router.route_class = JsonRoute


async def read_json(request: Request):
    """Il corpo della richiesta come dizionario (400 se non e' JSON valido)."""
    try:
        body = await request.json()
    except ValueError:
        raise HTTPException(400, "Richiesta non valida")
    if not isinstance(body, dict):
        raise HTTPException(400, "Richiesta non valida")
    return body


# Per gli endpoint che col corpo fanno solo lavoro normale (catalogo, TMDB, dischi): scritti
# come «def f(body: dict = JSON_BODY)» girano in un thread e non fermano i video degli altri
JSON_BODY = Depends(read_json)


# ---- Lavori in sottofondo ----------------------------------------------------------

def background(job, *args):
    """Un lavoro di sottofondo. Se lo ferma un errore imprevisto lo si scrive, e riparte fra un
    minuto: se no resterebbe fermo fino al riavvio del server."""
    def run():
        while True:
            try:
                return job(*args)
            except Exception:
                print(f"{job.__name__} si e' fermato, riparte fra un minuto:", traceback.format_exc(), flush=True)
                time.sleep(60)
    threading.Thread(target=run, name=job.__name__, daemon=True).start()


async def in_thread(fn, *args):
    return await asyncio.to_thread(fn, *args)     # to_thread porta con se' l'account della richiesta


# ---- Piccole cose che servono a tutti ----------------------------------------------
DAY = 86400


def _year(date, fallback):
    return int(date[:4]) if date and date[:4].isdigit() else fallback


def jlist(text):
    try:
        return json.loads(text) if text else []
    except ValueError:
        return []


def img_url(name):
    return f"/api/image/{name}" if name else None


def token_hash(token):
    return hashlib.sha256(token.encode("utf-8", "replace")).hexdigest()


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
