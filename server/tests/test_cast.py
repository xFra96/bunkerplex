"""Telecomando di «Guarda su»: lingue, sottotitoli, volume, episodio dopo.
Avvio (da server/): python -m unittest tests.test_cast"""
import asyncio
import os
import tempfile
import threading
import time
import unittest
import xml.etree.ElementTree as ET
from types import SimpleNamespace
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
import cast  # noqa: E402


class FakeTv:
    kind = "dlna"

    def __init__(self):
        self.id, self.name, self.model, self.ip, self.udn = "dlna-1", "TV", "", "", ""
        self.loads, self.vol = [], 30

    def label(self):
        return "TV"

    def load(self, url, media, start):
        self.loads.append((url, dict(media), start))

    def status(self):
        return "playing", 10.0, 100.0

    def volume(self, delta):
        self.vol += delta
        return self.vol

    def stop(self):
        pass

    def close(self):
        pass


def media(user, item, kind, audio=None):
    audio = 1 if audio in (1, "inglese") else 0
    plan = {"mode": "direct"} if not audio else {"mode": "transcode", "vcopy": 1, "aout": "ac3", "audio": audio}
    return {"title": f"T{item}", "duration": 100, "mime": "video/mp4", "ext": ".mkv", "seekable": not audio,
            "plan": plan, "resume": 0, "audios": ["Italiano", "English"], "audio": audio, "want": audio and "inglese",
            "subs": ["English", "Italiano"] if item == 2 else ["Italiano", "English"]}


