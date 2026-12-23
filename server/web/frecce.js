// ---------------------------------------------------------------- Navigazione con le frecce

function isVisible(el) {
  var r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}

function byKey(key) {
  if (!key) return null;
  var all = document.querySelectorAll('[data-key]');
  for (var i = 0; i < all.length; i++) if (all[i].getAttribute('data-key') === key) return all[i];
  return null;
}

function focusView() {
  // Nelle Impostazioni dalla barra dell'app si arriva sulla voce aperta dell'elenco
  var sc = settingsCols();
  if (sc) { var it = settingsCurrent(sc.col); if (it) { it.focus(); return; } }
  var el = byKey(focusMemory[currentHash]);
  if (!el || !view.contains(el)) el = view.querySelector('[data-autofocus]') || view.querySelector('.f');
  if (el) el.focus();
}

function focusRail() {
  var el = rail.querySelector('.railitem.on') || rail.querySelector('.railitem');
  if (el) el.focus();
}

// ---- Impostazioni a due colonne (TV e PC): il fuoco sta nell'elenco delle aree o
// nell'area aperta. Dall'elenco OK o destra entra nell'area; dall'area sinistra (al
// bordo) o Indietro torna alla voce aperta; dall'elenco sinistra o Indietro va alla
// barra dell'app. Su e giu' restano nella colonna.
var settingsEnter = false;

function settingsCols() {
  var col = view.querySelector('.settings .scol'), main = view.querySelector('.settings .smain');
  return col && main && isVisible(col) ? { col: col, main: main } : null;
}

function settingsFirst(main) {
  var list = main.querySelectorAll('.f:not(.sup)');
  for (var i = 0; i < list.length; i++) if (isVisible(list[i]) && !list[i].disabled) return list[i];
  return null;
}

function settingsCurrent(col) {
  return col.querySelector('.snav.on') || col.querySelector('.snav');
}

// Entra nell'area di una voce dell'elenco: se e' gia' aperta ci va il fuoco, se no si apre
function settingsOpen(item) {
  var c = settingsCols();
  if (!c) return;
  if (item.classList.contains('on')) {
    var f = settingsFirst(c.main);
    if (f) { f.focus(); scrollToEl(f); }
    return;
  }
  settingsEnter = true;
  location.hash = item.getAttribute('href');
}

// La piu' vicina nella direzione, tra quelle di una colonna
function nearestIn(scope, cur, dir) {
  var a = cur.getBoundingClientRect(), best = null, bestD = Infinity;
  Array.prototype.forEach.call(scope.querySelectorAll('.f'), function (el) {
    if (el === cur || !isVisible(el) || el.disabled || el.classList.contains('sup')) return;
    var b = el.getBoundingClientRect();
    var ok = dir === 'up' ? b.bottom <= a.top + 2 : dir === 'down' ? b.top >= a.bottom - 2
      : dir === 'left' ? b.right <= a.left + 2 && b.bottom > a.top && b.top < a.bottom
      : b.left >= a.right - 2 && b.bottom > a.top && b.top < a.bottom;
    if (!ok) return;
    var dx = (b.left + b.width / 2) - (a.left + a.width / 2), dy = (b.top + b.height / 2) - (a.top + a.height / 2);
    var d = (dir === 'up' || dir === 'down') ? Math.abs(dy) * 1000 + Math.abs(dx) : Math.abs(dx) * 1000 + Math.abs(dy);
    if (d < bestD) { bestD = d; best = el; }
  });
  return best;
}

function settingsMove(cur, dir) {
  var c = settingsCols();
  if (!c || !modal.hidden) return false;
  var inCol = c.col.contains(cur), inMain = c.main.contains(cur);
  if (!inCol && !inMain) return false;
  if (inCol) {
    if (dir === 'right') { settingsOpen(cur); return true; }
    if (dir === 'left') { focusRail(); return true; }
  } else if (dir === 'left') {
    var l = nearestIn(c.main, cur, 'left');
    var back = l || settingsCurrent(c.col);
    if (back) back.focus();
    return true;
  }
  var next = nearestIn(inCol ? c.col : c.main, cur, dir);
  if (next) { next.focus(); scrollToEl(next); }
  return true;
}

