/* Daily movie clues. The server holds the answer; this page only shows what
   the player has unlocked and keeps their streak in this browser. */
(() => {
  'use strict';
  const $root = document.getElementById('daily');
  const $toast = document.getElementById('toast');

  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } },
  };
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pad = (n) => String(n).padStart(2, '0');
  const localDate = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

  let toastTimer;
  function toast(msg, err = false) {
    $toast.textContent = msg;
    $toast.className = 'toast' + (err ? ' err' : '');
    $toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { $toast.hidden = true; }, err ? 4200 : 2400);
  }

  const S = { date: localDate(), view: null, busy: false, sug: { items: [], active: -1, seq: 0, timer: 0 }, reported: false };
  const tokenKey = () => `daily-token-${S.date}`;

  async function api(path, opts) {
    try {
      const res = await fetch(path, opts);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Something went wrong.');
      return data;
    } catch (e) {
      toast(e.message || 'Could not reach the server.', true);
      return null;
    }
  }

  async function load() {
    const t = store.get(tokenKey(), '');
    const v = await api(`/api/daily?date=${S.date}&t=${encodeURIComponent(t)}`);
    if (!v) { $root.innerHTML = '<div class="panel"><p>Could not load today\'s puzzle. Try again in a moment.</p></div>'; return; }
    setView(v);
  }

  function setView(v) {
    const before = S.view && S.view.status;
    S.view = v;
    store.set(tokenKey(), v.token);
    if (v.status !== 'playing' && before === 'playing') recordResult(v);
    if (v.status !== 'playing' && !before) recordResult(v); // came back to a finished day
    render();
  }

  // ---- stats ----------------------------------------------------------------
  function recordResult(v) {
    const st = store.get('daily-stats', { played: 0, won: 0, streak: 0, best: 0, dist: [0, 0, 0, 0, 0, 0], last: null, lastWon: null });
    if (st.last === v.date) return;
    const yesterday = localDate(new Date(new Date(v.date + 'T12:00:00').getTime() - 864e5));
    st.played += 1;
    if (v.status === 'won') {
      st.won += 1;
      st.dist[v.guesses.length - 1] += 1;
      st.streak = st.lastWon === yesterday ? st.streak + 1 : 1;
      st.best = Math.max(st.best, st.streak);
      st.lastWon = v.date;
    } else {
      st.streak = 0;
    }
    st.last = v.date;
    store.set('daily-stats', st);
  }

  // ---- render ---------------------------------------------------------------
  function feedbackHtml(g) {
    if (g.skip) return '';
    if (g.correct) return '<span class="fb ok">Correct</span>';
    if (g.year == null) return '';
    const arrow = g.yearHint === 'same' ? '<span class="fb ok">Same year</span>' : `<span class="fb">${g.yearHint === 'later' ? 'Later than' : 'Earlier than'} ${g.year}</span>`;
    return [
      arrow,
      g.genres.length ? `<span class="fb ok">${esc(g.genres.join(', '))}</span>` : '<span class="fb x">No genre match</span>',
      g.director ? '<span class="fb ok">Same director</span>' : '',
      g.cast.length ? `<span class="fb ok">Stars ${esc(g.cast.join(', '))}</span>` : '',
      g.country ? '<span class="fb ok">Same country</span>' : '',
    ].join('');
  }

  function shareText(v) {
    const marks = v.guesses.map((g) => (g.correct ? '🟩' : g.skip ? '⬛' : '🟥'));
    while (marks.length < v.maxGuesses) marks.push('⬜');
    const score = v.status === 'won' ? `${v.guesses.length}/${v.maxGuesses}` : `X/${v.maxGuesses}`;
    return `Minute Mark Daily #${v.number} ${score}\n🎬 ${marks.join('')}\n${location.origin}/daily`;
  }

  function statsHtml() {
    const st = store.get('daily-stats', null);
    if (!st || !st.played) return '';
    const max = Math.max(1, ...st.dist);
    return `<div class="panel stack">
      <p class="eyebrow">Your stats</p>
      <div class="stats">
        <div><b class="mono">${st.played}</b><span>Played</span></div>
        <div><b class="mono">${Math.round((st.won / st.played) * 100)}%</b><span>Won</span></div>
        <div><b class="mono">${st.streak}</b><span>Streak</span></div>
        <div><b class="mono">${st.best}</b><span>Best</span></div>
      </div>
      <div class="dist">${st.dist.map((n, i) => `<div class="dist-row"><span class="mono">${i + 1}</span><span class="dist-bar" style="width:${Math.max(8, (n / max) * 100)}%">${n}</span></div>`).join('')}</div>
    </div>`;
  }

  function untilTomorrow() {
    const now = new Date();
    const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    const s = Math.max(0, Math.floor((next - now) / 1000));
    return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
  }

  function render() {
    const v = S.view;
    const done = v.status !== 'playing';
    const clueRows = Array.from({ length: v.maxGuesses }, (_, i) => {
      const c = v.clues[i];
      return c
        ? `<li class="clue on"><span class="clue-n mono">${i + 1}</span><div><span class="eyebrow">${esc(c.label)}</span><p>${esc(c.text)}</p></div></li>`
        : `<li class="clue"><span class="clue-n mono">${i + 1}</span><div><span class="eyebrow">Locked</span><p class="muted">Unlocks after ${i === v.clues.length ? 'your next miss' : 'more misses'}</p></div></li>`;
    }).join('');
    const guessRows = v.guesses.map((g, i) => `<li class="guess-row${g.correct ? ' ok' : ''}">
        <span class="mono muted">${i + 1}</span>
        <div><b>${g.skip ? 'Skipped' : esc(g.title)}</b><div class="fbs">${feedbackHtml(g)}</div></div>
      </li>`).join('');
    $root.innerHTML = `
      <section class="daily-wrap stack">
        <div class="roundline"><div><p class="eyebrow">Daily #${v.number} · ${esc(v.date)}</p><h1 class="daily-title">Name the movie</h1></div>
          <span class="muted">${done ? '' : `Guess ${v.guesses.length + 1} of ${v.maxGuesses}`}</span></div>
        <ol class="clues">${clueRows}</ol>
        ${done ? resultHtml(v) : `
        <form class="panel stack" id="guessForm" autocomplete="off">
          <label class="field" for="guessInput">Your guess</label>
          <div class="combo">
            <input class="input" id="guessInput" maxlength="120" placeholder="Start typing a movie title" autofocus
              role="combobox" aria-autocomplete="list" aria-controls="suggestList" aria-expanded="false">
            <ul class="suggest" id="suggestList" role="listbox" hidden></ul>
          </div>
          <div class="row">
            <button class="btn btn-primary btn-big" type="submit" ${S.busy ? 'disabled' : ''}>Guess</button>
            <button class="btn btn-ghost" type="button" data-act="skip" ${S.busy ? 'disabled' : ''}>Skip to next clue</button>
          </div>
        </form>`}
        ${guessRows ? `<div class="stack" style="gap:8px"><p class="eyebrow">Your guesses</p><ol class="guesses">${guessRows}</ol></div>` : ''}
        ${done ? statsHtml() : ''}
        <p class="muted credit">Clue facts from <a href="https://www.wikidata.org/">Wikidata</a>, checked against Wikipedia.</p>
      </section>`;
    if (!done) document.getElementById('guessInput')?.focus();
  }

  function resultHtml(v) {
    const a = v.answer;
    return `<div class="panel stack">
      <div class="verdict ${v.status === 'won' ? 'ok' : 'x'}">${v.status === 'won' ? `Got it in ${v.guesses.length}` : 'Out of guesses'}</div>
      <p class="lede">The movie was <b>${esc(a.title)}</b> (${a.year}). <a href="${esc(a.wikipedia)}" target="_blank" rel="noopener">Read about it</a></p>
      <div class="row">
        <button class="btn btn-primary" data-act="share">Share result</button>
        <span class="muted">Next movie in <b class="mono" id="countdown">${untilTomorrow()}</b></span>
      </div>
      ${S.reported ? '<p class="muted">Thanks, we\'ll check it.</p>' : `<details class="report"><summary>Spot a wrong clue?</summary>
        <div class="stack" style="gap:8px;margin-top:8px">
          <input class="input" id="reportNote" maxlength="300" placeholder="What looks wrong?">
          <button class="btn btn-sm" data-act="report" style="justify-self:start">Send report</button>
        </div></details>`}
    </div>`;
  }

  // ---- actions --------------------------------------------------------------
  async function guess(text) {
    if (S.busy) return;
    S.busy = true; hideSuggest();
    const v = await api('/api/daily/guess', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ date: S.date, token: S.view.token, guess: text }) });
    S.busy = false;
    if (v) {
      const last = v.guesses[v.guesses.length - 1];
      if (v.status === 'playing' && last && !last.skip) toast(`Not ${last.title}. New clue unlocked.`, true);
      setView(v);
    } else render();
  }

  $root.addEventListener('submit', (e) => {
    e.preventDefault();
    const input = document.getElementById('guessInput');
    const text = input.value.trim();
    if (!text) return toast('Type a movie title.', true);
    guess(text);
  });

  $root.addEventListener('click', async (e) => {
    const el = e.target.closest('[data-act]');
    if (!el) return;
    const act = el.dataset.act;
    if (act === 'skip') guess('(skip)');
    if (act === 'share') {
      const text = shareText(S.view);
      try {
        if (navigator.share && matchMedia('(pointer: coarse)').matches) await navigator.share({ text });
        else { await navigator.clipboard.writeText(text); toast('Result copied. Paste it anywhere.'); }
      } catch { /* cancelled */ }
    }
    if (act === 'report') {
      const note = document.getElementById('reportNote').value.trim();
      if (!note) return toast('Say what looks wrong.', true);
      const r = await api('/api/daily/report', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ date: S.date, token: S.view.token, note }) });
      if (r) { S.reported = true; render(); }
    }
  });

  // ---- title dropdown ---------------------------------------------------------
  const sug = S.sug;
  function hideSuggest() {
    sug.items = []; sug.active = -1; sug.seq++;
    clearTimeout(sug.timer);
    const ul = document.getElementById('suggestList');
    if (ul) { ul.hidden = true; ul.innerHTML = ''; }
  }
  function drawSuggest() {
    const ul = document.getElementById('suggestList');
    const input = document.getElementById('guessInput');
    if (!ul || !input) return;
    if (!sug.items.length) { ul.hidden = true; input.setAttribute('aria-expanded', 'false'); return; }
    ul.innerHTML = sug.items.map((m, i) => `<li role="option" id="sug${i}" data-sug="${i}" aria-selected="${i === sug.active}" class="${i === sug.active ? 'on' : ''}"><span>${esc(m.title)}</span><span class="sug-year">${m.year}</span></li>`).join('');
    ul.hidden = false;
    input.setAttribute('aria-expanded', 'true');
  }
  function choose(i) {
    const m = sug.items[i];
    const input = document.getElementById('guessInput');
    if (!m || !input) return;
    input.value = m.title;
    hideSuggest();
    input.focus();
  }
  $root.addEventListener('input', (e) => {
    if (e.target.id !== 'guessInput') return;
    const q = e.target.value.trim();
    clearTimeout(sug.timer);
    if (q.length < 2) return hideSuggest();
    const seq = ++sug.seq;
    sug.timer = setTimeout(async () => {
      const r = await api(`/api/daily/titles?q=${encodeURIComponent(q)}`);
      if (seq !== sug.seq || !r) return;
      sug.items = r.results; sug.active = -1;
      drawSuggest();
    }, 150);
  });
  $root.addEventListener('keydown', (e) => {
    if (e.target.id !== 'guessInput' || !sug.items.length) return;
    const n = sug.items.length;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      sug.active = e.key === 'ArrowDown' ? (sug.active + 1) % n : (sug.active <= 0 ? n - 1 : sug.active - 1);
      drawSuggest();
    } else if (e.key === 'Enter' && sug.active >= 0) { e.preventDefault(); choose(sug.active); }
    else if (e.key === 'Escape') hideSuggest();
  });
  $root.addEventListener('pointerdown', (e) => {
    const li = e.target.closest('[data-sug]');
    if (li) { e.preventDefault(); choose(Number(li.dataset.sug)); }
    else if (!e.target.closest('.combo')) hideSuggest();
  });

  setInterval(() => {
    const c = document.getElementById('countdown');
    if (c) c.textContent = untilTomorrow();
    // A new day while the page is open: load the new puzzle.
    if (localDate() !== S.date) { S.date = localDate(); S.view = null; S.reported = false; load(); }
  }, 1000);

  load();
})();
