"""Da ovunque: BunkerPlex su un indirizzo https pubblico (Tailscale Funnel), acceso solo quando serve."""
import hashlib
import io
import json
import os
import platform
import re
import shutil
import subprocess
import tarfile
import threading
import time
import urllib.request
from pathlib import Path

from fastapi import Request

import accounts
import ingresso
from base import app, config, config_lock, DATA, qr_svg, save_config
from utenti import auth_on, manager_only, pc_id, pc_name, server_cred, sync_soon


# ---- Accendere e spegnere l'indirizzo ----------------------------------------------
# Il Tailscale del contenitore pubblica https://bunkerplex-<id>.<rete>.ts.net, e
# quell'indirizzo porta a una porta interna (PUBLIC_PORT, solo 127.0.0.1) con tutto
# BunkerPlex. Il login resta obbligatorio come in casa (AuthGate).
# Acceso SOLO quando serve: chi apre il server da fuori lo chiede al servizio account
# (POST /servers/:sid/wake), il server che lo sta aspettando (wake_loop) lo accende e
# dice quando da Internet si entra; si spegne dopo un'ora senza visite di chi ha un account qui.
# La rete di BunkerPlex deve permetterlo: nella policy di Tailscale l'attributo
# "funnel" per tag:bunkerplex e i certificati HTTPS accesi (pagina DNS).
PUBLIC_PORT = int(os.environ.get("PUBLIC_PORT", "32502") or 0)
public = {"on": False, "url": "", "error": "", "at": 0.0, "until": 0.0,
          "since": 0.0,          # quando si e' acceso (o spento)
          "open": None,          # da Internet si entra? (None: non lo si sa)
          "named": False,        # guardando, il suo nome nel DNS c'era
          "look": False, "looked": 0.0,          # e' da guardare; quando lo si e' guardato
          "seen": 0.0}           # quando da Internet e' arrivato qualcuno
PUBLIC_IDLE = 3600               # acceso fino a un'ora dopo l'ultima visita da fuori
WAKE_EVERY = 15                  # ogni quanto, al massimo, si chiede al servizio se qualcuno lo vuole
WAKE_WAIT = 25                   # il servizio tiene ferma la domanda finche' qualcuno non lo vuole
wake_tick = threading.Event()    # il Funnel si e' appena acceso o spento: lo si dice subito


def from_internet(scope):
    """La richiesta arriva dall'indirizzo pubblico? Ha una porta tutta sua (in casa si usa la 32500)."""
    return bool(PUBLIC_PORT) and (scope.get("server") or ("", 0))[1] == PUBLIC_PORT


def public_allowed():
    """Il server e' collegato a un account: si puo' raggiungere da fuori (BUNKERPLEX_PUBLIC=0
    lo esclude del tutto per chi proprio non lo vuole)."""
    return (bool(PUBLIC_PORT) and os.environ.get("BUNKERPLEX_PUBLIC", "1") != "0"
            and auth_on() and bool(server_cred()))


def public_wanted():
    """Il Funnel va acceso adesso: qualcuno l'ha chiesto o lo sta usando da poco."""
    return public_allowed() and time.time() < public["until"]


def public_need(seconds):
    """Tiene acceso il Funnel almeno per altri `seconds`; se e' spento lo accende subito."""
    public["until"] = max(public["until"], time.time() + seconds)
    if not public["on"]:
        tailnet_wake.set()


def wake_loop():
    """Chiede al servizio account se qualcuno vuole aprire il server da fuori, e spegne
    il Funnel quando non serve piu'. Ogni volta gli dice anche se il Funnel e' acceso, e se
    da Internet gia' si entra: chi apre da fuori aspetta quello prima di cercare il nome
    (vedi cWake nell'app)."""
    while True:
        wake_tick.wait(wake_ask())
        wake_tick.clear()