// Indietro nelle Impostazioni: dall'area all'elenco, dall'elenco alla barra dell'app
function settingsBack() {
  var c = settingsCols();
  var cur = document.activeElement;
  if (!c || !cur || !modal.hidden) return false;
  if (c.main.contains(cur)) { var it = settingsCurrent(c.col); if (it) { it.focus(); return true; } }
  if (c.col.contains(cur)) { focusRail(); return true; }
  return false;
}

function move(dir) {
  var cur = document.activeElement;
  if (cur && settingsMove(cur, dir)) return;
  var inModal = !modal.hidden;
  if (!cur || !cur.classList || !cur.classList.contains('f') || (inModal && !modal.contains(cur))) {
    if (inModal) { var first = modal.querySelector('.f'); if (first) first.focus(); }
    else focusView();
    return;
  }
  var inRail = rail.contains(cur);
  // La campanella in alto sta fuori dalla pagina ma si raggiunge come un suo elemento
  // (con accanto il pulsante degli amici: si passa dall'uno all'altro con le frecce)
  var tops = Array.prototype.filter.call(document.querySelectorAll('#activity:not([hidden]) .actbtn'),
    function (el) { return el.getBoundingClientRect().width; });
  var bell = tops.length ? tops[tops.length - 1] : null;
  if (cur.closest('#activity') && !bell) { focusView(); return; }
  if (inRail && dir === 'right') { focusView(); return; }
  if (inRail && dir === 'left') return;
  // Ogni zona si naviga per conto suo: finestra di scelta, barra laterale, pagina
  var scope = inModal ? modal : (inRail ? rail : view);
  var a = cur.getBoundingClientRect();
  var horizontal = dir === 'left' || dir === 'right';
  var cands = [];
  // A destra e a sinistra dentro una fila (o una griglia) si guardano solo le sue schede:
  // misurare tutte quelle della pagina a ogni pressione rallentava le TV
  var line = horizontal && scope === view && cur.parentNode && cur.parentNode.classList &&
    (cur.parentNode.classList.contains('row') || cur.parentNode.id === 'grid') ? cur.parentNode : null;
  var list = Array.prototype.slice.call((line || scope).querySelectorAll('.f'));
  if (scope === view && !line) list = list.concat(tops);
  // Su e giu' in una griglia lunga: bastano le locandine vicine (qualche riga sopra e
  // sotto) e quello che sta fuori dalla griglia, come i filtri
  var grid = !horizontal && scope === view && cur.parentNode && cur.parentNode.id === 'grid' ? cur.parentNode : null;
  if (grid && grid.children.length > 120) {
    var at = Array.prototype.indexOf.call(grid.children, cur);
    list = Array.prototype.slice.call(grid.children, Math.max(0, at - 40), at + 41)
      .concat(list.filter(function (el) { return el.parentNode !== grid; }));
  }
  // Home: l'anteprima e le tessere stanno ferme in alto, le file scorrono sotto (quelle gia'
  // passate restano nascoste dietro l'anteprima). Dalle file si sale prima nelle file; dall'alto
  // si va a destra/sinistra solo tra anteprima e tessere, e in giu' solo nelle file in vista.
  var stageEl = scope === view && document.getElementById('stage'), rowsEl = stageEl && document.getElementById('rows');
  if (stageEl && rowsEl) {
    var rowsTop = rowsEl.getBoundingClientRect().top;
    // dalle tessere a sinistra: ai pulsanti dell'anteprima (non al menu)
    if (dir === 'left' && cur.closest('.htiles')) {
      var hb = stageEl.querySelectorAll('.hacts .f');
      if (hb.length) { hb[hb.length - 1].focus(); return; }
    }
    if (stageEl.contains(cur)) {
      var inHero = cur.closest('.htile');
      list = list.filter(function (el) {
        if (inHero && dir === 'up') return inHero.contains(el);
        return horizontal ? stageEl.contains(el) : !rowsEl.contains(el) || el.getBoundingClientRect().bottom > rowsTop + 4;
      });
    } else if (rowsEl.contains(cur) && dir === 'up') {
      var inRows = list.filter(function (el) { return rowsEl.contains(el); });
      if (inRows.some(function (el) { return el !== cur && el.getBoundingClientRect().bottom <= a.top + 4; })) list = inRows;
    }
  }
  for (var i = 0; i < list.length; i++) {
    var el = list[i];
    if (el === cur) continue;
    var b = el.getBoundingClientRect();
    if (!b.width || !b.height) continue;
    var main, cross;
    if (horizontal) {
      if (Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) <= Math.min(a.height, b.height) * 0.25) continue;
      main = dir === 'right' ? b.left - a.right : a.left - b.right;
      if (main < -4) continue;
      cross = Math.abs((b.top + b.bottom) / 2 - (a.top + a.bottom) / 2);
    } else {
      main = dir === 'down' ? b.top - a.bottom : a.top - b.bottom;
      if (main < -4) continue;
      var overlap = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      cross = overlap > 0
        ? Math.abs((b.left + b.right) / 2 - (a.left + a.right) / 2) / 1000
        : Math.min(Math.abs(b.left - a.right), Math.abs(a.left - b.right)) + 1;
    }
    cands.push({ el: el, main: Math.max(0, main), cross: cross });
  }
  if (!cands.length) {
    if (dir === 'up' && scope === view && bell && cur !== bell) { bell.focus(); return; }
    if (dir === 'left' && !inRail && !inModal) focusRail();   // dal bordo sinistro si entra nel menu
    return;
  }
  // Prima la riga/colonna piu' vicina, poi l'elemento piu' allineato. Su e giu' fanno parte
  // della stessa riga quelli distanti meno di mezza altezza del piu' basso tra i due elementi:
  // da una locandina si sale ai filtri, senza saltarli
  var near = cands.reduce(function (m, c) { return c.main < m.main ? c : m; });
  var nearest = near.main;
  var tol = horizontal ? 8 : Math.max(24, Math.min(a.height, near.el.offsetHeight) * 0.4);
  var best = null;
  cands.forEach(function (c) {
    if (c.main > nearest + tol) return;
    if (!best || c.cross < best.cross || (c.cross === best.cross && c.main < best.main)) best = c;
  });
  var target = best.el;
  if (!horizontal) {   // entrando in una fila si torna dove si era rimasti
    var row = target.closest('.row');
    if (row && row !== cur.closest('.row') && row._last && row.contains(row._last) && isVisible(row._last)) target = row._last;
  }
  target.focus();
}

