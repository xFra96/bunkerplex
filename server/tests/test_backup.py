"""Backup del server: copia in data/backup, cifrata nell'account, ripristino alla riaccensione.
Avvio (da server/): python -m unittest tests.test_backup"""
import json
import os
import sqlite3
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

import backup


def catalogo(data, titolo):
    con = sqlite3.connect(str(data / "bunkerplex.db"))
    con.executescript("CREATE TABLE IF NOT EXISTS items(id INTEGER PRIMARY KEY, title TEXT);"
                      "CREATE TABLE IF NOT EXISTS user_sessions(token TEXT);"
                      "DELETE FROM items; INSERT INTO user_sessions VALUES('x');")
    con.execute("INSERT INTO items(title) VALUES(?)", (titolo,))
    con.commit()
    con.close()


def titolo(data):
    con = sqlite3.connect(str(data / "bunkerplex.db"))
    try:
        return con.execute("SELECT title FROM items").fetchone()[0]
    finally:
        con.close()


class Backup(unittest.TestCase):
    def setUp(self):
        self.data = Path(tempfile.mkdtemp())
        catalogo(self.data, "Seven")
        (self.data / "config.json").write_text(json.dumps({"libraries": [1], "server_cred": {"secret": "vecchio"}}))
        (self.data / "subs").mkdir()
        (self.data / "subs" / "a.srt").write_text("1")
        (self.data / "images").mkdir()
        (self.data / "images" / "p.jpg").write_bytes(b"x" * 1000)

    def test_ripristino_completo(self):
        path = backup.make(self.data)
        self.assertIn("subs/a.srt", backup.check(path.read_bytes()))
        self.assertNotIn("images/p.jpg", backup.check(path.read_bytes()))
        # Poi cambia tutto: altro titolo, raccolte e un server nuovo
        catalogo(self.data, "Alien")
        (self.data / "config.json").write_text(json.dumps({"libraries": [2], "server_cred": {"secret": "nuovo"}}))
        backup.prepare(self.data, path.read_bytes())
        self.assertTrue(backup.apply_pending(self.data))
        self.assertEqual(titolo(self.data), "Seven")
        cfg = json.loads((self.data / "config.json").read_text())
        self.assertEqual(cfg["libraries"], [1])                     # le impostazioni del backup
        self.assertEqual(cfg["server_cred"]["secret"], "nuovo")     # ma il server resta quello di adesso
        self.assertTrue(cfg["backup"]["restored"])
        self.assertFalse((self.data / "ripristino").exists())
        # Prima di ripristinare si salva com'era
        self.assertTrue(any("prima-del-ripristino" in r["name"] for r in backup.listing(self.data)))
        con = sqlite3.connect(str(self.data / "bunkerplex.db"))
        self.assertEqual(con.execute("SELECT COUNT(*) FROM user_sessions").fetchone()[0], 0)
        con.close()

    def test_disco_pieno_il_catalogo_resta(self):
        path = backup.make(self.data)
        catalogo(self.data, "Alien")
        backup.prepare(self.data, path.read_bytes())
        with mock.patch.object(backup.zipfile.ZipFile, "extractall", side_effect=OSError(28, "No space left on device")):
            self.assertFalse(backup.apply_pending(self.data))
        self.assertEqual(titolo(self.data), "Alien")
        self.assertTrue((self.data / "subs" / "a.srt").is_file())

    def test_backup_rovinato_non_si_prepara(self):
        with self.assertRaises(ValueError):
            backup.prepare(self.data, b"non e' uno zip")
        self.assertFalse(backup.apply_pending(self.data))
        self.assertEqual(titolo(self.data), "Seven")

    def test_cifratura(self):
        key = backup.new_key()
        blob = backup.make(self.data).read_bytes()
        enc = backup.encrypt(key, blob)
        self.assertNotEqual(enc[12:], blob)
        self.assertEqual(backup.decrypt(key, enc), blob)
        with self.assertRaises(Exception):
            backup.decrypt(backup.new_key(), enc)

    def test_si_tengono_7_giorni_e_4_settimane(self):
        out = backup.folder(self.data)
        out.mkdir()
        now = time.time()
        for d in range(40):
            p = out / f"bunkerplex-{d:02d}.zip"
            p.write_bytes(b"x")
            os.utime(p, (now - d * 86400, now - d * 86400))
        backup.prune(self.data)
        left = backup.listing(self.data)
        self.assertLessEqual(len(left), 7 + 4)
        self.assertGreaterEqual(len(left), 9)
        self.assertEqual(left[0]["name"], "bunkerplex-00.zip")


if __name__ == "__main__":
    unittest.main()
