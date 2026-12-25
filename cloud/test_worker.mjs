// Prove del servizio account con un database D1 finto (SQLite di Node).
// Avvio: node --test cloud/test_worker.mjs   (Node 22.5 o piu' recente)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash, createHmac, createPublicKey, createSign, generateKeyPairSync, verify } from 'node:crypto';

const here = dirname(fileURLToPath(import.meta.url));
// Il Worker e' un modulo ES in un file .js: se ne fa una copia .mjs da importare
const copy = join(mkdtempSync(join(tmpdir(), 'bpw-')), 'worker.mjs');
writeFileSync(copy, readFileSync(join(here, 'worker.js')));
const worker = (await import(pathToFileURL(copy).href)).default;

// D1 finto: prepare/bind/first/all/run e batch, sopra node:sqlite
function fakeD1() {
  const db = new DatabaseSync(':memory:');
  // le migrazioni in ordine, come le applica wrangler su D1
  for (const f of readdirSync(join(here, 'migrations')).filter((n) => n.endsWith('.sql')).sort()) {
    db.exec(readFileSync(join(here, 'migrations', f), 'utf8'));
  }
  const d1 = { raw: db, trips: 0 };      // trips: quante volte si va al database (un batch e' un viaggio solo)
  // I limiti di D1 che SQLite da solo non ha: oltre, la domanda fallisce
  const stmt = (sql, args = []) => ({
    reads: /^SELECT|RETURNING/.test(sql),
    bind: (...a) => {
      if (a.length > 100) throw new Error('too many SQL variables');
      if (a.some((x) => x === undefined)) throw new Error('D1_TYPE_ERROR: Type \'undefined\' not supported');
      return stmt(sql, a);
    },
    first: async (col) => {
      d1.trips++;
      const r = db.prepare(sql).get(...args);
      if (!r) return null;
      return col ? r[col] : { ...r };
    },
    all: async () => {
      d1.trips++;
      return { results: db.prepare(sql).all(...args).map((r) => ({ ...r })) };
    },
    run: async () => {
      d1.trips++;
      const r = db.prepare(sql).run(...args);
      return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    }
  });
  return Object.assign(d1, {
    prepare: (sql) => stmt(sql),
    batch: async (list) => {
      const out = [], before = d1.trips;
      for (const s of list) out.push(await (s.reads ? s.all() : s.run()));
      d1.trips = before + 1;
      return out;
    }
  });
}

const sha = (t) => createHash('sha256').update(t).digest('hex');
const VER = 'a'.repeat(64);

