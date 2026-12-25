"""La cura del server: stato, aggiornamenti, backup."""
import asyncio
import base64
import os
import re
import threading
import time

from fastapi import HTTPException, Request

import accounts
import backup
import updater
from accounts import CURRENT
from base import (
    API_LEVEL, APK_PATH, app, config, config_lock, DATA, DAY, db, read_json, save_config, SERVER_NAME, VERSION)
from utenti import auto_update, is_manager, is_owner, pc_id, pc_name, server_cred, server_owner, tmdb_key, watch_only
from dischi import broken, display_path, get_libraries
from schede import catalog_status
from notifiche import notice_link, notices_cloud, queue_notice, recent_notices
from scansione import state
from doppioni import duplicates_count
from sottotitoli_rete import os_conf, os_own_conf, subdl_key, subs_available
from installare import apk_version
from pubblico import tailnet
from accesso import home_client


# ---- Stato del server --------------------------------------------------------------

def tmdb_shared_only():
    """Locandine e schede con la chiave comune del servizio (nessuna chiave propria)."""
    key = tmdb_key()
    return bool(key) and key == (config.get("tmdb_shared") or "")


@app.get("/api/info")
def info():
    apk_code, apk_name = apk_version()
    if CURRENT.get() is None:
        # Prima dell'accesso: quanto basta all'app per riconoscere il server (setup.html)
        return {"app": "bunkerplex", "name": SERVER_NAME, "version": VERSION, "api": API_LEVEL, "login": True,
                "release": updater.release(), "commit": updater.current_commit()[:7],
                "apk": APK_PATH.is_file(), "apk_version": apk_code, "apk_version_name": apk_name,
                "cloud": accounts.cloud_url(), "sid": pc_id()}
    me = CURRENT.get()
    con = db()
    owner_view, manager, guest = is_owner(me), is_manager(me), watch_only(me)
    try:
        key = tmdb_key()
        # (con MAX l'id e' quello della riga trovata: l'ultimo titolo guardato. Le somme, e non quanti sono, si accorgono
        # anche di un titolo messo e uno tolto tra una richiesta e l'altra)
        n = con.execute(
            "SELECT SUM(kind='movie') AS movies, SUM(kind='episode') AS episodes, "
            "SUM(kind='movie' AND tmdb_id IS NULL) AS unmatched, SUM(meta_done), SUM(watched*id), SUM(position>20), "
            "CAST(SUM(position) / 300 AS INT), CAST(SUM(ABS(fav)) AS INT), id, MAX(last_played) FROM items").fetchone()
        shows = con.execute("SELECT COUNT(*) AS n, SUM(meta_done), CAST(SUM(ABS(fav)) AS INT) FROM shows").fetchone()
        return {
            "app": "bunkerplex", "name": SERVER_NAME, "version": VERSION, "api": API_LEVEL,
            # Numero di versione del programma (es. 2026.11.23.2) e commit installato
            "release": updater.release(), "commit": updater.current_commit()[:7],
            "cloud": accounts.cloud_url(), "sid": pc_id(),
            # Niente indirizzo pubblico: l'account non ha piu' posti nella rete di BunkerPlex
            "devices_full": not guest and tailnet["limit"] is not None,
            "movies": n["movies"] or 0, "shows": shows["n"], "episodes": n["episodes"] or 0, "unmatched": n["unmatched"] or 0,
            # Un segno di quello che si vede nelle pagine: cambia con un titolo o una scheda nuovi, o se si guarda
            # qualcosa da un altro dispositivo (ogni 5 minuti di film). La pagina aperta allora si rilegge
            "shelf": "-".join(str(x or 0) for x in (*tuple(n)[:-1], *shows)),
            # Chi guarda soltanto non sa niente del PC: cartelle, chiavi e nomi di chi lo gestisce
            "scanning": state["scanning"], "message": "" if guest else state["message"],
            "last_scan": state["last_scan"],
            "tmdb": bool(key), "tmdb_hint": ("…" + key[-4:]) if key and not guest and not tmdb_shared_only() else "",
            "tmdb_shared": tmdb_shared_only(),
            "subs_online": subs_available(), "subs_own": bool(os_own_conf()["key"]),
            "subs_shared": bool(subdl_key() or config.get("os_shared")),
            "subs_user": "" if guest else os_conf()["user"],
            "libraries": len(get_libraries()), "apk": APK_PATH.is_file(),
            "apk_version": apk_code, "apk_version_name": apk_name,
            # Aggiornamento del server: solo per il padrone (vedi is_owner)
            "update": updater.available() if owner_view else False,
            "update_auto": auto_update() if owner_view else False,
            "updated": update_notice() if owner_view else None,      # appena aggiornato: le novita'
            # Doppioni da sistemare e file rovinati (solo per chi gestisce il server)
            "duplicates": duplicates_count() if manager else 0,
            "broken": sorted(display_path(r["path"]) for r in con.execute(
                f"SELECT path FROM items WHERE id IN ({','.join('?' * len(broken))})", list(broken))) if manager else [],
            # Gli ultimi avvisi dell'account (nuovi titoli, amici...), anche per la campanella
            "notices": [
                n for n in recent_notices((CURRENT.get() or {}).get("id"))
                if owner_view or n.get("kind") != "update"],
            # Le segnalazioni della campanella gia' aperte, da qualunque dispositivo dell'account
            "notices_seen":
                (notices_cloud.get((CURRENT.get() or {}).get("id")) or {}).get("seen") or [],
            # Come procede l'aggiornamento delle schede (Impostazioni → Schede e sottotitoli)
            "catalog": catalog_status(con),
        }
    finally:
        con.close()


