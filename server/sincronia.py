"""Le stesse cose su ogni server dell'account: raccolte, profili, impostazioni, visti."""
import json
import re
import secrets
import time
from pathlib import Path

from fastapi import HTTPException

import accounts
from accounts import CURRENT
from base import chunks, config, config_lock, db, save_config
from utenti import (
    auth_on, cloud_id_of, cloud_link, cloud_ping, drop_profile_state, mark_cloud, MAX_PROFILES, put_user_setting,
    server_cred, settings_cache, settings_lock, sync_wake, user_cache, user_setting)
from dischi import display_path, folder_from_input, has_content, moved_folder
from notifiche import flush_new_titles, notice_update_available, sync_notices
from scansione import scan_async
from servizio import ensure_cred_owner, publish_presence


# ---- Raccolte ----------------------------------------------------------------------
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
                        "folders": folders})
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


def folder_places(entry):
    """Dove puo' stare su questo PC una cartella dell'account, dal posto piu' probabile."""
    path = entry.get("path") or ""
    places = [path] if path and has_content(Path(path)) else []
    try:
        found = folder_from_input(entry.get("display") or "")
        if has_content(Path(found)):
            places.append(found)
    except HTTPException:
        pass
    moved = moved_folder(path) if path else None
    return places + ([moved] if moved else [])


def reconcile_libraries(uid):
    """Allinea le raccolte di questo PC all'elenco dell'account. Le raccolte nate qui e mai
    viste in quell'elenco (synced) restano, e poi ci vanno: un altro PC puo' averlo cambiato prima
    che arrivassero. Quelle tolte su un altro PC spariscono anche qui."""
    cloud = user_setting(uid, "libraries")
    if not isinstance(cloud, list):
        return False
    changed = arrived = False
    # Le cartelle che mancano si cercano sui dischi adesso: un disco che dorme ci mette secondi, e con
    # config_lock in mano aspetterebbe ogni richiesta
    with config_lock:
        mine = {lib.get("sync_id"): list(lib["folders"]) for lib in config.get("libraries") or []
                if lib.get("owner") == uid}
    places = {}
    for c in cloud:
        known = mine.get(str(c.get("id") or ""), [])
        known += [display_path(p) for p in known]
        for f in c.get("folders") or []:
            if isinstance(f, dict) and f.get("path") not in known and f.get("display") not in known:
                places[f.get("path"), f.get("display")] = folder_places(f)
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
            if lib is not None and not lib.get("synced"):
                lib["synced"] = arrived = True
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
            taken = {p for other in libs if other is not lib for p in other["folders"]}
            folders, missing = [], []
            for f in c["folders"]:
                if not isinstance(f, dict):
                    continue
                here = next((p for p in lib["folders"]
                             if p == f.get("path") or display_path(p) == f.get("display")), None)
                if here is None:
                    here = next((p for p in places.get((f.get("path"), f.get("display")), ())
                                 if p not in taken and p not in folders), None)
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
        if changed or arrived:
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


# ---- Profili -----------------------------------------------------------------------

