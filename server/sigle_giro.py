"""Sigle, riassunti e titoli di coda: il giro in sottofondo che li cerca (come si trovano: sigle.py)."""
import re
import threading
import time
from pathlib import Path

import sigle
import updater
from base import DATA, db
from catalogo import file_tracks, next_episode

# Un thread guarda episodio per episodio dove sono la sigla iniziale e quella
# finale (vedi sigle.py): prima quello appena avviato, poi le stagioni che si
# stanno guardando, poi tutte le altre, ma solo quando nessuno sta guardando
# (legge dal disco dei video e impegna un po' il processore).
MARKS_V = 3                           # aumentarlo fa cercare di nuovo a tutti (la sigla che gia' si sa resta)
MOVIE_MARKS_V = 2                     # lo stesso per i titoli di coda dei film
RECAP_V = 4                           # lo stesso per il riassunto (4: sottotitoli a immagini, piu' attesa dopo la formula)
RECAP_BACK = 3                        # episodi precedenti in cui cercare gli spezzoni del riassunto
SIGLE_DIR = DATA / "sigle"            # impronte dell'audio, per confrontare gli episodi aggiunti dopo
sigle_wake = threading.Event()
sigle_urgent = []                     # episodi appena avviati: hanno la precedenza
sigle_lock = threading.Lock()
sigle_skip = {}                       # (serie, stagione) con file non raggiungibili -> quando riprovare
sigle_recap_soon = set()              # episodi avviati (e i loro successivi) a cui cercare subito il riassunto


class Later(Exception):
    """Qualcuno ha iniziato a guardare, o c'e' un episodio urgente: questo si rifa' dopo."""


def marks_missing(r):
    if r["kind"] == "movie":
        return (r["marks_v"] or 0) < MOVIE_MARKS_V
    return r["kind"] == "episode" and (r["marks_v"] or 0) < MARKS_V


def recap_missing(r):
    return r["kind"] == "episode" and (r["recap_v"] or 0) < RECAP_V


def marks_info(r):
    def span(a, b):
        return (r[a], r[b]) if r[a] is not None and r[b] and r[b] > r[a] else (0, 0)
    intro, recap = span("intro_s", "intro_e"), span("recap_s", "recap_e")
    # Uno subito dopo l'altro: un bottone solo salta tutti e due. Riassunto e poi sigla:
    # «Salta riassunto»; sigla e poi riassunto (Dragon Ball): «Salta intro», fino al titolo
    if intro[1] and recap[1]:
        if -1 <= intro[0] - recap[1] <= 6:
            recap, intro = (recap[0], intro[1]), (0, 0)
        elif -1 <= recap[0] - intro[1] <= 6:
            intro, recap = (intro[0], recap[1]), (0, 0)
    return {"recap_start": round(recap[0], 2), "recap_end": round(recap[1], 2),
            "intro_start": round(intro[0], 2), "intro_end": round(intro[1], 2),
            "credits": round(r["credits_s"] or 0, 2),
            # Ancora da guardare: il player le richiede tra poco a /api/marks
            "marks_pending": marks_missing(r),
            # Il riassunto arriva dopo le sigle (legge gli episodi prima): anche lui si richiede
            "recap_pending": recap_missing(r) and r["id"] in sigle_recap_soon}


def sigle_now(r):
    """Un episodio appena avviato: lo si analizza subito (con il successivo)."""
    with sigle_lock:
        if r["id"] not in sigle_urgent:
            sigle_urgent.append(r["id"])
    sigle_wake.set()


def sigle_recap_now(con, r):
    """Episodio avviato senza riassunto cercato: lo si cerca adesso, per lui e per il
    successivo (cosi' quando parte e' gia' pronto), anche mentre si guarda."""
    if not recap_missing(r):
        nxt = next_episode(con, r)
        if not nxt or not recap_missing(nxt):
            return
    sigle_recap_soon.add(r["id"])
    sigle_now(r)


def sigle_key(r, part):
    """Nome dell'impronta: cambia se cambia il file."""
    return f"{r['id']}-{int(r['size'] or 0)}-{int(r['duration'] or 0)}-{part}"


def sigle_points(r, part, nice, stop=None):
    head, tail = sigle.windows(r["duration"] or 0)
    # "f": tutto l'audio (solo per gli spezzoni del riassunto, e solo senza fretta)
    start, length = head if part == "h" else tail if part == "t" else (0.0, float(r["duration"] or 0))
    return sigle.cached(SIGLE_DIR, sigle_key(r, part), r["path"], start, length, nice, stop)


