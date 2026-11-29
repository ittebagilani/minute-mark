// The daily clue game. Everyone gets the same movie on the same date.
//
// Security model: the browser never receives the answer, a movie id, or any
// clue it has not unlocked. A player's progress travels in a token the server
// signs (HMAC), so it can't be edited to unlock clues; every guess is checked
// here. Dates more than a day away from the server's UTC date are refused, so
// tomorrow's movie can't be fetched early.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { normalizeTitle, isCorrectGuess } = require('./match');

const MAX_GUESSES = 6;
const SKIP = '(skip)';
const EPOCH = Date.UTC(2026, 10, 29); // puzzle #1 = 2026-11-29

function loadJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

class Daily {
  constructor({ dir = path.join(__dirname, '..', 'data'), secret } = {}) {
    const cat = loadJson(path.join(dir, 'catalog.json'), { movies: [] });
    this.movies = cat.movies;
    this.byId = new Map(this.movies.map((m) => [m.id, m]));
    this.byTitle = new Map();
    for (const m of this.movies) {
      for (const t of [m.title, ...(m.altTitles || [])]) {
        const k = normalizeTitle(t);
        if (!this.byTitle.has(k)) this.byTitle.set(k, m);
      }
    }
    const sched = loadJson(path.join(dir, 'schedule.json'), { ids: [] });
    this.schedule = sched.ids.filter((id) => this.byId.has(id));
    this.pulled = new Set(loadJson(path.join(dir, 'pulled.json'), { ids: [] }).ids);
    this.secret = secret || process.env.DAILY_SECRET || crypto.randomBytes(32).toString('hex');
    this.titles = this.movies.map((m) => ({ title: m.title, year: m.year, n: normalizeTitle(m.title) }))
      .sort((a, b) => a.title.localeCompare(b.title));
  }

  get ready() { return this.schedule.length > 0; }

