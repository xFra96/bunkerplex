"""I sottotitoli da Internet (Subdl e OpenSubtitles): cercarli, sceglierli, scaricarli."""
import asyncio
import concurrent.futures
import contextvars
import gzip
import io
import json
import math
import os
import re
import struct
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
import zlib
from pathlib import Path

from fastapi import HTTPException, Request

import accounts
from accounts import CURRENT
from base import app, config, config_lock, db, read_json, save_config, SUBS_DIR
from utenti import cloud_id_of, put_user_setting, server_cred, user_setting
from video import LANGS
from catalogo import get_item, get_show
from scansione import subs_rejected, tmdb_shared_refresh
from streaming import shift_vtt, TS, ts_sec

# Nessuno deve crearsi una chiave: il servizio account passa a ogni server le
# chiavi comuni (segreti SUBDL_KEY e OPENSUBTITLES_KEY del Worker, insieme a
# quella TMDB). Subdl (piano gratuito): 2000 ricerche e 50 download al giorno in
# tutto, con la chiave; OpenSubtitles senza account: 5 download al giorno per casa.
# Chi vuole puo' ancora mettere un proprio account OpenSubtitles (piu' download).
# Il sottotitolo scelto finisce in data/subs/<id>/<lingua>.srt e da li' lo vedono
# tutti i dispositivi (e gli amici).
FORCED_RE = re.compile(r"forced|forzat|foreign.?parts", re.I)
# I risultati di Subdl non hanno un numero: se ne fa uno (le app mandano file_id come
# numero) e si ricorda a cosa corrisponde, fino al download.
SUBDL_BASE_ID = 9_000_000_000_000
subs_refs = {}                     # file_id -> {"src", "url", "forced", "at"} (anche OpenSubtitles)
subs_refs_lock = threading.Lock()
subs_shared_asked = [0.0]          # ultima volta che si sono chieste le chiavi comuni
SUBS_NAMES = {"subdl": "Subdl", "opensubtitles": "OpenSubtitles"}


class SubsError(Exception):
    pass


class SubsOver(SubsError):
    """Quella fonte per oggi ha finito: si prova con l'altra."""


def subs_available():
    return bool(subdl_key() or os_conf()["key"])


def subs_norm(name):
    """Nome di file/release ridotto all'osso, per capire se e' proprio questa versione."""
    name = re.sub(r"\.(mkv|mp4|avi|m4v|ts|srt|sub|zip)$", "", (name or "").lower())
    return re.sub(r"[^a-z0-9]+", "", name)


def subs_remember(fid, src, url="", forced=False, episode=None, title=""):
    with subs_refs_lock:
        if len(subs_refs) > 5000:            # si tengono solo le ricerche recenti
            for k in sorted(subs_refs, key=lambda k: subs_refs[k]["at"])[:2500]:
                subs_refs.pop(k, None)
        subs_refs[fid] = {"src": src, "url": url, "forced": forced, "episode": episode, "title": title,
                         "at": time.time()}


# ---- Che episodio e' ---------------------------------------------------------------
TVMAZE = "https://api.tvmaze.com"
tvmaze_cache = {}                     # imdb della serie -> (quando, [(stagione, puntata, data, titolo)])


def tvmaze_episodes(imdb):
    """Puntate della serie su TVmaze (titoli inglesi e date), ricordate un giorno."""
    hit = tvmaze_cache.get(imdb)
    if hit and time.time() - hit[0] < 86400:
        return hit[1]
    try:
        def get(url):
            req = urllib.request.Request(url, headers={"User-Agent": OS_UA, "Accept": "application/json"})
            with urllib.request.urlopen(req, timeout=10) as resp:
                return json.load(resp)
        sid = get(f"{TVMAZE}/lookup/shows?imdb={urllib.parse.quote(imdb)}")["id"]
        eps = [(e["season"], e["number"], e.get("airdate") or "", e.get("name") or "")
               for e in get(f"{TVMAZE}/shows/{int(sid)}/episodes") if e.get("season") and e.get("number")]
    except Exception:
        return hit[1] if hit else []
    tvmaze_cache[imdb] = (time.time(), eps)
    return eps


def subs_episode(r, show):
    """Con quali numeri cercare la puntata e come si chiama. I siti di sottotitoli non
    numerano tutti allo stesso modo: TMDB (e Subdl) contano lo speciale di Natale di
    The Office (3x10) come una puntata, altri come due, e da li' in poi sono sfasati di
    uno. Si cerca con tutti e due i numeri; il titolo inglese (da TVmaze, puntata uscita
    lo stesso giorno) dice poi quali risultati sono davvero di questa puntata.
    Torna ([(stagione, puntata), ...], titolo, titoli delle altre puntate)."""
    s, e = r["season"] or 0, r["episode"] or 0
    day = str((r["released"] if "released" in r.keys() else "") or "")[:10]
    if not day or not show or not show["imdb_id"]:
        return [(s, e)], "", []
    eps = tvmaze_episodes(show["imdb_id"])
    same = sorted(x for x in eps if x[2] == day)
    # Piu' di due lo stesso giorno (stagione uscita tutta insieme): la data non basta
    if not same or len(same) > 2:
        return [(s, e)], "", []
    mine = next((x for x in same if (x[0], x[1]) == (s, e)), same[0])
    nums = [(s, e)] + ([(mine[0], mine[1])] if (mine[0], mine[1]) != (s, e) else [])
    title = re.sub(r"\s*\(\d\)$", "", mine[3])          # «A Benihana Christmas (1)»
    others = {re.sub(r"\s*\(\d\)$", "", x[3]) for x in eps if x[0] == mine[0] and x[1] != mine[1]}
    others.discard(title)
    return nums, title, sorted(others)


