"""Amministrazione → «Questo server»: i suoi numeri e gli account entrati qui. Gli account, i loro
accessi e le statistiche l'app li chiede direttamente al servizio account."""
import asyncio

from fastapi import HTTPException

import updater
from accounts import CURRENT
from base import app, config, config_lock, db
from utenti import auto_update, friends_shared, is_owner, manager_only, pc_name, server_owner
from accesso import remove_local_user


def local_overview():
    owner = server_owner()
    con = db(raw=True)
    try:
        users = [{"id": r["id"], "name": r["name"], "linked": r["cloud_id"] is not None,
                  "cloud_id": r["cloud_id"], "admin": r["cloud_id"] is not None and bool(r["admin"]),
                  "owner": r["id"] == owner, "last_login": r["last_login"] or 0, "disabled": bool(r["disabled"]),
                  "sessions": r["n"]}
                 for r in con.execute("SELECT u.*, (SELECT COUNT(*) FROM user_sessions s WHERE s.user_id=u.id) n "
                                      "FROM users u ORDER BY created, id")]
    finally:
        con.close()
    with config_lock:
        nlibs = len(config.get("libraries") or [])
    upd = updater.snapshot()
    return {"name": pc_name(), "release": upd.get("release") or "", "update": bool(upd.get("enabled") and upd.get("available")) and is_owner(CURRENT.get()),
            "auto_update": auto_update(), "share": owner is not None and friends_shared(owner), "libraries": nlibs,
            "users": users}


@app.get("/api/admin/overview")
async def admin_overview():
    manager_only()
    return {"server": await asyncio.to_thread(local_overview)}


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
