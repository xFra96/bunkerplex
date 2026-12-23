"""La plancia: account, sessioni, server e numeri, per chi amministra."""
import asyncio
import re
import secrets
import urllib.parse

from fastapi import HTTPException, Request

import accounts
import updater
from accounts import CURRENT
from base import app, config, config_lock, db, read_json, token_hash
from utenti import auto_update, cloud, friends_shared, is_owner, manager_only, pc_name, server_owner, user_cache
from sincronia import set_disabled
from accesso import check_new_password, login_fields, remove_local_user


# ---- Account (solo amministratori) -------------------------------------------------

def admin_token():
    u = CURRENT.get()
    if u is None or not u["admin"]:
        raise HTTPException(403, "Solo l'amministratore può gestire gli account")
    con = db(raw=True)
    try:
        r = con.execute("SELECT token FROM users WHERE id=?", (u["id"],)).fetchone()
    finally:
        con.close()
    if not r or not r["token"]:
        raise HTTPException(401, "Rientra con il tuo account (serve Internet) per gestire gli account")
    return r["token"]


@app.get("/api/accounts")
async def accounts_list():
    return (await cloud("GET", "/admin/users", token=admin_token()))["users"]


@app.post("/api/accounts")
async def accounts_create(request: Request):
    """Invito: gli account li crea solo l'amministratore, con l'email. L'account nasce con un
    nome provvisorio; la password provvisoria parte per email e al primo accesso la persona
    sceglie il suo nome e la sua password."""
    token = admin_token()
    body = await read_json(request)
    email = str(body.get("email") or "").strip().lower()
    if not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", email):
        raise HTTPException(400, "Scrivi l'email della persona da invitare")
    password = str(body.get("password") or "") or "-".join(secrets.token_hex(2) for _ in range(3))
    check_new_password(password)
    name = "invito-" + secrets.token_hex(3)
    ver = await asyncio.to_thread(accounts.verifier, name, password)
    res = await cloud("POST", "/admin/users", {"username": name, "verifier": ver, "email": email,
                                               "password": password, "admin": bool(body.get("admin"))}, token)
    return {"ok": True, "username": name, "email": email, "mailed": bool(res.get("mailed")),
            # Se l'email non e' partita la password la comunica l'amministratore
            "password": None if res.get("mailed") else password}


@app.put("/api/accounts/{cloud_id}/email")
async def accounts_email(cloud_id: int, request: Request):
    """L'email con cui l'account entra al posto del nome utente (vuota: la toglie)."""
    token = admin_token()
    body = await read_json(request)
    return await cloud("PUT", f"/admin/users/{cloud_id}/email", {"email": body.get("email") or ""}, token)


@app.put("/api/accounts/{cloud_id}/google")
async def accounts_google(cloud_id: int, request: Request):
    """L'email Google con cui l'account potra' entrare (vuota: la toglie)."""
    token = admin_token()
    body = await read_json(request)
    return await cloud("PUT", f"/admin/users/{cloud_id}/google", {"google": body.get("google") or ""}, token)


@app.post("/api/accounts/{cloud_id}/password")
async def accounts_reset(cloud_id: int, request: Request):
    token = admin_token()
    body = await read_json(request)
    name, password = login_fields(body)
    check_new_password(password)
    ver = await asyncio.to_thread(accounts.verifier, name, password)
    res = await cloud("POST", f"/admin/users/{cloud_id}/password", {"verifier": ver, "password": password}, token)
    return {"ok": True, "mailed": bool(res.get("mailed"))}


@app.post("/api/accounts/{cloud_id}/link")
async def accounts_link(cloud_id: int):
    """Il link di attivazione di un account invitato, da mandare a mano (vale 14 giorni)."""
    return await cloud("POST", f"/admin/users/{cloud_id}/link", {}, admin_token())


@app.delete("/api/accounts/{cloud_id}")
async def accounts_delete(cloud_id: int, confirm: str = ""):
    """Eliminazione completa: per conferma serve il nome dell'account (un invito no)."""
    q = "?confirm=" + urllib.parse.quote(confirm[:80]) if confirm else ""
    return await cloud("DELETE", f"/admin/users/{cloud_id}{q}", token=admin_token())


@app.get("/api/accounts/{cloud_id}/detail")
async def accounts_detail(cloud_id: int):
    """La scheda completa di un account per la Plancia (registro, accessi, visioni...)."""
    return await cloud("GET", f"/admin/users/{cloud_id}/detail", token=admin_token())


@app.post("/api/accounts/{cloud_id}/logout-all")
async def accounts_logout_all(cloud_id: int):
    return await cloud("POST", f"/admin/users/{cloud_id}/logout-all", {}, admin_token())


@app.delete("/api/accounts/{cloud_id}/totp")
async def accounts_totp_off(cloud_id: int):
    return await cloud("DELETE", f"/admin/users/{cloud_id}/totp", token=admin_token())


@app.put("/api/accounts/{cloud_id}/role")
async def accounts_role(cloud_id: int, request: Request):
    token = admin_token()
    role = "admin" if (await read_json(request)).get("role") == "admin" else "base"
    res = await cloud("PUT", f"/admin/users/{cloud_id}/role", {"role": role}, token)
    con = db(raw=True)
    try:
        con.execute("UPDATE users SET admin=? WHERE cloud_id=?", (int(role == "admin"), cloud_id))
        con.commit()
    finally:
        con.close()
    user_cache.clear()
    return res


