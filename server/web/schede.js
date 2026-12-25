// ---------------------------------------------------------------- raccolte

function libById(id) {
  for (var i = 0; i < libs.length; i++) if (String(libs[i].id) === String(id)) return libs[i];
  return null;
}

function initials(name) {
  var words = String(name).trim().split(/\s+/);
  return (words.length > 1 ? words[0].charAt(0) + words[1].charAt(0) : String(name).trim().slice(0, 2)).toUpperCase();
}

function avatar(name) {
  return '<i class="avatar">' + esc(initials(name)) + '</i>';
}

// Ricarica le raccolte e ridisegna la barra laterale (una voce per raccolta)
async function loadLibs(force) {
  if (!force && libsLoadedAt && Date.now() - libsLoadedAt < 15000) return;
  libs = await api('/libraries');
  libsLoadedAt = Date.now();
  var html = libs.map(function (l) {
    return '<a class="f railitem" href="#/lib/' + l.id + '" data-key="nav-lib-' + l.id + '">' +
      avatar(l.name) + '<span>' + esc(l.name) + '</span></a>';
  }).join('');
  if (html !== railSignature) {
    railSignature = html;
    document.getElementById('navlibs').innerHTML = html;
  }
  // Server e utenti in alto a destra: subito, senza aspettare il giro delle notifiche
  renderActivity();
}

