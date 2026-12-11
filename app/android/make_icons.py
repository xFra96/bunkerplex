"""Disegna icona e banner dell'app (serve solo se vuoi cambiarli)."""
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

OUT = Path(__file__).parent / "app/src/main/res/drawable-nodpi"
OUT.mkdir(parents=True, exist_ok=True)
S = 4  # disegna piu' grande e poi riduce, per bordi morbidi


BG, TEXT = (11, 10, 14), (246, 242, 255)
TILES = ((6, 6, 7, (255, 107, 74)), (34, 6, 12, (184, 140, 255)), (6, 34, 7, (127, 209, 199)), (34, 34, 7, (255, 209, 102)))


def font(weight, size):
    """Bricolage Grotesque (BP_FONT = il file .ttf variabile), se no Segoe UI di Windows."""
    import os
    path = os.environ.get("BP_FONT")
    if path:
        f = ImageFont.truetype(path, size)
        f.set_variation_by_axes([96, weight, 100])
        return f
    try:
        return ImageFont.truetype("C:/Windows/Fonts/" + ("segoeuib.ttf" if weight > 500 else "segoeuil.ttf"), size)
    except OSError:
        return ImageFont.load_default()


def mark(draw, x, y, size):
    """Il logo «Tessere»: quattro tessere colorate, il play nell'ultima (come LOGO in app.js)."""
    u = size / 64
    for tx, ty, r, col in TILES:
        draw.rounded_rectangle([x + tx * u, y + ty * u, x + (tx + 24) * u, y + (ty + 24) * u], radius=r * u, fill=col)
    draw.polygon([(x + 41.5 * u, y + 39.5 * u), (x + 52 * u, y + 46 * u), (x + 41.5 * u, y + 52.5 * u)], fill=BG)


# Icona 432x432
img = Image.new("RGB", (432 * S, 432 * S), BG)
mark(ImageDraw.Draw(img), 76 * S, 76 * S, 280 * S)
img.resize((432, 432), Image.LANCZOS).save(OUT / "ic_launcher.png")

# Banner Android TV 640x360
img = Image.new("RGB", (640 * S, 360 * S), BG)
d = ImageDraw.Draw(img)
bold, light = font(800, 84 * S), font(350, 84 * S)
w1, w2 = d.textlength("Bunker", font=bold), d.textlength("Plex", font=light)
size, gap = 104 * S, 26 * S
x = (640 * S - (size + gap + w1 + w2)) / 2
mark(d, x, 128 * S, size)
d.text((x + size + gap, 180 * S), "Bunker", font=bold, fill=TEXT, anchor="lm")
d.text((x + size + gap + w1, 180 * S), "Plex", font=light, fill=TEXT, anchor="lm")
img.resize((640, 360), Image.LANCZOS).save(OUT / "banner.png")
print("ok")