function setup() {
  const env = { DB: fakeD1(), SETUP_KEY: 'k' };
  const call = async (method, path, body, token, ip, device) => {
    const headers = { 'Content-Type': 'application/json' };
    if (ip) headers['CF-Connecting-IP'] = ip;
    if (device) headers['X-Device'] = device;
    if (token) headers.Authorization = 'Bearer ' + token;
    const work = [];
    const res = await worker.fetch(new Request('https://acc.test' + path,
      { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, { waitUntil: (p) => work.push(p) });
    await Promise.all(work);          // quello che il servizio finisce dopo aver risposto
    const ct = res.headers.get('Content-Type') || '';
    return { status: res.status, to: res.headers.get('Location'), body: ct.includes('json') ? await res.json() : await res.arrayBuffer() };
  };
  const addUser = (name) => {
    const salt = 'ab'.repeat(8);
    env.DB.raw.prepare('INSERT INTO users(username, salt, hash, must_change, created) VALUES(?,?,?,0,0)')
      .run(name, salt, sha(salt + VER));
    return Number(env.DB.raw.prepare('SELECT id FROM users WHERE username = ?').get(name).id);
  };
  const login = async (name, kind, device = name + '-dev') =>
    (await call('POST', '/login', { username: name, verifier: VER, device, kind })).body.token;
  // Un server gia' noto all'account (registrato prima dei codici di collegamento):
  // puo' ancora prendere la credenziale con il gettone del proprietario
  const known = (uid, sid = SID) => env.DB.raw.prepare("INSERT OR IGNORE INTO servers(user_id, sid, name, url, pin, t) VALUES(?, ?, 'PC', '', '', 0)").run(uid, sid);
  return { env, call, addUser, login, known };
}

async function twoFriends() {
  const t = setup();
  const anna = t.addUser('anna');
  const bob = t.addUser('bob');
  t.env.DB.raw.prepare("INSERT INTO friends(a, b, status, t) VALUES(?, ?, 'ok', 0)").run(anna, bob);
  t.known(anna);
  return { ...t, anna, bob };
}

const SID = '1234abcd';
const PIN = 'c'.repeat(64);

test('un server prende la credenziale, manda la presenza e compare in GET /servers', async () => {
  const t = await twoFriends();
  const annaPc = await t.login('anna', 'server', 'PC di Anna');
  const claim = await t.call('POST', `/servers/${SID}/claim`, { name: 'PC Anna' }, annaPc);
  assert.equal(claim.status, 200);
  assert.match(claim.body.credential, /^s_1234abcd_[0-9a-f]{64}$/);
  const cred = claim.body.credential;

  const hb = await t.call('POST', '/server/heartbeat',
    { name: 'PC Anna', lan: 'http://192.168.1.5:32500', friends: true,
      release: '3.42.1', commit: '50346bb53e58' }, cred);
  assert.equal(hb.status, 200);
  assert.equal(hb.body.owner.username, 'anna');

  const mine = await t.call('GET', '/servers', undefined, await t.login('anna', 'pwa'));
  assert.equal(mine.status, 200);
  assert.equal(mine.body.servers.length, 1);
  const s = mine.body.servers[0];
  assert.deepEqual([s.sid, s.role, s.online, s.addresses.lan], [SID, 'owner', true, 'http://192.168.1.5:32500']);
  assert.equal(s.build, '3.42.1 50346bb53e58');
  // Valori strani non passano
  await t.call('POST', '/server/heartbeat', { name: 'PC Anna', lan: 'http://192.168.1.5:32500', friends: true, release: '<x>', commit: 'zz' }, cred);
  assert.equal((await t.call('GET', '/servers', undefined, await t.login('anna', 'pwa'))).body.servers[0].build, '');

  const theirs = await t.call('GET', '/servers', undefined, await t.login('bob', 'pwa'));
  const f = theirs.body.servers[0];
  assert.deepEqual([f.sid, f.role, f.owner.username, f.addresses.lan], [SID, 'friend', 'anna', '']);

  // Le app di prima leggono ancora GET /friends
  const old = await t.call('GET', '/friends', undefined, await t.login('bob', 'app'));
  assert.equal(old.body.friends[0].servers[0].sid, SID);
});

test('alla presenza il servizio dice cosa e\' cambiato: il server rilegge solo quello', async () => {
  const t = await twoFriends();
  const anna = await t.login('anna', 'pwa'), bob = await t.login('bob', 'pwa');
  const cred = (await t.call('POST', `/servers/${SID}/claim`, {}, await t.login('anna', 'server'))).body.credential;
  const news = async () => (await t.call('POST', '/server/heartbeat', { name: 'PC', friends: true, guests: [t.bob, 9999, 'x'] }, cred)).body.news;
  let old = await news();
  assert.deepEqual([old.state, old.off, old.profiles], [{ [t.anna]: 0, [t.bob]: 0 }, [9999], {}]);
  assert.deepEqual(await news(), old);
  // Visti: del proprietario, di un ospite, di un profilo. Il segno dell'account resta quello
  const seen = async (path, tok) => (await t.call('POST', path, { rows: [{ k: 'm550', pos: 0, w: 1, fav: 0, lp: 5, t: Date.now() / 1000 }] }, tok)).body.rev;
  const r1 = await seen('/state', anna), r2 = await seen('/state', bob);
  let now = await news();
  assert.deepEqual([now.state, now.account], [{ [t.anna]: r1, [t.bob]: r2 }, old.account]);
  // Un profilo nuovo, un'impostazione, un avviso: cambia il segno
  const leo = (await t.call('POST', '/profiles', { name: 'Leo' }, anna)).body.profile;
  old = now; now = await news();
  assert.notEqual(now.account, old.account);
  assert.deepEqual(now.profiles, { [leo.id]: 0 });
  const r3 = await seen('/state?profile=' + leo.id, anna);
  old = now; now = await news();
  assert.deepEqual([now.account, now.profiles], [old.account, { [leo.id]: r3 }]);
  await t.call('PUT', '/settings', { data: { langs: { v: 1, t: 5 } } }, anna);
  old = now; now = await news();
  assert.notEqual(now.account, old.account);
  // ... anche da un dispositivo con l'orologio indietro
  await t.call('PUT', '/settings', { data: { altra: { v: 1, t: 3 } } }, anna);
  old = now; now = await news();
  assert.notEqual(now.account, old.account);
  await t.call('POST', '/notices', { kind: 'titles', title: 'Nuovo' }, anna);
  old = now; now = await news();
  assert.notEqual(now.account, old.account);
  await t.call('POST', '/notices/read', { all: true }, anna);
  old = now; now = await news();
  assert.notEqual(now.account, old.account);
  assert.deepEqual(await news(), now);
  // Un account disattivato esce da ogni server: gli ospiti lo si dice qui, il proprietario non sincronizza piu'
  t.env.DB.raw.prepare('UPDATE users SET disabled = 1 WHERE id = ?').run(t.bob);
  assert.deepEqual((await news()).off, [t.bob, 9999]);
  t.env.DB.raw.prepare('UPDATE users SET disabled = 1 WHERE id = ?').run(t.anna);
  const no = await t.call('GET', '/me', undefined, cred);
  assert.deepEqual([no.status, /disattivato/.test(no.body.detail)], [403, true]);
});

test('GET /servers dice quale server e in casa (stessa rete) e porta amici e richieste', async () => {
  const t = await twoFriends();
  const carla = t.addUser('carla');
  assert.ok(carla);
  const cred = (await t.call('POST', `/servers/${SID}/claim`, {}, await t.login('anna', 'server'))).body.credential;
  await t.call('POST', '/server/heartbeat', { name: 'PC', friends: true }, cred, '5.6.7.8');
  const tok = await t.login('anna', 'pwa');
  const home = await t.call('GET', '/servers', undefined, tok, '5.6.7.8');
  assert.equal(home.body.servers[0].local, true);
  const away = await t.call('GET', '/servers', undefined, tok, '9.9.9.9');
  assert.equal(away.body.servers[0].local, false);
  const fr = Object.fromEntries(home.body.friends.map((f) => [f.username, f.status]));
  // Niente piu' amicizie: tutti gli altri account, sempre 'ok'
  assert.deepEqual(fr, { bob: 'ok', carla: 'ok' });
  // IPv6: stessa rete se i primi 64 bit sono uguali
  await t.call('POST', '/server/heartbeat', { name: 'PC', friends: true }, cred, '2a01:1:2:3:aaaa:1:1:1');
  const v6 = await t.call('GET', '/servers', undefined, await t.login('bob', 'pwa'), '2a01:1:2:3:bbbb:2:2:2');
  assert.equal(v6.body.servers[0].local, true);
});

test('Funnel a richiesta: chi apre il server da fuori lo sveglia', async () => {
  const t = await twoFriends();
  const cred = (await t.call('POST', `/servers/${SID}/claim`, {}, await t.login('anna', 'server'))).body.credential;
  await t.call('POST', '/server/heartbeat', { name: 'PC', friends: false }, cred);
  assert.equal((await t.call('GET', '/server/wake', undefined, cred)).body.wake, false);
  const bob = await t.login('bob', 'pwa');
  assert.equal((await t.call('POST', `/servers/${SID}/wake`, {}, bob)).status, 404);    // non condivide
  assert.equal((await t.call('POST', `/servers/${SID}/wake`, {}, await t.login('anna', 'pwa'))).status, 200);
  assert.equal((await t.call('GET', '/server/wake', undefined, cred)).body.wake, true);
  t.env.DB.raw.prepare('UPDATE server_creds SET wake = 0').run();
  await t.call('POST', '/server/heartbeat', { name: 'PC', friends: true }, cred);
  const w = await t.call('POST', `/servers/${SID}/wake`, {}, bob);
  assert.equal(w.status, 200);
  assert.equal(w.body.on, null);                     // il server non ha ancora detto niente
  assert.equal((await t.call('GET', '/server/wake', undefined, cred)).body.wake, true);
  // Il server dice se il Funnel e' acceso: chi apre aspetta «acceso» prima di cercarne il nome
  await t.call('GET', '/server/wake?on=0', undefined, cred);
  assert.equal((await t.call('POST', `/servers/${SID}/wake`, {}, bob)).body.on, false);
  await t.call('GET', '/server/wake?on=1', undefined, cred);
  assert.equal((await t.call('POST', `/servers/${SID}/wake`, {}, bob)).body.on, true);
  t.env.DB.raw.prepare('UPDATE server_creds SET funnel_seen = funnel_seen - 120').run();
  assert.equal((await t.call('POST', `/servers/${SID}/wake`, {}, bob)).body.on, false);  // notizia vecchia: il server si e' spento
});

test('Funnel a richiesta: chi aspetta lo sa subito', async () => {
  const t = await twoFriends();
  const cred = (await t.call('POST', `/servers/${SID}/claim`, {}, await t.login('anna', 'server'))).body.credential;
  await t.call('POST', '/server/heartbeat', { name: 'PC', friends: true }, cred);
  const bob = await t.login('bob', 'pwa');
  // Il server aspetta: la risposta arriva quando qualcuno chiama, non a fine attesa
  const start = Date.now();
  const server = t.call('GET', '/server/wake?on=0&wait=20', undefined, cred);
  await new Promise((r) => setTimeout(r, 50));
  // Chi apre aspetta: la risposta arriva quando il server dice «acceso»
  const phone = t.call('POST', `/servers/${SID}/wake?wait=20`, {}, bob);
  assert.equal((await server).body.wake, true);
  await t.call('GET', '/server/wake?on=1&wait=0', undefined, cred);
  const w = (await phone).body;
  assert.equal(w.on, true);
  assert.equal(w.fresh, true);
  assert.ok(Date.now() - start < 6000);
  // Lo richiede subito qualcun altro (o la stessa app, riaperta): il nome non gira ancora
  const wake = async () => (await t.call('POST', `/servers/${SID}/wake?wait=20`, {}, bob)).body;
  assert.deepEqual(await wake(), { ok: true, on: true, fresh: true });
  // Gia' acceso da un po': subito, e il nome gira gia'
  t.env.DB.raw.prepare('UPDATE server_creds SET funnel_seen = funnel_seen - 10').run();
  assert.deepEqual(await wake(), { ok: true, on: true, fresh: false });
  // Appena acceso, ma il server ha gia' visto che da Internet si entra: niente da aspettare
  await t.call('GET', '/server/wake?on=0', undefined, cred);
  const next = t.call('POST', `/servers/${SID}/wake?wait=20`, {}, bob);
  await new Promise((r) => setTimeout(r, 50));
  await t.call('GET', '/server/wake?on=1&open=1&wait=0', undefined, cred);
  const open = (await next).body;
  assert.equal(open.on, true);
  assert.equal(open.fresh, false);
});

test('la credenziale non la porta via un telefono mentre il server e acceso', async () => {
  const t = await twoFriends();
  const cred = (await t.call('POST', `/servers/${SID}/claim`, {}, await t.login('anna', 'server'))).body.credential;
  await t.call('POST', '/server/heartbeat', { name: 'PC' }, cred);
  const phone = await t.login('anna', 'app');
  assert.equal((await t.call('POST', `/servers/${SID}/claim`, {}, phone)).status, 409);
  // Un altro account non la prende mai
  assert.equal((await t.call('POST', `/servers/${SID}/claim`, {}, await t.login('bob', 'server'))).status, 409);
  // Il server stesso (sessione di tipo server) si', e la vecchia smette di valere
  const again = await t.call('POST', `/servers/${SID}/claim`, {}, await t.login('anna', 'server'));
  assert.equal(again.status, 200);
  assert.equal((await t.call('POST', '/server/heartbeat', {}, cred)).status, 401);
  assert.equal((await t.call('POST', '/server/heartbeat', {}, again.body.credential)).status, 200);
});

test('un server che l\'account non ha non si aggiunge con /servers/:sid/claim', async () => {
  const t = await twoFriends();
  assert.equal((await t.call('POST', '/servers/dddddddd/claim', {}, await t.login('bob', 'server'))).status, 428);
});

test('gettoni d\'accesso: firmati, verificabili con /keys, ruoli giusti', async () => {
  const t = await twoFriends();
  const cred = (await t.call('POST', `/servers/${SID}/claim`, {}, await t.login('anna', 'server'))).body.credential;
  await t.call('POST', '/server/heartbeat', { name: 'PC', friends: true }, cred);

  const own = await t.call('POST', `/servers/${SID}/access`, {}, await t.login('anna', 'pwa'));
  assert.equal(own.status, 200);
  assert.equal(own.body.role, 'owner');
  const bobTok = await t.login('bob', 'pwa');
  const fr = await t.call('POST', `/servers/${SID}/access`, { owner: t.anna }, bobTok);
  assert.equal(fr.body.role, 'friend');

  // La firma si verifica con la chiave pubblica di /keys (come fara' il server)
  const jwk = (await t.call('GET', '/keys')).body.keys[0];
  const [h, p, sig] = fr.body.token.split('.');
  const ok = verify('sha256', Buffer.from(h + '.' + p), { key: createPublicKey({ key: jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' },
    Buffer.from(sig, 'base64url'));
  assert.ok(ok);
  const claims = JSON.parse(Buffer.from(p, 'base64url').toString());
  assert.deepEqual([claims.sub, claims.sid, claims.own, claims.role], [String(t.bob), SID, t.anna, 'friend']);

  // Verifica dal server (per chi non ha la libreria): buona, poi account disattivato
  assert.equal((await t.call('POST', '/server/verify', { token: fr.body.token }, cred)).status, 200);
  t.env.DB.raw.prepare('UPDATE users SET disabled = 1 WHERE id = ?').run(t.bob);
  assert.equal((await t.call('POST', '/server/verify', { token: fr.body.token }, cred)).status, 403);
  assert.equal((await t.call('POST', `/servers/${SID}/access`, { owner: t.anna }, bobTok)).status, 403);
  // Un gettone ritoccato non vale
  const bad = own.body.token.slice(0, -4) + 'AAAA';
  assert.equal((await t.call('POST', '/server/verify', { token: bad }, cred)).status, 403);
});

test('un server che non condivide non da gettoni agli amici', async () => {
  const t = await twoFriends();
  const cred = (await t.call('POST', `/servers/${SID}/claim`, {}, await t.login('anna', 'server'))).body.credential;
  await t.call('POST', '/server/heartbeat', { name: 'PC', friends: false }, cred);
  assert.equal((await t.call('POST', `/servers/${SID}/access`, { owner: t.anna }, await t.login('bob', 'pwa'))).status, 404);
  assert.equal((await t.call('GET', '/servers', undefined, await t.login('bob', 'pwa'))).body.servers.length, 0);
});

test('dispositivi: elenco con il tipo, togliere uno, scadenza dopo 180 giorni', async () => {
  const t = await twoFriends();
  const a = await t.login('anna', 'tv', 'TV sala');
  const b = await t.login('anna', 'pwa', 'Telefono');
  const list = await t.call('GET', '/devices', undefined, b);
  assert.equal(list.body.devices.length, 2);
  const tv = list.body.devices.find((d) => d.label === 'TV sala');
  assert.equal(tv.kind, 'tv');
  assert.equal(list.body.devices.find((d) => d.current).label, 'Telefono');
  assert.equal((await t.call('DELETE', `/devices/${tv.id}`, undefined, b)).status, 200);
  assert.equal((await t.call('GET', '/me', undefined, a)).status, 401);
  // Bob non toglie i dispositivi di Anna
  const mine = (await t.call('GET', '/devices', undefined, b)).body.devices[0];
  await t.call('DELETE', `/devices/${mine.id}`, undefined, await t.login('bob', 'pwa'));
  assert.equal((await t.call('GET', '/me', undefined, b)).status, 200);
  // Il nome lo dice l'app web a ogni chiamata, e si scrive insieme all'ora: una volta ogni ora, mai uno rovinato
  const named = async (name) => {
    await t.call('GET', '/me', undefined, b, undefined, name);
    return (await t.call('GET', '/devices', undefined, b)).body.devices[0].label;
  };
  assert.equal(await named(encodeURIComponent('Windows · Chrome')), 'Telefono');
  t.env.DB.raw.prepare('UPDATE sessions SET last_seen = last_seen - 4000').run();
  assert.equal(await named(encodeURIComponent('Windows · Chrome')), 'Windows · Chrome');
  t.env.DB.raw.prepare('UPDATE sessions SET last_seen = last_seen - 4000').run();
  assert.equal(await named('%E0%A4%A'), 'Windows · Chrome');
  // Una sessione ferma da piu' di 180 giorni non vale piu'
  t.env.DB.raw.prepare('UPDATE sessions SET last_seen = 0').run();
  assert.equal((await t.call('GET', '/me', undefined, b)).status, 401);
});

test('il server si toglie dall\'account con la sua credenziale', async () => {
  const t = await twoFriends();
  const cred = (await t.call('POST', `/servers/${SID}/claim`, {}, await t.login('anna', 'server'))).body.credential;
  await t.call('POST', '/server/heartbeat', { name: 'PC' }, cred);
  assert.equal((await t.call('GET', '/server/me', undefined, cred)).body.owner.username, 'anna');
  assert.equal((await t.call('DELETE', '/server', undefined, cred)).status, 200);
  assert.equal((await t.call('GET', '/server/me', undefined, cred)).status, 410);
  assert.equal((await t.call('GET', '/servers', undefined, await t.login('anna', 'pwa'))).body.servers.length, 0);
});

// Tutte le strade per uscire da un account: scollegato dal suo PC, tolto dall'elenco, ceduto, account eliminato
for (const way of ['scollegato', 'tolto', 'ceduto', 'eliminato']) {
  test(`un server ${way} non lascia niente a chi lo adotta dopo, e il PC torna all'adozione`, async () => {
    const t = await twoFriends(), raw = t.env.DB.raw;
    const anna = await t.login('anna', 'pwa'), bob = await t.login('bob', 'pwa');
    const cred = (await t.call('POST', `/servers/${SID}/claim`, {}, await t.login('anna', 'server'))).body.credential;
    certEnv(t);
    Object.assign(t.env, { BREVO_API_KEY: 'x', TS_OAUTH_ID: 'x', TS_OAUTH_SECRET: 'y' });
    raw.prepare("UPDATE users SET email = 'anna@example.com' WHERE id = ?").run(t.anna);
    raw.prepare('UPDATE users SET admin = 1 WHERE id = ?').run(t.bob);
    const net = fakeNet(), mails = [];
    let devices = [{ nodeId: 'n1', hostname: 'bunkerplex-' + SID }, { nodeId: 'n2', hostname: 'bunkerplex-' + SID + '-1' },
      { nodeId: 'n3', hostname: 'bunkerplex-99999999' }];
    await withNet({ fetch: async (u, o = {}) => {
      const url = String(u);
      if (url.includes('brevo')) { mails.push(JSON.parse(o.body)); return new Response('{}'); }
      if (!url.includes('tailscale')) return net.fetch(u, o);
      if (o.method === 'DELETE') devices = devices.filter((d) => !url.endsWith('/' + d.nodeId));
      return new Response(JSON.stringify({ access_token: 't', key: 'tskey-1', devices }));
    } }, async () => {
      // Tutto quello che il servizio puo' sapere di un server
      await t.call('POST', '/server/heartbeat', { name: 'PC', lan: 'http://192.168.1.5:32500', disks: [{ name: 'G:', free: 1e9, total: 1e12 }] }, cred);
      await t.call('POST', '/server/catalog', { own: ['m1'], shared: ['m1'] }, cred);
      await t.call('POST', '/server/activity', { user: t.bob, now: [{ title: 'Alien', kind: 'movie', position: 1, duration: 9 }] }, cred);
      await t.call('POST', '/server/cert/start', { csr: 'M'.repeat(300) }, cred);
      await t.call('POST', '/tailscale/key', { host: 'bunkerplex-' + SID, kind: 'pc', label: 'PC' }, cred);
      await t.call('PUT', `/servers/${SID}/look`, { icon: 'film' }, anna);
      await t.call('POST', `/servers/${SID}/release`, {}, anna);
      const link = /t=([0-9a-f]{64})/.exec(mails[0].textContent)[1];
      const tables = raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name)
        .filter((n) => raw.prepare(`PRAGMA table_info(${n})`).all().some((c) => c.name === 'sid'));
      const left = () => tables.filter((n) => raw.prepare(`SELECT COUNT(*) n FROM ${n} WHERE sid = ?`).get(SID).n)
        .concat(raw.prepare('SELECT COUNT(*) n FROM ts_devices').get().n ? ['ts_devices'] : []);
      assert.deepEqual(left().sort(), ['activity', 'catalogs', 'cert_orders', 'server_creds', 'server_dns', 'server_health',
        'server_look', 'server_releases', 'servers', 'ts_devices']);
      if (way === 'scollegato') await t.call('DELETE', '/server', undefined, cred);
      if (way === 'eliminato') assert.equal((await t.call('DELETE', `/admin/users/${t.anna}?confirm=anna`, undefined, bob)).status, 200);
      if (way === 'ceduto') {
        await worker.fetch(new Request('https://acc.test/cedi-server', { method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 't=' + link }), t.env);
      }
      if (way === 'tolto') {
        // Acceso si cede, con la conferma dall'email; di un altro non si tocca niente
        assert.match((await t.call('POST', `/servers/${SID}/forget`, {}, anna)).body.detail, /è acceso.*Cedi il server/);
        assert.equal((await t.call('POST', `/servers/${SID}/forget`, {}, bob)).status, 200);
        assert.equal(left().length, 10);
        raw.prepare('UPDATE server_creds SET last_seen = 1').run();
        assert.equal((await t.call('POST', `/servers/${SID}/forget`, {}, anna)).status, 200);
      }
      assert.deepEqual(left(), ['server_released']);
      assert.deepEqual([devices.map((d) => d.nodeId), net.dns.size], [['n3'], 0]);
      assert.equal((await t.call('POST', '/server/heartbeat', { name: 'PC' }, cred)).status, 410);
      // Il link dell'email non vale piu': il server potrebbe essere gia' di un altro
      assert.equal((await worker.fetch(new Request('https://acc.test/cedi-server?t=' + link), t.env)).status, 410);
    });
  });
}

test('con la sua credenziale il server entra nella rete e si cede, ma solo lui', async () => {
  const t = await twoFriends();
  t.known(t.anna, 'aaaaaaaa');
  const me = await t.login('anna', 'server');
  const cred = (await t.call('POST', `/servers/${SID}/claim`, {}, me)).body.credential;
  await t.call('POST', '/servers/aaaaaaaa/claim', {}, me);
  t.env.TS_OAUTH_ID = 'x';
  t.env.TS_OAUTH_SECRET = 'y';
  const realFetch = globalThis.fetch, asked = [];
  globalThis.fetch = async (u, o) => {
    asked.push((o && o.method || 'GET') + ' ' + String(u).split('/api/v2')[1]);
    return new Response(JSON.stringify({ access_token: 't', key: 'tskey-1',
      devices: [{ id: 'n1', hostname: 'bunkerplex-' + SID }] }));
  };
  try {
    const ask = (host) => t.call('POST', '/tailscale/key', { host, kind: 'pc', label: 'PC' }, cred);
    const mine = await ask('bunkerplex-' + SID);
    assert.deepEqual([mine.status, mine.body.key], [200, 'tskey-1']);
    for (const host of ['bunkerplex-aaaaaaaa', 'telefono-di-anna']) assert.equal((await ask(host)).status, 403, host);
    assert.deepEqual((await t.call('GET', '/tailscale/devices', undefined, cred)).body.devices.map((d) => d.label), ['PC']);
    assert.equal((await t.call('DELETE', '/tailscale/devices/n1', undefined, cred)).status, 200);
    assert.ok(asked.includes('DELETE /device/n1'));
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal((await t.call('POST', '/servers/aaaaaaaa/release', {}, cred)).body.detail, 'Un server cede solo se stesso');
  assert.notEqual((await t.call('POST', `/servers/${SID}/release`, {}, cred)).status, 403);
  // Le cose dell'account no: password, email, dispositivi, amministrazione
  for (const [method, path] of [['POST', '/password'], ['PUT', '/email'], ['GET', '/devices'], ['GET', '/admin/users'],
    ['GET', '/notices/prefs']]) {
    assert.equal((await t.call(method, path, method === 'GET' ? undefined : {}, cred)).status, 403, path);
  }
});

test('fase 0: Tailscale senza nome rifiutato, GET /friends con piu amici', async () => {
  const t = await twoFriends();
  const carla = t.addUser('carla');
  t.env.DB.raw.prepare("INSERT INTO friends(a, b, status, t) VALUES(?, ?, 'ok', 0)").run(carla, t.anna);
  for (const [who, sid] of [['bob', 'bbbbbbbb'], ['carla', 'cccccccc']]) {
    t.known(who === 'bob' ? t.bob : carla, sid);   // server di prima, gia' nell'account
    const c = (await t.call('POST', `/servers/${sid}/claim`, {}, await t.login(who, 'server'))).body.credential;
    await t.call('POST', '/server/heartbeat', { name: who, friends: true }, c);
  }
  const fr = (await t.call('GET', '/friends', undefined, await t.login('anna', 'app'))).body.friends;
  assert.deepEqual(fr.map((f) => f.servers.map((s) => s.sid)).flat().sort(), ['bbbbbbbb', 'cccccccc']);
  t.env.TS_OAUTH_ID = 'x';
  t.env.TS_OAUTH_SECRET = 'y';
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ access_token: 't' }));
  try {
    assert.equal((await t.call('POST', '/tailscale/key', {}, await t.login('anna', 'app'))).status, 400);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('aggiornamenti: passano solo le letture che servono ai server', async () => {
  const t = await twoFriends();
  const seen = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (u) => { seen.push(String(u.url || u).split('/repos/')[1]); return new Response('[]'); };
  try {
    for (const path of ['releases?per_page=30&page=2&token=x', 'git/matching-refs/tags/app-v', 'tags?per_page=100',
      'releases/tags/v3.1', 'commits/main']) {
      assert.equal((await t.call('GET', '/aggiornamenti/' + path)).status, 200, path);
    }
    for (const path of ['releases/1', 'git/refs', 'git/matching-refs/heads/main', 'contents/README.md']) {
      assert.equal((await t.call('GET', '/aggiornamenti/' + path)).status, 404, path);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(seen.map((x) => x.replace(/^[^/]+\/[^/]+\//, '')), ['releases?per_page=30&page=2',
    'git/matching-refs/tags/app-v', 'tags?per_page=100', 'releases/tags/v3.1', 'commits/main']);
});

test('aggiornamenti: con la chiave di GitHub scaduta, o le richieste finite, i server si aggiornano lo stesso', async () => {
  const t = await twoFriends();
  t.env.GITHUB_TOKEN = 'scaduta';
  const seen = [];
  let open = 200;
  const net = { fetch: async (u, o) => {
    seen.push(o.headers.Authorization || 'senza');
    return new Response('[]', { status: o.headers.Authorization ? 401 : open });
  } };
  assert.equal((await withNet(net, () => t.call('GET', '/aggiornamenti/tags'))).status, 200);
  assert.deepEqual(seen, ['Bearer scaduta', 'senza']);
  open = 403;                         // anche senza chiave: il server lo chiede da se'
  const zip = 'zipball/' + 'ab12'.repeat(10);
  const r = await withNet(net, () => t.call('GET', '/aggiornamenti/' + zip));
  assert.deepEqual([r.status, r.to], [302, 'https://api.github.com/repos/xFra96/bunkerplex/' + zip]);
});

// ---- Fase 2: nomi DNS e certificati (Cloudflare e Let's Encrypt finti)

function fakeNet() {
  const dns = new Map();
  const st = { n: 0, authz: 'pending', order: 'pending', jwk: null, triggered: false, finalCsr: null };
  const b64json = (s) => JSON.parse(Buffer.from(s, 'base64url').toString());
  const reply = (body, status = 200, headers = {}) =>
    new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
  const fetch = async (input, init = {}) => {
    const url = String(input.url || input);
    const method = init.method || 'GET';
    if (url.startsWith('https://api.cloudflare.com/client/v4/zones/Z/dns_records')) {
      if (method === 'POST') {
        const id = 'r' + (++st.n);
        dns.set(id, JSON.parse(init.body));
        return reply({ success: true, result: { id } });
      }
      if (method === 'DELETE') {
        dns.delete(url.split('/').pop());
        return reply({ success: true, result: {} });
      }
    }
    if (url === 'https://acme.test/dir') {
      return reply({ newNonce: 'https://acme.test/nonce', newAccount: 'https://acme.test/acct', newOrder: 'https://acme.test/order' });
    }
    if (url === 'https://acme.test/nonce') return reply('', 200, { 'Replay-Nonce': 'n' + (++st.n) });
    const jws = init.body ? JSON.parse(init.body) : null;
    const prot = jws ? b64json(jws.protected) : {};
    const payload = jws && jws.payload ? b64json(jws.payload) : null;
    if (prot.url !== url || !prot.nonce) return reply({ type: 'urn:ietf:params:acme:error:malformed' }, 400);
    if (url === 'https://acme.test/acct') {
      assert.equal(payload.termsOfServiceAgreed, true);
      st.jwk = prot.jwk;
      return reply({ status: 'valid' }, 201, { Location: 'https://acme.test/acct/1' });
    }
    assert.equal(prot.kid, 'https://acme.test/acct/1');
    if (url === 'https://acme.test/order') {
      st.name = payload.identifiers[0].value;
      return reply({ status: 'pending', authorizations: ['https://acme.test/authz/1'], finalize: 'https://acme.test/fin/1' },
        201, { Location: 'https://acme.test/order/1' });
    }
    if (url === 'https://acme.test/authz/1') {
      return reply({ status: st.authz, challenges: [{ type: 'http-01', url: 'x', token: 'no' },
        { type: 'dns-01', url: 'https://acme.test/chall/1', token: 'tok' }] });
    }
    if (url === 'https://acme.test/chall/1') { st.triggered = true; st.authz = 'valid'; return reply({ status: 'processing' }); }
    if (url === 'https://acme.test/fin/1') { st.finalCsr = payload.csr; st.order = 'valid'; return reply({ status: 'processing' }); }
    if (url === 'https://acme.test/order/1') return reply({ status: st.order, certificate: 'https://acme.test/cert/1' });
    if (url === 'https://acme.test/cert/1') return reply('-----BEGIN CERTIFICATE-----\nAAA\n-----END CERTIFICATE-----\n');
    return reply({ detail: 'sconosciuto ' + url }, 404);
  };
  return { dns, st, fetch };
}

async function withNet(net, fn) {
  const real = globalThis.fetch;
  globalThis.fetch = net.fetch;
  try { return await fn(); } finally { globalThis.fetch = real; }
}

function certEnv(t) {
  Object.assign(t.env, { SERVER_DOMAIN: 'bpx.test', CF_ZONE_ID: 'Z', CF_API_TOKEN: 'cf', ACME_AGREE: 'yes',
    ACME_DIRECTORY: 'https://acme.test/dir' });
}

test('nome DNS del server nella rete di casa e indirizzo https in GET /servers', async () => {
  const t = await twoFriends();
  certEnv(t);
  const net = fakeNet();
  await withNet(net, async () => {
    const cred = (await t.call('POST', `/servers/${SID}/claim`, {}, await t.login('anna', 'server'))).body.credential;
    const hb = await t.call('POST', '/server/heartbeat',
      { name: 'PC', lan: 'http://192.168.1.5:32500', friends: true, secure_port: 32443 }, cred);
    assert.equal(hb.body.names.lan, '192-168-1-5.1234abcd.bpx.test');
    assert.equal(hb.body.domain, 'bpx.test');
    assert.deepEqual([...net.dns.values()].map((r) => [r.type, r.name, r.content]),
      [['A', '192-168-1-5.1234abcd.bpx.test', '192.168.1.5']]);
    const s = (await t.call('GET', '/servers', undefined, await t.login('anna', 'pwa'))).body.servers[0];
    assert.equal(s.addresses.secure_lan, 'https://192-168-1-5.1234abcd.bpx.test:32443');
    const f = (await t.call('GET', '/servers', undefined, await t.login('bob', 'pwa'))).body.servers[0];
    // Anche l'amico lo riceve: si collega direttamente (in casa del proprietario)
    assert.equal(f.addresses.secure_lan, 'https://192-168-1-5.1234abcd.bpx.test:32443');
    // Indirizzo di casa cambiato: nome nuovo, il vecchio sparisce
    await t.call('POST', '/server/heartbeat', { name: 'PC', lan: 'http://10.0.0.7:32500', secure_port: 32443 }, cred);
    assert.deepEqual([...net.dns.values()].map((r) => r.name), ['10-0-0-7.1234abcd.bpx.test']);
    // Un indirizzo pubblico al posto di quello di casa: rifiutato
    assert.equal((await t.call('POST', '/server/heartbeat', { name: 'PC', lan: 'http://8.8.8.8:32500' }, cred)).status, 400);
    // Senza indirizzo di casa: nessun nome
    await t.call('POST', '/server/heartbeat', { name: 'PC', lan: '' }, cred);
    assert.equal(net.dns.size, 0);
    // Il server se ne va: via anche i nomi
    await t.call('POST', '/server/heartbeat', { name: 'PC', lan: 'http://192.168.1.5:32500' }, cred);
    await t.call('DELETE', '/server', undefined, cred);
    assert.equal(net.dns.size, 0);
  });
});

test('certificato *.<sid>.<dominio> con la verifica DNS-01', async () => {
  const t = await twoFriends();
  certEnv(t);
  const net = fakeNet();
  await withNet(net, async () => {
    const cred = (await t.call('POST', `/servers/${SID}/claim`, {}, await t.login('anna', 'server'))).body.credential;
    const csr = 'M'.repeat(300);
    assert.equal((await t.call('POST', '/server/cert/start', { csr: 'corta' }, cred)).status, 400);
    const st = await t.call('POST', '/server/cert/start', { csr }, cred);
    assert.equal(st.body.status, 'pending');
    assert.equal(net.st.name, '*.1234abcd.bpx.test');
    // Record TXT = base64url(sha256(token.impronta della chiave dell'account))
    const txt = [...net.dns.values()].find((r) => r.type === 'TXT');
    assert.equal(txt.name, '_acme-challenge.1234abcd.bpx.test');
    const jwk = net.st.jwk;
    const thumb = createHash('sha256').update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })).digest('base64url');
    assert.equal(txt.content, createHash('sha256').update('tok.' + thumb).digest('base64url'));
    // Troppo presto: il TXT deve arrivare ai DNS
    assert.equal((await t.call('POST', '/server/cert/poll', {}, cred)).body.status, 'pending');
    assert.equal(net.st.triggered, false);
    t.env.DB.raw.prepare('UPDATE cert_orders SET created = created - 20').run();
    assert.equal((await t.call('POST', '/server/cert/poll', {}, cred)).body.status, 'pending');
    assert.equal(net.st.triggered, true);
    const done = await t.call('POST', '/server/cert/poll', {}, cred);
    assert.equal(done.body.status, 'valid');
    assert.match(done.body.cert, /BEGIN CERTIFICATE/);
    assert.equal(net.st.finalCsr, csr);
    assert.equal([...net.dns.values()].filter((r) => r.type === 'TXT').length, 0);
    assert.equal((await t.call('POST', '/server/cert/poll', {}, cred)).status, 404);
  });
});

test('senza dominio configurato niente nomi e niente certificati', async () => {
  const t = await twoFriends();
  const cred = (await t.call('POST', `/servers/${SID}/claim`, {}, await t.login('anna', 'server'))).body.credential;
  const hb = await t.call('POST', '/server/heartbeat',
    { name: 'PC', lan: 'http://192.168.1.5:32500', secure_port: 32443 }, cred);
  assert.deepEqual([hb.body.names, hb.body.domain], [{}, '']);
  assert.equal((await t.call('POST', '/server/cert/start', { csr: 'M'.repeat(300) }, cred)).status, 404);
});

// ---- Fase 3: la PWA servita dal Worker

test('PWA: GET / da browser e la pagina (con il segno centrale), con JSON e lo stato', async () => {
  const t = setup();
  t.env.ASSETS = { fetch: async (req) => {
    assert.equal(new URL(req.url).pathname, '/');
    return new Response('<!doctype html><html><head><title>B</title></head></html>');
  } };
  const get = (path, accept) => worker.fetch(new Request('https://acc.test' + path, { headers: accept ? { Accept: accept } : {} }), t.env);
  const page = await get('/', 'text/html');
  assert.match(await page.text(), /<head>\n<meta name="bp-central" content="1">/);
  const stato = await get('/', 'application/json');
  assert.equal((await stato.json()).app, 'bunkerplex-account');
  // Le rotte dell'API non diventano file
  assert.equal((await get('/me', 'application/json')).status, 401);
});

test("PWA: i file che il dispositivo salva li da' Cloudflare da solo, senza contare nelle richieste al giorno", () => {
  const toml = readFileSync(join(here, 'wrangler.toml'), 'utf8');
  const free = JSON.parse(/^run_worker_first = (\[.*\])$/m.exec(toml)[1]).filter((p) => p[0] === '!')
    .map((p) => new RegExp('^' + p.slice(1).replace(/[.]/g, '\\.').replace(/\*/g, '.*') + '$'));
  const sw = readFileSync(join(here, '..', 'server', 'static', 'sw.js'), 'utf8');
  const shell = JSON.parse(/var SHELL = (\[.*\]);/.exec(sw)[1].replace(/'/g, '"'));
  assert.deepEqual(['/sw.js', ...shell].filter((f) => !free.some((p) => p.test(f))), ['/']);
});

test("aspetto del server: icona e immagine dal proprietario, l'amico le vede, gli altri no", async () => {
  const t = await twoFriends();
  const annaPc = await t.login('anna', 'server', 'PC di Anna');
  await t.call('POST', `/servers/${SID}/claim`, { name: 'PC Anna' }, annaPc);
  t.env.DB.raw.prepare("INSERT OR REPLACE INTO servers(user_id, sid, name, url, pin, t, friends) VALUES(?, ?, 'PC Anna', 'https://x', ?, 0, 1)")
    .run(t.anna, SID, PIN);
  const anna = await t.login('anna', 'pwa');
  const bob = await t.login('bob', 'pwa');
  assert.equal((await t.call('PUT', `/servers/${SID}/look`, { icon: 'film' }, bob)).status, 404);
  assert.equal((await t.call('PUT', `/servers/${SID}/look`, { icon: 'razzo' }, anna)).status, 400);
  assert.equal((await t.call('PUT', `/servers/${SID}/look`, { image: 'data:text/html;base64,AAAA' }, anna)).status, 400);
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgaJgJAAGbAQ5TSSm5AAAAAElFTkSuQmCC';
  const put = await t.call('PUT', `/servers/${SID}/look`, { icon: 'film', image: png }, anna);
  assert.equal(put.status, 200);
  assert.equal(put.body.look.icon, 'film');
  assert.match(put.body.look.image, /^https:\/\/acc\.test\/servers\/1234abcd\/image\?v=\d+$/);
  const seen = await t.call('GET', '/servers', undefined, bob);
  assert.equal(seen.body.servers.find((s) => s.sid === SID).look.icon, 'film');
  const img = await worker.fetch(new Request(`https://acc.test/servers/${SID}/image`), t.env);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('Content-Type'), 'image/png');
  const off = await t.call('PUT', `/servers/${SID}/look`, { image: '' }, anna);
  assert.equal(off.body.look.image, '');
  assert.equal(off.body.look.icon, 'film');
});

// ---- Notifiche: app Android con Firebase Cloud Messaging (Google finto)

function fakeFcm() {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const sa = { type: 'service_account', project_id: 'bp-test', client_email: 'fcm@bp-test.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }), token_uri: 'https://oauth2.googleapis.com/token' };
  const st = { oauth: 0, sent: [], reply: () => new Response(JSON.stringify({ name: 'projects/bp-test/messages/1' })) };
  const fetch = async (input, init = {}) => {
    const url = String(input.url || input);
    if (url === 'https://oauth2.googleapis.com/token') {
      st.oauth++;
      const form = new URLSearchParams(init.body);
      assert.equal(form.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
      const [h, c, sig] = form.get('assertion').split('.');
      assert.ok(verify('sha256', Buffer.from(h + '.' + c), publicKey, Buffer.from(sig, 'base64url')), 'firma JWT');
      const claims = JSON.parse(Buffer.from(c, 'base64url').toString());
      assert.equal(claims.iss, sa.client_email);
      assert.equal(claims.scope, 'https://www.googleapis.com/auth/firebase.messaging');
      return new Response(JSON.stringify({ access_token: 'ya29.finto', expires_in: 3599 }));
    }
    if (url === 'https://fcm.googleapis.com/v1/projects/bp-test/messages:send') {
      assert.equal(init.headers.Authorization, 'Bearer ya29.finto');
      const msg = JSON.parse(init.body).message;
      st.sent.push(msg);
      return st.reply(msg);
    }
    return new Response('{}', { status: 404 });
  };
  return { sa, st, fetch };
}

const FCM_TOK = 'fA1b2C3d4E5:APA91b' + 'x'.repeat(140);

async function noticeDev(t, name, kind = 'android') {
  const tok = await t.login(name, 'app');
  const r = await t.call('POST', '/notices/devices', { kind, label: 'Pixel' }, tok);
  assert.equal(r.status, 200);
  return { acc: tok, dev: r.body.token, key: r.body.key };
}

test('notifiche: chi ha premuto ha subito la risposta, e a Google si chiede un gettone solo per tutti i telefoni', async () => {
  const t = await twoFriends(), net = fakeFcm(), work = [];
  t.env.FCM_SERVICE_ACCOUNT = JSON.stringify(net.sa);
  t.known(t.bob, 'b0b0b0b0');
  t.env.DB.raw.prepare('UPDATE servers SET friends = 1').run();       // Bob puo' aggiungere titoli: a lui arriva l'avviso
  for (const n of [1, 2, 3]) await t.call('POST', `/avvisi/${(await noticeDev(t, 'bob')).dev}/fcm`, { token: FCM_TOK + n });
  let answer;
  const slow = new Promise((go) => { answer = go; });
  net.st.reply = () => slow.then(() => new Response('{}'));
  const ask = new Request('https://acc.test/requests', { method: 'POST', body: JSON.stringify({ k: 'm7', title: 'Sette' }),
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + await t.login('anna', 'pwa') } });
  await withNet(net, async () => {
    assert.equal((await worker.fetch(ask, t.env, { waitUntil: (p) => work.push(p) })).status, 200);     // Google deve ancora rispondere
    answer();
    await Promise.all(work);
  });
  assert.deepEqual([net.st.sent.length, net.st.oauth], [3, 1]);
});

test("notifiche: l'app Android con FCM riceve subito, ad alta priorita'", async () => {
  const t = await twoFriends();
  const net = fakeFcm();
  t.env.FCM_SERVICE_ACCOUNT = JSON.stringify(net.sa);
  const anna = await noticeDev(t, 'anna');
  assert.match(anna.key, /^[A-Za-z0-9_-]{80,90}$/);      // chiave VAPID per la PWA
  assert.equal((await t.call('POST', `/avvisi/${anna.dev}/fcm`, { token: 'corto' })).status, 400);
  const reg = await t.call('POST', `/avvisi/${anna.dev}/fcm`, { token: FCM_TOK });
  assert.deepEqual(reg.body, { ok: true, fcm: true });

  await withNet(net, async () => {
    const r = await t.call('POST', '/notices', { title: 'Nuovo film', body: 'Dune' }, await t.login('anna', 'server'));
    assert.equal(r.body.sent, 1);
    const r2 = await t.call('POST', '/notices', { title: 'Altro film', body: 'Alien' }, await t.login('anna', 'server'));
    assert.equal(r2.body.sent, 1);
  });
  assert.equal(net.st.oauth, 1, 'il gettone di Google si riusa');
  assert.equal(net.st.sent.length, 2);
  const m = net.st.sent[0];
  assert.equal(m.token, FCM_TOK);
  assert.equal(m.android.priority, 'high');
  assert.equal(m.notification, undefined, "messaggio data: la notifica la fa l'app");
  assert.equal(m.data.title, 'Nuovo film');
  assert.equal(m.data.body, 'Dune');
  assert.equal(m.data.kind, 'titles');
  assert.match(m.data.id, /^\d+$/);
  assert.ok(Object.values(m.data).every((v) => typeof v === 'string'));

  const devs = await t.call('GET', '/notices/devices', undefined, anna.acc);
  assert.deepEqual([devs.body.devices[0].push, devs.body.devices[0].fcm], [true, true]);
  const list = await t.call('GET', `/avvisi/${anna.dev}/list`);
  assert.equal(list.body.fcm, true);
  assert.equal(list.body.notices.length, 2);

  // Prova dalla pagina: passa da FCM
  await withNet(net, async () => assert.equal((await t.call('POST', `/avvisi/${anna.dev}/test`)).status, 200));
  assert.equal(net.st.sent.length, 3);
});

test('notifiche: lo stesso browser con due account, gli avvisi sono di chi e\' entrato per ultimo', async () => {
  const t = await twoFriends();
  const anna = await noticeDev(t, 'anna', 'web'), bob = await noticeDev(t, 'bob', 'web');
  const sub = { endpoint: 'https://push.example/abc12345', keys: { p256dh: 'A'.repeat(87), auth: 'B'.repeat(22) } };
  const id = async (tok) => (await t.call('GET', '/me', undefined, tok)).body.user.id;
  const on = async (d) => (await t.call('GET', '/notices/devices', undefined, d.acc)).body.devices[0].push;
  // Il servizio dice di chi e' il dispositivo: la pagina si accorge che e' di un altro
  assert.equal((await t.call('POST', `/avvisi/${anna.dev}/push`, sub)).body.user, await id(anna.acc));
  assert.equal((await t.call('POST', `/avvisi/${bob.dev}/push`, sub)).body.user, await id(bob.acc));
  assert.deepEqual([await on(anna), await on(bob)], [false, true]);
});

test('notifiche: gli aggiornamenti del server solo nella campanella, niente notifica sui telefoni', async () => {
  const t = await twoFriends();
  const net = fakeFcm();
  t.env.FCM_SERVICE_ACCOUNT = JSON.stringify(net.sa);
  const anna = await noticeDev(t, 'anna');
  await withNet(net, () => t.call('POST', `/avvisi/${anna.dev}/fcm`, { token: FCM_TOK }));
  await withNet(net, () => t.call('POST', '/notices', { kind: 'update', title: 'Aggiornamento', body: 'v2' }, anna.acc));
  assert.equal(net.st.sent.length, 0, 'nessuna notifica push');
  assert.equal((await t.call('GET', '/notices', undefined, anna.acc)).body.notices.length, 1, 'nella campanella si');
  assert.equal((await t.call('GET', `/avvisi/${anna.dev}/list`)).body.notices.length, 0, 'sul telefono no');
});

test('notifiche: ognuna dice dove porta (link), anche nel push e nella lista del telefono', async () => {
  const t = await twoFriends();
  const net = fakeFcm();
  t.env.FCM_SERVICE_ACCOUNT = JSON.stringify(net.sa);
  const anna = await noticeDev(t, 'anna');
  await withNet(net, () => t.call('POST', `/avvisi/${anna.dev}/fcm`, { token: FCM_TOK }));
  const srv = await t.login('anna', 'server');
  await withNet(net, async () => {
    await t.call('POST', '/notices', { title: 'Nuovo film', body: 'Dune', link: '@ab12cd34/#/item/7' }, srv);
    // Un link che non e' una pagina di BunkerPlex non passa
    await t.call('POST', '/notices', { title: 'Altro', body: 'x', link: 'https://altrove.example/' }, srv);
    await t.call('POST', '/notices', { title: 'Altro', body: 'y', link: 'javascript:alert(1)' }, srv);
  });
  assert.equal(net.st.sent[0].data.link, '@ab12cd34/#/item/7');
  assert.equal(net.st.sent[1].data.link, undefined);
  const l = (await t.call('GET', '/notices', undefined, anna.acc)).body.notices;
  assert.deepEqual(l.map((n) => n.link), [null, null, '@ab12cd34/#/item/7']);
  const dl = (await t.call('GET', `/avvisi/${anna.dev}/list`)).body.notices;
  assert.equal(dl[2].link, '@ab12cd34/#/item/7');
  // BP Avvisi: gli avvisi della pagina si toccano e aprono BunkerPlex sul punto giusto
  const page = await t.call('GET', `/avvisi/${anna.dev}`);
  assert.match(new TextDecoder().decode(page.body), /#\/avviso\//);
});

test('notifiche: letto e segnalazioni viste valgono per tutto l\'account', async () => {
  const t = await twoFriends();
  const tok = await t.login('anna');
  await t.call('POST', '/notices', { title: 'Nuovo film', body: 'Dune' }, tok);
  let l = await t.call('GET', '/notices', undefined, tok);
  assert.equal(l.body.unread, 1);
  assert.deepEqual(l.body.seen, []);
  const r = await t.call('POST', '/notices/read', { all: true, seen: ['upd', 'dup:2', 42, 'x'.repeat(300)] }, tok);
  assert.equal(r.body.unread, 0);
  assert.deepEqual(r.body.seen, ['upd', 'dup:2']);
  // un altro dispositivo (altro accesso) vede lo stesso
  l = await t.call('GET', '/notices', undefined, await t.login('anna'));
  assert.equal(l.body.unread, 0);
  assert.deepEqual(l.body.seen, ['upd', 'dup:2']);
  await t.call('POST', '/notices/read', { seen: ['upd', 'tmdb'] }, tok);
  assert.deepEqual((await t.call('GET', '/notices', undefined, tok)).body.seen, ['dup:2', 'upd', 'tmdb']);
});

test('notifiche: il gettone FCM che Google rifiuta (app tolta) si dimentica', async () => {
  const t = await twoFriends();
  const net = fakeFcm();
  t.env.FCM_SERVICE_ACCOUNT = JSON.stringify(net.sa);
  const anna = await noticeDev(t, 'anna');
  await t.call('POST', `/avvisi/${anna.dev}/fcm`, { token: FCM_TOK });
  net.st.reply = () => new Response(JSON.stringify({ error: { code: 404, status: 'NOT_FOUND',
    details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'UNREGISTERED' }] } }), { status: 404 });
  await withNet(net, () => t.call('POST', '/notices', { title: 'Nuovo film' }, anna.acc));
  assert.equal(t.env.DB.raw.prepare('SELECT fcm FROM notice_devices').get().fcm, null);
  // Un errore qualsiasi (es. 500 di Google) invece non lo toglie
  await t.call('POST', `/avvisi/${anna.dev}/fcm`, { token: FCM_TOK });
  net.st.reply = () => new Response('{"error":{"code":500}}', { status: 500 });
  await withNet(net, () => t.call('POST', '/notices', { title: 'Altro film' }, anna.acc));
  assert.equal(t.env.DB.raw.prepare('SELECT fcm FROM notice_devices').get().fcm, FCM_TOK);
  // Lo stesso telefono iscritto di nuovo (nuovo gettone del dispositivo): l'avviso arriva una volta
  const again = await noticeDev(t, 'anna');
  await t.call('POST', `/avvisi/${again.dev}/fcm`, { token: FCM_TOK });
  assert.equal(t.env.DB.raw.prepare('SELECT COUNT(*) n FROM notice_devices WHERE fcm IS NOT NULL').get().n, 1);
});

test('notifiche: un avviso per tutti va al database poche volte, e mandato due volte arriva una volta', async () => {
  const t = await twoFriends();
  const net = fakeFcm();
  t.env.FCM_SERVICE_ACCOUNT = JSON.stringify(net.sa);
  const raw = t.env.DB.raw;
  for (let i = 0; i < 20; i++) t.addUser('amico' + i);
  const bob = await noticeDev(t, 'bob'), leo = await noticeDev(t, 'amico0');
  await t.call('POST', `/avvisi/${bob.dev}/fcm`, { token: FCM_TOK });
  await t.call('POST', `/avvisi/${leo.dev}/fcm`, { token: FCM_TOK + 'leo' });
  await t.call('PUT', '/notices/prefs', { friends_titles: false }, leo.acc);       // non li vuole
  raw.prepare("UPDATE users SET disabled = 1 WHERE username = 'amico1'").run();
  raw.prepare("INSERT OR REPLACE INTO notice_prefs(user_id, v) SELECT id, 'rovinate' FROM users WHERE username = 'amico2'").run();
  for (let i = 0; i < 120; i++) raw.prepare("INSERT INTO notices(user_id, kind, title, body, t) VALUES(?, 'friends', 'x', '', ?)").run(t.bob, Date.now() / 1000);
  const srv = await t.login('anna', 'server');
  const notice = { title: 'Nuovo film', body: 'Dune', friends: true, friends_title: 'Nuovo film da anna', ref: '7-1798.5', link: '#/novita' };
  const got = () => raw.prepare("SELECT u.username, n.kind, n.title, n.link FROM notices n JOIN users u ON u.id = n.user_id WHERE n.body = 'Dune'").all();
  await withNet(net, async () => {
    const before = t.env.DB.trips;
    assert.equal((await t.call('POST', '/notices', notice, srv)).body.sent, 20);     // anna, bob e 18 dei 20
    assert.ok(t.env.DB.trips - before <= 6, 'viaggi al database: ' + (t.env.DB.trips - before));
    const names = got().map((n) => n.username);
    assert.equal(new Set(names).size, 20);
    assert.ok(!names.includes('amico0') && !names.includes('amico1') && names.includes('amico2'));
    assert.deepEqual({ ...got().find((n) => n.username === 'bob') },
      { username: 'bob', kind: 'friends_titles', title: 'Nuovo film da anna', link: '#/novita' });
    assert.deepEqual(net.st.sent.map((m) => [m.token, m.data.title]), [[FCM_TOK, 'Nuovo film da anna']]);
    assert.equal(raw.prepare('SELECT COUNT(*) n FROM notices WHERE user_id = ?').get(t.bob).n, 100, 'restano gli ultimi cento');
    // La risposta si era persa: il server lo rimanda
    assert.equal((await t.call('POST', '/notices', notice, srv)).body.sent, 0);
    assert.deepEqual([got().length, net.st.sent.length], [20, 1]);
    // Uguale ma con un altro numero (o senza): e' un avviso nuovo
    assert.equal((await t.call('POST', '/notices', { ...notice, ref: '8-1798.6' }, srv)).body.sent, 20);
    assert.equal((await t.call('POST', '/notices', { ...notice, ref: undefined }, srv)).body.sent, 20);
    assert.equal((await t.call('POST', '/notices', { ...notice, ref: undefined }, srv)).body.sent, 20);
  });
});

test("notifiche: senza FCM_SERVICE_ACCOUNT non si rompe niente (l'app controlla da sola)", async () => {
  const t = await twoFriends();
  const anna = await noticeDev(t, 'anna');
  const reg = await t.call('POST', `/avvisi/${anna.dev}/fcm`, { token: FCM_TOK });
  assert.deepEqual(reg.body, { ok: true, fcm: false });
  let calls = 0;
  await withNet({ fetch: async () => { calls++; return new Response('{}'); } }, async () => {
    assert.equal((await t.call('POST', '/notices', { title: 'Nuovo film' }, anna.acc)).body.sent, 1);
  });
  assert.equal(calls, 0);
  const devs = await t.call('GET', '/notices/devices', undefined, anna.acc);
  assert.deepEqual([devs.body.devices[0].push, devs.body.devices[0].fcm], [false, false]);
  assert.equal((await t.call('GET', `/avvisi/${anna.dev}/list`)).body.notices.length, 1);
  assert.equal((await t.call('POST', `/avvisi/${anna.dev}/test`)).status, 409);
  // Segreto rovinato: come se mancasse
  t.env.FCM_SERVICE_ACCOUNT = '{non json';
  assert.equal((await t.call('POST', `/avvisi/${anna.dev}/fcm`, { token: FCM_TOK })).body.fcm, false);
});

test('notifiche: le chiamate del dispositivo rispondono anche alla PWA di un server di casa (CORS)', async () => {
  const t = await twoFriends();
  const anna = await noticeDev(t, 'anna', 'web');
  const pre = await worker.fetch(new Request(`https://acc.test/avvisi/${anna.dev}/push`, { method: 'OPTIONS',
    headers: { Origin: 'http://192.168.1.5:32500', 'Access-Control-Request-Method': 'POST' } }), t.env);
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('Access-Control-Allow-Origin'), '*');
  const sub = { endpoint: 'https://push.example/abc', keys: { p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) } };
  const ok = await worker.fetch(new Request(`https://acc.test/avvisi/${anna.dev}/push`, { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(sub) }), t.env);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('Access-Control-Allow-Origin'), '*');
  const bad = await worker.fetch(new Request(`https://acc.test/avvisi/${'0'.repeat(64)}/list`), t.env);
  assert.equal(bad.status, 401);
  assert.equal(bad.headers.get('Access-Control-Allow-Origin'), '*');
  // Stesso browser iscritto con un altro gettone: resta solo l'ultimo
  const again = await noticeDev(t, 'anna', 'web');
  assert.equal((await t.call('POST', `/avvisi/${again.dev}/push`, sub)).status, 200);
  assert.equal(t.env.DB.raw.prepare('SELECT COUNT(*) n FROM notice_devices WHERE endpoint IS NOT NULL').get().n, 1);
});

test('preferenze: ogni dispositivo manda solo quello che si e\' cambiato li\', e quello che ha scelto un altro resta', async () => {
  const t = await twoFriends();
  const anna = await t.login('anna', 'pwa'), bob = await t.login('bob', 'pwa');
  const mie = { device: {}, player: {}, langs: {} };
  assert.deepEqual((await t.call('GET', '/me/prefs', undefined, anna)).body, mie);
  await t.call('POST', '/me/prefs', { device: { posters: 'big' }, langs: { 'show:a': { sub: { lang: 'en' }, t: 1 } } }, anna);
  let r = await t.call('POST', '/me/prefs', { device: { anim: 'lite' }, langs: { 'show:b': { t: 2 } }, altro: { x: 1 } }, anna);
  assert.deepEqual(r.body, { device: { posters: 'big', anim: 'lite' }, player: {}, langs: { 'show:a': { sub: { lang: 'en' }, t: 1 }, 'show:b': { t: 2 } } });
  // Tolta, e una richiesta strana
  await t.call('POST', '/me/prefs', { device: { posters: null }, player: 'x' }, anna);
  assert.deepEqual((await t.call('GET', '/me/prefs', undefined, anna)).body.device, { anim: 'lite' });
  assert.equal((await t.call('POST', '/me/prefs', { player: { x: 'y'.repeat(60000) } }, anna)).status, 413);
  // I server le trovano tra le impostazioni, come quelle di prima; agli altri non si dicono
  r = await t.call('GET', '/settings', undefined, anna);
  assert.deepEqual([r.body.data.device.v, r.body.data.altro], [{ anim: 'lite' }, undefined]);
  assert.deepEqual((await t.call('GET', '/me/prefs', undefined, bob)).body, mie);
});

test('profili: principale + aggiunti, PIN, biglietto firmato, visti separati per profilo', async () => {
  const t = await twoFriends();
  const anna = await t.login('anna', 'pwa');
  let r = await t.call('GET', '/profiles', undefined, anna);
  assert.deepEqual(r.body.profiles.map((p) => [p.id, p.name, p.main]), [[0, 'anna', true]]);
  r = await t.call('POST', '/profiles', { name: 'Leo', avatar: 'fox', color: '#2ecc71' }, anna);
  assert.equal(r.status, 200);
  const leo = r.body.profile;
  assert.deepEqual([leo.name, leo.avatar, leo.pin, leo.kids], ['Leo', 'fox', false, undefined]);
  assert.equal((await t.call('POST', '/profiles', { name: 'leo' }, anna)).status, 409);
  assert.equal((await t.call('POST', '/profiles', { name: 'X', avatar: 'drago' }, anna)).status, 400);
  // Il principale si personalizza (anche il PIN)
  r = await t.call('PUT', '/profiles/0', { avatar: 'cat', pin: '1234' }, anna);
  assert.deepEqual([r.body.profile.avatar, r.body.profile.pin], ['cat', true]);
  assert.equal((await t.call('POST', '/profiles/0/open', {}, anna)).status, 412);
  assert.equal((await t.call('POST', '/profiles/0/open', { pin: '0000' }, anna)).status, 401);
  const open = await t.call('POST', '/profiles/0/open', { pin: '1234' }, anna);
  assert.equal(open.status, 200);
  const free = await t.call('POST', `/profiles/${leo.id}/open`, {}, anna);
  assert.equal(free.status, 200);
  const claims = JSON.parse(Buffer.from(free.body.ticket.split('.')[1], 'base64url'));
  assert.deepEqual([claims.typ, claims.sub, claims.pid], ['profile', String(t.anna), leo.id]);
  // Bob non vede ne' apre i profili di Anna
  const bob = await t.login('bob', 'pwa');
  assert.equal((await t.call('POST', `/profiles/${leo.id}/open`, {}, bob)).status, 404);
  assert.equal((await t.call('GET', `/state?profile=${leo.id}`, undefined, bob)).status, 404);
  // Visti: ognuno i suoi
  await t.call('POST', '/state', { rows: [{ k: 'm10', w: 1, t: 5 }] }, anna);
  await t.call('POST', `/state?profile=${leo.id}`, { rows: [{ k: 'm20', pos: 30, t: 5 }] }, anna);
  assert.deepEqual((await t.call('GET', '/state', undefined, anna)).body.rows.map((x) => x.k), ['m10']);
  assert.deepEqual((await t.call('GET', `/state?profile=${leo.id}`, undefined, anna)).body.rows.map((x) => x.k), ['m20']);
  // Da quando c'e' il PIN: cambia solo mettendone uno nuovo (chi era gia' dentro lo riscrive), e lo dice anche chi apre
  const since = async () => (await t.call('GET', '/profiles', undefined, anna)).body.profiles.map((p) => p.pin_at);
  const [mio, suo] = await since();
  assert.ok(mio > 0); assert.equal(suo, 0); assert.equal(open.body.profile.pin_at, mio); assert.equal(free.body.profile.pin_at, 0);
  await t.call('PUT', '/profiles/0', { name: 'Anna' }, anna);
  await t.call('PUT', '/profiles/' + leo.id, { pin: '4321' }, anna);
  const [uguale, messo] = await since();
  assert.equal(uguale, mio); assert.ok(messo > 0);
  await t.call('PUT', '/profiles/' + leo.id, { pin: '' }, anna);
  assert.deepEqual(await since(), [mio, messo]);
  // 5 PIN sbagliati: bloccato
  for (let i = 0; i < 5; i++) await t.call('POST', '/profiles/0/open', { pin: '9999' }, anna);
  assert.equal((await t.call('POST', '/profiles/0/open', { pin: '1234' }, anna)).status, 429);
  // Togliere un profilo toglie i suoi visti; il principale non si toglie
  assert.equal((await t.call('DELETE', '/profiles/0', undefined, anna)).status, 400);
  assert.equal((await t.call('DELETE', `/profiles/${leo.id}`, undefined, anna)).status, 200);
  assert.equal(t.env.DB.raw.prepare('SELECT COUNT(*) n FROM pstate').get().n, 0);
  // Al massimo 6 profili
  // Tolto un profilo, il suo numero non passa a quello nuovo (sui server ci sono ancora i suoi visti)
  const via = (await t.call('POST', '/profiles', { name: 'Via' }, anna)).body.profile.id;
  assert.equal((await t.call('DELETE', '/profiles/' + via, undefined, anna)).status, 200);
  const nuovo = (await t.call('POST', '/profiles', { name: 'Nuovo' }, anna)).body.profile.id;
  assert.ok(nuovo > via);
  assert.equal((await t.call('DELETE', '/profiles/' + nuovo, undefined, anna)).status, 200);
  for (const n of ['a1', 'a2', 'a3', 'a4', 'a5']) assert.equal((await t.call('POST', '/profiles', { name: n }, anna)).status, 200);
  assert.equal((await t.call('POST', '/profiles', { name: 'a6' }, anna)).status, 400);
});

test('collegamento con il codice: nuovo server, sostituzione sulla stessa macchina, credenziale come proprietario', async () => {
  const t = await twoFriends();
  const anna = await t.login('anna', 'pwa');
  const NEW = 'feedbeef';
  const MACHINE = 'ab'.repeat(16);
  // Senza codice un server nuovo non entra
  assert.equal((await t.call('POST', `/servers/${NEW}/claim`, {}, await t.login('anna', 'server'))).status, 428);
  // Il server vecchio (SID) della stessa macchina
  const old = (await t.call('POST', `/servers/${SID}/claim`, {}, await t.login('anna', 'server'))).body.credential;
  await t.call('POST', '/server/heartbeat', { name: 'Salotto', friends: true, machine: MACHINE }, old);
  // Reinstallazione: codice dal server nuovo
  const st = await t.call('POST', '/claim/start', { sid: NEW, machine: MACHINE, name: 'PC nuovo', version: '9' });
  assert.match(st.body.code, /^[A-Z2-9]{8}$/);
  assert.equal((await t.call('POST', '/claim/poll', { code: st.body.code, poll: st.body.poll })).body.status, 'pending');
  assert.equal((await t.call('POST', '/claim/poll', { code: st.body.code, poll: 'x' })).status, 404);
  let info = await t.call('GET', `/claim/${st.body.code}`, undefined, anna);
  assert.deepEqual(info.body.same_machine.map((s) => [s.sid, s.online]), [[SID, true]]);
  // Acceso: non si sostituisce
  assert.equal((await t.call('POST', `/claim/${st.body.code}`, { name: 'Salotto', replace: SID }, anna)).status, 409);
  t.env.DB.raw.prepare('UPDATE server_creds SET last_seen = 1 WHERE sid = ?').run(SID);
  // Un altro account non vede le macchine di Anna
  info = await t.call('GET', `/claim/${st.body.code}`, undefined, await t.login('bob', 'pwa'));
  assert.deepEqual(info.body.same_machine, []);
  const ok = await t.call('POST', `/claim/${st.body.code}`, { name: 'Salotto', replace: SID }, anna);
  assert.deepEqual([ok.status, ok.body.sid], [200, SID]);
  // Gia' fatto: chi l'ha collegato puo' ripetere, un altro account no
  assert.deepEqual((await t.call('POST', `/claim/${st.body.code}`, { name: 'Salotto' }, anna)).body, ok.body);
  assert.equal((await t.call('POST', `/claim/${st.body.code}`, { name: 'Salotto' }, await t.login('bob', 'pwa'))).status, 409);
  const done = await t.call('POST', '/claim/poll', { code: st.body.code, poll: st.body.poll });
  assert.deepEqual(await t.call('POST', '/claim/poll', { code: st.body.code, poll: st.body.poll }), done);
  assert.deepEqual([done.body.status, done.body.sid, done.body.owner.username, done.body.name], ['done', SID, 'anna', 'Salotto']);
  // La credenziale vecchia non vale piu', la nuova si'
  assert.equal((await t.call('POST', '/server/heartbeat', { name: 'x' }, old)).status, 401);
  const cred = done.body.credential;
  assert.equal((await t.call('POST', '/server/heartbeat', { name: 'Salotto', friends: true, machine: MACHINE }, cred)).status, 200);
  // Bob (amico) continua a vedere lo stesso server
  const theirs = await t.call('GET', '/servers', undefined, await t.login('bob', 'pwa'));
  assert.deepEqual(theirs.body.servers.map((s) => s.sid), [SID]);
  const mine = await t.call('GET', '/servers', undefined, anna);
  assert.deepEqual(mine.body.servers.map((s) => [s.sid, s.name, s.machine]), [[SID, 'Salotto', MACHINE]]);
  // Seconda installazione sulla stessa macchina, entrambe accese: separate, nome unico
  const st2 = await t.call('POST', '/claim/start', { sid: NEW, machine: MACHINE, name: 'Docker' });
  assert.equal((await t.call('POST', `/claim/${st2.body.code}`, { name: 'salotto' }, anna)).status, 409);
  assert.equal((await t.call('POST', `/claim/${st2.body.code}`, { name: 'Salotto (Docker)' }, anna)).status, 200);
  const c2 = (await t.call('POST', '/claim/poll', { code: st2.body.code, poll: st2.body.poll })).body;
  assert.equal(c2.sid, NEW);
  // Con la credenziale il server legge visti e profili del proprietario, non altro
  await t.call('POST', '/state', { rows: [{ k: 'm1', w: 1, t: 5 }] }, anna);
  assert.deepEqual((await t.call('GET', '/state', undefined, c2.credential)).body.rows.map((x) => x.k), ['m1']);
  assert.equal((await t.call('GET', '/profiles', undefined, c2.credential)).status, 200);
  assert.equal((await t.call('GET', '/devices', undefined, c2.credential)).status, 403);
  assert.equal((await t.call('POST', '/password', {}, c2.credential)).status, 403);
  // Il biglietto di un profilo lo verifica anche il server senza cryptography
  const tk = (await t.call('POST', '/profiles/0/open', {}, c2.credential)).body.ticket;
  assert.equal((await t.call('POST', '/server/verify', { token: tk }, c2.credential)).status, 200);
  const bobTk = (await t.call('POST', '/profiles/0/open', {}, await t.login('bob', 'pwa'))).body.ticket;
  assert.equal((await t.call('POST', '/server/verify', { token: bobTk }, c2.credential)).status, 403);
});

test('la TV entra dal telefono: codice, conferma con l\'account, e il suo gettone', async () => {
  const t = setup();
  t.addUser('anna');
  t.addUser('bob');
  const start = await t.call('POST', '/tv/start', { device: 'TV Sony' });
  assert.equal(start.status, 200);
  const { code, poll } = start.body;
  assert.match(code, /^[A-Z2-9]{8}$/);
  assert.equal(start.body.url, 'https://acc.test/#/tv/' + code);
  assert.deepEqual((await t.call('POST', '/tv/poll', { poll })).body, { done: false, seen: false });
  // Il telefono apre il QR: la TV lo sa
  assert.equal((await t.call('POST', '/tv/' + code + '/seen', {})).status, 200);
  assert.equal((await t.call('POST', '/tv/poll', { poll })).body.seen, true);
  // Il segreto per ritirare il gettone non e' il codice
  assert.equal((await t.call('POST', '/tv/poll', { poll: code })).status, 404);
  // Senza account non si conferma
  assert.equal((await t.call('POST', '/tv/' + code, {})).status, 401);
  const phone = await t.login('anna', 'pwa');
  const info = await t.call('GET', '/tv/' + code.slice(0, 4) + '-' + code.slice(4).toLowerCase(), undefined, phone);
  assert.equal(info.body.device, 'TV Sony');
  assert.equal((await t.call('POST', '/tv/' + code, {}, phone)).body.ok, true);
  // Un altro account non se la prende
  assert.equal((await t.call('POST', '/tv/' + code, {}, await t.login('bob', 'pwa'))).status, 409);
  const done = await t.call('POST', '/tv/poll', { poll });
  assert.equal(done.body.done, true);
  assert.equal(done.body.user.username, 'anna');
  const me = await t.call('GET', '/me', undefined, done.body.token);
  assert.equal(me.body.user.username, 'anna');
  const devs = await t.call('GET', '/devices', undefined, done.body.token);
  assert.ok(devs.body.devices.some((d) => d.kind === 'tv' && d.label === 'TV Sony' && d.current));
  // La risposta si era persa: chiede di nuovo, ed e' lo stesso gettone. Dopo un minuto il codice non c'e' piu'
  assert.deepEqual((await t.call('POST', '/tv/poll', { poll })).body, done.body);
  assert.equal((await t.call('GET', '/devices', undefined, phone)).body.devices.filter((d) => d.kind === 'tv').length, 1);
  assert.equal((await t.call('POST', '/tv/' + code, {}, await t.login('bob', 'pwa'))).status, 409);
  const left = t.env.DB.raw.prepare('SELECT exp FROM tv_links').get().exp - Date.now() / 1000;
  assert.ok(left > 50 && left <= 60);
  t.env.DB.raw.prepare('UPDATE tv_links SET exp = 1').run();
  assert.equal((await t.call('POST', '/tv/poll', { poll })).status, 404);
  assert.equal((await t.call('GET', '/tv/' + code, undefined, phone)).status, 404);
  // Scritto a mano nel browser: alla pagina della PWA
  const r = await worker.fetch(new Request('https://acc.test/tv'), t.env);
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('Location'), 'https://acc.test/#/tv');
});

// ---- Entra con Google (Google finto)

function fakeGoogle(env, claims) {
  const st = { form: null };
  const fetch = async (input, init = {}) => {
    const url = String(input.url || input);
    if (url === 'https://oauth2.googleapis.com/token') {
      st.form = new URLSearchParams(init.body);
      const c = typeof claims === 'function' ? claims() : claims;
      const part = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
      return new Response(JSON.stringify({ id_token: part({ alg: 'RS256' }) + '.' + part({
        iss: 'https://accounts.google.com', aud: env.GOOGLE_CLIENT_ID, exp: Date.now() / 1000 + 600, nonce: st.nonce, ...c
      }) + '.x' }));
    }
    return new Response('{}', { status: 404 });
  };
  return { st, fetch };
}

async function googleGo(t, code, g, cookie) {
  const headers = cookie ? { Cookie: cookie } : {};
  const r = cookie
    ? await worker.fetch(new Request('https://acc.test/g/' + code, { headers }), t.env)
    : await worker.fetch(new Request('https://acc.test/g/' + code, { method: 'POST' }), t.env);
  assert.equal(r.status, 303);
  const to = new URL(r.headers.get('Location'));
  assert.equal(to.host, 'accounts.google.com');
  assert.equal(to.searchParams.get('code_challenge_method'), 'S256');
  g.st.nonce = to.searchParams.get('nonce');
  g.st.challenge = to.searchParams.get('code_challenge');
  return to;
}

async function googleBack(t, to) {
  const r = await worker.fetch(new Request('https://acc.test/google/callback?code=c&state=' + encodeURIComponent(to.searchParams.get('state')),
    { headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 14)' } }), t.env);
  return { status: r.status, html: await r.text() };
}

test('google: dalla TV, account sbagliato si riprova, poi entra (PKCE, nonce, stato)', async () => {
  const t = setup();
  t.env.GOOGLE_CLIENT_ID = 'cid';
  t.env.GOOGLE_CLIENT_SECRET = 'sec';
  const anna = t.addUser('anna');
  t.env.DB.raw.prepare('UPDATE users SET google_email = ? WHERE id = ?').run('anna@example.com', anna);
  let who = { sub: 'g-bob', email: 'bob@example.com', email_verified: true };
  const g = fakeGoogle(t.env, () => who);
  const real = globalThis.fetch;
  globalThis.fetch = g.fetch;
  try {
    const start = await t.call('POST', '/google/start', { kind: 'tv', device: 'TV Sony', hint: 'anna@example.com' });
    const { code, poll } = start.body;
    assert.deepEqual((await t.call('POST', '/google/poll', { poll })).body, { done: false, seen: false, note: '' });
    // Il telefono apre il codice: la TV lo sa
    const page = await worker.fetch(new Request('https://acc.test/g/' + code), t.env);
    assert.equal(page.status, 200);
    assert.equal((await t.call('POST', '/google/poll', { poll })).body.seen, true);
    // Da un altro sito non si va dritti a Google: prima la pagina, che dice quale dispositivo entra
    const far = await worker.fetch(new Request('https://acc.test/g/' + code, { method: 'POST', headers: { 'Sec-Fetch-Site': 'cross-site' } }), t.env);
    assert.deepEqual([far.status, far.headers.get('Location')], [302, '/g/' + code]);
    const to = await googleGo(t, code, g);
    assert.equal(to.searchParams.get('login_hint'), 'anna@example.com');
    // Account Google sconosciuto: il codice resta buono e la TV legge il motivo
    const bad = await googleBack(t, to);
    assert.equal(bad.status, 403);
    assert.match(bad.html, /Prova con un altro account Google/);
    const mid = (await t.call('POST', '/google/poll', { poll })).body;
    assert.equal(mid.done, false);
    assert.match(mid.note, /bob@example\.com/);
    // Il vecchio state non vale piu'
    assert.equal((await googleBack(t, to)).status, 400);
    // Con l'account giusto
    who = { sub: 'g-anna', email: 'anna@example.com', email_verified: true };
    const to2 = await googleGo(t, code, g);
    const ok = await googleBack(t, to2);
    assert.equal(ok.status, 200);
    assert.match(ok.html, /La TV entra da sola/);
    const v = g.st.form.get('code_verifier');
    assert.equal(createHash('sha256').update(v).digest('base64url'), g.st.challenge, 'PKCE');
    const done = (await t.call('POST', '/google/poll', { poll })).body;
    assert.equal(done.done, true);
    assert.equal(done.user.username, 'anna');
    assert.equal(done.user.google, 'anna@example.com');
    // La risposta si era persa: chiede di nuovo, ed e' lo stesso gettone. Il codice non fa entrare nessun altro
    assert.deepEqual((await t.call('POST', '/google/poll', { poll })).body, done);
    assert.equal((await worker.fetch(new Request('https://acc.test/g/' + code), t.env)).status, 404);
    t.env.DB.raw.prepare('UPDATE google_flows SET exp = 1').run();
    assert.equal((await t.call('POST', '/google/poll', { poll })).status, 404);
  } finally {
    globalThis.fetch = real;
  }
});

test('google: un nonce diverso non entra; lo stesso browser salta la conferma', async () => {
  const t = setup();
  t.env.GOOGLE_CLIENT_ID = 'cid';
  t.env.GOOGLE_CLIENT_SECRET = 'sec';
  const anna = t.addUser('anna');
  t.env.DB.raw.prepare('UPDATE users SET google_sub = ?, google_email = ? WHERE id = ?').run('g-anna', 'anna@example.com', anna);
  let extra = { nonce: 'altro' };
  const g = fakeGoogle(t.env, () => ({ sub: 'g-anna', email: 'anna@example.com', email_verified: true, ...extra }));
  const real = globalThis.fetch;
  globalThis.fetch = g.fetch;
  try {
    const res = await worker.fetch(new Request('https://acc.test/google/start', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'browser', back: 'https://acc.test/#/home' }) }), t.env);
    const start = await res.json();
    assert.equal(res.status, 200, JSON.stringify(start));
    const cookie = res.headers.get('Set-Cookie').split(';')[0];
    assert.match(cookie, new RegExp('^bpg=' + start.code + '\.'));
    // Senza il cookie: la pagina di conferma
    assert.equal((await worker.fetch(new Request('https://acc.test/g/' + start.code), t.env)).status, 200);
    // Col cookie: dritto a Google
    const to = await googleGo(t, start.code, g, cookie);
    assert.equal((await googleBack(t, to)).status, 403);
    assert.equal((await t.call('POST', '/google/poll', { poll: start.poll })).body.done, false);
    extra = {};
    const ok = await googleBack(t, await googleGo(t, start.code, g));
    assert.equal(ok.status, 200);
    assert.match(ok.html, /window\.close/);
    assert.match(ok.html, /href="https:\/\/acc\.test\/#\/home"/);
    assert.ok((await t.call('POST', '/google/poll', { poll: start.poll })).body.token);
  } finally {
    globalThis.fetch = real;
  }
});

test('google: «back» solo verso questo servizio', async () => {
  const t = setup();
  t.env.GOOGLE_CLIENT_ID = 'cid';
  t.env.GOOGLE_CLIENT_SECRET = 'sec';
  await t.call('POST', '/google/start', { kind: 'browser', back: 'https://evil.test/x' });
  await t.call('POST', '/google/start', { kind: 'browser', back: 'https://acc.test/#/home' });
  const backs = t.env.DB.raw.prepare('SELECT back FROM google_flows ORDER BY rowid').all().map((r) => r.back);
  assert.deepEqual(backs, [null, 'https://acc.test/#/home']);
});

test('conferma che sei tu: con la password o il codice', async () => {
  const t = setup();
  t.addUser('anna');
  const tok = await t.login('anna', 'pwa');
  t.env.DB.raw.prepare('UPDATE sessions SET created = 0').run();
  assert.equal((await t.call('GET', '/sec', undefined, tok)).body.verified_until, 0);
  // Una password sbagliata non e' un accesso scaduto: l'app resta dentro
  const wrong = await t.call('POST', '/reauth', { verifier: 'b'.repeat(64) }, tok);
  assert.deepEqual([wrong.status, wrong.body], [400, { detail: 'La password non è giusta' }]);
  const out = await t.call('GET', '/sec', undefined, 'f'.repeat(64));
  assert.deepEqual([out.status, out.body.expired], [401, true]);
  assert.equal((await t.call('POST', '/reauth', {}, tok)).status, 400);
  assert.equal((await t.call('POST', '/reauth', { verifier: VER }, tok)).status, 200);
  assert.ok((await t.call('GET', '/sec', undefined, tok)).body.verified_until > 0);
});

test('cambiare come si entra: serve la conferma, e un avviso va all\'email di prima', async () => {
  const t = setup();
  Object.assign(t.env, { BREVO_API_KEY: 'x', GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'sec' });
  t.addUser('anna');
  const tok = await t.login('anna', 'pwa');
  const g = fakeGoogle(t.env, { sub: 'g-anna', email: 'anna.g@example.com', email_verified: true });
  const mails = [], real = globalThis.fetch;
  globalThis.fetch = async (u, o) => {
    if (!String(u.url || u).includes('brevo')) return g.fetch(u, o);
    const m = JSON.parse(o.body);
    mails.push(m.to[0].email + ': ' + m.textContent.split('\n\n')[1]);
    return new Response('{}');
  };
  const longAgo = () => t.env.DB.raw.prepare('UPDATE sessions SET created = 0, reauth = 0').run();
  const call = async (...a) => { const r = await t.call(...a, tok); return r.body.reauth ? 'conferma' : r.status; };
  // Entrati da tempo: prima la conferma, poi si riprova
  const change = async (...a) => {
    longAgo();
    assert.equal(await call(...a), 'conferma', a[1]);
    await t.call('POST', '/reauth', { verifier: VER }, tok);
    return t.call(...a, tok);
  };
  try {
    assert.equal((await change('PUT', '/email', { email: 'anna@example.com' })).body.user.email, 'anna@example.com');
    assert.equal(mails.length, 0);          // non c'era un indirizzo a cui scrivere
    longAgo();
    assert.equal(await call('PUT', '/email', { email: 'anna@example.com' }), 200);   // la stessa: niente da confermare
    const start = (await change('POST', '/google/start', { link: true, kind: 'browser' })).body;
    assert.equal((await googleBack(t, await googleGo(t, start.code, g))).status, 200);
    assert.equal((await change('DELETE', '/google', undefined)).status, 200);
    assert.equal((await change('PUT', '/email', { email: 'nuova@example.com' })).status, 200);
    assert.equal((await t.call('POST', '/password', { verifier: VER, new_verifier: 'c'.repeat(64) }, tok)).status, 200);
    assert.deepEqual(mails, [
      'anna@example.com: ora si entra nel tuo account anche con Google (anna.g@example.com).',
      'anna@example.com: Google è stato scollegato dal tuo account.',
      'anna@example.com: l\'email del tuo account ora è nuova@example.com.',
      'nuova@example.com: la password del tuo account è cambiata.']);
  } finally {
    globalThis.fetch = real;
  }
});

test('conferma che sei tu: anche per il PIN di un profilo e per ogni modifica da Amministrazione', async () => {
  const t = setup();
  const anna = t.addUser('anna'), bob = t.addUser('bob');
  t.env.DB.raw.prepare('UPDATE users SET admin = 1 WHERE id = ?').run(anna);
  const tok = await t.login('anna', 'pwa');
  const longAgo = () => t.env.DB.raw.prepare('UPDATE sessions SET created = 0, reauth = 0').run();
  const call = async (...a) => { const r = await t.call(...a, tok); return r.body.reauth ? 'conferma' : r.status; };
  longAgo();
  // Un PIN nuovo si mette e basta; per cambiarlo, toglierlo o togliere il profilo serve la password
  assert.equal(await call('PUT', '/profiles/0', { pin: '1234' }), 200);
  assert.equal(await call('PUT', '/profiles/0', { name: 'Anna' }), 200);
  assert.equal(await call('PUT', '/profiles/0', { pin: '' }), 'conferma');
  const pid = (await t.call('POST', '/profiles', { name: 'Papà', pin: '4321' }, tok)).body.profile.id;
  assert.equal(await call('DELETE', '/profiles/' + pid, undefined), 'conferma');
  // Amministrazione: si guarda, ma non si cambia niente (nemmeno il proprio account)
  assert.equal(await call('GET', '/admin/users', undefined), 200);
  assert.equal(await call('PUT', `/admin/users/${anna}/email`, { email: 'io@example.com' }), 'conferma');
  assert.equal(await call('PUT', `/admin/users/${bob}/role`, { role: 'admin' }), 'conferma');
  await t.call('POST', '/reauth', { verifier: VER }, tok);
  assert.equal(await call('PUT', '/profiles/0', { pin: '' }), 200);
  assert.equal(await call('DELETE', '/profiles/' + pid, undefined), 200);
  assert.equal(await call('PUT', `/admin/users/${bob}/role`, { role: 'admin' }), 200);
});

// ---- Verifica in due passaggi (TOTP)

function totpCode(secret, offset = 0) {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0, val = 0;
  const key = [];
  for (const c of secret) { val = (val << 5) | A.indexOf(c); bits += 5; if (bits >= 8) { key.push((val >>> (bits - 8)) & 255); bits -= 8; } }
  const step = Math.floor(Date.now() / 1000 / 30) + offset;
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', Buffer.from(key)).update(msg).digest();
  const o = h[19] & 15;
  return String((((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1000000).padStart(6, '0');
}

test('2FA: si attiva con un codice giusto, poi dopo la password serve il codice (o uno di recupero)', async () => {
  const t = setup();
  t.addUser('anna');
  const tok = await t.login('anna', 'pwa');
  assert.equal((await t.call('GET', '/2fa', undefined, tok)).body.on, false);
  // Sessione vecchia: prima conferma chi sei
  t.env.DB.raw.prepare('UPDATE sessions SET created = 0').run();
  assert.deepEqual((await t.call('POST', '/2fa/setup', {}, tok)).body.reauth, { password: true, code: false });
  await t.call('POST', '/reauth', { verifier: VER }, tok);
  const st = (await t.call('POST', '/2fa/setup', {}, tok)).body;
  assert.match(st.uri, /^otpauth:\/\/totp\/BunkerPlex%3Aanna\?secret=[A-Z2-7]{32}&issuer=BunkerPlex/);
  assert.equal((await t.call('POST', '/2fa/enable', { code: '000000' === totpCode(st.secret) ? '111111' : '000000' }, tok)).status, 400);
  const en = (await t.call('POST', '/2fa/enable', { code: totpCode(st.secret) }, tok)).body;
  assert.equal(en.on, true);
  assert.equal(en.recovery.length, 10);
  assert.match(en.recovery[0], /^[A-Z2-9]{5}-[A-Z2-9]{5}$/);

  // Password giusta: niente gettone, serve il codice
  const first = (await t.call('POST', '/login', { username: 'anna', verifier: VER, device: 'PC', kind: 'pwa' })).body;
  assert.equal(first.need_2fa, true);
  assert.equal(first.token, undefined);
  // Lo stesso codice usato per attivare non vale di nuovo; uno sbagliato conta un tentativo
  assert.equal((await t.call('POST', '/login/2fa', { ticket: first.ticket, code: totpCode(st.secret) })).status, 401);
  const ok = await t.call('POST', '/login/2fa', { ticket: first.ticket, code: totpCode(st.secret, 1) });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.user.totp, true);
  // Il biglietto vale una volta
  assert.equal((await t.call('POST', '/login/2fa', { ticket: first.ticket, code: en.recovery[0] })).status, 401);

  // Codice di recupero: una volta sola
  const second = (await t.call('POST', '/login', { username: 'anna', verifier: VER })).body;
  assert.equal((await t.call('POST', '/login/2fa', { ticket: second.ticket, code: en.recovery[0].toLowerCase() })).status, 200);
  const third = (await t.call('POST', '/login', { username: 'anna', verifier: VER })).body;
  assert.equal((await t.call('POST', '/login/2fa', { ticket: third.ticket, code: en.recovery[0] })).status, 401);
  assert.equal((await t.call('GET', '/2fa', undefined, ok.body.token)).body.recovery_left, 9);

  // Troppi tentativi (uno sbagliato c'e' gia'): per qualche minuto non vale neanche il codice giusto
  for (let i = 0; i < 4; i++) await t.call('POST', '/login/2fa', { ticket: third.ticket, code: '999999' });
  assert.equal((await t.call('POST', '/login/2fa', { ticket: third.ticket, code: en.recovery[1] })).status, 429);
  t.env.DB.raw.exec('UPDATE tries SET until = 0');

  // Disattivare: conferma + codice. Il codice c'e' gia' nella richiesta (e vale una volta sola): si conferma con la password
  const tok2 = ok.body.token;
  t.env.DB.raw.exec('UPDATE sessions SET created = 0, reauth = 0');
  assert.deepEqual((await t.call('POST', '/2fa/disable', { code: '123' }, tok2)).body.reauth, { password: true, code: false });
  assert.deepEqual((await t.call('DELETE', '/2fa/trust', undefined, tok2)).body.reauth, { password: true, code: true });
  await t.call('POST', '/reauth', { verifier: VER }, tok2);
  assert.equal((await t.call('POST', '/2fa/disable', { code: '123' }, tok2)).status, 400);
  assert.equal((await t.call('POST', '/2fa/disable', { code: en.recovery[2] }, tok2)).body.on, false);
  assert.equal((await t.call('POST', '/2fa/disable', { code: en.recovery[2] }, tok2)).body.on, false);     // la risposta si era persa
  assert.ok((await t.call('POST', '/login', { username: 'anna', verifier: VER })).body.token);
});

test('2FA: «Ricorda questo dispositivo» salta il codice per quell’account, finche’ non si cambia la password', async () => {
  const t = setup();
  t.addUser('anna');
  t.addUser('bob');
  const tok = await t.login('anna', 'pwa');
  const st = (await t.call('POST', '/2fa/setup', {}, tok)).body;
  await t.call('POST', '/2fa/enable', { code: totpCode(st.secret) }, tok);
  const first = (await t.call('POST', '/login', { username: 'anna', verifier: VER })).body;
  const ok = (await t.call('POST', '/login/2fa', { ticket: first.ticket, code: totpCode(st.secret, 1), remember: true, device: 'Pixel' })).body;
  assert.match(ok.trust, /^[0-9a-f]{64}$/);
  // Con il gettone: niente codice
  assert.ok((await t.call('POST', '/login', { username: 'anna', verifier: VER, trust: ok.trust })).body.token);
  assert.equal((await t.call('GET', '/2fa', undefined, ok.token)).body.trusted, 1);
  // Gettone inventato: serve il codice
  assert.equal((await t.call('POST', '/login', { username: 'anna', verifier: VER, trust: 'f'.repeat(64) })).body.need_2fa, true);
  // Password nuova: il dispositivo non e' piu' ricordato
  assert.equal((await t.call('POST', '/password', { verifier: VER, new_verifier: 'c'.repeat(64) }, ok.token)).status, 200);
  assert.equal((await t.call('POST', '/login', { username: 'anna', verifier: 'c'.repeat(64), trust: ok.trust })).body.need_2fa, true);
});

// ---- Aggiornamento dell'app Android: notifica a tutti i telefoni (topic FCM)

function fakeAppReleases(net) {
  const gh = { tags: ['app-v3.9', 'app-v3.14', 'app-v3.14.1', 'tv-v1.15', 'v3.42'], codes: { 'app-v3.14.1': 29900000, 'app-v3.14': 29890000 },
    noAssets: new Set(), calls: 0 };
  const api = 'https://api.github.com/repos/xFra96/bunkerplex/';
  const fetch = async (input, init = {}) => {
    const url = String(input.url || input);
    if (url.startsWith(api)) {
      gh.calls++;
      const path = url.slice(api.length);
      if (path === 'git/matching-refs/tags/app-v') {
        return new Response(JSON.stringify(gh.tags.filter((t) => t.startsWith('app-v')).map((t) => ({ ref: 'refs/tags/' + t }))));
      }
      return new Response('{}', { status: 404 });
    }
    const m = url.match(/^https:\/\/github\.com\/xFra96\/bunkerplex\/releases\/download\/(.+)\/BunkerPlex\.json$/);
    if (m) {
      if (!gh.codes[m[1]] || gh.noAssets.has(m[1])) return new Response('Not Found', { status: 404 });
      return new Response(JSON.stringify({ version: m[1].slice(5), code: gh.codes[m[1]], min_server_api: 1 }));
    }
    return net.fetch(input, init);
  };
  return { gh, fetch };
}

test("aggiornamento dell'app: un avviso FCM al topic, di giorno e una volta al giorno", async (ctx) => {
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 22, 1, 17) });      // le 2:17 di notte in Italia
  const t = setup();
  const net = fakeFcm();
  const fake = fakeAppReleases(net);
  const later = async (hours) => {
    ctx.mock.timers.tick(hours * 3600 * 1000);
    await withNet(fake, () => worker.scheduled({ cron: '17 * * * *' }, t.env));
  };

  // Senza FCM configurato, o di notte, non si chiede niente a GitHub
  await later(8);
  t.env.FCM_SERVICE_ACCOUNT = JSON.stringify(net.sa);
  await later(12);
  assert.deepEqual([fake.gh.calls, net.st.sent.length], [0, 0]);

  await later(12);                                 // le 10:17
  assert.equal(net.st.sent.length, 1);
  const m = net.st.sent[0];
  assert.equal(m.topic, 'app-update');
  assert.equal(m.token, undefined);
  assert.equal(m.android.priority, 'high');
  assert.equal(m.notification, undefined, "messaggio data: la notifica la fa l'app");
  assert.deepEqual(m.data, { kind: 'app_update', code: '29900000', name: '3.14.1' });

  // Una versione nuova lo stesso giorno: aspetta il giorno dopo
  fake.gh.tags.push('app-v3.15');
  fake.gh.codes['app-v3.15'] = 29950000;
  await later(3);
  assert.equal(net.st.sent.length, 1);

  // Senza allegati ancora: resta la precedente, niente avviso. FCM non risponde: ci riprova il giro dopo
  fake.gh.noAssets.add('app-v3.15');
  await later(20);                                 // le 9:17
  assert.equal(net.st.sent.length, 1);
  fake.gh.noAssets.delete('app-v3.15');
  const ok = net.st.reply;
  net.st.reply = () => new Response('{}', { status: 503 });
  await later(1);
  assert.equal(t.env.DB.raw.prepare("SELECT v FROM kv WHERE k = 'app_update'").get().v, '29900000');
  net.st.reply = ok;
  await later(1);
  const last = net.st.sent[net.st.sent.length - 1];
  assert.deepEqual([last.topic, last.data.code, last.data.name], ['app-update', '29950000', '3.15']);

  // Stessa versione: nessun secondo avviso
  const sent = net.st.sent.length;
  await later(24);
  assert.equal(net.st.sent.length, sent);

  // Chi non ha un server scarica da qui la stessa app
  const get = await withNet(fake, () => t.call('GET', '/app/BunkerPlex.apk'));
  assert.deepEqual([get.status, get.to], [302, 'https://github.com/xFra96/bunkerplex/releases/download/app-v3.15/BunkerPlex.apk']);

  // Il cron settimanale di Brevo non manda avvisi
  fake.gh.tags.push('app-v3.16');
  fake.gh.codes['app-v3.16'] = 29960000;
  await withNet(fake, () => worker.scheduled({ cron: '0 6 * * 1' }, t.env));
  assert.equal(net.st.sent.length, sent);
});

