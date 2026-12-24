"""Aggiornamento di BunkerPlex, fatto dal server stesso.

Una strada sola per tutti: il servizio account (server/cloud.json) dice qual e'
l'ultima release del server (GET /release) e da li' passano il pacchetto e le
novita' (/aggiornamenti/: le stesse domande che si farebbero a GitHub). Sui PC
nessuna chiave. La release la annuncia il giro «Pubblica la release» su GitHub, e
solo dopo aver acceso per prova quella versione: un commit unito ma non ancora
uscito non si installa mai.

Ogni dieci minuti, se nessuno sta guardando, il server chiede se ce n'e' una nuova
(vedi loop). La installa:
  - l'aiutante sul PC (strumenti/Agente.ps1, lo accende "Installa BunkerPlex"), se
    c'e'. Il server gli lascia una richiesta in strumenti/richiesta-aggiornamento.json
    e lui lancia strumenti/Aggiorna.ps1, che sa aggiornare anche la copia di sviluppo
    (con git) e ricostruire l'immagine Docker (pacchetti nuovi, Dockerfile,
    docker-compose.yml);
  - se no il server da solo: la cartella di BunkerPlex e' montata in /programma, i
    file nuovi vengono scritti li' e il server si riavvia per usarli.

Regole uguali allo script del PC (con cui divide strumenti/versione.json):
  - mai toccati catalogo, .env, chiave di firma, token;
  - si tolgono solo i file arrivati da un aggiornamento precedente;
  - la copia di sviluppo (cartella .git) non viene sovrascritta: li' i file
    del programma li gestisce git, cioe' l'aiutante.

Solo libreria standard: niente dipendenze.
"""
import hashlib
import json
import os
import re
import shutil
import tempfile
import threading
import time
import urllib.error
import urllib.request
import zipfile
from datetime import datetime
from pathlib import Path

PROGRAM = Path(os.environ.get("PROGRAM_DIR", "/programma"))
TOOLS = PROGRAM / "strumenti"
STATE_FILE = TOOLS / "versione.json"
# Copia dell'app Android (telefono e TV) per la prima installazione (vedi refresh_apps)
APK_FILE = PROGRAM / "apk" / "BunkerPlex.apk"
AGENT_FILE = TOOLS / "agente.json"
REQUEST_FILE = TOOLS / "richiesta-aggiornamento.json"
RESULT_FILE = TOOLS / "esito-aggiornamento.json"
AGENT_FRESH = 120             # secondi: l'aiutante scrive "ci sono" ogni 30
AGENT_PICKUP = 60             # se in questo tempo non prende la richiesta, non c'e'
AGENT_TIMEOUT = 45 * 60       # una ricostruzione di Docker da zero ci mette un po'
CHECK_EVERY = 10 * 60         # ogni quanto si chiede se e' uscita una release nuova

# I percorsi in versione.json sono scritti alla Windows (li legge anche Aggiorna.ps1)
PROTECTED_DIRS = ("data", "apk", ".git", "app\\android\\out", "app\\android\\keystore",
                  "android\\out", "android\\keystore")      # dove stavano prima
PROTECTED_FILES = {".env", "docker-compose.override.yml",
                   "strumenti\\github-token.txt", "strumenti\\versione.json",
                   "strumenti\\agente.json", "strumenti\\richiesta-aggiornamento.json",
                   "strumenti\\esito-aggiornamento.json", "strumenti\\aggiornamento.log",
                   "strumenti\\richiesta-cestino.json", "strumenti\\esito-cestino.json",
                   "strumenti\\migrazioni.json"}
# Se cambiano questi non basta riavviare il server: va rilanciato "Installa BunkerPlex"
NEEDS_HOST = {"server\\Dockerfile", "server\\requirements.txt", "docker-compose.yml"}
BUSY_SECONDS = 10 * 60        # un film in corso: l'aggiornamento automatico aspetta

_op = threading.Lock()        # un'operazione alla volta (controllo o installazione)
_guard = threading.Lock()
_status = {"phase": "", "checked_at": 0, "code": False, "docker": False, "error": "",
           "remote": "", "remote_version": ""}      # commit e numero dell'ultima release
_here = {"commit": None, "version": ""}             # commit e numero del programma su questo PC
_last_play = 0.0


def _set(**values):
    with _guard:
        _status.update(values)


