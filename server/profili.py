"""I profili dell'account («Chi guarda?», come Netflix)."""
import asyncio
import re
import time

from fastapi import HTTPException, Request

import accounts
from accounts import CURRENT
from base import app, db, JSON_BODY, read_json, token_hash
from utenti import (
    cloud_id_of, drop_profile_state, local_profile, MAX_PROFILES, profile_locked, profile_public_id, server_cred,
    session_id, sync_soon, user_cache)
from servizio import token_claims, token_signed
from sincronia import sync_profiles


# Un account ha fino a 6 profili: il principale (id 0, l'account stesso) e fino a 5
# aggiunti, con nome, avatar, colore, PIN facoltativo e «bambini» (solo le raccolte
# per bambini, niente impostazioni). Con l'account i profili stanno nel servizio
# account e sono gli stessi su ogni server, TV e telefono: visti, ripresa e lista di
# ogni profilo si sincronizzano come quelli dell'account (vedi sync_profiles).
# Qui ne resta una copia (tabella profiles, cloud_pid = id nel servizio) per i visti
# di questo PC (user_items con user_id = -id locale). Gli id che vedono le app sono
# quelli del servizio; senza account (utente «Casa») restano quelli di qui.
# Si sceglie il profilo solo DOPO essere entrati con l'account: non e' mai un modo
# per entrare senza password. Con il PIN serve il PIN (o il biglietto del servizio).
def profile_name(raw):
    name = re.sub(r"\s+", " ", str(raw or "")).strip()
    if not name:
        raise HTTPException(400, "Scrivi un nome")
    if len(name) > 24:
        raise HTTPException(400, "Nome troppo lungo (al massimo 24 caratteri)")
    return name


def profiles_of(con, me):
    """I profili dell'account: il principale (id 0, l'account) e quelli aggiunti."""
    linked = me["cloud_id"] is not None if "cloud_id" in me.keys() else False
    full = con.execute("SELECT * FROM users WHERE id=?", (me["id"],)).fetchone()
    main = {"id": 0, "name": (full["p_name"] if full else None) or me["name"], "main": True,
            "avatar": (full["p_avatar"] if full else None) or "", "color": (full["p_color"] if full else None) or "",
            "pin": bool(full and full["p_pin"])}
    return [main] + [
        {"id": profile_public_id(linked, r["id"], r["cloud_pid"]), "name": r["name"], "main": False,
         "avatar": r["avatar"] or "", "color": r["color"] or "", "pin": bool(r["pin"]),
         "synced": bool(r["cloud_pid"]) or not linked}
        for r in con.execute("SELECT * FROM profiles WHERE user_id=? ORDER BY created, id", (me["id"],))]


def profile_owner(manage=False):
    """L'account che chiede (gia' entrato con la password su questo dispositivo).
    manage: per aggiungere, cambiare, togliere (mai da ospite)."""
    u = CURRENT.get()
    if u is None or not u.get("session"):
        raise HTTPException(401, "Entra con il tuo account per continuare")
    if manage and u.get("guest"):
        raise HTTPException(403, "Da questo profilo i profili non si cambiano")
    return u


def profile_name_free(con, uid, name, but=0):
    me = con.execute("SELECT name, p_name FROM users WHERE id=?", (uid,)).fetchone()
    if (me and (me["p_name"] or me["name"]).lower() == name.lower()) or con.execute(
            "SELECT 1 FROM profiles WHERE user_id=? AND name=? AND id<>?", (uid, name, but)).fetchone():
        raise HTTPException(409, "C'è già un profilo con questo nome")


def profiles_reply(con, u, current):
    me = con.execute("SELECT id, name, cloud_id FROM users WHERE id=?", (u["id"],)).fetchone()
    return {"ok": True, "profiles": profiles_of(con, me), "current": current,
            "cloud": me["cloud_id"] is not None, "max": MAX_PROFILES + 1}


def account_token(uid):
    """Con che cosa parlare al servizio per questo account: il suo gettone, oppure (solo
    per il proprietario entrato dalla PWA o dalla TV) la credenziale del server.
    Torna (gettone, e' la credenziale) o (None, False)."""
    con = db(raw=True)
    try:
        r = con.execute("SELECT token, cloud_id FROM users WHERE id=?", (uid,)).fetchone()
    finally:
        con.close()
    if r and r["token"]:
        return r["token"], False
    cred = server_cred()
    if r and cred and r["cloud_id"] == cred["owner"]:
        return cred["secret"], True
    return None, False


