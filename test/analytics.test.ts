import test from 'node:test';
import assert from 'node:assert/strict';
import { START, FINISH, GRID, profileOf, type TrackLite, type Fix } from '../web/src/analysis.ts';
import { legs, dailyRuns, fullDays, leaderboard, routeGroup, spreadSeries, exposure, paceIndex, segmentGains, speedBins, eligible, DAY, type RW } from '../web/src/analytics.ts';

const lerp = (a: number, b: number, f: number) => a + (b - a) * f;
function boat(id: string, bulge: number, hours: number, t0 = 1_000_000 * 0 + 43200 + 20 * DAY, n = 120): TrackLite {
  const pts: Fix[] = []; for (let i = 0; i <= n; i++) { const f = i / n; pts.push([t0 + f * hours * 3600, lerp(START.lat, FINISH.lat, f) + bulge * Math.sin(Math.PI * f), lerp(START.lon, FINISH.lon, f)]); }
  { const l = pts[pts.length - 1]; pts.push([l[0] + 3600, l[1], l[2]]); } // moored: a second report at the same spot
  return { id, name: id, pts };
}
const profs = (ts: TrackLite[]) => new Map(ts.map((t) => [t.id, profileOf(t.pts)]));

test('legs: speed is distance over time', () => {
  const L = legs([[0, 0, 0], [3600, 0, 1 / 60]]); assert.ok(Math.abs(L[0].kn - 1) < 0.01); assert.ok(Math.abs(L[0].cog - 90) < 0.1);
});
test('daily runs add up to the distance sailed and split on 12:00 UTC', () => {
  const b = boat('a', 0, 240), r = dailyRuns(b.pts, b.pts[b.pts.length - 1][0])!;
  const total = legs(b.pts).reduce((s, l) => s + l.nm, 0); assert.ok(Math.abs(r.nm.reduce((s, v) => s + v, 0) - total) < 1e-6);
  const full = fullDays(r, b.pts[0][0], b.pts[b.pts.length - 1][0]); assert.ok(full.length >= 8 && full.length <= 10);
  assert.ok(full.every((d) => d.nm > 100 && d.nm < 400), JSON.stringify(full.map((d) => Math.round(d.nm))));
  assert.equal((r.day0 - 43200) % DAY, 0);
});
test('leaderboard: faster boat ranks first, finishers come first by finish time', () => {
  const a = boat('a', 0, 300), b = boat('b', 0, 330), ts = [a, b], p = profs(ts), t0 = a.pts[0][0];
  const mid = leaderboard(ts, p, t0 + 150 * 3600); assert.equal(mid[0].id, 'a'); assert.equal(mid[1].rank, 2);
  const end = leaderboard(ts, p, t0 + 320 * 3600); assert.equal(end[0].id, 'a'); assert.ok(end[0].finished); assert.ok(!end[1].finished);
  const e2 = leaderboard(ts, p, t0 + 400 * 3600); assert.deepEqual(e2.map((r) => r.id), ['a', 'b']);
  assert.deepEqual(leaderboard(ts, p, t0 - 10), []);
});
test('latitude groups', () => {
  const n = boat('n', 2, 300), d = boat('d', 0, 300), s = boat('s', -2, 300), ts = [n, d, s], p = profs(ts), t = n.pts[0][0] + 400 * 3600;
  assert.equal(routeGroup(p.get('n')!, t)!.group, 'north'); assert.equal(routeGroup(p.get('d')!, t)!.group, 'direct'); assert.equal(routeGroup(p.get('s')!, t)!.group, 'south');
  assert.equal(routeGroup(p.get('n')!, n.pts[0][0] + 10 * 3600), null);
});
test('fleet spread widens when one boat is slower', () => {
  const a = boat('a', 0, 300), b = boat('b', 0, 360), c = boat('c', 0, 330), ts = [a, b, c], p = profs(ts), t0 = a.pts[0][0];
  const sp = spreadSeries(ts, p, t0 + 24 * 3600, t0 + 250 * 3600, 24 * 3600); assert.ok(sp.length >= 5); assert.ok(sp[sp.length - 1].range > sp[0].range);
});
test('exposure and pace index', () => {
  const a = boat('a', 0, 300), b = boat('b', 0, 400), t0 = a.pts[0][0];
  const mk = (): RW => { const t: number[] = [], ws: number[] = [], wd: number[] = []; for (let h = 0; h < 420; h++) { t.push(t0 + h * 3600); ws.push(h < 100 ? 6 : 16); wd.push(90); } return { t, v: { wind_speed_kn: ws, wind_dir_deg: wd } }; };
  const rws = new Map([['a', mk()], ['b', mk()]]); const e = exposure(a.pts, rws.get('a'), t0 + 400 * 3600)!;
  assert.ok(e.calmPct > 20 && e.calmPct < 45, String(e.calmPct)); assert.equal(Math.round(e.strongPct), 0);
  const pi = paceIndex([a, b], rws, t0 + 400 * 3600); assert.ok(pi.get('a')!.index > 1 && pi.get('b')!.index < 1);
});
test('segment gains: faster boat gains time on every tenth', () => {
  const pa = profileOf(boat('a', 0, 300).pts), pb = profileOf(boat('b', 0, 330).pts), g = segmentGains(pa.t, pb.t);
  assert.equal(g.length, 10); assert.ok(g.every((x) => x.gainH > 0)); assert.ok(Math.abs(g.reduce((s, x) => s + x.gainH, 0) - 30) < 1);
});
test('speed bins and eligibility', () => {
  const a = boat('a', 0, 300), sb = speedBins([a], a.pts[0][0], a.pts[a.pts.length - 1][0]); assert.ok(sb.fleet.filter((x) => x != null).length > 40);
  const dnf = { id: 'x', name: 'x', pts: a.pts.slice(0, 30) }, ts = [a, dnf], p = profs(ts);
  assert.deepEqual(eligible(ts, p, a.pts[0][0] + 500 * 3600, true).map((t) => t.id), ['a']);
});

