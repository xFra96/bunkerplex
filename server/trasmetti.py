"""«Guarda su»: TV DLNA (Samsung, LG...) e Chromecast, senza app (il protocollo: cast.py)."""
import asyncio
import ipaddress
import mimetypes
import os
import re
from pathlib import Path

from fastapi import HTTPException, Request
from fastapi.responses import Response

import cast
import tvinstall
from accounts import CURRENT
from base import app, db, img_url, in_thread, MIME, read_json
from dischi import missing_file
from catalogo import file_info, get_item, get_show, get_video, next_episode, subtitle_files
from streaming import audio_tracks, first_audio, guest_cap_height, guest_over_cap, real_start, run_transcode, stream, subs
from sottotitoli import esub_label, esub_wanted, esubs_file
from guardare import play_info, save_progress
from indirizzi import private_ip
from accesso import home_client

cast_host = {"h": ""}                 # l'ultimo indirizzo di casa con cui e' stata aperta la pagina
CAST_NO_DTS = ("dts", "truehd", "mlp")   # audio che le TV di oggi non leggono piu' (Samsung dal 2018)
CAST_AWAY_WAIT = 6                    # secondi prima di dire «niente» a una TV che non e' di casa (il player aspetta 8)


def tmdb_art(name, w=342):
    """Locandina presa da TMDB: la TV non ha l'accesso per /api/image."""
    m = re.match(r"(w\d+|original)_(.+)$", name or "")
    return f"https://image.tmdb.org/t/p/w{w}/{m.group(2)}" if m else ""


def number(x):
    return x if isinstance(x, int) else None


def cast_audio(tracks, want):
    """La traccia per la TV: quella scelta (il suo numero) o, nell'episodio dopo, quella che somiglia di
    piu' alla scelta fatta prima; se no quella con cui si parte sempre."""
    if isinstance(want, dict):
        same = [t for t in tracks if t["lang"] == want["lang"]]
        if same:
            return max(same, key=lambda t: (t["title"] == want["title"], t["channels"] == want["channels"]))["index"]
    elif want is not None and 0 <= want < len(tracks):
        return want
    return first_audio(tracks)


def cast_media(user, item_id, kind, audio=None):
    """audio: vedi cast_audio. In "want" la lingua scelta, se non e' quella di sempre: vale anche per
    l'episodio dopo."""
    tok = CURRENT.set(user)
    con = db()
    try:
        r = file_info(get_item(con, item_id))
        gone = missing_file(r)
        if gone:
            raise cast.CastError(gone["message"])
        show = get_show(con, r["show_id"]) if r["show_id"] else None
        title, subtitle, poster = r["title"] or "", str(r["year"] or ""), r["poster"]
        if r["kind"] == "episode":
            title = show["title"] if show else title
            subtitle = f"S{r['season']} · E{r['episode']}  {r['title'] or ''}".strip()
            poster = show["poster"] if show else None
        ext = Path(r["path"]).suffix.lower()
        vc, ac, pix = r["vcodec"] or "", r["acodec"] or "", r["pix"] or ""
        h264 = vc == "h264" and pix in ("yuv420p", "yuvj420p")
        if kind == "app":
            plan = {"mode": "direct"}      # l'app sulla TV apre il titolo col suo player, come sempre
        elif kind == "dlna":
            # Le TV leggono da sole MKV, HEVC, HDR e quasi ogni audio: il file com'e'.
            # Solo DTS e TrueHD si convertono (in AC3), lasciando il video originale.
            plan = ({"mode": "transcode", "vcopy": 1, "aout": "ac3"} if ac in CAST_NO_DTS
                    else {"mode": "direct"})
        else:
            # Chromecast: MP4/WebM con H.264 o VP9 e audio AAC; il resto si converte
            ok = (ext in (".mp4", ".m4v", ".webm") and (h264 or vc in ("vp8", "vp9"))
                  and ac in ("aac", "mp3", "opus", "vorbis", ""))
            plan = {"mode": "direct"} if ok else {"mode": "transcode", "vcopy": 1 if h264 else 0, "aout": "aac"}
        audios, subs, want = [], [], None
        if kind == "app":
            audio = 0                      # la lingua la sceglie il suo player
        else:
            # Lingue e sottotitoli tra cui scegliere dal telecomando del telefono. Una
            # lingua diversa dalla prima: la TV legge solo quella predefinita del file,
            # quindi l'audio si converte (il video resta quello originale se si puo').
            tracks = audio_tracks(r)
            audio = cast_audio(tracks, audio)
            want = tracks[audio] if audio != first_audio(tracks) else None
            audios = [a["label"] + (f" ({a['title']})" if a.get("title") else "") for a in tracks]
            subs = [x["label"] for x in play_info(con, r)["subs"]] + [esub_label(t) for t in esub_wanted(r)]
            if audio:
                plan = ({"mode": "transcode", "vcopy": 1, "aout": "ac3"} if kind == "dlna"
                        else {"mode": "transcode", "vcopy": 1 if h264 else 0, "aout": "aac"})
            cap = guest_cap_height(user)
            if guest_over_cap(r, cap):
                # Ospite sopra il tetto deciso da chi condivide: sempre convertito a quell'altezza
                plan = {"mode": "transcode", "vcopy": 0, "height": cap,
                        "aout": "ac3" if kind == "dlna" else "aac"}
            if plan["mode"] == "transcode":
                plan["audio"] = audio
        direct = plan["mode"] == "direct"
        nxt = next_episode(con, r)
        return {
            "title": title, "subtitle": subtitle, "duration": r["duration"] or 0,
            "size": os.path.getsize(r["path"]) if direct else 0,
            "mime": (MIME.get(ext) or mimetypes.guess_type(r["path"])[0] or "video/mp4") if direct else "video/mp4",
            "ext": ext if direct else ".mp4", "seekable": direct, "plan": plan,
            "poster": tmdb_art(poster), "poster_path": img_url(poster) or "",
            "resume": 0 if r["watched"] else float(r["position"] or 0),
            "next_title": f"S{nxt['season']} · E{nxt['episode']}" if nxt else "",
            "next_item": nxt["id"] if nxt else 0, "audios": audios, "audio": audio, "want": want, "subs": subs,
        }
    finally:
        con.close()
        CURRENT.reset(tok)


