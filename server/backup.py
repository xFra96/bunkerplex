"""Backup del server: visti, punti di ripresa, profili, raccolte, correzioni delle
schede e impostazioni (il database e config.json), mai i video.

- Ogni giorno una copia nella cartella data/backup (le ultime 7 giornaliere piu'
  una a settimana per 4 settimane): serve se il catalogo si rovina o si sbaglia qualcosa.
- La stessa copia, cifrata, va anche nell'account del proprietario (servizio account):
  serve se si rompe il disco o si cambia PC. Si ripristina da un server nuovo adottato
  con lo stesso account.
- Il ripristino si prepara in data/ripristino e si applica alla riaccensione, prima
  di aprire il catalogo (apply_pending).
- Impostazioni o catalogo rovinati (la corrente che va via mentre il PC scrive) tornano da
  soli com'erano nell'ultimo backup (mend).

Locandine, sigle riconosciute e Tailscale non entrano: si rifanno da soli.
"""
import io
import json
import os
import shutil
import sqlite3
import threading
import time
import zipfile
import zlib
from datetime import datetime
from pathlib import Path

FORMAT = 1
DB_NAME = "bunkerplex.db"
# Altri file piccoli del catalogo che vale la pena tenere
EXTRA_FILES = ("config.json", "cast.json", "share_cert.pem", "share_key.pem")
EXTRA_DIRS = ("subs",)               # sottotitoli scaricati da internet
KEEP_DAILY = 7
KEEP_WEEKLY = 4
EVERY = 24 * 3600
# Nell'account va solo se sta in questi limiti (il catalogo di Fra Server: ~1,5 MB)
CLOUD_MAX = 20 * 1024 * 1024
# Le impostazioni che appartengono a questa installazione, non al catalogo: in un
# ripristino restano quelle di adesso (chi e' il server, il suo account, gli aggiornamenti)
KEEP_CONFIG = ("server_cred", "pc_id", "machine_id", "media_secret", "accounts_adopted",
               "seen_commit", "update_notice", "notified_update", "public_url", "public_known",
               "tmdb_shared", "backup_key", "backup")


saving = threading.Lock()


def save_file(path, blob):
    """Scrive tutto il file o niente: prima a parte, e davvero sul disco, poi lo scambio. Senza fsync, se
    in quel momento va via la corrente, Windows puo' lasciare un file della misura giusta ma pieno di zeri.
    Uno alla volta: in due sullo stesso file si sciuperebbero il pezzo a parte."""
    new = path.with_name(path.name + ".nuovo")
    with saving:
        with new.open("wb") as f:
            f.write(blob)
            f.flush()
            os.fsync(f.fileno())
        os.replace(new, path)


def sound(path):
    """Impostazioni o catalogo si leggono ancora? (Un disco che adesso non risponde non vuol dire rovinati.)"""
    try:
        if path.suffix == ".json":
            return isinstance(json.loads(path.read_bytes()), dict)
        con = sqlite3.connect(str(path), timeout=30)
        try:
            return con.execute("PRAGMA quick_check(1)").fetchone()[0] == "ok" and path.stat().st_size > 0
        finally:
            con.close()
    except (OSError, sqlite3.OperationalError):
        return True
    except (ValueError, sqlite3.DatabaseError):
        return False


def folder(data):
    return Path(data) / "backup"


def pending_dir(data):
    return Path(data) / "ripristino"


