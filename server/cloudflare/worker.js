// Room codes for Ahwa Nights, for Cloudflare. It speaks the same language as ../server.js, but every
// room is its own small object, found by its code: /new opens a room and /room/CODE joins one.
// Messages are passed on without being looked at. The list of public rooms is
// stored while they are open, and reports about players for 90 days (see desk.js).
import { DurableObject } from 'cloudflare:workers';
import { Desk, reportsPage } from './desk.js';
import { PRIVACY } from './privacy.js';

export { Desk };

const LETTERS = 'BCDFGHJKLMNPQRSTVWXZ'; // no vowels or look-alikes, so codes never spell words
const PLAYERS = 12;
const MESSAGE = 48 * 1024;
const GUEST_RATE = 96 * 1024; // bytes a second, with a burst of four seconds
const HOST_RATE = 1200 * 1024;
const ROOM_HOURS = 12;

function newCode() {
  let code = '';
  while (code.length < 5) {
    const [n] = crypto.getRandomValues(new Uint8Array(1));
    if (n < 240) code += LETTERS[n % 20];
  }
  return code;
}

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

const say = (ws, message) => { try { ws.send(JSON.stringify(message)); } catch { /* already gone */ } };
const refuse = (ws, why) => { say(ws, { t: 'error', why }); try { ws.close(4000, why); } catch { /* already gone */ } };

function socket(setUp) {
  const [theirs, ours] = Object.values(new WebSocketPair());
  ours.binaryType = 'arraybuffer';
  ours.accept();
  setUp(ours);
  return new Response(null, { status: 101, webSocket: theirs });
}

// One home can hold a whole block of the newer, longer addresses, so those are counted by their first half.
function addressOf(request) {
  const ip = request.headers.get('CF-Connecting-IP') || 'local';
  return ip.includes(':') ? ip.split(':').slice(0, 4).join(':') : ip;
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === '/health') return new Response('ok\n');
    if (path === '/privacy') {
      return new Response(PRIVACY, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=3600', 'x-frame-options': 'DENY',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'" } });
    }
    if (path === '/list') {
      const gate = env.GATES.get(env.GATES.idFromName(addressOf(request)));
      const headers = { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'cache-control': 'no-store' };
      if (!(await gate.allows('list', 60))) return new Response('{"error":"slow_down"}', { status: 429, headers });
      const rooms = await env.LISTS.get(env.LISTS.idFromName('public')).list(Number(new URL(request.url).searchParams.get('v')));
      return new Response(JSON.stringify({ rooms }), { headers });
    }
    if (path === '/reports' || path.startsWith('/reports/')) return reportsPage(request, env, path, env.GATES.get(env.GATES.idFromName(addressOf(request))));
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('Ahwa Nights room server\n', { status: 404 });
    const gate = env.GATES.get(env.GATES.idFromName(addressOf(request)));
    const from = new Headers(request.headers);
    from.set('x-player-address', addressOf(request)); // so that someone removed from a public room can't come straight back
    from.set('x-player-blocked', (await env.DESK.get(env.DESK.idFromName('desk')).isBlocked(addressOf(request))) ? '1' : '');
    request = new Request(request, { headers: from });
    if (path === '/new') {
      if (!(await gate.allows('host', 10))) return socket((ws) => refuse(ws, 'slow_down'));
      for (let i = 0; i < 5; i++) {
        const code = newCode();
        const answer = await env.ROOMS.get(env.ROOMS.idFromName(code)).fetch(new Request(`https://room/new/${code}`, request));
        if (answer.status !== 409) return answer; // 409: that code is taken, so draw another
      }
      return socket((ws) => refuse(ws, 'busy'));
    }
    if (!(await gate.allows('join', 30))) return socket((ws) => refuse(ws, 'slow_down'));
    const code = decodeURIComponent(path.slice('/room/'.length)).trim().toUpperCase();
    if (!path.startsWith('/room/') || !/^[A-Z]{5}$/.test(code)) return socket((ws) => refuse(ws, 'no_room'));
    return env.ROOMS.get(env.ROOMS.idFromName(code)).fetch(new Request(`https://room/join/${code}`, request));
  },
};