def sigle_stop():
    """Il riconoscimento senza fretta si ferma se qualcuno guarda o c'e' un episodio urgente."""
    return bool(sigle_urgent) or updater.busy()


def sigle_recap_subs(r, picked, after, stop, skip=()):
    """Il riassunto dai sottotitoli di testo (vedi sigle.find_recap_subs).
    (inizio, fine), None se non c'e' o non si puo' dire, False se interrotto."""
    # La prima traccia che ha davvero delle battute (ce ne sono di vuote, es. «Nullo»)
    for n, (idx, lang) in enumerate(sigle.sub_tracks(r["path"])[:4]):
        tag = (re.sub(r"[^a-z0-9]", "", lang)[:8] or "und") + (str(idx) if n else "")
        cues = sigle.subs_cached(SIGLE_DIR, sigle_key(r, f"s{tag}h"), r["path"], idx, sigle.SUB_HEAD + 60, True, stop)
        if cues is None:
            return False
        if len(cues) >= 5:
            break
    else:
        return None
    tag = re.sub(r"[^a-z0-9]", "", lang)[:8] or "und"
    lines = []
    for o in picked:
        for j, i in enumerate([i for i, x in sigle.sub_tracks(o["path"]) if x == lang][:3]):
            got = sigle.subs_cached(SIGLE_DIR, sigle_key(o, f"s{tag}" + (str(i) if j else "")), o["path"], i, None, True, stop)
            if got is None:
                return False
            if len(got) >= 20:
                lines.append({t for _, _, t in got})
                break
    return sigle.find_recap_subs(cues, lines, after, skip) if lines else None


def sigle_recap(con, r, stop=None):
    """Cerca il riassunto «Nelle puntate precedenti» dell'episodio r: prima nei
    sottotitoli (battute uguali a quelle degli episodi prima), poi tra gli spezzoni
    di audio degli episodi prima. Pesa sul disco (legge tutto quegli episodi, una
    volta sola): gira senza fretta e si ferma se stop() diventa vero.
    False = interrotto, da riprendere; None = file non raggiungibile."""
    stop = stop or sigle_stop
    if not Path(r["path"]).is_file():
        return None
    dur = r["duration"] or 0
    found = None
    if dur >= sigle.MIN_EPISODE:
        prev = con.execute(
            "SELECT * FROM items WHERE show_id=? AND kind='episode' AND (season<? OR (season=? AND episode<?)) "
            "ORDER BY season DESC, episode DESC, id LIMIT 12",
            (r["show_id"], r["season"] or 0, r["season"] or 0, r["episode"] or 0)).fetchall()
        picked, seen = [], set()
        for o in prev:
            key = (o["season"], o["episode"])
            if key in seen or (o["duration"] or 0) < sigle.MIN_EPISODE or not Path(o["path"]).is_file():
                continue
            seen.add(key)
            picked.append(o)
            if len(picked) >= RECAP_BACK:
                break
        after = r["intro_e"] if r["intro_s"] is not None and r["intro_e"] else 0.0
        intro = (r["intro_s"], r["intro_e"]) if r["intro_s"] is not None and r["intro_e"] else None
        # Capitolo «Riassunto» / «Prologo»: esatto. Mai nel primo episodio (non c'e' niente
        # da riassumere: li' il prologo e' una scena vera)
        if picked:
            found = sigle.from_chapters(file_tracks(r, "chapters"))["recap"]
            if found and found[0] <= 2:        # (il capitolo parte a 0,2 s: il bottone da subito)
                found = (0.0, found[1])
            # Il titolo dell'episodio parte proprio alla fine del capitolo: un secondo prima,
            # per vederlo entrare (e non tagliare la voce che lo legge)
            if found and found[1] - 1 > found[0]:
                found = (found[0], found[1] - 1.0)
        if picked and not found:
            found = sigle_recap_subs(r, picked, after, stop, [intro] if intro else [])
            if found is False:
                return False
        if picked and not found:
            a = sigle_points(r, "h", True, stop)
            others = []
            for o in picked:
                b = sigle_points(o, "f", True, stop)
                if not (a and b) and stop():
                    return False
                skip = []
                if o["intro_s"] is not None and o["intro_e"]:
                    skip.append((o["intro_s"], o["intro_e"]))
                if o["credits_s"]:
                    skip.append((o["credits_s"], float(o["duration"] or 0) + 1))
                others.append((b, skip))
            found = sigle.find_recap(a, others, [intro] if intro else [], intro[1] if intro else 0.0)
    con.execute("UPDATE items SET recap_s=?, recap_e=?, recap_v=? WHERE id=?",
                (found[0] if found else None, found[1] if found else None, RECAP_V, r["id"]))
    con.commit()
    return True


