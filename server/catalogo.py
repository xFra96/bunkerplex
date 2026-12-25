"""I titoli del catalogo: il loro file, come si raccontano all'app, cosa ne ha fatto chi guarda."""
import json
import os
import re
import shutil
import sqlite3
import time
from pathlib import Path

from fastapi import HTTPException

from accounts import CURRENT
from base import DATA, db, IMG, img_url, jlist, SUBS_DIR, VIDEO_EXT
from dischi import broken, disk_of, is_offline, where_is
from video import LANGS, probe
from nomi import EP_PIECE
from schede import saga_name


# ---- Il file di un titolo ----------------------------------------------------------
# Di un file si legge tutto in una volta (ffprobe), quando entra in catalogo: durata, formato,
# HDR, lingue e tracce restano nelle colonne di items, e da li' li prendono schede, filtri
# e player. Prima ognuno rileggeva il file per conto suo: anche quattro volte per un Play.
FILE_COLS = ("size", "duration", "vcodec", "acodec", "pix", "width", "height", "fps", "hdr", "alangs", "slangs", "tracks",
             "reader")


def save_probe(con, item_id, info):
    # Un altro file al posto di quello di prima, o una copia rimasta a meta' che adesso e' intera: le sigle
    # non sono piu' li', si cercano da capo
    con.execute("UPDATE main.items SET marks_v=0, recap_v=0, intro_s=NULL, intro_e=NULL, credits_s=NULL, "
                "recap_s=NULL, recap_e=NULL WHERE id=? AND (size<>? OR ABS(COALESCE(duration, 0)-?)>1)",
                (item_id, info.get("size"), info.get("duration")))
    cols = [c for c in FILE_COLS if c in info]
    con.execute("UPDATE main.items SET " + ", ".join(f"{c}=?" for c in cols) + " WHERE id=?",
                [info[c] for c in cols] + [item_id])
    con.commit()


ESUBS_DIR = DATA / "esubs"


def esub_dir(item_id):
    return ESUBS_DIR / str(int(item_id))


def file_info(r):
    """La riga di un titolo con i dati del file com'e' adesso. Di solito sono gia' giusti: si
    rilegge se manca qualcosa (titoli entrati in catalogo prima della colonna tracks) o se il
    file e' stato sostituito con un altro dello stesso nome."""
    try:
        size = os.path.getsize(r["path"])
    except OSError:
        return r
    if r["tracks"] is not None and size == r["size"]:
        return r
    info = probe(r["path"])
    if not info:
        return r
    info["size"] = size
    if not info["vcodec"]:
        broken[r["id"]] = None   # al suo posto e' arrivata una copia rovinata (vedi read_broken)
    con = db(raw=True)
    try:
        save_probe(con, r["id"], info)
    finally:
        con.close()
    if size != r["size"]:        # quello che si era tirato fuori dal file di prima
        (IMG / f"thumb_{r['id']}.jpg").unlink(missing_ok=True)
        shutil.rmtree(esub_dir(r["id"]), ignore_errors=True)
    return dict(r, **info)


def get_item(con, item_id):
    r = con.execute("SELECT * FROM items WHERE id=?", (item_id,)).fetchone()
    if not r:
        raise HTTPException(404, "Elemento non trovato")
    return r


def get_show(con, show_id):
    return con.execute("SELECT * FROM shows WHERE id=?", (show_id,)).fetchone()


def get_video(item_id):
    """Un titolo da far vedere: la sua riga, con i dati del file (vedi file_info)."""
    con = db()
    try:
        r = get_item(con, item_id)
    finally:
        con.close()
    return file_info(r)


def file_tracks(r, kind):
    return json.loads(r["tracks"] or "{}").get(kind) or []


def next_episode(con, r):
    """L'episodio dopo; di una puntata divisa in piu' file, prima il pezzo che segue."""
    if r["kind"] != "episode":
        return None
    return con.execute(
        "SELECT * FROM items WHERE show_id=? AND (season, episode, piece) > (?,?,?) "
        "ORDER BY season, episode, piece LIMIT 1",
        (r["show_id"], r["season"], r["episode"], r["piece"])).fetchone()