// Counts how often one player address knocked in the last minute, so nobody can guess codes or open
// rooms without end. It only lives in memory, and forgets the address when things are quiet.
export class Gate extends DurableObject {
  knocks = { host: [], join: [], list: [], admin: [], report: [] };

  allows(what, limit, within = 60000) {
    const now = Date.now();
    const recent = this.knocks[what] = this.knocks[what].filter((t) => now - t < within);
    if (recent.length >= limit) return false;
    recent.push(now);
    return true;
  }

  isFull(what, limit) { return this.knocks[what].filter((t) => Date.now() - t < 60000).length >= limit; }
}

// The public rooms. Each room tells it about changes, and again every two minutes.
export class List extends DurableObject {
  async put(code, entry) { await this.ctx.storage.put(code, { ...entry, t: Date.now() }); }

  async remove(code) { await this.ctx.storage.delete(code); }

  async list(version) {
    const out = [];
    for (const [code, r] of await this.ctx.storage.list({ limit: 500 })) {
      if (Date.now() - r.t > 300000) await this.ctx.storage.delete(code); // its room ended without a goodbye
      else if (r.v === version && out.length < 200) {
        const { t, v, ...entry } = r;
        out.push({ code, ...entry });
      }
    }
    return out;
  }
}

export class Room extends DurableObject {
  host = null; // {ws, id, budget, since, heard}
  guests = new Map();
  version = 0;
  open = false;
  code = '';
  info = null;
  listed = false;
  banned = new Set();
  known = new Map(); // player number -> address, also for a while after they leave

  async fetch(request) {
    const [, what, code] = new URL(request.url).pathname.split('/');
    if (what === 'new') {
      if (this.host) return new Response(null, { status: 409 });
      return socket((ws) => this.welcomeHost(ws, code, request.headers));
    }
    return socket((ws) => this.welcomeGuest(ws, request.headers));
  }

  welcomeHost(ws, code, headers) {
    this.known = new Map([[1, headers.get('x-player-address')]]);
    this.hostBlocked = !!headers.get('x-player-blocked');
    this.code = code;
    this.info = null;
    this.banned = new Set();
    let beats = 0;
    const me = this.host = this.listen(ws, 1, (m) => {
      if (m.t !== 'host' || !Number.isInteger(m.v)) return false;
      this.version = m.v;
      this.open = true;
      say(ws, { t: 'room', code, reports: true });
      return true;
    });
    const born = Date.now();
    this.beat = setInterval(() => {
      if (Date.now() - born > ROOM_HOURS * 3600000) return this.drop(me, 'expired');
      if (++beats % 6 === 0) this.publish();
      for (const p of [me, ...this.guests.values()]) {
        if (Date.now() - p.heard > 75000) this.drop(p, 'lost');
        else say(p.ws, { t: 'ping' }); // the game answers, which also keeps the line open
      }
    }, 20000);
  }

