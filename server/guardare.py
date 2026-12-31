"""Mentre si guarda: cosa serve al player, il punto a cui si e' arrivati, cosa vedono gli amici."""
import asyncio
import functools
import json
import re
import threading
import time
from pathlib import Path

from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse, Response

import accounts
import registro
from accounts import CURRENT
from base import app, DATA, db, img_url, jlist, JSON_BODY, read_json, SUBS_DIR
from utenti import cloud_id_of, is_owner, server_cred, sync_soon
from dischi import missing_file
from video import is_hdr, LANGS
from schede import saga_name
from catalogo import file_info, file_tracks, get_item, get_show, next_episode, quality, set_state, subtitle_files
from sigle_giro import marks_info, marks_missing, sigle_now, sigle_recap_now
from streaming import audio_tracks, first_audio, guest_cap_height, guest_over_cap, item_problem, video_problem
from hls import abr_ok
from sottotitoli import esub_ahead, esub_info, esub_on
from sottotitoli_rete import SUBDL_BASE_ID, subs_auto, subs_available, subs_download, subs_slot_files, SubsError


# ---- Cosa serve al player ----------------------------------------------------------
BROWSER_VIDEO = {"h264", "vp8", "vp9", "av1"}
BROWSER_AUDIO = {"", "aac", "mp3", "opus", "vorbis", "flac"}
BROWSER_EXT = {".mp4", ".m4v", ".webm", ".mkv", ".mov"}
# Un capitolo si chiama quasi sempre con un numero (Chapter 01, Capitolo 3, 00:12:33.367): non e' un nome
CHAPTER_NUMBER = re.compile(r"(chapter|capitolo|cap[ií]tulo|chapitre|kapitel)?[\W\d_]*", re.I)


def chapters(r):
    """I capitoli per il player: [inizio, nome], senza nome se e' solo un numero. Uno solo e' tutto il video."""
    marks = [[start, "" if CHAPTER_NUMBER.fullmatch(name) else name] for start, _, name in file_tracks(r, "chapters")]
    return marks if len(marks) > 1 else []