def sync_profiles(uid, token, via_cred=False):
    """I profili dell'account qui: quelli nuovi del servizio arrivano, quelli tolti se ne
    vanno (con i loro visti di qui), quelli nati qui prima della sincronizzazione salgono
    nel servizio (con i loro visti)."""
    res = accounts.call("GET", "/profiles", token=token)
    cloud = [p for p in res.get("profiles") or [] if isinstance(p, dict) and isinstance(p.get("id"), int)]
    main = next((p for p in cloud if p.get("main")), None)
    extra = [p for p in cloud if not p.get("main")]
    con = db(raw=True)
    try:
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
                                                               "color": r["color"] or ""}, token)
                    match = made.get("profile")
                    if match:
                        extra.append(match)
                except accounts.CloudError as ex:
                    print("Profilo", r["name"], "non portato nell'account:", ex.detail, flush=True)
            if match:
                con.execute("UPDATE profiles SET cloud_pid=?, state_rev=0 WHERE id=?", (match["id"], r["id"]))
                con.execute("UPDATE user_items SET dirty=1 WHERE user_id=?", (-r["id"],))
                con.execute("UPDATE user_shows SET dirty=1 WHERE user_id=?", (-r["id"],))
                con.commit()              # per il prossimo si aspetta di nuovo il servizio
                linked.add(match["id"])
        if main:
            con.execute("UPDATE users SET p_name=?, p_avatar=?, p_color=?, p_pin=? WHERE id=?",
                        (str(main.get("name") or "")[:24] or None, str(main.get("avatar") or ""),
                         str(main.get("color") or ""), int(bool(main.get("pin"))), uid))
        for p in extra:
            vals = (str(p.get("name") or "Profilo")[:24], str(p.get("avatar") or ""), str(p.get("color") or ""),
                    int(bool(p.get("pin"))))
            if p["id"] in linked:
                con.execute("UPDATE profiles SET name=?, avatar=?, color=?, pin=? WHERE user_id=? AND cloud_pid=?",
                            (*vals, uid, p["id"]))
            else:
                con.execute("INSERT INTO profiles(user_id, name, avatar, color, pin, cloud_pid, created) "
                            "VALUES(?,?,?,?,?,?,?)", (uid, *vals, p["id"], time.time()))
        ids = {p["id"] for p in extra}
        for r in con.execute("SELECT id, cloud_pid FROM profiles WHERE user_id=? AND cloud_pid IS NOT NULL",
                             (uid,)).fetchall():
            if r["cloud_pid"] not in ids:
                drop_profile_state(con, r["id"])
                con.execute("DELETE FROM profiles WHERE id=?", (r["id"],))
        con.commit()
    finally:
        con.close()
    user_cache.clear()


def linked_profiles(uid):
    """I profili di qui che stanno nel servizio: [(id locale, id nel servizio)]."""
    con = db(raw=True)
    try:
        return [(r["id"], r["cloud_pid"]) for r in con.execute(
            "SELECT id, cloud_pid FROM profiles WHERE user_id=? AND cloud_pid IS NOT NULL", (uid,))]
    finally:
        con.close()


# ---- Impostazioni, visti e liste ---------------------------------------------------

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


def union(table, *watched):
    """Un titolo dice due cose, ognuna con la sua ora: quello che si e' guardato (le colonne watched: t) e «Da vedere»
    (fav: l'ora in cui e' entrato, negativa se ne e' uscito). Si uniscono una per una e vince l'ultima (uguale nel
    servizio, vedi stateUpsert)."""
    late, wish = f"excluded.t > {table}.t", f"ABS(excluded.fav) > ABS({table}.fav)"
    take = [f"{c}=CASE WHEN {late} THEN excluded.{c} ELSE {table}.{c} END" for c in (*watched, "t")]
    return (f"DO UPDATE SET {', '.join(take)}, fav=CASE WHEN {wish} THEN excluded.fav ELSE {table}.fav END "
            f"WHERE {late} OR {wish}")


def remember_cloud(con, uid, rows):
    """Quello che si e' mandato (o ricevuto) resta come copia del servizio."""
    out = []
    for r in rows:
        parsed = parse_state_key(r["k"])
        if parsed:
            out.append((uid, r["k"], *parsed, r.get("pos", 0), 1 if r.get("w") else 0,
                        r.get("fav", 0), r.get("lp", 0), r["t"]))
    con.executemany("INSERT INTO cloud_state(user_id, k, kind, a, b, c, pos, w, fav, lp, t) "
                    "VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(user_id, k) " + union("cloud_state", "pos", "w", "lp"), out)


def state_path(profile, guest=None):
    """guest: id nel servizio di un ospite (amico del proprietario). I suoi visti passano
    dalla credenziale del server e vanno nel suo account (/server/state)."""
    base = f"/server/state?user={int(guest)}" if guest else "/state"
    if profile:
        base += ("&" if "?" in base else "?") + f"profile={int(profile)}"
    return base


