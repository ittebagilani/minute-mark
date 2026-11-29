#!/usr/bin/env node
// Builds the clue catalog for the daily game.
//
// Every fact comes from Wikidata (CC0) and is kept only when the movie's
// English Wikipedia article agrees with it. A movie with any clue that can't be
// confirmed by both sources is dropped, so every puzzle has a full, checked
// ladder of 6 clues.
//
// Usage: node scripts/build-catalog.js [--limit 4000] [--min-links 30] [--out data/catalog.json]

const fs = require('fs');
const path = require('path');
const { verifyMovie, starringLinks } = require('../lib/verify');

const UA = 'SixTakesBuilder/0.1 (https://minute-mark.onrender.com)';
const SPARQL = 'https://query.wikidata.org/sparql';
const WIKI = 'https://en.wikipedia.org/w/api.php';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1]]);
  return acc;
}, []));
const LIMIT = Number(args.limit) || 4000;
const MIN_LINKS = Number(args['min-links']) || 30;
const OUT = args.out || path.join(__dirname, '..', 'data', 'catalog.json');
const REPORT = OUT.replace(/\.json$/, '.report.json');
const CACHE_DIR = path.join(__dirname, '..', 'data', '.cache');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(url, accept, tries = 6) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: accept }, signal: AbortSignal.timeout(70000) });
      if (res.status === 429) {
        const wait = Number(res.headers.get('retry-after')) || 20 * (i + 1);
        await sleep(wait * 1000);
        throw new Error('HTTP 429');
      }
      if (res.status >= 500) throw new Error(`HTTP ${res.status}`);
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url.slice(0, 120)}`);
      return accept.includes('json') ? res.json() : res.text();
    } catch (e) {
      console.error(`\n[retry ${i + 1}] ${e.message} ${url.slice(0, 90)}`);
      if (i === tries - 1) throw e;
      await sleep(2000 * (i + 1));
    }
  }
}

async function sparql(query) {
  const data = await get(`${SPARQL}?query=${encodeURIComponent(query)}`, 'application/sparql-results+json');
  return data.results.bindings.map((b) => Object.fromEntries(Object.entries(b).map(([k, v]) => [k, v.value])));
}

const qid = (uri) => uri.replace('http://www.wikidata.org/entity/', '');

// Films only: instance of "film", never a TV film, series or episode.
async function candidateFilms() {
  // The ranking query is slow, so its result is cached for a week.
  const file = path.join(CACHE_DIR, `candidates-${MIN_LINKS}-${LIMIT}.json`);
  if (fs.existsSync(file) && Date.now() - fs.statSync(file).mtimeMs < 7 * 864e5) return JSON.parse(fs.readFileSync(file, 'utf8'));
  const rows = await sparql(`
    SELECT ?film ?links WHERE {
      ?film wdt:P31 wd:Q11424 ; wikibase:sitelinks ?links .
      FILTER(?links >= ${MIN_LINKS})
      ?article schema:about ?film ; schema:isPartOf <https://en.wikipedia.org/> .
      FILTER NOT EXISTS { ?film wdt:P31 wd:Q506240 }
    } ORDER BY DESC(?links) LIMIT ${LIMIT}`);
  const list = rows.map((r) => ({ id: qid(r.film), links: Number(r.links) }));
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(list));
  return list;
}

const PROPS = {
  P577: 'dates', P495: 'countries', P136: 'genres', P915: 'filmedIn', P840: 'setIn',
  P86: 'composers', P344: 'cinematographers', P57: 'directors', P161: 'cast',
};

const labelCache = new Map();

// English (or language-neutral) labels, 200 ids per SPARQL query.
async function labels(ids) {
  const need = [...new Set(ids)].filter((id) => !labelCache.has(id));
  for (let i = 0; i < need.length; i += 200) {
    const chunk = need.slice(i, i + 200);
    const rows = await sparql(`SELECT ?x ?en ?mul WHERE { VALUES ?x { ${chunk.map((id) => 'wd:' + id).join(' ')} }
      OPTIONAL { ?x rdfs:label ?en . FILTER(LANG(?en) = "en") }
      OPTIONAL { ?x rdfs:label ?mul . FILTER(LANG(?mul) = "mul") } }`);
    const got = {};
    for (const r of rows) got[qid(r.x)] = r.en || r.mul || null; // English first
    for (const id of chunk) labelCache.set(id, got[id] || null);
  }
}

async function filmFacts(ids) {
  const values = ids.map((id) => `wd:${id}`).join(' ');
  const pList = [...Object.keys(PROPS), 'P31'].map((p) => `p:${p}`).join(' ');
  const [base, rels, durations] = await Promise.all([
    sparql(`SELECT ?film ?article WHERE { VALUES ?film { ${values} }
      ?article schema:about ?film ; schema:isPartOf <https://en.wikipedia.org/> . }`),
    sparql(`SELECT ?film ?p ?v WHERE { VALUES ?film { ${values} } VALUES ?p { ${pList} }
      ?film ?p ?st . ?prop wikibase:claim ?p ; wikibase:statementProperty ?ps . ?st ?ps ?v .
      ?st wikibase:rank ?rank . FILTER(?rank != wikibase:DeprecatedRank) }`),
    sparql(`SELECT ?film ?amount ?unit WHERE { VALUES ?film { ${values} }
      ?film p:P2047 ?st . ?st psv:P2047 ?q . ?st wikibase:rank ?rank . FILTER(?rank != wikibase:DeprecatedRank)
      ?q wikibase:quantityAmount ?amount ; wikibase:quantityUnit ?unit . }`),
  ]);
  const films = {};
  for (const r of base) {
    const id = qid(r.film);
    films[id] = { id, title: null, article: decodeURIComponent(r.article.replace('https://en.wikipedia.org/wiki/', '')).replace(/_/g, ' '), durations: [], castIds: [], types: [] };
    for (const key of Object.values(PROPS)) films[id][key] = [];
  }
  const raw = {};
  for (const r of rels) {
    const f = films[qid(r.film)];
    if (!f) continue;
    const p = r.p.split('/').pop();
    if (p === 'P577') { if (/^\d{4}-/.test(r.v)) f.dates.push(r.v.slice(0, 10)); continue; }
    if (!r.v.startsWith('http://www.wikidata.org/entity/')) continue;
    const v = qid(r.v);
    if (p === 'P31') { f.types.push(v); continue; }
    if (p === 'P161') { f.castIds.push(v); continue; }
    (raw[f.id] = raw[f.id] || []).push([PROPS[p], v]);
  }
  await labels([...Object.keys(films), ...Object.values(raw).flat().map(([, v]) => v)]);
  for (const f of Object.values(films)) {
    f.title = labelCache.get(f.id);
    for (const [key, v] of raw[f.id] || []) {
      const label = labelCache.get(v);
      if (label && !f[key].some((x) => x.label === label)) f[key].push({ label });
    }
  }
  for (const r of durations) {
    const f = films[qid(r.film)];
    if (!f) continue;
    const amt = Number(r.amount);
    const unit = r.unit.split('/').pop();
    const minutes = unit === 'Q7727' ? amt : unit === 'Q11574' ? amt / 60 : unit === 'Q25235' ? amt * 60 : null;
    if (minutes) f.durations.push(Math.round(minutes));
  }
  // Films only: drop anything also typed as a TV film, series or episode.
  return Object.values(films).filter((f) => f.title && !f.types.some((t) => ['Q506240', 'Q5398426', 'Q21191270', 'Q1259759'].includes(t)));
}

