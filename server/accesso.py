"""Entrare: password, codice, senza Internet, da un altro server; e il proprio account."""
import asyncio
import hashlib
import hmac
import ipaddress
import json
import re
import secrets
import socket
import threading
import time

from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse

import accounts
from accounts import CURRENT
from base import (
    app, config, config_lock, DATA, db, in_thread, JSON_BODY, read_json, save_config, SERVER_NAME, token_hash)
from utenti import (
    account_token, adopt_legacy, auth_on, cloud, cloud_link, cloud_ping, cloud_status, drop_profile_state,
    friends_shared, is_manager, link_local, manager_only, mark_cloud, media_key, open_session, owner_only_error,
    owner_row, password_token, pc_name, profile_locked, put_user_setting, server_cred, server_owner, SESSION_COOKIE, session_id,
    sync_soon, user_cache, user_setting, with_session)
from pubblico import from_internet
from servizio import access_claims, claim_info, drop_server_cred, ensure_cred_owner
from sincronia import pull_settings, sync_libraries
from profili import learn_profile, profile_ticket_ok, profiles_of, select_profile


# ---- Entrare -----------------------------------------------------------------------
SETUP_FILE = DATA / "cloud-setup.json"       # chiave per creare il primo amministratore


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


def store_user(con, cloud_user, token, ver, guest=False):
    """Copia locale dell'account appena entrato (con l'impronta per entrare anche offline).
    Se l'account su questo PC non c'e' ancora e c'e' l'utente di questo PC (senza
    account), l'account prende quello con tutto quello che ha. Torna l'id.
    guest: un altro account (vedi is_guest). Gettone NULL: le sue raccolte e impostazioni restano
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


def is_guest(account):
    """Un account che non e' del proprietario entra come ospite: guarda soltanto (vedi watch_only)."""
    con = db(raw=True)
    try:
        owner = owner_row(con)
    finally:
        con.close()
    return bool(owner) and owner["cloud_id"] != account["id"]


async def finish_login(res, ver, device):
    if res.get("need_2fa"):
        return need_code(res, ver, device)
    u, token, conflicts = await complete_login(res, ver, device)
    out = {"ok": True, "user": user_json(u), "conflicts": conflicts}
    if res.get("trust"):
        out["trust"] = res["trust"]          # il browser lo ricorda per i prossimi accessi
    return with_session(out, token)


async def complete_login(res, ver, device):
    """Account entrato: copia locale, ingresso, impostazioni da confrontare."""
    guest = is_guest(res["user"])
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
        except Exception as ex:
            print("Impostazioni e raccolte non sincronizzate all'accesso:", repr(ex), flush=True)
        conflicts = await first_login_conflicts(uid, res["token"])
    mark_cloud(True)
    sync_soon()
    return u, token, conflicts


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


@app.get("/api/auth/state")
def auth_state(request: Request):
    """Chi sta guardando, gli account entrati su questo PC (profiles, per «Chi guarda?»)
    e com'e' messo il collegamento con il servizio account."""
    u = CURRENT.get()
    if u is None and from_internet(request.scope):
        # A uno sconosciuto da Internet non si dice di chi e' il PC, ne' chi ci guarda
        return {"on": True, "cloud": True, "user": None, "profiles": [], "central": accounts.cloud_url()}
    cloud_on = auth_on()
    if cloud_on and cloud_link["online"] is None:
        cloud_ping()
    elif cloud_on and time.time() - cloud_link["at"] > 60:
        cloud_link["at"] = time.time()       # chi apre la pagina non aspetta la risposta
        threading.Thread(target=cloud_ping, daemon=True).start()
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
            user = dict(user_json(me), tv_quick=bool(me["tv_quick"]),
                        # online: il server parla al servizio per lui; password: anche come lui
                        online=linked and bool(account_token(me["id"])[0]), password=linked and bool(me["token"]),
                        manager=is_manager(u),
                        google=me["google"] or "", email=me["email"] or "",
                        last_sync=me["last_sync"] or 0,
                        # «Chi guarda?» dopo il login: i profili dell'account e quello scelto qui
                        watchers=profiles_of(con, me), watcher=u.get("profile"),
                        home=bool(u.get("home")))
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
                    ensure_cred_owner()
                    u = con.execute("SELECT * FROM users WHERE cloud_id=?", (c["own"],)).fetchone()
            if not u:
                raise HTTPException(404, "Su questo server il tuo account non c'è: entra una volta dal server")
            token = open_session(con, u["id"], str(body.get("device") or "PWA"))
            con.execute("UPDATE users SET last_login=? WHERE id=?", (time.time(), u["id"]))
            con.commit()
            out = {"ok": True, "session": token, "user": user_json(u), "media": media_key(token)}
            # Il profilo gia' scelto sulla PWA o sulla TV: con il biglietto del servizio, o
            # senza se non ha il PIN (altrimenti lo sceglie la pagina, con /api/profiles/select)
            pid, ticket = body.get("profile"), str(body.get("profile_ticket") or "")
            if owner_tok and isinstance(pid, int) and pid >= 0:
                me, signed = {"id": u["id"], "linked": True}, profile_ticket_ok(ticket, c["own"], pid)
                learn_profile(me, pid)
                try:
                    if signed or not profile_locked(con, me, pid):
                        select_profile(con, me, token, pid)
                        out["profile"] = pid
                except HTTPException:
                    pass
            return out
        finally:
            con.close()
    return await in_thread(work)


