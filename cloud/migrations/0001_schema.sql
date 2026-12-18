-- Database del servizio account (Cloudflare D1): migrazione di partenza.
-- E' lo schema del database vero al 18/12/2026 (letto da D1): ogni CREATE ha IF NOT EXISTS,
-- quindi sul database di produzione non cambia niente.
-- Le modifiche dopo: un file nuovo in questa cartella (0002_..., 0003_...), mai cambiare
-- uno gia' applicato. Le applica il giro «Pubblica il Worker» (wrangler d1 migrations apply)
-- prima di pubblicare; le prove del Worker le applicano tutte a un database vuoto.

CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY,
  username TEXT UNIQUE COLLATE NOCASE NOT NULL,
  salt TEXT NOT NULL,
  hash TEXT NOT NULL,
  must_change INTEGER NOT NULL DEFAULT 1,
  admin INTEGER NOT NULL DEFAULT 0,
  created REAL NOT NULL,
  fails INTEGER NOT NULL DEFAULT 0,
  locked_until REAL NOT NULL DEFAULT 0,
  google_sub TEXT,                   -- account Google collegato («Entra con Google»)
  google_email TEXT,                 -- la sua email (o quella indicata dall'amministratore)
  no_password INTEGER NOT NULL DEFAULT 0, -- 1 = entra solo con Google
  email TEXT,                        -- per entrare con email e password (al posto del nome utente)
  disabled INTEGER NOT NULL DEFAULT 0, -- 1 = disattivato dall'amministratore: non entra da nessuna parte
  totp_secret TEXT,                  -- verifica in due passaggi: segreto dell'app (base32)
  totp_on INTEGER NOT NULL DEFAULT 0, -- 1 = dopo la password serve il codice dell'app
  totp_step INTEGER NOT NULL DEFAULT 0, -- ultimo passo di 30 secondi usato (lo stesso codice non vale due volte)
  share_activity INTEGER NOT NULL DEFAULT 1 -- 0 = gli amici non vedono cosa sta guardando
);
CREATE UNIQUE INDEX IF NOT EXISTS users_google ON users(google_sub);

