// Browser side of the site: pulls Sleeper directly and recalculates with the same code as the build.
import { compute } from './compute.mjs';

const API = 'https://api.sleeper.app/v1', API2 = 'https://api.sleeper.com';
const MIN = 60e3, cache = new Map();
const here = f => new URL(f, import.meta.url);
let week = 0, cfg = null, useProxy = false;

// How long a response may be reused. Anything that can change during a game is always fetched again.
function ttl(url) {
  if (/\/state\/|\/schedule\//.test(url)) return 0;
  if (/\/projections\//.test(url)) return 5 * MIN;
  if (/\/players\/nfl$/.test(url)) return 60 * MIN;
  const m = url.match(/\/(matchups|transactions)\/(\d+)$/) || url.match(/\/(stats)\/nfl\/regular\/\d+\/(\d+)$/);
  if (m) {
    const w = Number(m[2]);
    if (w >= week) return m[1] === 'transactions' ? 5 * MIN : 0;
    return w === week - 1 ? 2 * MIN : 30 * MIN;   // last week can still get stat corrections
  }
  return /\/rosters$/.test(url) ? MIN : 60 * MIN;
}

async function json(url) {
  const r = await fetch(url, { cache: 'no-store' });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.json();
}

// Ask Sleeper directly; if the browser is not allowed to, go through this site's own /sl rewrite (Vercel only).
async function fromSleeper(url) {
  const proxied = url.replace(API2, '/sl2').replace(API, '/sl');
  if (useProxy) return json(proxied);
  try { return await json(url); }
  catch (e) {
    if (!(e instanceof TypeError) || location.hostname.endsWith('github.io')) throw e;
    const r = await json(proxied); useProxy = true; return r;
  }
}

function get(url) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.p;
  const p = url.endsWith('/players/nfl') ? json(here('./players.json')) : fromSleeper(url);
  const entry = { at: Date.now(), ttl: Math.max(ttl(url), 20e3), p };   // 20 s also covers the warm-up below
  cache.set(url, entry);
  p.catch(() => cache.delete(url));
  return p;
}

// Fetch everything the calculation will ask for, several at a time, so it does not wait on one request after another.
async function warm() {
  const state = await get(`${API}/state/nfl`);
  week = Number(state.week) || 1;
  const last = state.season_type === 'regular' ? Math.min(week, 18) : 18;
  const urls = [`${API}/players/nfl`];
  for (const L of cfg.leagues) {
    const base = `${API}/league/${L.id}`;
    urls.push(base, `${base}/users`, `${base}/rosters`);
    for (let w = 1; w <= last; w++) urls.push(`${base}/matchups/${w}`);
    for (let w = cfg.toc.startWeek; w <= Math.min(last, cfg.toc.finalWeek); w++) urls.push(`${base}/transactions/${w}`);
  }
  for (let w = cfg.toc.startWeek; w <= Math.min(last, cfg.toc.finalWeek); w++) urls.push(`${API}/stats/nfl/regular/${cfg.season}/${w}`);
  let i = 0;
  await Promise.all(Array.from({ length: 8 }, async () => { while (i < urls.length) await get(urls[i++]).catch(() => {}); }));
}

// Returns { data, gamesOn }. maxMissing: how many optional endpoints the server build also could not load.
export async function liveData(maxMissing = 0) {
  cfg = cfg || await json(here('./config.json'));
  await warm();
  const { data, raw } = await compute(cfg, { get, api: API, api2: API2 });
  // A partly failed pull would show wrong scores; keep the previous numbers instead.
  if (data.meta.missingEndpoints.length > maxMissing) throw new Error('incomplete pull: ' + data.meta.missingEndpoints.join(', '));
  const gamesOn = !!(raw.live && raw.live.schedule.some(g => g.status === 'in_game'));
  return { data, gamesOn };
}
