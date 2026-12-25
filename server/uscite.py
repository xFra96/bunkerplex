"""Avvisi per gli episodi e i film delle saghe appena usciti."""
import datetime
import json
import time
import urllib.error

from base import config, config_lock, DAY, db, save_config
from utenti import pc_name, tmdb_key
from schede import saga_name, tmdb
from notifiche import _names, notice_link, queue_notice

# Due volte al giorno si chiede a TMDB (chiave comune) cosa e' uscito per le serie
# delle raccolte e per le saghe di cui c'e' almeno un film: un episodio andato in
# onda negli ultimi giorni che sul server non c'e' ancora, un film della saga
# uscito, o un film nuovo appena annunciato. L'avviso va al padrone della raccolta
# (tipo 'releases'), una volta sola per ogni episodio o film (release_alerts).
# Il primo giro su un server non avvisa: segna soltanto quello che c'e' gia'.
RELEASES_EVERY = 12 * 3600
RELEASES_WINDOW = 7              # giorni: uscite piu' vecchie non sono piu' novita'
RELEASES_SAGA_EVERY = 2 * DAY    # ogni quanto si rilegge l'elenco dei film di una saga
RELEASES_MAX = 5                 # avvisi al massimo per account a ogni giro
SHOW_DONE = ("Ended", "Canceled")


def _rel_date(s):
    try:
        return datetime.date.fromisoformat((s or "")[:10])
    except ValueError:
        return None


def _rel_when(d, today):
    days = (today - d).days
    if days == 0:
        return "oggi"
    if days == 1:
        return "ieri"
    if days < 0:
        return f"il {d.day}/{d.month}/{d.year}"
    return f"il {d.day}/{d.month}"


def _rel_known(con, k):
    return bool(con.execute("SELECT 1 FROM release_alerts WHERE k=?", (k,)).fetchone())


def _rel_new(con, new, k):
    """True se l'uscita non si era mai vista: va in `new`, le uscite da segnare."""
    if k in new or _rel_known(con, k):
        return False
    new[k] = time.time()
    return True


# Le due ricerche chiedono a TMDB un titolo per volta e non scrivono niente: ci pensa releases_check, in un colpo solo
# alla fine. Con una scrittura aperta a ogni attesa, chi segna un film visto aspetterebbe la fine del giro; e se la
# rete cade a meta' non resta segnata come detta un'uscita che nessuno ha saputo.

def releases_shows(con, owners, today, notify, new):
    """Episodi usciti da poco, per serie ancora in corso. Risposta: [(uid, nome, titolo, testo, pagina)] e le schede
    da aggiornare."""
    out, seen = [], []
    rows = con.execute(
        "SELECT s.id, s.title, s.tmdb_id, s.library_id FROM shows s WHERE s.tmdb_id IS NOT NULL "
        "AND (s.status IS NULL OR s.status NOT IN (?, ?)) "
        "AND EXISTS(SELECT 1 FROM items i WHERE i.show_id = s.id)", SHOW_DONE).fetchall()
    for s in rows:
        uid = owners.get(s["library_id"])
        if uid is None:
            continue
        try:
            m = tmdb(f"/tv/{s['tmdb_id']}")
        except urllib.error.HTTPError:
            continue
        seen.append((m.get("status") or None, (m.get("next_episode_to_air") or {}).get("air_date") or None,
                     m.get("last_air_date") or None, s["id"]))
        last = m.get("last_episode_to_air") or {}
        d = _rel_date(last.get("air_date"))
        if not d or (today - d).days > RELEASES_WINDOW or (today - d).days < 0:
            continue
        season = last.get("season_number")
        if season is None:
            continue
        if _rel_known(con, f"tv:{s['tmdb_id']}:{season}:{last.get('episode_number')}"):
            continue                 # gia' visto a un giro di prima
        try:
            eps = tmdb(f"/tv/{s['tmdb_id']}/season/{season}").get("episodes") or []
        except urllib.error.HTTPError:
            eps = [last]
        have = {r["episode"] for r in con.execute(
            "SELECT episode FROM items WHERE show_id=? AND season=?", (s["id"], season))}
        fresh = []
        for e in eps:
            ed = _rel_date(e.get("air_date"))
            n = e.get("episode_number")
            if not ed or n is None or not 0 <= (today - ed).days <= RELEASES_WINDOW:
                continue
            if not _rel_new(con, new, f"tv:{s['tmdb_id']}:{season}:{n}") or n in have:
                continue
            fresh.append((n, e.get("name") or "", ed))
        if not fresh or not notify:
            continue
        fresh.sort()
        name = s["title"] or m.get("name") or ""
        whole = len(fresh) > 2 and fresh[0][0] == 1 and len(fresh) == len(eps)
        if whole:
            title = f"{name}: è uscita la stagione {season}"
            text = f"{len(fresh)} episodi, usciti {_rel_when(fresh[-1][2], today)}"
        elif len(fresh) == 1:
            n, ename, ed = fresh[0]
            title = f"{name}: nuovo episodio uscito"
            text = f"Stagione {season}, episodio {n}" + (f" «{ename}»" if ename and not ename.lower().startswith("episodio") else "") \
                + f", uscito {_rel_when(ed, today)}"
        else:
            title = f"{name}: {len(fresh)} nuovi episodi usciti"
            text = f"Stagione {season}, episodi {fresh[0][0]}–{fresh[-1][0]}"
        out.append((uid, name, title, text, f"#/show/{s['id']}?season={season}"))
    return out, seen