def play_info(con, r):
    show = get_show(con, r["show_id"]) if r["show_id"] else None
    title = r["title"] or ""
    subtitle = str(r["year"] or "")
    if r["kind"] == "episode":
        subtitle = f"S{r['season']} · E{r['episode']}  {r['title'] or ''}".strip()
        title = show["title"] if show else title
    subs = []
    for i, (_, tag) in enumerate(subtitle_files(r["path"], r["id"])):
        code = (re.split(r"[._\- ]", tag)[0] or "").lower()     # it.forced, ita_forced, ITA-sdh
        online = tag.endswith(".online")
        label = LANGS.get(code, code.upper() if online else (tag or "Sottotitoli"))
        # Forzati (Film.it.forced.srt): traducono solo cartelli e frasi in un'altra
        # lingua, e i player li accendono da soli
        forced = any(w in tag.lower() for w in ("forced", "forzat"))
        subs.append({"url": f"/api/subs/{r['id']}/{i}",
                     "label": label + (" · forzati" if forced and code in LANGS else "")
                              + (" · da internet" if online else ""),
                     "lang": code[:2] if code in LANGS else "", "online": online, "forced": forced})
    nxt = next_episode(con, r)
    saga = saga_next(con, r)
    # Gruppo per ricordare lingua audio e sottotitoli: la serie (episodi), la saga o
    # tutti i film. Per nome, cosi' vale anche per le serie degli amici.
    group = ""
    if r["kind"] == "episode" and (show or r["title"]):
        group = "show:" + ((show["title"] if show else "") or r["title"] or "").strip().lower()
    elif r["collection_id"]:
        c = con.execute("SELECT name FROM collections WHERE id=?", (r["collection_id"],)).fetchone()
        if c and c["name"]:
            group = "saga:" + saga_name(c["name"]).lower()
    if not group and r["kind"] == "movie":
        group = "film"            # film fuori da una saga: la scelta vale per gli altri film
    audios = audio_tracks(r)
    vcodec, pix = r["vcodec"] or "", r["pix"] or ""
    direct = (Path(r["path"]).suffix.lower() in BROWSER_EXT
              and vcodec in BROWSER_VIDEO
              and (vcodec != "h264" or pix in ("yuv420p", "yuvj420p"))
              and (r["acodec"] or "") in BROWSER_AUDIO)
    return {"id": r["id"], "title": title, "subtitle": subtitle,
            # Qualita' del file (4K, 1080p...), nel player accanto all'anno
            "quality": quality(r),
            # Fps del video: l'app TV ci accorda la frequenza dello schermo
            "fps": r["fps"] or 0,
            # Episodio di una serie: il player ricorda la traccia audio scelta per tutta la serie
            "show_id": r["show_id"] or 0,
            "group": group,
            "url": f"/api/stream/{r['id']}", "transcode": f"/api/transcode/{r['id']}",
            # L'anteprima sulla barra del tempo (+ ?t=secondi) e la locandina per la schermata di blocco
            "frame": f"/api/frame/{r['id']}", "poster": img_url((show or r)["poster"]),
            # Qualita' adattiva online: + /<gettone del player>/master.m3u8?audio=N
            "abr": f"/api/abr/{r['id']}" if abr_ok(r) else "",
            "browser_direct": direct, "vcodec": vcodec, "bits": 10 if "10" in pix else 8,
            # L'indice di un MKV sta in fondo al file: il browser lo legge solo al primo salto
            "mkv": r["path"].lower().endswith(".mkv"),
            # Video HDR: il player lo scrive accanto alla qualita' quando arriva com'e' allo schermo
            "hdr": "10" in pix and is_hdr(r),
            # Audio del file: l'app Samsung (lettore della TV) legge l'originale se non e' DTS/TrueHD
            "acodec": r["acodec"] or "",
            # Le lingue: il player parte subito con quella ricordata, o con "audio"
            "audios": audios, "audio": first_audio(audios),
            "start": r["position"] or 0,
            "duration": r["duration"] or 0, "subs": subs,
            # Bitrate del file (kbit/s): online, se la linea regge, si guarda l'originale
            "kbps": int((r["size"] or 0) * 8 / 1000 / r["duration"]) if r["duration"] else 0, "orig_ok": True,
            # Si possono cercare sottotitoli su internet (chiavi comuni o propria)
            "subs_online": subs_available(),
            "next": nxt["id"] if nxt else 0,
            # Cosa mostrare nel conto alla rovescia di fine episodio
            "next_label": (f"S{nxt['season']} · E{nxt['episode']}  {nxt['title'] or ''}".strip()
                           if nxt else ""),
            # Il film che viene dopo nella stessa saga: il player lo propone, non parte da solo
            "saga": saga,
            # Film con una scena durante (1) o dopo (2) i titoli di coda, o tutte e due (3): il player lo dice
            "stinger": r["stinger"] or 0,
            # Sigle: «Salta intro» e il prossimo episodio appena partono i titoli di coda
            **marks_info(r),
            "chapters": chapters(r),
            # Il player della TV non ha i cookie della pagina: entra con questo gettone
            "session": (CURRENT.get() or {}).get("session") or ""}


def saga_next(con, r):
    """Per un film che fa parte di una saga: il film successivo in ordine di uscita
    tra quelli in catalogo. None se non c'e' una saga o questo e' l'ultimo."""
    if r["kind"] != "movie" or not r["collection_id"]:
        return None
    c = con.execute("SELECT * FROM collections WHERE id=?", (r["collection_id"],)).fetchone()
    if not c:
        return None
    order = {p["id"]: n for n, p in enumerate(jlist(c["parts"]))}
    items = con.execute("SELECT * FROM items WHERE collection_id=? AND kind='movie'",
                        (r["collection_id"],)).fetchall()
    items.sort(key=lambda x: (order.get(x["tmdb_id"], len(order)), x["year"] or 9999, x["title"] or ""))
    ids = [x["id"] for x in items]
    at = ids.index(r["id"]) if r["id"] in ids else -1
    if at < 0 or at + 1 >= len(items):
        return None
    n = items[at + 1]
    return {"id": n["id"], "title": n["title"] or "", "year": n["year"] or 0,
            "name": saga_name(c["name"]), "number": at + 2, "count": len(items)}