def push_state(uid, token, profile=None, guest=None):
    """Visti e lista cambiati su questo PC, per titolo TMDB (i titoli senza scheda aspettano di averla).
    uid: di chi sono in user_items (-id locale per un profilo), profile: id nel servizio."""
    con = db(raw=True)
    try:
        rows, done_items, done_shows = [], [], []
        for r in con.execute(
                "SELECT u.item_id, u.position, u.watched, u.last_played, u.fav, u.t, i.kind, i.tmdb_id, "
                "i.season, i.episode, i.piece, s.tmdb_id AS show_tmdb FROM user_items u JOIN items i ON i.id=u.item_id "
                "LEFT JOIN shows s ON s.id=i.show_id WHERE u.user_id=? AND u.dirty=1", (uid,)).fetchall():
            key = None
            if r["kind"] == "movie" and r["tmdb_id"]:
                key = f"m{r['tmdb_id']}"
            # (i pezzi di una puntata divisa no: nell'account avrebbero lo stesso nome)
            elif r["show_tmdb"] and r["season"] is not None and r["episode"] is not None and not r["piece"]:
                key = f"e{r['show_tmdb']}:{r['season']}:{r['episode']}"
            if key:
                done_items.append((uid, r["item_id"], r["t"], r["fav"]))
                rows.append({"k": key, "pos": r["position"] or 0, "w": 1 if r["watched"] else 0,
                             "fav": r["fav"] or 0 if r["kind"] == "movie" else 0,
                             "lp": r["last_played"] or 0, "t": r["t"] or 0})
        for r in con.execute("SELECT u.show_id, u.fav, s.tmdb_id FROM user_shows u JOIN shows s "
                             "ON s.id=u.show_id WHERE u.user_id=? AND u.dirty=1", (uid,)).fetchall():
            if r["tmdb_id"]:
                done_shows.append((uid, r["show_id"], r["fav"]))
                rows.append({"k": f"s{r['tmdb_id']}", "fav": r["fav"] or 0, "t": abs(r["fav"] or 0)})
        for part in chunks(rows):
            accounts.call("POST", state_path(profile, guest), {"rows": part}, token)
            remember_cloud(con, uid, part)
            con.commit()
        # (cambiato di nuovo mentre partiva: resta da mandare)
        con.executemany("UPDATE user_items SET dirty=0 WHERE user_id=? AND item_id=? AND t IS ? AND fav IS ?", done_items)
        con.executemany("UPDATE user_shows SET dirty=0 WHERE user_id=? AND show_id=? AND fav IS ?", done_shows)
        con.commit()
    finally:
        con.close()


def pull_state(uid, token, profile=None, guest=None, there=None):
    """I visti cambiati altrove. there: fin dove arriva il servizio (None: non si sa): se qui c'e'
    gia' tutto non si chiede niente."""
    # Il contatore: dell'account (users) o del profilo (profiles, uid = -id locale)
    table, rid = ("profiles", -uid) if uid < 0 else ("users", uid)
    con = db(raw=True)
    try:
        last = con.execute(f"SELECT state_rev FROM {table} WHERE id=?", (rid,)).fetchone()["state_rev"] or 0
        if there is not None and there <= last:
            return
        # Un po' di margine: due PC possono scrivere nello stesso istante
        since, top = max(0, last - 5000), last
        while True:
            path = state_path(profile, guest)
            res = accounts.call("GET", path + ("&" if "?" in path else "?") + f"since={since}", token=token)
            rows = res.get("rows") or []
            remember_cloud(con, uid, rows)
            con.commit()
            if not rows:
                break
            end = max(int(r["rev"]) for r in rows)
            top = max(top, end)
            if not res.get("more"):
                break
            # Le righe mandate insieme hanno lo stesso rev, e la pagina puo' finire fra di loro: si riparte
            # da quel rev compreso, se no le altre non arriverebbero mai
            since = max(since + 1, end - 1)
        con.execute(f"UPDATE {table} SET state_rev=? WHERE id=?", (top, rid))
        con.commit()
    finally:
        con.close()


