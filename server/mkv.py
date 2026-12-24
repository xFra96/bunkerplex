"""I sottotitoli di un MKV presi dal suo indice, senza leggere tutto il film.

Per tirarli fuori ffmpeg legge il file intero: decine di secondi, minuti per un 4K. Quasi tutti gli
MKV pero' hanno un indice (Cues) che dice dove sta ogni sottotitolo: qui si leggono solo quelli e se ne
fa un MKV piccolo, con le stesse tracce di sottotitoli nello stesso ordine. ffmpeg poi lo converte
come farebbe col film.
"""
import os
from concurrent.futures import ThreadPoolExecutor

# I nomi degli elementi di un MKV (un file EBML: nome, lunghezza, contenuto; uno dentro l'altro)
EBML, SEGMENT, CLUSTER, CLUSTER_TIME = 0x1A45DFA3, 0x18538067, 0x1F43B675, 0xE7
SEEKHEAD, SEEK, SEEK_ID, SEEK_AT = 0x114D9B74, 0x4DBB, 0x53AB, 0x53AC
INFO, SCALE, TRACKS, TRACK, TRACK_NUMBER, TRACK_TYPE = 0x1549A966, 0x2AD7B1, 0x1654AE6B, 0xAE, 0xD7, 0x83
CUES, CUE, CUE_TIME, CUE_PLACE, CUE_TRACK, CUE_CLUSTER, CUE_INSIDE = 0x1C53BB6B, 0xBB, 0xB3, 0xB7, 0xF7, 0xF1, 0xF0
GROUP, BLOCK, SIMPLE = 0xA0, 0xA1, 0xA3
SUBTITLE = 17                    # il tipo di traccia dei sottotitoli
READERS = 8                      # letture insieme: il disco le mette in fila da se'


class NoIndex(Exception):
    """L'indice non c'e' o non basta: il file va letto tutto."""


def head(b, i=0):
    """L'elemento che comincia in b[i]: (nome, lunghezza o -1 se non la dice, inizio del contenuto)."""
    try:
        n = 9 - b[i].bit_length()                # il primo bit acceso dice quanti byte prende il numero
        m = 9 - b[i + n].bit_length()
    except IndexError:
        raise NoIndex("elemento tagliato")
    if n > 4 or m > 8 or i + n + m > len(b):
        raise NoIndex("non e' un elemento")
    full = (1 << 7 * m) - 1
    size = int.from_bytes(b[i + n:i + n + m], "big") & full
    return int.from_bytes(b[i:i + n], "big"), -1 if size == full else size, i + n + m


def inside(b, i, end):
    """Gli elementi in b[i:end], uno dopo l'altro: (nome, inizio, inizio del contenuto, fine)."""
    while i < end:
        name, size, start = head(b, i)
        if size < 0 or start + size > end:
            raise NoIndex("elemento piu' lungo di chi lo contiene")
        yield name, i, start, start + size
        i = start + size


def numbers(b, i, end):
    """Gli elementi in b[i:end] come numeri: {nome: valore}."""
    return {name: int.from_bytes(b[x:y], "big") for name, _, x, y in inside(b, i, end)}


