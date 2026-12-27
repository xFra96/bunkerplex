"""Le schede dei titoli: si trovano su TMDB e si tengono aggiornate."""
import calendar
import difflib
import json
import math
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

import backup
import updater
from base import _year, config, config_lock, DAY, db, IMG, save_config, TMDB_LANG
from utenti import tmdb_key
from dischi import get_libraries
from nomi import folder_titles, IMDB_ID, norm_title, show_key
from frc import frc_from_tmdb, FRC_VERSION


# ---- TMDB --------------------------------------------------------------------------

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


def tmdb_maybe(path, **params):
    """La risposta di TMDB, o {} se quel titolo non ce l'ha (piu'). Se invece e' TMDB che non va l'errore sale:
    il titolo resta in coda, e si riprova al prossimo giro."""
    try:
        return tmdb(path, **params)
    except urllib.error.HTTPError as ex:
        if ex.code != 404:
            raise
        return {}


def plot(path, m):
    """La trama di una scheda: se TMDB non l'ha in italiano, quella in inglese."""
    return m.get("overview") or tmdb_maybe(path, language="en-US").get("overview") or ""


PICTURE = re.compile(r"(w(\d+)|original)_([\w\-]+\.\w+)")     # un file di IMG: la misura e il nome che ha su TMDB
picture_slots = threading.Semaphore(4)
picture_state = {"missing": set(), "down_until": 0.0}


def picture(name):
    """Il file di un'immagine del catalogo, o None. Se sul disco non c'e' si scarica adesso, il nome dice quale:
    la prima volta, ma anche dopo una rete caduta a meta' o con un catalogo arrivato dal backup di un altro PC.
    Tutta o niente: una salvata a meta' (corrente che va via, disco pieno) resterebbe rotta per sempre."""
    f, m = IMG / name, PICTURE.fullmatch(name)
    if f.is_file():
        return f
    if not m:
        return None
    with picture_slots:
        if f.is_file():               # l'ha appena scaricata un altro
            return f
        if name in picture_state["missing"] or time.time() < picture_state["down_until"]:
            return None
        req = urllib.request.Request(f"https://image.tmdb.org/t/p/{m.group(1)}/{m.group(3)}",
                                     headers={"User-Agent": "media-server"})
        try:
            with urllib.request.urlopen(req, timeout=5) as r:
                backup.save_file(f, r.read())
            return f
        except Exception as ex:
            if 400 <= getattr(ex, "code", 0) < 500 and ex.code != 429:
                picture_state["missing"].add(name)                   # TMDB non ce l'ha
            else:
                picture_state["down_until"] = time.time() + 60       # niente Internet: si riprova fra un minuto
            return None


def fetch_image(tmdb_path, size):
    """Il nome che un'immagine di TMDB ha qui. Intanto la si scarica: se adesso non si riesce lo fa chi la guarda."""
    if not tmdb_path:
        return None
    name = size + "_" + tmdb_path.strip("/")
    picture(name)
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


# ---- Dalla scheda di TMDB al catalogo ----------------------------------------------
# Cio' che si chiede a TMDB insieme alla scheda, per il trailer, l'FRC Meter e le scene nei titoli di coda
EXTRAS = {"movie": "credits,keywords,release_dates,videos", "show": "credits,keywords,content_ratings,videos"}
VIDEO_LANGS = TMDB_LANG[:2] + ",en"


def trailer_of(m):
    """L'id YouTube del trailer: in italiano se c'e', se no in inglese; '' se TMDB non ne ha.
    Tra piu' trailer il primo uscito: i successivi di una serie raccontano le stagioni dopo."""
    videos = [v for v in (m.get("videos") or {}).get("results") or []
              if v.get("site") == "YouTube" and v.get("type") in ("Trailer", "Teaser") and v.get("key")]
    videos.sort(key=lambda v: (v.get("iso_639_1") != TMDB_LANG[:2], v["type"] != "Trailer",
                               not v.get("official"), v.get("published_at") or ""))
    return videos[0]["key"] if videos else ""