def wake_ask():
    """Una domanda al servizio. Torna fra quanti secondi rifarla."""
    start = time.time()
    try:
        cred = server_cred()
        if cred and public_allowed() and tailnet_on():
            on = public["on"]
            if on and public["look"]:
                public_look()
            enters = public["open"]
            # A Funnel spento la risposta arriva appena qualcuno chiama; acceso lo si conferma e basta.
            # Se non ci si entra (ancora) si dice spento: chi apre non deve cercarne il nome
            wait = 0 if on else WAKE_WAIT
            wanted = accounts.call("GET", f"/server/wake?on={int(on and enters is not False)}&open={int(on and enters is True)}&wait={wait}",
                                   token=cred["secret"], timeout=wait + 12).get("wake")
            if wanted:
                public_need(10 * 60)
            if (on and enters is False and public["named"] and config["public_last"]["known"]
                    and time.time() - public["since"] > 10 and start - tailnet["again"] > 10 * 60):
                tailnet["stuck"] = True          # le altre volte si entrava, e non e' appena acceso: da capo
                tailnet_wake.set()
            elif on and wanted and (enters is False or start - max(public["seen"], public["looked"]) > WAKE_EVERY):
                public["look"] = True            # qualcuno lo vuole e non arriva nessuno: si riguarda subito
                return 0
            if wanted:
                return WAKE_EVERY       # intanto si accende: public_sync lo fa dire subito
        if public["on"] and not public_wanted():
            tailnet_wake.set()
    except (accounts.CloudError, accounts.CloudOffline):
        return WAKE_EVERY
    return max(0, WAKE_EVERY - (time.time() - start))


def public_look():
    """Guarda se da Internet si entra (vedi ingresso.py). Appena acceso serve un momento; se prima
    si entrava, o risponde subito o e' fermo."""
    start = time.time()
    enters, named = ingresso.wait_open(public["url"].removeprefix("https://"), 4 if public["open"] else 12)
    public.update(open=enters, named=named, look=False, looked=time.time())
    with config_lock:                    # (il log si azzera a ogni aggiornamento)
        known = (config.get("public_last") or {}).get("known", 0)
        config["public_last"] = {"at": int(start), "open": enters, "seconds": round(time.time() - start, 1),
                                 "known": int(start) if enters else known}
        save_config()
    if enters:
        shutil.rmtree(TS_DIR / "bin.prima", ignore_errors=True)      # questa versione di Tailscale va bene


def public_listener():
    if not PUBLIC_PORT:
        return
    try:
        import uvicorn
        uvicorn.run(app, host="127.0.0.1", port=PUBLIC_PORT, lifespan="off", log_level="warning",
                    proxy_headers=False)
    except BaseException as ex:
        print("Porta per l'indirizzo pubblico non disponibile:", PUBLIC_PORT, ex, flush=True)


def public_shut(url):
    """Il Funnel da spento: non entra nessuno (falso), ma Tailscale ne tiene pronto il nome nel DNS.
    Togliendolo, a rimetterlo puo' metterci piu' di dieci minuti (github.com/tailscale/tailscale/issues/21911):
    chi apriva da fuori dopo qualche ora non entrava."""
    return {url.removeprefix("https://") + ":443": False} if url else {}


def public_off(url):
    if tailnet_cli("serve", "set-raw", text=json.dumps({"AllowFunnel": public_shut(url)}), timeout=10).returncode:
        tailnet_cli("serve", "reset", timeout=10)


def public_sync():
    """Accende o spegne il Funnel come chiesto (dentro tailnet_loop, Tailscale acceso)."""
    allow = tailnet_says("funnel", "status").get("AllowFunnel") or {}
    active = any(allow.values())
    name = str((tailnet_says("status", "--peers=false").get("Self") or {}).get("DNSName") or "").rstrip(".")
    # L'indirizzo resta lo stesso anche a Funnel spento, e una risposta mancata non lo toglie
    url = "https://" + name if re.fullmatch(r"[a-z0-9-]+(\.[a-z0-9-]+)+", name) else public["url"]
    if not public["at"] and (active or (TS_DIR / "bin.prima").is_dir()):
        public_need(10 * 60)             # appena riavviato: qualcuno lo stava usando, o c'e' un Tailscale nuovo da provare
    want = public_wanted()
    if want and not active:
        out = tailnet_cli("funnel", "--bg", "--yes", f"http://127.0.0.1:{PUBLIC_PORT}", timeout=60)
        if out.returncode:
            msg = (out.stderr or out.stdout or "").strip()
            if "funnel" in msg.lower() and ("not enabled" in msg.lower() or "nodeattr" in msg.lower()
                                             or "login.tailscale.com" in msg):
                msg = "La rete di BunkerPlex non permette ancora l'indirizzo pubblico (Funnel): va acceso nella policy di Tailscale"
            elif "https" in msg.lower() and "cert" in msg.lower():
                msg = "Nella rete di BunkerPlex mancano i certificati HTTPS (Tailscale → DNS → HTTPS Certificates)"
            public.update(on=False, url="", error=msg[:300], at=time.time())
            tailnet["stuck"] = (TS_DIR / "bin.prima").is_dir()   # con la versione di Tailscale di prima andava
            return
        active = True
    elif not want and allow != public_shut(url):
        public_off(url)
        active = False
    if url != config.get("public_url", ""):
        with config_lock:
            config["public_url"] = url
            save_config()
    changed = active != public["on"]
    public.update(on=active, url=url, error="" if active or not want else public["error"], at=time.time())
    if changed:
        public.update(open=None, look=active, since=time.time())
        wake_tick.set()


