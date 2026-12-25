"""Lo stesso film in piu' file: trovarli e buttare quelli di troppo."""
import json
import os
import re
import secrets
import threading
import time

from fastapi import HTTPException, Request

import updater
from base import app, config, config_lock, db, in_thread, read_json, save_config
from utenti import manager_only
from dischi import display_path, is_offline
from scansione import scan_async

# Lo stesso film (stessa scheda TMDB) o lo stesso episodio (serie, stagione, episodio)
# in piu' file; i pezzi di una puntata divisa non sono copie (vedi mark_pieces).
# La campanella lo segnala a chi gestisce il server; dalla pagina «Doppioni» si
# sceglie quale copia togliere. I dischi sono collegati a Docker in sola lettura:
# il file lo sposta nel Cestino di Windows l'aiutante sul PC (strumenti\Agente.ps1),
# cosi' si puo' sempre recuperare. Un gruppo si puo' anche ignorare (es. versione
# estesa e versione al cinema).
TRASH_REQUEST = updater.TOOLS / "richiesta-cestino.json"
TRASH_RESULT = updater.TOOLS / "esito-cestino.json"
trash_lock = threading.Lock()


def duplicate_groups(con):
    ignored = set(config.get("dup_ignore") or [])
    groups = {}
    for r in con.execute(
            "SELECT i.id, i.kind, i.path, i.title, i.year, i.tmdb_id, i.show_id, i.season, i.episode, i.piece, i.size, "
            "i.width, i.height, i.vcodec, i.duration, i.library_id, s.title AS show FROM items i "
            "LEFT JOIN shows s ON s.id = i.show_id WHERE (i.kind='movie' AND i.tmdb_id IN "
            "(SELECT tmdb_id FROM items WHERE kind='movie' AND tmdb_id IS NOT NULL GROUP BY tmdb_id HAVING COUNT(*) > 1)) "
            "OR (i.kind='episode' AND i.season IS NOT NULL AND i.episode IS NOT NULL AND "
            "(i.show_id, i.season, i.episode, i.piece) IN (SELECT show_id, season, episode, piece FROM items WHERE "
            "kind='episode' AND season IS NOT NULL AND episode IS NOT NULL "
            "GROUP BY show_id, season, episode, piece HAVING COUNT(*) > 1)) "
            "ORDER BY i.id"):
        if r["kind"] == "movie":
            key, title = f"m{r['tmdb_id']}", r["title"] + (f" ({r['year']})" if r["year"] else "")
        else:
            key = f"e{r['show_id']}-{r['season']}-{r['episode']}"
            title = f"{r['show']} · stagione {r['season']}, episodio {r['episode']}"
            if r["piece"]:
                key, title = f"{key}-{r['piece']}", f"{title}, parte {r['piece']}"
        if key in ignored:
            continue
        if key not in groups:
            groups[key] = {"key": key, "title": title, "items": []}
        groups[key]["items"].append(r)
    return [g for g in groups.values() if len(g["items"]) > 1]


def duplicates_count():
    con = db(raw=True)
    try:
        return len(duplicate_groups(con))
    finally:
        con.close()


def only_good(copies):
    """Il numero dell'unica copia che adesso si puo' guardare, quando le altre sono rovinate o su un
    disco scollegato: quella resta dov'e'."""
    good = [r["id"] for r in copies if r["vcodec"] != "" and os.path.isfile(r["path"])]
    return good[0] if len(good) == 1 else None


def windows_path(path):
    """/host/g/Video/x.mkv -> G:\\Video\\x.mkv (None se non e' su un disco di Windows)."""
    p = display_path(path)
    return p if re.fullmatch(r"[A-Z]:\\[^<>\"|?*\x00-\x1f]+", p) else None


