"""pronti.py SERVER FILM CARTELLA: ogni qualita' del film, convertita come fa il server"""
import os
import subprocess
import sys
import tempfile
from pathlib import Path

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
os.cpu_count = lambda: 12
sys.path.insert(0, str(Path(sys.argv[1]).resolve()))
sys.dont_write_bytecode = True
import hls  # noqa: E402
import video  # noqa: E402

r = dict(video.probe(sys.argv[2]), path=sys.argv[2], id=1)
for h, kb in hls.abr_rungs(r):
    d = Path(sys.argv[3]) / f"{h}-{kb}"
    if not (d / "fatto").is_file():
        d.mkdir(parents=True, exist_ok=True)
        subprocess.run(hls.abr_cmd(r, d, 0, h, kb, 0), check=True)
        (d / "fatto").touch()
    pezzi = [f.stat().st_size for f in d.glob("s*.ts")]
    print(h, kb, len(pezzi), "pezzi,", sum(pezzi) * 8 // 2000 // len(pezzi), "kbit/s", flush=True)