const cacheFile = (title) => path.join(CACHE_DIR, encodeURIComponent(title) + '.txt');

// Article wikitext, 20 pages per request (Wikipedia rate-limits single fetches).
async function wikitexts(titles) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const out = {};
  const need = [];
  for (const t of titles) {
    if (fs.existsSync(cacheFile(t))) out[t] = fs.readFileSync(cacheFile(t), 'utf8');
    else need.push(t);
  }
  for (let i = 0; i < need.length; i += 20) {
    const chunk = need.slice(i, i + 20);
    const url = `${WIKI}?action=query&prop=revisions&rvprop=content&rvslots=main&format=json&formatversion=2&redirects=1&maxlag=5&titles=${encodeURIComponent(chunk.join('|'))}`;
    const data = await get(url, 'application/json');
    const q = data.query || {};
    const back = {};
    for (const n of q.normalized || []) back[n.to] = n.from;
    for (const r of q.redirects || []) back[r.to] = back[r.from] || r.from;
    for (const page of q.pages || []) {
      const text = page.revisions ? page.revisions[0].slots.main.content : '';
      const asked = back[page.title] || page.title;
      out[asked] = text;
      fs.writeFileSync(cacheFile(asked), text);
    }
    await sleep(1000);
  }
  return out;
}

// Wikipedia page titles -> Wikidata ids, 50 at a time.
async function wikidataIds(titles) {
  const out = {};
  const uniq = [...new Set(titles)];
  for (let i = 0; i < uniq.length; i += 50) {
    const chunk = uniq.slice(i, i + 50);
    const url = `${WIKI}?action=query&prop=pageprops&ppprop=wikibase_item&redirects=1&format=json&formatversion=2&titles=${encodeURIComponent(chunk.join('|'))}`;
    const data = await get(url, 'application/json');
    const q = data.query || {};
    const norm = Object.fromEntries((q.normalized || []).map((n) => [n.to, n.from]));
    const redir = Object.fromEntries((q.redirects || []).map((r) => [r.to, r.from]));
    for (const p of q.pages || []) {
      const id = p.pageprops && p.pageprops.wikibase_item;
      if (!id) continue;
      let t = p.title;
      out[t] = id;
      if (redir[t]) { out[redir[t]] = id; t = redir[t]; }
      if (norm[t]) out[norm[t]] = id;
    }
    await sleep(150);
  }
  return out;
}