@app.get("/api/play/{item_id}")
def play(item_id: int, request: Request = None, ready: int = 0, ver: str = ""):
    """ready: non si guarda ancora, l'app prepara il video della pagina che si sta leggendo. ver: la versione dell'app Android."""
    con = db()
    try:
        r = file_info(get_item(con, item_id))
        gone = missing_file(r)
        if gone:   # disco scollegato: si dice quale e dove dovrebbe stare il file
            return JSONResponse({"detail": gone["message"], "missing": gone}, status_code=404)
        if not ready:
            if marks_missing(r):
                sigle_now(r)
            elif r["kind"] == "episode":
                sigle_recap_now(con, r)
        out = guest_cap(play_info(con, r), r)
        if not ready:
            video_problem("video aperto", r, info=True, quality=out["quality"], app=ver[:40],
                          device=request.headers.get("user-agent", "")[:200] if request else None)
        # I sottotitoli dentro il file: quelli mai accesi il PC li prepara quando il player li chiede
        out["esubs_all"] = esub_info(r)
        # Le app fino alla 3.38: solo quelli pronti, e quanti ne mancano
        out["esubs"] = [t for t in out["esubs_all"] if t["ready"]]
        out["esubs_pending"] = len(out["esubs_all"]) - len(out["esubs"])
        return out
    finally:
        con.close()


def guest_cap(out, r):
    cap = guest_cap_height()
    if not guest_over_cap(r, cap):
        return out
    out["quality"] = f"{cap}p"
    out["guest_quality"] = str(cap)
    out["orig_ok"] = False
    # Il browser lo capisce da 'browser_direct'; l'app Android, se la qualita' automatica non va,
    # prova 'url', trova un file che non e' un video e passa da sola alla conversione
    out.update(browser_direct=False, url="/api/friend/convert", vcodec="h264", bits=8, hdr=False)
    return out


@app.get("/api/friend/convert")
def friend_convert():
    """Non e' un video, apposta: vedi guest_cap."""
    return Response(b"BunkerPlex: questo titolo arriva convertito.\n" * 40,
                    media_type="application/octet-stream", headers={"Cache-Control": "no-store"})


@app.post("/api/subs-online/{item_id}")
async def subs_online_get(item_id: int, request: Request):
    """Scarica il sottotitolo scelto (o, con auto, il migliore trovato da solo) e lo mette
    tra quelli del video (sostituisce quello gia' scaricato nella stessa lingua)."""
    body = await read_json(request)
    try:
        file_id = int(body.get("file_id") or 0)
    except (TypeError, ValueError):
        file_id = 0
    lang = re.sub(r"[^a-z]", "", str(body.get("lang") or "").lower())[:3] or "xx"
    release = str(body.get("release") or "")[:120]
    if body.get("remove"):
        return await asyncio.to_thread(subs_online_remove, item_id, lang)
    auto = bool(body.get("auto"))
    if file_id <= 0 and not auto:
        return {"ok": False, "error": "Richiesta non valida"}
    con = db()
    try:
        path = get_item(con, item_id)["path"]
    finally:
        con.close()
    try:
        if auto:
            remaining, slot, file_id, source = await asyncio.to_thread(subs_auto, item_id, path, lang)
        else:
            remaining, slot, _ = await asyncio.to_thread(subs_download, item_id, path, file_id, lang, release)
            source = "Subdl" if file_id >= SUBDL_BASE_ID else "OpenSubtitles"
    except SubsError as ex:
        return {"ok": False, "error": str(ex)}
    except OSError:
        return {"ok": False, "error": "Non riesco a salvare il sottotitolo nella cartella del catalogo"}
    con = db()
    try:
        info = play_info(con, get_item(con, item_id))
    finally:
        con.close()
    index = next((i for i, s in enumerate(info["subs"]) if s["online"] and s["lang"] == lang[:2]
                  and s["forced"] == slot.endswith(".forced")),
                 len(info["subs"]) - 1)
    return {"ok": True, "subs": info["subs"], "index": index,
            "remaining": remaining if isinstance(remaining, int) else None, "source": source}


