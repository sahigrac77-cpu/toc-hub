// Pulls the six sub-leagues from Sleeper and writes public/data.json for the site,
// plus raw/snapshot.json (every raw response used, for the timestamped archive),
// and public/lib/ (the files the page needs to recalculate live in the browser).
// Run with: node scripts/build-data.mjs     (Node 20+, no dependencies)
import { readFile, writeFile, mkdir, copyFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_RULES } from './toc-scoring.mjs';
import { scoreRoster, r2 } from './toc-core.mjs';
import { compute } from './compute.mjs';
import { parseSheetCsv, reconcileTeam } from './ledger.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const cfg = JSON.parse(await readFile(join(ROOT, 'config.json'), 'utf8'));
const API = process.env.SLEEPER_API || 'https://api.sleeper.app/v1';
const API2 = process.env.SLEEPER_API2 || 'https://api.sleeper.com';
const OUT = process.env.OUT_FILE || join(ROOT, 'public', 'data.json');
const RAW_OUT = process.env.RAW_OUT || join(ROOT, 'raw', 'snapshot.json');

async function get(url, tries = 4) {
  let err;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: { accept: 'application/json' } });
      if (r.ok) return await r.json();
      err = new Error(`${r.status} ${url}`);
    } catch (e) { err = e; }
    await new Promise(res => setTimeout(res, 1000 * (i + 1)));
  }
  throw err;
}
const players = {};   // the Sleeper player list, kept for the slim copy below
const keep = async (url, tries) => {
  const r = await get(url, tries);
  if (url.endsWith('/players/nfl')) Object.assign(players, r);
  return r;
};
const { data, raw, leagues, where, info, statsCache } = await compute(cfg, { get: keep, api: API, api2: API2 });
const { latestWeek: latest, missingEndpoints: missing, generatedAt: fetchedAt } = data.meta;
const { standings, toc, audit } = data;
const liveWeek = data.meta.liveWeek;

let ledgerOut = null;
if (info) {
  // ---- reconcile the commissioner's sheet against the site, player by player ----
  let expected = null;
  try { expected = JSON.parse(await readFile(join(ROOT, 'tests', 'expected.json'), 'utf8')); } catch { /* optional */ }
  if (expected) try {
    const tol = expected.tolerance || 0.01, tabs = [];
    for (const tab of expected.tabs) {
      const sheet = parseSheetCsv(await readFile(join(ROOT, 'tests', tab.file), 'utf8'));
      const tried = [], skipped = [];
      for (const w of tab.weekCandidates) {
        if (!leagues.every(L => L.weeks[w])) continue;
        let stats;
        try { stats = statsCache[w] || (statsCache[w] = await get(`${API}/stats/nfl/regular/${cfg.season}/${w}`, 2)); }
        catch (e) { skipped.push({ week: w, reason: e.message }); continue; }
        const teams = sheet.filter(sr => where[sr.owner]).map(sr => {
          const at = where[sr.owner], m = (at.L.weeks[w] || []).find(x => x.roster_id === at.t.rosterId);
          const sc = scoreRoster((m && m.players) || [], stats, info, DEFAULT_RULES, { season: cfg.season, week: w });
          return { ...reconcileTeam(sr, sc.players, sc.total, sc.lineup), league: at.L.name };
        });
        tried.push({ week: w, sumAbsDelta: r2(teams.reduce((a, t) => a + Math.abs(t.delta), 0)), teams });
      }
      if (!tried.length) { tabs.push({ file: tab.file, gid: tab.gid, error: 'No candidate week could be scored', skipped }); continue; }
      const best = tried.reduce((a, b) => (b.sumAbsDelta < a.sumAbsDelta ? b : a));
      tabs.push({
        file: tab.file, gid: tab.gid, weekMatched: best.week, weeksTried: tried.map(t => ({ week: t.week, sumAbsDelta: t.sumAbsDelta })), skipped,
        teams: best.teams.length, exact: best.teams.filter(t => Math.abs(t.delta) <= tol).length,
        maxAbsDelta: r2(Math.max(...best.teams.map(t => Math.abs(t.delta)))), detail: best.teams
      });
    }
    ledgerOut = { generatedAt: fetchedAt, tolerance: tol, tabs };
  } catch (e) { console.warn('Sheet reconciliation skipped:', e.message); ledgerOut = { generatedAt: fetchedAt, error: String(e.message), tabs: [] }; }
}

let external = null;
try { external = JSON.parse(await readFile(join(ROOT, 'tests', 'external-checks.json'), 'utf8')); } catch { /* optional */ }
data.external = external;
data.ledger = ledgerOut && { generatedAt: ledgerOut.generatedAt, tolerance: ledgerOut.tolerance, tabs: ledgerOut.tabs.map(({ detail, ...t }) => t) };

// ---- files for live recalculation in the browser ----
const LIB = join(dirname(OUT), 'lib');
await mkdir(join(LIB, 'audit'), { recursive: true });
for (const f of ['compute.mjs', 'live.mjs', 'toc-core.mjs', 'toc-scoring.mjs', 'audit/bylaws-scorer.mjs']) await copyFile(join(ROOT, 'scripts', f), join(LIB, f));
await copyFile(join(ROOT, 'config.json'), join(LIB, 'config.json'));
// Sleeper's full player list is about 5 MB; the page only needs names, positions and teams of players who can matter.
const used = new Set(leagues.flatMap(l => Object.values(l.weeks).flat().flatMap(m => m.players || [])));
const slim = {};
for (const [id, p] of Object.entries(players)) if (used.has(id) || ['QB', 'RB', 'WR', 'TE', 'FB'].includes(p.position))
  slim[id] = { first_name: p.first_name, last_name: p.last_name, position: p.position, team: p.team };
await writeFile(join(LIB, 'players.json'), JSON.stringify(slim));

await mkdir(dirname(OUT), { recursive: true });
await writeFile(OUT, JSON.stringify(data));
if (ledgerOut) await writeFile(join(dirname(OUT), 'ledger.json'), JSON.stringify(ledgerOut));
await mkdir(dirname(RAW_OUT), { recursive: true });
await writeFile(RAW_OUT, JSON.stringify(raw));
console.log(`Wrote ${OUT}: week ${latest}${liveWeek ? ' (live)' : ''}, ${standings.length} teams, ToC weeks ${Object.keys(toc.weeks).join(',') || 'none'}; raw snapshot ${RAW_OUT}`);
if (audit && audit.diffs.length) console.warn(`AUDIT: ${audit.diffs.length} player score difference(s) between the two scorers`);
if (missing.length) console.warn('Optional endpoints unavailable:', missing.join(', '));
