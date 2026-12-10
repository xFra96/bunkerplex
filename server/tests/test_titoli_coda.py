"""Titoli di coda dei film riconosciuti dall'immagine.
Avvio (da server/): python -m unittest tests.test_titoli_coda"""
import unittest

import sigle

W, H = sigle.CRED_W, sigle.CRED_H


def frame(kind):
    if kind == "n":                                  # scena: grigi qualunque
        return bytes((x * 7 + y * 3) % 256 for y in range(H) for x in range(W))
    px = bytearray([16] * (W * H))
    if kind == "c":                                  # due righe di scritte al centro
        for y in (24, 30):
            for x in range(30, 66):
                px[y * W + x] = 220
    return bytes(px)


def kinds_of(s):
    return list(range(0, len(s) * 10, 10)), list(s)


class TitoliDiCoda(unittest.TestCase):
    def test_tipi(self):
        self.assertEqual(sigle.frame_kind(frame("n")), "n")
        self.assertEqual(sigle.frame_kind(frame("b")), "b")
        self.assertEqual(sigle.frame_kind(frame("c")), "c")

    def test_bande_nere_non_contano(self):
        px = bytearray(frame("n"))
        for y in list(range(0, 7)) + list(range(H - 7, H)):
            for x in range(W):
                px[y * W + x] = 16
        self.assertEqual(sigle.frame_kind(bytes(px)), "n")

    def test_titoli_fino_alla_fine(self):
        t, k = kinds_of("nnnnnnnnbcccccccccccccc")
        self.assertEqual(sigle.credits_from_kinds(t, k), 9)

    def test_scena_dopo_i_titoli(self):
        t, k = kinds_of("nnnnnnnccccccccccccccccnnnnn")
        self.assertEqual(sigle.credits_from_kinds(t, k), 7)

    def test_scena_scura_breve_non_e_titoli(self):
        # Un attimo di scena buia con qualche luce, poi ancora film, poi i titoli veri
        t, k = kinds_of("nnccnnnnnnnnnnnnnnnnncccccccccc")
        self.assertEqual(sigle.credits_from_kinds(t, k), 21)

    def test_scena_notturna_lunga_ma_poi_film(self):
        t, k = kinds_of("cccccccnnnnnnnnnnnnnnnnnnnnnnnnnnn")
        self.assertIsNone(sigle.credits_from_kinds(t, k))

    def test_niente_titoli(self):
        t, k = kinds_of("nnnnnnnnnnnnnnnnnnnnnnnnbbb")
        self.assertIsNone(sigle.credits_from_kinds(t, k))


if __name__ == "__main__":
    unittest.main()
