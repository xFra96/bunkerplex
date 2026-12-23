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
        en, it = {"audio": {"lang": "en"}}, {"audio": {"lang": "it"}, "sub": {"lang": "en"}}
        salvate = {"show:a": dict(en, t=10), "show:b": dict(it, t=20)}
        # Un dispositivo che non sa di 'b', e ha cambiato idea su 'a'
        self.assertEqual(app.merge_langs(salvate, {"show:a": dict(it, t=30), "show:c": dict(en, t=5)}),
                         {"show:a": dict(it, t=30), "show:b": dict(it, t=20), "show:c": dict(en, t=5)})
        # Uno rimasto indietro non riporta quelle vecchie, e una risposta strana non rompe niente
        self.assertEqual(app.merge_langs(salvate, {"show:a": dict(it, t=9), "show:b": None, "x": 3})["show:a"], dict(en, t=10))
        tante = app.merge_langs(salvate, {f"show:{n}": dict(en, t=100 + n) for n in range(200)})
        self.assertEqual((len(tante), "show:199" in tante, "show:49" in tante, "show:a" in tante), (150, True, False, False))


if __name__ == "__main__":
    unittest.main()
