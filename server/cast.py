"""«Guarda su»: manda un video del catalogo a una TV di casa che non ha l'app
BunkerPlex: le TV con DLNA (Samsung, LG, Sony, Philips...) e i Chromecast /
Google TV. Sulla TV non si installa niente: il video lo apre il suo lettore.

Il server fa tutto: trova i dispositivi nella rete di casa, li comanda (avvia,
pausa, salta, ferma) e chiede a che punto sono, per salvare la ripresa come fa
il player e per far partire da solo l'episodio dopo.

Il server gira dentro Docker, da dove la ricerca "multicast" (SSDP, mDNS) non
esce: i dispositivi si cercano provando una per una le porte dove rispondono
(come fa tvinstall con le TV Android).

La TV prende il video da /api/cast/media/<biglietto>/...: un indirizzo aperto
(la TV non ha un accesso), ma con un biglietto casuale che vale solo per quel
video di quell'account e scade a fine visione.
"""

import html
import ipaddress
import json
import os
import re
import secrets
import socket
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from xml.etree import ElementTree as ET

KNOWN = Path(os.environ.get("DATA_DIR", "/data")) / "cast.json"

AVT = "urn:schemas-upnp-org:service:AVTransport:1"
RC = "urn:schemas-upnp-org:service:RenderingControl:1"
# Porte dove le TV DLNA espongono la descrizione del "renderer" (9197, 7676: Samsung;
# 49152-49155: la libreria UPnP piu' diffusa) e dove risponde il Chromecast (8009)
DLNA_PORTS = (9197, 7676, 49152, 49153, 49154, 49155)
DLNA_PATHS = ("/dmr", "/description.xml", "/rootDesc.xml", "/DeviceDescription.xml",
              "/upnp/desc.xml", "/desc.xml", "/dd.xml", "/")
CAST_PORT = 8009
SCAN_EVERY = 600                     # la lista si ricontrolla da sola ogni 10 minuti

_hooks = {"lan_ip": lambda: "", "media": None, "save": None, "next": None, "launch": None}
_app_ips = set()                     # indirizzi dove e' stata vista l'app BunkerPlex (TV che ce l'hanno)
_tried = {}                          # ip -> ultima volta che si e' provato ad aprire l'app (adb)
APP_WAIT = 25                        # secondi per aspettare che l'app aperta da qui si faccia viva
_devices = {}                        # id -> Dlna / Chromecast
_scan = {"at": 0.0, "running": False, "error": ""}
_scan_lock = threading.Lock()
_sessions = {}                       # id del dispositivo -> Session
_tickets = {}                        # biglietto -> {"user", "item", "plan", "at"}
_lock = threading.Lock()


class CastError(Exception):
    """Errore da mostrare cosi' com'e' (in italiano)."""


def setup(lan_ip, media, save, next_item, launch=None, start=lambda item_id, plan, at: at,
          sub_ready=lambda item_id, i: True):
    """Lo chiama trasmetti.py.
    lan_ip(): indirizzo del PC nella rete di casa.
    media(user, item_id, kind, audio=None): dati del video per quel tipo di
      dispositivo (titolo, durata, come mandarlo: file originale o conversione,
      lingue audio e sottotitoli tra cui scegliere).
    save(user, item_id, pos, dur): salva la ripresa; True se il titolo e' finito.
    next_item(user, item_id): l'episodio dopo (0 se non c'e').
    launch(ip): apre l'app BunkerPlex sulla TV a quell'indirizzo (adb); True se ci riesce.
    start(item_id, plan, at): da dove parte davvero la conversione chiesta da 'at'.
    sub_ready(item_id, i): il sottotitolo i si puo' gia' dare alla TV? False: il PC lo sta
      preparando (quelli dentro il file, la prima volta); None: non si legge."""
    _hooks.update(lan_ip=lan_ip, media=media, save=save, next=next_item, launch=launch, start=start,
                  sub_ready=sub_ready)


def _xml_text(root, name):
    for el in root.iter():
        if el.tag.rsplit("}", 1)[-1] == name:
            return (el.text or "").strip()
    return ""


