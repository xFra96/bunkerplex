"""Trasmetti: le TV trovate dal server sono quelle della sua casa. Le vede solo chi e'
li' ed e' di casa; un amico (ospite) o chi arriva da fuori non le vede mai."""
import os
import tempfile
import unittest
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
import app  # noqa: E402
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
        for req in (richiesta("8.8.8.8"), richiesta("127.0.0.1", app.PUBLIC_PORT),
                    richiesta("100.95.1.2", app.SHARE_PORT)):
            self.assertFalse(app.cast_available(req)["any"])
            with self.assertRaises(HTTPException):
                app.cast_devices(req)


class DalTelefono(unittest.TestCase):
    """Sul server di un amico le TV le comanda il telefono: qui solo il video col biglietto."""

    def chiedi(self, body):
        import asyncio
        req = mock.Mock()
        tok = app.CURRENT.set({"id": 5, "guest": 1})
        try:
            with mock.patch.object(app, "read_json", mock.AsyncMock(return_value=body)), \
                    mock.patch.object(app, "cast_media", return_value={
                        "title": "Film", "ext": ".mp4", "seekable": False, "plan": {"mode": "transcode"},
                        "audios": ["Italiano", "Inglese"], "subs": []}) as cm:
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
        self.assertEqual(out["audio"], 1)
        self.assertIsNotNone(app.cast.ticket(out["video"].split("/")[4]))

    def test_titoli_di_altri_server_no(self):
        with self.assertRaises(HTTPException):
            self.chiedi({"item": app.FRIEND_BASE + 3})


if __name__ == "__main__":
    unittest.main()