async function main() {
  console.log(`Finding films (at least ${MIN_LINKS} Wikipedia languages, up to ${LIMIT})…`);
  const cands = await candidateFilms();
  console.log(`${cands.length} candidates`);
  const fame = Object.fromEntries(cands.map((c) => [c.id, c.links]));
  const kept = [], dropped = [];
  for (let i = 0; i < cands.length; i += 50) {
    const batch = cands.slice(i, i + 50).map((c) => c.id);
    let facts;
    try { facts = await filmFacts(batch); } catch (e) { console.warn('Batch failed, skipping:', e.message); continue; }
    const texts = {};
    let pages = {};
    try { pages = await wikitexts(facts.map((f) => f.article)); } catch (e) { console.warn('Wikipedia batch failed:', e.message); }
    for (const f of facts) {
      if (pages[f.article]) texts[f.id] = pages[f.article];
      else dropped.push({ id: f.id, title: f.title, reasons: ['wikipedia fetch failed'] });
    }
    // Leads: the people linked in each infobox's "starring", in order.
    const links = {};
    for (const f of facts) links[f.id] = texts[f.id] ? starringLinks(texts[f.id]) : [];
    let ids = {};
    try { ids = await wikidataIds(Object.values(links).flat()); } catch (e) { console.warn('Lead lookup failed:', e.message); }
    await labels(Object.values(ids));
    for (const f of facts) {
      const text = texts[f.id];
      if (text == null) continue;
      f.leadLinks = links[f.id].map((t) => ids[t]).filter(Boolean).map((qid) => ({ qid, label: labelCache.get(qid) })).filter((l) => l.label);
      const r = verifyMovie(f, text);
      if (r.ok) kept.push({ ...r.movie, links: fame[f.id] });
      else dropped.push({ id: f.id, title: f.title, reasons: r.reasons });
    }
    process.stdout.write(`\r${Math.min(i + 50, cands.length)}/${cands.length} checked, ${kept.length} kept`);
  }
  console.log();
  kept.sort((a, b) => b.links - a.links);
  fs.writeFileSync(OUT, JSON.stringify({ built: new Date().toISOString(), source: 'Wikidata (CC0), cross-checked with English Wikipedia', movies: kept }, null, 1));
  const why = {};
  for (const d of dropped) for (const r of d.reasons) why[r.split(':')[0]] = (why[r.split(':')[0]] || 0) + 1;
  fs.writeFileSync(REPORT, JSON.stringify({ kept: kept.length, dropped: dropped.length, why, droppedMovies: dropped }, null, 1));
  console.log(`Kept ${kept.length}, dropped ${dropped.length}. Reasons:`, why);
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
