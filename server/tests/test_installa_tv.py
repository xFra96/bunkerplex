"""L'app sulle TV Android installata dal server (tvinstall.py): adb lento non ferma i video di chi guarda.
Avvio (da server/): python -m unittest tests.test_installa_tv"""
import asyncio
import inspect
import unittest
from unittest import mock

import samsunginstall
import tvinstall
from fastapi import FastAPI
from starlette.testclient import TestClient


class InstallaTv(unittest.TestCase):
    def setUp(self):
        app = FastAPI()
        app.include_router(tvinstall.router)
        app.include_router(samsunginstall.router)
        self.web = TestClient(app)

    def test_mai_nel_giro_dei_video(self):
        """Ogni pagina dell'installazione aspetta adb o la TV: gira in un thread suo."""
        for module in (tvinstall, samsunginstall):
            for route in module.router.routes:
                self.assertFalse(inspect.iscoroutinefunction(route.endpoint), route.path)

    def test_indirizzo_e_codice(self):
        asked = []

        def adb(*args, **kw):
            with self.assertRaises(RuntimeError):       # fuori dal giro degli altri
                asyncio.get_running_loop()
            asked.append(args)
            return 0, "List of devices attached\n192.168.1.180:5555\tdevice\n"
        with mock.patch.object(tvinstall, "adb", adb), mock.patch.object(tvinstall, "_adb_path", lambda: "adb"), \
                mock.patch.object(tvinstall, "_run") as run:
            r = self.web.post("/api/tv/connect", json={"target": "192.168.1.180"})
            self.assertEqual(r.json()["devices"][0]["serial"], "192.168.1.180:5555")
            self.assertEqual(run.call_args.args[:2], ("connect", "192.168.1.180:5555"))
            self.web.post("/api/tv/pair", json={"target": "192.168.1.180:37123", "code": "123 456"})
            self.assertEqual(run.call_args.args, ("pair", "192.168.1.180:37123", tvinstall._pair, "192.168.1.180:37123", "123456"))
            self.web.post("/api/tv/install", json={"target": "192.168.1.180:5555", "replace": True})
            self.assertEqual(run.call_args.args[-2:], ("192.168.1.180:5555", True))
            run.reset_mock()
            for path, body in (("connect", {"target": "8.8.8.8"}), ("connect", {"target": "tv"}), ("install", {}),
                               ("pair", {"target": "192.168.1.180:37123", "code": "12"}),
                               ("pair", {"target": "192.168.1.180", "code": "123456"})):
                self.assertEqual(self.web.post("/api/tv/" + path, json=body).status_code, 400, (path, body))
            run.assert_not_called()
        self.assertIn(("devices",), asked)


if __name__ == "__main__":
    unittest.main()