@app.post("/api/auth/profile")
def auth_profile(body: dict = JSON_BODY):
    """«Chi guarda?»: senza password solo quando non c'e' il servizio account (l'utente
    di questo PC). Con gli account ogni dispositivo entra con nome e password."""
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
        user_cache.pop(session_id(token), None)
    resp = JSONResponse({"ok": True})
    resp.delete_cookie(SESSION_COOKIE, path="/")
    return resp


# ---- Codice in due passi -----------------------------------------------------------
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


# ---- Password ----------------------------------------------------------------------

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
        except Exception as ex:
            print("Impostazioni e raccolte non sincronizzate all'accesso:", repr(ex), flush=True)
        conflicts = await first_login_conflicts(u["id"], row["token"])
    sync_soon()
    return {"ok": True, "conflicts": conflicts}


# ---- Senza Internet: chi e' in casa entra senza password ---------------------------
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
    if from_internet(request.scope):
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


# ---- Impostazioni diverse qui e nell'account ---------------------------------------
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
def auth_resolve(body: dict = JSON_BODY):
    """Risposta alla domanda del primo accesso: tenere le impostazioni di questo PC
    (e scriverle nell'account) oppure quelle dell'account."""
    u = CURRENT.get()
    if u is None:
        raise HTTPException(401, "Accedi con il tuo account per continuare")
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


# ---- Il proprio account ------------------------------------------------------------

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
    token = password_token(u["id"])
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
    await cloud("DELETE", "/google", None, password_token(u["id"]))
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
    res = await cloud("PUT", "/email", {"email": str(body.get("email") or "").strip()}, password_token(u["id"]))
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
prefs_lock = threading.Lock()                # due scelte di seguito: la seconda parte da quello che ha salvato la prima


def merge_langs(old, new):
    """Le lingue ricordate, da piu' dispositivi: per ogni serie o saga vale la scelta piu' recente
    ('t'). Le piu' vecchie si dimenticano, come nell'app (150)."""
    def when(x):
        return x["t"] if isinstance(x, dict) and isinstance(x.get("t"), (int, float)) else 0
    both = dict(old)
    both.update({g: x for g, x in new.items() if when(x) >= when(both.get(g))})
    return dict(sorted(both.items(), key=lambda e: -when(e[1]))[:150])


@app.get("/api/me/prefs")
def me_prefs():
    u = CURRENT.get()
    if u is None:
        return {}
    return {k: user_setting(u["id"], k) or {} for k in PREF_KEYS}


@app.post("/api/me/prefs")
def me_prefs_save(body: dict = JSON_BODY):
    u = CURRENT.get()
    if u is None:
        return {"ok": False}
    with prefs_lock:
        for k in PREF_KEYS:
            if isinstance(body.get(k), dict) and len(json.dumps(body[k])) < (40000 if k == "langs" else 8000):
                put_user_setting(u["id"], k, merge_langs(user_setting(u["id"], k) or {}, body[k]) if k == "langs" else body[k])
    return {"ok": True}


# ---- Togliere un account da questo PC ----------------------------------------------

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


@app.get("/api/server/users")
def server_users():
    """Chi e' entrato in questo server, per chi lo gestisce."""
    manager_only()
    owner = server_owner()
    con = db(raw=True)
    try:
        rows = con.execute("SELECT id, name, disabled, MAX(COALESCE(last_login, 0), COALESCE((SELECT MAX(last_seen) FROM user_sessions s "
                           "WHERE s.user_id=u.id), 0)) last FROM users u ORDER BY id=? DESC, last DESC", (owner,)).fetchall()
    finally:
        con.close()
    return [{**dict(r), "disabled": bool(r["disabled"]), "owner": r["id"] == owner} for r in rows]


@app.delete("/api/server/users/{uid}")
async def server_user_drop(uid: int):
    """Toglie un ospite da questo server (l'account resta: puo' rientrare)."""
    manager_only()
    if uid == server_owner():
        raise HTTPException(400, "Il proprietario di questo server non si può togliere")
    await remove_local_user(uid)
    return {"ok": True}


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
    await asyncio.to_thread(forget_account_server, uid)
    if token:
        try:
            await asyncio.to_thread(accounts.call, "POST", "/logout", {}, token, 6)
        except Exception:
            pass


def forget_account_server(uid):
    """L'account non c'e' piu' su questo PC: se era il proprietario, il server esce dall'account."""
    cred = server_cred()
    if not cred:
        return
    con = db(raw=True)
    try:
        others = con.execute("SELECT 1 FROM users WHERE cloud_id=? AND id<>?", (cred["owner"], uid)).fetchone()
    finally:
        con.close()
    if not others:
        drop_server_cred()
