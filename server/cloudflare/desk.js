// Reports about players, and the private page where the owner of the game reads them.
// Addresses are never stored: a report only keeps a scrambled number, which is the same each time the same
// connection is reported. Reports are deleted after 90 days.
import { DurableObject } from 'cloudflare:workers';

const DAY = 86400000;
const KEEP = 90 * DAY;
const MOST = 1000;
const REASONS = ['insults', 'harassment', 'hate', 'name', 'cheating', 'other'];
const tidy = (x, most) => String(typeof x === 'string' ? x : '').replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' ').trim().slice(0, most);
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');

export class Desk extends DurableObject {
  async scrambled(address) {
    if (!this.key) {
      let salt = await this.ctx.storage.get('salt');
      if (!salt) await this.ctx.storage.put('salt', salt = hex(crypto.getRandomValues(new Uint8Array(32))));
      this.key = await crypto.subtle.importKey('raw', new TextEncoder().encode(salt), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    }
    return hex(await crypto.subtle.sign('HMAC', this.key, new TextEncoder().encode(address))).slice(0, 16);
  }

  // Wakes up by itself once a day while anything is kept, so old reports go even if nobody opens the page.
  async alarm() {
    await this.everything(); // cleans, and plans the next time if something is left
  }

  async wakeLater() {
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + DAY);
  }

  async isBlocked(address) {
    const b = await this.ctx.storage.get(`block:${await this.scrambled(address)}`);
    return !!b && b.until > Date.now();
  }

  async add(m, where) {
    if (!REASONS.includes(m.reason)) return false;
    const about = await this.scrambled(where.about);
    const by = await this.scrambled(where.by);
    const old = await this.reports();
    if (old.some((r) => r.about === about && r.by === by && r.code === where.code)) return true; // already have it
    for (const r of old.slice(MOST - 1)) await this.ctx.storage.delete(r.key);
    const t = Date.now();
    await this.ctx.storage.put(`report:${t}-${hex(crypto.getRandomValues(new Uint8Array(4)))}`, {
      t, about, by, code: where.code, game: where.game, public: where.public, reason: m.reason,
      name: tidy(m.name, 16) || '?', byName: tidy(m.by, 16) || '?', note: tidy(m.note, 300),
      said: (Array.isArray(m.said) ? m.said : []).slice(-6).map((s) => tidy(s, 160)).filter(Boolean),
    });
    await this.wakeLater();
    return true;
  }

  // Newest first. Old ones are thrown away here.
  async reports() {
    const out = [];
    for (const [key, r] of await this.ctx.storage.list({ prefix: 'report:', reverse: true })) {
      if (Date.now() - r.t > KEEP) await this.ctx.storage.delete(key);
      else out.push({ key, ...r });
    }
    return out;
  }

  async everything() {
    const blocks = [];
    for (const [key, b] of await this.ctx.storage.list({ prefix: 'block:' })) {
      if (b.until < Date.now()) await this.ctx.storage.delete(key);
      else blocks.push({ about: key.slice(6), ...b });
    }
    const reports = await this.reports();
    if (reports.length || blocks.length) await this.wakeLater();
    return { reports, blocks };
  }

  async act(a) {
    const about = /^[0-9a-f]{16}$/.test(a.about) ? a.about : '';
    if (a.do === 'block' && about) await this.ctx.storage.put(`block:${about}`, { name: tidy(a.name, 16), until: Date.now() + Math.min(Math.max(Number(a.days) || 30, 1), 365) * DAY });
    else if (a.do === 'unblock' && about) await this.ctx.storage.delete(`block:${about}`);
    else if (a.do === 'dismiss' && /^report:[0-9]+-[0-9a-f]{8}$/.test(a.key)) await this.ctx.storage.delete(a.key);
    else return false;
    if (a.do === 'block') await this.wakeLater();
    return true;
  }
}

async function same(a, b) {
  const [x, y] = await Promise.all([a, b].map((s) => crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))));
  return crypto.subtle.timingSafeEqual(x, y);
}