class Telecomando(unittest.TestCase):
    def setUp(self):
        cast.setup(lambda: "192.168.1.5", media, lambda *a: False, lambda u, i: 2)
        cast._sessions.clear()
        self.tv = FakeTv()
        cast._devices.clear()
        cast._devices[self.tv.id] = self.tv
        self.user = {"id": 1}

    def tearDown(self):
        for s in list(cast._sessions.values()):
            s.ended = True
            s.wake.set()
        cast._sessions.clear()

    def test_lingue_e_sottotitoli(self):
        s = cast.start(self.user, self.tv.id, 1, at=0)
        self.assertEqual(s["audios"], ["Italiano", "English"])
        self.assertEqual(s["sub"], -1)
        # Sottotitoli: il video riparte con la traccia di testo (SRT per le TV DLNA)
        r = cast.control(self.tv.id, "sub", 0)
        self.assertEqual(r["sub"], 0)
        self.assertTrue(self.tv.loads[-1][1]["sub_url"].endswith("/sub/0/0/sub.srt"))
        # Seconda lingua: si converte l'audio, dal punto in cui era
        cast._sessions[self.tv.id].position = 42
        r = cast.control(self.tv.id, "audio", 1)
        self.assertEqual(r["audio"], 1)
        url = self.tv.loads[-1][0]
        self.assertIn("/42/video", url)
        self.assertTrue(self.tv.loads[-1][1]["sub_url"].endswith("/sub/0/42/sub.srt"))
        self.assertEqual(cast.ticket(cast._sessions[self.tv.id].ticket)["plan"]["audio"], 1)

    def test_convertito_l_orario_parte_dal_punto_vero(self):
        """Il video copiato parte dal fotogramma chiave prima (qui 5 secondi): il flusso e i
        sottotitoli si chiedono col punto scelto, l'orario si conta da dove parte davvero."""
        cast.setup(lambda: "192.168.1.5", media, lambda *a: False, lambda u, i: 2,
                   start=lambda item, plan, at: at - 5 * plan["vcopy"])
        cast.start(self.user, self.tv.id, 1, at=0)
        s = cast._sessions[self.tv.id]
        cast.control(self.tv.id, "sub", 0)
        self.assertEqual(s.offset, 0)                   # originale: nessuna conversione
        s.position = 42
        cast.control(self.tv.id, "audio", 1)
        self.assertEqual(s.offset, 37)
        self.assertIn("/42/video", self.tv.loads[-1][0])
        self.assertTrue(self.tv.loads[-1][1]["sub_url"].endswith("/sub/0/42/sub.srt"))

    def test_mentre_si_apre_vale_il_punto_nuovo(self):
        """In conversione ogni salto e' un video nuovo: finche' la TV non l'ha aperto parla ancora di quello di prima."""
        cast.start(self.user, self.tv.id, 1, at=0, audio=1)
        s, visto = cast._sessions[self.tv.id], []

        def apre(*_):
            s.wake.set()                   # _watch adesso chiederebbe alla TV: «in onda, a 10 secondi»
            time.sleep(0.1)
            visto.append((s.state, s.public()["position"]))
        self.tv.load = apre
        cast.control(self.tv.id, "seek", 60)
        self.assertEqual(visto, [("loading", 60)])

    def test_sottotitoli_ancora_da_preparare(self):
        """Quelli dentro il file, la prima volta: il video sulla TV va avanti, e riparte con quelli quando ci sono."""
        state = {"ready": False}
        cast.setup(lambda: "192.168.1.5", media, lambda *a: False, lambda u, i: 2, sub_ready=lambda item, i: state["ready"])
        cast.start(self.user, self.tv.id, 1, at=0)
        s = cast._sessions[self.tv.id]
        r = cast.control(self.tv.id, "sub", 0)
        self.assertEqual((r["sub"], r["sub_wait"], len(self.tv.loads)), (0, True, 1))
        state["ready"] = True
        s.wake.set()
        for _ in range(100):
            if len(self.tv.loads) > 1:
                break
            time.sleep(0.02)
        self.assertTrue(self.tv.loads[1][1]["sub_url"].endswith("/sub/0/0/sub.srt"))
        self.assertEqual((self.tv.loads[1][2], s.public()["sub_wait"]), (10.0, False))
        # Non si leggono: lo si dice, e il video non riparte
        state["ready"] = None
        with self.assertRaises(cast.CastError):
            cast.control(self.tv.id, "sub", 1)
        self.assertEqual((s.sub, len(self.tv.loads)), (-1, 2))

    def test_volume(self):
        cast.start(self.user, self.tv.id, 1, at=0)
        self.assertEqual(cast.control(self.tv.id, "volume", 10)["volume"], 40)

    def test_episodio_dopo_tiene_le_scelte(self):
        cast.start(self.user, self.tv.id, 1, at=0)
        cast.control(self.tv.id, "sub", 0)          # Italiano
        cast.control(self.tv.id, "audio", 1)
        r = cast.control(self.tv.id, "next")
        self.assertEqual((r["item"], r["audio"]), (2, 1))
        self.assertEqual(r["sub"], 1)                   # Italiano, che qui e' il secondo

    def test_successivo_non_salta_una_puntata(self):
        """La TV e' appena passata da sola alla puntata dopo e il telefono non lo sa ancora, o si tocca due volte."""
        cast.setup(lambda: "192.168.1.5", media, lambda *a: False, lambda u, i: i + 1)
        cast.start(self.user, self.tv.id, 1, at=0)
        dopo = lambda *quale: cast.control(self.tv.id, "next", *quale)["item"]
        self.assertEqual([dopo(2), dopo(2), dopo(3)], [2, 2, 3])
        self.assertEqual(len(self.tv.loads), 3)         # quella che va gia' non riparte da capo
        self.assertEqual(dopo(), 4)                     # una pagina di prima non dice quale

    def test_parte_con_quello_che_dice_il_telefono(self):
        r = cast.start(self.user, self.tv.id, 1, at=0, audio=1, sub=1)
        self.assertEqual((r["audio"], r["sub"]), (1, 1))
        self.assertTrue(self.tv.loads[-1][1]["sub_url"].endswith("/sub/1/0/sub.srt"))
        r = cast.start(self.user, self.tv.id, 1, at=0, audio=0, sub=-1)
        self.assertEqual((r["audio"], r["sub"]), (0, -1))

    def test_tv_con_app(self):
        tv = cast.AppTv("abc", "Salotto")
        tv.seen = time.time()
        cast._devices[tv.id] = tv
        asyncio.run(cast.app_poll({"id": "abc", "name": "Salotto", "source": "player", "state": "playing",
                                   "item": 1, "audios": ["ITA", "ENG"], "audio": 1, "subs": ["ITA"], "sub": -1,
                                   "volume": 7, "wait": 0}))
        cast.start(self.user, tv.id, 1, at=0)
        r = cast.control(tv.id, "sub", 0)
        self.assertEqual(r["audios"], ["ITA", "ENG"])
        self.assertEqual(r["volume"], 7)
        cast.control(tv.id, "volume", -5)
        self.assertEqual([c["cmd"] for c in tv.queue], ["load", "sub", "volume"])

    def test_un_comando_si_vede_subito(self):
        tv = cast.AppTv("abc", "Salotto")
        tv.seen = time.time()
        cast._devices[tv.id] = tv
        va = {"id": "abc", "name": "Salotto", "source": "player", "state": "playing", "item": 1, "position": 60,
              "duration": 5400, "wait": 0}
        asyncio.run(cast.app_poll(va))
        cast.attach(self.user, tv.id)
        stato = lambda: tuple(tv.status()[:2])
        cast.control(tv.id, "pause")
        self.assertEqual(stato(), ("paused", 60))
        cast.control(tv.id, "seek", 900)
        self.assertEqual(stato(), ("paused", 900))
        cast.control(tv.id, "play")
        self.assertEqual(stato(), ("playing", 900))
        # Poi conta quello che dice la TV
        asyncio.run(cast.app_poll({**va, "position": 901}))
        self.assertEqual(stato(), ("playing", 901))
        # Un video che si sta ancora aprendo non diventa «in onda» perche' si e' toccato Play
        asyncio.run(cast.app_poll({**va, "state": "loading"}))
        cast.control(tv.id, "play")
        self.assertEqual(stato()[0], "loading")

    def test_il_player_chiuso_non_porta_via_il_titolo(self):
        tv = cast.AppTv("abc", "Salotto")
        cast._devices[tv.id] = tv
        chiama = lambda **k: cast.app_poll({"id": "abc", "name": "Salotto", "source": "player", "state": "playing", "item": 1, **k})

        async def giro():
            aspetta = asyncio.create_task(chiama())              # il player aspetta i comandi...
            await asyncio.sleep(0.05)
            await chiama(state="stopped", wait=0)                # ...si chiude dalla TV...
            tv.load("", {"item": 7}, 0)                          # ...e dal telefono parte un altro titolo
            return await aspetta, await chiama(source="web", state="idle")
        chiuso, pagine = asyncio.run(giro())
        self.assertEqual(chiuso, [])
        self.assertEqual([(c["cmd"], c["item"]) for c in pagine], [("load", 7)])

    def test_i_comandi_vecchi_non_toccano_il_video_dopo(self):
        tv = cast.AppTv("abc", "Salotto")
        cast._devices[tv.id] = tv
        chiama = lambda source, **k: asyncio.run(cast.app_poll({"id": "abc", "name": "Salotto", "source": source, "wait": 0, **k}))
        prendi = lambda source, **k: asyncio.run(cast.app_poll({"id": "abc", "name": "Salotto", "source": source, **k}, wait=0))
        # «Interrompi» arrivato a video gia' finito
        chiama("player", state="stopped")
        tv.stop()
        self.assertEqual(prendi("web", state="idle"), [])
        self.assertEqual(prendi("player", state="playing", item=2), [])
        # Un titolo che la TV non ha preso, poi annullato
        chiama("player", state="stopped")
        cast.start(self.user, tv.id, 1, at=0)
        cast.control(tv.id, "stop")
        self.assertEqual(prendi("web", state="idle"), [])
        # Quelli dati mentre il player si sta aprendo invece valgono
        cast.start(self.user, tv.id, 1, at=0)
        self.assertEqual([c["cmd"] for c in prendi("web", state="idle")], ["load"])
        cast.control(tv.id, "seek", 90)
        self.assertEqual(prendi("web", state="idle"), [])
        self.assertEqual([c["cmd"] for c in prendi("player", state="loading", item=1)], ["seek"])


