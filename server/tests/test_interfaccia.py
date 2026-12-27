"""L'interfaccia unita dai file di web/ (interfaccia.py) e servita come /app.js.
Avvio (da server/): python -m unittest tests.test_interfaccia"""
import os
import re
import tempfile
import types
import unittest

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from tests.tutto import app  # noqa: E402
import interfaccia  # noqa: E402

AZIONI = r"^Object\.assign\(actions, \{\n(.*?)^\}\);"


class Interfaccia(unittest.TestCase):
    def test_ci_sono_tutti_i_file(self):
        """Un file nuovo va messo nell'elenco: se no non arriva a nessuno."""
        self.assertEqual(sorted(interfaccia.PARTS), sorted(f.stem for f in interfaccia.WEB.glob("*.js")))
        self.assertEqual(sorted(interfaccia.PLAYER), sorted(f.stem for f in interfaccia.WEB.glob("player/*.js")))
        self.assertNotIn("//@player", interfaccia.app_js())

    def test_misure_delle_immagini(self):
        """Una misura che il server non conosce torna l'immagine intera: la Home la scaricava due volte."""
        misure = {int(n) for n in re.findall(r"\bsmall\([\w.]+, (\d+)\)", interfaccia.app_js())}
        self.assertEqual(misure, set(app.SMALL_SIZES))

    def test_pulsanti_e_azioni(self):
        """Ogni pulsante ha la sua azione, e nessuna azione resta senza chi la chiama."""
        js, azioni = interfaccia.app_js(), set()
        for blocco in re.findall(AZIONI, js, re.M | re.S):
            azioni.update(re.findall(r"^  (\w+): ", blocco, re.M))
        self.assertEqual(set(re.findall(r'data-(?:act|enter)="(\w+)"', js)) - azioni, set())
        self.assertEqual({a for a in azioni if len(re.findall(rf"\b{a}\b", js)) == 1}, set())

    def test_chi_chiede_aspetta(self):
        """Un'azione torna la sua richiesta (runAction): se no il pulsante non fa vedere che aspetta, si preme
        due volte e l'errore non esce. Un avviso segnato letto no: si vede letto subito."""
        perse = []
        for blocco in re.findall(AZIONI, interfaccia.app_js(), re.M | re.S):
            perse += re.findall(r"^ +(?:else )?((?:api|post|send|cloud|noticeApi|pushCall)\(.*)", blocco, re.M)
        self.assertEqual([r for r in perse if "/notices/read" not in r], [])

    def test_ogni_ripresa_dice_perche(self):
        """Un video fermo che si riapre lascia il motivo nel registro: se no di chi rinuncia non resta niente."""
        riprese = re.findall(r"\brecover\(([^)]*)", interfaccia.app_js())
        self.assertGreater(len(riprese), 4)
        self.assertNotIn("", riprese)

    def test_app_js(self):
        def chiedi(tag=""):
            return app.app_js(types.SimpleNamespace(headers={"if-none-match": tag}))
        r = chiedi()
        self.assertEqual(r.body.decode(), interfaccia.app_js())
        self.assertTrue(r.body.endswith(b"})();\n"))
        self.assertEqual(r.headers["cache-control"], "no-cache")
        # Uguale a quella che il browser ha gia': non si rimanda (anche se per strada e' stata compressa)
        self.assertEqual(chiedi("W/" + r.headers["etag"]).status_code, 304)
        self.assertEqual(chiedi('"un\'altra"').status_code, 200)
