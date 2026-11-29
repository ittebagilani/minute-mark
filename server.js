const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');
const { Room, makeCode } = require('./lib/game');
const { GENRES, createProvider, demoSvg } = require('./lib/movies');
const { Daily } = require('./lib/daily');

const PORT = Number(process.env.PORT) || 3000;
const provider = createProvider();
const rooms = new Map();

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1); // Render sits behind one proxy; needed for per-IP limits
const daily = new Daily();

// Basic security headers on every response.
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Frame-Options': 'DENY',
    'Strict-Transport-Security': 'max-age=31536000',
  });
  if (req.path === '/daily' || req.path === '/daily.html') {
    res.set('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  }
  next();
});

// A small per-IP rate limit for the daily API.
const hits = new Map();
function limit(max) {
  return (req, res, next) => {
    const key = req.ip + req.path;
    const now = Date.now();
    const h = hits.get(key) || { n: 0, reset: now + 60e3 };
    if (now > h.reset) { h.n = 0; h.reset = now + 60e3; }
    h.n += 1;
    hits.set(key, h);
    if (h.n > max) return res.status(429).json({ error: 'Too many requests. Wait a minute.' });
    next();
  };
}
setInterval(() => { const now = Date.now(); for (const [k, h] of hits) if (now > h.reset) hits.delete(k); }, 60e3).unref();
// Revalidate every load so players never run an old client after a deploy.
app.use(express.static(path.join(__dirname, 'public'), { maxAge: 0, etag: true, lastModified: true, setHeaders: (res) => res.set('Cache-Control', 'no-cache') }));

app.get('/api/meta', (_req, res) => res.json({ genres: GENRES, provider: provider.name, clips: !!provider.ytKey, year: new Date().getFullYear() }));
app.get('/healthz', (_req, res) => res.send('ok'));

// ---- daily clue game --------------------------------------------------------
app.get('/daily', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'daily.html')));
const dailyApi = express.Router();
dailyApi.use(express.json({ limit: '4kb' }));
dailyApi.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
const wrap = (fn) => (req, res) => {
  try { res.json(fn(req)); } catch (e) { res.status(400).json({ error: e.message || 'Something went wrong.' }); }
};
dailyApi.get('/', limit(60), wrap((req) => daily.view(String(req.query.date || ''), String(req.query.t || ''))));
dailyApi.post('/guess', limit(30), wrap((req) => daily.guess(String(req.body.date || ''), String(req.body.token || ''), req.body.guess)));
dailyApi.get('/titles', limit(120), wrap((req) => ({ results: daily.suggest(String(req.query.q || '').slice(0, 80)) })));
dailyApi.post('/report', limit(5), wrap((req) => {
  const v = daily.view(String(req.body.date || ''), String(req.body.token || ''));
  if (v.status === 'playing') throw new Error('Finish the puzzle first.');
  const note = String(req.body.note || '').replace(/[\u0000-\u001f]/g, ' ').slice(0, 300);
  console.log(`[report] puzzle #${v.number} (${v.answer.title}): ${note}`);
  return { ok: true };
}));
app.use('/api/daily', dailyApi);

app.get('/demo/poster/:id.svg', (req, res) => res.type('image/svg+xml').send(demoSvg(req.params.id, 0, true)));
app.get('/demo/frame/:id/:n.svg', (req, res) => res.type('image/svg+xml').send(demoSvg(req.params.id, Number(req.params.n) || 0, false)));

// Frames captured from a picker's own video file, served to the room.
app.get('/frame/:code/:name', (req, res) => {
  const room = rooms.get(String(req.params.code).toUpperCase());
  const data = room && room.frameData(req.params.name);
  if (!data) return res.status(404).end();
  const m = /^data:(image\/[a-z]+);base64,(.*)$/.exec(data);
  res.set('Cache-Control', 'private, max-age=3600');
  res.type(m[1]).send(Buffer.from(m[2], 'base64'));
});

const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 3e6 });

function broadcast(room) {
  for (const [sid, s] of io.of('/').sockets) {
    if (s.data.code === room.code) s.emit('state', room.viewFor(s.data.playerId));
  }
}

function validId(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{8,40}$/.test(id);
}

