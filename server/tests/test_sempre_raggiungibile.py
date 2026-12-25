"""Il server e' raggiungibile dal proprietario (in casa e fuori) e, se condivide,
dagli altri utenti: un solo interruttore. Il Funnel si accende solo quando serve. Avvio (da server/): python -m unittest tests.test_sempre_raggiungibile"""
import asyncio
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from tests.tutto import app  # noqa: E402


class SempreRaggiungibile(unittest.TestCase):
    def setUp(self):
        self.cfg = mock.patch.dict(app.config, {"share": {}, "public": {}})
        self.cfg.start()
        self.addCleanup(self.cfg.stop)

    def linked(self, cred={"secret": "s_1234abcd_0", "owner": 7}):
        return mock.patch.multiple(app, auth_on=lambda: True, server_cred=lambda: cred)

    def test_funnel_solo_quando_serve(self):
        with self.linked(), mock.patch.dict(app.public, {"on": True, "until": 0.0}):
            self.assertTrue(app.public_allowed())
            self.assertFalse(app.public_wanted())        # nessuno l'ha chiesto
            app.public_need(60)
            self.assertTrue(app.public_wanted())
        with self.linked(None), mock.patch.dict(app.public, {"until": time.time() + 60}):
            self.assertFalse(app.public_wanted())        # senza account mai

    def test_resta_acceso_solo_per_chi_e_entrato(self):
        for user in (None, {"id": 1}):
            with mock.patch.dict(app.public, {"on": True, "until": 0.0, "seen": 0.0}), \
                    mock.patch.object(app, "DATA_PROBLEM", ""), mock.patch.object(app, "auth_on", return_value=True), \
                    mock.patch.object(app, "session_user", return_value=user):
                asyncio.run(app.AuthGate(self._noop)({"type": "http", "method": "GET", "path": "/api/info", "headers": [],
                                                      "server": ("127.0.0.1", app.PUBLIC_PORT)}, None, None))
                self.assertGreater(app.public["seen"], time.time() - 5)      # da Internet si arriva
                self.assertEqual(app.public["until"] > time.time() + app.PUBLIC_IDLE - 5, user is not None)

    def chiedi(self, acceso, risposta, **stato):
        """Una domanda al servizio: (indirizzo chiesto, fra quanti secondi rifarla)."""
        chieste = []

        def finto(method, path, body=None, token=None, timeout=12):
            chieste.append((path, timeout))
            if isinstance(risposta, Exception):
                raise risposta
            return risposta
        with mock.patch.dict(app.public, {"on": acceso, "until": time.time() + 60, "open": True, "look": False,
                                          "looked": time.time(), "url": "https://pc.rete.ts.net"} | stato), \
                mock.patch.object(app, "server_cred", return_value={"secret": "s"}), \
                mock.patch.object(app, "public_allowed", return_value=True), \
                mock.patch.object(app, "tailnet_on", return_value=True), \
                mock.patch.object(app, "public_need") as serve, \
                mock.patch.object(app.accounts, "call", finto):
            fra = app.wake_ask()
            self.da_guardare = app.public["look"]
            return chieste, fra, serve.called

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

    def guarda(self, entra, risposta=False, nome=True, **stato):
        """Come sopra, guardando prima se da Internet si entra."""
        with mock.patch.object(app.ingresso, "wait_open", return_value=(entra, nome)) as guarda:
            chieste, fra, _ = self.chiedi(True, {"wake": risposta}, **{"look": True, "open": None} | stato)
        guarda.assert_called_once_with("pc.rete.ts.net", 4 if stato.get("open") else 12)
        return chieste[0][0].split("?")[1], fra

    def test_appena_acceso_guarda_se_da_internet_si_entra(self):
        with mock.patch.dict(app.tailnet, {"stuck": False, "again": 0.0}):
            for entra, detto in ((True, "on=1&open=1"), (None, "on=1&open=0"), (False, "on=0&open=0")):
                self.assertEqual(self.guarda(entra)[0], detto + "&wait=0")
                self.assertEqual(app.config["public_last"]["open"], entra)      # resta anche dopo un aggiornamento
                self.assertFalse(self.da_guardare)
            with mock.patch.object(app.ingresso, "wait_open") as guarda:
                self.chiedi(True, {"wake": False})                       # gia' guardato
                self.chiedi(False, {"wake": False}, look=True)           # spento: niente da guardare
            guarda.assert_not_called()

    def test_acceso_ma_non_arriva_nessuno(self):
        prima = {"seen": time.time() - 600, "looked": time.time() - 600}
        self.assertEqual(self.chiedi(True, {"wake": True}, **prima)[1], 0)
        self.assertTrue(self.da_guardare)                    # qualcuno vuole entrare: si riguarda subito
        for stato in ({"seen": time.time()}, {"looked": time.time()}):   # qualcuno arriva, o si e' appena visto che si entra
            self.assertEqual(self.chiedi(True, {"wake": True}, **prima | stato)[1], app.WAKE_EVERY)
            self.assertFalse(self.da_guardare)
        self.chiedi(True, {"wake": False}, **prima)          # nessuno lo vuole
        self.assertFalse(self.da_guardare)

    def test_se_non_si_entra_piu_riavvia_tailscale(self):
        with mock.patch.dict(app.tailnet, {"stuck": False, "again": 0.0}):
            app.config.pop("public_last", None)
            self.assertEqual(self.guarda(False, True), ("on=0&open=0&wait=0", 0))
            self.assertTrue(self.da_guardare)                # mai visto entrare: si aspetta, riguardando
            self.assertFalse(app.tailnet["stuck"])
            self.guarda(True)
            self.assertEqual(self.guarda(None, open=True)[0], "on=1&open=0&wait=0")
            self.assertFalse(app.tailnet["stuck"])           # da questa rete non si vede piu': non si sa
            self.assertEqual(self.guarda(False, True, since=time.time()), ("on=0&open=0&wait=0", 0))
            self.assertFalse(app.tailnet["stuck"])           # appena acceso: forse e' solo lento
            self.assertEqual(self.guarda(False, True, nome=False), ("on=0&open=0&wait=0", 0))
            self.assertFalse(app.tailnet["stuck"])           # il nome non e' ancora nel DNS: riavviare non serve
            self.assertTrue(self.da_guardare)
            self.assertEqual(self.guarda(False, True, open=True), ("on=0&open=0&wait=0", app.WAKE_EVERY))
            self.assertTrue(app.tailnet["stuck"])
            app.tailnet.update(stuck=False, again=time.time() - 60)
            self.assertEqual(self.guarda(False, True)[1], 0)
            self.assertFalse(app.tailnet["stuck"])           # appena riavviato: ancora un po' di pazienza
        app.tailnet_wake.clear()

    def test_tailscale_riparte_con_la_versione_che_andava(self):
        with tempfile.TemporaryDirectory() as d, mock.patch.object(app, "TS_DIR", app.Path(d)), \
                mock.patch.dict(app.tailnet, {"stuck": True}), \
                mock.patch.dict(app.public, {"on": True, "url": "https://pc.rete.ts.net"}), \
                mock.patch.object(app, "tailnet_cli", side_effect=[mock.Mock(returncode=0), OSError("non risponde")]) as cli:
            def versione(cartella, numero):
                (app.TS_DIR / cartella).mkdir()
                (app.TS_DIR / cartella / "tailscaled").write_text(numero)
                os.utime(app.TS_DIR / cartella / "tailscaled", (0, 0))
            versione("bin", "nuova")
            versione("bin.prima", "di prima")
            app.tailnet_again()
            self.assertEqual(cli.call_args.args, ("serve", "set-raw"))       # anche il Funnel da capo
            self.assertEqual((app.TS_DIR / "bin" / "tailscaled").read_text(), "di prima")
            self.assertGreater((app.TS_DIR / "bin" / "tailscaled").stat().st_mtime, time.time() - 60)    # non si rinnova subito
            self.assertFalse(app.tailnet["stuck"] or app.public["on"])
            app.tailnet_again()                              # non c'e' una versione di prima: riparte e basta
            self.assertEqual((app.TS_DIR / "bin" / "tailscaled").read_text(), "di prima")
            versione("bin.prima", "vecchia")
            self.guarda(True)                                # con questa si entra: quella vecchia non serve piu'
            self.assertFalse((app.TS_DIR / "bin.prima").exists())

    @unittest.skipUnless(sys.platform == "linux", "solo Linux tiene occupato un programma acceso")
    def test_tailscale_riparte_anche_se_quello_di_prima_e_ancora_li(self):
        """Su Windows (WSL) un programma resta occupato ancora un attimo dopo che e' finito: scriverci
        sopra non riusciva, e da fuori casa non si entrava per due minuti."""
        with tempfile.TemporaryDirectory() as d:
            bindir, run = app.Path(d, "bin"), app.Path(d, "run")
            bindir.mkdir()
            for n in ("tailscale", "tailscaled"):
                shutil.copy2(shutil.which("sleep"), bindir / n)
            with mock.patch.multiple(app, TS_DIR=app.Path(d), TS_RUN=run, TS_SOCK=run / "s.sock",
                                     tailnet_binaries=lambda: bindir), mock.patch.dict(app.tailnet_proc, {"p": None}):
                with mock.patch.object(app.subprocess, "Popen", return_value=mock.Mock(poll=lambda: 0)):
                    app.tailnet_start()
                acceso = subprocess.Popen([str(run / "tailscale"), "30"])
                try:
                    with self.assertRaises(OSError):
                        open(run / "tailscale", "wb")
                    (bindir / "tailscale").write_bytes(b"nuova")
                    with mock.patch.object(app.subprocess, "Popen", return_value=mock.Mock(poll=lambda: 0)):
                        app.tailnet_start()
                finally:
                    acceso.kill()
                    acceso.wait()
                self.assertEqual((run / "tailscale").read_bytes(), b"nuova")
                self.assertTrue(os.access(run / "tailscale", os.X_OK))

    def giri(self, *risposte, **stato):
        """I giri di tailnet_loop se Tailscale risponde cosi': quanto si aspetta dopo ognuno, e quante volte riparte."""
        class Basta(BaseException):
            pass
        attese = []

        def wait(secondi):
            attese.append(secondi)
            if len(attese) == len(risposte):
                raise Basta
        app.wake_tick.clear()
        with mock.patch.object(app, "tailnet_wanted", return_value=True), mock.patch.object(app, "tailnet_start") as parte, \
                mock.patch.object(app, "tailnet_check", side_effect=risposte), mock.patch.object(app, "public_sync"), \
                mock.patch.object(app, "tailnet_wake", mock.Mock(wait=wait)), \
                mock.patch.dict(app.public, {"seen": stato.pop("seen", 0.0)}), \
                mock.patch.dict(app.tailnet, {"stuck": False, "again": 0.0, "state": ""} | stato), \
                mock.patch.dict(app.tailnet_proc, {"p": mock.Mock(poll=lambda: None)}), self.assertRaises(Basta):
            app.tailnet_loop()
        return attese, parte.call_count

    def test_tailscale_che_non_risponde_riparte(self):
        va, muto = ("Running", "100.64.0.9"), subprocess.TimeoutExpired("tailscale", 15)
        self.assertEqual(self.giri(muto, va), ([0, 60], 1))
        self.assertTrue(app.wake_tick.is_set())              # di nuovo acceso: si ascolta subito chi vuole entrare
        self.assertEqual(self.giri(muto, muto, va), ([0, 60, 60], 2))              # se non basta, con calma
        self.assertEqual(self.giri(muto, va, seen=time.time()), ([60, 60], 0))     # da Internet arriva qualcuno: va
        self.assertEqual(self.giri(app.TailnetError("niente Internet"), va), ([60, 60], 0))
        with mock.patch.object(app, "public_wanted", return_value=True):           # da fuori qualcuno aspetta
            self.assertEqual(self.giri(OSError(26, "occupato"), va), ([app.WAKE_EVERY, 60], 0))
        self.assertEqual(self.giri(("Starting", ""), ("Starting", ""), va)[0], [20, 20, 60])

    def test_acceso_di_nuovo_si_riguarda(self):
        out = {"funnel": '{"AllowFunnel": {"pc:443": true}}', "status": '{"Self": {"DNSName": "pc.rete.ts.net."}}'}

        def cli(*args, **k):
            return mock.Mock(stdout=out[args[0]], returncode=0)
        with mock.patch.dict(app.public, {"on": False, "until": time.time() + 60, "open": False, "look": False}), \
                self.linked(), mock.patch.object(app, "tailnet_cli", cli), \
                mock.patch.object(app, "tailnet_on", return_value=True):
            app.wake_tick.clear()
            app.public_sync()
            self.assertEqual([app.public[k] for k in ("on", "url", "open", "look")], [True, "https://pc.rete.ts.net", None, True])
            self.assertTrue(app.wake_tick.is_set())      # lo si dice subito
            app.wake_tick.clear()
            # Una risposta mancata non toglie l'indirizzo dalla presenza, e nemmeno un riavvio
            out["status"] = ""
            app.public_sync()
            self.assertEqual(app.public["url"], "https://pc.rete.ts.net")
            self.assertEqual(app.config["public_url"], "https://pc.rete.ts.net")

    def test_spento_il_nome_resta_nel_dns(self):
        """Da Internet non si entra, ma il nome resta: ripubblicarlo richiede minuti."""
        def spegne(allow, esito=0):
            fatte = []

            def cli(*args, **k):
                if args[0] == "serve":
                    fatte.append((args[1], k.get("text")))
                out = {"funnel": json.dumps({"AllowFunnel": allow} if allow else {}), "status": '{"Self": {"DNSName": "pc.rete.ts.net."}}'}
                return mock.Mock(stdout=out.get(args[0], ""), returncode=esito if args[:2] == ("serve", "set-raw") else 0)
            with mock.patch.dict(app.public, {"on": False, "until": 0.0, "at": 1.0, "url": ""}), self.linked(), \
                    mock.patch.object(app, "tailnet_cli", cli), mock.patch.object(app, "tailnet_on", return_value=True):
                app.public_sync()
                self.assertFalse(app.public["on"])
                self.assertEqual(app.public["url"], "https://pc.rete.ts.net")
            return fatte
        pronto = [("set-raw", '{"AllowFunnel": {"pc.rete.ts.net:443": false}}')]
        self.assertEqual(spegne({"pc.rete.ts.net:443": True}), pronto)
        self.assertEqual(spegne({}), pronto)                                 # mai acceso: il nome si prepara
        self.assertEqual(spegne({"altro.rete.ts.net:443": False}), pronto)   # questo PC ha cambiato nome
        self.assertEqual(spegne({"pc.rete.ts.net:443": False}), [])          # gia' pronto
        self.assertEqual(spegne({"pc.rete.ts.net:443": True}, 1), pronto + [("reset", None)])     # se non si puo', spento e basta

    def test_un_riavvio_non_taglia_chi_guarda_da_fuori(self):
        fatte = []

        def cli(*args, **k):
            fatte.append(args[0])
            out = {"funnel": '{"AllowFunnel": {"pc:443": true}}', "status": "{}"}
            return mock.Mock(stdout=out.get(args[0], ""), returncode=0)
        for appena_partito in (True, False):
            with mock.patch.dict(app.public, {"on": False, "until": 0.0, "at": 0.0 if appena_partito else 1.0}), \
                    self.linked(), mock.patch.object(app, "tailnet_cli", cli), \
                    mock.patch.object(app, "tailnet_on", return_value=True):
                fatte.clear()
                app.public_sync()
                self.assertEqual(app.public["on"], appena_partito)      # acceso da prima: resta per un po'
                self.assertEqual("serve" in fatte, not appena_partito)  # e poi, se nessuno lo usa, si spegne
        app.wake_tick.clear()
        app.tailnet_wake.clear()

    def test_un_lavoro_di_sottofondo_riparte(self):
        fatti, finito = [], threading.Event()

        def lavoro(cosa):
            fatti.append(cosa)
            if len(fatti) < 3:
                raise RuntimeError("imprevisto")
            finito.set()
        with mock.patch.object(app.time, "sleep") as pausa, mock.patch("builtins.print") as detto:
            app.background(lavoro, "ascolta")
            self.assertTrue(finito.wait(5))
        self.assertEqual(fatti, ["ascolta"] * 3)
        self.assertEqual([c.args for c in pausa.call_args_list], [(60,)] * 2)
        self.assertIn("lavoro si e' fermato", detto.call_args_list[0].args[0])

    def test_senza_rete_riprova_con_calma(self):
        self.assertEqual(self.chiedi(False, app.accounts.CloudOffline("rete"))[1], app.WAKE_EVERY)

    @staticmethod
    async def _noop(*a):
        return None

    def test_si_spegne_solo_dall_ambiente(self):
        with self.linked(), mock.patch.dict(os.environ, {"BUNKERPLEX_PUBLIC": "0"}), \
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

    def test_il_router_cambia_l_indirizzo_del_pc(self):
        """Conta quello che dice adesso l'aiutante, poi quello con cui aprono in casa, poi quello dell'installazione."""
        def lan(aiutante, visto=""):
            with mock.patch.dict(os.environ, {"BUNKERPLEX_LAN_IP": "192.168.1.5"}), mock.patch.dict(app.lan, {"ip": visto}), \
                    mock.patch.object(app.updater, "_read_json", return_value=aiutante):
                return app.lan_url()
        ora = time.time()
        self.assertEqual(lan({"at": ora, "ip": "192.168.1.9"}, "192.168.1.7"), "http://192.168.1.9:32500")
        self.assertEqual(lan({"at": ora - 600, "ip": "192.168.1.9"}, "192.168.1.7"), "http://192.168.1.7:32500")   # spento
        self.assertEqual(lan({"at": ora}), "http://192.168.1.5:32500")          # un aiutante di prima: non lo dice
        self.assertEqual(lan(None), "http://192.168.1.5:32500")
        self.assertEqual(lan({"at": ora, "ip": "203.0.113.9"}), "http://192.168.1.5:32500")   # non e' una rete di casa


if __name__ == "__main__":
    unittest.main()
