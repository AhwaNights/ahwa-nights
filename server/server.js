'use strict';
// Room codes for Ahwa Nights. One player hosts and gets a code; friends join with it.
// The server only passes messages between a host and their guests. It keeps everything in
// memory, writes nothing to disk, and never looks inside the messages.
const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const env = (name, normal) => Number(process.env[name] || normal);
const LIMITS = {
  port: env('PORT', 8080),
  rooms: env('MAX_ROOMS', 500),
  players: 12,
  perAddress: env('MAX_PER_ADDRESS', 24), // open connections from one internet address
  wrongCodes: env('MAX_WRONG_CODES', 12), // a minute, so nobody can guess their way in
  roomHours: env('MAX_ROOM_HOURS', 12),
  message: 48 * 1024,
  guestRate: 96 * 1024, // bytes a second, with a burst of four seconds
  hostRate: 1200 * 1024,
  backlog: 1024 * 1024, // a player this far behind is disconnected
  voiceBacklog: 48 * 1024, // skip voice for players who are falling behind
};
// Letters that can't be mistaken for each other, and no vowels, so codes never spell words.
const LETTERS = 'BCDFGHJKLMNPQRSTVWXZ';
const DROPPABLE = 0x80; // set on the channel byte of messages that may be skipped, such as voice

const rooms = new Map(); // code -> {code, version, host, guests: Map(id -> socket), born}
const addresses = new Map(); // internet address -> {open, wrong: [times]}

// What a host may say about a public room. Everything is checked, because strangers will read it.
function cleanInfo(m) {
  const whole = (x, lo, hi) => (Number.isInteger(x) && x >= lo && x <= hi ? x : lo);
  return {
    public: m.public === true,
    name: String(m.name || '').replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '').trim().slice(0, 16),
    region: whole(m.region, 0, 20),
    game: /^[a-z]{1,16}$/.test(m.game) ? m.game : '',
    players: whole(m.players, 1, 12),
    seats: whole(m.seats, 2, 12),
    open: m.open === true,
  };
}

const say = (ws, message) => { if (ws.readyState === 1) ws.send(JSON.stringify(message)); };
const refuse = (ws, why) => { say(ws, { t: 'error', why }); ws.close(4000, why); };

function newCode() {
  for (;;) {
    let code = '';
    for (let i = 0; i < 5; i++) code += LETTERS[crypto.randomInt(LETTERS.length)];
    if (!rooms.has(code)) return code;
  }
}

function addressOf(req) {
  // Hosting services put a proxy in front and pass the player's address in a header whose name
  // depends on the service. Only name one that the service itself sets: players can fake others.
  const header = process.env.ADDRESS_HEADER && req.headers[process.env.ADDRESS_HEADER.toLowerCase()];
  if (header) return String(header).split(',')[0].trim();
  return req.socket.remoteAddress || '';
}

// Without that header everyone seems to come from the proxy, so limits per address can't be used.
const shared = (address) => !process.env.ADDRESS_HEADER && !process.env.STRICT && /^(::ffff:)?(10\.|127\.|192\.168\.|100\.|172\.(1[6-9]|2\d|3[01])\.)|^::1$|^f[cd]/.test(address);

function closeRoom(room, why) {
  if (rooms.get(room.code) !== room) return;
  rooms.delete(room.code);
  for (const guest of room.guests.values()) refuse(guest, why);
}

function host(ws, m) {
  if (rooms.size >= LIMITS.rooms) return refuse(ws, 'busy');
  const room = { code: newCode(), version: m.v, host: ws, guests: new Map(), born: Date.now(), info: null, banned: new Set() };
  rooms.set(room.code, room);
  ws.room = room;
  ws.id = 1;
  say(ws, { t: 'room', code: room.code });
}

function join(ws, m) {
  const now = Date.now();
  const from = ws.from;
  from.wrong = from.wrong.filter((t) => now - t < 60000);
  if (from.wrong.length >= LIMITS.wrongCodes * (from.shared ? 20 : 1)) return refuse(ws, 'slow_down');
  const room = typeof m.code === 'string' ? rooms.get(m.code.trim().toUpperCase()) : undefined;
  if (!room) {
    from.wrong.push(now);
    return refuse(ws, 'no_room');
  }
  if (room.banned.has(ws.address)) return refuse(ws, 'removed');
  if (room.version !== m.v) return refuse(ws, 'version');
  if (room.guests.size >= LIMITS.players - 1) return refuse(ws, 'full');
  let id;
  do id = crypto.randomInt(2, 0x7fffffff); while (room.guests.has(id));
  room.guests.set(id, ws);
  ws.room = room;
  ws.id = id;
  say(ws, { t: 'joined', id });
  say(room.host, { t: 'peer', id });
}

