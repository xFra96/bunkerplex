"""Il server si aggiorna solo dalle sue impostazioni aperte in casa (mai dalle app
o da fuori casa) e del server arrivano solo due notifiche: disponibile e aggiornato."""
import os
import tempfile
import unittest
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
import app  # noqa: E402
from fastapi import HTTPException  # noqa: E402


def richiesta(ip, port=32500):
    return mock.Mock(client=mock.Mock(host=ip), scope={"server": ("0.0.0.0", port)})


class SoloInCasa(unittest.TestCase):
    def prova(self, req, uid=1):
        tok = app.CURRENT.set({"id": uid})
        try:
            with mock.patch.object(app, "server_owner", return_value=1):
                app.update_owner_only(req)
        finally:
            app.CURRENT.reset(tok)

    def test_dal_pc_e_dalla_rete_di_casa(self):
        self.prova(richiesta("172.17.0.1"))       # browser sul PC (Docker)
        self.prova(richiesta("192.168.1.20"))     # stessa rete

    def test_da_fuori_no(self):
        for req in (richiesta("8.8.8.8"), richiesta("127.0.0.1", app.PUBLIC_PORT),
                    richiesta("192.168.1.20", app.SHARE_PORT)):
            with self.assertRaises(HTTPException):
                self.prova(req)

    def test_solo_il_proprietario(self):
        with self.assertRaises(HTTPException):
            self.prova(richiesta("192.168.1.20"), uid=2)

    def test_niente_aggiornamento_dalle_app_o_dagli_altri_pc(self):
        paths = {getattr(r, "path", "") for r in app.app.routes}
        self.assertFalse([p for p in paths if p.startswith("/api/share/update") or "/my-pcs/{n}/update" in p])


class DueNotifiche(unittest.TestCase):
    def avviso(self, auto):
        sent = []
        with mock.patch.object(app.updater, "snapshot", return_value={"available": True, "remote": "abc%d" % auto}), \
                mock.patch.object(app, "server_owner", return_value=1), \
                mock.patch.object(app, "auto_update", return_value=auto), \
                mock.patch.object(app, "save_config"), \
                mock.patch.object(app, "queue_notice", side_effect=lambda uid, b: sent.append(b)):
            app.config.pop("notified_update", None)
            app.notice_update_available()
        return sent

    def test_disponibile_anche_con_l_automatico(self):
        for auto in (True, False):
            sent = self.avviso(auto)
            self.assertEqual(len(sent), 1)
            self.assertEqual(sent[0]["title"], "Server BunkerPlex: aggiornamento disponibile")


if __name__ == "__main__":
    unittest.main()