io.on('connection', (socket) => {
  const guard = (fn) => async (payload = {}, ack = () => {}) => {
    if (typeof ack !== 'function') ack = () => {};
    try {
      const out = await fn(payload || {});
      ack({ ok: true, ...(out || {}) });
    } catch (e) {
      ack({ ok: false, error: e.message || 'Something went wrong.' });
    }
  };

  const currentRoom = () => {
    const room = rooms.get(socket.data.code);
    if (!room) throw new Error('That room has closed. Start a new one.');
    return room;
  };

  const enter = (room, playerId, name) => {
    if (!validId(playerId)) throw new Error('Refresh the page and try again.');
    if (socket.data.code && socket.data.code !== room.code) leaveCurrent();
    room.join(playerId, name);
    socket.data.code = room.code;
    socket.data.playerId = playerId;
    broadcast(room);
    return { code: room.code };
  };

  const leaveCurrent = () => {
    const room = rooms.get(socket.data.code);
    if (!room) return;
    const pid = socket.data.playerId;
    socket.data.code = null;
    // Another tab of the same player may still be connected.
    const stillHere = [...io.of('/').sockets.values()].some((s) => s.data.code === room.code && s.data.playerId === pid);
    if (!stillHere) room.leave(pid);
    broadcast(room);
  };

  socket.on('create', guard(({ playerId, name, solo }) => {
    const room = new Room(makeCode(new Set(rooms.keys())), provider, { solo: !!solo });
    room.onAsync = () => broadcast(room);
    rooms.set(room.code, room);
    return enter(room, playerId, name);
  }));

  socket.on('join', guard(({ code, playerId, name }) => {
    const room = rooms.get(String(code || '').trim().toUpperCase());
    if (!room) throw new Error('No room with that code. Check the letters with your host.');
    if (!room.player(playerId) && !['lobby', 'over'].includes(room.phase) && room.players.length >= 16) throw new Error('This room is full.');
    return enter(room, playerId, name);
  }));

  socket.on('leave', guard(() => leaveCurrent()));

  const act = (event, fn) => socket.on(event, guard(async (p) => {
    const room = currentRoom();
    const out = await fn(room, socket.data.playerId, p);
    broadcast(room);
    return out;
  }));

  act('settings', (r, id, p) => r.updateSettings(id, p));
  act('start', (r, id) => r.start(id));
  act('pick', (r, id, p) => r.pick(id, p));
  act('minute', (r, id, p) => r.chooseMinute(id, p.minute));
  act('frame', (r, id, p) => r.submitFrame(id, p.dataUrl));
  act('swap', (r, id) => r.swapFrame(id));
  act('approve', (r, id) => r.approveFrame(id));
  act('guess', (r, id, p) => r.guess(id, p.text));
  act('giveup', (r, id) => r.giveUp(id));
  act('skip', (r, id) => r.skip(id));
  act('next', (r, id) => r.next(id));
  act('lobby', (r, id) => r.backToLobby(id));
  act('kick', (r, id, p) => {
    r.kick(id, p.playerId);
    for (const s of io.of('/').sockets.values()) {
      if (s.data.code === r.code && s.data.playerId === p.playerId) { s.data.code = null; s.emit('kicked'); }
    }
  });

  // Movie browsing for the picker only, limited to the host's filters.
  socket.on('browse', guard(async ({ query, page }) => {
    const room = currentRoom();
    if (socket.data.playerId !== room.pickerId || room.phase !== 'pick') throw new Error('Only the picker can browse movies now.');
    const q = String(query || '').trim().slice(0, 80);
    const pg = Math.min(50, Math.max(1, Number(page) || 1));
    const out = q ? await provider.search(room.settings, q) : await provider.discover(room.settings, pg);
    return out;
  }));

  // The picker can let the computer choose ("Surprise me").
  socket.on('surprise', guard(async () => {
    const room = currentRoom();
    if (socket.data.playerId !== room.pickerId || room.phase !== 'pick') throw new Error('Only the picker can do that now.');
    await room.cpuPick();
    if (room.phase === 'pick') throw new Error('Could not find a movie on this shelf. Try again or pick one.');
    broadcast(room);
  }));

  socket.on('suggest', guard(async ({ query }) => {
    currentRoom();
    const q = String(query || '').trim().slice(0, 80);
    if (q.length < 2) return { results: [] };
    return { results: await provider.suggest(q) };
  }));

  socket.on('disconnect', () => leaveCurrent());
});

// Countdowns: act on any room whose timer has run out.
setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    if (!room.deadline || now < room.deadline) continue;
    Promise.resolve(room.tick(now)).then(() => broadcast(room), (e) => { console.warn('Timer:', e.message); broadcast(room); });
    broadcast(room);
  }
}, 500).unref();

// Close rooms nobody has touched for 3 hours.
setInterval(() => {
  const cutoff = Date.now() - 3 * 3600e3;
  for (const [code, room] of rooms) {
    if (room.touched < cutoff && room.connected().length === 0) rooms.delete(code);
  }
}, 10 * 60e3).unref();

server.listen(PORT, () => {
  console.log(`Frame Drop running on http://localhost:${PORT} (movies: ${provider.name})`);
});
