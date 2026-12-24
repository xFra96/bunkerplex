"""Chi sta chiedendo: account, sessioni, profili, e le impostazioni e i permessi di ognuno."""
import asyncio
import hashlib
import hmac
import json
import os
import secrets
import sqlite3
import threading
import time

from fastapi import HTTPException
from fastapi.responses import JSONResponse

import accounts
from accounts import CURRENT
from base import app, background, config, config_lock, DATA_PROBLEM, db, save_config, SERVER_NAME, token_hash


# ---- Account -----------------------------------------------------------------------
# Chi guarda entra con il suo ACCOUNT: visti, punti di ripresa, lista, raccolte e
# impostazioni sono suoi.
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

user_cache = {}                  # impronta del gettone -> (dati dell'account, quando letti)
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
        uid = con.execute("INSERT INTO users(name, created, last_login) VALUES(?,?,?)",
                          (DEFAULT_USER, time.time(), time.time())).lastrowid
        con.commit()
    finally:
        con.close()
    print("Creato l'utente", DEFAULT_USER, flush=True)
    adopt_legacy(uid)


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


def auth_on():
    """C'e' un servizio account?"""
    return bool(accounts.cloud_url()) and not DATA_PROBLEM


# ---- Sessioni: chi sta chiedendo ---------------------------------------------------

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


def session_id(token):
    """Il nome breve di un ingresso: sta nella chiave dei video e in user_cache."""
    return token_hash(token)[:24]


def session_user(token):
    """Il profilo di un gettone (None se non vale piu'). Un ingresso resta valido
    con o senza Internet: la rete serve solo a sincronizzare."""
    if not token or len(token) > 100:
        return None
    return session_by_id(session_id(token), token)


def session_seen(token):
    con = db(raw=True)
    try:
        con.execute("UPDATE user_sessions SET last_seen=? WHERE token=?", (time.time(), token))
        con.commit()
    finally:
        con.close()


def session_by_id(key, token=""):
    known = user_cache.get(key)
    if not known or time.time() - known[1] > 30:
        con = db(raw=True)
        try:
            r = con.execute("SELECT s.token, s.user_id, s.last_seen, s.profile, COALESCE(s.home, 0) AS home, "
                            "p.id AS pid, p.name AS pname, p.cloud_pid, u.p_name, "
                            "u.id, u.name, u.admin, u.must_change, u.cloud_id, COALESCE(u.guest, 0) AS guest "
                            "FROM user_sessions s JOIN users u ON u.id=s.user_id "
                            "LEFT JOIN profiles p ON p.id=s.profile AND p.user_id=u.id WHERE s.token>=? AND s.token<? "
                            "AND COALESCE(u.disabled, 0)=0 AND (u.id=COALESCE((" + owner_sql() + "), u.id) "
                            "OR COALESCE(u.guest, 0)=1)",
                            (key, key + "g")).fetchone()     # le impronte che cominciano con key ("g" viene dopo "f")
        finally:
            con.close()
        if r and time.time() - (r["last_seen"] or 0) > 3600:
            background(session_seen, r["token"])      # a parte: qui passano tutte le richieste, e una scrittura puo' aspettare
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
            con.execute("DELETE FROM user_sessions WHERE token=?", (r["token"],))
            con.commit()
        finally:
            con.close()
        user_cache.pop(key, None)
        return None
    linked = r["cloud_id"] is not None
    guest = bool(r["guest"])
    libs = guest_libs() if guest else visible_libs(r["id"])
    # sid: di chi sono visti, ripresa e lista (l'account, o -id del profilo scelto)
    return {"id": r["id"], "name": r["name"], "admin": linked and bool(r["admin"]) and not guest,
            "linked": linked, "guest": guest, "must_change": linked and bool(r["must_change"]),
            "libs": libs, "session": token,
            "sid": -r["pid"] if r["pid"] else r["id"],
            "profile": profile_public_id(linked, r["pid"], r["cloud_pid"]) if r["pid"] else (0 if r["profile"] is not None else None),
            "pname": r["pname"] or r["p_name"] or r["name"], "home": bool(r["home"])}


def open_session(con, uid, device):
    """Un ingresso nuovo per un dispositivo. Su un server con il proprietario entra
    lui e, come ospiti, gli altri account (users.guest, vedi is_guest)."""
    owner = owner_row(con)
    if owner and owner["id"] != uid:
        g = con.execute("SELECT guest FROM users WHERE id=?", (uid,)).fetchone()
        if not g or not g["guest"]:
            raise owner_only_error(owner)
    token, now = secrets.token_urlsafe(32), time.time()
    con.execute("INSERT INTO user_sessions(token, user_id, device, created, last_seen) VALUES(?,?,?,?,?)",
                (token_hash(token), uid, str(device or "")[:60], now, now))
    # Quelli che nessuno usa da tre mesi si tolgono: chi torna rientra con il suo account
    con.execute("DELETE FROM user_sessions WHERE COALESCE(last_seen, created, 0) < ?", (now - 90 * 86400,))
    return token