def releases_sagas(con, owners, today, notify, new):
    """Lo stesso per i film delle saghe usciti da poco o appena annunciati, che sul server non ci sono."""
    out, seen = [], []
    rows = con.execute(
        "SELECT c.id, c.name, c.parts, c.updated, MIN(i.library_id) lib FROM collections c "
        "JOIN items i ON i.collection_id = c.id AND i.kind = 'movie' GROUP BY c.id").fetchall()
    for c in rows:
        uid = owners.get(c["lib"])
        if uid is None or time.time() - (c["updated"] or 0) < RELEASES_SAGA_EVERY:
            continue
        try:
            full = tmdb(f"/collection/{c['id']}")
        except urllib.error.HTTPError:
            continue
        try:
            old = {p["id"] for p in json.loads(c["parts"] or "[]")}
        except (ValueError, TypeError, KeyError):
            old = set()
        parts = sorted(({"id": p["id"], "title": p.get("title") or "", "date": p.get("release_date") or ""}
                        for p in full.get("parts", [])), key=lambda p: (p["date"] or "9999", p["title"]))
        if not parts:
            continue
        seen.append((json.dumps(parts, ensure_ascii=False), time.time(), c["id"]))
        have = {r["tmdb_id"] for r in con.execute(
            "SELECT tmdb_id FROM items WHERE kind='movie' AND tmdb_id IS NOT NULL AND collection_id=?", (c["id"],))}
        saga = saga_name(full.get("name") or c["name"] or "")
        for p in parts:
            if p["id"] in have:
                continue
            d = _rel_date(p["date"])
            if d and 0 <= (today - d).days <= RELEASES_WINDOW:
                if _rel_new(con, new, f"movie:{p['id']}:out") and notify:
                    out.append((uid, p["title"], f"Nuovo film della saga «{saga}»",
                                f"«{p['title']}» è uscito {_rel_when(d, today)}", f"#/saga/{c['id']}"))
            elif old and p["id"] not in old and (not d or d > today):
                if _rel_new(con, new, f"movie:{p['id']}:new") and notify:
                    out.append((uid, p["title"], f"Nuovo film annunciato nella saga «{saga}»",
                                f"«{p['title']}»" + (f", esce {_rel_when(d, today)}" if d else ""), f"#/saga/{c['id']}"))
    return out, seen


def releases_check(notify=True):
    if not tmdb_key():
        return 0
    with config_lock:
        owners = {lib["id"]: lib.get("owner") for lib in config.get("libraries") or []}
    today = datetime.date.today()
    con, new = db(raw=True), {}
    try:
        episodes, shows = releases_shows(con, owners, today, notify, new)
        movies, sagas = releases_sagas(con, owners, today, notify, new)
        con.executemany("UPDATE shows SET status=?, next_air=?, last_air=? WHERE id=?", shows)
        con.executemany("UPDATE collections SET parts=?, updated=? WHERE id=?", sagas)
        con.executemany("INSERT OR IGNORE INTO release_alerts(k, t) VALUES(?, ?)", new.items())
        con.execute("DELETE FROM release_alerts WHERE t < ?", (time.time() - 400 * DAY,))
        con.commit()
    finally:
        con.close()
    found = episodes + movies
    where = pc_name()
    per_owner = {}
    for uid, name, title, text, route in found:
        per_owner.setdefault(uid, []).append((name, title, text, route))
    for uid, news in per_owner.items():
        if len(news) > RELEASES_MAX:
            rest = news[RELEASES_MAX - 1:]
            news = news[:RELEASES_MAX - 1] + [("", f"Altre {len(rest)} uscite nuove", _names([n for n, _, _, _ in rest]), "#/home")]
        for _, title, text, route in news:
            queue_notice(uid, {"kind": "releases", "title": title,
                               "body": f"{text} · non ancora su {where}", "link": notice_link(route)})
    return len(found)


def releases_loop():
    time.sleep(15 * 60)          # dopo la prima lettura delle raccolte e delle schede
    while True:
        wait = RELEASES_EVERY
        try:
            first = not config.get("releases_seeded")
            releases_check(notify=not first)
            if first:
                with config_lock:
                    config["releases_seeded"] = True
                    save_config()
        except Exception as ex:
            print("Uscite nuove:", ex, flush=True)
            wait = 3600                  # la rete era caduta: si rifa' tra poco
        time.sleep(wait)
