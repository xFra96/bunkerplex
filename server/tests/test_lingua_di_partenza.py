"""Con che lingua parte un titolo, nel player e su una TV: l'italiano, dovunque stia nel file, o
quella scelta negli altri episodi, su qualunque dispositivo dell'account.
Avvio (da server/): python -m unittest tests.test_lingua_di_partenza"""
import json
import os
import tempfile
import unittest

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from tests.tutto import app  # noqa: E402


def tracks(*langs):
    return app.audio_tracks({"tracks": json.dumps({"audio": [
        {"lang": lang, "codec": "ac3", "channels": ch, "layout": "", "title": title} for lang, ch, title in langs]})})


class LinguaDiPartenza(unittest.TestCase):
    def test_italiano_dovunque_stia(self):
        self.assertEqual(app.first_audio(tracks(("eng", 6, ""), ("ita", 6, ""), ("ita", 2, "Commento"))), 1)
        self.assertEqual(app.first_audio(tracks(("ita", 6, ""), ("eng", 6, ""))), 0)
        self.assertEqual(app.first_audio(tracks(("jpn", 2, ""), ("eng", 6, ""))), 0)
        self.assertEqual(app.first_audio([]), 0)

    def test_sulla_tv(self):
        due = tracks(("eng", 6, ""), ("ita", 6, ""))
        self.assertEqual([app.cast_audio(due, want) for want in (None, 0, 1, 7, -1)], [1, 0, 1, 1, 1])
        # L'episodio dopo, con le lingue in un altro ordine e altri canali: quella scelta prima
        dopo = tracks(("ita", 2, ""), ("eng", 2, "Commentary"), ("eng", 2, ""), ("eng", 6, ""))
        self.assertEqual(app.cast_audio(dopo, due[0]), 3)
        # ...se c'e'
        self.assertEqual(app.cast_audio(tracks(("jpn", 2, ""), ("ita", 2, "")), due[0]), 1)

    def test_scelte_su_piu_dispositivi(self):
        """Ognuno manda solo quello che si e' cambiato li': quello che ha scelto un altro resta."""
        en, it = {"audio": {"lang": "en"}, "t": 10}, {"audio": {"lang": "it"}, "sub": {"lang": "en"}, "t": 20}
        app.init_db()
        self.addCleanup(app.CURRENT.reset, app.CURRENT.set({"id": 71}))
        app.me_prefs_save({"device": {"posters": "big"}, "langs": {"show:a": en, "show:b": en}})
        tutto = app.me_prefs_save({"device": {"anim": "lite"}, "langs": {"show:b": it}, "player": {"subsize": "l"}})
        self.assertEqual(tutto, {"device": {"posters": "big", "anim": "lite"}, "langs": {"show:a": en, "show:b": it},
                                 "player": {"subsize": "l"}})
        # Tolto; e una richiesta strana non rompe niente
        app.me_prefs_save({"device": {"posters": None}, "player": "x", "altro": {"a": 1}})
        self.assertEqual(app.me_prefs(), {**tutto, "device": {"anim": "lite"}})
        with self.assertRaises(app.HTTPException):
            app.me_prefs_save({"player": {"x": "y" * 60000}})


if __name__ == "__main__":
    unittest.main()