function pass(to, from, data) {
  if (!to || to.readyState !== 1) return;
  if (to.bufferedAmount > LIMITS.backlog) return to.terminate();
  if ((data[4] & DROPPABLE) && to.bufferedAmount > LIMITS.voiceBacklog) return;
  const out = Buffer.from(data);
  out.writeInt32LE(from, 0); // whoever receives it sees who really sent it
  to.send(out);
}

// Data messages: 4 bytes for the player it is for, 1 byte for the channel, then the content.
function relay(ws, data) {
  const room = ws.room;
  if (!room || data.length < 6) return;
  if (ws.id !== 1) return pass(room.host, ws.id, data); // guests can only reach the host
  const to = data.readInt32LE(0);
  if (to > 1) return pass(room.guests.get(to), 1, data);
  for (const [id, guest] of room.guests) if (id !== -to) pass(guest, 1, data); // 0 is everyone, -5 everyone but 5
}

function leave(ws) {
  const room = ws.room;
  if (!room) return;
  ws.room = null;
  if (ws.id === 1) return closeRoom(room, 'host_left');
  if (room.guests.get(ws.id) === ws) {
    room.guests.delete(ws.id);
    say(room.host, { t: 'gone', id: ws.id });
  }
}

const web = http.createServer((req, res) => {
  if (req.url.startsWith('/list')) {
    const v = Number(new URL(req.url, 'http://x').searchParams.get('v'));
    const open = [...rooms.values()].filter((r) => r.info && r.info.public && r.version === v).slice(0, 200);
    res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'cache-control': 'no-store' });
    return res.end(JSON.stringify({ rooms: open.map((r) => { const { public: _, ...entry } = r.info; return { code: r.code, ...entry }; }) }));
  }
  const ok = req.url === '/health';
  res.writeHead(ok ? 200 : 404, { 'content-type': 'text/plain' });
  res.end(ok ? `ok ${rooms.size} rooms\n` : 'Ahwa Nights room server\n');
});

const wss = new WebSocketServer({ server: web, maxPayload: LIMITS.message, perMessageDeflate: false });
wss.on('connection', (ws, req) => {
  const address = addressOf(req);
  if (!addresses.has(address)) addresses.set(address, { open: 0, wrong: [] });
  ws.address = address;
  ws.from = addresses.get(address);
  ws.from.open++;
  ws.alive = true;
  ws.on('error', () => {});
  ws.on('pong', () => { ws.alive = true; });
  ws.on('close', () => { ws.from.open--; leave(ws); });
  ws.from.shared = shared(address);
  if (ws.from.open > LIMITS.perAddress && !ws.from.shared) return refuse(ws, 'busy');
  const patience = setTimeout(() => { if (!ws.room) ws.terminate(); }, 8000); // connect, then say something
  ws.on('close', () => clearTimeout(patience));
  ws.budget = LIMITS.guestRate * 4;
  ws.since = Date.now();
  ws.on('message', (data, binary) => {
    const rate = ws.id === 1 ? LIMITS.hostRate : LIMITS.guestRate;
    const now = Date.now();
    ws.budget = Math.min(rate * 4, ws.budget + (now - ws.since) / 1000 * rate) - data.length - 32;
    ws.since = now;
    if (ws.budget < 0) return ws.terminate(); // far more than the game ever sends
    if (binary) return relay(ws, data);
    let m;
    try { m = JSON.parse(data.toString()); } catch { return ws.terminate(); }
    if (!m || typeof m !== 'object') return ws.terminate();
    if (!ws.room && Number.isInteger(m.v) && m.t === 'host') return host(ws, m);
    if (!ws.room && Number.isInteger(m.v) && m.t === 'join') return join(ws, m);
    if (ws.room && ws.id === 1 && m.t === 'kick') {
      const guest = ws.room.guests.get(m.id);
      if (guest) refuse(guest, 'removed');
      return;
    }
    if (ws.room && ws.id === 1 && m.t === 'ban') { // can't come straight back
      const guest = ws.room.guests.get(m.id);
      if (guest) ws.room.banned.add(guest.address);
      return;
    }
    if (ws.room && ws.id === 1 && m.t === 'info') { ws.room.info = cleanInfo(m); return; }
    if (ws.room && m.t === 'pong') return;
    if (ws.room && m.t === 'report') return say(ws, { t: 'reported', ok: false }); // only the Cloudflare server keeps reports
    ws.terminate();
  });
});

const beat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false;
    ws.ping();
  }
  const now = Date.now();
  for (const room of rooms.values()) {
    if (now - room.born > LIMITS.roomHours * 3600000) { const h = room.host; closeRoom(room, 'host_left'); refuse(h, 'expired'); }
  }
  for (const [a, info] of addresses) if (info.open <= 0 && !info.wrong.some((t) => now - t < 60000)) addresses.delete(a);
}, 20000);

function stop() {
  clearInterval(beat);
  for (const ws of wss.clients) ws.close(1001, 'restarting');
  wss.close();
  web.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
web.listen(LIMITS.port, () => console.log(`Ahwa Nights room server on port ${LIMITS.port}`));