def subs_title_check(release, title, others):
    """True se il nome della release ha il titolo della puntata, False se ha quello di
    un'altra, None se non lo dice."""
    rel = subs_norm(release)
    def has(t):
        t = subs_norm(t)
        return len(t) >= 5 and t in rel
    if title and has(title):
        return True
    if any(has(t) for t in others):
        return False
    return None


# ---- OpenSubtitles -----------------------------------------------------------------
OS_API = "https://api.opensubtitles.com/api/v1"
OS_UA = "BunkerPlex v1.0"
OS_LANGS = ["it", "en", "es", "fr", "de"]
os_sessions = {}                   # nome utente OpenSubtitles -> {token, base, at}
os_lock = threading.Lock()


def os_own_conf():
    """Chiave e account OpenSubtitles propri: dell'account che fa la richiesta o del PC."""
    u = CURRENT.get()
    c = (user_setting(u["id"], "opensubtitles") if u else None) or config.get("opensubtitles") or {}
    return {"key": (c.get("key") or os.environ.get("OPENSUBTITLES_API_KEY", "")).strip(),
            "user": (c.get("user") or "").strip(), "password": c.get("password") or ""}


def os_conf():
    """La chiave propria se c'e', se no quella comune del servizio (download senza account)."""
    c = os_own_conf()
    if not c["key"]:          # anche un account senza chiave propria va bene con quella comune
        c["key"] = (config.get("os_shared") or "").strip()
    return c


def os_call(method, path, params=None, body=None, conf=None, token="", base=""):
    conf = conf or os_conf()
    if not conf["key"]:
        raise SubsError("OpenSubtitles non è disponibile in questo momento")
    url = (f"https://{base}/api/v1" if base else OS_API) + path
    if params:   # OpenSubtitles vuole i parametri in ordine alfabetico (se no reindirizza)
        url += "?" + urllib.parse.urlencode(sorted((k, str(v)) for k, v in params.items()))
    headers = {"Api-Key": conf["key"], "User-Agent": OS_UA, "Accept": "application/json"}
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    if token:
        headers["Authorization"] = "Bearer " + token
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return json.load(r)
    except urllib.error.HTTPError as ex:
        if ex.code == 406:                    # (i suoi messaggi sono in inglese)
            raise SubsOver("OpenSubtitles: download di oggi finiti, riprova domani")
        if ex.code == 429:
            raise SubsOver("OpenSubtitles: troppe richieste, riprova tra poco")
        try:
            detail = json.loads(ex.read().decode("utf-8", "replace"))
            msg = detail.get("message") or detail.get("error") or ""
        except Exception:
            msg = ""
        if ex.code in (401, 403):
            msg = ("chiave API o account non validi (controllali in Impostazioni)"
                   if os_own_conf()["key"] else "servizio non disponibile in questo momento")
        raise SubsError(f"OpenSubtitles: {msg or 'errore ' + str(ex.code)}")
    except Exception:
        raise SubsError("Non riesco a contattare OpenSubtitles: controlla la connessione del PC")


def os_login(conf=None, force=False):
    """Token dell'account (se ci sono nome e password), ricordato per 12 ore."""
    conf = conf or os_conf()
    if not conf["user"] or not conf["password"]:
        return "", ""
    with os_lock:
        # Un accesso per ogni account OpenSubtitles (sullo stesso PC ce ne possono essere piu')
        sess = os_sessions.setdefault(conf["user"].lower(), {"token": "", "base": "", "at": 0.0})
        if not force and sess["token"] and time.time() - sess["at"] < 12 * 3600:
            return sess["token"], sess["base"]
        res = os_call("POST", "/login", body={"username": conf["user"], "password": conf["password"]}, conf=conf)
        base = (res.get("base_url") or "").strip().strip("/")
        base = re.sub(r"^https?://", "", base).split("/")[0]
        sess.update(token=res.get("token") or "", base=base, at=time.time())
        return sess["token"], sess["base"]