# ---- Aggiornamenti -----------------------------------------------------------------
# Il lavoro lo fa updater.py: ogni dieci minuti chiede se e' uscita una release nuova e
# la installa da solo quando nessuno sta guardando (si puo' spegnere), oppure a
# richiesta, da PC o TV.
#
# Dopo un aggiornamento: la notifica «BunkerPlex aggiornato», con le novita',
# resta nella campanella per una settimana (ogni dispositivo la vede una volta).
NOTICE_DAYS = 7


def note_update():
    """All'avvio: se il programma non e' piu' quello dell'ultima volta, e' stato
    aggiornato. Le novita' sono i messaggi dei commit nel mezzo (da GitHub)."""
    now = updater.current_commit()
    if not now:
        return
    with config_lock:
        before = config.get("seen_commit")
        if before == now:
            return
        config["seen_commit"] = now
        if before:
            config["update_notice"] = {"from": before, "to": now, "at": time.time(), "changes": None}
        save_config()
    if not before:
        return                     # prima installazione: niente da annunciare
    print("BunkerPlex aggiornato:", before[:7], "->", now[:7], flush=True)
    try:
        updater.latest_release()   # da qui la copia di sviluppo sa il suo numero di versione
    except Exception as ex:
        print("Numero della versione non letto:", repr(ex), flush=True)
    try:
        notice_updated()
    except Exception as ex:
        print("Avviso dell'aggiornamento fatto non preparato:", repr(ex), flush=True)
    for wait in (0, 60, 600):      # la rete puo' non essere ancora pronta
        time.sleep(wait)
        try:
            found = updater.changes(before, now)
        except Exception as ex:
            print("Novita' dell'aggiornamento non lette:", repr(ex), flush=True)
            continue
        with config_lock:
            n = config.get("update_notice") or {}
            if n.get("to") == now:
                n["changes"] = found
                save_config()
        return


def notice_updated():
    """Notifica sul telefono del padrone: il server si e' aggiornato (anche da solo,
    di notte). Parte alla prossima sincronizzazione con il servizio account."""
    owner = server_owner()
    if owner is None:
        return
    ver = updater.release()
    what = f"alla versione {ver} del server" if ver else "all'ultima versione del server"
    queue_notice(owner, {"kind": "update", "title": "Server BunkerPlex aggiornato",
                         "body": f"«{pc_name()}» è passato {what}.", "link": notice_link("#/news")})


def update_notice():
    n = config.get("update_notice")
    if not n or time.time() - float(n.get("at") or 0) > NOTICE_DAYS * DAY:
        return None
    return {"to": str(n.get("to") or "")[:7], "at": n.get("at"), "changes": n.get("changes") or []}


def update_json(request):
    out = updater.snapshot()
    out["auto"] = auto_update()
    out["changelog"] = updater.changelog()
    out["can_update"] = is_owner(CURRENT.get())
    # Da qui si puo' aggiornare? Solo dalla rete di casa (o dal PC del server)
    out["local"] = home_client(request)
    return out