def make(data, label=""):
    """Crea un backup in data/backup e ne restituisce il percorso."""
    data = Path(data)
    out = folder(data)
    out.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    name = f"bunkerplex-{stamp}{('-' + label) if label else ''}.zip"
    part = out / (name + ".parziale")
    snap = out / (name + ".db")
    try:
        # Copia coerente anche mentre il server scrive (API di backup di SQLite)
        src = sqlite3.connect(str(data / DB_NAME), timeout=30)
        dst = sqlite3.connect(str(snap))
        try:
            src.backup(dst)
        finally:
            dst.close()
            src.close()
        if not sound(snap):          # non deve prendere il posto delle copie buone
            raise ValueError("il catalogo è rovinato")
        with zipfile.ZipFile(part, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as z:
            z.writestr("backup.json", json.dumps({"format": FORMAT, "created": time.time()}))
            z.write(snap, DB_NAME)
            for f in EXTRA_FILES:
                if (data / f).is_file():
                    z.write(data / f, f)
            for d in EXTRA_DIRS:
                base = data / d
                if base.is_dir():
                    for p in sorted(base.rglob("*")):
                        if p.is_file():
                            z.write(p, p.relative_to(data).as_posix())
        os.replace(part, out / name)
    finally:
        snap.unlink(missing_ok=True)
        part.unlink(missing_ok=True)
    return out / name


def listing(data):
    out = folder(data)
    if not out.is_dir():
        return []
    rows = []
    for p in out.glob("bunkerplex-*.zip"):
        st = p.stat()
        rows.append({"name": p.name, "size": st.st_size, "t": st.st_mtime})
    rows.sort(key=lambda r: r["t"], reverse=True)
    return rows


def prune(data):
    """Tiene le ultime KEEP_DAILY copie e una a settimana per KEEP_WEEKLY settimane.
    Le copie fatte prima di un ripristino restano finche' non sono le piu' vecchie."""
    rows = listing(data)
    keep = {r["name"] for r in rows[:KEEP_DAILY]}
    weeks = set()
    for r in rows:
        w = datetime.fromtimestamp(r["t"]).strftime("%G-%V")
        if w not in weeks and len(weeks) < KEEP_WEEKLY:
            weeks.add(w)
            keep.add(r["name"])
    for r in rows:
        if r["name"] not in keep:
            (folder(data) / r["name"]).unlink(missing_ok=True)


def check(blob):
    """Un backup valido? Restituisce i nomi dei file, o solleva ValueError."""
    try:
        with zipfile.ZipFile(io.BytesIO(blob)) as z:
            names = z.namelist()
            meta = json.loads(z.read("backup.json"))
            if "config.json" in names:
                json.loads(z.read("config.json"))
            if DB_NAME not in names or int(meta.get("format", 0)) > FORMAT:
                raise ValueError("backup non riconosciuto")
            for n in names:
                if n.startswith("/") or ".." in Path(n).parts:
                    raise ValueError("backup non valido")
            # Il catalogo dentro deve aprirsi
            tmp = Path(os.environ.get("TMPDIR", "/tmp")) / f"bp-check-{os.getpid()}.db"
            try:
                tmp.write_bytes(z.read(DB_NAME))
                if not sound(tmp):
                    raise ValueError("il catalogo nel backup è rovinato")
                con = sqlite3.connect(str(tmp))
                try:
                    con.execute("SELECT COUNT(*) FROM items").fetchone()
                finally:
                    con.close()
            finally:
                tmp.unlink(missing_ok=True)
            return names
    except (zipfile.BadZipFile, zlib.error, KeyError, sqlite3.Error, json.JSONDecodeError) as ex:
        raise ValueError("backup non valido") from ex


def mend(data):
    """Alla riaccensione, prima di tutto: impostazioni o catalogo che non si leggono piu' tornano com'erano
    nell'ultimo backup buono. Senza impostazioni il server ripartirebbe come nuovo, senza raccolte e fuori
    dall'account; col catalogo rovinato non ripartirebbe. Quello che e' cambiato da allora lo rimettono
    l'account (visti, punti di ripresa) e la lettura delle raccolte. Il file rovinato resta li' accanto."""
    data = Path(data)
    bad = [f for f in ("config.json", DB_NAME) if (data / f).is_file() and not sound(data / f)]
    good, name, trouble = {}, "", None
    for r in listing(data) if bad else ():
        try:
            blob = (folder(data) / r["name"]).read_bytes()
            check(blob)
            with zipfile.ZipFile(io.BytesIO(blob)) as z:
                good, name = {f: z.read(f) for f in bad}, r["name"]
            break
        except (OSError, ValueError, KeyError) as ex:
            trouble = ex if isinstance(ex, OSError) else trouble
            print("Backup saltato, non si legge:", r["name"], flush=True)
    if trouble and not good:
        raise trouble            # i backup ci sono, e' il disco che adesso non risponde: non si riparte da zero
    for f in bad:
        aside = f + ".rovinato"
        shutil.copyfile(data / f, data / aside)
        for x in ("-wal", "-shm"):   # le scritture in sospeso sono di quello rovinato: col nuovo farebbero danni
            if (data / (f + x)).exists():
                os.replace(data / (f + x), data / (aside + x))
        if f in good:
            save_file(data / f, good[f])
        else:
            (data / f).unlink()
        print(f"{f} era rovinato:", f"rimesso quello del backup {name}" if good else "nessun backup buono, si riparte da zero",
              flush=True)
    if DB_NAME in good:
        close_sessions(data / DB_NAME)
    if good:
        cfg = read_config(data)
        cfg["backup"] = dict(cfg.get("backup") or {}, restored=time.time())
        save_file(data / "config.json", json.dumps(cfg, ensure_ascii=False, indent=1).encode("utf-8"))


def close_sessions(db):
    """Un catalogo di un backup ha gli ingressi di allora, anche quelli chiusi dopo: si rientra (l'app da sola)."""
    con = sqlite3.connect(str(db))
    try:
        con.execute("DELETE FROM user_sessions")
        con.commit()
    except sqlite3.Error:
        pass
    finally:
        con.close()


def prepare(data, blob):
    """Mette da parte il backup da ripristinare: si applica alla riaccensione."""
    check(blob)
    pend = pending_dir(data)
    shutil.rmtree(pend, ignore_errors=True)
    pend.mkdir(parents=True)
    part = pend / "backup.zip.parziale"
    part.write_bytes(blob)
    os.replace(part, pend / "backup.zip")


def read_config(folder):
    try:
        return json.loads((folder / "config.json").read_bytes())
    except Exception:
        return {}


def apply_pending(data):
    """Alla riaccensione, prima di aprire il catalogo: se c'e' un ripristino pronto,
    salva una copia di com'era e mette al suo posto quello del backup.
    Restituisce True se ha ripristinato."""
    data = Path(data)
    pend = pending_dir(data)
    src = pend / "backup.zip"
    if not src.is_file():
        return False
    try:
        blob = src.read_bytes()
        check(blob)
        if (data / DB_NAME).is_file():
            try:
                make(data, "prima-del-ripristino")
            except Exception as ex:
                print("Copia prima del ripristino non riuscita:", repr(ex), flush=True)
        # Il nuovo si prepara tutto da parte: se qualcosa va storto (es. disco pieno) ci si ferma
        # prima di toccare il catalogo di adesso
        new = pend / "nuovo"
        with zipfile.ZipFile(io.BytesIO(blob)) as z:
            z.extractall(new)
        (new / "backup.json").unlink()
        # Le impostazioni dell'installazione di adesso (chi e' il server, il suo account) restano
        now_cfg, cfg = read_config(data), read_config(new)
        for k in KEEP_CONFIG:
            if k in now_cfg:
                cfg[k] = now_cfg[k]
            else:
                cfg.pop(k, None)
        cfg["backup"] = dict(cfg.get("backup") or {}, restored=time.time())
        (new / "config.json").write_text(json.dumps(cfg, indent=1), "utf-8")
        close_sessions(new / DB_NAME)
        # Poi si scambia
        for x in ("", "-wal", "-shm"):
            (data / (DB_NAME + x)).unlink(missing_ok=True)
        for d in EXTRA_DIRS:
            if (new / d).is_dir():
                shutil.rmtree(data / d, ignore_errors=True)
        for f in [f for f in new.rglob("*") if f.is_file()]:
            dest = data / f.relative_to(new)
            dest.parent.mkdir(parents=True, exist_ok=True)
            os.replace(f, dest)
        print("Backup ripristinato", flush=True)
        return True
    except Exception as ex:
        print("Ripristino del backup non riuscito:", repr(ex), flush=True)
        return False
    finally:
        shutil.rmtree(pend, ignore_errors=True)


# ---- Copia nell'account: cifrata con una chiave di questo server --------------------

def encrypt(key_hex, blob):
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    nonce = os.urandom(12)
    return nonce + AESGCM(bytes.fromhex(key_hex)).encrypt(nonce, blob, b"bunkerplex-backup")


def decrypt(key_hex, blob):
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    return AESGCM(bytes.fromhex(key_hex)).decrypt(blob[:12], blob[12:], b"bunkerplex-backup")


def new_key():
    return os.urandom(32).hex()
