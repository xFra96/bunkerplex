"""Entrare senza scrivere la password: dal telefono per la TV, e con Google."""
import asyncio
import hashlib
import hmac
import re
import secrets
import threading
import time

from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse

import accounts
from accounts import CURRENT
from base import app, db, qr_svg, read_json, SERVER_NAME
from utenti import auth_on, cloud, mark_cloud, open_session, with_session
from indirizzi import private_ip
from accesso import check_new_password, complete_login, login_fields, login_name, user_cloud_token, user_json


# ---- Il telefono fa entrare la TV --------------------------------------------------
# Sulla TV scrivere nome e password col telecomando e' scomodo: la TV mostra un
# codice (e il suo QR), il telefono di casa apre l'indirizzo e scrive li' nome e
# password. Quando l'accesso riesce la TV entra da sola (chiede ogni 2 secondi).
# Serve per gli account che su questo PC non sono ancora entrati: quelli che
# ci sono gia' si scelgono in «Chi guarda?».
PAIR_TTL = 600
PAIR_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
pairs = {}                       # codice -> {"at", "token", "user", "conflicts", "name"}
pairs_lock = threading.Lock()


def pair_get(code):
    code = re.sub(r"[^A-Z0-9]", "", str(code or "").upper())
    with pairs_lock:
        for k in [k for k, p in pairs.items() if time.time() - p["at"] > PAIR_TTL]:
            pairs.pop(k, None)
        p = pairs.get(code)
    if not p:
        raise HTTPException(404, "Codice scaduto o sbagliato: sulla TV ne compare uno nuovo")
    return code, p


@app.post("/api/auth/pair")
def auth_pair_start(request: Request):
    """La TV chiede un codice da mostrare."""
    if not auth_on():
        raise HTTPException(400, "Il servizio account non è configurato su questo PC")
    code = "".join(secrets.choice(PAIR_CHARS) for _ in range(6))
    with pairs_lock:
        if len(pairs) > 30:
            pairs.pop(min(pairs, key=lambda k: pairs[k]["at"]), None)
        pairs[code] = {"at": time.time(), "token": None}
    host = request.headers.get("host", "")
    port = host.rsplit(":", 1)[1] if ":" in host and not host.endswith("]") else "32500"
    ip = private_ip(host)
    # Il browser di una smart TV (Samsung, LG...) a casa di un amico apre il server dal
    # suo indirizzo pubblico: il QR porta li', non alla rete di casa del PC
    name = host.rsplit(":", 1)[0].strip("[]").lower()
    base = f"https://{name}" if name.endswith(".ts.net") else (f"http://{ip}:{port}" if ip else "")
    url = f"{base}/#/pair/{code}" if base else ""
    return {"code": code, "url": url, "base": base,
            "svg": qr_svg(url) if url else "", "ttl": PAIR_TTL}


@app.get("/api/auth/pair/{code}")
def auth_pair_poll(code: str):
    """La TV chiede se il telefono ha finito. Quando si', entra (una volta sola)."""
    code, p = pair_get(code)
    if not p["token"]:
        return {"done": False, "seen": bool(p.get("seen"))}   # seen: aperto sul telefono
    with pairs_lock:
        pairs.pop(code, None)
    return with_session({"done": True, "ok": True, "user": p["user"], "conflicts": p["conflicts"]}, p["token"])


@app.post("/api/auth/pair/{code}/seen")
def auth_pair_seen(code: str):
    """Il telefono ha aperto il QR o il codice: la TV lo dice («Continua sul telefono»)."""
    code, p = pair_get(code)
    with pairs_lock:
        p["seen"] = True
    return {"ok": True}