# Solo il padrone del server: il primo account entrato su questo PC (quello che ha
# preso il posto di «Casa»). Gli altri account di casa vedono lo stato ma non
# lanciano l'installazione; gli amici non arrivano mai qui. Senza account
# (solo «Casa») decide chi e' davanti al server, come prima.
# E solo dalle impostazioni del server aperte in casa (sul PC del server o nella
# stessa rete, vedi home_client): mai dalle app, da fuori casa, dal servizio
# account o dall'indirizzo pubblico. Per il resto il
# server si aggiorna da solo (aggiornamento automatico).
def update_owner_only(request):
    """Solo il proprietario, e solo dalla rete di casa (Francesco 09/12: anche
    l'aggiornamento manuale, niente piu' eccezione per gli amici)."""
    if not is_owner(CURRENT.get()):
        raise HTTPException(403, "Solo il proprietario di questo server può aggiornarlo")
    if not home_client(request):
        raise HTTPException(403, "Il server si aggiorna dalle sue impostazioni aperte in casa, "
                                 "sul PC del server o nella stessa rete")


@app.get("/api/update")
def update_status(request: Request):
    return update_json(request)


@app.post("/api/update/check")
def update_check(request: Request):
    updater.check()
    return update_json(request)


@app.post("/api/update/install")
def update_install(request: Request):
    update_owner_only(request)
    if not updater.start_install():
        raise HTTPException(409, "C'è già un aggiornamento in corso")
    return update_json(request)


@app.post("/api/update/auto")
async def update_auto(request: Request):
    update_owner_only(request)
    body = await read_json(request)
    auto = bool(body.get("auto"))
    with config_lock:
        config["auto_update"] = auto
        config.pop("notified_update", None)      # tornando al manuale si riavvisa
        save_config()
    return update_json(request)


# ---- Backup ------------------------------------------------------------------------
# Ogni giorno una copia di visti, raccolte, profili e impostazioni (mai i video) in
# data/backup e, cifrata, nell'account del proprietario. Vedi backup.py.
backup_lock = threading.Lock()
backup_now = {"running": False}


def backup_info():
    with config_lock:
        return dict(config.get("backup") or {})


def backup_note(**kw):
    with config_lock:
        b = dict(config.get("backup") or {})
        b.update(kw)
        config["backup"] = b
        save_config()


def backup_key():
    with config_lock:
        key = config.get("backup_key")
        if not (isinstance(key, str) and re.fullmatch(r"[0-9a-f]{64}", key)):
            key = config["backup_key"] = backup.new_key()
            save_config()
        return key


def backup_upload(path):
    """La copia nell'account del proprietario: "" se e' andata, altrimenti il perche'."""
    cred = server_cred()
    if not cred:
        return "il server non è ancora collegato a un account"
    blob = path.read_bytes()
    if len(blob) > backup.CLOUD_MAX:
        return "il backup è troppo grande per l'account: resta solo sul PC"
    key = backup_key()
    data = base64.b64encode(backup.encrypt(key, blob)).decode("ascii")
    try:
        accounts.call("POST", "/server/backup", {"name": path.name, "size": len(blob), "key": key,
                                                 "server_name": pc_name(),
                                                 "data": data}, cred["secret"], timeout=180)
        return ""
    except accounts.CloudError as ex:
        return ex.detail
    except accounts.CloudOffline:
        return "manca Internet: riprovo più tardi"


def backup_run(label=""):
    if not backup_lock.acquire(blocking=False):
        return False
    backup_now["running"] = True
    try:
        try:
            path = backup.make(DATA, label)
            backup.prune(DATA)
            backup_note(last=time.time(), last_size=path.stat().st_size, error="")
        except Exception as ex:
            backup_note(error="Backup non riuscito: " + str(ex)[:200], error_at=time.time())
            return False
        err = backup_upload(path)
        if err:
            backup_note(cloud_error=err, cloud_tried=time.time())
        else:
            backup_note(cloud_last=time.time(), cloud_error="", cloud_tried=time.time())
        return True
    finally:
        backup_now["running"] = False
        backup_lock.release()