def apply_cloud_state(uid):
    """I visti arrivati dagli altri PC valgono per i titoli che ci sono anche qui
    (stesso film o stesso episodio secondo TMDB)."""
    # Qui puo' esserci una versione piu' corta dello stesso film: un punto oltre la sua fine non vale
    pos = "CASE WHEN i.duration > 0 AND c.pos > i.duration * .93 THEN 0 ELSE c.pos END"
    con = db(raw=True)
    try:
        con.execute(
            "INSERT INTO user_items(user_id, item_id, position, watched, last_played, fav, t, dirty) "
            f"SELECT ?, i.id, {pos}, c.w, c.lp, c.fav, c.t, 0 FROM cloud_state c JOIN items i "
            "ON i.tmdb_id=c.a AND i.kind='movie' WHERE c.user_id=? AND c.kind='m' "
            "ON CONFLICT(user_id, item_id) " + union("user_items", "position", "watched", "last_played"), (uid, uid))
        con.execute(
            "INSERT INTO user_items(user_id, item_id, position, watched, last_played, fav, t, dirty) "
            f"SELECT ?, i.id, {pos}, c.w, c.lp, 0, c.t, 0 FROM cloud_state c JOIN shows s ON s.tmdb_id=c.a "
            "JOIN items i ON i.show_id=s.id AND i.season=c.b AND i.episode=c.c AND i.piece=0 "
            "WHERE c.user_id=? AND c.kind='e' "
            "ON CONFLICT(user_id, item_id) " + union("user_items", "position", "watched", "last_played"), (uid, uid))
        con.execute(
            "INSERT INTO user_shows(user_id, show_id, fav) "
            "SELECT ?, s.id, c.fav FROM cloud_state c JOIN shows s ON s.tmdb_id=c.a "
            "WHERE c.user_id=? AND c.kind='s' "
            "ON CONFLICT(user_id, show_id) DO UPDATE SET fav=excluded.fav WHERE ABS(excluded.fav) > ABS(user_shows.fav)",
            (uid, uid))
        con.commit()
    finally:
        con.close()


# ---- L'account --------------------------------------------------------------------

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


def set_disabled(uid):
    """Account disattivato o eliminato: esce da questo server. Riattivato, rientra come sempre
    (store_user, refresh_role)."""
    con = db(raw=True)
    try:
        con.execute("UPDATE users SET disabled=1 WHERE id=?", (uid,))
        con.execute("DELETE FROM user_sessions WHERE user_id=?", (uid,))
        con.commit()
    finally:
        con.close()
    user_cache.clear()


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


# ---- Il giro -----------------------------------------------------------------------
# Ogni 3 minuti, e subito dopo una modifica fatta qui. Quello che e' cambiato qui parte; di quello che
# e' cambiato altrove il servizio dice solo che c'e', rispondendo alla presenza (news), e si rilegge
# quello e basta: a riposo un giro e' una chiamata (il servizio ne regge 100.000 al giorno, per tutti).
#   account: un segno di ruolo, impostazioni, profili e avvisi del proprietario
#   state, profiles: fin dove arrivano (rev) i visti di ogni account e di ogni suo profilo
account_signs = {}               # account -> il segno dell'ultima lettura


def news_rev(news, kind, key):
    return None if news is None else news[kind].get(str(key), 0)


def sync_state(uid, token, there, profile=None, guest=None):
    push_state(uid, token, profile, guest)
    pull_state(uid, token, profile, guest, there)
    apply_cloud_state(uid)            # anche senza novita': un titolo appena arrivato qui puo' essere gia' visto


