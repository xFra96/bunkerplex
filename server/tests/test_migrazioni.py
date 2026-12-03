"""Migrazioni dell'installazione. Avvio (da server/): python -m unittest tests.test_migrazioni"""
import json
import tempfile
import unittest
from pathlib import Path

import migrazioni


def make(root, rel, text="x"):
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text)
    return p


class Cartelle(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        make(self.root, "server/app.py")
        make(self.root, "strumenti/Aggiorna.ps1")

    def tearDown(self):
        self.tmp.cleanup()

    def test_sposta_chiave_e_pulisce(self):
        r = self.root
        make(r, "android/keystore/bunkerplex.jks", "chiave")
        make(r, "android/out/keystore/bunkerplex.jks", "chiave")
        make(r, "android/out/BunkerPlex.apk", "apk")
        make(r, "android/app/build/x.class")
        make(r, "tizen/certificati/author.p12", "cert")
        (r / "ios/BunkerPlex").mkdir(parents=True)
        (r / "docs").mkdir()
        self.assertEqual(migrazioni.run(r), ["2026-12-cartelle-app"])
        self.assertEqual((r / "app/android/keystore/bunkerplex.jks").read_text(), "chiave")
        self.assertEqual((r / "app/android/out/BunkerPlex.apk").read_text(), "apk")
        self.assertEqual((r / "app/samsung/certificati/author.p12").read_text(), "cert")
        for gone in ("android", "tizen", "ios", "docs"):
            self.assertFalse((r / gone).exists(), gone)
        state = json.loads((r / "strumenti/migrazioni.json").read_text())
        self.assertIn("2026-12-cartelle-app", state["fatte"])
        self.assertEqual(migrazioni.run(r), [])          # una volta sola

    def test_non_sovrascrive(self):
        r = self.root
        make(r, "android/keystore/bunkerplex.jks", "vecchia")
        make(r, "app/android/keystore/bunkerplex.jks", "nuova")
        migrazioni.run(r)
        self.assertEqual((r / "app/android/keystore/bunkerplex.jks").read_text(), "nuova")
        self.assertEqual((r / "android/keystore/bunkerplex.jks").read_text(), "vecchia")

    def test_uguale_gia_copiata(self):
        r = self.root
        make(r, "android/out/keystore/bunkerplex.jks", "chiave")
        make(r, "app/android/out/keystore/bunkerplex.jks", "chiave")
        migrazioni.run(r)
        self.assertFalse((r / "android").exists())

    def test_senza_installazione(self):
        with tempfile.TemporaryDirectory() as t:
            self.assertEqual(migrazioni.run(t), [])
            self.assertFalse((Path(t) / "strumenti").exists())

    def test_errore_riprova(self):
        calls = []

        def boom(root):
            calls.append(1)
            raise RuntimeError("disco staccato")
        old = migrazioni.MIGRATIONS
        migrazioni.MIGRATIONS = [("prova", boom)]
        try:
            self.assertEqual(migrazioni.run(self.root), [])
            self.assertEqual(migrazioni.run(self.root), [])
            self.assertEqual(len(calls), 2)
        finally:
            migrazioni.MIGRATIONS = old


if __name__ == "__main__":
    unittest.main()