def to_watch(con, show_id):
    """La puntata da guardare adesso: l'ultima aperta finche' non e' finita, poi la prima non vista dopo di lei."""
    last = con.execute("SELECT * FROM items WHERE show_id=? AND last_played>0 ORDER BY last_played DESC LIMIT 1",
                       (show_id,)).fetchone()
    if not last or not last["watched"] or last["position"] > 20:
        return last
    return con.execute(
        "SELECT * FROM items WHERE show_id=? AND watched=0 AND (season, episode, piece) > (?,?,?) "
        "ORDER BY season, episode, piece LIMIT 1",
        (show_id, last["season"], last["episode"], last["piece"])).fetchone()


# ---- Sottotitoli accanto al video --------------------------------------------------
SUB_EXT = {".srt", ".vtt"}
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


# ---- Come si raccontano all'app ----------------------------------------------------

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
    v, parts = r.get("frc"), r.get("frc_parts")
    if v is None or v < 0:
        return None
    try:
        parts = json.loads(parts) if parts else {}
    except ValueError:
        parts = {}
    return {"value": v, "parts": parts}


def fields(r):
    """La riga come dizionario: sqlite3.Row cerca ogni nome scorrendo tutte le colonne."""
    return dict(zip(r.keys(), r)) if isinstance(r, sqlite3.Row) else r


def item_json(r, show=None):
    r = fields(r)
    d = {k: r[k] for k in ("id", "kind", "title", "original_title", "year", "overview",
                           "tagline", "duration", "position", "watched", "season",
                           "episode", "show_id", "added_at", "director", "rating",
                           "library_id")}
    d["watched"] = bool(d["watched"])
    d["fav"] = (r["fav"] or 0) > 0
    d["genres"] = jlist(r["genres"])
    d["actors"] = jlist(r["actors"])
    d["quality"] = quality(r)
    d["thumb"] = img_url(r["poster"]) if r["kind"] == "episode" and r["poster"] else f"/api/thumb/{r['id']}"
    d["poster"] = img_url(r["poster"]) if r["kind"] == "movie" else None
    d["backdrop"] = img_url(r["backdrop"])
    d["matched"] = bool(r["tmdb_id"])
    # Il titolo TMDB dei film: per le liste dell'account, uguali su ogni server
    d["tmdb"] = r["tmdb_id"] if r["kind"] == "movie" and r["tmdb_id"] else None
    d["imdb"] = r.get("imdb_id") or None
    d["imdb_rating"] = r.get("imdb_rating") or None
    d["frc"] = frc_json(r)
    for k in ("hdr", "alangs", "slangs"):   # None = file non ancora letto
        d[k] = r.get(k)
    # Su un disco scollegato: la scheda resta, con il posto dove dovrebbe trovarsi il file
    path = r.get("path")
    if path and (is_offline(path) or r["id"] in broken):
        d["offline"] = True
        d["broken"] = r["id"] in broken
        d["where"] = where_is(path)
        d["disk"] = disk_of(path)[0]
    if r["kind"] == "episode":
        if not d["title"]:
            d["title"] = f"Episodio {r['episode']}"
        if r["piece"] and not EP_PIECE.search(d["title"]):    # senza scheda il titolo e' quello del file: lo dice gia'
            d["title"] += f" · parte {r['piece']}"
        if show is not None:
            d["show_title"] = show["title"]
            d["poster"] = img_url(show["poster"])
            d["backdrop"] = img_url(show["backdrop"])
    return d


def show_json(con, r):
    r = fields(r)
    d = {k: r[k] for k in ("id", "title", "original_title", "year", "overview",
                           "added_at", "director", "rating", "library_id")}
    d["kind"] = "show"
    d["imdb"] = r.get("imdb_id") or None
    d["imdb_rating"] = r.get("imdb_rating") or None
    d["frc"] = frc_json(r)
    d["fav"] = (r["fav"] or 0) > 0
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


# ---- Cosa ne ha fatto chi guarda ---------------------------------------------------

def set_state(con, item_ids, **fields):
    """Visto e punto di ripresa: dell'account che fa la richiesta (e poi mandati al servizio
    account, col giro di sync_loop), oppure del catalogo se gli account sono spenti."""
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
