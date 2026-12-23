/* BunkerPlex - service worker dell'app sulla schermata Home.
   L'interfaccia salvata sul dispositivo si apre subito, senza aspettare la rete. Intanto si
   guarda se ce n'e' una nuova: si scarica tutta intera, prende il posto della vecchia e le
   pagine aperte si ricaricano appena possono (checkUiStamp in app.js).
   Video, locandine e /api non passano mai di qui. */
var CACHE = 'bunkerplex-ui-2';
var SHELL = ['/', '/app.js', '/style.css', '/manifest.json', '/icons/icon-192.png', '/vendor/bricolage.woff2'];

// La copia salvata e' ancora quella giusta?
function same(old, now) {
  if (!old) return false;
  var a = old.headers.get('ETag'), b = now.headers.get('ETag');
  if (a && b && a.replace('W/', '') === b.replace('W/', '')) return true;
  return Promise.all([old.text(), now.clone().text()]).then(function (t) { return t[0] === t[1]; });
}

// Riguarda tutta l'interfaccia; risponde true se era cambiata (e ora quella salvata e' la nuova)
var running = null;
function refresh() {
  if (running) return running;
  function end() { running = null; }
  running = Promise.all(SHELL.map(function (p) {
    return fetch(p, { cache: 'no-cache', redirect: 'manual' });
  })).then(function (now) {
    if (!now.every(function (r) { return r.ok; })) {
      // Rimandati altrove, o file spariti: qui BunkerPlex non c'e' piu', e la copia non deve nasconderlo
      var gone = now.some(function (r) { return r.type === 'opaqueredirect' || r.status === 404; });
      return (gone ? caches.delete(CACHE) : Promise.resolve()).then(function () { throw new Error('interfaccia non scaricata'); });
    }
    return caches.open(CACHE).then(function (c) {
      return Promise.all(SHELL.map(function (p, i) {
        return c.match(p).then(function (old) { return same(old, now[i]); });
      })).then(function (ok) {
        if (ok.every(Boolean)) return false;
        return Promise.all(SHELL.map(function (p, i) { return c.put(p, now[i]); })).then(function () { return true; });
      });
    });
  });
  running.then(end, end);
  return running;
}

// Alle pagine aperte: c'e' l'interfaccia nuova
function tell(changed) {
  return changed && self.clients.matchAll({ type: 'window' }).then(function (list) {
    list.forEach(function (c) { c.postMessage({ bpNew: true }); });
  });
}

self.addEventListener('install', function (e) {
  e.waitUntil(refresh());          // se non riesce resta al lavoro quello di prima
  self.skipWaiting();
});

self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k !== CACHE; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});

self.addEventListener('fetch', function (e) {
  var req = e.request, url = new URL(req.url), page = req.mode === 'navigate';
  if (req.method !== 'GET' || url.origin !== location.origin) return;
  var path = url.pathname === '/index.html' ? '/' : url.pathname;
  if (SHELL.indexOf(path) < 0 || (path === '/' && !page)) return;          // tutto il resto va dritto al server
  e.respondWith(caches.open(CACHE).then(function (c) { return c.match(path); }).then(function (hit) {
    return hit || fetch(req);
  }).catch(function () {
    return new Response('BunkerPlex non raggiungibile', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }));
  // Dopo un secondo la pagina che si sta aprendo c'e', e sente l'avviso
  if (page) e.waitUntil(Promise.all([refresh(), new Promise(function (ok) { setTimeout(ok, 1000); })])
    .then(function (r) { return tell(r[0]); }).catch(function () {}));
});

// La pagina, ogni tanto, chiede di riguardare
self.addEventListener('message', function (e) {
  if (e.data && e.data.bpCheck) e.waitUntil(refresh().then(tell).catch(function () {}));
});

// Notifiche di BunkerPlex (Web Push dal servizio account, vedi «Attiva le notifiche»
// in app.js): arrivano anche con BunkerPlex chiuso. Toccandola si apre BunkerPlex
// dove dice l'avviso (link: il titolo, le Richieste, la visione commentata...; noticeGo in app.js).
self.addEventListener('push', function (e) {
  var d = {};
  try { d = e.data.json(); } catch (x) { d = { title: 'BunkerPlex', body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'BunkerPlex', {
    body: d.body || '', tag: d.tag || undefined, icon: 'icons/icon-192.png', data: { id: d.id || 0, link: d.link || '' }
  }));
});

self.addEventListener('notificationclick', function (e) {
  e.notification.close();
  var link = (e.notification.data || {}).link || '';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
    for (var i = 0; i < list.length; i++) {
      if (list[i].url.indexOf(self.registration.scope) === 0 && 'focus' in list[i]) {
        if (link) list[i].postMessage({ bpNotice: link });
        return list[i].focus();
      }
    }
    return self.clients.openWindow(self.registration.scope + (link ? '#/avviso/' + encodeURIComponent(link) : ''));
  }));
});
