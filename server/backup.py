"""Backup del server: visti, punti di ripresa, profili, raccolte, correzioni delle
schede e impostazioni (il database e config.json), mai i video.

- Ogni giorno una copia nella cartella data/backup (le ultime 7 giornaliere piu'
  una a settimana per 4 settimane): serve se il catalogo si rovina o si sbaglia qualcosa.
- La stessa copia, cifrata, va anche nell'account del proprietario (servizio account):
  serve se si rompe il disco o si cambia PC. Si ripristina da un server nuovo adottato
  con lo stesso account.
- Il ripristino si prepara in data/ripristino e si applica alla riaccensione, prima
  di aprire il catalogo (apply_pending).

Locandine, sigle riconosciute e Tailscale non entrano: si rifanno da soli.
"""
import io
import json
import os
import shutil
import sqlite3
import time
import zipfile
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
               "seen_commit", "update_notice", "notified_update", "presence", "public",
               "tmdb_shared", "backup_key", "backup")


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
            if DB_NAME not in names or int(meta.get("format", 0)) > FORMAT:
                raise ValueError("backup non riconosciuto")
            for n in names:
                if n.startswith("/") or ".." in Path(n).parts:
                    raise ValueError("backup non valido")
            # Il catalogo dentro deve aprirsi
            tmp = Path(os.environ.get("TMPDIR", "/tmp")) / f"bp-check-{os.getpid()}.db"
            try:
                tmp.write_bytes(z.read(DB_NAME))
                con = sqlite3.connect(str(tmp))
                try:
                    if con.execute("PRAGMA quick_check").fetchone()[0] != "ok":
                        raise ValueError("il catalogo nel backup è rovinato")
                    con.execute("SELECT COUNT(*) FROM items").fetchone()
                finally:
                    con.close()
            finally:
                tmp.unlink(missing_ok=True)
            return names
    except (zipfile.BadZipFile, KeyError, sqlite3.Error, json.JSONDecodeError) as ex:
        raise ValueError("backup non valido") from ex


def prepare(data, blob):
    """Mette da parte il backup da ripristinare: si applica alla riaccensione."""
    check(blob)
    pend = pending_dir(data)
    shutil.rmtree(pend, ignore_errors=True)
    pend.mkdir(parents=True)
    part = pend / "backup.zip.parziale"
    part.write_bytes(blob)
    os.replace(part, pend / "backup.zip")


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
        try:
            now_cfg = json.loads((data / "config.json").read_text("utf-8"))
        except Exception:
            now_cfg = {}
        with zipfile.ZipFile(io.BytesIO(blob)) as z:
            for x in ("", "-wal", "-shm"):
                (data / (DB_NAME + x)).unlink(missing_ok=True)
            for d in EXTRA_DIRS:
                if any(n.startswith(d + "/") for n in z.namelist()):
                    shutil.rmtree(data / d, ignore_errors=True)
            for n in z.namelist():
                if n == "backup.json" or n.endswith("/"):
                    continue
                dest = data / n
                dest.parent.mkdir(parents=True, exist_ok=True)
                part = dest.with_name(dest.name + ".parziale")
                part.write_bytes(z.read(n))
                os.replace(part, dest)
        # Le impostazioni dell'installazione di adesso (chi e' il server, il suo account) restano
        try:
            cfg = json.loads((data / "config.json").read_text("utf-8"))
        except Exception:
            cfg = {}
        for k in KEEP_CONFIG:
            if k in now_cfg:
                cfg[k] = now_cfg[k]
            else:
                cfg.pop(k, None)
        cfg.setdefault("backup", {})
        cfg["backup"] = dict(cfg["backup"], restored=time.time())
        part = data / "config.json.parziale"
        part.write_text(json.dumps(cfg, indent=1), "utf-8")
        os.replace(part, data / "config.json")
        # Le sessioni di prima non valgono qui: si rientra
        con = sqlite3.connect(str(data / DB_NAME))
        try:
            con.execute("DELETE FROM user_sessions")
            con.commit()
        except sqlite3.Error:
            pass
        finally:
            con.close()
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