test('il server collegato con il codice manda gli avvisi al telefono del proprietario', async () => {
  const t = await twoFriends();
  const annaPc = await t.login('anna', 'server', 'PC di Anna');
  const cred = (await t.call('POST', `/servers/${SID}/claim`, { name: 'PC Anna' }, annaPc)).body.credential;
  const net = fakeFcm();
  t.env.FCM_SERVICE_ACCOUNT = JSON.stringify(net.sa);
  const anna = await noticeDev(t, 'anna');
  await t.call('POST', `/avvisi/${anna.dev}/fcm`, { token: FCM_TOK });

  const r = await withNet(net, () => t.call('POST', '/notices',
    { title: 'Nuovi titoli', body: 'Dune' }, cred));
  assert.deepEqual([r.status, r.body.sent], [200, 1]);
  const m = net.st.sent[net.st.sent.length - 1];
  assert.deepEqual([m.token, m.data.title], [FCM_TOK, 'Nuovi titoli']);
  // L'aggiornamento del server finisce solo nella campanella
  const pushed = net.st.sent.length;
  await withNet(net, () => t.call('POST', '/notices',
    { kind: 'update', title: 'BunkerPlex aggiornato', body: 'PC Anna è passato alla versione 3.42.4.' }, cred));
  assert.equal(net.st.sent.length, pushed);
  const list = await t.call('GET', '/notices', undefined, cred);
  assert.equal(list.status, 200);
  assert.equal(list.body.notices[0].title, 'BunkerPlex aggiornato');
  // Il resto dell'account resta fuori dalla credenziale del server
  assert.equal((await t.call('POST', '/notices/devices', { kind: 'android', label: 'x' }, cred)).status, 403);
});