def cast_save(user, item_id, pos, dur, ended):
    tok = CURRENT.set(user)
    try:
        return save_progress(item_id, pos, dur, ended)["watched"]
    finally:
        CURRENT.reset(tok)


def cast_next(user, item_id):
    tok = CURRENT.set(user)
    con = db()
    try:
        nxt = next_episode(con, get_item(con, item_id))
        return nxt["id"] if nxt else 0
    finally:
        con.close()
        CURRENT.reset(tok)


def cast_start_at(item_id, plan, at):
    return real_start(get_video(item_id), at, plan["vcopy"], plan.get("height", 0))


def cast_subs(item_id, index, offset=0, vcopy=0, height=0):
    """Il sottotitolo numero «index» dell'elenco di cast_media: prima i file, poi le tracce dentro il video."""
    r = get_video(item_id)
    inside = index - len(subtitle_files(r["path"], item_id))
    if inside < 0:
        return subs(item_id, index, offset, vcopy, height)
    tracks = esub_wanted(r)
    if inside >= len(tracks):
        raise HTTPException(404)
    return esubs_file(item_id, tracks[inside]["n"], offset, vcopy, height)


def cast_sub_ready(item_id, index):
    try:
        return cast_subs(item_id, index).status_code == 200
    except HTTPException:
        return None


def cast_lan_ip():
    return private_ip(cast_host["h"])


def cast_note_host(request):
    host = (request.headers.get("host") or "").rsplit(":", 1)[0]
    try:
        if ipaddress.ip_address(host).is_private and not ipaddress.ip_address(host).is_loopback:
            cast_host["h"] = host
    except ValueError:
        pass


def cast_launch(ip):
    """Apre l'app BunkerPlex sulla TV Android a 'ip' (debug di rete, come per installarla):
    il cast passa sempre dall'app, come nelle app di streaming."""
    target = f"{ip}:5555"
    code, out = tvinstall.adb("connect", target, timeout=6)
    if "connected" not in out or "cannot" in out or "failed" in out:
        print(f"Trasmetti: adb non collegato a {target}: {out[-200:]}", flush=True)
        return False
    code, out = tvinstall.adb("-s", target, "shell", "pm", "path", tvinstall.PACKAGE, timeout=8)
    if "package:" not in out:
        print(f"Trasmetti: su {target} l'app non c'e' o adb non e' autorizzato: {out[-200:]}", flush=True)
        return False
    # Collegarsi accende la TV (schermo in standby): poi si apre l'app
    tvinstall.adb("-s", target, "shell", "input", "keyevent", "KEYCODE_WAKEUP", timeout=6)
    for category in ("android.intent.category.LEANBACK_LAUNCHER", "android.intent.category.LAUNCHER"):
        c, o = tvinstall.adb("-s", target, "shell", "monkey", "-p", tvinstall.PACKAGE, "-c", category, "1", timeout=12)
        if c == 0 and "No activities found" not in o and "error" not in o.lower():
            return True
    return False


cast.setup(cast_lan_ip, cast_media, cast_save, cast_next, cast_launch, cast_start_at, cast_sub_ready)


def cast_here(request, u):
    """Le TV che il server trova sono quelle della SUA rete di casa: le vede e le comanda
    solo chi e' li' (stessa rete o questo PC) ed e' di casa. Un ospite o chi arriva da
    fuori (indirizzo pubblico) non deve mai
    vedere i dispositivi del proprietario: i suoi sono nella sua rete."""
    return bool(u) and not u.get("guest") and home_client(request)