def playing():
    """Chiamata dal server a ogni richiesta di video: qualcuno sta guardando."""
    global _last_play
    _last_play = time.time()


def busy():
    return time.time() - _last_play < BUSY_SECONDS


def _state():
    return _read_json(STATE_FILE) or {}


def _dev_copy():
    return (PROGRAM / ".git").exists()


def _read_json(path):
    try:
        return json.loads(path.read_text("utf-8-sig"))
    except Exception:
        return None


def _write_json(path, value):
    part = path.with_name(path.name + ".nuovo")
    part.write_text(json.dumps(value), "utf-8")
    os.replace(part, path)


def fingerprint():
    """La stessa impronta di strumenti/Impronta.ps1: riassume i file che decidono
    come gira il contenitore (server/ e docker-compose.yml)."""
    lines = []
    paths = []
    server = PROGRAM / "server"
    for folder, dirs, names in os.walk(server):
        dirs[:] = [d for d in dirs if d != "__pycache__"]
        for n in names:
            if n.endswith(".pyc") or n.endswith(".nuovo"):
                continue
            paths.append(Path(folder) / n)
    compose = PROGRAM / "docker-compose.yml"
    if compose.is_file():
        paths.append(compose)
    for p in paths:
        try:
            lines.append(p.relative_to(PROGRAM).as_posix() + ":" + _sha256(p).upper())
        except OSError:
            pass
    lines.sort()
    return hashlib.sha256("\n".join(lines).encode("utf-8")).hexdigest()[:16]


def stale():
    """True se il contenitore e' stato acceso con file diversi da quelli di
    adesso (es. pacchetti o Dockerfile nuovi): va ricostruito dall'aiutante."""
    running = os.environ.get("BUNKERPLEX_BUILD", "").strip()
    if not running or not (PROGRAM / "server").is_dir():
        return False     # acceso senza l'installazione di Windows (es. Mac): non si sa
    try:
        return fingerprint() != running
    except Exception:
        return False


def agent():
    """L'aiutante che sul PC puo' ricostruire Docker, come si e' presentato ({at, ip, ...}); vuoto se e' spento."""
    a = _read_json(AGENT_FILE)
    try:
        return a if abs(time.time() - float(a.get("at") or 0)) < AGENT_FRESH else {}
    except (AttributeError, TypeError, ValueError):
        return {}


def _git_head():
    """Copia di sviluppo: il commit in uso (HEAD), letto dalla cartella .git senza
    bisogno di git (il server non ce l'ha)."""
    g = PROGRAM / ".git"
    try:
        head = (g / "HEAD").read_text("ascii").strip()
        if not head.startswith("ref: "):
            return head
        ref = head[5:].strip()
        try:
            return (g / ref).read_text("ascii").strip()
        except OSError:
            for line in (g / "packed-refs").read_text("ascii").splitlines():
                parts = line.split()
                if len(parts) == 2 and parts[1] == ref:
                    return parts[0]
    except OSError:
        pass
    return ""


def _read_here():
    """Rilegge dal disco commit e numero del programma su questo PC."""
    state = {"commit": _git_head()} if _dev_copy() else _state()
    _here.update(commit=str(state.get("commit") or ""), version=str(state.get("version") or "").lstrip("v"))
    return _here["commit"]


def current_commit():
    """Il commit del programma su questo PC. Riletto a ogni controllo e dopo ogni
    installazione, non a ogni richiesta: dal disco di Windows costa."""
    return _read_here() if _here["commit"] is None else _here["commit"]


def release():
    """Il numero di versione di questo server (es. 3.117.5), oppure "" se non e' ancora
    noto: sta in versione.json; la copia di sviluppo lo sa dal servizio account, se e'
    all'ultima release."""
    commit = current_commit()
    return _here["version"] or (_status["remote_version"] if commit and commit == _status["remote"] else "")


# ---- Le domande al servizio account ----------------------------------------------

