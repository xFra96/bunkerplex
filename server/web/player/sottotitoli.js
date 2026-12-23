  // ---- I sottotitoli: del file, scaricati, da cercare su Internet

  // Sottotitoli dentro il file (anche quelli a immagini dei Blu-ray), letti come testo dal PC:
  // il browser non li vede nel file, e con la conversione non viaggiano col video
  function newSubs(list) {
    return (list || []).filter(function (x) { return !p.subs.some(function (y) { return y.url === x.url; }); });
  }
  function noteSub() {
    var s = st.sub >= 0 ? p.subs[st.sub] : null;
    rememberLang(p.group, 'sub', s && s.lang && !s.forced
      ? { lang: s.lang, forced: false, online: !!s.online, label: s.label, name: s.label.split(' · ')[0] } : null);
  }

  // Con lo stesso punto chiesto per il video: da dove riparte davvero lo sa il server
  function subUrl(s) {
    return s.url + (st.transcoding ? '?offset=' + (st.offset + st.late).toFixed(1) + (st.vcopy ? '&vcopy=1' : '') +
      (st.height ? '&height=' + st.height : '') : '');
  }

  function showSubs() {
    if (v.isAvplay) {          // lettore della TV: i sottotitoli li disegna avVideo
      v.subs(p.subs[st.sub] ? subUrl(p.subs[st.sub]) : '', { cache: 'no-store' });
      for (var j = 0; j < v.textTracks.length; j++) v.textTracks[j].mode = 'disabled';
    } else
    for (var i = 0; i < v.textTracks.length; i++) v.textTracks[i].mode = i === st.sub ? 'showing' : 'disabled';
    if (subsBtn) subsBtn.classList.toggle('on', st.sub >= 0);
  }

  function tracks() {
    Array.prototype.slice.call(v.querySelectorAll('track')).forEach(function (t) { v.removeChild(t); });
    (st.blobs || []).forEach(function (u) { URL.revokeObjectURL(u); });
    st.blobs = [];
    p.subs.forEach(function (s, i) {
      var t = document.createElement('track');
      t.kind = 'subtitles'; t.label = s.label; if (s.lang) t.srclang = s.lang;
      var src = subUrl(s);
      if (i === st.sub) t.default = true;
      v.appendChild(t);
      // App web: il server sta su un altro indirizzo e il browser rifiuta i sottotitoli
      // di un altro sito («Unsafe attempt to load URL»). Si scaricano a parte e il
      // <track> li legge da una copia locale (blob:), che e' dello stesso sito.
      if (CENTRAL && /^https?:/.test(src) && src.indexOf(location.origin + '/') !== 0) {
        var load = st.loadId;
        fetch(src, { cache: 'no-store' }).then(function (r) {
          if (!r.ok) throw new Error(r.status);
          return r.blob();
        }).then(function (b) {
          if (player !== st || load !== st.loadId || !t.parentNode) return;
          var u = URL.createObjectURL(new Blob([b], { type: 'text/vtt' }));
          st.blobs.push(u);
          t.src = u;
          showSubs();
        }).catch(function () {});
      } else {
        t.src = src;
      }
    });
    setTimeout(showSubs, 0);
  }

  // Sottotitoli da internet: lingua → elenco di OpenSubtitles → si scarica e si accende
  var ONLINE_LANGS = [['it', 'Italiano'], ['en', 'English'], ['es', 'Español'], ['fr', 'Français'], ['de', 'Deutsch']];
  function findSubs() {
    choose('Cerca sottotitoli in…', ONLINE_LANGS.map(function (l) { return { value: l[0], label: l[1] }; }),
      prefs.oslang || 'it', function (lang) {
        prefs.oslang = lang;
        savePlayerPrefs(prefs);
        toast('Cerco i sottotitoli…');
        api('/subs-online/' + p.id + '?langs=' + lang).then(function (r) {
          if (player !== st) return;
          if (!r.ok) { toast(r.error); return; }
          var had = (r.downloaded || []).indexOf(lang) >= 0;
          if (!r.results.length && !had) { toast('Nessun sottotitolo trovato in questa lingua'); return; }
          // La prima volta li sceglie BunkerPlex: il migliore che combacia con l'audio
          if (!had) { getSubs({ auto: true, lang: lang }); return; }
          var cur = -1;
          var rows = r.results.map(function (s, i) {
            if (s.current) cur = i;
            var notes = [s.current ? '● in uso adesso' : '',
              (s.source || '') + (s.downloads_known === false ? '' : ' · ' + (s.downloads || 0).toLocaleString('it-IT') + ' download'),
              s.match ? '✓ fatti per questo file' : '', s.hi ? 'per non udenti' : '',
              s.forced ? 'forzati: solo cartelli e parti in altre lingue' : '', s.pack ? 'dal pacchetto della stagione' : '',
              s.machine ? 'tradotti in automatico' : ''];
            // I nomi dei file hanno punti al posto degli spazi: con gli spazi si leggono e vanno a capo
            var name = (s.release || s.language).replace(/[._]/g, function (m, at, str) {
              return m === '.' && /\d/.test(str.charAt(at - 1)) && /\d/.test(str.charAt(at + 1)) &&
                !/[0-9a-z]/i.test(str.charAt(at + 2)) ? '.' : ' ';   // 5.1 e 7.1 restano, 2026.1080p no
            }).replace(/\s+/g, ' ').trim();
            return { value: i, label: name, count: esc(notes.filter(Boolean).join(' · ')), stack: true };
          });
          // In cima: da quali siti arrivano e quanti se ne possono ancora scaricare oggi
          var head = (r.sources || []).map(function (x) {
            return x.name + ': ' + (!x.ok ? x.error.replace(x.name + ': ', '') : x.count + ' trovati' +
              (typeof x.remaining === 'number' ? ', ancora ' + x.remaining + ' oggi' + (x.src === 'subdl' ? ' per tutti' : '') : ''));
          }).join(' · ');
          rows.unshift({ value: -2, label: 'Il migliore, scelto in automatico', count: 'prova i più adatti e tiene il primo che combacia con l\'audio', stack: true });
          if (head) rows.unshift({ value: -3, label: 'Fonti', count: esc(head), stack: true, info: true });
          // Quelli scaricati sono sbagliati: si possono anche togliere del tutto
          if (had) rows.push({ value: -1, label: 'Togli quelli scaricati da internet', stack: true });
          choose(had ? 'Cambia i sottotitoli' : 'Scegli i sottotitoli', rows, cur >= 0 ? cur : null, function (i) {
            if (i === -3) return;
            if (i === -2) getSubs({ auto: true, lang: lang });
            else if (i === -1) dropSubs(lang); else if (i !== cur) getSubs(r.results[i]);
          });
        }, function (e) { toast(e.message); });
      });
  }

  function getSubs(s) {
    toast(s.auto ? 'Cerco il sottotitolo migliore e lo confronto con l\'audio…' : 'Scarico i sottotitoli…');
    post('/subs-online/' + p.id, s.auto ? { auto: true, lang: s.lang } :
      { file_id: s.file_id, lang: s.lang, release: s.release || '' }).then(function (r) {
      if (player !== st) return;
      if (!r.ok) { toast(r.error); return; }
      p.subs = r.subs;
      st.sub = r.index;
      noteSub();
      if (!subsBtn) {   // prima non c'erano sottotitoli: compare il bottone
        root.querySelector('.ctl [data-p=menu]').insertAdjacentHTML('beforebegin', SUBS_BTN);
        subsBtn = root.querySelector('.ctl [data-p=subs]');
      }
      tracks();
      toast((s.auto ? 'Messo il migliore (per cambiarlo: Sottotitoli → Cambia o cerca altri). ' : '') +
        'Sottotitoli: ' + p.subs[st.sub].label +
        (typeof r.remaining === 'number' ? ' · da ' + (r.source || 'internet') + ' se ne possono scaricare ancora ' + r.remaining + ' oggi' : ''));
    }, function (e) { toast(e.message); });
  }

  function dropSubs(lang) {
    post('/subs-online/' + p.id, { remove: true, lang: lang }).then(function (r) {
      if (player !== st) return;
      if (!r.ok) { toast(r.error); return; }
      var was = st.sub >= 0 ? p.subs[st.sub] : null;
      p.subs = r.subs;
      st.sub = was ? p.subs.map(function (x) { return x.url + x.label; }).indexOf(was.url + was.label) : -1;
      if (was && was.online) st.sub = -1;
      tracks();
      toast('Sottotitoli da internet tolti');
    }, function (e) { toast(e.message); });
  }

  // Sottotitoli: quali (o nessuno), cercarne su internet e come si vedono.
  // Dal bottone «Sottotitoli» (tasto S) e dalle Opzioni.
  function subsMenu() {
    var list = [{ value: -1, label: 'Nessuno' }].concat(p.subs.map(function (s, i) {
      return { value: i, label: s.label };
    }));
    // Quelli da internet sono sbagliati, o ne servono altri: si cercano da qui
    if (p.subs_online) list.push({ value: -2, label: p.subs.some(function (s) { return s.online; }) ? 'Cambia o cerca altri su internet…' : 'Cerca su internet…' });
    if (p.subs.length) list.push({ value: -3, label: 'Stile dei sottotitoli…' });
    choose('Sottotitoli', list, st.sub, function (i) {
      if (i === -2) { findSubs(); return; }
      if (i === -3) { subStyle(); return; }
      st.sub = i; showSubs(); noteSub();
    });
  }

  // Dimensione, colore, sfondo e carattere: si vede subito e il menu resta aperto
  function subStyle() {
    var rows = Object.keys(SUB_STYLE).map(function (k) {
      return { value: k, label: SUB_STYLE[k].name, count: labelOf(SUB_STYLE[k].list, prefs[k] || '') };
    });
    var changed = Object.keys(SUB_STYLE).some(function (k) { return prefs[k]; });
    if (changed) rows.push({ value: 'reset', label: 'Come all\'inizio' });
    if (st.sub < 0) toast('Accendi dei sottotitoli per vedere come cambiano');
    choose('Stile dei sottotitoli', rows, null, function (k) {
      if (k === 'reset') {
        Object.keys(SUB_STYLE).forEach(function (x) { delete prefs[x]; });
        savePlayerPrefs(prefs); applyLook(); subStyle();
        return;
      }
      var o = SUB_STYLE[k];
      choose(o.name + ' dei sottotitoli', o.list.map(function (x) { return { value: x[0], label: x[1] }; }), prefs[k] || '', function (val) {
        if (val) prefs[k] = val; else delete prefs[k];
        savePlayerPrefs(prefs); applyLook(); subStyle();
      });
    });
  }