STINGERS = {179431: 1, 179430: 2, 387150: 2}      # parole chiave di TMDB: «during» e «after credits stinger»


def stinger_of(m):
    """Le scene nei titoli di coda di un film: 0 nessuna, 1 durante, 2 dopo, 3 tutte e due."""
    words = (m.get("keywords") or {}).get("keywords") or []
    return sum({STINGERS.get(w.get("id"), 0) for w in words})


def extras_save(con, table, row_id, m, kind):
    """Trailer, scene nei titoli di coda e FRC Meter, da una scheda TMDB scaricata con EXTRAS."""
    con.execute(f"UPDATE {table} SET trailer=? WHERE id=?", (trailer_of(m), row_id))
    if kind == "movie":
        con.execute("UPDATE items SET stinger=? WHERE id=?", (stinger_of(m), row_id))
    try:
        row = con.execute(f"SELECT imdb_rating, imdb_votes FROM {table} WHERE id=?", (row_id,)).fetchone()
        val, parts = frc_from_tmdb(m, kind, (row["imdb_rating"], row["imdb_votes"]) if row else None)
    except Exception as ex:
        print("FRC Meter non calcolato:", repr(ex), flush=True)
        return
    con.execute(f"UPDATE {table} SET frc=?, frc_parts=? WHERE id=?",
                (val, json.dumps(parts), row_id))


def extras_fill(limit=600):
    """Trailer, scene nei titoli di coda e FRC Meter dei titoli che ancora non li hanno (quelli gia' in
    catalogo prima che esistessero): in sottofondo, senza fretta."""
    con = db()
    try:
        if (config.get("frc_version") or 0) < FRC_VERSION:   # calcolo cambiato: si rifanno tutti
            con.execute("UPDATE items SET frc=NULL, frc_parts=NULL WHERE frc IS NOT NULL")
            con.execute("UPDATE shows SET frc=NULL, frc_parts=NULL WHERE frc IS NOT NULL")
            con.commit()
            with config_lock:
                config["frc_version"] = FRC_VERSION
                save_config()
        todo = [("shows", "show", *r) for r in con.execute(
            "SELECT id, tmdb_id FROM shows WHERE tmdb_id IS NOT NULL AND (frc IS NULL OR trailer IS NULL) LIMIT ?", (limit,))]
        todo += [("items", "movie", *r) for r in con.execute(
            "SELECT id, tmdb_id FROM items WHERE kind='movie' AND tmdb_id IS NOT NULL "
            "AND (frc IS NULL OR trailer IS NULL OR stinger IS NULL) LIMIT ?", (limit,))]
        for table, kind, row_id, tmdb_id in todo[:limit]:
            try:
                m = tmdb(f"/{'movie' if kind == 'movie' else 'tv'}/{tmdb_id}", append_to_response=EXTRAS[kind],
                         include_video_language=VIDEO_LANGS)
                extras_save(con, table, row_id, m, kind)
            except urllib.error.HTTPError as ex:
                if ex.code != 404:
                    continue
                # Non piu' su TMDB: non si riprova a ogni giro
                con.execute(f"UPDATE {table} SET frc=-1, trailer='' WHERE id=?", (row_id,))
                if kind == "movie":
                    con.execute("UPDATE items SET stinger=0 WHERE id=?", (row_id,))
            con.commit()
            time.sleep(0.1)
    finally:
        con.close()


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
            path = f"/collection/{c['id']}"
            full = tmdb_maybe(path)
            parts = sorted(({"id": p["id"], "title": p.get("title") or "", "date": p.get("release_date") or ""}
                            for p in full.get("parts", [])), key=lambda p: (p["date"] or "9999", p["title"]))
            con.execute(
                "INSERT OR REPLACE INTO collections(id, name, overview, poster, backdrop, parts, updated) "
                "VALUES(?,?,?,?,?,?,?)",
                (c["id"], full.get("name") or c.get("name") or "", plot(path, full) if full else "",
                 fetch_image(full.get("poster_path") or c.get("poster_path"), "w500"),
                 fetch_image(full.get("backdrop_path") or c.get("backdrop_path"), "w1280"),
                 json.dumps(parts, ensure_ascii=False), time.time() if full else 0))
    con.execute("UPDATE items SET collection_id=?, coll_done=1 WHERE id=?",
                (c["id"] if c else None, item_id))