def element(name, body):
    return name.to_bytes((name.bit_length() + 7) // 8, "big") + (len(body) | 1 << 56).to_bytes(8, "big") + body


def read(fd, at, size):
    data = b""
    while len(data) < size:
        part = os.pread(fd, size - len(data), at + len(data))
        if not part:
            break
        data += part
    return data


def whole(fd, at, *names):
    """L'elemento che comincia in «at», tutto intero, e dove comincia il suo contenuto."""
    data = read(fd, at, 4096)
    name, size, start = head(data)
    if name not in names or not 0 <= size <= 64 << 20:
        raise NoIndex("al posto sbagliato")
    data = (data + read(fd, at + len(data), start + size - len(data)))[:start + size]
    if len(data) < start + size:
        raise NoIndex("file tagliato")
    return data, start


def layout(fd):
    """(testata del file, dove comincia il segmento, dove stanno INFO, TRACKS e CUES)."""
    top, start = whole(fd, 0, EBML)
    name, _, start = head(read(fd, len(top), 16))
    if name != SEGMENT:
        raise NoIndex("non e' un MKV")
    base = at = len(top) + start
    places = {}
    while not {INFO, TRACKS, CUES} <= places.keys():
        name, size, start = head(read(fd, at, 16))
        places.setdefault(name, at)
        if name == SEEKHEAD:
            table, i = whole(fd, at, SEEKHEAD)
            for kind, _, a, b in inside(table, i, len(table)):
                if kind == SEEK:
                    row = numbers(table, a, b)
                    places.setdefault(row.get(SEEK_ID), base + row.get(SEEK_AT, 0))
        elif name == CLUSTER or size < 0:
            raise NoIndex("senza indice")
        at += start + size
    return top, base, places


def index(fd):
    """(testata, INFO, tracce di sottotitoli [(numero, elemento)], {numero: [(tempo, cluster, dove li' dentro)]})."""
    top, base, places = layout(fd)
    info, _ = whole(fd, places[INFO], INFO)
    table, i = whole(fd, places[TRACKS], TRACKS)
    tracks = []
    for kind, at, a, b in inside(table, i, len(table)):
        if kind == TRACK:
            row = numbers(table, a, b)
            if row.get(TRACK_TYPE) == SUBTITLE:
                tracks.append((row[TRACK_NUMBER], table[at:b]))
    cues, i = whole(fd, places[CUES], CUES)
    lines = {number: [] for number, _ in tracks}
    for kind, _, a, b in inside(cues, i, len(cues)):
        if kind != CUE:
            continue
        time = 0
        for k, _, x, y in inside(cues, a, b):
            if k == CUE_TIME:
                time = int.from_bytes(cues[x:y], "big")
            elif k == CUE_PLACE:
                row = numbers(cues, x, y)
                if row.get(CUE_TRACK) in lines:
                    if CUE_INSIDE not in row:
                        raise NoIndex("l'indice dice solo la zona")
                    lines[row[CUE_TRACK]].append((time, base + row[CUE_CLUSTER], row[CUE_INSIDE]))
    return top, info, tracks, lines


def line(fd, starts, time, number, cluster, place):
    """Il sottotitolo che sta li', in un cluster tutto suo. (starts: quanto e' lunga la testata di ogni cluster)"""
    if cluster not in starts:
        name, _, starts[cluster] = head(read(fd, cluster, 16))
        if name != CLUSTER:
            raise NoIndex("cluster non trovato")
    data, i = whole(fd, cluster + starts[cluster] + place, GROUP, SIMPLE)
    if head(data)[0] == GROUP:
        i = next((x for kind, _, x, _ in inside(data, i, len(data)) if kind == BLOCK), len(data) - 1)
    n = 9 - data[i].bit_length()
    if int.from_bytes(data[i:i + n], "big") != number | 1 << 7 * n:
        raise NoIndex("un'altra traccia")
    data = data[:i + n] + b"\0\0" + data[i + n + 2:]         # il tempo lo dice tutto il cluster
    return element(CLUSTER, element(CLUSTER_TIME, time.to_bytes(8, "big")) + data)


def only_subs(path, wanted, start=0, end=float("inf")):
    """L'MKV piccolo con le battute delle tracce «wanted» (numerate come in ffmpeg: 0:s:N), o solo quelle
    che compaiono fra i secondi «start» e «end». Vuoto se li' non ce n'e' nessuna."""
    fd = os.open(path, os.O_RDONLY)
    try:
        top, info, tracks, lines = index(fd)
        tick = numbers(info, head(info)[2], len(info)).get(SCALE, 1_000_000) / 1e9      # secondi
        rows = []
        for n in wanted:
            number = tracks[n][0]
            if not lines[number]:
                raise NoIndex("traccia senza indice")
            rows += [(time, number, cluster, place) for time, cluster, place in lines[number]
                     if start <= time * tick <= end]
        starts = {}
        with ThreadPoolExecutor(READERS) as pool:
            found = list(pool.map(lambda row: line(fd, starts, *row), sorted(rows)))
    except (LookupError, OverflowError):
        raise NoIndex("indice rovinato")
    finally:
        os.close(fd)
    if not found:
        return b""
    return top + element(SEGMENT, info + element(TRACKS, b"".join(x for _, x in tracks)) + b"".join(found))
