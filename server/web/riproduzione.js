// ---------------------------------------------------------------- Riproduzione

async function play(id, fromStart, at, viaParty) {
  // Un altro titolo, scelto qui: si esce dalla visione insieme
  if (party && !viaParty && String(id) !== String(party.item)) partyEnd('Hai lasciato la visione insieme');
  // Collegato a una TV (icona in alto): il video parte li' e qui si apre il telecomando
  if (castOn()) { castSend(id, fromStart ? 0 : (at > 0 ? at : null)); return; }
  // Un OK ripetuto mentre il video si prepara non apre un secondo player
  if (Date.now() - (play.at || 0) < 2500) return;
  play.at = Date.now();
  picsAside(true);
  var p, page = location.hash;
  try { p = await api('/play/' + id + (APP ? '?ver=' + encodeURIComponent(appVer()) : '')); } catch (e) {
    play.at = 0;
    picsAside(false);
    if (e.data && e.data.missing) missingBox(e.data.missing); else toast(e.message);
    return;
  }
  // Intanto si e' tornati indietro: non si apre piu' (quello mandato dal telefono, «at», si')
  if (at === undefined && location.hash !== page) { play.at = 0; return; }
  p.pressed = play.at;
  if (fromStart) p.start = 0;
  if (at > 0 || viaParty) p.start = at;      // (insieme: dal punto della sala, anche se e' l'inizio)
  fromHere(p);
  if (APP) { appPlay(p); return; }
  p.ready = pageReady(p.id);
  cache.pendingPlay = p;
  // Mandato dal telefono mentre se ne guarda un altro: ne prende il posto (Indietro non torna a quello)
  if (player) location.replace('#/play/' + id); else location.hash = '#/play/' + id;
}

// Quello che il player deve sapere di qui: chi lo comanda, con chi si guarda, come si arriva al server
function fromHere(p) {
  // Il player dell'app TV si fa vivo col server con questo nome: dal telefono lo si comanda (Guarda su)
  if (TV && castId) {
    p.cast_id = castId; p.cast_name = tvName();
    p.cast_home = castHome();       // fuori casa il server non ha comandi da dargli
    // Anche col servizio account (Trasmetti dai telefoni dello stesso account, ovunque)
    if (acctTvOk()) { p.cast_cloud = new URL('/cast/tv', location.href).href; p.cast_auth = 'Bearer ' + C.token; p.cast_sid = C.sid; }
  }
  p.can_cast = canCast();      // «Trasmetti» nel player del telefono
  // Guardare insieme: il player nativo parla da se' con la sala
  if (party && String(p.id) === String(party.item)) {
    p.party = { url: new URL('/party/' + party.code, location.href).href, auth: 'Bearer ' + C.token, me: party.me, ver: party.ver };
    p.can_cast = false;
  }
  // Online: qualita' adattiva nel player nativo (elenco HLS a piu' qualita', vedi abrOk)
  p.abr_on = !!p.abr && hereReach() === 'net';
  // In locale (stesso PC o stessa rete del server) la velocita' della linea non si mostra
  p.local = hereLocal(p);
  return p;
}

// Il player dell'app sta sopra la pagina e parla da se' col server
function appPlay(p) {
  if (CENTRAL) { p.server_base = C.base; p.session = C.session; }
  p.line_kbps = Math.round(lineNow() * 1000);                          // gia' misurata: non la misura lui
  if (p.group && langMemo()[p.group]) p.lang_memo = langMemo()[p.group];
  tvApp.play(JSON.stringify(p));
  tellServer();
}
// Una lingua scelta li' si ricorda qui, come quelle scelte nel player del browser
window.fpLang = function (o) { rememberLang(o.group, o.what, o.value); };