// Scorrimento: morbido dove il dispositivo regge, immediato con le animazioni ridotte
// Freccia tenuta premuta (telecomando): si salta dritti, senza scorrimento morbido.
// Ogni nuova locandina farebbe ripartire l'animazione dall'inizio: sulle TV lente
// le animazioni si accavallano e il catalogo scatta.
var held = false;
// Sulle TV lente le ripetizioni della freccia tenuta si accodano e il fuoco continua a
// correre dopo che si e' lasciato il tasto: si scartano quelle rimaste in attesa troppo a
// lungo o arrivate troppo ravvicinate, cosi' il fuoco si ferma quando ci si ferma.
var lastMove = 0;
function keyLate(e) {   // da quanto aspetta il tasto (timeStamp: dall'avvio, o in ms dal 1970 sui browser vecchi)
  var t = e.timeStamp;
  if (!t) return 0;
  var now = t > 1e12 ? Date.now() : (window.performance && performance.now ? performance.now() : 0);
  return now ? now - t : 0;
}

function scrollBox(box, pos) {
  pos.behavior = held ? 'auto' : smooth;
  try { box.scrollTo(pos); }
  catch (e) {   // browser vecchi: niente opzioni
    if (pos.left !== undefined) box.scrollLeft = pos.left;
    if (pos.top !== undefined) { if (box === window) window.scrollTo(0, pos.top); else box.scrollTop = pos.top; }
  }
  if (pos.behavior === 'smooth') probeFrames();
}

// Dove sta nella pagina, senza contare ingrandimenti e animazioni d'entrata
function pageTop(el) {
  var y = 0;
  for (; el; el = el.offsetParent) y += el.offsetTop;
  return y;
}