def backup_loop():
    time.sleep(600)            # dopo l'avvio, a server tranquillo
    while True:
        b = backup_info()
        now = time.time()
        if now - float(b.get("last") or 0) >= backup.EVERY:
            if not backup_run() and not updater.busy() and not backup.sound(DATA / backup.DB_NAME):
                backup_restart()      # riaccendendosi rimette il catalogo dell'ultimo backup buono (backup.mend)
        elif b.get("cloud_error") and server_cred() and now - float(b.get("cloud_tried") or 0) >= 3 * 3600:
            # La copia nell'account non era andata (es. senza Internet): si riprova con l'ultima
            rows = backup.listing(DATA)
            if rows:
                err = backup_upload(backup.folder(DATA) / rows[0]["name"])
                backup_note(cloud_error=err, cloud_tried=now, **({} if err else {"cloud_last": now}))
        time.sleep(3600)


def backup_owner_only(request, home=True):
    """Backup e ripristino: solo il proprietario, e il ripristino solo da casa."""
    if not is_owner(CURRENT.get()):
        raise HTTPException(403, "Solo il proprietario di questo server può gestire i backup")
    if home and not home_client(request):
        raise HTTPException(403, "Il backup si ripristina dalle impostazioni aperte in casa, "
                                 "sul PC del server o nella stessa rete")


def backup_cloud_list():
    cred = server_cred()
    if not cred:
        return None, "Collega il server al tuo account per avere la copia anche nell'account"
    try:
        r = accounts.call("GET", "/server/backups", None, cred["secret"], timeout=15)
        return r.get("backups") or [], ""
    except accounts.CloudError as ex:
        return None, ex.detail
    except accounts.CloudOffline:
        return None, "Manca Internet: le copie nell'account ora non si vedono"


def backup_json(request, cloud=True):
    b = backup_info()
    out = {"last": b.get("last") or 0, "last_size": b.get("last_size") or 0, "error": b.get("error") or "",
           "cloud_last": b.get("cloud_last") or 0, "cloud_error": b.get("cloud_error") or "",
           "restored": b.get("restored") or 0, "running": backup_now["running"],
           "local": backup.listing(DATA), "home": home_client(request)}
    if cloud:
        out["cloud"], out["cloud_list_error"] = backup_cloud_list()
    return out


@app.get("/api/backup")
async def backup_status(request: Request):
    backup_owner_only(request, home=False)
    return await asyncio.to_thread(backup_json, request)


@app.post("/api/backup/now")
async def backup_make_now(request: Request):
    backup_owner_only(request, home=False)
    if not await asyncio.to_thread(backup_run):
        b = backup_info()
        if b.get("error"):
            raise HTTPException(500, b["error"])
        raise HTTPException(409, "C'è già un backup in corso")
    return await asyncio.to_thread(backup_json, request)


def backup_restart():
    time.sleep(2.5)
    os._exit(0)          # Docker riaccende il server, che applica il ripristino (backup.apply_pending)


@app.post("/api/backup/restore")
async def backup_restore(request: Request):
    backup_owner_only(request)
    body = await read_json(request)
    name, cid = body.get("local"), body.get("cloud")
    if isinstance(name, str) and name:
        rows = {r["name"] for r in backup.listing(DATA)}
        if name not in rows:
            raise HTTPException(404, "Backup non trovato")
        blob = (backup.folder(DATA) / name).read_bytes()
    elif isinstance(cid, int) and cid > 0:
        cred = server_cred()
        if not cred:
            raise HTTPException(400, "Il server non è collegato a un account")
        try:
            r = await asyncio.to_thread(accounts.call, "GET", f"/server/backup?id={cid}", None, cred["secret"], 180)
            blob = backup.decrypt(r["key"], base64.b64decode(r["data"]))
        except accounts.CloudError as ex:
            raise HTTPException(ex.status if 400 <= ex.status < 500 else 502, ex.detail)
        except accounts.CloudOffline as ex:
            raise HTTPException(503, str(ex))
        except Exception:
            raise HTTPException(400, "Non riesco ad aprire questo backup")
    else:
        raise HTTPException(400, "Scegli il backup da ripristinare")
    try:
        await asyncio.to_thread(backup.prepare, DATA, blob)
    except ValueError as ex:
        raise HTTPException(400, "Backup non valido: " + str(ex))
    threading.Thread(target=backup_restart, daemon=True).start()
    return {"ok": True}