class SempreApp(unittest.TestCase):
    """La TV con l'app: una voce sola, si usa l'app (aperta da qui se chiusa), ci si aggancia."""

    def setUp(self):
        cast._devices.clear()
        cast._sessions.clear()
        cast._app_ips.clear()
        self.cc = FakeTv()
        self.cc.id, self.cc.kind, self.cc.ip, self.cc.name = "cast-9", "chromecast", "192.168.1.9", "Salotto"
        cast._devices[self.cc.id] = self.cc
        self.launched = []
        cast.setup(lambda: "192.168.1.5", media, lambda *a: False, lambda u, i: 0, self.launch)
        self.user = {"id": 1}

    def tearDown(self):
        for s in list(cast._sessions.values()):
            s.ended = True
            s.wake.set()
        cast._sessions.clear()

    def poll(self, **kw):
        body = {"id": "tv1", "name": "TV", "source": "player", "wait": 0}
        body.update(kw)
        asyncio.run(cast.app_poll(body, ip="192.168.1.9"))

    def launch(self, ip):
        self.launched.append(ip)
        self.poll(source="web", state="idle")
        return True

    def test_una_voce_sola(self):
        self.poll(source="web", state="idle")
        devs = cast.devices()
        self.assertEqual([(d["id"], d["name"], d["kind"]) for d in devs], [("app-tv1", "Salotto", "app")])

    def test_app_chiusa_si_apre(self):
        cast._app_ips.add("192.168.1.9")
        self.assertEqual(cast.devices()[0]["label"], "App BunkerPlex · si apre da sola")
        r = cast.start(self.user, "cast-9", 1, at=0)
        self.assertEqual(self.launched, ["192.168.1.9"])
        self.assertEqual(r["device"], "app-tv1")
        self.assertEqual(self.cc.loads, [])           # niente cast classico

    def test_senza_app_cast_classico(self):
        r = cast.start(self.user, "cast-9", 1, at=0)
        self.assertEqual(r["device"], "cast-9")
        self.assertEqual(self.launched, [])

    def test_aggancio(self):
        self.poll(state="paused", item=7, position=300, duration=1000, title="Dune")
        r = cast.attach(self.user, "cast-9")
        self.assertEqual((r["device"], r["item"], r["state"], r["position"]), ("app-tv1", 7, "paused", 300))
        self.assertEqual(cast.attach(self.user, "app-tv1")["device"], "app-tv1")     # gia' agganciato
        self.assertEqual(cast.control("app-tv1", "play")["device"], "app-tv1")

    def test_collegandosi_si_apre(self):
        cast._app_ips.add("192.168.1.9")
        self.assertIsNone(cast.attach(self.user, "cast-9", wake=True))
        self.assertEqual(self.launched, ["192.168.1.9"])
        self.assertEqual(cast.device_for("cast-9")["id"], "app-tv1")

    def test_in_secondo_piano(self):
        self.poll(source="web", state="idle")
        self.assertTrue(cast._devices["app-tv1"].online)
        self.poll(source="web", state="gone")
        self.assertFalse(cast._devices["app-tv1"].online)
        self.assertEqual(cast.devices()[0]["id"], "cast-9")

    def test_icona_solo_con_tv(self):
        cast._scan["at"], cast._scan["running"] = time.time(), False
        self.assertTrue(cast.available())             # il Chromecast del salotto
        cast._devices.clear()
        self.assertFalse(cast.available())

    def test_telefoni_collegati(self):
        self.poll(source="web", state="idle")
        cast.note_remote("cast-9", "tel-a")           # dal Chromecast: conta sulla TV con l'app
        cast.note_remote("app-tv1", "tel-b")
        cast.note_remote("app-tv1", "tel-b")
        self.assertEqual(cast.remotes("app-tv1"), 2)
        cast.note_remote("app-tv1", "tel-a", bye=True)
        self.assertEqual(cast.remotes("app-tv1"), 1)
        cast._remotes["app-tv1"]["tel-b"] -= cast.REMOTE_TTL + 1
        self.assertEqual(cast.remotes("app-tv1"), 0)

    def test_in_onda_ci_si_collega_da_soli(self):
        """Come col Chromecast: chi apre l'app in casa vede cosa guarda la TV e ci si collega."""
        self.assertEqual(cast.playing(), [])
        self.poll(state="playing", item=7, position=30, duration=1000, title="Dune")
        self.assertEqual([(p["device"], p["item"], p["title"]) for p in cast.playing()], [("app-tv1", 7, "Dune")])
        # Avviato da un altro di casa sul Chromecast: lo si vede e lo si comanda lo stesso
        cast._devices.pop("app-tv1")
        cast._app_ips.discard("192.168.1.9")
        cast._tried["192.168.1.9"] = time.time()     # niente app da aprire
        cast.start({"id": 2}, "cast-9", 1, at=0)
        self.assertEqual([p["device"] for p in cast.playing()], ["cast-9"])
        self.assertEqual(cast.session_on("cast-9").device.id, "cast-9")
        self.assertEqual(cast.control("cast-9", "volume", 5)["volume"], 35)

    def test_solo_la_tv_a_cui_si_e_collegati(self):
        """Due TV e lo stesso account: finito il video su una, il telefono non passa a comandare l'altra."""
        self.poll(source="web", state="idle")
        camera = FakeTv()
        camera.id = "dlna-2"
        cast._devices[camera.id] = camera
        cast.start(self.user, "dlna-2", 1, at=0)
        self.assertIsNone(cast.session_on("app-tv1"))
        with self.assertRaises(cast.CastError):
            cast.control("app-tv1", "pause")
        self.assertEqual(cast.session_on("dlna-2").item, 1)

    def test_il_chromecast_finche_va_poi_l_app(self):
        """Si trasmette al Chromecast e intanto sulla TV si apre l'app: finche' va resta quello che si comanda."""
        self.poll(source="web", state="idle")
        s = cast.Session(cast._devices["cast-9"], self.user, 1, {"title": "Dune", "item": 1, "seekable": True})
        cast._sessions["cast-9"] = s
        self.assertIs(cast.session_on("cast-9"), s)
        cast._sessions.pop("cast-9")
        self.poll(state="playing", item=7, position=30, duration=1000, title="Dune")
        cast.attach(self.user, "cast-9")
        self.assertEqual(cast.session_on("cast-9").device.id, "app-tv1")

    def test_rete_di_docker(self):
        self.assertFalse(cast.same_lan("172.19.0.1", "192.168.1.72"))
        self.assertFalse(cast.same_lan("192.168.1.72", "192.168.1.72"))
        self.assertTrue(cast.same_lan("192.168.1.41", "192.168.1.72"))