function scrollToEl(el) {
  if (el.closest('#activity')) return;
  // Impostazioni a due colonne: scorre solo la colonna dell'elemento (elenco o area)
  var pane = document.body.classList.contains('spane') && el.closest('.settings .scol, .settings .smain');
  if (pane && pane.scrollHeight > pane.clientHeight) { paneScroll(pane, el); return; }
  if (rail.contains(el) || modal.contains(el)) {
    if (modal.contains(el)) el.scrollIntoView({ behavior: smooth, block: 'center' });
    return;
  }
  var row = el.closest('.row');
  if (row) {   // la scheda selezionata resta sempre allineata a sinistra, la fila scorre sotto
    scrollBox(row, { left: Math.max(0, el.offsetLeft - parseFloat(getComputedStyle(row).paddingLeft)) });
  }
  var rows = el.closest('.rows');
  if (rows) {  // Home: la fila selezionata resta alla stessa altezza, sotto l'anteprima
    var sec = el.closest('.section');
    if (sec) scrollBox(rows, { top: Math.max(0, sec.offsetTop) });
    return;
  }
  var bar = el.closest('.filters');
  if (bar && bar.scrollWidth > bar.clientWidth) {   // TV: i filtri stanno su una riga sola che scorre col fuoco
    var br = bar.getBoundingClientRect(), er = el.getBoundingClientRect();
    scrollBox(bar, { left: Math.max(0, bar.scrollLeft + er.left - br.left - (br.width - er.width) / 2) });
  }
  if (bar || el.closest('.toolbar')) { scrollBox(window, { top: 0 }); return; }
  // Si resta in cima finche' l'elemento ci sta (si vedono titolo e filtri); quelli piu' in basso si vanno a prendere
  if (pageTop(el) + el.offsetHeight <= window.innerHeight - 8) { scrollBox(window, { top: 0 }); return; }
  var grid = el.parentNode;   // prima riga di una griglia: si rivedono titolo e filtri
  if (grid && grid.id === 'grid' && grid.firstElementChild && el.offsetTop === grid.firstElementChild.offsetTop &&
      pageTop(grid) < window.innerHeight * 0.5) { scrollBox(window, { top: 0 }); return; }
  el.scrollIntoView({ behavior: held ? 'auto' : smooth, block: 'center', inline: 'nearest' });
}

// Porta in vista un elemento nella sua colonna delle Impostazioni con un po' di margine;
// finche' ci sta dall'inizio la colonna resta in cima (si vedono titolo e spiegazione)
function paneScroll(pane, el) {
  var pr = pane.getBoundingClientRect(), r = el.getBoundingClientRect();
  var m = Math.min(pr.height * 0.18, 90), top = pane.scrollTop;
  if (r.bottom - pr.top + top <= pr.height - 8) top = 0;
  else if (r.top < pr.top + m) top += r.top - pr.top - m;
  else if (r.bottom > pr.bottom - m) top += r.bottom - pr.bottom + m;
  else return;
  scrollBox(pane, { top: Math.max(0, top) });
}

// Misura quanto e' fluido lo scorrimento. Se il dispositivo perde troppi fotogrammi,
// le animazioni si riducono da sole (e la scelta resta, finche' non la si cambia).
var probe = { busy: false, runs: 0, slow: 0 };
function probeFrames() {
  if (probe.busy || device.anim || device.slow || probe.runs >= 12 || !window.requestAnimationFrame) return;
  probe.busy = true;
  var last = 0, n = 0, late = 0;
  function tick(t) {
    if (last && t - last > 40) late++;
    last = t;
    if (++n < 14) { requestAnimationFrame(tick); return; }
    probe.busy = false;
    probe.runs++;
    if (late >= 5) probe.slow++;
    if (probe.runs >= 6 && probe.slow >= probe.runs * 0.6) {
      device.slow = true;
      saveDevicePrefs(device);
      applyDevice();
    }
  }
  requestAnimationFrame(tick);
}

document.addEventListener('focusin', function (e) {
  var el = e.target;
  if (!el.classList || !el.classList.contains('f')) return;
  var key = el.getAttribute('data-key');
  if (view.contains(el)) {
    if (modal.hidden && currentHash && key) focusMemory[currentHash] = key;
    var row = el.closest('.row');
    if (row) row._last = el;
    if (key) setStage(key);
    // Verso il fondo di una griglia lunga: si preparano le locandine successive
    if (chunk && chunk.shown < chunk.list.length && el.parentNode && el.parentNode.id === 'grid') {
      var kids = el.parentNode.children, at = Array.prototype.indexOf.call(kids, el);
      if (at >= kids.length - 16) growGrid();
    }
  }
  if (kb) { scrollToEl(el); soon(el, 200); }
});

view.addEventListener('mouseover', function (e) {
  if (!stageMap || !e.target.closest) return;
  var card = e.target.closest('.card');
  if (card) setStage(card.getAttribute('data-key'));
});

document.addEventListener('contextmenu', function (e) {
  var card = e.target.closest ? e.target.closest('.card') : null;
  if (card && cardData[card.getAttribute('data-key')]) {
    e.preventDefault();
    openCardMenu(card.getAttribute('data-key'));
  }
});