def _fetch(path, accept="application/vnd.github+json", timeout=20, dest=None):
    """Chiede 'path' al servizio account. Pacchetti e allegati non passano da li':
    risponde con un rimando all'indirizzo di GitHub."""
    from accounts import cloud_url
    req = urllib.request.Request(cloud_url() + path, headers={"Accept": accept, "User-Agent": "BunkerPlex-updater"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        if dest is None:
            return resp.read()
        with open(dest, "wb") as out:
            shutil.copyfileobj(resp, out, 1 << 20)
    return None


def _github(path, **kw):
    return _fetch("/aggiornamenti/" + path, **kw)


def latest_release():
    """Chiede qual e' l'ultima release del server. Restituisce il commit; il numero
    resta in _status."""
    rel = json.loads(_fetch("/release")).get("release") or {}
    commit = str(rel.get("commit") or "")
    if not re.fullmatch(r"[0-9a-f]{40}", commit):
        raise ValueError("release senza commit")
    _set(remote=commit, remote_version=str(rel.get("version") or ""))
    return commit


def _compare(old, new):
    return json.loads(_github(f"compare/{old}...{new}"))


def changes(old, new, limit=20):
    """Le novita' tra due commit, come elenco di frasi (dai messaggi dei commit)."""
    if not old or not new:
        return []
    out = []
    for c in reversed(_compare(old, new).get("commits") or []):         # dalla piu' recente
        if len(c.get("parents") or []) > 1:
            continue
        line = str((c.get("commit") or {}).get("message") or "").split("\n", 1)[0].strip()
        if line and line not in out:
            out.append(line)
    return out[:limit]


def _sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def _ahead(here, sha):
    """La copia di sviluppo puo' stare gia' piu' avanti dell'ultima release (git pull
    fatto a mano): allora non c'e' niente da installare."""
    try:
        return _compare(here, sha).get("status") == "behind"
    except urllib.error.HTTPError:       # commit che su GitHub non c'e': cosa non va lo dice l'aiutante
        return False


def _check():
    """Guarda cosa c'e' da installare (code: i file, docker: il contenitore) e
    restituisce il commit dell'ultima release, o None se non si riesce a saperlo."""
    if not TOOLS.is_dir():
        return None
    try:
        sha = latest_release()
    except Exception as ex:
        if not _status["error"]:
            print("Ultima release non letta:", repr(ex), flush=True)
        _set(error="Il servizio BunkerPlex non risponde: il PC è collegato a Internet?", checked_at=time.time())
        return None
    here = _read_here()
    code = here != sha
    if code and _dev_copy():
        # La copia di sviluppo la aggiorna git, cioe' l'aiutante sul PC
        code = bool(agent()) and not _ahead(here, sha)
    # Docker da riallineare: conta solo se c'e' l'aiutante, l'unico che puo' farlo
    _set(code=code, docker=bool(agent()) and stale(), error="", checked_at=time.time())
    return sha


def check():
    """Controlla se c'e' qualcosa di nuovo (non installa niente)."""
    if not _op.acquire(blocking=False):
        return
    try:
        _check()
    except Exception as ex:
        _set(error=f"Controllo non riuscito: {ex}")
    finally:
        _op.release()


def _protected(rel):
    r = rel.replace("/", "\\")
    if not r or r.startswith("\\") or ":" in r or ".." in r.split("\\"):
        return True
    if any(r == d or r.startswith(d + "\\") for d in PROTECTED_DIRS):
        return True
    return r in PROTECTED_FILES


def _same(a, b):
    try:
        return a.stat().st_size == b.stat().st_size and _sha256(a) == _sha256(b)
    except OSError:
        return False


def _keep_exec(path, mode):
    """Rende eseguibile il file se lo e' nello zip (su Windows non cambia niente)."""
    if mode & 0o111:
        try:
            os.chmod(path, path.stat().st_mode | 0o755)
        except OSError:
            pass


def _install_files(sha):
    """Scarica il pacchetto del programma e copia i file cambiati. Restituisce
    l'elenco (alla Windows) dei file nuovi, cambiati o tolti."""
    old = _state()
    touched = []
    with tempfile.TemporaryDirectory(prefix="bunkerplex-") as tmp:
        tmp = Path(tmp)
        _github(f"zipball/{sha}", timeout=120, dest=tmp / "p.zip")
        with zipfile.ZipFile(tmp / "p.zip") as z:
            names = [n for n in z.namelist() if not n.endswith("/")]
            if not names:
                raise RuntimeError("pacchetto vuoto")
            top = names[0].split("/", 1)[0] + "/"
            if not all(n.startswith(top) for n in names) or top + "strumenti/Aggiorna.ps1" not in names:
                raise RuntimeError("il pacchetto scaricato non sembra BunkerPlex")
            files = []
            for name in names:
                rel = name[len(top):].replace("/", "\\")
                if _protected(rel):
                    continue
                files.append(rel)
                fresh = tmp / "f"
                with z.open(name) as src, open(fresh, "wb") as out:
                    shutil.copyfileobj(src, out, 1 << 20)
                dest = PROGRAM / rel.replace("\\", "/")
                # I permessi di esecuzione (es. "Installa BunkerPlex.command" sul
                # Mac) viaggiano nello zip: senza, il doppio clic non lo apre piu'
                mode = (z.getinfo(name).external_attr >> 16) & 0o777
                if dest.is_file() and _same(fresh, dest):
                    _keep_exec(dest, mode)
                    continue
                dest.parent.mkdir(parents=True, exist_ok=True)
                part = dest.with_name(dest.name + ".nuovo")
                shutil.copyfile(fresh, part)
                _keep_exec(part, mode)
                touched.append(rel)
    # Prima tutti accanto, poi lo scambio, tutto insieme: se il disco si riempie o si
    # stacca a meta' resta il programma di prima, non meta' vecchio e meta' nuovo
    for rel in touched:
        dest = PROGRAM / rel.replace("\\", "/")
        os.replace(dest.with_name(dest.name + ".nuovo"), dest)
    for gone in old.get("files") or []:
        gone = str(gone)
        if gone in files or _protected(gone):
            continue
        path = PROGRAM / gone.replace("\\", "/")
        if path.is_file():
            try:
                path.unlink()
                touched.append(gone)
            except OSError:
                pass
    _write_json(STATE_FILE, {"commit": sha, "version": _status["remote_version"],
                             "date": datetime.now().strftime("%Y-%m-%dT%H:%M:%S"), "files": files})
    _read_here()
    return touched


def _restart():
    # Docker riaccende il contenitore da solo (restart: unless-stopped) con i file nuovi
    time.sleep(2.5)
    os._exit(0)


def _install():
    try:
        _set(phase="installing", error="")
        sha = _check()
        if not sha or not _status["code"]:
            return
        touched = _install_files(sha)
        _set(code=False)
        if any(t in NEEDS_HOST for t in touched):
            _set(phase="host")
        elif any(t.startswith("server\\") for t in touched):
            _set(phase="restarting")
            threading.Thread(target=_restart, daemon=True).start()
    except Exception as ex:
        print("Aggiornamento non riuscito:", repr(ex), flush=True)
        _set(error=f"{ex}" or "errore sconosciuto")
    finally:
        if _status["phase"] == "installing":
            _set(phase="")
        _op.release()


def _follow_agent(rid, started, asked):
    """Segue il lavoro dell'aiutante sul PC finche' non scrive l'esito. Se nel
    frattempo il contenitore viene ricostruito, questo server si spegne: quello
    nuovo riprende a seguirlo da resume()."""
    try:
        _set(phase="pc", error="")
        seen = not asked
        lost = 0.0
        while time.time() - started < AGENT_TIMEOUT:
            r = _read_json(RESULT_FILE) or {}
            if str(r.get("id")) == rid:
                seen = True
                # L'aiutante "batte" anche mentre lavora: se tace, il PC e' stato
                # spento o il disco scollegato a meta'
                if r.get("phase") != "done" and not agent():
                    lost = lost or time.time()
                    if time.time() - lost > AGENT_FRESH:
                        _set(error="L'aiutante sul PC si è fermato a metà aggiornamento: "
                                   "rilancia «Installa BunkerPlex» sul computer")
                        return
                else:
                    lost = 0.0
                if r.get("phase") == "done":
                    if r.get("ok"):
                        _set(code=False, docker=False)
                        try:
                            _check()
                        except Exception as ex:
                            print("Controllo dopo l'aiutante non riuscito:", repr(ex), flush=True)
                    else:
                        _set(error=str(r.get("message") or "Aggiornamento non riuscito sul PC"))
                    return
            elif asked and not seen and time.time() - started > AGENT_PICKUP and REQUEST_FILE.exists():
                REQUEST_FILE.unlink(missing_ok=True)
                _set(error="L'aiutante degli aggiornamenti sul PC non risponde: "
                           "rilancia «Installa BunkerPlex» sul computer")
                return
            time.sleep(2)
        _set(error="L'aggiornamento sul PC non ha finito in tempo: "
                   "guarda strumenti\\aggiornamento.log sul PC")
    except Exception as ex:
        print("Aggiornamento tramite l'aiutante non riuscito:", repr(ex), flush=True)
        _set(error=f"{ex}" or "errore sconosciuto")
    finally:
        if _status["phase"] == "pc":
            _set(phase="")
        _op.release()


def _ask_agent():
    rid = os.urandom(8).hex()
    try:
        _write_json(REQUEST_FILE, {"id": rid, "at": int(time.time())})
    except Exception as ex:
        _set(error=f"Non riesco a scrivere la richiesta per il PC: {ex}")
        _op.release()
        return
    _follow_agent(rid, time.time(), True)


def resume():
    """All'avvio del server: se l'aiutante sta ancora lavorando (ha appena
    riacceso questo contenitore) si continua a mostrare l'aggiornamento in corso."""
    r = _read_json(RESULT_FILE) or {}
    try:
        at = float(r.get("at") or 0)
    except (TypeError, ValueError):
        return
    if r.get("phase") != "running" or time.time() - at > AGENT_TIMEOUT or not r.get("id"):
        return
    if not _op.acquire(blocking=False):
        return
    threading.Thread(target=_follow_agent, args=(str(r["id"]), at, False), daemon=True).start()


def start_install():
    """Installa in sottofondo cio' che c'e' di nuovo. False se e' gia' in corso.
    Con l'aiutante acceso sul PC lo fa lui (Docker compreso), altrimenti il server."""
    if _status["phase"] in ("restarting", "host", "pc") or not _op.acquire(blocking=False):
        return False
    target = _ask_agent if agent() and TOOLS.is_dir() else _install
    threading.Thread(target=target, daemon=True).start()
    return True


def available():
    return bool(_status["code"] or _status["docker"])


def _number(tag, prefix="v"):
    """v3.117.5 -> (3, 117, 5). None se il tag non e' di quella linea (l'app: app-v3.39.2)."""
    m = re.fullmatch(re.escape(prefix) + r"(\d+(?:\.\d+)+)", str(tag or ""))
    return tuple(int(n) for n in m[1].split(".")) if m else None


# Le novita' delle ultime release del server (tag v1.2...), lette dalle note che
# il giro su GitHub scrive in ogni release: si mostrano nella pagina degli
# aggiornamenti. Si rileggono ogni mezz'ora, mai piu' di una lettura alla volta.
CHANGELOG_COUNT = 5
CHANGELOG_EVERY = 30 * 60
_changelog = {"at": 0.0, "items": []}
_changelog_lock = threading.Lock()


def _release_lines(body):
    """Le righe di «Novita'» di una release, senza autore, aree e link al commit."""
    out = []
    for line in str(body or "").splitlines():
        line = line.strip()
        if not line.startswith("- "):
            continue
        line = line[2:].split(" — _", 1)[0]
        line = line.split(" ([", 1)[0].strip()
        while line.endswith(")") and " (#" in line:          # (#51): il numero della PR
            line = line[:line.rindex(" (#")].rstrip()
        if line and line not in out:
            out.append(line)
    return out[:12]


def _read_changelog():
    rels = [r for r in json.loads(_github("releases?per_page=40"))
            if not r.get("draft") and _number(r.get("tag_name"))]
    rels.sort(key=lambda r: _number(r["tag_name"]), reverse=True)
    return [{"version": r["tag_name"][1:], "date": str(r.get("published_at") or "")[:10],
             "changes": _release_lines(r.get("body"))} for r in rels[:CHANGELOG_COUNT]]


def changelog():
    """Le ultime 5 release del server (la piu' nuova prima). Mai un errore: se
    GitHub non risponde resta l'elenco di prima."""
    if time.time() - _changelog["at"] < CHANGELOG_EVERY:
        return _changelog["items"]
    if not _changelog_lock.acquire(blocking=False):
        return _changelog["items"]
    try:
        _changelog["items"] = _read_changelog()
        _changelog["at"] = time.time()
    except Exception as ex:
        _changelog["at"] = time.time() - CHANGELOG_EVERY + 120     # si riprova tra 2 minuti
        print("Novita' delle release non lette:", repr(ex), flush=True)
    finally:
        _changelog_lock.release()
    return _changelog["items"]


def snapshot():
    """Lo stato da mostrare nell'interfaccia."""
    with _guard:
        out = dict(_status)
    out.update({
        "enabled": TOOLS.is_dir(),
        "dev_copy": _dev_copy(),
        "release": release(),
        "commit": current_commit()[:7],
        "remote": out["remote"][:7],
        "agent": bool(agent()),
        "available": bool(out["code"] or out["docker"]),
        # Un player aperto si fa sentire ogni 10 secondi, anche in pausa
        "watching": time.time() - _last_play < 40,
    })
    return out


# ---- La copia dell'app Android, solo per installarla la prima volta ----------------
# L'app (telefono e TV) si aggiorna da sola dalle sue release su GitHub (app-v*), senza
# passare dal server. Il server ne tiene una copia in apk\ per la prima installazione
# (QR per il telefono, installazione sulla TV dal PC). La copia si rinnova per conto
# suo, ogni 6 ore: non fa parte dell'aggiornamento del server.
APPS_EVERY = 6 * 3600
_apps = {"at": 0.0}
_apps_lock = threading.Lock()


def _latest_app():
    """L'APK dell'ultima release dell'app (l'allegato, come lo descrive GitHub), o None.
    Si parte dai tag della linea: le release del server escono molto piu' spesso e
    spingerebbero quelle dell'app fuori dall'elenco."""
    tags = [str(r.get("ref") or "").removeprefix("refs/tags/") for r in json.loads(_github("git/matching-refs/tags/app-v"))]
    tags = sorted((t for t in tags if _number(t, "app-v")), key=lambda t: _number(t, "app-v"), reverse=True)
    for tag in tags[:3]:              # un tag appena creato puo' non avere ancora la release
        try:
            rel = json.loads(_github(f"releases/tags/{tag}"))
        except urllib.error.HTTPError:
            continue
        if rel.get("draft") or rel.get("prerelease"):
            continue
        asset = next((a for a in rel.get("assets") or [] if a.get("name") == APK_FILE.name), None)
        if asset:
            return asset
    return None


def _newer(asset, path):
    """L'allegato della release e' piu' nuovo del file sul disco?"""
    if not path.is_file():
        return True
    st = path.stat()
    try:
        # Un APK compilato qui dopo l'ultima pubblicazione e' piu' nuovo: resta lui
        if st.st_mtime >= datetime.fromisoformat(str(asset.get("updated_at"))).timestamp():
            return False
    except ValueError:
        pass
    digest = str(asset.get("digest") or "")
    if digest.startswith("sha256:"):
        return _sha256(path) != digest[7:].lower()
    return st.st_size != asset.get("size")


def _download_app(asset, dest):
    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_name(dest.name + ".nuovo")
    try:
        _github(f"releases/assets/{asset['id']}", accept="application/octet-stream", timeout=300, dest=part)
        with open(part, "rb") as f:
            head = f.read(2)
        if part.stat().st_size != asset.get("size") or head != b"PK":
            raise RuntimeError("app scaricata a metà")
        os.replace(part, dest)
    finally:
        part.unlink(missing_ok=True)


def refresh_apps(force=False):
    """Rinnova la copia dell'app se su GitHub ce n'e' una piu' nuova. True se ora c'e'."""
    if (force or time.time() - _apps["at"] >= APPS_EVERY) and PROGRAM.is_dir() and _apps_lock.acquire(blocking=False):
        try:
            asset = _latest_app()
            if asset and _newer(asset, APK_FILE):
                _download_app(asset, APK_FILE)
            _apps["at"] = time.time()
        except Exception as ex:
            _apps["at"] = time.time() - APPS_EVERY + 600         # si riprova tra 10 minuti
            print("Copia dell'app non rinnovata:", repr(ex), flush=True)
        finally:
            _apps_lock.release()
    return APK_FILE.is_file()


def apps_loop():
    time.sleep(120)
    while True:
        refresh_apps()
        time.sleep(600)


def loop(auto, on_new):
    """Ogni dieci minuti, se nessuno sta guardando: e' uscita una versione nuova? Lo dice
    al proprietario (on_new) e, se auto(), la installa. Se non riesce, riprova al giro dopo."""
    time.sleep(90)
    while True:
        try:
            if not busy() and _status["phase"] != "host":
                check()
                if available():
                    try:
                        on_new()
                    except Exception as ex:      # un avviso che non parte non deve fermare gli aggiornamenti
                        print("Avviso della versione nuova non preparato:", repr(ex), flush=True)
                    if auto():
                        start_install()
        except Exception as ex:
            print("Controllo degli aggiornamenti non riuscito:", repr(ex), flush=True)
        time.sleep(CHECK_EVERY)
