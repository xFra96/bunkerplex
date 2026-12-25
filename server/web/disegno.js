// Impostazioni a due colonne: la voce aperta dell'elenco resta in vista nella sua
// colonna (scorre solo l'elenco, l'area a destra e la pagina restano ferme)
function showActiveTab() {
  var on = view.querySelector('.scol .snav.on');
  if (!on) return;
  var col = on.parentNode;
  if (col.scrollHeight <= col.clientHeight) return;
  var top = on.offsetTop - col.offsetTop, pad = on.offsetHeight;
  if (top - pad < col.scrollTop) col.scrollTop = Math.max(0, top - pad);
  else if (top + on.offsetHeight + pad > col.scrollTop + col.clientHeight) col.scrollTop = top + on.offsetHeight + pad - col.clientHeight;
}

// Dove erano scorsi l'elenco delle aree e l'area aperta, prima di ridisegnare
function settingsScroll() {
  var col = view.querySelector('.settings .scol'), main = view.querySelector('.settings .smain');
  return col && main ? { col: col.scrollTop, main: main.scrollTop } : null;
}

// Le file scorse di lato: tornando sulla pagina, o se si ridisegna, sono ancora li'. Se intanto la prima scheda e'
// un'altra (un titolo nuovo, quello appena guardato) si riparte da lei. Col telecomando ci pensa il fuoco
function rowKey(row) { return currentHash + ' ' + row.firstElementChild.getAttribute('data-key'); }
view.addEventListener('scroll', function (e) {
  if (e.target.classList.contains('row')) rowMemory[rowKey(e.target)] = e.target.scrollLeft;
}, true);
function rowsBack(box) {
  if (kb) return;
  Array.prototype.forEach.call(box.querySelectorAll('.row'), function (row) {
    var x = rowMemory[rowKey(row)];
    if (x) row.scrollLeft = x;
  });
}

// Un altro server, o un altro profilo: ogni pagina si riapre dall'inizio
function forgetPlaces() {
  focusMemory = {}; scrollMemory = {}; rowMemory = {}; shownMemory = {};
  cache.homeScroll = 0;
  act.shelf = '';
}

// Sagome grigie al posto della pagina che sta arrivando
function skeleton(h) {
  function boxes(n, cls) { var b = ''; for (var i = 0; i < n; i++) b += '<div class="card ' + cls + '"><div class="art skel"></div></div>'; return b; }
  if (h === '#/home') {
    return '<div class="home"><div class="stage"></div><div class="rows">' +
      [0, 1, 2].map(function () { return '<section class="section"><h2><i class="skel line"></i></h2><div class="row">' + boxes(8, 'poster') + '</div></section>'; }).join('') +
      '</div></div>';
  }
  if (/^#\/(lib\/|sagas|mylist|lista\/|search)/.test(h)) {
    return '<div class="page"><div class="toolbar"><i class="skel title"></i></div><div class="grid">' + boxes(18, 'poster') + '</div></div>';
  }
  if (/^#\/(show|item|saga)\//.test(h)) {
    return '<header class="hero"><div class="in"><div class="txt"><i class="skel title"></i><i class="skel line"></i><i class="skel line"></i><i class="skel line short"></i></div></div></header>';
  }
  return '';
}

// Browser vecchi delle smart TV (Samsung fino al 2021, Chromium < 84): il 'gap' dei flex
// non esiste e testi e icone restavano attaccati. Si rifa' con i margini, a ogni pagina.
var FLEX_GAP = (function () {
  try {
    var d = document.createElement('div');
    d.style.cssText = 'display:flex;flex-direction:column;row-gap:1px;position:absolute;visibility:hidden';
    d.appendChild(document.createElement('div')); d.appendChild(document.createElement('div'));
    document.documentElement.appendChild(d);
    var ok = d.scrollHeight === 1;
    d.parentNode.removeChild(d);
    return ok;
  } catch (e) { return true; }
})();
function fixGaps(root) {
  if (FLEX_GAP || !root || !root.querySelectorAll) return;
  var all = [root].concat(Array.prototype.slice.call(root.querySelectorAll('*')));
  all.forEach(function (el) {
    if (el.__gap) return;
    el.__gap = true;
    var cs = getComputedStyle(el);
    if (cs.display !== 'flex' && cs.display !== 'inline-flex') return;
    var cg = parseFloat(cs.columnGap) || 0, rg = parseFloat(cs.rowGap) || 0;
    if (!cg && !rg) return;
    var col = /column/.test(cs.flexDirection), wrap = cs.flexWrap !== 'nowrap';
    var kids = Array.prototype.filter.call(el.children, function (k) {
      var ks = getComputedStyle(k);
      return ks.display !== 'none' && ks.position !== 'absolute' && ks.position !== 'fixed';
    });
    kids.forEach(function (k, n) {
      if (wrap) {           // a capo: spazio a destra e sotto di ognuno
        if (cg && !col) k.style.marginRight = cg + 'px';
        if (rg) k.style.marginBottom = rg + 'px';
        return;
      }
      if (!n) return;
      if (col) { if (rg && !parseFloat(getComputedStyle(k).marginTop)) k.style.marginTop = rg + 'px'; }
      else if (cg && !parseFloat(getComputedStyle(k).marginLeft)) k.style.marginLeft = cg + 'px';
    });
  });
}
if (!FLEX_GAP && window.MutationObserver) {
  var gapTimer = 0;
  new MutationObserver(function () {
    if (gapTimer) return;
    gapTimer = requestAnimationFrame(function () { gapTimer = 0; fixGaps(document.body); });
  }).observe(document.documentElement, { childList: true, subtree: true });
}

