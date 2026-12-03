"""Migrazioni dell'installazione: lavori da fare una volta sola sui file della
cartella di BunkerPlex quando un aggiornamento cambia qualcosa di come e' fatta
(es. cartelle spostate). Le lancia il server da solo all'avvio, quindi subito
dopo ogni aggiornamento (da solo o dalle impostazioni): nessuno deve fare niente.

Regole:
  - ogni migrazione ha un nome fisso e, riuscita, si segna in
    strumenti/migrazioni.json: non si ripete;
  - se non riesce si riprova al prossimo avvio, senza fermare il server;
  - non tocca mai i file del programma (quelli li porta l'aggiornamento) ne'
    data/: sposta solo i file che restano sul disco (chiavi, certificati,
    risultati delle compilazioni) e toglie le cartelle rimaste vuote;
  - non sovrascrive mai: se al posto nuovo c'e' gia' un file diverso, il vecchio
    resta dov'e'.

Per aggiungerne una: una funzione def m_<cosa>(root) e il suo nome in MIGRATIONS,
sempre in fondo (l'ordine conta).
"""
import filecmp
import json
import os
import shutil
from datetime import datetime
from pathlib import Path

PROGRAM = Path(os.environ.get("PROGRAM_DIR", "/programma"))
STATE = Path("strumenti") / "migrazioni.json"


def _log(msg):
    print("Migrazioni:", msg, flush=True)


def _move(src, dst):
    """Sposta un file o una cartella senza sovrascrivere niente."""
    if not src.exists():
        return
    if src.is_dir():
        for child in list(src.iterdir()):
            _move(child, dst / child.name)
        _prune(src)
        return
    if dst.exists():
        if dst.is_file() and filecmp.cmp(src, dst, shallow=False):
            src.unlink()          # gia' copiato uguale: il vecchio non serve
        else:
            _log(f"lascio {src}: al posto nuovo c'e' gia' un file diverso")
        return
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.move(str(src), str(dst))


def _prune(folder):
    """Toglie la cartella e le sottocartelle rimaste vuote (mai file)."""
    if not folder.is_dir():
        return
    for d, dirs, files in os.walk(folder, topdown=False):
        try:
            os.rmdir(d)
        except OSError:
            pass


def _remove_tree(path):
    if path.is_dir():
        shutil.rmtree(path, ignore_errors=True)
    elif path.exists():
        path.unlink()


def m_cartelle_app(root):
    """Dicembre 2026 (server v3.57.3): android/, ios/ e tizen/ sono passate in
    app/android, app/ios e app/samsung; docs/ e' uscita dal programma."""
    old, new = root / "android", root / "app" / "android"
    # Chiave di firma dell'app, compilazioni e configurazione Firebase locali
    _move(old / "keystore", new / "keystore")
    _move(old / "out", new / "out")
    _move(old / "app" / "google-services.json", new / "app" / "google-services.json")
    # Certificati Samsung per firmare l'app delle TV
    _move(root / "tizen" / "certificati", root / "app" / "samsung" / "certificati")
    # Avanzi delle compilazioni locali: si rifanno da soli
    for cache in (".gradle", "build", "app/build", "local.properties"):
        _remove_tree(old / cache)
    for name in ("android", "ios", "tizen", "docs"):
        _prune(root / name)


MIGRATIONS = [
    ("2026-12-cartelle-app", m_cartelle_app),
]


def _read(path):
    try:
        return json.loads(path.read_text("utf-8"))
    except (OSError, ValueError):
        return {}


def run(root=None):
    """Esegue le migrazioni non ancora fatte. Restituisce i nomi di quelle riuscite ora."""
    root = Path(root or PROGRAM)
    if not (root / "server").is_dir() or not (root / "strumenti").is_dir():
        return []                 # acceso senza la cartella di BunkerPlex: niente da fare
    path = root / STATE
    state = _read(path)
    done = dict(state.get("fatte") or {})
    now = []
    for name, fn in MIGRATIONS:
        if name in done:
            continue
        try:
            fn(root)
        except Exception as ex:
            _log(f"{name} non riuscita, riprovo al prossimo avvio: {ex!r}")
            break                 # le successive possono dipendere da questa
        done[name] = datetime.now().strftime("%Y-%m-%dT%H:%M:%S")
        now.append(name)
        _log(f"{name} fatta")
    if now:
        part = path.with_name(path.name + ".nuovo")
        part.write_text(json.dumps({"fatte": done}, indent=1), "utf-8")
        os.replace(part, path)
    return now
