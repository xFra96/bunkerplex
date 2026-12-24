"""Trasmetti: le TV trovate dal server sono quelle della sua casa. Le vede solo chi e'
li' ed e' di casa; un amico (ospite) o chi arriva da fuori non le vede mai."""
import asyncio
import os
import tempfile
import time
import unittest
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from tests.tutto import app  # noqa: E402
from fastapi import HTTPException  # noqa: E402


def richiesta(ip, port=32500):
    return mock.Mock(client=mock.Mock(host=ip), scope={"server": ("0.0.0.0", port)},
                     headers={"host": "192.168.1.10:32500"})


class SoloInCasa(unittest.TestCase):
    def come(self, user):
        tok = app.CURRENT.set(user)
        self.addCleanup(app.CURRENT.reset, tok)

    def test_di_casa_vede_le_tv(self):
        self.come({"id": 1})
        with mock.patch.object(app.cast, "available", return_value=True), \
                mock.patch.object(app.cast, "scan", return_value=[{"id": "x"}]):
            self.assertEqual(app.cast_available(richiesta("192.168.1.20")), {"any": True, "here": True, "playing": []})
            self.assertEqual(app.cast_devices(richiesta("172.17.0.1"))["devices"], [{"id": "x"}])

    def test_amico_ospite_mai(self):
        self.come({"id": 5, "guest": 1})
        with mock.patch.object(app.cast, "available", return_value=True) as av, \
                mock.patch.object(app.cast, "scan", return_value=[{"id": "x"}]) as sc:
            self.assertEqual(app.cast_available(richiesta("192.168.1.20")), {"any": False, "here": False})
            with self.assertRaises(HTTPException):
                app.cast_devices(richiesta("192.168.1.20"))
            av.assert_not_called()
            sc.assert_not_called()

    def test_da_fuori_mai(self):
        self.come({"id": 1})
        for req in (richiesta("8.8.8.8"), richiesta("127.0.0.1", app.PUBLIC_PORT)):
            self.assertFalse(app.cast_available(req)["any"])
            with self.assertRaises(HTTPException):
                app.cast_devices(req)


class TvChiedeComandi(unittest.TestCase):
    """La TV con l'app chiede i comandi appena ha la risposta: a quella che non e' di casa si risponde con calma."""

    def chiede(self, user, ip, **body):
        tok = app.CURRENT.set(user)
        t0 = time.time()
        try:
            with mock.patch.object(app, "read_json", mock.AsyncMock(return_value={"id": "tv1", "state": "idle", **body})), \
                    mock.patch.object(app.cast, "app_poll", mock.AsyncMock(return_value=[{"cmd": "pause"}])), \
                    mock.patch.object(app, "CAST_AWAY_WAIT", 0.3):
                return asyncio.run(app.cast_app_poll(richiesta(ip)))["commands"], time.time() - t0 >= 0.3
        finally:
            app.CURRENT.reset(tok)

    def test_solo_quella_di_casa_ha_i_comandi(self):
        self.assertEqual(self.chiede({"id": 1}, "192.168.1.20"), ([{"cmd": "pause"}], False))
        self.assertEqual(self.chiede({"id": 1}, "8.8.8.8"), ([], True))
        self.assertEqual(self.chiede({"id": 5, "guest": 1}, "192.168.1.20"), ([], True))

    def test_l_ultimo_segnale_non_aspetta(self):
        self.assertEqual(self.chiede({"id": 1}, "8.8.8.8", state="stopped", wait=0), ([], False))


class DalTelefono(unittest.TestCase):
    """Sul server di un amico le TV le comanda il telefono: qui solo il video col biglietto."""

    def chiedi(self, body):
        req = mock.Mock()
        tok = app.CURRENT.set({"id": 5, "guest": 1})
        try:
            with mock.patch.object(app, "read_json", mock.AsyncMock(return_value=body)), \
                    mock.patch.object(app, "cast_media", return_value={
                        "title": "Film", "ext": ".mp4", "seekable": False, "plan": {"mode": "transcode"},
                        "audios": ["Italiano", "Inglese"], "audio": 1, "want": {}, "subs": []}) as cm:
                out = asyncio.run(app.cast_phone(req))
                return out, cm
        finally:
            app.CURRENT.reset(tok)

    def test_ospite_ha_il_video(self):
        out, cm = self.chiedi({"item": 7, "audio": 1, "kind": "dlna"})
        self.assertEqual(cm.call_args[0][2], "dlna")
        self.assertRegex(out["video"], r"^/api/cast/media/[^/]+/\{start\}/video\.mp4$")
        self.assertTrue(out["sub"].endswith("/sub.srt"))
        self.assertNotIn("plan", out)
        self.assertEqual((cm.call_args[0][3], out["audio"]), (1, 1))
        self.assertIsNotNone(app.cast.ticket(out["video"].split("/")[4]))


if __name__ == "__main__":
    unittest.main()
