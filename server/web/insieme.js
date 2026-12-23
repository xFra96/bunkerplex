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