def _get(url, timeout=3.0):
    req = urllib.request.Request(url, headers={"User-Agent": "BunkerPlex"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read(200_000)


# ---------------------------------------------------------------- DLNA

class Dlna:
    kind = "dlna"

    def __init__(self, ip, name, model, control, rc=""):
        self.ip, self.name, self.model, self.control = ip, name, model, control
        self.rc = rc                 # RenderingControl: il volume (non tutte le TV lo danno)
        self.id = f"dlna-{ip}"
        self.turn = 0                # cresce a ogni video mandato, a ogni salto e a ogni stop

    def label(self):
        return "TV · DLNA"

    def _soap(self, action, args=(), timeout=8.0, service=AVT, url=None):
        body = ('<?xml version="1.0" encoding="utf-8"?>'
                '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" '
                's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>'
                f'<u:{action} xmlns:u="{service}"><InstanceID>0</InstanceID>'
                + "".join(f"<{k}>{html.escape(str(v), quote=False)}</{k}>" for k, v in args)
                + f"</u:{action}></s:Body></s:Envelope>")
        req = urllib.request.Request(url or self.control, data=body.encode("utf-8"), headers={
            "Content-Type": 'text/xml; charset="utf-8"', "SOAPACTION": f'"{service}#{action}"',
            "User-Agent": "BunkerPlex"})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return ET.fromstring(r.read())
        except urllib.error.HTTPError as ex:
            try:
                why = _xml_text(ET.fromstring(ex.read()), "errorDescription")
            except Exception:
                why = ""
            raise CastError(f"La TV ha rifiutato il comando ({action}{': ' + why if why else ''})")
        except (OSError, ET.ParseError):
            raise CastError(f"«{self.name}» non risponde: è accesa?")

    def load(self, url, media, start):
        self.turn = turn = self.turn + 1
        try:
            self._soap("Stop", timeout=4)
        except CastError:
            pass                     # niente in riproduzione: va bene
        self._soap("SetAVTransportURI", [("CurrentURI", url), ("CurrentURIMetaData", didl(url, media))])
        self._soap("Play", [("Speed", "1")])
        if start > 5 and media["seekable"]:
            # Il salto funziona solo a video partito: si aspetta che la TV lo dica. Se intanto si e' passati
            # ad altro, quel punto non e' piu' del video che sta andando
            def later():
                for _ in range(40):
                    time.sleep(0.5)
                    try:
                        going = self.status()[0] == "playing"
                        if turn != self.turn:
                            return
                        if going:
                            self.seek(start)
                            return
                    except CastError:
                        pass
            threading.Thread(target=later, daemon=True).start()

    def pause(self):
        self._soap("Pause")

    def play(self):
        self._soap("Play", [("Speed", "1")])

    def seek(self, pos):
        self._soap("Seek", [("Unit", "REL_TIME"), ("Target", hms(pos))])
        self.turn += 1

    def stop(self):
        self.turn += 1
        self._soap("Stop", timeout=4)

    def status(self):
        """(stato, posizione, durata): stato = playing / paused / loading / stopped."""
        t = _xml_text(self._soap("GetTransportInfo", timeout=4), "CurrentTransportState")
        p = self._soap("GetPositionInfo", timeout=4)
        state = {"PLAYING": "playing", "PAUSED_PLAYBACK": "paused", "TRANSITIONING": "loading",
                 "STOPPED": "stopped", "NO_MEDIA_PRESENT": "stopped"}.get(t, "loading")
        return state, secs(_xml_text(p, "RelTime")), secs(_xml_text(p, "TrackDuration"))

    def volume(self, delta):
        """Alza o abbassa il volume della TV (delta in centesimi); ritorna il nuovo."""
        if not self.rc:
            raise CastError("Questa TV non lascia cambiare il volume da qui: usa il suo telecomando")
        now = _xml_text(self._soap("GetVolume", [("Channel", "Master")], 4, RC, self.rc), "CurrentVolume")
        vol = max(0, min(100, int(now or 0) + int(delta)))
        self._soap("SetVolume", [("Channel", "Master"), ("DesiredVolume", vol)], 4, RC, self.rc)
        return vol

    def close(self):
        pass


def didl(url, media):
    """La descrizione del video che le TV DLNA vogliono insieme all'indirizzo."""
    flags = "DLNA.ORG_OP=01;DLNA.ORG_CI=0" if media["seekable"] else "DLNA.ORG_OP=00;DLNA.ORG_CI=1"
    info = f"http-get:*:{media['mime']}:{flags};DLNA.ORG_FLAGS=01700000000000000000000000000000"
    size = f' size="{int(media["size"])}"' if media.get("size") else ""
    dur = f' duration="{hms(media["duration"])}.000"' if media.get("duration") else ""
    poster = (f"<upnp:albumArtURI>{html.escape(media['poster'])}</upnp:albumArtURI>"
              if media.get("poster") else "")
    # Sottotitoli: le Samsung li prendono da qui (sec:CaptionInfoEx), in SRT
    sub = media.get("sub_url") or ""
    caption = (f'<sec:CaptionInfoEx sec:type="srt">{html.escape(sub)}</sec:CaptionInfoEx>'
               f'<res protocolInfo="http-get:*:text/srt:*">{html.escape(sub)}</res>' if sub else "")
    return ('<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" '
            'xmlns:dc="http://purl.org/dc/elements/1.1/" '
            'xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/" '
            'xmlns:dlna="urn:schemas-dlna-org:metadata-1-0/" '
            'xmlns:sec="http://www.sec.co.kr/">'
            '<item id="1" parentID="0" restricted="1">'
            f"<dc:title>{html.escape(media['title'])}</dc:title>"
            "<upnp:class>object.item.videoItem.movie</upnp:class>" + poster +
            f'<res protocolInfo="{info}"{size}{dur}>{html.escape(url)}</res>' + caption +
            "</item></DIDL-Lite>")


def dlna_flags(seekable):
    """Intestazione che le TV DLNA (Samsung in testa) vogliono nella risposta del video."""
    return ("DLNA.ORG_OP=01;DLNA.ORG_CI=0" if seekable else "DLNA.ORG_OP=00;DLNA.ORG_CI=1") + \
        ";DLNA.ORG_FLAGS=01700000000000000000000000000000"


def _dlna_at(ip, port):
    """Il renderer DLNA su ip:porta, se c'e' (None se e' altro)."""
    for path in DLNA_PATHS:
        base = f"http://{ip}:{port}"
        try:
            root = ET.fromstring(_get(base + path, 2.5))
        except Exception:
            continue
        if "MediaRenderer" not in _xml_text(root, "deviceType"):
            continue
        control, rc = "", ""
        for svc in root.iter():
            if svc.tag.rsplit("}", 1)[-1] != "service":
                continue
            st = _xml_text(svc, "serviceType")
            if st.startswith("urn:schemas-upnp-org:service:AVTransport"):
                control = _xml_text(svc, "controlURL")
            elif st.startswith("urn:schemas-upnp-org:service:RenderingControl"):
                rc = _xml_text(svc, "controlURL")
        if not control:
            continue
        maker = _xml_text(root, "manufacturer")
        if "sonos" in maker.lower():       # casse: niente video
            return None
        base_url = _xml_text(root, "URLBase") or base

        def full(u):
            return urllib.parse.urljoin(base_url + "/", u) if u else ""
        return Dlna(ip, _xml_text(root, "friendlyName") or f"TV {ip}",
                    " ".join(x for x in (maker.split()[0] if maker else "", _xml_text(root, "modelName")) if x),
                    full(control), full(rc))
    return None


# ---------------------------------------------------------------- Chromecast

class Chromecast:
    kind = "chromecast"

    def __init__(self, ip, name, model, udn):
        self.ip, self.name, self.model, self.udn = ip, name, model, udn
        self.id = f"cast-{ip}"
        self._cc = None
        self._mine = set()           # come la TV chiama il nostro video: di regola col suo indirizzo

    def label(self):
        return "Chromecast"

    def _connect(self):
        if self._cc is not None:
            return self._cc
        try:
            import pychromecast
        except ImportError:
            raise CastError("Per il Chromecast serve l'ultimo aggiornamento di BunkerPlex (pacchetto mancante)")
        try:
            cc = pychromecast.get_chromecast_from_host(
                (self.ip, CAST_PORT, self.udn, self.model or None, self.name), tries=2, retry_wait=1, timeout=8)
            cc.wait(timeout=10)
        except Exception:
            raise CastError(f"«{self.name}» non risponde: è acceso?")
        self._cc = cc
        return cc

    def _media(self):
        return self._connect().media_controller

    def wake(self):
        """Collegandosi a mano: si apre il lettore sul Chromecast, che accende la TV (HDMI-CEC)."""
        cc = self._connect()
        if not cc.status or cc.status.app_id != "CC1AD845":
            cc.start_app("CC1AD845")

    def load(self, url, media, start):
        mc = self._media()
        mine = self._mine = {url}
        sub = {}
        if media.get("sub_url"):
            # Una traccia di testo sola (quella scelta), accesa subito
            sub = {"subtitles": media["sub_url"], "subtitles_lang": media.get("sub_lang") or "it",
                   "subtitles_mime": "text/vtt", "subtitle_id": 1}
        mc.play_media(url, media["mime"], title=media["title"], thumb=media.get("poster") or None,
                      current_time=start if media["seekable"] and start > 5 else None,
                      stream_type="BUFFERED" if media["seekable"] else "LIVE",
                      metadata={"metadataType": 0, "title": media["title"],
                                "subtitle": media.get("subtitle") or ""},
                      callback_function=lambda _, r: mine.update(
                          (s.get("media") or {}).get("contentId") for s in (r or {}).get("status") or []), **sub)
        mc.block_until_active(timeout=20)

    def pause(self):
        self._media().pause()

    def play(self):
        self._media().play()

    def seek(self, pos):
        self._media().seek(pos)

    def stop(self):
        try:
            self._media().stop()
        finally:
            self.close()

    def volume(self, delta):
        cc = self._connect()
        now = cc.status.volume_level if cc.status else 0.5
        try:
            return round(cc.set_volume(max(0.0, min(1.0, now + delta / 100))) * 100)
        except Exception:
            raise CastError(f"«{self.name}» non ha cambiato il volume")

    def status(self):
        if self._cc is None:
            return "stopped", 0.0, 0.0
        s = self._media().status
        if s.content_id and s.content_id not in self._mine:
            return "closed", 0.0, 0.0    # il video di qualcun altro (o ancora quello di prima, mentre il nostro si apre)
        state = {"PLAYING": "playing", "PAUSED": "paused", "BUFFERING": "loading"}.get(s.player_state, "closed")
        if s.player_state == "IDLE":     # appena caricato e non ancora partito, arrivato in fondo, o chiuso
            state = {None: "loading", "FINISHED": "stopped"}.get(s.idle_reason, "closed")
        return state, float(s.adjusted_current_time or 0), float(s.duration or 0)

    def close(self):
        if self._cc is not None:
            try:
                self._cc.disconnect(timeout=3)
            except Exception:
                pass
            self._cc = None


def _cast_at(ip):
    name, model, udn = "", "", None
    try:
        import json
        info = json.loads(_get(f"http://{ip}:8008/setup/eureka_info?params=name,device_info,ssdp_udn", 2.5))
        name = info.get("name") or ""
        model = (info.get("device_info") or {}).get("model_name") or ""
        if info.get("ssdp_udn"):
            udn = uuid.UUID(info["ssdp_udn"])
    except Exception:
        pass
    return Chromecast(ip, name or f"Chromecast {ip}", model, udn or uuid.uuid5(uuid.NAMESPACE_DNS, ip))


# ---------------------------------------------------------------- TV con l'app

class AppTv:
    """Una TV con l'app BunkerPlex: niente da cercare, si fa viva lei ogni paio di
    secondi (app_poll), dice cosa sta guardando e prende i comandi. Il video lo
    apre il player dell'app, con tutto (24 Hz, tracce, sottotitoli), e la ripresa
    la salva lui."""
    kind = "app"
    self_saving = True

    def __init__(self, cid, name):
        self.cid, self.name, self.model = cid, name, ""
        self.id = f"app-{cid}"
        self.ip = ""                 # indirizzo nella rete di casa (per riconoscerla tra i Chromecast)
        self.queue = []
        self.state = {}
        self.seen = 0.0
        self.player_seen = 0.0
        self.handed = 0.0            # quando le pagine hanno preso un titolo da aprire nel player
        self.calls = {}              # l'ultima chiamata del player e quella delle pagine (vedi app_poll)

    @property
    def online(self):
        # Le pagine e il player si fanno vivi ogni 2-3 secondi: dopo 10 di silenzio l'app
        # e' chiusa o in secondo piano (e i comandi non li prenderebbe nessuno)
        return time.time() - self.seen < 10

    def label(self):
        return "App BunkerPlex"

    def _push(self, cmd, **now):
        """now: che cosa cambia nello stato. Vale da subito, finche' la TV non dice la sua:
        se no il telecomando per un paio di secondi mostrerebbe ancora quello di prima."""
        if not self.online:
            raise CastError(f"«{self.name}» non risponde: apri BunkerPlex sulla TV")
        if cmd["cmd"] != "load":
            self.queue = [c for c in self.queue if c["cmd"] != cmd["cmd"] or cmd["cmd"] == "seek"]
        self.queue.append(cmd)
        if self.state.get("state") in ("playing", "paused"):
            self.state = {**self.state, **now}

    def load(self, url, media, start):
        self.queue = []
        self._push({"cmd": "load", "item": media["item"], "at": start if start > 5 else 0})

    def pause(self):
        self._push({"cmd": "pause"}, state="paused")

    def play(self):
        self._push({"cmd": "play"}, state="playing")

    def seek(self, pos):
        self._push({"cmd": "seek", "to": pos}, position=pos)

    def stop(self):
        self.queue = []              # il titolo che la TV non ha preso non deve partire la prossima volta che la si accende
        self._push({"cmd": "stop"})

    def volume(self, delta):
        self._push({"cmd": "volume", "by": int(delta)})
        return None

    def audio(self, i):
        self._push({"cmd": "audio", "i": int(i)}, audio=int(i))

    def sub(self, i):
        self._push({"cmd": "sub", "i": int(i)}, sub=int(i))

    def tracks(self):
        """Lingue e sottotitoli come li vede il player della TV."""
        st = self.state
        return (st.get("audios") or [], st.get("audio", 0), st.get("subs") or [], st.get("sub", -1))

    def status(self):
        if not self.online:
            raise CastError("TV non raggiungibile")
        st = self.state
        return (st.get("state") or "stopped", float(st.get("position") or 0), float(st.get("duration") or 0),
                int(st.get("item") or 0))

    def close(self):
        pass


async def app_poll(body, wait=2.0, ip=""):
    """La TV con l'app si fa viva: aggiorna cosa sta guardando e prende i comandi
    (aspettandoli fino a 'wait' secondi, cosi' arrivano subito)."""
    import asyncio
    cid = re.sub(r"[^A-Za-z0-9_-]", "", str(body.get("id") or ""))[:40]
    if not cid:
        return []
    name = str(body.get("name") or "TV").strip()[:60] or "TV"
    with _lock:
        d = _devices.get(f"app-{cid}")
        if not isinstance(d, AppTv):
            d = AppTv(cid, name)
            _devices[d.id] = d
        d.name = name
        # Vale l'ultima chiamata: quella di prima finisce a mani vuote, se no un player gia' chiuso
        # si porterebbe via il titolo mandato subito dopo
        player = body.get("source") == "player"
        call = d.calls[player] = object()
        gone = body.get("state") == "gone"
        if (gone and not player and time.time() - d.player_seen > 6
                and time.time() - d.handed > 15):     # non mentre il player si sta aprendo
            # Le pagine dell'app vanno in secondo piano (tasto Home, app chiusa): la TV
            # non ascolta piu', per aprirla di nuovo serve adb (vedi _wake_app)
            d.seen = 0.0
            return []
        if gone:
            return []
        d.seen = time.time()
        if ip and ip != d.ip:
            d.ip = ip
            if ip not in _app_ips:
                _app_ips.add(ip)
                _remember()
        if player:
            # Il player che si chiude lo dice: da li' i comandi tornano alle pagine
            d.player_seen = 0.0 if body.get("state") == "stopped" else time.time()
        # Le pagine dell'app restano vive dietro al player: conta quello che dice il player
        if player or time.time() - d.player_seen > 6:
            d.state = {"state": str(body.get("state") or "stopped"), "position": _num(body.get("position")),
                       "duration": _num(body.get("duration")), "item": int(_num(body.get("item"))),
                       # Lingue e sottotitoli del player: il telecomando sul telefono li mostra
                       "audios": _labels(body.get("audios")), "audio": int(_num(body.get("audio"))),
                       "subs": _labels(body.get("subs")), "sub": int(_num(body.get("sub")) if body.get("sub") is not None else -1),
                       "volume": None if body.get("volume") is None else int(_num(body.get("volume"))),
                       # Cosa sta guardando, detto dalla TV (serve per agganciarsi dal telefono)
                       "title": str(body.get("title") or "")[:200], "subtitle": str(body.get("subtitle") or "")[:200],
                       "poster": str(body.get("poster") or "")[:500]}
    if body.get("wait") == 0:
        return []
    end = time.time() + wait
    while True:
        with _lock:
            if d.calls[player] is not call:
                return []
            # Col player aperto i comandi sono tutti suoi (anche «apri questo titolo»);
            # senza, le pagine prendono «apri questo titolo» e aprono il player
            player_open = time.time() - d.player_seen <= 6
            if not player and not player_open and time.time() - d.handed > 15:
                # Il resto valeva per un video che e' finito: lo prenderebbe il prossimo, che si chiuderebbe da solo
                d.queue = [c for c in d.queue if c["cmd"] == "load"]
            take = [c for c in d.queue if player or (not player_open and c["cmd"] == "load")]
            if take:
                d.queue = [c for c in d.queue if c not in take]
                if not player:
                    d.handed = time.time()
                return take
        if time.time() >= end:
            return []
        await asyncio.sleep(0.2)


def _labels(v):
    return [str(x)[:80] for x in v[:40]] if isinstance(v, list) else []


def _num(v):
    try:
        return float(v or 0)
    except (TypeError, ValueError):
        return 0.0


# ---------------------------------------------------------------- ricerca

def _open(ip, port):
    try:
        with socket.create_connection((ip, port), timeout=0.4):
            return True
    except OSError:
        return False


def scan(force=False):
    """Cerca i dispositivi nella rete del PC (qualche secondo). Ritorna la lista."""
    with _scan_lock:
        if not force and time.time() - _scan["at"] < SCAN_EVERY and _scan["at"]:
            return devices()
        _scan["running"] = True
        try:
            pc = _hooks["lan_ip"]()
            try:
                net = ipaddress.ip_network(f"{pc}/24", strict=False)
            except ValueError:
                _scan["error"] = ("Non conosco ancora l'indirizzo di questo PC nella rete di casa: "
                                  "apri BunkerPlex con l'indirizzo del PC invece di localhost")
                return devices()
            hosts = [str(h) for h in net.hosts() if str(h) != pc]
            probes = [(h, p) for h in hosts for p in DLNA_PORTS + (CAST_PORT,)]
            with ThreadPoolExecutor(128) as pool:
                hits = [hp for hp, ok in zip(probes, pool.map(lambda hp: _open(*hp), probes)) if ok]
            found = {}
            with ThreadPoolExecutor(16) as pool:
                jobs = []
                # Un indirizzo con piu' porte aperte: basta la prima che risponde da renderer
                ports = {}
                for ip, port in hits:
                    if port == CAST_PORT:
                        jobs.append(pool.submit(_cast_at, ip))
                    else:
                        ports.setdefault(ip, []).append(port)
                for ip, plist in ports.items():
                    jobs.append(pool.submit(lambda ip=ip, plist=plist: next(
                        (d for d in (_dlna_at(ip, p) for p in plist) if d), None)))
                for j in jobs:
                    try:
                        d = j.result(timeout=20)
                    except Exception:
                        d = None
                    if d and d.id not in found:
                        found[d.id] = d
            with _lock:
                # Chi non risponde resta in elenco come «spenta» (una TV in standby non si vede)
                for k, d in _devices.items():
                    if not isinstance(d, AppTv):    # le TV con l'app si fanno vive da sole
                        d.online = k in found or k in _sessions
                for k, d in found.items():
                    if k not in _sessions:      # chi sta trasmettendo resta com'e'
                        d.online = True
                        _devices[k] = d
                _remember()
            _scan.update(at=time.time(), error="")
            return devices()
        finally:
            _scan["running"] = False


def available():
    """Ci sono TV a cui trasmettere? Risponde subito con quello che si sa (l'icona
    Trasmetti compare solo se si'); se la lista e' vecchia la ricontrolla in sottofondo."""
    if not _scan["running"] and (not _scan["at"] or time.time() - _scan["at"] >= SCAN_EVERY):
        _scan["running"] = True

        def run():
            try:
                scan()
            except Exception as ex:
                _scan["running"] = False
                print("Ricerca TV per «Guarda su» non riuscita:", repr(ex), flush=True)
        threading.Thread(target=run, daemon=True).start()
    return any(d["online"] for d in devices())


def scan_later(delay=20):
    """Prima ricerca poco dopo l'avvio del server, cosi' la lista e' gia' pronta."""
    with _lock:
        _load_known()

    def run():
        time.sleep(delay)
        try:
            scan()
        except Exception as ex:
            print("Ricerca TV per «Guarda su» non riuscita:", repr(ex), flush=True)
    threading.Thread(target=run, daemon=True).start()


def devices():
    """L'elenco per il telefono. Una TV che ha l'app BunkerPlex compare una volta sola e
    si usa sempre l'app (come le app di streaming): se e' aperta direttamente, se e' chiusa
    la si apre da qui (vedi _wake_app). Il Chromecast «classico» resta per chi non ce l'ha."""
    with _lock:
        apps = {d.ip: d for d in _devices.values() if isinstance(d, AppTv) and d.online and d.ip}
        twins = {getattr(d, "ip", ""): d for d in _devices.values() if not isinstance(d, AppTv)}
        out = []
        for d in sorted(_devices.values(), key=lambda d: (not getattr(d, "online", True), d.name.lower())):
            online = getattr(d, "online", True)
            if isinstance(d, AppTv):
                if not d.online:
                    continue              # TV con l'app spenta o chiusa: c'e' il suo Chromecast, se ce l'ha
                twin = twins.get(d.ip) if d.ip else None
                out.append({"id": d.id, "name": twin.name if twin else d.name, "kind": "app",
                            "label": "App BunkerPlex", "model": d.model, "online": True,
                            "busy": d.id in _sessions, "playing": d.state.get("state") in ("playing", "paused")})
                continue
            if d.ip in apps:
                continue                  # la stessa TV con l'app aperta: si usa l'app
            app_inside = bool(d.ip in _app_ips and _hooks["launch"])
            out.append({"id": d.id, "name": d.name, "kind": "app" if app_inside else d.kind,
                        "label": "App BunkerPlex · si apre da sola" if app_inside else d.label(),
                        "model": d.model, "busy": d.id in _sessions, "online": online})
        return out


def same_lan(ip, pc):
    """'ip' e' un dispositivo della stessa rete di casa del PC ('pc'), non il PC."""
    try:
        a = ipaddress.ip_address(ip)
        if not a.is_private or a.is_loopback or ip == pc:
            return False
        if pc:
            return a in ipaddress.ip_network(f"{pc}/24", strict=False)
        return not ip.startswith("172.")
    except ValueError:
        return False


def _app_at(ip):
    with _lock:
        return next((d for d in _devices.values() if isinstance(d, AppTv) and d.online and d.ip == ip), None)


def _wake_app(ip):
    """La TV a 'ip' ha l'app BunkerPlex: la si usa. Se e' chiusa la si apre (adb) e si
    aspetta che si faccia viva. None se non si puo' (si trasmette allora col Chromecast)."""
    if not ip:
        return None
    app = _app_at(ip)
    if app:
        return app
    if not _hooks["launch"]:
        return None
    # Una TV mai vista con l'app: si prova (adb dice se l'app c'e') al massimo una volta l'ora
    if ip not in _app_ips and time.time() - _tried.get(ip, 0) < 3600:
        return None
    _tried[ip] = time.time()
    try:
        if not _hooks["launch"](ip):
            return None
    except Exception as ex:
        print("App sulla TV non aperta (Trasmetti):", repr(ex), flush=True)
        return None
    with _lock:
        if ip not in _app_ips:
            _app_ips.add(ip)
            _remember()
    end = time.time() + APP_WAIT
    while time.time() < end:
        time.sleep(0.5)
        app = _app_at(ip)
        if app:
            time.sleep(1.5)               # le pagine dell'app si mettono in ascolto
            return app
    return None


def attach(user, device_id, wake=False):
    """Il telefono si collega a una TV: se sta gia' guardando qualcosa (avviato dalla TV
    o da un altro telefono) il telefono si aggancia e fa da telecomando, senza
    ricominciare il video. None se la TV non sta guardando niente."""
    with _lock:
        dev = _devices.get(device_id)
    if not dev:
        raise CastError("Dispositivo non trovato: premi «Cerca di nuovo»")
    if not isinstance(dev, AppTv) or not dev.online:
        # Collegandosi (solo a mano: wake) si accende la TV e si apre l'app (come nelle
        # app di streaming); un Chromecast senza app accende la TV aprendo il lettore
        dev = (_wake_app(getattr(dev, "ip", "")) if wake else _app_at(getattr(dev, "ip", ""))) or dev
        if wake and isinstance(dev, Chromecast) and dev.id not in _sessions:
            try:
                dev.wake()
            except Exception as ex:
                print("Chromecast non acceso (Trasmetti):", repr(ex), flush=True)
    s = _sessions.get(dev.id)
    if s:
        return s.public()
    if not isinstance(dev, AppTv) or not dev.online:
        return None
    st = dev.state
    item = int(st.get("item") or 0)
    if st.get("state") not in ("playing", "paused", "loading") or not item:
        return None
    s = Session(dev, user, item, _app_media(user, item, st))
    s.state, s.position = st["state"], float(st.get("position") or 0)
    s.duration = float(st.get("duration") or s.duration or 0)
    s.seen_playing = True
    with _lock:
        if dev.id in _sessions:
            return _sessions[dev.id].public()
        _sessions[dev.id] = s
    threading.Thread(target=_watch, args=(s,), daemon=True).start()
    return s.public()


# I telefoni collegati a ogni TV (ce ne possono essere piu' d'uno a fare da telecomando):
# id della TV -> {telefono: ultima volta che si e' fatto vivo}. La TV ne mostra il numero.
REMOTE_TTL = 75          # col telefono in tasca la pagina si fa viva piu' di rado
_remotes = {}


def note_remote(device_id, client, bye=False):
    """Il telefono 'client' e' collegato alla TV 'device_id' (o se ne va, con bye)."""
    client = re.sub(r"[^A-Za-z0-9_-]", "", str(client or ""))[:40]
    if not device_id or not client:
        return
    with _lock:
        dev = _devices.get(device_id)
    if dev is not None and not isinstance(dev, AppTv):
        app = _app_at(getattr(dev, "ip", ""))     # la stessa TV con l'app aperta: conta li'
        if app:
            device_id = app.id
    with _lock:
        for k, m in _remotes.items():             # un telefono e' collegato a una TV sola
            if k != device_id:
                m.pop(client, None)
        if bye:
            _remotes.get(device_id, {}).pop(client, None)
        else:
            _remotes.setdefault(device_id, {})[client] = time.time()


def remotes(device_id):
    """Quanti telefoni sono collegati alla TV adesso."""
    m = _remotes.get(device_id) or {}
    now = time.time()
    for c, t in list(m.items()):
        if now - t > REMOTE_TTL:
            m.pop(c, None)
    return len(m)


def device_for(device_id):
    """La voce dell'elenco a cui il telefono resta collegato: se nel frattempo l'app sulla
    stessa TV si e' aperta, quella dell'app (cosi' i comandi vanno all'app)."""
    with _lock:
        dev = _devices.get(device_id)
    if not dev:
        return None
    app = dev if isinstance(dev, AppTv) and dev.online else _app_at(getattr(dev, "ip", ""))
    want = app.id if app else device_id
    return next((d for d in devices() if d["id"] == want), None)


def _app_media(user, item, st):
    """Titolo e locandina di quello che guarda la TV con l'app (anche un titolo di un
    amico: allora li dice la TV stessa)."""
    try:
        media = _hooks["media"](user, item, "app")
    except Exception:
        media = {"title": st.get("title") or "Sulla TV", "subtitle": st.get("subtitle") or "",
                 "duration": st.get("duration") or 0, "seekable": True, "plan": {"mode": "direct"},
                 "poster_path": st.get("poster") or "", "resume": 0}
    media["item"] = item
    return media


# I dispositivi trovati si ricordano (data/cast.json): anche spenti restano in elenco
def _remember():
    out = []
    for d in _devices.values():
        if d.kind == "app":
            continue
        if d.kind == "dlna":
            out.append({"kind": "dlna", "ip": d.ip, "name": d.name, "model": d.model, "control": d.control,
                        "rc": d.rc})
        else:
            out.append({"kind": "chromecast", "ip": d.ip, "name": d.name, "model": d.model, "udn": str(d.udn)})
    # Le TV dove si e' vista l'app BunkerPlex: da li' in poi si trasmette con l'app
    out += [{"kind": "app_ip", "ip": ip} for ip in sorted(_app_ips)]
    try:
        tmp = KNOWN.with_suffix(".tmp")
        tmp.write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding="utf-8")
        tmp.replace(KNOWN)
    except OSError:
        pass


def _load_known():
    try:
        saved = json.loads(KNOWN.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return
    for x in saved if isinstance(saved, list) else []:
        try:
            if x["kind"] == "app_ip":
                if not str(x["ip"]).startswith("172."):      # rete interna di Docker: non e' una TV
                    _app_ips.add(x["ip"])
                continue
            if x["kind"] == "dlna":
                d = Dlna(x["ip"], x["name"], x.get("model") or "", x["control"], x.get("rc") or "")
            else:
                d = Chromecast(x["ip"], x["name"], x.get("model") or "", uuid.UUID(x["udn"]))
        except (KeyError, ValueError, TypeError):
            continue
        d.online = False             # finche' la ricerca non lo ritrova
        _devices[d.id] = d


# ---------------------------------------------------------------- biglietti

def ticket(t):
    """Il video di un biglietto (None se non vale)."""
    with _lock:
        tk = _tickets.get(t)
    return tk


def _new_ticket(user, item_id, plan):
    t = secrets.token_urlsafe(24)
    with _lock:
        # Biglietti di visioni finite da piu' di 6 ore: via
        live = {s.ticket for s in _sessions.values()}
        for k, v in list(_tickets.items()):
            if k not in live and time.time() - v["at"] > 6 * 3600:
                del _tickets[k]
        _tickets[t] = {"user": user, "item": item_id, "plan": plan, "at": time.time()}
    return t


# ---------------------------------------------------------------- visioni

class Session:
    def __init__(self, device, user, item_id, media):
        self.device, self.user, self.item, self.media = device, user, item_id, media
        self.ticket = ""
        self.offset = 0.0            # in conversione: da che punto parte il flusso
        self.state, self.position, self.duration = "loading", 0.0, float(media.get("duration") or 0)
        self.started = time.time()
        self.seen_playing = False
        self.saved_at = 0.0
        self.error = ""
        self.ended = False
        self.wake = threading.Event()
        self.gen = 0                 # cambia a ogni nuovo video (salto in conversione, episodio dopo)
        self.opening = False         # la TV lo sta aprendo: di quello che dice non ci si fida (parla ancora del video di prima)
        self.audio = media.get("audio") or 0     # lingua audio (per la TV senza app: la conversione)
        self.sub = -1                # sottotitolo scelto (-1: nessuno)
        self.volume = None           # ultimo volume noto (0-100)

    def url(self, start):
        m = self.media
        if m["seekable"]:
            return f"http://{_hooks['lan_ip']()}:32500/api/cast/media/{self.ticket}/video{m['ext']}"
        return f"http://{_hooks['lan_ip']()}:32500/api/cast/media/{self.ticket}/{int(start)}/video{m['ext']}"

    def sub_url(self):
        """Il sottotitolo scelto per la TV: WebVTT (Chromecast) o SRT (TV DLNA), a tempo
        col video (in conversione il video parte da 'offset'). "" finche' il PC lo prepara:
        il video intanto va senza, e lo accende _watch."""
        ready = _hooks["sub_ready"](self.item, self.sub) if self.sub >= 0 else None
        if ready is None:
            self.sub = -1
        if not ready:
            return ""
        ext = "vtt" if self.device.kind == "chromecast" else "srt"
        return (f"http://{_hooks['lan_ip']()}:32500/api/cast/media/{self.ticket}/sub/{self.sub}/"
                f"{int(self.offset)}/sub.{ext}")

    def tracks(self):
        if hasattr(self.device, "tracks"):
            return self.device.tracks()
        return self.media.get("audios") or [], self.audio, self.media.get("subs") or [], self.sub

    def public(self):
        m = self.media
        audios, audio, subs, sub = self.tracks()
        vol = self.volume
        if isinstance(self.device, AppTv) and self.device.state.get("volume") is not None:
            vol = self.device.state["volume"]
        return {"device": self.device.id, "device_name": self.device.name, "kind": self.device.kind,
                "item": self.item, "title": m["title"], "subtitle": m.get("subtitle") or "",
                "poster": m.get("poster_path") or "", "state": self.state,
                "position": round(self.position, 1), "duration": round(self.duration or 0, 1),
                "seekable": True, "error": self.error, "next": m.get("next_title") or "",
                "next_item": m.get("next_item") or 0,
                "audios": audios, "audio": audio, "subs": subs, "sub": sub, "volume": vol,
                "sub_wait": self.sub >= 0 and not m.get("sub_url"),
                "remotes": remotes(self.device.id)}


def start(user, device_id, item_id, at=None, audio=None, sub=None, like=None):
    """Manda il titolo al dispositivo, dal punto di ripresa (o da 'at' secondi).
    audio, sub: il loro numero nell'elenco (None: la lingua di sempre, senza sottotitoli).
    like: l'episodio di prima, di cui tenere lingua e sottotitoli. La TV con l'app li sceglie da se'."""
    with _lock:
        dev = _devices.get(device_id)
    if not dev:
        raise CastError("Dispositivo non trovato: premi «Cerca di nuovo»")
    # La TV ha l'app BunkerPlex: si passa sempre da lei (aperta da qui se serve).
    # Senza app (o se non si apre) si trasmette col Chromecast / DLNA come prima.
    if not isinstance(dev, AppTv) or not dev.online:
        app = _wake_app(getattr(dev, "ip", ""))
        if app:
            dev, device_id = app, app.id
    media = _hooks["media"](user, item_id, dev.kind, like.media.get("want") if like else audio)
    media["item"] = item_id
    old = _sessions.get(device_id)
    if old:
        _finish(old, keep_device=True)
    s = Session(dev, user, item_id, media)
    s.volume = (like or old).volume if (like or old) else None
    names = media.get("subs") or []
    if like and like.sub >= 0:             # per nome: in un altro episodio possono cambiare posto
        name = like.media["subs"][like.sub]
        s.sub = names.index(name) if name in names else -1
    elif sub is not None and sub < len(names):
        s.sub = sub
    s.ticket = _new_ticket(user, item_id, s.media["plan"])
    pos = media.get("resume", 0.0) if at is None else max(0.0, float(at))
    _load(s, pos)
    with _lock:
        _sessions[device_id] = s
    threading.Thread(target=_watch, args=(s,), daemon=True).start()
    if isinstance(dev, AppTv):
        threading.Thread(target=_make_sure, args=(dev,), daemon=True).start()
    return s.public()


def _make_sure(dev, after=5.0):
    """Il titolo mandato alla TV con l'app non e' stato preso (app in secondo piano,
    pagina ferma): si riapre l'app con adb, e il comando resta li' ad aspettarla."""
    time.sleep(after)
    if any(c["cmd"] == "load" for c in dev.queue) and dev.ip and _hooks["launch"]:
        try:
            _hooks["launch"](dev.ip)
        except Exception as ex:
            print("App sulla TV non riaperta (Trasmetti):", repr(ex), flush=True)


def _load(s, pos):
    s.gen += 1
    s.seen_playing = False
    s.started = time.time()
    s.state = "loading"
    s.position = pos
    s.opening = True
    try:
        if s.media["seekable"]:
            s.offset = 0.0
            s.media["sub_url"] = s.sub_url()
            s.device.load(s.url(0), s.media, pos)
        else:
            s.offset = pos
            s.media["sub_url"] = s.sub_url()
            s.device.load(s.url(pos), s.media, 0)
            s.offset = _hooks["start"](s.item, s.media["plan"], int(pos))      # l'orario si conta da li'
    finally:
        s.opening = False


def session_on(device_id):
    """La visione della TV a cui il telefono e' collegato, anche se l'ha avviata un altro: come
    col Chromecast, chi e' nella stessa rete puo' farle da telecomando (a queste API arriva solo
    chi e' di casa, vedi cast_here in trasmetti.py). Se intanto li' si guarda con l'app, la sua."""
    dev = device_for(device_id)
    with _lock:
        return _sessions.get(device_id) or (dev and _sessions.get(dev["id"]))


def playing():
    """Le TV di casa che stanno guardando qualcosa adesso (avviato da un telefono o dalla
    TV stessa): a chi apre l'app nella stessa rete si propone di collegarsi."""
    out = []
    with _lock:
        sess = list(_sessions.values())
        apps = [d for d in _devices.values() if isinstance(d, AppTv) and d.online]
    seen = set()
    for s in sess:
        if s.ended or s.state not in ("playing", "paused", "loading"):
            continue
        seen.add(s.device.id)
        out.append({"device": s.device.id, "name": s.device.name, "kind": s.device.kind,
                    "item": s.item, "title": s.media.get("title") or "", "state": s.state})
    for d in apps:
        st = d.state
        if d.id in seen or st.get("state") not in ("playing", "paused") or not int(st.get("item") or 0):
            continue
        out.append({"device": d.id, "name": d.name, "kind": "app", "item": int(st.get("item") or 0),
                    "title": st.get("title") or "", "state": st.get("state")})
    return out


def control(device_id, action, to=None):
    s = session_on(device_id)
    if not s:
        raise CastError("Questa TV non sta trasmettendo niente")
    if action == "pause":
        s.device.pause()
        s.state = "paused"
        _save(s)
    elif action == "play":
        s.device.play()
        if s.state == "paused":      # (se si sta ancora aprendo lo dira' la TV)
            s.state = "playing"
    elif action == "seek":
        target = max(0.0, min(float(to or 0), (s.duration or 1e9) - 5))
        if s.media["seekable"]:
            s.device.seek(target)
        else:
            _load(s, target)        # in conversione si riparte da quel punto
        s.position = target
        s.saved_at = 0
    elif action == "stop":
        _finish(s)
        return {"stopped": True}
    elif action == "volume":
        try:
            delta = int(float(to or 0))
        except (TypeError, ValueError):
            delta = 0
        s.volume = s.device.volume(max(-100, min(100, delta)))
    elif action in ("audio", "sub"):
        _tracks(s, action, int(_num(to)) if to is not None else (-1 if action == "sub" else 0))
    elif action == "next":
        if _num(to) == s.item:       # quella che vuole il telefono: la TV ci e' gia' passata da sola
            return s.public()
        nxt = 0
        try:
            nxt = _hooks["next"](s.user, s.item)
        except Exception:
            pass
        if not nxt:
            raise CastError("Non c'è un episodio dopo")
        return start(s.user, s.device.id, nxt, at=0, like=s)
    s.wake.set()
    return s.public()


def _tracks(s, what, i):
    """Cambia lingua audio o sottotitoli. La TV con l'app lo fa nel suo player; per le
    altre il video riparte dal punto in cui era, con la lingua o i sottotitoli nuovi
    (la lingua diversa dalla prima vuol dire convertire l'audio)."""
    if isinstance(s.device, AppTv):
        (s.device.audio if what == "audio" else s.device.sub)(i)
        return
    audios, _, subs, _ = s.tracks()
    if what == "sub":
        if i >= len(subs):
            raise CastError("Sottotitolo non trovato")
        if i == s.sub:
            return
        s.sub = i
        if i >= 0 and not s.sub_url():
            if s.sub < 0:
                raise CastError("Questi sottotitoli non si leggono")
            s.media["sub_url"] = ""
            return
    else:
        if not 0 <= i < max(1, len(audios)):
            raise CastError("Lingua non trovata")
        if i == s.audio:
            return
        media = _hooks["media"](s.user, s.item, s.device.kind, i)
        media["item"] = s.item
        s.audio, s.media = i, media
        with _lock:
            if s.ticket in _tickets:
                _tickets[s.ticket]["plan"] = media["plan"]
    _load(s, s.position)


def _save(s, ended=False):
    if getattr(s.device, "self_saving", False):
        return False                 # l'app sulla TV salva la ripresa da se'
    if not s.duration and not s.position:
        return False
    try:
        done = _hooks["save"](s.user, s.item, s.position, s.duration, ended)
    except Exception as ex:
        print("Ripresa non salvata (Guarda su):", repr(ex), flush=True)
        return False
    s.saved_at = time.time()
    return done


def _finish(s, keep_device=False):
    with _lock:
        if _sessions.get(s.device.id) is s:
            del _sessions[s.device.id]
    s.ended = True
    s.wake.set()
    _save(s)
    if not keep_device:
        try:
            s.device.stop()
        except CastError:
            pass
        s.device.close()


def _watch(s):
    """Chiede alla TV a che punto e' ogni 2 secondi, salva la ripresa ogni 10 e,
    a fine episodio, fa partire quello dopo."""
    fails = 0
    while not s.ended:
        s.wake.wait(2)
        s.wake.clear()
        if s.ended:
            return
        gen = s.gen
        if s.opening:
            continue
        try:
            res = s.device.status()
            state, pos, dur = res[:3]
            fails = 0
        except CastError:
            fails += 1
            if fails >= 8:
                s.error = f"«{s.device.name}» non risponde più"
                _finish(s)
                return
            continue
        if gen != s.gen:
            continue                 # nel frattempo e' partito un altro video
        if len(res) > 3 and res[3] and res[3] != s.item and state != "stopped":
            # L'app sulla TV e' passata a un altro titolo (episodio dopo, scelto li'): si segue
            media = _app_media(s.user, res[3], s.device.state)
            s.item, s.media, s.duration = res[3], media, float(media.get("duration") or 0)
        if state in ("playing", "paused"):
            s.seen_playing = True
            s.state = state
            if dur > 0 and not s.media.get("duration"):
                s.duration = dur
            if s.media["seekable"] or pos > 0:
                s.position = pos + s.offset
            if state == "playing" and time.time() - s.saved_at > 10:
                _save(s)
            if state == "playing" and s.sub >= 0 and not s.media.get("sub_url") and s.sub_url():
                _load(s, s.position)     # i sottotitoli che il PC stava preparando
        elif state == "loading":
            s.state = "loading"
            if time.time() - s.started > 45 and not s.seen_playing:
                s.error = "La TV non riesce ad aprire il video"
                _finish(s)
                return
        else:   # stopped, o closed: chiuso da qualcuno (non e' arrivato in fondo)
            if not s.seen_playing:
                if time.time() - s.started > 30:
                    s.error = "La TV non ha fatto partire il video"
                    _finish(s)
                    return
                continue
            near_end = state == "stopped" and s.duration and s.position >= s.duration * 0.9
            _finish(s, keep_device=True)
            if near_end and not isinstance(s.device, AppTv):    # l'app passa da se' al successivo
                _save(s, ended=True)
                nxt = 0
                try:
                    nxt = _hooks["next"](s.user, s.item)
                except Exception:
                    pass
                if nxt:
                    try:
                        start(s.user, s.device.id, nxt, at=None, like=s)
                        return           # stesso dispositivo, stessa connessione
                    except CastError as ex:
                        print("Episodio dopo non partito (Guarda su):", ex, flush=True)
            s.device.close()
            return


# ---------------------------------------------------------------- utilita'

def hms(sec):
    sec = int(max(0, sec))
    return f"{sec // 3600}:{sec % 3600 // 60:02d}:{sec % 60:02d}"


def secs(text):
    m = re.match(r"(\d+):(\d{1,2}):(\d{1,2}(?:\.\d+)?)", text or "")
    if not m:
        return 0.0
    return int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))
