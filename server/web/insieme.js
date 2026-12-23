// ---------------------------------------------------------------- Guardare insieme
// Con un amico, a distanza: ognuno guarda dal suo dispositivo, play, pausa, salti ed
// episodio dopo valgono per tutti. Passa dall'account (vedi /party nel servizio), quindi
// va ovunque e anche senza un server proprio. Il video lo legge ognuno dal server del titolo.
var party = null;          // { code, me, ver, item, sid, names }
try { party = JSON.parse(sessionStorage.getItem('bpParty')) || null; } catch (e) { party = null; }
function partySave() {
  try { if (party) sessionStorage.setItem('bpParty', JSON.stringify(party)); else sessionStorage.removeItem('bpParty'); } catch (e) { /* niente */ }
}
function partyOk() { return CENTRAL && !!C.token && !!C.user && !!C.sid; }
function partyEnd(msg) {
  if (!party) return;
  var code = party.code;
  party = null;
  partySave();
  cloud('POST', '/party/' + code + '/leave', {}).catch(function () {});
  if (msg) toast(msg);
}
// Il player nativo dell'app Android e' uscito dalla visione insieme
window.fpPartyEnd = function () { party = null; partySave(); };
// Dalla scheda: scegli l'amico, si apre la sala e parte il video (l'amico lo raggiunge)
async function partyStart(id) {
  if (!partyOk()) return;
  var x;
  try {
    var r = await Promise.all([cloud('GET', '/party/friends?sid=' + encodeURIComponent(C.sid)), api('/play/' + id)]);
    x = r[1];
    var friends = r[0].friends || [];
    if (!friends.length) {
      openPicker('Nessuno può vedere questo titolo', [{ value: 'ok', label: 'OK' }], 'ok', function () {});
      var h = modal.querySelector('.sheet h3');
      if (h) h.insertAdjacentHTML('afterend', '<p class="fine">Per guardare insieme il titolo deve stare su un server condiviso.</p>');
      return;
    }
    openPicker('Guarda insieme a…', friends.map(function (f) { return { value: String(f.id), label: f.name }; }), null, function (v) {
      var pick = friends.filter(function (f) { return String(f.id) === v; })[0];
      var at = x.start > 0 ? x.start : 0;
      cloud('POST', '/party', { sid: C.sid, item: x.id, title: x.title, subtitle: x.subtitle || '', pos: at, invite: [pick.id] }).then(function (room) {
        party = { code: room.code, me: C.user.id, ver: room.ver, item: room.item, sid: room.sid, names: [] };
        partySave();
        toast('Invito mandato a ' + pick.name + ': quando entra guardate insieme');
        play.at = 0;
        play(x.id, false, at, true);
      }).catch(function (e) { toast(e.message); });
    });
  } catch (e) { toast(e.message); }
}
// Dove si entra: se il video va, poco piu' avanti (il tempo di aprirsi)
function partyAt(room) { return room.pos + (room.playing && !room.hold ? 3 : 0); }
// La sala in cui si era, com'e' adesso (null: finita, o senza Internet)
function partyRoom() {
  return cloud('GET', '/party/' + party.code).then(function (r) { return r.item === party.item ? r : null; }, function () { return null; });
}
// Entra in una sala (invito o codice): apre il server del titolo e il video al punto giusto
async function partyJoin(code) {
  var room;
  try { room = await cloud('POST', '/party/' + code + '/join', {}); } catch (e) { toast(e.message); return; }
  if (room.sid !== C.sid || !C.base) {
    var s = (await cServers(true).catch(function () { return []; })).filter(function (x) { return x.sid === room.sid; })[0];
    if (!s) { toast('Il server di questo titolo non è tra quelli che vedi'); return; }
    try { await cOpen(s); } catch (e) { render(); return; }
    location.replace('#/home');
    await render();
  }
  party = { code: room.code, me: C.user.id, ver: room.ver, item: room.item, sid: room.sid, names: [] };
  partySave();
  toast('Guardi insieme a ' + room.members.filter(function (m) { return !m.me; }).map(function (m) { return m.name; }).join(', '));
  play.at = 0;
  play(room.item, false, partyAt(room), true);
}
// Gli inviti arrivano qui (e come notifica): una finestra per ognuno
var partySeen = {};
function partyInvites() {
  clearTimeout(partyInvites.t);
  partyInvites.t = setTimeout(partyInvites, 20000);
  if (!CENTRAL || !C.token || !C.user || player || document.visibilityState !== 'visible' || !modal.hidden) return;
  cloud('GET', '/party/invites').then(function (r) {
    var inv = (r.invites || []).filter(function (i) { return !partySeen[i.code] && (!party || party.code !== i.code); })[0];
    if (!inv || player || !modal.hidden) return;
    partySeen[inv.code] = 1;
    openPicker(inv.from.name + ' ti invita a guardare insieme', [
      { value: 'yes', label: 'Unisciti · ' + inv.title + (inv.subtitle ? ' · ' + inv.subtitle : '') },
      { value: 'no', label: 'No, grazie' }], 'yes', function (v) {
      if (v === 'yes') partyJoin(inv.code);
      else cloud('POST', '/party/' + inv.code + '/decline', {}).catch(function () {});
    });
  }).catch(function () {});
}
setTimeout(partyInvites, 4000);
document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') setTimeout(partyInvites, 800); });
// Un comando di qui: vale per tutti. Finche' la sala non ha risposto, quello che dice e' vecchio
var partyBusy = 0;
function partyAct(b) {
  if (!party) return;
  partyBusy++;
  cloud('POST', '/party/' + party.code + '/act', b).then(function (r) {
    partyBusy--;
    if (party && r.ver > party.ver) { party.ver = r.ver; party.item = r.item; partySave(); }
  }, function (e) {
    partyBusy--;
    if (e.status === 403 || e.status === 404) partyEnd();
  });
}
function partyVerb(r) {
  return r.act === 'pause' ? 'ha messo in pausa' : r.act === 'play' ? 'ha fatto ripartire'
    : r.act === 'seek' ? 'è andato a ' + fmtTime(r.pos) : r.act === 'item' ? 'è passato a ' + r.title + (r.subtitle ? ' · ' + r.subtitle : '') : '';
}
// Chi entra e chi esce
function partyPeople(r) {
  var names = r.members.filter(function (m) { return !m.me; }).map(function (m) { return m.name; });
  var old = party.names || [];
  names.forEach(function (n) { if (old.indexOf(n) < 0) toast(n + ' guarda con te'); });
  old.forEach(function (n) { if (names.indexOf(n) < 0) toast(n + ' ha smesso di guardare'); });
  party.names = names;
  return names;
}