// Le immagini ancora per strada della pagina che si lascia fanno posto a quella nuova, o al video: con poco campo la
// pagina, e il Play, aspettavano loro. Se poi si resta qui, riprendono
function picsAside(leaving) {
  var from = leaving ? 'src' : 'data-src', to = leaving ? 'data-src' : 'src', left = [];
  Array.prototype.forEach.call(view.querySelectorAll('img[' + from + ']'), function (i) {
    if (leaving && i.complete) return;
    if (leaving) left.push(i.src);
    i.setAttribute(to, i.getAttribute(from));
    i.removeAttribute(from);
  });
  if (left.length && tvApp && tvApp.picsLeft) tvApp.picsLeft(left.join('\n'));      // (nell'app Android le scarica lei)
}

var pageWaits = false;       // una pagina si sta preparando
async function render() {
  // Col video aperto non c'e' niente da ridisegnare: un aggiornamento in sottofondo lo chiuderebbe
  if (player && location.hash === currentHash) return;
  var token = ++renderToken;
  pageWaits = true;
  ssPending();
  var h = location.hash;
  if (!h || h === '#' || h === '#/') h = '#/home';
  // Da una notifica (#/avviso/<dove>): si tiene da parte e si apre appena si è entrati
  var nw = /^#\/avviso\/(.+)$/.exec(h);
  if (nw) {
    try { noticeWait = decodeURIComponent(nw[1]); } catch (e) { noticeWait = ''; }
    h = '#/home';
    history.replaceState(null, '', location.pathname + location.search + h);
  }
  closeModal(true);
  stopPlayer();
  if (h !== currentHash) { picsAside(true); dropPage(h); }

  var match = null, handler = null;
  for (var i = 0; i < routes.length; i++) {
    match = h.match(routes[i][0]);
    if (match) { handler = routes[i][1]; break; }
  }
  // Un indirizzo che non e' tra le pagine puo' essere di gate(): accesso, scelta del server,
  // profili, QR di una TV o di un server nuovo, link delle email. Se no si torna alla Home
  if (!handler) { match = [h]; handler = function () { location.replace('#/home'); return ''; }; }

  // Se la pagina tarda (prima volta, rete lenta) si mostra subito la sua sagoma
  var skel = h !== currentHash ? setTimeout(function () {
    if (token !== renderToken) return;
    var shape = skeleton(h);
    if (!shape) return;
    view.classList.remove('enter');
    document.body.classList.remove('spane');
    view.innerHTML = shape;
    lastHtml = '';
  }, 180) : 0;
  var out;
  try {
    // Il telefono che entra per la TV non deve scegliere un account per se'
    var pairing = handler === phonePairPage;
    out = pairing ? null : await gate();
    if (pairing) {
      lockScreen(true);
      out = await phonePairPage(match[1].toUpperCase());
    } else if (out) {
      h = '#/login';
    } else {
      // Il menu delle raccolte si aggiorna in sottofondo: la pagina non lo aspetta
      if (libsLoadedAt) loadLibs().then(function () { markRail(currentHash); }).catch(function () {});
      else await loadLibs();
      if (token !== renderToken) return;       // nel frattempo si e' cambiata pagina
      cache.navLib = null;
      chunk = null;
      out = await handler.apply(null, match.slice(1));
    }
  } catch (e) {
    out = '<div class="page"><div class="empty center"><h2>Qualcosa non va</h2><p>' + esc(e.message) +
      (!e.net ? '</p><div class="actions"><a class="btn f" href="#/home">Torna alla Home</a></div>'
        : '. Appena torna, la pagina si apre da sola.</p><div class="actions"><button class="btn primary f" data-act="redraw" data-key="redraw" data-autofocus>Riprova</button>' +
          (CENTRAL ? '<a class="btn f" href="#/server" data-key="errsrv">Cambia server</a>' : '') + '</div>') + '</div></div>';
  }
  clearTimeout(skel);
  if (token !== renderToken) return;   // nel frattempo si e' cambiata pagina
  pageWaits = false;
  if (typeof out === 'string') out = { html: out };
  var samePage = currentHash === h;
  // Aggiornamento in sottofondo senza novita': la pagina resta com'e', senza sfarfallii
  if (samePage && out.html === lastHtml && view.firstChild) { picsAside(false); return; }
  lastHtml = out.html;
  var keepScroll = window.pageYOffset;
  var keepPanes = settingsScroll();
  var hadFocusInRail = rail.contains(document.activeElement);
  currentHash = h;
  press = null;
  stageMap = null;
  stageKey = '';
  if (!pipPage(out.html)) view.innerHTML = out.html;
  // Pagina nuova: entra con un movimento breve (solo opacita' e spostamento). La classe si mette
  // subito, prima che qualcuno chieda misure: dopo, gli stili della pagina si rifarebbero tutti
  view.classList.toggle('enter', !samePage);
  clearTimeout(enterTimer);
  if (!samePage) enterTimer = setTimeout(function () { view.classList.remove('enter'); }, 500);
  // Impostazioni a due colonne: la pagina sta ferma, scorrono per conto loro l'elenco
  // delle aree (resta dov'era anche cambiando area) e l'area aperta (da capo se nuova)
  var panes = settingsScroll();
  document.body.classList.toggle('spane', !!panes);
  if (panes && keepPanes) {
    view.querySelector('.settings .scol').scrollTop = keepPanes.col;
    if (samePage) view.querySelector('.settings .smain').scrollTop = keepPanes.main;
  }
  markLoadedImages(view);            // gia' pronte (dalla cache): subito, senza dissolvenza
  popKeys.forEach(function (k) { var p = byKey(k); if (p && view.contains(p)) p.classList.add('popped'); });
  popKeys = [];
  rowsBack(view);
  if (out.mount) out.mount();
  if (h !== '#/login') setTimeout(voicePending, 0);
  setTimeout(function () { noticePending(h); }, 0);
  enhancePasswords(view);
  showAuthErr();
  markRail(h);
  markGetApp();
  showActiveTab();
  setTimeout(warnPaths, 0);

  var key = focusMemory[h];
  var el = byKey(key);
  if (el && !view.contains(el)) el = null;
  // Nelle Impostazioni il primo fuoco va al contenuto, non al menu laterale ne' a «‹ Impostazioni»
  if (!el && !player) el = view.querySelector('[data-autofocus]') || view.querySelector('.f:not(.sup):not(.snav)') || view.querySelector('.f') || rail.querySelector('.railitem.on');
  // Impostazioni a due colonne: aperta un'area il fuoco resta sull'elenco (sulla sua voce),
  // o va nel contenuto se ci si e' entrati con OK o freccia destra
  var sc = !samePage && !player ? settingsCols() : null;
  if (sc) el = (settingsEnter && settingsFirst(sc.main)) || settingsCurrent(sc.col);
  if (!samePage) settingsEnter = false;
  if (samePage && hadFocusInRail) el = null;   // un aggiornamento in sottofondo non sposta chi sta usando il menu
  if (kb) {
    if (!key && !samePage) window.scrollTo(0, 0);
    if (el) el.focus();
  } else {
    if (el) { try { el.focus({ preventScroll: true }); } catch (err) { el.focus(); } }
    window.scrollTo(0, samePage ? keepScroll : (scrollMemory[h] || 0));
  }
  // L'anteprima della Home parte subito, anche se la finestra non ha ancora il fuoco
  if (stageMap) setStage(el && stageMap[el.getAttribute('data-key')] ? el.getAttribute('data-key') : stageFeat[0] || Object.keys(stageMap)[0]);
}

