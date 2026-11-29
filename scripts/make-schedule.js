#!/usr/bin/env node
// Writes data/schedule.json: the order movies appear as daily puzzles.
// Days already in the schedule never change; new catalog movies are shuffled
// and appended. Better-known movies come first so early puzzles are fair.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const dir = path.join(__dirname, '..', 'data');
const cat = JSON.parse(fs.readFileSync(path.join(dir, 'catalog.json'), 'utf8'));
const file = path.join(dir, 'schedule.json');
const old = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).ids : [];
const have = new Set(old);
const fresh = cat.movies.filter((m) => !have.has(m.id)); // catalog is sorted best-known first

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
// Shuffle within tiers of 400 so fame decreases slowly over time.
const added = [];
for (let i = 0; i < fresh.length; i += 400) added.push(...shuffle(fresh.slice(i, i + 400)));
// Avoid the same director on neighbouring days.
for (let i = 1; i < added.length; i++) {
  const prev = added[i - 1], cur = added[i];
  if (prev.directors.some((d) => cur.directors.includes(d))) {
    const k = added.findIndex((m, j) => j > i && !m.directors.some((d) => prev.directors.includes(d)));
    if (k > 0) [added[i], added[k]] = [added[k], added[i]];
  }
}
const ids = [...old, ...added.map((m) => m.id)];
fs.writeFileSync(file, JSON.stringify({ updated: new Date().toISOString(), ids }, null, 0));
console.log(`Schedule: ${old.length} kept, ${added.length} added, ${ids.length} days total.`);
