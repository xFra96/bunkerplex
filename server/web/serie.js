// ---------------------------------------------------------------- Scheda serie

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

// Un altro episodio, dalla stagione di quello che si guarda: nel player e nel telecomando
function pickEpisode(s, id, fn) {
  (function list(x) {
    var rows = x.episodes.map(function (e) {
      return { value: e.id, label: e.episode + '. ' + e.title, count: e.offline ? esc(offWhy(e)) :
        halfway(e) ? 'mancano ' + fmtDur(e.duration - e.position) : e.watched ? 'visto' : fmtDur(e.duration) };
    });
    if (s.seasons.length > 1) rows.push({ value: 0, label: 'Altre stagioni…' });
    openPicker(s.title + ' · ' + seasonName(x.season), rows, id, function (v) {
      if (v) { fn(v); return; }
      pickSeason(s, x.season, function (n) { list(s.seasons.filter(function (y) { return y.season === n; })[0]); });
    });
  })(s.seasons.filter(function (x) { return x.episodes.some(function (e) { return e.id === id; }); })[0] || s.seasons[0]);
}

async function show(id) {
  var s = await cached('/shows/' + id);
  cache.navLib = s.library_id;
  cache.show = s;   // per il menu delle stagioni
  var q = parseQuery(location.hash);
  var up = s.up_next;
  if (up && !up.offline) readyPage(up.id);
  var base = '#/lib/' + s.library_id;
  var current = parseInt(q.season, 10);
  if (isNaN(current)) current = up ? up.season : (s.seasons[0] ? s.seasons[0].season : 1);
  var season = s.seasons.filter(function (x) { return x.season === current; })[0] || s.seasons[0];

  var faces = castRow(s, base);
  var many = s.seasons.length > 1;

  // Episodi come su Netflix: numero grande, miniatura con ▶, titolo e durata, trama sotto.
  // L'episodio da vedere adesso ha il fondo piu' chiaro.
  var eps = season ? season.episodes.map(function (e) {
    var started = halfway(e);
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
      // Iniziato per sbaglio: torna com'era e sparisce da «Continua a guardare»
      (started ? '<button class="seenbtn reset f" data-act="unseen" data-arg="' + e.id + ':' + +e.watched + '" data-key="unseen-' + e.id +
        '" title="' + (e.watched ? 'Togli da «Continua a guardare»' : 'Segna come non visto') +
        '" aria-label="' + (e.watched ? 'Togli da «Continua a guardare»' : 'Segna come non visto') + '">' + IC.undo + '</button>' : '') +
      '<button class="seenbtn f' + (e.watched ? ' on' : '') + '" data-act="watched" data-arg="' + e.id + ':' + (e.watched ? 0 : 1) +
        '" data-key="seen-' + e.id + '" title="' + (e.watched ? 'Visto: segna come non visto' : 'Segna come visto') +
        '" aria-label="' + (e.watched ? 'Segna come non visto' : 'Segna come visto') + '">' + IC.check + '</button>' +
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
          (halfway(up) ? 'Riprendi' : 'Riproduci') + ' S' + up.season + ' · E' + up.episode + '</button>' : '') +
        trailerBtn(s, s.unwatched < s.episodes || (up && halfway(up))) +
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

Object.assign(actions, {
  season: function (arg) {
    var parts = arg.split(':'), target = '#/show/' + parts[0] + '?season=' + parts[1];
    focusMemory[target] = 'seasonpick';
    if (target !== location.hash) location.replace(target);
  },
  seasons: function (arg) {
    var parts = arg.split(':'), id = parts[0], s = cache.show;
    if (s && String(s.id) === id) pickSeason(s, +parts[1], function (n) { actions.season(id + ':' + n); });
  },
  seasonwatched: function (arg) {
    var parts = arg.split(':');
    return post('/shows/' + parts[0] + '/watched', { season: +parts[1], watched: parts[2] === '1' }).then(render);
  },
  // Episodio a caso, dall'inizio; se possibile diverso da quello da vedere adesso
  randomep: function (id) {
    var s = cache.show;
    if (!s || String(s.id) !== String(id)) return;
    var pool = shuffleEps(s), up = s.up_next;
    var others = pool.filter(function (e) { return !up || e.id !== up.id; });
    if (others.length) pool = others;
    if (!pool.length) return;
    return play(pool[Math.floor(Math.random() * pool.length)].id, true);
  }
});