  // ---- dates ----------------------------------------------------------------
  static parseDate(s) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
    if (!m) return null;
    const t = Date.UTC(+m[1], +m[2] - 1, +m[3]);
    return Number.isFinite(t) ? t : null;
  }

  // Players use their own local date; anything beyond the time zones on
  // Earth (UTC-12 to UTC+14) from the server's clock is refused.
  checkDate(s, now = Date.now()) {
    const t = Daily.parseDate(s);
    if (t == null) throw new Error('Bad date.');
    if (t < EPOCH) throw new Error('There was no puzzle that day.');
    if (t - 14 * 3600e3 > now) throw new Error('That puzzle is not out yet.');
    return t;
  }

  number(t) { return Math.floor((t - EPOCH) / 864e5) + 1; }

  movieFor(t) {
    if (!this.ready) throw new Error('The daily puzzle is not set up yet.');
    // Skip movies pulled after a report; the slot falls to the next in line.
    let i = (this.number(t) - 1) % this.schedule.length;
    for (let k = 0; k < this.schedule.length; k++, i = (i + 1) % this.schedule.length) {
      if (!this.pulled.has(this.schedule[i])) return this.byId.get(this.schedule[i]);
    }
    throw new Error('No puzzles left.');
  }

  // ---- tokens -----------------------------------------------------------------
  sign(state) {
    const body = Buffer.from(JSON.stringify(state)).toString('base64url');
    const mac = crypto.createHmac('sha256', this.secret).update(body).digest('base64url');
    return `${body}.${mac}`;
  }

  read(token, date) {
    if (!token) return { d: date, g: [] };
    const [body, mac] = String(token).split('.');
    const want = crypto.createHmac('sha256', this.secret).update(body || '').digest('base64url');
    if (!mac || mac.length !== want.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(want))) return { d: date, g: [] };
    try {
      const s = JSON.parse(Buffer.from(body, 'base64url').toString());
      if (s.d !== date || !Array.isArray(s.g)) return { d: date, g: [] };
      return { d: s.d, g: s.g.slice(0, MAX_GUESSES).map(String) };
    } catch { return { d: date, g: [] }; }
  }

  // ---- clues ------------------------------------------------------------------
  static clues(m) {
    const list = (a) => a.join(', ');
    const place = m.setIn.length ? `Set in ${list(m.setIn)}` : `Filmed in ${list(m.filmedIn)}`;
    return [
      { label: 'Released', text: `${m.year} · ${list(m.countries)}` },
      { label: 'Genre and length', text: `${list(m.genres.map((g) => g[0].toUpperCase() + g.slice(1)))} · about ${m.runtime} min` },
      { label: 'Where', text: place },
      { label: 'Music and camera', text: m.cinematographers.length ? `Music by ${list(m.composers)} · Shot by ${list(m.cinematographers)}` : `Music by ${list(m.composers)}` },
      { label: 'Directed by', text: list(m.directors) },
      { label: 'Starring', text: list(m.leads) },
    ];
  }

  // How a wrong guess compares to the answer.
  static compare(g, a) {
    const shared = (x, y) => x.filter((v) => y.includes(v));
    return {
      title: g.title,
      year: g.year,
      yearHint: g.year === a.year ? 'same' : g.year < a.year ? 'later' : 'earlier',
      genres: shared(g.genres, a.genres),
      director: shared(g.directors, a.directors).length > 0,
      cast: shared(g.leads, a.leads),
      country: shared(g.countries, a.countries).length > 0,
    };
  }

  // ---- the view a player gets ---------------------------------------------------
  view(date, token) {
    const t = this.checkDate(date);
    const m = this.movieFor(t);
    const s = this.read(token, date);
    const solved = s.g.some((g) => g !== SKIP && this.isAnswer(g, m));
    const done = solved || s.g.length >= MAX_GUESSES;
    const shown = done ? MAX_GUESSES : Math.min(MAX_GUESSES, s.g.length + 1);
    const clues = Daily.clues(m).slice(0, shown);
    const guesses = s.g.map((g) => {
      if (g === SKIP) return { skip: true };
      if (this.isAnswer(g, m)) return { title: m.title, correct: true };
      const gm = this.byTitle.get(normalizeTitle(g));
      return gm ? Daily.compare(gm, m) : { title: g };
    });
    return {
      number: this.number(t),
      date,
      maxGuesses: MAX_GUESSES,
      clues,
      guesses,
      status: solved ? 'won' : done ? 'lost' : 'playing',
      // The answer only once the player is done.
      answer: done ? { title: m.title, year: m.year, wikipedia: m.wikipedia } : null,
      token: this.sign(s),
    };
  }

  isAnswer(g, m) { return isCorrectGuess(g, [m.title, ...(m.altTitles || [])]); }

  guess(date, token, text) {
    const t = this.checkDate(date);
    const m = this.movieFor(t);
    const s = this.read(token, date);
    if (s.g.length >= MAX_GUESSES || s.g.some((g) => g !== SKIP && this.isAnswer(g, m))) throw new Error('You already finished today\'s puzzle.');
    const raw = String(text || '').trim().slice(0, 120);
    if (!raw) throw new Error('Type a movie title.');
    if (raw !== SKIP) {
      const gm = this.byTitle.get(normalizeTitle(raw));
      if (!gm) throw new Error('Pick a movie from the list.');
      if (s.g.some((g) => g !== SKIP && normalizeTitle(g) === normalizeTitle(gm.title))) throw new Error('You already guessed that one.');
      s.g.push(gm.title);
    } else {
      s.g.push(SKIP);
    }
    return this.view(date, this.sign(s));
  }

  suggest(q) {
    const n = normalizeTitle(q);
    if (n.length < 2) return [];
    const starts = [], has = [];
    for (const m of this.titles) {
      if (m.n.startsWith(n)) starts.push(m); else if (m.n.includes(n)) has.push(m);
      if (starts.length >= 8) break;
    }
    return [...starts, ...has].slice(0, 8).map(({ title, year }) => ({ title, year }));
  }
}

module.exports = { Daily, MAX_GUESSES, SKIP, EPOCH };