// Lui non lo trova piu' dov'era (si e' usciti di casa, la pausa e' stata lunga, il server si riavvia), o
// torna sullo schermo dopo un po': lo si ritrova qui, e il video aperto riprende da li' (again)
window.fpLost = function (o) {
  var t0 = Date.now(), end = t0 + 75000;
  // Al registro del server. (Fino a 15 secondi no: dopo una pausa il suo indirizzo pubblico si riaccende)
  var tell = function (how) {
    var s = Math.round((Date.now() - t0) / 1000);
    if (s > 15) tellServer('/playlog/' + o.id, { error: 'server ' + how + ' dopo ' + s + ' s', at: Math.round(o.at), device: UA.os + (UA.model ? ' · ' + UA.model : ''), app: appVer() });
  };
  cBack();
  (function look() {
    // ({}: da dove risponde adesso, non la copia di un attimo fa, vedi once)
    api('/play/' + o.id, {}).then(function (p) { tell('ritrovato'); p.start = o.at; return fromHere(p); }).catch(function (e) {
      if (e.net && Date.now() < end) { setTimeout(look, 2000); return null; }
      if (e.net) tell('non ritrovato');
      return { id: o.id, error: e.message };
    }).then(function (p) { if (p) { p.again = true; appPlay(p); } });
  })();
};

// I sottotitoli partono spenti; solo quelli forzati (cartelli e frasi in un'altra
// lingua) si accendono da soli: prima gli italiani, poi quelli senza lingua.
function forcedSub(subs) {
  var best = -1;
  (subs || []).forEach(function (s, i) {
    if (!s.forced) return;
    if (s.lang === 'it' && (best < 0 || subs[best].lang !== 'it')) best = i;
    else if (!s.lang && best < 0) best = i;
  });
  return best;
}

// Preferenze del player (volume, sottotitoli, salti…): un oggetto solo, quello che ha in mano anche il player aperto
function playerPrefs() {
  return playerPrefs.now || (playerPrefs.now = parsed(localStorageGet('fpPlayer') || '') || {});
}
function savePlayerPrefs(prefs) { localStorageSet('fpPlayer', JSON.stringify(prefs)); pushPrefs(); }

// Lingua audio e sottotitoli ricordate per serie o saga (p.group dal server): scelte
// in un episodio valgono per gli altri, dove quella lingua c'e'. Seguono l'account.
var LANG2 = { ita: 'it', eng: 'en', spa: 'es', fre: 'fr', fra: 'fr', ger: 'de', deu: 'de', jpn: 'ja', por: 'pt', rus: 'ru', chi: 'zh', zho: 'zh', kor: 'ko' };
function lang2(code) { code = String(code || '').toLowerCase(); return code === 'und' ? '' : (LANG2[code] || code.slice(0, 2)); }
function langMemo() { return parsed(localStorageGet('fpLangs') || '') || {}; }
function rememberLang(group, what, value) {
  if (!group) return;
  var m = langMemo(), g = m[group] || {};
  if (value) g[what] = value; else delete g[what];
  g.t = Date.now();
  m[group] = g;
  var keys = Object.keys(m).sort(function (a, b) { return (m[b].t || 0) - (m[a].t || 0); });
  keys.slice(150).forEach(function (k) { delete m[k]; });     // le piu' vecchie si dimenticano
  localStorageSet('fpLangs', JSON.stringify(m));
  pushPrefs();
}
// Lingua e sottotitoli con cui parte un titolo, nel player e su una TV: quelli scelti negli altri episodi.
// Se no la lingua la dice il server (l'italiano, se c'e') e si accendono solo i sottotitoli forzati
function startTracks(p) {
  var memo = p.group ? langMemo()[p.group] || {} : {};
  var audio = memoAudio(p.audios, memo.audio), sub = memoSub(p.subs, memo.sub);
  return { audio: audio < 0 ? p.audio || 0 : audio, sub: sub < 0 ? forcedSub(p.subs) : sub, missing: sub < 0 && memo.sub };
}
// Scelti qui, dal menu del player o dal telecomando (il loro numero; -1: nessun sottotitolo)
function keepAudio(p, i) {
  var a = (p.audios || [])[i];
  if (a && lang2(a.lang)) rememberLang(p.group, 'audio', { lang: lang2(a.lang), title: a.title || '', ch: a.channels || 0 });
}
function keepSub(p, i) {
  var s = p.subs[i];
  rememberLang(p.group, 'sub', s && s.lang && !s.forced
    ? { lang: s.lang, forced: false, online: !!s.online, label: s.label, name: s.label.split(' · ')[0] } : null);
}
// Il sottotitolo che somiglia di piu' a quello ricordato (-1 se in quella lingua non c'e')
function memoSub(subs, want) {
  if (!want || !want.lang) return -1;
  var best = -1, score = 0;
  (subs || []).forEach(function (s, i) {
    if (s.lang !== want.lang) return;
    var sc = 1 + (!!s.forced === !!want.forced ? 4 : 0) + (!!s.online === !!want.online ? 2 : 0) + (s.label === want.label ? 1 : 0);
    if (!!s.forced !== !!want.forced && s.forced) sc = 0.5;        // forzati al posto dei completi: solo se non c'e' altro
    if (sc > score) { score = sc; best = i; }
  });
  return best;
}
function memoAudio(audios, want) {
  if (!want || !want.lang) return -1;
  var best = -1, score = 0;
  (audios || []).forEach(function (a) {
    if (lang2(a.lang) !== want.lang) return;
    var sc = 1 + (want.title && a.title === want.title ? 4 : 0) + (want.ch && a.channels === want.ch ? 2 : 0);
    if (sc > score) { score = sc; best = a.index; }
  });
  return best;
}

