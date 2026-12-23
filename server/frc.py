"""FRC Meter: quanto un film o una serie e' "romantico/leggero", da 0 a 100."""
import math
import re

# Sette criteri, ognuno da 0 a 10, letti dai dati TMDB (generi, parole chiave,
# sesso dei primi interpreti, divieto d'eta'); poi i positivi danno il voto e i negativi lo abbassano.
# Le parole chiave TMDB sono sempre in inglese, i generi si leggono per id.

# Il voto nasce solo dai criteri "positivi" (amore, donne, musical, poca azione);
# quelli "negativi" (erotismo, bromance, violenza) lo possono solo abbassare.
# Cosi' un film senza amore e senza donne resta basso anche se non e' violento.
FRC_PLUS = {"amore": 25, "donne": 20, "musical": 15, "poca_azione": 15, "valori": 10, "non_capolavoro": 15}
FRC_MINUS = {"niente_erotismo": 40, "niente_violenza": 40, "niente_bromance": 20}
FRC_VERSION = 7       # sale quando cambia il calcolo: i voti si rifanno da soli

_G_ACTION, _G_ADVENTURE, _G_CRIME, _G_HORROR = 28, 12, 80, 27
_G_MUSIC, _G_ROMANCE, _G_THRILLER, _G_WAR, _G_WESTERN = 10402, 10749, 53, 10752, 37
_G_TV_ACTION, _G_TV_SOAP, _G_TV_WAR = 10759, 10766, 10768


def _frc_re(words):
    return re.compile(r"\b(?:" + "|".join(words) + r")\b", re.I)


FRC_LOVE = _frc_re(["love", "love affair", "romance", "interspecies romance", "romantic", "romcom", "wedding", "marriage", "lovers?",
                    "dating", "first love", "love triangle", "boyfriend", "girlfriend", "kiss",
                    "marriage proposal", "honeymoon", "soulmates?", "couple", "relationship"])
FRC_ACTION = _frc_re(["martial arts", "fight", "fighting", "car chase", "chase", "explosion",
                      "superhero", "battle", "fistfight", "hand to hand combat", "action hero",
                      "one man army", "special forces", "mercenary", "heist"])
FRC_MUSICAL = _frc_re(["musical"])
FRC_MUSIC = _frc_re(["singing", "singer", "song", "dance", "dancing", "dancer", "band",
                     "concert", "broadway", "choir", "ballet", "jukebox musical"])
FRC_EROTIC = _frc_re(["erotic", "erotica", "erotic thriller", "sex", "sex scene", "sexuality",
                      "nudity", "female nudity", "male nudity", "full frontal", "striptease",
                      "stripper", "prostitution", "prostitute", "softcore", "lust", "seduction",
                      "sexual obsession", "brothel", "orgy"])
# Valori: ambiente, antirazzismo, diritti, temi sociali (alzano il meter)
FRC_VALUES = _frc_re(["environmentalism", "environmental", "environment", "ecology", "ecological", "nature",
                      "deforestation", "pollution", "climate change", "global warming", "racism",
                      "anti racism", "racial", "racial segregation", "discrimination", "prejudice",
                      "colonialism", "colonization", "indigenous", "native", "natives", "tribe",
                      "culture clash", "civil rights", "equality", "tolerance", "feminism", "feminist",
                      "women's rights", "lgbt", "gay", "lesbian", "transgender", "pacifism", "pacifist",
                      "anti war", "peace", "animal rights", "social justice", "immigration", "refugee",
                      "slavery", "inclusion", "diversity", "acceptance", "empathy",
                      # sensibilita': poesia, arte, crescita, scuola e insegnanti
                      "poetry", "poet", "poem", "poems", "art", "artist", "painter", "theater", "theatre",
                      "coming of age", "inspirational", "individuality", "nonconformity", "self discovery",
                      "teacher", "student", "boarding school", "education", "sensitivity", "carpe diem"])
FRC_BROMANCE = _frc_re(["bromance", "buddy", "buddy cop", "buddy comedy", "male friendship",
                        "brotherhood", "brothers in arms", "male bonding", "bro"])
FRC_VIOLENCE = _frc_re(["murder", "gun", "guns", "shootout", "gunfight", "shooting", "violence",
                        "brutality", "blood", "gore", "splatter", "gangster", "mafia", "mob",
                        "drug", "drugs", "drug cartel", "cartel", "serial killer", "killer",
                        "assassin", "hitman", "revenge", "torture", "crime", "massacre",
                        "kidnapping", "organized crime", "criminal", "police", "war", "terrorism"])


def _frc_hits(rx, keywords, cap):
    return min(cap, sum(1 for k in keywords if rx.search(k)))


def frc_top(rating, votes):
    """Quanto un titolo e' un "capolavoro", 0-10: per 2/3 il voto (6 -> 0, 9 -> 1),
    per 1/3 l'importanza, cioe' quante persone l'hanno votato (10 mila -> 0, 2 milioni -> 1)."""
    if not rating:
        return 5.0
    q = max(0.0, min(1.0, (rating - 6) / 3))
    imp = max(0.0, min(1.0, (math.log10(votes) - 4) / 2.3)) if votes and votes > 1 else 0.5
    return 10 * (0.65 * q + 0.35 * imp)


FRC_SUPERHERO = _frc_re(["superhero", "superheroes", "marvel cinematic universe", "mcu",
                         "dc extended universe", "dceu", "shared universe", "superhero team"])


