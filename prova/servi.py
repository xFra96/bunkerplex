"""I video di prova serviti dal server vero (hls.py, streaming.py), senza account e senza catalogo."""
import os
import sys
import tempfile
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


class Dentro:
    """Come chi e' entrato, piu' un registro delle richieste."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        accounts.CURRENT.set({"id": 1, "name": "x", "linked": True, "libs": []})

        async def di(m):
            if m["type"] == "http.response.start":
                h = {k.decode(): v.decode() for k, v in scope["headers"]}
                print("   >", scope["method"], scope["path"].split("/", 4)[-1], h.get("range", ""), m["status"], flush=True)
            await send(m)
        await self.app(scope, receive, di)


uvicorn.run(Dentro(hls.app), host="127.0.0.1", port=int(sys.argv[3]), log_level="warning")