@app.get("/api/public")
def public_state():
    """Come ci si arriva da fuori casa. L'indirizzo (e il QR) e' quello dell'app con questo
    server gia' scelto: il Funnel e' quasi sempre spento, e lo fa accendere lei."""
    url = f"{accounts.cloud_url()}/#/apri/{pc_id()}" if public["url"] else ""
    return {"wanted": public_allowed(), "on": bool(url), "url": url, "error": public["error"],
            "svg": qr_svg(url) if url else "", "available": bool(PUBLIC_PORT) and auth_on()}


@app.post("/api/public")
async def public_set(request: Request):
    """Riprova subito ad accendere l'indirizzo pubblico (dopo un errore)."""
    manager_only()
    public.update(error="")
    public_need(10 * 60)
    return {"ok": True, "wanted": public_allowed()}


# ---- Tailscale dentro BunkerPlex ---------------------------------------------------
# Serve solo all'indirizzo pubblico (Funnel, vedi sopra). BunkerPlex porta con se'
# Tailscale: il server scarica da solo il programma ufficiale (pkgs.tailscale.com,
# impronta controllata), lo fa girare dentro Docker in modalita' "userspace" (niente
# driver, niente permessi speciali) ed entra nella rete Tailscale di BunkerPlex con
# una chiave monouso che gli da' il servizio account. Il collegamento parte da qui
# verso l'esterno: va bene anche dietro il firewall di Windows, il doppio router o
# l'operatore senza indirizzo pubblico. Nella rete di BunkerPlex non si entra in
# nessuna porta: arriva solo il Funnel.
class TailnetError(Exception):
    pass


TS_DIR = DATA / "tailscale"
TS_RUN = Path(os.environ.get("TS_RUN_DIR", "/tmp/bunkerplex-tailscale"))
TS_SOCK = TS_RUN / "tailscaled.sock"
TS_PKGS = "https://pkgs.tailscale.com/stable/"
TS_ARCH = {"x86_64": "amd64", "amd64": "amd64", "aarch64": "arm64", "arm64": "arm64",
           "armv7l": "arm", "armv6l": "arm", "i686": "386", "i386": "386"}

# Gli indirizzi di Tailscale (100.64.0.0/10)
TS_NET = re.compile(r"^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$")

tailnet = {"state": "", "ip": "", "error": "", "at": 0.0, "version": "",
           # Al limite dei dispositivi dell'account: l'elenco, per chiedere quale togliere
           "limit": None, "replace": "",
           "stuck": False, "again": 0.0}         # va riavviato (vedi tailnet_again); quando lo si e' fatto
tailnet_wake = threading.Event()
tailnet_proc = {"p": None}


def tailnet_on():
    """Tailscale e' acceso e questo PC ha il suo indirizzo 100.x."""
    return tailnet["state"] == "Running" and bool(tailnet["ip"])


def tailnet_wanted():
    return os.environ.get("BUNKERPLEX_TAILSCALE", "1") != "0" and auth_on() and public_allowed()