def frc_index(genre_ids, keywords, cast, certs=(), adult=False, rating=None, votes=None, year=None):
    """FRC Meter di un titolo. genre_ids = id dei generi TMDB, keywords = nomi delle
    parole chiave, cast = interpreti in ordine (col campo 'gender' TMDB: 1 donna,
    2 uomo, 3 non binario, 0 non noto), certs = divieti d'eta' (es. 'R', 'TV-MA').
    rating/votes = voto (IMDb, se no TMDB) e numero di voti: piu' il titolo e' un
    capolavoro importante, piu' l'indice scende.
    Torna (indice 0-100, {criterio: voto 0-10})."""
    g = set(genre_ids or ())
    kw = [str(k).lower() for k in keywords or () if k]
    certs = {str(c).strip().upper() for c in certs or () if c}
    clamp = lambda v: max(0.0, min(10.0, v))

    amore = (6 if _G_ROMANCE in g else 0) + (4 if _G_TV_SOAP in g else 0)
    amore += 2 * _frc_hits(FRC_LOVE, kw, 3)

    azione = 10 - (5 if _G_ACTION in g else 0) - (6 if _G_TV_ACTION in g else 0) \
        - (2 if _G_ADVENTURE in g else 0) - (6 if _G_WAR in g else 0) - (4 if _G_TV_WAR in g else 0) \
        - (2 if _G_THRILLER in g else 0) - (2 if _G_WESTERN in g else 0) \
        - _frc_hits(FRC_ACTION, kw, 3)

    # Quota di donne tra i primi 6 interpreti (chi e' piu' in alto pesa di piu')
    num = den = 0.0
    males = []
    for i, c in enumerate([c for c in cast or () if (c.get("gender") or 0) in (1, 2, 3)][:6]):
        w = 6 - i
        sex = c.get("gender")
        num += w * (1 if sex == 1 else 0.5 if sex == 3 else 0)
        den += w
        males.append(sex == 2)
    donne = 10 * num / den if den else 5

    musical = (7 if _G_MUSIC in g else 0) + (6 if _frc_hits(FRC_MUSICAL, kw, 1) else 0) \
        + 2 * _frc_hits(FRC_MUSIC, kw, 2)

    erotismo = 10 - 3 * _frc_hits(FRC_EROTIC, kw, 3)
    if certs & {"NC-17", "X"}:
        erotismo -= 4
    elif certs & {"R", "TV-MA"}:
        erotismo -= 1
    if adult:
        erotismo = 0

    bromance = 10 - 3 * _frc_hits(FRC_BROMANCE, kw, 3)
    if len(males) >= 4 and all(males[:4]):     # i primi quattro tutti uomini
        bromance -= 3
    if any(k == "friendship" for k in kw) and len(males) >= 2 and males[0] and males[1]:
        bromance -= 2

    violenza = 10 - (3 if _G_CRIME in g else 0) - (4 if _G_WAR in g else 0) \
        - (3 if _G_TV_WAR in g else 0) - (3 if _G_HORROR in g else 0) - (3 if _G_WESTERN in g else 0) \
        - (1 if _G_THRILLER in g else 0) - (1 if _G_ACTION in g or _G_TV_ACTION in g else 0) \
        - _frc_hits(FRC_VIOLENCE, kw, 5)

    parts = {"amore": amore, "poca_azione": azione, "donne": donne, "musical": musical,
             "niente_erotismo": erotismo, "niente_bromance": bromance, "niente_violenza": violenza,
             "valori": 2.5 * _frc_hits(FRC_VALUES, kw, 4),
             "non_capolavoro": 10 - frc_top(rating, votes)}
    parts = {k: round(clamp(v), 1) for k, v in parts.items()}
    plus = sum(parts[k] * w for k, w in FRC_PLUS.items()) / sum(FRC_PLUS.values())
    minus = sum(parts[k] * w for k, w in FRC_MINUS.items()) / sum(FRC_MINUS.values())
    total = 13.5 * plus * (0.3 + 0.7 * minus / 10) * (0.45 + 0.055 * parts["non_capolavoro"])
    # I grandi classici scendono ancora: fino a -16 punti per un capolavoro famoso
    total -= 4 * max(0.0, 10 - parts["non_capolavoro"] - 6)
    total += 2.5 * parts["valori"]      # ambiente, antirazzismo, diritti: fino a +25
    if 16 in g:                          # animazione: alza un po'
        total += 10
    if year and year >= 2012 and _frc_hits(FRC_SUPERHERO, kw, 1):
        total += 40                      # cinecomic moderni (non quelli dei primi anni 2000)
    return int(round(max(0.0, min(100.0, total)))), parts


def frc_from_tmdb(m, kind, imdb=None):
    """FRC Meter da una scheda TMDB scaricata con keywords, credits e (film)
    release_dates o (serie) content_ratings."""
    k = m.get("keywords") or {}
    keywords = [x.get("name") for x in (k.get("keywords") or k.get("results") or [])]
    if kind == "movie":
        certs = [d.get("certification") for r in (m.get("release_dates") or {}).get("results", [])
                 if r.get("iso_3166_1") == "US" for d in r.get("release_dates", [])]
    else:     # divieti statunitensi: gli unici che TMDB ha per quasi tutti i titoli
        certs = [r.get("rating") for r in (m.get("content_ratings") or {}).get("results", [])
                 if r.get("iso_3166_1") == "US"]
    rating, votes = imdb if imdb and imdb[0] else (m.get("vote_average"), m.get("vote_count"))
    date = m.get("release_date") or m.get("first_air_date") or ""
    return frc_index([x.get("id") for x in m.get("genres") or []], keywords,
                     (m.get("credits") or {}).get("cast") or [], certs, bool(m.get("adult")),
                     rating, votes, int(date[:4]) if date[:4].isdigit() else None)
