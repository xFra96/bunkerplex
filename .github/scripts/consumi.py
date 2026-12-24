"""Quanto si usa del piano gratis di Cloudflare nelle ultime 24 ore: chiamate al servizio account, righe del
database, tempo di calcolo; e quanto e' pieno il database. Oltre il limite di un giorno il servizio si ferma
fino alla mezzanotte UTC, per tutti; a database pieno non si salva piu' niente. Gira alla fine di «Pubblica
il Worker», col suo CLOUDFLARE_API_TOKEN."""
import json
import os
import tomllib
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

CONF = tomllib.loads((Path(__file__).parents[2] / "cloud/wrangler.toml").read_text(encoding="utf-8"))
DB = CONF["d1_databases"][0]["database_id"]
CALLS, READ, WRITTEN, CPU = 100_000, 5_000_000, 100_000, 10          # i limiti: al giorno, e ms a chiamata
SIZE = 500_000_000                                                   # e byte del database


def cloudflare(path, data=None):
    """Una chiamata all'API di Cloudflare: la risposta intera."""
    req = urllib.request.Request("https://api.cloudflare.com/client/v4/" + path, data=json.dumps(data).encode() if data else None, headers={
        "Authorization": "Bearer " + os.environ["CLOUDFLARE_API_TOKEN"], "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.load(r)


def ask(what):
    """Una lettura dall'API GraphQL di Cloudflare: le righe, o [] (e dice perche')."""
    now = datetime.now(timezone.utc)
    since, until = ((now - timedelta(days=d)).strftime("%Y-%m-%dT%H:%M:%SZ") for d in (1, 0))
    query = "{viewer{accounts(filter:{accountTag:%s}){rows:%s}}}" % (
        json.dumps(CONF["account_id"]), what.replace("SINCE", json.dumps(since)).replace("UNTIL", json.dumps(until)))
    res = cloudflare("graphql", {"query": query})
    if res.get("errors"):
        print("Non leggibile:", "; ".join(e.get("message", "") for e in res["errors"])[:300])
        return []
    return res["data"]["viewer"]["accounts"][0]["rows"]


def main():
    print("Del limite di un giorno, nelle ultime 24 ore:")
    for r in ask('workersInvocationsAdaptive(limit:1,filter:{scriptName:%s,datetime_geq:SINCE,datetime_leq:UNTIL})'
                 '{sum{requests errors} quantiles{cpuTimeP50 cpuTimeP99}}' % json.dumps(CONF["name"])):
        print(f"  chiamate       {r['sum']['requests'] / CALLS:7.1%}   finite male {r['sum']['errors'] / max(1, r['sum']['requests']):.2%}")
        print(f"  tempo di calcolo: di solito {r['quantiles']['cpuTimeP50'] / 1000:.1f} ms, quasi mai oltre "
              f"{r['quantiles']['cpuTimeP99'] / 1000:.1f} (limite {CPU})")
    print("  ora per ora (UTC): chiamate, e tempo di calcolo di meta', tre quarti, 9 su 10, 99 su 100:")
    for r in ask('workersInvocationsAdaptive(limit:30,orderBy:[datetimeHour_ASC],filter:{scriptName:%s,datetime_geq:SINCE,datetime_leq:UNTIL})'
                 '{sum{requests errors} quantiles{cpuTimeP50 cpuTimeP75 cpuTimeP90 cpuTimeP99} dimensions{datetimeHour}}' % json.dumps(CONF["name"])):
        cpu = " ".join(f"{r['quantiles'][k] / 1000:6.1f}" for k in ("cpuTimeP50", "cpuTimeP75", "cpuTimeP90", "cpuTimeP99"))
        print(f"    {r['dimensions']['datetimeHour'][11:13]}  {r['sum']['requests'] / CALLS:6.2%} {cpu}")
    for r in ask('d1AnalyticsAdaptiveGroups(limit:1,filter:{databaseId:%s,datetimeHour_geq:SINCE,datetimeHour_leq:UNTIL})'
                 '{sum{rowsRead rowsWritten}}' % json.dumps(DB)):
        print(f"  righe lette    {r['sum']['rowsRead'] / READ:7.1%}\n  righe scritte  {r['sum']['rowsWritten'] / WRITTEN:7.1%}")
    for title, order in (("leggono", "rowsRead"), ("scrivono", "rowsWritten")):
        print(f"Le domande che {title} di piu':")
        for r in ask('d1QueriesAdaptiveGroups(limit:12,orderBy:[sum_%s_DESC],filter:{databaseId:%s,datetimeHour_geq:SINCE,datetimeHour_leq:UNTIL})'
                     '{sum{rowsRead rowsWritten} dimensions{query}}' % (order, json.dumps(DB))):
            print(f"  lette {r['sum']['rowsRead'] / READ:6.2%}  scritte {r['sum']['rowsWritten'] / WRITTEN:6.2%}  {' '.join(r['dimensions']['query'].split())[:120]}")
    db = cloudflare(f"accounts/{CONF['account_id']}/d1/database/{DB}")["result"]
    print(f"Database pieno al {db['file_size'] / SIZE:.1%}, in {db.get('running_in_region')}")


if __name__ == "__main__":
    main()
