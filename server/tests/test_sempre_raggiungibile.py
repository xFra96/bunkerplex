"""Il server e' raggiungibile dal proprietario (in casa e fuori) e, se condivide,
dagli altri utenti: un solo interruttore. Il Funnel si accende solo quando serve. Avvio (da server/): python -m unittest tests.test_sempre_raggiungibile"""
import asyncio
import os
import tempfile
import time
import unittest
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
import app  # noqa: E402


class SempreRaggiungibile(unittest.TestCase):
    def setUp(self):
        self.cfg = mock.patch.dict(app.config, {"share": {}, "public": {}})
        self.cfg.start()
        self.addCleanup(self.cfg.stop)

    def linked(self, ids):
        return mock.patch.object(app, "linked_ids", return_value=ids)

    def test_funnel_solo_quando_serve(self):
        with self.linked([1]), mock.patch.dict(app.public, {"on": True, "until": 0.0}):
            self.assertTrue(app.public_allowed())
            self.assertFalse(app.public_wanted())        # nessuno l'ha chiesto
            app.public_need(60)
            self.assertTrue(app.public_wanted())
        with self.linked([]), mock.patch.dict(app.public, {"until": time.time() + 60}):
            self.assertFalse(app.public_wanted())        # senza account mai

    def test_visita_da_fuori_lo_tiene_acceso(self):
        with mock.patch.dict(app.public, {"on": True, "until": 0.0}):
            mw = app.SmallAndFast(lambda *a: None)
            mw.gzip = mw.inner = self._noop
            asyncio.run(mw({"type": "http", "path": "/api/info", "headers": [], "server": ("127.0.0.1", app.PUBLIC_PORT)}, None, None))
            self.assertGreater(app.public["until"], time.time() + app.PUBLIC_IDLE - 5)

    def chiedi(self, acceso, risposta, aperto=True):
        """Una domanda al servizio: (indirizzo chiesto, fra quanti secondi rifarla)."""
        chieste = []

        def finto(method, path, body=None, token=None, timeout=12):
            chieste.append((path, timeout))
            if isinstance(risposta, Exception):
                raise risposta
            return risposta
        with mock.patch.dict(app.public, {"on": acceso, "until": time.time() + 60, "open": aperto}), \
                mock.patch.object(app, "server_cred", return_value={"secret": "s"}), \
                mock.patch.object(app, "public_allowed", return_value=True), \
                mock.patch.object(app, "tailnet_on", return_value=True), \
                mock.patch.object(app, "public_need") as serve, \
                mock.patch.object(app.accounts, "call", finto):
            return chieste, app.wake_ask(), serve.called

    def test_spento_aspetta_che_qualcuno_chiami(self):
        chieste, fra, acceso = self.chiedi(False, {"wake": True})
        path, timeout = chieste[0]
        self.assertEqual(path, f"/server/wake?on=0&open=0&wait={app.WAKE_WAIT}")
        self.assertGreater(timeout, app.WAKE_WAIT)
        self.assertTrue(acceso)
        self.assertEqual(fra, app.WAKE_EVERY)
        # Nessuno: un servizio che risponde subito non viene tempestato di domande
        self.assertFalse(self.chiedi(False, {"wake": False})[2])
        self.assertGreater(self.chiedi(False, {"wake": False})[1], app.WAKE_EVERY - 2)

    def test_acceso_lo_conferma_senza_aspettare(self):
        self.assertEqual(self.chiedi(True, {"wake": False})[0][0][0], "/server/wake?on=1&open=1&wait=0")

    def test_appena_acceso_guarda_se_da_internet_si_entra(self):
        for entra in (True, False):
            with mock.patch.dict(app.public, {"url": "https://pc.rete.ts.net"}), \
                    mock.patch.object(app.ingresso, "wait_open", return_value=entra) as guarda:
                chieste = self.chiedi(True, {"wake": False}, aperto=None)[0]
            guarda.assert_called_once_with("pc.rete.ts.net")
            self.assertEqual(chieste[0][0], f"/server/wake?on=1&open={int(entra)}&wait=0")
            self.assertEqual(app.config["public_last"]["open"], entra)      # resta anche dopo un aggiornamento
        with mock.patch.object(app.ingresso, "wait_open") as guarda:
            self.chiedi(True, {"wake": False})         # gia' guardato
            self.chiedi(False, {"wake": False}, aperto=None)     # spento: niente da guardare
        guarda.assert_not_called()

    def test_acceso_di_nuovo_si_riguarda(self):
        def cli(*args, **k):
            out = {"funnel": '{"AllowFunnel": {"pc:443": true}}', "status": '{"Self": {"DNSName": "pc.rete.ts.net."}}'}
            return mock.Mock(stdout=out[args[0]], returncode=0)
        with mock.patch.dict(app.public, {"on": False, "until": time.time() + 60, "open": False}), \
                self.linked([1]), mock.patch.object(app, "tailnet_cli", cli), \
                mock.patch.object(app, "tailnet_on", return_value=True):
            app.wake_tick.clear()
            app.public_sync()
            self.assertEqual((app.public["on"], app.public["url"], app.public["open"]), (True, "https://pc.rete.ts.net", None))
            self.assertTrue(app.wake_tick.is_set())      # lo si dice subito
            app.wake_tick.clear()

    def test_un_riavvio_non_taglia_chi_guarda_da_fuori(self):
        fatte = []

        def cli(*args, **k):
            fatte.append(args[0])
            out = {"funnel": '{"AllowFunnel": {"pc:443": true}}', "status": "{}"}
            return mock.Mock(stdout=out.get(args[0], ""), returncode=0)
        for appena_partito in (True, False):
            with mock.patch.dict(app.public, {"on": False, "until": 0.0, "at": 0.0 if appena_partito else 1.0}), \
                    self.linked([1]), mock.patch.object(app, "tailnet_cli", cli), \
                    mock.patch.object(app, "tailnet_on", return_value=True):
                fatte.clear()
                app.public_sync()
                self.assertEqual(app.public["on"], appena_partito)      # acceso da prima: resta per un po'
                self.assertEqual("serve" in fatte, not appena_partito)  # e poi, se nessuno lo usa, si spegne
        app.wake_tick.clear()
        app.tailnet_wake.clear()

    def test_senza_rete_riprova_con_calma(self):
        self.assertEqual(self.chiedi(False, app.accounts.CloudOffline("rete"))[1], app.WAKE_EVERY)

    @staticmethod
    async def _noop(*a):
        return None

    def test_si_spegne_solo_dall_ambiente(self):
        with self.linked([1]), mock.patch.dict(os.environ, {"BUNKERPLEX_PUBLIC": "0"}), \
                mock.patch.dict(app.public, {"until": time.time() + 60}):
            self.assertFalse(app.public_wanted())

    def test_un_solo_interruttore_per_gli_altri_utenti(self):
        with mock.patch.object(app, "friends_shared", return_value=True):
            self.assertTrue(app.heartbeat_body(1)["friends"])
        with mock.patch.object(app, "friends_shared", return_value=False):
            self.assertFalse(app.heartbeat_body(1)["friends"])

    def test_indirizzo_di_casa_diretto(self):
        with mock.patch.dict(app.lan, {"ip": "192.168.1.5"}), mock.patch.dict(os.environ, {"BUNKERPLEX_LAN_IP": ""}), \
                mock.patch.object(app, "friends_shared", return_value=False):
            self.assertEqual(app.heartbeat_body(1)["lan"], "http://192.168.1.5:32500")


if __name__ == "__main__":
    unittest.main()