window.addEventListener('hashchange', render);
// «Guarda su»: se una TV sta gia' trasmettendo (avviata da qui o da un altro dispositivo), la barra-telecomando
window.addEventListener('hashchange', function () { renderCastBar(); });
setTimeout(castPoll, 1500);

// L'app Android chiama queste due funzioni
window.fpBack = function () {
  if (closeModal()) return true;
  if (player && player.leaveRow && player.leaveRow()) return true;   // Indietro esce dai comandi del video
  if (!player && settingsBack()) return true;                         // Impostazioni: area → elenco → barra
  // Serve un'app che sappia chiudersi su richiesta: con una versione vecchia si esce senza chiedere
  if (!player && currentHash === '#/home' && firstPage(location.hash) && APP && typeof tvApp.exit === 'function') {
    askExit(function () { tvApp.exit(); });
    return true;
  }
  if (rail.contains(document.activeElement)) { focusView(); return true; }
  return false;
};
window.fpRefresh = function () { libsLoadedAt = 0; dropCached(); dropPage(); render(); };

// Ogni mezzo minuto: e' andata via (o tornata) la rete? Si aggiorna il segnale «Offline»
// e, se e' cambiato qualcosa (account collegato, password da ridare...), la pagina
setInterval(function () {
  if (!auth || player || document.hidden) return;
  var sig = function () {
    var u = auth.user;
    return JSON.stringify([auth.offline, !!u, u && u.linked, u && u.online, u && u.must_change, CENTRAL && cNeedWho(), profCur()]);
  };
  var before = sig();
  loadAuth().then(cSyncProfile).then(function () {
    markOffline();
    markMe();
    if (sig() !== before) redraw();
  }, function () { /* non risponde: si riprova */ });
}, 30000);