@app.get("/api/duplicates")
async def duplicates_list():
    manager_only()

    def work():
        con = db(raw=True)
        try:
            groups = duplicate_groups(con)
        finally:
            con.close()
        with config_lock:
            names = {lib["id"]: lib.get("name") or "" for lib in config.get("libraries") or []}
        out = []
        for g in groups:
            # una copia appena tolta sparisce subito, senza aspettare che si rileggano le raccolte
            copies = [r for r in g["items"] if os.path.isfile(r["path"]) or is_offline(r["path"])]
            if len(copies) < 2:
                continue
            keep = only_good(copies)
            out.append({"key": g["key"], "title": g["title"], "items": [{
                "id": r["id"], "path": display_path(r["path"]), "size": r["size"] or 0,
                "width": r["width"], "height": r["height"], "vcodec": r["vcodec"] or "",
                "duration": r["duration"] or 0, "library": names.get(r["library_id"], ""),
                "broken": r["vcodec"] == "", "keep": r["id"] == keep,
                "exists": os.path.isfile(r["path"]), "trash": bool(windows_path(r["path"]))} for r in copies]})
        return {"groups": out, "agent": bool(updater.agent())}

    return await in_thread(work)


@app.post("/api/duplicates/ignore")
async def duplicates_ignore(request: Request):
    manager_only()
    key = str((await read_json(request)).get("key") or "")
    if not re.fullmatch(r"m\d+|e\d+-\d+-\d+(-\d)?", key):
        raise HTTPException(400, "Richiesta non valida")
    with config_lock:
        lst = config.setdefault("dup_ignore", [])
        if key not in lst:
            lst.append(key)
            del lst[:-500]
        save_config()
    return {"ok": True}


@app.post("/api/duplicates/trash")
async def duplicates_trash(request: Request):
    """Sposta nel Cestino di Windows una copia di un doppione: solo se un'altra
    copia dello stesso titolo resta al suo posto, e mai l'unica buona."""
    manager_only()
    item = (await read_json(request)).get("id")
    if not isinstance(item, int) or isinstance(item, bool):
        raise HTTPException(400, "Richiesta non valida")
    if not updater.agent():
        raise HTTPException(409, "Sul PC non è acceso l'aiutante di BunkerPlex: rilancia «Installa BunkerPlex», "
                                 "oppure elimina il file a mano")

    def work():
        con = db(raw=True)
        try:
            row = con.execute("SELECT path FROM items WHERE id=?", (item,)).fetchone()
            group = next((g for g in duplicate_groups(con) if any(r["id"] == item for r in g["items"])), None)
        finally:
            con.close()
        if not row or not (os.path.isfile(row["path"]) or is_offline(row["path"])):
            return {"ok": True}                  # gia' tolto: la risposta di prima si era persa
        if group is None:
            raise HTTPException(404, "Questo file non è più un doppione")
        target = next(r for r in group["items"] if r["id"] == item)
        others = [r for r in group["items"] if r["id"] != item and os.path.isfile(r["path"])]
        if not others:
            raise HTTPException(409, "L'altra copia non è raggiungibile adesso: non tolgo l'unica rimasta")
        if item == only_good(group["items"]):
            raise HTTPException(409, "L'altra copia è rovinata: non tolgo l'unica che si può guardare")
        win = windows_path(target["path"])
        if not win:
            raise HTTPException(409, "Questo file non sta su un disco di Windows: eliminalo a mano")
        if not trash_lock.acquire(blocking=False):
            raise HTTPException(409, "Sto già spostando un file nel Cestino: riprova tra poco")
        try:
            rid = secrets.token_hex(8)
            TRASH_RESULT.unlink(missing_ok=True)
            part = TRASH_REQUEST.with_name(TRASH_REQUEST.name + ".nuovo")
            part.write_text(json.dumps({"id": rid, "files": [win]}), encoding="utf-8")
            os.replace(part, TRASH_REQUEST)
            for _ in range(60):                  # l'aiutante guarda ogni 3 secondi
                time.sleep(0.5)
                try:
                    res = json.loads(TRASH_RESULT.read_text(encoding="utf-8-sig"))
                except (OSError, ValueError):
                    continue
                if res.get("id") == rid:
                    break
            else:
                TRASH_REQUEST.unlink(missing_ok=True)
                raise HTTPException(504, "L'aiutante sul PC non ha risposto: riprova tra poco")
        finally:
            trash_lock.release()
        if not res.get("ok"):
            raise HTTPException(409, str(res.get("message") or "Non sono riuscito a spostare il file nel Cestino"))
        print("Doppione spostato nel Cestino:", win, flush=True)
        scan_async()
        return {"ok": True}

    return await in_thread(work)