def cast_user(request):
    u = CURRENT.get()
    if not u:
        raise HTTPException(401, "Scegli chi guarda per continuare")
    if not cast_here(request, u):
        raise HTTPException(403, "Trasmettere si può solo dalla rete di casa di questo server: "
                                 "le TV che vedi sono sempre quelle di casa tua")
    return u


@app.get("/api/cast/devices")
def cast_devices(request: Request, refresh: int = 0):
    cast_note_host(request)
    cast_user(request)
    found = cast.scan(force=bool(refresh))
    return {"devices": found, "error": cast._scan["error"]}


@app.get("/api/cast/available")
def cast_available(request: Request):
    u = CURRENT.get()
    if not u:
        raise HTTPException(401, "Scegli chi guarda per continuare")
    if not cast_here(request, u):
        return {"any": False, "here": False}
    cast_note_host(request)
    # playing: le TV di casa che guardano qualcosa, il telefono propone di collegarsi
    return {"any": cast.available(), "here": True, "playing": cast.playing()}


@app.post("/api/cast/start")
async def cast_start(request: Request):
    cast_note_host(request)
    u = cast_user(request)
    body = await read_json(request)
    at = body.get("at")
    try:
        return await in_thread(cast.start, u, str(body.get("device") or ""), int(body.get("item") or 0),
                               None if at is None else float(at), number(body.get("audio")), number(body.get("sub")))
    except cast.CastError as ex:
        raise HTTPException(400, str(ex))


@app.post("/api/cast/control")
async def cast_control(request: Request):
    cast_user(request)
    body = await read_json(request)
    try:
        return await in_thread(cast.control, str(body.get("device") or ""),
                               str(body.get("action") or ""), body.get("to"))
    except cast.CastError as ex:
        raise HTTPException(400, str(ex))


@app.post("/api/cast/app/poll")
async def cast_app_poll(request: Request):
    """La TV con l'app BunkerPlex (pagine o player) si fa viva: stato e comandi."""
    u = CURRENT.get()
    if not u:
        raise HTTPException(401, "Scegli chi guarda per continuare")
    body = await read_json(request)
    # La TV di un amico (o fuori casa) non entra fra le TV di questa casa: comandi non ne avra' mai.
    # Il player Android richiama appena ha la risposta: senza aspettare chiamerebbe tre volte al secondo
    if not cast_here(request, u):
        if body.get("wait") != 0:
            await asyncio.sleep(CAST_AWAY_WAIT)
        return {"commands": [], "remotes": 0}
    # L'indirizzo nella rete di casa: lo dice l'app (dentro Docker quello della richiesta
    # puo' essere quello del PC), altrimenti quello da cui arriva la richiesta
    # Solo indirizzi della rete di casa del PC: dentro Docker la richiesta puo' arrivare
    # dalla rete interna (172.x), che e' uguale per tutte le TV e non va mai presa
    ip = ""
    for cand in (str(body.get("ip") or ""), request.client.host if request.client else ""):
        if cast.same_lan(cand, cast_lan_ip()):
            ip = cand
            break
    cmds = await cast.app_poll(body, ip=ip)
    # Quanti telefoni fanno da telecomando a questa TV: la TV mostra l'icona col numero
    cid = re.sub(r"[^A-Za-z0-9_-]", "", str(body.get("id") or ""))[:40]
    return {"commands": cmds, "remotes": cast.remotes(f"app-{cid}")}


@app.post("/api/cast/attach")
async def cast_attach(request: Request):
    """Il telefono si collega a una TV: se sta gia' guardando qualcosa, ci si aggancia."""
    u = cast_user(request)
    body = await read_json(request)
    try:
        dev = str(body.get("device") or "")
        sess = await in_thread(cast.attach, u, dev, bool(body.get("wake")))
        return {"session": sess, "device": cast.device_for(dev)}
    except cast.CastError as ex:
        raise HTTPException(400, str(ex))


@app.get("/api/cast/status")
def cast_status(request: Request, device: str = "", client: str = "", bye: int = 0):
    """Che cosa sta andando sulla TV a cui il telefono e' collegato (solo su quella: ci si collega a mano)."""
    cast_user(request)
    # Il telefono collegato a una TV lo dice a ogni controllo: la TV sa quanti telefoni ha
    if device and client:
        cast.note_remote(device, client, bool(bye))
    s = cast.session_on(device)
    return {"sessions": [s.public()] if s else []}