def neighbours(con, r):
    """Con chi confrontare un episodio, i piu' vicini prima: quelli della sua stagione (stessa sigla quasi di sicuro),
    poi quelli delle altre. Mai un altro file dello stesso episodio: sarebbe tutto "in comune"."""
    rows = con.execute("SELECT * FROM items WHERE show_id=? AND kind='episode' ORDER BY season, episode, id",
                       (r["show_id"],)).fetchall()
    at = [x["id"] for x in rows].index(r["id"])
    near = sorted((x["season"] != r["season"], abs(k - at), k) for k, x in enumerate(rows))
    return [rows[k] for _, _, k in near if (rows[k]["season"], rows[k]["episode"]) != (r["season"], r["episode"])
            and (rows[k]["duration"] or 0) >= sigle.MIN_EPISODE]


def tail_start(r):
    return sigle.windows(r["duration"])[1][0]


def at_the_end(credits, duration):
    """Una sigla finale che parte a meta', o proprio sull'ultimo secondo, non e' una sigla finale."""
    return credits if credits is not None and duration * 0.6 <= credits <= duration - 5 else None


def only_recap(r):
    """I capitoli del file dicono dov'e' il riassunto, e nessuna sigla."""
    found = sigle.from_chapters(file_tracks(r, "chapters"))
    return bool(found["recap"] and not found["intro"])


def sigle_episode(con, r, nice):
    """Trova e salva le sigle dell'episodio r. False se il file non si raggiunge."""
    if not Path(r["path"]).is_file():
        return False
    found = sigle.from_chapters(file_tracks(r, "chapters"))
    # Capitolo «Recap»: esatto, niente da cercare nell'audio (ma non nel primo episodio)
    if found["recap"] and ((r["season"] or 0) > 1 or (r["episode"] or 0) > 1):
        con.execute("UPDATE items SET recap_s=?, recap_e=?, recap_v=? WHERE id=?",
                    (0.0 if found["recap"][0] <= 2 else found["recap"][0],
                     max(found["recap"][0], found["recap"][1] - 1.0), RECAP_V, r["id"]))
        con.commit()              # cercare il resto dura minuti: il catalogo resta libero per chi guarda
    dur = r["duration"] or 0
    long = dur >= sigle.MIN_EPISODE
    intro, credits = found["intro"], found["credits"]
    near_intro, near_credits = [], []          # le stesse sigle, dove stanno nei vicini
    near = neighbours(con, r) if long and (intro is None or credits is None) else []
    stop = sigle_stop if nice else None

    def others(part):
        new = 0
        for o in near[:30]:
            if nice and sigle_stop():
                raise Later
            # Con la fretta: chi e' gia' stato ascoltato, e tre altri
            heard = (SIGLE_DIR / f"{sigle_key(o, part)}.fp.gz").is_file()
            new += not heard
            if nice or heard or new <= 3:
                yield o, sigle_points(o, part, nice)
    # I capitoli di quasi tutta la serie dicono dove finisce il riassunto e nessuna sigla (Dragon Ball Z): quello che
    # si sente uguale in ogni episodio e' il cartello col titolo, e si vuole vedere
    if long and intro is None and sum(map(only_recap, [r, *near])) <= len(near) / 2:
        if r["intro_e"]:                       # quella che si sa gia' resta
            intro = r["intro_s"], r["intro_e"]
        else:
            got = sigle.find_intro(sigle_points(r, "h", nice), others("h"))
            if got:
                intro, near_intro = got[0][1:], got[1:]

    def music():
        """Quando parte la sigla finale, la stessa degli altri episodi."""
        got = sigle.find_credits(sigle_points(r, "t", nice), others("t"))
        near_credits.extend(got[1:])
        return tail_start(r) + got[0][1] if got else None
    if long and credits is None:
        credits = sigle.episode_credits(r["path"], dur, music, stop)
        if credits is None and stop and stop():
            raise Later
    con.execute("UPDATE items SET intro_s=?, intro_e=?, credits_s=?, marks_v=? WHERE id=?",
                (*(intro or (None, None)), at_the_end(credits, dur), MARKS_V, r["id"]))
    # Un vicino che non ce l'aveva (il primo episodio di una serie che esce una puntata per volta)
    con.executemany("UPDATE items SET intro_s=?, intro_e=? WHERE id=? AND intro_e IS NULL",
                    [(s, e, o["id"]) for o, s, e in near_intro])
    con.commit()
    for o, s, e in near_credits:
        if o["credits_s"] is None and not marks_missing(o) and sigle.closing(s, e, sigle.windows(o["duration"])[1][1]):
            late = sigle.episode_credits(o["path"], o["duration"], lambda at=tail_start(o) + s: at)
            con.execute("UPDATE items SET credits_s=? WHERE id=?", (at_the_end(late, o["duration"]), o["id"]))
            con.commit()
    return True


