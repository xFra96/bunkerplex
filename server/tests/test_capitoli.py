"""I capitoli del file: letti insieme al resto, servono al player e per trovare sigla, riassunto e titoli di coda."""
import json
import os
import shutil
import subprocess
import tempfile
import unittest

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from tests.tutto import app  # noqa: E402

FFMPEG = shutil.which("ffmpeg") and shutil.which("ffprobe")


def film(folder, marks):
    """Un video corto con questi capitoli: (inizio, fine, nome), in secondi."""
    meta, path = os.path.join(folder, "capitoli.txt"), os.path.join(folder, "Film (2020).mkv")
    with open(meta, "w", encoding="utf-8") as f:
        f.write(";FFMETADATA1\n" + "".join(
            f"[CHAPTER]\nTIMEBASE=1/1000\nSTART={int(a * 1000)}\nEND={int(b * 1000)}\ntitle={name}\n" for a, b, name in marks))
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "color=c=black:s=64x36:d=9", "-i", meta,
                    "-map", "0", "-map_chapters", "1", "-c:v", "libx264", path], check=True)
    return path


class Capitoli(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def of(self, *names):
        """I capitoli per il player, da questi nomi (uno al minuto)."""
        marks = [[n * 60, n * 60 + 60, name] for n, name in enumerate(names)]
        return app.chapters({"tracks": json.dumps({"chapters": marks})})

    @unittest.skipUnless(FFMPEG, "serve ffmpeg")
    def test_dal_file_al_player(self):
        path = film(self.dir, [(0, 2.5, "Intro"), (2.5, 6, "Chapter 02"), (6, 9, "L'uomo «che sapeva»")])
        r = app.probe(path)
        self.assertEqual(json.loads(r["tracks"])["chapters"],
                         [[0, 2.5, "Intro"], [2.5, 6, "Chapter 02"], [6, 9, "L'uomo «che sapeva»"]])
        self.assertEqual(app.chapters(r), [[0, "Intro"], [2.5, ""], [6, "L'uomo «che sapeva»"]])

    def test_un_numero_non_e_un_nome(self):
        numbers = ["Chapter 01", "capitolo 2", "Capítulo 3", "00:12:33.367", "4", "", "Kapitel 5", "#6 -"]
        self.assertEqual({name for _, name in self.of(*numbers)}, {""})
        names = ["Prologo", "1984: l'inizio", "Capitolo 3 - La fuga", "7 anni dopo"]
        self.assertEqual([name for _, name in self.of(*names)], names)

    def test_senza_capitoli(self):
        self.assertEqual(self.of("Tutto il film"), [])                    # uno solo non divide niente
        self.assertEqual(app.chapters({"tracks": '{"audio":[],"subs":[]}'}), [])      # letto prima che si guardassero
        self.assertEqual(app.chapters({"tracks": None}), [])

    def test_capitoli_storti(self):
        self.assertEqual(app.chapter_list({}), [])
        self.assertEqual(app.chapter_list({"chapters": [{}, {"start_time": "N/A", "end_time": "3"},
                                                        {"start_time": "1.5", "end_time": "3"}]}), [[1.5, 3, ""]])

    def test_sigla_riassunto_e_titoli_di_coda(self):
        found = app.sigle.from_chapters([[0, 50, "Nelle puntate precedenti"], [50, 130, "Opening"], [130, 1200, "Chapter 3"],
                                         [1200, 1290, "Ending"]])
        self.assertEqual(found, {"recap": (0, 50), "intro": (50, 130), "credits": 1200})
        self.assertEqual(app.sigle.from_chapters([[0, 600, "Intro"], [600, 601, "Credits"]]),       # troppo lunga, troppo corti
                         {"recap": None, "intro": None, "credits": None})


if __name__ == "__main__":
    unittest.main()