def os_hash(path):
    """Impronta di OpenSubtitles: dimensione + somma dei primi e ultimi 64 KB."""
    try:
        size = os.path.getsize(path)
        if size < 65536 * 2:
            return ""
        h = size
        with open(path, "rb") as f:
            for at in (0, size - 65536):
                f.seek(at)
                for (v,) in struct.iter_unpack("<Q", f.read(65536)):
                    h = (h + v) & 0xFFFFFFFFFFFFFFFF
        return f"{h:016x}"
    except OSError:
        return ""


def os_lang(code):
    code = (code or "").lower()
    return {"pt-pt": "pt", "pt-br": "pt", "ze": "zh", "zh-cn": "zh", "zh-tw": "zh"}.get(code, code)[:3]


def os_search(r, show, want):
    """Sottotitoli su OpenSubtitles (prima quelli fatti per questo file, dall'impronta)."""
    params = {"languages": ",".join(sorted(want))}
    if r["kind"] == "episode":
        if show and show["tmdb_id"]:
            params["parent_tmdb_id"] = show["tmdb_id"]
        else:
            params["query"] = (show["title"] if show else r["title"]) or Path(r["path"]).stem
        params["season_number"] = r["season"] or 0
        params["episode_number"] = r["episode"] or 0
    elif r["tmdb_id"]:
        params["tmdb_id"] = r["tmdb_id"]
    else:
        params["query"] = r["title"] or Path(r["path"]).stem
        if r["year"]:
            params["year"] = r["year"]
    mh = os_hash(r["path"])
    found = os_call("GET", "/subtitles", dict(params, moviehash=mh) if mh else params).get("data") or []
    if not found and mh:
        found = os_call("GET", "/subtitles", params).get("data") or []
    out = []
    for s in found:
        a = s.get("attributes") or {}
        files = a.get("files") or []
        if not files or not files[0].get("file_id"):
            continue
        lang = os_lang(a.get("language"))
        forced = bool(a.get("foreign_parts_only")) or bool(FORCED_RE.search(a.get("release") or ""))
        subs_remember(files[0]["file_id"], "opensubtitles", forced=forced)
        out.append({
            "file_id": files[0]["file_id"], "lang": lang, "src": "opensubtitles", "forced": forced,
            "release": (a.get("release") or files[0].get("file_name") or "").strip()[:120],
            "downloads": a.get("download_count") or 0,
            "match": bool(a.get("moviehash_match")),
            "hi": bool(a.get("hearing_impaired")),
            "machine": bool(a.get("machine_translated") or a.get("ai_translated")),
            "trusted": bool(a.get("from_trusted"))})
    return out


def subs_fetch_os(file_id):
    """Testo del sottotitolo da OpenSubtitles (e quanti download restano oggi)."""
    conf = os_conf()
    token, base = os_login(conf)
    try:
        res = os_call("POST", "/download", body={"file_id": file_id}, conf=conf, token=token, base=base)
    except SubsError as ex:
        if not token or isinstance(ex, SubsOver):
            raise
        token, base = os_login(conf, force=True)    # token scaduto: si rientra una volta
        res = os_call("POST", "/download", body={"file_id": file_id}, conf=conf, token=token, base=base)
    link = res.get("link")
    if not link or not link.startswith("https://"):
        raise SubsError("OpenSubtitles: " + (res.get("message") or "download non riuscito"))
    try:
        req = urllib.request.Request(link, headers={"User-Agent": OS_UA})
        with urllib.request.urlopen(req, timeout=30) as resp:
            raw = resp.read(5_000_000)
    except Exception:
        raise SubsError("Il file del sottotitolo non è arrivato: riprova")
    if raw[:2] == b"\x1f\x8b":
        try:
            raw = gzip.decompress(raw)
        except Exception:
            raise SubsError("Il file scaricato è rovinato: riprova")
    return raw, res.get("remaining")


@app.post("/api/settings/opensubtitles")
async def save_opensubtitles(request: Request):
    """Salva chiave (e, se ci sono, nome e password) dopo averle provate."""
    body = await read_json(request)
    old = os_own_conf()
    shared = (config.get("os_shared") or "").strip()
    conf = {"key": (body.get("key") or "").strip() or old["key"],
            "user": (body.get("user") or "").strip(),
            "password": body.get("password") or ""}
    if body.get("remove"):
        conf = {"key": "", "user": "", "password": ""}
    elif not conf["key"] and not shared:
        raise HTTPException(400, "Incolla la chiave API di OpenSubtitles")
    elif not conf["key"] and not conf["user"]:
        raise HTTPException(400, "Scrivi nome utente e password del tuo account OpenSubtitles")
    elif conf["user"] and not conf["password"] and conf["user"] == old["user"]:
        conf["password"] = old["password"]      # nome invariato e password lasciata vuota: si tiene
    if not body.get("remove"):
        # Senza chiave propria l'account si prova (e poi si usa) con la chiave comune
        test = dict(conf, key=conf["key"] or shared)
        try:
            if test["user"] and test["password"]:
                await asyncio.to_thread(os_login, test, True)
            else:
                await asyncio.to_thread(os_call, "GET", "/infos/formats", None, None, test)
        except SubsError as ex:
            raise HTTPException(400, str(ex))
    u = CURRENT.get()
    if u is not None:             # nell'account: arriva su tutti i PC dove entri
        put_user_setting(u["id"], "opensubtitles", conf)
    else:
        with config_lock:
            config["opensubtitles"] = conf
            save_config()
    with os_lock:
        if conf["user"]:
            os_sessions.pop(conf["user"].lower(), None)
    return {"ok": True}