  // Changes are gathered for a moment, so that a busy lobby doesn't write to the list all the time.
  soon() {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.publish(); }, 1000);
  }

  publish() {
    const list = this.env.LISTS.get(this.env.LISTS.idFromName('public'));
    if (this.host && this.info?.public) {
      const { public: _, ...entry } = this.info;
      this.listed = true;
      this.ctx.waitUntil(list.put(this.code, { ...entry, v: this.version }));
    } else if (this.listed) {
      this.listed = false;
      this.ctx.waitUntil(list.remove(this.code));
    }
  }

  welcomeGuest(ws, headers) {
    const address = headers.get('x-player-address');
    if (!this.open) return refuse(ws, 'no_room');
    if (this.banned.has(address)) return refuse(ws, 'removed');
    if (this.info?.public && headers.get('x-player-blocked')) return refuse(ws, 'blocked');
    const me = this.listen(ws, 0, (m) => {
      if (m.t !== 'join' || !Number.isInteger(m.v)) return false;
      let why = '';
      if (!this.open) why = 'no_room';
      else if (this.version !== m.v) why = 'version';
      else if (this.guests.size >= PLAYERS - 1) why = 'full';
      if (why) { refuse(ws, why); return true; }
      do me.id = 2 + (crypto.getRandomValues(new Uint32Array(1))[0] % 0x7ffffff0); while (this.guests.has(me.id));
      this.guests.set(me.id, me);
      say(ws, { t: 'joined', id: me.id, reports: true });
      this.known.set(me.id, address);
      if (this.known.size > 60) this.known.delete([...this.known.keys()][1]);
      say(this.host.ws, { t: 'peer', id: me.id });
      return true;
    });
    me.address = address;
  }

  listen(ws, id, hello) {
    const me = { ws, id, greeted: false, gone: false, budget: GUEST_RATE * 4, since: Date.now(), heard: Date.now() };
    const patience = setTimeout(() => { if (!me.greeted) this.drop(me, 'lost'); }, 8000); // connect, then say something
    ws.addEventListener('message', ({ data }) => {
      if (me.gone) return;
      const now = Date.now();
      const size = typeof data === 'string' ? data.length : data.byteLength;
      const rate = me.id === 1 ? HOST_RATE : GUEST_RATE;
      me.budget = Math.min(rate * 4, me.budget + (now - me.since) / 1000 * rate) - size - 32;
      me.since = me.heard = now;
      if (size > MESSAGE || me.budget < 0) return this.drop(me, 'lost'); // far more than the game ever sends
      if (typeof data !== 'string') return me.greeted ? this.relay(me, data) : this.drop(me, 'lost');
      let m;
      try { m = JSON.parse(data); } catch { m = null; }
      if (!m || typeof m !== 'object') return this.drop(me, 'lost');
      if (!me.greeted) {
        me.greeted = hello(m);
        if (!me.greeted) this.drop(me, 'lost');
      } else if (m.t === 'kick' && me.id === 1) {
        const guest = this.guests.get(m.id);
        if (guest) this.drop(guest, 'removed');
      } else if (m.t === 'ban' && me.id === 1) { // can't come straight back
        const guest = this.guests.get(m.id);
        if (guest) this.banned.add(guest.address);
      } else if (m.t === 'info' && me.id === 1) {
        this.info = cleanInfo(m);
        if (this.info.public && this.hostBlocked) return this.drop(me, 'blocked');
        this.soon();
      } else if (m.t === 'report') {
        this.report(me, m);
      } else if (m.t !== 'pong') this.drop(me, 'lost');
    });
    const end = () => { clearTimeout(patience); this.drop(me, ''); };
    ws.addEventListener('close', end);
    ws.addEventListener('error', end);
    return me;
  }

  // The game says who (by player number) and why; the server adds the address, which can't be faked.
  async report(me, m) {
    const about = this.known.get(m.id);
    let ok = false;
    if (about !== undefined && m.id !== me.id) {
      const by = this.known.get(me.id);
      const gate = this.env.GATES.get(this.env.GATES.idFromName(by));
      if (await gate.allows('report', 6, 3600000)) {
        ok = await this.env.DESK.get(this.env.DESK.idFromName('desk')).add(m, { about, by, code: this.code, game: this.info?.game || '', public: !!this.info?.public });
      }
    }
    say(me.ws, { t: 'reported', ok });
  }

  // Data messages: 4 bytes for the player it is for, 1 byte for the channel, then the content.
  relay(me, data) {
    if (data.byteLength < 6) return;
    const view = new DataView(data);
    const to = view.getInt32(0, true);
    view.setInt32(0, me.id, true); // whoever receives it sees who really sent it
    if (me.id !== 1) {
      if (this.guests.get(me.id) === me) this.pass(this.host, data); // guests can only reach the host
    } else if (to > 1) this.pass(this.guests.get(to), data);
    else for (const guest of this.guests.values()) if (guest.id !== -to) this.pass(guest, data); // 0 is everyone, -5 everyone but 5
  }

  pass(to, data) {
    if (!to) return;
    try { to.ws.send(data); } catch { this.drop(to, ''); }
  }

  drop(me, why) {
    if (me.gone) return;
    me.gone = true;
    if (why) refuse(me.ws, why); else try { me.ws.close(1000, ''); } catch { /* already gone */ }
    if (me === this.host) {
      clearInterval(this.beat);
      this.host = null;
      this.open = false;
      this.publish();
      for (const guest of [...this.guests.values()]) this.drop(guest, 'host_left');
    } else if (this.guests.get(me.id) === me) {
      this.guests.delete(me.id);
      if (this.host) say(this.host.ws, { t: 'gone', id: me.id });
    }
  }
}