test('la release annunciata da GitHub: la chiedono i server, e la scarica chi installa', async () => {
  const t = await twoFriends();
  const C = 'ab12'.repeat(10);
  assert.equal((await t.call('GET', '/release')).body.release, null);
  assert.equal((await t.call('GET', '/scarica')).status, 404);
  // Senza RELEASE_KEY non si annuncia niente
  assert.equal((await t.call('POST', '/release', { commit: C, version: 'v3.43' }, 'x'.repeat(32))).status, 401);
  t.env.RELEASE_KEY = 'r'.repeat(40);
  assert.equal((await t.call('POST', '/release', { commit: C, version: 'v3.43' }, 'x'.repeat(40))).status, 401);
  assert.equal((await t.call('POST', '/release', { commit: C, version: 'v3.43' }, await t.login('anna', 'server'))).status, 401);
  assert.equal((await t.call('POST', '/release', { commit: 'zz', version: '3.43' }, t.env.RELEASE_KEY)).status, 400);
  assert.equal((await t.call('POST', '/release', { commit: C, version: '' }, t.env.RELEASE_KEY)).status, 400);
  assert.equal((await t.call('POST', '/release', { commit: C, version: 'v3.43' }, t.env.RELEASE_KEY)).status, 200);
  const rel = (await t.call('GET', '/release')).body.release;
  assert.deepEqual([rel.commit, rel.version], [C, '3.43']);
  assert.equal((await t.call('GET', '/scarica')).to, 'https://github.com/xFra96/bunkerplex/releases/download/v3.43/BunkerPlex.zip');
});

