"""Quale versione si installa: solo la release annunciata dal servizio account (quella gia' accesa per prova),
su una copia normale e su quella di sviluppo; e quando nessuno sta guardando."""
import json
import tempfile
import time
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

import updater

QUI = "a" * 40
NUOVA = "b" * 40


class Fine(BaseException):
    """Ferma il giro degli aggiornamenti dopo quanti giri si vuole."""


class QualeVersione(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.tools = self.root / "strumenti"
        self.tools.mkdir()
        self.risposte = {"/release": {"release": {"commit": NUOVA, "version": "3.118"}}}
        self.chieste = []
        for name, value in (("PROGRAM", self.root), ("TOOLS", self.tools), ("STATE_FILE", self.tools / "versione.json"),
                            ("AGENT_FILE", self.tools / "agente.json"), ("_fetch", self.servizio),
                            ("_status", dict(updater._status, phase="", code=False, docker=False, error="", remote="", remote_version="")),
                            ("_here", {"commit": None, "version": ""}), ("_last_play", 0.0)):
            p = mock.patch.object(updater, name, value)
            p.start()
            self.addCleanup(p.stop)

    def servizio(self, path, **_):
        self.chieste.append(path)
        r = self.risposte.get(path)
        if r is None:
            raise urllib.error.HTTPError(path, 404, "Not Found", {}, None)
        return json.dumps(r).encode()

    def copia(self, commit, version=""):
        (self.tools / "versione.json").write_text(json.dumps({"commit": commit, "version": version, "files": []}))

    def copia_sviluppo(self, commit, aiutante=True):
        (self.root / ".git" / "refs" / "heads").mkdir(parents=True)
        (self.root / ".git" / "HEAD").write_text("ref: refs/heads/main\n")
        (self.root / ".git" / "refs" / "heads" / "main").write_text(commit + "\n")
        if aiutante:
            (self.tools / "agente.json").write_text(json.dumps({"at": time.time()}))

    def test_release_nuova(self):
        self.copia(QUI, "v3.117.5")
        self.assertEqual((updater.current_commit(), updater.release()), (QUI, "3.117.5"))
        updater.check()
        s = updater.snapshot()
        self.assertEqual((s["available"], s["remote"], s["remote_version"], s["error"]), (True, NUOVA[:7], "3.118", ""))
        self.assertEqual(self.chieste, ["/release"])            # nient'altro: ne' GitHub ne' chiavi

    def test_gia_all_ultima(self):
        self.copia(NUOVA)
        updater.check()
        self.assertFalse(updater.available())
        self.assertEqual(updater.release(), "3.118")            # il numero che mancava nella copia

    def test_servizio_spento(self):
        self.copia(QUI)
        self.risposte.clear()
        updater.check()
        self.assertFalse(updater.available())
        self.assertIn("non risponde", updater.snapshot()["error"])

    def test_copia_di_sviluppo(self):
        self.copia_sviluppo(QUI)
        self.risposte[f"/aggiornamenti/compare/{QUI}...{NUOVA}"] = {"status": "ahead"}
        updater.check()
        self.assertTrue(updater.available())

    def test_copia_di_sviluppo_gia_piu_avanti(self):
        # git pull fatto a mano: la release e' un commit di prima, l'aiutante non va chiamato all'infinito
        self.copia_sviluppo(QUI)
        self.risposte[f"/aggiornamenti/compare/{QUI}...{NUOVA}"] = {"status": "behind"}
        updater.check()
        self.assertFalse(updater.available())

    def test_copia_di_sviluppo_con_commit_solo_suoi(self):
        self.copia_sviluppo(QUI)                                # GitHub non lo conosce: cosa non va lo dice l'aiutante
        updater.check()
        self.assertTrue(updater.available())

    def test_copia_di_sviluppo_senza_aiutante(self):
        self.copia_sviluppo(QUI, aiutante=False)
        updater.check()
        self.assertFalse(updater.available())

    def giri(self, auto, avviso):
        """Due giri del ciclo; restituisce quante volte ha installato."""
        attese = []

        def dormi(secondi):
            attese.append(secondi)
            if len(attese) == 3:
                raise Fine
        with mock.patch.object(updater.time, "sleep", dormi), mock.patch.object(updater, "start_install") as installa:
            with self.assertRaises(Fine):
                updater.loop(lambda: auto, avviso)
        self.assertEqual(attese, [90, updater.CHECK_EVERY, updater.CHECK_EVERY])
        return installa.call_count

    def test_si_installa_da_sola(self):
        self.copia(QUI)
        self.assertEqual(self.giri(True, lambda: None), 2)      # al giro dopo c'e' ancora: riprova

    def test_manuale_avvisa_e_basta(self):
        self.copia(QUI)
        avviso = mock.Mock()
        self.assertEqual(self.giri(False, avviso), 0)
        self.assertTrue(avviso.called)

    def test_un_avviso_rotto_non_ferma_gli_aggiornamenti(self):
        self.copia(QUI)
        self.assertEqual(self.giri(True, mock.Mock(side_effect=ValueError("rotto"))), 2)

    def test_mentre_si_guarda_niente(self):
        self.copia(QUI)
        self.assertFalse(updater.snapshot()["watching"])
        updater.playing()
        self.assertEqual(self.giri(True, lambda: None), 0)
        self.assertEqual(self.chieste, [])
        self.assertTrue(updater.snapshot()["watching"])         # chi preme «Aggiorna ora» viene avvisato


class Numeri(unittest.TestCase):
    def test_le_ultime_release_del_server(self):
        rel = [{"tag_name": t, "published_at": "2026-12-23T20:25:22Z", "body": f"**Novità**\n- Cosa {t} (#12) — _server_ ([abc](x))"}
               for t in ("app-v3.40", "v3.9.1", "v3.117.5", "app-tv", "v3.10", "v3.117.12", "v3.8", "v3.2", "v3.1")]
        rel.append({"tag_name": "v9.9", "draft": True})
        with mock.patch.object(updater, "_fetch", return_value=json.dumps(rel).encode()):
            out = updater._read_changelog()
        self.assertEqual([r["version"] for r in out], ["3.117.12", "3.117.5", "3.10", "3.9.1", "3.8"])
        self.assertEqual(out[0], {"version": "3.117.12", "date": "2026-12-23", "changes": ["Cosa v3.117.12"]})


if __name__ == "__main__":
    unittest.main()