def tailnet_binaries():
    """tailscale e tailscaled nella cartella del catalogo: scaricati una volta e
    rinnovati ogni mese (Tailscale smette di accettare le versioni molto vecchie)."""
    arch = TS_ARCH.get(platform.machine().lower())
    if not arch:
        raise OSError("processore non supportato: " + platform.machine())
    bindir = TS_DIR / "bin"
    have = all((bindir / n).is_file() for n in ("tailscale", "tailscaled"))
    if have and time.time() - (bindir / "tailscaled").stat().st_mtime < 30 * 86400:
        return bindir
    try:
        with urllib.request.urlopen(TS_PKGS + "?mode=json", timeout=20) as r:
            name = str(json.load(r)["Tarballs"][arch])
        if not re.fullmatch(r"tailscale_[\d.]+_[\w]+\.tgz", name):
            raise OSError("risposta inattesa da pkgs.tailscale.com")
        with urllib.request.urlopen(TS_PKGS + name + ".sha256", timeout=20) as r:
            want = r.read(200).decode("ascii", "replace").split()[0].lower()
        with urllib.request.urlopen(TS_PKGS + name, timeout=600) as r:
            blob = r.read(300 << 20)
        if not re.fullmatch(r"[0-9a-f]{64}", want) or hashlib.sha256(blob).hexdigest() != want:
            raise OSError("il file scaricato non corrisponde all'impronta pubblicata")
        tmp = TS_DIR / "bin.nuovo"
        shutil.rmtree(tmp, ignore_errors=True)
        tmp.mkdir(parents=True)
        with tarfile.open(fileobj=io.BytesIO(blob), mode="r:gz") as tar:
            for m in tar.getmembers():
                base = m.name.rsplit("/", 1)[-1]
                if m.isfile() and base in ("tailscale", "tailscaled"):
                    (tmp / base).write_bytes(tar.extractfile(m).read())
                    os.chmod(tmp / base, 0o755)
        if not all((tmp / n).is_file() for n in ("tailscale", "tailscaled")):
            raise OSError("pacchetto di Tailscale incompleto")
        if have and not (TS_DIR / "bin.prima").is_dir():
            bindir.rename(TS_DIR / "bin.prima")          # finche' con la nuova non si e' entrati
        shutil.rmtree(bindir, ignore_errors=True)
        tmp.rename(bindir)
        tailnet["version"] = name.split("_")[1]
        return bindir
    except Exception:
        if have:                     # niente Internet o sito fermo: va bene la copia di prima
            return bindir
        raise


def tailnet_cli(*args, timeout=30, text=None):
    exe = TS_RUN / "tailscale"
    return subprocess.run([str(exe), "--socket", str(TS_SOCK), *args],
                          capture_output=True, text=True, timeout=timeout, input=text)


def tailnet_says(*args):
    """Una domanda a Tailscale ({} se non risponde)."""
    try:
        return json.loads(tailnet_cli(*args, "--json", timeout=15).stdout or "{}") or {}
    except (ValueError, OSError, subprocess.SubprocessError):
        return {}


def tailnet_start():
    """Accende tailscaled. I programmi girano da una copia dentro il contenitore
    (dalla cartella del catalogo, su un disco di Windows, non sempre si possono avviare)."""
    bindir = tailnet_binaries()
    TS_RUN.mkdir(parents=True, exist_ok=True)
    for n in ("tailscale", "tailscaled"):
        # Mai scriverci sopra: un programma resta occupato ancora un attimo dopo che e' finito
        shutil.copy2(bindir / n, TS_RUN / "nuovo")
        os.chmod(TS_RUN / "nuovo", 0o755)
        os.replace(TS_RUN / "nuovo", TS_RUN / n)
    (TS_DIR / "stato").mkdir(parents=True, exist_ok=True)
    TS_SOCK.unlink(missing_ok=True)      # se quello di prima e' stato chiuso di forza resta li'
    log = open(TS_RUN / "tailscaled.log", "ab")
    tailnet_proc["p"] = subprocess.Popen(
        [str(TS_RUN / "tailscaled"), "--tun=userspace-networking", "--statedir", str(TS_DIR / "stato"),
         "--socket", str(TS_SOCK), "--port", "0", "--no-logs-no-support"],
        stdout=log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL)
    log.close()
    for _ in range(120):
        if TS_SOCK.exists() or tailnet_proc["p"].poll() is not None:
            break
        time.sleep(0.25)


def tailnet_stop():
    p = tailnet_proc["p"]
    if p and p.poll() is None:
        p.terminate()
        try:
            p.wait(10)
        except subprocess.TimeoutExpired:
            p.kill()
            p.wait(10)
    tailnet_proc["p"] = None
    tailnet.update(state="", ip="")
    public["on"] = False


def tailnet_again():
    """Tailscale da capo, e con lui il Funnel (lo riaccende public_sync). Puo' restare «acceso» senza
    far entrare piu' nessuno (github.com/tailscale/tailscale/issues/21114): a qualcuno e' bastato
    riaccendere il Funnel, a qualcuno riavviare il programma. Se e' una versione nuova, con cui non
    si e' ancora mai entrati, torna quella di prima."""
    print("Tailscale: non risponde, o da Internet non si entra piu'. Lo riavvio", flush=True)
    tailnet.update(stuck=False, again=time.time())
    try:
        public_off(public["url"])
    except (OSError, subprocess.SubprocessError):
        pass                             # non risponde neanche a questo
    tailnet_stop()
    bindir, before = TS_DIR / "bin", TS_DIR / "bin.prima"
    if before.is_dir():
        print("Tailscale: torna la versione di prima", flush=True)
        shutil.rmtree(bindir, ignore_errors=True)
        before.rename(bindir)
        os.utime(bindir / "tailscaled")              # la prossima nuova si prova fra un mese


