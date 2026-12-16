// BunkerPlex - account e impostazioni sincronizzate (Cloudflare Worker + D1).
//
// I server BunkerPlex di casa parlano con questo servizio: login, cambio
// password, impostazioni dell'account, visti / punti di ripresa / La mia lista,
// amici (amicizie, indirizzi dei server che condividono, biglietti d'ingresso).
// Le cartelle e i video NON passano di qui: restano su ogni PC.
//
// La password non arriva mai in chiaro: il server di casa manda una "verifica"
// (PBKDF2-SHA256, 200.000 giri, sale = "bunkerplex:" + nome utente). Qui se ne
// salva solo l'impronta con un sale casuale: il lavoro pesante lo fa il PC,
// cosi' il Worker resta dentro i 10 ms di calcolo del piano gratuito.
//
// Collegamenti richiesti: database D1 come "DB". Segreto: SETUP_KEY (serve
// solo per creare il primo amministratore). Facoltativi: TS_OAUTH_ID e
// TS_OAUTH_SECRET (Tailscale dentro BunkerPlex, vedi /tailscale/key; permessi
// «Auth Keys: write» e «Devices: Core» sull'etichetta tag:bunkerplex).
// GOOGLE_CLIENT_ID e GOOGLE_CLIENT_SECRET: «Entra con Google» (vedi /google/start).
// RELEASE_KEY: chiave con cui il giro «Pubblica la release» annuncia la release nuova
// (POST /release, stesso valore nel segreto RELEASE_KEY del repository GitHub).
// BREVO_API_KEY (e MAIL_FROM, di base bunkerplex@outlook.it): «Password dimenticata?»
// con un codice via email (vedi /reset/start). Trigger cron settimanale (es.
// «0 6 * * 1»): tiene viva la chiave Brevo (vedi scheduled).
// Notifiche su telefoni e tablet: tabelle e chiavi VAPID (PWA) nel database, da sole.
// FCM_SERVICE_ACCOUNT (facoltativo): chiave JSON dell'account di servizio Firebase,
// per le notifiche istantanee dell'app Android (vedi
// «Notifiche sui telefoni e tablet», /notices e /avvisi).
// Server come risorsa (credenziale propria, presenza, GET /servers, gettoni d'accesso
// firmati, chiave in kv): vedi «Server come risorsa».
// Nomi e certificati dei server (SERVER_DOMAIN, CF_ZONE_ID, CF_API_TOKEN, ACME_AGREE,
// ACME_EMAIL, ACME_DIRECTORY): vedi «Nomi e certificati dei server».
// GITHUB_TOKEN: token di sola lettura (Contents: Read-only) sul repository degli
// aggiornamenti, che e' privato: i PC senza token propri si aggiornano da qui
// (vedi /aggiornamenti/ e /scarica). GITHUB_REPO se diverso da xFra96/bunkerplex.
// Con anche «Actions: Read and write» il servizio fa partire subito il giro del
// certificato Samsung delle TV (vedi «Certificato Samsung»); senza, parte entro 5 minuti.

const BREVO_CRON = '0 6 * * 1';   // come in wrangler.toml
const MAX_ROWS = 40;          // righe per richiesta (il piano gratuito ha 50 query a chiamata)
const LOCK_FAILS = 5;         // password sbagliate prima del blocco
const LOCK_SECONDS = 300;

export default {
  async fetch(request, env) {
    try {
      // Da dove arriva la richiesta: serve al registro degli accessi di ogni account (userLog)
      const cf = request.cf || {};
      env = { ...env, REQ: { ip: String(request.headers.get('CF-Connecting-IP') || '').slice(0, 64),
        where: [cf.city, cf.country].filter(Boolean).join(', ').slice(0, 80) } };
      return await route(request, env);
    } catch (e) {
      if (e instanceof Reply) return e.response;
      if (globalThis.BP_DEBUG) console.error(e);
      return json({ detail: 'Errore del servizio account' }, 500);
    }
  },
  // Trigger cron. Una volta a settimana: Brevo spegne le chiavi API che non usa
  // nessuno per 90 giorni, e le email di recupero possono mancare a lungo.
  // Ogni ora: una release nuova dell'app Android sfuggita a POST /app-update.
  async scheduled(event, env) {
    if (event.cron === HEALTH_CRON) {
      await checkServers(env).catch(() => null);
      return;
    }
    if (event.cron === BREVO_CRON) {
      if (resetOn(env)) {
        await fetch('https://api.brevo.com/v3/account', { headers: { 'api-key': env.BREVO_API_KEY, Accept: 'application/json' } });
      }
      return;
    }
    await announceApp(env).catch(() => null);
    await pruneBackups(env).catch(() => null);
  }
};

class Reply {
  constructor(response) { this.response = response; }
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}

function fail(status, detail) {
  throw new Reply(json({ detail }, status));
}

const now = () => Date.now() / 1000;

// ---- Registro di ogni account (per la Plancia dell'amministratore)
// Accessi riusciti e sbagliati, uscite, password cambiate e le azioni dell'amministratore
// su quell'account, con la rete da cui arrivano (spesso e' il server di casa a chiamare:
// allora l'IP e' quello della sua casa). Si tengono gli ultimi USER_LOG_KEEP per account.
const USER_LOG_KEEP = 1000;
let userLogTable = null;
async function ensureUserLog(env) {
  if (userLogTable === env.DB) return;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS user_log(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, ' +
    't REAL NOT NULL, ev TEXT NOT NULL, detail TEXT, ip TEXT, place TEXT)').run();
  await env.DB.prepare('CREATE INDEX IF NOT EXISTS user_log_user ON user_log(user_id, id)').run();
  userLogTable = env.DB;
}
async function userLog(env, uid, ev, detail) {
  try {
    await ensureUserLog(env);
    const r = env.REQ || {};
    await env.DB.prepare('INSERT INTO user_log(user_id, t, ev, detail, ip, place) VALUES(?,?,?,?,?,?)')
      .bind(uid, now(), ev, String(detail || '').slice(0, 200), r.ip || null, r.where || null).run();
    if (Math.random() < 0.05) {
      await env.DB.prepare('DELETE FROM user_log WHERE user_id = ? AND id <= (SELECT id FROM user_log WHERE user_id = ? ' +
        'ORDER BY id DESC LIMIT 1 OFFSET ?)').bind(uid, uid, USER_LOG_KEEP).run();
    }
  } catch (e) { /* il registro non deve mai fermare la richiesta */ }
}

// La rete da cui arriva una richiesta: l'IPv4 pubblico, o i primi 64 bit dell'IPv6
// (in casa i dispositivi cambiano la seconda meta' dell'indirizzo, non la prima)
function netKey(request) {
  const ip = request.headers.get('CF-Connecting-IP') || '';
  if (!ip.includes(':')) return ip;
  const parts = ip.split(':');
  return parts.length >= 4 && !ip.includes('::') ? parts.slice(0, 4).join(':') + '::/64' : ip;
}

// Le colonne aggiunte dopo alla tabella dei server (lan, friends): si aggiungono
// da sole alla prima chiamata, cosi' il database non va ritoccato a mano.
let serverCols = false;
async function ensureServerCols(env) {
  if (serverCols) return;
  const cols = (await env.DB.prepare('PRAGMA table_info(servers)').all()).results.map((c) => c.name);
  if (!cols.includes('lan')) await env.DB.prepare('ALTER TABLE servers ADD COLUMN lan TEXT').run();
  if (!cols.includes('friends')) await env.DB.prepare('ALTER TABLE servers ADD COLUMN friends INTEGER NOT NULL DEFAULT 1').run();
  if (!cols.includes('token_hash')) await env.DB.prepare('ALTER TABLE servers ADD COLUMN token_hash TEXT').run();
  serverCols = true;
}

// Indirizzo e impronta di un server li scrive solo la sessione del PC che l'ha
// registrato: un altro dispositivo dell'account (un telefono, un gettone rubato)
// non puo' dirottare gli amici verso un indirizzo falso. Passa anche una sessione
// nuova dello stesso PC (stesso nome di dispositivo, dopo un nuovo accesso) o quando
// la sessione di prima non c'e' piu' (password cambiata, uscita).
// Provvisorio: poi il server avra' una credenziale sua.
async function serverWriter(env, user, sid) {
  const cur = await env.DB.prepare('SELECT s.token_hash, ss.device FROM servers s ' +
    'LEFT JOIN sessions ss ON ss.token_hash = s.token_hash WHERE s.user_id = ? AND s.sid = ?').bind(user.id, sid).first();
  if (cur && cur.token_hash && cur.token_hash !== user.token_hash && cur.device != null && cur.device !== user.s_device) {
    fail(403, 'Questo server lo aggiorna solo il PC su cui gira');
  }
}

// ---- Server come risorsa: credenziale propria, presenza, gettoni d'accesso
//
// Ogni server BunkerPlex ha una credenziale sua (server_creds), legata al suo id
// (sid) e all'account del proprietario. La ottiene una volta con il gettone del
// proprietario (POST /servers/:sid/claim) e poi parla da solo: presenza e
// indirizzi (POST /server/heartbeat). Chi vuole entrare in un server chiede qui un
// gettone firmato (POST /servers/:sid/access, ES256, 12 ore) che il server
// verifica da solo con la chiave pubblica (GET /keys) o, se non sa farlo, qui
// (POST /server/verify).

const SESSION_KINDS = ['server', 'pwa', 'tv', 'app', 'browser'];
const SESSION_IDLE = 180 * 86400;   // una sessione non usata per 180 giorni scade
const ONLINE_SECONDS = 600;         // presenza: acceso se si e' fatto sentire negli ultimi 10 minuti
const ACCESS_TTL = 12 * 3600;       // durata di un gettone d'accesso a un server
const RECLAIM_IDLE = 600;           // ri-presa della credenziale da un'altra sessione: solo se il server tace da 10 minuti

const sessionKind = (k) => (SESSION_KINDS.includes(k) ? k : null);
const KIND_LABEL = { server: 'Server', pwa: 'App web', tv: 'TV', app: 'App', browser: 'Browser' };

let sessionCols = false;
async function ensureSessionCols(env) {
  if (sessionCols) return;
  const cols = (await env.DB.prepare('PRAGMA table_info(sessions)').all()).results.map((c) => c.name);
  if (!cols.includes('kind')) await env.DB.prepare('ALTER TABLE sessions ADD COLUMN kind TEXT').run();
  // reauth: fino a quando questa sessione ha confermato che e' lei (password o codice)
  if (!cols.includes('reauth')) await env.DB.prepare('ALTER TABLE sessions ADD COLUMN reauth REAL').run();
  sessionCols = true;
}

let credTable = false;
async function ensureCreds(env) {
  if (credTable) return;
  await ensureServerCols(env);
  await env.DB.batch([
    env.DB.prepare('CREATE TABLE IF NOT EXISTS server_creds(sid TEXT PRIMARY KEY, owner_id INTEGER NOT NULL, ' +
      'secret_hash TEXT NOT NULL, name TEXT, version TEXT, created REAL NOT NULL, last_seen REAL NOT NULL DEFAULT 0)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS server_creds_owner ON server_creds(owner_id)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT)'),
    // Server ceduti (vedi «Cedere un server»): il server lo scopre alla prima chiamata (410)
    env.DB.prepare('CREATE TABLE IF NOT EXISTS server_released(sid TEXT PRIMARY KEY, at REAL NOT NULL)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS server_releases(token_hash TEXT PRIMARY KEY, sid TEXT NOT NULL, ' +
      'user_id INTEGER NOT NULL, exp REAL NOT NULL, sent REAL NOT NULL)')
  ]);
  credTable = true;
}

// La credenziale di un server: "Bearer s_<sid>_<64 hex>"
async function authServer(request, env) {
  const m = /^Bearer s_([0-9a-f]{8})_([0-9a-f]{64})$/.exec(request.headers.get('Authorization') || '');
  if (!m) fail(401, 'Credenziale del server mancante');
  await ensureCreds(env);
  const c = await env.DB.prepare('SELECT * FROM server_creds WHERE sid = ?').bind(m[1]).first();
  if (!c && await env.DB.prepare('SELECT 1 FROM server_released WHERE sid = ?').bind(m[1]).first()) {
    throw new Reply(json({ detail: 'Il proprietario ha ceduto questo server: si adotta di nuovo', released: true }, 410));
  }
  if (!c || !sameString(c.secret_hash, await sha256(m[2]))) fail(401, 'Credenziale del server non valida: va ripresa');
  const owner = await env.DB.prepare('SELECT id, username, disabled FROM users WHERE id = ?').bind(c.owner_id).first();
  if (!owner || owner.disabled) fail(403, "L'account del proprietario non è attivo");
  return { ...c, owner };
}

function cleanUrl(raw) {
  const u = String(raw || '');
  if (u && !/^https:\/\/[^\s/]{3,200}$/.test(u)) fail(400, 'Indirizzo non valido');
  return u;
}

// Chiave ES256 per firmare i gettoni d'accesso: creata la prima volta, poi sempre la stessa
async function accessKeys(env) {
  await ensureCreds(env);
  let saved = await env.DB.prepare("SELECT v FROM kv WHERE k = 'access'").first('v');
  if (!saved) {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const pub = await crypto.subtle.exportKey('jwk', kp.publicKey);
    const kid = (await sha256(pub.x + '.' + pub.y)).slice(0, 16);
    const keys = { kid, priv: await crypto.subtle.exportKey('jwk', kp.privateKey),
      pub: { kty: 'EC', crv: 'P-256', x: pub.x, y: pub.y, kid, alg: 'ES256', use: 'sig' } };
    await env.DB.prepare("INSERT OR IGNORE INTO kv(k, v) VALUES('access', ?)").bind(JSON.stringify(keys)).run();
    saved = await env.DB.prepare("SELECT v FROM kv WHERE k = 'access'").first('v');
  }
  return JSON.parse(saved);
}

async function signAccess(env, claims) {
  const keys = await accessKeys(env);
  const head = b64u(te.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256', kid: keys.kid })));
  const payload = b64u(te.encode(JSON.stringify(claims)));
  const key = await crypto.subtle.importKey('jwk', keys.priv, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, te.encode(head + '.' + payload));
  return head + '.' + payload + '.' + b64u(sig);
}

// I dati di un gettone d'accesso, se la firma e' buona e non e' scaduto (altrimenti null)
async function readAccess(env, token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  try {
    const keys = await accessKeys(env);
    const head = JSON.parse(new TextDecoder().decode(unb64u(parts[0])));
    if (head.alg !== 'ES256' || head.kid !== keys.kid) return null;
    const key = await crypto.subtle.importKey('jwk', keys.pub, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, unb64u(parts[2]),
      te.encode(parts[0] + '.' + parts[1]));
    if (!ok) return null;
    const c = JSON.parse(new TextDecoder().decode(unb64u(parts[1])));
    return c.iss === 'bunkerplex' && c.exp > now() ? c : null;
  } catch (e) {
    return null;
  }
}

// Dal 15/12/2026 non ci sono più amicizie da chiedere: gli account li crea solo
// l'amministratore, e ogni account attivo è «amico» di tutti gli altri. Ognuno sceglie
// solo se condividere i suoi server (servers.friends) e cosa guarda (share_activity).
async function areFriends(env, a, b) {
  if (!a || !b || a === b) return false;
  const n = await env.DB.prepare('SELECT COUNT(*) n FROM users WHERE id IN (?, ?) AND disabled = 0').bind(a, b).first('n');
  return n === 2;
}

// «Cosa sta guardando»: lo dicono i server (anche per gli ospiti, gli amici del
// proprietario che guardano li'), lo vedono gli amici dell'account. Vale per l'account:
// users.share_activity = 0 lo spegne ovunque, su qualsiasi server si guardi.
const ACTIVITY_SECONDS = 90;      // senza notizie da tanto: non sta piu' guardando
let activityTables = false;
async function ensureActivity(env) {
  if (activityTables) return;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS activity(user_id INTEGER NOT NULL, sid TEXT NOT NULL, data TEXT NOT NULL, ' +
    't REAL NOT NULL, PRIMARY KEY(user_id, sid))').run();
  const cols = (await env.DB.prepare('PRAGMA table_info(users)').all()).results.map((c) => c.name);
  if (!cols.includes('share_activity')) await env.DB.prepare('ALTER TABLE users ADD COLUMN share_activity INTEGER NOT NULL DEFAULT 1').run();
  activityTables = true;
}

// ---- Consigli: dove si trovano i titoli consigliati (vedi /server/catalog e /catalogs/match)
let catalogTables = false;
const CATALOG_MAX = 60000;
async function ensureCatalogs(env) {
  if (catalogTables) return;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS catalogs(sid TEXT PRIMARY KEY, own TEXT NOT NULL, shared TEXT NOT NULL, ' +
    't REAL NOT NULL)').run();
  // ever: tutti i titoli condivisi che il server ha avuto almeno una volta, anche se poi
  // tolti (disco sostituito, file riletti): se tornano non sono una novita'
  try { await env.DB.prepare("ALTER TABLE catalogs ADD COLUMN ever TEXT NOT NULL DEFAULT ''").run(); } catch (e) { /* c'e' gia' */ }
  catalogTables = true;
}

function catalogKeys(list) {
  if (!Array.isArray(list)) return [];
  const out = new Set();
  for (const k of list) {
    if (typeof k === 'string' && /^[ms][0-9]{1,9}$/.test(k)) out.add(k);
    if (out.size >= CATALOG_MAX) break;
  }
  return [...out];
}

// ---- Novità degli amici: un titolo della tua lista «Da vedere» arriva sul server di un amico.
// Si vede confrontando l'elenco condiviso nuovo (/server/catalog) con quello di prima:
// la prima volta che un server manda l'elenco non c'e' un «prima», e non si avvisa
// (sarebbe tutta la sua raccolta). Ogni titolo si annuncia a un account una volta
// sola in WATCH_ALERT_DAYS, e un titolo che il server aveva gia' avuto (catalogs.ever)
// non e' una novita': un disco che si stacca o si sostituisce non rimanda gli avvisi.
const WATCH_ALERT_DAYS = 60;
const WATCH_ALERT_MAX = 3;         // avvisi singoli per amico a ogni elenco, poi uno riassuntivo
let watchAlertTable = false;
async function ensureWatchAlerts(env) {
  if (watchAlertTable) return;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS watch_alerts(user_id INTEGER NOT NULL, k TEXT NOT NULL, t REAL NOT NULL, ' +
    'PRIMARY KEY(user_id, k))').run();
  watchAlertTable = true;
}

async function watchlistArrivals(env, srv, added) {
  if (!added.length) return 0;
  await ensureServerCols(env);
  const s = await env.DB.prepare('SELECT name, friends FROM servers WHERE sid = ? AND user_id = ?').bind(srv.sid, srv.owner_id).first();
  if (!s || !s.friends) return 0;
  // Gia' su un altro server condiviso dello stesso amico: non e' una novita'
  const others = (await env.DB.prepare('SELECT k.shared FROM catalogs k JOIN servers v ON v.sid = k.sid ' +
    'WHERE v.user_id = ? AND v.sid != ? AND v.friends = 1').bind(srv.owner_id, srv.sid).all()).results;
  if (others.length) {
    const there = new Set(others.flatMap((r) => (r.shared || '').split(' ')));
    added = added.filter((k) => !there.has(k));
    if (!added.length) return 0;
  }
  const fids = await friendIds(env, srv.owner_id);
  if (!fids.length) return 0;
  await ensureProfiles(env);
  await ensureWatchAlerts(env);
  const t = now();
  let sent = 0;
  for (let i = 0; i < added.length; i += 90) {
    const part = added.slice(i, i + 90);
    const marks = part.map(() => '?').join(',');
    const ids = fids.map(() => '?').join(',');
    // «Da vedere» di ogni profilo dell'amico (principale in state, gli altri in pstate)
    const rows = (await env.DB.prepare('SELECT user_id, k FROM state WHERE fav > 0 AND user_id IN (' + ids + ') AND k IN (' + marks + ') ' +
      'UNION SELECT user_id, k FROM pstate WHERE fav > 0 AND user_id IN (' + ids + ') AND k IN (' + marks + ')')
      .bind(...fids, ...part, ...fids, ...part).all()).results;
    if (!rows.length) continue;
    const by = new Map();
    for (const r of rows) (by.get(r.user_id) || by.set(r.user_id, new Set()).get(r.user_id)).add(r.k);
    const meta = await titlesFor(env, [...new Set(rows.map((r) => r.k))]);
    const who = srv.owner.username;
    for (const [uid, set] of by) {
      const keys = [...set];
      const old = new Set((await env.DB.prepare('SELECT k FROM watch_alerts WHERE user_id = ? AND t > ? AND k IN (' +
        keys.map(() => '?').join(',') + ')').bind(uid, t - WATCH_ALERT_DAYS * 86400, ...keys).all()).results.map((r) => r.k));
      const fresh = keys.filter((k) => !old.has(k));
      if (!fresh.length) continue;
      await env.DB.batch(fresh.map((k) => env.DB.prepare('INSERT INTO watch_alerts(user_id, k, t) VALUES(?,?,?) ' +
        'ON CONFLICT(user_id, k) DO UPDATE SET t = excluded.t').bind(uid, k, t)));
      const name = (k) => (meta[k] && meta[k].title) || (k[0] === 's' ? 'Una serie' : 'Un film');
      if (fresh.length <= WATCH_ALERT_MAX) {
        for (const k of fresh) {
          await notifySafe(env, uid, 'watchlist', '«' + cleanText(name(k), 60) + '» è arrivato',
            'Era nella tua lista «Da vedere»: ora lo trovi da ' + who + '.', srv.owner_id, titleLink(srv.sid, k));
          sent++;
        }
      } else {
        const list = fresh.slice(0, 4).map((k) => cleanText(name(k), 40)).join(', ');
        await notifySafe(env, uid, 'watchlist', fresh.length + ' titoli da vedere sono arrivati',
          'Da ' + who + ': ' + list + (fresh.length > 4 ? ' e altri.' : '.'), srv.owner_id, '#/lista/watch');
        sent++;
      }
    }
  }
  return sent;
}

// ---- Statistiche di visione: quanto e cosa guarda un account, su qualsiasi server.
// Nascono dalle notizie «sta guardando» dei server (/server/activity, ogni ~45 s
// mentre si guarda): tra una notizia e l'altra il punto del titolo e' andato avanti
// di tanti secondi, ed e' tempo guardato (mai piu' del tempo passato davvero, cosi'
// i salti in avanti non contano). Si tiene un totale per giorno, ora e titolo, all'ora
// italiana. Le vede chi le ha e, se l'account mostra agli amici cosa guarda
// (share_activity), anche gli amici: lo stesso interruttore spegne entrambe le cose.
let statsTables = false;
async function ensureStats(env) {
  if (statsTables) return;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS watch_log(user_id INTEGER NOT NULL, day TEXT NOT NULL, hour INTEGER NOT NULL, ' +
    'k TEXT NOT NULL, kind TEXT NOT NULL, title TEXT, show TEXT, season INTEGER, episode INTEGER, genres TEXT, ' +
    'secs REAL NOT NULL DEFAULT 0, done INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(user_id, day, hour, k))').run();
  await env.DB.prepare('CREATE INDEX IF NOT EXISTS watch_log_day ON watch_log(user_id, day)').run();
  statsTables = true;
}

const ROME_PARTS = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Rome', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', hourCycle: 'h23' });
function romeTime(t) {
  const p = {};
  for (const x of ROME_PARTS.formatToParts(new Date(t * 1000))) p[x.type] = x.value;
  return { day: p.year + '-' + p.month + '-' + p.day, hour: Number(p.hour) % 24 };
}

// Lo stesso titolo tra due notizie: film per id TMDB o titolo, episodio per serie/stagione/numero
function watchKey(w) {
  if (w.kind === 'episode') {
    const show = w.tmdb ? 'e' + w.tmdb : 't' + (w.show || w.title).toLowerCase();
    return show + ':' + (w.season || 0) + ':' + (w.episode || 0) + (w.season || w.episode ? '' : ':' + w.title.toLowerCase());
  }
  return w.tmdb ? 'm' + w.tmdb : 't' + w.title.toLowerCase() + ':' + (w.year || '');
}

const STATS_GAP = 600;            // oltre 10 minuti senza notizie non si sa cosa sia successo
function watchCredits(old, oldT, items, t) {
  const dt = t - oldT;
  if (!old || !(dt > 0) || dt > STATS_GAP) return [];
  const out = [];
  const seen = new Set();
  for (const n of items) {
    const k = watchKey(n);
    seen.add(k);
    const o = old.find((x) => watchKey(x) === k);
    if (!o) continue;                                         // appena iniziato: conta dal prossimo giro
    const adv = n.position - o.position;
    const secs = adv > 0 && !(o.paused && n.paused) ? Math.min(adv, dt) : 0;
    const done = n.duration > 0 && n.position >= n.duration * 0.9 ? 1 : 0;
    if (secs >= 1 || done) out.push({ w: n, k, secs, done });
  }
  // Finito tra una notizia e l'altra (il server smette di dirlo): era quasi alla fine
  for (const o of old) {
    const k = watchKey(o);
    if (seen.has(k) || o.paused || !(o.duration > 0)) continue;
    const left = o.duration - o.position;
    if (left >= 0 && left <= Math.max(dt + 120, o.duration * 0.12)) out.push({ w: o, k, secs: Math.min(left, dt), done: 1 });
  }
  return out;
}

async function logWatch(env, uid, credits, t) {
  if (!credits.length) return;
  await ensureStats(env);
  const { day, hour } = romeTime(t);
  await env.DB.batch(credits.map((c) => env.DB.prepare(
    'INSERT INTO watch_log(user_id, day, hour, k, kind, title, show, season, episode, genres, secs, done) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ' +
    'ON CONFLICT(user_id, day, hour, k) DO UPDATE SET secs = secs + excluded.secs, done = MAX(done, excluded.done), ' +
    'genres = COALESCE(excluded.genres, genres)'
  ).bind(uid, day, hour, c.k, c.w.kind, c.w.title || '', c.w.show || '', c.w.season ?? null, c.w.episode ?? null,
    c.w.genres && c.w.genres.length ? JSON.stringify(c.w.genres) : null, Math.round(c.secs), c.done)));
}

const STATS_PERIODS = [7, 30, 365, 0];
function statsSince(days, t) {
  if (!days) return '0000-00-00';
  return romeTime(t - (days - 1) * 86400).day;
}

// Le statistiche di un account in un periodo (days = 0: da sempre)
async function statsFor(env, uid, days) {
  await ensureStats(env);
  const t = now();
  const since = statsSince(days, t);
  const rows = (await env.DB.prepare('SELECT day, hour, k, kind, title, show, genres, secs, done FROM watch_log ' +
    'WHERE user_id = ? AND day >= ? LIMIT 20000').bind(uid, since).all()).results;
  const first = await env.DB.prepare('SELECT MIN(day) d FROM watch_log WHERE user_id = ?').bind(uid).first('d');
  let total = 0;
  const hours = new Array(24).fill(0);
  const weekdays = new Array(7).fill(0);             // lunedi' ... domenica
  const byDay = new Map(), shows = new Map(), movies = new Map(), genres = new Map();
  const doneMovies = new Set(), doneEps = new Set(), daysOn = new Set();
  for (const r of rows) {
    total += r.secs;
    hours[r.hour] += r.secs;
    weekdays[(new Date(r.day + 'T12:00:00Z').getUTCDay() + 6) % 7] += r.secs;
    byDay.set(r.day, (byDay.get(r.day) || 0) + r.secs);
    if (r.secs >= 60) daysOn.add(r.day);
    if (r.kind === 'episode') {
      const name = r.show || r.title;
      const s = shows.get(name) || { title: name, secs: 0, eps: new Set() };
      s.secs += r.secs;
      if (r.done) { s.eps.add(r.k); doneEps.add(r.k); }
      shows.set(name, s);
    } else {
      const m = movies.get(r.k) || { title: r.title, secs: 0, done: false };
      m.secs += r.secs;
      if (r.done) { m.done = true; doneMovies.add(r.k); }
      movies.set(r.k, m);
    }
    let g = [];
    try { g = r.genres ? JSON.parse(r.genres) : []; } catch (e) { g = []; }
    for (const name of g) genres.set(name, (genres.get(name) || 0) + r.secs / g.length);
  }
  // Andamento: un punto al giorno fino a un mese, poi uno al mese
  const series = [];
  if (days && days <= 31) {
    for (let i = days - 1; i >= 0; i--) {
      const d = romeTime(t - i * 86400).day;
      series.push({ k: d, secs: Math.round(byDay.get(d) || 0) });
    }
  } else {
    const months = new Map();
    for (const [d, s] of byDay) months.set(d.slice(0, 7), (months.get(d.slice(0, 7)) || 0) + s);
    const end = romeTime(t).day.slice(0, 7);
    let cur = days ? statsSince(days, t).slice(0, 7) : (first || end).slice(0, 7);
    for (let n = 0; cur <= end && n < 240; n++) {
      series.push({ k: cur, secs: Math.round(months.get(cur) || 0) });
      let [y, m] = cur.split('-').map(Number);
      m++; if (m > 12) { m = 1; y++; }
      cur = y + '-' + String(m).padStart(2, '0');
    }
  }
  const top = (map, n) => [...map.values()].sort((a, b) => b.secs - a.secs).slice(0, n);
  return {
    days, since: first || null, total: Math.round(total),
    movies: doneMovies.size, episodes: doneEps.size, active_days: daysOn.size,
    series, hours: hours.map(Math.round), weekdays: weekdays.map(Math.round),
    shows: top(shows, 8).map((s) => ({ title: s.title, secs: Math.round(s.secs), episodes: s.eps.size })),
    films: top(movies, 8).map((m) => ({ title: m.title, secs: Math.round(m.secs), done: m.done })),
    genres: [...genres].map(([name, secs]) => ({ name, secs: Math.round(secs) })).sort((a, b) => b.secs - a.secs).slice(0, 8)
  };
}

// Plancia → Statistiche: i numeri di ogni account e di tutta BunkerPlex nel periodo
async function adminStats(env, days) {
  await ensureStats(env);
  const t = now();
  const since = statsSince(days, t);
  const users = (await env.DB.prepare('SELECT id, username, admin, disabled, created FROM users ORDER BY username COLLATE NOCASE LIMIT 1000').all()).results;
  const agg = new Map((await env.DB.prepare(
    "SELECT user_id, SUM(secs) AS secs, COUNT(DISTINCT CASE WHEN done = 1 AND kind != 'episode' THEN k END) AS movies, " +
    "COUNT(DISTINCT CASE WHEN done = 1 AND kind = 'episode' THEN k END) AS episodes, " +
    'COUNT(DISTINCT CASE WHEN secs >= 60 THEN day END) AS days, MAX(day) AS last FROM watch_log WHERE day >= ? GROUP BY user_id'
  ).bind(since).all()).results.map((r) => [r.user_id, r]));
  // Titoli: per account (il piu' visto) e di tutti (quante ore, quante persone)
  const names = (await env.DB.prepare(
    "SELECT user_id, CASE WHEN kind = 'episode' THEN COALESCE(NULLIF(show, ''), title) ELSE title END AS name, kind, SUM(secs) AS secs " +
    'FROM watch_log WHERE day >= ? GROUP BY user_id, name LIMIT 30000').bind(since).all()).results;
  const fav = new Map(), titles = new Map();
  for (const r of names) {
    const f = fav.get(r.user_id);
    if (!f || r.secs > f.secs) fav.set(r.user_id, r);
    const g = titles.get(r.name) || { title: r.name, kind: r.kind === 'episode' ? 'show' : 'movie', secs: 0, viewers: 0 };
    g.secs += r.secs; g.viewers++;
    titles.set(r.name, g);
  }
  const hours = new Array(24).fill(0);
  for (const r of (await env.DB.prepare('SELECT hour, SUM(secs) AS s FROM watch_log WHERE day >= ? GROUP BY hour').bind(since).all()).results) {
    if (r.hour >= 0 && r.hour < 24) hours[r.hour] = Math.round(r.s);
  }
  // Andamento: un punto al giorno (fino a un mese) o al mese, con quante persone
  const byDay = (await env.DB.prepare('SELECT day, SUM(secs) AS s, COUNT(DISTINCT user_id) AS n FROM watch_log WHERE day >= ? GROUP BY day')
    .bind(since).all()).results;
  const series = [];
  if (days && days <= 31) {
    const m = new Map(byDay.map((r) => [r.day, r]));
    for (let i = days - 1; i >= 0; i--) {
      const d = romeTime(t - i * 86400).day;
      series.push({ k: d, secs: Math.round((m.get(d) || {}).s || 0), people: (m.get(d) || {}).n || 0 });
    }
  } else {
    const months = new Map();
    for (const r of byDay) {
      const k = r.day.slice(0, 7);
      const x = months.get(k) || { k, secs: 0, people: 0 };
      x.secs += r.s; x.people = Math.max(x.people, r.n);
      months.set(k, x);
    }
    for (const x of [...months.values()].sort((a, b) => (a.k < b.k ? -1 : 1))) series.push({ k: x.k, secs: Math.round(x.secs), people: x.people });
  }
  // Ultima volta nell'app (accessi) e chi e' online adesso
  const seenAt = new Map((await env.DB.prepare('SELECT user_id, MAX(last_seen) AS t FROM sessions GROUP BY user_id').all()).results
    .map((r) => [r.user_id, r.t]));
  let online = new Set();
  try {
    online = new Set((await env.DB.prepare('SELECT user_id FROM presence WHERE t > ?').bind(t - ONLINE_WINDOW).all()).results.map((r) => r.user_id));
  } catch (e) { /* tabella non ancora creata */ }
  const list = users.map((u) => {
    const a = agg.get(u.id) || {};
    const f = fav.get(u.id);
    return { id: u.id, username: u.username, admin: !!u.admin, disabled: !!u.disabled, created: u.created,
      secs: Math.round(a.secs || 0), movies: a.movies || 0, episodes: a.episodes || 0, days: a.days || 0, last: a.last || null,
      top: f ? f.name : '', seen: seenAt.get(u.id) || null, online: online.has(u.id) };
  });
  const sum = (k) => list.reduce((s, x) => s + x[k], 0);
  return {
    days, totals: { users: users.filter((u) => !u.disabled).length, active: list.filter((x) => x.secs > 0).length,
      secs: sum('secs'), movies: sum('movies'), episodes: sum('episodes'), online: online.size },
    users: list, hours, series,
    titles: [...titles.values()].sort((a, b) => b.secs - a.secs).slice(0, 12).map((x) => ({ ...x, secs: Math.round(x.secs) }))
  };
}

// La classifica: tu e gli amici che mostrano cosa guardano, nel periodo
async function statsBoard(env, user, days) {
  await ensureStats(env);
  await ensureActivity(env);
  const since = statsSince(days, now());
  // Le statistiche sono personali (15/12/2026): qui c'e' solo l'account stesso
  const rows = (await env.DB.prepare(
    'SELECT w.user_id, w.kind, w.k, w.title, w.show, SUM(w.secs) AS secs, MAX(w.done) AS done FROM watch_log w ' +
    'WHERE w.day >= ? AND w.user_id = ? GROUP BY w.user_id, w.k LIMIT 50000'
  ).bind(since, user.id).all()).results;
  const people = new Map([[user.id, { id: user.id, username: user.username, me: true, shared: true }]]);
  const acc = new Map();
  for (const r of rows) {
    const a = acc.get(r.user_id) || { secs: 0, movies: 0, episodes: 0, shows: new Map() };
    a.secs += r.secs;
    if (r.done) { if (r.kind === 'episode') a.episodes++; else a.movies++; }
    const name = r.kind === 'episode' ? (r.show || r.title) : r.title;
    a.shows.set(name, (a.shows.get(name) || 0) + r.secs);
    acc.set(r.user_id, a);
  }
  const out = [];
  for (const p of people.values()) {
    const a = acc.get(p.id);
    const fav = a ? [...a.shows].sort((x, y) => y[1] - x[1])[0] : null;
    out.push({ ...p, secs: a && p.shared ? Math.round(a.secs) : 0, movies: a && p.shared ? a.movies : 0,
      episodes: a && p.shared ? a.episodes : 0, top: fav && p.shared ? fav[0] : '' });
  }
  out.sort((x, y) => (y.shared - x.shared) || (y.secs - x.secs) || x.username.localeCompare(y.username));
  return out;
}

async function statsRoutes(request, env, url, path, method, user) {
  if (path !== '/stats' && path !== '/stats/friends') return null;
  const d = Number(url.searchParams.get('days') ?? 30);
  const days = STATS_PERIODS.includes(d) ? d : 30;
  if (path === '/stats/friends' && method === 'GET') return json({ days, people: await statsBoard(env, user, days) });
  if (path !== '/stats') return null;
  if (method === 'DELETE') {
    await ensureStats(env);
    await env.DB.prepare('DELETE FROM watch_log WHERE user_id = ?').bind(user.id).run();
    return json({ ok: true });
  }
  if (method !== 'GET') return null;
  // Statistiche personali: di un altro si vede il profilo (/social/users/:id), non i numeri.
  // L'amministratore invece vede anche quelle degli altri (Plancia → Statistiche)
  const want = Number(url.searchParams.get('user') || user.id);
  let who = user;
  if (want !== user.id) {
    if (!user.admin) fail(403, 'Le statistiche sono personali');
    who = await env.DB.prepare('SELECT id, username FROM users WHERE id = ?').bind(want).first() || fail(404, 'Account non trovato');
  }
  const st = await statsFor(env, who.id, days);
  // Quello che l'account ha segnato come visto da sempre (anche prima delle statistiche)
  const seen = await env.DB.prepare("SELECT SUM(k LIKE 'm%') AS m, SUM(k LIKE 'e%') AS e FROM state WHERE user_id = ? AND w = 1")
    .bind(who.id).first();
  return json({ user: { id: who.id, username: who.username, me: who.id === user.id }, ...st,
    watched: { movies: (seen && seen.m) || 0, episodes: (seen && seen.e) || 0 } });
}

// ---- Profilo pubblico dell'account (15/12/2026): foto e due righe su di sé. La foto la
// rimpicciolisce l'app (JPEG quadrato, max 512 px) e qui si tiene in D1; la serve
// /avatars/<id>.jpg?v=<versione>, senza gettone (un <img> non lo manda), cache lunga.
const AVATAR_MAX = 160 * 1024;    // byte del JPEG
const BIO_MAX = 160;
const userProfileTables = new WeakSet();   // per database (nei test ognuno ha il suo)
async function ensureUserProfiles(env) {
  if (userProfileTables.has(env.DB)) return;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS user_profiles(user_id INTEGER PRIMARY KEY, avatar TEXT, av REAL NOT NULL DEFAULT 0, ' +
    "bio TEXT NOT NULL DEFAULT '')").run();
  userProfileTables.add(env.DB);
}

function avatarUrl(origin, id, av) {
  return av ? origin + '/avatars/' + id + '.jpg?v=' + Math.round(av) : '';
}

// id -> {avatar, bio} di tutti gli account chiesti (null = tutti)
async function publicProfiles(env, origin, ids) {
  await ensureUserProfiles(env);
  const rows = ids
    ? (ids.length ? (await env.DB.prepare('SELECT user_id, av, bio FROM user_profiles WHERE user_id IN (' + ids.map(() => '?').join(',') + ')')
      .bind(...ids).all()).results : [])
    : (await env.DB.prepare('SELECT user_id, av, bio FROM user_profiles').all()).results;
  const out = new Map();
  for (const r of rows) out.set(r.user_id, { avatar: avatarUrl(origin, r.user_id, r.av), bio: r.bio || '' });
  return out;
}

async function avatarRoute(env, path) {
  const m = /^\/avatars\/(\d+)\.jpg$/.exec(path);
  if (!m) return null;
  await ensureUserProfiles(env);
  const r = await env.DB.prepare('SELECT p.avatar FROM user_profiles p JOIN users u ON u.id = p.user_id WHERE p.user_id = ? AND u.disabled = 0')
    .bind(Number(m[1])).first();
  if (!r || !r.avatar) return new Response('', { status: 404 });
  const bin = Uint8Array.from(atob(r.avatar), (c) => c.charCodeAt(0));
  return new Response(bin, { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=31536000, immutable' } });
}

async function meProfileRoutes(request, env, path, method, user) {
  if (path !== '/me/profile') return null;
  await ensureUserProfiles(env);
  const origin = new URL(request.url).origin;
  if (method === 'PUT') {
    const b = await body(request);
    const cur = await env.DB.prepare('SELECT avatar, av, bio FROM user_profiles WHERE user_id = ?').bind(user.id).first()
      || { avatar: null, av: 0, bio: '' };
    let { avatar, av, bio } = cur;
    if (typeof b.bio === 'string') bio = cleanText(b.bio, BIO_MAX);
    if (b.image === null) { avatar = null; av = 0; }
    else if (typeof b.image === 'string') {
      const mm = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(b.image);
      if (!mm) fail(400, 'La foto deve essere un JPEG');
      if (mm[1].length * 0.75 > AVATAR_MAX) fail(413, 'Foto troppo grande');
      avatar = mm[1];
      av = Math.max(now(), (cur.av || 0) + 1);
    }
    await env.DB.prepare('INSERT INTO user_profiles(user_id, avatar, av, bio) VALUES(?,?,?,?) ' +
      'ON CONFLICT(user_id) DO UPDATE SET avatar = excluded.avatar, av = excluded.av, bio = excluded.bio')
      .bind(user.id, avatar, av || 0, bio || '').run();
    return json({ ok: true, avatar: avatarUrl(origin, user.id, av), bio: bio || '' });
  }
  if (method === 'GET') {
    const p = (await publicProfiles(env, origin, [user.id])).get(user.id) || { avatar: '', bio: '' };
    return json(p);
  }
  return null;
}

// ---- Social (15/12/2026): tutti gli account sono amici di tutti. Si vede cosa hanno
// finito di guardare gli altri (dalle statistiche, watch_log done = 1), si mette «mi
// piace» a una visione e si apre il profilo di un account. Chi spegne share_activity
// («Mostra agli altri cosa guardi») sparisce da attività e profilo: restano nome e server.
// Un «evento» e' una visione finita di un giorno: un film, o gli episodi di una serie
// visti quel giorno. Il suo id: <account>:<giorno>:<titolo> (m<tmdb>, e<tmdb serie>, t...).
const SOCIAL_DAYS = 30;           // l'attivita' degli ultimi 30 giorni
const SOCIAL_MAX = 60;            // eventi per pagina
const SOCIAL_COMMENTS_SHOWN = 20; // commenti mostrati per visione
const COMMENT_MAX = 300;          // caratteri di un commento
const socialTables = new WeakSet();
async function ensureSocial(env) {
  if (socialTables.has(env.DB)) return;
  await ensureStats(env);
  await ensureActivity(env);
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS social_likes(ev TEXT NOT NULL, user_id INTEGER NOT NULL, owner_id INTEGER NOT NULL, ' +
    't REAL NOT NULL, PRIMARY KEY(ev, user_id))').run();
  await env.DB.prepare('CREATE INDEX IF NOT EXISTS social_likes_owner ON social_likes(owner_id)').run();
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS social_comments(id INTEGER PRIMARY KEY AUTOINCREMENT, ev TEXT NOT NULL, ' +
    'user_id INTEGER NOT NULL, owner_id INTEGER NOT NULL, text TEXT NOT NULL, t REAL NOT NULL)').run();
  await env.DB.prepare('CREATE INDEX IF NOT EXISTS social_comments_ev ON social_comments(ev)').run();
  await ensureUserProfiles(env);
  socialTables.add(env.DB);
}

// Cosa stanno guardando adesso gli altri account (che lo mostrano): id -> [{title, ...}]
async function watchingNow(env, me) {
  await ensureActivity(env);
  await ensureCreds(env);
  const acts = await env.DB.prepare(
    "SELECT a.user_id, a.data, COALESCE(sv.name, sc.name, '') AS sname FROM activity a JOIN users u ON u.id = a.user_id " +
    'LEFT JOIN server_creds sc ON sc.sid = a.sid LEFT JOIN servers sv ON sv.sid = a.sid AND sv.user_id = sc.owner_id ' +
    'WHERE (u.share_activity = 1 OR u.id = ?) AND u.disabled = 0 AND a.t > ?'
  ).bind(me, now() - ACTIVITY_SECONDS).all();
  const watching = new Map();
  for (const a of acts.results) {
    let list = [];
    try { list = JSON.parse(a.data); } catch (e) { list = []; }
    for (const w of Array.isArray(list) ? list : []) {
      if (!watching.has(a.user_id)) watching.set(a.user_id, []);
      watching.get(a.user_id).push({ ...w, server: a.sname || '' });
    }
  }
  return watching;
}

// La chiave del titolo di un evento: il film, o la serie per gli episodi
function socialGroup(r) {
  const head = r.k.split(':')[0];
  if (/^[me][0-9]+$/.test(head)) return head;
  const name = r.kind === 'episode' ? (r.show || r.title) : r.title;
  return 't' + String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 60);
}

// Le visioni finite (di tutti, o di un account), raggruppate in eventi, dalle piu' recenti
async function socialEvents(env, me, who, days, limit) {
  const since = statsSince(days, now());
  const rows = (await env.DB.prepare(
    'SELECT w.user_id, u.username, w.day, MAX(w.hour) AS hour, w.k, w.kind, w.title, w.show, w.season, w.episode FROM watch_log w ' +
    'JOIN users u ON u.id = w.user_id WHERE w.done = 1 AND w.day >= ? AND u.disabled = 0 AND (u.share_activity = 1 OR u.id = ?) ' +
    (who ? 'AND w.user_id = ? ' : '') +
    'GROUP BY w.user_id, w.day, w.k ORDER BY w.day DESC, hour DESC LIMIT 1500'
  ).bind(since, me, ...(who ? [who] : [])).all()).results;
  const evs = new Map();
  for (const r of rows) {
    const g = socialGroup(r);
    const id = r.user_id + ':' + r.day + ':' + g;
    let e = evs.get(id);
    if (!e) {
      if (evs.size >= limit) continue;
      e = { id, user: { id: r.user_id, username: r.username, me: r.user_id === me }, day: r.day, hour: r.hour,
        kind: r.kind === 'episode' ? 'show' : 'movie', title: r.kind === 'episode' ? (r.show || r.title) : r.title,
        tmdb: /^[me][0-9]+$/.test(g) ? Number(g.slice(1)) : null, episodes: [] };
      evs.set(id, e);
    }
    if (r.kind === 'episode') e.episodes.push({ season: r.season, episode: r.episode, title: r.show ? r.title : '' });
    if (r.hour > e.hour) e.hour = r.hour;
  }
  const list = [...evs.values()];
  for (const e of list) e.episodes.sort((a, b) => (a.season - b.season) || (a.episode - b.episode));
  // Locandine (dai titoli gia' noti, pochi nuovi alla volta da TMDB)
  const keys = [...new Set(list.filter((e) => e.tmdb).map((e) => (e.kind === 'show' ? 's' : 'm') + e.tmdb))];
  const meta = keys.length ? await titlesFor(env, keys) : {};
  for (const e of list) {
    const m = e.tmdb ? meta[(e.kind === 'show' ? 's' : 'm') + e.tmdb] : null;
    e.poster = m && m.poster ? 'https://image.tmdb.org/t/p/w342' + m.poster : null;
    e.year = (m && m.year) || null;
  }
  // Mi piace: quanti, chi (i primi nomi) e se c'e' anche il tuo
  if (list.length) {
    const ids = list.map((e) => e.id);
    const likes = (await env.DB.prepare('SELECT l.ev, l.user_id, u.username FROM social_likes l JOIN users u ON u.id = l.user_id ' +
      'WHERE l.ev IN (' + ids.map(() => '?').join(',') + ') ORDER BY l.t').bind(...ids).all()).results;
    for (const e of list) {
      const mine = likes.filter((l) => l.ev === e.id);
      e.likes = mine.length;
      e.liked = mine.some((l) => l.user_id === me);
      e.likers = mine.slice(-3).map((l) => l.username);
    }
    // Commenti: tutti (pochi per visione), dal piu' vecchio
    const cms = (await env.DB.prepare('SELECT c.id, c.ev, c.user_id, c.text, c.t, u.username FROM social_comments c ' +
      'JOIN users u ON u.id = c.user_id WHERE u.disabled = 0 AND c.ev IN (' + ids.map(() => '?').join(',') + ') ORDER BY c.t')
      .bind(...ids).all()).results;
    for (const e of list) {
      e.comments = cms.filter((c) => c.ev === e.id).slice(-SOCIAL_COMMENTS_SHOWN).map((c) => ({ id: c.id, text: c.text, t: c.t,
        user: { id: c.user_id, username: c.username, me: c.user_id === me } }));
      e.ncomments = cms.filter((c) => c.ev === e.id).length;
    }
  }
  return list;
}

// Foto (e descrizione) degli account dentro le risposte del social: ogni oggetto con
// user.id riceve user.avatar; gli oggetti account (con id e username) direttamente
function socialDecorate(prof, items) {
  const put = (u) => { if (u && u.id != null) { const p = prof.get(u.id); u.avatar = p ? p.avatar : ''; } };
  for (const it of items) {
    if (!it) continue;
    put(it.user);
    for (const c of it.comments || []) put(c.user);
  }
  return items;
}

// Visti da sempre (dalla tabella dei visti): film e serie, dai piu' recenti
async function socialSeen(env, uid) {
  const films = (await env.DB.prepare("SELECT k, MAX(lp, t) AS at FROM state WHERE user_id = ? AND w = 1 AND k LIKE 'm%' " +
    'ORDER BY at DESC LIMIT 24').bind(uid).all()).results;
  const eps = (await env.DB.prepare("SELECT substr(k, 2, instr(k, ':') - 2) AS id, COUNT(*) AS n, MAX(MAX(lp, t)) AS at FROM state " +
    "WHERE user_id = ? AND w = 1 AND k LIKE 'e%:%' GROUP BY id ORDER BY at DESC LIMIT 24").bind(uid).all()).results;
  const count = await env.DB.prepare("SELECT SUM(k LIKE 'm%') AS m, SUM(k LIKE 'e%') AS e, " +
    "COUNT(DISTINCT CASE WHEN k LIKE 'e%:%' THEN substr(k, 2, instr(k, ':') - 2) END) AS s FROM state WHERE user_id = ? AND w = 1")
    .bind(uid).first();
  const meta = await titlesFor(env, [...films.map((f) => f.k), ...eps.map((s) => 's' + s.id)]);
  const card = (k, extra) => {
    const m = meta[k] || {};
    return { k, kind: k[0] === 's' ? 'show' : 'movie', tmdb: Number(k.slice(1)), title: m.title || '', year: m.year || null,
      poster: m.poster ? 'https://image.tmdb.org/t/p/w342' + m.poster : null, ...extra };
  };
  return {
    counts: { movies: (count && count.m) || 0, episodes: (count && count.e) || 0, shows: (count && count.s) || 0 },
    movies: films.map((f) => card(f.k, {})).filter((c) => c.title),
    shows: eps.map((s) => card('s' + s.id, { episodes: s.n })).filter((c) => c.title)
  };
}

// Visti da tutti e due (tu e un altro account): film e serie in comune
async function socialCommon(env, me, other) {
  const rows = (await env.DB.prepare(
    "SELECT CASE WHEN a.k LIKE 'm%' THEN a.k ELSE 's' || substr(a.k, 2, instr(a.k, ':') - 2) END AS g, MAX(MAX(a.lp, a.t)) AS at " +
    "FROM state a JOIN state b ON b.k = a.k AND b.user_id = ? AND b.w = 1 WHERE a.user_id = ? AND a.w = 1 AND (a.k LIKE 'm%' OR a.k LIKE 'e%:%') " +
    'GROUP BY g ORDER BY at DESC LIMIT 200').bind(other, me).all()).results;
  const top = rows.slice(0, 18).map((r) => r.g);
  const meta = top.length ? await titlesFor(env, top) : {};
  return {
    movies: rows.filter((r) => r.g[0] === 'm').length, shows: rows.filter((r) => r.g[0] === 's').length,
    titles: top.map((k) => {
      const m = meta[k] || {};
      return { k, kind: k[0] === 's' ? 'show' : 'movie', tmdb: Number(k.slice(1)), title: m.title || '', year: m.year || null,
        poster: m.poster ? 'https://image.tmdb.org/t/p/w342' + m.poster : null };
    }).filter((c) => c.title)
  };
}

// Livello e titoli di un account (15/12/2026), da quanto ha visto: ogni film vale 10
// punti, ogni episodio 3. Il livello L serve 25·L² punti (1: 25, 2: 100, 10: 2500...).
const SOCIAL_RANKS = [[1, 'Spettatore'], [5, 'Appassionato'], [10, 'Cinefilo'], [15, 'Veterano'], [20, 'Maestro'], [30, 'Leggenda']];
function socialLevel(movies, episodes) {
  const xp = (movies || 0) * 10 + (episodes || 0) * 3;
  const level = Math.max(1, Math.floor(Math.sqrt(xp / 25)));
  const from = 25 * level * level, to = 25 * (level + 1) * (level + 1);
  const rank = SOCIAL_RANKS.filter((r) => level >= r[0]).pop()[1];
  return { level, rank, xp, next: to, progress: level === 1 && xp < 25 ? xp / 25 : (xp - from) / (to - from) };
}
// I titoli: [id, nome, descrizione, ottenuto?]
function socialBadges(c) {
  const b = [
    ['film1', 'Primo ciak', 'Il primo film visto', c.movies >= 1],
    ['film50', 'Cinefilo', '50 film visti', c.movies >= 50],
    ['film200', 'Divoratore di film', '200 film visti', c.movies >= 200],
    ['ep100', 'Seriale', '100 episodi visti', c.episodes >= 100],
    ['ep500', 'Maratoneta', '500 episodi visti', c.episodes >= 500],
    ['show20', 'Collezionista di serie', 'Episodi di 20 serie diverse', c.shows >= 20],
    ['binge', 'Abbuffata', '6 episodi della stessa serie in un giorno', c.binge >= 6],
    ['night', 'Nottambulo', '5 visioni finite tra mezzanotte e le 5', c.night >= 5],
    ['share', 'Generoso', 'Condivide un server con tutti', c.servers >= 1],
    ['likes25', 'Popolare', '25 mi piace ricevuti', c.likes >= 25]
  ];
  return b.map(([id, name, desc, got]) => ({ id, name, desc, got: !!got }));
}

// Chi e' online adesso: ogni app aperta con l'account bussa qui ogni minuto (e insieme
// chiede quanti sono online). Conta chi ha bussato negli ultimi 3 minuti o sta guardando;
// chi nasconde cosa guarda non compare.
const ONLINE_WINDOW = 180;
async function socialOnline(env, me) {
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS presence(user_id INTEGER PRIMARY KEY, t REAL NOT NULL)').run();
  await env.DB.prepare('INSERT INTO presence(user_id, t) VALUES(?, ?) ON CONFLICT(user_id) DO UPDATE SET t = excluded.t').bind(me, now()).run();
  const rows = (await env.DB.prepare('SELECT p.user_id FROM presence p JOIN users u ON u.id = p.user_id ' +
    'WHERE p.t > ? AND u.disabled = 0 AND u.share_activity = 1 AND u.id != ?').bind(now() - ONLINE_WINDOW, me).all()).results;
  const ids = new Set(rows.map((r) => r.user_id));
  for (const id of (await watchingNow(env, me)).keys()) if (id !== me) ids.add(id);
  return [...ids].sort((a, b) => a - b);
}

async function socialRoutes(request, env, url, path, method, user) {
  if (!path.startsWith('/social/')) return null;
  if (path === '/social/online' && method === 'GET') return json({ online: await socialOnline(env, user.id) });
  await ensureSocial(env);
  await ensureServerCols(env);
  const origin = new URL(request.url).origin;
  const prof = await publicProfiles(env, origin, null);
  // Le attivita' di tutti: chi sta guardando adesso e le visioni finite
  if (path === '/social/feed' && method === 'GET') {
    const watching = await watchingNow(env, user.id);
    const names = new Map((await env.DB.prepare('SELECT id, username FROM users WHERE disabled = 0').all()).results
      .map((u) => [u.id, u.username]));
    const live = [];
    for (const [id, list] of watching) {
      for (const w of list) live.push({ user: { id, username: names.get(id) || '', me: id === user.id }, ...w });
    }
    // Le locandine di cosa si sta guardando (dai titoli gia' noti)
    const keyOf = (w) => (w.tmdb ? (w.kind === 'episode' ? 's' : 'm') + w.tmdb : '');
    const lk = [...new Set(live.map(keyOf).filter(Boolean))];
    const lmeta = lk.length ? await titlesFor(env, lk) : {};
    for (const w of live) {
      const m = lmeta[keyOf(w)];
      if (m && m.poster) w.poster = 'https://image.tmdb.org/t/p/w342' + m.poster;
    }
    return json({ now: socialDecorate(prof, live), events: socialDecorate(prof, await socialEvents(env, user.id, 0, SOCIAL_DAYS, SOCIAL_MAX)) });
  }
  // Tutti gli account: chi sono, cosa guardano adesso, quanti server condividono
  if (path === '/social/people' && method === 'GET') {
    const rows = (await env.DB.prepare('SELECT u.id, u.username, u.share_activity, ' +
      '(SELECT COUNT(*) FROM servers s WHERE s.user_id = u.id AND s.friends = 1) AS servers, ' +
      '(SELECT MAX(day) FROM watch_log w WHERE w.user_id = u.id) AS last FROM users u WHERE u.disabled = 0 ' +
      'ORDER BY u.username COLLATE NOCASE LIMIT 500').all()).results;
    const watching = await watchingNow(env, user.id);
    const seen = new Map((await env.DB.prepare("SELECT user_id, SUM(k LIKE 'm%') AS m, SUM(k LIKE 'e%') AS e FROM state " +
      'WHERE w = 1 GROUP BY user_id').all()).results.map((r) => [r.user_id, r]));
    return json({ me: user.id, people: rows.map((r) => {
      const open = r.share_activity !== 0 || r.id === user.id;
      const s = seen.get(r.id) || {};
      const lv = socialLevel(s.m, s.e);
      const p = prof.get(r.id) || {};
      return { id: r.id, username: r.username, me: r.id === user.id, hidden: !open, servers: r.servers || 0,
        avatar: p.avatar || '', bio: p.bio || '',
        now: open ? watching.get(r.id) || [] : [], last: open ? r.last || null : null,
        level: open ? lv.level : null, rank: open ? lv.rank : null, progress: open ? Math.min(1, lv.progress) : null,
        movies: open ? s.m || 0 : null, episodes: open ? s.e || 0 : null };
    }) });
  }
  // Il profilo di un account
  const pm = /^\/social\/users\/(\d+)$/.exec(path);
  if (pm && method === 'GET') {
    const id = Number(pm[1]);
    const u = await env.DB.prepare('SELECT id, username, created, share_activity FROM users WHERE id = ? AND disabled = 0').bind(id).first();
    if (!u) fail(404, 'Account non trovato');
    const me = id === user.id;
    await ensureCreds(env);
    const t = now();
    const servers = (await env.DB.prepare('SELECT s.sid, s.name, c.last_seen FROM servers s ' +
      'LEFT JOIN server_creds c ON c.sid = s.sid AND c.owner_id = s.user_id WHERE s.user_id = ? AND s.friends = 1 ORDER BY s.name')
      .bind(id).all()).results.map((s) => ({ sid: s.sid, name: s.name || 'PC', online: s.last_seen ? t - s.last_seen < ONLINE_SECONDS : null }));
    const p = prof.get(id) || {};
    const out = { user: { id: u.id, username: u.username, me, since: u.created, hidden: !me && u.share_activity === 0,
      avatar: p.avatar || '', bio: p.bio || '' }, servers };
    if (out.user.hidden) return json(out);
    const likes = await env.DB.prepare('SELECT COUNT(*) n FROM social_likes WHERE owner_id = ?').bind(id).first('n');
    const seen = await socialSeen(env, id);
    // Per i titoli: la giornata con piu' episodi della stessa serie, le visioni di notte
    const binge = await env.DB.prepare("SELECT COUNT(DISTINCT k) n FROM watch_log WHERE user_id = ? AND done = 1 AND kind = 'episode' " +
      "GROUP BY day, substr(k, 1, instr(k || ':', ':') - 1) ORDER BY n DESC LIMIT 1").bind(id).first('n');
    const night = await env.DB.prepare('SELECT COUNT(*) n FROM (SELECT DISTINCT day, k FROM watch_log WHERE user_id = ? AND done = 1 AND hour < 5)')
      .bind(id).first('n');
    const counts = { ...seen.counts, likes: likes || 0 };
    return json({ ...out, now: (await watchingNow(env, user.id)).get(id) || [],
      counts, level: socialLevel(counts.movies, counts.episodes),
      badges: socialBadges({ ...counts, binge: binge || 0, night: night || 0, servers: servers.length }),
      movies: seen.movies, shows: seen.shows, common: me ? null : await socialCommon(env, user.id, id),
      events: socialDecorate(prof, await socialEvents(env, user.id, id, 90, 30)) });
  }
  // Commenti a una visione (anche alle tue); li cancella chi li ha scritti o chi ha visto
  if (path === '/social/comments' && method === 'POST') {
    const b = await body(request);
    const m = /^(\d+):(\d{4}-\d\d-\d\d):([^:]{2,90})$/.exec(String(b.ev || ''));
    const text = cleanText(b.text, COMMENT_MAX);
    if (!m) fail(400, 'Visione non valida');
    if (!text) fail(400, 'Scrivi qualcosa');
    const owner = Number(m[1]);
    const who = await env.DB.prepare('SELECT share_activity FROM users WHERE id = ? AND disabled = 0').bind(owner).first();
    if (!who || (who.share_activity === 0 && owner !== user.id)) fail(404, 'Visione non trovata');
    const found = (await socialEvents(env, user.id, owner, 365, 400)).find((e) => e.id === b.ev);
    if (!found) fail(404, 'Visione non trovata');
    const n = await env.DB.prepare('SELECT COUNT(*) n FROM social_comments WHERE ev = ? AND user_id = ? AND t > ?')
      .bind(b.ev, user.id, now() - 60).first('n');
    if (n >= 5) fail(429, 'Piano: aspetta un attimo');
    const r = await env.DB.prepare('INSERT INTO social_comments(ev, user_id, owner_id, text, t) VALUES(?,?,?,?,?)')
      .bind(b.ev, user.id, owner, text, now()).run();
    // Avvisi: a chi ha visto e a chi aveva gia' commentato (non a chi scrive)
    const others = (await env.DB.prepare('SELECT DISTINCT user_id FROM social_comments WHERE ev = ? AND user_id != ?')
      .bind(b.ev, user.id).all()).results.map((x) => x.user_id);
    const to = new Set([owner, ...others]);
    to.delete(user.id);
    for (const uid of to) {
      await notifySafe(env, uid, 'friends', user.username + (uid === owner ? ' ha commentato' : ' ha risposto'),
        '«' + found.title + '»: ' + text.slice(0, 120), user.id, socialLink(b.ev));
    }
    return json({ ok: true, id: r.meta.last_row_id });
  }
  const cm = /^\/social\/comments\/(\d+)$/.exec(path);
  if (cm && method === 'DELETE') {
    const c = await env.DB.prepare('SELECT user_id, owner_id FROM social_comments WHERE id = ?').bind(Number(cm[1])).first();
    if (!c) return json({ ok: true });
    if (c.user_id !== user.id && c.owner_id !== user.id) fail(403, 'Non è tuo');
    await env.DB.prepare('DELETE FROM social_comments WHERE id = ?').bind(Number(cm[1])).run();
    return json({ ok: true });
  }
  // Mi piace (o non piu') a una visione di un altro account
  let lm = null;
  if (path.startsWith('/social/likes/')) {
    try { lm = /^(\d+):(\d{4}-\d\d-\d\d):([^:]{2,90})$/.exec(decodeURIComponent(path.slice(14))); } catch (e) { lm = null; }
  }
  if (lm && (method === 'POST' || method === 'DELETE')) {
    const owner = Number(lm[1]);
    const ev = owner + ':' + lm[2] + ':' + lm[3];
    if (owner === user.id) fail(400, 'Questa visione è tua');
    const who = await env.DB.prepare('SELECT username, share_activity FROM users WHERE id = ? AND disabled = 0').bind(owner).first();
    if (!who || who.share_activity === 0) fail(404, 'Visione non trovata');
    if (method === 'DELETE') {
      await env.DB.prepare('DELETE FROM social_likes WHERE ev = ? AND user_id = ?').bind(ev, user.id).run();
    } else {
      const found = (await socialEvents(env, user.id, owner, 365, 400)).find((e) => e.id === ev);
      if (!found) fail(404, 'Visione non trovata');
      const r = await env.DB.prepare('INSERT OR IGNORE INTO social_likes(ev, user_id, owner_id, t) VALUES(?,?,?,?)')
        .bind(ev, user.id, owner, now()).run();
      if (r.meta.changes) {
        await notifySafe(env, owner, 'friends', user.username + ' ha messo mi piace',
          'A «' + found.title + '»' + (found.episodes.length ? ' (' + (found.episodes.length === 1 ? '1 episodio' : found.episodes.length + ' episodi') + ')' : '') +
          ', che hai visto ' + (found.day === romeTime(now()).day ? 'oggi' : 'il ' + found.day.slice(8) + '/' + found.day.slice(5, 7)), user.id, socialLink(ev));
      }
    }
    const n = await env.DB.prepare('SELECT COUNT(*) n FROM social_likes WHERE ev = ?').bind(ev).first('n');
    return json({ ok: true, likes: n || 0, liked: method === 'POST' });
  }
  return null;
}

// ---- Trasmetti attraverso l'account: le TV con l'app BunkerPlex (aperta e con l'account)
// si fanno vive qui; il telefono dello stesso account le vede e le comanda da ovunque,
// anche da iPhone, fuori casa o sul server di un amico, senza passare da un server.
// La TV dice cosa sta facendo (pagine: 'web', player: 'player') e prende i comandi.
const CAST_ONLINE = 45;           // secondi: oltre, la TV e' spenta o chiusa
const CAST_CMD_TTL = 60;          // un comando non preso entro un minuto non vale piu'
const CAST_CMDS = ['load', 'play', 'pause', 'seek', 'stop', 'volume', 'audio', 'sub'];
const castTables = new WeakSet();     // per database (nei test ognuno ha il suo)
async function ensureCast(env) {
  if (castTables.has(env.DB)) return;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS cast_tvs(user_id INTEGER NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, ' +
    'data TEXT NOT NULL, t REAL NOT NULL, PRIMARY KEY(user_id, id))').run();
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS cast_cmds(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, ' +
    'tv TEXT NOT NULL, data TEXT NOT NULL, t REAL NOT NULL)').run();
  castTables.add(env.DB);
}
const castId = (raw) => String(raw || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);

// Stessa casa? L'indirizzo da cui la TV e il telefono escono su Internet (IPv6: la rete
// /64), o quello nella rete di casa che dice l'app (stessa /24). Non si mandano a nessuno:
// il telefono sa solo se la TV e' «vicina» (near), per collegarsi da solo a cosa guarda.
function castNet(request) {
  const ip = String(request.headers.get('CF-Connecting-IP') || '');
  if (!ip) return '';
  return ip.includes(':') ? ip.split(':').slice(0, 4).join(':') : ip;
}
function castLan(ip) {
  const m = /^(10|172|192)\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip || ''));
  if (!m || (m[1] === '192' && m[2] !== '168') || (m[1] === '172' && (+m[2] < 16 || +m[2] > 31))) return '';
  return m[1] + '.' + m[2] + '.' + m[3];
}

// Lo stato mandato dalla TV, solo i campi che servono
function castSnap(b) {
  const num = (x) => (typeof x === 'number' && isFinite(x) && x >= 0 && x < 1e7 ? Math.round(x * 10) / 10 : 0);
  const list = (x) => (Array.isArray(x) ? x.slice(0, 40).map((v) => cleanText(v, 60)) : []);
  const idx = (x) => (Number.isInteger(x) && x >= -1 && x < 100 ? x : -1);
  return { source: b.source === 'player' ? 'player' : 'web', sid: cleanText(b.sid, 64),
    state: ['playing', 'paused', 'loading', 'stopped', 'idle', 'gone'].includes(b.state) ? b.state : 'idle',
    item: Number.isInteger(b.item) && b.item > 0 ? b.item : 0, title: cleanText(b.title, 160), subtitle: cleanText(b.subtitle, 160),
    position: num(b.position), duration: num(b.duration), audios: list(b.audios), audio: Math.max(0, idx(b.audio)),
    subs: list(b.subs), sub: idx(b.sub), volume: Number.isInteger(b.volume) ? Math.max(0, Math.min(100, b.volume)) : null,
    // L'app Samsung dice la sua versione: il telefono Android propone di aggiornarla
    tz: b.tz && typeof b.tz === 'object' ? { ver: cleanText(b.tz.ver, 20), latest: cleanText(b.tz.latest, 20),
      ip: /^\d{1,3}(\.\d{1,3}){3}$/.test(String(b.tz.ip || '')) ? String(b.tz.ip) : '' } : null };
}

async function castRoutes(request, env, path, method, user) {
  if (!path.startsWith('/cast/')) return null;
  await ensureCast(env);
  const t = now();
  // La TV: stato e comandi in attesa
  if (path === '/cast/tv' && method === 'POST') {
    const b = await body(request);
    const id = castId(b.id);
    if (!id) fail(400, 'TV senza nome');
    const snap = castSnap(b);
    snap.net = castNet(request);
    snap.lan = castLan(b.ip);
    const row = await env.DB.prepare('SELECT data, t FROM cast_tvs WHERE user_id = ? AND id = ?').bind(user.id, id).first();
    const old = row ? JSON.parse(row.data) : null;
    // Le pagine non coprono il player che sta andando (l'app ha il player davanti)
    const covered = old && old.source === 'player' && snap.source === 'web' && old.state !== 'stopped' && t - row.t < 30;
    const same = old && JSON.stringify({ ...old, position: 0 }) === JSON.stringify({ ...snap, position: 0 });
    // Scrive solo se cambia qualcosa, o ogni tanto (la posizione la stima il telefono)
    if (!covered && (!row || !same || t - row.t > (snap.state === 'playing' ? 5 : 25))) {
      await env.DB.prepare('INSERT INTO cast_tvs(user_id, id, name, data, t) VALUES (?, ?, ?, ?, ?) ' +
        'ON CONFLICT(user_id, id) DO UPDATE SET name = excluded.name, data = excluded.data, t = excluded.t')
        .bind(user.id, id, cleanText(b.name, 60) || 'TV', JSON.stringify(snap), t).run();
    }
    if (snap.state === 'stopped' || snap.state === 'gone') return json({ commands: [], remotes: 0 });
    const cmds = (await env.DB.prepare('SELECT id, data, t FROM cast_cmds WHERE user_id = ? AND tv = ? ORDER BY id')
      .bind(user.id, id).all()).results;
    const take = [], drop = [];
    for (const c of cmds) {
      const d = JSON.parse(c.data);
      if (t - c.t > CAST_CMD_TTL) { drop.push(c.id); continue; }
      // Un altro titolo dello stesso server lo apre il player; di un altro server le pagine
      // (dopo lo stop del player). I comandi del player li prende solo il player.
      const forPlayer = snap.source === 'player' && (d.cmd !== 'load' || d.sid === snap.sid);
      const forPages = snap.source === 'web' && !covered && d.cmd === 'load';
      if (forPlayer || forPages) { take.push(d); drop.push(c.id); } else if (snap.source === 'player') break;
      else if (d.cmd !== 'load') drop.push(c.id);
    }
    if (drop.length) await env.DB.prepare(`DELETE FROM cast_cmds WHERE id IN (${drop.map(() => '?').join(',')})`).bind(...drop).run();
    return json({ commands: take, remotes: 0 });
  }
  // Il telefono: le TV dell'account accese
  if (path === '/cast/tvs' && method === 'GET') {
    const rows = (await env.DB.prepare('SELECT id, name, data, t FROM cast_tvs WHERE user_id = ? AND t > ? ORDER BY name')
      .bind(user.id, t - CAST_ONLINE).all()).results;
    await env.DB.prepare('DELETE FROM cast_tvs WHERE user_id = ? AND t < ?').bind(user.id, t - 30 * 86400).run();
    const net = castNet(request), lan = castLan(new URL(request.url).searchParams.get('lan'));
    const tvs = rows.map((r) => {
      const { net: tnet, lan: tlan, ...d } = JSON.parse(r.data);
      const near = !!((net && tnet === net) || (lan && tlan === lan));
      return { id: r.id, name: r.name, age: Math.round((t - r.t) * 10) / 10, ...d, near };
    });
    return json({ tvs: tvs.filter((x) => x.state !== 'gone') });
  }
  const m = /^\/cast\/tvs\/([A-Za-z0-9_-]{1,40})\/cmd$/.exec(path);
  if (m && method === 'POST') {
    const b = await body(request);
    if (!CAST_CMDS.includes(b.cmd)) fail(400, 'Comando non valido');
    const tv = await env.DB.prepare('SELECT t FROM cast_tvs WHERE user_id = ? AND id = ?').bind(user.id, m[1]).first();
    if (!tv || t - tv.t > CAST_ONLINE) fail(404, 'TV non trovata: accendila e apri BunkerPlex');
    const d = { cmd: b.cmd };
    const n = (x) => (typeof x === 'number' && isFinite(x) ? x : 0);
    if (b.cmd === 'load') {
      if (!Number.isInteger(b.item) || b.item <= 0) fail(400, 'Titolo non valido');
      Object.assign(d, { sid: cleanText(b.sid, 64), item: b.item, at: b.at === null || b.at === undefined ? null : Math.max(0, n(b.at)) });
    }
    if (b.cmd === 'seek') d.to = Math.max(0, n(b.to));
    if (b.cmd === 'volume') d.by = Math.max(-100, Math.min(100, Math.round(n(b.by))));
    if (b.cmd === 'audio' || b.cmd === 'sub') d.i = Math.max(-1, Math.min(99, Math.round(n(b.i))));
    await env.DB.prepare('INSERT INTO cast_cmds(user_id, tv, data, t) VALUES (?, ?, ?, ?)').bind(user.id, m[1], JSON.stringify(d), t).run();
    return json({ ok: true });
  }
  return null;
}

// ---- Guardare insieme: due o piu' amici vedono lo stesso titolo, ognuno dal suo
// dispositivo e sincronizzati (play, pausa, salti, episodio dopo). Passa dall'account,
// quindi va ovunque e anche senza un server proprio: ognuno legge il video dal server
// del titolo (il proprietario o i suoi amici, come sempre).
// La sala tiene un «orologio»: posizione + istante; chi agisce lo sposta (ver+1), il
// primo entrato che sta guardando lo tiene in pari col suo video vero.
const PARTY_ALIVE = 40;           // secondi senza notizie: quel membro non c'e' piu'
const PARTY_WAIT = 15 * 60;       // un invito vale finche' qualcuno guarda, o 15 minuti
const PARTY_MAX = 8;              // persone per sala
let partyTables = false;
async function ensureParty(env) {
  if (partyTables) return;
  await env.DB.batch([
    env.DB.prepare('CREATE TABLE IF NOT EXISTS parties(code TEXT PRIMARY KEY, owner INTEGER NOT NULL, sid TEXT NOT NULL, ' +
      'data TEXT NOT NULL, created REAL NOT NULL, t REAL NOT NULL)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS party_members(code TEXT NOT NULL, user_id INTEGER NOT NULL, name TEXT NOT NULL, ' +
      'state TEXT NOT NULL, pos REAL NOT NULL, joined REAL NOT NULL, seen REAL NOT NULL, PRIMARY KEY(code, user_id))'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS party_invites(code TEXT NOT NULL, user_id INTEGER NOT NULL, t REAL NOT NULL, ' +
      'declined INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(code, user_id))'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS party_invites_user ON party_invites(user_id)')
  ]);
  partyTables = true;
}

function partyCode() {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const b = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(b, (x) => abc[x % abc.length]).join('');
}
const partyNum = (x, max) => (typeof x === 'number' && isFinite(x) ? Math.max(0, Math.min(x, max || 1e7)) : 0);
// Dove si trova adesso l'orologio della sala
const partyPos = (d, t) => d.pos + (d.playing ? Math.max(0, t - d.at) : 0);

// Chi puo' guardare sul server sid: il proprietario e i suoi amici
async function serverOwner(env, sid) {
  await ensureCreds(env);
  const c = await env.DB.prepare('SELECT owner_id FROM server_creds WHERE sid = ?').bind(sid).first('owner_id');
  if (c) return c;
  return await env.DB.prepare('SELECT user_id FROM servers WHERE sid = ? ORDER BY user_id LIMIT 1').bind(sid).first('user_id');
}
async function canWatchOn(env, owner, uid) {
  return !!owner && (owner === uid || await areFriends(env, owner, uid));
}

async function partyRow(env, code) {
  const r = await env.DB.prepare('SELECT * FROM parties WHERE code = ?').bind(String(code || '').toUpperCase()).first();
  return r ? { ...r, d: JSON.parse(r.data) } : null;
}

async function partyMembers(env, code, t) {
  return (await env.DB.prepare('SELECT user_id, name, state, pos, joined, seen FROM party_members WHERE code = ? AND seen > ? ORDER BY joined, user_id')
    .bind(code, t - PARTY_ALIVE).all()).results;
}

async function partyJson(env, p, me, t) {
  const members = await partyMembers(env, p.code, t);
  const invited = (await env.DB.prepare('SELECT i.user_id, u.username FROM party_invites i JOIN users u ON u.id = i.user_id ' +
    'WHERE i.code = ? AND i.declined = 0').bind(p.code).all()).results
    .filter((r) => !members.some((m) => m.user_id === r.user_id)).map((r) => ({ id: r.user_id, name: r.username }));
  const d = p.d;
  return { code: p.code, sid: p.sid, owner: p.owner, item: d.item, title: d.title, subtitle: d.subtitle || '',
    playing: d.playing, pos: Math.round(partyPos(d, t) * 10) / 10, ver: d.ver, by: d.by || 0, by_name: d.by_name || '',
    act: d.act || '', now: t,
    members: members.map((m) => ({ id: m.user_id, name: m.name, state: m.state, pos: Math.round(m.pos), me: m.user_id === me })),
    invited };
}

async function partySave(env, p, t) {
  await env.DB.prepare('UPDATE parties SET data = ?, t = ? WHERE code = ?').bind(JSON.stringify(p.d), t, p.code).run();
}

async function partyEnter(env, p, user, t) {
  const n = (await env.DB.prepare('SELECT COUNT(*) AS n FROM party_members WHERE code = ? AND seen > ? AND user_id <> ?')
    .bind(p.code, t - PARTY_ALIVE, user.id).first('n')) || 0;
  if (n >= PARTY_MAX) fail(409, 'La sala è piena');
  // Una sala alla volta: entrando qui si esce dalle altre
  await env.DB.prepare('DELETE FROM party_members WHERE user_id = ? AND code <> ?').bind(user.id, p.code).run();
  await env.DB.prepare('INSERT INTO party_members(code, user_id, name, state, pos, joined, seen) VALUES (?, ?, ?, ?, ?, ?, ?) ' +
    'ON CONFLICT(code, user_id) DO UPDATE SET seen = excluded.seen')
    .bind(p.code, user.id, user.username, 'loading', partyPos(p.d, t), t, t).run();
  await env.DB.prepare('DELETE FROM party_invites WHERE code = ? AND user_id = ?').bind(p.code, user.id).run();
}

// Amici da invitare per un titolo del server sid: possono vederlo (sono il proprietario
// o suoi amici) e sono amici di chi invita
async function partyCandidates(env, user, sid) {
  const owner = await serverOwner(env, sid);
  if (!owner) return [];
  // Tutti possono vedere i server condivisi: si invita chiunque (anche il proprietario)
  return (await env.DB.prepare('SELECT id, username AS name FROM users WHERE id <> ? AND disabled = 0 ORDER BY username COLLATE NOCASE LIMIT 500')
    .bind(user.id).all()).results;
}

async function partyInvite(env, p, user, ids, t) {
  const ok = await partyCandidates(env, user, p.sid);
  let sent = 0;
  for (const raw of (Array.isArray(ids) ? ids : []).slice(0, PARTY_MAX)) {
    const f = ok.find((x) => x.id === raw);
    if (!f) continue;
    await env.DB.prepare('INSERT INTO party_invites(code, user_id, t, declined) VALUES (?, ?, ?, 0) ' +
      'ON CONFLICT(code, user_id) DO UPDATE SET t = excluded.t, declined = 0').bind(p.code, f.id, t).run();
    await notifySafe(env, f.id, 'friends', user.username + ' ti invita a guardare insieme',
      '«' + p.d.title + '»' + (p.d.subtitle ? ' · ' + p.d.subtitle : '') + ': tocca per unirti', user.id, 'party/' + p.code);
    sent++;
  }
  return sent;
}

async function partyRoutes(request, env, path, method, user) {
  if (!path.startsWith('/party')) return null;
  await ensureParty(env);
  const t = now();
  // Chi posso invitare per questo server
  if (path === '/party/friends' && method === 'GET') {
    const sid = cleanText(new URL(request.url).searchParams.get('sid'), 64);
    return json({ friends: sid ? await partyCandidates(env, user, sid) : [] });
  }
  // Nuova sala: il titolo, a che punto e gli amici invitati
  if (path === '/party' && method === 'POST') {
    const b = await body(request);
    const sid = cleanText(b.sid, 64);
    if (!sid || !Number.isInteger(b.item) || b.item <= 0) fail(400, 'Titolo non valido');
    if (!(await canWatchOn(env, await serverOwner(env, sid), user.id))) fail(403, 'Questo server non è tuo né condiviso');
    // Pulizia: sale finite da un giorno
    await env.DB.prepare('DELETE FROM party_members WHERE seen < ?').bind(t - 86400).run();
    await env.DB.prepare('DELETE FROM party_invites WHERE t < ?').bind(t - 86400).run();
    await env.DB.prepare('DELETE FROM parties WHERE t < ?').bind(t - 86400).run();
    let code = partyCode();
    while (await partyRow(env, code)) code = partyCode();
    const d = { item: b.item, title: cleanText(b.title, 160) || 'Video', subtitle: cleanText(b.subtitle, 160),
      playing: b.playing !== false, pos: partyNum(b.pos), at: t, ver: 1, by: user.id, by_name: user.username, act: 'start' };
    await env.DB.prepare('INSERT INTO parties(code, owner, sid, data, created, t) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(code, user.id, sid, JSON.stringify(d), t, t).run();
    const p = { code, owner: user.id, sid, d };
    await partyEnter(env, p, user, t);
    const sent = await partyInvite(env, p, user, b.invite, t);
    return json({ ...(await partyJson(env, p, user.id, t)), sent });
  }
  // Gli inviti per me ancora validi
  if (path === '/party/invites' && method === 'GET') {
    const rows = (await env.DB.prepare('SELECT p.*, i.t AS it FROM party_invites i JOIN parties p ON p.code = i.code ' +
      'WHERE i.user_id = ? AND i.declined = 0 AND i.t > ? ORDER BY i.t DESC').bind(user.id, t - PARTY_WAIT * 4).all()).results;
    const out = [];
    for (const r of rows) {
      const members = await partyMembers(env, r.code, t);
      if (!members.length && t - r.it > PARTY_WAIT) continue;
      if (members.some((m) => m.user_id === user.id)) continue;
      const d = JSON.parse(r.data);
      const host = await env.DB.prepare('SELECT username FROM users WHERE id = ?').bind(r.owner).first('username');
      out.push({ code: r.code, sid: r.sid, item: d.item, title: d.title, subtitle: d.subtitle || '',
        from: { id: r.owner, name: host || '' }, members: members.map((m) => m.name), pos: Math.round(partyPos(d, t)) });
    }
    return json({ invites: out });
  }
  const m = /^\/party\/([A-Za-z0-9]{6})(?:\/(join|tick|act|leave|decline|invite))?$/.exec(path);
  if (!m) return null;
  const p = await partyRow(env, m[1]);
  if (!p) fail(404, 'Questa visione insieme è finita');
  const what = m[2] || '';
  const inside = !!(await env.DB.prepare('SELECT 1 FROM party_members WHERE code = ? AND user_id = ?').bind(p.code, user.id).first());
  if (what === 'decline' && method === 'POST') {
    await env.DB.prepare('UPDATE party_invites SET declined = 1 WHERE code = ? AND user_id = ?').bind(p.code, user.id).run();
    return json({ ok: true });
  }
  if (what === 'join' && method === 'POST') {
    // Entra chi e' invitato o chi e' amico di chi ha aperto la sala (col codice), se puo' vedere quel server
    const invited = !!(await env.DB.prepare('SELECT 1 FROM party_invites WHERE code = ? AND user_id = ?').bind(p.code, user.id).first());
    if (!inside && !invited && p.owner !== user.id && !(await areFriends(env, p.owner, user.id))) fail(403, 'Non sei stato invitato');
    if (!(await canWatchOn(env, await serverOwner(env, p.sid), user.id))) fail(403, 'Non puoi vedere i titoli di questo server');
    if (!(await partyMembers(env, p.code, t)).length && t - p.t > PARTY_WAIT) fail(404, 'Questa visione insieme è finita');
    await partyEnter(env, p, user, t);
    return json(await partyJson(env, p, user.id, t));
  }
  if (!inside) fail(403, 'Non sei in questa visione insieme');
  if (what === 'leave' && method === 'POST') {
    await env.DB.prepare('DELETE FROM party_members WHERE code = ? AND user_id = ?').bind(p.code, user.id).run();
    return json({ ok: true });
  }
  if (what === 'invite' && method === 'POST') {
    const sent = await partyInvite(env, p, user, (await body(request)).invite, t);
    return json({ ...(await partyJson(env, p, user.id, t)), sent });
  }
  if (what === '' && method === 'GET') return json(await partyJson(env, p, user.id, t));
  // Ogni secondo e mezzo: dove sono io; risponde con lo stato della sala
  if (what === 'tick' && method === 'POST') {
    const b = await body(request);
    const state = ['playing', 'paused', 'loading'].includes(b.state) ? b.state : 'loading';
    const pos = partyNum(b.pos);
    await env.DB.prepare('UPDATE party_members SET state = ?, pos = ?, seen = ? WHERE code = ? AND user_id = ?')
      .bind(state, pos, t, p.code, user.id).run();
    // Il primo entrato che guarda tiene l'orologio in pari col suo video (se ha gia' visto
    // l'ultimo comando e da qualche secondo): gli altri seguono lui, non un orologio teorico
    const members = await partyMembers(env, p.code, t);
    const lead = members.find((x) => x.state === 'playing') || null;
    const d = p.d;
    if (lead && lead.user_id === user.id && state === 'playing' && d.playing && b.item === d.item && b.ver === d.ver &&
      t - d.at > 3 && Math.abs(pos - partyPos(d, t)) < 30) {
      d.pos = pos; d.at = t;
      await partySave(env, p, t);
    } else if (t - p.t > 60) {
      await env.DB.prepare('UPDATE parties SET t = ? WHERE code = ?').bind(t, p.code).run();
    }
    return json(await partyJson(env, p, user.id, t));
  }
  // Un comando di qualcuno: vale per tutti
  if (what === 'act' && method === 'POST') {
    const b = await body(request);
    const d = p.d;
    const act = ['play', 'pause', 'seek', 'item'].includes(b.act) ? b.act : '';
    if (!act) fail(400, 'Comando non valido');
    if (act === 'item') {
      if (!Number.isInteger(b.item) || b.item <= 0) fail(400, 'Titolo non valido');
      d.item = b.item; d.title = cleanText(b.title, 160) || d.title; d.subtitle = cleanText(b.subtitle, 160);
      d.pos = partyNum(b.pos); d.playing = true;
    } else {
      if (act === 'play') d.playing = true;
      if (act === 'pause') d.playing = false;
      d.pos = typeof b.pos === 'number' ? partyNum(b.pos) : partyPos(d, t);
    }
    d.at = t; d.ver = (d.ver || 0) + 1; d.by = user.id; d.by_name = user.username; d.act = act;
    await partySave(env, p, t);
    return json(await partyJson(env, p, user.id, t));
  }
  return null;
}

// ---- Richieste: chiedere a tutti un film o una serie che non c'e'.
// Dal 15/12/2026 le richieste sono globali: chi chiede sceglie il titolo (TMDB, chiave
// comune) e la richiesta la vedono tutti in «Richieste». Uno o piu' utenti possono
// prenderla in carico («Me ne occupo»). Quando il titolo compare nel catalogo
// condiviso di un server qualsiasi (/server/catalog, ogni ~15 min) la richiesta e'
// evasa da sola e chi l'ha chiesta riceve «<utente> ha inserito il titolo richiesto su
// <server>». Chi chiede puo' annullarla. requests.to_id resta 0 (prima: l'amico scelto),
// by_id e' chi l'ha inserito; chi l'ha presa in carico sta in request_takers.
let requestTables = false;
const REQUEST_OPEN_MAX = 30;        // richieste aperte per account
const REQUEST_KEEP_DAYS = 60;       // quelle chiuse si tengono 2 mesi
async function ensureRequests(env) {
  if (requestTables) return requestsMigrate(env);
  await ensureLists(env);
  await env.DB.batch([
    env.DB.prepare('CREATE TABLE IF NOT EXISTS requests(id INTEGER PRIMARY KEY, from_id INTEGER NOT NULL, to_id INTEGER NOT NULL, ' +
      "k TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', state TEXT NOT NULL, sid TEXT, created REAL NOT NULL, t REAL NOT NULL)"),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS requests_to ON requests(to_id, state)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS requests_from ON requests(from_id, state)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS request_takers(rid INTEGER NOT NULL, user_id INTEGER NOT NULL, t REAL NOT NULL, ' +
      'PRIMARY KEY(rid, user_id))'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS request_takers_user ON request_takers(user_id)')
  ]);
  const cols = (await env.DB.prepare('PRAGMA table_info(requests)').all()).results.map((c) => c.name);
  if (!cols.includes('by_id')) await env.DB.prepare('ALTER TABLE requests ADD COLUMN by_id INTEGER').run();
  requestTables = true;
  await requestsMigrate(env);
}
// Le richieste di prima, fatte a un amico: diventano globali, l'amico le ha in carico
async function requestsMigrate(env) {
  if (await env.DB.prepare('SELECT 1 FROM requests WHERE to_id <> 0 LIMIT 1').first()) {
    await env.DB.batch([
      env.DB.prepare('INSERT OR IGNORE INTO request_takers(rid, user_id, t) SELECT id, to_id, t FROM requests WHERE to_id <> 0'),
      env.DB.prepare("UPDATE requests SET by_id = to_id WHERE to_id <> 0 AND state = 'done' AND by_id IS NULL"),
      env.DB.prepare("UPDATE requests SET state = 'open', t = ? WHERE to_id <> 0 AND state = 'no'").bind(now()),
      env.DB.prepare('UPDATE requests SET to_id = 0 WHERE to_id <> 0')
    ]);
  }
}

// I server di un utente che condivide con gli altri, col loro catalogo condiviso
async function sharedServersOf(env, uid) {
  await ensureServerCols(env);
  await ensureCatalogs(env);
  return (await env.DB.prepare('SELECT s.sid, s.name, k.shared AS keys FROM servers s LEFT JOIN catalogs k ON k.sid = s.sid ' +
    'WHERE s.user_id = ? AND s.friends = 1').bind(uid).all()).results;
}
function serverWith(servers, k) {
  return servers.find((s) => s.keys && (' ' + s.keys + ' ').includes(' ' + k + ' ')) || null;
}

// Chi puo' aggiungere titoli: gli altri utenti con almeno un server condiviso
async function requestFriends(env, user) {
  await ensureServerCols(env);
  const rows = (await env.DB.prepare('SELECT u.id, u.username, s.name FROM servers s JOIN users u ON u.id = s.user_id ' +
    'WHERE s.friends = 1 AND u.disabled = 0 AND u.id <> ? ORDER BY u.username COLLATE NOCASE').bind(user.id).all()).results;
  const by = new Map();
  for (const r of rows) (by.get(r.id) || by.set(r.id, { id: r.id, name: r.username, servers: [] }).get(r.id)).servers.push(r.name || 'PC');
  return [...by.values()];
}

// Un server condiviso di un altro utente che ha gia' il titolo
async function requestHasAlready(env, uid, k) {
  await ensureServerCols(env);
  await ensureCatalogs(env);
  return await env.DB.prepare('SELECT s.sid, s.name, u.id AS uid, u.username FROM servers s JOIN catalogs k ON k.sid = s.sid ' +
    "JOIN users u ON u.id = s.user_id WHERE s.friends = 1 AND u.disabled = 0 AND s.user_id <> ? AND (' ' || k.shared || ' ') LIKE ? LIMIT 1")
    .bind(uid, '% ' + k + ' %').first();
}

function requestJson(r, meta, names, takers) {
  const m = meta[r.k] || {};
  return { id: r.id, k: r.k, kind: r.k[0] === 's' ? 'show' : 'movie', tmdb: Number(r.k.slice(1)), title: m.title || '',
    year: m.year || null, poster: m.poster ? 'https://image.tmdb.org/t/p/w342' + m.poster : null, note: r.note || '',
    state: r.state, sid: r.sid || null, created: r.created, t: r.t,
    from: { id: r.from_id, name: names[r.from_id] || '' },
    by: r.by_id ? { id: r.by_id, name: names[r.by_id] || '' } : null,
    takers: (takers[r.id] || []).map((id) => ({ id, name: names[id] || '' })) };
}

// Evasa: avviso a chi l'ha chiesta («<utente> ha inserito il titolo richiesto su <server>»)
// e a chi l'aveva presa in carico, che non deve piu' farlo
async function requestClose(env, r, by, sid, serverName) {
  const t = now();
  await env.DB.prepare("UPDATE requests SET state = 'done', by_id = ?, sid = ?, t = ? WHERE id = ?").bind(by, sid || null, t, r.id).run();
  const meta = await titlesFor(env, [r.k]);
  const title = '«' + ((meta[r.k] && meta[r.k].title) || 'Il titolo') + '»';
  const who = await env.DB.prepare('SELECT username FROM users WHERE id = ?').bind(by).first('username') || 'Un utente';
  await notifySafe(env, r.from_id, 'friends', title + ' è arrivato',
    who + ' ha inserito il titolo richiesto' + (serverName ? ' su ' + serverName : '') + '. Tocca per aprirlo.', by,
    (sid && titleLink(sid, r.k)) || '#/richieste');
  const others = (await env.DB.prepare('SELECT user_id FROM request_takers WHERE rid = ? AND user_id <> ?').bind(r.id, by).all()).results;
  for (const o of others) {
    await notifySafe(env, o.user_id, 'friends', title + ': non serve più',
      who + ' l\'ha già inserito' + (serverName ? ' su ' + serverName : '') + '. Grazie lo stesso!', by, '#/richieste');
  }
}

// Dal catalogo appena ricevuto: le richieste aperte (di altri) che ora ci sono
async function requestsFromCatalog(env, srv, shared) {
  if (!shared.length) return;
  try {
    await ensureRequests(env);
    await ensureServerCols(env);
    const s = await env.DB.prepare('SELECT user_id, friends, name FROM servers WHERE sid = ? ORDER BY user_id LIMIT 1').bind(srv.sid).first();
    if (!s || !s.friends) return;
    const owner = (await serverOwner(env, srv.sid)) || s.user_id;
    const open = (await env.DB.prepare("SELECT * FROM requests WHERE state = 'open' AND from_id <> ?").bind(owner).all()).results;
    if (!open.length) return;
    const has = new Set(shared);
    for (const r of open) {
      if (!has.has(r.k)) continue;
      await requestClose(env, r, owner, srv.sid, s.name || 'PC');
      await ensureWatchAlerts(env);
      await env.DB.prepare('INSERT INTO watch_alerts(user_id, k, t) VALUES(?,?,?) ON CONFLICT(user_id, k) DO UPDATE SET t = excluded.t')
        .bind(r.from_id, r.k, now()).run();
    }
  } catch (e) { /* le richieste non fanno fallire il catalogo */ }
}

// Cerca film e serie su TMDB per chiederli (in italiano, con locandina)
async function requestSearch(env, q) {
  const key = String(env.TMDB_KEY || '');
  if (!/^[0-9a-f]{32}$/.test(key)) fail(503, 'Ricerca non disponibile');
  const r = await fetch('https://api.themoviedb.org/3/search/multi?include_adult=false&language=it-IT&query=' +
    encodeURIComponent(q) + '&api_key=' + key);
  if (!r.ok) fail(502, 'La ricerca non risponde, riprova tra poco');
  const d = await r.json();
  return (d.results || []).filter((x) => x.media_type === 'movie' || x.media_type === 'tv').slice(0, 16).map((x) => {
    const date = String(x.release_date || x.first_air_date || '');
    return { k: (x.media_type === 'tv' ? 's' : 'm') + x.id, kind: x.media_type === 'tv' ? 'show' : 'movie',
      title: String(x.title || x.name || '').slice(0, 200), year: Number(date.slice(0, 4)) || null,
      poster: x.poster_path ? 'https://image.tmdb.org/t/p/w185' + x.poster_path : null,
      overview: String(x.overview || '').slice(0, 300) };
  });
}

async function requestRoutes(request, env, url, path, method, user) {
  if (path !== '/requests' && !path.startsWith('/requests/')) return null;
  await ensureRequests(env);
  const t = now();

  if (path === '/requests/search' && method === 'GET') {
    const q = cleanText(url.searchParams.get('q'), 100);
    return json({ results: q ? await requestSearch(env, q) : [] });
  }

  // Le mie richieste, quelle aperte degli altri (e quelle che ho preso o inserito io),
  // chi puo' aggiungere titoli
  if (path === '/requests' && method === 'GET') {
    await env.DB.prepare("DELETE FROM request_takers WHERE rid IN (SELECT id FROM requests WHERE state <> 'open' AND t < ?)")
      .bind(t - REQUEST_KEEP_DAYS * 86400).run();
    await env.DB.prepare("DELETE FROM requests WHERE state <> 'open' AND t < ?").bind(t - REQUEST_KEEP_DAYS * 86400).run();
    const rows = (await env.DB.prepare('SELECT r.* FROM requests r JOIN users u ON u.id = r.from_id WHERE u.disabled = 0 AND (' +
      "r.from_id = ? OR r.state = 'open' OR r.by_id = ? OR r.id IN (SELECT rid FROM request_takers WHERE user_id = ?)) " +
      'ORDER BY r.t DESC LIMIT 300').bind(user.id, user.id, user.id).all()).results;
    const takers = {};
    if (rows.length) {
      const ids = rows.map((r) => r.id);
      for (const x of (await env.DB.prepare('SELECT rid, user_id FROM request_takers WHERE rid IN (' + ids.map(() => '?').join(',') +
        ') ORDER BY t').bind(...ids).all()).results) (takers[x.rid] || (takers[x.rid] = [])).push(x.user_id);
    }
    const uids = [...new Set(rows.flatMap((r) => [r.from_id, r.by_id].concat(takers[r.id] || [])).filter(Boolean))];
    const names = {};
    if (uids.length) {
      for (const u of (await env.DB.prepare('SELECT id, username FROM users WHERE id IN (' + uids.map(() => '?').join(',') + ')')
        .bind(...uids).all()).results) names[u.id] = u.username;
    }
    const meta = await titlesFor(env, [...new Set(rows.map((r) => r.k))]);
    const out = rows.map((r) => requestJson(r, meta, names, takers));
    // Dove guardare quelle evase: il server di chi l'ha inserito
    for (const r of out) {
      if (r.from.id !== user.id || r.state !== 'done' || !r.by) continue;
      const servers = await sharedServersOf(env, r.by.id);
      const s = servers.find((x) => x.sid === r.sid && serverWith([x], r.k)) || serverWith(servers, r.k);
      r.where = s ? { sid: s.sid, owner: r.by.id, name: s.name || 'PC' } : null;
    }
    const mine = (r) => r.from.id === user.id;
    return json({ sent: out.filter(mine), others: out.filter((r) => !mine(r)), friends: await requestFriends(env, user) });
  }

  // Nuova richiesta, per tutti: {k: m<tmdb>|s<tmdb>, note, title, year}
  if (path === '/requests' && method === 'POST') {
    const b = await body(request);
    const k = catalogKeys([b.k])[0];
    if (!k) fail(400, 'Titolo non valido');
    const meta = await titlesFor(env, [k], { [k]: { title: b.title, year: b.year } });
    const title = (meta[k] && meta[k].title) || cleanText(b.title, 200) || 'un titolo';
    const has = await requestHasAlready(env, user.id, k);
    if (has) fail(409, has.username + ' ha già «' + title + '» su ' + (has.name || 'PC') + ': aprilo da lì');
    if (await env.DB.prepare("SELECT 1 FROM requests WHERE from_id = ? AND k = ? AND state = 'open'")
      .bind(user.id, k).first()) fail(409, 'L\'hai già chiesto: è in «Richieste»');
    const open = await env.DB.prepare("SELECT COUNT(*) AS n FROM requests WHERE from_id = ? AND state = 'open'").bind(user.id).first('n');
    if (open >= REQUEST_OPEN_MAX) fail(429, 'Hai già ' + REQUEST_OPEN_MAX + ' richieste in attesa: annullane qualcuna');
    const note = cleanText(b.note, 200);
    const id = (await env.DB.prepare("INSERT INTO requests(from_id, to_id, k, note, state, created, t) VALUES(?,0,?,?,'open',?,?)")
      .bind(user.id, k, note, t, t).run()).meta.last_row_id;
    // Avviso a chi puo' aggiungerlo: gli altri con un server condiviso
    for (const f of await requestFriends(env, user)) {
      await notifySafe(env, f.id, 'friends', user.username + ' cerca «' + title + '»',
        (note ? '«' + note + '» · ' : '') + 'Se puoi aggiungerlo, prendila in carico in BunkerPlex → Richieste.', user.id, '#/richieste');
    }
    return json({ ok: true, id, title });
  }

  // Chi chiede: cancel; gli altri: take (me ne occupo), leave (lascio), done (l'ho inserito)
  const m = /^\/requests\/(\d+)$/.exec(path);
  if (m && method === 'POST') {
    const r = await env.DB.prepare('SELECT * FROM requests WHERE id = ?').bind(Number(m[1])).first();
    if (!r) fail(404, 'Richiesta non trovata');
    const act = String((await body(request)).act || '');
    const mine = r.from_id === user.id;
    if (act === 'cancel' && mine) {
      await env.DB.batch([env.DB.prepare('DELETE FROM request_takers WHERE rid = ?').bind(r.id),
        env.DB.prepare('DELETE FROM requests WHERE id = ?').bind(r.id)]);
      return json({ ok: true });
    }
    if (mine || r.state !== 'open') fail(400, 'Azione non valida');
    const took = await env.DB.prepare('SELECT 1 FROM request_takers WHERE rid = ? AND user_id = ?').bind(r.id, user.id).first();
    if (act === 'take') {
      if (took) return json({ ok: true });
      await env.DB.prepare('INSERT INTO request_takers(rid, user_id, t) VALUES(?,?,?)').bind(r.id, user.id, t).run();
      const meta = await titlesFor(env, [r.k]);
      await notifySafe(env, r.from_id, 'friends', user.username + ' si occupa di «' + ((meta[r.k] && meta[r.k].title) || 'un titolo') + '»',
        'Quando lo inserisce sul suo server ti arriva un avviso.', user.id, '#/richieste');
      return json({ ok: true });
    }
    if (act === 'leave' && took) {
      await env.DB.prepare('DELETE FROM request_takers WHERE rid = ? AND user_id = ?').bind(r.id, user.id).run();
      return json({ ok: true });
    }
    if (act === 'done' && took) {
      const s = serverWith(await sharedServersOf(env, user.id), r.k);
      await requestClose(env, r, user.id, s ? s.sid : null, s ? (s.name || 'PC') : '');
      return json({ ok: true });
    }
    fail(400, 'Azione non valida');
  }
  return null;
}

// Una voce di «sta guardando», solo i campi che servono e corti
function cleanWatching(w) {
  if (!w || typeof w !== 'object') return null;
  const int = (x) => (Number.isInteger(x) && x >= 0 && x < 1e7 ? x : undefined);
  const out = { title: cleanText(w.title, 120), kind: w.kind === 'episode' ? 'episode' : 'movie', show: cleanText(w.show, 120),
    paused: !!w.paused, position: int(w.position) || 0, duration: int(w.duration) || 0 };
  for (const k of ['year', 'season', 'episode']) if (int(w[k]) !== undefined) out[k] = w[k];
  // Per le statistiche: l'id TMDB (del film o della serie) e i generi
  if (Number.isInteger(w.tmdb) && w.tmdb > 0 && w.tmdb < 1e9) out.tmdb = w.tmdb;
  if (Array.isArray(w.genres)) {
    const g = w.genres.slice(0, 6).map((x) => cleanText(x, 40)).filter(Boolean);
    if (g.length) out.genres = g;
  }
  return out.title || out.show ? out : null;
}

// Rotte con la credenziale del server (/server/...) e quelle pubbliche (/keys)
async function serverRoutes(request, env, path, method) {
  if (path === '/keys' && method === 'GET') {
    const keys = await accessKeys(env);
    return json({ keys: [keys.pub] });
  }
  if (!path.startsWith('/server/') && path !== '/server') return null;
  const srv = await authServer(request, env);

  // Chi sono e di chi sono
  if (path === '/server/me' && method === 'GET') {
    return json({ sid: srv.sid, name: srv.name || '', owner: { id: srv.owner.id, username: srv.owner.username },
      domain: certOn(env) ? env.SERVER_DOMAIN : '' });
  }

  // Chiave TMDB comune (segreto TMDB_KEY): locandine e schede subito, senza che chi
  // installa un server debba crearsi un account su themoviedb.org. Solo ai server collegati.
  // Con lei anche le chiavi comuni dei sottotitoli da internet (segreti SUBDL_KEY e
  // OPENSUBTITLES_KEY): nessuno deve crearsi un account per scaricarli.
  if (path === '/server/tmdb' && method === 'GET') {
    const k = (v) => (/^[A-Za-z0-9_-]{8,128}$/.test(String(v || '')) ? String(v) : '');
    return json({ key: /^[0-9a-f]{32}$/.test(String(env.TMDB_KEY || '')) ? String(env.TMDB_KEY) : '',
      subdl: k(env.SUBDL_KEY), opensubtitles: k(env.OPENSUBTITLES_KEY) });
  }

  // Presenza e indirizzi, ogni pochi minuti. url = indirizzo da fuori casa (vuoto se
  // non c'e' o se il server non si fa raggiungere), lan = nella rete di casa,
  // friends = lo vedono anche gli amici.
  if (path === '/server/heartbeat' && method === 'POST') {
    const b = await body(request);
    const url = cleanUrl(b.url);
    const lan = cleanUrl(b.lan);
    const pub = cleanUrl(b.public);
    const pin = String(b.pin || '');
    if (pin && !/^[0-9a-f]{64}$/.test(pin)) fail(400, 'Impronta non valida');
    const name = String(b.name || '').slice(0, 40);
    const securePort = Number.isInteger(b.secure_port) && b.secure_port > 0 && b.secure_port < 65536 ? b.secure_port : 0;
    const t = now();
    await ensureClaims(env);
    await env.DB.batch([
      env.DB.prepare('UPDATE server_creds SET last_seen = ?, name = ?, version = ?, secure_port = ?, machine = COALESCE(?, machine), ' +
        'build = ? WHERE sid = ?')
        .bind(t, name, String(b.version || '').slice(0, 40), securePort, cleanMachine(b.machine) || null, cleanBuild(b), srv.sid),
      env.DB.prepare('INSERT INTO servers(user_id, sid, name, url, lan, public, friends, pin, t, ip, token_hash) VALUES(?,?,?,?,?,?,?,?,?,?,NULL) ' +
        'ON CONFLICT(user_id, sid) DO UPDATE SET name = excluded.name, url = excluded.url, lan = excluded.lan, ' +
        'public = excluded.public, friends = excluded.friends, pin = excluded.pin, t = excluded.t, ip = excluded.ip, token_hash = NULL')
        .bind(srv.owner_id, srv.sid, name, url, lan, pub, b.friends === true ? 1 : 0, pin, t, netKey(request))
    ]);
    // Il nome nella rete di casa (per il certificato valido): dall'indirizzo lan
    // Salute: tornato acceso dopo un avviso, dischi quasi pieni (vedi checkServers)
    await serverHealth(env, srv, name, b.disks).catch(() => null);
    const names = await syncServerDns(env, srv.sid, lan ? new URL(lan).hostname : '');
    return json({ ok: true, owner: { id: srv.owner.id, username: srv.owner.username }, online_seconds: ONLINE_SECONDS,
      domain: certOn(env) ? env.SERVER_DOMAIN : '', names, release: await latestRelease(env) });
  }

  // Cosa sta guardando adesso un account su questo server: il proprietario o un suo
  // amico (ospite). now = [] quando smette.
  if (path === '/server/activity' && method === 'POST') {
    const b = await body(request);
    const uid = Number(b.user);
    if (!Number.isInteger(uid) || uid <= 0) fail(400, 'Account non valido');
    if (uid !== srv.owner_id && !await areFriends(env, uid, srv.owner_id)) fail(403, 'Account non attivo');
    await ensureActivity(env);
    const items = (Array.isArray(b.now) ? b.now : []).slice(0, 4).map(cleanWatching).filter(Boolean);
    // Il tempo guardato dall'ultima notizia va nelle statistiche
    const prev = await env.DB.prepare('SELECT data, t FROM activity WHERE user_id = ? AND sid = ?').bind(uid, srv.sid).first();
    if (prev) {
      let old = [];
      try { old = JSON.parse(prev.data); } catch (e) { old = []; }
      const t = now();
      await logWatch(env, uid, watchCredits(old, prev.t, items, t), t);
    }
    if (items.length) {
      await env.DB.prepare('INSERT INTO activity(user_id, sid, data, t) VALUES(?,?,?,?) ON CONFLICT(user_id, sid) DO UPDATE SET ' +
        'data = excluded.data, t = excluded.t').bind(uid, srv.sid, JSON.stringify(items), now()).run();
    } else {
      await env.DB.prepare('DELETE FROM activity WHERE user_id = ? AND sid = ?').bind(uid, srv.sid).run();
    }
    return json({ ok: true });
  }

  // Cosa c'e' su questo server, solo come elenco di titoli TMDB (m<id> film, s<id> serie):
  // own = tutto quello che vede il proprietario, shared = quello che vedono i suoi amici.
  // Serve ai consigli «Perché hai visto…»: un titolo consigliato si trova anche su un
  // altro server dell'account o di un amico. Niente nomi, percorsi o file.
  if (path === '/server/catalog' && method === 'POST') {
    const b = await body(request);
    await ensureCatalogs(env);
    const own = catalogKeys(b.own), shared = catalogKeys(b.shared);
    const prev = await env.DB.prepare('SELECT shared, ever FROM catalogs WHERE sid = ?').bind(srv.sid).first();
    const ever = new Set(prev ? ((prev.ever || '') + ' ' + (prev.shared || '')).split(' ').filter(Boolean) : []);
    const added = shared.filter((k) => !ever.has(k));
    for (const k of shared) ever.add(k);
    await env.DB.prepare('INSERT INTO catalogs(sid, own, shared, t, ever) VALUES(?,?,?,?,?) ON CONFLICT(sid) DO UPDATE SET ' +
      'own = excluded.own, shared = excluded.shared, t = excluded.t, ever = excluded.ever')
      .bind(srv.sid, own.join(' '), shared.join(' '), now(), [...ever].join(' ')).run();
    // Richieste evase (prima: chi l'aveva chiesto non riceve anche l'avviso «Da vedere»)
    await requestsFromCatalog(env, srv, shared);
    // Titoli appena arrivati tra quelli condivisi: avviso agli amici che li hanno in «Da vedere»
    // (solo quelli mai avuti prima da questo server, catalogs.ever)
    if (prev) {
      try { await watchlistArrivals(env, srv, added); } catch (e) { /* l'elenco e' salvato comunque */ }
    }
    return json({ ok: true, own: own.length, shared: shared.length });
  }

  // Visti e ripresa di un ospite (amico del proprietario) guardati su questo server:
  // stanno nel suo account e lo seguono ovunque (Francesco 09/12)
  if (path === '/server/state') {
    const url = new URL(request.url);
    const uid = Number(url.searchParams.get('user'));
    if (!Number.isInteger(uid) || uid <= 0) fail(400, 'Account non valido');
    if (uid !== srv.owner_id && !await areFriends(env, uid, srv.owner_id)) fail(403, 'Account non attivo');
    const pid = await stateProfile(env, { id: uid }, url);
    if (method === 'GET') return json(await stateRead(env, uid, pid, Number(url.searchParams.get('since') || 0)));
    if (method === 'POST') return json(await stateWrite(env, uid, pid, (await body(request)).rows));
  }

  // Verifica di un gettone d'accesso, per i server che non sanno controllare la firma.
  // Qui si ricontrolla anche l'amicizia (un amico tolto non entra piu' subito).
  if (path === '/server/verify' && method === 'POST') {
    const c = await readAccess(env, (await body(request)).token);
    // Biglietto di un profilo: vale per i profili del proprietario
    if (c && c.typ === 'profile' && Number(c.sub) === srv.owner_id) return json({ claims: c });
    if (!c || c.typ || c.sid !== srv.sid || c.own !== srv.owner_id) fail(403, 'Gettone non valido');
    if (c.role === 'friend' && !await areFriends(env, Number(c.sub), srv.owner_id)) fail(403, 'Account non attivo');
    return json({ claims: c });
  }

  // Certificato *.<sid>.<dominio>: si avvia con la CSR, poi si chiede a che punto e'
  if (path === '/server/cert/start' && method === 'POST') {
    return json(await certStart(env, srv, (await body(request)).csr));
  }
  if (path === '/server/cert/poll' && method === 'POST') {
    return json(await certPoll(env, srv));
  }

  // Backup del server (visti, raccolte, impostazioni: mai i video), cifrato dal server
  // con una sua chiave. Resta nell'account del proprietario anche se il server sparisce:
  // da un server nuovo dello stesso account si ripristina.
  if (path.startsWith('/server/backup')) {
    const r = await backupRoutes(request, env, srv, path, method);
    if (r) return r;
  }

  // Il server si toglie dall'account (es. il proprietario lo scollega dal PC)
  if (path === '/server' && method === 'DELETE') {
    await dropServerDns(env, srv.sid);
    await ensureCatalogs(env);
    await env.DB.prepare('DELETE FROM catalogs WHERE sid = ?').bind(srv.sid).run();
    await env.DB.batch([
      env.DB.prepare('DELETE FROM server_creds WHERE sid = ?').bind(srv.sid),
      env.DB.prepare('DELETE FROM servers WHERE user_id = ? AND sid = ?').bind(srv.owner_id, srv.sid)
    ]);
    return json({ ok: true });
  }
  fail(404, 'Non trovato');
}

// ---- Backup dei server ------------------------------------------------------------
const BACKUP_PART = 900000;             // caratteri base64 per riga (D1: al massimo 2 MB)
const BACKUP_MAX = 28 * 1024 * 1024;    // base64 di un backup (circa 20 MB)
const BACKUP_KEEP = 3;                  // copie per server
const BACKUP_DAY = 8;                   // copie al giorno per server, al massimo
const BACKUP_AGE = 90 * 86400;          // copie di server spariti: si tengono 90 giorni
let backupTable = false;

async function ensureBackups(env) {
  if (backupTable) return;
  await env.DB.batch([
    env.DB.prepare('CREATE TABLE IF NOT EXISTS backups(id INTEGER PRIMARY KEY, owner_id INTEGER NOT NULL, sid TEXT NOT NULL, ' +
      'name TEXT, server_name TEXT, size INTEGER, t REAL NOT NULL, parts INTEGER NOT NULL, key TEXT NOT NULL)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS backups_owner ON backups(owner_id, t)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS backup_parts(backup_id INTEGER NOT NULL, n INTEGER NOT NULL, data TEXT NOT NULL, ' +
      'PRIMARY KEY(backup_id, n))')
  ]);
  backupTable = true;
}

async function dropBackups(env, ids) {
  for (const id of ids) {
    await env.DB.batch([
      env.DB.prepare('DELETE FROM backup_parts WHERE backup_id = ?').bind(id),
      env.DB.prepare('DELETE FROM backups WHERE id = ?').bind(id)
    ]);
  }
}

// Le copie vecchie dei server che non mandano piu' backup (una volta l'ora, dal cron)
async function pruneBackups(env) {
  await ensureBackups(env);
  const old = await env.DB.prepare('SELECT b.id FROM backups b WHERE b.t < ? AND NOT EXISTS ' +
    '(SELECT 1 FROM backups n WHERE n.sid = b.sid AND n.t > b.t)').bind(now() - BACKUP_AGE).all();
  await dropBackups(env, old.results.map((r) => r.id));
}

async function backupRoutes(request, env, srv, path, method) {
  await ensureBackups(env);
  if (path === '/server/backup' && method === 'POST') {
    const b = await body(request);
    const data = String(b.data || '');
    const key = String(b.key || '');
    if (!data || data.length > BACKUP_MAX || !/^[A-Za-z0-9+/]+=*$/.test(data)) fail(400, 'Backup non valido');
    if (!/^[0-9a-f]{64}$/.test(key)) fail(400, 'Chiave non valida');
    const t = now();
    const recent = await env.DB.prepare('SELECT COUNT(*) AS n FROM backups WHERE sid = ? AND t > ?').bind(srv.sid, t - 86400).first('n');
    if (recent >= BACKUP_DAY) fail(429, 'Troppi backup oggi: riprova domani');
    const parts = Math.ceil(data.length / BACKUP_PART);
    const res = await env.DB.prepare('INSERT INTO backups(owner_id, sid, name, server_name, size, t, parts, key) VALUES(?,?,?,?,?,?,?,?)')
      .bind(srv.owner_id, srv.sid, cleanText(b.name, 80), cleanText(srv.name || b.server_name, 40),
        Number.isInteger(b.size) ? b.size : 0, t, parts, key).run();
    const id = res.meta.last_row_id;
    try {
      for (let n = 0; n < parts; n++) {
        await env.DB.prepare('INSERT INTO backup_parts(backup_id, n, data) VALUES(?,?,?)')
          .bind(id, n, data.slice(n * BACKUP_PART, (n + 1) * BACKUP_PART)).run();
      }
    } catch (e) {
      await dropBackups(env, [id]);
      throw e;
    }
    const extra = await env.DB.prepare('SELECT id FROM backups WHERE sid = ? ORDER BY t DESC LIMIT -1 OFFSET ?')
      .bind(srv.sid, BACKUP_KEEP).all();
    await dropBackups(env, extra.results.map((r) => r.id));
    return json({ ok: true, id, t });
  }
  // I backup di tutti i server del proprietario (per ripristinare su un server nuovo)
  if (path === '/server/backups' && method === 'GET') {
    const rows = await env.DB.prepare('SELECT id, sid, name, server_name, size, t FROM backups WHERE owner_id = ? ORDER BY t DESC LIMIT 30')
      .bind(srv.owner_id).all();
    return json({ backups: rows.results.map((r) => ({ ...r, here: r.sid === srv.sid })) });
  }
  if (path === '/server/backup' && method === 'GET') {
    const id = Number(new URL(request.url).searchParams.get('id'));
    if (!Number.isInteger(id) || id <= 0) fail(400, 'Backup non valido');
    const row = await env.DB.prepare('SELECT * FROM backups WHERE id = ?').bind(id).first();
    if (!row || row.owner_id !== srv.owner_id) fail(404, 'Backup non trovato');
    const parts = await env.DB.prepare('SELECT data FROM backup_parts WHERE backup_id = ? ORDER BY n').bind(id).all();
    if (parts.results.length !== row.parts) fail(410, 'Backup incompleto');
    return json({ id, name: row.name, server_name: row.server_name, sid: row.sid, t: row.t, size: row.size, key: row.key,
      data: parts.results.map((p) => p.data).join('') });
  }
  return null;
}

// Il server ha gia' la sua credenziale: allora i suoi dati li scrive solo lui
// Il server ha gia' la sua credenziale: allora i suoi dati li scrive solo lui
async function hasCredential(env, uid, sid) {
  await ensureCreds(env);
  return !!await env.DB.prepare('SELECT 1 FROM server_creds WHERE sid = ? AND owner_id = ?').bind(sid, uid).first();
}

// ---- Profili dell'account («Chi guarda?», come Netflix)
//
// Un account ha fino a 6 profili: il principale (id 0, l'account stesso) e fino a 5
// aggiunti. Ognuno ha nome, avatar, colore, eventualmente un PIN e il segno «bambini»
// (vede solo le raccolte per bambini e non cambia le impostazioni). Visti, punti di
// ripresa e La mia lista sono del profilo e valgono su tutti i server: il principale
// in `state` (come prima), gli altri in `pstate`.
// Si sceglie un profilo con POST /profiles/:id/open (PIN se c'e'): torna un biglietto
// firmato (ES256, 30 giorni) che il server verifica da solo, come i gettoni d'accesso.

const MAX_PROFILES = 5;            // oltre al principale
const PROFILE_TTL = 30 * 86400;
const PROFILE_AVATARS = ['', 'cat', 'fox', 'panda', 'frog', 'lion', 'penguin', 'octopus', 'unicorn', 'rocket', 'ball', 'game', 'film'];
const PROFILE_COLORS = ['', '#e50914', '#f5a623', '#2ecc71', '#1abc9c', '#3498db', '#9b59b6', '#e84393', '#7f8c8d'];
const PIN_FAILS = 5;
const PIN_LOCK = 300;

let profileTables = false;
async function ensureProfiles(env) {
  if (profileTables) return;
  await env.DB.batch([
    env.DB.prepare('CREATE TABLE IF NOT EXISTS profiles(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, ' +
      'main INTEGER NOT NULL DEFAULT 0, name TEXT, avatar TEXT, color TEXT, kids INTEGER NOT NULL DEFAULT 0, ' +
      'pin_hash TEXT, pin_fails INTEGER NOT NULL DEFAULT 0, pin_locked REAL NOT NULL DEFAULT 0, created REAL NOT NULL)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS profiles_user ON profiles(user_id)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS pstate(user_id INTEGER NOT NULL, pid INTEGER NOT NULL, k TEXT NOT NULL, ' +
      'pos REAL NOT NULL DEFAULT 0, w INTEGER NOT NULL DEFAULT 0, fav REAL NOT NULL DEFAULT 0, lp REAL NOT NULL DEFAULT 0, ' +
      't REAL NOT NULL, rev INTEGER NOT NULL, PRIMARY KEY(user_id, pid, k))'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS pstate_rev ON pstate(user_id, pid, rev)')
  ]);
  profileTables = true;
}

function profileJson(user, r) {
  const main = !r || !!r.main;
  return { id: main ? 0 : r.id, name: (r && r.name) || user.username, avatar: (r && r.avatar) || '',
    color: (r && r.color) || '', kids: !main && !!(r && r.kids), pin: !!(r && r.pin_hash), main };
}

async function profileRows(env, user) {
  await ensureProfiles(env);
  return (await env.DB.prepare('SELECT * FROM profiles WHERE user_id = ? ORDER BY main DESC, created, id').bind(user.id).all()).results;
}

async function profilesOf(env, user) {
  const rows = await profileRows(env, user);
  const main = rows.find((r) => r.main);
  return [profileJson(user, main), ...rows.filter((r) => !r.main).map((r) => profileJson(user, r))];
}

// La riga di un profilo dell'account (id 0: il principale, che puo' non avere ancora una riga)
async function profileRow(env, user, id) {
  await ensureProfiles(env);
  if (id === 0) return await env.DB.prepare('SELECT * FROM profiles WHERE user_id = ? AND main = 1').bind(user.id).first();
  const r = await env.DB.prepare('SELECT * FROM profiles WHERE user_id = ? AND id = ? AND main = 0').bind(user.id, id).first();
  if (!r) fail(404, 'Questo profilo non c\'è più');
  return r;
}

function profileName(raw) {
  const name = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
  if (!name) fail(400, 'Scrivi un nome');
  if (name.length > 24) fail(400, 'Nome troppo lungo (al massimo 24 caratteri)');
  return name;
}

async function profileNameFree(env, user, name, id) {
  const all = await profilesOf(env, user);
  if (all.some((p) => p.id !== id && p.name.toLowerCase() === name.toLowerCase())) fail(409, 'C\'è già un profilo con questo nome');
}

// I campi che si possono cambiare (quelli che mancano restano come sono)
async function profileFields(b, user, id) {
  const out = {};
  if (b.name !== undefined) out.name = profileName(b.name);
  if (b.avatar !== undefined) {
    if (!PROFILE_AVATARS.includes(String(b.avatar || ''))) fail(400, 'Avatar non valido');
    out.avatar = String(b.avatar || '');
  }
  if (b.color !== undefined) {
    if (!PROFILE_COLORS.includes(String(b.color || ''))) fail(400, 'Colore non valido');
    out.color = String(b.color || '');
  }
  if (b.kids !== undefined && id !== 0) out.kids = b.kids ? 1 : 0;
  if (b.pin !== undefined) {
    const pin = String(b.pin == null ? '' : b.pin);
    if (pin && !/^\d{4}$/.test(pin)) fail(400, 'Il PIN è di 4 cifre');
    out.pin_hash = pin ? await pinHash(user.id, id, pin) : null;
  }
  return out;
}

// Il PIN di un profilo: 4 cifre, impronta legata ad account e profilo; dopo 5 errori 5 minuti di blocco
const pinHash = (uid, pid, pin) => sha256('bunkerplex-pin:' + uid + ':' + pid + ':' + pin);

async function profileTicket(env, user, id) {
  const iat = Math.floor(now());
  return await signAccess(env, { iss: 'bunkerplex', typ: 'profile', sub: String(user.id), pid: id, iat,
    exp: iat + PROFILE_TTL, jti: randomHex(8) });
}

async function profileRoutes(request, env, url, path, method, user) {
  if (path === '/profiles' && method === 'GET') {
    return json({ profiles: await profilesOf(env, user), max: MAX_PROFILES + 1, avatars: PROFILE_AVATARS, colors: PROFILE_COLORS });
  }
  if (path === '/profiles' && method === 'POST') {
    const b = await body(request);
    const rows = await profileRows(env, user);
    if (rows.filter((r) => !r.main).length >= MAX_PROFILES) fail(400, `Al massimo ${MAX_PROFILES + 1} profili per account`);
    const f = await profileFields({ ...b, name: b.name === undefined ? '' : b.name, pin: undefined }, user, -1);
    await profileNameFree(env, user, f.name, -1);
    const res = await env.DB.prepare('INSERT INTO profiles(user_id, main, name, avatar, color, kids, created) VALUES(?,0,?,?,?,?,?)')
      .bind(user.id, f.name, f.avatar || '', f.color || '', f.kids || 0, now()).run();
    const id = res.meta.last_row_id;
    // Il PIN dipende dall'id del profilo: si scrive dopo
    if (b.pin) {
      const pf = await profileFields({ pin: b.pin }, user, id);
      await env.DB.prepare('UPDATE profiles SET pin_hash = ? WHERE id = ?').bind(pf.pin_hash, id).run();
    }
    const profiles = await profilesOf(env, user);
    return json({ ok: true, profile: profiles.find((p) => p.id === id), profiles });
  }
  const pm = /^\/profiles\/(\d{1,12})$/.exec(path);
  if (pm && method === 'PUT') {
    const id = Number(pm[1]);
    const row = await profileRow(env, user, id);
    const f = await profileFields(await body(request), user, id);
    if (f.name) await profileNameFree(env, user, f.name, id);
    if (id === 0 && !row) {
      await env.DB.prepare('INSERT INTO profiles(user_id, main, name, avatar, color, kids, pin_hash, created) VALUES(?,1,?,?,?,0,?,?)')
        .bind(user.id, f.name || null, f.avatar || '', f.color || '', f.pin_hash || null, now()).run();
    } else if (Object.keys(f).length) {
      const cols = Object.keys(f);
      await env.DB.prepare('UPDATE profiles SET ' + cols.map((c) => c + ' = ?').join(', ') +
        (f.pin_hash !== undefined ? ', pin_fails = 0, pin_locked = 0' : '') + ' WHERE id = ?')
        .bind(...cols.map((c) => f[c]), row.id).run();
    }
    const profiles = await profilesOf(env, user);
    return json({ ok: true, profile: profiles.find((p) => p.id === id), profiles });
  }
  if (pm && method === 'DELETE') {
    const id = Number(pm[1]);
    if (id === 0) fail(400, 'Il profilo principale è l\'account: non si toglie');
    const row = await profileRow(env, user, id);
    await ensureLists(env);
    await env.DB.batch([
      env.DB.prepare('DELETE FROM pstate WHERE user_id = ? AND pid = ?').bind(user.id, row.id),
      env.DB.prepare('DELETE FROM list_items WHERE list_id IN (SELECT id FROM lists WHERE user_id = ? AND pid = ?)').bind(user.id, row.id),
      env.DB.prepare('DELETE FROM lists WHERE user_id = ? AND pid = ?').bind(user.id, row.id),
      env.DB.prepare('DELETE FROM profiles WHERE id = ?').bind(row.id)
    ]);
    return json({ ok: true, profiles: await profilesOf(env, user) });
  }
  // Scegliere un profilo (con il PIN, se ne ha uno): biglietto per i server
  const om = /^\/profiles\/(\d{1,12})\/open$/.exec(path);
  if (om && method === 'POST') {
    const id = Number(om[1]);
    const row = await profileRow(env, user, id);
    if (row && row.pin_hash) {
      if (row.pin_locked > now()) fail(429, 'Troppi PIN sbagliati: riprova tra qualche minuto');
      const pin = String((await body(request)).pin || '');
      if (!sameString(await pinHash(user.id, id, pin), row.pin_hash)) {
        const fails = row.pin_fails + 1;
        const locked = fails >= PIN_FAILS ? now() + PIN_LOCK : 0;
        await env.DB.prepare('UPDATE profiles SET pin_fails = ?, pin_locked = ? WHERE id = ?').bind(locked ? 0 : fails, locked, row.id).run();
        fail(pin ? 401 : 412, pin ? 'PIN sbagliato' : 'Questo profilo ha un PIN');
      }
      if (row.pin_fails) await env.DB.prepare('UPDATE profiles SET pin_fails = 0 WHERE id = ?').bind(row.id).run();
    }
    return json({ ok: true, ticket: await profileTicket(env, user, id), exp: Math.floor(now()) + PROFILE_TTL,
      profile: profileJson(user, row) });
  }
  return null;
}

// Il profilo per visti e ripresa (?profile=<id>): 0 = il principale (tabella state)
// Visti / ripresa / lista di un account (pid = profilo, 0 = l'account). Li usano
// l'account stesso (/state) e il server di un amico per i suoi ospiti (/server/state).
async function stateRead(env, userId, pid, since) {
  const rows = pid ? await env.DB.prepare(
    'SELECT k, pos, w, fav, lp, t, rev FROM pstate WHERE user_id = ? AND pid = ? AND rev > ? ORDER BY rev LIMIT 2000'
  ).bind(userId, pid, since || 0).all() : await env.DB.prepare(
    'SELECT k, pos, w, fav, lp, t, rev FROM state WHERE user_id = ? AND rev > ? ORDER BY rev LIMIT 2000'
  ).bind(userId, since || 0).all();
  return { rows: rows.results, more: rows.results.length === 2000 };
}

async function stateWrite(env, userId, pid, list) {
  const rows = Array.isArray(list) ? list.slice(0, MAX_ROWS) : [];
  const rev = Date.now();
  const stmts = [];
  for (const r of rows) {
    if (!r || !/^(m\d+|s\d+|e\d+:\d+:\d+)$/.test(String(r.k)) || typeof r.t !== 'number') continue;
    if (pid) {
      stmts.push(env.DB.prepare(
        'INSERT INTO pstate(user_id, pid, k, pos, w, fav, lp, t, rev) VALUES(?,?,?,?,?,?,?,?,?) ' +
        'ON CONFLICT(user_id, pid, k) DO UPDATE SET pos = excluded.pos, w = excluded.w, fav = excluded.fav, ' +
        'lp = excluded.lp, t = excluded.t, rev = excluded.rev WHERE excluded.t > pstate.t'
      ).bind(userId, pid, r.k, Number(r.pos) || 0, r.w ? 1 : 0, Number(r.fav) || 0, Number(r.lp) || 0,
        Math.min(r.t, now() + 60), rev));
      continue;
    }
    stmts.push(env.DB.prepare(
      'INSERT INTO state(user_id, k, pos, w, fav, lp, t, rev) VALUES(?,?,?,?,?,?,?,?) ' +
      'ON CONFLICT(user_id, k) DO UPDATE SET pos = excluded.pos, w = excluded.w, fav = excluded.fav, ' +
      'lp = excluded.lp, t = excluded.t, rev = excluded.rev WHERE excluded.t > state.t'
    ).bind(userId, r.k, Number(r.pos) || 0, r.w ? 1 : 0, Number(r.fav) || 0, Number(r.lp) || 0,
      Math.min(r.t, now() + 60), rev));
  }
  if (stmts.length) await env.DB.batch(stmts);
  return { ok: true, saved: stmts.length, rev };
}

async function stateProfile(env, user, url) {
  const id = Number(url.searchParams.get('profile') || 0);
  if (!Number.isInteger(id) || id < 0) fail(400, 'Profilo non valido');
  if (id) await profileRow(env, user, id);
  return id;
}

// ---- Liste: «Da vedere» e le liste personali dell'account (o del profilo, ?profile=).
// Si fanno con i titoli TMDB (m<id> film, s<id> serie), quindi valgono su ogni server:
// il proprio e quelli degli amici. «Da vedere» (id 'watch') e' fav dei visti, cosi' i
// server la ricevono con la sincronizzazione di sempre; le altre stanno in lists.
const MAX_LISTS = 50;
const MAX_LIST_ITEMS = 1000;
const LIST_KEY = /^[ms]\d{1,9}$/;

let listTables = false;
async function ensureLists(env) {
  if (listTables) return;
  await ensureProfiles(env);
  await env.DB.batch([
    env.DB.prepare('CREATE TABLE IF NOT EXISTS lists(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, pid INTEGER NOT NULL DEFAULT 0, ' +
      'name TEXT NOT NULL, created REAL NOT NULL, updated REAL NOT NULL)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS lists_user ON lists(user_id, pid)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS list_items(list_id INTEGER NOT NULL, k TEXT NOT NULL, added REAL NOT NULL, PRIMARY KEY(list_id, k))'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS titles(k TEXT PRIMARY KEY, title TEXT, year INTEGER, poster TEXT, t REAL NOT NULL)')
  ]);
  listTables = true;
}

function listName(v) {
  const n = String(v || '').replace(/\s+/g, ' ').trim().slice(0, 40);
  if (!n) fail(400, 'Dai un nome alla lista');
  return n;
}

// Titolo e locandina: da TMDB con la chiave comune, una volta sola per titolo.
// hint: quello che sa gia' chi aggiunge (titolo e anno), se TMDB non risponde.
async function tmdbTitle(env, k) {
  const key = String(env.TMDB_KEY || '');
  if (!/^[0-9a-f]{32}$/.test(key)) return null;
  const kind = k[0] === 's' ? 'tv' : 'movie';
  try {
    const r = await fetch('https://api.themoviedb.org/3/' + kind + '/' + k.slice(1) + '?language=it-IT&api_key=' + key);
    if (!r.ok) return null;
    const d = await r.json();
    const date = String(d.release_date || d.first_air_date || '');
    return { title: String(d.title || d.name || '').slice(0, 200), year: Number(date.slice(0, 4)) || null,
      poster: d.poster_path ? String(d.poster_path).slice(0, 100) : null };
  } catch (e) {
    return null;
  }
}

async function titlesFor(env, keys, hints) {
  const out = {};
  for (let i = 0; i < keys.length; i += 80) {
    const part = keys.slice(i, i + 80);
    const rows = await env.DB.prepare('SELECT * FROM titles WHERE k IN (' + part.map(() => '?').join(',') + ')').bind(...part).all();
    for (const r of rows.results) out[r.k] = r;
  }
  // Quelli che mancano (o senza locandina da piu' di un giorno): pochi alla volta
  const todo = keys.filter((k) => !out[k] || (!out[k].poster && now() - out[k].t > 86400)).slice(0, 12);
  const found = await Promise.all(todo.map((k) => tmdbTitle(env, k)));
  const stmts = [];
  todo.forEach((k, i) => {
    const h = (hints && hints[k]) || {};
    const d = found[i] || { title: (out[k] && out[k].title) || String(h.title || '').slice(0, 200) || null,
      year: (out[k] && out[k].year) || Number(h.year) || null, poster: (out[k] && out[k].poster) || null };
    if (!d.title) return;
    out[k] = { k, ...d, t: now() };
    stmts.push(env.DB.prepare('INSERT INTO titles(k, title, year, poster, t) VALUES(?,?,?,?,?) ' +
      'ON CONFLICT(k) DO UPDATE SET title = excluded.title, year = excluded.year, poster = excluded.poster, t = excluded.t')
      .bind(k, d.title, d.year, d.poster, now()));
  });
  if (stmts.length) await env.DB.batch(stmts);
  return out;
}

function listItemJson(k, added, meta) {
  const m = meta[k] || {};
  return { k, kind: k[0] === 's' ? 'show' : 'movie', tmdb: Number(k.slice(1)), title: m.title || '', year: m.year || null,
    poster: m.poster ? 'https://image.tmdb.org/t/p/w342' + m.poster : null, added };
}

async function listRow(env, user, pid, id) {
  const r = await env.DB.prepare('SELECT * FROM lists WHERE id = ? AND user_id = ? AND pid = ?').bind(id, user.id, pid).first();
  if (!r) fail(404, 'Lista non trovata');
  return r;
}

async function watchKeys(env, user, pid) {
  const rows = pid
    ? await env.DB.prepare("SELECT k, fav FROM pstate WHERE user_id = ? AND pid = ? AND fav > 0 AND (k LIKE 'm%' OR k LIKE 's%') " +
      'ORDER BY fav DESC LIMIT ' + MAX_LIST_ITEMS).bind(user.id, pid).all()
    : await env.DB.prepare("SELECT k, fav FROM state WHERE user_id = ? AND fav > 0 AND (k LIKE 'm%' OR k LIKE 's%') " +
      'ORDER BY fav DESC LIMIT ' + MAX_LIST_ITEMS).bind(user.id).all();
  return rows.results.map((r) => [r.k, r.fav]);
}

// Solo fav: visto, ripresa e il resto restano come sono
async function setWatch(env, user, pid, k, on) {
  const fav = on ? now() : 0, rev = Date.now();
  if (pid) {
    await env.DB.prepare('INSERT INTO pstate(user_id, pid, k, pos, w, fav, lp, t, rev) VALUES(?,?,?,0,0,?,0,?,?) ' +
      'ON CONFLICT(user_id, pid, k) DO UPDATE SET fav = excluded.fav, t = excluded.t, rev = excluded.rev')
      .bind(user.id, pid, k, fav, now(), rev).run();
  } else {
    await env.DB.prepare('INSERT INTO state(user_id, k, pos, w, fav, lp, t, rev) VALUES(?,?,0,0,?,0,?,?) ' +
      'ON CONFLICT(user_id, k) DO UPDATE SET fav = excluded.fav, t = excluded.t, rev = excluded.rev')
      .bind(user.id, k, fav, now(), rev).run();
  }
}

async function listRoutes(request, env, url, path, method, user) {
  if (path !== '/me/lists' && !path.startsWith('/me/lists/')) return null;
  await ensureLists(env);
  const pid = await stateProfile(env, user, url);

  // Tutte le liste, con i loro titoli (dal piu' recente)
  if (path === '/me/lists' && method === 'GET') {
    const watch = await watchKeys(env, user, pid);
    const lists = (await env.DB.prepare('SELECT * FROM lists WHERE user_id = ? AND pid = ? ORDER BY updated DESC')
      .bind(user.id, pid).all()).results;
    const items = lists.length ? (await env.DB.prepare('SELECT list_id, k, added FROM list_items WHERE list_id IN (' +
      lists.map(() => '?').join(',') + ') ORDER BY added DESC').bind(...lists.map((l) => l.id)).all()).results : [];
    const keys = [...new Set([...watch.map((w) => w[0]), ...items.map((i) => i.k)])];
    const meta = await titlesFor(env, keys);
    const out = [{ id: 'watch', name: 'Da vedere', items: watch.map(([k, fav]) => listItemJson(k, fav, meta)) }];
    for (const l of lists) {
      out.push({ id: l.id, name: l.name, items: items.filter((i) => i.list_id === l.id).map((i) => listItemJson(i.k, i.added, meta)) });
    }
    return json({ lists: out });
  }
  if (path === '/me/lists' && method === 'POST') {
    const name = listName((await body(request)).name);
    const n = await env.DB.prepare('SELECT COUNT(*) n FROM lists WHERE user_id = ? AND pid = ?').bind(user.id, pid).first('n');
    if (n >= MAX_LISTS) fail(400, 'Hai già ' + MAX_LISTS + ' liste: togline una prima di crearne un\'altra');
    const r = await env.DB.prepare('INSERT INTO lists(user_id, pid, name, created, updated) VALUES(?,?,?,?,?)')
      .bind(user.id, pid, name, now(), now()).run();
    return json({ ok: true, id: r.meta.last_row_id, name });
  }

  const m = /^\/me\/lists\/(watch|\d{1,12})(\/items)?$/.exec(path);
  if (!m) fail(404, 'Non trovato');
  const watch = m[1] === 'watch';
  const row = watch ? null : await listRow(env, user, pid, Number(m[1]));
  if (!m[2]) {
    if (watch) fail(400, '«Da vedere» non si rinomina e non si toglie');
    if (method === 'PUT') {
      const name = listName((await body(request)).name);
      await env.DB.prepare('UPDATE lists SET name = ?, updated = ? WHERE id = ?').bind(name, now(), row.id).run();
      return json({ ok: true });
    }
    if (method === 'DELETE') {
      await env.DB.batch([env.DB.prepare('DELETE FROM list_items WHERE list_id = ?').bind(row.id),
        env.DB.prepare('DELETE FROM lists WHERE id = ?').bind(row.id)]);
      return json({ ok: true });
    }
    fail(405, 'Metodo non permesso');
  }
  // Un titolo dentro o fuori: {k, on, title?, year?}
  if (method !== 'POST') fail(405, 'Metodo non permesso');
  const b = await body(request);
  const k = String(b.k || '');
  if (!LIST_KEY.test(k)) fail(400, 'Titolo non valido');
  if (b.on) await titlesFor(env, [k], { [k]: { title: b.title, year: b.year } });
  if (watch) {
    await setWatch(env, user, pid, k, !!b.on);
    return json({ ok: true });
  }
  if (b.on) {
    const n = await env.DB.prepare('SELECT COUNT(*) n FROM list_items WHERE list_id = ?').bind(row.id).first('n');
    if (n >= MAX_LIST_ITEMS) fail(400, 'Questa lista è piena');
    await env.DB.prepare('INSERT OR IGNORE INTO list_items(list_id, k, added) VALUES(?,?,?)').bind(row.id, k, now()).run();
  } else {
    await env.DB.prepare('DELETE FROM list_items WHERE list_id = ? AND k = ?').bind(row.id, k).run();
  }
  await env.DB.prepare('UPDATE lists SET updated = ? WHERE id = ?').bind(now(), row.id).run();
  return json({ ok: true });
}

// ---- Collegamento di un server all'account (come plex.tv/claim)
//
// Un server nuovo non entra da solo nell'account del primo che ci fa login: chiede un
// codice (POST /claim/start, senza account) e lo mostra; il proprietario lo conferma da
// un suo dispositivo (POST /claim/:code) dandogli un nome. Il server intanto chiede
// (POST /claim/poll) e riceve la sua credenziale. machine = impronta della macchina:
// reinstallando BunkerPlex sullo stesso PC si propone di sostituire il server di prima
// (spento), che cosi' tiene nome, aspetto, amici e nome DNS (il server nuovo ne prende il sid).

const CLAIM_TTL = 15 * 60;
const CLAIM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

let claimTable = false;
async function ensureClaims(env) {
  if (claimTable) return;
  await ensureCreds(env);
  await ensureCertTables(env);
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS claims(code TEXT PRIMARY KEY, sid TEXT NOT NULL, machine TEXT, ' +
    'name TEXT, version TEXT, poll_hash TEXT NOT NULL, user_id INTEGER, target TEXT, secret TEXT, exp REAL NOT NULL)').run();
  const cols = (await env.DB.prepare('PRAGMA table_info(server_creds)').all()).results.map((c) => c.name);
  if (!cols.includes('machine')) await env.DB.prepare('ALTER TABLE server_creds ADD COLUMN machine TEXT').run();
  if (!cols.includes('build')) await env.DB.prepare('ALTER TABLE server_creds ADD COLUMN build TEXT').run();
  // pc: il browser del PC che ha mostrato il QR (vedi claimUserRoutes): entra da solo
  const ccols = (await env.DB.prepare('PRAGMA table_info(claims)').all()).results.map((c) => c.name);
  if (!ccols.includes('pc')) await env.DB.prepare('ALTER TABLE claims ADD COLUMN pc TEXT').run();
  claimTable = true;
}

// Il programma installato sul server: numero della release (es. 3.42.1) e commit
// (es. 50346bb), per vedere quando un server si e' aggiornato. "" se non lo manda.
function cleanBuild(b) {
  const release = String(b.release || '');
  const commit = String(b.commit || '');
  const r = /^[0-9][0-9A-Za-z.-]{0,30}$/.test(release) ? release : '';
  const c = /^[0-9a-f]{7,40}$/.test(commit) ? commit.slice(0, 12) : '';
  return [r, c].filter(Boolean).join(' ');
}

// L'ultima release del server annunciata (POST /release): { commit, version, t } o null
async function latestRelease(env) {
  const v = await env.DB.prepare("SELECT v FROM kv WHERE k = 'release'").first('v');
  if (!v) return null;
  try {
    const r = JSON.parse(v);
    return /^[0-9a-f]{40}$/.test(r.commit) ? { commit: r.commit, version: String(r.version || ''), t: r.t || 0 } : null;
  } catch {
    return null;
  }
}

const cleanMachine = (raw) => (/^[0-9a-f]{16,64}$/.test(String(raw || '')) ? String(raw) : '');

function claimCode() {
  const a = new Uint8Array(8);
  crypto.getRandomValues(a);
  return [...a].map((b) => CLAIM_ALPHABET[b % CLAIM_ALPHABET.length]).join('');
}

async function claimRow(env, raw) {
  await ensureClaims(env);
  const code = cleanCode(raw);
  const c = code.length === 8 ? await env.DB.prepare('SELECT * FROM claims WHERE code = ?').bind(code).first() : null;
  if (!c || c.exp < now()) fail(404, 'Codice sbagliato o scaduto: sul server ne compare uno nuovo');
  return c;
}

// I propri server sulla stessa macchina (per proporre la sostituzione)
async function sameMachine(env, user, machine, sid) {
  if (!machine) return [];
  const t = now();
  const rows = await env.DB.prepare('SELECT c.sid, COALESCE(s.name, c.name) AS name, c.last_seen, c.version FROM server_creds c ' +
    'LEFT JOIN servers s ON s.sid = c.sid AND s.user_id = c.owner_id WHERE c.owner_id = ? AND c.machine = ? AND c.sid <> ?')
    .bind(user.id, machine, sid).all();
  return rows.results.map((r) => ({ sid: r.sid, name: r.name || 'PC', seen: r.last_seen || 0, version: r.version || '',
    online: !!r.last_seen && t - r.last_seen < ONLINE_SECONDS }));
}

// La conferma dal link dell'email: GET mostra il pulsante (i programmi di posta aprono
// i link da soli per controllarli: non deve bastare quello), POST cede davvero.
const RELEASE_TTL = 86400;
async function releasePublicRoutes(request, env, url, path, method) {
  if (path !== '/cedi-server') return null;
  await ensureCreds(env);
  let t = url.searchParams.get('t') || '';
  if (method === 'POST') t = String(new URLSearchParams(await request.text()).get('t') || '');
  if (method !== 'GET' && method !== 'POST') return null;
  const row = /^[0-9a-f]{64}$/.test(t)
    ? await env.DB.prepare('SELECT r.*, s.name FROM server_releases r LEFT JOIN servers s ON s.sid = r.sid AND s.user_id = r.user_id ' +
      'WHERE r.token_hash = ?').bind(await sha256(t)).first() : null;
  if (!row || row.exp < now()) {
    return page('Link scaduto', '<h1>Link scaduto</h1><p>Questo link non vale più. Se vuoi ancora cedere il server, chiedilo di nuovo dall\'app: ' +
      'Impostazioni → Server e aggiornamenti → Cedi il server.</p>', 410);
  }
  const name = row.name || 'PC';
  if (method === 'GET') {
    return page('Cedi il server', '<h1>Cedi il server «' + esc(name) + '»?</h1>' +
      '<p>Il server esce dal tuo account: né tu né gli altri utenti lo vedrete più. I video restano sul PC, e chi è davanti a quel PC ' +
      'può adottarlo di nuovo con il suo account.</p>' +
      '<form method="post" action="/cedi-server"><input type="hidden" name="t" value="' + esc(t) + '">' +
      '<button class="btn" type="submit">Sì, cedi il server</button></form>');
  }
  await dropServerDns(env, row.sid);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM server_creds WHERE sid = ? AND owner_id = ?').bind(row.sid, row.user_id),
    env.DB.prepare('DELETE FROM servers WHERE sid = ? AND user_id = ?').bind(row.sid, row.user_id),
    env.DB.prepare('INSERT OR REPLACE INTO server_released(sid, at) VALUES(?, ?)').bind(row.sid, now()),
    env.DB.prepare('DELETE FROM server_releases WHERE sid = ?').bind(row.sid)
  ]);
  return page('Server ceduto', '<div class="ok">✓</div><h1>Server ceduto</h1><p>«' + esc(name) + '» non è più nel tuo account. ' +
    'Tra pochi minuti il PC del server torna alla schermata di adozione: chi è lì lo collega al suo account.</p>');
}

async function claimPublicRoutes(request, env, path, method) {
  if (path === '/claim/start' && method === 'POST') {
    await ensureClaims(env);
    const b = await body(request);
    const sid = String(b.sid || '');
    if (!/^[0-9a-f]{8}$/.test(sid)) fail(400, 'Server non valido');
    await env.DB.prepare('DELETE FROM claims WHERE exp < ? OR sid = ?').bind(now(), sid).run();
    const poll = randomHex(32);
    const code = claimCode();
    await env.DB.prepare('INSERT INTO claims(code, sid, machine, name, version, poll_hash, exp) VALUES(?,?,?,?,?,?,?)')
      .bind(code, sid, cleanMachine(b.machine) || null, String(b.name || '').slice(0, 40), String(b.version || '').slice(0, 40),
        await sha256(poll), now() + CLAIM_TTL).run();
    return json({ code, poll, exp: Math.floor(now() + CLAIM_TTL) });
  }
  if (path === '/claim/poll' && method === 'POST') {
    await ensureClaims(env);
    const b = await body(request);
    const c = await env.DB.prepare('SELECT * FROM claims WHERE code = ?').bind(cleanCode(b.code)).first();
    if (!c || !sameString(c.poll_hash, await sha256(String(b.poll || '')))) fail(404, 'Codice scaduto');
    if (!c.secret) {
      if (c.exp < now()) fail(404, 'Codice scaduto');
      return json({ status: 'pending', exp: Math.floor(c.exp) });
    }
    await env.DB.prepare('DELETE FROM claims WHERE code = ?').bind(c.code).run();
    const owner = await env.DB.prepare('SELECT id, username FROM users WHERE id = ?').bind(c.user_id).first();
    return json({ status: 'done', credential: 's_' + c.target + '_' + c.secret, sid: c.target, name: c.name,
      owner: { id: owner.id, username: owner.username }, pc: c.pc || '' });
  }
  return null;
}

async function claimUserRoutes(request, env, path, method, user) {
  const m = /^\/claim\/([A-Za-z0-9-]{8,12})$/.exec(path);
  if (!m) return null;
  const c = await claimRow(env, m[1]);
  const other = await env.DB.prepare('SELECT owner_id FROM server_creds WHERE sid = ?').bind(c.sid).first();
  if (method === 'GET') {
    return json({ code: c.code, sid: c.sid, name: c.name || '', version: c.version || '',
      taken: !!other && other.owner_id !== user.id, mine: !!other && other.owner_id === user.id,
      same_machine: await sameMachine(env, user, c.machine, c.sid) });
  }
  if (method !== 'POST') return null;
  if (c.secret) fail(409, 'Questo codice è già stato usato');
  if (other && other.owner_id !== user.id) fail(409, 'Questo server è già collegato a un altro account');
  const b = await body(request);
  const name = String(b.name || c.name || '').replace(/\s+/g, ' ').trim().slice(0, 40);
  if (!name) fail(400, 'Dai un nome al server');
  let target = c.sid;
  if (b.replace) {
    const old = (await sameMachine(env, user, c.machine, c.sid)).find((s) => s.sid === b.replace);
    if (!old) fail(404, 'Il server da sostituire non è sulla stessa macchina');
    if (old.online) fail(409, `«${old.name}» è acceso: spegnilo prima di sostituirlo`);
    target = old.sid;
  }
  const dup = await env.DB.prepare('SELECT 1 FROM servers WHERE user_id = ? AND sid <> ? AND name = ? COLLATE NOCASE')
    .bind(user.id, target, name).first();
  if (dup) fail(409, 'Hai già un server con questo nome');
  const secret = randomHex(32);
  const t = now();
  const stmts = [
    env.DB.prepare('INSERT INTO server_creds(sid, owner_id, secret_hash, name, version, created, last_seen, machine) VALUES(?,?,?,?,?,?,0,?) ' +
      'ON CONFLICT(sid) DO UPDATE SET owner_id = excluded.owner_id, secret_hash = excluded.secret_hash, name = excluded.name, ' +
      'version = excluded.version, last_seen = 0, machine = excluded.machine')
      .bind(target, user.id, await sha256(secret), name, c.version || '', t, c.machine || null),
    env.DB.prepare("INSERT INTO servers(user_id, sid, name, url, pin, t, friends) VALUES(?,?,?,'','',?,0) " +
      'ON CONFLICT(user_id, sid) DO UPDATE SET name = excluded.name').bind(user.id, target, name, t),
    // pc: dal QR mostrato nel browser del PC; quel browser (e solo lui) entra come proprietario
    env.DB.prepare('UPDATE claims SET user_id = ?, target = ?, secret = ?, name = ?, exp = ?, pc = ? WHERE code = ?')
      .bind(user.id, target, secret, name, t + CLAIM_TTL, /^[0-9a-f]{32}$/.test(String(b.pc || '')) ? String(b.pc) : null, c.code)
  ];
  // Un server ceduto torna adottato: non e' piu' «ceduto»
  stmts.push(env.DB.prepare('DELETE FROM server_released WHERE sid IN (?, ?)').bind(target, c.sid));
  // Il sid nuovo era gia' stato registrato (vecchio collegamento automatico): sparisce, resta quello sostituito
  if (target !== c.sid && other) stmts.push(env.DB.prepare('DELETE FROM server_creds WHERE sid = ?').bind(c.sid),
    env.DB.prepare('DELETE FROM servers WHERE user_id = ? AND sid = ?').bind(user.id, c.sid));
  await env.DB.batch(stmts);
  return json({ ok: true, sid: target, name, replaced: target !== c.sid });
}

// Con la credenziale del server si leggono e scrivono i dati del proprietario che
// servono al server (impostazioni, visti, profili): cosi' funziona anche quando sul PC
// il proprietario e' entrato solo dalla PWA o dalla TV (gettone d'accesso, nessuna password).
// /notices: il server collegato con il codice manda gli avvisi (nuovi titoli, aggiornamenti) al
// telefono del proprietario anche se lui sul PC non ha mai scritto la password.
const SERVER_AS_OWNER = [['GET', /^\/me$/], ['GET', /^\/settings$/], ['PUT', /^\/settings$/], ['GET', /^\/state$/],
  ['POST', /^\/state$/], ['GET', /^\/profiles$/], ['POST', /^\/profiles\/\d{1,12}\/open$/],
  ['POST', /^\/notices$/], ['GET', /^\/notices$/], ['POST', /^\/samsung\/tv$/],
  ['GET', /^\/samsung\/admin$/], ['POST', /^\/samsung\/login$/]];

async function serverAsOwner(request, env, path, method) {
  if (!/^Bearer s_/.test(request.headers.get('Authorization') || '')) return null;
  if (!SERVER_AS_OWNER.some(([m, re]) => m === method && re.test(path))) fail(403, 'Non permesso alla credenziale del server');
  const srv = await authServer(request, env);
  const u = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(srv.owner_id).first();
  return { ...u, token_hash: 'server:' + srv.sid, s_device: srv.name || '', via_server: srv.sid };
}

// ---- L'aspetto dei server: un'icona tra poche o un'immagine (scelta dal proprietario).
// L'immagine non viaggia negli elenchi: c'e' il suo indirizzo (/servers/<sid>/image?v=...).
const LOOK_ICONS = ['tv', 'film', 'home', 'star', 'heart', 'music', 'game', 'cloud'];
const LOOK_MAX = 150000;        // caratteri del data URL (circa 110 KB di immagine)

let lookTable = false;
async function ensureLook(env) {
  if (lookTable) return;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS server_look(sid TEXT PRIMARY KEY, owner_id INTEGER NOT NULL, ' +
    'icon TEXT, image TEXT, v REAL NOT NULL)').run();
  lookTable = true;
}

// sid -> {icon, image} per un elenco di server
async function looksFor(env, origin, sids) {
  await ensureLook(env);
  const list = [...new Set(sids)].filter((x) => /^[0-9a-f]{8}$/.test(x));
  const map = new Map();
  if (!list.length) return map;
  const rows = await env.DB.prepare('SELECT sid, icon, v, image IS NOT NULL AS has FROM server_look WHERE sid IN (' +
    list.map(() => '?').join(',') + ')').bind(...list).all();
  for (const r of rows.results) {
    map.set(r.sid, { icon: r.icon || '', image: r.has ? origin + '/servers/' + r.sid + '/image?v=' + Math.floor(r.v) : '' });
  }
  return map;
}

async function ownsServer(env, uid, sid) {
  await ensureCreds(env);
  return !!(await env.DB.prepare('SELECT 1 FROM servers WHERE user_id = ? AND sid = ?').bind(uid, sid).first() ||
    await env.DB.prepare('SELECT 1 FROM server_creds WHERE owner_id = ? AND sid = ?').bind(uid, sid).first());
}

// Rotte dell'utente sui server (dopo il controllo della password provvisoria)
async function userServerRoutes(request, env, path, method, user) {
  const cu = await claimUserRoutes(request, env, path, method, user);
  if (cu) return cu;
  // Un server prende (o riprende) la sua credenziale con il gettone del proprietario
  const cm = /^\/servers\/([0-9a-f]{8})\/claim$/.exec(path);
  if (cm && method === 'POST') {
    await ensureCreds(env);
    await ensureSessionCols(env);
    const sid = cm[1];
    const b = await body(request);
    const c = await env.DB.prepare('SELECT owner_id, last_seen FROM server_creds WHERE sid = ?').bind(sid).first();
    if (c && c.owner_id !== user.id) fail(409, 'Questo server è già collegato a un altro account');
    // Un server nuovo entra nell'account solo con il codice (POST /claim/:code); questa via
    // resta per riprendere la credenziale di un server che l'account ha gia'.
    if (!c && !await env.DB.prepare('SELECT 1 FROM servers WHERE user_id = ? AND sid = ?').bind(user.id, sid).first()) {
      fail(428, 'Per aggiungere questo server al tuo account serve il codice di collegamento');
    }
    if (c) {
      // Riprenderla (il server l'ha persa) la puo' una sessione di un server, o
      // chiunque dell'account se il server tace da un po': un gettone di un telefono
      // non porta via la credenziale a un server acceso.
      const kind = await env.DB.prepare('SELECT kind FROM sessions WHERE token_hash = ?').bind(user.token_hash).first('kind');
      if (kind !== 'server' && now() - c.last_seen < RECLAIM_IDLE) fail(409, 'Questo server è acceso e ha già la sua credenziale');
    }
    const secret = randomHex(32);
    await env.DB.prepare('INSERT INTO server_creds(sid, owner_id, secret_hash, name, created, last_seen) VALUES(?,?,?,?,?,0) ' +
      'ON CONFLICT(sid) DO UPDATE SET secret_hash = excluded.secret_hash, name = excluded.name')
      .bind(sid, user.id, await sha256(secret), String(b.name || '').slice(0, 40), now()).run();
    return json({ credential: 's_' + sid + '_' + secret, owner: { id: user.id, username: user.username } });
  }

  // Tutti i server che si possono usare: i propri e quelli che gli amici condividono.
  // local = la sua presenza arriva dalla stessa rete di chi chiede (e' «in casa»).
  // friends = gli amici e le richieste, per la scelta del server (aggiungi/accetta).
  if (path === '/servers' && method === 'GET') {
    await ensureServerCols(env);
    await ensureCertTables(env);
    const t = now();
    const here = netKey(request);
    const online = (seen) => (seen ? t - seen < ONLINE_SECONDS : null);   // null = non si sa (server di prima)
    const local = (s) => !!here && s.ip === here && online(s.last_seen) !== false;
    await ensureClaims(env);
    const own = await env.DB.prepare('SELECT s.sid, s.name, s.url, s.lan, s.public, s.pin, s.friends, s.t, s.ip, c.last_seen, c.secure_port, c.machine, c.version, c.build, ' +
      '(SELECT d.name FROM server_dns d WHERE d.sid = s.sid LIMIT 1) AS dns FROM servers s ' +
      'LEFT JOIN server_creds c ON c.sid = s.sid AND c.owner_id = s.user_id WHERE s.user_id = ?').bind(user.id).all();
    const shared = await env.DB.prepare(
      'SELECT s.user_id, u.username, s.sid, s.name, s.url, s.lan, s.public, s.pin, s.t, s.ip, c.last_seen, c.secure_port, ' +
      '(SELECT d.name FROM server_dns d WHERE d.sid = s.sid LIMIT 1) AS dns FROM servers s ' +
      'JOIN users u ON u.id = s.user_id LEFT JOIN server_creds c ON c.sid = s.sid AND c.owner_id = s.user_id ' +
      'WHERE s.friends = 1 AND u.disabled = 0 AND s.user_id <> ?').bind(user.id).all();
    const servers = [
      ...own.results.map((s) => ({
        sid: s.sid, name: s.name || 'PC', role: 'owner', owner: { id: user.id, username: user.username },
        online: online(s.last_seen), seen: s.last_seen || s.t, shared: !!s.friends, local: local(s),
        machine: s.machine || '', version: s.version || '', build: s.build || '',
        addresses: { lan: s.lan || '', remote: s.url || '', public: s.public || '',
          secure_lan: s.dns && s.secure_port ? 'https://' + s.dns + ':' + s.secure_port : '' }, pin: s.pin
      })),
      ...shared.results.map((s) => ({
        sid: s.sid, name: s.name || 'PC', role: 'friend', owner: { id: s.user_id, username: s.username },
        online: online(s.last_seen), seen: s.last_seen || s.t, shared: true, local: local(s),
        // Gli amici si collegano direttamente: nome di casa con certificato (se sono li')
        // e indirizzo pubblico (Funnel) da fuori
        // L'indirizzo di casa solo a chi e' nella stessa rete (a casa dell'amico)
        addresses: { lan: local(s) ? s.lan || '' : '', remote: s.url || '', public: s.public || '',
          secure_lan: s.dns && s.secure_port ? 'https://' + s.dns + ':' + s.secure_port : '' }, pin: s.pin
      }))
    ];
    // Tutti gli altri account (amici di tutti): status sempre 'ok', per le app di prima
    const friends = (await env.DB.prepare('SELECT id, username FROM users WHERE id <> ? AND disabled = 0 ORDER BY username COLLATE NOCASE LIMIT 500')
      .bind(user.id).all()).results.map((r) => ({ id: r.id, username: r.username, status: 'ok' }));
    const looks = await looksFor(env, new URL(request.url).origin, servers.map((s) => s.sid));
    for (const s of servers) s.look = looks.get(s.sid) || { icon: '', image: '' };
    return json({ me: { id: user.id, username: user.username }, servers, friends });
  }

  // I titoli consigliati (m<id>, s<id>): su quali server tuoi o degli amici si trovano.
  // Dei tuoi conta tutto, di quelli degli amici solo quello che condividono.
  if (path === '/catalogs/match' && method === 'POST') {
    const b = await body(request);
    const want = catalogKeys(b.keys).slice(0, 400);
    const skip = typeof b.skip === 'string' ? b.skip : '';
    const matches = {};
    if (!want.length) return json({ matches });
    await ensureCatalogs(env);
    await ensureServerCols(env);
    await ensureCreds(env);
    const t = now();
    const own = await env.DB.prepare('SELECT s.sid, s.name, k.own AS keys, c.last_seen FROM servers s JOIN catalogs k ON k.sid = s.sid ' +
      'LEFT JOIN server_creds c ON c.sid = s.sid AND c.owner_id = s.user_id WHERE s.user_id = ?').bind(user.id).all();
    const shared = await env.DB.prepare(
      'SELECT s.user_id, u.username, s.sid, s.name, k.shared AS keys, c.last_seen FROM servers s JOIN catalogs k ON k.sid = s.sid ' +
      'JOIN users u ON u.id = s.user_id LEFT JOIN server_creds c ON c.sid = s.sid AND c.owner_id = s.user_id ' +
      'WHERE s.friends = 1 AND u.disabled = 0 AND s.user_id <> ?').bind(user.id).all();
    const list = [
      ...own.results.map((s) => ({ ...s, role: 'owner', owner: { id: user.id, username: user.username } })),
      ...shared.results.map((s) => ({ ...s, role: 'friend', owner: { id: s.user_id, username: s.username } }))
    ];
    for (const s of list) {
      if (s.sid === skip || !s.keys) continue;
      const has = new Set(s.keys.split(' '));
      const where = { sid: s.sid, name: s.name || 'PC', role: s.role, owner: s.owner,
        online: s.last_seen ? t - s.last_seen < ONLINE_SECONDS : null };
      for (const k of want) {
        if (!has.has(k)) continue;
        (matches[k] = matches[k] || []).push(where);
      }
    }
    // Prima i tuoi, poi gli accesi
    for (const k of Object.keys(matches)) {
      matches[k].sort((a, b) => (a.role === 'owner' ? 0 : 1) - (b.role === 'owner' ? 0 : 1) || (a.online === false) - (b.online === false));
    }
    return json({ matches });
  }

  // L'aspetto di un proprio server: icon (una di LOOK_ICONS o ''), image (data URL, '' = togli)
  const lm = /^\/servers\/([0-9a-f]{8})\/look$/.exec(path);
  if (lm && method === 'PUT') {
    const sid = lm[1];
    if (!await ownsServer(env, user.id, sid)) fail(404, 'Server non trovato tra i tuoi');
    await ensureLook(env);
    const b = await body(request);
    const old = await env.DB.prepare('SELECT * FROM server_look WHERE sid = ?').bind(sid).first();
    let icon = old ? old.icon : '';
    let image = old ? old.image : null;
    if (b.icon !== undefined) {
      icon = String(b.icon || '');
      if (icon && !LOOK_ICONS.includes(icon)) fail(400, 'Icona non valida');
    }
    if (b.image !== undefined) {
      image = String(b.image || '') || null;
      if (image && (image.length > LOOK_MAX || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(image))) {
        fail(400, 'Immagine non valida o troppo grande');
      }
    }
    await env.DB.prepare('INSERT OR REPLACE INTO server_look(sid, owner_id, icon, image, v) VALUES(?,?,?,?,?)')
      .bind(sid, user.id, icon || null, image, now()).run();
    const looks = await looksFor(env, new URL(request.url).origin, [sid]);
    return json({ ok: true, look: looks.get(sid) || { icon: '', image: '' } });
  }

  // Un gettone per entrare in un server: proprio (owner) o di un amico (friend)
  const am = /^\/servers\/([0-9a-f]{8})\/access$/.exec(path);
  if (am && method === 'POST') {
    await ensureCreds(env);
    const sid = am[1];
    const b = await body(request);
    const ownerId = b.owner === undefined || b.owner === null ? user.id : Number(b.owner);
    let role;
    if (ownerId === user.id) {
      const mine = await env.DB.prepare('SELECT 1 FROM servers WHERE user_id = ? AND sid = ?').bind(user.id, sid).first() ||
        await env.DB.prepare('SELECT 1 FROM server_creds WHERE owner_id = ? AND sid = ?').bind(user.id, sid).first();
      if (!mine) fail(404, 'Server non trovato tra i tuoi');
      role = 'owner';
    } else {
      if (!Number.isInteger(ownerId) || !await areFriends(env, user.id, ownerId)) fail(403, 'Account non trovato');
      const sh = await env.DB.prepare('SELECT 1 FROM servers WHERE user_id = ? AND sid = ? AND friends = 1').bind(ownerId, sid).first();
      if (!sh) fail(404, 'Questo server non condivide');
      role = 'friend';
    }
    const iat = Math.floor(now());
    const claims = { iss: 'bunkerplex', sub: String(user.id), name: user.username, sid, own: ownerId, role,
      iat, exp: iat + ACCESS_TTL, jti: randomHex(8) };
    return json({ token: await signAccess(env, claims), exp: claims.exp, role });
  }

  // Cedere un server: il proprietario lo chiede dall'app, conferma dal link nell'email
  // dell'account (vedi releasePublicRoutes). Dopo la conferma il server esce dall'account
  // e, alla prima chiamata, torna alla schermata di adozione.
  const rm = /^\/servers\/([0-9a-f]{8})\/release$/.exec(path);
  if (rm && method === 'POST') {
    await ensureCreds(env);
    const sid = rm[1];
    const own = await env.DB.prepare('SELECT s.name FROM servers s JOIN server_creds c ON c.sid = s.sid AND c.owner_id = s.user_id ' +
      'WHERE s.user_id = ? AND s.sid = ?').bind(user.id, sid).first();
    if (!own) fail(404, 'Questo server non è tuo');
    const to = resetOn(env) ? accountMail(user) : '';
    if (!to) fail(400, 'Per cedere un server serve un\'email nel tuo account: aggiungila da Account');
    const last = await env.DB.prepare('SELECT MAX(sent) AS sent FROM server_releases WHERE user_id = ?').bind(user.id).first('sent');
    if (last && now() - last < RESET_GAP) fail(429, 'Ti abbiamo appena scritto: aspetta un minuto prima di chiedere di nuovo');
    const token = randomHex(32);
    await env.DB.batch([
      env.DB.prepare('DELETE FROM server_releases WHERE exp < ? OR (user_id = ? AND sid = ?)').bind(now(), user.id, sid),
      env.DB.prepare('INSERT INTO server_releases(token_hash, sid, user_id, exp, sent) VALUES(?,?,?,?,?)')
        .bind(await sha256(token), sid, user.id, now() + RELEASE_TTL, now())
    ]);
    const link = new URL(request.url).origin + '/cedi-server?t=' + token;
    const name = own.name || 'PC';
    await sendMail(env, to, 'Conferma: cedi il server «' + name + '»',
      'Ciao ' + user.username + ',\n\nhai chiesto di cedere il server «' + name + '». Per confermare apri questo link:\n\n' + link +
      '\n\nDopo la conferma il server esce dal tuo account e chiunque sia davanti a quel PC può adottarlo di nuovo. ' +
      'Il link vale 24 ore. Se non l\'hai chiesto tu, ignora questa email: il server resta tuo.\n\n--\nBunkerPlex · Only for bunkers',
      mailPage('Conferma per cedere il server ' + name,
        '<p style="margin:0 0 16px">Ciao <b>' + esc(user.username) + '</b>,</p>' +
        '<p style="margin:0 0 8px">hai chiesto di cedere il server <b>' + esc(name) + '</b>.</p>' +
        '<p style="margin:0">Dopo la conferma il server esce dal tuo account e chi è davanti a quel PC può adottarlo di nuovo.</p>' +
        mailButton(link, 'Conferma e cedi il server') +
        '<p style="margin:24px 0 0;color:#5b6660;font-size:14px">Il link vale 24 ore. Se non l\'hai chiesto tu, ignora questa email: il server resta tuo.</p>'));
    return json({ ok: true, mailed: true, to: maskMail(to) });
  }

  // Un proprio server non lo si vuole piu' nell'elenco (anche se e' spento)
  const fm = /^\/servers\/([0-9a-f]{8})\/forget$/.exec(path);
  if (fm && method === 'POST') {
    await ensureCreds(env);
    if (await hasCredential(env, user.id, fm[1])) await dropServerDns(env, fm[1]);
    await env.DB.batch([
      env.DB.prepare('DELETE FROM server_creds WHERE sid = ? AND owner_id = ?').bind(fm[1], user.id),
      env.DB.prepare('DELETE FROM servers WHERE user_id = ? AND sid = ?').bind(user.id, fm[1])
    ]);
    return json({ ok: true });
  }
  return null;
}

// I dispositivi entrati nell'account (sessioni): vederli e toglierli
async function deviceRoutes(env, path, method, user) {
  if (path === '/devices' && method === 'GET') {
    await ensureSessionCols(env);
    const rows = await env.DB.prepare('SELECT rowid, token_hash, device, kind, created, last_seen FROM sessions WHERE user_id = ? ' +
      'ORDER BY last_seen DESC').bind(user.id).all();
    return json({ devices: rows.results.map((r) => ({ id: r.rowid, label: r.device || '', kind: r.kind || '',
      created: r.created, seen: r.last_seen, current: r.token_hash === user.token_hash })) });
  }
  const m = /^\/devices\/(\d{1,12})$/.exec(path);
  if (m && method === 'DELETE') {
    const r = await env.DB.prepare('DELETE FROM sessions WHERE rowid = ? AND user_id = ?').bind(Number(m[1]), user.id).run();
    if (!r.meta || !r.meta.changes) fail(404, 'Dispositivo non trovato');
    return json({ ok: true });
  }
  return null;
}

// ---- Nomi e certificati dei server (HTTPS valido nella rete di casa)
//
// Un browser (la PWA) non parla con http://192.168.x.x da una pagina https, e non
// accetta i certificati fatti in casa. Allora ogni server riceve un nome pubblico
// che punta al suo indirizzo di casa, <ip-con-trattini>.<sid>.<SERVER_DOMAIN>
// (es. 192-168-1-5.1234abcd.bpx.esempio.it -> 192.168.1.5), e un certificato vero
// *.<sid>.<SERVER_DOMAIN> da Let's Encrypt (verifica DNS-01, fatta qui).
// La chiave privata del certificato resta sul server: qui arriva solo la richiesta (CSR).
//
// Si accende con: SERVER_DOMAIN (es. bpx.esempio.it, una zona o sottozona su
// Cloudflare), CF_ZONE_ID e CF_API_TOKEN (permesso «Zone: DNS: Edit» su quella zona),
// ACME_AGREE = "yes" (si accettano le condizioni di Let's Encrypt), ACME_EMAIL
// facoltativa. ACME_DIRECTORY cambia autorita' (es. lo staging di Let's Encrypt per le prove).

const ACME_LE = 'https://acme-v02.api.letsencrypt.org/directory';
const ORDER_TTL = 1800;               // un ordine di certificato fermo da 30 minuti si butta

const dnsOn = (env) => !!(env.SERVER_DOMAIN && env.CF_ZONE_ID && env.CF_API_TOKEN);
const certOn = (env) => dnsOn(env) && env.ACME_AGREE === 'yes';
const dashed = (ip) => ip.replace(/\./g, '-');

function privateIPv4(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip || ''));
  if (!m || m.slice(1).some((n) => Number(n) > 255)) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

let certTables = false;
async function ensureCertTables(env) {
  if (certTables) return;
  await ensureCreds(env);
  await env.DB.batch([
    env.DB.prepare('CREATE TABLE IF NOT EXISTS server_dns(name TEXT PRIMARY KEY, sid TEXT NOT NULL, ip TEXT NOT NULL, ' +
      'record_id TEXT NOT NULL, t REAL NOT NULL)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS server_dns_sid ON server_dns(sid)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS cert_orders(sid TEXT PRIMARY KEY, order_url TEXT NOT NULL, ' +
      'authz_url TEXT NOT NULL, chall_url TEXT, finalize_url TEXT NOT NULL, txt_id TEXT, csr TEXT NOT NULL, ' +
      'status TEXT NOT NULL, triggered REAL NOT NULL DEFAULT 0, created REAL NOT NULL)')
  ]);
  const cols = (await env.DB.prepare('PRAGMA table_info(server_creds)').all()).results.map((c) => c.name);
  if (!cols.includes('secure_port')) await env.DB.prepare('ALTER TABLE server_creds ADD COLUMN secure_port INTEGER NOT NULL DEFAULT 0').run();
  // Indirizzo pubblico del server (Tailscale Funnel): la PWA lo usa fuori casa
  const scols = (await env.DB.prepare('PRAGMA table_info(servers)').all()).results.map((c) => c.name);
  if (!scols.includes('public')) await env.DB.prepare("ALTER TABLE servers ADD COLUMN public TEXT NOT NULL DEFAULT ''").run();
  // Da quale rete (IP pubblico) arriva la presenza: chi apre l'app dalla stessa rete lo ha «in casa»
  if (!scols.includes('ip')) await env.DB.prepare("ALTER TABLE servers ADD COLUMN ip TEXT NOT NULL DEFAULT ''").run();
  certTables = true;
}

async function cfApi(env, method, path, payload) {
  const r = await fetch('https://api.cloudflare.com/client/v4/zones/' + env.CF_ZONE_ID + path, {
    method, headers: { Authorization: 'Bearer ' + env.CF_API_TOKEN, 'Content-Type': 'application/json' },
    body: payload ? JSON.stringify(payload) : undefined
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.success === false) throw new Error('Cloudflare DNS: errore ' + r.status);
  return j.result;
}

// I nomi del server (uno per indirizzo di casa) allineati con quelli voluti.
// Torna { lan: nome } (vuoto se non si puo'); gli errori non fermano la presenza.
async function syncServerDns(env, sid, lanIp) {
  if (!dnsOn(env)) return {};
  await ensureCertTables(env);
  const want = privateIPv4(lanIp) ? dashed(lanIp) + '.' + sid + '.' + env.SERVER_DOMAIN : '';
  const have = (await env.DB.prepare('SELECT name, ip, record_id FROM server_dns WHERE sid = ?').bind(sid).all()).results;
  try {
    for (const h of have) {
      if (h.name === want) continue;
      await cfApi(env, 'DELETE', '/dns_records/' + h.record_id).catch(() => null);
      await env.DB.prepare('DELETE FROM server_dns WHERE name = ?').bind(h.name).run();
    }
    if (want && !have.some((h) => h.name === want)) {
      const rec = await cfApi(env, 'POST', '/dns_records', { type: 'A', name: want, content: lanIp, ttl: 300, proxied: false });
      await env.DB.prepare('INSERT OR REPLACE INTO server_dns(name, sid, ip, record_id, t) VALUES(?,?,?,?,?)')
        .bind(want, sid, lanIp, String(rec.id), now()).run();
    }
  } catch (e) {
    return { error: String(e.message || e) };
  }
  return want ? { lan: want } : {};
}

async function dropServerDns(env, sid) {
  if (!dnsOn(env)) return;
  await ensureCertTables(env);
  const have = (await env.DB.prepare('SELECT name, record_id FROM server_dns WHERE sid = ?').bind(sid).all()).results;
  for (const h of have) await cfApi(env, 'DELETE', '/dns_records/' + h.record_id).catch(() => null);
  await env.DB.prepare('DELETE FROM server_dns WHERE sid = ?').bind(sid).run();
}

// -- ACME (RFC 8555), il minimo per un certificato con verifica DNS-01

let acmeDirCache = null;
async function acmeDir(env) {
  const url = env.ACME_DIRECTORY || ACME_LE;
  if (!acmeDirCache || acmeDirCache.url !== url) {
    const r = await fetch(url);
    if (!r.ok) fail(502, "L'autorità dei certificati non risponde");
    acmeDirCache = { url, dir: await r.json() };
  }
  return acmeDirCache.dir;
}

async function acmeKeys(env) {
  let saved = await env.DB.prepare("SELECT v FROM kv WHERE k = 'acme'").first('v');
  if (!saved) {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const pub = await crypto.subtle.exportKey('jwk', kp.publicKey);
    const keys = { priv: await crypto.subtle.exportKey('jwk', kp.privateKey), pub: { crv: 'P-256', kty: 'EC', x: pub.x, y: pub.y } };
    await env.DB.prepare("INSERT OR IGNORE INTO kv(k, v) VALUES('acme', ?)").bind(JSON.stringify(keys)).run();
    saved = await env.DB.prepare("SELECT v FROM kv WHERE k = 'acme'").first('v');
  }
  return JSON.parse(saved);
}

async function acmeThumbprint(pub) {
  const canon = JSON.stringify({ crv: pub.crv, kty: pub.kty, x: pub.x, y: pub.y });
  return b64u(await crypto.subtle.digest('SHA-256', te.encode(canon)));
}

// POST firmato (payload null = POST-as-GET). Un nonce scaduto si riprova una volta.
async function acmePost(env, url, payload, opts = {}) {
  const dir = await acmeDir(env);
  const keys = await acmeKeys(env);
  const key = await crypto.subtle.importKey('jwk', keys.priv, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  for (let attempt = 0; attempt < 2; attempt++) {
    const nr = await fetch(dir.newNonce, { method: 'HEAD' });
    const prot = { alg: 'ES256', nonce: nr.headers.get('Replay-Nonce'), url };
    if (opts.jwk) prot.jwk = keys.pub;
    else prot.kid = keys.kid;
    const p = b64u(te.encode(JSON.stringify(prot)));
    const pl = payload === null ? '' : b64u(te.encode(JSON.stringify(payload)));
    const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, te.encode(p + '.' + pl));
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/jose+json', Accept: opts.accept || 'application/json' },
      body: JSON.stringify({ protected: p, payload: pl, signature: b64u(sig) })
    });
    if (r.status === 400 && attempt === 0) {
      const j = await r.clone().json().catch(() => ({}));
      if (j.type === 'urn:ietf:params:acme:error:badNonce') continue;
    }
    return r;
  }
}

async function acmeJson(r, what) {
  const j = await r.json().catch(() => ({}));
  if (!r.ok) fail(502, what + ': ' + (j.detail || 'errore ' + r.status));
  return j;
}

// L'account di questo servizio presso l'autorita': si crea una volta (accettando le condizioni)
async function acmeAccount(env) {
  const keys = await acmeKeys(env);
  if (keys.kid) return keys;
  const dir = await acmeDir(env);
  const payload = { termsOfServiceAgreed: true };
  if (env.ACME_EMAIL) payload.contact = ['mailto:' + env.ACME_EMAIL];
  const r = await acmePost(env, dir.newAccount, payload, { jwk: true });
  await acmeJson(r, 'Account per i certificati');
  keys.kid = r.headers.get('Location');
  if (!keys.kid) fail(502, "L'autorità dei certificati non ha dato l'account");
  await env.DB.prepare("UPDATE kv SET v = ? WHERE k = 'acme'").bind(JSON.stringify(keys)).run();
  return keys;
}

async function dropOrder(env, o) {
  if (o.txt_id) await cfApi(env, 'DELETE', '/dns_records/' + o.txt_id).catch(() => null);
  await env.DB.prepare('DELETE FROM cert_orders WHERE sid = ?').bind(o.sid).run();
}

// Avvia la richiesta di *.<sid>.<dominio>: ordine, record TXT della verifica.
async function certStart(env, srv, csr) {
  if (!certOn(env)) fail(404, 'I certificati non sono attivi nel servizio account');
  if (!/^[A-Za-z0-9_-]{100,4000}$/.test(String(csr || ''))) fail(400, 'Richiesta di certificato non valida');
  await ensureCertTables(env);
  const old = await env.DB.prepare('SELECT * FROM cert_orders WHERE sid = ?').bind(srv.sid).first();
  if (old && now() - old.created < ORDER_TTL) return { status: 'pending', retry: 15 };
  if (old) await dropOrder(env, old);
  await acmeAccount(env);
  const dir = await acmeDir(env);
  const name = '*.' + srv.sid + '.' + env.SERVER_DOMAIN;
  const r = await acmePost(env, dir.newOrder, { identifiers: [{ type: 'dns', value: name }] });
  const order = await acmeJson(r, 'Ordine del certificato');
  const orderUrl = r.headers.get('Location');
  const authzUrl = (order.authorizations || [])[0];
  if (!orderUrl || !authzUrl || !order.finalize) fail(502, 'Ordine del certificato incompleto');
  const authz = await acmeJson(await acmePost(env, authzUrl, null), 'Verifica del certificato');
  let challUrl = null;
  let txtId = null;
  if (authz.status !== 'valid') {
    const ch = (authz.challenges || []).find((c) => c.type === 'dns-01');
    if (!ch) fail(502, 'Verifica DNS non offerta');
    const keys = await acmeKeys(env);
    const value = b64u(await crypto.subtle.digest('SHA-256', te.encode(ch.token + '.' + await acmeThumbprint(keys.pub))));
    try {
      const rec = await cfApi(env, 'POST', '/dns_records', {
        type: 'TXT', name: '_acme-challenge.' + srv.sid + '.' + env.SERVER_DOMAIN, content: value, ttl: 60
      });
      txtId = String(rec.id);
    } catch (e) {
      fail(502, String(e.message || e));
    }
    challUrl = ch.url;
  }
  await env.DB.prepare('INSERT OR REPLACE INTO cert_orders(sid, order_url, authz_url, chall_url, finalize_url, txt_id, csr, ' +
    'status, triggered, created) VALUES(?,?,?,?,?,?,?,?,0,?)')
    .bind(srv.sid, orderUrl, authzUrl, challUrl, order.finalize, txtId, csr, challUrl ? 'pending' : 'ready', now()).run();
  return { status: 'pending', retry: 15 };
}

// Un passo avanti: verifica, poi firma, poi il certificato. Il server chiama ogni ~15 s.
async function certPoll(env, srv) {
  if (!certOn(env)) fail(404, 'I certificati non sono attivi nel servizio account');
  await ensureCertTables(env);
  const o = await env.DB.prepare('SELECT * FROM cert_orders WHERE sid = ?').bind(srv.sid).first();
  if (!o) fail(404, 'Nessuna richiesta di certificato in corso');
  const gone = async (error) => { await dropOrder(env, o); return { status: 'invalid', error }; };
  if (now() - o.created > ORDER_TTL) return gone('Richiesta scaduta');
  await acmeAccount(env);
  if (o.status === 'pending') {
    // Il record TXT ha bisogno di qualche secondo per arrivare ai DNS di Cloudflare
    if (!o.triggered) {
      if (now() - o.created < 10) return { status: 'pending', retry: 10 };
      await acmeJson(await acmePost(env, o.chall_url, {}), 'Verifica del certificato');
      await env.DB.prepare('UPDATE cert_orders SET triggered = ? WHERE sid = ?').bind(now(), o.sid).run();
      return { status: 'pending', retry: 10 };
    }
    const authz = await acmeJson(await acmePost(env, o.authz_url, null), 'Verifica del certificato');
    if (authz.status === 'invalid') {
      const ch = (authz.challenges || []).find((c) => c.type === 'dns-01') || {};
      return gone('Verifica non riuscita' + (ch.error && ch.error.detail ? ': ' + ch.error.detail : ''));
    }
    if (authz.status !== 'valid') return { status: 'pending', retry: 10 };
    o.status = 'ready';
  }
  if (o.status === 'ready') {
    const fin = await acmePost(env, o.finalize_url, { csr: o.csr });
    const j = await fin.json().catch(() => ({}));
    if (!fin.ok) return gone('Firma del certificato rifiutata: ' + (j.detail || fin.status));
    await env.DB.prepare("UPDATE cert_orders SET status = 'finalizing' WHERE sid = ?").bind(o.sid).run();
    o.status = 'finalizing';
  }
  const order = await acmeJson(await acmePost(env, o.order_url, null), 'Stato del certificato');
  if (order.status === 'invalid') return gone('Certificato rifiutato');
  if (order.status !== 'valid' || !order.certificate) return { status: 'pending', retry: 5 };
  const cr = await acmePost(env, order.certificate, null, { accept: 'application/pem-certificate-chain' });
  if (!cr.ok) return { status: 'pending', retry: 15 };
  const pem = await cr.text();
  await dropOrder(env, o);
  return { status: 'valid', cert: pem };
}

function hex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function randomHex(bytes) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return hex(a);
}

async function sha256(text) {
  return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

function sameString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function cleanName(raw) {
  const name = String(raw || '').trim();
  if (!/^[A-Za-z0-9._-]{2,32}$/.test(name)) {
    fail(400, 'Nome utente: da 2 a 32 caratteri tra lettere, numeri, punto, trattino e trattino basso');
  }
  return name;
}

// Gli account invitati dall'amministratore nascono con un nome provvisorio
// (invito-xxxxxx): al primo accesso la persona sceglie il suo, insieme alla password.
const pendingName = (name) => /^invito-[0-9a-f]{6}$/i.test(String(name || ''));

function cleanVerifier(raw) {
  const v = String(raw || '');
  if (!/^[0-9a-f]{64}$/.test(v)) fail(400, 'Richiesta non valida');
  return v;
}

async function body(request) {
  try {
    const b = await request.json();
    return b && typeof b === 'object' ? b : {};
  } catch (e) {
    return {};
  }
}

function userJson(u) {
  return { id: u.id, username: u.username, admin: !!u.admin, must_change: !!u.must_change,
    google: u.google_sub ? (u.google_email || 'collegato') : '', no_password: !!u.no_password,
    email: u.email || '', needs_name: pendingName(u.username), totp: !!u.totp_on, share_activity: u.share_activity !== 0 };
}

// kind: che cosa e' entrato (server, pwa, tv, app, browser; vedi SESSION_KINDS)
async function newSession(env, user, device, kind) {
  if (user.disabled) fail(403, "Questo account è disattivato: chiedi all'amministratore");
  await ensureSessionCols(env);
  const token = randomHex(32);
  const t = now();
  await env.DB.prepare('INSERT INTO sessions(token_hash, user_id, device, created, last_seen, kind) VALUES(?,?,?,?,?,?)')
    .bind(await sha256(token), user.id, String(device || '').slice(0, 80), t, t, sessionKind(kind)).run();
  await userLog(env, user.id, 'login', [KIND_LABEL[sessionKind(kind)] || '', String(device || '').slice(0, 80)].filter(Boolean).join(' · '));
  return token;
}

async function auth(request, env) {
  const m = /^Bearer ([0-9a-f]{64})$/.exec(request.headers.get('Authorization') || '');
  if (!m) fail(401, 'Accesso scaduto: rientra');
  const th = await sha256(m[1]);
  const u = await env.DB.prepare(
    'SELECT u.*, s.token_hash, s.last_seen, s.device AS s_device FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?'
  ).bind(th).first();
  if (!u) fail(401, 'Accesso scaduto: rientra');
  if (u.disabled) fail(403, "Questo account è disattivato: chiedi all'amministratore");
  if (now() - u.last_seen > SESSION_IDLE) {
    await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(th).run();
    fail(401, 'Accesso scaduto: rientra');
  }
  if (now() - u.last_seen > 3600) {
    await env.DB.prepare('UPDATE sessions SET last_seen = ? WHERE token_hash = ?').bind(now(), th).run();
  }
  return u;
}

async function checkPassword(env, user, verifier) {
  if (user.locked_until > now()) {
    fail(429, 'Troppe password sbagliate: riprova tra qualche minuto');
  }
  const ok = sameString(await sha256(user.salt + verifier), user.hash);
  if (!ok) {
    const fails = user.fails + 1;
    const locked = fails >= LOCK_FAILS ? now() + LOCK_SECONDS : 0;
    await env.DB.prepare('UPDATE users SET fails = ?, locked_until = ? WHERE id = ?')
      .bind(locked ? 0 : fails, locked, user.id).run();
    await userLog(env, user.id, locked ? 'locked' : 'login_fail', locked ? 'Bloccato per 5 minuti dopo ' + LOCK_FAILS + ' tentativi' : 'Tentativo ' + fails);
    fail(401, 'Nome utente o password sbagliati');
  }
  if (user.fails || user.locked_until) {
    await env.DB.prepare('UPDATE users SET fails = 0, locked_until = 0 WHERE id = ?').bind(user.id).run();
  }
}

async function passwordFields(verifier) {
  const salt = randomHex(16);
  return { salt, hash: await sha256(salt + verifier) };
}

// ---- Tailscale (rete di BunkerPlex)

const DEVICE_LIMIT = 4;       // dispositivi per account nella rete (100 in tutto nel piano gratuito)

// Tabella dei dispositivi entrati con una chiave di questo servizio: a chi
// appartengono e come si chiamano. Si crea da sola alla prima chiamata.
let devicesTable = false;
async function ensureDevices(env) {
  if (devicesTable) return;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS ts_devices(host TEXT PRIMARY KEY, user_id INTEGER NOT NULL, ' +
    'label TEXT, kind TEXT, t REAL NOT NULL)').run();
  devicesTable = true;
}

function cleanHost(raw) {
  const h = String(raw || '').toLowerCase();
  return /^[a-z0-9][a-z0-9-]{2,62}$/.test(h) ? h : '';
}

async function tsAccess(env) {
  if (!env.TS_OAUTH_ID || !env.TS_OAUTH_SECRET) fail(404, 'Tailscale non configurato nel servizio account');
  const form = new URLSearchParams({ client_id: env.TS_OAUTH_ID, client_secret: env.TS_OAUTH_SECRET, grant_type: 'client_credentials' });
  const tr = await fetch('https://api.tailscale.com/api/v2/oauth/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form
  });
  const access = tr.ok ? (await tr.json()).access_token : '';
  if (!access) fail(502, 'Tailscale non ha accettato le credenziali del servizio account');
  return { access, tag: env.TS_TAG || 'tag:bunkerplex' };
}

// I dispositivi dell'account presenti adesso in Tailscale. null se Tailscale non
// lascia leggere l'elenco (manca il permesso «Devices: Core»): allora niente limite.
async function userDevices(env, ts, uid) {
  const rows = (await env.DB.prepare('SELECT host, label, kind, t FROM ts_devices WHERE user_id = ?').bind(uid).all()).results;
  const r = await fetch('https://api.tailscale.com/api/v2/tailnet/-/devices', {
    headers: { Authorization: 'Bearer ' + ts.access }
  });
  if (!r.ok) return null;
  const list = (await r.json()).devices || [];
  const out = [];
  for (const d of list) {
    const hn = String(d.hostname || '').toLowerCase();
    const row = rows.find((x) => sameHost(hn, x.host));
    if (!row) continue;
    out.push({
      id: String(d.nodeId || d.id), host: row.host, hostname: hn, label: row.label || hn,
      kind: row.kind || 'app', seen: d.lastSeen || '', online: d.connectedToControl === true, os: d.os || ''
    });
  }
  return out;
}

// Tailscale aggiunge "-1", "-2"... se il nome c'e' gia'
function sameHost(hn, host) {
  return hn === host || (hn.startsWith(host + '-') && /^\d+$/.test(hn.slice(host.length + 1)));
}

// true se un dispositivo con quel nome e' adesso nella rete, false se no,
// null se Tailscale non lascia leggere l'elenco.
async function tsHostInUse(ts, host) {
  const r = await fetch('https://api.tailscale.com/api/v2/tailnet/-/devices', {
    headers: { Authorization: 'Bearer ' + ts.access }
  });
  if (!r.ok) return null;
  return ((await r.json()).devices || []).some((d) => sameHost(String(d.hostname || '').toLowerCase(), host));
}

async function tsDeleteDevice(ts, d) {
  const r = await fetch('https://api.tailscale.com/api/v2/device/' + encodeURIComponent(d.id), {
    method: 'DELETE', headers: { Authorization: 'Bearer ' + ts.access }
  });
  if (!r.ok && r.status !== 404) fail(502, 'Tailscale non ha tolto il dispositivo (errore ' + r.status + ')');
}

// ---- Sicurezza dell'accesso: «Conferma che sei tu» (per la verifica in due passaggi)
//
// GET /sec: stato della conferma e cosa sa fare l'account. POST /reauth: conferma con
// la password (impronta lenta) o con il codice dell'app; vale per questa sessione per
// REAUTH_TTL. Le passkey non ci sono piu': /passkeys e /passkeys/verify restano solo
// per i server di casa non ancora aggiornati.

let passkeysGone = false;
async function secRoutes(request, env, url, path, method) {
  if (path !== '/sec' && path !== '/reauth' && !path.startsWith('/passkeys')) return null;
  const u = await auth(request, env);
  if (!passkeysGone) {        // le tabelle delle vecchie passkey: non servono piu'
    await env.DB.batch(['passkeys', 'passkey_challenges', 'passkey_removals'].map((t) => env.DB.prepare('DROP TABLE IF EXISTS ' + t)));
    passkeysGone = true;
  }
  if ((path === '/sec' || path === '/passkeys') && method === 'GET') {
    const st = await reauthState(env, u);
    return json({ passkeys: [], verified_until: st.until, mail: !!(resetOn(env) && accountMail(u)), password: !u.no_password });
  }
  if ((path === '/reauth' || path === '/passkeys/verify') && method === 'POST') {
    const b = await body(request);
    if (b.verifier) {
      if (u.no_password) fail(400, 'Questo account entra con Google: esci e rientra con Google');
      await checkPassword(env, u, cleanVerifier(b.verifier));
    } else if (b.code) {
      await ensureTotp(env);
      if (!u.totp_on || !(await secondFactor(env, u, b.code))) fail(401, 'Codice sbagliato: riprova');
    } else fail(400, 'Scrivi la password o il codice');
    await ensureSessionCols(env);
    const until = now() + REAUTH_TTL;
    await env.DB.prepare('UPDATE sessions SET reauth = ? WHERE token_hash = ?').bind(until, u.token_hash).run();
    return json({ ok: true, verified_until: until });
  }
  fail(410, 'Impronta e volto si attivano dall\'app sul telefono: entra con password o Google');
}

// ---- Conferma che sei tu

const REAUTH_TTL = 600;          // dopo «Conferma che sei tu»: 10 minuti per le modifiche
const FRESH_LOGIN = 600;         // appena entrati (password, Google, link): vale come conferma

function accountMail(u) {
  return u.email || u.google_email || '';
}

// L'email mostrata a meta' (an***@esempio.it): per dire dove abbiamo scritto
function maskMail(e) {
  const [n, d] = String(e).split('@');
  return (n.length <= 2 ? n[0] + '*' : n.slice(0, 2) + '***') + '@' + d;
}

// Questa sessione ha confermato da poco che e' lei (o e' appena entrata)?
async function reauthState(env, u) {
  await ensureSessionCols(env);
  const s = await env.DB.prepare('SELECT created, reauth FROM sessions WHERE token_hash = ?').bind(u.token_hash).first();
  const until = Math.max((s && s.reauth) || 0, s ? s.created + FRESH_LOGIN : 0);
  return { until: until > now() ? until : 0 };
}

async function needReauth(env, u) {
  if ((await reauthState(env, u)).until) return;
  throw new Reply(json({ detail: 'Prima conferma che sei tu', reauth: true }, 403));
}

// ---- Verifica in due passaggi (2FA): codice a 6 cifre da un'app (TOTP, RFC 6238)
//
// Per chi entra con la password: dopo la password (o il
// link via email, o la password nuova) serve anche il codice dell'app di autenticazione
// (Google Authenticator, Microsoft Authenticator, 1Password...) o uno dei 10 codici
// di recupero (una volta sola ciascuno). Google non lo chiede: e' gia'
// due fattori. Attivare, disattivare e rifare i codici di recupero chiedono prima di
// confermare chi sei; ogni cambio arriva anche via email.
//
// /login (e /magic/finish, /reset/finish) con la 2FA accesa non danno il gettone ma
// {need_2fa, ticket}: il gettone arriva da /login/2fa {ticket, code} (5 minuti, 5 tentativi).

const TOTP_STEP = 30;
const TOTP_TICKET_TTL = 300;
const TOTP_TRIES = 5;
const RECOVERY_CODES = 10;
const TRUST_TTL = 30 * 86400;    // «Ricorda questo dispositivo»: niente codice per 30 giorni
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

let totpCols = false;
async function ensureTotp(env) {
  if (totpCols) return;
  await ensureGoogle(env);
  const cols = (await env.DB.prepare('PRAGMA table_info(users)').all()).results.map((c) => c.name);
  if (!cols.includes('totp_secret')) await env.DB.prepare('ALTER TABLE users ADD COLUMN totp_secret TEXT').run();
  if (!cols.includes('totp_on')) await env.DB.prepare('ALTER TABLE users ADD COLUMN totp_on INTEGER NOT NULL DEFAULT 0').run();
  if (!cols.includes('totp_step')) await env.DB.prepare('ALTER TABLE users ADD COLUMN totp_step INTEGER NOT NULL DEFAULT 0').run();
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS totp_recovery(user_id INTEGER NOT NULL, code_hash TEXT NOT NULL, PRIMARY KEY(user_id, code_hash))').run();
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS login_2fa(ticket_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, device TEXT, kind TEXT, ' +
    'exp REAL NOT NULL, tries INTEGER NOT NULL DEFAULT 0)').run();
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS totp_trust(hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, label TEXT, ' +
    'created REAL NOT NULL, exp REAL NOT NULL)').run();
  totpCols = true;
}

function b32encode(bytes) {
  let bits = 0, val = 0, out = '';
  for (const b of bytes) {
    val = (val << 8) | b;
    bits += 8;
    while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}

function b32decode(s) {
  let bits = 0, val = 0;
  const out = [];
  for (const c of String(s).toUpperCase().replace(/[^A-Z2-7]/g, '')) {
    val = (val << 5) | B32.indexOf(c);
    bits += 5;
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; }
  }
  return new Uint8Array(out);
}

// Il codice di un passo di 30 secondi (HMAC-SHA1, 6 cifre)
async function totpAt(secret, step) {
  const key = await crypto.subtle.importKey('raw', b32decode(secret), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const msg = new Uint8Array(8);
  let x = step;
  for (let i = 7; i >= 0; i--) { msg[i] = x & 255; x = Math.floor(x / 256); }
  const h = new Uint8Array(await crypto.subtle.sign('HMAC', key, msg));
  const o = h[19] & 15;
  const n = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1000000).padStart(6, '0');
}

// Il passo giusto (anche quello prima e quello dopo, per gli orologi un po' sfasati), o 0.
// after: l'ultimo passo gia' usato (lo stesso codice non vale due volte).
async function totpMatch(secret, code, after) {
  const c = String(code || '').replace(/\D/g, '');
  if (c.length !== 6 || !secret) return 0;
  const t = Math.floor(now() / TOTP_STEP);
  for (const step of [t - 1, t, t + 1]) {
    if (step > (after || 0) && sameString(await totpAt(secret, step), c)) return step;
  }
  return 0;
}

const cleanRecovery = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

async function newRecovery(env, userId) {
  const codes = [];
  const stmts = [env.DB.prepare('DELETE FROM totp_recovery WHERE user_id = ?').bind(userId)];
  for (let i = 0; i < RECOVERY_CODES; i++) {
    const a = new Uint8Array(10);
    crypto.getRandomValues(a);
    const c = [...a].map((x) => CODE_CHARS[x % CODE_CHARS.length]).join('');
    codes.push(c.slice(0, 5) + '-' + c.slice(5));
    stmts.push(env.DB.prepare('INSERT INTO totp_recovery(user_id, code_hash) VALUES(?,?)').bind(userId, await sha256(userId + ':' + c)));
  }
  await env.DB.batch(stmts);
  return codes;
}

// Il codice dell'app o uno di recupero (che si consuma). true se va bene.
async function secondFactor(env, u, raw) {
  const step = await totpMatch(u.totp_secret, raw, u.totp_step);
  if (step) {
    // Il passo usato: solo se nessun'altra richiesta l'ha appena preso
    const r = await env.DB.prepare('UPDATE users SET totp_step = ? WHERE id = ? AND totp_step < ?').bind(step, u.id, step).run();
    return !r.meta || typeof r.meta.changes !== 'number' || r.meta.changes === 1;
  }
  const rc = cleanRecovery(raw);
  if (rc.length !== 10) return false;
  const del = await env.DB.prepare('DELETE FROM totp_recovery WHERE user_id = ? AND code_hash = ?')
    .bind(u.id, await sha256(u.id + ':' + rc)).run();
  return !!(del.meta && del.meta.changes === 1);
}

// Dopo la password (o il link, o la password nuova): il gettone, o la richiesta del codice.
// trust: il gettone di «Ricorda questo dispositivo» (se e' di questo account e vale ancora, niente codice)
async function loginReply(env, user, device, kind, trust) {
  await ensureTotp(env);
  const fresh = await env.DB.prepare('SELECT totp_on FROM users WHERE id = ?').bind(user.id).first();
  if (!fresh || !fresh.totp_on) return json({ token: await newSession(env, user, device, kind), user: userJson(user) });
  if (trust && /^[0-9a-f]{64}$/.test(String(trust))) {
    const tr = await env.DB.prepare('SELECT exp FROM totp_trust WHERE hash = ? AND user_id = ?').bind(await sha256(String(trust)), user.id).first();
    if (tr && tr.exp > now()) return json({ token: await newSession(env, user, device, kind), user: userJson(user) });
  }
  if (user.disabled) fail(403, "Questo account è disattivato: chiedi all'amministratore");
  await env.DB.prepare('DELETE FROM login_2fa WHERE exp < ?').bind(now()).run();
  const ticket = randomHex(32);
  await env.DB.prepare('INSERT INTO login_2fa(ticket_hash, user_id, device, kind, exp) VALUES(?,?,?,?,?)')
    .bind(await sha256(ticket), user.id, String(device || '').slice(0, 80), String(kind || ''), now() + TOTP_TICKET_TTL).run();
  return json({ need_2fa: true, ticket, user: { username: user.username } });
}

async function totpNotice(env, u, origin, line) {
  const to = resetOn(env) ? accountMail(u) : '';
  if (!to) return;
  try {
    await sendMail(env, to, 'Verifica in due passaggi BunkerPlex',
      'Ciao ' + u.username + ',\n\n' + line + '\n\nNon sei stato tu? Cambia subito la password:\n' + origin + '/#/settings/account\n\n--\nBunkerPlex · Only for bunkers',
      mailPage('Verifica in due passaggi', '<p style="margin:0 0 16px">Ciao <b>' + esc(u.username) + '</b>,</p><p style="margin:0">' + esc(line) + '</p>' +
        mailButton(origin + '/#/settings/account', 'Controlla l\'account') +
        '<p style="margin:24px 0 0;color:#5b6660;font-size:14px">Non sei stato tu? Cambia subito la password.</p>'));
  } catch (e) { /* l'avviso e' in piu' */ }
}

async function totpRoutes(request, env, url, path, method) {
  if (!/^\/(2fa|login\/2fa)(\/|$)/.test(path)) return null;
  await ensureTotp(env);

  // Il secondo passo dell'accesso
  if (path === '/login/2fa' && method === 'POST') {
    const b = await body(request);
    const th = await sha256(String(b.ticket || ''));
    const t = await env.DB.prepare('SELECT * FROM login_2fa WHERE ticket_hash = ?').bind(th).first();
    if (!t || t.exp < now() || t.tries >= TOTP_TRIES) fail(401, 'Tempo scaduto: rientra con la password');
    const u = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(t.user_id).first();
    if (!u || !u.totp_on) fail(401, 'Tempo scaduto: rientra con la password');
    if (!(await secondFactor(env, u, b.code))) {
      await env.DB.prepare('UPDATE login_2fa SET tries = tries + 1 WHERE ticket_hash = ?').bind(th).run();
      fail(401, t.tries + 1 >= TOTP_TRIES ? 'Troppi codici sbagliati: rientra con la password' : 'Codice sbagliato: riprova');
    }
    await env.DB.prepare('DELETE FROM login_2fa WHERE ticket_hash = ?').bind(th).run();
    const out = { token: await newSession(env, u, b.device || t.device, b.kind || t.kind), user: userJson(u) };
    if (b.remember) {
      // Ricorda questo dispositivo: un gettone suo (si salva l'impronta), al piu' 20 per account
      out.trust = randomHex(32);
      await env.DB.batch([
        env.DB.prepare('DELETE FROM totp_trust WHERE user_id = ? AND (exp < ? OR hash IN (SELECT hash FROM totp_trust WHERE user_id = ? ORDER BY created DESC LIMIT -1 OFFSET 19))')
          .bind(u.id, now(), u.id),
        env.DB.prepare('INSERT INTO totp_trust(hash, user_id, label, created, exp) VALUES(?,?,?,?,?)')
          .bind(await sha256(out.trust), u.id, String(b.device || t.device || '').slice(0, 80), now(), now() + TRUST_TTL)
      ]);
    }
    return json(out);
  }

  const u = await auth(request, env);
  const me = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(u.id).first();

  if (path === '/2fa' && method === 'GET') {
    const left = await env.DB.prepare('SELECT COUNT(*) n FROM totp_recovery WHERE user_id = ?').bind(u.id).first('n');
    const trusted = await env.DB.prepare('SELECT COUNT(*) n FROM totp_trust WHERE user_id = ? AND exp > ?').bind(u.id, now()).first('n');
    const st = await reauthState(env, u);
    return json({ on: !!me.totp_on, recovery_left: me.totp_on ? left : 0, trusted: me.totp_on ? trusted : 0,
      verified_until: st.until, password: !me.no_password });
  }

  // Dimentica i dispositivi ricordati: da tutti servira' di nuovo il codice
  if (path === '/2fa/trust' && method === 'DELETE') {
    await needReauth(env, u);
    await env.DB.prepare('DELETE FROM totp_trust WHERE user_id = ?').bind(u.id).run();
    return json({ ok: true });
  }

  // Attivare (1): un segreto nuovo, da inquadrare o scrivere nell'app. Resta in sospeso
  // finche' non torna un codice giusto (2). Con la 2FA gia' accesa non si cambia qui.
  if (path === '/2fa/setup' && method === 'POST') {
    await needReauth(env, u);
    if (me.totp_on) fail(409, 'La verifica in due passaggi è già attiva: disattivala prima per cambiare app');
    const a = new Uint8Array(20);
    crypto.getRandomValues(a);
    const secret = b32encode(a);
    await env.DB.prepare('UPDATE users SET totp_secret = ?, totp_step = 0 WHERE id = ?').bind(secret, u.id).run();
    const label = encodeURIComponent('BunkerPlex:' + (accountMail(me) || me.username));
    return json({ secret, uri: 'otpauth://totp/' + label + '?secret=' + secret + '&issuer=BunkerPlex&algorithm=SHA1&digits=6&period=30' });
  }
  if (path === '/2fa/enable' && method === 'POST') {
    await needReauth(env, u);
    if (me.totp_on) fail(409, 'La verifica in due passaggi è già attiva');
    const step = await totpMatch(me.totp_secret, (await body(request)).code, 0);
    if (!step) fail(400, 'Codice sbagliato: controlla che l\'orologio del telefono sia giusto e riprova');
    await env.DB.prepare('UPDATE users SET totp_on = 1, totp_step = ? WHERE id = ?').bind(step, u.id).run();
    const codes = await newRecovery(env, u.id);
    await totpNotice(env, me, url.origin, 'hai attivato la verifica in due passaggi: dopo la password BunkerPlex chiede anche il codice dell\'app.');
    return json({ ok: true, on: true, recovery: codes });
  }
  // Disattivare o rifare i codici di recupero: conferma chi sei e un codice (dell'app o di recupero)
  if ((path === '/2fa/disable' || path === '/2fa/recovery') && method === 'POST') {
    await needReauth(env, u);
    if (!me.totp_on) fail(409, 'La verifica in due passaggi non è attiva');
    if (!(await secondFactor(env, me, (await body(request)).code))) fail(400, 'Codice sbagliato: riprova');
    // Codici nuovi o 2FA spenta: i dispositivi ricordati non valgono piu'
    await env.DB.prepare('DELETE FROM totp_trust WHERE user_id = ?').bind(u.id).run();
    if (path === '/2fa/recovery') {
      const codes = await newRecovery(env, u.id);
      await totpNotice(env, me, url.origin, 'hai creato nuovi codici di recupero: quelli di prima non valgono più.');
      return json({ ok: true, recovery: codes });
    }
    await env.DB.batch([
      env.DB.prepare('UPDATE users SET totp_on = 0, totp_secret = NULL, totp_step = 0 WHERE id = ?').bind(u.id),
      env.DB.prepare('DELETE FROM totp_recovery WHERE user_id = ?').bind(u.id)
    ]);
    await totpNotice(env, me, url.origin, 'hai disattivato la verifica in due passaggi: per entrare basta di nuovo la password.');
    return json({ ok: true, on: false });
  }
  return null;
}

// ---- La TV entra dal telefono
//
// Sulla TV non si scrive mai una password. La TV chiede un codice (/tv/start, senza
// account) e mostra un QR con l'indirizzo della PWA (/#/tv/<codice>) e il codice da
// scrivere a mano (/tv sul telefono). Dal telefono si entra nella PWA come sempre
// (password, Google, link via email...) e si conferma (POST /tv/<codice>). La TV,
// che intanto chiede ogni 2-3 secondi con il suo segreto (/tv/poll, che non sta nel
// QR), riceve il gettone dell'account: una sessione nuova di tipo «tv».

const TV_TTL = 600;

let tvTable = false;
async function ensureTvLinks(env) {
  if (tvTable) return;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS tv_links(code TEXT PRIMARY KEY, poll_hash TEXT NOT NULL, ' +
    'device TEXT, user_id INTEGER, exp REAL NOT NULL)').run();
  // seen: il telefono ha aperto il QR o il codice (la TV lo dice)
  const cols = (await env.DB.prepare('PRAGMA table_info(tv_links)').all()).results.map((c) => c.name);
  if (!cols.includes('seen')) await env.DB.prepare('ALTER TABLE tv_links ADD COLUMN seen INTEGER').run();
  tvTable = true;
}

async function tvLink(env, raw) {
  await ensureTvLinks(env);
  const code = cleanCode(raw);
  const r = code.length === 8 ? await env.DB.prepare('SELECT * FROM tv_links WHERE code = ?').bind(code).first() : null;
  if (!r || r.exp < now()) fail(404, 'Codice sbagliato o scaduto: sulla TV ne compare uno nuovo');
  return r;
}

// Senza account: la TV chiede il codice e poi se e' stato confermato
async function tvPublicRoutes(request, env, url, path, method) {
  if (path === '/tv/start' && method === 'POST') {
    await ensureTvLinks(env);
    const b = await body(request);
    await env.DB.prepare('DELETE FROM tv_links WHERE exp < ?').bind(now()).run();
    const n = await env.DB.prepare('SELECT COUNT(*) n FROM tv_links').first('n');
    if (n > 300) fail(429, 'Troppe TV in attesa: riprova tra qualche minuto');
    const a = new Uint8Array(8);
    crypto.getRandomValues(a);
    const code = [...a].map((x) => CODE_CHARS[x % CODE_CHARS.length]).join('');
    const poll = randomHex(32);
    await env.DB.prepare('INSERT INTO tv_links(code, poll_hash, device, exp) VALUES(?,?,?,?)')
      .bind(code, await sha256(poll), String(b.device || 'TV').slice(0, 80), now() + TV_TTL).run();
    return json({ code, poll, url: url.origin + '/#/tv/' + code, short: url.origin + '/tv', ttl: TV_TTL });
  }
  // Confermato? Il gettone si consegna una volta sola
  if (path === '/tv/poll' && method === 'POST') {
    await ensureTvLinks(env);
    const ph = await sha256(String((await body(request)).poll || ''));
    const r = await env.DB.prepare('SELECT * FROM tv_links WHERE poll_hash = ?').bind(ph).first();
    if (!r || r.exp < now()) fail(404, 'Codice scaduto');
    if (!r.user_id) return json({ done: false, seen: !!r.seen });
    await env.DB.prepare('DELETE FROM tv_links WHERE code = ?').bind(r.code).run();
    const u = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(r.user_id).first();
    if (!u) fail(404, 'Account non trovato');
    return json({ done: true, token: await newSession(env, u, r.device, 'tv'), user: userJson(u) });
  }
  // Il telefono ha aperto il codice (anche prima di entrare): la TV scrive «Continua sul telefono»
  const sm = /^\/tv\/([A-Za-z0-9-]{1,12})\/seen$/.exec(path);
  if (sm && method === 'POST') {
    const r = await tvLink(env, sm[1]);
    if (!r.seen) await env.DB.prepare('UPDATE tv_links SET seen = 1 WHERE code = ?').bind(r.code).run();
    return json({ ok: true });
  }
  // L'indirizzo da scrivere a mano (o quello del QR aperto senza la PWA): la pagina giusta della PWA
  const pm = /^\/tv(?:\/([A-Za-z0-9-]{1,12}))?$/.exec(path);
  if (pm && method === 'GET' && !request.headers.get('Authorization')) {
    return new Response(null, { status: 302, headers: { Location: url.origin + '/#/tv' + (pm[1] ? '/' + cleanCode(pm[1]) : ''),
      'Cache-Control': 'no-store' } });
  }
  return null;
}

// Dal telefono, con l'account: quale TV e' (per mostrarlo prima di confermare) e la conferma
async function tvUserRoutes(request, env, path, method, user) {
  const m = /^\/tv\/([A-Za-z0-9-]{1,12})$/.exec(path);
  if (!m) return null;
  const r = await tvLink(env, m[1]);
  if (method === 'GET') return json({ code: r.code, device: r.device || 'TV', done: r.user_id === user.id, exp: Math.floor(r.exp) });
  if (method !== 'POST') return null;
  if (r.user_id && r.user_id !== user.id) fail(409, 'Questa TV è già stata collegata a un altro account');
  if (user.must_change) fail(409, 'Scegli prima la tua password');
  await env.DB.prepare('UPDATE tv_links SET user_id = ? WHERE code = ?').bind(user.id, r.code).run();
  return json({ ok: true, device: r.device || 'TV', user: userJson(user) });
}

// ---- Entra con Google
//
// Un solo flusso per tutti (browser, PWA, app sul telefono, TV), sul modello del
// «device flow»: chi vuole entrare chiede qui un codice (/google/start) e ha un
// indirizzo da aprire (/g/<codice>), sullo stesso dispositivo o, dalla TV, col QR
// sul telefono. Lì si sceglie l'account Google; Google torna qui (/google/callback),
// e chi aveva chiesto il codice, che intanto domanda ogni 2 secondi (/google/poll
// con il suo segreto, che non sta nel QR), riceve il gettone dell'account.
// Google parla solo con questo servizio: l'indirizzo da registrare è uno
// (https://<servizio>/google/callback), qualunque sia l'indirizzo del PC di casa.
//
// Un account Google entra solo in un account BunkerPlex già esistente: collegato
// da Impostazioni → Account (link) o indicato dall'amministratore con la sua email
// (si lega al primo accesso; se l'account aveva ancora la password provvisoria,
// quella non vale più e l'account entra con Google).

const GOOGLE_TTL = 600;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const googleOn = (env) => !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);

let googleCols = false;
async function ensureGoogle(env) {
  if (googleCols) return;
  const cols = (await env.DB.prepare('PRAGMA table_info(users)').all()).results.map((c) => c.name);
  if (!cols.includes('google_sub')) await env.DB.prepare('ALTER TABLE users ADD COLUMN google_sub TEXT').run();
  if (!cols.includes('google_email')) await env.DB.prepare('ALTER TABLE users ADD COLUMN google_email TEXT').run();
  if (!cols.includes('no_password')) await env.DB.prepare('ALTER TABLE users ADD COLUMN no_password INTEGER NOT NULL DEFAULT 0').run();
  if (!cols.includes('email')) await env.DB.prepare('ALTER TABLE users ADD COLUMN email TEXT').run();
  if (!cols.includes('disabled')) await env.DB.prepare('ALTER TABLE users ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0').run();
  await env.DB.prepare('CREATE UNIQUE INDEX IF NOT EXISTS users_google ON users(google_sub)').run();
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS google_flows(code TEXT PRIMARY KEY, poll_hash TEXT NOT NULL, ' +
    'state TEXT, link_user INTEGER, device TEXT, kind TEXT, user_id INTEGER, email TEXT, error TEXT, exp REAL NOT NULL)').run();
  // Proposta di collegamento: Google con la stessa email di un account non ancora collegato
  const fcols = (await env.DB.prepare('PRAGMA table_info(google_flows)').all()).results.map((c) => c.name);
  if (!fcols.includes('offer_user')) await env.DB.prepare('ALTER TABLE google_flows ADD COLUMN offer_user INTEGER').run();
  if (!fcols.includes('offer_sub')) await env.DB.prepare('ALTER TABLE google_flows ADD COLUMN offer_sub TEXT').run();
  if (!fcols.includes('offer_hash')) await env.DB.prepare('ALTER TABLE google_flows ADD COLUMN offer_hash TEXT').run();
  // PKCE e nonce del giro con Google; hint: l'email gia' scritta; back: dove tornare
  // dopo (stesso dispositivo); seen: la pagina del codice e' stata aperta; note:
  // l'ultimo tentativo non riuscito (si puo' riprovare con un altro account Google)
  for (const c of ['pkce TEXT', 'nonce TEXT', 'hint TEXT', 'back TEXT', 'seen INTEGER', 'note TEXT']) {
    if (!fcols.includes(c.split(' ')[0])) await env.DB.prepare('ALTER TABLE google_flows ADD COLUMN ' + c).run();
  }
  googleCols = true;
}

function cleanEmail(raw) {
  const e = String(raw || '').trim().toLowerCase();
  if (!e) return '';
  if (e.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) fail(400, 'Email non valida');
  return e;
}

// Email per entrare con email e password: una sola per account, e non quella di un altro
async function emailFree(env, email, id) {
  const other = await env.DB.prepare('SELECT id FROM users WHERE (email = ? OR google_email = ?) AND id <> ?')
    .bind(email, email, id || 0).first();
  if (other) fail(409, 'Questa email è già di un altro account');
}

// Il nome utente di un'email. L'impronta della password si calcola sul nome utente,
// quindi il server di casa prima chiede questo. Per un'email sconosciuta torna un nome
// finto ma sempre uguale: da fuori non si capisce quali email hanno un account.
async function nameForEmail(env, email) {
  const u = await env.DB.prepare('SELECT username FROM users WHERE email = ?').bind(email).first() ||
    await env.DB.prepare('SELECT username FROM users WHERE google_email = ?').bind(email).first();
  if (u) return u.username;
  return 'x' + (await sha256('bunkerplex-email:' + (env.SETUP_KEY || env.GOOGLE_CLIENT_SECRET || '') + email)).slice(0, 15);
}

function cleanCode(raw) {
  return String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function page(title, inner, status = 200) {
  const html = '<!doctype html><html lang="it"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1"><title>' + esc(title) + ' · BunkerPlex</title>' +
    '<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#06100b;' +
    'color:#effaf4;font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}main{max-width:26rem;padding:2rem 1.2rem}' +
    'h1{font-size:1.5rem;margin:0 0 .8rem}p{color:#c9d3cc}b{color:#effaf4}.code{font:700 1.8rem/1 ui-monospace,monospace;letter-spacing:.15em;margin:1rem 0}' +
    'input{box-sizing:border-box;width:100%;font:700 1.4rem ui-monospace,monospace;letter-spacing:.12em;text-transform:uppercase;' +
    'padding:.7rem;border-radius:.5rem;border:1px solid #2c3a30;background:#0e1510;color:#effaf4;margin:.4rem 0 1rem}' +
    '.btn{display:inline-block;border:0;border-radius:.5rem;padding:.8rem 1.3rem;font:600 1rem system-ui,sans-serif;' +
    'background:#2fe39a;color:#06100b;text-decoration:none;cursor:pointer}.err{color:#ff8f80}small{color:#a3b8ac}' +
    '.btn.ghost{background:transparent;border:1px solid #2c3a30;color:#effaf4}' +
    '.gbtn{display:flex;align-items:center;justify-content:center;gap:.7rem;width:100%;box-sizing:border-box;border:1px solid #dadce0;' +
    'border-radius:.5rem;padding:.8rem 1.2rem;background:#fff;color:#1f1f1f;font:600 1rem system-ui,sans-serif;cursor:pointer;margin:.4rem 0 1rem}' +
    '.gbtn:hover{background:#f1f3f4}.gbtn svg{width:1.25rem;height:1.25rem}' +
    '.brand{display:flex;align-items:center;gap:.55rem;margin-bottom:1.6rem;font:700 1.1rem system-ui,sans-serif}' +
    '.brand i{width:1.6rem;height:1.6rem;border-radius:.4rem;background:#2fe39a;display:inline-flex;align-items:center;justify-content:center}' +
    '.brand i:after{content:"";border-left:.55rem solid #06100b;border-top:.35rem solid transparent;border-bottom:.35rem solid transparent;margin-left:.15rem}' +
    '.ok{width:3rem;height:3rem;border-radius:50%;background:#2fe39a;color:#06100b;font:700 1.5rem/3rem system-ui;text-align:center;margin-bottom:1rem}' +
    'button:focus-visible,a:focus-visible,input:focus-visible{outline:3px solid #7fd6a0;outline-offset:2px}</style></head>' +
    '<body><main><div class="brand"><i></i><span>BunkerPlex</span></div>' + inner + '</main></body></html>';
  return new Response(html, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' } });
}

// Il pulsante di Google come lo vuole Google: bianco, con la «G» a colori
const G_LOGO = '<svg viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/>' +
  '<path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/>' +
  '<path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/>' +
  '<path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>';

function gButton(label) {
  return '<button class="gbtn" autofocus>' + G_LOGO + '<span>' + esc(label) + '</span></button>';
}

function b64url(buf) {
  let s = '';
  for (const x of new Uint8Array(buf)) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlJson(part) {
  const b = atob(part.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((part.length + 3) % 4));
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(b, (c) => c.charCodeAt(0))));
}

// ---- Password dimenticata: un codice di 6 cifre via email (Brevo)
//
// /reset/start {email} manda il codice all'email dell'account (risponde sempre ok,
// cosi' da fuori non si capisce quali email hanno un account). /reset/finish
// {email, code, verifier} controlla il codice e mette la password nuova: il server
// di casa calcola la verifica sul nome utente, che prima chiede a /resolve.

const RESET_TTL = 900;        // il codice vale 15 minuti
const RESET_TRIES = 5;        // codici sbagliati prima che scada
const RESET_GAP = 60;         // un'email al minuto al massimo per account

const resetOn = (env) => !!env.BREVO_API_KEY;

let resetTable = false;
async function ensureReset(env) {
  if (resetTable) return;
  await ensureGoogle(env);
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS reset_codes(user_id INTEGER PRIMARY KEY, code_hash TEXT NOT NULL, ' +
    'exp REAL NOT NULL, tries INTEGER NOT NULL DEFAULT 0, sent REAL NOT NULL)').run();
  resetTable = true;
}

async function userForEmail(env, email) {
  return await env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(email).first() ||
    await env.DB.prepare('SELECT * FROM users WHERE google_email = ?').bind(email).first();
}

async function sendMail(env, to, subject, text, html) {
  const r = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': env.BREVO_API_KEY, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ sender: { name: 'BunkerPlex', email: env.MAIL_FROM || 'bunkerplex@outlook.it' },
      to: [{ email: to }], subject, textContent: text, htmlContent: html })
  });
  if (!r.ok) fail(502, 'Non riesco a mandare l\'email adesso: riprova tra poco');
}

// Il modello delle email: una scheda bianca, il nome in alto e la firma in fondo.
// Tabelle e stili in linea, perche' i programmi di posta ignorano il resto.
function mailPage(preview, inner) {
  const font = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
  return '<!doctype html><html lang="it"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta name="color-scheme" content="light"><title>BunkerPlex</title></head>' +
    '<body style="margin:0;padding:0;background:#eef1ef">' +
    '<div style="display:none;max-height:0;overflow:hidden;opacity:0">' + esc(preview) + '</div>' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eef1ef"><tr><td align="center" style="padding:40px 16px">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px">' +
    '<tr><td style="padding:0 4px 18px;font:700 20px/1 ' + font + ';letter-spacing:-.3px;color:#0f1a13">' +
    '<span style="display:inline-block;width:10px;height:10px;border-radius:2px;background:#2fe39a;margin-right:8px;vertical-align:1px"></span>BunkerPlex</td></tr>' +
    '<tr><td style="background:#ffffff;border-radius:14px;border:1px solid #e1e6e2;padding:36px 32px;font:16px/1.55 ' + font + ';color:#1d2420">' +
    inner + '</td></tr>' +
    '<tr><td style="padding:20px 4px 0;font:13px/1.5 ' + font + ';color:#7d8882">' +
    '<b style="color:#4a554f">BunkerPlex</b> · Only for bunkers</td></tr>' +
    '</table></td></tr></table></body></html>';
}

// I link delle email: aprono la PWA alla pagina giusta, con i campi gia' scritti
function mailLink(origin, page, params) {
  return origin + '/#/' + page + '?' + new URLSearchParams(params).toString();
}

function mailButton(href, label) {
  return '<table role="presentation" cellpadding="0" cellspacing="0" style="margin:24px 0 0"><tr>' +
    '<td style="border-radius:10px;background:#2fe39a"><a href="' + esc(href) + '" style="display:inline-block;padding:13px 22px;' +
    'font:700 15px/1 -apple-system,BlinkMacSystemFont,\'Segoe UI\',Roboto,Helvetica,Arial,sans-serif;color:#06100b;text-decoration:none;border-radius:10px">' +
    esc(label) + '</a></td></tr></table>';
}

// Attivazione dall'invito: il link dell'email porta un gettone (valido ACTIVATE_TTL)
// che sostituisce la password provvisoria, cosi' la persona sceglie subito nome e password.
const ACTIVATE_TTL = 14 * 86400;

let activateTable = false;
async function ensureActivate(env) {
  if (activateTable) return;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS activations(user_id INTEGER PRIMARY KEY, token_hash TEXT NOT NULL, exp REAL NOT NULL)').run();
  activateTable = true;
}

async function newActivation(env, userId) {
  await ensureActivate(env);
  const token = randomHex(24);
  await env.DB.prepare('INSERT OR REPLACE INTO activations(user_id, token_hash, exp) VALUES(?,?,?)')
    .bind(userId, await sha256(token), now() + ACTIVATE_TTL).run();
  return token;
}

// Link per entrare senza password («Mandami un link»): vale MAGIC_TTL e una volta sola.
// A un account ancora da attivare arriva invece il link di attivazione.
const MAGIC_TTL = 900;

let magicTable = false;
async function ensureMagic(env) {
  if (magicTable) return;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS magic_links(user_id INTEGER PRIMARY KEY, token_hash TEXT NOT NULL, exp REAL NOT NULL, sent REAL NOT NULL)').run();
  magicTable = true;
}

async function magicStart(env, email, origin) {
  await ensureMagic(env);
  const user = await userForEmail(env, email);
  if (!user || user.disabled) return;
  const old = await env.DB.prepare('SELECT sent FROM magic_links WHERE user_id = ?').bind(user.id).first();
  if (old && now() - old.sent < RESET_GAP) return;
  if (user.must_change) {
    await env.DB.prepare('INSERT OR REPLACE INTO magic_links(user_id, token_hash, exp, sent) VALUES(?,?,?,?)')
      .bind(user.id, '-', 0, now()).run();
    const link = mailLink(origin, 'attiva', { email, t: await newActivation(env, user.id) });
    await sendMail(env, email, 'Attiva il tuo account BunkerPlex',
      'Ciao,\n\napri questo link per attivare il tuo account BunkerPlex (vale 14 giorni):\n' + link + '\n\n--\nBunkerPlex · Only for bunkers',
      mailPage('Attiva il tuo account', '<p style="margin:0 0 16px">Ciao,</p>' +
        '<p style="margin:0">tocca il pulsante per attivare il tuo account BunkerPlex: scegli nome e password e sei dentro.</p>' +
        mailButton(link, 'Attiva il tuo account') +
        '<p style="margin:24px 0 0;color:#5b6660;font-size:14px">Vale 14 giorni. Se non l\'hai chiesto tu, ignora questa email.</p>'));
    return;
  }
  const token = randomHex(24);
  await env.DB.prepare('INSERT OR REPLACE INTO magic_links(user_id, token_hash, exp, sent) VALUES(?,?,?,?)')
    .bind(user.id, await sha256(token), now() + MAGIC_TTL, now()).run();
  const link = mailLink(origin, 'entra', { email, t: token });
  await sendMail(env, email, 'Il tuo link per entrare in BunkerPlex',
    'Ciao ' + user.username + ',\n\napri questo link per entrare in BunkerPlex (vale 15 minuti, una volta sola):\n' + link +
    '\n\nSe non l\'hai chiesto tu, ignora questa email.\n\n--\nBunkerPlex · Only for bunkers',
    mailPage('Il tuo link per entrare', '<p style="margin:0 0 16px">Ciao <b>' + esc(user.username) + '</b>,</p>' +
      '<p style="margin:0">tocca il pulsante per entrare in BunkerPlex, senza password.</p>' +
      mailButton(link, 'Entra in BunkerPlex') +
      '<p style="margin:24px 0 0;color:#5b6660;font-size:14px">Vale 15 minuti e una volta sola. Se non l\'hai chiesto tu, ignora questa email.</p>'));
}

async function magicFinish(env, email, token) {
  await ensureMagic(env);
  const bad = () => fail(400, 'Link scaduto o già usato: chiedine uno nuovo');
  const user = await userForEmail(env, email);
  if (!user) bad();
  if (user.disabled) fail(403, "Questo account è disattivato: chiedi all'amministratore");
  const row = await env.DB.prepare('SELECT * FROM magic_links WHERE user_id = ?').bind(user.id).first();
  if (!row || row.exp < now() || !sameString(await sha256(String(token || '')), row.token_hash)) bad();
  await env.DB.prepare('DELETE FROM magic_links WHERE user_id = ?').bind(user.id).run();
  return user;
}

async function resetStart(env, email, origin) {
  await ensureReset(env);
  const user = await userForEmail(env, email);
  if (!user) return;
  const old = await env.DB.prepare('SELECT sent FROM reset_codes WHERE user_id = ?').bind(user.id).first();
  if (old && now() - old.sent < RESET_GAP) return;
  const a = new Uint32Array(1);
  crypto.getRandomValues(a);
  const code = String(a[0] % 1000000).padStart(6, '0');
  await env.DB.prepare('INSERT OR REPLACE INTO reset_codes(user_id, code_hash, exp, tries, sent) VALUES(?,?,?,0,?)')
    .bind(user.id, await sha256(user.id + ':' + code), now() + RESET_TTL, now()).run();
  const shown = code.slice(0, 3) + ' ' + code.slice(3);
  const link = mailLink(origin, 'reset', { email, code });
  await sendMail(env, email, 'Il tuo codice BunkerPlex: ' + shown,
    'Ciao ' + user.username + ',\n\nper scegliere una password nuova scrivi questo codice in BunkerPlex:\n\n    ' + shown +
    '\n\noppure apri questo link:\n' + link +
    '\n\nVale 15 minuti. Se non l\'hai chiesto tu, ignora questa email: la tua password resta quella di prima.' +
    '\n\n--\nBunkerPlex · Only for bunkers',
    mailPage('Il tuo codice è ' + shown,
      '<p style="margin:0 0 16px">Ciao <b>' + esc(user.username) + '</b>,</p>' +
      '<p style="margin:0 0 24px">per scegliere una password nuova scrivi questo codice in BunkerPlex:</p>' +
      '<div style="background:#f1f6f2;border:1px solid #dce7df;border-radius:10px;padding:18px 0;text-align:center;' +
      'font:700 34px/1 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;letter-spacing:8px;color:#0f1a13">' + shown + '</div>' +
      mailButton(link, 'Scegli la password nuova') +
      '<p style="margin:24px 0 0;color:#5b6660;font-size:14px">Vale 15 minuti. Se non l\'hai chiesto tu, ignora questa email: ' +
      'la tua password resta quella di prima.</p>'));
}

// L'invito dell'amministratore: email e password provvisoria per il primo accesso
// origin + userId: il link diretto all'attivazione (email gia' scritta, niente password provvisoria)
async function inviteMail(env, to, from, password, again, origin, userId) {
  const intro = again
    ? 'ecco una nuova password provvisoria per il tuo account BunkerPlex.'
    : (from ? from + ' ti ha invitato su BunkerPlex.' : 'hai un invito per BunkerPlex.');
  const link = mailLink(origin, 'attiva', { email: to, t: await newActivation(env, userId) });
  const label = again ? 'Scegli la tua password' : 'Attiva il tuo account';
  await sendMail(env, to, again ? 'La tua nuova password provvisoria BunkerPlex' : 'Il tuo invito a BunkerPlex',
    'Ciao,\n\n' + intro + '\n\n' + label + ' da qui (vale 14 giorni):\n' + link +
    '\n\nOppure entra con:\n\n    Email: ' + to + '\n    Password provvisoria: ' + password +
    '\n\nAl primo accesso ' + (again ? 'scegli una password tua.' : 'scegli il tuo nome e una password tua, poi crei il tuo profilo.') +
    '\n\n--\nBunkerPlex · Only for bunkers',
    mailPage(again ? 'La tua nuova password provvisoria' : 'Il tuo invito a BunkerPlex',
      '<p style="margin:0 0 16px">Ciao,</p>' +
      '<p style="margin:0">' + esc(intro) + '</p>' +
      mailButton(link, label) +
      '<p style="margin:28px 0 12px;color:#5b6660;font-size:14px">Oppure entra con (anche dalla TV o dal server di casa):</p>' +
      '<div style="background:#f1f6f2;border:1px solid #dce7df;border-radius:10px;padding:16px 18px;font-size:15px;color:#1d2420">' +
      '<div style="color:#5b6660;font-size:13px">Email</div><div style="margin:2px 0 12px"><b>' + esc(to) + '</b></div>' +
      '<div style="color:#5b6660;font-size:13px">Password provvisoria</div>' +
      '<div style="margin-top:4px;font:700 24px/1.2 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;letter-spacing:2px;color:#0f1a13">' +
      esc(password) + '</div></div>' +
      '<p style="margin:24px 0 0;color:#5b6660;font-size:14px">Al primo accesso ' +
      (again ? 'scegli una password tua.' : 'scegli il tuo nome e una password tua, poi crei il tuo profilo.') + '</p>'));
}

// La password provvisoria in chiaro arriva solo per metterla nell'email: non si salva
function tempPlain(raw) {
  const p = String(raw || '');
  return p.length >= 8 && p.length <= 64 ? p : '';
}

async function resetFinish(env, email, rawCode, verifier) {
  await ensureReset(env);
  const code = String(rawCode || '').replace(/\D/g, '');
  const bad = () => fail(400, 'Codice sbagliato o scaduto: chiedine uno nuovo');
  const user = await userForEmail(env, email);
  if (!user || code.length !== 6) bad();
  const row = await env.DB.prepare('SELECT * FROM reset_codes WHERE user_id = ?').bind(user.id).first();
  if (!row || row.exp < now() || row.tries >= RESET_TRIES) bad();
  if (!sameString(await sha256(user.id + ':' + code), row.code_hash)) {
    await env.DB.prepare('UPDATE reset_codes SET tries = tries + 1 WHERE user_id = ?').bind(user.id).run();
    bad();
  }
  const pw = await passwordFields(verifier);
  await env.DB.batch([
    env.DB.prepare('UPDATE users SET salt = ?, hash = ?, must_change = 0, fails = 0, locked_until = 0, no_password = 0 WHERE id = ?')
      .bind(pw.salt, pw.hash, user.id),
    // Con la password nuova gli altri server collegati devono rientrare
    env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id),
    env.DB.prepare('DELETE FROM reset_codes WHERE user_id = ?').bind(user.id)
  ]);
  return { ...user, must_change: 0, no_password: 0 };
}

async function flowByCode(env, code) {
  const f = await env.DB.prepare('SELECT * FROM google_flows WHERE code = ?').bind(code).first();
  return f && f.exp > now() ? f : null;
}

async function googleRoutes(request, env, url, path, method) {
  // Informativa sulla privacy (la chiede Google per la schermata di consenso)
  if (path === '/privacy' && method === 'GET') {
    return page('Privacy', '<h1>BunkerPlex · Privacy</h1>' +
      '<p>BunkerPlex è un media server personale. Questo servizio tiene solo ciò che serve agli account: ' +
      'nome utente, un\'impronta della password (mai la password), impostazioni, visti e lista, foto e descrizione del profilo, indirizzi dei propri server.</p>' +
      '<p>Con «Entra con Google» riceve da Google soltanto l\'identificativo dell\'account e l\'indirizzo email, ' +
      'usati unicamente per riconoscerti all\'accesso. Niente viene venduto, condiviso con terzi o usato per pubblicità.</p>' +
      '<p>Per scollegare Google: BunkerPlex → Impostazioni → Account → Scollega Google, oppure da ' +
      '<a href="https://myaccount.google.com/connections" style="color:#7fd6a0">myaccount.google.com</a>. ' +
      'Per cancellare l\'account chiedi all\'amministratore del tuo BunkerPlex.</p>');
  }
  if (!/^\/(google|g)(\/|$)/.test(path)) return null;
  if (!googleOn(env)) {
    if (path.startsWith('/g')) return page('Google', '<h1>Non disponibile</h1><p>Su questo servizio account l\'accesso con Google non è attivo.</p>', 404);
    fail(404, 'Accesso con Google non configurato nel servizio account');
  }
  await ensureGoogle(env);
  const origin = url.origin;
  const redirect = origin + '/google/callback';

  // Dove si vede il codice, in parole (per le pagine)
  const devWord = (f) => ({ tv: 'la TV', phone: 'l\'app sul telefono', browser: 'il browser' }[f.kind] || 'il dispositivo');
  const shownCode = (code) => code.slice(0, 4) + '-' + code.slice(4);
  const expired = (status) => page('Codice scaduto', '<h1>Codice scaduto</h1>' +
    '<p>Il codice vale 10 minuti e una volta sola. Sulla TV o nell\'app ricomincia da «Entra con Google»: compare un codice nuovo.</p>' +
    '<p><a class="btn ghost" href="/g">Scrivi un altro codice</a></p>', status);

  // Porta a Google: PKCE (S256) e nonce legano la risposta di Google a questo giro
  const toGoogle = async (f, code) => {
    const state = code + '.' + randomHex(16);
    const verifier = randomHex(32);
    const nonce = randomHex(16);
    await env.DB.prepare('UPDATE google_flows SET state = ?, pkce = ?, nonce = ?, note = NULL, seen = 1 WHERE code = ?')
      .bind(await sha256(state), verifier, nonce, code).run();
    const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
    const q = new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID, redirect_uri: redirect, response_type: 'code', scope: 'openid email',
      state, nonce, code_challenge: challenge, code_challenge_method: 'S256', prompt: 'select_account'
    });
    if (f.hint) q.set('login_hint', f.hint);
    return new Response(null, { status: 303, headers: { Location: 'https://accounts.google.com/o/oauth2/v2/auth?' + q,
      'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
  };

  // Non riuscito ma si puo' riprovare: il codice resta buono (la TV aspetta ancora)
  // e chi aspetta legge il motivo nella risposta di /google/poll.
  const retry = async (f, code, msg) => {
    await env.DB.prepare('UPDATE google_flows SET note = ?, state = NULL, pkce = NULL, nonce = NULL WHERE code = ?')
      .bind(msg, code).run();
    return page('Non riuscito', '<h1>Non riuscito</h1><p class="err">' + esc(msg) + '</p>' +
      '<form method="post" action="/g/' + code + '">' + gButton('Prova con un altro account Google') + '</form>' +
      '<p><small>Codice <b>' + shownCode(code) + '</b> per ' + esc(devWord(f)) + '. Oppure torna su BunkerPlex ed entra con la password.</small></p>', 403);
  };

  // Fatto: sullo stesso dispositivo la finestra si chiude da sola (o si torna all'app)
  const donePage = (f, head, line) => {
    let after;
    if (f.kind === 'tv') {
      after = '<p>La TV entra da sola tra un attimo.</p><p><small>Puoi chiudere questa pagina.</small></p>';
    } else if (f.kind === 'phone') {
      after = '<p>Torna all\'app BunkerPlex: entra da sola.</p>' +
        (/Android/i.test(request.headers.get('User-Agent') || '')
          ? '<p><a class="btn" href="intent://torna#Intent;scheme=bunkerplex;package=it.bunkerplex.tv;end">Torna all\'app</a></p>' : '');
    } else {
      let host = '';
      let here = false;
      try {
        const bu = f.back ? new URL(f.back) : null;
        host = bu ? bu.host : '';
        here = !!bu && bu.origin === origin;
      } catch (e) { host = ''; }
      // Finestra aperta dall'app: si chiude. Altrimenti (Google nella stessa scheda della
      // PWA di questo servizio) si torna da soli alla PWA, che riprende e entra.
      after = '<p>Torna su BunkerPlex: entra da solo.</p>' +
        (host ? '<p><a class="btn" href="' + esc(f.back) + '">Torna a BunkerPlex</a></p><p><small>' + esc(host) + '</small></p>' : '<p><small>Puoi chiudere questa pagina.</small></p>') +
        '<script>setTimeout(function(){window.close();' +
        (here ? 'setTimeout(function(){location.replace(' + JSON.stringify(f.back).replace(/</g, '\\u003c') + ')},400);' : '') +
        '},1200)</script>';
    }
    return page('Fatto', '<div class="ok">✓</div><h1>' + head + '</h1><p>' + line + '</p>' + after);
  };

  // Un codice nuovo. link = collega Google all'account che chiede (serve il suo gettone).
  // hint: l'email gia' scritta (Google propone quell'account); back: dove tornare dopo.
  if (path === '/google/start' && method === 'POST') {
    const b = await body(request);
    let link = null;
    if (b.link) link = await auth(request, env);
    await env.DB.prepare('DELETE FROM google_flows WHERE exp < ?').bind(now()).run();
    const n = await env.DB.prepare('SELECT COUNT(*) n FROM google_flows').first('n');
    if (n > 300) fail(429, 'Troppi accessi in corso: riprova tra qualche minuto');
    const a = new Uint8Array(8);
    crypto.getRandomValues(a);
    const code = [...a].map((x) => CODE_CHARS[x % CODE_CHARS.length]).join('');
    const poll = randomHex(32);
    // device: il nome che avrà il gettone (il PC, o il telefono); kind: dove si vede il codice
    const kind = ['tv', 'phone', 'browser'].includes(b.kind) ? b.kind : 'browser';
    const hint = String(b.hint || '').trim().toLowerCase();
    let back = '';
    try {
      const bu = new URL(String(b.back || ''));
      // Solo verso la PWA di questo servizio: niente link verso indirizzi scelti da altri
      if (bu.origin === origin && bu.href.length <= 300) back = bu.href;
    } catch (e) { back = ''; }
    await env.DB.prepare('INSERT INTO google_flows(code, poll_hash, link_user, device, kind, exp, hint, back) VALUES(?,?,?,?,?,?,?,?)')
      .bind(code, await sha256(poll), link ? link.id : null, String(b.device || '').slice(0, 80), kind, now() + GOOGLE_TTL,
        /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(hint) && hint.length <= 120 ? hint : null, back || null).run();
    const res = json({ code, poll, url: origin + '/g/' + code, short: origin + '/g', ttl: GOOGLE_TTL });
    // Lo stesso browser che ha chiesto il codice (la PWA di questo servizio) salta la
    // conferma del codice: lo prova un cookie che nessun altro può avere.
    if (kind === 'browser') {
      const same = randomHex(16);
      await env.DB.prepare('UPDATE google_flows SET state = ? WHERE code = ?').bind('same:' + await sha256(same), code).run();
      res.headers.append('Set-Cookie', 'bpg=' + code + '.' + same + '; Path=/g; Max-Age=' + GOOGLE_TTL + '; HttpOnly; Secure; SameSite=Lax');
    }
    return res;
  }

  // Chi ha chiesto il codice: finito? Il gettone si consegna una volta sola.
  // Intanto: seen = il codice è stato aperto, note = l'ultimo tentativo non riuscito.
  if (path === '/google/poll' && method === 'POST') {
    const b = await body(request);
    const ph = await sha256(String(b.poll || ''));
    const f = await env.DB.prepare('SELECT * FROM google_flows WHERE poll_hash = ?').bind(ph).first();
    if (!f || f.exp < now()) fail(404, 'Codice scaduto: ricomincia');
    if (!f.user_id && !f.error) return json({ done: false, seen: !!f.seen, note: f.note || '' });
    await env.DB.prepare('DELETE FROM google_flows WHERE code = ?').bind(f.code).run();
    if (f.error) fail(403, f.error);
    const u = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(f.user_id).first();
    if (!u) fail(404, 'Account non trovato');
    if (f.link_user) return json({ done: true, linked: true, user: userJson(u) });
    return json({ done: true, token: await newSession(env, u, f.device, f.kind === 'phone' ? 'app' : f.kind), user: userJson(u) });
  }

  // Toglie il collegamento con Google dall'account che chiede
  if (path === '/google' && method === 'DELETE') {
    const u = await auth(request, env);
    if (u.no_password) fail(409, 'Questo account entra solo con Google: chiedi all\'amministratore una password provvisoria prima di scollegarlo');
    await env.DB.prepare('UPDATE users SET google_sub = NULL, google_email = NULL WHERE id = ?').bind(u.id).run();
    return json({ ok: true });
  }

  // La pagina da aprire: senza codice lo chiede; col codice dice per cosa e porta a Google
  if ((path === '/g' || /^\/g\/[A-Za-z0-9-]{1,12}$/.test(path)) && method === 'GET') {
    const typed = path === '/g' ? url.searchParams.get('c') : null;
    const code = cleanCode(path === '/g' ? typed : path.slice(3));
    if (!code) {
      return page('Entra con Google', '<h1>Entra con Google</h1><p>Scrivi il codice che vedi sulla TV o nell\'app.</p>' +
        '<form method="get" action="/g"><input name="c" id="c" autocomplete="off" autocapitalize="characters" spellcheck="false" ' +
        'inputmode="text" maxlength="9" placeholder="XXXX-XXXX" aria-label="Codice" required autofocus>' +
        '<button class="btn">Continua</button></form>' +
        // Il trattino si mette da solo dopo le prime quattro lettere
        '<script>var c=document.getElementById("c");c.addEventListener("input",function(){var v=c.value.toUpperCase().replace(/[^A-Z0-9]/g,"").slice(0,8);' +
        'c.value=v.length>4?v.slice(0,4)+"-"+v.slice(4):v})</script>');
    }
    const f = await flowByCode(env, code);
    if (!f || f.user_id || f.error) {
      return page('Codice scaduto', '<h1>' + (typed ? 'Codice sbagliato o scaduto' : 'Codice scaduto') + '</h1>' +
        '<p>Controlla il codice sulla TV o nell\'app: vale 10 minuti e una volta sola. Se è scaduto ricomincia da «Entra con Google».</p>' +
        '<p><a class="btn ghost" href="/g">Scrivi un altro codice</a></p>', 404);
    }
    // Lo stesso browser che l'ha chiesto: dritto a Google
    const ck = /(?:^|;\s*)bpg=([A-Z0-9]{8})\.([0-9a-f]{32})/.exec(request.headers.get('Cookie') || '');
    if (ck && ck[1] === code && f.state && f.state.startsWith('same:') &&
        sameString('same:' + await sha256(ck[2]), f.state)) {
      return toGoogle(f, code);
    }
    if (!f.seen) await env.DB.prepare('UPDATE google_flows SET seen = 1 WHERE code = ?').bind(code).run();
    let what = 'Entri in BunkerPlex';
    if (f.link_user) {
      const lu = await env.DB.prepare('SELECT username FROM users WHERE id = ?').bind(f.link_user).first();
      what = 'Colleghi Google all\'account BunkerPlex <b>' + esc(lu ? lu.username : '') + '</b>';
    }
    return page('Entra con Google', '<h1>' + (f.link_user ? 'Collega Google' : 'Entra con Google') + '</h1>' +
      '<p>' + what + ' su <b>' + esc(devWord(f)) + '</b> che mostra questo codice:</p><p class="code">' + shownCode(code) + '</p>' +
      (f.note ? '<p class="err">' + esc(f.note) + '</p>' : '') +
      '<form method="post" action="/g/' + code + '">' + gButton('Continua con Google') + '</form>' +
      '<p><small>Se non l\'hai chiesto tu, o il codice non è quello che vedi, chiudi questa pagina.</small></p>');
  }
  const gm = /^\/g\/([A-Za-z0-9-]{1,12})$/.exec(path);
  if (gm && method === 'POST') {
    const code = cleanCode(gm[1]);
    const f = await flowByCode(env, code);
    if (!f || f.user_id || f.error) return expired(404);
    return toGoogle(f, code);
  }

  // «Collega ed entra»: la conferma della proposta fatta dopo Google (vedi sotto)
  const gl = /^\/g\/([A-Za-z0-9-]{1,12})\/collega$/.exec(path);
  if (gl && method === 'POST') {
    const code = cleanCode(gl[1]);
    const f = await flowByCode(env, code);
    const form = await request.formData().catch(() => null);
    const nonce = form ? String(form.get('n') || '') : '';
    if (!f || !f.offer_user || f.user_id || f.error || !f.offer_hash || !sameString(await sha256(nonce), f.offer_hash)) {
      return expired(404);
    }
    const u = await env.DB.prepare('SELECT * FROM users WHERE id = ? AND google_sub IS NULL').bind(f.offer_user).first();
    const taken = await env.DB.prepare('SELECT id FROM users WHERE google_sub = ?').bind(f.offer_sub).first();
    if (!u || taken) {
      await env.DB.prepare('UPDATE google_flows SET offer_hash = NULL WHERE code = ?').bind(code).run();
      return retry(f, code, 'Non riesco a collegare: l\'account è cambiato nel frattempo.');
    }
    await env.DB.batch([
      env.DB.prepare('UPDATE users SET google_sub = ?, google_email = ? WHERE id = ?').bind(f.offer_sub, f.email, u.id),
      env.DB.prepare('UPDATE google_flows SET error = NULL, user_id = ?, offer_hash = NULL, note = NULL WHERE code = ?').bind(u.id, code)
    ]);
    return donePage(f, 'Google collegato', 'Stai entrando come <b>' + esc(u.username) + '</b>.');
  }

  // Google torna qui
  if (path === '/google/callback' && method === 'GET') {
    const state = String(url.searchParams.get('state') || '');
    const code = cleanCode(state.split('.')[0]);
    const f = code ? await flowByCode(env, code) : null;
    if (!f || !f.state || f.state.startsWith('same:') || !sameString(await sha256(state), f.state) || f.user_id || f.error) {
      return expired(400);
    }
    const ok = async (uid, email, head, line) => {
      await env.DB.prepare('UPDATE google_flows SET user_id = ?, email = ?, state = NULL, pkce = NULL, nonce = NULL, note = NULL WHERE code = ?')
        .bind(uid, email || null, code).run();
      return donePage(f, head, line);
    };
    if (url.searchParams.get('error')) return retry(f, code, 'Hai annullato la scelta dell\'account Google.');
    const tr = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code: String(url.searchParams.get('code') || ''), client_id: env.GOOGLE_CLIENT_ID,
        client_secret: env.GOOGLE_CLIENT_SECRET, redirect_uri: redirect, grant_type: 'authorization_code',
        code_verifier: f.pkce || ''
      })
    });
    const tok = tr.ok ? await tr.json() : null;
    let id = null;
    try { id = b64urlJson(String(tok && tok.id_token || '').split('.')[1] || ''); } catch (e) { id = null; }
    // Il gettone arriva direttamente da Google (HTTPS): basta controllarne i campi
    if (!id || id.aud !== env.GOOGLE_CLIENT_ID || !['accounts.google.com', 'https://accounts.google.com'].includes(id.iss) ||
        !(id.exp > now()) || !id.sub || !f.nonce || !sameString(String(id.nonce || ''), f.nonce)) {
      return retry(f, code, 'Google non ha confermato l\'accesso: riprova.');
    }
    const sub = String(id.sub);
    const email = id.email_verified ? String(id.email || '').toLowerCase() : '';
    const owner = await env.DB.prepare('SELECT * FROM users WHERE google_sub = ?').bind(sub).first();

    if (f.link_user) {
      if (owner && owner.id !== f.link_user) {
        return retry(f, code, 'L\'account Google ' + (email || '') + ' è già collegato all\'account BunkerPlex ' + owner.username + '.');
      }
      await env.DB.prepare('UPDATE users SET google_sub = ?, google_email = ? WHERE id = ?').bind(sub, email || null, f.link_user).run();
      return ok(f.link_user, email, 'Google collegato', 'D\'ora in poi entri con <b>' + esc(email || 'Google') + '</b>, senza password.');
    }
    let u = owner;
    if (!u && email) {
      // Indicato dall'amministratore: si lega adesso
      u = await env.DB.prepare('SELECT * FROM users WHERE google_email = ? AND google_sub IS NULL').bind(email).first();
      if (u) {
        if (u.must_change && pendingName(u.username)) {
          // Invitato: al primo accesso sceglie comunque nome e password (quella provvisoria e' nell'email)
          await env.DB.prepare('UPDATE users SET google_sub = ? WHERE id = ?').bind(sub, u.id).run();
        } else if (u.must_change) {
          // La password provvisoria non serve più (e non deve restare valida): entra con Google
          const pw = await passwordFields(randomHex(32));
          await env.DB.prepare('UPDATE users SET google_sub = ?, salt = ?, hash = ?, must_change = 0, no_password = 1 WHERE id = ?')
            .bind(sub, pw.salt, pw.hash, u.id).run();
        } else {
          await env.DB.prepare('UPDATE users SET google_sub = ? WHERE id = ?').bind(sub, u.id).run();
        }
      }
    }
    if (!u && email) {
      // Un account con la stessa email (confermata da Google) ma senza Google: lo propone
      const same = await env.DB.prepare('SELECT * FROM users WHERE email = ? AND google_sub IS NULL AND disabled = 0').bind(email).first();
      if (same) {
        const nonce = randomHex(16);
        await env.DB.prepare('UPDATE google_flows SET offer_user = ?, offer_sub = ?, offer_hash = ?, email = ?, state = NULL, pkce = NULL, nonce = NULL WHERE code = ?')
          .bind(same.id, sub, await sha256(nonce), email, code).run();
        return page('Collega Google', '<h1>Collega Google</h1>' +
          '<p>C\'è già l\'account BunkerPlex <b>' + esc(same.username) + '</b> con l\'email <b>' + esc(email) + '</b>.</p>' +
          '<p>Lo colleghi a Google? Da ora entri con «Continua con Google», senza scrivere la password.</p>' +
          '<form method="post" action="/g/' + code + '/collega"><input type="hidden" name="n" value="' + nonce + '">' +
          '<button class="btn">Collega ed entra</button></form>' +
          '<p><small>Non sei tu? Chiudi questa pagina: non cambia niente.</small></p>');
      }
    }
    if (!u) {
      return retry(f, code, 'L\'account Google ' + (email || '') + ' non è collegato a nessun account BunkerPlex. ' +
        'Entra una volta con la password e collegalo da Impostazioni → Account, oppure chiedi all\'amministratore di aggiungere questa email.');
    }
    if (u.disabled) return retry(f, code, 'L\'account BunkerPlex ' + u.username + ' è disattivato: chiedi all\'amministratore.');
    if (email && email !== u.google_email) {
      await env.DB.prepare('UPDATE users SET google_email = ? WHERE id = ?').bind(email, u.id).run();
    }
    return ok(u.id, email, 'Fatto', 'Stai entrando come <b>' + esc(u.username) + '</b>.');
  }
  return null;
}

// ---- Notifiche sui telefoni e tablet
//
// Gli avvisi di un account (nuovi film ed episodi, aggiornamenti, amicizie) stanno
// qui, perche' questo servizio si raggiunge da ovunque, anche fuori casa.
// I server di casa li mandano con POST /notices; le richieste di amicizia nascono
// gia' qui. Ogni telefono o tablet ha un suo gettone (notice_devices), creato dal
// server di casa (o dalla PWA) con POST /notices/devices quando si tocca «Attiva le notifiche»:
//   - la PWA di BunkerPlex (iPhone e iPad dalla schermata Home, browser dei PC):
//     il suo service worker (server/static/sw.js) si iscrive alle notifiche push del
//     browser (Web Push con chiavi VAPID, create qui la prima volta e salvate nel
//     database) e manda l'iscrizione a /avvisi/<gettone>/push;
//   - app Android: Firebase Cloud Messaging. L'app manda il suo gettone FCM a
//     /avvisi/<gettone>/fcm e qui si spedisce con l'API HTTP v1 di FCM (segreto
//     FCM_SERVICE_ACCOUNT, la chiave JSON di un account di servizio Firebase).
//     Senza segreto (o con un APK compilato senza Firebase) l'app chiede
//     /avvisi/<gettone>/list ogni 15 minuti circa, come prima;
//   - la vecchia pagina «BP Avvisi» (/avvisi/<gettone>) resta per chi l'aveva gia'.
// Le chiavi VAPID e i gettoni restano nel database D1: per il Web Push non serve
// configurare nulla.

const NOTICE_KEEP = 100;        // avvisi tenuti per account
const NOTICE_DAYS = 30;         // e per quanti giorni al massimo
const NOTICE_RATE = 40;         // avvisi all'ora che un account puo' mandare
const NOTICE_DEVICES = 10;      // telefoni e tablet per account
const NOTICE_KINDS = ['titles', 'friends_titles', 'watchlist', 'releases', 'friends', 'update', 'samsung', 'health'];
const ICON_PNG = 'iVBORw0KGgoAAAANSUhEUgAAALQAAAC0CAIAAACyr5FlAAADm0lEQVR42u3czYtVZQDH8fOcc+/cGbkOOeMomArZC7ZoY5ugNi2EpI2zKUHBhQsj99KmRIgW7QoqRi2oZUWrIKQX2qgbN7Y2WrgIxMbxpav33vM8T5s0Ria4KDN453y+f8F5zvPhx11cTth2Ym8hrVTpFQgOwSE4BIfgEByCQ3AIDsEhwSE4BIfgEByCQ3AIDsEhOCQ4BIfgEByCQ3AIDsEhOASHBIfgEByCQ3AIDsEhOASH4BAcEhyCQ3AIDsEhOASH4BAcgkOCQ3AIjhULIYQQ3DEcK8gY1MN+PWiVlWuGY5mMfj3YtXn707Pbr95erMqyNCFw/HuqEO4O+89u3vHD0U8Ovfj6Uu9Wvx6aEDju+yjvDPubpqZPv/nelwff39Kd+at3w4TA8Z+PnPMw1vMvvPrLsVMH9+wzIXAs+/FRlWVMcUt3ZuGNd78yIXA8UFVWOeeY0n4TAocJgcOEwGFC4DAhcJgQOEwIHCYEDhMChwn5nwlp5v9C4BhpQupYN3BC4BhpQqYnu4u9G62yatSEwDHShJx969N9z79y7e+lmGJzJgSOkSbkqZknvz784cfzxydbnet3bjZkQuAYaUJSzimnIy/N//z2qdd2v9yQCYFjtNcUQhnKmOKu2QZNCBwmBA4TAocJgcOEwGFC4DAhcJgQOEzIepkQOEwIHCYEjsd5Qq7eXhzUwzHyAcfaTcgXB05u3ThbxzguPuBY/e5ReG5u51S7k4s0Lg/ecnerV8455tQqq1v93gc/nvns3Detqppqd1LOcDS6mFJVlq1Q/Xr54jvff/Tbn5dnN0wXRTEuMuBY/cH46fOF89+GEOa6m+pYj9dB4FibwQhjJwOONRuMPI4ngsNgwGEw4DAYcBgMOAwGHAYDDoMBh8GAw2Cs18GAw2DAYTDgMBhwGAw4DAYcBgMOgwGHwYDDYMBhMNQ8HAYDDoMBh8GAw2DAsQqDUeQ6xYmqbTDgWFbKKRRhomobDDgekJEn253e8O7JswunL3xnMB6isO3E3nV4qhD6w8Ezczs3tDvn/rg0132iKELKyX1bjiLn3GlP/H7tSsxp68aZOkWDAccyHxOtdihCnaJrhmMFH9lgPEK+CSY4BIfgEByCQ3AIDsEhOASHBIfgEByCQ3AIDsEhOASH4JDgEByCQ3AIDsEhOASH4BAcEhyCQ3AIDsEhOASH4BAcgkNwSHAIDsEhOASH4BAcgkNwCA4JDsGhR+kfx6aAFawJ73gAAAAASUVORK5CYII=';

let noticeTables = false;
async function ensureNotices(env) {
  if (noticeTables) return;
  await env.DB.batch([
    env.DB.prepare('CREATE TABLE IF NOT EXISTS notices(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, kind TEXT, ' +
      'title TEXT, body TEXT, t REAL NOT NULL, from_user INTEGER)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS notices_user ON notices(user_id, id)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS notice_devices(token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, ' +
      'label TEXT, kind TEXT, open_url TEXT, endpoint TEXT, p256dh TEXT, auth TEXT, created REAL NOT NULL, last_seen REAL)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS notice_devices_user ON notice_devices(user_id)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS notice_prefs(user_id INTEGER PRIMARY KEY, v TEXT)'),
    // Le segnalazioni della campanella gia' aperte (aggiornamenti, doppioni...): uguali su ogni dispositivo
    env.DB.prepare('CREATE TABLE IF NOT EXISTS notice_seen(user_id INTEGER PRIMARY KEY, v TEXT)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT)')
  ]);
  // read: 1 = letto (dalla campanella, da Impostazioni → Notifiche o da BP Avvisi)
  const cols = (await env.DB.prepare('PRAGMA table_info(notices)').all()).results.map((c) => c.name);
  if (!cols.includes('read')) await env.DB.prepare('ALTER TABLE notices ADD COLUMN read INTEGER NOT NULL DEFAULT 0').run();
  // fcm: il gettone di Firebase Cloud Messaging dell'app Android
  const dcols = (await env.DB.prepare('PRAGMA table_info(notice_devices)').all()).results.map((c) => c.name);
  if (!dcols.includes('fcm')) await env.DB.prepare('ALTER TABLE notice_devices ADD COLUMN fcm TEXT').run();
  // link: dove porta l'avviso quando lo si tocca (vedi noticeLink)
  if (!cols.includes('link')) await env.DB.prepare('ALTER TABLE notices ADD COLUMN link TEXT').run();
  noticeTables = true;
}

// Le chiavi delle segnalazioni gia' viste (le ultime 300), per l'account
async function noticeSeen(env, uid) {
  const v = await env.DB.prepare('SELECT v FROM notice_seen WHERE user_id = ?').bind(uid).first('v');
  try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a.filter((k) => typeof k === 'string') : []; } catch (e) { return []; }
}

async function addSeen(env, uid, keys) {
  const add = (Array.isArray(keys) ? keys : []).filter((k) => typeof k === 'string' && k && k.length <= 200).slice(0, 100);
  const old = await noticeSeen(env, uid);
  if (!add.length) return old;
  const all = old.filter((k) => add.indexOf(k) < 0).concat(add).slice(-300);
  await env.DB.prepare('INSERT OR REPLACE INTO notice_seen(user_id, v) VALUES(?, ?)').bind(uid, JSON.stringify(all)).run();
  return all;
}

// Segna letti alcuni avvisi (ids) o tutti quelli dell'account
async function markRead(env, uid, b) {
  const ids = Array.isArray(b.ids) ? b.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 100) : [];
  if (b.all) {
    await env.DB.prepare('UPDATE notices SET read = 1 WHERE user_id = ? AND read = 0').bind(uid).run();
  } else if (ids.length) {
    await env.DB.prepare('UPDATE notices SET read = 1 WHERE user_id = ? AND id IN (' + ids.map(() => '?').join(',') + ')')
      .bind(uid, ...ids).run();
  }
  return env.DB.prepare('SELECT COUNT(*) n FROM notices WHERE user_id = ? AND read = 0').bind(uid).first('n');
}

const te = new TextEncoder();
function b64u(buf) {
  let s = '';
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64u(s) {
  s = String(s || '');
  return Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
}
function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) { out.set(p, i); i += p.length; }
  return out;
}
async function hkdf(salt, ikm, info, len) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, len * 8));
}

// Le chiavi VAPID di questo servizio: create alla prima notifica, poi sempre le stesse
async function vapidKeys(env) {
  const saved = await env.DB.prepare("SELECT v FROM kv WHERE k = 'vapid'").first('v');
  if (saved) return JSON.parse(saved);
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const keys = { priv: await crypto.subtle.exportKey('jwk', kp.privateKey), pub: b64u(await crypto.subtle.exportKey('raw', kp.publicKey)) };
  await env.DB.prepare("INSERT OR IGNORE INTO kv(k, v) VALUES('vapid', ?)").bind(JSON.stringify(keys)).run();
  return JSON.parse(await env.DB.prepare("SELECT v FROM kv WHERE k = 'vapid'").first('v'));
}

async function vapidHeader(keys, endpoint, contact) {
  const head = b64u(te.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u(te.encode(JSON.stringify({
    aud: new URL(endpoint).origin, exp: Math.floor(now()) + 12 * 3600, sub: 'mailto:' + contact
  })));
  const key = await crypto.subtle.importKey('jwk', keys.priv, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, te.encode(head + '.' + claims));
  return 'vapid t=' + head + '.' + claims + '.' + b64u(sig) + ', k=' + keys.pub;
}

// Cifratura del messaggio per il browser (RFC 8291, aes128gcm)
async function encryptPush(p256dh, authSecret, text) {
  const uaPub = unb64u(p256dh);
  const mine = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const myPub = new Uint8Array(await crypto.subtle.exportKey('raw', mine.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, mine.privateKey, 256));
  const ikm = await hkdf(unb64u(authSecret), shared, concat(te.encode('WebPush: info\0'), uaPub, myPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, te.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, te.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const data = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, concat(te.encode(text), new Uint8Array([2]))));
  return concat(salt, new Uint8Array([0, 0, 16, 0]), new Uint8Array([myPub.length]), myPub, data);
}

async function sendPush(env, dev, payload) {
  const keys = await vapidKeys(env);
  const res = await fetch(dev.endpoint, {
    method: 'POST',
    headers: {
      Authorization: await vapidHeader(keys, dev.endpoint, env.MAIL_FROM || 'bunkerplex@outlook.it'),
      // high: Android in risparmio energetico (Doze) e iOS consegnano subito invece
      // di aspettare il prossimo risveglio del telefono
      TTL: '86400', Urgency: 'high', 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream'
    },
    body: await encryptPush(dev.p256dh, dev.auth, JSON.stringify(payload))
  });
  // Iscrizione scaduta o tolta dal telefono: non si riprova piu'
  if (res.status === 404 || res.status === 410) {
    await env.DB.prepare('UPDATE notice_devices SET endpoint = NULL, p256dh = NULL, auth = NULL WHERE token_hash = ?')
      .bind(dev.token_hash).run();
  }
  return res.status;
}

// ---- Firebase Cloud Messaging (app Android)
//
// Segreto FCM_SERVICE_ACCOUNT: il file JSON della chiave di un account di servizio
// del progetto Firebase (Impostazioni progetto → Account di servizio → Genera nuova
// chiave privata). Da li' si firma un JWT (RS256) e Google da' un gettone d'accesso
// valido un'ora, tenuto in memoria finche' non sta per scadere.

let fcmAuth = null;   // { key: segreto da cui viene, token, exp }

function fcmAccount(env) {
  const raw = env.FCM_SERVICE_ACCOUNT;
  if (!raw) return null;
  try {
    const sa = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return sa && sa.project_id && sa.client_email && sa.private_key ? sa : null;
  } catch (e) {
    return null;
  }
}

function pemDer(pem) {
  return unb64u(String(pem).replace(/-----[^-]+-----/g, '').replace(/\s+/g, '').replace(/\+/g, '-').replace(/\//g, '_'));
}

async function fcmAccessToken(env, sa) {
  if (fcmAuth && fcmAuth.key === sa.private_key && fcmAuth.exp > now() + 120) return fcmAuth.token;
  const iat = Math.floor(now());
  const head = b64u(te.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const claims = b64u(te.encode(JSON.stringify({
    iss: sa.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: sa.token_uri || 'https://oauth2.googleapis.com/token', iat, exp: iat + 3600
  })));
  const key = await crypto.subtle.importKey('pkcs8', pemDer(sa.private_key), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, te.encode(head + '.' + claims));
  const res = await fetch(sa.token_uri || 'https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=' + encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer') +
      '&assertion=' + head + '.' + claims + '.' + b64u(sig)
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.access_token) throw new Error('Google non da\' il gettone per FCM (' + res.status + ')');
  fcmAuth = { key: sa.private_key, token: j.access_token, exp: iat + Math.min(Number(j.expires_in) || 3600, 3600) };
  return fcmAuth.token;
}

// Un messaggio "data" ad alta priorita': Android sveglia l'app anche in risparmio
// energetico e la notifica la costruisce l'app (canale «avvisi», icona di BunkerPlex).
// Restituisce lo stato HTTP di FCM (0 = FCM non configurato qui).
async function sendFcm(env, dev, payload) {
  const sa = fcmAccount(env);
  if (!sa || !dev.fcm) return 0;
  const data = {};
  for (const [k, v] of Object.entries(payload)) if (v != null) data[k] = String(v);
  const send = async () => fetch('https://fcm.googleapis.com/v1/projects/' + encodeURIComponent(sa.project_id) + '/messages:send', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + await fcmAccessToken(env, sa), 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: { token: dev.fcm, data, android: { priority: 'high', ttl: '86400s' } } })
  });
  let res = await send();
  if (res.status === 401) {          // gettone d'accesso revocato o scaduto prima del tempo: uno nuovo
    fcmAuth = null;
    res = await send();
  }
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    const codes = ((j.error && j.error.details) || []).map((d) => d && d.errorCode);
    // App disinstallata, gettone scaduto o di un altro progetto Firebase: non si riprova piu'
    if (res.status === 404 || codes.includes('UNREGISTERED') || codes.includes('SENDER_ID_MISMATCH')) {
      await env.DB.prepare('UPDATE notice_devices SET fcm = NULL WHERE token_hash = ? AND fcm = ?')
        .bind(dev.token_hash, dev.fcm).run();
    }
  }
  return res.status;
}

// Manda un avviso a un dispositivo per tutte le strade che ha (Web Push e/o FCM).
// Restituisce il miglior stato HTTP ottenuto (0 = nessuna strada).
async function pushDevice(env, dev, payload) {
  let best = 0;
  if (dev.fcm) {
    try { const c = await sendFcm(env, dev, payload); if (c && (!best || c < best)) best = c; } catch (e) { best = best || 502; }
  }
  if (dev.endpoint) {
    try { const c = await sendPush(env, dev, payload); if (!best || c < best) best = c; } catch (e) { best = best || 502; }
  }
  return best;
}

async function noticePrefs(env, uid) {
  const v = await env.DB.prepare('SELECT v FROM notice_prefs WHERE user_id = ?').bind(uid).first('v');
  let p = {};
  try { p = JSON.parse(v || '{}') || {}; } catch (e) { p = {}; }
  const out = {};
  for (const k of NOTICE_KINDS) out[k] = p[k] !== false;
  return out;
}

// ---- Certificato Samsung per le TV che rifiutano quello generico
//
// Le Samsung piu' nuove installano BunkerPlex solo firmata da Samsung, con un
// certificato che elenca le TV (DUID). Il giro e' automatico:
//  - chi installa dal telefono (o dal server di casa) manda il DUID della TV
//    (POST /samsung/tv); la TV aspetta nell'elenco;
//  - serve un accesso all'account Samsung di chi amministra: lo fa il suo telefono
//    (BunkerPlex → Impostazioni → Collegamento e visione → Certificato Samsung) e il
//    gettone arriva qui (POST /samsung/login: dalla PWA centrale o dal server di casa).
//  - la richiesta della TV non chiede l'account (dal server di casa il telefono non
//    ha il gettone del servizio): poche TV nuove al giorno per indirizzo. Dura un po': finche' vale, le TV nuove passano
//    da sole. Quando serve di nuovo, chi amministra riceve un avviso;
//  - GitHub (.github/workflows/app-samsung.yml, avviato dal servizio o a mano) chiede qui cosa fare
//    (GET /samsung/job, con RELEASE_KEY), chiede il certificato a Samsung con tutte le
//    TV, firma BunkerPlex-samsung-cert.wgt e dice com'e' andata (POST /samsung/job).
//    I .p12 restano qui, cifrati con una password che sta solo su GitHub;
//  - il telefono chiede se la sua TV c'e' (GET /samsung/tv/<duid>) e installa l'app giusta.

const SAMSUNG_MAX_TVS = 50;
const SAMSUNG_DUID = /^[A-Za-z0-9]{10,64}$/;
const SAMSUNG_WORKFLOW = 'app-samsung.yml';
const SAMSUNG_IP_DAY = 5;          // TV nuove al giorno per indirizzo, senza account

let samsungTable = false;
async function ensureSamsung(env) {
  if (samsungTable) return;
  await env.DB.batch([
    env.DB.prepare('CREATE TABLE IF NOT EXISTS samsung_tvs(duid TEXT PRIMARY KEY, user_id INTEGER, model TEXT, ' +
      'name TEXT, t REAL NOT NULL)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT)')
  ]);
  samsungTable = true;
}

async function samsungKv(env, k) {
  await ensureSamsung(env);
  try { return JSON.parse((await kvGet(env, k)) || 'null'); } catch (e) { return null; }
}

// Il gettone Samsung, se vale ancora per qualche minuto
async function samsungToken(env) {
  const t = await samsungKv(env, 'samsung_token');
  return t && t.access_token && t.exp > now() + 120 ? t : null;
}

async function samsungTvs(env) {
  await ensureSamsung(env);
  return (await env.DB.prepare('SELECT s.*, u.username FROM samsung_tvs s LEFT JOIN users u ON u.id = s.user_id ORDER BY s.t')
    .all()).results;
}

// GitHub fa il giro subito, se il gettone GitHub del servizio puo' anche avviare i
// giri (Actions: Read and write); se no va avviato a mano
async function samsungKick(env) {
  if (!env.GITHUB_TOKEN) return;
  const last = Number(await kvGet(env, 'samsung_kick')) || 0;
  if (now() - last < 60) return;
  await kvSet(env, 'samsung_kick', now());
  const repo = env.GITHUB_REPO || 'xFra96/bunkerplex';
  await fetch('https://api.github.com/repos/' + repo + '/actions/workflows/' + SAMSUNG_WORKFLOW + '/dispatches', {
    method: 'POST', body: JSON.stringify({ ref: 'main' }),
    headers: { Authorization: 'Bearer ' + env.GITHUB_TOKEN, Accept: 'application/vnd.github+json',
      'User-Agent': 'bunkerplex-account', 'Content-Type': 'application/json' }
  }).catch(() => null);
}

async function samsungTellAdmins(env, title, text) {
  const ids = (await env.DB.prepare('SELECT id FROM users WHERE admin = 1').all()).results.map((r) => r.id);
  for (const id of ids) await notifySafe(env, id, 'samsung', title, text, null, '#/settings/device');
}

// Com'e' messa una TV: nel certificato (app pronta), in attesa, o sconosciuta
async function samsungTvState(env, duid) {
  const cert = (await samsungKv(env, 'samsung_cert')) || {};
  if ((cert.listed || []).includes(duid)) return { state: 'ready', version: cert.version || '' };
  const r = await env.DB.prepare('SELECT duid FROM samsung_tvs WHERE duid = ?').bind(duid).first();
  if (!r) return { state: 'unknown' };
  return { state: 'waiting', login: !(await samsungToken(env)), error: cert.error && cert.error !== 'token' ? cert.error : '' };
}

function samsungJobKey(request, env) {
  const m = /^Bearer (.{16,200})$/.exec(request.headers.get('Authorization') || '');
  if (!env.RELEASE_KEY || !m || !sameString(m[1], env.RELEASE_KEY)) fail(401, 'Chiave non valida');
}

// Una TV vuole il certificato Samsung. Dal telefono senza il gettone dell'account
// (entrato dal server di casa) si accetta lo stesso: poche TV nuove al giorno per
// indirizzo, al massimo SAMSUNG_MAX_TVS in tutto, e chi amministra viene avvisato.
async function samsungAddTv(request, env, user) {
  const b = await body(request);
  const duid = String(b.duid || '').trim();
  if (!SAMSUNG_DUID.test(duid)) fail(400, 'Codice della TV (DUID) non valido');
  await ensureSamsung(env);
  const known = await env.DB.prepare('SELECT duid FROM samsung_tvs WHERE duid = ?').bind(duid).first();
  if (!known) {
    const n = await env.DB.prepare('SELECT COUNT(*) n FROM samsung_tvs').first('n');
    if (n >= SAMSUNG_MAX_TVS) fail(409, 'Il certificato Samsung ha già ' + SAMSUNG_MAX_TVS + ' TV: chiedi a chi amministra di toglierne una');
    if (!user) {
      const ip = request.headers.get('CF-Connecting-IP') || 'x';
      const day = Math.floor(now() / 86400);
      const k = 'samsung_ip:' + ip;
      let c = await samsungKv(env, k);
      if (!c || c.d !== day) c = { d: day, n: 0 };
      if (c.n >= SAMSUNG_IP_DAY) fail(429, 'Troppe TV nuove da questa rete oggi: riprova domani');
      c.n++;
      await kvSet(env, k, JSON.stringify(c));
    }
    await env.DB.prepare('INSERT INTO samsung_tvs(duid, user_id, model, name, t) VALUES(?,?,?,?,?)')
      .bind(duid, user ? user.id : null, cleanText(b.model, 40), cleanText(b.name, 60), now()).run();
    const who = user ? user.username : 'Qualcuno';
    const tv = cleanText(b.name, 60) || cleanText(b.model, 40) || 'una TV Samsung';
    if (!(await samsungToken(env))) await samsungTellAdmins(env, 'TV Samsung in attesa',
      who + ' vuole BunkerPlex su ' + tv + ': apri BunkerPlex → Impostazioni → Collegamento e visione → ' +
      'Certificato Samsung → Accedi a Samsung.');
    await samsungKick(env);
  }
  return json(await samsungTvState(env, duid));
}

async function samsungPublicRoutes(request, env, path, method) {
  const tm = /^\/samsung\/tv\/([A-Za-z0-9]{10,64})$/.exec(path);
  if (tm && method === 'GET') return json(await samsungTvState(env, tm[1]));
  if (path === '/samsung/tv' && method === 'POST' && !request.headers.get('Authorization')) return samsungAddTv(request, env, null);

  // GitHub: cosa c'e' da fare
  if (path === '/samsung/job' && method === 'GET') {
    samsungJobKey(request, env);
    const duids = (await samsungTvs(env)).map((t) => t.duid).slice(0, SAMSUNG_MAX_TVS);
    const cert = (await samsungKv(env, 'samsung_cert')) || {};
    const listed = cert.listed || [];
    const need = duids.some((d) => !listed.includes(d));
    const tok = need ? await samsungToken(env) : null;
    return json({ need, duids, listed, keys: cert.keys || null,
      token: tok ? { access_token: tok.access_token, user_id: tok.user_id, email: tok.email || '' } : null });
  }
  // GitHub: com'e' andata
  if (path === '/samsung/job' && method === 'POST') {
    samsungJobKey(request, env);
    const b = await body(request);
    const cert = (await samsungKv(env, 'samsung_cert')) || {};
    if (b.error) {
      const first = cert.error !== b.error;
      cert.error = String(b.error).slice(0, 40);
      cert.detail = String(b.detail || '').slice(0, 300);
      cert.error_t = now();
      if (b.error === 'token') {
        await env.DB.prepare("DELETE FROM kv WHERE k = 'samsung_token'").run();
        if (first) await samsungTellAdmins(env, 'Serve un accesso a Samsung',
          'Una TV Samsung aspetta il certificato: apri BunkerPlex sul telefono → Impostazioni → Collegamento e visione → Certificato Samsung → Accedi a Samsung.');
      }
      await kvSet(env, 'samsung_cert', JSON.stringify(cert));
      return json({ ok: true });
    }
    const listed = (Array.isArray(b.listed) ? b.listed : []).map(String).filter((d) => SAMSUNG_DUID.test(d));
    const keys = b.keys && typeof b.keys.author === 'string' && typeof b.keys.distributor === 'string' &&
      b.keys.author.length < 20000 && b.keys.distributor.length < 20000 ? { author: b.keys.author, distributor: b.keys.distributor } : cert.keys;
    await kvSet(env, 'samsung_cert', JSON.stringify({ listed, keys, version: String(b.version || '').slice(0, 20),
      author_until: Number(b.author_until) || 0, distributor_until: Number(b.distributor_until) || 0, t: now() }));
    return json({ ok: true });
  }
  return null;
}

async function samsungUserRoutes(request, env, path, method, user) {
  if (!/^\/samsung\//.test(path)) return null;
  // Dal telefono o dal server di casa: questa TV vuole il certificato Samsung
  if (path === '/samsung/tv' && method === 'POST') return samsungAddTv(request, env, user);
  // Chi amministra: dal suo gettone o dal server di casa di cui e' proprietario
  if (!user.admin) fail(403, 'Solo chi amministra BunkerPlex');

  // Chi amministra: com'e' messo il certificato
  if (path === '/samsung/admin' && method === 'GET') {
    const tok = await samsungToken(env);
    const cert = (await samsungKv(env, 'samsung_cert')) || {};
    const listed = cert.listed || [];
    return json({
      login: tok ? { email: tok.email || '', exp: Math.floor(tok.exp) } : null,
      cert: { tvs: listed.length, version: cert.version || '',
        until: Math.floor(Math.min(cert.author_until || 0, cert.distributor_until || 0)),
        error: cert.error || '', detail: cert.detail || '', t: Math.floor(cert.t || cert.error_t || 0) },
      tvs: (await samsungTvs(env)).map((t) => ({ duid: t.duid, model: t.model || '', name: t.name || '', who: t.username || '',
        t: Math.floor(t.t), ready: listed.includes(t.duid) }))
    });
  }
  // L'accesso a Samsung fatto dal telefono: il gettone resta qui finche' vale
  if (path === '/samsung/login' && method === 'POST') {
    const b = await body(request);
    let a = b.code;
    if (typeof a === 'string') { try { a = JSON.parse(a); } catch (e) { a = null; } }
    if (!a || typeof a.access_token !== 'string' || !a.access_token || a.access_token.length > 4096 || !a.userId)
      fail(400, 'Samsung non ha dato un accesso valido: riprova');
    const life = Math.min(Math.max(Number(a.access_token_expires_in) || 3600, 300), 90 * 86400);
    await kvSet(env, 'samsung_token', JSON.stringify({ access_token: a.access_token, user_id: String(a.userId).slice(0, 256),
      email: String(a.inputEmailID || '').replace(/%40/g, '@').slice(0, 254), exp: now() + life, by: user.id }));
    const cert = (await samsungKv(env, 'samsung_cert')) || {};
    if (cert.error) { delete cert.error; delete cert.detail; await kvSet(env, 'samsung_cert', JSON.stringify(cert)); }
    await samsungKick(env);
    return json({ ok: true, exp: Math.floor(now() + life) });
  }
  // Toglie una TV dal certificato (al prossimo giro con TV nuove)
  const dm = /^\/samsung\/tv\/([A-Za-z0-9]{10,64})$/.exec(path);
  if (dm && method === 'DELETE') {
    await ensureSamsung(env);
    await env.DB.prepare('DELETE FROM samsung_tvs WHERE duid = ?').bind(dm[1]).run();
    return json({ ok: true });
  }
  return null;
}

// Dove porta un avviso toccato (campanella, notifica del telefono, BP Avvisi):
//  '#/...'            una pagina (Richieste, Utenti, Impostazioni...)
//  '@<sid>/#/...'     una pagina di quel server (scheda di un titolo, saga, Novita')
//  '@<sid>/k/<k>'     un titolo (m<tmdb> film, s<tmdb> serie) su quel server
//  'k/<k>'            un titolo, su qualunque server lo abbia
//  'party/<code>'     l'invito a guardare insieme
const NOTICE_LINK = /^(#\/[A-Za-z0-9\/?=&%._:~-]{0,160}|@[A-Za-z0-9_-]{4,64}\/(#\/[A-Za-z0-9\/?=&%._:~-]{0,160}|k\/[ms]\d{1,10})|k\/[ms]\d{1,10}|party\/[A-Za-z0-9]{3,20})$/;
const noticeLink = (raw) => (typeof raw === 'string' && NOTICE_LINK.test(raw) ? raw : null);
// La visione commentata o con un mi piace: nel profilo di chi l'ha vista, aperta sui commenti
const socialLink = (ev) => {
  const m = /^(\d+):/.exec(String(ev || ''));
  return !m ? '#/utenti' : noticeLink('#/utente/' + m[1] + '?ev=' + encodeURIComponent(ev)) || '#/utente/' + m[1];
};
const titleLink = (sid, k) => (/^[ms]\d{1,10}$/.test(k || '') ? (sid ? '@' + sid + '/' : '') + 'k/' + k : null);

const cleanText = (raw, max) => String(raw || '').replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, max);

// Un avviso a un account: si salva e parte subito verso i suoi dispositivi iscritti
// (Web Push per la PWA e BP Avvisi, FCM per l'app Android)
async function notify(env, uid, kind, title, text, from, link) {
  await ensureNotices(env);
  if (!(await noticePrefs(env, uid))[kind]) return 0;
  const t = now();
  link = noticeLink(link);
  const id = (await env.DB.prepare('INSERT INTO notices(user_id, kind, title, body, t, from_user, link) VALUES(?,?,?,?,?,?,?)')
    .bind(uid, kind, title, text, t, from || null, link).run()).meta.last_row_id;
  await env.DB.prepare('DELETE FROM notices WHERE user_id = ? AND (t < ? OR id <= (SELECT id FROM notices WHERE user_id = ? ' +
    'ORDER BY id DESC LIMIT 1 OFFSET ?))').bind(uid, t - NOTICE_DAYS * 86400, uid, NOTICE_KEEP).run();
  // Gli aggiornamenti del server restano nella campanella: niente notifica sui telefoni
  if (kind === 'update') return id;
  const fcm = !!fcmAccount(env);
  const devs = (await env.DB.prepare('SELECT token_hash, endpoint, p256dh, auth, fcm FROM notice_devices ' +
    'WHERE user_id = ? AND (endpoint IS NOT NULL OR fcm IS NOT NULL)').bind(uid).all()).results;
  const payload = { id, title, body: text, kind, tag: 'bp-' + kind + '-' + id, t, link };
  // In parallelo: un telefono lento non fa aspettare gli altri. Gli errori non contano:
  // il telefono vedra' comunque l'avviso nella lista (campanella, controllo dell'app).
  await Promise.all(devs.filter((d) => d.endpoint || fcm).map((d) => pushDevice(env, d, payload).catch(() => 0)));
  return id;
}

// Un avviso che non deve far fallire la richiesta che lo genera (es. l'amicizia)
async function notifySafe(env, uid, kind, title, text, from, link) {
  try { await notify(env, uid, kind, title, text, from, link); } catch (e) { /* niente */ }
}

// Gli altri account attivi: dal 15/12/2026 tutti sono amici di tutti
async function friendIds(env, uid) {
  return (await env.DB.prepare('SELECT id FROM users WHERE id <> ? AND disabled = 0 LIMIT 500')
    .bind(uid).all()).results.map((r) => r.id);
}

function noticeJson(r) {
  return { id: r.id, kind: r.kind, title: r.title, body: r.body, t: r.t, read: !!r.read, link: r.link || null };
}

async function noticeDevice(env, token) {
  if (!/^[0-9a-f]{64}$/.test(token)) return null;
  await ensureNotices(env);
  const d = await env.DB.prepare('SELECT d.*, u.disabled FROM notice_devices d JOIN users u ON u.id = d.user_id WHERE d.token_hash = ?')
    .bind(await sha256(token)).first();
  return d && !d.disabled ? d : null;
}

function avvisiPage(token, dev, keys) {
  const base = '/avvisi/' + token;
  const cfg = JSON.stringify({ base, key: keys.pub, open: dev.open_url || '' }).replace(/</g, '\\u003c');
  const html = '<!doctype html><html lang="it"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">' +
    '<meta name="theme-color" content="#06100b"><title>BunkerPlex Avvisi</title>' +
    '<link rel="manifest" href="' + base + '/manifest.json"><link rel="apple-touch-icon" href="/avvisi/icon.png">' +
    '<meta name="apple-mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="BP Avvisi">' +
    '<meta name="apple-mobile-web-app-status-bar-style" content="black">' +
    '<style>body{margin:0;background:#06100b;color:#effaf4;font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}' +
    'main{max-width:34rem;margin:0 auto;padding:calc(env(safe-area-inset-top) + 1.2rem) 1rem 2rem}h1{font-size:1.4rem;margin:0 0 .3rem}' +
    'h1 b{color:#38c172}p{color:#c9d3cc;margin:.4rem 0}.box{background:#0e1510;border:1px solid #1f2b23;border-radius:.8rem;padding:1rem;margin:1rem 0}' +
    '.btn{display:inline-block;border:0;border-radius:.6rem;padding:.75rem 1.2rem;font:600 1rem system-ui,sans-serif;background:#2fe39a;' +
    'color:#06100b;text-decoration:none;cursor:pointer;margin:.3rem .4rem .3rem 0}.btn.alt{background:#19271f}' +
    'ol{padding-left:1.2rem;color:#c9d3cc}.n{display:block;color:inherit;text-decoration:none;padding:.7rem 0;border-top:1px solid #1f2b23}.n:first-child{border:0}' +
    '.n b{display:block}.n.new b:before{content:"● ";color:#38c172}.n small{color:#8b9a90}.err{color:#ff8f80}.ok{color:#38c172}</style></head><body><main>' +
    '<h1><b>BunkerPlex</b> Avvisi</h1><p>Le notifiche di BunkerPlex su questo dispositivo.</p>' +
    '<div class="box" id="state"></div><div class="box"><b>Ultimi avvisi</b><div id="list"><p>…</p></div></div>' +
    '</main><script>var C=' + cfg + ';' + AVVISI_JS + '</script></body></html>';
  return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' } });
}

// Lo script della pagina: chiede il permesso, iscrive il browser e mostra gli ultimi avvisi
const AVVISI_JS = `
var st=document.getElementById('state'),ls=document.getElementById('list');
function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
function api(p,m,b){return fetch(C.base+p,{method:m||'GET',headers:{'Content-Type':'application/json'},body:b?JSON.stringify(b):undefined}).then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error(j.detail||'Errore');return j})})}
function u8(s){s=s.replace(/-/g,'+').replace(/_/g,'/');var b=atob(s+'==='.slice((s.length+3)%4));return Uint8Array.from(b,function(c){return c.charCodeAt(0)})}
var standalone=navigator.standalone||matchMedia('(display-mode: standalone)').matches;
var ios=/iPhone|iPad|iPod/.test(navigator.userAgent)||(navigator.platform==='MacIntel'&&navigator.maxTouchPoints>1);
var open=C.open?'<a class="btn alt" href="'+esc(C.open)+'">Apri BunkerPlex</a>':'';
function show(h){st.innerHTML=h}
function go(l){return (C.open||'/')+(l?'#/avviso/'+encodeURIComponent(l):'')}
function reg(){return navigator.serviceWorker.register('/avvisi/sw.js?b='+encodeURIComponent(C.base)+'&o='+encodeURIComponent(C.open||'/'),{scope:'/avvisi/'}).then(function(){return navigator.serviceWorker.ready})}
function sub(){return reg().then(function(r){return r.pushManager.getSubscription().then(function(s){return s||r.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:u8(C.key)})})}).then(function(s){return api('/push','POST',s.toJSON())})}
function on(){Notification.requestPermission().then(function(p){if(p!=='granted'){show('<p class="err">Notifiche non permesse. Le riattivi da Impostazioni → Notifiche → BP Avvisi.</p>');return}return sub().then(function(){paint(true)})}).catch(function(e){show('<p class="err">'+esc(e.message)+'</p>')})}
function off(){reg().then(function(r){return r.pushManager.getSubscription()}).then(function(s){return s&&s.unsubscribe()}).then(function(){return api('/push','DELETE')}).then(function(){paint(false)})}
function test(){api('/test','POST').then(function(){},function(e){alert(e.message)})}
function paint(active){
 if(!('serviceWorker' in navigator)||!('PushManager' in window)){
  show(ios&&!standalone?'<p><b>Ultimo passo:</b> aggiungi questa pagina alla schermata Home.</p><ol><li>Tocca <b>Condividi</b> (il quadrato con la freccia) in Safari</li><li>Scegli <b>Aggiungi alla schermata Home</b>, poi <b>Aggiungi</b></li><li>Apri <b>BP Avvisi</b> dalla schermata Home e tocca «Attiva le notifiche»</li></ol><p><small>Serve iOS 16.4 o più recente.</small></p>'
   :'<p class="err">Questo browser non riceve notifiche push.</p>'+open);return}
 if(active){show('<p class="ok">● Notifiche attive su questo dispositivo.</p><button class="btn" id="t">Manda una prova</button><button class="btn alt" id="x">Spegni</button>'+open);
  document.getElementById('t').onclick=test;document.getElementById('x').onclick=off;return}
 show('<p>Ricevi un avviso quando arrivano film ed episodi nuovi, da te o dagli altri utenti, per i mi piace e gli aggiornamenti.</p><button class="btn" id="a">Attiva le notifiche</button>'+open);
 document.getElementById('a').onclick=on}
function when(t){return new Date(t*1000).toLocaleString('it-IT',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'})}
api('/list').then(function(j){if(j.notices.some(function(n){return !n.read}))api('/read','POST',{all:true});ls.innerHTML=j.notices.length?j.notices.map(function(n){return '<a class="n'+(n.read?'':' new')+'" href="'+esc(go(n.link))+'"><b>'+esc(n.title)+'</b>'+esc(n.body)+'<br><small>'+when(n.t)+'</small></a>'}).join(''):'<p>Ancora nessun avviso.</p>';
 var perm=window.Notification&&Notification.permission==='granted';
 if(perm&&'serviceWorker' in navigator)reg().then(function(r){return r.pushManager.getSubscription()}).then(function(s){if(s&&!j.push)return api('/push','POST',s.toJSON()).then(function(){return s});return s}).then(function(s){paint(!!s)});else paint(false)
},function(e){ls.innerHTML='';show('<p class="err">'+esc(e.message)+'</p>')});
`;

// Il service worker della pagina: mostra la notifica e, toccandola, apre gli avvisi
const AVVISI_SW = `
self.addEventListener('install',function(){self.skipWaiting()});
self.addEventListener('activate',function(e){e.waitUntil(self.clients.claim())});
self.addEventListener('push',function(e){var d={};try{d=e.data.json()}catch(x){d={title:'BunkerPlex',body:e.data?e.data.text():''}}
 e.waitUntil(self.registration.showNotification(d.title||'BunkerPlex',{body:d.body||'',tag:d.tag,icon:'/avvisi/icon.png',badge:'/avvisi/icon.png',data:{link:d.link||''}}))});
// Toccata: si apre BunkerPlex dove dice l'avviso (il titolo, le Richieste...); senza indirizzo, gli avvisi
self.addEventListener('notificationclick',function(e){e.notification.close();var q=new URLSearchParams(self.location.search),o=q.get('o'),l=(e.notification.data||{}).link||'';
 if(o)return e.waitUntil(self.clients.openWindow(o+(l?'#/avviso/'+encodeURIComponent(l):'')));
 e.waitUntil(self.clients.matchAll({type:'window',includeUncontrolled:true}).then(function(c){for(var i=0;i<c.length;i++){if(c[i].url.indexOf('/avvisi/')>=0&&'focus' in c[i])return c[i].focus()}var b=q.get('b');return b?self.clients.openWindow(b):null}))});
`;

// Le pagine e le chiamate dei dispositivi (senza account: vale il gettone del dispositivo)
async function noticeRoutes(request, env, url, path, method) {
  if (path === '/avvisi/sw.js' && method === 'GET') {
    return new Response(AVVISI_SW, { headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache',
      'Service-Worker-Allowed': '/avvisi/' } });
  }
  if (path === '/avvisi/icon.png' && method === 'GET') {
    return new Response(unb64u(ICON_PNG.replace(/\+/g, '-').replace(/\//g, '_')), {
      headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=604800' } });
  }
  const m = /^\/avvisi\/([0-9a-f]{64})(\/manifest\.json|\/list|\/push|\/fcm|\/test|\/read)?$/.exec(path);
  if (!m) return null;
  // Le chiamate (non la pagina): le usano anche la PWA dei server di casa (altro indirizzo)
  // e l'app Android. Vale solo il gettone nell'indirizzo, niente cookie: CORS aperto.
  if (m[2] && m[2] !== '/manifest.json') {
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, DELETE',
      'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400' };
    if (method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    let res;
    try {
      res = await noticeDeviceCall(request, env, url, m, method);
    } catch (e) {
      if (!(e instanceof Reply)) throw e;
      res = e.response;
    }
    for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
    return res;
  }
  return noticeDeviceCall(request, env, url, m, method);
}

async function noticeDeviceCall(request, env, url, m, method) {
  const dev = await noticeDevice(env, m[1]);
  if (!dev) {
    if (!m[2]) return page('Avvisi', '<h1>Collegamento non più valido</h1><p>Apri BunkerPlex e tocca di nuovo «Attiva le notifiche».</p>', 404);
    fail(401, 'Notifiche spente per questo dispositivo: riattivale da BunkerPlex');
  }
  if (!dev.last_seen || now() - dev.last_seen > 600) {
    await env.DB.prepare('UPDATE notice_devices SET last_seen = ? WHERE token_hash = ?').bind(now(), dev.token_hash).run();
  }
  const base = '/avvisi/' + m[1];
  if (!m[2] && method === 'GET') return avvisiPage(m[1], dev, await vapidKeys(env));
  if (m[2] === '/manifest.json' && method === 'GET') {
    return new Response(JSON.stringify({
      name: 'BunkerPlex Avvisi', short_name: 'BP Avvisi', start_url: base, scope: '/avvisi/', id: base, display: 'standalone',
      background_color: '#06100b', theme_color: '#06100b',
      icons: [{ src: '/avvisi/icon.png', sizes: '180x180', type: 'image/png', purpose: 'any' }]
    }), { headers: { 'Content-Type': 'application/manifest+json', 'Cache-Control': 'no-store' } });
  }
  if (m[2] === '/list' && method === 'GET') {
    const since = Math.max(0, Number(url.searchParams.get('since') || 0) || 0);
    const rows = (await env.DB.prepare('SELECT id, kind, title, body, t, read, link FROM notices WHERE user_id = ? AND id > ? AND t >= ? ' +
      "AND kind != 'update' ORDER BY id DESC LIMIT 30").bind(dev.user_id, since, dev.created - 60).all()).results;
    return json({ notices: rows.map(noticeJson), push: !!dev.endpoint, fcm: !!(dev.fcm && fcmAccount(env)) });
  }
  if (m[2] === '/push' && method === 'POST') {
    const b = await body(request);
    const ep = String(b.endpoint || '');
    const keys = b.keys && typeof b.keys === 'object' ? b.keys : {};
    if (!/^https:\/\/[^\s]{8,800}$/.test(ep) || !/^[A-Za-z0-9_-]{80,100}$/.test(String(keys.p256dh || '')) ||
        !/^[A-Za-z0-9_-]{16,30}$/.test(String(keys.auth || ''))) fail(400, 'Iscrizione non valida');
    // Lo stesso browser iscritto di nuovo (es. «Attiva» toccato due volte): l'avviso arriva una volta sola
    await env.DB.prepare('UPDATE notice_devices SET endpoint = NULL, p256dh = NULL, auth = NULL WHERE endpoint = ? AND token_hash != ?')
      .bind(ep, dev.token_hash).run();
    await env.DB.prepare('UPDATE notice_devices SET endpoint = ?, p256dh = ?, auth = ? WHERE token_hash = ?')
      .bind(ep, keys.p256dh, keys.auth, dev.token_hash).run();
    return json({ ok: true });
  }
  if (m[2] === '/push' && method === 'DELETE') {
    await env.DB.prepare('UPDATE notice_devices SET endpoint = NULL, p256dh = NULL, auth = NULL WHERE token_hash = ?')
      .bind(dev.token_hash).run();
    return json({ ok: true });
  }
  // L'app Android manda il suo gettone FCM (anche quando Firebase lo cambia).
  // fcm: false = qui FCM non e' configurato, l'app continua a controllare da sola.
  if (m[2] === '/fcm' && method === 'POST') {
    const b = await body(request);
    const tok = String(b.token || '');
    if (!/^[A-Za-z0-9_:.-]{20,1024}$/.test(tok)) fail(400, 'Gettone FCM non valido');
    // Lo stesso telefono iscritto due volte (es. account cambiato): resta solo l'ultimo
    await env.DB.prepare('UPDATE notice_devices SET fcm = NULL WHERE fcm = ? AND token_hash != ?').bind(tok, dev.token_hash).run();
    await env.DB.prepare('UPDATE notice_devices SET fcm = ? WHERE token_hash = ?').bind(tok, dev.token_hash).run();
    return json({ ok: true, fcm: !!fcmAccount(env) });
  }
  if (m[2] === '/fcm' && method === 'DELETE') {
    await env.DB.prepare('UPDATE notice_devices SET fcm = NULL WHERE token_hash = ?').bind(dev.token_hash).run();
    return json({ ok: true });
  }
  if (m[2] === '/read' && method === 'POST') {
    return json({ unread: await markRead(env, dev.user_id, await body(request)) });
  }
  if (m[2] === '/test' && method === 'POST') {
    if (!dev.endpoint && !(dev.fcm && fcmAccount(env))) fail(409, 'Prima attiva le notifiche');
    const code = await pushDevice(env, dev, { title: 'BunkerPlex', body: 'Le notifiche funzionano su questo dispositivo.', tag: 'bp-test' });
    if (!code || code >= 300) fail(502, 'Il servizio di notifiche del telefono ha risposto ' + code);
    return json({ ok: true });
  }
  fail(405, 'Richiesta non valida');
}

// Le chiamate con l'account (dal server di casa)
async function noticeAccountRoutes(request, env, url, path, method, user) {
  if (!path.startsWith('/notices')) return null;
  await ensureNotices(env);
  // Un evento dal server di casa: a te, e (se lo dici) ai tuoi amici
  if (path === '/notices' && method === 'POST') {
    const b = await body(request);
    const kind = ['update', 'releases'].includes(b.kind) ? b.kind : 'titles';
    const title = cleanText(b.title, 80) || fail(400, 'Manca il titolo');
    const text = cleanText(b.body, 240);
    // Si contano solo gli avvisi del server a te, non le copie agli amici (prima ogni
    // avviso valeva 1 + numero di amici e la coda del server usciva col contagocce)
    const sent = await env.DB.prepare("SELECT COUNT(*) n FROM notices WHERE user_id = ? AND from_user = ? AND t > ? " +
      "AND kind IN ('titles', 'update', 'releases')").bind(user.id, user.id, now() - 3600).first('n');
    if (sent >= NOTICE_RATE) fail(429, 'Troppi avvisi: riprova più tardi');
    const link = noticeLink(b.link);
    const ids = [await notify(env, user.id, kind, title, text, user.id, link)];
    if (b.friends && kind === 'titles') {
      const ftitle = cleanText(b.friends_title, 80) || title;
      for (const fid of (await friendIds(env, user.id)).slice(0, 200)) {
        ids.push(await notify(env, fid, 'friends_titles', ftitle, cleanText(b.friends_body, 240) || text, user.id, link));
      }
    }
    return json({ ok: true, sent: ids.filter(Boolean).length });
  }
  if (path === '/notices' && method === 'GET') {
    const rows = (await env.DB.prepare('SELECT id, kind, title, body, t, read, link FROM notices WHERE user_id = ? ORDER BY id DESC LIMIT 50')
      .bind(user.id).all()).results;
    const unread = await env.DB.prepare('SELECT COUNT(*) n FROM notices WHERE user_id = ? AND read = 0').bind(user.id).first('n');
    return json({ notices: rows.map(noticeJson), unread, seen: await noticeSeen(env, user.id) });
  }
  if (path === '/notices/read' && method === 'POST') {
    const b = await body(request);
    const seen = await addSeen(env, user.id, b.seen);
    return json({ unread: await markRead(env, user.id, b), seen });
  }
  if (path === '/notices/prefs' && method === 'GET') return json({ prefs: await noticePrefs(env, user.id) });
  if (path === '/notices/prefs' && method === 'PUT') {
    const b = await body(request);
    const p = await noticePrefs(env, user.id);
    for (const k of NOTICE_KINDS) if (typeof b[k] === 'boolean') p[k] = b[k];
    await env.DB.prepare('INSERT OR REPLACE INTO notice_prefs(user_id, v) VALUES(?, ?)').bind(user.id, JSON.stringify(p)).run();
    return json({ prefs: p });
  }
  // I telefoni e tablet dell'account
  if (path === '/notices/devices' && method === 'GET') {
    // push: arrivano subito (Web Push, o FCM se qui e' configurato); fcm: con Firebase
    const fcm = !!fcmAccount(env);
    const rows = (await env.DB.prepare('SELECT rowid AS id, label, kind, created, last_seen, endpoint IS NOT NULL AS web, ' +
      'fcm IS NOT NULL AS fcm FROM notice_devices WHERE user_id = ? ORDER BY created DESC').bind(user.id).all()).results;
    return json({ devices: rows.map(({ web, fcm: f, ...r }) => ({ ...r, push: !!web || (fcm && !!f), fcm: fcm && !!f })) });
  }
  if (path === '/notices/devices' && method === 'POST') {
    const b = await body(request);
    const kind = ['ios', 'android', 'web'].includes(b.kind) ? b.kind : 'web';
    const open = /^https?:\/\/[^\s"'<>]{3,200}$/.test(String(b.open || '')) ? String(b.open) : '';
    const n = await env.DB.prepare('SELECT COUNT(*) n FROM notice_devices WHERE user_id = ?').bind(user.id).first('n');
    if (n >= NOTICE_DEVICES) {     // al limite si toglie quello sentito meno di recente
      await env.DB.prepare('DELETE FROM notice_devices WHERE token_hash = (SELECT token_hash FROM notice_devices ' +
        'WHERE user_id = ? ORDER BY COALESCE(last_seen, created) LIMIT 1)').bind(user.id).run();
    }
    const token = randomHex(32);
    await env.DB.prepare('INSERT INTO notice_devices(token_hash, user_id, label, kind, open_url, created) VALUES(?,?,?,?,?,?)')
      .bind(await sha256(token), user.id, cleanText(b.label, 60) || 'Dispositivo', kind, open, now()).run();
    // key: la chiave VAPID pubblica, per l'iscrizione Web Push della PWA (service worker suo)
    return json({ token, url: url.origin + '/avvisi/' + token, key: (await vapidKeys(env)).pub });
  }
  const dm = /^\/notices\/devices\/(\d+)$/.exec(path);
  if (dm && method === 'DELETE') {
    await env.DB.prepare('DELETE FROM notice_devices WHERE rowid = ? AND user_id = ?').bind(Number(dm[1]), user.id).run();
    return json({ ok: true });
  }
  fail(404, 'Non trovato');
}

// ---- La PWA: i file dell'interfaccia (server/static, vedi wrangler.toml [assets])
//
// La stessa interfaccia dei server, servita da qui: con <meta name="bp-central">
// sa di essere la PWA centrale (accesso con l'account, scelta del server, poi
// collegamento diretto al server). GET / con Accept: application/json resta lo
// stato del servizio (lo chiedono i server e le app).

const PWA_FILES = /^\/(app\.js|style\.css|sw\.js|manifest\.json|icons\/[A-Za-z0-9._-]+|vendor\/[A-Za-z0-9._-]+\.(js|woff2))$/;

async function pwaAsset(request, env, path) {
  if (!env.ASSETS) return null;
  if (path === '/') {
    if ((request.headers.get('Accept') || '').includes('application/json')) return null;
    const res = await env.ASSETS.fetch(new Request(new URL('/', request.url), request));
    if (!res.ok) return res;
    const html = (await res.text()).replace('<head>', '<head>\n<meta name="bp-central" content="1">');
    return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' } });
  }
  if (!PWA_FILES.test(path) && path !== '/index.html') return null;
  const res = await env.ASSETS.fetch(request);
  // Il carattere lo chiedono anche pagine di altre origini (l'app Samsung, file://): i font vogliono il CORS
  if (!path.endsWith('.woff2')) return res;
  const out = new Response(res.body, res);
  out.headers.set('Access-Control-Allow-Origin', '*');
  return out;
}

async function route(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method;

  if (method === 'GET' || method === 'HEAD') {
    const asset = await pwaAsset(request, env, path);
    if (asset) return asset;
    const av = await avatarRoute(env, path);
    if (av) return av;
  }

  if (path === '/' && method === 'GET') {
    const n = await env.DB.prepare('SELECT COUNT(*) n FROM users').first('n');
    return json({ app: 'bunkerplex-account', version: 1, ready: n > 0, google: googleOn(env), reset: resetOn(env), certs: certOn(env) });
  }

  // Nuova release del server: la annuncia il giro «Pubblica la release» su GitHub
  // (con RELEASE_KEY). I server la leggono nella risposta alla presenza e si
  // aggiornano subito, senza controllare GitHub a intervalli.
  if (path === '/release' && method === 'POST') {
    const m = /^Bearer (.{16,200})$/.exec(request.headers.get('Authorization') || '');
    if (!env.RELEASE_KEY || !m || !sameString(m[1], env.RELEASE_KEY)) fail(401, 'Chiave non valida');
    const b = await body(request);
    const commit = String(b.commit || '');
    const version = String(b.version || '').replace(/^v/, '');
    if (!/^[0-9a-f]{40}$/.test(commit)) fail(400, 'Commit non valido');
    if (version && !/^[0-9][0-9A-Za-z.-]{0,30}$/.test(version)) fail(400, 'Versione non valida');
    await ensureCreds(env);
    await env.DB.prepare("INSERT INTO kv(k, v) VALUES('release', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v")
      .bind(JSON.stringify({ commit, version, t: now() })).run();
    return json({ ok: true });
  }
  if (path === '/release' && method === 'GET') {
    await ensureCreds(env);
    return json({ release: await latestRelease(env) });
  }

  // L'indirizzo pubblico di chi chiama (lo mostra BunkerPlex in Impostazioni)
  if (path === '/ip' && method === 'GET') {
    return json({ ip: request.headers.get('CF-Connecting-IP') || '' });
  }

  if (path.startsWith('/aggiornamenti/') && method === 'GET') {
    return updates(request, env, url);
  }
  if (path === '/scarica' && method === 'GET') {
    return download(env);
  }
  // L'app Android per chi non ha un server: l'ultimo BunkerPlex.apk delle release app-v
  if ((path === '/app' || path === '/app/BunkerPlex.apk') && method === 'GET') {
    return appDownload(env);
  }
  if (path === '/app-update' && method === 'POST') {
    return json(await announceApp(env));
  }

  // Primo amministratore: solo se non c'e' ancora nessun account e con la chiave segreta
  if (path === '/setup' && method === 'POST') {
    const b = await body(request);
    if (!env.SETUP_KEY || !sameString(String(b.setup_key || ''), env.SETUP_KEY)) fail(403, 'Chiave di installazione sbagliata');
    const n = await env.DB.prepare('SELECT COUNT(*) n FROM users').first('n');
    if (n > 0) fail(409, "L'amministratore esiste già");
    const username = cleanName(b.username);
    const pw = await passwordFields(cleanVerifier(b.verifier));
    await env.DB.prepare('INSERT INTO users(username, salt, hash, must_change, admin, created) VALUES(?,?,?,0,1,?)')
      .bind(username, pw.salt, pw.hash, now()).run();
    const user = await env.DB.prepare('SELECT * FROM users WHERE username = ?').bind(username).first();
    return json({ token: await newSession(env, user, b.device, b.kind), user: userJson(user) });
  }

  // Entrare con l'email: prima il nome utente (vedi nameForEmail)
  if (path === '/resolve' && method === 'POST') {
    await ensureGoogle(env);
    const b = await body(request);
    return json({ username: await nameForEmail(env, cleanEmail(b.email) || fail(400, 'Scrivi l\'email')) });
  }

  // Accesso a passi: prima l'email. activate: account invitato (o con password
  // provvisoria) da attivare, con needs_name se deve ancora scegliere il nome. Per
  // un'email sconosciuta risponde come per un account normale (nome finto).
  if (path === '/lookup' && method === 'POST') {
    await ensureGoogle(env);
    const email = cleanEmail((await body(request)).email) || fail(400, 'Scrivi l\'email');
    const u = await userForEmail(env, email);
    if (u && u.must_change && !u.disabled) {
      return json({ username: u.username, activate: true, needs_name: pendingName(u.username) });
    }
    return json({ username: await nameForEmail(env, email), activate: false, needs_name: false });
  }

  // «Mandami un link»: entrare senza password (vedi magicStart)
  if (path === '/magic/start' && method === 'POST') {
    if (!resetOn(env)) fail(404, 'L\'accesso con il link non è attivo nel servizio account');
    await ensureGoogle(env);
    await magicStart(env, cleanEmail((await body(request)).email) || fail(400, 'Scrivi l\'email'), url.origin);
    return json({ ok: true });
  }
  if (path === '/magic/finish' && method === 'POST') {
    await ensureGoogle(env);
    const b = await body(request);
    const user = await magicFinish(env, cleanEmail(b.email) || fail(400, 'Scrivi l\'email'), b.token);
    return loginReply(env, user, b.device, b.kind, b.trust);
  }

  // Attivazione dal link dell'invito: email + gettone, poi nome (se serve) e password
  if (path === '/activate' && method === 'POST') {
    await ensureGoogle(env);
    await ensureActivate(env);
    const b = await body(request);
    const bad = () => fail(400, 'Link di attivazione non valido o scaduto: entra con la password provvisoria dell\'email');
    const user = await userForEmail(env, cleanEmail(b.email) || fail(400, 'Scrivi l\'email'));
    if (!user || !user.must_change) bad();
    if (user.disabled) fail(403, "Questo account è disattivato: chiedi all'amministratore");
    const row = await env.DB.prepare('SELECT * FROM activations WHERE user_id = ?').bind(user.id).first();
    if (!row || row.exp < now() || !sameString(await sha256(String(b.token || '')), row.token_hash)) bad();
    let username = user.username;
    if (pendingName(user.username)) {
      username = cleanName(b.new_username);
      if (pendingName(username) || /^invito-/i.test(username)) fail(400, 'Scegli un nome tuo');
      const other = await env.DB.prepare('SELECT id FROM users WHERE username = ? AND id <> ?').bind(username, user.id).first();
      if (other) fail(409, 'Questo nome è già di un altro account: scegline un altro');
    }
    const pw = await passwordFields(cleanVerifier(b.verifier));
    await env.DB.batch([
      env.DB.prepare('UPDATE users SET username = ?, salt = ?, hash = ?, must_change = 0, fails = 0, locked_until = 0 WHERE id = ?')
        .bind(username, pw.salt, pw.hash, user.id),
      env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id),
      env.DB.prepare('DELETE FROM activations WHERE user_id = ?').bind(user.id)
    ]);
    const fresh = { ...user, username, must_change: 0 };
    return json({ token: await newSession(env, fresh, b.device, b.kind), user: userJson(fresh) });
  }

  if (path === '/login' && method === 'POST') {
    const b = await body(request);
    const verifier = cleanVerifier(b.verifier);
    const user = await env.DB.prepare('SELECT * FROM users WHERE username = ?').bind(String(b.username || '').trim()).first();
    if (!user) fail(401, 'Nome utente o password sbagliati');
    await checkPassword(env, user, verifier);
    return loginReply(env, user, b.device, b.kind, b.trust);
  }

  // Password dimenticata (vedi resetStart)
  if (path === '/reset/start' && method === 'POST') {
    if (!resetOn(env)) fail(404, 'Il recupero della password non è attivo nel servizio account');
    await resetStart(env, cleanEmail((await body(request)).email) || fail(400, 'Scrivi l\'email'), url.origin);
    return json({ ok: true });
  }
  if (path === '/reset/finish' && method === 'POST') {
    if (!resetOn(env)) fail(404, 'Il recupero della password non è attivo nel servizio account');
    const b = await body(request);
    const user = await resetFinish(env, cleanEmail(b.email) || fail(400, 'Scrivi l\'email'), b.code, cleanVerifier(b.verifier));
    return loginReply(env, user, b.device, b.kind, b.trust);
  }

  const g = await googleRoutes(request, env, url, path, method);
  if (g) return g;
  const sec = await secRoutes(request, env, url, path, method);
  if (sec) return sec;
  const tf = await totpRoutes(request, env, url, path, method);
  if (tf) return tf;
  const tp = await tvPublicRoutes(request, env, url, path, method);
  if (tp) return tp;
  const sp = await samsungPublicRoutes(request, env, path, method);
  if (sp) return sp;
  const nr = await noticeRoutes(request, env, url, path, method);
  if (nr) return nr;
  // L'immagine di un server (pubblica: e' solo la copertina, l'indirizzo cambia a ogni modifica)
  const im = /^\/servers\/([0-9a-f]{8})\/image$/.exec(path);
  if (im && method === 'GET') {
    await ensureLook(env);
    const r = await env.DB.prepare('SELECT image FROM server_look WHERE sid = ?').bind(im[1]).first();
    const m = r && r.image ? /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(r.image) : null;
    if (!m) fail(404, 'Nessuna immagine');
    const bin = Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0));
    return new Response(bin, { headers: { 'Content-Type': m[1], 'Cache-Control': 'public, max-age=31536000, immutable',
      'Access-Control-Allow-Origin': '*' } });
  }
  const rr = await releasePublicRoutes(request, env, url, path, method);
  if (rr) return rr;
  const sr = await serverRoutes(request, env, path, method);
  if (sr) return sr;
  const cp = await claimPublicRoutes(request, env, path, method);
  if (cp) return cp;

  const user = (await serverAsOwner(request, env, path, method)) || await auth(request, env);
  const dr = await deviceRoutes(env, path, method, user);
  if (dr) return dr;
  const tu = await tvUserRoutes(request, env, path, method, user);
  if (tu) return tu;
  const su = await samsungUserRoutes(request, env, path, method, user);
  if (su) return su;
  const na = await noticeAccountRoutes(request, env, url, path, method, user);
  if (na) return na;

  if (path === '/me' && method === 'GET') return json({ user: userJson(user) });

  if (path === '/logout' && method === 'POST') {
    await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(user.token_hash).run();
    await userLog(env, user.id, 'logout', user.s_device || '');
    return json({ ok: true });
  }

  if (path === '/password' && method === 'POST') {
    const b = await body(request);
    await checkPassword(env, user, cleanVerifier(b.verifier));
    const pw = await passwordFields(cleanVerifier(b.new_verifier));
    // Primo accesso di un invitato: insieme alla password sceglie il suo nome (la verifica
    // nuova il server di casa la calcola gia' su questo nome)
    let username = user.username;
    if (b.new_username !== undefined && b.new_username !== null && b.new_username !== '') {
      if (!user.must_change && !pendingName(user.username)) fail(400, 'Il nome si sceglie solo al primo accesso');
      username = cleanName(b.new_username);
      if (pendingName(username) || /^invito-/i.test(username)) fail(400, 'Scegli un nome tuo');
      const other = await env.DB.prepare('SELECT id FROM users WHERE username = ? AND id <> ?').bind(username, user.id).first();
      if (other) fail(409, 'Questo nome è già di un altro account: scegline un altro');
    } else if (pendingName(user.username)) {
      fail(400, 'Scegli il tuo nome');
    }
    await env.DB.batch([
      env.DB.prepare('UPDATE users SET username = ?, salt = ?, hash = ?, must_change = 0 WHERE id = ?').bind(username, pw.salt, pw.hash, user.id),
      // Gli altri server collegati devono rientrare con la password nuova
      env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?').bind(user.id, user.token_hash)
    ]);
    // Password nuova: i dispositivi ricordati per la verifica in due passaggi chiedono di nuovo il codice
    await ensureTotp(env);
    await env.DB.prepare('DELETE FROM totp_trust WHERE user_id = ?').bind(user.id).run();
    await userLog(env, user.id, 'password', username !== user.username ? 'Primo accesso: ha scelto il nome «' + username + '»' : 'Password cambiata');
    return json({ ok: true, user: userJson({ ...user, username, must_change: 0 }) });
  }

  // Invitato entrato con Google: sceglie solo il nome. Da qui entra con Google (la
  // password provvisoria smette di valere; una sua la puo' avere con «Password dimenticata?»).
  if (path === '/name' && method === 'POST') {
    if (!user.must_change || !user.google_sub) fail(400, 'Il nome si sceglie solo al primo accesso');
    let username = user.username;
    if (pendingName(user.username)) {
      username = cleanName((await body(request)).username);
      if (pendingName(username) || /^invito-/i.test(username)) fail(400, 'Scegli un nome tuo');
      const other = await env.DB.prepare('SELECT id FROM users WHERE username = ? AND id <> ?').bind(username, user.id).first();
      if (other) fail(409, 'Questo nome è già di un altro account: scegline un altro');
    }
    const pw = await passwordFields(randomHex(32));
    await env.DB.prepare('UPDATE users SET username = ?, salt = ?, hash = ?, must_change = 0, no_password = 1 WHERE id = ?')
      .bind(username, pw.salt, pw.hash, user.id).run();
    return json({ ok: true, user: userJson({ ...user, username, must_change: 0, no_password: 1 }) });
  }

  // L'email con cui l'account entra (vuota: la toglie; resta il nome utente)
  // «Mostra agli amici cosa stai guardando»: vale per l'account, su ogni server
  if (path === '/me/activity' && method === 'PUT') {
    await ensureActivity(env);
    const on = !!(await body(request)).on;
    await env.DB.prepare('UPDATE users SET share_activity = ? WHERE id = ?').bind(on ? 1 : 0, user.id).run();
    if (!on) await env.DB.prepare('DELETE FROM activity WHERE user_id = ?').bind(user.id).run();
    return json({ ok: true, user: userJson({ ...user, share_activity: on ? 1 : 0 }) });
  }

  if (path === '/email' && method === 'PUT') {
    await ensureGoogle(env);
    const email = cleanEmail((await body(request)).email);
    if (email) await emailFree(env, email, user.id);
    await env.DB.prepare('UPDATE users SET email = ? WHERE id = ?').bind(email || null, user.id).run();
    return json({ ok: true, user: userJson({ ...user, email }) });
  }

  if (user.must_change) fail(403, 'Prima cambia la password provvisoria');

  const cr = await castRoutes(request, env, path, method, user);
  if (cr) return cr;
  const wr = await partyRoutes(request, env, path, method, user);
  if (wr) return wr;
  const rq = await requestRoutes(request, env, url, path, method, user);
  if (rq) return rq;
  const us = await userServerRoutes(request, env, path, method, user);
  if (us) return us;
  const pr = await profileRoutes(request, env, url, path, method, user);
  if (pr) return pr;
  const wl = await statsRoutes(request, env, url, path, method, user);
  if (wl) return wl;
  const so = await socialRoutes(request, env, url, path, method, user);
  if (so) return so;
  const mp = await meProfileRoutes(request, env, path, method, user);
  if (mp) return mp;

  // ---- Impostazioni: {chiave: {v, t}}; vince il valore con t piu' recente
  if (path === '/settings' && method === 'GET') {
    const rows = await env.DB.prepare('SELECT k, v, t FROM settings WHERE user_id = ?').bind(user.id).all();
    const data = {};
    for (const r of rows.results) data[r.k] = { v: JSON.parse(r.v), t: r.t };
    return json({ data });
  }
  if (path === '/settings' && method === 'PUT') {
    const b = await body(request);
    const entries = Object.entries(b.data || {}).slice(0, MAX_ROWS);
    const stmts = [];
    for (const [k, e] of entries) {
      if (!/^[a-z0-9_.]{1,40}$/.test(k) || !e || typeof e.t !== 'number') continue;
      const v = JSON.stringify(e.v === undefined ? null : e.v);
      if (v.length > 20000) continue;
      stmts.push(env.DB.prepare(
        'INSERT INTO settings(user_id, k, v, t) VALUES(?,?,?,?) ' +
        'ON CONFLICT(user_id, k) DO UPDATE SET v = excluded.v, t = excluded.t WHERE excluded.t > settings.t'
      ).bind(user.id, k, v, Math.min(e.t, now() + 60)));
    }
    if (stmts.length) await env.DB.batch(stmts);
    return json({ ok: true, saved: stmts.length });
  }

  // ---- Visti / ripresa / lista. Chiavi: m<tmdb> film, s<tmdb> serie, e<tmdb>:<stagione>:<episodio>
  if (path === '/state' && method === 'GET') {
    return json(await stateRead(env, user.id, await stateProfile(env, user, url), Number(url.searchParams.get('since') || 0)));
  }
  if (path === '/state' && method === 'POST') {
    const b = await body(request);
    return json(await stateWrite(env, user.id, await stateProfile(env, user, url), b.rows));
  }

  const lr = await listRoutes(request, env, url, path, method, user);
  if (lr) return lr;

  // ---- Amici: dal 15/12/2026 tutti gli account sono amici di tutti (li crea solo
  // l'amministratore). Qui la rubrica: ogni account con i server che condivide e cosa
  // sta guardando (se lo mostra). Ogni server che condivide pubblica qui il suo
  // indirizzo e l'impronta del suo certificato: gli altri li leggono da qui. Per entrare
  // dal server di un altro si chiede qui un biglietto: vale 5 minuti e una volta sola.
  if (path === '/friends' && method === 'GET') {
    await ensureServerCols(env);
    const rows = await env.DB.prepare('SELECT id, username, created FROM users WHERE id <> ? AND disabled = 0 ' +
      'ORDER BY username COLLATE NOCASE LIMIT 500').bind(user.id).all();
    // I server condivisi da tutti in una query sola (una per account superava il
    // limite di query per richiesta di D1)
    const shared = await env.DB.prepare(
      "SELECT s.user_id, s.sid, s.name, s.url, s.pin, s.t FROM servers s WHERE s.friends = 1 AND s.url <> '' AND s.user_id <> ?"
    ).bind(user.id).all();
    const byUser = new Map();
    for (const s of shared.results) {
      const { user_id: uid, ...srv } = s;
      if (!byUser.has(uid)) byUser.set(uid, []);
      byUser.get(uid).push(srv);
    }
    const out = rows.results.map((r) => ({ id: r.id, username: r.username, t: r.created, status: 'ok', servers: byUser.get(r.id) || [] }));
    const watching = await watchingNow(env, user.id);
    const prof = await publicProfiles(env, new URL(request.url).origin, null);
    for (const f of out) { f.now = watching.get(f.id) || []; f.avatar = (prof.get(f.id) || {}).avatar || ''; }
    // I propri server accesi: da ogni PC dell'account si arriva agli altri (anche
    // quelli che non condividono). lan = indirizzo nella rete di casa.
    const mine = await env.DB.prepare("SELECT sid, name, url, lan, pin, t FROM servers WHERE user_id = ? AND url <> ''").bind(user.id).all();
    // L'aspetto dei server (anche di quelli spenti o di questo PC: lo chiede il server di casa)
    await ensureCreds(env);
    const own = await env.DB.prepare('SELECT sid FROM servers WHERE user_id = ? UNION SELECT sid FROM server_creds WHERE owner_id = ?')
      .bind(user.id, user.id).all();
    const looks = await looksFor(env, new URL(request.url).origin,
      [...shared.results.map((s) => s.sid), ...own.results.map((s) => s.sid)]);
    const empty = { icon: '', image: '' };
    for (const f of out) for (const s of f.servers) s.look = looks.get(s.sid) || empty;
    for (const s of mine.results) s.look = looks.get(s.sid) || empty;
    const ownLooks = {};
    for (const r of own.results) if (looks.has(r.sid)) ownLooks[r.sid] = looks.get(r.sid);
    return json({ friends: out, me: user.id, mine: mine.results, looks: ownLooks });
  }
  // Le richieste d'amicizia non esistono più: le app di prima ricevono un messaggio chiaro
  if ((path === '/friends' && method === 'POST') || /^\/friends\/\d+(\/accept)?$/.test(path)) {
    if (method === 'DELETE') return json({ ok: true });
    fail(410, 'Non serve più: su BunkerPlex vedi già tutti gli utenti');
  }
  // Tailscale dentro BunkerPlex: una chiave monouso (10 minuti) per far entrare il
  // dispositivo che la chiede (un PC, o l'app su telefono/TV fuori casa) nella rete
  // Tailscale di BunkerPlex, con l'etichetta tag:bunkerplex. La crea qui il client
  // OAuth dell'amministratore (segreti TS_OAUTH_ID e TS_OAUTH_SECRET, permessi
  // «Auth Keys: write» e «Devices: Core» su quell'etichetta): i dispositivi non
  // vedono mai il segreto. Senza segreti risponde 404 e i PC restano sulla porta
  // aperta sul router.
  //
  // Ogni account ha al massimo DEVICE_LIMIT dispositivi nella rete (il piano gratuito
  // di Tailscale ne conta 100 in tutto). Conta quelli presenti ora in Tailscale: chi
  // ne toglie uno libera subito il posto. Al limite si risponde 409 con l'elenco, e il
  // dispositivo nuovo chiede all'utente quale togliere (replace = id da togliere).
  if (path === '/tailscale/key' && method === 'POST') {
    const b = await body(request);
    const ts = await tsAccess(env);
    const host = cleanHost(b.host);
    const ephemeral = b.ephemeral === true;      // l'app: sparisce da sola quando si spegne
    // Senza nome non si potrebbe contare il dispositivo: il limite si salterebbe
    if (!host) fail(400, 'Manca il nome del dispositivo: aggiorna BunkerPlex');
    {
      await ensureDevices(env);
      // Un nome che e' gia' di un altro account non si prende finche' quel dispositivo
      // e' nella rete (prima l'ultimo che chiedeva diventava il padrone, e poteva
      // togliere il PC di un amico, il cui nome bunkerplex-<sid> e' noto).
      const owner = await env.DB.prepare('SELECT user_id FROM ts_devices WHERE host = ?').bind(host).first();
      if (owner && owner.user_id !== user.id && await tsHostInUse(ts, host) !== false) {
        fail(403, 'Questo nome di dispositivo è di un altro account');
      }
      const mine = await userDevices(env, ts, user.id);
      if (mine) {
        const others = mine.filter((d) => d.host !== host);
        const replace = String(b.replace || '');
        if (replace) {
          const d = others.find((x) => x.id === replace);
          if (!d) fail(404, 'Dispositivo non trovato tra i tuoi');
          await tsDeleteDevice(ts, d);
          await env.DB.prepare('DELETE FROM ts_devices WHERE host = ?').bind(d.host).run();
        } else if (others.length >= DEVICE_LIMIT) {
          throw new Reply(json({
            detail: `Hai già ${DEVICE_LIMIT} dispositivi nella rete di BunkerPlex: togline uno per far entrare questo`,
            limit: DEVICE_LIMIT, devices: others
          }, 409));
        }
      }
      const kind = b.kind === 'pc' ? 'pc' : 'app';
      await env.DB.prepare('INSERT INTO ts_devices(host, user_id, label, kind, t) VALUES(?,?,?,?,?) ' +
        'ON CONFLICT(host) DO UPDATE SET user_id = excluded.user_id, label = excluded.label, kind = excluded.kind, t = excluded.t')
        .bind(host, user.id, String(b.label || '').slice(0, 60), kind, now()).run();
    }
    const kr = await fetch('https://api.tailscale.com/api/v2/tailnet/-/keys', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + ts.access, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        capabilities: { devices: { create: { reusable: false, ephemeral, preauthorized: true, tags: [ts.tag] } } },
        expirySeconds: 600,
        description: 'BunkerPlex'
      })
    });
    const k = kr.ok ? await kr.json() : null;
    if (!k || typeof k.key !== 'string') fail(502, 'Tailscale non ha dato la chiave (errore ' + kr.status + ')');
    return json({ key: k.key, tag: ts.tag, limit: DEVICE_LIMIT });
  }
  // I dispositivi dell'account nella rete di BunkerPlex, e «Togli»
  if (path === '/tailscale/devices' && method === 'GET') {
    await ensureDevices(env);
    const mine = await userDevices(env, await tsAccess(env), user.id);
    if (!mine) fail(503, 'Al servizio account manca il permesso «Devices: Core» di Tailscale');
    return json({ limit: DEVICE_LIMIT, devices: mine });
  }
  const dm = /^\/tailscale\/devices\/([A-Za-z0-9]{1,40})$/.exec(path);
  if (dm && method === 'DELETE') {
    await ensureDevices(env);
    const ts = await tsAccess(env);
    const mine = await userDevices(env, ts, user.id);
    if (!mine) fail(503, 'Al servizio account manca il permesso «Devices: Core» di Tailscale');
    const d = mine.find((x) => x.id === dm[1]);
    if (!d) fail(404, 'Dispositivo non trovato tra i tuoi');
    await tsDeleteDevice(ts, d);
    await env.DB.prepare('DELETE FROM ts_devices WHERE host = ?').bind(d.host).run();
    return json({ ok: true });
  }
  if (path === '/servers' && method === 'PUT') {
    await ensureServerCols(env);
    const b = await body(request);
    const sid = String(b.sid || '');
    const url = String(b.url || '');
    const lan = String(b.lan || '');
    if (!/^[0-9a-f]{8}$/.test(sid) || !/^https:\/\/[^\s/]{3,200}$/.test(url) || !/^[0-9a-f]{64}$/.test(String(b.pin || '')) ||
        (lan && !/^https:\/\/[^\s/]{3,200}$/.test(lan))) {
      fail(400, 'Richiesta non valida');
    }
    if (await hasCredential(env, user.id, sid)) fail(409, 'Questo server si aggiorna da solo con la sua credenziale');
    // Presenza dei server di prima (senza credenziale): solo per un server che l'account ha
    // gia'. Un server nuovo entra nell'account solo quando lo si collega entrando su di lui
    // con l'account (codice di collegamento): niente server aggiunti a mano da un client.
    if (!await env.DB.prepare('SELECT 1 FROM servers WHERE user_id = ? AND sid = ?').bind(user.id, sid).first()) {
      fail(428, 'Per aggiungere un server al tuo account entra su di lui con il tuo account e collegalo');
    }
    await serverWriter(env, user, sid);
    await env.DB.prepare('INSERT INTO servers(user_id, sid, name, url, lan, friends, pin, t, token_hash) VALUES(?,?,?,?,?,?,?,?,?) ' +
      'ON CONFLICT(user_id, sid) DO UPDATE SET name = excluded.name, url = excluded.url, lan = excluded.lan, ' +
      'friends = excluded.friends, pin = excluded.pin, t = excluded.t, token_hash = excluded.token_hash')
      .bind(user.id, sid, String(b.name || '').slice(0, 40), url, lan, b.friends === false ? 0 : 1, b.pin, now(), user.token_hash).run();
    return json({ ok: true });
  }
  const sm = /^\/servers\/([0-9a-f]{8})$/.exec(path);
  if (sm && method === 'DELETE') {
    await ensureServerCols(env);
    if (await hasCredential(env, user.id, sm[1])) fail(409, 'Questo server si aggiorna da solo con la sua credenziale');
    await serverWriter(env, user, sm[1]);
    await env.DB.prepare('DELETE FROM servers WHERE user_id = ? AND sid = ?').bind(user.id, sm[1]).run();
    return json({ ok: true });
  }
  if (path === '/tickets' && method === 'POST') {
    const b = await body(request);
    const to = Number(b.to);
    const ok = to === user.id || await areFriends(env, user.id, to);
    if (!ok) fail(403, 'Account non trovato');
    await ensureServerCols(env);
    const server = await env.DB.prepare('SELECT 1 FROM servers WHERE user_id = ? AND sid = ? AND (friends = 1 OR user_id = ?)')
      .bind(to, String(b.sid || ''), user.id).first();
    if (!server) fail(404, 'Questo server non condivide più');
    const ticket = randomHex(32);
    await env.DB.batch([
      env.DB.prepare('DELETE FROM tickets WHERE exp < ?').bind(now()),
      env.DB.prepare('INSERT INTO tickets(hash, from_user, to_user, sid, exp) VALUES(?,?,?,?,?)')
        .bind(await sha256(ticket), user.id, to, String(b.sid), now() + 300)
    ]);
    return json({ ticket });
  }
  if (path === '/tickets/check' && method === 'POST') {
    const b = await body(request);
    const th = await sha256(String(b.ticket || ''));
    const t = await env.DB.prepare('SELECT * FROM tickets WHERE hash = ?').bind(th).first();
    if (!t || t.exp < now() || t.to_user !== user.id || t.sid !== String(b.sid || '')) fail(403, 'Biglietto non valido');
    await env.DB.prepare('DELETE FROM tickets WHERE hash = ?').bind(th).run();
    const ok = t.from_user === user.id || await areFriends(env, t.from_user, user.id);
    if (!ok) fail(403, 'Account non trovato');
    const from = await env.DB.prepare('SELECT id, username FROM users WHERE id = ?').bind(t.from_user).first();
    return json({ from });
  }

  // ---- Gestione account (solo amministratori)
  if (path.startsWith('/admin/')) {
    if (!user.admin) fail(403, "Solo l'amministratore può gestire gli account");

    await ensureGoogle(env);
    if (path === '/admin/users' && method === 'GET') {
      const rows = await env.DB.prepare(
        'SELECT u.id, u.username, u.admin, u.must_change, u.created, u.google_sub, u.google_email, u.email, u.disabled, ' +
        'MAX(s.last_seen) last_seen, COUNT(s.token_hash) servers ' +
        'FROM users u LEFT JOIN sessions s ON s.user_id = u.id GROUP BY u.id ORDER BY u.username COLLATE NOCASE'
      ).all();
      return json({ users: rows.results.map((r) => {
        const { google_sub, google_email, ...rest } = r;
        return { ...rest, email: r.email || '', admin: !!r.admin, must_change: !!r.must_change, disabled: !!r.disabled,
          role: r.admin ? 'admin' : 'base', google: google_email || '', google_linked: !!google_sub };
      }) });
    }

    if (path === '/admin/users' && method === 'POST') {
      // Invito: gli account li crea solo l'amministratore, con l'email (obbligatoria) e un
      // nome provvisorio; la password provvisoria parte per email e la persona al primo
      // accesso sceglie il suo nome e la sua password.
      const b = await body(request);
      const gmail = cleanEmail(b.email || b.google) || fail(400, 'Scrivi l\'email della persona da invitare');
      const username = cleanName(b.username);
      const pw = await passwordFields(cleanVerifier(b.verifier));
      const exists = await env.DB.prepare('SELECT id FROM users WHERE username = ?').bind(username).first();
      if (exists) fail(409, 'Esiste già un account con questo nome');
      await emailFree(env, gmail, 0);
      const admin = b.admin || b.role === 'admin';
      await env.DB.prepare('INSERT INTO users(username, salt, hash, must_change, admin, created, google_email, email) VALUES(?,?,?,1,?,?,?,?)')
        .bind(username, pw.salt, pw.hash, admin ? 1 : 0, now(), gmail, gmail).run();
      const plain = tempPlain(b.password);
      let mailed = false;
      if (plain && resetOn(env)) {
        const created = await env.DB.prepare('SELECT id FROM users WHERE username = ?').bind(username).first();
        try { await inviteMail(env, gmail, user.username, plain, false, url.origin, created.id); mailed = true; } catch (e) { mailed = false; }
      }
      return json({ ok: true, mailed });
    }

    // Statistiche di tutti (16/12/2026, Francesco): l'amministratore vede cosa fanno gli utenti
    if (path === '/admin/stats' && method === 'GET') {
      const d = Number(url.searchParams.get('days') ?? 30);
      return json(await adminStats(env, STATS_PERIODS.includes(d) ? d : 30));
    }

    // Amministrazione: i numeri di tutta BunkerPlex, i server pubblicati e i dispositivi nella rete
    if (path === '/admin/overview' && method === 'GET') {
      await ensureServerCols(env);
      await ensureDevices(env);
      const one = (sql) => env.DB.prepare(sql).first('n');
      const [users, admins, disabled, temp, sessions, active, servers, devices] = await Promise.all([
        one('SELECT COUNT(*) n FROM users'), one('SELECT COUNT(*) n FROM users WHERE admin = 1'),
        one('SELECT COUNT(*) n FROM users WHERE disabled = 1'), one('SELECT COUNT(*) n FROM users WHERE must_change = 1'),
        one('SELECT COUNT(*) n FROM sessions'), env.DB.prepare('SELECT COUNT(*) n FROM sessions WHERE last_seen > ?').bind(now() - 7 * 86400).first('n'),
        one('SELECT COUNT(*) n FROM servers'), one('SELECT COUNT(*) n FROM ts_devices')
      ]);
      const srv = (await env.DB.prepare(
        'SELECT s.user_id, u.username, s.sid, s.name, s.url, s.lan, s.friends, s.t FROM servers s JOIN users u ON u.id = s.user_id ' +
        'ORDER BY s.t DESC LIMIT 200').all()).results;
      const dev = (await env.DB.prepare(
        'SELECT d.host, d.label, d.kind, d.t, d.user_id, u.username FROM ts_devices d LEFT JOIN users u ON u.id = d.user_id ' +
        'ORDER BY d.t DESC LIMIT 200').all()).results;
      return json({
        counts: { users, admins, base: users - admins, disabled, temp, sessions, active, servers, devices },
        servers: srv.map((r) => ({ ...r, friends: !!r.friends })), devices: dev,
        services: { google: googleOn(env), tailscale: !!(env.TS_OAUTH_ID && env.TS_OAUTH_SECRET) }
      });
    }

    // Accessi (attivazioni): ogni PC, TV o telefono in cui un account e' entrato
    if (path === '/admin/sessions' && method === 'GET') {
      const uid = Number(url.searchParams.get('user') || 0);
      const rows = (await env.DB.prepare(
        'SELECT s.rowid AS id, s.user_id, u.username, s.device, s.created, s.last_seen FROM sessions s ' +
        'JOIN users u ON u.id = s.user_id ' + (uid ? 'WHERE s.user_id = ? ' : '') + 'ORDER BY s.last_seen DESC LIMIT 300'
      ).bind(...(uid ? [uid] : [])).all()).results;
      return json({ sessions: rows });
    }
    const sm2 = /^\/admin\/sessions\/(\d+)$/.exec(path);
    if (sm2 && method === 'DELETE') {
      const r = await env.DB.prepare('SELECT token_hash, user_id, device FROM sessions WHERE rowid = ?').bind(Number(sm2[1])).first();
      if (!r) fail(404, 'Accesso non trovato');
      if (r.token_hash === user.token_hash) fail(400, 'È l\'accesso che stai usando: esci dal tuo account invece');
      await env.DB.prepare('DELETE FROM sessions WHERE rowid = ?').bind(Number(sm2[1])).run();
      await userLog(env, r.user_id, 'admin', 'Accesso chiuso da ' + user.username + (r.device ? ': ' + r.device : ''));
      return json({ ok: true });
    }

    // Un server pubblicato nella rubrica (per gli amici e i PC dello stesso account)
    const sv = /^\/admin\/servers\/(\d+)\/([A-Za-z0-9_-]{1,64})$/.exec(path);
    if (sv && method === 'DELETE') {
      await env.DB.prepare('DELETE FROM servers WHERE user_id = ? AND sid = ?').bind(Number(sv[1]), sv[2]).run();
      await userLog(env, Number(sv[1]), 'admin', 'Server ' + sv[2] + ' tolto dalla rubrica da ' + user.username);
      return json({ ok: true });
    }

    // Un'amicizia (o una richiesta) tra due account
    const fv = /^\/admin\/friends\/(\d+)\/(\d+)$/.exec(path);
    if (fv && method === 'DELETE') {
      await env.DB.prepare('DELETE FROM friends WHERE a = ? AND b = ?').bind(Number(fv[1]), Number(fv[2])).run();
      return json({ ok: true });
    }

    // Un commento sotto una visione (moderazione)
    const cm = /^\/admin\/comments\/(\d+)$/.exec(path);
    if (cm && method === 'DELETE') {
      await ensureSocial(env);
      const c = await env.DB.prepare('SELECT user_id, text FROM social_comments WHERE id = ?').bind(Number(cm[1])).first();
      if (!c) fail(404, 'Commento non trovato');
      await env.DB.prepare('DELETE FROM social_comments WHERE id = ?').bind(Number(cm[1])).run();
      await userLog(env, c.user_id, 'admin', 'Commento tolto da ' + user.username + ': «' + String(c.text).slice(0, 80) + '»');
      return json({ ok: true });
    }

    const m = /^\/admin\/users\/(\d+)(\/password|\/google|\/email|\/role|\/active|\/link|\/detail|\/logout-all|\/totp)?$/.exec(path);
    if (m) {
      const id = Number(m[1]);
      const target = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(id).first();
      if (!target) fail(404, 'Account non trovato');
      // La scheda completa dell'account: chi e', da dove entra, cosa guarda, cosa fa
      if (m[2] === '/detail' && method === 'GET') return json(await adminUserDetail(env, target));
      // Esci ovunque: chiude tutti gli accessi (server, app, TV); rientra con la password
      if (m[2] === '/logout-all' && method === 'POST') {
        if (id === user.id) fail(400, 'Per te stesso usa «Esci» sui singoli accessi');
        const n = await env.DB.prepare('SELECT COUNT(*) n FROM sessions WHERE user_id = ?').bind(id).first('n');
        await env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(id).run();
        await userLog(env, id, 'admin', 'Tutti gli accessi (' + n + ') chiusi da ' + user.username);
        return json({ ok: true, closed: n });
      }
      // Verifica in due passaggi spenta (ha perso il telefono e i codici di recupero)
      if (m[2] === '/totp' && method === 'DELETE') {
        await ensureTotp(env);
        await env.DB.batch([
          env.DB.prepare('UPDATE users SET totp_on = 0, totp_secret = NULL, totp_step = 0 WHERE id = ?').bind(id),
          env.DB.prepare('DELETE FROM totp_recovery WHERE user_id = ?').bind(id),
          env.DB.prepare('DELETE FROM totp_trust WHERE user_id = ?').bind(id)
        ]);
        await userLog(env, id, 'admin', 'Verifica in due passaggi spenta da ' + user.username);
        return json({ ok: true });
      }
      // Il link di attivazione da mandare a mano (WhatsApp, messaggio...): l'invito senza email
      if (m[2] === '/link' && method === 'POST') {
        if (!target.must_change) fail(409, 'Questo account è già attivo');
        const to = target.email || target.google_email;
        if (!to) fail(409, 'Prima dai un\'email all\'account');
        return json({ link: mailLink(url.origin, 'attiva', { email: to, t: await newActivation(env, id) }) });
      }
      if (m[2] === '/email' && method === 'PUT') {
        const email = cleanEmail((await body(request)).email);
        if (email) await emailFree(env, email, id);
        await env.DB.prepare('UPDATE users SET email = ? WHERE id = ?').bind(email || null, id).run();
        await userLog(env, id, 'admin', (email ? 'Email cambiata in ' + email : 'Email tolta') + ' da ' + user.username);
        return json({ ok: true });
      }
      // Ruolo: base (guarda e gestisce le sue cose) o amministratore (gestisce tutta BunkerPlex)
      if (m[2] === '/role' && method === 'PUT') {
        const b = await body(request);
        const admin = b.role === 'admin' || b.admin === true;
        if (!admin && id === user.id) fail(400, 'Non puoi toglierti il ruolo di amministratore da solo');
        if (!admin && target.admin) {
          const n = await env.DB.prepare('SELECT COUNT(*) n FROM users WHERE admin = 1 AND disabled = 0').first('n');
          if (n <= 1) fail(409, 'Serve almeno un amministratore');
        }
        await env.DB.prepare('UPDATE users SET admin = ? WHERE id = ?').bind(admin ? 1 : 0, id).run();
        await userLog(env, id, 'admin', (admin ? 'Reso amministratore' : 'Reso base') + ' da ' + user.username);
        return json({ ok: true, role: admin ? 'admin' : 'base' });
      }
      // Attivo / disattivato: disattivato non entra piu' da nessuna parte
      if (m[2] === '/active' && method === 'PUT') {
        const on = !!(await body(request)).active;
        if (!on && id === user.id) fail(400, 'Non puoi disattivare il tuo account');
        // Gli accessi restano: i server se ne accorgono alla prossima sincronizzazione
        // (rispondono «disattivato») e lo fanno uscire; riattivato, riparte da dove era.
        await env.DB.prepare('UPDATE users SET disabled = ? WHERE id = ?').bind(on ? 0 : 1, id).run();
        await userLog(env, id, 'admin', (on ? 'Riattivato' : 'Disattivato') + ' da ' + user.username);
        return json({ ok: true, active: on });
      }
      if (m[2] === '/google' && method === 'PUT') {
        // L'email Google con cui l'account potra' entrare (si lega al primo «Entra con Google»).
        // Vuota: toglie anche il collegamento, se l'account ha comunque una password.
        const gmail = cleanEmail((await body(request)).google);
        if (!gmail && target.no_password) fail(409, 'Questo account entra solo con Google: dagli prima una password provvisoria');
        if (gmail) {
          const other = await env.DB.prepare('SELECT id FROM users WHERE google_email = ? AND id <> ?').bind(gmail, id).first();
          if (other) fail(409, 'Questa email Google è già di un altro account');
        }
        await env.DB.prepare('UPDATE users SET google_email = ?, google_sub = CASE WHEN ? = google_email THEN google_sub ELSE NULL END WHERE id = ?')
          .bind(gmail || null, gmail, id).run();
        await userLog(env, id, 'admin', (gmail ? 'Google: ' + gmail : 'Google tolto') + ' da ' + user.username);
        return json({ ok: true });
      }
      if (m[2] === '/password' && method === 'POST') {
        // Password provvisoria nuova: al prossimo accesso va cambiata; i server collegati escono
        const b = await body(request);
        await ensureReset(env);
        const pw = await passwordFields(cleanVerifier(b.verifier));
        await env.DB.batch([
          env.DB.prepare('UPDATE users SET salt = ?, hash = ?, must_change = 1, fails = 0, locked_until = 0, no_password = 0 WHERE id = ?')
            .bind(pw.salt, pw.hash, id),
          env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(id),
          env.DB.prepare('DELETE FROM reset_codes WHERE user_id = ?').bind(id)
        ]);
        // Con l'email dell'account la password provvisoria parte da sola (invito rimandato)
        const to = target.email || target.google_email;
        const plain = tempPlain(b.password);
        let mailed = false;
        if (to && plain && resetOn(env)) {
          try { await inviteMail(env, to, user.username, plain, !pendingName(target.username), url.origin, id); mailed = true; } catch (e) { mailed = false; }
        }
        await userLog(env, id, 'admin', 'Password provvisoria nuova da ' + user.username + ' (tutti gli accessi chiusi)');
        return json({ ok: true, mailed });
      }
      if (!m[2] && method === 'DELETE') {
        // Eliminazione completa: l'account e tutto quello che e' suo. Per conferma si scrive il
        // nome dell'account (un invito non ancora accettato si annulla senza).
        if (id === user.id) fail(400, 'Non puoi eliminare il tuo account');
        const invite = pendingName(target.username) && target.must_change;
        const typed = String(url.searchParams.get('confirm') || '').trim().toLowerCase();
        if (!invite && typed !== String(target.username).toLowerCase()) fail(400, 'Per confermare scrivi il nome dell\'account: ' + target.username);
        if (target.admin) {
          const n = await env.DB.prepare('SELECT COUNT(*) n FROM users WHERE admin = 1 AND disabled = 0 AND id <> ?').bind(id).first('n');
          if (n < 1) fail(409, 'È l\'ultimo amministratore: prima rendi amministratore un altro account');
        }
        const out = await deleteUserEverywhere(env, target);
        await userLog(env, user.id, 'admin', (invite ? 'Invito annullato: ' + (target.email || target.username)
          : 'Account eliminato: ' + target.username + (out.servers ? ' (' + out.servers + ' server scollegati)' : '')));
        return json({ ok: true, ...out });
      }
    }
  }

  fail(404, 'Non trovato');
}

// ------------------------------------------------------------ scheda e eliminazione account (Plancia)

async function tableSet(env) {
  const r = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
  return new Set(r.results.map((x) => x.name));
}

// Tutto di un account in una risposta, per la Plancia. Si leggono solo le tabelle che
// esistono (alcune nascono alla prima volta che serve la loro funzione): niente da creare.
async function adminUserDetail(env, u) {
  await ensureUserLog(env);
  let have = await tableSet(env);
  if (have.has('requests') && !have.has('request_takers')) { await ensureRequests(env); have = await tableSet(env); }
  const id = u.id;
  const rows = async (table, sql, ...args) => (have.has(table) ? (await env.DB.prepare(sql).bind(...args).all()).results : []);
  const one = async (table, sql, ...args) => (have.has(table) ? await env.DB.prepare(sql).bind(...args).first() : null);
  const parse = (t) => { try { return JSON.parse(t); } catch (e) { return null; } };

  const [log, sessions, profiles, owned, published, devices, pushDevs, castTvs, samsung, activity, totals, recent,
    stateN, pstateN, lists, reqOut, reqIn, likesGiven, likesGot, comments, commentsGot, notices, backups, prof, totp] = await Promise.all([
    rows('user_log', 'SELECT id, t, ev, detail, ip, place FROM user_log WHERE user_id = ? ORDER BY id DESC LIMIT 300', id),
    rows('sessions', 'SELECT rowid AS id, * FROM sessions WHERE user_id = ? ORDER BY last_seen DESC', id),
    rows('profiles', 'SELECT id, name, main, created FROM profiles WHERE user_id = ? ORDER BY main DESC, id', id),
    rows('server_creds', 'SELECT * FROM server_creds WHERE owner_id = ? ORDER BY last_seen DESC', id),
    rows('servers', 'SELECT sid, name, url, lan, friends, t FROM servers WHERE user_id = ? ORDER BY t DESC', id),
    rows('ts_devices', 'SELECT host, label, kind, t FROM ts_devices WHERE user_id = ? ORDER BY t DESC', id),
    rows('notice_devices', 'SELECT label, kind, created, last_seen FROM notice_devices WHERE user_id = ? ORDER BY last_seen DESC', id),
    rows('cast_tvs', 'SELECT name, t FROM cast_tvs WHERE user_id = ? ORDER BY t DESC', id),
    rows('samsung_tvs', 'SELECT model, name, t FROM samsung_tvs WHERE user_id = ? ORDER BY t DESC', id),
    rows('activity', 'SELECT a.sid, a.data, a.t, c.name FROM activity a LEFT JOIN server_creds c ON c.sid = a.sid WHERE a.user_id = ? ORDER BY a.t DESC', id),
    one('watch_log', "SELECT COALESCE(SUM(secs), 0) secs, COUNT(DISTINCT CASE WHEN done = 1 AND kind = 'movie' THEN k END) movies, " +
      "COUNT(DISTINCT CASE WHEN done = 1 AND kind = 'episode' THEN k END) episodes, MIN(day) first, MAX(day) last FROM watch_log WHERE user_id = ?", id),
    rows('watch_log', 'SELECT day, hour, k, kind, title, show, season, episode, secs, done FROM watch_log WHERE user_id = ? ' +
      'ORDER BY day DESC, hour DESC LIMIT 150', id),
    one('state', 'SELECT COUNT(*) items, SUM(CASE WHEN w = 1 THEN 1 ELSE 0 END) seen, SUM(CASE WHEN fav > 0 THEN 1 ELSE 0 END) fav, ' +
      'SUM(CASE WHEN pos > 0 AND w = 0 THEN 1 ELSE 0 END) started FROM state WHERE user_id = ?', id),
    one('pstate', 'SELECT COUNT(*) items FROM pstate WHERE user_id = ?', id),
    rows('lists', 'SELECT l.id, l.name, l.pid, l.updated, (SELECT COUNT(*) FROM list_items i WHERE i.list_id = l.id) n FROM lists l ' +
      'WHERE l.user_id = ? ORDER BY l.updated DESC', id),
    rows('requests', 'SELECT r.id, r.k, r.state, r.created, r.t, u.username who, ti.title FROM requests r LEFT JOIN users u ON u.id = r.by_id ' +
      'LEFT JOIN titles ti ON ti.k = r.k WHERE r.from_id = ? ORDER BY r.created DESC LIMIT 100', id),
    rows('request_takers', 'SELECT r.id, r.k, r.state, r.created, r.t, u.username who, ti.title FROM request_takers x JOIN requests r ON r.id = x.rid ' +
      'LEFT JOIN users u ON u.id = r.from_id LEFT JOIN titles ti ON ti.k = r.k WHERE x.user_id = ? ORDER BY r.created DESC LIMIT 100', id),
    one('social_likes', 'SELECT COUNT(*) n FROM social_likes WHERE user_id = ?', id),
    one('social_likes', 'SELECT COUNT(*) n FROM social_likes WHERE owner_id = ? AND user_id <> ?', id, id),
    rows('social_comments', 'SELECT c.id, c.ev, c.text, c.t, u.username owner FROM social_comments c LEFT JOIN users u ON u.id = c.owner_id ' +
      'WHERE c.user_id = ? ORDER BY c.t DESC LIMIT 100', id),
    one('social_comments', 'SELECT COUNT(*) n FROM social_comments WHERE owner_id = ? AND user_id <> ?', id, id),
    rows('notices', 'SELECT kind, title, body, t FROM notices WHERE user_id = ? ORDER BY id DESC LIMIT 60', id),
    one('backups', 'SELECT COUNT(*) n, COALESCE(SUM(size), 0) size, MAX(t) last FROM backups WHERE owner_id = ?', id),
    one('user_profiles', 'SELECT bio, av, (avatar IS NOT NULL) has_avatar FROM user_profiles WHERE user_id = ?', id),
    one('totp_trust', 'SELECT COUNT(*) n FROM totp_trust WHERE user_id = ? AND exp > ?', id, now())
  ]);
  const health = owned.length && have.has('server_health')
    ? (await env.DB.prepare('SELECT sid, up_since, disks, disk_low FROM server_health WHERE sid IN (' + owned.map(() => '?').join(',') + ')')
      .bind(...owned.map((c) => c.sid)).all()).results : [];
  const pubBySid = new Map(published.map((p) => [p.sid, p]));
  return {
    user: {
      id, username: u.username, email: u.email || '', google: u.google_email || '', google_linked: !!u.google_sub,
      admin: !!u.admin, disabled: !!u.disabled, must_change: !!u.must_change, invited: pendingName(u.username),
      created: u.created, no_password: !!u.no_password, totp: !!u.totp_on, totp_trusted: totp ? totp.n : 0,
      share_activity: u.share_activity !== 0, fails: u.fails || 0, locked_until: u.locked_until > now() ? u.locked_until : 0,
      bio: prof ? prof.bio || '' : '', avatar: prof && prof.has_avatar ? '/avatars/' + id + '.jpg?v=' + Math.round(prof.av || 0) : ''
    },
    log,
    sessions: sessions.map((x) => ({ id: x.id, device: x.device || '', kind: x.kind || '', created: x.created, last_seen: x.last_seen })),
    profiles,
    servers: owned.map((c) => {
      const p = pubBySid.get(c.sid) || {};
      const h = health.find((x) => x.sid === c.sid) || {};
      return { sid: c.sid, name: c.name || p.name || c.sid, version: c.build || c.version || '', created: c.created, last_seen: c.last_seen,
        online: now() - (c.last_seen || 0) < ONLINE_SECONDS, url: p.url || '', lan: p.lan || '', shared: p.sid ? !!p.friends : null,
        disk_low: h.disk_low || '' };
    }),
    published: published.filter((p) => !owned.some((c) => c.sid === p.sid)).map((p) => ({ ...p, friends: !!p.friends })),
    devices: {
      network: devices, push: pushDevs, cast: castTvs, samsung
    },
    watching: activity.map((a) => ({ server: a.name || a.sid, t: a.t, items: parse(a.data) || [] })).filter((a) => a.items.length),
    watch: {
      secs: totals ? Math.round(totals.secs) : 0, movies: totals ? totals.movies : 0, episodes: totals ? totals.episodes : 0,
      first: totals ? totals.first : null, last: totals ? totals.last : null, recent
    },
    library: {
      items: stateN ? stateN.items || 0 : 0, seen: stateN ? stateN.seen || 0 : 0, watchlist: stateN ? stateN.fav || 0 : 0,
      started: stateN ? stateN.started || 0 : 0, profile_items: pstateN ? pstateN.items : 0, lists
    },
    requests: { sent: reqOut, received: reqIn },
    social: { likes_given: likesGiven ? likesGiven.n : 0, likes_received: likesGot ? likesGot.n : 0, comments, comments_received: commentsGot ? commentsGot.n : 0 },
    notices,
    backups: backups || { n: 0, size: 0, last: null }
  };
}

// Elimina un account e tutto quello che e' suo. I suoi server si scollegano come quando si
// cedono: tornano alla pagina di adozione e chi e' davanti al PC li puo' adottare (i video
// restano dove sono). I dispositivi nella rete Tailscale di BunkerPlex escono.
async function deleteUserEverywhere(env, u) {
  const id = u.id;
  const have = await tableSet(env);
  const sids = have.has('server_creds')
    ? (await env.DB.prepare('SELECT sid FROM server_creds WHERE owner_id = ?').bind(id).all()).results.map((r) => r.sid) : [];
  for (const sid of sids) await dropServerDns(env, sid).catch(() => null);
  if (have.has('ts_devices') && env.TS_OAUTH_ID && env.TS_OAUTH_SECRET) {
    try {
      const ts = await tsAccess(env);
      for (const d of (await userDevices(env, ts, id)) || []) await tsDeleteDevice(ts, d).catch(() => null);
    } catch (e) { /* Tailscale non risponde: i dispositivi escono da soli quando restano spenti */ }
  }
  const st = [];
  const del = (table, where, ...args) => { if (have.has(table)) st.push(env.DB.prepare('DELETE FROM ' + table + ' WHERE ' + where).bind(...args)); };
  for (const sid of sids) {
    del('activity', 'sid = ?', sid);
    del('catalogs', 'sid = ?', sid);
    del('server_look', 'sid = ?', sid);
    del('server_health', 'sid = ?', sid);
    del('cert_orders', 'sid = ?', sid);
    del('server_releases', 'sid = ?', sid);
    del('claims', 'sid = ?', sid);
    del('servers', 'sid = ?', sid);
    if (have.has('server_released')) st.push(env.DB.prepare('INSERT OR REPLACE INTO server_released(sid, at) VALUES(?, ?)').bind(sid, now()));
  }
  del('server_creds', 'owner_id = ?', id);
  del('backup_parts', 'backup_id IN (SELECT id FROM backups WHERE owner_id = ?)', id);
  del('backups', 'owner_id = ?', id);
  del('list_items', 'list_id IN (SELECT id FROM lists WHERE user_id = ?)', id);
  del('party_members', 'code IN (SELECT code FROM parties WHERE owner = ?) OR user_id = ?', id, id);
  del('party_invites', 'code IN (SELECT code FROM parties WHERE owner = ?) OR user_id = ?', id, id);
  del('parties', 'owner = ?', id);
  for (const t of ['activations', 'magic_links', 'notices', 'notice_devices', 'notice_prefs', 'notice_seen', 'sessions', 'settings',
    'state', 'pstate', 'watch_log', 'watch_alerts', 'lists', 'profiles', 'claims', 'servers', 'reset_codes', 'totp_recovery',
    'login_2fa', 'totp_trust', 'tv_links', 'google_flows', 'activity', 'user_profiles', 'cast_tvs', 'cast_cmds', 'samsung_tvs',
    'ts_devices', 'server_releases', 'user_log']) del(t, 'user_id = ?', id);
  del('request_takers', 'user_id = ? OR rid IN (SELECT id FROM requests WHERE from_id = ?)', id, id);
  del('requests', 'from_id = ? OR to_id = ?', id, id);
  del('friends', 'a = ? OR b = ?', id, id);
  del('tickets', 'from_user = ? OR to_user = ?', id, id);
  del('social_likes', 'user_id = ? OR owner_id = ?', id, id);
  del('social_comments', 'user_id = ? OR owner_id = ?', id, id);
  if (have.has('notices')) st.push(env.DB.prepare('UPDATE notices SET from_user = NULL WHERE from_user = ?').bind(id));
  st.push(env.DB.prepare('DELETE FROM users WHERE id = ?').bind(id));
  await env.DB.batch(st);
  return { servers: sids.length };
}

// ------------------------------------------------------------ aggiornamenti
//
// Il repository e' privato: i server BunkerPlex che non hanno un token GitHub
// chiedono qui le stesse cose che chiederebbero a api.github.com/repos/<repo>/.
// Passano solo le letture che servono agli aggiornamenti. Pacchetti e allegati
// non transitano dal Worker: si rimanda all'indirizzo firmato di GitHub.

const GH_PATHS = [
  /^commits\/[A-Za-z0-9._-]{1,100}$/,
  /^compare\/[A-Za-z0-9._-]{1,100}\.\.\.[A-Za-z0-9._-]{1,100}$/,
  /^tags$/,
  /^releases\/tags\/[A-Za-z0-9._-]{1,100}$/,
  /^releases\/assets\/\d{1,15}$/,
  /^zipball\/[0-9a-f]{40}$/
];
const GH_ACCEPT = ['application/vnd.github+json', 'application/vnd.github.sha', 'application/octet-stream'];

function ghRequest(env, path, accept) {
  const repo = env.GITHUB_REPO || 'xFra96/bunkerplex';
  const headers = { 'Accept': accept, 'User-Agent': 'bunkerplex-account', 'X-GitHub-Api-Version': '2022-11-28' };
  if (env.GITHUB_TOKEN) headers['Authorization'] = 'Bearer ' + env.GITHUB_TOKEN;
  return fetch(`https://api.github.com/repos/${repo}/${path}`, { headers, redirect: 'manual' });
}

async function ghPass(r) {
  if ([301, 302, 303, 307, 308].includes(r.status)) {
    const where = r.headers.get('Location') || '';
    if (!/^https:\/\//.test(where)) return json({ detail: 'Risposta di GitHub non valida' }, 502);
    return new Response(null, { status: 302, headers: { 'Location': where, 'Cache-Control': 'no-store' } });
  }
  const headers = { 'Content-Type': r.headers.get('Content-Type') || 'application/json', 'Cache-Control': 'no-store' };
  return new Response(r.body, { status: r.status, headers });
}

async function updates(request, env, url) {
  const path = url.pathname.slice('/aggiornamenti/'.length);
  if (!GH_PATHS.some((re) => re.test(path))) fail(404, 'Non trovato');
  let query = '';
  if (path === 'tags') {
    const q = new URLSearchParams();
    for (const k of ['per_page', 'page']) {
      const v = url.searchParams.get(k);
      if (v && /^\d{1,3}$/.test(v)) q.set(k, v);
    }
    query = q.toString() ? '?' + q : '';
  }
  const want = (request.headers.get('Accept') || '').split(',')[0].trim();
  const accept = GH_ACCEPT.includes(want) ? want : GH_ACCEPT[0];
  return ghPass(await ghRequest(env, path + query, accept));
}

// ---- Aggiornamento dell'app Android: avviso a tutti i telefoni
//
// Appena esce una release app-vX.Y, .github/workflows/app-android.yml chiama
// POST /app-update (e ogni ora il cron riprova, se quella chiamata e' andata persa):
// qui si manda un messaggio FCM al topic "app-update", a cui ogni app per telefono e
// tablet si iscrive da sola. L'app confronta il numero con quello installato e mostra
// «Aggiornamento di BunkerPlex disponibile» (app/android/app/.../AppUpdates.kt).
// Il topic e' uguale per tutti e la versione la dice GitHub, non chi chiama: per
// questo la chiamata non chiede credenziali. Una volta per versione (kv 'app_update').

const APP_TOPIC = 'app-update';
const APP_PREFIX = 'app-v';
const APP_PING_SECONDS = 20;     // POST /app-update: al massimo un giro su GitHub ogni 20 s

function appVersion(tag) {
  if (!tag.startsWith(APP_PREFIX)) return null;
  const parts = tag.slice(APP_PREFIX.length).split('.');
  if (!parts.length || parts.length > 3 || !parts.every((p) => /^\d{1,6}$/.test(p))) return null;
  const n = parts.map(Number);
  while (n.length < 3) n.push(0);
  return n;
}

const versionCmp = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

// L'ultima release pubblicata dell'app: { tag, name, code } (code da BunkerPlex.json), o null
async function latestApp(env) {
  const r = await ghRequest(env, 'git/matching-refs/tags/' + APP_PREFIX, GH_ACCEPT[0]);
  if (!r.ok) return null;
  const refs = await r.json().catch(() => []);
  const tags = (Array.isArray(refs) ? refs : [])
    .map((x) => String((x && x.ref) || '').replace(/^refs\/tags\//, ''))
    .map((tag) => ({ tag, v: appVersion(tag) }))
    .filter((x) => x.v)
    .sort((a, b) => versionCmp(b.v, a.v));
  for (const { tag } of tags.slice(0, 3)) {
    const rr = await ghRequest(env, 'releases/tags/' + tag, GH_ACCEPT[0]);
    if (!rr.ok) continue;
    const rel = await rr.json().catch(() => ({}));
    if (rel.draft || rel.prerelease) continue;
    const assets = rel.assets || [];
    const meta = assets.find((a) => a.name === 'BunkerPlex.json');
    if (!meta || !assets.some((a) => a.name === 'BunkerPlex.apk')) continue;   // allegati non ancora caricati
    let res = await ghRequest(env, 'releases/assets/' + meta.id, 'application/octet-stream');
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const where = res.headers.get('Location') || '';
      if (!/^https:\/\//.test(where)) continue;
      res = await fetch(where);
    }
    if (!res.ok) continue;
    const info = await res.json().catch(() => ({}));
    const code = Number(info.code);
    if (!Number.isSafeInteger(code) || code <= 0) continue;
    return { tag, name: cleanText(info.version || tag.slice(APP_PREFIX.length), 20), code };
  }
  return null;
}

async function kvGet(env, k) {
  return env.DB.prepare('SELECT v FROM kv WHERE k = ?').bind(k).first('v');
}

async function kvSet(env, k, v) {
  await env.DB.prepare('INSERT INTO kv(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').bind(k, String(v)).run();
}

// Un messaggio "data" ad alta priorita' a tutti gli iscritti a un topic (stato HTTP di FCM)
async function sendFcmTopic(env, sa, topic, payload) {
  const data = {};
  for (const [k, v] of Object.entries(payload)) if (v != null) data[k] = String(v);
  const send = async () => fetch('https://fcm.googleapis.com/v1/projects/' + encodeURIComponent(sa.project_id) + '/messages:send', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + await fcmAccessToken(env, sa), 'Content-Type': 'application/json' },
    // Telefono spento o senza rete: FCM lo consegna appena torna, entro una settimana
    body: JSON.stringify({ message: { topic, data, android: { priority: 'high', ttl: '604800s' } } })
  });
  let res = await send();
  if (res.status === 401) {
    fcmAuth = null;
    res = await send();
  }
  return res.status;
}

// ---- Salute dei server: un avviso al proprietario quando il server non si fa piu'
// sentire, quando torna e quando un suo disco e' quasi pieno.
// Spento: il cron ogni 10 minuti guarda l'ultima presenza (il server la manda ogni
// ~3 minuti). Si avvisa una volta per spegnimento, e solo per i server che erano
// accesi di continuo da almeno ALWAYS_ON: chi spegne il PC la sera non riceve nulla.
// Dischi: il server manda nella presenza lo spazio dei dischi che usa (disks); un
// disco avvisa una volta quando scende sotto la soglia, e di nuovo solo dopo essere
// tornato sopra quella di «a posto» (cosi' non avvisa a ogni oscillazione).
const HEALTH_CRON = '*/10 * * * *';
const DOWN_AFTER = 20 * 60;        // senza presenza da 20 minuti: non risponde
const ALWAYS_ON = 6 * 3600;        // acceso di continuo da almeno 6 ore prima di tacere
const DOWN_FORGET = 2 * 86400;     // spento da piu' di 2 giorni: non si avvisa piu'
const GB = 1e9;
const diskLow = (d) => d.free < 10 * GB || d.free * 100 < d.total * 5;      // sotto 10 GB o il 5%
const diskOk = (d) => d.free >= 15 * GB && d.free * 100 >= d.total * 8;     // sopra 15 GB e l'8%

let healthTable = false;
async function ensureHealth(env) {
  if (healthTable) return;
  // up_since: acceso di continuo da; down_sent: avviso «non risponde» mandato (0 = no);
  // disks: l'ultimo resoconto dei dischi; disk_low: i dischi gia' segnalati quasi pieni
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS server_health(sid TEXT PRIMARY KEY, up_since REAL, ' +
    'down_sent REAL NOT NULL DEFAULT 0, disks TEXT, disk_low TEXT)').run();
  healthTable = true;
}

function cleanDisks(raw) {
  if (!Array.isArray(raw)) return null;
  return raw.slice(0, 12).map((d) => ({ name: cleanText(d && d.name, 40), free: Number(d && d.free), total: Number(d && d.total) }))
    .filter((d) => d.name && Number.isFinite(d.free) && Number.isFinite(d.total) && d.total > 0 && d.free >= 0 && d.free <= d.total);
}

function sizeText(b) {
  return (b >= 1e12 ? (b / 1e12).toFixed(1) + ' TB' : Math.round(b / GB) + ' GB').replace('.', ',');
}

function spanText(s) {
  if (s < 90 * 60) return Math.max(1, Math.round(s / 60)) + ' minuti';
  if (s < 48 * 3600) { const h = Math.round(s / 3600); return h === 1 ? "un'ora" : h + ' ore'; }
  return Math.round(s / 86400) + ' giorni';
}

// A ogni presenza: da quando e' acceso, se torna dopo un avviso, i dischi
async function serverHealth(env, srv, name, rawDisks) {
  await ensureHealth(env);
  const t = now();
  const prev = srv.last_seen || 0;
  const h = await env.DB.prepare('SELECT up_since, down_sent, disk_low FROM server_health WHERE sid = ?').bind(srv.sid).first();
  const upSince = !h || h.up_since == null || t - prev > DOWN_AFTER ? t : h.up_since;
  const label = name || 'Il tuo server';
  const alerts = [];
  if (h && h.down_sent && h.down_sent > prev) {
    alerts.push([label + ' è di nuovo acceso', 'Risponde di nuovo dopo ' + spanText(t - prev) + ' di silenzio.']);
  }
  let low = [];
  try { low = JSON.parse((h && h.disk_low) || '[]'); } catch (e) { low = []; }
  const disks = cleanDisks(rawDisks);
  if (disks) {
    const next = [];
    for (const d of disks) {
      const was = low.includes(d.name);
      if (!diskLow(d) && (!was || diskOk(d))) continue;
      next.push(d.name);
      if (!was) {
        alerts.push([label + ': disco ' + d.name + ' quasi pieno',
          'Restano ' + sizeText(d.free) + ' liberi su ' + sizeText(d.total) + '. Fai un po\' di spazio per non avere problemi.']);
      }
    }
    low = next;
  }
  await env.DB.prepare('INSERT INTO server_health(sid, up_since, down_sent, disks, disk_low) VALUES(?,?,0,?,?) ' +
    'ON CONFLICT(sid) DO UPDATE SET up_since = excluded.up_since, down_sent = 0, ' +
    'disks = COALESCE(excluded.disks, server_health.disks), disk_low = excluded.disk_low')
    .bind(srv.sid, upSince, disks ? JSON.stringify(disks) : null, JSON.stringify(low)).run();
  for (const [title, text] of alerts) await notifySafe(env, srv.owner_id, 'health', title, text, null, '#/server');
}

// Ogni 10 minuti: i server accesi di continuo che non si fanno piu' sentire
async function checkServers(env) {
  await ensureHealth(env);
  await ensureCreds(env);
  const t = now();
  const rows = (await env.DB.prepare('SELECT c.sid, c.owner_id, c.name, c.last_seen FROM server_creds c ' +
    'JOIN server_health h ON h.sid = c.sid WHERE c.last_seen > ? AND c.last_seen < ? AND h.down_sent < c.last_seen ' +
    'AND h.up_since IS NOT NULL AND c.last_seen - h.up_since >= ? LIMIT 200')
    .bind(t - DOWN_FORGET, t - DOWN_AFTER, ALWAYS_ON).all()).results;
  let sent = 0;
  for (const r of rows) {
    // Prima si segna, poi si avvisa: due giri insieme non mandano due notifiche
    const claim = await env.DB.prepare('UPDATE server_health SET down_sent = ? WHERE sid = ? AND down_sent < ?')
      .bind(t, r.sid, r.last_seen).run();
    if (!claim.meta.changes) continue;
    await notifySafe(env, r.owner_id, 'health', (r.name || 'Il tuo server') + ' non risponde',
      'Non si fa sentire da ' + spanText(t - r.last_seen) + ': forse il PC è spento o senza internet, o Docker si è fermato.', null, '#/server');
    sent++;
  }
  return sent;
}

async function announceApp(env) {
  const sa = fcmAccount(env);
  if (!sa) return { sent: false, reason: 'FCM non configurato' };
  await ensureNotices(env);
  const at = Number(await kvGet(env, 'app_update_at')) || 0;
  if (now() - at < APP_PING_SECONDS) return { sent: false, reason: 'Riprova tra poco' };
  await kvSet(env, 'app_update_at', now());
  const latest = await latestApp(env);
  if (!latest) return { sent: false, reason: "Nessuna release dell'app su GitHub" };
  // La versione si prende prima di spedire: due chiamate insieme non mandano due notifiche
  const before = await kvGet(env, 'app_update');
  if (latest.code <= (Number(before) || 0)) return { sent: false, version: latest.name, code: latest.code };
  const claim = before == null
    ? await env.DB.prepare("INSERT OR IGNORE INTO kv(k, v) VALUES('app_update', ?)").bind(String(latest.code)).run()
    : await env.DB.prepare("UPDATE kv SET v = ? WHERE k = 'app_update' AND v = ?").bind(String(latest.code), before).run();
  if (!claim.meta.changes) return { sent: false, version: latest.name, code: latest.code };
  const status = await sendFcmTopic(env, sa, APP_TOPIC, {
    kind: 'app_update', code: latest.code, name: latest.name,
    title: 'App Android BunkerPlex: aggiornamento disponibile',
    body: `È uscita la versione ${latest.name} dell'app per telefono e tablet. Tocca per aggiornarla.`
  }).catch(() => 502);
  if (status !== 200) {
    // Si riprova alla prossima chiamata (o al prossimo giro del cron)
    if (before == null) await env.DB.prepare("DELETE FROM kv WHERE k = 'app_update'").run();
    else await kvSet(env, 'app_update', before);
    return { sent: false, reason: 'FCM ha risposto ' + status };
  }
  return { sent: true, version: latest.name, code: latest.code };
}

// Link da dare a chi installa BunkerPlex la prima volta: l'ultimo BunkerPlex.zip.
// GET /app: l'APK piu' nuovo della linea app-v (il redirect di GitHub, come /scarica)
async function appDownload(env) {
  const r = await ghRequest(env, 'git/matching-refs/tags/' + APP_PREFIX, GH_ACCEPT[0]);
  if (!r.ok) fail(502, 'App non disponibile, riprova tra poco');
  const refs = await r.json().catch(() => []);
  const tags = (Array.isArray(refs) ? refs : [])
    .map((x) => String((x && x.ref) || '').replace(/^refs\/tags\//, ''))
    .map((tag) => ({ tag, v: appVersion(tag) }))
    .filter((x) => x.v)
    .sort((a, b) => versionCmp(b.v, a.v));
  for (const { tag } of tags.slice(0, 3)) {
    const rr = await ghRequest(env, 'releases/tags/' + tag, GH_ACCEPT[0]);
    if (!rr.ok) continue;
    const rel = await rr.json().catch(() => ({}));
    if (rel.draft || rel.prerelease) continue;
    const apk = (rel.assets || []).find((x) => x.name === 'BunkerPlex.apk');
    if (!apk) continue;   // allegati non ancora caricati
    return ghPass(await ghRequest(env, 'releases/assets/' + apk.id, 'application/octet-stream'));
  }
  fail(404, 'App non disponibile, riprova tra poco');
}

async function download(env) {
  const r = await ghRequest(env, 'releases/latest', GH_ACCEPT[0]);
  if (!r.ok) fail(502, 'Pacchetto non disponibile, riprova tra poco');
  const rel = await r.json();
  const asset = (rel.assets || []).find((a) => a.name === 'BunkerPlex.zip');
  if (!asset) fail(404, 'Pacchetto non disponibile, riprova tra poco');
  return ghPass(await ghRequest(env, `releases/assets/${asset.id}`, 'application/octet-stream'));
}
