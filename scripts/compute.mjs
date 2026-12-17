// Builds the site data from Sleeper. Shared by the server build (build-data.mjs) and the browser (live.mjs),
// so both score with exactly the same code. No Node-only APIs here.
import { DEFAULT_RULES } from './toc-scoring.mjs';
import { makeInfo, scoreRoster, scoreRosterLive, rosterAtLock, differential, marginInfo, r2 } from './toc-core.mjs';

// get(url, tries) returns parsed JSON or throws. api/api2 are the two Sleeper base URLs.
export async function compute(cfg, { get, api: API, api2: API2 }) {
const RULES = cfg.rules;
const missing = [];
async function getOpt(url) { try { return await get(url, 2); } catch (e) { missing.push(url.replace(API2, '').replace(API, '')); return null; } }
let info_;

// Schedule status and projections for a week that is still being played.
let scheduleAll;
const liveCache = {};
const liveContext = w => liveCache[w] = liveCache[w] || loadLiveContext(w);
async function loadLiveContext(w) {
  scheduleAll = scheduleAll === undefined ? await getOpt(`${API2}/schedule/nfl/regular/${cfg.season}`) : scheduleAll;
  const games = (Array.isArray(scheduleAll) ? scheduleAll : []).filter(g => Number(g.week) === w);
  const pos = ['QB', 'RB', 'WR', 'TE'].map(p => 'position%5B%5D=' + p).join('&');
  const pj = await getOpt(`${API2}/projections/nfl/${cfg.season}/${w}?season_type=regular&${pos}`);
  if (!games.length || !Array.isArray(pj) || !pj.length) return null;
  const gameOfTeam = {};
  for (const g of games) { gameOfTeam[g.home] = g; gameOfTeam[g.away] = g; }
  const proj = {};
  for (const x of pj) if (x.player_id && x.stats) proj[x.player_id] = { stats: x.stats };
  raw.live = { week: w, schedule: games, projectionCount: pj.length };
  return { gameOfTeam, proj };
}

const fetchedAt = new Date().toISOString();
const raw = { fetchedAt, api: API, season: cfg.season, leagues: {}, stats: {}, players: {} };

// ---- NFL state -------------------------------------------------------------
const state = await get(`${API}/state/nfl`);
raw.state = state;
const regular = state.season_type === 'regular';
const maxWeek = regular ? Math.min(Number(state.week) || 1, 18) : 18;
const isFinal = w => !regular || w < Number(state.week);

// ---- sub-leagues -----------------------------------------------------------
const leagues = [];
for (const L of cfg.leagues) {
  const [users, rosters] = await Promise.all([get(`${API}/league/${L.id}/users`), get(`${API}/league/${L.id}/rosters`)]);
  const settings = await getOpt(`${API}/league/${L.id}`);
  const byUser = Object.fromEntries(users.map(u => [u.user_id, u]));
  const weeks = {};
  for (let w = 1; w <= maxWeek; w++) {
    const m = await get(`${API}/league/${L.id}/matchups/${w}`);
    if (Array.isArray(m) && m.length) weeks[w] = m;
  }
  raw.leagues[L.id] = { name: L.name, settings, users, rosters, matchups: weeks, transactions: {} };
  const teams = rosters.map(r => {
    const u = byUser[r.owner_id] || {};
    const s = r.settings || {};
    return {
      rosterId: r.roster_id, owner: u.display_name || `Roster ${r.roster_id}`,
      team: (u.metadata && u.metadata.team_name) || '',
      w: s.wins || 0, l: s.losses || 0, t: s.ties || 0,
      pf: r2((s.fpts || 0) + (s.fpts_decimal || 0) / 100), pa: r2((s.fpts_against || 0) + (s.fpts_against_decimal || 0) / 100),
      league: L.name
    };
  });
  leagues.push({ ...L, teams, weeks, tx: {} });
}
const owners = leagues.flatMap(l => l.teams.map(t => t.owner));
if (new Set(owners).size !== owners.length) console.warn('Warning: duplicate display names across sub-leagues');

// weeks that have any scoring so far
let latest = 0;
for (const L of leagues) for (const [w, m] of Object.entries(L.weeks)) if (m.some(x => (x.points || 0) > 0)) latest = Math.max(latest, Number(w));
const liveWeek = regular && latest >= Number(state.week);
// When the NFL week has turned over but no game has been scored yet, still show that ToC week (projections only).
const nflW = Number(state.week) || 0;
const preview = regular && nflW > latest && nflW <= 18 && latest >= cfg.toc.startWeek && leagues.every(L => (L.weeks[nflW] || []).length > 0);
const tocLatest = preview ? nflW : latest;

// Who carries each team: season points by starter (Sleeper's own league scoring), plus where the points come from.
const allPlayers = await getOpt(`${API}/players/nfl`) || {};
const FLEXPOS = new Set(['QB', 'RB', 'WR', 'TE']);
function coreOf(L, rosterId) {
  const by = {}, share = { QB: 0, RB: 0, WR: 0, TE: 0 };
  for (const [w, m] of Object.entries(L.weeks)) {
    const x = m.find(q => q.roster_id === rosterId); if (!x || !Array.isArray(x.starters)) continue;
    x.starters.forEach((id, i) => {
      const pts = (x.starters_points || [])[i]; if (!id || id === '0' || typeof pts !== 'number') return;
      const pl = allPlayers[id] || {}, pos = pl.position === 'FB' ? 'RB' : pl.position;
      const rec = by[id] = by[id] || { id, name: `${pl.first_name || ''} ${pl.last_name || ''}`.trim() || String(id), pos: pos || '', team: pl.team || '', pts: 0, weeks: 0, best: 0 };
      rec.pts += pts; rec.weeks++; rec.best = Math.max(rec.best, pts);
      if (FLEXPOS.has(pos)) share[pos] += pts;
    });
  }
  const list = Object.values(by).sort((a, b) => b.pts - a.pts);
  const tot = Object.values(share).reduce((a, b) => a + b, 0) || 1;
  return { core: list.slice(0, 5).map(p => ({ name: p.name, pos: p.pos, team: p.team, pts: r2(p.pts), weeks: p.weeks, best: r2(p.best) })), mix: Object.fromEntries(Object.entries(share).map(([k, v]) => [k, Math.round(100 * v / tot)])) };
}

const standings = [], team_of_week = [], league_flags = [], allScores = [];
for (const L of leagues) {
  const pts = (w, rid) => { const x = (L.weeks[w] || []).find(m => m.roster_id === rid); return x ? r2(x.points || 0) : 0; };
  const order = [...L.teams].sort((a, b) => (b.w + b.t / 2) - (a.w + a.t / 2) || b.pf - a.pf);
  order.forEach((t, i) => {
    const rank = i + 1;
    const scores = []; for (let w = 1; w <= latest; w++) scores.push(pts(w, t.rosterId));
    standings.push({
      league: L.name, rank, owner: t.owner, team: t.team, w: t.w, l: t.l, t: t.t,
      record: `${t.w}-${t.l}${t.t ? '-' + t.t : ''}`, pf: t.pf, pa: t.pa, scores,
      ...coreOf(L, t.rosterId),
      zone: rank <= 3 ? 'ToC qualifier' : rank === 4 ? 'ToC play-in' : rank <= 6 ? 'Playoffs' : ''
    });
    t.scores = scores;
  });
  for (let w = 1; w <= latest; w++) {
    const best = [...L.teams].sort((a, b) => b.scores[w - 1] - a.scores[w - 1])[0];
    if (best) team_of_week.push({ league: L.name, week: w, owner: best.owner, pts: best.scores[w - 1] });
    for (const t of L.teams) allScores.push({ week: w, owner: t.owner, league: L.name, pts: t.scores[w - 1] });
  }
  const low = [...L.teams].sort((a, b) => a.pf - b.pf)[0], pa = [...L.teams].sort((a, b) => b.pa - a.pa)[0];
  league_flags.push({ league: L.name, lowest_pf_owner: low.owner, lowest_pf: low.pf, most_pa_owner: pa.owner, most_pa: pa.pa });
}
const top_scores = [];
for (let w = 1; w <= latest; w++) {
  allScores.filter(x => x.week === w).sort((a, b) => b.pts - a.pts).slice(0, 3)
    .forEach((x, i) => top_scores.push({ week: w, place: i + 1, owner: x.owner, league: x.league, pts: x.pts }));
}

// ---- Tournament of Champions ----------------------------------------------
const toc = { startWeek: cfg.toc.startWeek, weeks: {}, latestWeek: null, eliminated: cfg.toc.eliminated.map(e => ({ ...e })), survival: [], revival: [] };
const where = {};
for (const L of leagues) for (const t of L.teams) where[t.owner] = { L, t };
let surv = new Set(cfg.toc.survival), rev = new Set(cfg.toc.revival);
const cum = { ...cfg.toc.cumBefore };
let audit = null, priorProvisional = false;
const statsCache = {};

const VARIANTS = [
  { id: 'qb-reception', label: 'a quarterback earns no points for a reception', rules: { ...DEFAULT_RULES, qbReceptionPoints: 0 } },
  { id: 'combined-100', label: 'the 100-yard bonus also counts rushing + receiving combined', rules: { ...DEFAULT_RULES, combined100Bonus: true } },
  { id: 'roster-lock', label: 'rosters lock at the first Thursday kickoff', rules: DEFAULT_RULES, lock: true }
];

if (tocLatest >= cfg.toc.startWeek) {
  const players = Object.keys(allPlayers).length ? allPlayers : await get(`${API}/players/nfl`);
  const info = info_ = makeInfo(players);
  // The ToC ends at finalWeek; later NFL weeks must never demote or eliminate anyone.
  const finalWeek = Number(cfg.toc.finalWeek ?? 17);
  for (let w = cfg.toc.startWeek; w <= Math.min(tocLatest, finalWeek); w++) {
    const stats = statsCache[w] = w > latest ? ((await getOpt(`${API}/stats/nfl/regular/${cfg.season}/${w}`)) || {}) : await get(`${API}/stats/nfl/regular/${cfg.season}/${w}`);
    for (const L of leagues) { L.tx[w] = await getOpt(`${API}/league/${L.id}/transactions/${w}`); raw.leagues[L.id].transactions[w] = L.tx[w]; }
    const lockMs = Date.parse(RULES.week1KickoffUtc) + (w - 1) * 7 * 864e5;
    const txOk = leagues.every(L => Array.isArray(L.tx[w]));

    const idsFor = (owner, lock) => {
      const at = where[owner];
      const m = (at.L.weeks[w] || []).find(x => x.roster_id === at.t.rosterId);
      const ids = (m && m.players) || [];
      return lock ? rosterAtLock(ids, at.t.rosterId, at.L.tx[w], lockMs) : { ids, changes: [] };
    };
    const field = [...surv, ...rev].filter(o => { if (!where[o]) { console.warn('ToC team not found in Sleeper:', o); return false; } return true; });
    const nameOf = id => { const i = info(id); return i ? i.name : String(id); };

    // baseline (bylaws read literally) with full working for every player
    const liveCtx = isFinal(w) ? null : await liveContext(w);
    const rows = field.map(owner => {
      const at = where[owner], { ids } = idsFor(owner, false), after = idsFor(owner, true).changes;
      const sc = liveCtx ? scoreRosterLive(ids, stats, info, DEFAULT_RULES, { season: cfg.season, week: w, ...liveCtx }) : scoreRoster(ids, stats, info, DEFAULT_RULES, { season: cfg.season, week: w });
      cum[owner] = r2((cum[owner] || 0) + (liveCtx ? sc.actual : sc.total));
      return {
        owner, league: at.L.name, team: at.t.team, bracket: surv.has(owner) ? 'survival' : 'revival', pts: sc.total, total: cum[owner], lineup: sc.lineup,
        ...(liveCtx ? { actual: sc.actual, remaining: sc.remaining } : {}),
        afterLock: after.map(c => ({ type: c.type, at: c.at, ...(c.add ? { add: nameOf(c.add) } : { drop: nameOf(c.drop) }) }))
      };
    });
    rows.sort((a, b) => b.pts - a.pts);
    const s = rows.filter(r => r.bracket === 'survival'), v = rows.filter(r => r.bracket === 'revival');
    const championship = w === finalWeek;   // every team still in, ranked together; highest score of the week wins
    const nDem = championship ? 0 : Math.min(Number((cfg.toc.demotions || {})[w] ?? 1), Math.max(s.length - 1, 0));
    const demotedAll = s.slice(s.length - nDem).reverse().map(r => r.owner);   // lowest first
    const demoted = demotedAll[0] || null;
    const nElim = championship ? 0 : Math.min(Number((cfg.toc.eliminations || {})[w] ?? 1), v.length);
    const eliminatedAll = v.slice(v.length - nElim).reverse().map(r => r.owner);   // lowest first
    const eliminated = eliminatedAll[0] || null;
    const final = isFinal(w);
    const leader = championship && rows[0] ? rows[0].owner : null;

    // same week, other readings of the rules the bylaws leave open
    const answeredIds = new Set(RULES.questions.filter(q => q.status === 'answered').map(q => q.id));
    const variants = VARIANTS.filter(V => !answeredIds.has(V.id)).map(V => {
      if (V.lock && !txOk) return { id: V.id, label: V.label, unavailable: true };
      const tot = field.map(owner => {
        const { ids } = idsFor(owner, !!V.lock);
        return { owner, bracket: surv.has(owner) ? 'survival' : 'revival', pts: scoreRoster(ids, stats, info, V.rules).total };
      });
      const lo = (br, n) => tot.filter(x => x.bracket === br).sort((a, b) => a.pts - b.pts).slice(0, n).map(x => x.owner);
      const d = nDem ? lo('survival', nDem).join('+') : null, e = nElim ? lo('revival', nElim).join('+') : null;
      const moved = tot.map(x => ({ owner: x.owner, delta: r2(x.pts - rows.find(r => r.owner === x.owner).pts) })).filter(x => Math.abs(x.delta) > 0.004);
      const top = championship ? [...tot].sort((a, b) => b.pts - a.pts)[0].owner : null;
      return { id: V.id, label: V.label, demoted: d, eliminated: e, ...(championship ? { leader: top } : {}), flips: championship ? top !== leader : d !== (demotedAll.length ? [...demotedAll].join('+') : null) || e !== eliminated, moved };
    });

    let margins = { survival: marginInfo(s, RULES.margins, nDem || 1), revival: marginInfo(v, RULES.margins, nElim || 1) };
    if (championship) {
      const gap = rows.length > 1 ? r2(rows[0].pts - rows[1].pts) : null;
      margins = { championship: gap === null ? null : { leader, next: rows[1].owner, margin: gap, level: gap < RULES.margins.oneEvent ? 'inside' : gap < RULES.margins.oneTouchdown ? 'watch' : 'clear' } };
    }
    const reasons = []; let st = 'final';
    if (!final) { st = 'live'; reasons.push(w > latest ? 'This week has not started yet: every lineup is projections only.' : 'The NFL week is still in progress.'); }
    else {
      for (const x of variants) {
        if (x.unavailable) { st = 'provisional'; reasons.push('Transaction history could not be loaded, so the roster-lock reading was not tested.'); }
        else if (x.flips) { st = 'provisional'; reasons.push(`The result changes if ${x.label}.`); }
      }
      for (const [b, m] of Object.entries(margins)) if (m && m.level === 'inside') { st = 'provisional'; reasons.push(`${m.leader ? `${m.leader} leads` : `${m.lowest} is lowest`} by only ${m.margin} points over ${m.next}, less than one stat correction (${RULES.margins.oneEvent} points).`); }
      if (priorProvisional) { st = 'provisional'; reasons.push('This week’s field depends on an earlier result that is still provisional.'); }
      if (st === 'final') {
        for (const [b, m] of Object.entries(margins)) if (m && m.level === 'watch') { st = 'stands'; reasons.push(`${m.leader ? `${m.leader} leads` : `${m.lowest} is lowest`} by ${m.margin} points over ${m.next}: a single touchdown change could flip it.`); }
        const open = RULES.questions.filter(q => q.status !== 'answered');
        if (open.length) { st = 'stands'; reasons.push(`Rules still unconfirmed by the commissioner: ${open.map(q => q.id).join(', ')}. The result is the same under every reading tested.`); }
      }
    }
    const champion = championship && final && leader && margins.championship?.margin !== 0 ? leader : null;
    toc.weeks[w] = { ...(championship ? { championship: true, champion } : {}), final, projected: !!liveCtx, preview: w > latest, lockedAt: new Date(lockMs).toISOString(), correctionsCloseAt: new Date(lockMs + 7 * 864e5).toISOString(), survival: s, revival: v, demoted, demotedAll, eliminated, eliminatedAll, margins, variants, verdict: { state: st, reasons } };
    if (final) {
      for (const o of eliminatedAll) { rev.delete(o); toc.eliminated.push({ owner: o, total: cum[o], week: w, provisional: st !== 'final' }); }
      for (const o of demotedAll) { surv.delete(o); rev.add(o); }
      if (st === 'provisional') priorProvisional = true;
    }
    toc.latestWeek = w;

    // differential check of the two scorers on every player on every ToC roster this week
    const allIds = field.flatMap(o => idsFor(o, false).ids);
    const d = differential(allIds, stats, info);
    audit = { week: w, compared: d.compared, diffs: d.diffs, unhandledStatKeys: d.unhandled };
    raw.stats[w] = Object.fromEntries([...new Set(allIds)].filter(id => stats[id]).map(id => [id, stats[id]]));
    for (const id of allIds) if (players[id]) raw.players[id] = { first_name: players[id].first_name, last_name: players[id].last_name, position: players[id].position, team: players[id].team };
  }
}
toc.survival = [...surv]; toc.revival = [...rev];

// ---- Tournament of Losers --------------------------------------------------
// Fixed six-team single elimination: 3v6 and 4v5, then 1 v the 4/5 winner and 2 v the 3/6 winner, then the final.
let losers = null;
if (cfg.losers) {
  const [w1, w2, w3] = cfg.losers.weeks;
  const seeds = cfg.losers.seeds.map((s, i) => ({ ...s, seed: i + 1, league: where[s.owner]?.L.name || '', team: where[s.owner]?.t.team || '' }));
  const games = [
    { id: 'q1', week: w1, from: [{ seed: 4 }, { seed: 5 }] },
    { id: 'q2', week: w1, from: [{ seed: 3 }, { seed: 6 }] },
    { id: 's1', week: w2, from: [{ seed: 1 }, { winnerOf: 'q1' }] },
    { id: 's2', week: w2, from: [{ seed: 2 }, { winnerOf: 'q2' }] },
    { id: 'f', week: w3, from: [{ winnerOf: 's1' }, { winnerOf: 's2' }] }
  ];
  const winners = {}, shaky = new Set();
  let info = info_;
  for (const g of games) {
    const sides = g.from.map(f => f.seed ? seeds[f.seed - 1] : winners[f.winnerOf] || null);
    g.teams = sides.map(s => s ? { owner: s.owner, seed: s.seed, league: s.league } : null);
    g.started = false; g.final = false; g.winner = null; g.margin = null; g.provisional = false;
    const w = g.week;
    if (w > tocLatest || sides.some(s => !s || !where[s.owner])) continue;
    info = info || makeInfo(Object.keys(allPlayers).length ? allPlayers : await get(`${API}/players/nfl`));
    if (!statsCache[w]) statsCache[w] = w > latest ? ((await getOpt(`${API}/stats/nfl/regular/${cfg.season}/${w}`)) || {}) : await get(`${API}/stats/nfl/regular/${cfg.season}/${w}`);
    const stats = statsCache[w], liveCtx = isFinal(w) ? null : await liveContext(w);
    g.started = true; g.preview = w > latest; g.projected = !!liveCtx; g.final = isFinal(w);
    g.teams = sides.map(s => {
      const at = where[s.owner], m = (at.L.weeks[w] || []).find(x => x.roster_id === at.t.rosterId), ids = (m && m.players) || [];
      const sc = liveCtx ? scoreRosterLive(ids, stats, info, DEFAULT_RULES, { season: cfg.season, week: w, ...liveCtx }) : scoreRoster(ids, stats, info, DEFAULT_RULES, { season: cfg.season, week: w });
      raw.stats[w] = raw.stats[w] || {};
      for (const id of ids) {
        if (stats[id]) raw.stats[w][id] = stats[id];
        const p = allPlayers[id];
        if (p) raw.players[id] = { first_name: p.first_name, last_name: p.last_name, position: p.position, team: p.team };
      }
      return { owner: s.owner, seed: s.seed, league: s.league, pts: sc.total, lineup: sc.lineup, ...(liveCtx ? { actual: sc.actual, remaining: sc.remaining } : {}) };
    });
    const [a, b] = g.teams;
    g.margin = r2(Math.abs(a.pts - b.pts));
    // A game is provisional if it is close enough for one stat correction, or a side got there through such a game.
    g.provisional = g.final && (g.margin < RULES.margins.oneEvent || g.from.some(f => shaky.has(f.winnerOf)));
    if (g.provisional) shaky.add(g.id);
    // No tie-break is set, so a tied game has no winner.
    if (g.final && g.margin > 0) { const top = a.pts > b.pts ? a : b; g.winner = top.owner; winners[g.id] = seeds[top.seed - 1]; }
    g.correctionsCloseAt = new Date(Date.parse(RULES.week1KickoffUtc) + w * 7 * 864e5).toISOString();
  }
  const final = games[games.length - 1];
  losers = { weeks: cfg.losers.weeks, seeds, games, champion: final.winner };
}

const data = {
  meta: { generatedAt: fetchedAt, season: cfg.season, nflWeek: Number(state.week) || null, seasonType: state.season_type, latestWeek: latest, liveWeek, me: cfg.me, missingEndpoints: missing },
  toc, losers, rules: RULES.questions, audit, standings, team_of_week, league_flags, top_scores
};
return { data, raw, leagues, where, info: info_, statsCache };
}