@app.post("/api/auth/pair/{code}")
async def auth_pair_finish(code: str, request: Request):
    """Dal telefono: nome e password (e, se la password e' provvisoria, quella nuova) per la TV."""
    code, p = pair_get(code)
    if p["token"]:
        return {"ok": True, "name": p["name"]}
    body = await read_json(request)
    me = CURRENT.get()
    if me is not None and body.get("session") and not body.get("password"):
        # Dal telefono o dal PC gia' entrati: basta il codice, la TV entra con lo stesso account
        con = db(raw=True)
        try:
            token = open_session(con, me["id"], "tv")
            con.commit()
            u = con.execute("SELECT * FROM users WHERE id=?", (me["id"],)).fetchone()
        finally:
            con.close()
        with pairs_lock:
            p.update(token=token, user=user_json(u), conflicts=[], name=u["name"])
        return {"ok": True, "name": u["name"]}
    name, password = login_fields(body)
    name = await login_name(name)
    new = str(body.get("new") or "")
    ver = await asyncio.to_thread(accounts.verifier, name, password)
    try:
        res = await asyncio.to_thread(accounts.call, "POST", "/login",
                                      {"username": name, "verifier": ver, "device": SERVER_NAME, "kind": "server"})
        if res.get("need_2fa"):
            code = str(body.get("code") or "")[:20]
            if not code:
                return JSONResponse({"detail": "Scrivi il codice dell'app di autenticazione", "need_2fa": "pair"},
                                    status_code=401)
            res = await asyncio.to_thread(accounts.call, "POST", "/login/2fa", {"ticket": res["ticket"], "code": code})
        if res["user"].get("must_change"):
            if not new:
                raise HTTPException(409, "La password è provvisoria: scegline una tua")
            check_new_password(new)
            if new == password:
                raise HTTPException(400, "La password nuova deve essere diversa da quella provvisoria")
            v_new = await asyncio.to_thread(accounts.verifier, name, new)
            await asyncio.to_thread(accounts.call, "POST", "/password",
                                    {"verifier": ver, "new_verifier": v_new}, res["token"])
            res["user"]["must_change"] = False     # il gettone appena avuto resta valido
            ver = v_new
    except accounts.CloudError as ex:
        raise HTTPException(ex.status if ex.status in (400, 401, 403, 429) else 502, ex.detail)
    except accounts.CloudOffline:
        # Senza Internet: come /api/auth/login, vale l'ultima password usata su questo PC
        # (la TV non scrive mai la password: senza questo, offline non entrerebbe)
        mark_cloud(False)
        con = db(raw=True)
        try:
            u = con.execute("SELECT * FROM users WHERE name=? AND cloud_id IS NOT NULL AND vcheck IS NOT NULL",
                            (name,)).fetchone()
            ok = u and hmac.compare_digest(hashlib.sha256((u["vsalt"] + ver).encode()).hexdigest(), u["vcheck"])
            if not ok:
                raise HTTPException(503, "Il PC non raggiunge il servizio account e su questo PC non risulta "
                                         "questo accesso: serve Internet")
            if u["disabled"]:
                raise HTTPException(403, "Questo account è disattivato: chiedi all'amministratore")
            token = open_session(con, u["id"], "tv")
            con.commit()
        finally:
            con.close()
        with pairs_lock:
            p.update(token=token, user=user_json(u), conflicts=[], name=u["name"])
        return {"ok": True, "name": u["name"]}
    u, token, conflicts = await complete_login(res, ver, "tv")
    with pairs_lock:
        p.update(token=token, user=user_json(u), conflicts=conflicts, name=u["name"])
    return {"ok": True, "name": u["name"]}


# ---- Entra con Google --------------------------------------------------------------
# «Entra con Google». Google parla solo con il servizio account (un indirizzo fisso
# registrato da Google): qui si chiede un codice, si mostra l'indirizzo (e il QR,
# per la TV) e intanto si domanda al servizio se Google ha risposto. Quando si',
# l'account entra come con la password. link: collega Google all'account di chi chiede.
gflows = {}                      # id -> {"at", "poll", "link", "uid", "kind"}
gflows_lock = threading.Lock()


@app.post("/api/auth/google")
async def auth_google_start(request: Request):
    if not auth_on():
        raise HTTPException(400, "Il servizio account non è configurato su questo PC")
    body = await read_json(request)
    kind = body.get("device") if body.get("device") in ("tv", "phone", "browser") else "browser"
    link, token = bool(body.get("link")), None
    u = CURRENT.get()
    if link:
        if u is None or not u["linked"]:
            raise HTTPException(400, "Prima entra con un account")
        token = user_cloud_token(u["id"])
    # hint: l'email gia' scritta (Google propone quell'account); back: la pagina da cui
    # si e' partiti, per tornarci dopo Google (stesso dispositivo)
    hint = str(body.get("hint") or "").strip()[:120]
    back = str(body.get("back") or "")[:300]
    res = await cloud("POST", "/google/start", {"link": link, "device": SERVER_NAME, "kind": kind,
                                                "hint": hint, "back": back}, token)
    fid = secrets.token_urlsafe(16)
    with gflows_lock:
        for k in [k for k, f in gflows.items() if time.time() - f["at"] > 900]:
            gflows.pop(k, None)
        if len(gflows) > 50:
            gflows.pop(min(gflows, key=lambda k: gflows[k]["at"]), None)
        gflows[fid] = {"at": time.time(), "poll": res["poll"], "link": link, "uid": u["id"] if link else None,
                       "kind": kind}
    code = res["code"]
    return {"id": fid, "url": res["url"], "short": res["short"], "code": code[:4] + "-" + code[4:],
            "svg": qr_svg(res["url"]), "ttl": res.get("ttl", 600)}


@app.get("/api/auth/google/{fid}")
async def auth_google_poll(fid: str):
    with gflows_lock:
        f = gflows.get(fid)
    if not f:
        raise HTTPException(404, "Codice scaduto: ricomincia da «Entra con Google»")
    try:
        res = await asyncio.to_thread(accounts.call, "POST", "/google/poll", {"poll": f["poll"]}, None, 10)
    except accounts.CloudOffline:
        return {"done": False, "offline": True}   # si riprova al giro dopo
    except accounts.CloudError as ex:
        with gflows_lock:
            gflows.pop(fid, None)
        raise HTTPException(ex.status if ex.status in (400, 403, 404, 409, 429) else 502, ex.detail)
    if not res.get("done"):
        # seen: il codice e' stato aperto sul telefono; note: l'ultimo tentativo non riuscito
        return {"done": False, "seen": bool(res.get("seen")), "note": res.get("note") or ""}
    with gflows_lock:
        gflows.pop(fid, None)
    if f["link"]:
        con = db(raw=True)
        try:
            con.execute("UPDATE users SET google=? WHERE id=?", (res["user"].get("google") or None, f["uid"]))
            con.commit()
        finally:
            con.close()
        return {"done": True, "linked": True, "google": res["user"].get("google") or ""}
    u, token, conflicts = await complete_login(res, None, f["kind"])
    return with_session({"done": True, "ok": True, "user": user_json(u), "conflicts": conflicts}, token)
