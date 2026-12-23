"""«Perche' hai visto…», «Cosa guardo?», e i titoli che ci sono qui per i consigli sugli altri server."""
import hashlib
import json
import random
import re
import threading
import time

from fastapi import Query

import accounts
from accounts import CURRENT
from base import _year, app, db, jlist
from utenti import friends_shared, guest_libs, server_cred, server_owner, tmdb_key, visible_libs
from schede import tmdb
from catalogo import item_json, show_json


# ---- «Perche' hai visto…» ----------------------------------------------------------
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


# ---- «Cosa guardo?»: poche domande, un punteggio sui titoli di questo catalogo -----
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


# ---- Quali titoli ci sono qui, per i consigli sugli altri server -------------------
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
    shared = catalog_keys(guest_libs()) if friends_shared(owner) else []
    sig = hashlib.sha256((" ".join(own) + "|" + " ".join(shared)).encode()).hexdigest()
    if not force and sig == catalog_sent["sig"] and time.time() - catalog_sent["at"] < 12 * 3600:
        return False
    accounts.call("POST", "/server/catalog", {"own": own, "shared": shared}, cred["secret"], 30)
    catalog_sent.update(sig=sig, at=time.time())
    return True


def catalog_loop():
    time.sleep(90)            # dopo la prima lettura delle raccolte
    while True:
        try:
            catalog_push()
        except Exception as ex:
            print("Consigli (elenco titoli):", ex, flush=True)
        time.sleep(CATALOG_EVERY)
