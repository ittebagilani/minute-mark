// Cross-checks a movie's Wikidata facts against its English Wikipedia article.
// A fact is kept only when both sources agree on it; a movie is kept only when
// every clue on its ladder has at least one fact both sources agree on.

const strip = (s) => String(s || '')
  .normalize('NFD').replace(/[̀-ͯ]/g, '')
  .toLowerCase()
  .replace(/&/g, ' and ')
  .replace(/['’.]/g, '')
  .replace(/[^a-z0-9]+/g, ' ')
  .trim();

// Whole-word "contains" on normalized text.
const mentions = (haystack, needle) => {
  const n = strip(needle);
  return !!n && (' ' + haystack + ' ').includes(' ' + n + ' ');
};

// ---- wikitext helpers -------------------------------------------------------
function cleanWiki(s) {
  let t = String(s || '');
  t = t.replace(/<!--[\s\S]*?-->/g, '');
  t = t.replace(/<ref[^>]*\/>/gi, '').replace(/<ref[^>]*>[\s\S]*?<\/ref>/gi, '');
  t = t.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '');
  t = t.replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, '$1'); // [[a|b]] -> b
  // Templates: keep their arguments, drop the template name and named-arg keys.
  for (let i = 0; i < 6 && /\{\{/.test(t); i++) {
    t = t.replace(/\{\{([^{}]*)\}\}/g, (_, inner) => {
      const parts = inner.split('|');
      const name = parts.shift().trim().toLowerCase();
      if (/^(efn|refn|sfn|cite|citation|r$|ref|notetag|nbsp|snd)/.test(name)) return ' ';
      return '\n' + parts.map((p) => p.replace(/^\s*[a-z_ ]+\s*=/i, '')).join('\n') + '\n';
    });
  }
  return t.replace(/'''?/g, '').replace(/&nbsp;/g, ' ');
}

function infobox(text) {
  const start = text.search(/\{\{\s*Infobox film/i);
  if (start < 0) return null;
  let depth = 0, end = start;
  for (let i = start; i < text.length - 1; i++) {
    if (text[i] === '{' && text[i + 1] === '{') { depth++; i++; } else if (text[i] === '}' && text[i + 1] === '}') { depth--; i++; if (depth === 0) { end = i + 1; break; } }
  }
  const body = text.slice(start + 2, end - 2);
  // Split on top-level pipes only.
  const fields = {};
  let d = 0, cur = '';
  const parts = [];
  for (let i = 0; i < body.length; i++) {
    const two = body.slice(i, i + 2);
    if (two === '{{' || two === '[[') { d++; cur += two; i++; continue; }
    if (two === '}}' || two === ']]') { d--; cur += two; i++; continue; }
    if (body[i] === '|' && d === 0) { parts.push(cur); cur = ''; continue; }
    cur += body[i];
  }
  parts.push(cur);
  for (const p of parts.slice(1)) {
    const m = /^\s*([a-z_ ]+?)\s*=([\s\S]*)$/i.exec(p);
    if (m) fields[m[1].toLowerCase().replace(/ /g, '_')] = m[2];
  }
  return { fields, end };
}

// The article's first prose paragraph (after the infobox and hatnotes).
function leadParagraph(text, after) {
  const rest = text.slice(after);
  for (const para of rest.split(/\n\s*\n/)) {
    const p = para.trim();
    if (!p || p.startsWith('{{') || p.startsWith('[[File:') || p.startsWith('[[Image:') || p.startsWith('==')) {
      if (/'''/.test(p) && !p.startsWith('==')) return cleanWiki(p.replace(/^\{\{[^}]*\}\}\s*/g, ''));
      continue;
    }
    return cleanWiki(p);
  }
  return '';
}

// Splits an infobox list field ("starring") into names, in order.
function listNames(raw) {
  return cleanWiki(raw).split(/\n|\*|,|;| and /).map((s) => s.trim()).filter((s) => s && s.length < 60);
}