def sigle_movie(con, r, stop=None):
    """Titoli di coda di un film: dal capitolo «Credits» se c'e', altrimenti
    dall'immagine. Sempre senza fretta (il film puo' essere in riproduzione: il disco
    e il processore restano a chi guarda). False se il file non si raggiunge o se ci
    si e' fermati a meta'."""
    if not Path(r["path"]).is_file():
        return False
    dur = float(r["duration"] or 0)
    credits = sigle.from_chapters(file_tracks(r, "chapters"))["credits"]
    if credits is None and dur >= 20 * 60:
        credits = sigle.movie_credits(r["path"], dur, stop)
        if credits is None and stop and stop():
            return False
    con.execute("UPDATE items SET credits_s=?, marks_v=? WHERE id=?",
                (at_the_end(credits, dur), MOVIE_MARKS_V, r["id"]))
    con.commit()
    return True


def sigle_film(con, r, stop=None):
    try:
        if not sigle_movie(con, r, stop) and not (stop and stop()):
            sigle_skip[("movie", r["id"])] = time.time() + 3600
    except OSError as ex:
        print("Titoli di coda rimandati (file non raggiungibile):", r["path"], repr(ex), flush=True)
        sigle_skip[("movie", r["id"])] = time.time() + 3600
    except Exception as ex:
        print("Titoli di coda non riconosciuti:", r["path"], repr(ex), flush=True)
        con.execute("UPDATE items SET marks_v=? WHERE id=?", (MOVIE_MARKS_V, r["id"]))
        con.commit()


def sigle_recap_urgent(con, r, nxt):
    """Il riassunto dell'episodio avviato e del successivo, subito ma senza fretta
    (a bassa priorita': chi guarda non se ne accorge). Si ferma solo se arriva un
    altro episodio da analizzare."""
    sigle_recap_soon.add(r["id"])
    try:
        for x in (r, nxt):
            x = x and con.execute("SELECT * FROM items WHERE id=?", (x["id"],)).fetchone()
            if not x or not recap_missing(x) or marks_missing(x):
                continue
            try:
                if sigle_recap(con, x, lambda: bool(sigle_urgent)) is None:
                    break
            except OSError as ex:
                print("Riassunto rimandato (file non raggiungibile):", x["path"], repr(ex), flush=True)
                break
            except Exception as ex:
                print("Riassunto non riconosciuto:", x["path"], repr(ex), flush=True)
                con.execute("UPDATE items SET recap_v=? WHERE id=?", (RECAP_V, x["id"]))
                con.commit()
    finally:
        sigle_recap_soon.discard(r["id"])


def sigle_season(con, show_id, season_no, only=None, nice=True):
    """Analizza gli episodi ancora da fare di una stagione (o solo quelli in 'only').
    Si ferma se arriva un episodio con la precedenza o se qualcuno inizia a guardare."""
    season = con.execute("SELECT * FROM items WHERE show_id=? AND season IS ? AND kind='episode' "
                         "ORDER BY episode, id", (show_id, season_no)).fetchall()
    todo = [x for x in season if (x["id"] in only if only else marks_missing(x))]
    missing = False
    for x in todo:
        if only is None and sigle_stop():
            return
        r = con.execute("SELECT * FROM items WHERE id=?", (x["id"],)).fetchone()    # (un vicino puo' avergli dato la sigla)
        if not r:
            continue
        try:
            if not sigle_episode(con, r, nice):
                missing = True
        except Later:
            return
        except OSError as ex:
            # Disco staccato o file non leggibile: non e' "fatto", si riprova piu' tardi
            print("Sigle rimandate (file non raggiungibile):", r["path"], repr(ex), flush=True)
            sigle_skip[(show_id, season_no)] = time.time() + 3600
            return
        except Exception as ex:
            print("Sigle non riconosciute:", r["path"], repr(ex), flush=True)
            con.execute("UPDATE items SET marks_v=? WHERE id=?", (MARKS_V, r["id"]))
            con.commit()
    if only is not None:
        return
    # Poi il riassunto, con le sigle ormai trovate (servono per non scambiarle per spezzoni)
    for x in season:
        r = con.execute("SELECT * FROM items WHERE id=?", (x["id"],)).fetchone()
        if not r or not recap_missing(r) or marks_missing(r):
            continue
        if sigle_stop():
            return
        try:
            done = sigle_recap(con, r)
            if done is None:
                sigle_skip[(show_id, season_no)] = time.time() + 3600
            if not done:
                return
        except OSError as ex:
            print("Riassunto rimandato (file non raggiungibile):", r["path"], repr(ex), flush=True)
            sigle_skip[(show_id, season_no)] = time.time() + 3600
            return
        except Exception as ex:
            print("Riassunto non riconosciuto:", r["path"], repr(ex), flush=True)
            con.execute("UPDATE items SET recap_v=? WHERE id=?", (RECAP_V, r["id"]))
            con.commit()
    if missing:
        sigle_skip[(show_id, season_no)] = time.time() + 3600