def tailnet_key():
    """Una chiave monouso per entrare nella rete di BunkerPlex, dal servizio account."""
    cred = server_cred()
    if not cred:
        raise TailnetError("il server non è collegato a un account")
    body = {"sid": pc_id(), "host": "bunkerplex-" + pc_id(), "kind": "pc", "label": pc_name()}
    if tailnet["replace"]:
        body["replace"] = tailnet["replace"]
    try:
        got = accounts.call("POST", "/tailscale/key", body, cred["secret"])
    except accounts.CloudError as ex:
        if ex.status == 409 and isinstance(ex.data.get("devices"), list):
            # Troppi dispositivi nell'account: l'interfaccia chiede quale togliere
            tailnet.update(limit={"limit": ex.data.get("limit") or 4, "devices": ex.data["devices"]})
        tailnet["replace"] = ""
        raise TailnetError(ex.detail)
    except accounts.CloudOffline:
        raise TailnetError("niente Internet")
    tailnet.update(limit=None, replace="")
    key = str(got.get("key") or "")
    if not key.startswith("tskey-"):
        raise TailnetError("risposta non valida dal servizio account")
    return key


def tailnet_check():
    """Legge lo stato di tailscaled; se va fatto l'ingresso nella rete, lo fa."""
    out = tailnet_cli("status", "--json", "--peers=false", timeout=15)
    st = json.loads(out.stdout or "{}")
    state = str(st.get("BackendState") or "")
    if not state:
        raise subprocess.SubprocessError((out.stderr or "non risponde").strip()[:200])
    if state in ("NeedsLogin", "Stopped", "NoState"):
        key = tailnet_key()
        up = tailnet_cli("up", "--authkey", key, "--hostname", "bunkerplex-" + pc_id(),
                         "--accept-dns=false", "--accept-routes=false", "--reset", timeout=90)
        if up.returncode:
            raise TailnetError((up.stderr or up.stdout or "ingresso non riuscito").strip()[:200])
        st = json.loads(tailnet_cli("status", "--json", "--peers=false", timeout=15).stdout or "{}")
        state = str(st.get("BackendState") or "")
    ips = [ip for ip in (st.get("Self") or {}).get("TailscaleIPs") or [] if TS_NET.match(str(ip))]
    return state, (ips[0] if ips else "")


def tailnet_loop():
    """Tiene acceso Tailscale finche' serve. Quando cambia l'indirizzo pubblico lo
    si manda subito nella presenza (appena riavviati vale quello di prima)."""
    wait = 20
    public["url"] = config.get("public_url", "")
    while True:
        before = public["url"]
        try:
            if tailnet_wanted():
                if tailnet["stuck"]:
                    tailnet_again()
                p = tailnet_proc["p"]
                if p is None or p.poll() is not None:
                    tailnet_start()
                    wait = 0.5
                state, ip = tailnet_check()
                was = tailnet_on()
                tailnet.update(state=state, ip=ip if state == "Running" else "", error="", at=time.time())
                wait = 60 if tailnet_on() else min(wait * 2, 20)
                if tailnet_on():
                    public_sync()
                    if not was:
                        wake_tick.set()      # adesso si puo' ascoltare chi vuole entrare
            elif tailnet_proc["p"] or public["url"]:
                tailnet_stop()
                public["url"] = ""
        except Exception as ex:
            msg = str(ex) if isinstance(ex, (TailnetError, OSError)) else repr(ex)
            now = time.time()
            tailnet.update(state="", ip="", error=msg[:200], at=now)
            print("Tailscale:", msg[:300], flush=True)
            wait = WAKE_EVERY if public_wanted() else min(max(wait * 2, 60), 1800)      # da fuori qualcuno aspetta?
            if not isinstance(ex, (TailnetError, OSError)) and now - public["seen"] > 60:
                tailnet["stuck"] = True      # non risponde, e da Internet non arriva nessuno
                if now - tailnet["again"] > 10 * 60:
                    wait = 0
        if public["url"] != before:
            sync_soon()
        tailnet_wake.wait(wait)
        tailnet_wake.clear()