// Page titles linked in the infobox's "starring" field, in order.
function starringLinks(text) {
  const box = infobox(text);
  if (!box) return [];
  const raw = (box.fields.starring || '').replace(/<!--[\s\S]*?-->/g, '').replace(/<ref[^>]*\/>/gi, '').replace(/<ref[^>]*>[\s\S]*?<\/ref>/gi, '');
  const out = [];
  for (const m of raw.matchAll(/\[\[([^\]|#]+)(?:[^\]]*)\]\]/g)) {
    const t = m[1].trim();
    if (t && !out.includes(t)) out.push(t[0].toUpperCase() + t.slice(1));
    if (out.length >= 4) break;
  }
  return out;
}

// ---- genres -------------------------------------------------------------------
// Only plain genre words shown to players; Wikidata also has "film based on a
// novel" and similar, which are not genres.
const GENRES = ['action', 'adventure', 'animated', 'comedy', 'crime', 'documentary', 'drama', 'family', 'fantasy', 'horror',
  'musical', 'mystery', 'romance', 'romantic comedy', 'science fiction', 'thriller', 'war', 'western', 'superhero',
  'biographical', 'historical', 'sports', 'spy', 'disaster', 'teen', 'coming of age', 'heist', 'monster', 'slasher',
  'psychological thriller', 'black comedy', 'satire', 'neo noir', 'film noir', 'epic', 'martial arts', 'parody',
  'political thriller', 'legal drama', 'buddy', 'road', 'zombie', 'supernatural', 'dystopian', 'space opera',
  'mockumentary', 'erotic thriller', 'period drama', 'action thriller', 'comedy drama', 'crime thriller'];
const GENRE_ALIASES = { 'animation': 'animated', 'romance film': 'romance', 'romantic': 'romance', 'biopic': 'biographical',
  'sci fi': 'science fiction', 'coming of age film': 'coming of age', 'drama film': 'drama' };
function genreName(label) {
  let g = strip(label).replace(/ (film|movie|cinema)$/, '').replace(/^(an?|the) /, '');
  g = GENRE_ALIASES[g] || g;
  return GENRES.includes(g) ? g : null;
}

const COUNTRY_ALIASES = { 'united states of america': 'united states', 'peoples republic of china': 'china', 'kingdom of the netherlands': 'netherlands' };
const countryName = (label) => COUNTRY_ALIASES[strip(label)] ? COUNTRY_ALIASES[strip(label)] : strip(label);
const prettyCountry = (label) => (strip(label) === 'united states of america' ? 'United States' : strip(label) === 'peoples republic of china' ? 'China' : label);

// ---- the check -----------------------------------------------------------------
function verifyMovie(f, text) {
  const reasons = [];
  const box = text ? infobox(text) : null;
  if (!box) return { ok: false, reasons: ['no infobox'] };
  const F = box.fields;
  const field = (...names) => strip(cleanWiki(names.map((n) => F[n] || '').join('\n')));
  const lead = leadParagraph(text, box.end);
  const leadN = strip(lead);
  const bodyN = strip(cleanWiki(text.slice(box.end)));

  // 1. Year: the earliest Wikidata release year, stated by the article's lead
  //    sentence (or, if the lead has none, the earliest year in "released").
  const years = f.dates.map((d) => Number(d.slice(0, 4))).filter(Boolean);
  const year = years.length ? Math.min(...years) : null;
  const leadNoTitle = lead.split(f.title).join(' ');
  const leadYear = (/\b(18[89]\d|19\d\d|20\d\d)\b/.exec(leadNoTitle) || [])[1];
  const relYears = (field('released').match(/\b(18[89]\d|19\d\d|20\d\d)\b/g) || []).map(Number);
  const wpYear = leadYear ? Number(leadYear) : relYears.length ? Math.min(...relYears) : null;
  if (!year || year !== wpYear) reasons.push(`year: wikidata ${year}, wikipedia ${wpYear}`);

  // Countries named in the infobox.
  const countryField = field('country', 'countries');
  const countries = f.countries.filter((c) => mentions(countryField, countryName(c.label))).map((c) => prettyCountry(c.label));
  if (!countries.length) reasons.push('country: none confirmed');

  // 2. Genres stated in the lead paragraph; runtime equal in both.
  const genres = [...new Set(f.genres.map((g) => genreName(g.label)).filter((g) => g && mentions(leadN, g)))];
  if (!genres.length) reasons.push('genre: none confirmed');
  const rtMatch = /(\d{2,3})\s*(?:min|minute)/i.exec(cleanWiki(F.runtime || ''));
  const wpRuntime = rtMatch ? Number(rtMatch[1]) : null;
  // Cuts differ by a minute or two between sources, so the clue shows the
  // runtime rounded to 5 minutes ("about 130 min"), which both agree on.
  const close = wpRuntime && f.durations.find((d) => Math.abs(d - wpRuntime) <= 2);
  const runtime = close ? Math.round(wpRuntime / 5) * 5 : null;
  if (!runtime) reasons.push(`runtime: wikidata ${f.durations.join('/') || '-'}, wikipedia ${wpRuntime || '-'}`);

  // 3. Where it is set (or filmed): named in the article body too.
  // A place that shares words with the title would give it away (Casablanca).
  const titleN = strip(f.title);
  const STOP = new Set(['the', 'and', 'of', 'a', 'an', 'in', 'on', 'to', 'for', 'new', 'city', 'state', 'county', 'island', 'north', 'south', 'east', 'west']);
  const titleWords = new Set(titleN.split(' ').filter((w) => w.length >= 3 && !STOP.has(w)));
  const fair = (l) => mentions(bodyN, l.label) && !strip(l.label).split(' ').some((w) => titleWords.has(w));
  const setIn = f.setIn.filter(fair).map((l) => l.label).slice(0, 2);
  const filmedIn = f.filmedIn.filter(fair).map((l) => l.label).slice(0, 2);
  if (!setIn.length && !filmedIn.length) reasons.push('location: none confirmed');

  // 4. Composer (and cinematographer when there is one), listed in the infobox.
  const music = field('music');
  const composers = f.composers.filter((p) => mentions(music, p.label)).map((p) => p.label);
  if (!composers.length) reasons.push('composer: none confirmed');
  const dop = field('cinematography');
  const cinematographers = f.cinematographers.filter((p) => mentions(dop, p.label)).map((p) => p.label);

  // 5. Director(s): every Wikidata director must be in the infobox.
  const dir = field('director', 'directors');
  const directors = f.directors.filter((p) => mentions(dir, p.label)).map((p) => p.label);
  if (!directors.length || directors.length !== f.directors.length) reasons.push('director: not all confirmed');

  // 6. Two leads: the first two people linked in the infobox's "starring"
  //    (resolved to Wikidata ids) who are also in the Wikidata cast.
  const cast = new Set(f.castIds || []);
  const leads = [];
  for (const l of f.leadLinks || []) {
    if (cast.has(l.qid) && !leads.includes(l.label)) leads.push(l.label);
    if (leads.length === 2) break;
  }
  if (leads.length < 2) reasons.push('leads: fewer than 2 confirmed');

  if (reasons.length) return { ok: false, reasons };
  const altTitle = f.article.replace(/\s*\((\d{4} )?(american |british )?film\)$/i, '');
  return {
    ok: true,
    movie: {
      id: f.id,
      title: f.title,
      altTitles: altTitle !== f.title ? [altTitle] : [],
      wikipedia: 'https://en.wikipedia.org/wiki/' + encodeURIComponent(f.article.replace(/ /g, '_')),
      year,
      countries,
      genres,
      runtime,
      setIn,
      filmedIn,
      composers,
      cinematographers,
      directors,
      leads,
    },
  };
}

module.exports = { verifyMovie, starringLinks, infobox, cleanWiki, leadParagraph, genreName, strip, mentions };