@app.post("/api/cast/phone")
async def cast_phone(request: Request):
    """Trasmetti dal telefono (app Android) alle TV della SUA rete: quando il server non
    e' quello di casa (server di un amico, fuori casa) le TV le trova e le comanda il
    telefono; da qui servono solo il video e i sottotitoli, con un biglietto, e i dati
    del titolo. kind: 'chromecast' (MP4/H.264/AAC, sottotitoli VTT) o 'dlna' (SRT).
    Vale per chiunque guardi questo server, ospiti compresi."""
    u = CURRENT.get()
    if not u:
        raise HTTPException(401, "Scegli chi guarda per continuare")
    body = await read_json(request)
    kind = "dlna" if body.get("kind") == "dlna" else "chromecast"
    try:
        item = int(body.get("item") or 0)
    except (TypeError, ValueError):
        item = 0
    if item <= 0:
        raise HTTPException(400, "Titolo non valido")
    try:
        media = await in_thread(cast_media, u, item, kind, number(body.get("audio")))
    except cast.CastError as ex:
        raise HTTPException(400, str(ex))
    sub = number(body.get("sub"))
    if sub is None or sub >= len(media["subs"]):
        sub = -1
    ready = sub >= 0 and await in_thread(cast_sub_ready, item, sub)
    t = cast._new_ticket(u, item, media["plan"])
    base = f"/api/cast/media/{t}/"
    plan = media.pop("plan")
    media.pop("want")
    media.update(item=item, sub_index=-1 if ready is None else sub, sub_ready=bool(ready),
                 video=base + ("video" + media["ext"] if media["seekable"] else "{start}/video.mp4"),
                 keyframe=f"/keyframe/{item}?start={{start}}&vcopy={plan.get('vcopy', 0)}&height={plan.get('height', 0)}",
                 sub=base + "sub/{sub}/{start}/sub." + ("srt" if kind == "dlna" else "vtt"))
    return media


@app.api_route("/api/cast/media/{ticket}/{rest:path}", methods=["GET", "HEAD"])
def cast_media_file(ticket: str, rest: str, request: Request):
    """Il video per la TV di «Guarda su»: aperto, ma solo con il biglietto giusto."""
    tk = cast.ticket(ticket)
    if not tk:
        raise HTTPException(404)
    sm = re.match(r"sub/(\d{1,3})/(\d{1,6})/sub\.(vtt|srt)$", rest)
    if sm:
        return cast_sub(tk, int(sm.group(1)), float(sm.group(2)), sm.group(3))
    plan = tk["plan"]
    direct = plan["mode"] == "direct"
    dlna = {"contentFeatures.dlna.org": cast.dlna_flags(direct), "transferMode.dlna.org": "Streaming"}
    if not direct and request.method == "HEAD":
        return Response(status_code=200, media_type="video/mp4", headers=dlna)
    tok = CURRENT.set(tk["user"])
    try:
        if direct:
            resp = stream(tk["item"], request)
        else:
            m = re.match(r"(\d+)/", rest)
            resp = run_transcode(tk["item"], float(m.group(1)) if m else 0.0,
                                 plan["vcopy"], plan.get("audio", 0), height=plan.get("height", 0),
                                 aout=plan["aout"])
    finally:
        CURRENT.reset(tok)
    resp.headers.update(dlna)
    resp.headers["Access-Control-Allow-Origin"] = "*"      # il Chromecast legge anche da altri siti
    return resp


def vtt_to_srt(text):
    """Da WebVTT a SRT, per le TV DLNA (le Samsung leggono solo SRT)."""
    out, n = [], 0
    for block in re.split(r"\n\s*\n", text.replace("\r\n", "\n")):
        lines = [x for x in block.strip("\n").split("\n") if x.strip()]
        at = next((i for i, x in enumerate(lines) if "-->" in x), -1)
        if at < 0:
            continue
        a, b = [t.strip().split(" ")[0] for t in lines[at].split("-->")[:2]]
        fix = lambda t: (t if t.count(":") == 2 else "00:" + t).replace(".", ",")
        n += 1
        out.append(f"{n}\n{fix(a)} --> {fix(b)}\n" + "\n".join(lines[at + 1:]))
    return "\n\n".join(out) + "\n"


def cast_sub(tk, index, offset, fmt):
    """Il sottotitolo scelto dal telecomando, per la TV senza app (aperto, col biglietto)."""
    tok = CURRENT.set(tk["user"])
    try:
        resp = cast_subs(tk["item"], index, offset, tk["plan"].get("vcopy", 0), tk["plan"].get("height", 0))
    finally:
        CURRENT.reset(tok)
    text = bytes(resp.body).decode("utf-8")
    cors = {"Access-Control-Allow-Origin": "*"}       # il Chromecast lo legge dal suo lettore web
    if fmt == "srt":
        return Response(vtt_to_srt(text), media_type="application/x-subrip; charset=utf-8", headers=cors)
    return Response(text, media_type="text/vtt; charset=utf-8", headers=cors)
