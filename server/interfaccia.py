"""L'interfaccia: app.js, un programma solo per il browser, scritto in piu' file (cartella web/).

Ogni file e' un'area. Stanno tutti dentro la stessa funzione: quello che e' dichiarato in uno si usa
anche negli altri, e l'ordine conta solo per le righe che si eseguono all'apertura.
Il server li unisce da se' (/app.js in app.py). Per il servizio account e per i controlli:
    python3 server/interfaccia.py server/static/app.js"""
import sys
from pathlib import Path

WEB = Path(__file__).parent / "web"
PARTS = (
    "base",             # gli elementi della pagina, che dispositivo e', le icone
    "account",          # chi e' entrato, le preferenze, la pagina dell'account
    "accesso",          # le pagine d'ingresso, le schede dei server, il codice in due passaggi
    "dispositivo",      # l'aspetto su questo dispositivo: da TV, animazioni, locandine
    "centrale",         # PWA centrale: servizio account, scelta e apertura del server
    "raggiungere",      # da casa o da Internet: dove risponde un server, e ritrovarlo
    "collegare",        # la TV col codice, un server nuovo, l'aspetto dei propri server
    "sicurezza",        # Google, verifica in due passaggi, impronta
    "centrale-azioni",  # i pulsanti della PWA centrale
    "utilita",          # le richieste al server, le pagine gia' viste, testi e numeri
    "schede",           # le raccolte nel menu, le schede dei titoli
    "home",
    "raccolta",         # una raccolta, coi filtri
    "cartelle",         # creare una raccolta, scegliere le sue cartelle, ritrovarle se si spostano
    "titolo",           # la pagina di un film o di un episodio, le liste
    "serie",            # la pagina di una serie: stagioni ed episodi
    "correggere",       # la scheda sbagliata di un titolo, la locandina
    "trasmetti",
    "insieme",          # Guardare insieme
    "richieste",        # richieste, saghe, Da vedere
    "cerca",            # ricerca, «Cosa guardo?», voce
    "impostazioni",     # le aree delle impostazioni
    "app-tv",           # installare l'app sulle TV dal PC
    "app-telefono",     # l'app sul telefono, l'app giusta per ogni dispositivo
    "notifiche",        # le notifiche sui dispositivi
    "amministrazione",
    "condivisione",
    "riproduzione",     # prima del player: quale file, che cosa legge il dispositivo
    "avplay",           # il lettore delle TV Samsung
    "anticipo",         # un video pronto prima del Play
    "player",
    "finestre",         # le finestre di scelta
    "aggiornamenti",    # dell'app e del server
    "pagina-server",    # il server aperto nel browser del PC
    "azioni",           # un pulsante premuto (data-act)
    "frecce",           # il telecomando e la tastiera
    "persone",          # statistiche, utenti, profili pubblici
    "indirizzi",        # quale pagina per ogni #/indirizzo
    "profili",          # «Chi guarda?»
    "primo-avvio",      # collegare un server all'account, le prime raccolte
    "disegno",          # si disegna la pagina; un'interfaccia nuova
    "attivita",         # in alto a destra: campanella, utenti, server
    "avvio",
)
# Il player e' una funzione sola, startPlayer: questi (cartella web/player/) ci stanno dentro, dove player.js dice «//@player»
PLAYER = (
    "qualita",          # quale file arriva, e a che risoluzione
    "barra",            # il tempo, la barra, i simboli
    "sottotitoli",
    "flusso",           # aprire il video, saltare, riaprirlo quando si ferma
    "sigla",            # sigla, riassunto, titoli di coda, episodio dopo
    "comandi",          # dito, mouse, tastiera, telecomando
    "menu",             # «Opzioni»
)
HEAD = """/* BunkerPlex - interfaccia. Pensata per il telecomando (frecce + OK + Indietro)
   ma funziona anche con mouse e tastiera dal PC. */
(function () {
'use strict';

"""


def app_js():
    def files(names, folder=WEB):
        return "\n".join((folder / f"{name}.js").read_text("utf-8") for name in names)
    return HEAD + files(PARTS).replace("  //@player\n", files(PLAYER, WEB / "player")) + "})();\n"


if __name__ == "__main__":
    Path(sys.argv[1]).write_text(app_js(), "utf-8")
