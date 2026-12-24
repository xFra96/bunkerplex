"""Notifiche su telefoni e tablet: titoli nuovi, aggiornamenti, e l'elenco degli avvisi."""
import asyncio
import json
import os
import re
import threading
import time

from fastapi import HTTPException, Request

import accounts
import updater
from accounts import CURRENT
from base import app, chunks, config, config_lock, DAY, db, read_json, save_config
from utenti import (
    auto_update, cloud, friends_shared, is_owner, pc_id, pc_name, profile_token, server_owner, sync_soon)

# Gli avvisi (nuovi film ed episodi, aggiornamento disponibile) partono da qui verso
# il servizio account, che li gira ai telefoni e tablet dell'account: push web per
# iPhone/iPad (la pagina «BunkerPlex Avvisi» del servizio), controllo periodico
# per l'app Android.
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


# ---- Titoli nuovi ------------------------------------------------------------------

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
    serie con tutti gli episodi arrivati intanto. I file tolti nel frattempo non contano;
    quelli rovinati, o ancora da leggere, aspettano: si annunciano quando la copia e' buona."""
    good = "item_id NOT IN (SELECT id FROM items WHERE COALESCE(vcodec, '')='')"
    con = db(raw=True)
    try:
        span = con.execute(f"SELECT MIN(t) a, MAX(t) b FROM notice_wait WHERE {good}").fetchone()
        if not span or span["a"] is None:
            return
        now = time.time()
        if not force and now - span["b"] < NOTICE_QUIET and now - span["a"] < NOTICE_WAIT_MAX:
            return
        waiting = con.execute(f"SELECT item_id, user_id FROM notice_wait WHERE {good}").fetchall()
        con.execute(f"DELETE FROM notice_wait WHERE t <= ? AND {good}", (span["b"],))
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
        friends = friends_shared(uid)
        for title, text, route in new_titles_notices(items):
            body = {"kind": "titles", "title": title, "body": f"{text} · su {where}", "link": notice_link(route)}
            if friends:
                body.update(friends=True, friends_title=f"Novità su {where}", friends_body=f"{title}: {text}")
            queue_notice(uid, body)


# ---- Aggiornamenti del server ------------------------------------------------------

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
    ver = snap.get("remote_version")
    what = f"la versione {ver} del server" if ver else "una versione nuova del server"
    # Due sole notifiche del server: «disponibile» (qui) e «aggiornato» (notice_updated).
    # Il soggetto sempre in testa: sul telefono arrivano anche le notifiche delle app
    how = ("si installa da sola appena nessuno sta guardando, e ti avviso quando ha finito." if auto_update()
           else "installala dalle impostazioni del server, aperte sul PC del server o in casa.")
    queue_notice(owner, {"kind": "update", "title": "Server BunkerPlex: aggiornamento disponibile",
                         "body": f"Per «{pc_name()}» c'è {what}: {how}", "link": notice_link("#/settings/updates")})


# ---- L'elenco degli avvisi ---------------------------------------------------------

def sync_notices(uid, token, read=True):
    """Partono gli avvisi in coda; read: si rileggono anche quelli dell'account."""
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
            # 400: avviso non valido, si butta
        con = db(raw=True)
        try:
            con.execute("DELETE FROM notice_out WHERE id=?", (r["id"],))
            con.commit()
        finally:
            con.close()
    if not read:
        return
    try:
        notices_cloud[uid] = notices_entry(accounts.call("GET", "/notices", token=token))
    except accounts.CloudError:
        pass                         # restano quelli di prima


def notices_entry(res):
    """Gli avvisi dell'account e le segnalazioni gia' viste, come li manda il servizio account."""
    seen = [k for k in res.get("seen") or [] if isinstance(k, str)]
    return {"at": time.time(), "notices": res.get("notices") or [], "seen": seen}


notices_refreshing = set()


def refresh_notices_soon(uid):
    """La campanella resta uguale su ogni dispositivo: se gli avvisi qui hanno piu' di 30 secondi,
    si rileggono dal servizio account (in sottofondo, la risposta non aspetta)."""
    info = notices_cloud.get(uid)
    if uid is None or uid in notices_refreshing or (info and time.time() - info["at"] < 30):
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
    if u is None or not u["linked"]:
        return {"linked": False}
    uid, token = profile_token()
    prefs, devices = await asyncio.gather(cloud("GET", "/notices/prefs", None, token),
                                          cloud("GET", "/notices/devices", None, token))
    try:
        res = await cloud("GET", "/notices", None, token)
        notices_cloud[uid] = notices_entry(res)
    except HTTPException:
        pass
    owner_view = is_owner(u)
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