# ---- Subdl -------------------------------------------------------------------------
SUBDL_API = "https://api.subdl.com/api/v1/subtitles"
SUBDL_DL = "https://dl.subdl.com"


def subdl_key():
    return (os.environ.get("SUBDL_API_KEY", "") or config.get("subdl_shared") or "").strip()


def subdl_call(params):
    key = subdl_key()
    if not key:
        raise SubsError("Subdl non è disponibile in questo momento")
    q = dict(params, api_key=key, subs_per_page=30)
    req = urllib.request.Request(SUBDL_API + "?" + urllib.parse.urlencode(q),
                                 headers={"User-Agent": OS_UA, "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            res = json.load(resp)
    except urllib.error.HTTPError as ex:
        if ex.code == 429:
            raise SubsOver("Subdl: troppe ricerche oggi, riprova più tardi")
        raise SubsError(f"Subdl: errore {ex.code}")
    except Exception:
        raise SubsError("Non riesco a contattare Subdl: controlla la connessione del PC")
    if not isinstance(res, dict):
        return []
    if res.get("status") is False:
        err = str(res.get("error") or "")
        if "find" in err.lower() or "not found" in err.lower():
            return []                      # «can't find movie or tv»: niente, non e' un errore
        raise SubsError("Subdl: " + (err[:120] or "ricerca non riuscita"))
    return res.get("subtitles") or []


def subdl_search(r, show, want):
    """Sottotitoli su Subdl, dall'id TMDB/IMDb (o dal titolo) e dalla puntata."""
    base = {"languages": ",".join(l.upper() for l in want)}
    ep = r["kind"] == "episode"
    src = show if ep and show else r
    if src["imdb_id"]:
        base["imdb_id"] = src["imdb_id"]
    elif src["tmdb_id"]:
        base["tmdb_id"] = src["tmdb_id"]
    else:
        base["film_name"] = re.sub(r"""[<>{}\[\]'"`´’;\\/]""", " ",
                                   (src["original_title"] or src["title"] or Path(r["path"]).stem)).strip()
        if not ep and r["year"]:
            base["year"] = r["year"]
    if ep:
        base.update(type="tv", season_number=r["season"] or 0, episode_number=r["episode"] or 0)
    else:
        base["type"] = "movie"
    items = subdl_call(base)
    mine = subs_norm(Path(r["path"]).name)
    out = []
    for it in items:
        # Il link arriva con la chiave dentro: la si toglie, al download va nell'intestazione
        url = str(it.get("url") or "").split("?")[0]
        if not re.fullmatch(r"/subtitle/[\w\-]+\.zip", url):
            continue
        if ep:
            # Pacchetti di stagione: si apre lo zip e si prende la puntata (subs_fetch_subdl)
            if str(it.get("season") or r["season"] or 0) != str(r["season"] or 0):
                continue
            if not it.get("full_season") and str(it.get("episode") or "") not in ("", str(r["episode"])):
                continue
        lang = os_lang(str(it.get("language") or it.get("lang") or ""))[:2]
        if lang not in want:
            continue
        releases = [x for x in (it.get("releases") or []) if isinstance(x, str)]
        release = (it.get("release_name") or (releases[0] if releases else "") or it.get("name") or "")
        fid = SUBDL_BASE_ID + (zlib.crc32(url.encode()) & 0xFFFFFFFF)
        forced = bool(FORCED_RE.search(" ".join([str(release), str(it.get("name") or "")] + releases)))
        # Nei pacchetti la puntata si cerca col titolo, se no col numero della libreria
        subs_remember(fid, "subdl", url, forced, r.get("pack_episode", r["episode"]) if ep else None,
                      r.get("ep_title") or "")
        out.append({
            "file_id": fid, "lang": lang, "src": "subdl", "forced": forced,
            "pack": bool(ep and it.get("full_season")),
            "release": str(release).strip()[:120], "downloads": 0,
            "match": bool(mine) and any(subs_norm(x) == mine for x in releases + [release]),
            "hi": bool(it.get("hi")), "machine": bool(it.get("ai_translated")), "trusted": False})
    return out


def subs_fetch_subdl(ref, episode=None, title=""):
    """Testo del sottotitolo da Subdl: arriva in uno zip, si prende il .srt giusto."""
    try:
        # Senza chiave Subdl non da' piu' i file: si scarica con quella comune
        req = urllib.request.Request(SUBDL_DL + ref["url"],
                                     headers={"User-Agent": OS_UA, "x-api-key": subdl_key()})
        with urllib.request.urlopen(req, timeout=30) as resp:
            raw = resp.read(20_000_000)
    except urllib.error.HTTPError as ex:
        if ex.code in (402, 403, 429):
            raise SubsOver("Subdl: download di oggi finiti, riprova domani")
        raise SubsError("Il file del sottotitolo non è arrivato: riprova")
    except Exception:
        raise SubsError("Il file del sottotitolo non è arrivato: riprova")
    if raw[:4] != b"PK\x03\x04":
        if b"-->" in raw[:4000]:
            return raw                     # gia' un .srt
        raise SubsError("Questo sottotitolo è in un formato che non so aprire: scegline un altro")
    try:
        with zipfile.ZipFile(io.BytesIO(raw)) as z:
            names = [n for n in z.namelist() if n.lower().endswith((".srt", ".vtt")) and not n.endswith("/")]
            if not names:
                raise SubsError("Nello zip non c'è un sottotitolo che so leggere: scegline un altro")
            named = [n for n in names if len(subs_norm(title)) >= 5 and subs_norm(title) in subs_norm(Path(n).name)]
            if len(names) > 1 and named:
                names = named                # pacchetto di stagione: il file col titolo della puntata
            elif episode and len(names) > 1:
                # Pacchetto di stagione: il file della puntata (S01E02, 1x02, E02, Ep 2)
                pat = re.compile(rf"(?:(?<=\d)e|(?<=\d)x|(?<![a-z])ep?\.?\s?)0*{int(episode)}(?!\d)", re.I)
                names = [n for n in names if pat.search(Path(n).name)]
                if not names:
                    raise SubsError("In questo pacchetto non trovo la puntata: scegline un altro")
            names.sort(key=lambda n: -z.getinfo(n).file_size)
            return z.read(names[0])[:5_000_000]
    except zipfile.BadZipFile:
        raise SubsError("Il file scaricato è rovinato: riprova")


# ---- Quanti se ne possono ancora scaricare oggi ------------------------------------
quota_cache = {}                   # "subdl" / "os:<utente>" -> (quando, {remaining, limit, ...})
quota_lock = threading.Lock()


def quota_get(key, fetch, ttl=90, force=False):
    with quota_lock:
        hit = quota_cache.get(key)
    if hit and not force and time.time() - hit[0] < ttl:
        return hit[1]
    try:
        val = fetch()
    except Exception:
        val = hit[1] if hit else None
    with quota_lock:
        quota_cache[key] = (time.time(), val)
    return val


def quota_set(key, **kw):
    """Aggiorna il conto dopo un download, senza richiederlo al sito."""
    with quota_lock:
        hit = quota_cache.get(key)
        if hit and hit[1]:
            hit[1].update(kw)


def subdl_quota(force=False):
    """Download Subdl rimasti oggi a tutti (chiave comune): da /api/v1/me."""
    key = subdl_key()
    if not key:
        return None

    def fetch():
        req = urllib.request.Request("https://api.subdl.com/api/v1/me?" + urllib.parse.urlencode({"api_key": key}),
                                     headers={"User-Agent": OS_UA, "Accept": "application/json"})
        with urllib.request.urlopen(req, timeout=10) as resp:
            d = ((json.load(resp).get("apiAccount") or {}).get("downloads") or {})
        lim = int(d.get("limit") or 0)
        left = d.get("remaining")
        left = int(left) if left is not None else max(0, lim - int(d.get("today") or 0))
        return {"remaining": left, "limit": lim, "shared": True}
    return quota_get("subdl", fetch, force=force)


def os_quota(force=False):
    """Download OpenSubtitles rimasti oggi: dell'account proprio se c'e', se no della
    casa (senza account: 5 al giorno per indirizzo, si sa dopo il primo download)."""
    conf = os_conf()
    if not conf["key"]:
        return None
    if not (conf["user"] and conf["password"]):
        with quota_lock:
            hit = quota_cache.get("os:")
        day = time.strftime("%Y-%m-%d", time.gmtime())
        if hit and hit[1] and hit[1].get("day") == day:
            return dict(hit[1])
        return {"remaining": None, "limit": 5, "account": False}

    def fetch():
        token, base = os_login(conf)
        d = os_call("GET", "/infos/user", conf=conf, token=token, base=base).get("data") or {}
        return {"remaining": int(d.get("remaining_downloads") or 0),
                "limit": int(d.get("allowed_downloads") or 0), "account": True}
    return quota_get("os:" + conf["user"].lower(), fetch, force=force)


def subs_quota_all(force=False):
    out = {}
    for name, fn in (("subdl", subdl_quota), ("opensubtitles", os_quota)):
        q = fn(force)
        if q is not None:
            q = dict(q, name=SUBS_NAMES[name])
            q.pop("day", None)
        out[name] = q
    return out


@app.get("/api/subs-online-quota")
def subs_online_quota():
    """Quanti sottotitoli si possono ancora scaricare oggi, per sito (Impostazioni)."""
    q = subs_quota_all()
    return {"ok": True, "quota": q, "own": bool(os_own_conf()["user"] or os_own_conf()["key"])}


# ---- Cercare e scaricare -----------------------------------------------------------

@app.get("/api/subs-online/{item_id}")
def subs_online_search(item_id: int, langs: str = ""):
    """Sottotitoli disponibili su internet per questo video (Subdl e OpenSubtitles
    insieme), i piu' adatti prima."""
    con = db()
    try:
        r = get_item(con, item_id)
        show = get_show(con, r["show_id"]) if r["show_id"] else None
    finally:
        con.close()
    r = dict(r)
    nums, title, others = (subs_episode(r, show) if r["kind"] == "episode"
                           else ([(r["season"], r["episode"])], "", []))
    want = [x for x in (langs or ",".join(OS_LANGS[:2])).lower().split(",") if x in OS_LANGS] or OS_LANGS[:2]
    # Chiave comune Subdl non ancora arrivata (si chiede ogni 6 ore): la si chiede adesso,
    # al massimo ogni 10 minuti, cosi' una chiave nuova vale subito
    if not subdl_key() and time.time() - subs_shared_asked[0] > 600:
        subs_shared_asked[0] = time.time()
        tmdb_shared_refresh()
    jobs = []
    if subdl_key():
        jobs.append(subdl_search)
    if os_conf()["key"]:
        jobs.append(os_search)
    if not jobs:
        return {"ok": False, "error": "Sottotitoli da internet non disponibili in questo momento: riprova più tardi"}
    out, errors, sources = [], [], []
    quota = {}
    with concurrent.futures.ThreadPoolExecutor(len(jobs) + 1) as ex:
        # Ogni ricerca col contesto di chi chiede (CURRENT): l'account OpenSubtitles e' suo
        qf = ex.submit(contextvars.copy_context().run, subs_quota_all)
        futs = [(j, ex.submit(contextvars.copy_context().run, j,
                              dict(r, season=n[0], episode=n[1], pack_episode=r["episode"], ep_title=title),
                              show, want))
                for j in jobs for n in nums]
        seen = set()
        for j in jobs:
            src = "subdl" if j is subdl_search else "opensubtitles"
            st = {"src": src, "name": SUBS_NAMES[src], "ok": True, "error": "", "count": 0}
            for jj, fut in futs:
                if jj is not j:
                    continue
                try:
                    for x in fut.result():
                        if x["file_id"] not in seen:     # stesso risultato con tutti e due i numeri
                            seen.add(x["file_id"])
                            st["count"] += 1
                            out.append(x)
                except SubsError as e:
                    st.update(ok=False, error=str(e))
                    errors.append(str(e))
                except Exception as e:           # una fonte rotta non deve fermare l'altra
                    print("Sottotitoli da internet:", repr(e), flush=True)
                    st.update(ok=False, error="Ricerca non riuscita")
                    errors.append("Ricerca non riuscita")
            if st["count"]:
                st.update(ok=True, error="")
            sources.append(st)
        try:
            quota = qf.result()
        except Exception:
            quota = {}
    for st in sources:
        q = quota.get(st["src"]) or {}
        st["remaining"], st["limit"] = q.get("remaining"), q.get("limit")
        st["account"] = bool(q.get("account"))
    # Subdl senza download rimasti oggi: i suoi risultati non si possono prendere
    if (quota.get("subdl") or {}).get("remaining") == 0:
        out = [x for x in out if x["src"] != "subdl"]
        for st in sources:
            if st["src"] == "subdl":
                st.update(ok=False, error="Subdl: download di oggi finiti per tutti")
                errors.append(st["error"])
    # Il titolo nel nome della release dice di che puntata e': via quelli di un'altra,
    # e quelli scartati dal confronto con l'audio
    with subs_refs_lock:
        bad = subs_rejected.get(item_id, set())
    for x in out:
        x["title_ok"] = subs_title_check(x["release"], title, others) if title else None
    out = [x for x in out if x["title_ok"] is not False and x["file_id"] not in bad]
    if not out and errors:
        return {"ok": False, "error": errors[0], "sources": sources}
    for x in out:
        x["language"] = LANGS.get(x["lang"], x["lang"].upper()) + (" · forzati" if x["forced"] else "")
        x["source"] = SUBS_NAMES[x["src"]]
        x["downloads_known"] = x["src"] == "opensubtitles"
        if x["forced"] and not FORCED_RE.search(x["release"]):
            x["release"] = ("Forzati · " + x["release"])[:120]   # le app mostrano la release
    # Lingua scelta (italiano prima), i forzati (solo cartelli e parti in altra lingua)
    # dopo i completi, poi dai piu' scaricati ai meno (Subdl non dice quanti: in fondo)
    order = {l: i for i, l in enumerate(want)}
    out.sort(key=lambda x: (order.get(x["lang"], 99), x["forced"], not x["title_ok"],
                            -(x["downloads"] if x["downloads_known"] else -1),
                            not x["match"], x["machine"], x.get("pack", False)))
    out = out[:50]
    # Quelli gia' scaricati per questo video: segnati «in uso», per cambiarli con un altro
    used = online_meta(item_id)
    for x in out:
        slot = x["lang"] + (".forced" if x["forced"] else "")
        x["current"] = (used.get(slot) or {}).get("file_id") == x["file_id"]
    return {"ok": True, "results": out, "langs": want, "sources": sources,
            "downloaded": sorted({k.split(".")[0] for k in used})}


def subs_use_shared():
    """Con la chiave Subdl comune (50 download al giorno per tutti) il servizio account
    conta i download di ogni account: al massimo 10 al giorno, poi si usa OpenSubtitles.
    Con una chiave propria (SUBDL_API_KEY) non si conta niente."""
    if os.environ.get("SUBDL_API_KEY", "").strip():
        return
    cred = server_cred()
    if not cred:
        return
    u = CURRENT.get()
    uid = cloud_id_of(u["id"]) if u else None
    try:
        accounts.call("POST", "/server/subs-use", {"user": uid}, cred["secret"], 8)
    except accounts.CloudError as ex:
        if ex.status == 429:
            raise SubsOver(ex.detail)
    except accounts.CloudOffline:
        pass                           # servizio non raggiungibile: si scarica lo stesso


SUBS_STEP = 0.5          # secondi per finestra nel confronto sottotitolo / audio
SUBS_MIN_MATCH = 0.25    # sotto questa somiglianza il sottotitolo e' di un altro video


def voice_levels(path, length=1200):
    """Volume della voce (300-3400 Hz) ogni mezzo secondo, nei primi 20 minuti di audio."""
    n = int(8000 * SUBS_STEP)
    cmd = ["nice", "-n", "10", "ffmpeg", "-hide_banner", "-nostdin", "-v", "error", "-t", str(length),
           "-i", str(path), "-map", "0:a:0", "-vn", "-sn", "-dn", "-ac", "1",
           "-af", f"aresample=8000,highpass=f=300,lowpass=f=3400,asetnsamples=n={n}:p=0,astats=metadata=1:reset=1,"
                  "ametadata=mode=print:key=lavfi.astats.Overall.RMS_level:file=-",
           "-f", "null", "-"]
    if not hasattr(os, "nice"):
        cmd = cmd[3:]
    try:
        out = subprocess.run(cmd, capture_output=True, timeout=180).stdout.decode("utf-8", "replace")
    except Exception:
        return []
    vals = []
    for m in re.finditer(r"RMS_level=(\S+)", out):
        try:
            v = float(m.group(1))
        except ValueError:
            v = -90.0
        vals.append(max(-60.0, v if math.isfinite(v) else -60.0))
    return vals


def subs_audio_match(levels, text):
    """Quanto i momenti con un sottotitolo coincidono con quelli in cui si parla
    (correlazione, con uno spostamento fino a 20 s per sottotitoli un po' fuori tempo).
    Torna (somiglianza, secondi di cui ritardare il sottotitolo), o None se non si puo'
    dire (audio non letto, troppo poco testo)."""
    n = len(levels)
    if n < 240:
        return None
    on = [0.0] * n
    cues = 0
    for line in text.split("\n"):
        times = TS.findall(line) if "-->" in line else []
        if len(times) < 2:
            continue
        t0, t1 = ts_sec(*times[0]), ts_sec(*times[1])
        if t0 >= n * SUBS_STEP:
            continue
        cues += 1
        for i in range(int(t0 / SUBS_STEP), min(n, math.ceil(t1 / SUBS_STEP))):
            on[i] = 1.0
    if cues < 30:
        return None
    best, shift = -1.0, 0.0
    for k in range(-int(20 / SUBS_STEP), int(20 / SUBS_STEP) + 1):
        xs = levels[max(0, k):n + min(0, k)]
        ys = on[max(0, -k):n - max(0, k)]
        m = len(xs)
        mx, my = sum(xs) / m, sum(ys) / m
        sxy = sum((x - mx) * (y - my) for x, y in zip(xs, ys))
        sxx = sum((x - mx) ** 2 for x in xs)
        syy = sum((y - my) ** 2 for y in ys)
        if sxx and syy and sxy / math.sqrt(sxx * syy) > best:
            best, shift = sxy / math.sqrt(sxx * syy), k * SUBS_STEP
    return best, shift


def online_meta(item_id):
    """Lingua -> {file_id, release} dei sottotitoli scaricati per questo video."""
    out = {}
    try:
        for f in (SUBS_DIR / str(int(item_id))).glob("*.json"):
            try:
                m = json.loads(f.read_text("utf-8"))
            except (OSError, ValueError):
                continue
            if isinstance(m, dict):
                out[f.stem] = m
    except OSError:
        pass
    return out


def subs_slot_files(folder, slot):
    """I file di un posto (it = completi, it.forced = forzati): sottotitolo e scheda."""
    try:
        return [f for f in folder.iterdir()
                if f.name.startswith(slot + ".") and f.name[len(slot) + 1:] in ("srt", "vtt", "json")]
    except OSError:
        return []


def subs_download(item_id, path, file_id, lang, release, levels=None):
    """Scarica un sottotitolo, lo controlla con l'audio e lo mette tra quelli del video
    (al posto di quello gia' scaricato nella stessa lingua). Torna (download rimasti, posto,
    somiglianza con l'audio o None). levels: volume della voce, se gia' misurato."""
    with subs_refs_lock:
        ref = subs_refs.get(file_id)
    # I forzati stanno accanto ai completi della stessa lingua (it.srt e it.forced.srt)
    slot = lang + (".forced" if ref and ref.get("forced") else "")
    remaining = None
    if file_id >= SUBDL_BASE_ID:
        if not ref:
            raise SubsError("Rifai la ricerca e scegli di nuovo il sottotitolo")
        subs_use_shared()
        raw = subs_fetch_subdl(ref, ref.get("episode"), ref.get("title"))
        q = subdl_quota(force=True)
        remaining = q.get("remaining") if q else None
    else:
        raw, remaining = subs_fetch_os(file_id)
        if isinstance(remaining, int):
            conf = os_conf()
            if conf["user"] and conf["password"]:
                quota_set("os:" + conf["user"].lower(), remaining=remaining)
            else:
                with quota_lock:
                    quota_cache["os:"] = (time.time(), {"remaining": remaining, "limit": 5, "account": False,
                                                        "day": time.strftime("%Y-%m-%d", time.gmtime())})
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        text = raw.decode("cp1252", errors="replace")
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    if "-->" not in text:
        raise SubsError("Il file scaricato non sembra un sottotitolo")
    # I siti a volte mettono sotto una puntata il sottotitolo di un'altra:
    # si confronta coi momenti in cui si parla, e se non combacia non si tiene
    check = subs_audio_match(voice_levels(path) if levels is None else levels, text)
    score = None
    if check:
        score, shift = check
        print(f"Sottotitolo {file_id} «{release}» per {item_id}: somiglianza {score:.2f}, "
              f"spostamento {shift:+.1f} s", flush=True)
        if score < SUBS_MIN_MATCH:
            with subs_refs_lock:
                subs_rejected.setdefault(item_id, set()).add(file_id)
            raise SubsError("Questo sottotitolo non combacia con l'audio: è di un'altra versione "
                            "dell'episodio (scene diverse) o è fuori tempo. Scegline un altro")
        if abs(shift) >= 1:              # un po' in anticipo o in ritardo: lo si rimette a tempo
            text = shift_vtt(text, -shift)
            if not text.lstrip().startswith("WEBVTT"):
                text = re.sub(r"(\d{2}:\d{2}:\d{2})\.(\d{3})", r"\1,\2", text)
    ext = ".vtt" if text.lstrip().startswith("WEBVTT") else ".srt"
    folder = SUBS_DIR / str(item_id)
    folder.mkdir(parents=True, exist_ok=True)
    tmp = folder / (slot + ext + ".tmp")
    tmp.write_text(text, "utf-8")
    for old in subs_slot_files(folder, slot):      # (solo adesso: col disco pieno resta quello di prima)
        old.unlink()
    os.replace(tmp, folder / (slot + ext))
    (folder / (slot + ".json")).write_text(
        json.dumps({"file_id": file_id, "release": release}), "utf-8")
    return remaining, slot, score


SUBS_AUTO_TRIES = 4      # download al massimo per trovare da soli quello giusto


def subs_auto(item_id, path, lang):
    """Il sottotitolo migliore in questa lingua, scelto da solo: dai risultati piu' adatti
    (fatti per questo file, col titolo della puntata, i piu' scaricati) si scarica il primo
    che combacia con l'audio. Torna (download rimasti, posto, file_id, fonte)."""
    found = subs_online_search(item_id, lang)
    if not found.get("ok"):
        raise SubsError(found.get("error") or "Ricerca non riuscita")
    pool = [x for x in found["results"] if x["lang"] == lang and not x["forced"] and not x["current"]]
    if not pool:
        raise SubsError("Nessun sottotitolo trovato in questa lingua")
    pool.sort(key=lambda x: (not x["match"], not x["title_ok"]))   # l'ordine della ricerca resta sotto
    levels = voice_levels(path)
    last, tries, over = None, 0, set()
    for x in pool:
        if x["source"] in over:
            continue
        try:
            remaining, slot, _ = subs_download(item_id, path, x["file_id"], lang, x["release"], levels)
            return remaining, slot, x["file_id"], x["source"]
        except SubsOver as ex:
            last = ex
            over.add(x["source"])
        except SubsError as ex:
            last, tries = ex, tries + 1
            if tries == SUBS_AUTO_TRIES:
                break
    raise SubsError("Non ho trovato un sottotitolo che combaci con questo video: "
                    "scegline uno dall'elenco" if last is None or "combacia" in str(last) else str(last))
