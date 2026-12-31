"""Riassunto «Nelle puntate precedenti». Avvio (da server/): python -m unittest tests.test_riassunto"""
import os
import random
import subprocess
import tempfile
import unittest
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from tests.tutto import app  # noqa: E402
import sigle

P = sigle.POINT


def noise(rng, sec):
    return [rng.getrandbits(32) for _ in range(int(sec / P))]


def blur(rng, pts):
    """Come se la stessa musica fosse decodificata un'altra volta: qualche bit diverso."""
    return [v ^ (1 << rng.randrange(32)) if rng.random() < 0.3 else v for v in pts]


def at(pts, start, length):
    return pts[int(start / P):int((start + length) / P)]


class Riassunto(unittest.TestCase):
    def setUp(self):
        rng = self.rng = random.Random(4)
        self.intro = noise(rng, 50)
        self.prev = noise(rng, 30) + self.intro + noise(rng, 820)      # episodio precedente
        self.prev_skip = [(30, 80)]

    def head_with_recap(self):
        rng, parts = self.rng, [noise(self.rng, 3)]                      # «Nelle puntate precedenti...»
        for start, length in [(200, 6), (400, 8), (650, 5), (820, 7), (300, 4)]:
            parts += [blur(rng, at(self.prev, start, length)), noise(rng, 1)]
        recap = sum(len(p) for p in parts) * P
        head = [v for p in parts for v in p] + noise(rng, 60)
        intro_s = len(head) * P
        head += blur(rng, self.intro) + noise(rng, 400)
        return head, recap, (intro_s, intro_s + 50)

    def test_trovato(self):
        head, recap, intro = self.head_with_recap()
        got = sigle.find_recap(head, [(self.prev, self.prev_skip)], [intro], intro[1])
        self.assertIsNotNone(got)
        self.assertEqual(got[0], 0.0)
        self.assertAlmostEqual(got[1], recap, delta=3)

    def test_trovato_senza_sigla_nota(self):
        head, recap, _ = self.head_with_recap()
        got = sigle.find_recap(head, [(self.prev, [])])
        self.assertIsNotNone(got)
        self.assertLess(got[1], recap + 3)

    def test_solo_sigla_non_e_riassunto(self):
        rng = self.rng
        head = noise(rng, 40) + blur(rng, self.intro) + noise(rng, 500)
        self.assertIsNone(sigle.find_recap(head, [(self.prev, [])]))
        self.assertIsNone(sigle.find_recap(head, [(self.prev, self.prev_skip)], [(40, 90)], 90))

    def test_dopo_la_sigla(self):
        rng = self.rng
        head = blur(rng, self.intro)
        for start, length in [(120, 6), (500, 7), (700, 6)]:
            head += blur(rng, at(self.prev, start, length)) + noise(rng, 1)
        end = len(head) * P
        head += noise(rng, 500)
        got = sigle.find_recap(head, [(self.prev, self.prev_skip)], [(0, 50)], 50)
        self.assertIsNotNone(got)
        self.assertEqual(got[0], 50)
        self.assertAlmostEqual(got[1], end, delta=3)

    def test_spezzoni_radi(self):
        """Riassunto montato con musica sopra: si riconoscono solo pochi pezzi, lontani."""
        rng = self.rng
        head = noise(rng, 15)
        for start, gap in [(200, 18), (420, 3), (650, 45)]:
            head += blur(rng, at(self.prev, start, 3.5)) + noise(rng, gap)
        end = len(head) * P - 45
        head += noise(rng, 500)
        got = sigle.find_recap(head, [(self.prev, self.prev_skip)])
        self.assertIsNotNone(got)
        self.assertEqual(got[0], 0.0)
        self.assertAlmostEqual(got[1], end, delta=3)

    def test_rumore_dallo_stesso_punto_non_e_riassunto(self):
        """Lo stesso suono ripreso piu' volte da un solo punto (non un montaggio)."""
        rng = self.rng
        head = noise(rng, 4)
        for d in (0, 1.5, 3, 4.5):
            head += blur(rng, at(self.prev, 500 + d, 3)) + noise(rng, 0.5)
        head += noise(rng, 500)
        self.assertIsNone(sigle.find_recap(head, [(self.prev, [])]))

    def test_riassunto_prima_della_sigla(self):
        """Riassunto all'inizio e sigla dopo: la fine non viene prima dell'inizio."""
        head, recap, _ = self.head_with_recap()
        got = sigle.find_recap(head, [(self.prev, self.prev_skip)], [(400, 414)], 414)
        self.assertIsNotNone(got)
        self.assertLess(got[0], got[1])
        self.assertEqual(got[0], 0.0)

    def test_sottotitoli(self):
        prev = {sigle.sub_norm(t) for t in (
            "Nelle puntate precedenti di Lost", "Dobbiamo tornare sull'isola, Kate!",
            "Non ti lascero' mai, te lo prometto.", "Chi sono le persone sulla nave?",
            "Il pilota e' morto nell'incidente.", "Si.")}
        cues = [(1.9, 4.0, "Nelle puntate precedenti di Lost"), (7.0, 9.8, "Qualcosa di nuovo detto qui"),
                (9.8, 11.0, "Dobbiamo tornare sull'isola, Kate!"), (15.4, 19.0, "Non ti lascero' mai, te lo prometto."),
                (24.9, 27.1, "Chi sono le persone sulla nave?"), (43.1, 44.7, "Il pilota e' morto nell'incidente."),
                (62.1, 63.5, "Si."), (70.0, 72.0, "Una battuta del nuovo episodio")]
        cues = [(s, e, sigle.sub_norm(t)) for s, e, t in cues]
        self.assertEqual(sigle.find_recap_subs(cues, prev), (0.0, 45.7))
        # Senza battute ripetute: niente
        self.assertIsNone(sigle.find_recap_subs(cues[6:], prev))
        # Senza la formula servono 3 battute
        got = sigle.find_recap_subs(cues[1:], prev)
        self.assertIsNotNone(got)
        self.assertAlmostEqual(got[1], 45.7)
        self.assertIsNone(sigle.find_recap_subs(cues[1:4] + cues[6:], prev))

    def test_sottotitoli_canzone_della_sigla(self):
        """Il testo della sigla e' in tutti gli episodi: non e' un riassunto (South Park)."""
        song = ["Sto andando giu' a South Park", "Passero' un po' di tempo qui",
                "Facce amiche dappertutto", "Gente che non conosco ancora"]
        prev = [{sigle.sub_norm(t) for t in song + [f"battuta {k} numero uno dell episodio"]} for k in range(3)]
        cues = [(2.0 + 4 * k, 5.0 + 4 * k, sigle.sub_norm(t)) for k, t in enumerate(song)]
        cues += [(40.0 + k, 41.0 + k, f"battuta nuova {k} del giorno") for k in range(10)]
        self.assertIsNone(sigle.find_recap_subs(cues, prev))
        # Con un solo episodio prima si salta lo stesso, se e' dentro la sigla
        self.assertIsNone(sigle.find_recap_subs(cues, prev[:1], skip=[(0, 20)]))

    def test_formula_poi_battute_vecchie(self):
        """Dopo la formula, battute da episodi piu' vecchi (non confrontati) per 35 s."""
        prev = [{f"battuta ripetuta numero {k} dal passato" for k in range(5)}]
        cues = [(1.5, 3.0, "precedentemente in dexter")]
        cues += [(3.0 + 2.5 * k, 5.0 + 2.5 * k, f"frase da un episodio vecchio {k}") for k in range(14)]
        cues += [(38.5 + 6 * k, 40.0 + 6 * k, f"battuta ripetuta numero {k} dal passato") for k in range(5)]
        cues += [(90.0 + k, 91.0 + k, f"scena nuova numero {k} di oggi") for k in range(5)]
        got = sigle.find_recap_subs(cues, prev)
        self.assertIsNotNone(got)
        self.assertEqual(got[0], 0.0)
        self.assertAlmostEqual(got[1], 65.0)

    def test_formula_buco_di_35_secondi(self):
        """Dexter 2x9: dopo la formula, 35 s senza battute uguali in mezzo al riassunto."""
        times = [15, 17, 29, 32, 41, 44, 81, 101, 109, 112]
        prev = [{f"battuta ripetuta numero {k} dal passato" for k in range(len(times))}]
        cues = [(2.7, 4.0, "nelle puntate precedenti di dexter")]
        cues += [(t + 0.0, t + 0.3, f"battuta ripetuta numero {k} dal passato") for k, t in enumerate(times)]
        cues += [(60.0, 61.0, "frase da un episodio piu vecchio")]
        cues += [(130.0 + k, 131.0 + k, f"scena nuova numero {k} di oggi") for k in range(5)]
        cues.sort()
        got = sigle.find_recap_subs(cues, prev)
        self.assertEqual(got[0], 0.0)
        self.assertAlmostEqual(got[1], 113.3)

    def test_prologo(self):
        for name in ("Prologo", "Prologue", "prologo"):
            self.assertTrue(sigle.RECAP_NAMES.match(name), name)

    def test_formula(self):
        for t in ("Nelle puntate precedenti di Lost", "Precedentemente in Dexter", "Previously on Lost",
                  "Nell'episodio precedente", "Negli episodi precedenti"):
            self.assertTrue(sigle.RECAP_SAY.match(sigle.sub_norm(t)), t)
        self.assertFalse(sigle.RECAP_SAY.match(sigle.sub_norm("Ci vediamo nelle prossime puntate")))

    def test_nomi_dei_capitoli(self):
        for name in ("Recap", "Previously on", "Riassunto", "Nelle puntate precedenti", "previously"):
            self.assertTrue(sigle.RECAP_NAMES.match(name), name)
        for name in ("Chapter 1", "Opening", "Credits"):
            self.assertFalse(sigle.RECAP_NAMES.match(name), name)