def subs_online_remove(item_id: int, lang: str = ""):
    """Toglie il sottotitolo scaricato da internet in quella lingua (sbagliato o non serve)."""
    lang = re.sub(r"[^a-z]", "", lang.lower())[:3]
    if not lang or lang == "xx":
        return {"ok": False, "error": "Richiesta non valida"}
    folder = SUBS_DIR / str(item_id)
    try:
        for old in subs_slot_files(folder, lang) + subs_slot_files(folder, lang + ".forced"):
            old.unlink()
    except OSError:
        return {"ok": False, "error": "Non riesco a togliere il sottotitolo"}
    con = db()
    try:
        info = play_info(con, get_item(con, item_id))
    finally:
        con.close()
    return {"ok": True, "subs": info["subs"]}


@app.get("/api/marks/{item_id}")
def marks(item_id: int):
    """Le sigle di un episodio (o i titoli di coda di un film): il player le richiede
    se all'avvio non erano pronte."""
    con = db()
    try:
        return marks_info(get_item(con, item_id))
    finally:
        con.close()


# ---- Video che non partono ---------------------------------------------------------

def player_told(body, request):
    """Quello che il player (web, TV Samsung, app Android) racconta di se': che dispositivo e' e in che
    modo gli arriva il video, con l'errore se c'e'."""
    text = {k: str(body.get(k) or "")[:n] for k, n in
            (("mode", 90), ("error", 400), ("next", 60), ("device", 120), ("app", 40), ("screen", 40))}
    text["device"] = text["device"] or request.headers.get("user-agent", "")[:200]
    late = body.get("late")           # il server non rispondeva: la riga arriva dopo, ma dice quando e' successo
    if isinstance(late, int) and 0 < late < 86400:
        text["t"] = int(time.time()) - late
    return text


@app.post("/api/playlog/{item_id}")
async def playlog_add(item_id: int, request: Request):
    """Il player ha avuto un problema."""
    body = await read_json(request)
    await asyncio.to_thread(functools.partial(
        item_problem, "video non riprodotto" if body.get("fatal") else "errore del player", item_id,
        at=int(body["at"]) if isinstance(body.get("at"), (int, float)) else None, **player_told(body, request)))
    return {"ok": True}


@app.post("/api/playlog/{item_id}/start")
async def playlog_start(item_id: int, request: Request):
    """Il video e' partito: quanti secondi sono passati dal tocco su Play alla prima immagine."""
    body = await read_json(request)
    seconds = body.get("seconds")
    if isinstance(seconds, (int, float)) and 0 < seconds < 300:
        await asyncio.to_thread(functools.partial(
            item_problem, "video partito", item_id, info=True, seconds=round(seconds, 1),
            net=bool(body.get("net")) or None, **player_told(body, request)))
    return {"ok": True}


@app.get("/api/playlog")
def playlog_list(tutto: int = 0):
    """Il registro dei problemi di riproduzione e i tempi di avvio: solo per il proprietario del server.
    Con 'tutto' anche le righe di servizio (video aperti, conversioni avviate, video partiti)."""
    if not is_owner(CURRENT.get()):
        raise HTTPException(403, "Solo il proprietario di questo server può vedere il registro")
    return {"rows": registro.rows(DATA, problems=not tutto), "starts": registro.starts(DATA)}


# ---- Il punto a cui si e' arrivati -------------------------------------------------

@app.post("/api/progress/{item_id}")
def progress(item_id: int, body: dict = JSON_BODY):
    pos = float(body.get("position") or 0)
    dur = float(body.get("duration") or 0)
    return save_progress(item_id, pos, dur, bool(body.get("ended")))


