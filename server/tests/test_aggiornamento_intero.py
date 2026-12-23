"""Un aggiornamento interrotto a meta' (disco pieno o staccato) non lascia il programma mezzo vecchio e mezzo nuovo."""
import json
import shutil
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest import mock

import updater

PRIMA = {"server/app.py": "app 1", "server/video.py": "video 1", "server/tolto.py": "x", "strumenti/Aggiorna.ps1": "ps 1"}
DOPO = {"server/app.py": "app 2", "server/nuovo.py": "nuovo", "server/video.py": "video 2", "strumenti/Aggiorna.ps1": "ps 1",
        ".env": "mai", "data/x": "mai"}


class AggiornamentoIntero(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        for name, text in PRIMA.items():
            (self.root / name).parent.mkdir(exist_ok=True)
            (self.root / name).write_text(text)
        state = self.root / "strumenti" / "versione.json"
        state.write_text(json.dumps({"commit": "a" * 40, "files": [n.replace("/", "\\") for n in PRIMA]}))
        for p in (mock.patch.object(updater, "PROGRAM", self.root), mock.patch.object(updater, "STATE_FILE", state),
                  mock.patch.object(updater, "_fetch", self.scarica),
                  mock.patch.object(updater, "_status", dict(updater._status, remote_version="3.118")),
                  mock.patch.object(updater, "_here", {"commit": None, "version": ""})):
            p.start()
            self.addCleanup(p.stop)
        self.addCleanup(self.tmp.cleanup)

    def scarica(self, path, dest, **_):
        self.assertEqual(path, "/aggiornamenti/zipball/" + "b" * 40)
        with zipfile.ZipFile(dest, "w") as z:
            for name, text in DOPO.items():
                z.writestr("repo-bbb/" + name, text)

    def programma(self):
        return {p.relative_to(self.root).as_posix(): p.read_text() for p in sorted(self.root.rglob("*"))
                if p.is_file() and p.name != "versione.json" and p.suffix != ".nuovo"}

    def test_va_a_buon_fine(self):
        touched = updater._install_files("b" * 40)
        self.assertEqual(self.programma(), {n: t for n, t in DOPO.items() if t != "mai"})
        self.assertEqual(sorted(touched), ["server\\app.py", "server\\nuovo.py", "server\\tolto.py", "server\\video.py"])
        self.assertEqual((updater.current_commit(), updater.release()), ("b" * 40, "3.118"))
        self.assertEqual(list(self.root.rglob("*.nuovo")), [])

    def test_disco_pieno_a_meta(self):
        def copia(src, dst, vera=shutil.copyfile):
            if dst.name.startswith("video"):
                raise OSError(28, "No space left on device")
            return vera(src, dst)
        with mock.patch.object(updater.shutil, "copyfile", copia), self.assertRaises(OSError):
            updater._install_files("b" * 40)
        self.assertEqual(self.programma(), PRIMA)
        self.assertEqual(updater._state()["commit"], "a" * 40)
        # Liberato il disco, il giro dopo finisce il lavoro
        self.test_va_a_buon_fine()


if __name__ == "__main__":
    unittest.main()
