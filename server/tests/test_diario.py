"""Il diario: le righe del server e gli errori delle richieste, in un file che non cresce per sempre."""
import io
import logging
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

import diario


class Diario(TestCase):
    def setUp(self):
        self.tmp = TemporaryDirectory()
        self.data = Path(self.tmp.name)
        self.screen = io.StringIO()
        patch.object(sys, "stdout", self.screen).start()
        self.logs = [logging.getLogger(n) for n in ("bunkerplex", "uvicorn.error")]
        diario.start(self.data)

    def tearDown(self):
        patch.stopall()
        for log in self.logs:
            for h in [h for h in log.handlers if isinstance(h, logging.handlers.RotatingFileHandler)]:
                log.removeHandler(h)
                h.close()
        self.tmp.cleanup()

    def pages(self):
        return (self.data / "server.log").read_text("utf-8").splitlines()

    def test_righe_a_schermo_e_nel_diario(self):
        print("Ricerca TV non riuscita:", "perché", flush=True)
        print("due\nrighe")
        self.assertEqual(self.screen.getvalue(), "Ricerca TV non riuscita: perché\ndue\nrighe\n")
        self.assertEqual([x.split(" ", 2)[2] for x in self.pages()], ["Ricerca TV non riuscita: perché", "due", "righe"])

    def test_errore_di_una_richiesta_con_la_traccia(self):
        try:
            1 / 0
        except ZeroDivisionError:
            logging.getLogger("uvicorn.error").error("Exception in ASGI application\n", exc_info=True)
        text = "\n".join(self.pages())
        self.assertIn("Exception in ASGI application", text)
        self.assertIn("ZeroDivisionError", text)
        self.assertIn("test_diario.py", text)

    def test_non_cresce_per_sempre(self):
        for n in range(3000):
            print(n, "x" * 1000)
        self.assertEqual(sorted(p.name for p in self.data.iterdir()), ["server.log", "server.log.1"])
        self.assertLess(sum(p.stat().st_size for p in self.data.iterdir()), 2_100_000)
        self.assertIn("2999", self.pages()[-1])

    def test_disco_che_non_si_scrive(self):
        with patch("logging.FileHandler._open", side_effect=OSError(28, "No space left on device")), \
                patch("sys.stderr", io.StringIO()) as err:
            print("il server va avanti")
        self.assertIn("il server va avanti", self.screen.getvalue())
        self.assertEqual(err.getvalue(), "")