def with_session(data, token):
    resp = JSONResponse(data)
    resp.set_cookie(SESSION_COOKIE, token, max_age=365 * 86400, httponly=True, samesite="lax", path="/")
    return resp


# ---- Chiavi dei video --------------------------------------------------------------
# <video> e <img> non mandano intestazioni: la PWA mette negli indirizzi una chiave,
# /k/<chiave>/api/..., firmata con un segreto di questo PC. Vale solo per leggere (GET)
# ed e' legata all'ingresso di quel dispositivo: stesso account, stesso profilo, e «Esci»
# la spegne. Ci passano anche le letture della pagina: senza intestazioni in piu' il
# browser non chiede prima il permesso (OPTIONS), e da fuori casa e' mezzo tempo.
# Resta uguale per una settimana: con una chiave nuova a ogni apertura cambiavano gli
# indirizzi, e tutte le locandine gia' scaricate si riscaricavano.
MEDIA_TTL = 6 * 3600             # quanto vale almeno, da quando si chiede
MEDIA_STEP = 7 * 86400


def media_secret():
    with config_lock:
        if not config.get("media_secret"):
            config["media_secret"] = secrets.token_hex(32)
            save_config()
        return config["media_secret"]


def media_sign(msg):
    return hmac.new(media_secret().encode(), msg.encode(), hashlib.sha256).hexdigest()[:32]