function markRail(h) {
  var active = '';
  if (h === '#/home' || h === '#/search' || h === '#/stasera' || h === '#/mylist' || h === '#/stats' || h === '#/richieste' || h === '#/utenti') active = h;
  else if (h.indexOf('#/lista/') === 0) active = '#/mylist';
  else if (h.indexOf('#/utente/') === 0) active = '#/utenti';
  else if (h.indexOf('#/saga') === 0) active = '#/sagas';
  else if (h.indexOf('#/lib/') === 0) active = '#/lib/' + h.slice(6).split('?')[0];
  else if ((h.indexOf('#/item/') === 0 || h.indexOf('#/show/') === 0) && cache.navLib) active = '#/lib/' + cache.navLib;
  else if (h.indexOf('#/newlib') === 0) active = '#/newlib';
  else if (h === '#/settings/account') active = '#/settings/account';
  else if (/^#\/(settings|browse|rename|match|accounts)/.test(h)) active = '#/settings';
  var links = rail.querySelectorAll('.railitem');
  for (var i = 0; i < links.length; i++) links[i].classList.toggle('on', links[i].getAttribute('href') === active);
}

// ---------------------------------------------------------------- schede

// Lasciato a meta', anche se l'aveva gia' visto: finito, o segnato visto, il punto torna a zero
function halfway(x) { return x.position > 20; }

function progressBar(x) {
  if (!halfway(x) || !x.duration) return '';
  var pct = Math.max(3, Math.min(100, x.position / x.duration * 100));
  return '<div class="bar"><i style="width:' + pct.toFixed(1) + '%"></i></div>';
}

function stars(x, short) {
  if (!x.rating) return '';
  var n = fmtDec(x.rating);
  return short ? 'voto ' + n : '<span class="star">' + n + ' su 10</span>';
}

// Etichetta IMDb col voto, se c'e' (solo se la scheda ne ha l'id). Non e' un link:
// toccarla non deve far uscire dall'app.
function imdbLink(x) {
  if (!/^tt\d+$/.test(x.imdb || '')) return '';
  var v = x.imdb_rating ? ' ' + fmtDec(x.imdb_rating) : '';
  return '<span class="tag">IMDb' + v + '</span>';
}

// FRC Meter (0-100): un tachimetro a mezzaluna che si riempie, con la lancetta,
// e la percentuale. Tenendoci sopra il dito/mouse si vedono i voti
// dei singoli criteri.
var FRC_NAMES = {amore: 'Amore', poca_azione: 'Poca azione', donne: 'Donne protagoniste', musical: 'Musical',
  niente_erotismo: 'Niente erotismo', niente_bromance: 'Niente bromance', niente_violenza: 'Niente violenza',
  valori: 'Valori (ambiente, diritti)', non_capolavoro: 'Lontano dal capolavoro'};
function frcMeter(x) {
  var f = x.frc;
  if (!f || typeof f.value !== 'number') return '';
  var v = Math.max(0, Math.min(100, Math.round(f.value)));
  var tip = Object.keys(FRC_NAMES).filter(function (k) { return f.parts && f.parts[k] != null; })
    .map(function (k) { return FRC_NAMES[k] + ' ' + String(f.parts[k]).replace('.', ',') + '/10'; }).join(' · ');
  var arc = 'M6 46 A40 40 0 0 1 86 46';
  return '<div class="frcm" style="--v:' + v + ';--a:' + (v * 1.8 - 90) + 'deg" title="FRC Meter ' + v + '%' +
      (tip ? ': ' + esc(tip) : '') + '">' +
    '<svg viewBox="0 0 92 52" aria-hidden="true">' +
      '<defs><linearGradient id="frcg" x1="0" x2="1"><stop offset="0" stop-color="#5b7fa6"/>' +
        '<stop offset=".55" stop-color="#b267c9"/><stop offset="1" stop-color="#ff4f9a"/></linearGradient></defs>' +
      '<path class="trk" d="' + arc + '" pathLength="100"/>' +
      '<path class="val" d="' + arc + '" pathLength="100" stroke-dasharray="' + v + ' 100"/>' +
      '<g class="ndl"><line x1="46" y1="46" x2="46" y2="14"/></g><circle cx="46" cy="46" r="4"/>' +
    '</svg>' +
    '<div class="frcm-t"><small>FRC Meter</small><b>' + v + '%</b></div>' +
  '</div>';
}

// Badge della qualita' (4K, 1080p, 720p) in alto a sinistra sulla copertina
function qBadge(x) { return x.quality && x.quality !== 'SD' ? '<span class="q">' + x.quality + '</span>' : ''; }

function seenBadge() { return '<span class="badge seen">' + IC.check + '</span>'; }

function posterCard(x, prefix, allQ) {
  cardData[prefix + '-' + x.kind + x.id] = x;
  var isShow = x.kind === 'show';
  var href = isShow ? '#/show/' + x.id : '#/item/' + x.id;
  var img = small(x.poster, 342) || x.thumb;
  var badge = x.nobadge ? '' : isShow
    ? (x.unwatched ? '<span class="badge">' + x.unwatched + '</span>' : seenBadge())
    : (x.watched ? seenBadge() : '');
  // Le serie hanno "Serie" in piu': il voto va su una riga sua, se no viene tagliato
  var sub = [x.year || '', isShow ? 'Serie' : '', isShow ? '' : stars(x, true)].filter(Boolean).join(' · ');
  var sub2 = isShow && x.rating ? '<small>' + stars(x, true) + '</small>' : '';
  return '<a class="card poster f' + (x.offline ? ' off' : '') + '" href="' + href + '" data-key="' + prefix + '-' + x.kind + x.id + '" aria-label="' + esc(x.title) + '">' +
    '<div class="art" style="--h:' + hue(x.title) + '">' +
      (img ? '<img loading="lazy" decoding="async" src="' + img + '" alt="" onerror="this.style.display=\'none\'">' : '') +
      (x.poster ? '' : '<span class="ph">' + esc(x.title) + '</span>') +
      (x.offline ? offBadge(x) : allQ || x.quality === '4K' ? qBadge(x) : '') +
      badge + progressBar(x) + MORE +
    '</div>' +
    '<div class="cap"><b>' + esc(x.title) + '</b><small>' + (sub || '&nbsp;') + '</small>' + sub2 + '</div></a>';
}

// Immagini nelle griglie: la versione leggera (le TV la decodificano in meta' tempo).
// Solo per le immagini di questo PC; quelle degli amici restano come sono.
function small(url, w) {
  return url && url.indexOf('/api/image/') >= 0 && url.indexOf('?') < 0 ? url + '?size=' + w : url;
}

// Saga: i film della stessa serie cinematografica, riuniti da soli
function sagaYears(x) {
  return x.year ? (x.year_to && x.year_to !== x.year ? x.year + '–' + x.year_to : String(x.year)) : '';
}

function sagaCard(x, prefix) {
  var img = small(x.poster, 342) || x.thumb;
  var sub = [x.count + ' film' + (x.total > x.count ? ' su ' + x.total : ''), sagaYears(x)].filter(Boolean).join(' · ');
  return '<a class="card poster f" href="#/saga/' + x.id + '" data-key="' + prefix + '-collection' + x.id + '">' +
    '<div class="art" style="--h:' + hue(x.title) + '">' +
      (img ? '<img loading="lazy" decoding="async" src="' + img + '" alt="" onerror="this.style.display=\'none\'">' : '') +
      (x.poster ? '' : '<span class="ph">' + esc(x.title) + '</span>') +
      '<span class="q saga">Collezione</span>' +
      (x.unwatched ? '<span class="badge">' + x.unwatched + '</span>' : seenBadge()) +
    '</div>' +
    '<div class="cap"><b>' + esc(x.title) + '</b><small>' + (sub || '&nbsp;') + '</small></div></a>';
}

// Perche' un titolo adesso non si puo' guardare, e dov'e' (o dovrebbe essere) il file
function offWhy(x) {
  return x.broken ? 'File rovinato' : x.unplugged === false ? 'File non trovato' : 'Disco ' + (x.disk || '') + ' non collegato';
}
function offWhere(x) { return x.broken ? 'Dentro manca il video, o un pezzo: di solito la copia è rimasta a metà. Serve una copia nuova di' : 'Il file dovrebbe trovarsi in'; }
// Sulla locandina: piu' scura, con il nome del disco da collegare
function offBadge(x) {
  return x.offline ? '<span class="q offb" title="' + esc(offWhere(x) + ' ' + (x.where || '')) + '">' + IC.disk + esc(x.broken ? 'Rovinato' : x.disk || 'Non collegato') + '</span>' : '';
}

function wideCard(x, prefix) {
  cardData[prefix + '-' + x.kind + x.id] = x;
  var isEp = x.kind === 'episode';
  var title = isEp ? (x.show_title || x.title) : x.title;
  var sub = isEp ? 'S' + x.season + ' · E' + x.episode + ' · ' + esc(x.title) : (x.year || '');
  if (halfway(x) && x.duration) sub += ' · mancano ' + fmtDur(x.duration - x.position);
  var img = isEp ? x.thumb : (small(x.backdrop, 780) || x.thumb);
  return '<button class="card wide f' + (x.offline ? ' off' : '') + '" data-act="play" data-arg="' + x.id + '" data-key="' + prefix + '-' + x.kind + x.id + '">' +
    '<div class="art" style="--h:' + hue(title) + '">' +
      (img ? '<img loading="lazy" decoding="async" src="' + img + '" alt="" onerror="this.style.display=\'none\'">' : '') +
      (x.offline ? offBadge(x) : qBadge(x)) + '<span class="playico">' + IC.play + '</span>' + progressBar(x) + MORE +
    '</div>' +
    '<div class="cap"><b>' + esc(title) + '</b><small>' + (sub || '&nbsp;') + '</small></div></button>';
}

function section(title, cards, note) {
  if (!cards.length) return '';
  return '<section class="section"><h2>' + title + (note ? '<small>' + note + '</small>' : '') +
    '</h2><div class="row">' + cards.join('') + '</div></section>';
}

// Griglia lunga: si disegnano le prime locandine, e appena la pagina si e' vista le altre, poche
// alla volta: sotto lo schermo ce n'e' sempre pronto almeno un altro e mezzo. Con mille titoli la
// pagina resta leggera anche sulle TV piu' lente.
var CHUNK = 24;

function gridCard(x, n) {
  var html = x.kind === 'collection' ? sagaCard(x, chunk.prefix) : posterCard(x, chunk.prefix);
  return n === 0 ? html.replace('class="card', 'data-autofocus class="card') : html;
}

function gridHtml(list, prefix) {
  // Pagina che si ridisegna, o a cui si torna: ci sono subito tante locandine quante ce n'erano
  chunk = { list: list, prefix: prefix, shown: Math.min(list.length, Math.max(CHUNK, shownMemory[location.hash] || 0)) };
  fillSoon();
  return '<div class="grid" id="grid">' + list.slice(0, chunk.shown).map(gridCard).join('') + '<!--altre--></div>';
}

function fillGrid() {
  var el = document.getElementById('grid');
  if (!chunk || !el || chunk.shown >= chunk.list.length ||
      window.pageYOffset + window.innerHeight * 2.5 < document.documentElement.scrollHeight) return;
  var from = chunk.shown;
  shownMemory[currentHash] = chunk.shown = Math.min(chunk.list.length, from + CHUNK);
  var more = chunk.list.slice(from, chunk.shown).map(function (x, n) { return gridCard(x, from + n); }).join('');
  el.insertAdjacentHTML('beforeend', more);
  lastHtml = lastHtml.replace('<!--altre-->', function (end) { return more + end; });   // se si ridisegna, il confronto resta giusto
  fillSoon();
}
// Dopo il prossimo fotogramma: quello che c'e' gia' si vede senza aspettare il resto
function fillSoon() { requestAnimationFrame(function () { setTimeout(fillGrid, 0); }); }

function chips(list, base, key) {
  return list.map(function (name) {
    var q = {}; q[key] = name;
    return '<a class="chip f" href="' + base + buildQuery(q) + '" data-key="chip-' + key + '-' + esc(name) + '">' + esc(name) + '</a>';
  }).join('');
}

function metaLine(parts) {
  return '<div class="meta">' + parts.filter(Boolean).map(function (p) {
    return '<span>' + p + '</span>';
  }).join('') + '</div>';
}

function heroBg(x) {
  var img = x.backdrop || x.thumb;
  return '<div class="bg">' + (img ? '<img decoding="async" src="' + img + '" alt="">' : '') + '</div>';
}

function cover(x) {
  if (!x.poster) return '';
  return '<div class="cover"><div class="art"><img src="' + x.poster + '" alt=""></div></div>';
}
