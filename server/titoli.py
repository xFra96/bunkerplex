"""Home, liste e pagine dei titoli; le schede corrette a mano."""
import re
import time
import urllib.error
from pathlib import Path

from fastapi import HTTPException

from accounts import CURRENT
from base import _year, app, chunks, db, img_url, jlist, JSON_BODY, TMDB_LANG
from utenti import sync_soon, tmdb_key
from dischi import broken, get_libraries, missing_file
from nomi import IMDB_ID
from schede import (
    apply_movie, apply_show, enrich_episodes, fetch_image, find_movie, find_show, merge_duplicate_show, saga_name,
    search_tmdb, tmdb, tmdb_by_imdb)
from catalogo import (
    collection_json, collection_rows, get_item, get_show, item_json, next_episode, set_state, show_json)
from scansione import scan_async
from raccolte import slim


# ---- Home e liste ------------------------------------------------------------------

@app.get("/api/home")
def home():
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
            "ORDER BY rating DESC LIMIT 24") if r["id"] not in broken]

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


@app.get("/api/mylist")
def mylist():
    con = db()
    try:
        return my_list(con)
    finally:
        con.close()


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


@app.post("/api/fav")
def set_fav(body: dict = JSON_BODY):
    """Aggiunge o toglie un film o una serie dalla lista."""
    table = {"movie": "items", "show": "shows"}.get(body.get("kind"))
    if not table:
        raise HTTPException(400, "Richiesta non valida")
    try:
        target = int(body.get("id"))
    except (TypeError, ValueError):
        raise HTTPException(400, "Richiesta non valida")
    con = db()
    try:
        fav = time.time() if body.get("fav") else 0
        if table == "items":
            found = con.execute("SELECT id FROM items WHERE id=? AND kind='movie'", (target,)).fetchone()
            if found:
                set_state(con, [target], fav=fav)
                sync_soon()
        else:
            found = set_show_fav(con, target, fav)
        con.commit()
        if not found:
            raise HTTPException(404, "Elemento non trovato")
        return {"ok": True}
    finally:
        con.close()


@app.post("/api/shows/{show_id}/watched")
def show_watched(show_id: int, body: dict = JSON_BODY):
    """Segna tutta la serie (o, con 'season', una sola stagione) come vista / da vedere."""
    season = body.get("season")
    season = season if isinstance(season, int) and not isinstance(season, bool) else None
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
        sync_soon()
        return {"ok": True}
    finally:
        con.close()


@app.post("/api/watched/{item_id}")
def set_watched(item_id: int, body: dict = JSON_BODY):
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
        sync_soon()
        return {"ok": True}
    finally:
        con.close()


# ---- Film, serie e saghe -----------------------------------------------------------

@app.get("/api/movies")
def movies(library: int = 0):
    con = db()
    try:
        return [slim(item_json(r)) for r in con.execute(
            "SELECT * FROM items WHERE kind='movie' AND (?=0 OR library_id=?) "
            "ORDER BY title COLLATE NOCASE", (library, library))]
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


def people_json(text):
    return [{"name": p.get("name") or "", "role": p.get("role") or "", "photo": img_url(p.get("photo"))}
            for p in jlist(text) if isinstance(p, dict)]


@app.get("/api/shows/{show_id}")
def show_detail(show_id: int):
    con = db()
    try:
        s = get_show(con, show_id)
        if not s:
            raise HTTPException(404, "Serie non trovata")
        d = show_json(con, s)
        d["cast"] = people_json(s["people"])
        d["trailer"] = s["trailer"] or ""
        eps = [item_json(r, s) for r in con.execute(
            "SELECT * FROM items WHERE show_id=? ORDER BY season, episode, piece, path", (show_id,))]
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
    con = db()
    try:
        r = get_item(con, item_id)
        show = get_show(con, r["show_id"]) if r["show_id"] else None
        d = item_json(r, show)
        d["cast"] = people_json(r["people"])
        d["trailer"] = r["trailer"] or ""
        nxt = next_episode(con, r)
        d["next"] = nxt["id"] if nxt else 0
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
        gone = missing_file(r)           # qui si guarda il file vero, non solo la cartella
        d["offline"] = bool(gone)
        if gone:
            d.update({k: gone[k] for k in ("where", "disk", "unplugged", "broken")})
        else:
            d.pop("where", None)
            d.pop("disk", None)
        return d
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


# ---- Schede corrette a mano --------------------------------------------------------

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
def match(body: dict = JSON_BODY):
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
def set_poster(body: dict = JSON_BODY):
    """Cambia locandina: la scelta resta anche quando la scheda si aggiorna."""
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
def refresh(body: dict = JSON_BODY):
    """Riscarica locandine e schede. Di un solo titolo: subito.
    Di una raccolta o di tutto il catalogo: in sottofondo, insieme a una nuova lettura delle cartelle."""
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