// Sulla TV: all'avvio (cioe' appena collegata al server) e poi ogni mezz'ora,
// perche' l'app puo' restare aperta per giorni.
if (APP) {
  setTimeout(checkUpdate, 2500);
  setInterval(checkUpdate, 30 * 60 * 1000);
}

// Su PC e TV: c'e' un aggiornamento di BunkerPlex trovato dal server su GitHub?
setTimeout(checkServerUpdate, 1500);
setInterval(checkServerUpdate, 30 * 60 * 1000);

// Interfaccia nuova: quando il server si aggiorna da solo (o la PWA centrale cambia)
// le schede gia' aperte tengono in memoria quella vecchia. Ogni quarto d'ora, e quando si
// torna sulla scheda, si guarda se app.js e' cambiato (ETag / Last-Modified): se si',
// si ricarica la pagina, ma mai durante un video, con una finestra aperta o mentre si scrive.
// Dove l'interfaccia e' salvata sul dispositivo guarda sw.js, che scarica la nuova e avvisa (bpNew).
var uiStamp = { url: '', first: '', stale: false };
(function () {
  var s = document.currentScript && document.currentScript.src;
  if (s && /^https?:/.test(s)) uiStamp.url = s.split('#')[0];
})();

function uiBusy() {
  var a = document.activeElement;
  // Si sta scrivendo: un campo con dentro qualcosa (il cursore in un campo vuoto non conta)
  var typing = a && (((a.tagName === 'INPUT' || a.tagName === 'TEXTAREA') && a.value) || a.isContentEditable);
  return !!player || serverUpdating || !modal.hidden || typing || document.body.classList.contains('playing');
}

function checkUiStamp() {
  if (!uiStamp.url) return;
  if (uiStamp.stale) { if (!uiBusy()) location.reload(); return; }
  var sw = navigator.serviceWorker && navigator.serviceWorker.controller;
  if (sw) { sw.postMessage({ bpCheck: true }); return; }
  fetch(uiStamp.url, { method: 'HEAD', cache: 'no-store' }).then(function (r) {
    if (!r.ok) return;
    var tag = r.headers.get('ETag') || r.headers.get('Last-Modified') || '';
    if (!tag) return;
    if (!uiStamp.first) { uiStamp.first = tag; return; }
    if (tag !== uiStamp.first) {
      uiStamp.stale = true;
      if (!uiBusy()) location.reload();
    }
  }).catch(function () {});
}
setTimeout(checkUiStamp, 3000);
setInterval(checkUiStamp, 15 * 60 * 1000);
document.addEventListener('visibilitychange', function () { if (!document.hidden) checkUiStamp(); });
// Rimandata (video, finestra aperta...): appena si cambia pagina
window.addEventListener('hashchange', function () { if (uiStamp.stale) setTimeout(checkUiStamp, 0); });