test('TV Samsung: il DUID aspetta, chi amministra entra in Samsung, GitHub fa il certificato', async () => {
  const t = setup();
  t.env.RELEASE_KEY = 'r'.repeat(32);
  const anna = t.addUser('anna');
  t.addUser('bob');
  t.env.DB.raw.prepare('UPDATE users SET admin = 1 WHERE id = ?').run(anna);
  const gh = (method, b) => t.call(method, '/samsung/job', b, t.env.RELEASE_KEY);
  const DUID = 'ABCDEFGHIJKLMNOP1234';
  assert.deepEqual((await t.call('GET', '/samsung/tv/' + DUID)).body, { state: 'unknown' });
  // Senza account si aggiunge lo stesso (poche al giorno per indirizzo), con un DUID strano no
  const anon = await t.call('POST', '/samsung/tv', { duid: 'ANONIMA00001', model: 'QE50' }, undefined, '1.2.3.4');
  assert.equal(anon.body.state, 'waiting');
  for (let k = 2; k <= 5; k++) await t.call('POST', '/samsung/tv', { duid: 'ANONIMA0000' + k }, undefined, '1.2.3.4');
  assert.equal((await t.call('POST', '/samsung/tv', { duid: 'ANONIMA00006' }, undefined, '1.2.3.4')).status, 429);
  assert.equal((await t.call('POST', '/samsung/tv', { duid: 'ANONIMA00001' }, undefined, '1.2.3.4')).status, 200);
  for (let k = 1; k <= 5; k++) t.env.DB.raw.prepare('DELETE FROM samsung_tvs WHERE duid = ?').run('ANONIMA0000' + k);
  t.env.DB.raw.prepare("DELETE FROM notices").run();
  const bob = await t.login('bob', 'pwa');
  assert.equal((await t.call('POST', '/samsung/tv', { duid: 'x y' }, bob)).status, 400);
  const add = await t.call('POST', '/samsung/tv', { duid: DUID, model: 'QE55', name: 'Salotto' }, bob);
  assert.equal(add.body.state, 'waiting');
  assert.equal(add.body.login, true);
  // Chi amministra lo sa (avviso), gli altri non vedono il pannello
  const n = t.env.DB.raw.prepare("SELECT COUNT(*) n FROM notices WHERE user_id = ? AND kind = 'samsung'").get(anna).n;
  assert.equal(Number(n), 1);
  assert.equal((await t.call('GET', '/samsung/admin', undefined, bob)).status, 403);
  // GitHub: c'e' da fare ma niente gettone
  assert.equal((await t.call('GET', '/samsung/job')).status, 401);
  let job = (await gh('GET')).body;
  assert.equal(job.need, true);
  assert.equal(job.token, null);
  // Chi amministra entra in Samsung dal telefono
  const admin = await t.login('anna', 'pwa');
  assert.equal((await t.call('POST', '/samsung/login', { code: '{"nope":1}' }, admin)).status, 400);
  const code = JSON.stringify({ access_token: 'tok', userId: 'u1', inputEmailID: 'a%40b.it', access_token_expires_in: '86400' });
  assert.equal((await t.call('POST', '/samsung/login', { code }, admin)).body.ok, true);
  assert.equal((await t.call('POST', '/samsung/login', { code }, bob)).status, 403);
  job = (await gh('GET')).body;
  assert.deepEqual(job.duids, [DUID]);
  assert.deepEqual(job.token, { access_token: 'tok', user_id: 'u1', email: 'a@b.it' });
  // Gettone scaduto per Samsung: si butta e chi amministra viene avvisato
  await gh('POST', { error: 'token', detail: 'expired' });
  assert.equal((await gh('GET')).body.token, null);
  assert.equal((await t.call('GET', '/samsung/admin', undefined, admin)).body.login, null);
  await t.call('POST', '/samsung/login', { code }, admin);
  // Fatto: la TV e' nel certificato, i .p12 restano al servizio
  await gh('POST', { listed: [DUID, 'bad!'], keys: { author: 'QQ==', distributor: 'Qg==' }, version: '1.0.2',
    author_until: 2e9, distributor_until: 1.9e9 });
  assert.deepEqual((await t.call('GET', '/samsung/tv/' + DUID)).body, { state: 'ready', version: '1.0.2' });
  job = (await gh('GET')).body;
  assert.equal(job.need, false);
  assert.equal(job.token, null);
  assert.deepEqual(job.keys, { author: 'QQ==', distributor: 'Qg==' });
  const st = (await t.call('GET', '/samsung/admin', undefined, admin)).body;
  assert.equal(st.cert.tvs, 1);
  assert.equal(st.tvs[0].who, 'bob');
  assert.equal(st.tvs[0].ready, true);
  // Una TV nuova: di nuovo da fare, la prima resta
  await t.call('POST', '/samsung/tv', { duid: 'ZZZZZZZZZZ1111' }, bob);
  job = (await gh('GET')).body;
  assert.equal(job.need, true);
  assert.deepEqual(job.duids, [DUID, 'ZZZZZZZZZZ1111']);
});

test('collegamento dal QR del PC: il browser del PC riceve il suo segno; chiave TMDB comune ai server', async () => {
  const t = await twoFriends();
  const anna = await t.login('anna', 'pwa');
  const st = await t.call('POST', '/claim/start', { sid: 'c0ffee00', machine: 'cd'.repeat(16), name: 'PC' });
  const pc = 'a1'.repeat(16);
  const ok = await t.call('POST', `/claim/${st.body.code}`, { name: 'Studio', pc }, anna);
  assert.equal(ok.status, 200);
  const done = (await t.call('POST', '/claim/poll', { code: st.body.code, poll: st.body.poll })).body;
  assert.deepEqual([done.status, done.pc], ['done', pc]);
  // Senza segno (codice scritto a mano) niente pc; un segno storto si scarta
  const st2 = await t.call('POST', '/claim/start', { sid: 'c0ffee01', name: 'PC2' });
  await t.call('POST', `/claim/${st2.body.code}`, { name: 'Studio 2', pc: 'zz' }, anna);
  const d2 = (await t.call('POST', '/claim/poll', { code: st2.body.code, poll: st2.body.poll })).body;
  assert.equal(d2.pc, '');
  // TMDB: vuota senza segreto, la chiave col segreto; solo con la credenziale del server
  assert.equal((await t.call('GET', '/server/tmdb', undefined, done.credential)).body.key, '');
  t.env.TMDB_KEY = 'f'.repeat(32);
  assert.equal((await t.call('GET', '/server/tmdb', undefined, done.credential)).body.key, 'f'.repeat(32));
  t.env.SUBDL_KEY = 'abcDEF123456';
  t.env.OPENSUBTITLES_KEY = 'bad key!';
  const shared = (await t.call('GET', '/server/tmdb', undefined, done.credential)).body;
  assert.equal(shared.subdl, 'abcDEF123456');
  assert.equal(shared.opensubtitles, '');
  assert.equal((await t.call('GET', '/server/tmdb', undefined, anna)).status, 401);
  // Subdl comune: 10 download al giorno per account, poi 429; un altro account ha i suoi
  for (let i = 0; i < 10; i++) {
    assert.equal((await t.call('POST', '/server/subs-use', { user: t.bob }, done.credential)).body.left, 9 - i);
  }
  const over = await t.call('POST', '/server/subs-use', { user: t.bob }, done.credential);
  assert.equal(over.status, 429);
  assert.match(over.body.detail, /10 sottotitoli oggi/);
  assert.equal((await t.call('POST', '/server/subs-use', {}, done.credential)).body.left, 9);   // senza utente: il proprietario
  assert.equal((await t.call('POST', '/server/subs-use', { user: 999 }, done.credential)).status, 404);
  assert.equal((await t.call('POST', '/server/subs-use', { user: t.bob }, anna)).status, 401);
});

test('cedere un server: email al proprietario, conferma dal link, il server riceve 410 e si riadotta', async () => {
  const t = await twoFriends();
  t.env.BREVO_API_KEY = 'x';
  t.env.DB.raw.prepare("UPDATE users SET email = 'anna@example.com' WHERE username = 'anna'").run();
  const cred = (await t.call('POST', `/servers/${SID}/claim`, {}, await t.login('anna', 'server'))).body.credential;
  await t.call('POST', '/server/heartbeat', { name: 'PC' }, cred);
  const anna = await t.login('anna', 'pwa');
  // Bob non e' il proprietario
  assert.equal((await t.call('POST', `/servers/${SID}/release`, {}, await t.login('bob', 'pwa'))).status, 404);
  const mails = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (u, o) => { mails.push(JSON.parse(o.body)); return new Response('{}'); };
  let r;
  try {
    r = await t.call('POST', `/servers/${SID}/release`, {}, anna);
  } finally {
    globalThis.fetch = real;
  }
  assert.equal(r.status, 200);
  assert.equal(mails.length, 1);
  const link = /https:\/\/acc\.test\/cedi-server\?t=([0-9a-f]{64})/.exec(mails[0].textContent);
  assert.ok(link);
  // Prima della conferma il server resta suo
  assert.equal((await t.call('GET', '/server/me', undefined, cred)).status, 200);
  // GET mostra solo il pulsante (i programmi di posta aprono i link da soli)
  const page = await worker.fetch(new Request('https://acc.test/cedi-server?t=' + link[1]), t.env);
  assert.equal(page.status, 200);
  assert.equal((await t.call('GET', '/server/me', undefined, cred)).status, 200);
  const done = await worker.fetch(new Request('https://acc.test/cedi-server', { method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 't=' + link[1] }), t.env);
  assert.equal(done.status, 200);
  // Il server lo scopre (410) e non si riprende con il gettone del vecchio proprietario
  const hb = await t.call('POST', '/server/heartbeat', { name: 'PC' }, cred);
  assert.equal(hb.status, 410);
  assert.equal(hb.body.released, true);
  assert.equal((await t.call('POST', `/servers/${SID}/claim`, {}, await t.login('anna', 'server'))).status, 428);
  assert.equal((await t.call('GET', '/servers', undefined, anna)).body.servers.length, 0);
  // Il link vale una volta sola
  const again = await worker.fetch(new Request('https://acc.test/cedi-server?t=' + link[1]), t.env);
  assert.equal(again.status, 410);
  // Bob lo adotta con il codice
  const st = await t.call('POST', '/claim/start', { sid: SID, name: 'PC' });
  assert.equal((await t.call('POST', `/claim/${st.body.code}`, { name: 'Di Bob' }, await t.login('bob', 'pwa'))).status, 200);
  const c2 = (await t.call('POST', '/claim/poll', { code: st.body.code, poll: st.body.poll })).body;
  assert.equal(c2.owner.username, 'bob');
  assert.equal((await t.call('GET', '/server/me', undefined, c2.credential)).status, 200);
});

test("sta guardando: il server lo dice, gli amici lo vedono; l'account lo spegne ovunque", async () => {
  const t = await twoFriends();
  const carla = t.addUser('carla');                 // account disattivato
  t.env.DB.raw.prepare('UPDATE users SET disabled = 1 WHERE id = ?').run(carla);
  const annaPc = await t.login('anna', 'server', 'PC di Anna');
  const cred = (await t.call('POST', `/servers/${SID}/claim`, { name: 'PC Anna' }, annaPc)).body.credential;
  await t.call('POST', '/server/heartbeat', { name: 'Cinema di Anna', friends: true }, cred);
  // bob guarda da ospite sul server di anna
  const w = { title: 'Pilot', kind: 'episode', show: 'Lost', season: 1, episode: 1, paused: false, position: 60, duration: 2600, path: '/x' };
  assert.equal((await t.call('POST', '/server/activity', { user: t.bob, now: [w] }, cred)).status, 200);
  // carla e' disattivata: il server non puo' scrivere per lei
  assert.equal((await t.call('POST', '/server/activity', { user: carla, now: [w] }, cred)).status, 403);
  const fr = (await t.call('GET', '/friends', undefined, await t.login('anna', 'app'))).body.friends;
  const bob = fr.find((f) => f.username === 'bob');
  assert.equal(bob.now.length, 1);
  assert.deepEqual([bob.now[0].show, bob.now[0].season, bob.now[0].server, bob.now[0].path], ['Lost', 1, 'Cinema di Anna', undefined]);
  // bob lo spegne dal suo account: sparisce subito
  const bt = await t.login('bob', 'app');
  const off = await t.call('PUT', '/me/activity', { on: false }, bt);
  assert.equal(off.body.user.share_activity, false);
  const fr2 = (await t.call('GET', '/friends', undefined, await t.login('anna', 'app'))).body.friends;
  assert.equal(fr2.find((f) => f.username === 'bob').now.length, 0);
  assert.equal((await t.call('GET', '/me', undefined, bt)).body.user.share_activity, false);
  // smette di guardare: now vuoto
  await t.call('PUT', '/me/activity', { on: true }, bt);
  await t.call('POST', '/server/activity', { user: t.bob, now: [w] }, cred);
  await t.call('POST', '/server/activity', { user: t.bob, now: [] }, cred);
  const fr3 = (await t.call('GET', '/friends', undefined, await t.login('anna', 'app'))).body.friends;
  assert.equal(fr3.find((f) => f.username === 'bob').now.length, 0);
});

test('statistiche: il tempo guardato tra due notizie del server, solo le proprie', async () => {
  const t = await twoFriends();
  const annaPc = await t.login('anna', 'server', 'PC di Anna');
  const cred = (await t.call('POST', `/servers/${SID}/claim`, { name: 'PC Anna' }, annaPc)).body.credential;
  const ep = (pos, extra = {}) => ({ title: 'Pilot', kind: 'episode', show: 'Lost', season: 1, episode: 1, paused: false,
    position: pos, duration: 2600, tmdb: 4607, genres: ['Mistero', 'Dramma'], ...extra });
  // Le notizie arrivano ogni 45 s: si porta indietro l'ora dell'ultima per simularlo
  const back = (uid, s) => t.env.DB.raw.prepare('UPDATE activity SET t = t - ? WHERE user_id = ?').run(s, uid);
  await t.call('POST', '/server/activity', { user: t.bob, now: [ep(100)] }, cred);
  back(t.bob, 45);
  await t.call('POST', '/server/activity', { user: t.bob, now: [ep(145)] }, cred);
  // Un salto in avanti di 20 minuti conta solo il tempo passato davvero
  back(t.bob, 45);
  await t.call('POST', '/server/activity', { user: t.bob, now: [ep(1400)] }, cred);
  // In pausa (prima e dopo) non conta
  back(t.bob, 45);
  await t.call('POST', '/server/activity', { user: t.bob, now: [ep(1400, { paused: true })] }, cred);
  back(t.bob, 45);
  await t.call('POST', '/server/activity', { user: t.bob, now: [ep(1400, { paused: true })] }, cred);
  // Ripreso e arrivato quasi alla fine: poi il server smette di dirlo, l'episodio e' finito
  back(t.bob, 45);
  await t.call('POST', '/server/activity', { user: t.bob, now: [ep(2560)] }, cred);
  back(t.bob, 30);
  await t.call('POST', '/server/activity', { user: t.bob, now: [] }, cred);
  const bt = await t.login('bob', 'app');
  const st = (await t.call('GET', '/stats?days=7', undefined, bt)).body;
  // 45 + 45 + 0 + 0 + 0 (1400 -> 2560 e' un salto: 45) + 30
  assert.equal(st.total, 45 + 45 + 45 + 30);
  assert.equal(st.episodes, 1);
  assert.deepEqual(st.shows.map((s) => [s.title, s.episodes]), [['Lost', 1]]);
  assert.deepEqual(st.genres.map((g) => g.name).sort(), ['Dramma', 'Mistero']);
  assert.equal(st.series.length, 7);
  assert.equal(st.series[6].secs, st.total);
  assert.equal(st.hours.reduce((a, b) => a + b, 0), st.total);
  assert.equal(st.user.me, true);
  // Le statistiche sono personali: anna non vede quelle di bob
  const at = await t.login('anna', 'app');
  assert.equal((await t.call('GET', `/stats?user=${t.bob}&days=30`, undefined, at)).status, 403);
  // ma lui le sue le vede sempre, e le puo' cancellare
  assert.equal((await t.call('GET', '/stats?days=0', undefined, bt)).body.total, 165);
  assert.equal((await t.call('DELETE', '/stats', undefined, bt)).status, 200);
  assert.equal((await t.call('GET', '/stats?days=0', undefined, bt)).body.total, 0);
});

test("visti da ospite: il server dell'amico li scrive nell'account dell'ospite", async () => {
  const t = await twoFriends();
  const carla = t.addUser('carla');
  t.env.DB.raw.prepare('UPDATE users SET disabled = 1 WHERE id = ?').run(carla);
  const annaPc = await t.login('anna', 'server', 'PC di Anna');
  const cred = (await t.call('POST', `/servers/${SID}/claim`, { name: 'PC Anna' }, annaPc)).body.credential;
  const row = { k: 'm603', pos: 1200, w: 0, fav: 0, lp: 100, t: Math.floor(Date.now() / 1000) };
  const w = await t.call('POST', `/server/state?user=${t.bob}`, { rows: [row] }, cred);
  assert.equal(w.status, 200);
  assert.equal(w.body.saved, 1);
  // bob li ritrova nel suo account, da ogni dispositivo
  const mine = (await t.call('GET', '/state', undefined, await t.login('bob', 'app'))).body.rows;
  assert.deepEqual(mine.map((r) => [r.k, r.pos]), [['m603', 1200]]);
  // e il server li rilegge
  const back = (await t.call('GET', `/server/state?user=${t.bob}&since=0`, undefined, cred)).body.rows;
  assert.equal(back.length, 1);
  // non per un account disattivato
  assert.equal((await t.call('POST', `/server/state?user=${carla}`, { rows: [row] }, cred)).status, 403);
});

