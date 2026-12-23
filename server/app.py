"""BunkerPlex - media server casalingo.

Scansiona le cartelle di Film e Serie TV, cataloga tutto in SQLite
(locandine, trama, anno, regista, generi, cast, voto da TMDB) e manda
i video in streaming.

Qui si mette insieme e si accende; quello che fa sta negli altri file, uno per argomento (elenco in base.py)."""
import functools
import hashlib
import shutil
from pathlib import Path

from fastapi import Request
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import JSONResponse, Response
from fastapi.staticfiles import StaticFiles

import accesso
import amministrazione
import cast
import collegare
import consigli
import diario
import doppioni
import guardare
import hls
import immagini
import indirizzi
import installare
import interfaccia
import manutenzione
import migrazioni
import notifiche
import profili
import pubblico
import raccolte
import samsunginstall
import scansione
import servizio
import sottotitoli
import sottotitoli_rete
import streaming
import titoli
import trasmetti
import tvinstall
import updater
import uscite
from base import APK_PATH, app, background, config, config_lock, DATA, DATA_PROBLEM, db, IMG, init_db, save_config, VERSION
from utenti import auto_update, ensure_identity, server_cred
from notifiche import notice_update_available
from scansione import drives_loop, scan_loop, tmdb_shared_loop, WATCH_INTERVAL_SEC, watch_loop
from sigle_giro import sigle_loop
from hls import HLS_DIR
from indirizzi import Cors, learn_lan, private_ip, secure_loop, SECURE_PORT
from installare import apk_version
from pubblico import public_listener, PUBLIC_PORT, tailnet_loop, wake_loop
from sincronia import sync_loop
from cancello import AuthGate
from consigli import catalog_loop
from uscite import releases_loop
from manutenzione import backup_loop, note_update

# Importarli basta: le loro rotte si aggiungono da sole ad `app`
ROTTE = (accesso, amministrazione, collegare, consigli, doppioni, guardare, hls, immagini, indirizzi, installare,
         manutenzione, notifiche, profili, pubblico, raccolte, scansione, servizio, sottotitoli, sottotitoli_rete,
         streaming, titoli, trasmetti, uscite)


class SmallAndFast:
    """Comprime elenchi e pagine (l'elenco di una raccolta pesa centinaia di KB:
    compresso arriva alla TV in un quinto del tempo). Video e immagini passano
    cosi' come sono: sono gia' compressi e devono restare 'saltabili'."""
    RAW = ("/api/stream", "/api/transcode", "/api/hls/", "/api/abr/", "/api/image", "/api/thumb", "/api/frame", "/BunkerPlex.apk")
    PLAYING = ("/api/stream", "/api/transcode", "/api/hls/", "/api/abr/", "/api/progress")

    def __init__(self, inner):
        self.inner = inner
        self.gzip = GZipMiddleware(inner, minimum_size=2048, compresslevel=5)

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http":
            learn_lan(scope)
        if scope["type"] == "http" and scope["path"].startswith(self.PLAYING):
            updater.playing()     # qualcuno sta guardando: l'aggiornamento automatico aspetta
        if scope["type"] == "http" and not scope["path"].startswith(self.RAW):
            await self.gzip(scope, receive, send)
        else:
            await self.inner(scope, receive, send)


app.add_middleware(SmallAndFast)


def migrate_catalog():
    """Dopo un miglioramento del riconoscimento, i titoli rimasti senza scheda
    vengono tolti dal catalogo e riletti da capo (i file non si toccano)."""
    if config.get("classifier", 1) >= 2:
        return
    con = db()
    try:
        for r in con.execute("SELECT id FROM items WHERE kind='movie' AND tmdb_id IS NULL").fetchall():
            (IMG / f"thumb_{r['id']}.jpg").unlink(missing_ok=True)
        con.execute("DELETE FROM items WHERE kind='movie' AND tmdb_id IS NULL")
        con.execute("UPDATE shows SET meta_done=0 WHERE tmdb_id IS NULL")
        con.commit()
    finally:
        con.close()
    with config_lock:
        config["classifier"] = 2
        save_config()


