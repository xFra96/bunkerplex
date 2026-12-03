"""Copia di sviluppo: un commit solo scaricato (origin/main) non conta come installato."""
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import updater

A = "a" * 40
B = "b" * 40
C = "c" * 40


class CopiaSviluppo(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        g = root / ".git"
        (g / "refs" / "heads").mkdir(parents=True)
        (g / "refs" / "remotes" / "origin").mkdir(parents=True)
        (g / "logs" / "refs" / "remotes" / "origin").mkdir(parents=True)
        (g / "HEAD").write_text("ref: refs/heads/main\n")
        (g / "refs" / "heads" / "main").write_text(A + "\n")
        # Scaricato ma non installato (git fetch fatto, merge non riuscito)
        (g / "refs" / "remotes" / "origin" / "main").write_text(B + "\n")
        (g / "logs" / "refs" / "remotes" / "origin" / "main").write_text(f"{A} {B} x <x> 0 +0000\tfetch\n")
        # HEAD e' passato da C ad A
        (g / "logs" / "HEAD").write_text(f"{C} {A} x <x> 0 +0000\tmerge\n")
        self.p = mock.patch.object(updater, "PROGRAM", root)
        self.p.start()

    def tearDown(self):
        self.p.stop()
        self.tmp.cleanup()

    def test_solo_scaricato_non_conta(self):
        known = updater._git_commits("main")
        self.assertIn(A, known)
        self.assertIn(C, known)            # commit di prima: GitHub in ritardo non e' un aggiornamento
        self.assertNotIn(B, known)         # solo scaricato: va ancora installato


if __name__ == "__main__":
    unittest.main()