def sync_user(uid, token, via_cred=False, guests=()):
    """via_cred: il proprietario non ha dato la password su questo PC (e' entrato dalla
    PWA o dalla TV): si sincronizza con la credenziale del server impostazioni, visti,
    profili e avvisi (nuovi titoli, aggiornamenti); gli amici aspettano che entri con la password.
    Torna le novita' (vedi sopra), che valgono anche per gli ospiti."""
    # Prima di tutto la presenza (acceso, indirizzi): un errore piu' avanti non deve
    # far risultare spento il server
    news = publish_presence(uid, token, guests)
    sign = news and news["account"]
    changed = not sign or account_signs.get(uid) != sign
    if changed:
        refresh_role(uid, token)
    push_settings(uid, token)
    if changed:
        pull_settings(uid, token)
    sync_libraries(uid)               # raccolte dell'account qui, e quelle nuove di qui nell'account
    push_settings(uid, token)
    sync_state(uid, token, news_rev(news, "state", cloud_id_of(uid)))
    if changed:
        sync_profiles(uid, token, via_cred)
    for lid, cpid in linked_profiles(uid):     # visti, ripresa e lista di ogni profilo
        sync_state(-lid, token, news_rev(news, "profiles", cpid), cpid)
    sync_notices(uid, token, changed)     # avvisi per telefoni e tablet: partono quelli in coda, arrivano gli ultimi
    account_signs[uid] = sign
    con = db(raw=True)
    try:
        con.execute("UPDATE users SET last_sync=? WHERE id=?", (time.time(), uid))
        con.commit()
    finally:
        con.close()
    mark_cloud(True)
    return news


def sync_all():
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
    guests = []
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
            # Gli ospiti passati di qui nell'ultimo mese (entrati, o con un ingresso di prima ancora in uso):
            # visti e ripresa nel loro account (e li seguono su ogni server e dispositivo), quelli
            # dell'account valgono qui
            month = time.time() - 30 * 86400
            guests = [(r["id"], r["cloud_id"]) for r in con.execute(
                "SELECT id, cloud_id FROM users u WHERE COALESCE(guest, 0)=1 AND cloud_id IS NOT NULL "
                "AND COALESCE(disabled, 0)=0 AND (COALESCE(last_login, 0) > ? OR EXISTS("
                "SELECT 1 FROM user_sessions WHERE user_id=u.id AND last_seen > ?)) ORDER BY last_login DESC",
                (month, month))]
    finally:
        con.close()
    news = None
    for uid, token, via_cred in users:
        try:
            # Le modifiche fatte senza Internet partono ora e si uniscono a quelle
            # degli altri PC voce per voce (vince la piu' recente): niente da scegliere
            news = sync_user(uid, token, via_cred, [cid for _, cid in guests]) or news
        except accounts.CloudOffline:
            mark_cloud(False)
            return                # niente Internet: si riprova al prossimo giro
        except accounts.CloudError as ex:
            if ex.status == 401 and not via_cred:
                drop_cloud_token(uid)
            elif ex.status == 403 and "disattivato" in str(ex.detail):
                set_disabled(uid)
            elif ex.status != 403:
                print("Sincronizzazione account:", ex.detail, flush=True)
        except Exception as ex:
            print("Sincronizzazione account:", repr(ex), flush=True)
    for uid, cid in guests:
        if cid in ((news or {}).get("off") or ()):
            set_disabled(uid)         # disattivato o eliminato: non resta dentro neanche qui
            continue
        try:
            sync_state(uid, cred["secret"], news_rev(news, "state", cid), guest=cid)
        except accounts.CloudOffline:
            mark_cloud(False)
            return
        except Exception as ex:
            print("Visti dell'ospite non sincronizzati:", repr(ex), flush=True)


def sync_loop():
    while True:
        time.sleep(3)             # raccoglie le modifiche fatte una dopo l'altra
        sync_wake.clear()
        if auth_on() and (cloud_link["online"] or cloud_ping()):
            sync_all()
        # offline si riprova ogni minuto, per accorgersi presto che e' tornata la rete
        sync_wake.wait(60 if cloud_link["online"] is False else 180)
