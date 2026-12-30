'use strict';
// node test.js : starts a server and checks the rules, including misuse.
// node test.js wss://... : checks a running Cloudflare server instead (SLOW=300 allows for the distance).
const { spawn } = require('child_process');
const WebSocket = require('ws');
const PORT = 18231; const LIVE = process.argv[2]; const URL = LIVE || `ws://127.0.0.1:${PORT}`; const SLOW = Number(process.env.SLOW || 0); let fails = 0;
const ok = (c, what) => { console.log(c ? 'ok  ' : 'FAIL', what); if (!c) fails++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms + SLOW));
async function open(first) {
  const ws = new WebSocket(URL + (first && first.t === 'join' ? '/room/' + encodeURIComponent(first.code) : '/new')); ws.said = []; ws.data = [];
  ws.on('message', (d, bin) => bin ? ws.data.push(d) : ws.said.push(JSON.parse(d)));
  ws.on('error', () => {}); ws.on('close', () => { ws.gone = true; });
  await new Promise((r) => { ws.on('open', r); ws.on('close', r); });
  if (first) { ws.send(typeof first === 'string' ? first : JSON.stringify(first)); await wait(60); }
  return ws;
}
const packet = (to, channel, text) => { const b = Buffer.alloc(5 + text.length); b.writeInt32LE(to, 0); b[4] = channel; b.write(text, 5); return b; };
(async () => {
  const server = LIVE ? null : spawn(process.execPath, [__dirname + '/server.js'], { env: { ...process.env, PORT, MAX_WRONG_CODES: 5, MAX_PER_ADDRESS: 40, MAX_ROOMS: 3, STRICT: 1 }, stdio: 'inherit' });
  if (server) await wait(500);
  const h = await open({ t: 'host', v: 5 }); const code = h.said[0].code;
  ok(/^[BCDFGHJKLMNPQRSTVWXZ]{5}$/.test(code), 'the host gets a five-letter code: ' + code);
  const a = await open({ t: 'join', v: 5, code: code.toLowerCase() + ' ' }); const b = await open({ t: 'join', v: 5, code });
  const A = a.said[0].id, B = b.said[0].id;
  ok(a.said[0].t === 'joined' && B !== A && h.said.filter((m) => m.t === 'peer').length === 2, 'friends join, in small letters too');
  a.send(packet(B, 0, 'hi host')); await wait(60);
  ok(h.data.length === 1 && h.data[0].readInt32LE(0) === A && b.data.length === 0, 'guests reach only the host, and cannot pretend to be someone else');
  h.send(packet(A, 0, 'for a')); h.send(packet(0, 0, 'for all')); h.send(packet(-A, 0, 'not a')); await wait(60);
  ok(a.data.length === 2 && b.data.length === 2 && a.data[0].readInt32LE(0) === 1, 'the host reaches one, all, or all but one');
  ok((await open({ t: 'join', v: 4, code })).said[0].why === 'version', 'a different game version is refused');
  a.send(JSON.stringify({ t: 'kick', id: B })); await wait(60);
  ok(a.gone && !b.gone, 'a guest cannot remove people');
  ok(h.said.some((m) => m.t === 'gone' && m.id === A), 'the host hears that someone left');
  h.send(JSON.stringify({ t: 'kick', id: B })); await wait(60);
  ok(b.gone && b.said.pop().why === 'removed', 'the host can remove people');
  const many = []; for (let i = 0; i < 11; i++) many.push(await open({ t: 'join', v: 5, code }));
  ok(many.every((w) => w.said[0].t === 'joined') && (await open({ t: 'join', v: 5, code })).said[0].why === 'full', 'twelve people fit, a thirteenth does not');
  ok((await open('nonsense')).gone && (await open('[]')).gone && (await open({ t: 'host' })).gone, 'nonsense is disconnected');
  many[0].send(Buffer.alloc(60000)); await wait(80); ok(many[0].gone, 'an oversized message is disconnected');
  for (let i = 0; i < 60 && !many[1].gone; i++) { many[1].send(Buffer.alloc(40000)); await wait(2); } await wait(100);
  ok(many[1].gone && !h.gone, 'flooding disconnects only the flooder');
  // Public rooms
  const list = async (v = 5) => (await (await fetch((process.env.LIST || URL.replace('ws', 'http')) + '/list?v=' + v)).json()).rooms.filter((r) => r.code === code);
  ok((await list()).length === 0, 'a private room is never listed');
  const about = { t: 'info', public: true, name: 'Sami\u0000\n of the very long name', region: 2, game: 'mafia', players: 3, seats: 8, open: true, secret: 'x' };
  h.send(JSON.stringify(about)); await wait(1500);
  let [r] = await list();
  ok(r && r.name === 'Sami of the very' && r.region === 2 && r.game === 'mafia' && r.players === 3 && r.seats === 8 && r.open && !('secret' in r), 'a public room is listed, cleaned: ' + JSON.stringify(r));
  ok((await list(4)).length === 0, 'only for the same game version');
  many[2].send(JSON.stringify({ ...about, name: 'fake' })); await wait(1500);
  ok(many[2].gone && (await list())[0].name === 'Sami of the very', 'guests cannot change the listing');
  h.send(JSON.stringify({ t: 'info', public: true, name: 5, region: -9, game: '<b>', players: 1e9, seats: 'x' })); await wait(1500);
  [r] = await list(); ok(r.region === 0 && r.game === '' && r.players === 1 && r.seats === 2 && r.open === false, 'nonsense is put right');
  h.send(JSON.stringify({ ...about, public: false })); await wait(1500);
  ok((await list()).length === 0, 'and it can become private again');
  h.send(JSON.stringify(about)); await wait(1500);
  ok((await list()).length === 1, 'public again');
  h.send(JSON.stringify({ t: 'ban', id: many[3].said[0].id })); h.send(JSON.stringify({ t: 'kick', id: many[3].said[0].id })); await wait(100);
  if (!process.env.MOVING) ok((await open({ t: 'join', v: 5, code })).said[0].why === 'removed', 'someone removed from a public room cannot come straight back');
  h.close(); await wait(1200);
  ok((await list()).length === 0, 'the listing goes when the room closes');
  ok(many.slice(4).every((w) => w.gone && w.said.pop().why === 'host_left'), 'the room closes when the host leaves');
  let last; for (let i = 0; i < (LIVE ? 30 : 7); i++) last = await open({ t: 'join', v: 5, code: 'ZZZZZ' });
  ok(last.said[0].why === 'slow_down', 'guessing codes is stopped');
  if (server) {
  const hs = []; for (let i = 0; i < 4; i++) hs.push(await open({ t: 'host', v: 5 }));
  ok(hs[2].said[0].t === 'room' && hs[3].said[0].why === 'busy', 'the server has a limit of rooms');
  server.kill('SIGTERM'); await wait(300);
  }
  console.log(fails ? `${fails} FAILED` : 'SERVER ALL PASSED'); process.exit(fails ? 1 : 0);
})();