class UnaTvDlna(unittest.TestCase):
    """Il punto di ripresa le si chiede a video partito: intanto si puo' essere passati ad altro."""
    def setUp(self):
        self.stato, self.salti = "TRANSITIONING", []
        self.tv = cast.Dlna("192.168.1.90", "Cucina", "", "http://192.168.1.90/avt")
        self.tv._soap = self.risponde
        presto = mock.patch.object(cast, "time", SimpleNamespace(sleep=lambda s: time.sleep(s / 50), time=time.time))
        presto.start()
        self.addCleanup(presto.stop)
        self.prima = set(threading.enumerate())

    def risponde(self, action, args=(), *_, **__):
        if action == "Seek":
            self.salti.append(dict(args)["Target"])
        return ET.fromstring(f"<r><CurrentTransportState>{self.stato}</CurrentTransportState></r>")

    def parte(self):
        self.stato = "PLAYING"
        for t in set(threading.enumerate()) - self.prima:
            t.join(5)

    def manda(self, item, start):
        self.tv.load(f"http://qui/{item}", media({"id": 1}, item, "dlna"), start)

    def test_riprende_da_dov_era(self):
        self.manda(1, 300)
        self.parte()
        self.assertEqual(self.salti, ["0:05:00"])

    def test_un_altro_film(self):
        self.manda(1, 300)
        self.manda(2, 0)
        self.parte()
        self.assertEqual(self.salti, [])

    def test_interrotto(self):
        self.manda(1, 300)
        self.tv.stop()
        self.parte()
        self.assertEqual(self.salti, [])

    def test_il_telefono_salta_prima(self):
        self.manda(1, 300)
        self.tv.seek(100)
        self.parte()
        self.assertEqual(self.salti, ["0:01:40"])


