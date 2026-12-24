"""Cosa dice il nome di un file: film o episodio, titolo, anno, stagione. E i file che gli stanno accanto."""
import difflib
import os
import re
import shutil
import time
import unicodedata
from pathlib import Path

from base import IMG, VIDEO_EXT
from video import probe


# ---- Film o episodio, titolo, anno -------------------------------------------------
JUNK = re.compile(
    r"\b(2160p|1080p|1080i|720p|576p|480p|4k|uhd|hdr10|hdr|bluray|blu-ray|brrip|"
    r"bdrip|bdremux|remux|webrip|web-dl|webdl|hdtv|dvdrip|dvd|x264|x265|h264|h265|"
    r"hevc|avc|xvid|divx|aac|ac3|eac3|dts|ddp?5 ?1|10bit|ita|eng|multi|subs?|"
    r"extended|remastered|proper|repack|unrated)\b.*", re.I)
YEAR = re.compile(r"(?<!\d)((?:19|20)\d{2})(?!\d)")
EP_PATTERNS = [re.compile(r"[Ss](\d{1,2})[\s._-]*[Ee](\d{1,3})"),
               re.compile(r"(?<!\d)(\d{1,2})x(\d{2,3})(?!\d)"),
               # 'House of Cards - S01 - 01 - Capitolo 1': stagione ed episodio separati da un trattino
               re.compile(r"(?<![A-Za-z0-9])[Ss](\d{1,2})[\s._]*-[\s._]*(\d{1,3})(?!\d)")]
SEASON_DIR = re.compile(r"^(?:(?:season|stagione|staffel|serie|s)\s*(\d{1,2})|"
                        r"(\d{1,2})\s*(?:\^|a|°|ª|st|nd|rd|th)?\s*(?:season|stagione|staffel|serie)|"
                        r"specials?|speciali)$", re.I)
# Id IMDb nel nome di un file o di una cartella ('Film {imdb-tt0111161}', '[tt0111161]')
# o dentro un file .nfo (Kodi, Plex, Jellyfin): e' la chiave piu' sicura per abbinare la scheda
IMDB_ID = re.compile(r"(?<![a-z0-9])(tt\d{7,9})(?!\d)", re.I)
SEASON_TAIL = re.compile(r"\s+(?:s\d{1,2}|(?:season|stagione|staffel|serie)\s*\d{1,2}|complet[ae])\b.*$", re.I)
# Una puntata divisa in piu' file: 'S03E10 part 1', 'S07E22 - Parte 2', 'S01E01.pt2'
EP_PIECE = re.compile(r"(?<![a-z0-9])(?:part|parte|pt|cd)[\s._-]*([1-9])(?!\d)", re.I)
EP_WORD = re.compile(r"(?:^|[\s._\-\[(])(?:ep|episodio|episode|puntata)[\s._-]*(\d{1,3})(?!\d)", re.I)


def clean(s):
    s = re.sub(r"\[[^\]]*\]|\{[^}]*\}", " ", s)
    s = IMDB_ID.sub(" ", s)
    s = re.sub(r"[._]+", " ", s)
    return re.sub(r"\s+", " ", s).strip(" -")


JUNK_STRONG = re.compile(
    r"\b(2160p|1080p|1080i|720p|576p|480p|4k|uhd|hdr10|hdr|bluray|blu-ray|brrip|bdrip|"
    r"bdremux|remux|webrip|web-dl|webdl|hdtv|dvdrip|x264|x265|h264|h265|hevc|xvid|divx|"
    r"aac|ac3|eac3|dts|10bit)\b.*", re.I)

LEADING_YEAR = re.compile(r"^\s*[\[(]((?:19|20)\d{2})[\])]\s*[-.]?\s*")