NO_DATA_PAGE = """<!doctype html><html lang="it"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>BunkerPlex</title>
<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
background:#06100b;color:#effaf4;font-family:system-ui,sans-serif;text-align:center">
<div style="max-width:34rem;padding:2rem"><h1 style="color:#4cbf7f">Catalogo non raggiungibile</h1>
<p style="font-size:1.2rem;line-height:1.6">%s</p>
<p style="color:#9a9aa8">La tua libreria non è persa: è sul disco. Questa pagina si riaggiorna da sola.</p></div>
<script>setTimeout(function () { location.reload(); }, 8000);</script></body></html>"""


class NeedData:
    """Senza il disco del catalogo il server resta acceso solo per dirlo. (Classe e non
    @app.middleware: quella fa passare ogni pezzo di ogni video da una coda in piu'.)"""

    def __init__(self, inner):
        self.inner = inner

    async def __call__(self, scope, receive, send):
        if not DATA_PROBLEM or scope["type"] != "http":
            await self.inner(scope, receive, send)
        elif scope["path"].startswith("/api/"):
            await JSONResponse({"detail": DATA_PROBLEM}, status_code=503)(scope, receive, send)
        else:
            await Response(NO_DATA_PAGE % DATA_PROBLEM, status_code=503, media_type="text/html; charset=utf-8",
                           headers={"Cache-Control": "no-store"})(scope, receive, send)


app.add_middleware(NeedData)


@app.on_event("startup")
def startup():
    # Lavori una tantum dopo un aggiornamento (es. cartelle spostate): vedi migrazioni.py
    try:
        migrazioni.run()
    except Exception as ex:
        print("Migrazioni non riuscite:", repr(ex), flush=True)
    if DATA_PROBLEM:
        print("ATTENZIONE:", DATA_PROBLEM, flush=True)
        return
    diario.start(DATA)
    shutil.rmtree(HLS_DIR, ignore_errors=True)        # pezzi di video rimasti da prima dell'avvio
    init_db()
    migrate_catalog()
    ensure_identity()
    background(note_update)
    background(scan_loop)
    background(drives_loop)
    if WATCH_INTERVAL_SEC > 0:
        background(watch_loop)
    background(sigle_loop)
    updater.resume()      # l'aiutante sul PC stava aggiornando (e ha riacceso il server)?
    background(updater.loop, auto_update, notice_update_available)
    background(updater.apps_loop)   # copie delle app per la prima installazione
    cast.scan_later()     # la lista di «Guarda su» pronta quando serve
    background(sync_loop)
    background(tmdb_shared_loop)
    background(backup_loop)
    background(catalog_loop)
    background(releases_loop)
    if SECURE_PORT:
        background(secure_loop)
    if PUBLIC_PORT:
        background(public_listener)
        background(tailnet_loop)
        background(wake_loop)


app.add_middleware(AuthGate)
app.add_middleware(Cors)

# Installare l'app sulle TV di casa dal PC, con il debug di rete (server/tvinstall.py)
tvinstall.setup(private_ip, apk_version, APK_PATH, VERSION)
app.include_router(tvinstall.router)
# ...e sulle TV Samsung (Tizen), con sdb e la Modalita' sviluppatore (server/samsunginstall.py)
samsunginstall.setup(private_ip, lambda: (server_cred() or {}).get("secret", ""))
app.include_router(samsunginstall.router)


@functools.lru_cache(maxsize=1)
def ui_program():
    """app.js, dai file di web/: cambia solo con un aggiornamento, cioe' riavviando."""
    body = interfaccia.app_js().encode()
    return body, f'"{hashlib.sha256(body).hexdigest()[:32]}"'


@app.api_route("/app.js", methods=["GET", "HEAD"])
def app_js(request: Request):
    body, tag = ui_program()
    headers = {"ETag": tag, "Cache-Control": "no-cache"}
    if tag in request.headers.get("if-none-match", ""):
        return Response(status_code=304, headers=headers)
    return Response(body, media_type="text/javascript; charset=utf-8", headers=headers)


class UIFiles(StaticFiles):
    """L'interfaccia va sempre ricontrollata: dopo un aggiornamento del server
    browser e TV non devono restare con la versione vecchia in memoria."""

    async def get_response(self, path, scope):
        response = await super().get_response(path, scope)
        response.headers["Cache-Control"] = "no-cache"
        return response


app.mount("/", UIFiles(directory=Path(__file__).parent / "static", html=True), name="ui")