def media_key(session):
    now = int(time.time())
    exp = ((now + MEDIA_TTL) // MEDIA_STEP + 1) * MEDIA_STEP
    msg = f"{session_id(session)}.{exp}"
    # ttl: la PWA conta la scadenza col suo orologio (quello della TV puo' essere sbagliato)
    # reads: vale anche per le letture della pagina (i server vecchi non lo dicono)
    return {"key": f"{msg}.{media_sign(msg)}", "ttl": exp - now, "reads": True}


@app.post("/api/access/media")
def access_media():
    u = CURRENT.get()
    if not u or not u.get("linked") or not u.get("session"):
        raise HTTPException(403, "Chiavi dei video solo per il proprietario e chi vede i server condivisi")
    return media_key(u["session"])


# ---- Impostazioni di ogni account --------------------------------------------------
KEY_SETTINGS = ("tmdb_key", "opensubtitles")
settings_cache = {}              # (account, chiave) -> valore
settings_lock = threading.Lock()
sync_wake = threading.Event()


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


def tmdb_key():
    """La chiave TMDB: quella dell'account che fa la richiesta; per le letture in
    sottofondo (o se l'account non ne ha) quella del PC o di un altro account."""
    u = CURRENT.get()
    own = user_setting(u["id"], "tmdb_key") if u else ""
    return (own or config.get("tmdb_key") or os.environ.get("TMDB_API_KEY", "")
            or any_user_setting("tmdb_key") or config.get("tmdb_shared") or "").strip()


def auto_update():
    return config.get("auto_update", True) is not False


# ---- Chi comanda, e cosa vede chi guarda soltanto ----------------------------------

def server_owner():
    """L'id del padrone di questo server, o None se non c'e' ancora nessun account."""
    con = db(raw=True)
    try:
        r = con.execute(owner_sql()).fetchone()
    finally:
        con.close()
    return r["id"] if r else None


def is_owner(u):
    """Il padrone di questo server: chiunque, finche' non ce n'e' uno; mai chi guarda soltanto.
    Aggiornamenti (avvisi compresi), backup e registro dei video sono solo suoi."""
    return bool(u) and not watch_only(u) and server_owner() in (None, u["id"])


# Due ruoli per tutta BunkerPlex (li tiene il servizio account):
# - base: guarda, gestisce le sue raccolte, la sua lista, i suoi amici;
# - amministratore: in piu' gestisce gli account (ruoli, attivazioni, password),
#   gli accessi di ogni PC/TV/telefono, i server pubblicati e la rete.
# Su un singolo server le impostazioni comuni (condivisione, nome del PC, amici
# che entrano) le cambia chi lo gestisce: il proprietario (vedi server_owner) o un
# amministratore. L'aggiornamento resta del solo proprietario (is_owner).
def is_manager(u):
    """Chi gestisce questo server: il proprietario o un amministratore, mai chi guarda soltanto."""
    return is_owner(u) or (bool(u) and not watch_only(u) and bool(u.get("admin")))


def manager_only():
    u = CURRENT.get()
    if not is_manager(u):
        raise HTTPException(403, "Solo un amministratore o il proprietario di questo server può cambiarlo")
    return u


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


def watch_only(user):
    """Chi guarda e basta: l'ospite di un server condiviso e chi entra da casa senza Internet."""
    return bool(user) and bool(user.get("guest") or user.get("home"))


def friends_shared(uid):
    """L'account condivide le raccolte di questo server con tutti gli altri utenti."""
    return user_setting(uid, "friends_share") is True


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


# ---- Profili -----------------------------------------------------------------------
MAX_PROFILES = 5                 # oltre al principale


def profile_public_id(linked, lid, cloud_pid):
    """L'id che vedono le app: quello del servizio; -id locale se non ancora sincronizzato."""
    if not linked:
        return lid
    return cloud_pid if cloud_pid else -lid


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


def profile_locked(con, u, pub):
    """Il profilo (id delle app) ha il PIN?"""
    r = local_profile(con, u["id"], u.get("linked"), pub)
    return bool(r["pin"] if r else con.execute("SELECT p_pin FROM users WHERE id=?", (u["id"],)).fetchone()["p_pin"])


def drop_profile_state(con, pid):
    for table in ("user_items", "user_shows", "cloud_state"):
        con.execute(f"DELETE FROM {table} WHERE user_id=?", (-pid,))
    con.execute("UPDATE user_sessions SET profile=NULL WHERE profile=?", (pid,))


# ---- Questo PC ---------------------------------------------------------------------

def pc_id():
    """Un nome breve e fisso per questa installazione (lo usano gli amici per riconoscerla)."""
    with config_lock:
        if not config.get("pc_id"):
            config["pc_id"] = secrets.token_hex(4)
            save_config()
        return config["pc_id"]


def pc_name():
    """Come si chiama questo PC per gli amici (si cambia da Impostazioni → Condivisione e accesso)."""
    if config.get("pc_name"):
        return config["pc_name"]
    return SERVER_NAME if SERVER_NAME != "BunkerPlex" else "PC " + pc_id()[:4].upper()


# Il server ha una credenziale sua nel servizio account, presa una volta con il
# gettone del proprietario (POST /servers/<sid>/claim). Con quella manda presenza e
# indirizzi a ogni giro di sincronizzazione (POST /server/heartbeat) e fa verificare
# i gettoni d'accesso (vedi access_claims).
CRED_KEY = "server_cred"


def server_cred():
    with config_lock:
        c = config.get(CRED_KEY)
    return dict(c) if isinstance(c, dict) and c.get("secret") else None


# ---- Il servizio account -----------------------------------------------------------
cloud_status = {"at": 0.0, "ready": None}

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


async def cloud(method, path, body=None, token=None):
    """Chiamata al servizio account, con gli errori tradotti per la pagina."""
    try:
        return await asyncio.to_thread(accounts.call, method, path, body, token)
    except accounts.CloudOffline as ex:
        raise HTTPException(503, str(ex))
    except accounts.CloudError as ex:
        raise HTTPException(ex.status if ex.status in (400, 401, 403, 404, 409, 429) else 502, ex.detail)


def cloud_id_of(uid):
    if uid is None:
        return None
    con = db(raw=True)
    try:
        r = con.execute("SELECT cloud_id FROM users WHERE id=?", (uid,)).fetchone()
    finally:
        con.close()
    return r["cloud_id"] if r else None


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


def linked_id():
    """Chi chiede, entrato con un account."""
    u = CURRENT.get()
    if u is None or not u["linked"]:
        raise HTTPException(400, "Serve entrare con un account")
    return u["id"]


# Il server parla al servizio con la sua credenziale, che ha da quando e' collegato. Il gettone dell'account
# c'e' solo se qui il proprietario ha scritto la password, e sparisce se la cambia altrove: serve per
# i telefoni con le notifiche, mai per le cose del server. L'account si cambia dall'app, che parla col servizio.
def user_token(uid):
    con = db(raw=True)
    try:
        r = con.execute("SELECT token FROM users WHERE id=?", (uid,)).fetchone()
    finally:
        con.close()
    return r["token"] if r and r["token"] else None


def password_token(uid):
    token = user_token(uid)
    if not token:
        raise HTTPException(401, "Rientra con la password del tuo account (serve Internet)")
    return token


def account_token(uid):
    """Con che cosa parlare al servizio per questo account: il suo gettone o, per il proprietario,
    la credenziale del server. Torna (gettone, e' la credenziale) o (None, False)."""
    token = user_token(uid)
    cred = None if token else server_cred()
    if cred and cloud_id_of(uid) == cred["owner"]:
        return cred["secret"], True
    return token, False


def profile_token():
    uid = linked_id()
    token, _ = account_token(uid)
    if not token:
        raise HTTPException(401, "Ridai la password del tuo account (Impostazioni → Account)")
    return uid, token
