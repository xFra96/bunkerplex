"""La lettura delle raccolte: file nuovi, spostati, tolti, rovinati."""
import gzip
import io
import os
import re
import shutil
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

import accounts
import updater
from base import config, config_lock, DAY, db, IMG, save_config, SUBS_DIR
from utenti import server_cred, tmdb_key
from dischi import broken, display_path, drive_roots, get_libraries, has_content, moved_folder
from video import has_holes, probe, READER
from nomi import classify, EP_PIECE, local_art, parse_title, show_key, store_local_art, walk_videos
from schede import (
    apply_movie, apply_show, enrich_episodes, extras_fill, find_movie, find_show, kept_as_is, merge_duplicate_show,
    not_found, plan_refresh, set_collection, tmdb_maybe)
from catalogo import ESUBS_DIR, save_probe
from notifiche import announce_new, remember_titles


# ---- Lettura -----------------------------------------------------------------------
FRESH_FILE_SEC = 60              # un video modificato da meno di cosi' si sta ancora copiando
COPY_MAX_SEC = 6 * 3600          # finche' gli mancano dei pezzi si aspetta fino a qui: poi la copia si e' interrotta
state = {"scanning": False, "last_scan": 0.0, "message": ""}
scan_lock = threading.Lock()
esub_jobs = {}                   # id del titolo -> {traccia di sottotitoli: "in corso" / "errore"}
subs_rejected = {}                 # video -> file_id scartati perche' non combaciano con l'audio


def copying(path, mtime):
    """Sta ancora arrivando? Entra in catalogo, e si annuncia, quando c'e' tutto."""
    age = abs(time.time() - mtime)        # abs: un orologio sbagliato puo' dare una data nel futuro
    return age < FRESH_FILE_SEC or age < COPY_MAX_SEC and has_holes(path)