test('route label: group name, with "(via Cape Verde)" for boats that passed it', async () => {
  const { routeLabel } = await import('../web/src/analytics.ts');
  const base = { c: Array(GRID).fill(null), t: Array(GRID).fill(null), finishT: null, startT: 0, maxS: 1 } as any;
  const mk = (cv: boolean, c: number) => ({ ...base, viaCV: cv, c: base.c.map((_: any, j: number) => (j <= 80 ? c : null)), t: base.t.map((_: any, j: number) => (j <= 80 ? j * 3600 : null)) });
  assert.equal(routeLabel(mk(false, 100), 1e9), 'Northern'); assert.equal(routeLabel(mk(false, 0), 1e9), 'Central');
  assert.equal(routeLabel(mk(true, -100), 1e9), 'Southern (via Cape Verde)'); assert.equal(routeLabel(mk(true, 0), 1e9), 'Central (via Cape Verde)');
  assert.equal(routeLabel(undefined, 1e9), null);
});

test('weather journey stats: rain is added up over hours, time above a threshold', async () => {
  const { wxSamples, wxSum, wxAvg, wxMax, wxHoursAbove } = await import('../web/src/analytics.ts');
  const t: number[] = [], r: number[] = []; for (let h = 0; h < 10; h++) { t.push(h * 3600); r.push(h < 5 ? 2 : 0); }
  const s = wxSamples({ t, v: { precip_mm: r } }, 'precip_mm', 0, 9 * 3600);
  assert.equal(Math.round(wxSum(s)), 10); assert.equal(wxMax(s), 2); assert.equal(wxHoursAbove(s, 1), 5); assert.ok(Math.abs(wxAvg(s) - 10 / 9) < 0.01);
  assert.deepEqual(wxSamples({ t, v: { precip_mm: r } }, 'nope', 0, 9 * 3600), []);
});

test('longest calm and squall events', async () => {
  const { wxSamples, wxLongestBelow, wxEvents } = await import('../web/src/analytics.ts');
  const v = [10, 3, 3, 3, 12, 4, 4, 10, 2, 2, 2, 2, 2, 11], t = v.map((_, i) => i * 3600);
  const s = wxSamples({ t, v: { w: v } }, 'w', 0, 13 * 3600); assert.equal(wxLongestBelow(s, 8), 5);
  const r = [0, 3, 3, 0, 0, 0, 0, 0, 4, 0, 5, 0], s2 = wxSamples({ t: r.map((_, i) => i * 3600), v: { p: r } }, 'p', 0, 11 * 3600);
  assert.equal(wxEvents(s2, 2.5), 2);
});

test('model weather holes are filled from neighbouring hours', async () => {
  const { wxAt, wxSamples } = await import('../web/src/analytics.ts');
  const t0 = 4_000_000, rw: any = { t: [0, 1, 2, 3, 4].map((h) => t0 + h * 3600), v: { wind_speed_kn: [10, null, null, 16, null], wind_dir_deg: [90, null, null, 150, null] } };
  assert.equal(wxAt(rw, 'wind_speed_kn', t0 + 3600), 12); assert.equal(wxAt(rw, 'wind_speed_kn', t0 + 2 * 3600), 14);
  assert.equal(wxAt(rw, 'wind_dir_deg', t0 + 3600), 90); assert.equal(wxAt(rw, 'wind_dir_deg', t0 + 2 * 3600), 150);
  assert.equal(wxAt(rw, 'wind_speed_kn', t0 + 4 * 3600), null); // the end stays empty
  assert.equal(wxSamples(rw, 'wind_speed_kn', t0, t0 + 3 * 3600).length, 4);
});
