"""Backup del server: copia in data/backup, cifrata nell'account, ripristino alla riaccensione.
Avvio (da server/): python -m unittest tests.test_backup"""
import json
import os
import sqlite3
import tempfile
import time
import unittest
import zipfile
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
        (self.data / "config.json").write_text(json.dumps({"libraries": [1], "server_cred": {"secret": "vecchio"},
                                                           "public_url": "https://vecchio"}))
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
        (self.data / "config.json").write_text(json.dumps({"libraries": [2], "server_cred": {"secret": "nuovo"},
                                                           "public_url": "https://nuovo"}))
        backup.prepare(self.data, path.read_bytes())
        self.assertTrue(backup.apply_pending(self.data))
        self.assertEqual(titolo(self.data), "Seven")
        cfg = json.loads((self.data / "config.json").read_text())
        self.assertEqual(cfg["libraries"], [1])                     # le impostazioni del backup
        self.assertEqual(cfg["server_cred"]["secret"], "nuovo")     # ma il server resta quello di adesso
        self.assertEqual(cfg["public_url"], "https://nuovo")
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

    # ---- La corrente va via mentre il PC scrive (mend)

    def pieno(self, titolo):
        """Un catalogo vero: tante pagine, non una."""
        catalogo(self.data, titolo)
        con = sqlite3.connect(str(self.data / "bunkerplex.db"))
        con.executemany("INSERT INTO items(title) VALUES(?)", [("x" * 500,)] * 2000)
        con.commit()
        con.close()

    def test_impostazioni_rovinate(self):
        backup.make(self.data)
        catalogo(self.data, "Alien")
        for rovina in (b"", bytes(300), b'{"libraries": [1], "ser'):
            (self.data / "config.json").write_bytes(rovina)
            backup.mend(self.data)
            cfg = json.loads((self.data / "config.json").read_text())
            self.assertEqual((cfg["libraries"], cfg["server_cred"]["secret"]), ([1], "vecchio"))
            self.assertTrue(cfg["backup"]["restored"])
            self.assertEqual((self.data / "config.json.rovinato").read_bytes(), rovina)
        self.assertEqual(titolo(self.data), "Alien")        # il catalogo, che va bene, non si tocca

    def test_catalogo_rovinato(self):
        db = self.data / "bunkerplex.db"
        self.pieno("Seven")
        backup.make(self.data)
        self.pieno("Alien")
        buono = db.read_bytes()
        meta = len(buono) // 2
        for rovina in (b"", bytes(len(buono)), bytes(4096) + buono[4096:], buono[:meta],
                       buono[:meta] + bytes(4096 * 20) + buono[meta + 4096 * 20:]):
            db.write_bytes(rovina)
            (self.data / "bunkerplex.db-wal").write_bytes(b"scritture di quello rovinato")
            backup.mend(self.data)
            self.assertEqual(titolo(self.data), "Seven")
            self.assertTrue(backup.sound(db))
            con = sqlite3.connect(str(db))
            self.assertEqual(con.execute("SELECT COUNT(*) FROM user_sessions").fetchone()[0], 0)
            con.close()
            cfg = json.loads((self.data / "config.json").read_text())
            self.assertEqual(cfg["server_cred"]["secret"], "vecchio")
            self.assertTrue(cfg["backup"]["restored"])

    def test_si_prende_l_ultimo_backup_buono(self):
        buono = backup.make(self.data)
        os.utime(buono, (1, 1))
        a_meta = bytearray(buono.read_bytes())
        with zipfile.ZipFile(buono) as z:
            i = z.getinfo("bunkerplex.db")
        at = i.header_offset + 30 + len(i.filename)
        a_meta[at:at + 200] = bytes(200)
        for rovinato in (buono.read_bytes()[:300], a_meta):
            (backup.folder(self.data) / "bunkerplex-29990101-000000.zip").write_bytes(rovinato)
            (self.data / "config.json").write_bytes(bytes(300))
            backup.mend(self.data)
            self.assertEqual(json.loads((self.data / "config.json").read_text())["libraries"], [1])

    def test_backup_che_adesso_non_si_leggono(self):
        """E' il disco che non risponde: non si riparte da zero, si riprova alla prossima riaccensione."""
        backup.make(self.data)
        (self.data / "config.json").write_bytes(bytes(300))
        with mock.patch.object(backup, "check", side_effect=OSError(5, "Input/output error")), self.assertRaises(OSError):
            backup.mend(self.data)
        self.assertEqual((self.data / "config.json").read_bytes(), bytes(300))
        backup.mend(self.data)
        self.assertEqual(json.loads((self.data / "config.json").read_text())["libraries"], [1])

    def test_senza_backup_si_riparte_da_zero(self):
        (self.data / "config.json").write_bytes(bytes(300))
        backup.mend(self.data)
        self.assertFalse((self.data / "config.json").exists())
        self.assertTrue((self.data / "config.json.rovinato").exists())
        self.assertEqual(titolo(self.data), "Seven")

    def test_un_catalogo_rovinato_non_diventa_un_backup(self):
        self.pieno("Seven")
        db = self.data / "bunkerplex.db"
        with db.open("r+b") as f:
            f.seek(4096 * 40)
            f.write(bytes(4096 * 20))
        with self.assertRaises(ValueError):
            backup.make(self.data)
        self.assertEqual(backup.listing(self.data), [])

    def test_un_disco_che_non_risponde_non_e_rovinato(self):
        cfg = self.data / "config.json"
        with mock.patch.object(Path, "read_bytes", side_effect=OSError(5, "Input/output error")):
            self.assertTrue(backup.sound(cfg))
        with mock.patch.object(backup.sqlite3, "connect", side_effect=sqlite3.OperationalError("disk I/O error")):
            self.assertTrue(backup.sound(self.data / "bunkerplex.db"))
        self.assertTrue(backup.sound(cfg))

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