var SEEK_STEPS = { short: [5, 10], normal: [10, 30], long: [30, 60] };
var SUB_SIZES = [['s', 'Piccoli'], ['', 'Normali'], ['l', 'Grandi'], ['xl', 'Molto grandi']];
// Stile dei sottotitoli, ricordato su questo dispositivo (e nell'account): ogni voce
// diventa una classe del player (subs-, subc-, subb-, subf-) e lo stile sta in style.css.
// Il primo valore vuoto e' quello di partenza.
var SUB_STYLE = {
  subsize: { name: 'Dimensione', cls: 'subs', list: SUB_SIZES },
  subcolor: { name: 'Colore', cls: 'subc', list: [['', 'Bianco'], ['y', 'Giallo'], ['c', 'Azzurro'], ['g', 'Verde']] },
  subbg: { name: 'Sfondo', cls: 'subb', list: [['', 'Riquadro velato'], ['b', 'Riquadro nero'], ['o', 'Nessuno, con contorno'], ['n', 'Nessuno, con ombra']] },
  subfont: { name: 'Carattere', cls: 'subf', list: [['', 'Moderno'], ['b', 'Moderno grassetto'], ['s', 'Classico'], ['m', 'Macchina da scrivere']] }
};
var FITS = [['contain', 'Adatta (tutto il video)'], ['cover', 'Riempi lo schermo (ritaglia i bordi)'], ['fill', 'Allarga (deforma)']];
var SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];

// Icone del player: a linee come quelle del menu; piene solo Play, Pausa e Successivo
var PIC = {
  rew: '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5.5a7.5 7.5 0 1 1-7.5 7.5M14.5 3 12 5.5 14.5 8"/></svg>',
  fwd: '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5.5a7.5 7.5 0 1 0 7.5 7.5M9.5 3 12 5.5 9.5 8"/></svg>',
  subs: '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M7 12h2.5M12.5 12H17M7 15.5h6M15.5 15.5H17"/></svg>',
  eps: '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6.5h16M4 12h16M4 17.5h10"/></svg>',
  opts: '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8h8M16 8h4M4 16h3M11 16h9"/><circle cx="14" cy="8" r="2"/><circle cx="9" cy="16" r="2"/></svg>',
  fsOn: '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/></svg>',
  fsOff: '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4v5H4M15 4v5h5M15 20v-5h5M9 20v-5H4"/></svg>',
  pip: '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M12.5 12H18v4h-5.5z"/></svg>',
  here: '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="2.5" width="10" height="19" rx="2.2"/><path d="M12 7v7M9.3 11.6 12 14.3l2.7-2.7"/></svg>',
  airplay: '<svg class="ic line" viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 17H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-1.5"/><path d="M12 14.5 17 20H7z"/></svg>'
};
// Apple TV: dall'iPhone, dall'iPad o dal Mac (Safari) il video va all'Apple TV con AirPlay.
// Il bottone compare solo se c'e' un'Apple TV sulla rete (vedi startPlayer).
var AIRPLAY = HLS && !!window.WebKitPlaybackTargetAvailabilityEvent;
// Bottoni del player a destra: come i pulsanti della barra in alto, solo icona che al
// passaggio (o col telecomando) si allarga col nome, e accanto il tasto della tastiera
function pLabel(text, key) {
  return '<span class="plbl">' + text + (key ? '<kbd>' + key + '</kbd>' : '') + '</span>';
}
function skipIcon(kind) { return '<span class="sk">' + PIC[kind] + '<b></b></span>'; }