def parse_title(name):
    """'Il.Padrino.1972.1080p.BluRay' -> ('Il Padrino', 1972)
    'Blade Runner 2049 (2017)'     -> ('Blade Runner 2049', 2017)
    '[1999] Eyes Wide Shut [1080p] (by.tizio)' -> ('Eyes Wide Shut', 1999)"""
    lead = LEADING_YEAR.match(name)
    name = re.sub(r"\(\s*by[\s.][^)]*\)?", " ", name[lead.end():] if lead else name, flags=re.I)
    s = clean(name)
    if lead and not YEAR.search(s):
        title = re.sub(r"[\s(\[\-]+$", "", JUNK.sub("", s)).strip()
        return (title or s), int(lead.group(1))
    tags = JUNK_STRONG.search(s)
    limit = time.localtime().tm_year + 1
    years = [m for m in YEAR.finditer(s) if m.start() > 0 and int(m.group(1)) <= limit]
    before_tags = [m for m in years if not tags or m.start() < tags.start()]
    years = before_tags or years
    # L'anno tra parentesi vince; altrimenti l'ultimo (il titolo puo' contenere un numero simile)
    in_brackets = [m for m in years if s[m.start() - 1] in "(["]
    m = in_brackets[-1] if in_brackets else (years[-1] if years else None)
    if m:
        title, year = JUNK_STRONG.sub("", s[:m.start()]), int(m.group(1))
    else:
        title, year = JUNK.sub("", s), None
    title = re.sub(r"[\s(\[\-]+$", "", title).strip()
    # 'High Noon (Zinnemann, Fred 1952' -> 'High Noon': la parentesi rimasta aperta conteneva l'anno
    title = re.sub(r"\s*\([^)]*$", "", title).strip(" -") or title
    return (title or s), year


def norm_title(s):
    s = unicodedata.normalize("NFKD", s or "").encode("ascii", "ignore").decode().lower()
    return re.sub(r"[^a-z0-9]+", " ", s.replace("&", " and ")).strip()


def show_key(title):
    """Chiave che riunisce gli episodi della stessa serie anche se stanno in
    cartelle diverse: 'Breaking.Bad' e 'Breaking Bad' sono la stessa cosa."""
    plain = unicodedata.normalize("NFD", title.lower())
    return "show:" + re.sub(r"[^a-z0-9]+", "", plain)


def numbered_siblings(folder, cache):
    """Quanti video della cartella hanno 'Episodio N' / 'Ep N' nel nome."""
    key = str(folder)
    if key not in cache:
        try:
            cache[key] = sum(1 for f in os.scandir(folder)
                             if os.path.splitext(f.name)[1].lower() in VIDEO_EXT
                             and EP_WORD.search(os.path.splitext(f.name)[0]))
        except OSError:
            cache[key] = 0
    return cache[key]


SEQUENCE = re.compile(r"^(.*?)(?<!\d)(\d{1,4})(?!\d)")
SEQ_WORD = re.compile(r"(?:\b(?:ep|episodio|episode|puntata|parte|part|vol|n|nr)\.?)$", re.I)

SERIES_DIR = re.compile(r"\b(?:serie|series|tv|telefilm|shows?|anime|miniserie|miniseries|sceneggiati?)\b", re.I)


def numbered_series(folder, cache, max_minutes=55):
    """Riconosce le serie numerate senza S01E01: almeno tre file della stessa
    cartella con lo stesso nome seguito da un numero ('Dragon Ball 001 ...',
    'Dragon Ball 002 ...'). Per non scambiare una saga di film ('Rocky 1, 2, 3')
    per una serie, guarda anche la durata: gli episodi durano meno di 55 minuti
    ('max_minutes': di piu' se la cartella e' dichiaratamente di serie, perche'
    le miniserie come Band of Brothers hanno puntate di oltre un'ora).
    Restituisce {nome file: (serie, numero, resto del nome)}."""
    key = f"seq{max_minutes}:{folder}"
    if key in cache:
        return cache[key]
    groups = {}
    try:
        names = sorted(f.name for f in os.scandir(folder)
                       if os.path.splitext(f.name)[1].lower() in VIDEO_EXT)
    except OSError:
        names = []
    for name in names:
        text = clean(os.path.splitext(name)[0])
        m = SEQUENCE.match(text)
        if not m or EXTRA_FILE.search(text):
            continue
        number = int(m.group(2))
        if len(m.group(2)) == 4 and 1900 <= number <= 2100:    # e' un anno, non un numero di episodio
            continue
        prefix = SEQ_WORD.sub("", m.group(1).strip(" -#")).strip(" -#")
        groups.setdefault(show_key(prefix), []).append((name, prefix, number, text[m.end():]))
    result = {}
    for group in groups.values():
        if len(group) < 3 or len({g[2] for g in group}) < 3:
            continue
        read = [probe(os.path.join(str(folder), g[0])) for g in group[:2]]
        lengths = [info["duration"] for info in read if info and info["duration"]]      # un file rovinato non dice niente
        if lengths and max(lengths) < max_minutes * 60:
            for name, prefix, number, rest in group:
                result[name] = (prefix, number, rest)
    cache[key] = result
    return result