test("trasmetti con l'account: la TV si fa viva, il telefono la vede e la comanda", async () => {
  const t = await twoFriends();
  const tv = await t.login('bob', 'tv', 'TV salotto');
  const phone = await t.login('bob', 'app', 'Telefono');
  const anna = await t.login('anna', 'app');
  // La TV accesa sulle pagine
  assert.equal((await t.call('POST', '/cast/tv?wait=0', { id: 'tv1', name: 'TV salotto', source: 'web', state: 'idle', sid: 'x' }, tv)).status, 200);
  const list = (await t.call('GET', '/cast/tvs', undefined, phone)).body.tvs;
  assert.deepEqual(list.map((x) => [x.id, x.name, x.state]), [['tv1', 'TV salotto', 'idle']]);
  // Le TV degli altri account non si vedono e non si comandano
  assert.equal((await t.call('GET', '/cast/tvs', undefined, anna)).body.tvs.length, 0);
  assert.equal((await t.call('POST', '/cast/tvs/tv1/cmd', { cmd: 'pause' }, anna)).status, 404);
  assert.equal((await t.call('POST', '/cast/tvs/tv1/cmd', { cmd: 'rm' }, phone)).status, 400);
  // Un titolo: lo prendono le pagine (aprono il server giusto)
  assert.equal((await t.call('POST', '/cast/tvs/tv1/cmd', { cmd: 'load', sid: SID, item: 7, at: 30 }, phone)).status, 200);
  const r = await t.call('POST', '/cast/tv?wait=0', { id: 'tv1', name: 'TV salotto', source: 'web', state: 'idle' }, tv);
  assert.deepEqual(r.body.commands, [{ cmd: 'load', sid: SID, item: 7, at: 30 }]);
  // Il player va: le pagine non lo coprono
  await t.call('POST', '/cast/tv?wait=0', { id: 'tv1', name: 'TV salotto', source: 'player', state: 'playing', sid: SID, item: 7,
    title: 'Pilot', position: 31, duration: 2600, audios: ['ita', 'eng'], audio: 0, subs: [], sub: -1, volume: 40 }, tv);
  await t.call('POST', '/cast/tv?wait=0', { id: 'tv1', name: 'TV salotto', source: 'web', state: 'idle' }, tv);
  const s = (await t.call('GET', '/cast/tvs', undefined, phone)).body.tvs[0];
  assert.deepEqual([s.source, s.state, s.item, s.title, s.audios.length, s.volume], ['player', 'playing', 7, 'Pilot', 2, 40]);
  // Pausa e un titolo di un altro server: il player prende la pausa, il titolo resta alle pagine
  await t.call('POST', '/cast/tvs/tv1/cmd', { cmd: 'pause' }, phone);
  await t.call('POST', '/cast/tvs/tv1/cmd', { cmd: 'stop' }, phone);
  await t.call('POST', '/cast/tvs/tv1/cmd', { cmd: 'load', sid: 'altro', item: 3 }, phone);
  const p = await t.call('POST', '/cast/tv?wait=0', { id: 'tv1', source: 'player', state: 'playing', sid: SID, item: 7 }, tv);
  assert.deepEqual(p.body.commands.map((c) => c.cmd), ['pause', 'stop']);
  await t.call('POST', '/cast/tv?wait=0', { id: 'tv1', source: 'player', state: 'stopped', sid: SID, item: 7 }, tv);
  const w = await t.call('POST', '/cast/tv?wait=0', { id: 'tv1', source: 'web', state: 'idle' }, tv);
  assert.deepEqual(w.body.commands, [{ cmd: 'load', sid: 'altro', item: 3, at: null }]);
  // La Samsung dice la sua versione (il telefono propone di aggiornarla)
  await t.call('POST', '/cast/tv?wait=0', { id: 'tv1', source: 'web', state: 'idle', tz: { ver: '1.2.1', latest: '1.3.0', ip: '192.168.1.40' } }, tv);
  assert.deepEqual((await t.call('GET', '/cast/tvs', undefined, phone)).body.tvs[0].tz, { ver: '1.2.1', latest: '1.3.0', ip: '192.168.1.40' });
  // Chiusa: sparisce dall'elenco
  await t.call('POST', '/cast/tv?wait=0', { id: 'tv1', source: 'web', state: 'gone' }, tv);
  assert.equal((await t.call('GET', '/cast/tvs', undefined, phone)).body.tvs.length, 0);
});

test("trasmetti con l'account: il telefono sa se la TV e' nella stessa rete (near)", async () => {
  const t = await twoFriends();
  const tv = await t.login('bob', 'tv', 'TV salotto');
  const phone = await t.login('bob', 'app', 'Telefono');
  const tvs = (ip, lan) => t.call('GET', '/cast/tvs' + (lan ? '?lan=' + lan : ''), undefined, phone, ip).then((r) => r.body.tvs || assert.fail(JSON.stringify(r)));
  await t.call('POST', '/cast/tv?wait=0', { id: 'tv1', name: 'TV salotto', ip: '192.168.1.40', source: 'player', state: 'playing',
    sid: SID, item: 7, title: 'Pilot', position: 10, duration: 2600 }, tv, '93.40.1.2');
  // Stesso indirizzo su Internet: stessa casa. Indirizzi non mandati al telefono.
  const same = (await tvs('93.40.1.2'))[0];
  assert.equal(same.near, true);
  assert.equal(same.net, undefined);
  assert.equal(same.lan, undefined);
  // Fuori casa: no. Internet diverso ma stessa rete di casa (l'app dice il suo indirizzo): si'
  assert.equal((await tvs('151.1.1.1'))[0].near, false);
  assert.equal((await tvs('2a01:1:2:3:4::9', '192.168.1.77'))[0].near, true);
  assert.equal((await tvs('151.1.1.1', '192.168.5.77'))[0].near, false);
  assert.equal((await tvs('151.1.1.1', '8.8.8.8'))[0].near, false);
});

test("trasmetti con l'account: la TV aspetta i comandi, e vale solo la sua ultima chiamata", async () => {
  const t = await twoFriends();
  const tv = await t.login('bob', 'tv', 'TV salotto');
  const phone = await t.login('bob', 'app', 'Telefono');
  const say = (b, wait = 20) => t.call('POST', '/cast/tv?wait=' + wait, { id: 'tv1', name: 'TV', source: 'player', state: 'playing', sid: SID, item: 7, position: 10, ...b }, tv);
  const first = say({});
  await new Promise((go) => setTimeout(go, 50));
  // Sulla TV cambia qualcosa: la chiamata nuova prende il posto di quella che aspettava
  const second = say({ state: 'paused' });
  assert.deepEqual((await first).body.commands, []);
  assert.equal((await t.call('POST', '/cast/tvs/tv1/cmd', { cmd: 'play' }, phone)).status, 200);
  assert.deepEqual((await second).body.commands, [{ cmd: 'play' }]);
  assert.deepEqual((await say({}, 0)).body.commands, []);
});

test("trasmetti con l'account: un comando di un'ora fa non parte quando si riaccende la TV, e le TV di ieri si dimenticano", async () => {
  const t = await twoFriends();
  const tv = await t.login('bob', 'tv', 'TV salotto');
  const phone = await t.login('bob', 'app', 'Telefono');
  const say = (id) => t.call('POST', '/cast/tv?wait=0', { id, name: 'TV', source: 'web', state: 'idle' }, tv);
  const load = () => t.call('POST', '/cast/tvs/tv1/cmd', { cmd: 'load', sid: SID, item: 7 }, phone);
  const count = (table) => Number(t.env.DB.raw.prepare('SELECT COUNT(*) n FROM ' + table).get().n);
  await say('tv1');
  await load();
  t.env.DB.raw.exec('UPDATE cast_cmds SET t = t - 3600');
  assert.deepEqual((await say('tv1')).body.commands, []);
  // Il comando dopo butta via quello vecchio
  await load();
  assert.equal(count('cast_cmds'), 1);
  assert.equal((await say('tv1')).body.commands.length, 1);
  await say('tv2');
  t.env.DB.raw.exec("UPDATE cast_tvs SET t = t - 90000 WHERE id = 'tv1'");
  await worker.scheduled({ cron: '17 * * * *' }, t.env);
  assert.deepEqual(t.env.DB.raw.prepare('SELECT id FROM cast_tvs').all().map((r) => r.id), ['tv2']);
});

// Ogni lettura del database costa calcolo, e il piano gratis ne da' poco a richiesta
test('chi aspetta non fa lavorare di piu\' il servizio: le letture sono poche, qualunque sia l\'attesa', async (ctx) => {
  const t = await twoFriends();
  const bob = await t.login('bob', 'app');
  const cred = (await t.call('POST', `/servers/${SID}/claim`, {}, await t.login('anna', 'server'))).body.credential;
  const seen = (await t.call('GET', '/live?wait=0', undefined, bob)).body.seen;
  const prepare = t.env.DB.prepare, later = setTimeout;
  let reads = 0, wait = 0;
  t.env.DB.prepare = (sql) => { reads++; return prepare(sql); };
  ctx.mock.method(globalThis, 'setTimeout', (go, ms) => { wait += ms / 1000; return later(go, 0); });     // l'attesa si conta, non si fa
  for (const [secs, method, path, who] of [[25, 'GET', '/server/wake?on=0&wait=25', cred], [40, 'GET', '/live?wait=40&seen=' + encodeURIComponent(seen), bob],
    [15, 'POST', '/cast/tv?wait=15', bob], [60, 'POST', '/cast/tv?wait=999', bob], [2, 'POST', '/cast/tv?wait=2', bob]]) {
    reads = wait = 0;
    await t.call(method, path, method === 'POST' ? { id: 'tv1', name: 'TV', source: 'web', state: 'idle' } : undefined, who);
    assert.equal(Math.round(wait), secs, path);
    assert.ok(reads <= 18, `${path}: ${reads} letture`);
  }
});

test('le pagine aperte fanno una domanda sola: chi e\' online, gli inviti e le TV, appena cambia qualcosa', async () => {
  const t = await twoFriends();
  const tv = await t.login('bob', 'tv', 'TV salotto');
  const bob = await t.login('bob', 'app');
  const anna = await t.login('anna', 'app');
  const live = async (seen, wait = 20) => (await t.call('GET', '/live?wait=' + wait + '&seen=' + encodeURIComponent(seen || ''), undefined, bob)).body;
  const say = async (b) => {
    await new Promise((go) => setTimeout(go, 2));     // il segno e' l'ora in millesimi: due notizie nello stesso sarebbero una sola
    return t.call('POST', '/cast/tv?wait=0', { id: 'tv1', name: 'TV', source: 'player', state: 'playing', sid: SID, item: 7, position: 10, ...b }, tv);
  };
  const back = (s) => t.env.DB.raw.prepare('UPDATE cast_tvs SET t = t - ?').run(s);
  let r = await live('');
  assert.deepEqual([r.online, r.invites, r.tvs], [[], [], []]);
  // La TV si accende: la risposta arriva subito, e non dice quello che serve solo al servizio
  let next = live(r.seen);
  await say({});
  r = await next;
  assert.deepEqual([r.tvs[0].id, r.tvs[0].item, r.tvs[0].position, 'since' in r.tvs[0], 'net' in r.tvs[0]], ['tv1', 7, 10, false, false]);
  // Il video va avanti da solo: il telefono la posizione la sa gia'. Un salto o una pausa si'
  back(20);
  await say({ position: 31 });
  assert.equal((await live(r.seen, 0)).seen, r.seen);
  back(20);
  await say({ position: 300 });
  let after = await live(r.seen, 0);
  assert.notEqual(after.seen, r.seen);
  assert.equal(after.tvs[0].position, 300);
  await say({ position: 300, state: 'paused' });
  assert.notEqual((await live(after.seen, 0)).seen, after.seen);
  // Un invito a guardare insieme; e chi chiede risulta online per gli altri
  r = await live('', 0);
  next = live(r.seen);
  await t.call('POST', `/servers/${SID}/claim`, { name: 'PC Anna' }, await t.login('anna', 'server'));
  t.env.DB.raw.prepare('UPDATE servers SET friends = 1').run();
  const room = await t.call('POST', '/party', { sid: SID, item: 7, title: 'Pilot', invite: [t.bob] }, anna);
  assert.equal(room.body.sent, 1);
  assert.deepEqual((await next).invites.map((i) => [i.code, i.from.name, i.title]), [[room.body.code, 'anna', 'Pilot']]);
  assert.deepEqual((await t.call('GET', '/live?wait=0&seen=', undefined, anna)).body.online, [t.bob]);
  // Un avviso nuovo, uno letto o una segnalazione aperta su un altro dispositivo: cambia il loro segno, e chi
  // ne segna letti di gia' letti non sveglia nessuno
  r = await live('', 0);
  for (const b of [{ title: 'Nuovo film' }, { all: true }, { seen: ['upd'] }]) {
    next = live(r.seen);
    await t.call('POST', b.title ? '/notices' : '/notices/read', b, bob);
    after = await next;
    assert.notEqual(after.notices, r.notices);
    r = after;
  }
  await t.call('POST', '/notices/read', { all: true }, bob);
  assert.equal((await live(r.seen, 0)).seen, r.seen);
  // Spenta: dopo CAST_ONLINE secondi non c'e' piu', e la risposta cambia
  r = await live('', 0);
  back(60);
  after = await live(r.seen, 0);
  assert.notEqual(after.seen, r.seen);
  assert.deepEqual(after.tvs, []);
});

test('backup del server: si salva a pezzi, si elenca e si riprende solo dal proprietario', async () => {
  const t = await twoFriends();
  const claim = await t.call('POST', `/servers/${SID}/claim`, { name: 'PC Anna' }, await t.login('anna', 'server', 'PC di Anna'));
  const cred = claim.body.credential;
  const data = Buffer.alloc(2000000, 7).toString('base64');   // ~2,7 MB: piu' righe
  const key = 'f'.repeat(64);
  const up = await t.call('POST', '/server/backup', { name: 'bunkerplex-1.zip', size: 2000000, key, data }, cred);
  assert.equal(up.status, 200);
  assert.ok(t.env.DB.raw.prepare('SELECT COUNT(*) AS n FROM backup_parts').get().n > 1);
  const list = await t.call('GET', '/server/backups', undefined, cred);
  assert.equal(list.body.backups.length, 1);
  assert.equal(list.body.backups[0].here, true);
  const got = await t.call('GET', '/server/backup?id=' + up.body.id, undefined, cred);
  assert.equal(got.body.data, data);
  assert.equal(got.body.key, key);
  // Un server di un altro account non lo vede
  t.known(t.bob, 'bbbbbbbb');
  const bobCred = (await t.call('POST', '/servers/bbbbbbbb/claim', { name: 'PC Bob' }, await t.login('bob', 'server', 'PC di Bob'))).body.credential;
  assert.equal((await t.call('GET', '/server/backup?id=' + up.body.id, undefined, bobCred)).status, 404);
  assert.equal((await t.call('GET', '/server/backups', undefined, bobCred)).body.backups.length, 0);
  // Se ne tengono 3 per server
  for (let i = 0; i < 4; i++) await t.call('POST', '/server/backup', { name: 'b' + i, key, data: 'QUJD' }, cred);
  assert.equal((await t.call('GET', '/server/backups', undefined, cred)).body.backups.length, 3);
  assert.equal(t.env.DB.raw.prepare('SELECT COUNT(*) AS n FROM backup_parts').get().n, 3);
  assert.equal((await t.call('POST', '/server/backup', { key, data: '!!' }, cred)).status, 400);
});

test('consigli: il server dice quali titoli ha, l’account e gli amici li ritrovano', async () => {
  const t = await twoFriends();
  t.addUser('carla');
  const annaPc = await t.login('anna', 'server', 'PC di Anna');
  const cred = (await t.call('POST', `/servers/${SID}/claim`, { name: 'PC Anna' }, annaPc)).body.credential;
  await t.call('POST', '/server/heartbeat', { name: 'Cinema di Anna', friends: true }, cred);
  const put = await t.call('POST', '/server/catalog', { own: ['m603', 's1399', 'm27205', 'x1', 'm603'], shared: ['m603', 's1399'] }, cred);
  assert.equal(put.status, 200);
  assert.deepEqual([put.body.own, put.body.shared], [3, 2]);
  // anna (proprietaria) vede tutto, bob e carla (tutti amici di tutti) solo quello condiviso
  const keys = ['m603', 'm27205', 's1399', 'm1'];
  const a = (await t.call('POST', '/catalogs/match', { keys }, await t.login('anna', 'app'))).body.matches;
  assert.deepEqual(Object.keys(a).sort(), ['m27205', 'm603', 's1399']);
  assert.equal(a.m603[0].role, 'owner');
  assert.equal(a.m603[0].name, 'Cinema di Anna');
  const b = (await t.call('POST', '/catalogs/match', { keys }, await t.login('bob', 'app'))).body.matches;
  assert.deepEqual(Object.keys(b).sort(), ['m603', 's1399']);
  assert.deepEqual([b.m603[0].role, b.m603[0].owner.username, b.m603[0].sid], ['friend', 'anna', SID]);
  const c = (await t.call('POST', '/catalogs/match', { keys }, await t.login('carla', 'app'))).body.matches;
  assert.deepEqual(Object.keys(c).sort(), ['m603', 's1399']);
  // il server da saltare (quello gia' aperto) non conta
  const s = (await t.call('POST', '/catalogs/match', { keys, skip: SID }, await t.login('bob', 'app'))).body.matches;
  assert.deepEqual(s, {});
});

test('novità degli amici: avviso quando un titolo «Da vedere» arriva sul server di un amico', async () => {
  const t = await twoFriends();
  const annaPc = await t.login('anna', 'server', 'PC di Anna');
  const cred = (await t.call('POST', `/servers/${SID}/claim`, { name: 'PC Anna' }, annaPc)).body.credential;
  await t.call('POST', '/server/heartbeat', { name: 'Cinema di Anna', friends: true }, cred);
  const bob = await t.login('bob', 'app');
  await t.call('POST', '/me/lists/watch/items', { k: 'm10', on: true, title: 'Dune', year: 2021 }, bob);
  await t.call('POST', '/me/lists/watch/items', { k: 's20', on: true, title: 'Dark', year: 2017 }, bob);
  const mine = () => t.env.DB.raw.prepare("SELECT title, body FROM notices WHERE user_id = ? AND kind = 'watchlist' ORDER BY id")
    .all(t.bob).map((r) => ({ ...r }));
  // Il primo elenco del server non avvisa (sarebbe tutta la raccolta)
  await t.call('POST', '/server/catalog', { own: ['m10', 'm1'], shared: ['m10', 'm1'] }, cred);
  assert.equal(mine().length, 0);
  // Arriva Dark (era in «Da vedere» di bob): un avviso; m2 non e' nella lista
  await t.call('POST', '/server/catalog', { own: ['m10', 'm1', 's20', 'm2'], shared: ['m10', 'm1', 's20', 'm2'] }, cred);
  assert.deepEqual(mine().map((n) => n.title), ['«Dark» è arrivato']);
  assert.match(mine()[0].body, /anna/);
  // Sparisce e torna (disco staccato): niente secondo avviso
  await t.call('POST', '/server/catalog', { own: ['m1'], shared: ['m1'] }, cred);
  await t.call('POST', '/server/catalog', { own: ['m1', 's20'], shared: ['m1', 's20'] }, cred);
  assert.equal(mine().length, 1);
  // Dune c'era gia' nel primo elenco: tolto e rimesso (disco sostituito) non e' una novita'
  await t.call('POST', '/server/catalog', { own: ['m1', 's20', 'm10'], shared: ['m1', 's20', 'm10'] }, cred);
  assert.equal(mine().length, 1);
  // Solo per il proprietario (non condiviso con gli amici): niente avviso
  await t.call('POST', '/me/lists/watch/items', { k: 'm30', on: true, title: 'Alien' }, bob);
  await t.call('POST', '/server/catalog', { own: ['m1', 's20', 'm30'], shared: ['m1', 's20'] }, cred);
  assert.equal(mine().length, 1);
  // Si puo' spegnere da Impostazioni → Notifiche
  await t.call('PUT', '/notices/prefs', { watchlist: false }, bob);
  await t.call('POST', '/server/catalog', { own: ['m1', 's20', 'm30'], shared: ['m1', 's20', 'm30'] }, cred);
  assert.equal(mine().length, 1);
});

test('tentativi sbagliati: ne passano cinque anche mandandoli tutti insieme, per password, codice via email e PIN', async () => {
  const t = await twoFriends();
  const raw = t.env.DB.raw;
  t.env.BREVO_API_KEY = 'k';
  raw.exec("UPDATE users SET email = 'anna@example.it' WHERE username = 'anna'");
  const anna = await t.login('anna', 'app');
  const pid = (await t.call('POST', '/profiles', { name: 'Papà', pin: '4321' }, anna)).body.profile.id;
  raw.prepare('INSERT INTO reset_codes(user_id, code_hash, exp, sent) VALUES(?, ?, ?, 0)').run(t.anna, sha(t.anna + ':000030'), Date.now() / 1000 + 900);
  const doors = {
    password: (i) => t.call('POST', '/login', { username: 'anna', verifier: i === 30 ? VER : String(i).padStart(64, '0') }),
    pin: (i) => t.call('POST', `/profiles/${pid}/open`, { pin: String(i === 30 ? 4321 : 1000 + i) }, anna),
    reset: (i) => t.call('POST', '/reset/finish', { email: 'anna@example.it', code: String(i).padStart(6, '0'), verifier: 'c'.repeat(64) })
  };
  for (const [what, door] of Object.entries(doors)) {
    const all = (await Promise.all(Array.from({ length: 40 }, (_, i) => door(i)))).map((r) => r.status);
    assert.equal(all.filter((s) => s === 429).length, 35, what);
    assert.equal(all.includes(200), false, what);
    assert.equal((await door(30)).status, 429, what + ': bloccato anche quello giusto');
    // Passati i cinque minuti si riprova; quello giusto fa ripartire il conto
    raw.exec('UPDATE tries SET until = 0');
    for (let i = 0; i < 4; i++) assert.notEqual((await door(i)).status, 429, what);
    assert.equal((await door(30)).status, 200, what);
    assert.equal(raw.prepare('SELECT COUNT(*) n FROM tries').get().n, 0, what);
  }
  // Senza PIN non e' un tentativo: si dice solo che c'e'
  const tok = (await t.call('POST', '/login', { username: 'anna', verifier: 'c'.repeat(64), kind: 'app' })).body.token;
  for (let i = 0; i < 7; i++) assert.equal((await t.call('POST', `/profiles/${pid}/open`, {}, tok)).status, 412);
});

test('presenza: un server a riposo riscrive solo quando si e\' sentito', async () => {
  const t = await twoFriends();
  const raw = t.env.DB.raw;
  const cred = (await t.call('POST', `/servers/${SID}/claim`, { name: 'PC' }, await t.login('anna', 'server'))).body.credential;
  const written = async (...call) => {
    const n = raw.prepare('SELECT total_changes() n').get().n;
    assert.equal((await t.call(...call)).status, 200);
    return raw.prepare('SELECT total_changes() n').get().n - n;
  };
  const beat = (more = {}) => written('POST', '/server/heartbeat',
    { name: 'PC', lan: 'http://192.168.1.5:32500', friends: true, disks: [{ name: 'E:', free: 9e11, total: 5e12 }], ...more }, cred, '5.6.7.8');
  await beat();
  assert.equal(await beat(), 1);
  assert.equal(await beat({ disks: [{ name: 'E:', free: 8e11, total: 5e12 }] }), 1);
  assert.equal(await beat({ friends: false }), 2);
  const own = (await t.call('GET', '/servers', undefined, await t.login('anna', 'app'), '5.6.7.8')).body.servers[0];
  assert.deepEqual([own.shared, own.local, own.online, own.addresses.lan], [false, true, true, 'http://192.168.1.5:32500']);
  // L'indirizzo pubblico: spento si dice una volta, acceso va confermato
  const later = () => raw.exec('UPDATE server_creds SET funnel_seen = funnel_seen - 60');
  const says = (on) => written('GET', '/server/wake?wait=0&on=' + on, undefined, cred);
  const isOn = async () => (await t.call('POST', `/servers/${SID}/wake`, {}, await t.login('anna', 'app'))).body.on;
  assert.equal(await isOn(), null);
  assert.equal(await says(0), 1);
  later();
  assert.deepEqual([await says(0), await isOn()], [0, false]);
  assert.equal(await says(1), 1);
  later();
  assert.deepEqual([await says(1), await isOn()], [1, true]);
  later();
  assert.deepEqual([await says(0), await isOn()], [1, false]);
});

// D1 accetta 100 parametri per domanda (vedi fakeD1): qui le voci sono molte di piu'
test('elenchi lunghi: titoli arrivati insieme, liste, richieste e avvisi letti oltre i limiti del database', async () => {
  const t = await twoFriends();
  const cred = (await t.call('POST', `/servers/${SID}/claim`, { name: 'PC Anna' }, await t.login('anna', 'server'))).body.credential;
  await t.call('POST', '/server/heartbeat', { name: 'Cinema di Anna', friends: true }, cred);
  const bob = await t.login('bob', 'app');
  const raw = t.env.DB.raw;
  const many = Array.from({ length: 150 }, (_, i) => 'm' + (1000 + i));
  for (const k of many) raw.prepare('INSERT INTO titles(k, title, year, poster, t) VALUES(?,?,2000,\'/x.jpg\',?)').run(k, 'Film ' + k, Date.now());
  for (const k of many) raw.prepare('INSERT INTO state(user_id, k, fav, t, rev) VALUES(?,?,1,1,1)').run(t.bob, k);
  assert.equal((await t.call('GET', '/me/lists', undefined, bob)).body.lists[0].items.filter((i) => i.title).length, 150);
  // Tutti insieme sul server di anna: un avviso solo, e una volta sola
  await t.call('POST', '/server/catalog', { own: ['m1'], shared: ['m1'] }, cred);
  const notes = () => raw.prepare("SELECT id, title FROM notices WHERE user_id = ? AND kind = 'watchlist'").all(t.bob);
  await t.call('POST', '/server/catalog', { own: many, shared: many }, cred);
  assert.deepEqual(notes().map((n) => n.title), ['150 titoli da vedere sono arrivati']);
  raw.exec("UPDATE catalogs SET ever = '', shared = 'm1'");
  await t.call('POST', '/server/catalog', { own: many, shared: many }, cred);
  assert.equal(notes().length, 1, 'gia\' annunciati da poco');
  raw.exec('UPDATE watch_alerts SET t = t - 61 * 86400');
  raw.exec("UPDATE catalogs SET ever = '', shared = 'm1'");
  await t.call('POST', '/server/catalog', { own: many, shared: many }, cred);
  assert.equal(notes().length, 2, 'dopo due mesi si riannuncia');
  // Richieste: 150 di bob, evase da anna, tutte con chi le aveva prese e dove guardarle
  const ins = raw.prepare("INSERT INTO requests(from_id, to_id, k, note, state, by_id, sid, created, t) VALUES(?,0,?,'','done',?,?,?,?)");
  for (const k of many) {
    const id = ins.run(t.bob, k, t.anna, SID, Date.now() / 1000, Date.now() / 1000).lastInsertRowid;
    raw.prepare('INSERT INTO request_takers(rid, user_id, t) VALUES(?,?,1)').run(id, t.anna);
  }
  const { sent } = (await t.call('GET', '/requests', undefined, bob)).body;
  assert.deepEqual([sent.length, sent.every((r) => r.title && r.takers[0].name === 'anna' && r.where.sid === SID)], [150, true]);
  // Avvisi letti
  for (let i = 0; i < 150; i++) raw.prepare("INSERT INTO notices(user_id, kind, title, body, t) VALUES(?,'friends','x','',1)").run(t.bob);
  const ids = raw.prepare('SELECT id FROM notices WHERE user_id = ?').all(t.bob).map((n) => n.id);
  assert.equal((await t.call('POST', '/notices/read', { ids }, bob)).body.unread, 0);
});