// Episodi tra cui pescare quello a caso: tutte le stagioni tranne gli speciali
// (se la serie ha solo quelli, valgono loro) e niente episodi su dischi scollegati
function shuffleEps(s) {
  var all = [];
  s.seasons.forEach(function (x) {
    x.episodes.forEach(function (e) { if (!e.offline) all.push({ e: e, special: x.season === 0 }); });
  });
  var regular = all.filter(function (o) { return !o.special; });
  return (regular.length ? regular : all).map(function (o) { return o.e; });
}

function seasonName(n) { return n === 0 ? 'Speciali' : 'Stagione ' + n; }

// Le stagioni, con quanti episodi ha ciascuna e quanti restano da vedere
function pickSeason(s, current, fn) {
  openPicker('Stagioni', s.seasons.map(function (x) {
    var left = x.episodes.filter(function (e) { return !e.watched; }).length;
    return { value: x.season, label: seasonName(x.season),
      count: x.episodes.length + ' ep.' + (left === 0 ? ' · visti' : left < x.episodes.length ? ' · ' + left + ' da vedere' : '') };
  }), current, fn);
}

async function show(id) {
  var s = await cached('/shows/' + id);
  cache.navLib = s.library_id;
  cache.show = s;   // per il menu delle stagioni
  var q = parseQuery(location.hash);
  var up = s.up_next;
  var base = '#/lib/' + s.library_id;
  var current = parseInt(q.season, 10);
  if (isNaN(current)) current = up ? up.season : (s.seasons[0] ? s.seasons[0].season : 1);
  var season = s.seasons.filter(function (x) { return x.season === current; })[0] || s.seasons[0];

  var faces = castRow(s, base);
  var many = s.seasons.length > 1;

  // Episodi come su Netflix: numero grande, miniatura con ▶, titolo e durata, trama sotto.
  // L'episodio da vedere adesso ha il fondo piu' chiaro.
  var eps = season ? season.episodes.map(function (e) {
    var started = e.position > 20 && !e.watched;
    return '<div class="eprow' + (up && up.id === e.id ? ' cur' : '') + (e.watched ? ' seen' : '') + (e.offline ? ' off' : '') + '"' +
        (e.offline ? ' title="' + esc(offWhere(e) + ' ' + e.where) + '"' : '') + '>' +
      '<button class="ep f" data-act="play" data-arg="' + e.id + '" data-key="ep-' + e.id + '">' +
        '<span class="num">' + e.episode + '</span>' +
        '<div class="art" style="--h:' + hue(s.title) + '"><img loading="lazy" decoding="async" src="' + e.thumb + '" alt="" onerror="this.style.display=\'none\'">' +
          '<span class="playico">' + IC.play + '</span>' + progressBar(e) + '</div>' +
        '<div class="head"><h3><span class="n">' + e.episode + '. </span>' + esc(e.title) + '</h3>' +
          '<span class="dur' + (e.offline ? ' gone' : started ? ' left' : '') + '">' +
            (e.offline ? IC.disk + esc(offWhy(e))
              : started ? 'mancano ' + fmtDur(e.duration - e.position) : fmtDur(e.duration)) + '</span></div>' +
        '<p>' + esc(e.overview || '') + '</p>' +
      '</button>' +
      // Iniziato per sbaglio: torna come mai visto e sparisce da «Continua a guardare»
      (started ? '<button class="seenbtn reset f" data-act="unseen" data-arg="' + e.id + '" data-key="unseen-' + e.id +
        '" title="Segna come non visto" aria-label="Segna come non visto">' + IC.undo + '</button>' : '') +
      '<button class="seenbtn f' + (e.watched ? ' on' : '') + '" data-act="watched" data-arg="' + e.id + ':' + (e.watched ? 0 : 1) +
        '" data-key="seen-' + e.id + '" title="' + (e.watched ? 'Visto: segna come da vedere' : 'Segna come visto') +
        '" aria-label="' + (e.watched ? 'Segna come da vedere' : 'Segna come visto') + '">' + IC.check + '</button>' +
    '</div>';
  }).join('') : '';

  // Stagioni: un menu a tendina «Stagione 2 ▾»; con una stagione sola basta il titolo
  var seasonSeen = season && season.episodes.length && season.episodes.every(function (e) { return e.watched; });
  var left = season ? season.episodes.filter(function (e) { return !e.watched; }).length : 0;
  var epHead = season ? '<div class="ephead">' +
      '<h2>Episodi</h2>' +
      (many ? '<button class="seasonpick f" data-act="seasons" data-arg="' + s.id + ':' + season.season + '" data-key="seasonpick">' +
        seasonName(season.season) + '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9.5 6 6 6-6"/></svg></button>' : '') +
      '<span class="epcount">' + season.episodes.length + (season.episodes.length === 1 ? ' episodio' : ' episodi') +
        (left && left < season.episodes.length ? ' · ' + left + ' da vedere' : '') + '</span>' +
      // Segna come vista solo la stagione aperta (con una stagione sola basta il pulsante della serie)
      (many ? '<button class="btn small f" data-act="seasonwatched" data-arg="' + s.id + ':' + season.season + ':' + (seasonSeen ? 0 : 1) +
        '" data-key="seasonseen">' + IC.check +
        (seasonSeen ? (season.season === 0 ? 'Speciali visti' : 'Stagione vista') : 'Segna ' + (season.season === 0 ? 'come visti' : 'come vista')) +
        '</button>' : '') +
    '</div>' : '';

  return '<header class="hero short">' + heroBg(s) + '<div class="in">' + cover(s) + '<div class="txt">' +
      '<h1>' + esc(s.title) + '</h1>' +
      metaLine([
        s.year, s.seasons_count + (s.seasons_count === 1 ? ' stagione' : ' stagioni'),
        s.episodes + ' episodi', stars(s), imdbLink(s),
        s.unwatched ? s.unwatched + ' da vedere' : '<span class="okdot">' + IC.check + ' Vista</span>'
      ]) +
      frcMeter(s) +
      '<p class="overview">' + esc(s.overview || '') + '</p>' +
      '<div class="actions sheetacts">' +
        (up ? '<button class="btn primary f" data-act="play" data-arg="' + up.id + '" data-key="play">' + IC.play +
          (up.position > 20 ? 'Riprendi' : 'Riproduci') + ' S' + up.season + ' · E' + up.episode + '</button>' : '') +
        trailerBtn(s, s.unwatched < s.episodes || (up && up.position > 20)) +
        favButton(s) +
        (shuffleEps(s).length > 1 ? sheetBtn(IC.shuffle, 'A caso', 'randomep', s.id, 'randomep') : '') +
        (up && !up.offline ? castBtn(up.id) : '') +
        moreBtn(s) +
      '</div>' +
      (s.genres.length || s.director || s.actors.length ? '<div class="credits">' +
        (s.genres.length ? '<div><b>Genere</b>' + chips(s.genres, base, 'genre') + '</div>' : '') +
        (s.director ? '<div><b>Creata da</b>' + chips(directorsOf(s), base, 'director') + '</div>' : '') +
        (s.actors.length && !faces ? '<div><b>Cast</b>' + chips(s.actors, base, 'actor') + '</div>' : '') +
      '</div>' : '') +
    '</div></div></header>' + '<section class="eplist">' + epHead + '<div class="eps">' + eps + '</div></section>' + faces;
}