class UnChromecast(unittest.TestCase):
    """Un video arrivato in fondo, uno chiuso dal telecomando della TV, e quello di qualcun altro."""
    def setUp(self):
        cast.setup(lambda: "192.168.1.5", media, lambda *a: False, lambda u, i: i + 1)
        cast._sessions.clear()
        cast._devices.clear()
        self.now = SimpleNamespace(content_id=None, player_state="UNKNOWN", idle_reason=None,
                                   adjusted_current_time=0.0, duration=100.0)
        self.lettore = mock.Mock(status=self.now)
        self.lettore.play_media.side_effect = lambda url, *a, **k: self.dice("BUFFERING", url=url)
        self.tv = cast.Chromecast("192.168.1.77", "Salotto", "", None)
        self.tv._cc = mock.Mock(media_controller=self.lettore)
        cast._devices[self.tv.id] = self.tv
        self.addCleanup(cast._sessions.clear)

    def dice(self, state, reason=None, at=0.0, url=None):
        self.now.player_state, self.now.idle_reason, self.now.adjusted_current_time = state, reason, at
        self.now.content_id = url or self.now.content_id
        for s in list(cast._sessions.values()):
            s.wake.set()

    def visione(self):
        cast.start({"id": 1}, self.tv.id, 1, at=0)
        s = cast._sessions[self.tv.id]
        self.addCleanup(setattr, s, "ended", True)
        self.dice("PLAYING", at=95.0)
        self.finche(lambda: s.position == 95.0)
        return s

    def finche(self, vero):
        fine = time.time() + 5
        while not vero() and time.time() < fine:
            time.sleep(0.01)
        self.assertTrue(vero())

    def test_arrivato_in_fondo_parte_il_successivo(self):
        s = self.visione()
        self.dice("IDLE", "FINISHED")
        self.finche(lambda: self.lettore.play_media.call_count == 2)
        self.assertTrue(s.ended)
        self.finche(lambda: self.tv.id in cast._sessions)
        self.assertEqual(cast._sessions[self.tv.id].item, 2)

    def test_chiuso_sui_titoli_di_coda(self):
        """Ne' un tasto del telecomando ne' il video di qualcun altro fanno partire il successivo."""
        for come in (("IDLE", "CANCELLED"), ("UNKNOWN",), ("PLAYING", None, 40.0, "http://altro/video.mp4")):
            with self.subTest(come=come):
                self.lettore.play_media.reset_mock()
                self.tv._cc = mock.Mock(media_controller=self.lettore)
                s = self.visione()
                self.dice(*come)
                self.finche(lambda: s.ended and self.tv._cc is None)
                self.assertEqual((s.position, self.lettore.play_media.call_count), (95.0, 1))

    def test_quello_di_prima_non_conta(self):
        """Appena mandato un video la TV dice ancora il punto di quello di prima."""
        self.tv.load("http://qui/2", media({"id": 1}, 2, "chromecast"), 0)
        self.dice("PLAYING", at=70.0, url="http://qui/1")
        self.assertEqual(self.tv.status(), ("closed", 0.0, 0.0))
        self.dice("IDLE", url="http://qui/2")
        self.assertEqual(self.tv.status()[0], "loading")

    def test_la_tv_lo_chiama_a_modo_suo(self):
        """Vale il nome che la TV da' al video nella risposta (se risponde)."""
        self.tv.load("http://qui/2", media({"id": 1}, 2, "chromecast"), 0)
        self.dice("PLAYING", at=5.0, url="video-2")
        self.assertEqual(self.tv.status()[0], "closed")
        risposta = self.lettore.play_media.call_args[1]["callback_function"]
        risposta(False, None)
        risposta(True, {"status": [{"mediaSessionId": 1, "media": {"contentId": "video-2"}}]})
        self.assertEqual(self.tv.status()[:2], ("playing", 5.0))


if __name__ == "__main__":
    unittest.main()