test('guardare insieme: invito, entrata, comandi condivisi e orologio della sala', async () => {
  const t = await twoFriends();
  const carla = t.addUser('carla');
  const annaPc = await t.login('anna', 'server', 'PC di Anna');
  await t.call('POST', `/servers/${SID}/claim`, { name: 'PC Anna' }, annaPc);
  const anna = await t.login('anna', 'app');
  const bob = await t.login('bob', 'app');
  const carlaT = await t.login('carla', 'app');
  // Tutti sono amici di tutti: si puo' invitare chiunque (non un account disattivato)
  const dario = t.addUser('dario');
  t.env.DB.raw.prepare('UPDATE users SET disabled = 1 WHERE id = ?').run(dario);
  const fr = (await t.call('GET', `/party/friends?sid=${SID}`, undefined, anna)).body.friends;
  assert.deepEqual(fr.map((f) => f.name), ['bob', 'carla']);
  const c = await t.call('POST', '/party', { sid: SID, item: 7, title: 'Pilot', pos: 60, invite: [t.bob, dario] }, anna);
  assert.equal(c.status, 200);
  assert.equal(c.body.sent, 1);
  assert.match(c.body.code, /^[A-Z2-9]{6}$/);
  const code = c.body.code;
  // carla non e' stata invitata ma e' amica di tutti: puo' aprire una sala sua
  assert.equal((await t.call('POST', '/party', { sid: SID, item: 7 }, carlaT)).status, 200);
  // bob vede l'invito (e l'avviso) ed entra
  const inv = (await t.call('GET', '/party/invites', undefined, bob)).body.invites;
  assert.deepEqual(inv.map((i) => [i.code, i.from.name, i.title, i.item]), [[code, 'anna', 'Pilot', 7]]);
  const nb = (await t.call('GET', '/notices', undefined, bob)).body;
  assert.ok(JSON.stringify(nb).includes('guardare insieme'));
  const j = await t.call('POST', `/party/${code}/join`, {}, bob);
  assert.equal(j.status, 200);
  assert.deepEqual(j.body.members.map((m) => m.name), ['anna', 'bob']);
  assert.ok(j.body.pos >= 60 && j.body.pos < 62);
  assert.equal((await t.call('GET', '/party/invites', undefined, bob)).body.invites.length, 0);
  // bob mette in pausa: vale per tutti
  const a = await t.call('POST', `/party/${code}/act`, { act: 'pause', pos: 75 }, bob);
  assert.deepEqual([a.body.playing, a.body.pos, a.body.ver, a.body.by_name], [false, 75, 2, 'bob']);
  const tk = await t.call('POST', `/party/${code}/tick`, { item: 7, pos: 70, state: 'playing', ver: 1 }, anna);
  assert.deepEqual([tk.body.playing, tk.body.pos, tk.body.ver], [false, 75, 2]);
  // Episodio dopo
  const n = await t.call('POST', `/party/${code}/act`, { act: 'item', item: 8, title: 'Ep 2', pos: 0 }, anna);
  assert.deepEqual([n.body.item, n.body.playing, n.body.pos, n.body.title], [8, true, 0, 'Ep 2']);
  assert.equal((await t.call('POST', `/party/${code}/act`, { act: 'boom' }, anna)).status, 400);
  // Chi esce non comanda piu'
  await t.call('POST', `/party/${code}/leave`, {}, bob);
  assert.equal((await t.call('POST', `/party/${code}/act`, { act: 'play' }, bob)).status, 403);
  assert.deepEqual((await t.call('GET', `/party/${code}`, undefined, anna)).body.members.map((m) => m.name), ['anna']);
  assert.equal((await t.call('GET', '/party/ZZZZZZ', undefined, anna)).status, 404);
});

test('guardare insieme: l\'orologio aspetta chi guarda davvero, e nessun comando si perde', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const wait = (s) => ctx.mock.timers.tick(s * 1000);
  const t = await twoFriends();
  await t.call('POST', `/servers/${SID}/claim`, { name: 'PC Anna' }, await t.login('anna', 'server', 'PC di Anna'));
  const anna = await t.login('anna', 'app'), bob = await t.login('bob', 'app');
  const code = (await t.call('POST', '/party', { sid: SID, item: 7, title: 'Pilot', pos: 60, invite: [t.bob] }, anna)).body.code;
  await t.call('POST', `/party/${code}/join`, {}, bob);
  const tick = async (who, state, pos, ver) => (await t.call('POST', `/party/${code}/tick`, { item: 7, pos, state, ver }, who)).body;
  const act = async (who, b) => (await t.call('POST', `/party/${code}/act`, b, who)).body;
  // Finche' i video si aprono l'orologio non corre
  wait(8);
  let r = await tick(bob, 'loading', 0, 1);
  assert.deepEqual([r.pos, r.playing, r.hold, r.lead], [60, true, true, false]);
  // Il video di anna parte: da qui corre, e lo tiene lei (bob la segue)
  r = await tick(anna, 'playing', 60.4, 1);
  assert.deepEqual([r.pos, r.hold, r.lead], [60.4, false, true]);
  wait(2);
  r = await tick(bob, 'playing', 60, 1);
  assert.deepEqual([r.pos, r.lead], [62.4, false]);
  // Un salto in pausa: chi lo fa dice se il suo video riparte
  await act(bob, { act: 'pause', pos: 70 });
  assert.deepEqual([(await act(bob, { act: 'seek', pos: 300 })).playing, (await act(bob, { act: 'seek', pos: 300, playing: true })).playing], [false, true]);
  wait(9);
  assert.equal((await tick(anna, 'loading', 70, 4)).pos, 300);
  r = await tick(anna, 'playing', 300.5, 4);
  assert.deepEqual([r.pos, r.lead], [300.5, true]);
  // Nello stesso istante in cui anna aggiorna l'orologio, bob mette in pausa: vale la pausa
  const prepare = t.env.DB.prepare, during = (fn) => {
    t.env.DB.prepare = function (sql) {
      const st = prepare.call(this, sql);
      if (!/^UPDATE parties SET data/.test(sql)) return st;
      t.env.DB.prepare = prepare;
      return { bind: (...a) => ({ run: async () => { await fn(); return st.bind(...a).run(); } }) };
    };
  };
  wait(5);
  during(() => act(bob, { act: 'pause', pos: 305 }));
  r = await tick(anna, 'playing', 305.4, 4);
  assert.deepEqual([r.playing, r.pos, r.ver, r.act, r.lead], [false, 305, 5, 'pause', false]);
  // Due comandi insieme: contano tutti e due, uno dopo l'altro
  during(() => act(bob, { act: 'seek', pos: 500 }));
  r = await act(anna, { act: 'play', pos: 305 });
  assert.deepEqual([r.playing, r.pos, r.ver, r.by_name], [true, 305, 7, 'anna']);
});

test('liste: «Da vedere» nei visti e liste personali, per account e profilo', async () => {
  const t = setup();
  t.addUser('anna'); t.addUser('bob');
  const anna = await t.login('anna', 'pwa');
  const bob = await t.login('bob', 'pwa');
  // All'inizio c'e' solo «Da vedere», vuota
  let r = await t.call('GET', '/me/lists', undefined, anna);
  assert.deepEqual(r.body.lists, [{ id: 'watch', name: 'Da vedere', items: [] }]);
  // «Da vedere»: e' fav dei visti, e non tocca visto e ripresa
  await t.call('POST', '/state', { rows: [{ k: 'm10', w: 1, pos: 50, t: 5 }] }, anna);
  assert.equal((await t.call('POST', '/me/lists/watch/items', { k: 'm10', on: true, title: 'Dune', year: 2021 }, anna)).status, 200);
  const st = (await t.call('GET', '/state', undefined, anna)).body.rows.find((x) => x.k === 'm10');
  assert.ok(st.fav > 0); assert.equal(st.w, 1); assert.equal(st.pos, 50);
  // Una lista nuova con una serie (titolo da chi aggiunge, senza chiave TMDB)
  const nl = await t.call('POST', '/me/lists', { name: '  Natale  ' }, anna);
  assert.equal(nl.body.name, 'Natale');
  await t.call('POST', `/me/lists/${nl.body.id}/items`, { k: 's77', on: true, title: 'Dark', year: 2017 }, anna);
  r = await t.call('GET', '/me/lists', undefined, anna);
  assert.deepEqual(r.body.lists.map((l) => [l.name, l.items.map((i) => [i.k, i.kind, i.title, i.year])]),
    [['Da vedere', [['m10', 'movie', 'Dune', 2021]]], ['Natale', [['s77', 'show', 'Dark', 2017]]]]);
  // Bob non la vede e non la tocca
  assert.equal((await t.call('GET', '/me/lists', undefined, bob)).body.lists.length, 1);
  assert.equal((await t.call('POST', `/me/lists/${nl.body.id}/items`, { k: 'm1', on: true }, bob)).status, 404);
  await t.call('DELETE', `/me/lists/${nl.body.id}`, undefined, bob);
  assert.equal((await t.call('GET', '/me/lists', undefined, anna)).body.lists.length, 2);
  // Nomi e chiavi non validi
  assert.equal((await t.call('POST', '/me/lists', { name: ' ' }, anna)).status, 400);
  assert.equal((await t.call('POST', `/me/lists/${nl.body.id}/items`, { k: 'e1:1:1', on: true }, anna)).status, 400);
  assert.equal((await t.call('DELETE', '/me/lists/watch', undefined, anna)).status, 400);
  // Un profilo ha le sue liste
  const leo = (await t.call('POST', '/profiles', { name: 'Leo' }, anna)).body.profile;
  r = await t.call('GET', `/me/lists?profile=${leo.id}`, undefined, anna);
  assert.deepEqual(r.body.lists.map((l) => l.items.length), [0]);
  await t.call('POST', `/me/lists?profile=${leo.id}`, { name: 'Leo' }, anna);
  // Rinomina, togli un titolo, togli la lista; «Da vedere» si svuota
  assert.equal((await t.call('PUT', `/me/lists/${nl.body.id}`, { name: 'Feste' }, anna)).status, 200);
  await t.call('POST', `/me/lists/${nl.body.id}/items`, { k: 's77', on: false }, anna);
  await t.call('POST', '/me/lists/watch/items', { k: 'm10', on: false }, anna);
  r = await t.call('GET', '/me/lists', undefined, anna);
  assert.deepEqual(r.body.lists.map((l) => [l.name, l.items.length]), [['Da vedere', 0], ['Feste', 0]]);
  assert.equal((await t.call('DELETE', `/me/lists/${nl.body.id}`, undefined, anna)).status, 200);
  assert.equal((await t.call('GET', '/me/lists', undefined, anna)).body.lists.length, 1);
  // Togliere il profilo toglie le sue liste
  await t.call('DELETE', `/profiles/${leo.id}`, undefined, anna);
  assert.equal(t.env.DB.raw.prepare('SELECT COUNT(*) n FROM lists').get().n, 0);
});

test('liste: creata due volte (la risposta si era persa) e\' una sola, e due non hanno lo stesso nome', async () => {
  const t = setup();
  t.addUser('anna');
  const anna = await t.login('anna', 'pwa');
  const add = async (name) => (await t.call('POST', '/me/lists', { name }, anna)).body.id;
  const a = await add('Natale'), b = await add('Serata film');
  assert.equal(await add(' natale '), a);
  assert.equal((await t.call('GET', '/me/lists', undefined, anna)).body.lists.length, 3);
  assert.equal((await t.call('PUT', `/me/lists/${b}`, { name: 'NATALE' }, anna)).status, 409);
  assert.equal((await t.call('PUT', `/me/lists/${a}`, { name: 'NATALE' }, anna)).status, 200);
  // Lo stesso nome in un altro profilo si puo'
  const leo = (await t.call('POST', '/profiles', { name: 'Leo' }, anna)).body.profile;
  assert.notEqual((await t.call('POST', `/me/lists?profile=${leo.id}`, { name: 'Natale' }, anna)).body.id, a);
});

test('«Da vedere» e quello che si guarda hanno ognuno la sua ora: nessuno dei due cancella l\'altro', async () => {
  const t = setup();
  t.addUser('anna');
  const anna = await t.login('anna', 'pwa');
  const leo = (await t.call('POST', '/profiles', { name: 'Leo' }, anna)).body.profile;
  const ora = Date.now() / 1000;
  for (const q of ['', '?profile=' + leo.id]) {
    const wish = (k, on) => t.call('POST', '/me/lists/watch/items' + q, { k, on, title: 'Dune' }, anna);
    const push = (...rows) => t.call('POST', '/state' + q, { rows }, anna);
    const row = async (k) => (await t.call('GET', '/state' + q, undefined, anna)).body.rows.find((r) => r.k === k);
    const listed = async () => (await t.call('GET', '/me/lists' + q, undefined, anna)).body.lists[0].items.map((i) => i.k).sort();
    // Guardato fino a 1800 un minuto fa: il server lo manda dopo che si e' premuto «Da vedere»
    await push({ k: 'm10', pos: 5, w: 0, fav: 0, lp: 1, t: ora - 900 });
    await wish('m10', true);
    await push({ k: 'm10', pos: 1800, w: 0, fav: 0, lp: ora - 60, t: ora - 60 });
    assert.deepEqual([(await row('m10')).pos, await listed()], [1800, ['m10']]);
    // Segnato visto e tolto da «Da vedere» subito dopo: restano tutti e due
    await wish('m10', false);
    await push({ k: 'm10', pos: 0, w: 1, fav: ora - 500, lp: ora - 60, t: ora - 5 });
    assert.deepEqual([(await row('m10')).w, await listed()], [1, []]);
    // Un film mai guardato: il punto arrivato dopo vale, anche se e' di prima
    await wish('m11', true);
    await push({ k: 'm11', pos: 700, w: 0, fav: 0, lp: ora - 60, t: ora - 60 });
    assert.deepEqual([(await row('m11')).pos, await listed()], [700, ['m11']]);
    // Un server che non lo sa ancora non lo rimette e non lo toglie; uno che ha scelto dopo si'
    await push({ k: 's20', fav: ora - 100, t: ora - 100 });
    await push({ k: 's20', fav: -(ora - 50), t: ora - 50 });
    await push({ k: 's20', fav: ora - 100, t: ora - 100 });
    assert.deepEqual(await listed(), ['m11']);
    await push({ k: 's20', fav: ora - 10, t: ora - 10 });
    assert.deepEqual(await listed(), ['m11', 's20']);
    // Un orologio avanti di un giorno non blocca le scelte dei giorni dopo
    await push({ k: 'm12', pos: 9, fav: ora + 86400, t: ora + 86400 });
    const r = await row('m12');
    assert.ok(r.t < ora + 100 && r.fav < ora + 100);
  }
});

test('salute: avvisi «non risponde», «di nuovo acceso» e disco quasi pieno', async () => {
  const t = await twoFriends();
  const annaPc = await t.login('anna', 'server', 'PC di Anna');
  const cred = (await t.call('POST', `/servers/${SID}/claim`, { name: 'PC Anna' }, annaPc)).body.credential;
  const anna = await t.login('anna', 'app');
  const notes = async () => (await t.call('GET', '/notices', undefined, anna)).body.notices.filter((n) => n.kind === 'health');
  const disks = (free) => [{ name: 'G:', free: free * 1e9, total: 4000e9 }, { name: 'di BunkerPlex', free: 300e9, total: 500e9 }];
  const hb = (free) => t.call('POST', '/server/heartbeat', { name: 'Fra Server', disks: disks(free) }, cred);
  assert.equal((await hb(800)).status, 200);
  assert.equal((await notes()).length, 0);
  // Disco G: sotto il 5%: un avviso solo, anche alla presenza dopo
  await hb(150);
  await hb(140);
  let n = await notes();
  assert.equal(n.length, 1);
  assert.equal(n[0].title, 'Fra Server: disco G: quasi pieno');
  assert.match(n[0].body, /150 GB liberi su 4,0 TB/);
  // Sale poco (6%): resta segnalato; torna sopra l'8% e poi scende: nuovo avviso
  await hb(240);
  await hb(400);
  await hb(100);
  assert.equal((await notes()).length, 2);
  // Spento: il cron avvisa solo se era acceso di continuo da almeno 6 ore
  const db = t.env.DB.raw;
  const ago = (s) => Date.now() / 1000 - s;
  db.prepare('UPDATE server_creds SET last_seen = ? WHERE sid = ?').run(ago(30 * 60), SID);
  db.prepare('UPDATE server_health SET up_since = ? WHERE sid = ?').run(ago(3 * 3600), SID);
  await worker.scheduled({ cron: '*/10 * * * *' }, t.env);
  assert.equal((await notes()).length, 2);
  db.prepare('UPDATE server_health SET up_since = ? WHERE sid = ?').run(ago(30 * 3600), SID);
  await worker.scheduled({ cron: '*/10 * * * *' }, t.env);
  await worker.scheduled({ cron: '*/10 * * * *' }, t.env);
  n = await notes();
  assert.equal(n.length, 3);
  assert.equal(n[0].title, 'Fra Server non risponde');
  assert.match(n[0].body, /da 30 minuti/);
  // Torna: avviso «di nuovo acceso», e il conto «acceso da» riparte
  await hb(100);
  n = await notes();
  assert.equal(n.length, 4);
  assert.equal(n[0].title, 'Fra Server è di nuovo acceso');
  assert.ok(db.prepare('SELECT up_since FROM server_health WHERE sid = ?').get(SID).up_since > ago(60));
  // Reinstallato mentre era spento: la prima presenza non e' un ritorno
  db.prepare('UPDATE server_creds SET last_seen = 0 WHERE sid = ?').run(SID);
  db.prepare('UPDATE server_health SET down_sent = ? WHERE sid = ?').run(ago(600), SID);
  await hb(100);
  assert.equal((await notes()).length, 4);
  assert.equal(db.prepare('SELECT down_sent FROM server_health WHERE sid = ?').get(SID).down_sent, 0);
  // Chi le spegne non le riceve
  await t.call('PUT', '/notices/prefs', { health: false }, anna);
  db.prepare('UPDATE server_creds SET last_seen = ? WHERE sid = ?').run(ago(30 * 60), SID);
  db.prepare('UPDATE server_health SET up_since = ? WHERE sid = ?').run(ago(30 * 3600), SID);
  await worker.scheduled({ cron: '*/10 * * * *' }, t.env);
  assert.equal((await notes()).length, 4);
});

test('richieste globali: chiunque la prende in carico, evasa da sola col catalogo', async () => {
  const t = await twoFriends();
  const carlaId = t.addUser('carla');
  const annaPc = await t.login('anna', 'server', 'PC di Anna');
  const cred = (await t.call('POST', `/servers/${SID}/claim`, { name: 'PC Anna' }, annaPc)).body.credential;
  await t.call('POST', '/server/heartbeat', { name: 'Cinema di Anna', friends: true }, cred);
  await t.call('POST', '/server/catalog', { own: ['m603', 'm1'], shared: ['m603'] }, cred);
  const anna = await t.login('anna', 'app');
  const bob = await t.login('bob', 'app');
  const carla = await t.login('carla', 'app');
  const raw = t.env.DB.raw;
  const last = (uid) => raw.prepare('SELECT title, body, link FROM notices WHERE user_id = ? ORDER BY id DESC').get(uid);
  assert.deepEqual((await t.call('GET', '/requests', undefined, bob)).body.friends.map((f) => f.name), ['anna']);
  // Titoli validi; non quello che qualcuno ha gia'
  assert.equal((await t.call('POST', '/requests', { k: 'x2' }, bob)).status, 400);
  const dup = await t.call('POST', '/requests', { k: 'm603', title: 'Matrix' }, bob);
  assert.equal(dup.status, 409);
  assert.match(JSON.stringify(dup.body), /anna.*Cinema di Anna/);
  // Bob chiede a tutti: avviso a chi ha un server condiviso (Anna)
  const r = await t.call('POST', '/requests', { k: 'm2', title: 'Ariel', year: 1988, note: 'in italiano' }, bob);
  assert.equal(r.status, 200);
  assert.equal((await t.call('POST', '/requests', { k: 'm2' }, bob)).status, 409);
  assert.match(last(t.anna).title, /bob cerca «Ariel»/);
  assert.equal(last(t.anna).link, '#/richieste', 'toccandolo si apre Richieste');
  // La vedono tutti, anche Carla che non ha server
  const oc = (await t.call('GET', '/requests', undefined, carla)).body.others;
  assert.deepEqual([oc.length, oc[0].from.name, oc[0].note, oc[0].takers.length], [1, 'bob', 'in italiano', 0]);
  // Anna e Carla la prendono in carico; Bob non puo' prendere la sua, Anna non puo' annullarla
  assert.equal((await t.call('POST', `/requests/${r.body.id}`, { act: 'take' }, bob)).status, 400);
  assert.equal((await t.call('POST', `/requests/${r.body.id}`, { act: 'cancel' }, anna)).status, 400);
  assert.equal((await t.call('POST', `/requests/${r.body.id}`, { act: 'done' }, carla)).status, 400);
  assert.equal((await t.call('POST', `/requests/${r.body.id}`, { act: 'take' }, anna)).status, 200);
  assert.match(last(t.bob).title, /anna si occupa di «Ariel»/);
  assert.equal((await t.call('POST', `/requests/${r.body.id}`, { act: 'take' }, carla)).status, 200);
  const sb = (await t.call('GET', '/requests', undefined, bob)).body.sent;
  assert.deepEqual(sb[0].takers.map((x) => x.name), ['anna', 'carla']);
  // Il film arriva nel catalogo condiviso di Anna: evasa da sola, avviso a Bob col server
  await t.call('POST', '/server/catalog', { own: ['m603', 'm2'], shared: ['m603', 'm2'] }, cred);
  const s = (await t.call('GET', '/requests', undefined, bob)).body.sent;
  assert.deepEqual([s[0].state, s[0].by.name, s[0].where.sid, s[0].where.owner], ['done', 'anna', SID, t.anna]);
  assert.match(last(t.bob).title, /«Ariel» è arrivato/);
  assert.match(last(t.bob).body, /anna ha inserito il titolo richiesto su Cinema di Anna/);
  assert.equal(last(t.bob).link, `@${SID}/k/m2`, 'toccandolo si apre il titolo sul server di Anna');
  assert.match(last(carlaId).title, /non serve più/);
  assert.equal(last(carlaId).link, '#/richieste');
  // Lascio, annulla
  const r2 = await t.call('POST', '/requests', { k: 's5', title: 'Serie' }, bob);
  assert.equal((await t.call('POST', `/requests/${r2.body.id}`, { act: 'take' }, carla)).status, 200);
  assert.equal((await t.call('POST', `/requests/${r2.body.id}`, { act: 'leave' }, carla)).status, 200);
  assert.equal((await t.call('GET', '/requests', undefined, bob)).body.sent.find((x) => x.id === r2.body.id).takers.length, 0);
  assert.equal((await t.call('POST', `/requests/${r2.body.id}`, { act: 'cancel' }, bob)).status, 200);
  assert.equal((await t.call('GET', '/requests', undefined, bob)).body.sent.length, 1);
  // Anna lo chiede, poi se lo aggiunge da se': la richiesta si chiude, lo sa chi se ne occupava e a lei non si dice niente
  const r3 = await t.call('POST', '/requests', { k: 'm7', title: 'Sette' }, anna);
  assert.equal((await t.call('POST', `/requests/${r3.body.id}`, { act: 'take' }, carla)).status, 200);
  const before = last(t.anna).title;
  await t.call('POST', '/server/catalog', { own: ['m603', 'm2', 'm7'], shared: ['m603', 'm2', 'm7'] }, cred);
  const own = (await t.call('GET', '/requests', undefined, anna)).body.sent;
  assert.deepEqual([own[0].state, own[0].by.name, own[0].where.sid], ['done', 'anna', SID]);
  assert.match(last(carlaId).title, /«Sette»: non serve più/);
  assert.equal(last(t.anna).title, before);
});