// I sottotitoli di un titolo: accanto al video o scaricati (list), poi quelli dentro il file (anche a
// immagini, dei Blu-ray). Questi il browser non li vede: li trasforma in testo il PC, la prima volta che
// uno li accende. (esubs: un server di prima, che dice solo quelli gia' pronti)
function allSubs(p, list) { return list.concat(p.esubs_all || p.esubs || []); }
function playInfo(id) { return api('/play/' + id).then(function (p) { p.subs = allSubs(p, p.subs); return p; }); }

async function playRoute(id) {
  var p = cache.pendingPlay && String(cache.pendingPlay.id) === String(id) ? cache.pendingPlay : null;
  cache.pendingPlay = null;
  if (!p) {
    // Pagina ricaricata. Se si guardava insieme si rientra dove sono gli altri, non dal proprio punto
    var again = await Promise.all([api('/play/' + id), party && String(party.item) === String(id) ? partyRoom() : null]);
    p = again[0];
    if (again[1]) p.start = partyAt(again[1]);
  }
  p.subs = allSubs(p, p.subs);
  var pip = !!(document.pictureInPictureEnabled && HTMLVideoElement.prototype.requestPictureInPicture);
  return {
    // Sulla TV i salti si fanno con ← → del telecomando e il volume con i suoi tasti:
    // quei bottoni ('pc') restano solo su PC e telefono. Sul telefono Play e salti
    // stanno al centro, a portata di pollice (.pmid).
    html: '<div class="player" id="player"><video playsinline' + (AIRPLAY ? ' x-webkit-airplay="allow"' : '') + '></video>' +
      '<div class="pspin" aria-hidden="true"></div><div class="note" role="status"></div>' +
      '<div class="skipfx" aria-hidden="true"></div><div class="pflash" aria-hidden="true"></div>' +
      '<div class="top"><button class="pbtn" data-p="exit" data-tip="Indietro (Esc)" aria-label="Indietro">' + IC.back + '</button>' +
        '<div class="ptitle"><b>' + esc(p.title) + '</b>' + '<span>' +
          (p.subtitle ? '<em>' + esc(p.subtitle) + '</em>' : '') +
          // Qualita' che arriva adesso (sempre automatica): risoluzione, HDR, velocita' della linea
          '<i class="pq" title="Qualità automatica: segue la connessione"><i class="pqr">' + esc(p.quality || '') +
          '</i><i class="pqh"></i><i class="pqb"></i></i></span>' + '</div>' +
        '<span class="pends"></span></div>' +
      '<div class="pmid">' +
        '<button class="pbtn" data-p="back">' + skipIcon('rew') + '</button>' +
        '<button class="pbtn main" data-p="toggle" aria-label="Play o pausa">' + IC.pause + '</button>' +
        '<button class="pbtn" data-p="fwd">' + skipIcon('fwd') + '</button></div>' +
      '<button class="pskip" data-p="intro" hidden>Salta intro</button>' +
      // Scheda dei titoli di coda: prossimo episodio, film dopo nella collezione o fine
      '<div class="pcard" hidden><small>' + (p.next ? 'Prossimo episodio' : p.saga ? 'Prossimo film della collezione' : 'Titoli di coda') +
        '</small><b>' + esc(p.next ? p.next_label || '' : p.saga ? p.saga.title || '' : p.title || '') + '</b>' +
        (p.stinger ? '<p>' + stingerText(p.stinger) + '</p>' : '') +
        '<div class="pcard-b"><button class="pcb" data-p="credits">Guarda i titoli di coda</button>' +
        '<button class="pcb go" data-p="cardgo"><i></i><span>' + (p.next ? 'Episodio successivo' : p.saga ? 'Film successivo' : 'Fine') +
        '</span></button></div></div>' +
      '<div class="bottom">' +
        '<div class="pbar"><span class="ptime cur">0:00</span>' +
          '<div class="ptrack"><input class="seek" type="range" min="0" max="' + Math.max(1, Math.floor(p.duration)) + '" step="1" value="0" aria-label="Posizione nel video">' +
            '<div class="rail"><i class="buf"></i><i class="fill"></i></div><i class="knob"></i><span class="ptip"><img alt="" hidden><span></span></span></div>' +
          '<button class="ptime end" data-p="remain" title="Durata o tempo che manca"></button></div>' +
        '<div class="ctl">' +
          '<button class="pbtn main" data-p="toggle" data-tip="Play / Pausa (Spazio)" aria-label="Play o pausa">' + IC.pause + '</button>' +
          '<button class="pbtn pc" data-p="back">' + skipIcon('rew') + '</button>' +
          '<button class="pbtn pc" data-p="fwd">' + skipIcon('fwd') + '</button>' +
          '<div class="pvol pc"><button class="pbtn" data-p="mute" data-tip="Audio sì / no (M)" aria-label="Audio sì o no">' + IC.vol + '</button>' +
            '<input class="vol" type="range" min="0" max="100" step="5" value="100" aria-label="Volume"></div>' +
          '<span class="prate" hidden></span>' +
          '<span class="phint">← → salta · ↓ comandi</span><span class="grow"></span>' +
          '<span class="pgrp">' +
          (p.next ? '<button class="pbtn wide" data-p="next" aria-label="Episodio successivo">' + IC.next + '<span>Successivo</span><kbd>N</kbd></button>' : '') +
          (p.subs.length || p.subs_online ? '<button class="pbtn lb" data-p="subs" aria-label="Sottotitoli">' + PIC.subs + pLabel('Sottotitoli', 'S') + '</button>' : '') +
          '<button class="pbtn lb" data-p="menu" aria-label="Opzioni">' + PIC.opts + pLabel('Opzioni', 'O') + '</button>' +
          (canCast() ? '<button class="pbtn lb" data-p="cast" aria-label="Trasmetti su una TV">' + IC.cast + pLabel('Trasmetti', '') + '</button>' : '') +
          (AIRPLAY ? '<button class="pbtn lb" data-p="airplay" aria-label="Guarda su Apple TV" hidden>' + PIC.airplay + pLabel('Apple TV', '') + '</button>' : '') +
          (pip ? '<button class="pbtn lb pc" data-p="pip" aria-label="Finestra sopra le altre">' + PIC.pip + pLabel('Finestra', '') + '</button>' : '') +
          '<button class="pbtn lb pc" data-p="fs" aria-label="Schermo intero">' + PIC.fsOn + pLabel('Schermo intero', 'F') + '</button>' +
        '</span></div></div></div>',
    mount: function () { startPlayer(p); }
  };
}