export async function reportsPage(request, env, path, gate) {
  const headers = { 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex' };
  if (!env.REPORTS_PASSWORD) return new Response('Reports are not set up yet.\n', { status: 404, headers });
  if (path === '/reports') {
    return new Response(PAGE, { headers: { ...headers, 'content-type': 'text/html; charset=utf-8',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'" } });
  }
  if (path !== '/reports/data') return new Response('Not found\n', { status: 404, headers });
  const json = (x, status = 200) => new Response(JSON.stringify(x), { status, headers: { ...headers, 'content-type': 'application/json' } });
  const given = (request.headers.get('authorization') || '').replace(/^Bearer /, '');
  if (await gate.isFull('admin', 10)) return json({ error: 'wait' }, 429); // too many wrong ones: now even the right one has to wait
  let said = '';
  try { said = decodeURIComponent(given); } catch { /* nonsense is just a wrong password */ }
  if (!(await same(said, env.REPORTS_PASSWORD))) {
    await gate.allows('admin', 10);
    return json({ error: 'wrong' }, 401);
  }
  const desk = env.DESK.get(env.DESK.idFromName('desk'));
  if (request.method === 'POST') {
    const a = await request.json().catch(() => null);
    if (!a || !(await desk.act(a))) return json({ error: 'bad' }, 400);
  }
  return json(await desk.everything());
}

const PAGE = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Ahwa Nights reports</title>
<style>body{margin:0;background:#1c0f0a;color:#f3e4c4;font:17px/1.5 system-ui,sans-serif}main{max-width:760px;margin:auto;padding:24px 16px 60px}h1{color:#e7b75a;margin:0 0 4px}h2{margin:32px 0 8px;font-size:20px}
.card{background:#2c1810;border-radius:14px;padding:14px 16px;margin:12px 0}.top{display:flex;flex-wrap:wrap;gap:4px 12px;align-items:baseline}.top b{font-size:20px}.tag{background:#b8322a;border-radius:8px;padding:1px 9px;font-size:14px}.dim{color:#bfa98a;font-size:14px}
blockquote{margin:8px 0;padding:6px 12px;border-left:3px solid #e7b75a;overflow-wrap:anywhere}button{font:inherit;border:0;border-radius:10px;padding:9px 16px;margin:8px 8px 0 0;background:#1f6b60;color:#fff;cursor:pointer}button.red{background:#b8322a}
input{font:inherit;padding:10px 12px;border-radius:10px;border:0;width:min(320px,100%);box-sizing:border-box}</style><main><h1>Ahwa Nights reports</h1><div id="app"></div></main><script>
const app=document.getElementById('app');let pass=sessionStorage.getItem('p')||'';
const el=(tag,text,cls)=>{const e=document.createElement(tag);if(text!==undefined)e.textContent=text;if(cls)e.className=cls;return e};
const WHY={insults:'Insults',harassment:'Harassment',hate:'Hate speech',name:'Offensive name',cheating:'Cheating',other:'Something else'};
async function call(body){const r=await fetch('/reports/data',{method:body?'POST':'GET',headers:{authorization:'Bearer '+encodeURIComponent(pass)},body:body&&JSON.stringify(body)});
 if(r.status===401||r.status===429){sessionStorage.removeItem('p');return login(r.status===429?'Too many tries. Wait a minute.':pass?'Wrong password.':'')}if(!r.ok)return alert('That did not work. Try again.');sessionStorage.setItem('p',pass);show(await r.json())}
function login(note){app.replaceChildren();const f=el('form'),i=el('input');i.type='password';i.placeholder='Password';i.autocomplete='current-password';const b=el('button','Open');f.append(el('p',note||'Enter your reports password.'),i,el('br'),b);f.onsubmit=e=>{e.preventDefault();pass=i.value;call()};app.append(f);i.focus()}
function show(d){app.replaceChildren();const count={};for(const r of d.reports)count[r.about]=(count[r.about]||0)+1;const blocked=new Set(d.blocks.map(b=>b.about));
 app.append(el('p',d.reports.length?d.reports.length+' report'+(d.reports.length>1?'s':'')+', newest first. They are deleted after 90 days.':'No reports. All is calm at the coffeehouse.','dim'));
 for(const r of d.reports){const c=el('div',undefined,'card'),t=el('div',undefined,'top');t.append(el('b',r.name),el('span',WHY[r.reason]||r.reason,'tag'));if(count[r.about]>1)t.append(el('span','Reported '+count[r.about]+' times'));if(blocked.has(r.about))t.append(el('span','Blocked'));c.append(t);
  c.append(el('div','By '+r.byName+' · '+new Date(r.t).toLocaleString()+' · '+(r.public?'public':'private')+' lobby '+r.code+(r.game?' · '+r.game:''),'dim'));if(r.note)c.append(el('blockquote',r.note));
  if(r.said.length){c.append(el('div','Their last text messages, as sent by the person who reported them:','dim'));for(const s of r.said)c.append(el('blockquote',s))}
  if(!blocked.has(r.about)){const b=el('button','Block from public lobbies for 30 days','red');b.onclick=()=>confirm('Block '+r.name+' for 30 days?')&&call({do:'block',about:r.about,name:r.name,days:30});c.append(b)}
  const x=el('button','Delete report');x.onclick=()=>call({do:'dismiss',key:r.key});c.append(x);app.append(c)}
 if(d.blocks.length){app.append(el('h2','Blocked players'));for(const b of d.blocks){const c=el('div',undefined,'card');c.append(el('b',b.name),el('div','Until '+new Date(b.until).toLocaleDateString(),'dim'));const u=el('button','Unblock');u.onclick=()=>call({do:'unblock',about:b.about});c.append(u);app.append(c)}}
 const again=el('button','Refresh');again.onclick=()=>call();app.append(again)}
pass?call():login();</script></html>`;