test('ogni modifica si può ripetere: chi non ha ricevuto la risposta preme di nuovo, e va come la prima volta', async () => {
  const t = await twoFriends(), raw = t.env.DB.raw;
  const twice = async (...a) => {
    const one = await t.call(...a), two = await t.call(...a);
    assert.deepEqual([one.status, two.status], [200, 200], a.slice(0, 2).join(' ') + ' ' + JSON.stringify(two.body));
    return two.body;
  };
  t.env.BREVO_API_KEY = 'k';
  raw.prepare("UPDATE users SET admin = 1, email = 'anna@example.it' WHERE id = ?").run(t.anna);
  raw.prepare("UPDATE users SET email = 'bob@example.it' WHERE id = ?").run(t.bob);
  let anna = await t.login('anna', 'pwa');
  const bob = await t.login('bob', 'pwa');
  const N = (c) => c.repeat(64), later = Date.now() / 1000 + 900;
  // La password cambiata, scelta col codice via email, scelta dal link dell'invito
  await twice('POST', '/password', { verifier: VER, new_verifier: N('b') }, anna);
  assert.equal((await t.call('POST', '/password', { verifier: N('d'), new_verifier: N('e') }, anna)).status, 400);
  raw.prepare('INSERT INTO reset_codes(user_id, code_hash, exp, sent) VALUES(?, ?, ?, 0)').run(t.anna, sha(t.anna + ':000030'), later);
  anna = (await twice('POST', '/reset/finish', { email: 'anna@example.it', code: '000030', verifier: N('c') })).token;
  assert.equal((await t.call('GET', '/me', undefined, anna)).status, 200);
  assert.equal((await t.call('POST', '/reset/finish', { email: 'anna@example.it', code: '000030', verifier: N('d') })).status, 400);
  raw.prepare("INSERT INTO users(username, salt, hash, must_change, created, email) VALUES('invito-1a2b3c', 's', 'h', 1, 0, 'leo@example.it')").run();
  const leo = Number(raw.prepare("SELECT id FROM users WHERE email = 'leo@example.it'").get().id);
  raw.prepare('INSERT INTO activations(user_id, token_hash, exp) VALUES(?, ?, ?)').run(leo, sha('gettone'), later);
  const go = { email: 'leo@example.it', token: 'gettone', new_username: 'leo', verifier: N('d') };
  assert.equal((await twice('POST', '/activate', go)).user.username, 'leo');
  assert.equal((await t.call('POST', '/activate', { ...go, verifier: N('e') })).status, 400);
  // Il nome scelto entrando con Google
  raw.prepare("UPDATE users SET username = 'invito-9f8e7d', must_change = 1, google_sub = 'g' WHERE id = ?").run(leo);
  const tok = (await t.call('POST', '/login', { username: 'invito-9f8e7d', verifier: N('d'), kind: 'pwa' })).body.token;
  assert.equal((await twice('POST', '/name', { username: 'leone' }, tok)).user.username, 'leone');
  assert.equal((await t.call('POST', '/name', { username: 'altro' }, tok)).status, 400);
  // Togliere: una lista, un profilo, un accesso, un account
  const list = (await t.call('POST', '/me/lists', { name: 'Natale' }, anna)).body.id;
  const pid = (await t.call('POST', '/profiles', { name: 'Papà' }, anna)).body.profile.id;
  const old = (await t.call('GET', '/devices', undefined, anna)).body.devices.find((d) => !d.current).id;
  await twice('DELETE', '/me/lists/' + list, undefined, anna);
  await twice('DELETE', '/profiles/' + pid, undefined, anna);
  await twice('DELETE', '/devices/' + old, undefined, anna);
  await twice('DELETE', `/admin/users/${leo}?confirm=leone`, undefined, anna);
  // Le richieste di titoli
  const r = (await t.call('POST', '/requests', { k: 'm2', title: 'Ariel' }, bob)).body.id;
  await twice('POST', '/requests/' + r, { act: 'take' }, anna);
  await twice('POST', '/requests/' + r, { act: 'leave' }, anna);
  await twice('POST', '/requests/' + r, { act: 'take' }, anna);
  await twice('POST', '/requests/' + r, { act: 'done' }, anna);
  assert.equal((await t.call('POST', '/requests/' + r, { act: 'take' }, anna)).status, 409);
  await twice('POST', '/requests/' + r, { act: 'cancel' }, bob);
});

test('giro di ogni ora: si toglie quello che non serve più', async () => {
  const t = await twoFriends(), raw = t.env.DB.raw, now = Date.now() / 1000, day = Math.floor(now / 86400);
  const ask = (k, state, days) => Number(raw.prepare('INSERT INTO requests(from_id, to_id, k, state, created, t) VALUES(?,0,?,?,?,?)')
    .run(t.anna, k, state, now - days * 86400, now - days * 86400).lastInsertRowid);
  const ids = [ask('m1', 'done', 61), ask('m2', 'done', 59), ask('m3', 'open', 400)];
  for (const id of ids) raw.prepare('INSERT INTO request_takers(rid, user_id, t) VALUES(?,?,?)').run(id, t.bob, now);
  for (const [id, days] of [['tvspenta01', 2], ['tvaccesa01', 0]]) raw.prepare("INSERT INTO cast_tvs(user_id, id, name, data, t) VALUES(?,?,'TV','{}',?)").run(t.anna, id, now - days * 86400);
  for (const [id, end] of [[t.anna, -1], [t.bob, 60]]) raw.prepare("INSERT INTO tries(what, id, n, until) VALUES('password',?,3,?)").run(id, now + end);
  for (const [ip, d] of [['1.1.1.1', day - 1], ['2.2.2.2', day]]) raw.prepare('INSERT INTO kv(k, v) VALUES(?,?)').run('samsung_ip:' + ip, JSON.stringify({ d, n: 1 }));
  await worker.scheduled({ cron: '17 * * * *' }, t.env);
  const left = (sql) => raw.prepare(sql).all().map((r) => Object.values(r)[0]);
  assert.deepEqual(left('SELECT k FROM requests ORDER BY id'), ['m2', 'm3']);
  assert.deepEqual(left('SELECT rid FROM request_takers ORDER BY rid'), ids.slice(1));
  assert.deepEqual(left('SELECT id FROM cast_tvs'), ['tvaccesa01']);
  assert.deepEqual(left('SELECT id FROM tries'), [t.bob]);
  assert.deepEqual(left("SELECT k FROM kv WHERE k LIKE 'samsung_ip:%'"), ['samsung_ip:2.2.2.2']);
});

test('richieste: quelle vecchie a un amico diventano globali, l\'amico le ha in carico', async () => {
  const t = await twoFriends();
  const raw = t.env.DB.raw;
  raw.prepare("INSERT INTO requests(from_id, to_id, k, note, state, created, t) VALUES(?,?,'m9','', 'open', 1, 1)").run(t.bob, t.anna);
  raw.prepare("INSERT INTO requests(from_id, to_id, k, note, state, created, t) VALUES(?,?,'m8','', 'no', 1, 1)").run(t.bob, t.anna);
  raw.exec(readFileSync(join(here, 'migrations', '0002_richieste_globali.sql'), 'utf8'));
  const bob = await t.login('bob', 'app');
  const sent = (await t.call('GET', '/requests', undefined, bob)).body.sent;
  assert.deepEqual(sent.map((x) => [x.state, x.takers.map((y) => y.name).join()]), [['open', 'anna'], ['open', 'anna']]);
  assert.equal(raw.prepare('SELECT COUNT(*) n FROM requests WHERE to_id <> 0').get().n, 0);
});

test('titoli già visti: il punto rimasto da prima si toglie, uno di adesso resta', () => {
  const raw = fakeD1().raw;
  for (const [table, cols, vals] of [['state', 'user_id', '1'], ['pstate', 'user_id, pid', '1, 2']]) {
    const put = raw.prepare(`INSERT INTO ${table}(${cols}, k, pos, w, lp, t, rev) VALUES(${vals},?,900,?,?,5,7)`);
    put.run('m1', 1, 1798100000);
    put.run('m2', 0, 1798100000);
    put.run('m3', 1, 1798200000);
  }
  raw.exec(readFileSync(join(here, 'migrations', '0010_punti_dei_visti.sql'), 'utf8'));
  for (const table of ['state', 'pstate']) {
    assert.deepEqual(raw.prepare(`SELECT k, pos, t, rev FROM ${table} ORDER BY k`).all().map((r) => Object.values(r)),
      [['m1', 0, 5, 7], ['m2', 900, 5, 7], ['m3', 900, 5, 7]]);
  }
});

test('social: tutti amici di tutti, attività, profilo con livello e titoli', async () => {
  const t = await twoFriends();
  const carla = t.addUser('carla');
  const raw = t.env.DB.raw;
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Rome' }).format(new Date());
  const anna = await t.login('anna', 'app');
  const bob = await t.login('bob', 'app');
  await t.login('carla', 'app');
  assert.equal((await t.call('GET', '/social/feed', undefined, anna)).status, 200);
  const log = raw.prepare('INSERT INTO watch_log(user_id, day, hour, k, kind, title, show, season, episode, secs, done) VALUES(?,?,?,?,?,?,?,?,?,?,?)');
  log.run(t.bob, today, 21, 't-dune:2021', 'movie', 'Dune', '', null, null, 5000, 1);
  for (let e = 1; e <= 6; e++) log.run(t.bob, today, 2, 'e4607:1:' + e, 'episode', 'Ep ' + e, 'Lost', 1, e, 2500, 1);
  log.run(t.bob, today, 22, 'e4607:1:7', 'episode', 'Ep 7', 'Lost', 1, 7, 100, 0);   // non finito: non conta
  const st = raw.prepare('INSERT INTO state(user_id, k, w, t, rev) VALUES(?,?,1,?,1)');
  for (let i = 1; i <= 3; i++) st.run(t.bob, 'm' + i, i);
  for (let e = 1; e <= 6; e++) st.run(t.bob, 'e4607:1:' + e, 10);
  // anna (che non ha mai chiesto l'amicizia) vede le visioni di bob
  const feed = (await t.call('GET', '/social/feed', undefined, anna)).body;
  assert.equal(feed.events.length, 2);
  const lost = feed.events.find((e) => e.title === 'Lost');
  assert.deepEqual([lost.kind, lost.tmdb, lost.episodes.length, lost.user.username, lost.likes], ['show', 4607, 6, 'bob', undefined]);
  const dune = feed.events.find((e) => e.title === 'Dune');
  assert.equal(dune.id, t.bob + ':' + today + ':tdune');
  // mi piace e commenti non ci sono piu'
  assert.equal((await t.call('POST', '/social/likes/' + encodeURIComponent(lost.id), {}, anna)).status, 410);
  assert.equal((await t.call('POST', '/social/comments', { ev: lost.id, text: 'ciao' }, anna)).status, 410);
  // profilo: contatori, livello, titoli
  const p = (await t.call('GET', '/social/users/' + t.bob, undefined, anna)).body;
  assert.deepEqual(p.counts, { movies: 3, episodes: 6, shows: 1 });
  assert.deepEqual([p.level.level, p.level.rank, p.level.xp], [1, 'Spettatore', 48]);
  const got = p.badges.filter((b) => b.got).map((b) => b.id);
  assert.deepEqual(got, ['film1', 'binge', 'night']);
  assert.equal(p.events.length, 2);
  // tutti gli account nella lista, col livello
  const people = (await t.call('GET', '/social/people', undefined, anna)).body.people;
  assert.deepEqual(people.map((x) => [x.username, x.level]), [['anna', 1], ['bob', 1], ['carla', 1]]);
  // bob nasconde cosa guarda: sparisce da attivita' e profilo
  await t.call('PUT', '/me/activity', { on: false }, bob);
  assert.equal((await t.call('GET', '/social/feed', undefined, anna)).body.events.length, 0);
  const hid = (await t.call('GET', '/social/users/' + t.bob, undefined, anna)).body;
  assert.deepEqual([hid.user.hidden, hid.events, hid.counts], [true, undefined, undefined]);
  // lui il suo profilo lo vede sempre
  assert.equal((await t.call('GET', '/social/users/' + t.bob, undefined, bob)).body.events.length, 2);
  assert.ok(carla);
  // le richieste d'amicizia non esistono piu'
  assert.equal((await t.call('POST', '/friends', { username: 'carla' }, anna)).status, 410);
});

test('utenti online: chi ha l\'app aperta da poco, senza chi nasconde cosa guarda', async () => {
  const t = await twoFriends();
  const anna = await t.login('anna', 'app');
  const bob = await t.login('bob', 'app');
  assert.deepEqual((await t.call('GET', '/social/online', undefined, anna)).body.online, []);
  assert.deepEqual((await t.call('GET', '/social/online', undefined, bob)).body.online, [t.anna]);
  assert.deepEqual((await t.call('GET', '/social/online', undefined, anna)).body.online, [t.bob]);
  t.env.DB.raw.prepare('UPDATE presence SET t = t - 600 WHERE user_id = ?').run(t.bob);
  assert.deepEqual((await t.call('GET', '/social/online', undefined, anna)).body.online, []);
  await t.call('GET', '/social/online', undefined, bob);
  await t.call('PUT', '/me/activity', { on: false }, bob);
  assert.deepEqual((await t.call('GET', '/social/online', undefined, anna)).body.online, []);
});

test('amministrazione: statistiche di tutti gli utenti, solo per l\'amministratore', async () => {
  const t = await twoFriends();
  const raw = t.env.DB.raw;
  const anna = await t.login('anna', 'app');
  const bob = await t.login('bob', 'app');
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Rome' }).format(new Date());
  assert.equal((await t.call('GET', '/admin/stats', undefined, anna)).status, 403);
  await t.call('GET', '/stats', undefined, bob);
  const log = raw.prepare('INSERT INTO watch_log(user_id, day, hour, k, kind, title, show, season, episode, secs, done) VALUES(?,?,?,?,?,?,?,?,?,?,?)');
  log.run(t.bob, today, 21, 'm1', 'movie', 'Dune', '', null, null, 6000, 1);
  log.run(t.bob, today, 22, 'e5:1:1', 'episode', 'Ep', 'Lost', 1, 1, 2400, 1);
  log.run(t.anna, today, 20, 'm1', 'movie', 'Dune', '', null, null, 3000, 0);
  // bob non vede le statistiche di anna; l'amministratore si'
  assert.equal((await t.call('GET', '/stats?user=' + t.anna, undefined, bob)).status, 403);
  raw.prepare('UPDATE users SET admin = 1 WHERE id = ?').run(t.anna);
  const s = (await t.call('GET', '/admin/stats?days=7', undefined, anna)).body;
  assert.deepEqual([s.days, s.totals.secs, s.totals.movies, s.totals.episodes, s.totals.active], [7, 11400, 1, 1, 2]);
  const b = s.users.find((u) => u.username === 'bob');
  assert.deepEqual([b.secs, b.movies, b.episodes, b.days, b.last, b.top], [8400, 1, 1, 1, today, 'Dune']);
  assert.deepEqual(s.titles[0], { title: 'Dune', kind: 'movie', secs: 9000, viewers: 2 });
  assert.equal(s.hours[21], 6000);
  const st = (await t.call('GET', '/stats?days=30&user=' + t.bob, undefined, anna)).body;
  assert.deepEqual([st.user.username, st.user.me, st.total, st.movies], ['bob', false, 8400, 1]);
});

test('profilo: foto e descrizione, commenti alle visioni, visti in comune', async () => {
  const t = await twoFriends();
  const raw = t.env.DB.raw;
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Rome' }).format(new Date());
  const anna = await t.login('anna', 'app');
  const bob = await t.login('bob', 'app');
  assert.equal((await t.call('GET', '/social/feed', undefined, anna)).status, 200);
  // foto: solo JPEG, si serve pubblica, si toglie
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]).toString('base64');
  assert.equal((await t.call('PUT', '/me/profile', { image: 'data:image/png;base64,AAAA' }, anna)).status, 400);
  const big = 'data:image/jpeg;base64,' + 'A'.repeat(300 * 1024);
  assert.equal((await t.call('PUT', '/me/profile', { image: big }, anna)).status, 413);
  const put = (await t.call('PUT', '/me/profile', { image: 'data:image/jpeg;base64,' + jpg, bio: '  Amo i film\nhorror  ' }, anna)).body;
  assert.match(put.avatar, new RegExp('/avatars/' + t.anna + '\\.jpg\\?v='));
  assert.equal(put.bio, 'Amo i film horror');
  const photo = put.avatar.replace('https://acc.test', '');
  assert.equal((await t.call('GET', photo)).status, 200);
  assert.equal((await t.call('GET', photo.replace(/\?.*/, ''))).status, 404, "serve l'indirizzo intero");
  assert.deepEqual((await t.call('GET', '/me/profile', undefined, anna)).body, { avatar: put.avatar, bio: 'Amo i film horror' });
  const people = (await t.call('GET', '/social/people', undefined, bob)).body.people;
  assert.equal(people.find((p) => p.username === 'anna').avatar, put.avatar);
  assert.equal(people.find((p) => p.username === 'anna').bio, 'Amo i film horror');
  assert.equal((await t.call('GET', '/social/users/' + t.anna, undefined, bob)).body.user.avatar, put.avatar);
  assert.equal((await t.call('PUT', '/me/profile', { image: null }, anna)).body.avatar, '');
  assert.equal((await t.call('GET', photo)).status, 404);
  assert.equal((await t.call('GET', '/me/profile', undefined, anna)).body.bio, 'Amo i film horror');
  // visti in comune
  const st = raw.prepare('INSERT INTO state(user_id, k, w, t, rev) VALUES(?,?,1,?,1)');
  st.run(t.anna, 'm10', 5); st.run(t.bob, 'm10', 6); st.run(t.anna, 'm12', 5);
  st.run(t.anna, 'e4607:1:1', 7); st.run(t.bob, 'e4607:1:1', 8); st.run(t.bob, 'e4607:1:2', 8);
  const common = (await t.call('GET', '/social/users/' + t.bob, undefined, anna)).body.common;
  assert.deepEqual([common.movies, common.shows], [1, 1]);
  assert.equal((await t.call('GET', '/social/users/' + t.anna, undefined, anna)).body.common, null);
});

test('amministrazione: scheda completa di un account, registro, esci ovunque ed eliminazione completa', async () => {
  const t = await twoFriends();
  const raw = t.env.DB.raw;
  raw.prepare('UPDATE users SET admin = 1 WHERE id = ?').run(t.anna);
  const admin = await t.login('anna', 'pwa');
  const bob = await t.login('bob', 'app', 'Pixel di Bob');
  // un tentativo sbagliato finisce nel registro
  assert.equal((await t.call('POST', '/login', { username: 'bob', verifier: 'b'.repeat(64) })).status, 401);
  // i server di bob e le sue visioni
  await t.login('bob', 'server', 'PC di Bob');
  raw.prepare("INSERT INTO server_creds(sid, owner_id, secret_hash, name, created, last_seen) VALUES('5555abcd', ?, 'x', 'PC Bob', 0, 0)").run(t.bob);
  raw.prepare("INSERT INTO servers(user_id, sid, name, url, pin, t) VALUES(?, '5555abcd', 'PC Bob', 'https://b', '', 0)").run(t.bob);
  raw.prepare('INSERT INTO watch_log(user_id, day, hour, k, kind, title, secs, done) VALUES(?,?,?,?,?,?,?,?)')
    .run(t.bob, '2026-12-14', 21, 'm10', 'movie', 'Alien', 6000, 1);
  raw.prepare('INSERT INTO state(user_id, k, w, t, rev) VALUES(?,?,1,1,1)').run(t.bob, 'm10');
  raw.prepare('INSERT OR REPLACE INTO presence(user_id, t) VALUES(?, 1)').run(t.bob);
  raw.prepare("INSERT INTO subs_use(user_id, day, n) VALUES(?, '2026-12-14', 3)").run(t.bob);

  // solo l'amministratore
  assert.equal((await t.call('GET', '/admin/users/' + t.anna + '/detail', undefined, bob)).status, 403);
  const d = (await t.call('GET', '/admin/users/' + t.bob + '/detail', undefined, admin)).body;
  assert.equal(d.user.username, 'bob');
  assert.equal(d.sessions.length, 2);
  assert.ok(d.log.some((x) => x.ev === 'login' && /Pixel di Bob/.test(x.detail)));
  assert.ok(d.log.some((x) => x.ev === 'login_fail'));
  assert.deepEqual([d.watch.movies, d.watch.secs, d.library.seen], [1, 6000, 1]);
  assert.equal(d.servers[0].name, 'PC Bob');
  assert.equal(d.social, undefined);
  // gli accessi di tutti, e qual e' quello di chi guarda; il ruolo arriva con l'elenco dei server
  assert.equal((await t.call('GET', '/admin/sessions', undefined, bob)).status, 403);
  const open = (await t.call('GET', '/admin/sessions', undefined, admin)).body.sessions;
  assert.deepEqual(open.filter((x) => x.here).map((x) => [x.username, x.kind]), [['anna', 'pwa']]);
  assert.deepEqual(open.filter((x) => x.username === 'bob').map((x) => x.kind).sort(), ['app', 'server']);
  assert.ok(d.sessions.every((x) => !x.here));
  // «Attivi» conta le persone, non i dispositivi
  const n = (await t.call('GET', '/admin/overview', undefined, admin)).body.counts;
  assert.deepEqual([n.active, n.sessions], [2, 3]);
  assert.deepEqual([(await t.call('GET', '/servers', undefined, admin)).body.me.admin, (await t.call('GET', '/servers', undefined, bob)).body.me.admin], [true, false]);

  // esci ovunque
  assert.equal((await t.call('POST', '/admin/users/' + t.bob + '/logout-all', undefined, admin)).body.closed, 2);
  assert.equal((await t.call('GET', '/me', undefined, bob)).status, 401);

  // eliminazione: serve il nome; non se stessi; non l'ultimo amministratore
  assert.equal((await t.call('DELETE', '/admin/users/' + t.bob, undefined, admin)).status, 400);
  assert.equal((await t.call('DELETE', '/admin/users/' + t.bob + '?confirm=bobby', undefined, admin)).status, 400);
  assert.equal((await t.call('DELETE', '/admin/users/' + t.anna + '?confirm=anna', undefined, admin)).status, 400);
  const del = await t.call('DELETE', '/admin/users/' + t.bob + '?confirm=BOB', undefined, admin);
  assert.equal(del.status, 200);
  assert.equal(del.body.servers, 1);
  // non resta niente di suo in nessuna tabella
  assert.equal(raw.prepare('SELECT COUNT(*) n FROM users WHERE id = ?').get(t.bob).n, 0);
  for (const { name } of raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
    const cols = raw.prepare(`PRAGMA table_info(${name})`).all().map((c) => c.name);
    for (const col of ['user_id', 'owner_id', 'owner', 'from_id', 'to_id', 'from_user'].filter((c) => cols.includes(c))) {
      assert.equal(raw.prepare(`SELECT COUNT(*) n FROM ${name} WHERE ${col} = ?`).get(t.bob).n, 0, name + '.' + col);
    }
  }
  assert.equal(raw.prepare('SELECT COUNT(*) n FROM friends WHERE a = ? OR b = ?').get(t.bob, t.bob).n, 0);
  // il suo numero non torna in uso: sui server degli altri e' ancora legato a quello che aveva visto
  const dora = await t.call('POST', '/admin/users', { username: 'dora', email: 'dora@example.org', verifier: VER }, admin);
  assert.equal(dora.status, 200);
  assert.ok(raw.prepare("SELECT id FROM users WHERE username = 'dora'").get().id > t.bob);
  // il suo server torna all'adozione
  assert.equal(raw.prepare("SELECT COUNT(*) n FROM server_released WHERE sid = '5555abcd'").get().n, 1);
  // nel registro dell'amministratore resta la traccia
  const mine = (await t.call('GET', '/admin/users/' + t.anna + '/detail', undefined, admin)).body;
  assert.ok(mine.log.some((x) => /Account eliminato: bob/.test(x.detail)));

  // un altro amministratore puo' eliminare anna (resta lui come amministratore)
  t.addUser('carla');
  raw.prepare("UPDATE users SET admin = 1 WHERE username = 'carla'").run();
  const carla = await t.login('carla', 'pwa');
  assert.equal((await t.call('DELETE', '/admin/users/' + t.anna + '?confirm=anna', undefined, carla)).status, 200);
});