def card_poster(row, m, best):
    """La locandina di una scheda: quella accanto al file, quella scelta a mano (se la scheda e' ancora
    dello stesso titolo), o la migliore di TMDB."""
    if (row["poster"] or "").startswith("local_"):
        return row["poster"]
    return fetch_image(row["tmdb_id"] == m["id"] and row["poster_pick"] or best, "w500")


def apply_movie(con, item_id, tmdb_id):
    """Scarica la scheda completa di un film e la salva."""
    m = tmdb(f"/movie/{tmdb_id}", append_to_response=EXTRAS["movie"], include_video_language=VIDEO_LANGS)
    credits = m.get("credits") or {}
    directors = [c["name"] for c in credits.get("crew", []) if c.get("job") == "Director"]
    actors = [c["name"] for c in credits.get("cast", [])[:8]]
    row = con.execute("SELECT poster, year, title, poster_pick, tmdb_id FROM items WHERE id=?", (item_id,)).fetchone()
    con.execute(
        "UPDATE items SET title=?, original_title=?, year=?, overview=?, tagline=?, poster=?, backdrop=?, "
        "poster_pick=CASE WHEN tmdb_id IS ? THEN poster_pick END, "
        "tmdb_id=?, genres=?, director=?, actors=?, rating=?, people=?, meta_done=1, "
        "meta_at=?, meta_tries=0, released=?, imdb_rating=CASE WHEN imdb_id IS ? THEN imdb_rating END, "
        "imdb_id=? WHERE id=?",
        (m.get("title") or row["title"], m.get("original_title"),
         _year(m.get("release_date"), row["year"]), plot(f"/movie/{tmdb_id}", m), m.get("tagline") or "",
         card_poster(row, m, m.get("poster_path")), fetch_image(m.get("backdrop_path"), "w1280"), m["id"], m["id"],
         json.dumps([g["name"] for g in m.get("genres", [])], ensure_ascii=False),
         ", ".join(directors), json.dumps(actors, ensure_ascii=False),
         round(m.get("vote_average") or 0, 1), cast_people(credits), time.time(),
         m.get("release_date") or None, m.get("imdb_id") or "", m.get("imdb_id") or "", item_id))
    extras_save(con, "items", item_id, m, "movie")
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
    m = tmdb(f"/tv/{tmdb_id}", append_to_response=EXTRAS["show"] + ",external_ids,images",
             include_image_language=TMDB_LANG[:2] + ",en,null", include_video_language=VIDEO_LANGS)
    actors = [c["name"] for c in (m.get("credits") or {}).get("cast", [])[:8]]
    row = con.execute("SELECT poster, year, title, poster_pick, tmdb_id FROM shows WHERE id=?", (show_id,)).fetchone()
    con.execute(
        "UPDATE shows SET title=?, original_title=?, year=?, overview=?, poster=?, backdrop=?, "
        "poster_pick=CASE WHEN tmdb_id IS ? THEN poster_pick END, "
        "tmdb_id=?, genres=?, director=?, actors=?, rating=?, people=?, meta_done=1, "
        "meta_at=?, meta_tries=0, status=?, next_air=?, last_air=?, "
        "imdb_rating=CASE WHEN imdb_id IS ? THEN imdb_rating END, imdb_id=? WHERE id=?",
        (m.get("name") or row["title"], m.get("original_name"),
         _year(m.get("first_air_date"), row["year"]), plot(f"/tv/{tmdb_id}", m), card_poster(row, m, show_poster(m)),
         fetch_image(m.get("backdrop_path"), "w1280"), m["id"], m["id"],
         json.dumps([g["name"] for g in m.get("genres", [])], ensure_ascii=False),
         ", ".join(c["name"] for c in m.get("created_by", [])),
         json.dumps(actors, ensure_ascii=False),
         round(m.get("vote_average") or 0, 1), cast_people(m.get("credits")), time.time(),
         m.get("status") or None, (m.get("next_episode_to_air") or {}).get("air_date") or None,
         m.get("last_air_date") or None, (m.get("external_ids") or {}).get("imdb_id") or "",
         (m.get("external_ids") or {}).get("imdb_id") or "", show_id))
    extras_save(con, "shows", show_id, m, "show")
    con.execute("UPDATE items SET meta_done=0 WHERE show_id=?", (show_id,))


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
              for s in tmdb_maybe(f"/tv/{show['tmdb_id']}").get("seasons", []) if s.get("season_number", 0) > 0]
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
    map_absolute(con, show)
    con.commit()
    todo = con.execute(
        "SELECT id, season, episode, title FROM items WHERE show_id=? AND meta_done=0",
        (show["id"],)).fetchall()
    for season in sorted({r["season"] for r in todo}):
        eps = {e["episode_number"]: e for e in
               tmdb_maybe(f"/tv/{show['tmdb_id']}/season/{season}").get("episodes", [])}
        mine = [(r, eps.get(r["episode"])) for r in todo if r["season"] == season]
        # prima tutte le immagini, poi si scrive: intanto il catalogo resta libero per chi guarda
        stills = {r["id"]: fetch_image(e.get("still_path"), "w300") for r, e in mine if e}
        for r, e in mine:
            if e:
                name = e.get("name") or ""
                if (not name or GENERIC_EP.match(name.strip())) and r["title"]:
                    name = r["title"]   # TMDB non ha il titolo italiano: si tiene quello del file
                con.execute(
                    "UPDATE items SET title=?, overview=?, poster=?, tmdb_id=?, rating=?, meta_done=1, "
                    "meta_at=?, meta_tries=0, released=? WHERE id=?",
                    (name, e.get("overview"), stills[r["id"]], e.get("id"),
                     round(e.get("vote_average") or 0, 1), time.time(), e.get("air_date") or None, r["id"]))
            else:                   # TMDB non ha ancora questo episodio: si riprova piu' avanti
                not_found(con, "items", r["id"])
        con.commit()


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