def classify(path, root, cache):
    """Capisce da solo se un file e' un film o un episodio.
    Film -> None.  Episodio -> (serie, anno, stagione, episodio, titolo episodio).

    E' un episodio se il nome contiene S01E02 o 1x02, se sta dentro una cartella
    'Stagione N' / 'Season N', oppure se si chiama 'Episodio N' insieme ad
    almeno altri due file della stessa cartella (e non ha un anno nel nome:
    'Star Wars Episodio 1 (1999)' resta un film)."""
    name = path.stem
    folders = path.relative_to(root).parts[:-1]
    season_dir = None
    for part in folders:
        m = SEASON_DIR.match(clean(part))
        if m:
            n = m.group(1) or m.group(2)
            season_dir = int(n) if n else 0

    title = year = ep_title = None
    for rx in EP_PATTERNS:
        m = rx.search(name)
        if m:
            season, episode = int(m.group(1)), int(m.group(2))
            ep_title = JUNK.sub("", clean(name[m.end():])).strip(" -") or None
            if clean(name[:m.start()]):
                title, year = parse_title(name[:m.start()])
            break
    else:
        m = EP_WORD.search(name)
        if m and (season_dir is not None or
                  (not YEAR.search(name) and numbered_siblings(path.parent, cache) >= 3)):
            season, episode = (season_dir if season_dir is not None else 1), int(m.group(1))
            if clean(name[:m.start()]):
                title, year = parse_title(name[:m.start()])
        elif season_dir is not None:
            season = season_dir
            m = re.search(r"(?<!\d)(\d{1,3})(?!\d)", name)
            episode = int(m.group(1)) if m else 0
        else:
            # In una cartella di serie ('Serie TV/...') le puntate possono durare di piu'
            in_series = any(SERIES_DIR.search(clean(p)) for p in (root.name,) + folders)
            numbered = numbered_series(path.parent, cache, 100 if in_series else 55).get(path.name)
            if not numbered:
                return None
            season, episode = 1, numbered[1]
            ep_title = JUNK.sub("", numbered[2]).strip(" -") or None
            if numbered[0]:
                title, year = parse_title(numbered[0])

    if not title:
        # Il nome della serie viene dalla cartella piu' vicina che non sia "Stagione N"
        for part in reversed(folders):
            if SEASON_DIR.match(clean(part)):
                continue
            title, year = parse_title(part)
            title = SEASON_TAIL.sub("", title).strip(" -") or title
            break
        else:
            title, year = parse_title(root.name)
    else:
        # Il nome del file non ha l'anno, ma la cartella della stessa serie si':
        # 'Dragon Ball (1986) 1080p/Dragon Ball 1x001.mkv' -> anno 1986.
        # Distingue serie omonime (Dragon Ball del 1986 da Dragon Ball Z del 1989).
        # Se il nome nel file ha un errore di battitura rispetto alla cartella
        # ('True Detective/True.Detectives.S02E01'), vale quello della cartella:
        # altrimenti la stagione finisce in una serie a parte, abbinata a un'altra.
        for t, y in folder_titles(folders):
            if show_key(t) == show_key(title):
                year = year or y
                break
            if typo_of(title, t):
                title, year = t, year or y
                break
    return (title.strip(" -") or title), year, season, episode, ep_title