def profiles_cloud_call(u, method, path, body=None):
    """Una modifica ai profili nel servizio, poi la copia di qui si allinea."""
    token, via_cred = account_token(u["id"])
    if not token:
        raise HTTPException(401, "Rientra con la password per cambiare i profili")
    try:
        res = accounts.call(method, path, body, token)
        sync_profiles(u["id"], token, via_cred)
    except accounts.CloudOffline:
        raise HTTPException(503, "Serve Internet per cambiare i profili")
    except accounts.CloudError as ex:
        raise HTTPException(ex.status if 400 <= ex.status < 500 else 502, ex.detail)
    return res


def profile_body(body, local=False):
    out = {}
    if "name" in body:
        out["name"] = profile_name(body.get("name"))
    for k in ("avatar", "color"):
        if k in body:
            out[k] = str(body.get(k) or "")[:40]
    if "pin" in body:
        if local:
            raise HTTPException(400, "Il PIN si mette con l'account")
        out["pin"] = str(body.get("pin") or "")
    return out


@app.get("/api/profiles")
def profiles_list():
    u = profile_owner()
    con = db(raw=True)
    try:
        return profiles_reply(con, u, u.get("profile"))
    finally:
        con.close()


@app.post("/api/profiles/refresh")
async def profiles_refresh():
    """I profili sono cambiati nel servizio (dalla PWA o dalla TV): si rileggono subito."""
    u = profile_owner()
    if u.get("linked"):
        token, via_cred = account_token(u["id"])
        if token:
            try:
                await asyncio.to_thread(sync_profiles, u["id"], token, via_cred)
            except (accounts.CloudOffline, accounts.CloudError):
                pass
    return profiles_list()


@app.post("/api/profiles")
async def profiles_add(request: Request):
    """Un profilo nuovo nell'account (visti, ripresa e lista partono da zero)."""
    u = profile_owner(manage=True)
    body = await read_json(request)
    if u.get("linked"):
        data = profile_body(dict(body, name=body.get("name")))
        await asyncio.to_thread(profiles_cloud_call, u, "POST", "/profiles", data)
        sync_soon()
        return profiles_list()
    data = profile_body(dict(body, name=body.get("name")), local=True)
    con = db(raw=True)
    try:
        if con.execute("SELECT COUNT(*) FROM profiles WHERE user_id=?", (u["id"],)).fetchone()[0] >= MAX_PROFILES:
            raise HTTPException(400, f"Al massimo {MAX_PROFILES + 1} profili per account")
        profile_name_free(con, u["id"], data["name"])
        con.execute("INSERT INTO profiles(user_id, name, avatar, color, created) VALUES(?,?,?,?,?)",
                    (u["id"], data["name"], data.get("avatar", ""), data.get("color", ""), time.time()))
        con.commit()
        return profiles_reply(con, u, u.get("profile"))
    finally:
        con.close()


async def profile_change(pid, body):
    u = profile_owner(manage=True)
    if u.get("linked"):
        if pid < 0:
            raise HTTPException(409, "Questo profilo si sta ancora copiando nell'account: riprova tra poco")
        await asyncio.to_thread(profiles_cloud_call, u, "PUT", f"/profiles/{pid}", profile_body(body))
        return profiles_list()
    data = profile_body(body, local=True)
    con = db(raw=True)
    try:
        if not pid:
            if "name" in data:
                profile_name_free(con, u["id"], data["name"])
            con.execute("UPDATE users SET p_name=COALESCE(?, p_name), p_avatar=COALESCE(?, p_avatar), "
                        "p_color=COALESCE(?, p_color) WHERE id=?",
                        (data.get("name"), data.get("avatar"), data.get("color"), u["id"]))
        else:
            r = local_profile(con, u["id"], False, pid)
            if "name" in data:
                profile_name_free(con, u["id"], data["name"], r["id"])
            con.execute("UPDATE profiles SET name=COALESCE(?, name), avatar=COALESCE(?, avatar), "
                        "color=COALESCE(?, color) WHERE id=?",
                        (data.get("name"), data.get("avatar"), data.get("color"), r["id"]))
        con.commit()
        user_cache.clear()
        return profiles_reply(con, u, u.get("profile"))
    finally:
        con.close()