@app.put("/api/accounts/{cloud_id}/active")
async def accounts_active(cloud_id: int, request: Request):
    token = admin_token()
    on = bool((await read_json(request)).get("active"))
    res = await cloud("PUT", f"/admin/users/{cloud_id}/active", {"active": on}, token)
    await asyncio.to_thread(set_disabled, cloud_id, None, not on)
    return res


# ---- Plancia -----------------------------------------------------------------------

@app.get("/api/admin/stats")
async def admin_stats(days: int = 30):
    """Plancia → Statistiche: i numeri di ogni account e di tutta BunkerPlex."""
    return await cloud("GET", f"/admin/stats?days={int(days)}", token=admin_token())


@app.get("/api/admin/stats/{cloud_id}")
async def admin_stats_user(cloud_id: int, days: int = 30):
    """Le statistiche di un account, per l'amministratore."""
    return await cloud("GET", f"/stats?days={int(days)}&user={int(cloud_id)}", token=admin_token())


@app.get("/api/admin/sessions")
async def admin_sessions(user: int = 0):
    return await cloud("GET", "/admin/sessions" + (f"?user={user}" if user else ""), token=admin_token())


@app.delete("/api/admin/sessions/{sid}")
async def admin_session_drop(sid: int):
    return await cloud("DELETE", f"/admin/sessions/{sid}", token=admin_token())


@app.delete("/api/admin/servers/{uid}/{sid}")
async def admin_server_drop(uid: int, sid: str):
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", sid):
        raise HTTPException(400, "Richiesta non valida")
    return await cloud("DELETE", f"/admin/servers/{uid}/{sid}", token=admin_token())


def local_overview():
    """Questo server: account entrati qui e accessi aperti (browser, TV, telefoni)."""
    owner = server_owner()
    con = db(raw=True)
    try:
        users = [{"id": r["id"], "name": r["name"], "linked": r["cloud_id"] is not None,
                  "cloud_id": r["cloud_id"], "admin": r["cloud_id"] is not None and bool(r["admin"]),
                  "owner": r["id"] == owner, "online": bool(r["token"]), "last_login": r["last_login"] or 0,
                  "disabled": bool(r["disabled"]),
                  "sessions": r["n"]}
                 for r in con.execute("SELECT u.*, (SELECT COUNT(*) FROM user_sessions s WHERE s.user_id=u.id) n "
                                      "FROM users u ORDER BY created, id")]
        sessions = [{"id": r["rowid"], "user_id": r["user_id"], "name": r["name"] or "", "device": r["device"] or "",
                     "created": r["created"] or 0, "last_seen": r["last_seen"] or 0}
                    for r in con.execute("SELECT s.rowid, s.user_id, s.device, s.created, s.last_seen, u.name "
                                         "FROM user_sessions s LEFT JOIN users u ON u.id=s.user_id "
                                         "ORDER BY s.last_seen DESC LIMIT 300")]
    finally:
        con.close()
    with config_lock:
        nlibs = len(config.get("libraries") or [])
    upd = updater.snapshot()
    return {"name": pc_name(), "release": upd.get("release") or "", "update": bool(upd.get("enabled") and upd.get("available")) and is_owner(CURRENT.get()),
            "auto_update": auto_update(), "share": owner is not None and friends_shared(owner), "libraries": nlibs,
            "users": users, "sessions": sessions}


@app.get("/api/admin/overview")
async def admin_overview():
    u = CURRENT.get()
    if u is None or not u.get("admin"):
        raise HTTPException(403, "Amministrazione è solo per gli amministratori")
    out = {"server": await asyncio.to_thread(local_overview), "cloud": None, "cloud_error": ""}
    try:
        out["cloud"] = await cloud("GET", "/admin/overview", token=admin_token())
    except HTTPException as ex:
        out["cloud_error"] = ("Il servizio account va aggiornato per Amministrazione completa"
                              if ex.status_code == 404 else str(ex.detail))
    return out


@app.delete("/api/admin/local-sessions/{sid}")
def admin_local_session_drop(sid: int):
    """Chiude un accesso a questo server (un browser, una TV, un telefono)."""
    manager_only()
    u = CURRENT.get()
    con = db(raw=True)
    try:
        r = con.execute("SELECT token FROM user_sessions WHERE rowid=?", (sid,)).fetchone()
        if not r:
            raise HTTPException(404, "Accesso non trovato")
        if u and u.get("session") and r["token"] == token_hash(u["session"]):
            raise HTTPException(400, "È l'accesso che stai usando adesso")
        con.execute("DELETE FROM user_sessions WHERE rowid=?", (sid,))
        con.commit()
    finally:
        con.close()
    user_cache.clear()
    return {"ok": True}


@app.delete("/api/admin/local-users/{uid}")
async def admin_local_user_drop(uid: int):
    """Toglie un account da questo server (l'account resta: puo' rientrare)."""
    me = manager_only()
    if uid == me["id"]:
        raise HTTPException(400, "Per togliere il tuo account usa Impostazioni → Account")
    if uid == server_owner():
        raise HTTPException(400, "Il proprietario di questo server non si può togliere")
    await remove_local_user(uid)
    return {"ok": True}
