// Una richiesta al server scelto. Nella PWA le letture portano la chiave nell'indirizzo, come
// video e locandine: senza intestazioni in piu' il browser non chiede prima il permesso
// (OPTIONS), e da fuori casa ogni pagina arriva in mezzo tempo. (C.reads: i server di prima
// della 3.107 danno una chiave che vale solo per i video, li' si va con l'intestazione.)
function ask(path, opt) {
  if (!CENTRAL) return fetch('/api' + path, opt);
  if (C.reads && isRead(opt)) return fetch(C.base + '/k/' + C.mkey + '/api' + path, opt);
  var o = Object.assign({}, opt);
  o.headers = Object.assign({}, o.headers, { 'X-BP-Session': C.session });
  return fetch(C.base + '/api' + path, o);
}
function isRead(opt) { return !opt || !opt.method || opt.method === 'GET'; }

// ---------------------------------------------------------------- utilita'

// Il testo della risposta, o l'errore con il messaggio del server. (Nella PWA il server si
// ritrova da solo se non risponde piu' dove rispondeva: vedi cCall)
var missed = false;          // qualche lettura non e' arrivata: alla prima che arriva si ridisegna
function answer(path, opt) {
  var t0 = Date.now();
  var send = function () { return ask(path, opt).then(function (r) { return r.text().then(function (text) { return { r: r, text: text }; }); }); };
  return (CENTRAL ? cCall(send, isRead(opt)) : send().catch(function () { throw noAnswer(); })).catch(function (e) {
    if (e.net && isRead(opt)) missed = true;
    throw e;
  }).then(function (got) {
    var r = got.r;
    if (missed) { missed = false; redraw(); }
    if (APP && Date.now() - t0 > 1000 && !/^\/cast\/(app\/poll|attach)/.test(path)) console.warn('[lag] api ' + path.split('?')[0] + ': ' + (Date.now() - t0) + ' ms');
    if (r.ok) return got.text;
    var j = parsed(got.text) || {};
    if (r.status === 503 && j.detail && !j.login && !/^\/auth\//.test(path) && !answer.reloading) { answer.reloading = true; location.reload(); }
    // Accesso scaduto (o password provvisoria da cambiare): si torna alla pagina di accesso
    if ((r.status === 401 || r.status === 403) && j.login && auth && auth.user && !/^\/auth\//.test(path)) {
      if (CENTRAL) { cSessSet(C.sid, null); cDrop(); }    // si riprende la sessione dal servizio account
      auth = null;
      setTimeout(render, 0);
    }
    var err = new Error(j.detail || ('Errore ' + r.status));
    err.data = j;   // es. 'missing': il disco scollegato e dove dovrebbe stare il file
    err.status = r.status;   // es. 412/401/429 del PIN di un profilo
    throw err;
  });
}

function parsed(text) {
  try { return JSON.parse(text); } catch (e) { return {}; }        // vuota, o non e' JSON
}
// Nella PWA gli indirizzi del server ("/api/...") diventano completi, con la chiave. Si fa sul
// testo, in un colpo: voce per voce, con mille film, una TV lenta ci perdeva decimi di secondo.
function unpack(text) { return parsed(CENTRAL ? text.replace(/"\/api\//g, '"' + C.base + (C.mkey ? '/k/' + C.mkey : '') + '/api/') : text); }

// La stessa lettura chiesta da piu' parti insieme (il menu, la pagina e il riquadro in alto,
// appena si apre un server) o a un attimo di distanza e' una sola: once() tiene la promessa
// del testo, ognuno poi ne fa la sua copia.
var asked = {};
function once(key, ask) {
  var p = asked[key];
  if (p) return p;
  p = asked[key] = ask();
  var drop = function () { if (asked[key] === p) delete asked[key]; };
  p.then(function () { setTimeout(drop, 1000); }, drop);
  return p;
}
function readText(path) { return once(path, function () { return answer(path); }); }

function api(path, opt) {
  if (isRead(opt)) return (opt ? answer(path, opt) : readText(path)).then(unpack);
  // Qualcosa cambia nel catalogo o nei visti: le copie salvate non valgono piu'
  if (!/^\/(cast|notices|me\/prefs|playlog|tv|update)\b/.test(path)) dropCached();
  asked = {};
  return answer(path, opt).then(function (text) { asked = {}; return unpack(text); });
}

// Pagine gia' viste (Home, raccolte, schede): si mostrano subito con i dati
// dell'ultima volta e intanto si chiedono quelli nuovi al server; se sono cambiati
// la pagina si ridisegna da sola. Tornare indietro col telecomando e' immediato.
var KEEP = /^\/(home(\?src=\w+)?|mylist|movies|shows|collections|libraries\/\d+\/items|items\/\d+|shows\/\d+|collections\/\d+)$/;
var kept = { map: {}, order: [] };

function dropCached() { kept.map = {}; kept.order = []; asked = {}; }
// Qualcosa e' cambiato da un altro dispositivo: le copie si mostrano ancora subito, ma si richiedono tutte
function ageCached() {
  Object.keys(kept.map).forEach(function (p) { kept.map[p].at = 0; });
  LISTS.at = 0;
}

// La pagina che si ridisegna da sola passa sempre di qui, e mai sotto le mani: aspetta che non ci siano una
// finestra aperta, un campo in cui si scrive, OK tenuto premuto, un tocco, la pagina che scorre
var movedAt = 0;
['touchstart', 'touchmove', 'mousedown', 'scroll'].forEach(function (n) {
  document.addEventListener(n, function () { movedAt = Date.now(); }, { capture: true, passive: true });
});
function redraw() {
  var token = renderToken;
  clearTimeout(redraw.timer);
  redraw.timer = setTimeout(function again() {
    if (player || token !== renderToken) return;           // intanto si e' aperto un video, o un'altra pagina
    var a = document.activeElement;
    var hands = !modal.hidden || press || (a && /^(INPUT|TEXTAREA)$/.test(a.tagName)) || Date.now() - movedAt < 300;
    if (hands) redraw.timer = setTimeout(again, 200); else render();
  }, 50);
}

// Indietro, ma mai fuori da BunkerPlex: dalle prime pagine (Home, accesso, elenco dei server) non si va da
// nessuna parte, e premuto due volte in fretta aspetta che la pagina sia cambiata
function firstPage(h) { return /^(#\/(home|login)?)?$/.test(h); }
var backing = 0;
function goBack() {
  if (firstPage(location.hash) || Date.now() - backing < 500) return;
  backing = Date.now();
  history.back();
}
window.addEventListener('popstate', function () { backing = 0; });

function keepCopy(path, text) {
  kept.order = kept.order.filter(function (p) { return p !== path; }).concat(path);
  if (kept.order.length > 100) delete kept.map[kept.order.shift()];        // la meno usata
  kept.map[path] = { text: text, at: Date.now() };
}

function cached(path) {
  if (!KEEP.test(path)) return api(path);
  var hit = kept.map[path];
  if (hit && Date.now() - hit.at < 3000) return Promise.resolve(unpack(hit.text));
  var token = renderToken, hash = location.hash, map = kept.map;
  var req = readText(path).then(function (text) {
    var changed = hit && kept.map[path] === hit && hit.text !== text;
    if (kept.map === map) keepCopy(path, text);       // nel frattempo e' cambiato qualcosa: questa e' gia' vecchia
    if (changed && token === renderToken && hash === location.hash) redraw();       // dati nuovi per la pagina aperta
    return text;
  });
  // Se intanto si e' cambiata pagina, quella che aspettava questi dati si ferma qui: andando avanti
  // scriverebbe i suoi elenchi sopra quelli della pagina aperta
  if (!hit) return req.then(function (text) { return token === renderToken ? unpack(text) : new Promise(function () {}); });
  req.catch(function () {});
  return Promise.resolve(unpack(hit.text));
}

// Una card su cui ci si ferma (mouse, telecomando) o che si tocca: i dati della sua pagina si
// chiedono gia' adesso, e quando si apre ci sono. Chi le passa sopra e basta non chiede niente.
var SOON = { item: '/items/#', show: '/shows/#', saga: '/collections/#', lib: '/libraries/#/items' };
var soonTimer = 0;
function soon(el, wait) {
  clearTimeout(soonTimer);
  var link = el && el.closest ? el.closest('a[href]') : null;
  var m = /^#\/(item|show|saga|lib)\/(\d+)$/.exec(link ? link.getAttribute('href') : '');
  var path = m && SOON[m[1]].replace('#', m[2]);
  if (!path || kept.map[path]) return;
  var get = function () { cached(path).catch(function () {}); };
  if (wait) soonTimer = setTimeout(get, wait); else get();      // (col dito giu' il browser tiene fermi i timer)
}
document.addEventListener('pointerover', function (e) { if (e.pointerType === 'mouse') soon(e.target, 80); });
document.addEventListener('pointerdown', function (e) {
  soon(e.target, 0);
  // Il tasto Play: anche i dati del video (e' la stessa lettura di play(), vedi once)
  var go = e.target.closest && e.target.closest('.btn[data-act=play]');
  if (go && !castOn()) readText('/play/' + go.getAttribute('data-arg')).catch(function () {});
});

function send(method, path, body) {
  return api(path, {
    method: method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {})
  });
}

function post(path, body) { return send('POST', path, body); }

function esc(s) {
  return String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

function hue(s) {
  var h = 0;
  s = String(s || '');
  for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 360;
  return h;
}

function fmtDur(sec) {
  if (!sec) return '';
  var h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60);
  if (m === 60) { h++; m = 0; }
  return h ? h + ' h ' + (m ? m + ' min' : '') : Math.max(1, m) + ' min';
}

function fmtTime(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return (h ? h + ':' + (m < 10 ? '0' : '') : '') + m + ':' + (s < 10 ? '0' : '') + s;
}

function fmtDec(n) { return n.toFixed(1).replace('.', ','); }

function fmtSize(bytes) {
  if (!bytes) return '';
  var gb = bytes / 1073741824;
  return gb >= 1 ? fmtDec(gb) + ' GB' : Math.round(bytes / 1048576) + ' MB';
}

function norm(s) {
  s = String(s || '').toLowerCase();
  return s.normalize ? s.normalize('NFD').replace(/[\u0300-\u036f]/g, '') : s;
}

var toastTimer;
function toast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(toastOff, 2800);
}
function toastOff() { toastEl.classList.remove('show'); }

function parseQuery(h) {
  var o = {}, i = h.indexOf('?');
  if (i < 0) return o;
  h.slice(i + 1).split('&').forEach(function (p) {
    var kv = p.split('=');
    if (kv[0]) o[decodeURIComponent(kv[0])] = decodeURIComponent(kv[1] || '');
  });
  return o;
}

function buildQuery(o) {
  var s = Object.keys(o).filter(function (k) { return o[k]; }).map(function (k) {
    return encodeURIComponent(k) + '=' + encodeURIComponent(o[k]);
  }).join('&');
  return s ? '?' + s : '';
}

function fieldValue(id) { var el = document.getElementById(id); return el ? el.value : ''; }

function whenDate(sec) {
  if (!sec) return 'mai';
  var d = new Date(sec * 1000);
  return d.toLocaleDateString('it-IT') + ' alle ' + d.toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });
}