@app.put("/api/profiles/{pid}")
async def profiles_update(pid: int, request: Request):
    """Nome, avatar, colore, bambini, PIN ("" lo toglie) di un profilo (0 = principale)."""
    return await profile_change(pid, await read_json(request))


@app.post("/api/profiles/{pid}/rename")
async def profiles_rename(pid: int, request: Request):
    return await profile_change(pid, {"name": (await read_json(request)).get("name")})


@app.delete("/api/profiles/{pid}")
async def profiles_delete(pid: int):
    """Toglie un profilo con i suoi visti, ripresa e lista (non tocca l'account)."""
    u = profile_owner(manage=True)
    if not pid:
        raise HTTPException(400, "Il profilo principale è l'account: non si toglie")
    if u.get("linked") and pid > 0:
        await asyncio.to_thread(profiles_cloud_call, u, "DELETE", f"/profiles/{pid}")
        return profiles_list()
    con = db(raw=True)
    try:
        r = local_profile(con, u["id"], u.get("linked"), pid)
        drop_profile_state(con, r["id"])
        con.execute("DELETE FROM profiles WHERE id=?", (r["id"],))
        con.commit()
        user_cache.clear()
        return profiles_reply(con, u, None if u.get("profile") == pid else u.get("profile"))
    finally:
        con.close()


def profile_ticket_ok(ticket, cloud_uid, pid):
    """Il biglietto del servizio per quel profilo (POST /profiles/<id>/open) e' valido?"""
    claims = token_claims(ticket)
    return (claims.get("typ") == "profile" and str(claims.get("sub")) == str(cloud_uid) and claims.get("pid") == pid
            and token_signed(ticket, claims))


def profile_unlock(u, pid, pin, ticket):
    """Un profilo con il PIN si apre con il biglietto del servizio o con il PIN giusto."""
    if ticket and profile_ticket_ok(ticket, cloud_id_of(u["id"]), pid):
        return
    if not pin:
        raise HTTPException(412, "Questo profilo ha un PIN")
    token, _ = account_token(u["id"])
    if not token:
        raise HTTPException(401, "Rientra con la password per aprire questo profilo")
    try:
        accounts.call("POST", f"/profiles/{pid}/open", {"pin": str(pin)}, token, 8)
    except accounts.CloudOffline:
        raise HTTPException(503, "Serve Internet per controllare il PIN")
    except accounts.CloudError as ex:
        raise HTTPException(ex.status if ex.status in (401, 404, 412, 429) else 502, ex.detail)


def learn_profile(u, pub):
    """Un profilo appena creato, che questo PC non conosce ancora: si chiede subito al servizio,
    altrimenti chi lo sceglie guarderebbe con i visti e la ripresa del principale."""
    con = db(raw=True)
    try:
        if pub <= 0 or con.execute("SELECT 1 FROM profiles WHERE user_id=? AND cloud_pid=?", (u["id"], pub)).fetchone():
            return
    finally:
        con.close()
    tok, via = account_token(u["id"])
    if tok:
        try:
            sync_profiles(u["id"], tok, via)
        except Exception as ex:
            print("Profili non sincronizzati:", repr(ex), flush=True)


def select_profile(con, u, session, pub):
    """Mette il profilo (id delle app) sull'ingresso di questo dispositivo."""
    r = local_profile(con, u["id"], u.get("linked"), pub)
    con.execute("UPDATE user_sessions SET profile=? WHERE token=? AND user_id=?",
                (r["id"] if r else 0, token_hash(session), u["id"]))
    con.commit()
    user_cache.pop(session_id(session), None)
    return r


@app.post("/api/profiles/select")
def profiles_select(body: dict = JSON_BODY):
    """Chi guarda su questo dispositivo (resta finche' non si cambia o si esce).
    {id, pin?, ticket?}: per un profilo con il PIN serve il PIN o il biglietto."""
    u = profile_owner()
    pid = int(body.get("id") or 0)
    if u.get("linked"):
        learn_profile(u, pid)
    con = db(raw=True)
    try:
        locked = profile_locked(con, u, pid)
    finally:
        con.close()
    if locked and u.get("linked") and pid >= 0:
        profile_unlock(u, pid, body.get("pin"), str(body.get("ticket") or ""))
    con = db(raw=True)
    try:
        select_profile(con, u, u["session"], pid)
        return profiles_reply(con, u, pid)
    finally:
        con.close()
