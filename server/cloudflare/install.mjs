// Used by the "Room server" workflow: finds the Cloudflare account, gives it a workers.dev name
// if it has none yet, installs the server and checks that it answers.
import { spawnSync } from 'node:child_process';

const API = 'https://api.cloudflare.com/client/v4';
const token = (process.env.CLOUDFLARE_API_TOKEN || '').trim();
const stop = (why) => { console.log(`::error::${why}`); process.exit(1); };

async function call(path, options = {}) {
  const r = await fetch(API + path, { ...options, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } });
  const body = await r.json().catch(() => ({}));
  return { ok: r.ok && body.success, result: body.result, why: (body.errors || []).map((e) => `${e.code} ${e.message}`).join('; ') || `HTTP ${r.status}` };
}

const accounts = await call('/accounts');
if (!accounts.ok) stop(`KEY REFUSED by Cloudflare: ${accounts.why}`);
if (!accounts.result.length) stop('KEY HAS NO ACCOUNT. Make it again and choose your account under Account Resources.');
if (accounts.result.length > 1) stop('KEY HAS SEVERAL ACCOUNTS. Make it again and choose only one under Account Resources.');
const account = accounts.result[0].id;
console.log(`::add-mask::${account}`);

const path = `/accounts/${account}/workers/subdomain`;
let name = (await call(path)).result?.subdomain;
for (const wish of ['ahwanights', 'ahwa-nights', 'ahwanights-game', 'ahwa-nights-game']) {
  if (name) break;
  const made = await call(path, { method: 'PUT', body: JSON.stringify({ subdomain: wish }) });
  if (made.ok) name = made.result.subdomain;
  else console.log(`${wish}: ${made.why}`);
}
if (!name) stop('NO ADDRESS. Open Workers & Pages on Cloudflare once and choose a workers.dev name, then run this again.');

const done = spawnSync('npx', ['wrangler', 'deploy'], { stdio: 'inherit', env: { ...process.env, CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account } });
if (done.status !== 0) stop('INSTALL FAILED. The reason is in the lines above.');

const password = (process.env.REPORTS_PASSWORD || '').trim();
if (password.length >= 10) {
  const set = spawnSync('npx', ['wrangler', 'secret', 'put', 'REPORTS_PASSWORD'], { input: password, stdio: ['pipe', 'inherit', 'inherit'], env: { ...process.env, CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account } });
  if (set.status !== 0) stop('The server is installed, but the reports password could not be saved.');
  console.log('::notice::REPORTS PAGE is on');
} else console.log(password ? '::warning::REPORTS PASSWORD is too short: use at least 10 characters.' : '::notice::NO REPORTS PASSWORD, so the reports page keeps what it had.');

const url = `https://ahwa-rooms.${name}.workers.dev`;
for (let i = 0; i < 24; i++) { // a brand-new address can take a minute or two to start working
  const r = await fetch(`${url}/health`).catch(() => null);
  if (r?.ok && (await r.text()).startsWith('ok')) { console.log(`::notice::SERVER IS LIVE at ${url}`); process.exit(0); }
  await new Promise((r) => setTimeout(r, 5000));
}
stop(`INSTALLED at ${url}, but it doesn't answer yet.`);