def read_broken():
    """Riprova i file rovinati, quelli senza un video intero: di solito una copia o uno scaricamento rimasti
    a meta', pieni di zeri. Si rileggono quando cambiano, cosi' appena sono completi tornano buoni, e una
    volta al giorno: se a sbagliare era stato il disco, e non il file, il titolo non resta segnato."""
    con = db(raw=True)
    try:
        rows = con.execute("SELECT id, path FROM items WHERE vcodec=''").fetchall()
        for gone in broken.keys() - {r["id"] for r in rows}:
            broken.pop(gone, None)
        for r in rows:
            try:
                st = os.stat(r["path"])
            except OSError:
                broken.pop(r["id"], None)      # disco scollegato: del file non si sa niente
                continue
            now = (st.st_size, st.st_mtime, time.time() // DAY)
            if broken.get(r["id"]) == now:
                continue
            info = probe(r["path"])
            if not info:
                continue
            save_probe(con, r["id"], dict(info, size=st.st_size))
            if info["vcodec"]:
                broken.pop(r["id"], None)
            else:
                broken[r["id"]] = now
    finally:
        con.close()


def reread():
    """I file entrati in catalogo quando probe() guardava meno cose (READER) si rileggono, una volta sola e
    quando nessuno guarda. Quelli su un disco scollegato aspettano che torni."""
    con = db(raw=True)
    try:
        old = con.execute("SELECT id, path FROM items WHERE reader<? ORDER BY added_at DESC", (READER,)).fetchall()
        for r in old:
            if updater.busy():
                break
            if not os.path.exists(r["path"]):
                continue
            info = probe(r["path"])
            save_probe(con, r["id"], info or {"reader": READER})
            if not info:                     # il disco e' in difficolta': gli altri file al prossimo giro
                break
    finally:
        con.close()
    if old:
        read_broken()       # se era solo un intoppo del disco, il titolo torna buono subito


def drop_orphans(con):
    """Quello che era legato a titoli usciti dal catalogo se ne va con loro. Il loro numero
    torna in uso: un film nuovo nascerebbe gia' visto, con i sottotitoli di un altro."""
    con.execute("DELETE FROM user_items WHERE item_id NOT IN (SELECT id FROM main.items)")
    con.execute("DELETE FROM user_shows WHERE show_id NOT IN (SELECT id FROM main.shows)")
    con.execute("DELETE FROM notice_wait WHERE item_id NOT IN (SELECT id FROM main.items)")
    con.commit()
    alive = {r["id"] for r in con.execute("SELECT id FROM main.items")}
    for memory in (esub_jobs, subs_rejected):
        for gone in set(memory) - alive:
            memory.pop(gone, None)
    for folder in (SUBS_DIR, ESUBS_DIR):
        for old in folder.iterdir() if folder.is_dir() else ():
            if old.name.isdigit() and int(old.name) not in alive:
                shutil.rmtree(old, ignore_errors=True)


def mark_pieces(con):
    """Due file con lo stesso episodio nel nome sono due copie, a meno che si chiamino «part 1» e
    «part 2»: allora sono i pezzi della stessa puntata, da vedere uno dopo l'altro (piece)."""
    groups = {}
    for r in con.execute("SELECT id, path, show_id, season, episode, piece FROM items WHERE kind='episode' "
                         "AND (piece>0 OR (show_id, season, episode) IN (SELECT show_id, season, episode FROM items "
                         "WHERE kind='episode' GROUP BY show_id, season, episode HAVING COUNT(*) > 1))"):
        groups.setdefault((r["show_id"], r["season"], r["episode"]), []).append(r)
    for g in groups.values():
        found = [EP_PIECE.search(Path(r["path"]).stem) for r in g]
        pieces = [int(m.group(1)) if m else 0 for m in found]
        if 0 in pieces or len(set(pieces)) < 2:
            pieces = [0] * len(g)
        con.executemany("UPDATE items SET piece=? WHERE id=? AND piece<>?",
                        [(n, r["id"], n) for r, n in zip(g, pieces)])


def read_files():
    """I file nuovi, letti uno per uno (vedi probe), e quelli rovinati che intanto sono cambiati."""
    con = db(raw=True)
    try:
        todo = con.execute("SELECT id, path FROM items WHERE duration IS NULL").fetchall()
        for n, r in enumerate(todo, 1):
            state["message"] = f"Analizzo i file video... {n} di {len(todo)}"
            info = probe(r["path"])
            if info:
                save_probe(con, r["id"], info)
    finally:
        con.close()
    read_broken()


def fetch_cards(con):
    """Trame e locandine: dei titoli nuovi, e di quelli da ricontrollare."""
    state["message"] = "Scarico locandine e schede..."
    plan_refresh(con)    # schede da ricontrollare: rimesse in coda (meta_done=0)
    todo = con.execute("SELECT * FROM items WHERE kind='movie' AND meta_done=0").fetchall()
    for n, r in enumerate(todo, 1):
        state["message"] = f"Scarico locandine e schede dei film... {n} di {len(todo)}"
        tmdb_id = r["tmdb_id"]   # gia' abbinato: si riscarica la stessa scheda
        if not tmdb_id:
            res = find_movie(r)
            tmdb_id = res[0]["id"] if res else None
        if tmdb_id:
            try:
                apply_movie(con, r["id"], tmdb_id)
            except urllib.error.HTTPError as ex:
                if ex.code != 404:
                    raise
                kept_as_is(con, "items", r["id"])   # tolto da TMDB: resta la scheda che c'era
        else:
            not_found(con, "items", r["id"])
        con.commit()
    # Saghe: i film con la scheda, ma la rete e' caduta prima di sapere di quale saga sono
    todo = con.execute("SELECT id, tmdb_id FROM items WHERE kind='movie' "
                       "AND tmdb_id IS NOT NULL AND coll_done=0").fetchall()
    for n, r in enumerate(todo, 1):
        state["message"] = f"Riunisco i film in saghe... {n} di {len(todo)}"
        set_collection(con, r["id"], tmdb_maybe(f"/movie/{r['tmdb_id']}"))
        con.commit()
    state["message"] = "Scarico le schede delle serie..."
    for r in con.execute("SELECT * FROM shows WHERE meta_done=0").fetchall():
        tmdb_id = r["tmdb_id"]
        if not tmdb_id:
            res = find_show(con, r)
            tmdb_id = res[0]["id"] if res else None
        if tmdb_id:
            try:
                apply_show(con, r["id"], tmdb_id)
                merge_duplicate_show(con, r["id"])
            except urllib.error.HTTPError as ex:
                if ex.code != 404:
                    raise
                kept_as_is(con, "shows", r["id"])
        else:
            not_found(con, "shows", r["id"])
        con.commit()


def fetch_episodes(con):
    """I titoli degli episodi: si vedono solo aprendo una serie, e su tutto il catalogo e' un lavoro lungo."""
    todo = con.execute("SELECT * FROM shows WHERE tmdb_id IS NOT NULL").fetchall()
    for n, r in enumerate(todo, 1):
        state["message"] = f"Scarico i titoli degli episodi... serie {n} di {len(todo)}"
        enrich_episodes(con, r)


def ask_tmdb(step):
    """Un pezzo della lettura che ha bisogno di TMDB. Torna cosa non va, o '' se e' andato tutto bene."""
    con = db()
    try:
        if tmdb_key():
            step(con)
        return ""
    except Exception as ex:          # rete assente, chiave errata...
        print("TMDB error:", repr(ex), flush=True)
        return f"TMDB non raggiungibile: {ex}"
    finally:
        con.close()


def scan():
    if not scan_lock.acquire(blocking=False):
        return
    state["scanning"] = True
    con = db()
    try:
        now = time.time()
        remember_titles()   # prima di togliere i file spariti: restano «gia' visti»
        drop_orphans(con)   # prima di dare un numero ai titoli nuovi
        seen, unread = set(), set()      # i video trovati, e le cartelle che questa volta non si sono lette
        known = {r["path"]: r["library_id"] for r in con.execute("SELECT path, library_id FROM items")}
        libs = get_libraries()
        roots = [(Path(p), lib["id"]) for lib in libs for p in lib["folders"]]
        every_root = {str(r) for r, _ in roots}
        show_ids = {r["folder"]: r["id"] for r in con.execute("SELECT id, folder FROM shows")}
        # Nomi diversi della stessa serie ("Griffin" e "I Griffin") gia' riuniti in passato
        show_ids.update({r["key"]: r["show_id"] for r in con.execute(
            "SELECT key, show_id FROM aliases WHERE show_id IN (SELECT id FROM shows)")})
        sibling_cache = {}
        found = 0

        for root, lib_id in roots:
            if not has_content(root):     # disco scollegato
                unread.add(str(root))
                continue
            state["message"] = f"Leggo {display_path(root)}..."
            for p in walk_videos(root, every_root - {str(root)}, unread):
                con.breathe()     # i titoli compaiono nell'app man mano, e chi guarda non aspetta la fine del giro
                sp = str(p)
                seen.add(sp)
                if sp in known:
                    if known[sp] != lib_id:   # la cartella e' passata a un'altra raccolta
                        con.execute("UPDATE items SET library_id=? WHERE path=?", (lib_id, sp))
                        con.execute("UPDATE shows SET library_id=? WHERE id=(SELECT show_id FROM items WHERE path=?)",
                                    (lib_id, sp))
                        known[sp] = lib_id
                    continue
                try:
                    st = p.stat()
                except OSError:       # sparito adesso, o un collegamento che non porta a niente: gli altri entrano
                    continue
                if copying(sp, st.st_mtime):
                    continue          # lo prende il prossimo giro (vedi watch_loop)
                added = min(st.st_mtime, now)
                episode = classify(p, root, sibling_cache)
                if episode is None:
                    # Film
                    title, year = parse_title(p.stem)
                    if year is None and p.parent != root:
                        t2, y2 = parse_title(p.parent.name)
                        if y2:
                            title, year = t2, y2
                    cur = con.execute(
                        "INSERT INTO items(kind, path, title, year, size, added_at, library_id, fresh) "
                        "VALUES('movie',?,?,?,?,?,?,1)", (sp, title, year, st.st_size, added, lib_id))
                    art = local_art(video=p, folder=p.parent if p.parent != root else None)
                    if art:
                        con.execute("UPDATE items SET poster=? WHERE id=?",
                                    (store_local_art(art, "m", cur.lastrowid), cur.lastrowid))
                else:
                    # Episodio: la serie viene creata la prima volta che la si incontra
                    title, year, season, number, ep_title = episode
                    key = show_key(title)
                    if key not in show_ids:
                        cur = con.execute(
                            "INSERT INTO shows(folder, title, year, added_at, library_id) VALUES(?,?,?,?,?)",
                            (key, title, year, now, lib_id))
                        show_ids[key] = cur.lastrowid
                    con.execute(
                        "INSERT INTO items(kind, path, show_id, season, episode, title, size, added_at, library_id, fresh) "
                        "VALUES('episode',?,?,?,?,?,?,?,?,1)",
                        (sp, show_ids[key], season, number, ep_title, st.st_size, added, lib_id))
                known[sp] = lib_id
                found += 1
                if found % 25 == 0:
                    state["message"] = f"Leggo {display_path(root)}... {found} nuovi video"
            con.commit()

        # Toglie dalla libreria i file spariti. Quelli delle cartelle che non si sono lette
        # restano: un disco scollegato, o che si e' perso un momento a meta' del giro.
        # Se intanto le cartelle sono cambiate (aggiunte, tolte, percorso aggiornato)
        # questo giro non toglie niente: l'elenco letto all'inizio non vale piu',
        # e subito dopo parte un nuovo controllo.
        unread.update(str(r) for r, _ in roots if not has_content(r))
        rows = con.execute("SELECT id, path, fresh FROM items").fetchall()
        changed = get_libraries() != libs
        gone = set()
        for r in rows:
            if r["path"] in seen or changed or any(r["path"].startswith(f + "/") for f in unread):
                continue
            # (se il percorso e' cambiato proprio adesso, il titolo c'e' ancora: vedi auto_relocate)
            con.execute("DELETE FROM items WHERE id=? AND path=?", (r["id"], r["path"]))
            gone.add(os.path.basename(r["path"]).lower())
            (IMG / f"thumb_{r['id']}.jpg").unlink(missing_ok=True)
        # Un file con lo stesso nome di uno sparito e' stato solo spostato: non e' una novita'
        con.executemany("UPDATE items SET fresh=0 WHERE id=?",
                        [(r["id"],) for r in rows if r["fresh"] and os.path.basename(r["path"]).lower() in gone])
        con.execute("DELETE FROM shows WHERE id NOT IN "
                    "(SELECT DISTINCT show_id FROM items WHERE show_id IS NOT NULL)")
        con.execute("DELETE FROM aliases WHERE show_id NOT IN (SELECT id FROM shows)")
        mark_pieces(con)
        con.commit()

        problem = ask_tmdb(fetch_cards)       # per prime le locandine, che si vedono
        try:                                  # (gli avvisi partono qui, senza aspettare i lavori lunghi che seguono)
            announce_new()
            remember_titles()
        except Exception as ex:
            print("Notifiche dei titoli nuovi non preparate:", repr(ex), flush=True)
        read_files()                          # su un disco lento puo' volerci mezzo secondo a file
        state["message"] = problem or ask_tmdb(fetch_episodes)
    except Exception as ex:
        state["message"] = f"Errore scansione: {ex}"
        print("Scan error:", repr(ex), flush=True)
    finally:
        con.close()
        state["last_scan"] = time.time()
        again = state.pop("again", False)
        state["scanning"] = again
        scan_lock.release()
        if again:   # nel frattempo sono cambiate le cartelle: si ricontrolla subito
            threading.Thread(target=scan, daemon=True).start()


def scan_async():
    if state["scanning"]:
        state["again"] = True
    else:
        state["scanning"] = True
    threading.Thread(target=scan, daemon=True).start()


# ---- Dischi spostati e video nuovi -------------------------------------------------

def auto_relocate():
    """Su un altro PC il disco puo' avere un'altra lettera: se una cartella della
    libreria non c'e' piu' ma la stessa cartella (stesso percorso, e dentro almeno
    uno dei video gia' in catalogo) sta su un altro disco, il percorso viene
    aggiornato da solo. Schede, visti e punti di ripresa restano."""
    con = db()
    try:
        # Prima si guardano i dischi, poi si prende config_lock: un disco che dorme ci mette secondi, e
        # intanto aspetterebbe ogni richiesta
        moved = {}
        for old in [p for lib in get_libraries() for p in lib["folders"]]:
            new = None if has_content(Path(old)) else moved_folder(old)
            if not new:
                continue
            sample = [r["path"] for r in con.execute(
                "SELECT path FROM items WHERE substr(path, 1, ?) = ? LIMIT 8", (len(old) + 1, old + "/"))]
            if not sample or any(os.path.isfile(new + p[len(old):]) for p in sample):
                moved[old] = new
        if not moved:
            return
        with config_lock:
            taken = {p for lib in config["libraries"] for p in lib["folders"]}
            for lib in config["libraries"]:
                for n, old in enumerate(lib["folders"]):
                    new = moved.get(old)
                    if not new or new in taken:
                        continue
                    con.execute("UPDATE OR REPLACE items SET path = ? || substr(path, ?) "
                                "WHERE substr(path, 1, ?) = ?",
                                (new, len(old) + 1, len(old) + 1, old + "/"))
                    lib["folders"][n] = new
                    taken.add(new)
                    print(f"Percorso aggiornato: {display_path(old)} -> {display_path(new)}", flush=True)
            con.commit()
            save_config()
    finally:
        con.close()


def drives_loop():
    """Segue i dischi del computer: quando se ne collega o stacca uno, le cartelle
    che si erano spostate (altra lettera, altro computer) si riallineano e le
    raccolte si rileggono subito, senza aspettare il controllo periodico."""
    seen = None
    while True:
        time.sleep(15)
        try:
            now = {str(d) for d in drive_roots() if has_content(d)}
            if seen is not None and now != seen:
                print("Dischi cambiati:", ", ".join(sorted(display_path(d) for d in now)) or "nessuno", flush=True)
                auto_relocate()
                scan_async()
            seen = now
        except Exception as ex:
            print("Controllo dischi non riuscito:", repr(ex), flush=True)


# Ogni quanti secondi si guarda se nelle raccolte sono comparsi video nuovi (0 = mai:
# solo il controllo completo ogni SCAN_INTERVAL_MIN). Vedi watch_loop.
WATCH_INTERVAL_SEC = int(os.environ.get("WATCH_INTERVAL_SEC", "60") or 0)


def new_videos():
    """I video nelle cartelle delle raccolte che la libreria non ha ancora, con
    dimensione e data di modifica (per capire se si stanno ancora copiando)."""
    roots = [Path(p) for lib in get_libraries() for p in lib["folders"]]
    every_root = {str(r) for r in roots}
    con = db(raw=True)
    try:
        known = {r[0] for r in con.execute("SELECT path FROM items")}
    finally:
        con.close()
    out = {}
    for root in roots:
        if not root.is_dir():
            continue
        for p in walk_videos(root, every_root - {str(root)}):
            sp = str(p)
            if sp not in known:
                try:
                    st = p.stat()
                except OSError:
                    continue
                out[sp] = (st.st_size, st.st_mtime)
    return out


def watch_loop():
    """Si accorge in fretta dei video nuovi (e quindi li avvisa presto sul telefono),
    senza aspettare il controllo completo ogni SCAN_INTERVAL_MIN. Ogni minuto
    rilegge solo l'elenco dei file; quando ne compare uno nuovo e ha smesso di
    crescere (stessa dimensione e data del giro prima: copia o download finiti)
    parte la lettura delle raccolte. Un file che la lettura non riesce a prendere
    non la fa ripartire all'infinito: al massimo WATCH_TRIES volte. Allo stesso giro
    si riprovano i file rovinati: quello sostituito torna buono in un minuto."""
    WATCH_TRIES = 3
    prev, tries = {}, {}
    time.sleep(90)                    # all'avvio la lettura completa la fa gia' scan_loop
    while True:
        time.sleep(WATCH_INTERVAL_SEC)
        try:
            now = new_videos()
            ready = [p for p, sig in now.items()
                     if prev.get(p) == sig and not copying(p, sig[1])
                     and tries.get(p, 0) < WATCH_TRIES]
            prev = now
            tries = {p: n for p, n in tries.items() if p in now}
            if ready and not state["scanning"]:
                for p in ready:
                    tries[p] = tries.get(p, 0) + 1
                print(f"Video nuovi nelle raccolte: {len(ready)}, li leggo", flush=True)
                scan_async()
            read_broken()
        except Exception as ex:
            print("Controllo dei video nuovi non riuscito:", repr(ex), flush=True)


# ---- Voti di IMDb ------------------------------------------------------------------
IMDB_RATINGS_URL = "https://datasets.imdbws.com/title.ratings.tsv.gz"


def imdb_ratings(force=False):
    """Voti IMDb dei titoli in catalogo. IMDb non ha un'API gratuita, ma pubblica
    ogni giorno un file con tutti i voti (title.ratings.tsv.gz, circa 8 MB, uso
    personale): si scarica al massimo una volta al giorno (prima, se ci sono titoli
    nuovi ancora senza voto, ogni 6 ore) e si tengono solo i titoli che ci sono qui."""
    con = db()
    try:
        want = {}
        for table in ("items", "shows"):
            for r in con.execute(f"SELECT id, imdb_id, imdb_rating FROM {table} WHERE imdb_id LIKE 'tt%'"):
                want.setdefault(r["imdb_id"], []).append((table, r["id"], r["imdb_rating"]))
        if not want:
            return
        last = float(config.get("imdb_ratings_at") or 0)
        fresh = any(v[2] is None for refs in want.values() for v in refs)
        if not force and time.time() - last < (6 if fresh else 24) * 3600:
            return
        found = {}
        req = urllib.request.Request(IMDB_RATINGS_URL, headers={"User-Agent": "media-server"})
        with urllib.request.urlopen(req, timeout=60) as r, gzip.GzipFile(fileobj=r) as gz:
            for line in io.TextIOWrapper(gz, "utf-8"):
                tconst, _, rest = line.partition("\t")
                if tconst in want:
                    rating, _, votes = rest.strip().partition("\t")
                    try:
                        found[tconst] = (float(rating), int(votes))
                    except ValueError:
                        pass
        for tconst, refs in want.items():
            rating, votes = found.get(tconst, (0, 0))   # 0: IMDb non ha ancora voti per questo titolo
            for table, row_id, _ in refs:
                con.execute(f"UPDATE {table} SET imdb_rating=?, imdb_votes=? WHERE id=?", (rating, votes, row_id))
        con.commit()
        print(f"Voti IMDb aggiornati: {len(found)} titoli su {len(want)}", flush=True)
    finally:
        con.close()
    with config_lock:
        config["imdb_ratings_at"] = time.time()
        save_config()


# ---- Chiavi comuni (TMDB e sottotitoli) --------------------------------------------

def tmdb_shared_refresh():
    """La chiave TMDB comune dal servizio account (GET /server/tmdb, con la credenziale
    del server): chi installa un server ha subito locandine e schede, senza crearsi un
    account su themoviedb.org. Una chiave propria (Impostazioni) resta prima."""
    cred = server_cred()
    if not cred:
        return
    try:
        res = accounts.call("GET", "/server/tmdb", None, cred["secret"], 8)
    except Exception:
        return
    key = str(res.get("key") or "")
    if not re.fullmatch(r"[0-9a-f]{32}", key):
        key = ""
    subs_shared_store(res)
    with config_lock:
        if (config.get("tmdb_shared") or "") == key:
            return
        if key:
            config["tmdb_shared"] = key
        else:
            config.pop("tmdb_shared", None)
        save_config()
    if key:
        scan_async()          # i titoli senza scheda la prendono adesso


def subs_shared_store(res):
    """Chiavi comuni dei sottotitoli da internet (Subdl e OpenSubtitles), arrivate con
    quella TMDB: nessuno deve crearsi un account per scaricare i sottotitoli."""
    changed = False
    with config_lock:
        for name, conf_key in (("subdl", "subdl_shared"), ("opensubtitles", "os_shared")):
            v = str(res.get(name) or "").strip()
            if not re.fullmatch(r"[A-Za-z0-9_\-]{8,128}", v):
                v = ""
            if (config.get(conf_key) or "") != v:
                changed = True
                if v:
                    config[conf_key] = v
                else:
                    config.pop(conf_key, None)
        if changed:
            save_config()


def tmdb_shared_loop():
    while True:
        tmdb_shared_refresh()
        time.sleep(6 * 3600)


# ---- Il giro di controllo ----------------------------------------------------------
SCAN_INTERVAL_MIN = int(os.environ.get("SCAN_INTERVAL_MIN", "30") or 30)


def scan_loop():
    while True:
        try:
            auto_relocate()
        except Exception as ex:
            print("Aggiornamento percorsi non riuscito:", repr(ex), flush=True)
        scan()
        try:
            imdb_ratings()
        except Exception as ex:   # IMDb non raggiungibile: si riprova al prossimo giro
            print("Voti IMDb non scaricati:", repr(ex), flush=True)
        try:
            extras_fill()
        except Exception as ex:   # TMDB non raggiungibile: si riprova al prossimo giro
            print("Trailer e FRC Meter non scaricati:", repr(ex), flush=True)
        try:
            reread()
        except Exception as ex:
            print("File del catalogo non riletti:", repr(ex), flush=True)
        time.sleep(max(1, SCAN_INTERVAL_MIN) * 60)
