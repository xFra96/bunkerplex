"""Telecomando di «Guarda su»: lingue, sottotitoli, volume, episodio dopo.
Avvio: python -m unittest test_cast"""
import asyncio
import os
import tempfile
import unittest

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
import cast  # noqa: E402


class FakeTv:
    kind = "dlna"

    def __init__(self):
        self.id, self.name, self.model = "dlna-1", "TV", ""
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


def media(user, item, kind, audio=0, hint=None):
    plan = {"mode": "direct"} if not audio else {"mode": "transcode", "vcopy": 1, "aout": "ac3", "audio": audio}
    return {"title": f"T{item}", "duration": 100, "mime": "video/mp4", "ext": ".mkv", "seekable": not audio,
            "plan": plan, "resume": 0, "audios": ["Italiano", "English"],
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
        r = cast.control(1, self.tv.id, "sub", 0)
        self.assertEqual(r["sub"], 0)
        self.assertTrue(self.tv.loads[-1][1]["sub_url"].endswith("/sub/0/0/sub.srt"))
        # Seconda lingua: si converte l'audio, dal punto in cui era
        cast._sessions[self.tv.id].position = 42
        r = cast.control(1, self.tv.id, "audio", 1)
        self.assertEqual(r["audio"], 1)
        url = self.tv.loads[-1][0]
        self.assertIn("/42/video", url)
        self.assertTrue(self.tv.loads[-1][1]["sub_url"].endswith("/sub/0/42/sub.srt"))
        self.assertEqual(cast.ticket(cast._sessions[self.tv.id].ticket)["plan"]["audio"], 1)

    def test_volume(self):
        cast.start(self.user, self.tv.id, 1, at=0)
        self.assertEqual(cast.control(1, self.tv.id, "volume", 10)["volume"], 40)

    def test_episodio_dopo_tiene_le_scelte(self):
        cast.start(self.user, self.tv.id, 1, at=0)
        cast.control(1, self.tv.id, "sub", 0)          # Italiano
        r = cast.control(1, self.tv.id, "next")
        self.assertEqual(r["item"], 2)
        self.assertEqual(r["sub"], 1)                   # Italiano, che qui e' il secondo

    def test_tv_con_app(self):
        tv = cast.AppTv("abc", "Salotto")
        tv.seen = __import__("time").time()
        cast._devices[tv.id] = tv
        asyncio.run(cast.app_poll({"id": "abc", "name": "Salotto", "source": "player", "state": "playing",
                                   "item": 1, "audios": ["ITA", "ENG"], "audio": 1, "subs": ["ITA"], "sub": -1,
                                   "volume": 7, "wait": 0}))
        cast.start(self.user, tv.id, 1, at=0)
        r = cast.control(1, tv.id, "sub", 0)
        self.assertEqual(r["audios"], ["ITA", "ENG"])
        self.assertEqual(r["volume"], 7)
        cast.control(1, tv.id, "volume", -5)
        self.assertEqual([c["cmd"] for c in tv.queue], ["load", "sub", "volume"])


if __name__ == "__main__":
    unittest.main()
