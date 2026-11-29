const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Daily, EPOCH } = require('../lib/daily');
const { verifyMovie, starringLinks } = require('../lib/verify');

const movie = (id, title, extra = {}) => ({
  id, title, altTitles: [], wikipedia: 'https://en.wikipedia.org/wiki/' + id, year: 1993, countries: ['United States'],
  genres: ['adventure', 'science fiction'], runtime: 125, setIn: ['Isla Nublar'], filmedIn: [], composers: ['John Williams'],
  cinematographers: ['Dean Cundey'], directors: ['Steven Spielberg'], leads: ['Sam Neill', 'Laura Dern'], ...extra,
});

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'daily-'));
  const movies = [
    movie('Q1', 'Jurassic Park'),
    movie('Q2', 'Jaws', { year: 1975, genres: ['thriller'], leads: ['Roy Scheider', 'Robert Shaw'], composers: ['John Williams'] }),
    movie('Q3', 'Alien', { year: 1979, genres: ['horror', 'science fiction'], directors: ['Ridley Scott'], leads: ['Sigourney Weaver', 'Tom Skerritt'] }),
  ];
  fs.writeFileSync(path.join(dir, 'catalog.json'), JSON.stringify({ movies }));
  fs.writeFileSync(path.join(dir, 'schedule.json'), JSON.stringify({ ids: ['Q1', 'Q2', 'Q3'] }));
  return new Daily({ dir, secret: 'test-secret' });
}
const day = (n) => new Date(EPOCH + (n - 1) * 864e5).toISOString().slice(0, 10);

test('daily: clues unlock one per miss and the answer stays hidden', () => {
  const d = fixture();
  let v = d.view(day(1), '');
  assert.equal(v.number, 1);
  assert.equal(v.clues.length, 1);
  assert.equal(v.answer, null);
  assert.ok(!JSON.stringify(v).includes('Jurassic'));
  assert.ok(!JSON.stringify(v).includes('Q1'));
  v = d.guess(day(1), v.token, 'jaws');
  assert.equal(v.clues.length, 2);
  assert.equal(v.guesses[0].yearHint, 'later');
  assert.equal(v.guesses[0].director, true);
  assert.throws(() => d.guess(day(1), v.token, 'Jaws'), /already guessed/);
  assert.throws(() => d.guess(day(1), v.token, 'Not A Real Movie'), /from the list/);
  v = d.guess(day(1), v.token, '(skip)');
  assert.equal(v.clues.length, 3);
  v = d.guess(day(1), v.token, 'Jurassic Park');
  assert.equal(v.status, 'won');
  assert.equal(v.answer.title, 'Jurassic Park');
  assert.equal(v.clues.length, 6);
  assert.throws(() => d.guess(day(1), v.token, 'Alien'), /finished/);
});

test('daily: tokens cannot be forged, reused on other days, or used to peek ahead', () => {
  const d = fixture();
  const v = d.guess(day(1), d.view(day(1), '').token, 'Jaws');
  const [body] = v.token.split('.');
  const forged = Buffer.from(JSON.stringify({ d: day(1), g: ['Jaws', 'Alien', 'x', 'y', 'z', 'w'] })).toString('base64url') + '.bad';
  assert.equal(d.view(day(1), forged).clues.length, 1); // forged = fresh start
  assert.equal(d.view(day(2), v.token).guesses.length, 0); // other day = fresh start
  assert.ok(body);
  const future = new Date(Date.now() + 3 * 864e5).toISOString().slice(0, 10);
  assert.throws(() => d.view(future, ''), /not out yet/);
  assert.throws(() => d.view('2020-01-01', ''), /no puzzle/);
  assert.throws(() => d.view('../etc', ''), /Bad date/);
});

test('daily: six misses ends the game and reveals the answer', () => {
  const d = fixture();
  let v = d.view(day(2), '');
  for (let i = 0; i < 6; i++) v = d.guess(day(2), v.token, i === 0 ? 'Alien' : '(skip)');
  assert.equal(v.status, 'lost');
  assert.equal(v.answer.title, 'Jaws');
});

test('daily: title suggestions come from the catalog', () => {
  const d = fixture();
  assert.deepEqual(d.suggest('ja').map((m) => m.title), ['Jaws']);
  assert.deepEqual(d.suggest('park').map((m) => m.title), ['Jurassic Park']);
});

test('verify: facts must agree with the Wikipedia article', () => {
  const wikitext = `{{Infobox film
| name = Jurassic Park
| director = [[Steven Spielberg]]
| starring = {{Plainlist|
* [[Sam Neill]]
* [[Laura Dern]]
* [[Jeff Goldblum]]
}}
| music = [[John Williams]]
| cinematography = [[Dean Cundey]]
| released = {{Film date|1993|6|9}}
| runtime = 127 minutes
| country = United States
}}
'''''Jurassic Park''''' is a 1993 American [[science fiction]] [[action film]] directed by [[Steven Spielberg]].

== Plot ==
On the island of Isla Nublar, off Costa Rica, filmed in [[Hawaii]].`;
  assert.deepEqual(starringLinks(wikitext), ['Sam Neill', 'Laura Dern', 'Jeff Goldblum']);
  const facts = {
    id: 'Q167726', title: 'Jurassic Park', article: 'Jurassic Park (film)', dates: ['1993-06-09', '1993-06-11'],
    countries: [{ label: 'United States of America' }], genres: [{ label: 'science fiction film' }, { label: 'film based on a novel' }],
    durations: [126], setIn: [{ label: 'Isla Nublar' }], filmedIn: [{ label: 'Hawaii' }], composers: [{ label: 'John Williams' }],
    cinematographers: [{ label: 'Dean Cundey' }], directors: [{ label: 'Steven Spielberg' }], castIds: ['QN', 'QD'],
    leadLinks: [{ qid: 'QN', label: 'Sam Neill' }, { qid: 'QD', label: 'Laura Dern' }],
  };
  const ok = verifyMovie(facts, wikitext);
  assert.ok(ok.ok, JSON.stringify(ok.reasons));
  assert.equal(ok.movie.year, 1993);
  assert.deepEqual(ok.movie.genres, ['science fiction']);
  assert.equal(ok.movie.runtime, 125);
  assert.deepEqual(ok.movie.countries, ['United States']);
  assert.deepEqual(ok.movie.leads, ['Sam Neill', 'Laura Dern']);
  // A disagreeing year or director drops the movie.
  assert.ok(!verifyMovie({ ...facts, dates: ['1994-01-01'] }, wikitext).ok);
  assert.ok(!verifyMovie({ ...facts, directors: [{ label: 'Steven Spielberg' }, { label: 'Someone Else' }] }, wikitext).ok);
  // A place that shares a title word is never used as a clue.
  const r = verifyMovie({ ...facts, title: 'Isla Nublar Park', setIn: [{ label: 'Isla Nublar' }] }, wikitext.replace(/Jurassic Park/g, 'Isla Nublar Park'));
  assert.ok(!r.ok || !r.movie.setIn.includes('Isla Nublar'));
});
