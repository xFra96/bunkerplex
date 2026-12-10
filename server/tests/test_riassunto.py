"""Riassunto «Nelle puntate precedenti». Avvio (da server/): python -m unittest tests.test_riassunto"""
import random
import unittest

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

    def test_nomi_dei_capitoli(self):
        for name in ("Recap", "Previously on", "Riassunto", "Nelle puntate precedenti", "previously"):
            self.assertTrue(sigle.RECAP_NAMES.match(name), name)
        for name in ("Chapter 1", "Opening", "Credits"):
            self.assertFalse(sigle.RECAP_NAMES.match(name), name)


if __name__ == "__main__":
    unittest.main()