def sigle_loop():
    time.sleep(30)                    # prima lascia partire il resto del server
    while True:
        try:
            with sigle_lock:
                urgent = sigle_urgent.pop(0) if sigle_urgent else None
            con = db(raw=True)
            try:
                if urgent is not None:
                    r = con.execute("SELECT * FROM items WHERE id=?", (urgent,)).fetchone()
                    if r and r["kind"] == "movie" and marks_missing(r):
                        # Un film appena avviato: i titoli servono alla fine, c'e' tempo
                        sigle_film(con, r)
                    elif r and r["kind"] == "episode":
                        if marks_missing(r):
                            sigle_season(con, r["show_id"], r["season"], only={r["id"]}, nice=False)
                        # Anche il prossimo episodio: sara' pronto quando parte
                        nxt = next_episode(con, r)
                        if nxt and marks_missing(nxt):
                            sigle_season(con, nxt["show_id"], nxt["season"], only={nxt["id"]}, nice=False)
                        sigle_recap_urgent(con, r, nxt)
                    continue
                if updater.busy():
                    sigle_wake.wait(120)
                    sigle_wake.clear()
                    continue
                now = time.time()
                # Prima le stagioni che qualcuno sta guardando, poi le aggiunte di recente.
                # Il riassunto (che legge episodi interi) solo nelle serie che si guardano
                rows = con.execute(
                    "SELECT i.show_id, i.season, MAX(COALESCE(u.lp, 0)) AS lp, MAX(i.id) AS last FROM items i "
                    "LEFT JOIN (SELECT item_id, MAX(last_played) AS lp FROM user_items GROUP BY item_id) u "
                    "ON u.item_id = i.id WHERE i.kind='episode' AND (COALESCE(i.marks_v, 0) < ? OR "
                    "(COALESCE(i.recap_v, 0) < ? AND i.show_id IN (SELECT DISTINCT j.show_id FROM items j "
                    "JOIN user_items w ON w.item_id = j.id WHERE w.last_played > 0))) "
                    "GROUP BY i.show_id, i.season ORDER BY lp DESC, last DESC", (MARKS_V, RECAP_V)).fetchall()
                pick = next((x for x in rows if sigle_skip.get((x["show_id"], x["season"]), 0) < now), None)
                if pick is None:
                    # Poi i film: prima quelli guardati di recente, poi gli ultimi aggiunti
                    films = con.execute(
                        "SELECT i.* FROM items i LEFT JOIN (SELECT item_id, MAX(last_played) AS lp FROM user_items "
                        "GROUP BY item_id) u ON u.item_id = i.id WHERE i.kind='movie' AND COALESCE(i.marks_v, 0) < ? "
                        "ORDER BY COALESCE(u.lp, 0) DESC, i.id DESC LIMIT 50", (MOVIE_MARKS_V,)).fetchall()
                    film = next((x for x in films if sigle_skip.get(("movie", x["id"]), 0) < now), None)
                    if film is not None:
                        sigle_film(con, film, sigle_stop)
                        continue
                if pick is None:
                    sigle_wake.wait(600)
                    sigle_wake.clear()
                    continue
                sigle_season(con, pick["show_id"], pick["season"])
            finally:
                con.close()
        except Exception as ex:
            print("Riconoscimento delle sigle non riuscito:", repr(ex), flush=True)
            time.sleep(60)