var KEYCODES = { 37: 'ArrowLeft', 38: 'ArrowUp', 39: 'ArrowRight', 40: 'ArrowDown', 13: 'Enter', 27: 'Escape', 8: 'Backspace', 32: ' ',
  // telecomando Samsung (Tizen): Indietro e i tasti dei video
  10009: 'Escape', 10252: 'MediaPlayPause', 415: 'MediaPlay', 19: 'MediaPause', 413: 'MediaStop', 417: 'MediaFastForward', 412: 'MediaRewind' };

// I tasti che l'app Samsung ha ricevuto lei (la cornice) arrivano qui come messaggio
if (TV_WRAP) {
  window.addEventListener('message', function (e) {
    if (e.source !== window.parent || !e.data || typeof e.data.bpKey !== 'string') return;
    var el = document.activeElement || document.body;
    var ev;
    try { ev = new KeyboardEvent('keydown', { key: e.data.bpKey, bubbles: true, cancelable: true }); } catch (err) { return; }
    el.dispatchEvent(ev);
  });
}

document.addEventListener('keydown', function (e) {
  var key = e.key;
  // Indietro sul telecomando Samsung: per il browser e' «XF86Back» o niente
  if (e.keyCode === 10009) key = 'Escape';
  if (!key || key === 'Unidentified') key = KEYCODES[e.keyCode] || '';
  var t = e.target;
  var typing = t.tagName === 'INPUT' && t.type !== 'range';
  setKb(true);

  if (player && modal.hidden) {   // con il menu Opzioni aperto i tasti servono al menu
    if (key === 'Enter' && t.tagName === 'BUTTON') return;
    if (player.key(key)) e.preventDefault();
    return;
  }

  var dir = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' }[key];
  if (dir) {
    // (col cursore in fondo, freccia destra porta al microfono accanto a Cerca)
    if (typing && (dir === 'left' || dir === 'right') && t.value &&
        !(dir === 'right' && t.selectionStart === t.value.length && t.nextElementSibling && t.nextElementSibling.id === 'micbtn')) return;
    e.preventDefault();   // anche per le ripetizioni scartate: niente scorrimento del browser
    var now = Date.now();
    // (quelle in ritardo si scartano solo se il fuoco si e' mosso da poco: anche sulla TV
    // piu' lenta, a tasto tenuto, il fuoco avanza almeno ogni 150 ms)
    if (e.repeat && TVLOOK && (now - lastMove < 40 || (keyLate(e) > 40 && now - lastMove < 150))) return;
    lastMove = now;
    held = !!e.repeat;
    move(dir);
    return;
  }
  if (key === 'Enter') {
    // OK ancora tenuto dopo l'apertura del menu: i tasti ripetuti non devono scegliere niente
    if (press) { e.preventDefault(); return; }
    if (typing) {
      // Invio in un campo: come il pulsante con la stessa azione (anche il suo data-arg)
      var en = t.getAttribute('data-enter');
      if (en) {
        var eb = document.querySelector('[data-act="' + en + '"][data-arg]');
        runAction(en, eb ? eb.getAttribute('data-arg') : null, null);
      }
      return;
    }
    var a = document.activeElement;
    // OK su una voce dell'elenco delle Impostazioni: si entra nell'area (fuoco a destra)
    if (a && a.classList && a.classList.contains('snav') && modal.hidden && settingsCols()) {
      e.preventDefault();
      if (!e.repeat) settingsOpen(a);
      return;
    }
    if (a && a.classList && a.classList.contains('f')) {
      e.preventDefault();
      if (modal.hidden && a.classList.contains('card') && cardData[a.getAttribute('data-key')]) {
        // Sulle schede: OK breve apre, OK tenuto premuto mostra le azioni
        if (!e.repeat && !press) {
          var p = { el: a, done: false };
          p.timer = setTimeout(function () { p.done = true; openCardMenu(a.getAttribute('data-key')); }, 550);
          press = p;
        }
        return;
      }
      if (!e.repeat) a.click();
    }
    return;
  }
  if (key === 'ContextMenu' && !typing) {
    var c = document.activeElement;
    if (c && c.classList && c.classList.contains('card')) { e.preventDefault(); openCardMenu(c.getAttribute('data-key')); }
    return;
  }
  if (key === 'Escape' || (key === 'Backspace' && !typing)) {
    e.preventDefault();
    if (closeModal()) return;
    if (settingsBack()) return;
    if (rail.contains(document.activeElement) || (document.activeElement && document.activeElement.closest && document.activeElement.closest('#activity'))) { focusView(); return; }
    // Nell'app Samsung, dalla Home o dall'accesso (scelta del server compresa) l'app si chiude
    if ((TV_WRAP || TIZEN_APP) && (currentHash === '#/home' || currentHash === '#/login')) {
      if (TIZEN_APP) appExit(); else window.parent.postMessage({ bp: 'exit' }, '*');
    }
    else if (currentHash !== '#/home') history.back();
  }
});