# ---- Trovare la scheda giusta ------------------------------------------------------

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
    """La cartella della raccolta in cui sta il file. Se una sta dentro l'altra, quella piu' interna: come in scan()."""
    found = [f for lib in get_libraries() for f in lib["folders"] if path.startswith(f.rstrip("/") + "/")]
    return Path(max(found, key=len)) if found else None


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
    res = tmdb_maybe(f"/find/{imdb_id}", external_source="imdb_id")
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


# ---- Aggiornamento delle schede ----------------------------------------------------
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
REFRESH_BUDGET = 40              # schede gia' riconosciute da ricontrollare per giro
RETRY_BUDGET = 10                # titoli non riconosciuti da ricercare per giro (costano piu' chiamate)
RETRY_DAYS = (1, 3, 7, 30)
CHANGES_GAP = 7 * DAY              # i titoli famosi cambiano su TMDB quasi ogni giorno
CHANGES_PAGES = 100              # pagine dell'elenco «changes» (100 titoli l'una) al giorno, per tipo
ONGOING = {"Returning Series", "In Production", "Planned", "Pilot"}
refresh_state = {"due": 0, "at": 0.0}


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
    refresh_state.update(due=len(fresh) + len(retry) - len(picked), at=now)
    if picked:
        print(f"Schede da ricontrollare: {len(picked)} (in attesa: {refresh_state['due']})", flush=True)


def catalog_status(con):
    """Per Impostazioni → Schede e sottotitoli: come procede l'aggiornamento delle schede."""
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
