"""I video di prova serviti dal server vero (hls.py, streaming.py), senza account e senza catalogo.
/linea/MBIT/MS/ATTESA/MODO/api/...: con una linea da MBIT, MS millisecondi di andata e ritorno, e il primo pezzo della
qualita' automatica pronto dopo ATTESA secondi. MODO: 0 si risponde quando e' pronto; 1 l'intestazione subito;
2 l'intestazione subito e intanto pacchetti vuoti; 3 l'elenco delle qualita' arriva quando il primo pezzo e' pronto"""
import asyncio
import os
import re
import sys
import tempfile
import time
from pathlib import Path

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
os.cpu_count = lambda: 12
sys.path.insert(0, str(Path(sys.argv[1]).resolve()))
sys.dont_write_bytecode = True
import uvicorn  # noqa: E402
import accounts  # noqa: E402
import catalogo  # noqa: E402
import hls  # noqa: E402
import streaming  # noqa: E402
import video  # noqa: E402

FILM = Path(sys.argv[2])
righe = {}
for n, nome in enumerate(sorted(x.name for x in FILM.glob("*.mkv")), 1):
    r = {"id": n, "path": str(FILM / nome), "kind": "movie", "credits_s": None, "season": None, "episode": None, "show_id": None}
    r.update(video.probe(r["path"]), size=(FILM / nome).stat().st_size)
    righe[n] = r
    print(n, nome, r["vcodec"], r["pix"], r["width"], r["height"], round(r["duration"]), r["acodec"], r["size"] * 8 // 1000 // round(r["duration"]), "kbit/s", flush=True)


def riga(*a):
    return righe[int(a[-1])]


async def niente(*a):
    """(nessuna puntata dopo da preparare)"""


hls.abr_next = niente


for m in (catalogo, streaming, hls):
    for nome in ("get_video", "get_item"):
        if hasattr(m, nome):
            setattr(m, nome, riga)
    if hasattr(m, "video_problem"):
        m.video_problem = lambda *a, **k: print("registro", a[0], {x: y for x, y in k.items() if x != "who"}, flush=True)
    if hasattr(m, "item_problem"):
        m.item_problem = lambda *a, **k: print("registro", a[0], k, flush=True)


visti, T0 = {}, time.monotonic()


class Dentro:
    """Come chi e' entrato, piu' un registro delle richieste."""

    def __init__(self, app):
        self.app, self.libera = app, 0.0

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        accounts.CURRENT.set({"id": 1, "name": "x", "linked": True, "libs": []})
        mbit = ms = attesa = modo = 0
        c = re.fullmatch(r"/linea/([\d.]+)/(\d+)/([\d.]+)/(\d+)(/api/.*)", scope["path"])
        if c:
            mbit, ms, attesa, modo = map(float, c.groups()[:4])
            scope = dict(scope, path=c.group(5), raw_path=c.group(5).encode())
        nome, t0 = scope["path"].split("/", 4)[-1], time.monotonic()
        await asyncio.sleep(ms / 1000)
        if nome.endswith(("/index.m3u8", "/master.m3u8")):
            print("   chi:", dict(scope["headers"]).get(b"user-agent", b"").decode(), flush=True)
        presto = nome.endswith("s00000.ts") and attesa
        if presto:
            fine = visti.setdefault(nome.split("/")[0], t0) + attesa
            if modo:
                await send({"type": "http.response.start", "status": 200, "headers": [(b"content-type", b"video/mp2t")]})
            while time.monotonic() < fine:
                if modo == 2:
                    await send({"type": "http.response.body", "body": b"\x47\x1f\xff\x10" + b"\xff" * 184, "more_body": True})
                await asyncio.sleep(0.5)
        peso = 0

        async def di(m):
            nonlocal peso
            if modo == 3 and nome.endswith("/master.m3u8") and m["type"] == "http.response.start":
                while not any((x["dir"] / f"s{x['start']:05d}.ts").is_file() for x in hls.abr_runs):
                    await asyncio.sleep(0.05)
            if m["type"] == "http.response.start":
                if not (presto and modo):
                    await send(m)
                return
            body = m.get("body", b"")
            for i in range(0, len(body) or 1, 32768):
                pezzo = body[i:i + 32768]
                if mbit:                       # una linea sola per tutte le richieste
                    self.libera = max(self.libera, time.monotonic()) + len(pezzo) * 8 / mbit / 1e6
                    await asyncio.sleep(max(0, self.libera - time.monotonic()))
                peso += len(pezzo)
                await send(dict(m, body=pezzo, more_body=m.get("more_body", False) or i + 32768 < len(body)))
        try:
            await self.app(scope, receive, di)
        finally:
            print(f"   > {t0 - T0:7.2f} +{time.monotonic() - t0:5.2f} {nome} {peso // 1000} kB", flush=True)


uvicorn.run(Dentro(hls.app), host="127.0.0.1", port=int(sys.argv[3]), log_level="warning")