-- Un gettone per ogni server BunkerPlex o app collegati all'account (si salva solo l'impronta).
-- device: nome del dispositivo (il server usa il suo nome, l'app «Telefono ...»).
CREATE TABLE IF NOT EXISTS sessions(
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  device TEXT,
  created REAL NOT NULL,
  last_seen REAL NOT NULL,           -- dopo 180 giorni senza usarla scade
  kind TEXT,                         -- server / pwa / tv / app / browser (NULL = di prima)
  reauth REAL                        -- fino a quando ha confermato che e' lei (password, 2FA)
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);

-- Impostazioni dell'account: un valore per chiave, vince il piu' recente.
CREATE TABLE IF NOT EXISTS settings(
  user_id INTEGER NOT NULL,
  k TEXT NOT NULL,
  v TEXT,
  t REAL NOT NULL,
  PRIMARY KEY(user_id, k)
);

-- Visti, punti di ripresa e "La mia lista", per titolo TMDB (uguali su tutti i server).
-- rev: contatore del server, per scaricare solo le novita'.
CREATE TABLE IF NOT EXISTS state(
  user_id INTEGER NOT NULL,
  k TEXT NOT NULL,
  pos REAL NOT NULL DEFAULT 0,
  w INTEGER NOT NULL DEFAULT 0,
  fav REAL NOT NULL DEFAULT 0,
  lp REAL NOT NULL DEFAULT 0,
  t REAL NOT NULL,
  rev INTEGER NOT NULL,
  PRIMARY KEY(user_id, k)
);
CREATE INDEX IF NOT EXISTS state_rev ON state(user_id, rev);

-- Amici: amicizie tra account (a ha chiesto a b; 'pending' finche' b non accetta, poi 'ok').
CREATE TABLE IF NOT EXISTS friends(
  a INTEGER NOT NULL,
  b INTEGER NOT NULL,
  status TEXT NOT NULL,
  t REAL NOT NULL,
  PRIMARY KEY(a, b)
);
CREATE INDEX IF NOT EXISTS friends_b ON friends(b);

-- I server che condividono, per account: indirizzo per gli amici e impronta del certificato.
CREATE TABLE IF NOT EXISTS servers(
  user_id INTEGER NOT NULL,
  sid TEXT NOT NULL,
  name TEXT,
  url TEXT NOT NULL,
  lan TEXT,                          -- indirizzo nella rete di casa (si prova per primo)
  public TEXT NOT NULL DEFAULT '',   -- indirizzo pubblico (Tailscale Funnel), per la PWA fuori casa
  ip TEXT NOT NULL DEFAULT '',       -- rete (IP pubblico) da cui arriva la presenza: «in casa» per chi e' li'
  friends INTEGER NOT NULL DEFAULT 1, -- 0 = solo per gli altri PC dello stesso account
  pin TEXT NOT NULL,
  t REAL NOT NULL,
  token_hash TEXT,                   -- sessione del PC che l'ha registrato: solo lui lo aggiorna
  PRIMARY KEY(user_id, sid)
);

-- Credenziale di ogni server (si salva l'impronta del segreto): con questa il server
-- manda presenza e indirizzi (/server/heartbeat). owner_id = account del proprietario.
CREATE TABLE IF NOT EXISTS server_creds(
  sid TEXT PRIMARY KEY,
  owner_id INTEGER NOT NULL,
  secret_hash TEXT NOT NULL,
  name TEXT,
  version TEXT,
  created REAL NOT NULL,
  last_seen REAL NOT NULL DEFAULT 0, -- ultima presenza: acceso se recente (10 minuti)
  secure_port INTEGER NOT NULL DEFAULT 0, -- porta https con certificato valido (0 = non ancora)
  machine TEXT,                      -- impronta della macchina: reinstallando sullo stesso PC si propone di sostituire
  build TEXT                         -- programma installato: "<release> <commit>" (es. "3.42.1 50346bb")
);
CREATE INDEX IF NOT EXISTS server_creds_owner ON server_creds(owner_id);

-- Cedere un server: richieste con il link mandato all'email del proprietario (24 ore)
-- e server ceduti (alla prima chiamata il server riceve 410 e torna all'adozione)
CREATE TABLE IF NOT EXISTS server_releases(
  token_hash TEXT PRIMARY KEY,
  sid TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  exp REAL NOT NULL,
  sent REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS server_released(
  sid TEXT PRIMARY KEY,
  at REAL NOT NULL
);

-- Collegamento di un server nuovo all'account con un codice (come plex.tv/claim): 15 minuti.
-- Il server chiede il codice (poll_hash = impronta del suo segreto), il proprietario lo conferma
-- (user_id, target = sid finale, anche quello di un server sostituito), il server prende la credenziale.
CREATE TABLE IF NOT EXISTS claims(
  code TEXT PRIMARY KEY,
  sid TEXT NOT NULL,
  machine TEXT,
  name TEXT,
  version TEXT,
  poll_hash TEXT NOT NULL,
  user_id INTEGER,
  target TEXT,
  secret TEXT,                       -- la credenziale, finche' il server non la ritira
  exp REAL NOT NULL,
  pc TEXT                            -- segno del browser del PC che ha mostrato il QR: entra da solo
);

-- Profili dell'account («Chi guarda?»): main = 1 per il principale (id 0 nelle API).
CREATE TABLE IF NOT EXISTS profiles(
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL,
  main INTEGER NOT NULL DEFAULT 0,
  name TEXT,
  avatar TEXT,
  color TEXT,
  pin_hash TEXT,                     -- PIN di 4 cifre (impronta)
  pin_fails INTEGER NOT NULL DEFAULT 0,
  pin_locked REAL NOT NULL DEFAULT 0,
  created REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS profiles_user ON profiles(user_id);

-- Visti, ripresa e lista dei profili aggiunti (il principale resta in state).
CREATE TABLE IF NOT EXISTS pstate(
  user_id INTEGER NOT NULL,
  pid INTEGER NOT NULL,
  k TEXT NOT NULL,
  pos REAL NOT NULL DEFAULT 0,
  w INTEGER NOT NULL DEFAULT 0,
  fav REAL NOT NULL DEFAULT 0,
  lp REAL NOT NULL DEFAULT 0,
  t REAL NOT NULL,
  rev INTEGER NOT NULL,
  PRIMARY KEY(user_id, pid, k)
);
CREATE INDEX IF NOT EXISTS pstate_rev ON pstate(user_id, pid, rev);

-- Nomi DNS dei server: <ip-con-trattini>.<sid>.<SERVER_DOMAIN> -> indirizzo di casa.
CREATE TABLE IF NOT EXISTS server_dns(
  name TEXT PRIMARY KEY,
  sid TEXT NOT NULL,
  ip TEXT NOT NULL,
  record_id TEXT NOT NULL,           -- id del record su Cloudflare
  t REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS server_dns_sid ON server_dns(sid);

-- Richieste di certificato in corso (ACME, verifica DNS-01): una per server, 30 minuti.
CREATE TABLE IF NOT EXISTS cert_orders(
  sid TEXT PRIMARY KEY,
  order_url TEXT NOT NULL,
  authz_url TEXT NOT NULL,
  chall_url TEXT,
  finalize_url TEXT NOT NULL,
  txt_id TEXT,                       -- record TXT _acme-challenge su Cloudflare
  csr TEXT NOT NULL,
  status TEXT NOT NULL,              -- pending / ready / finalizing
  triggered REAL NOT NULL DEFAULT 0,
  created REAL NOT NULL
);

-- Biglietti per entrare dal server di un amico: 5 minuti, una volta sola (si salva l'impronta).
CREATE TABLE IF NOT EXISTS tickets(
  hash TEXT PRIMARY KEY,
  from_user INTEGER NOT NULL,
  to_user INTEGER NOT NULL,
  sid TEXT NOT NULL,
  exp REAL NOT NULL
);

-- Dispositivi nella rete Tailscale di BunkerPlex (al massimo 4 per account): a chi
-- appartengono e come si chiamano. Il Worker la crea anche da solo.
CREATE TABLE IF NOT EXISTS ts_devices(
  host TEXT PRIMARY KEY,             -- nome del dispositivo in Tailscale (bunkerplex-...)
  user_id INTEGER NOT NULL,
  label TEXT,                        -- nome da mostrare (PC, Telefono Pixel 8...)
  kind TEXT,                         -- pc / app
  t REAL NOT NULL
);

-- «Entra con Google» in corso: 10 minuti. code = quello da aprire (/g/<code>), poll_hash =
-- impronta del segreto di chi aspetta. Il Worker la crea anche da solo.
CREATE TABLE IF NOT EXISTS google_flows(
  code TEXT PRIMARY KEY,
  poll_hash TEXT NOT NULL,
  state TEXT,                        -- impronta dello stato mandato a Google
  link_user INTEGER,                 -- collegamento a un account già entrato (NULL = accesso)
  device TEXT,
  kind TEXT,                         -- tv / phone / browser
  user_id INTEGER,                   -- l'account entrato, quando Google ha risposto
  email TEXT,
  error TEXT,
  exp REAL NOT NULL,
  offer_user INTEGER,                -- proposta di collegamento (stessa email, senza Google)
  offer_sub TEXT,
  offer_hash TEXT,
  pkce TEXT,                         -- PKCE del giro con Google (code_verifier)
  nonce TEXT,                        -- nonce che deve tornare nel gettone di Google
  hint TEXT,                         -- email gia' scritta: Google propone quell'account
  back TEXT,                         -- dove tornare dopo (stesso dispositivo)
  seen INTEGER,                      -- 1 = il codice e' stato aperto (sul telefono)
  note TEXT                          -- ultimo tentativo non riuscito (si puo' riprovare)
);

-- «Password dimenticata»: un codice di 6 cifre per email, 15 minuti (si salva l'impronta).
CREATE TABLE IF NOT EXISTS reset_codes(
  user_id INTEGER PRIMARY KEY,
  code_hash TEXT NOT NULL,
  exp REAL NOT NULL,
  tries INTEGER NOT NULL DEFAULT 0,
  sent REAL NOT NULL
);

-- Notifiche (campanella, BP Avvisi, web push).
CREATE TABLE IF NOT EXISTS notices(
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL,
  kind TEXT,
  title TEXT,
  body TEXT,
  t REAL NOT NULL,
  from_user INTEGER,
  read INTEGER NOT NULL DEFAULT 0,    -- 1 = letto
  link TEXT                           -- dove porta toccandolo (noticeLink in worker.js)
);
CREATE INDEX IF NOT EXISTS notices_user ON notices(user_id, id);

-- Dispositivi che ricevono le notifiche (gettone nell'indirizzo, si salva l'impronta).
CREATE TABLE IF NOT EXISTS notice_devices(
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  label TEXT,
  kind TEXT,
  open_url TEXT,
  endpoint TEXT,                     -- web push
  p256dh TEXT,
  auth TEXT,
  created REAL NOT NULL,
  last_seen REAL,
  fcm TEXT                           -- gettone Firebase Cloud Messaging (app Android)
);
CREATE INDEX IF NOT EXISTS notice_devices_user ON notice_devices(user_id);

CREATE TABLE IF NOT EXISTS notice_prefs(
  user_id INTEGER PRIMARY KEY,
  v TEXT
);

-- Le segnalazioni della campanella gia' aperte (JSON: elenco di chiavi), per l'account
CREATE TABLE IF NOT EXISTS notice_seen(
  user_id INTEGER PRIMARY KEY,
  v TEXT
);

-- Salute dei server (avvisi «non risponde», «di nuovo acceso», «disco quasi pieno»):
-- acceso di continuo da up_since; down_sent = avviso di spegnimento mandato (0 = no);
-- disks = ultimo resoconto dei dischi (JSON); disk_low = dischi gia' segnalati.
CREATE TABLE IF NOT EXISTS server_health(
  sid TEXT PRIMARY KEY,
  up_since REAL,
  down_sent REAL NOT NULL DEFAULT 0,
  disks TEXT,
  disk_low TEXT
);

-- Valori del servizio (chiavi VAPID delle web push, chiave dei gettoni d'accesso 'access',
-- account presso Let's Encrypt 'acme').
CREATE TABLE IF NOT EXISTS kv(
  k TEXT PRIMARY KEY,
  v TEXT
);

-- L'aspetto dei server (scelto dal proprietario): un'icona tra poche o un'immagine (data URL).
CREATE TABLE IF NOT EXISTS server_look(
  sid TEXT PRIMARY KEY,
  owner_id INTEGER NOT NULL,
  icon TEXT,
  image TEXT,
  v REAL NOT NULL                    -- quando e' cambiato: entra nell'indirizzo dell'immagine
);

-- Attivazione dal link dell'invito e link per entrare senza password (si salva l'impronta).
CREATE TABLE IF NOT EXISTS activations(user_id INTEGER PRIMARY KEY, token_hash TEXT NOT NULL, exp REAL NOT NULL);
CREATE TABLE IF NOT EXISTS magic_links(user_id INTEGER PRIMARY KEY, token_hash TEXT NOT NULL, exp REAL NOT NULL, sent REAL NOT NULL);

-- La TV entra dal telefono: codice (QR) confermato dalla PWA, la TV ritira il gettone con poll.
CREATE TABLE IF NOT EXISTS tv_links(code TEXT PRIMARY KEY, poll_hash TEXT NOT NULL, device TEXT, user_id INTEGER, exp REAL NOT NULL,
  seen INTEGER);                     -- 1 = il telefono ha aperto il codice

-- Verifica in due passaggi: codici di recupero (impronta, una volta sola) e accessi a meta' (5 minuti)
CREATE TABLE IF NOT EXISTS totp_recovery(user_id INTEGER NOT NULL, code_hash TEXT NOT NULL, PRIMARY KEY(user_id, code_hash));
CREATE TABLE IF NOT EXISTS login_2fa(ticket_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, device TEXT, kind TEXT,
  exp REAL NOT NULL, tries INTEGER NOT NULL DEFAULT 0);
-- «Ricorda questo dispositivo» dopo il codice: 30 giorni senza codice (si salva l'impronta)
CREATE TABLE IF NOT EXISTS totp_trust(hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, label TEXT, created REAL NOT NULL, exp REAL NOT NULL);

-- Cosa sta guardando adesso un account, su un server (lo scrive il server; lo leggono gli amici)
CREATE TABLE IF NOT EXISTS activity(
  user_id INTEGER NOT NULL,
  sid TEXT NOT NULL,
  data TEXT NOT NULL,                -- [{title, kind, show, season, episode, year, paused, position, duration}]
  t REAL NOT NULL,
  PRIMARY KEY(user_id, sid)
);

-- Backup dei server (visti, raccolte, impostazioni: mai i video), cifrati dal server.
-- Restano al proprietario anche se il server sparisce (si tengono 90 giorni). Vedi backupRoutes.
CREATE TABLE IF NOT EXISTS backups(
  id INTEGER PRIMARY KEY, owner_id INTEGER NOT NULL, sid TEXT NOT NULL, name TEXT, server_name TEXT,
  size INTEGER, t REAL NOT NULL, parts INTEGER NOT NULL, key TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS backups_owner ON backups(owner_id, t);
CREATE TABLE IF NOT EXISTS backup_parts(
  backup_id INTEGER NOT NULL, n INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(backup_id, n));
-- Quali titoli ci sono su un server (per i consigli): m<tmdb> film, s<tmdb> serie, separati da spazi.
-- own = quello che vede il proprietario, shared = quello che vedono i suoi amici.
CREATE TABLE IF NOT EXISTS catalogs(
  sid TEXT PRIMARY KEY,
  own TEXT NOT NULL,
  shared TEXT NOT NULL,
  t REAL NOT NULL,
  ever TEXT NOT NULL DEFAULT ''
);

-- Statistiche di visione: secondi guardati per giorno e ora (all'ora italiana) e titolo.
-- Le scrive il servizio dalle notizie «sta guardando» dei server; done = arrivato alla fine.
CREATE TABLE IF NOT EXISTS watch_log(
  user_id INTEGER NOT NULL,
  day TEXT NOT NULL,                 -- AAAA-MM-GG
  hour INTEGER NOT NULL,             -- 0-23
  k TEXT NOT NULL,                   -- m<tmdb> film, e<tmdb serie>:<stagione>:<episodio>, t... senza TMDB
  kind TEXT NOT NULL,                -- movie / episode
  title TEXT,
  show TEXT,
  season INTEGER,
  episode INTEGER,
  genres TEXT,                       -- JSON ["Commedia", ...]
  secs REAL NOT NULL DEFAULT 0,
  done INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(user_id, day, hour, k)
);
CREATE INDEX IF NOT EXISTS watch_log_day ON watch_log(user_id, day);
-- Liste personali dell'account (o di un suo profilo, pid). «Da vedere» non sta qui:
-- e' fav dei visti (state/pstate), cosi' i server la ricevono come prima.
CREATE TABLE IF NOT EXISTS lists(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, pid INTEGER NOT NULL DEFAULT 0,
  name TEXT NOT NULL, created REAL NOT NULL, updated REAL NOT NULL);
CREATE INDEX IF NOT EXISTS lists_user ON lists(user_id, pid);
CREATE TABLE IF NOT EXISTS list_items(list_id INTEGER NOT NULL, k TEXT NOT NULL, added REAL NOT NULL, PRIMARY KEY(list_id, k));
-- Titolo, anno e locandina (TMDB) dei titoli nelle liste: si vedono da qualunque server
CREATE TABLE IF NOT EXISTS titles(k TEXT PRIMARY KEY, title TEXT, year INTEGER, poster TEXT, t REAL NOT NULL);
-- Richieste per tutti (dal 15/12/2026 globali): un film o una serie (m<tmdb>/s<tmdb>) che
-- non c'e'. state: open, done (inserito: da solo, quando compare nel catalogo condiviso di
-- un server). to_id 0 (prima: l'amico a cui si chiedeva), by_id chi l'ha inserito.
CREATE TABLE IF NOT EXISTS requests(id INTEGER PRIMARY KEY, from_id INTEGER NOT NULL, to_id INTEGER NOT NULL,
  k TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', state TEXT NOT NULL, sid TEXT, created REAL NOT NULL, t REAL NOT NULL,
  by_id INTEGER);
CREATE INDEX IF NOT EXISTS requests_to ON requests(to_id, state);
CREATE INDEX IF NOT EXISTS requests_from ON requests(from_id, state);
-- Chi ha preso in carico una richiesta («Me ne occupo»): uno o piu' utenti
CREATE TABLE IF NOT EXISTS request_takers(rid INTEGER NOT NULL, user_id INTEGER NOT NULL, t REAL NOT NULL, PRIMARY KEY(rid, user_id));
CREATE INDEX IF NOT EXISTS request_takers_user ON request_takers(user_id);

-- Tabelle nate dopo nel codice del Worker (fino al 18/12 le creava lui alla prima chiamata)
CREATE TABLE IF NOT EXISTS cast_cmds(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, tv TEXT NOT NULL, data TEXT NOT NULL, t REAL NOT NULL);
CREATE TABLE IF NOT EXISTS cast_tvs(user_id INTEGER NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, data TEXT NOT NULL, t REAL NOT NULL, PRIMARY KEY(user_id, id));
CREATE TABLE IF NOT EXISTS parties(code TEXT PRIMARY KEY, owner INTEGER NOT NULL, sid TEXT NOT NULL, data TEXT NOT NULL, created REAL NOT NULL, t REAL NOT NULL);
CREATE TABLE IF NOT EXISTS party_invites(code TEXT NOT NULL, user_id INTEGER NOT NULL, t REAL NOT NULL, declined INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(code, user_id));
CREATE INDEX IF NOT EXISTS party_invites_user ON party_invites(user_id);
CREATE TABLE IF NOT EXISTS party_members(code TEXT NOT NULL, user_id INTEGER NOT NULL, name TEXT NOT NULL, state TEXT NOT NULL, pos REAL NOT NULL, joined REAL NOT NULL, seen REAL NOT NULL, PRIMARY KEY(code, user_id));
CREATE TABLE IF NOT EXISTS presence(user_id INTEGER PRIMARY KEY, t REAL NOT NULL);
CREATE TABLE IF NOT EXISTS samsung_tvs(duid TEXT PRIMARY KEY, user_id INTEGER, model TEXT, name TEXT, t REAL NOT NULL);
CREATE TABLE IF NOT EXISTS social_comments(id INTEGER PRIMARY KEY AUTOINCREMENT, ev TEXT NOT NULL, user_id INTEGER NOT NULL, owner_id INTEGER NOT NULL, text TEXT NOT NULL, t REAL NOT NULL);
CREATE INDEX IF NOT EXISTS social_comments_ev ON social_comments(ev);
CREATE TABLE IF NOT EXISTS social_likes(ev TEXT NOT NULL, user_id INTEGER NOT NULL, owner_id INTEGER NOT NULL, t REAL NOT NULL, PRIMARY KEY(ev, user_id));
CREATE INDEX IF NOT EXISTS social_likes_owner ON social_likes(owner_id);
CREATE TABLE IF NOT EXISTS user_log(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, t REAL NOT NULL, ev TEXT NOT NULL, detail TEXT, ip TEXT, place TEXT);
CREATE INDEX IF NOT EXISTS user_log_user ON user_log(user_id, id);
CREATE TABLE IF NOT EXISTS user_profiles(user_id INTEGER PRIMARY KEY, avatar TEXT, av REAL NOT NULL DEFAULT 0, bio TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS watch_alerts(user_id INTEGER NOT NULL, k TEXT NOT NULL, t REAL NOT NULL, PRIMARY KEY(user_id, k));
