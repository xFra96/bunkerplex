"""Il server e il servizio account: gettoni, credenziale, presenza, collegamento, condivisione."""
import asyncio
import hashlib
import json
import os
import re
import shutil
import threading
import time
from pathlib import Path

from fastapi import HTTPException, Request

import accounts
import firme
import updater
from accounts import CURRENT
from base import app, config, config_lock, DATA, db, JSON_BODY, qr_svg, read_json, save_config, token_hash, VERSION
from utenti import (
    adopt_legacy, auth_on, cloud, cloud_id_of, CRED_KEY, drop_profile_state, friends_shared, is_owner, link_local,
    manager_only, open_session, owner_sql, pc_id, pc_name, profile_token, put_user_setting, server_cred,
    server_owner, sync_soon, user_cache, visible_libs, with_session)
from dischi import disk_of, offline_roots
from scansione import tmdb_shared_refresh
from streaming import GUEST_QUALITIES, guest_quality
from indirizzi import lan_url, secure, SECURE_PORT, secure_wake
from pubblico import public, tailnet, tailnet_wake


# ---- Gettoni d'accesso del servizio account ----------------------------------------
# Firmati ES256 dal servizio account (POST /servers/<sid>/access), validi poche ore,
# solo per questo server (sid). Si controllano qui con la chiave pubblica (GET /keys)
# se c'e' il pacchetto cryptography; nelle immagini Docker di prima lo fa il servizio
# account (POST /server/verify, con la credenziale del server).
access_keys = {"at": 0.0, "keys": {}}
access_seen = {}                 # impronta del gettone -> (dati, scadenza)


def access_key(kid):
    """La chiave pubblica del servizio account con quel kid (None se non c'e' o se
    manca cryptography). Una chiave nuova si va a prendere al massimo una volta al minuto."""
    if firme.ec is None or not kid:
        return None
    if kid not in access_keys["keys"] and time.time() - access_keys["at"] > 60:
        access_keys["at"] = time.time()
        try:
            res = accounts.call("GET", "/keys", timeout=6)
            keys = {}
            for k in res.get("keys") or []:
                if isinstance(k, dict) and k.get("kty") == "EC" and k.get("crv") == "P-256" and k.get("kid"):
                    keys[str(k["kid"])] = firme.public_key(k["x"], k["y"])
            access_keys["keys"] = keys
        except Exception as ex:
            print("Chiavi dei gettoni non lette dal servizio account:", repr(ex), flush=True)
    return access_keys["keys"].get(kid)


def token_claims(token):
    """Cosa dice un gettone del servizio account non scaduto ({} se non lo e'). La firma la guarda token_signed."""
    if not isinstance(token, str) or len(token) > 2000 or token.count(".") != 2:
        return {}
    try:
        head, claims = (json.loads(firme.b64url(x)) for x in token.split(".")[:2])
        if head["alg"] == "ES256" and claims["iss"] == "bunkerplex" and claims["exp"] > time.time():
            return claims
    except Exception:
        pass
    return {}


def token_signed(token, claims):
    """Il gettone l'ha firmato davvero il servizio account? Si guarda qui; senza cryptography si chiede a lui."""
    signed, _, sig = token.rpartition(".")
    pub = access_key(str(json.loads(firme.b64url(signed.split(".")[0])).get("kid") or ""))
    if pub is not None:
        return firme.es256_ok(pub, signed.encode(), sig)
    cred = server_cred()
    if not cred:
        return False
    try:
        res = accounts.call("POST", "/server/verify", {"token": token}, cred["secret"], timeout=8)
    except Exception:
        return False
    return bool(claims.get("jti")) and (res.get("claims") or {}).get("jti") == claims["jti"]


def access_claims(token):
    """I dati di un gettone d'accesso valido per questo server, o None."""
    key = token_hash(token)
    hit = access_seen.get(key)
    if hit and hit[1] > time.time():
        return hit[0]
    claims = token_claims(token)
    if (claims.get("sid") != pc_id() or claims.get("role") not in ("owner", "friend")
            or not str(claims.get("sub") or "").isdigit()):
        return None
    cred = server_cred()
    owner = cred["owner"] if cred else cloud_id_of(server_owner())
    if owner is None or claims.get("own") != owner or not token_signed(token, claims):
        return None
    if len(access_seen) > 500:
        access_seen.clear()
    access_seen[key] = (claims, claims["exp"])
    return claims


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


# ---- Credenziale del server e presenza ---------------------------------------------