// Nell'app: i tasti che arrivano a schermo dopo piu' di 300 ms finiscono nel registro di
// Android (adb logcat -s BunkerPlex) con dove si perde il tempo: prima di arrivare alla
// pagina (attesa), nel codice, o nel disegno. Anche i blocchi lunghi della pagina.
if (APP && window.performance && performance.now) {
  document.addEventListener('keydown', function (e) {
    var t0 = performance.now(), late = keyLate(e), key = e.key || e.keyCode, page = currentHash;
    setTimeout(function () {
      var js = performance.now() - t0;
      requestAnimationFrame(function () { requestAnimationFrame(function () {
        var tot = late + performance.now() - t0;
        if (tot > 300) console.warn('[lag] tasto ' + key + (e.repeat ? ' (tenuto)' : '') + ': attesa ' + Math.round(late) +
          ' ms, codice ' + Math.round(js) + ' ms, a schermo ' + Math.round(tot) + ' ms ' + page);
      }); });
    }, 0);
  }, true);
  try {
    new PerformanceObserver(function (l) {
      l.getEntries().forEach(function (x) { if (x.duration > 200) console.warn('[lag] pagina bloccata ' + Math.round(x.duration) + ' ms ' + currentHash); });
    }).observe({ entryTypes: ['longtask'] });
  } catch (e) {}
}

document.addEventListener('keyup', function (e) {
  var key = e.key;
  if (!key || key === 'Unidentified') key = KEYCODES[e.keyCode] || '';
  if (held) {   // freccia rilasciata: l'ultima locandina si porta al suo posto con calma
    held = false;
    var a = document.activeElement;
    if (kb && a && a.classList && a.classList.contains('f') && view.contains(a)) scrollToEl(a);
  }
  if (key !== 'Enter' || !press) return;
  var p = press;
  press = null;
  clearTimeout(p.timer);
  if (!p.done && document.activeElement === p.el) p.el.click();
  // Il rilascio di OK dopo una pressione lunga non deve attivare la voce del menu appena aperto
  if (p.done) { okRelease = true; setTimeout(function () { okRelease = false; }, 300); }
});
document.addEventListener('click', function (e) {
  if (okRelease && e.isTrusted) { e.preventDefault(); e.stopPropagation(); }
}, true);

document.addEventListener('mousedown', function () { setKb(false); });
document.addEventListener('touchstart', function () { setKb(false); }, { passive: true });
// Scorrimento: il lavoro si fa una volta per fotogramma, non a ogni evento. Mentre la
// pagina scorre (rotella, dito) le locandine non reagiscono al passaggio del mouse:
// ingrandimenti e ombre ridisegnati a ogni riga che passa sotto il puntatore sono la
// prima causa degli scatti nello scorrimento veloce.
var scrollTick = false, scrollIdle = 0;
window.addEventListener('scroll', function () {
  if (!kb && !scrollIdle) document.body.classList.add('scrolling');
  clearTimeout(scrollIdle);
  scrollIdle = setTimeout(function () { scrollIdle = 0; document.body.classList.remove('scrolling'); }, 140);
  if (scrollTick) return;
  scrollTick = true;
  requestAnimationFrame(function () {
    scrollTick = false;
    if (currentHash) scrollMemory[currentHash] = window.pageYOffset;
    if (chunk && chunk.shown < chunk.list.length &&
        window.pageYOffset + window.innerHeight * 2.5 > document.documentElement.scrollHeight) growGrid();
  });
}, { passive: true });

// Orologio in alto a destra (solo con l'aspetto da TV)
var clockEl = document.getElementById('clock');
function tickClock() {
  var d = new Date(), m = d.getMinutes();
  clockEl.textContent = d.getHours() + ':' + (m < 10 ? '0' : '') + m;
}
if (TVLOOK && clockEl) { tickClock(); setInterval(tickClock, 20000); }