function canDecode(v, codec, bits, k4) {
  // Browser delle Samsung fino al 2022: dice di saper leggere l'H.265 ma con il video copiato
  // restava per sempre su «Conversione in corso» (Dr House, H.265 10 bit): il PC lo converte
  if (TIZEN_VER > 0 && TIZEN_VER < 7) return false;
  // Safari (iPhone, iPad, Mac): il video copiato a pezzi su un Mac parte, su un iPad vero mai (29/12/2026, non si sa perche')
  if (HLS && codec === 'hevc') return false;
  var type = codec === 'hevc' ? (bits === 10 ? 'hvc1.2.4.L153.B0' : 'hvc1.1.6.L123.B0')
    : codec === 'h264' && k4 && bits === 8 ? 'avc1.640033' : '';      // H.264 4K: non tutti i dispositivi ci arrivano
  if (!type) return false;
  type = 'video/mp4; codecs="' + type + '"';
  try {
    if (window.MediaSource && MediaSource.isTypeSupported && !MediaSource.isTypeSupported(type)) return false;
    return v.canPlayType(type) === 'probably';
  } catch (e) { return false; }
}
// Convertendo, il PC puo' lasciare il video com'e' e cambiare solo contenitore e audio (vcopy: vedi canDecode)
function copyOk(p, vcopy) { return vcopy || p.vcodec === 'h264' && p.bits === 8 && p.quality !== '4K'; }
// Online l'originale, se questo dispositivo ne sa leggere il video: il file com'e', o con il
// video copiato dal PC in un contenitore che il browser legge (quasi nessun lavoro, e parte prima). A chi la
// conversione la legge a pezzi (HLS) no: la qualita' automatica li' parte sempre, la copia non si sa...
function origOk(p, vcopy) { return !!p.orig_ok && p.kbps > 0 && (!!p.browser_direct || !HLS && copyOk(p, vcopy)); }
// ...e se la linea (Mbit/s) lo regge
function origFits(p, bw) { return bw * 1000 >= p.kbps * 1.5 + 2000; }