def set_server_cred(cred):
    with config_lock:
        if cred:
            config[CRED_KEY] = cred
        else:
            config.pop(CRED_KEY, None)
        save_config()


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
        except Exception as ex:
            print("Server non tolto dal servizio account:", repr(ex), flush=True)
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
    return {"name": pc_name(), "machine": machine_id(), "lan": lan_url(), "friends": friends_shared(uid), "version": VERSION,
            # Il programma installato: cosi' dall'account si vede quando si e' aggiornato
            "release": updater.release(), "commit": updater.current_commit()[:12],
            "secure_port": SECURE_PORT if secure["on"] else 0,
            # Da fuori casa: l'indirizzo pubblico (Funnel), se acceso. Lo usa la PWA.
            "public": public["url"] if public["url"].startswith("https://") else "",
            "disks": disk_report()}


def heartbeat(body, cred):
    """La presenza. Il servizio risponde anche con cosa c'e' di nuovo nell'account (vedi sincronia.py)."""
    res = accounts.call("POST", "/server/heartbeat", body, cred["secret"])
    domain = str(res.get("domain") or "")
    if not re.fullmatch(r"[a-z0-9.-]{3,200}", domain):
        domain = ""
    new = domain != secure["domain"]
    secure.update(domain=domain, names=res.get("names") if isinstance(res.get("names"), dict) else {})
    if new and domain:
        secure_wake.set()           # dominio nuovo: si chiede il certificato
    return res.get("news")


def publish_presence(uid, token, guests=()):
    """Presenza con la credenziale del server. Torna le novita' dell'account (None: non si sa).
    token: gettone dell'account, o la credenziale stessa (s_...) quando il proprietario
    e' entrato solo dalla PWA o dalla TV. guests: gli ospiti di cui si vogliono le novita'."""
    if uid != server_owner():
        return None
    me = cloud_id_of(uid)
    cred = server_cred()
    user_token = token if token and not token.startswith("s_") else None
    try:
        if cred and cred["owner"] != me:
            drop_server_cred()                       # il PC ha cambiato proprietario
            cred = None
        if not cred:
            if not user_token:
                return None
            cred = claim_cred(user_token)
        body = dict(heartbeat_body(uid), guests=list(guests))
        try:
            news = heartbeat(body, cred)
        except accounts.CloudError as ex:
            if ex.status != 401 or not user_token:
                raise
            set_server_cred(None)                    # credenziale persa o ripresa: si riprende
            cred = claim_cred(user_token)
            news = heartbeat(body, cred)
        claim_state.update(need=False)
        return news
    except accounts.CloudError as ex:
        if ex.status == 410:                         # il proprietario l'ha ceduto: si riadotta
            release_local()
        elif ex.status == 428:                       # server nuovo: si collega con il codice
            claim_state.update(need=True)
        else:
            print("Presenza nel servizio account:", ex.detail, flush=True)
        return None


# ---- Collegamento all'account ------------------------------------------------------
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


def claim_info():
    cred = server_cred()
    return {"claimed": bool(cred), "owner": (cred or {}).get("owner_name", ""),
            "need": not cred and bool(claim_state["need"]),
            "code": "" if cred else claim_state["code"], "exp": claim_state["exp"], "name": pc_name(),
            "sid": pc_id(), "machine": bool(machine_id())}


def claim_user_token():
    """Il gettone dell'account di chi chiede (entrato con la password su questo PC)."""
    u = CURRENT.get()
    if u is None or u.get("guest") or not u.get("linked"):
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
    if not is_owner(CURRENT.get()):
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


# ---- Condivisione, nome e dispositivi ----------------------------------------------
# Condivisione: un interruttore per account e server (Francesco 15/12: tutti gli
# account sono amici di tutti). Acceso, il server lo dice nella presenza (friends) e
# gli altri utenti lo trovano in «Cosa guardi oggi?». La qualita' la sceglie chi condivide.
@app.get("/api/sharing")
def sharing_status():
    uid, _ = profile_token()
    return {"sharing": friends_shared(uid), "pc": pc_name(), "guest_quality": guest_quality()}


@app.post("/api/sharing")
def sharing_set(body: dict = JSON_BODY):
    uid, _ = profile_token()
    if "on" in body:
        put_user_setting(uid, "friends_share", bool(body["on"]))
    if str(body.get("guest_quality") or "") in GUEST_QUALITIES:
        manager_only()
        with config_lock:
            config["guest_quality"] = str(body["guest_quality"])
            save_config()
    sync_soon()                      # subito nella presenza
    return {"ok": True, "sharing": friends_shared(uid)}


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


# I dispositivi dell'account nella rete di BunkerPlex (al massimo 4: lo decide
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