class Bottoni(unittest.TestCase):
    def bottoni(self, sigla, riassunto):
        r = {"id": 1, "intro_s": sigla[0], "intro_e": sigla[1], "recap_s": riassunto[0], "recap_e": riassunto[1], "credits_s": None}
        with mock.patch.object(app, "marks_missing", return_value=False), mock.patch.object(app, "recap_missing", return_value=False):
            m = app.marks_info(r)
        return (m["intro_start"], m["intro_end"]), (m["recap_start"], m["recap_end"])

    def test_vicini_un_salto_solo(self):
        niente, no = (None, None), (0, 0)
        self.assertEqual(self.bottoni((90, 150), (0.0, 60)), ((90, 150), (0, 60)))      # lontani: due bottoni
        self.assertEqual(self.bottoni((62, 150), (0.0, 60)), (no, (0, 150)))             # riassunto e poi sigla
        self.assertEqual(self.bottoni((0.0, 80), (82, 140)), ((0, 140), no))             # sigla e poi riassunto
        self.assertEqual(self.bottoni((0.0, 80), niente), ((0, 80), no))
        self.assertEqual(self.bottoni(niente, (5, 5)), (no, no))


class BattuteSalvate(unittest.TestCase):
    def test_file_rovinato_si_rifa(self):
        # La corrente e' andata via mentre lo scriveva: l'inizio e' buono, il resto e' quello che c'era sul disco
        battute = [(k * 1.5, k * 1.5 + 1, f"una battuta numero {k}") for k in range(900)]
        with tempfile.TemporaryDirectory() as d, mock.patch.object(sigle, "read_subs", return_value=battute) as rilette:
            f = os.path.join(d, "a.json.gz")
            for giro in range(1, 6):
                self.assertEqual(sigle.subs_cached(d, "a", "/x.mkv", 2), battute)
                self.assertEqual(sigle.subs_cached(d, "a", "/x.mkv", 2), battute)
                self.assertEqual(rilette.call_count, giro)
                with open(f, "r+b") as rovinato:
                    rovinato.seek(giro * 500)
                    rovinato.write(random.Random(giro).randbytes(os.path.getsize(f) - giro * 500))
        with tempfile.TemporaryDirectory() as d, mock.patch.object(sigle, "fingerprint", return_value=[1, 2]):
            open(os.path.join(d, "a.fp.gz"), "w").close()       # ...o non ne aveva ancora scritto niente
            self.assertEqual(sigle.cached(d, "a", "/x.mkv", 0, 10), [1, 2])

    def test_file_enorme(self):
        """Un'ora non basta a leggerli: e' come se non ci fossero, se no si ricomincerebbe ogni notte. Chi si e'
        fermato per lasciare il posto a chi guarda invece riprende."""
        def communicate(timeout=None):
            if timeout:
                raise subprocess.TimeoutExpired("ffmpeg", timeout)
            return b"", b""
        with mock.patch.object(sigle, "_stream", return_value={}), mock.patch.object(sigle.subprocess, "Popen") as popen:
            popen.return_value.communicate = communicate
            self.assertEqual(sigle.read_subs("/x.mkv", 2), [])
            self.assertIsNone(sigle.read_subs("/x.mkv", 2, stop=lambda: True))


if __name__ == "__main__":
    unittest.main()