def save_progress(item_id, pos, dur, ended=False):
    """Punto di ripresa dell'account (CURRENT); a fine titolo lo segna come visto."""
    con = db()
    try:
        r = get_item(con, item_id)
        dur = dur or (r["duration"] or 0)
        finished = ended or (dur > 0 and pos / dur > 0.93)
        # Arrivati ai titoli di coda l'episodio e' finito (come su Netflix)
        if r["credits_s"] and dur and r["credits_s"] > dur * 0.6 and pos >= r["credits_s"] - 1:
            finished = True
        if finished:
            set_state(con, [item_id], watched=1, position=0, last_played=time.time())
        else:
            set_state(con, [item_id], position=pos, last_played=time.time())
        con.commit()
        if finished and not r["watched"]:
            sync_soon()             # il punto di ripresa invece va col giro dei 3 minuti: arriva ogni 10 secondi
        if item_id in esub_on and dur and pos > dur * 0.7:
            esub_ahead(r, next_episode(con, r))
        show = get_show(con, r["show_id"]) if r["kind"] == "episode" and r["show_id"] else None
        note_playing({"id": r["id"], "kind": r["kind"], "title": r["title"] or "", "year": r["year"],
                      "show": show["title"] if show else "", "season": r["season"], "episode": r["episode"],
                      # per le statistiche dell'account: id TMDB e generi (della serie, per gli episodi)
                      "tmdb": (show or r)["tmdb_id"], "genres": jlist((show or r)["genres"])},
                     pos, dur, finished)
        return {"ok": True, "watched": finished}
    finally:
        con.close()


# ---- Cosa si sta guardando adesso: gli amici lo vedono accanto al tuo nome ---------
# Il player manda il punto di ripresa ogni 10 secondi (anche in pausa): chi non si
# fa sentire da 40 secondi ha smesso. Solo in memoria, mai sul disco.
NOW_SECONDS = 40
now_playing = {}                 # (account, profilo) -> {cosa, quando, posizione}
now_lock = threading.Lock()


def note_playing(what, pos, dur, ended):
    u = CURRENT.get()
    key = (u["id"], u.get("sid") or u["id"]) if u else (None, None)
    t = time.time()
    with now_lock:
        for k in [k for k, v in now_playing.items() if t - v["t"] > NOW_SECONDS]:
            del now_playing[k]
        if ended:
            now_playing.pop(key, None)
        else:
            old = now_playing.get(key)
            same = old and old["what"].get("id") == what.get("id")
            # In pausa: il punto di ripresa non si muove tra un giro e l'altro
            paused = bool(same and abs(pos - old["pos"]) < 1)
            now_playing[key] = {"what": what, "t": t, "pos": pos, "dur": dur, "paused": paused,
                                "since": old["since"] if same else t}
    if key[0] is not None:
        activity_push(key[0])


# «Cosa sta guardando» nel servizio account: lo vedono gli amici dell'account, su
# qualsiasi server si guardi (anche gli ospiti qui). Se mostrarlo lo decide l'account
# (Il tuo account → Amici), non questo server. Si manda quando cambia il titolo o la
# pausa, e ogni ACTIVITY_EVERY secondi mentre si guarda (il servizio lo dimentica dopo 90).
ACTIVITY_EVERY = 45
activity_sent = {}               # account -> (firma, quando)


def activity_entries(uid):
    t = time.time()
    with now_lock:
        rows = [v for k, v in now_playing.items() if k[0] == uid and t - v["t"] <= NOW_SECONDS]
    out = []
    for v in sorted(rows, key=lambda v: v["since"]):
        w = v["what"]
        d = {"title": str(w.get("title") or "")[:120], "kind": w.get("kind") if w.get("kind") in ("movie", "episode") else "movie",
             "show": str(w.get("show") or "")[:120], "paused": v["paused"],
             "position": int(v["pos"]), "duration": int(v["dur"] or 0)}
        for k in ("year", "season", "episode", "tmdb"):
            if isinstance(w.get(k), int):
                d[k] = w[k]
        if w.get("genres"):
            d["genres"] = [str(g)[:40] for g in w["genres"][:6]]
        out.append(d)
    return out


def activity_push(uid):
    now = activity_entries(uid)
    sig = json.dumps([[d["title"], d["show"], d.get("season"), d.get("episode"), d["paused"]] for d in now])
    t = time.time()
    last = activity_sent.get(uid)
    if last and last[0] == sig and (not now or t - last[1] < ACTIVITY_EVERY):
        return
    activity_sent[uid] = (sig, t)
    threading.Thread(target=activity_send, args=(uid, now), daemon=True).start()


def activity_send(uid, now):
    cred = server_cred()
    if not cred:
        return
    try:
        cid = cloud_id_of(uid)
        if cid:
            accounts.call("POST", "/server/activity", {"user": cid, "now": now}, cred["secret"])
    except Exception:
        activity_sent.pop(uid, None)            # si riprova al prossimo giro