def typo_of(a, b):
    """'True Detectives' e 'True Detective': stesso numero di parole e una sola
    parola appena diversa (non un numero). 'Dragon Ball Z' e 'Dragon Ball' no."""
    wa, wb = norm_title(a).split(), norm_title(b).split()
    if len(wa) != len(wb) or wa == wb:
        return False
    diff = [(x, y) for x, y in zip(wa, wb) if x != y]
    if len(diff) != 1:
        return False
    x, y = diff[0]
    return (min(len(x), len(y)) >= 4 and not re.search(r"\d", x + y)
            and difflib.SequenceMatcher(None, x, y).ratio() >= 0.8)


def folder_titles(folders):
    """(titolo, anno) delle cartelle che contengono un video, dalla piu' vicina,
    saltando quelle tipo 'Stagione 2'."""
    out = []
    for part in reversed(folders):
        if SEASON_DIR.match(clean(part)):
            continue
        t, y = parse_title(part)
        t = SEASON_TAIL.sub("", t).strip(" -") or t
        if t and (t, y) not in out:
            out.append((t, y))
    return out


# ---- I file di una cartella --------------------------------------------------------
# Contenuti speciali, trailer e spezzoni di prova: non vanno in catalogo
EXTRA_DIRS = {"extra", "extras", "featurette", "featurettes", "bonus", "bonus features",
              "trailer", "trailers", "behind the scenes", "deleted scenes", "interviews",
              "sample", "samples", "contenuti speciali", "contenuti extra", "dietro le quinte"}
EXTRA_FILE = re.compile(
    r"^(?:extras?|trailer|sample|featurette|bonus)\s*[-_.:]\s*\S"
    r"|[-_. ](?:trailer|sample|featurette)$|\bsample\b", re.I)
# Nascosti: «._Film.mkv» e «.Trashes» dei Mac. «...continuavano a chiamarlo Trinità» e «.45» invece sono titoli
HIDDEN = re.compile(r"\.[^.\d]")


def walk_videos(root, exclude=(), unread=None):
    """Tutti i video sotto 'root'. 'exclude': sottocartelle che appartengono a
    un'altra cartella della libreria (es. le Serie dentro la cartella Video).
    In 'unread' finiscono le cartelle che il disco non ha fatto leggere: non sono vuote, non si sa."""
    lost = set() if unread is None else unread
    for base, dirs, files in os.walk(root, followlinks=True, onerror=lambda ex: lost.add(ex.filename)):
        dirs[:] = sorted(d for d in dirs if not d.startswith(("@", "$")) and not HIDDEN.match(d)
                         and d.lower() not in EXTRA_DIRS
                         and os.path.join(base, d) not in exclude)
        for f in sorted(files):
            p = Path(base) / f
            if p.suffix.lower() in VIDEO_EXT and not HIDDEN.match(f):
                if EXTRA_FILE.search(p.stem):
                    continue
                yield p


ART_EXT = (".jpg", ".jpeg", ".png", ".webp")


def local_art(video=None, folder=None):
    """Locandina salvata accanto al video (poster.jpg, folder.jpg, <nome>.jpg...)."""
    names = []
    if video is not None:
        names += [(video.parent, video.stem + suffix) for suffix in ("-poster", ".poster", "")]
    if folder is not None:
        names += [(folder, n) for n in ("poster", "folder", "cover", "locandina")]
    for base, stem in names:
        for ext in ART_EXT:
            f = base / (stem + ext)
            if os.path.isfile(f):
                return f
    return None


def store_local_art(src, prefix, row_id):
    name = f"local_{prefix}{row_id}{src.suffix.lower()}"
    try:
        shutil.copyfile(src, IMG / name)
        return name
    except OSError:
        return None
