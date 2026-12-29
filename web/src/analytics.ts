// Fleet analytics from reported fixes only: legs are straight lines between consecutive reports; nothing is predicted or interpolated into a position.
import { FINISH, GRID, type Profile, type TrackLite } from './analysis.ts';

export type Fix = [number, number, number];
export interface RW { t: number[]; v: Record<string, (number | null)[]> }
const R = 3440.065;
export const nm = (a: [number, number], b: [number, number]) => {
  const r = Math.PI / 180, dl = (b[0] - a[0]) * r, dn = (b[1] - a[1]) * r;
  const h = Math.sin(dl / 2) ** 2 + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dn / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};
const brg = (a: [number, number], b: [number, number]) => {
  const r = Math.PI / 180, y = Math.sin((b[1] - a[1]) * r) * Math.cos(b[0] * r), x = Math.cos(a[0] * r) * Math.sin(b[0] * r) - Math.sin(a[0] * r) * Math.cos(b[0] * r) * Math.cos((b[1] - a[1]) * r);
  return ((Math.atan2(y, x) / r) + 360) % 360;
};
export const median = (a: number[]) => { if (!a.length) return NaN; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
export const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
const fin: [number, number] = [FINISH.lat, FINISH.lon];

/** Boats that count: not via Cape Verde (when asked) and not abandoned (no report for `staleS` before `nowS`, and never finished). */
export function eligible(tracks: TrackLite[], profiles: Map<string, Profile>, nowS: number, exclCV: boolean, staleS = 72 * 3600): TrackLite[] {
  return tracks.filter((t) => {
    const p = profiles.get(t.id); if (!p || !t.pts.length) return false;
    if (exclCV && p.viaCV) return false;
    if (p.finishT == null && nowS - t.pts[t.pts.length - 1][0] > staleS) return false;
    return true;
  });
}

export interface Leg { t: number; t0: number; kn: number; nm: number; cog: number; lat: number; lon: number }
export function legs(pts: Fix[]): Leg[] {
  const o: Leg[] = [];
  for (let i = 1; i < pts.length; i++) {
    const dt = pts[i][0] - pts[i - 1][0]; if (dt <= 0) continue;
    const a: [number, number] = [pts[i - 1][1], pts[i - 1][2]], b: [number, number] = [pts[i][1], pts[i][2]], d = nm(a, b);
    o.push({ t: pts[i][0], t0: pts[i - 1][0], kn: d / (dt / 3600), nm: d, cog: brg(a, b), lat: b[0], lon: b[1] });
  }
  return o;
}

// ---- speed profile: average speed of the legs ending in each bin
export function speedBins(all: { id: string; pts: Fix[] }[], t0: number, t1: number, binS = 6 * 3600) {
  const nb = Math.max(1, Math.ceil((t1 - t0) / binS)), per = new Map<string, (number | null)[]>(), fleet: number[][] = Array.from({ length: nb }, () => []);
  for (const b of all) {
    const bins: number[][] = Array.from({ length: nb }, () => []);
    for (const l of legs(b.pts)) { const k = Math.floor((l.t - t0) / binS); if (k >= 0 && k < nb) { bins[k].push(l.kn); fleet[k].push(l.kn); } }
    per.set(b.id, bins.map((x) => (x.length ? mean(x) : null)));
  }
  return { binS, t0, per, fleet: fleet.map((x) => (x.length ? median(x) : null)) as (number | null)[] };
}
/** Fastest and slowest legs of at least `minS` seconds. */
export function extremeLegs(pts: Fix[], minS = 2 * 3600) {
  const L = legs(pts).filter((l) => l.t - l.t0 >= minS); if (!L.length) return null;
  return { fast: L.reduce((a, b) => (b.kn > a.kn ? b : a)), slow: L.reduce((a, b) => (b.kn < a.kn ? b : a)) };
}

// ---- daily runs: each leg's distance is shared out over the ship's days (12:00 UTC to 12:00 UTC) in proportion to time
export const DAY = 86400;
export function dailyRuns(pts: Fix[], upTo: number): { day0: number; nm: number[] } | null {
  const L = legs(pts).filter((l) => l.t0 < upTo); if (!L.length) return null;
  const first = Math.floor((L[0].t0 - 43200) / DAY) * DAY + 43200; const out: number[] = [];
  for (const l of L) {
    const e = Math.min(l.t, upTo); const frac = (e - l.t0) / (l.t - l.t0);
    for (let k = Math.floor((l.t0 - first) / DAY); first + k * DAY < e; k++) {
      const a = Math.max(l.t0, first + k * DAY), b = Math.min(e, first + (k + 1) * DAY); if (b <= a) continue;
      out[k] = (out[k] ?? 0) + l.nm * frac * ((b - a) / (e - l.t0));
    }
  }
  for (let k = 0; k < out.length; k++) out[k] ??= 0;
  return { day0: first, nm: out };
}
/** Complete days only (not the partial first day or the day still running at `upTo`). */
export function fullDays(r: { day0: number; nm: number[] }, firstFixT: number, upTo: number) {
  const o: { t: number; nm: number }[] = [];
  r.nm.forEach((v, k) => { const s = r.day0 + k * DAY, e = s + DAY; if (s >= firstFixT && e <= upTo) o.push({ t: s, nm: v }); });
  return o;
}

// ---- leaderboard: distance still to go at each boat's latest report at or before t; finishers first by finish time
export interface Row { id: string; name: string; dtg: number; finished: boolean; finishT: number | null; lastT: number; rank: number }
export function leaderboard(tracks: TrackLite[], profiles: Map<string, Profile>, t: number): Row[] {
  const rows: Omit<Row, 'rank'>[] = [];
  for (const b of tracks) {
    let k = -1; for (let i = 0; i < b.pts.length && b.pts[i][0] <= t; i++) k = i; if (k < 0) continue;
    const ft = profiles.get(b.id)?.finishT ?? null, done = ft != null && ft <= t;
    rows.push({ id: b.id, name: b.name, dtg: done ? 0 : nm([b.pts[k][1], b.pts[k][2]], fin), finished: done, finishT: done ? ft : null, lastT: b.pts[k][0] });
  }
  rows.sort((a, b) => (a.finished && b.finished ? a.finishT! - b.finishT! : a.finished ? -1 : b.finished ? 1 : a.dtg - b.dtg));
  return rows.map((r, i) => ({ ...r, rank: i + 1 }));
}
export function rankSeries(tracks: TrackLite[], profiles: Map<string, Profile>, t0: number, t1: number, stepS = 6 * 3600) {
  const ts: number[] = []; for (let t = t0; t <= t1; t += stepS) ts.push(t);
  const per = new Map<string, (number | null)[]>(tracks.map((b) => [b.id, []]));
  for (const t of ts) { const m = new Map(leaderboard(tracks, profiles, t).map((r) => [r.id, r.rank])); for (const b of tracks) per.get(b.id)!.push(m.get(b.id) ?? null); }
  return { ts, per };
}

// ---- latitude choice: mean cross-track over the stretch covered (to 80% of the course), grouped north / direct / south
export type Group = 'north' | 'direct' | 'south';
export function routeGroup(p: Profile, t: number, thresholdNm = 40): { group: Group; mean: number; covered: number } | null {
  const v: number[] = []; let cov = 0;
  for (let j = 0; j < GRID; j++) { if (p.c[j] == null || p.t[j] == null || p.t[j]! > t) break; cov = j / (GRID - 1); if (cov >= 0.1 && cov <= 0.8) v.push(p.c[j]!); }
  if (cov < 0.3 || !v.length) return null;
  const m = mean(v); return { group: m > thresholdNm ? 'north' : m < -thresholdNm ? 'south' : 'direct', mean: m, covered: cov };
}
export function groupStats(tracks: TrackLite[], profiles: Map<string, Profile>, t: number) {
  const g: Record<Group, { n: number; ids: string[]; durs: number[] }> = { north: { n: 0, ids: [], durs: [] }, direct: { n: 0, ids: [], durs: [] }, south: { n: 0, ids: [], durs: [] } };
  const of = new Map<string, Group>();
  for (const b of tracks) {
    const p = profiles.get(b.id)!, r = routeGroup(p, t); if (!r) continue;
    g[r.group].n++; g[r.group].ids.push(b.id); of.set(b.id, r.group);
    if (p.finishT != null && p.finishT <= t) g[r.group].durs.push(p.finishT - p.startT);
  }
  return { g, of };
}

// ---- fleet spread: leader-to-tail and middle-half distance to go, among boats with a report by t
export function spreadSeries(tracks: TrackLite[], profiles: Map<string, Profile>, t0: number, t1: number, stepS = 6 * 3600) {
  const o: { t: number; n: number; range: number; iqr: number; median: number }[] = [];
  for (let t = t0; t <= t1; t += stepS) {
    const d = leaderboard(tracks, profiles, t).map((r) => r.dtg).sort((a, b) => a - b); if (d.length < 3) continue;
    const q = (f: number) => d[Math.min(d.length - 1, Math.round(f * (d.length - 1)))];
    o.push({ t, n: d.length, range: d[d.length - 1] - d[0], iqr: q(0.75) - q(0.25), median: q(0.5) });
  }
  return o;
}

// ---- weather
/** Holes in a boat's model series (a missing value for an hour, or a few hours with no grid value) are filled from the neighbouring hours: straight lines between the values either side, nearest value for directions. Gaps longer than FILL_MAX_S stay empty, as do the ends. These are model values, never boat positions. */
export const FILL_MAX_S = 12 * 3600;
const filledCache = new WeakMap<RW, Map<string, (number | null)[]>>();
export function filledSeries(rw: RW, v: string): (number | null)[] {
  const arr = rw.v[v]; if (!arr) return [];
  let m = filledCache.get(rw); if (!m) { m = new Map(); filledCache.set(rw, m); }
  const hit = m.get(v); if (hit) return hit;
  const out = arr.slice(), dir = v.endsWith('_deg'); let last = -1;
  for (let i = 0; i < arr.length; i++) {
    if (arr[i] == null) continue;
    if (last >= 0 && i - last > 1 && rw.t[i] - rw.t[last] <= FILL_MAX_S) for (let j = last + 1; j < i; j++) { const f = (rw.t[j] - rw.t[last]) / (rw.t[i] - rw.t[last]); out[j] = dir ? (f < 0.5 ? arr[last] : arr[i]) : arr[last]! + (arr[i]! - arr[last]!) * f; }
    last = i;
  }
  m.set(v, out); return out;
}
export const wxAt = (rw: RW | undefined, v: string, t: number, maxGap = 7200): number | null => {
  if (!rw) return null; let lo = 0, hi = rw.t.length - 1, k = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (rw.t[m] <= t) { k = m; lo = m + 1; } else hi = m - 1; }
  if (k < 0 || t - rw.t[k] > maxGap) return null; return filledSeries(rw, v)[k] ?? null;
};
/** One boat's model values at its own position between t0 and t1, each with the hours it stands for (so rain can be added up). */
export interface WxSample { t: number; v: number; w: number }
export function wxSamples(rw: RW | undefined, v: string, t0: number, t1: number, xf?: (n: number) => number): WxSample[] {
  if (!rw || !rw.v[v]) return []; const a = filledSeries(rw, v), o: WxSample[] = [];
  for (let i = 0; i < rw.t.length; i++) {
    const t = rw.t[i]; if (t < t0) continue; if (t > t1) break; const x = a[i]; if (x == null) continue;
    const next = i + 1 < rw.t.length ? Math.min(rw.t[i + 1], t1) : t1; o.push({ t, v: xf ? xf(x) : x, w: Math.min(Math.max((next - t) / 3600, 0), 6) });
  }
  return o;
}
export const wxSum = (s: WxSample[]) => s.reduce((a, x) => a + x.v * x.w, 0);
export const wxHours = (s: WxSample[]) => s.reduce((a, x) => a + x.w, 0);
export const wxAvg = (s: WxSample[]) => { const h = wxHours(s); return h > 0 ? wxSum(s) / h : NaN; };
export const wxMax = (s: WxSample[]) => (s.length ? Math.max(...s.map((x) => x.v)) : NaN);
export const wxMin = (s: WxSample[]) => (s.length ? Math.min(...s.map((x) => x.v)) : NaN);
/** Longest unbroken stretch (hours) with the value under `th`. */
export function wxLongestBelow(s: WxSample[], th: number, breakS = 8 * 3600): number {
  let best = 0, run = 0, last = -Infinity;
  for (const x of s) { if (x.t - last > breakS) run = 0; last = x.t; if (x.v < th) { run += x.w; if (run > best) best = run; } else run = 0; }
  return best;
}
/** Separate events where the value reaches `th`; events further apart than `gapS` count separately. */
export function wxEvents(s: WxSample[], th: number, gapS = 3 * 3600): number {
  let n = 0, lastHigh = -Infinity; for (const x of s) if (x.v >= th) { if (x.t - lastHigh > gapS) n++; lastHigh = x.t; } return n;
}
export const wxHoursAbove = (s: WxSample[], th: number) => s.reduce((a, x) => a + (x.v >= th ? x.w : 0), 0);
const angDiff = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);
export interface Exposure { hours: number; wind: number; calmPct: number; strongPct: number; wave: number; current: number; helpCurrent: number }
/** Weather the boat actually sailed through (model values at its position), over legs ending by t. */
export function exposure(pts: Fix[], rw: RW | undefined, t: number): Exposure | null {
  if (!rw) return null; const w: number[] = [], wv: number[] = [], cu: number[] = [], hc: number[] = []; let hrs = 0, calm = 0, strong = 0;
  for (const l of legs(pts)) {
    if (l.t > t) break; const mid = (l.t + l.t0) / 2, ws = wxAt(rw, 'wind_speed_kn', mid); if (ws == null) continue;
    const h = (l.t - l.t0) / 3600; hrs += h; w.push(ws); if (ws < 8) calm += h; if (ws > 25) strong += h;
    const wh = wxAt(rw, 'wave_height_m', mid); if (wh != null) wv.push(wh);
    const cs = wxAt(rw, 'current_speed_kn', mid), cd = wxAt(rw, 'current_dir_deg', mid);
    if (cs != null) { cu.push(cs); if (cd != null) hc.push(cs * Math.cos((angDiff(cd, l.cog) * Math.PI) / 180)); }
  }
  if (!w.length) return null;
  return { hours: hrs, wind: mean(w), calmPct: (100 * calm) / hrs, strongPct: (100 * strong) / hrs, wave: mean(wv), current: mean(cu), helpCurrent: mean(hc) };
}
const pos = (twa: number) => (twa < 60 ? 0 : twa < 120 ? 1 : 2);
const cellKey = (tws: number, twa: number) => `${Math.floor(tws / 4)}:${pos(twa)}`;
/** Pace index: each leg's speed relative to the fleet's median speed in the same wind strength and point of sail (1.00 = typical). */
export function paceIndex(boats: { id: string; pts: Fix[] }[], rws: Map<string, RW>, t: number, minCell = 6) {
  const cells = new Map<string, number[]>(), samples: { id: string; key: string; kn: number }[] = [];
  for (const b of boats) {
    const rw = rws.get(b.id); if (!rw) continue;
    for (const l of legs(b.pts)) {
      if (l.t > t || l.t - l.t0 < 1800) continue; const mid = (l.t + l.t0) / 2, ws = wxAt(rw, 'wind_speed_kn', mid), wd = wxAt(rw, 'wind_dir_deg', mid); if (ws == null || wd == null) continue;
      const key = cellKey(ws, angDiff(wd, l.cog)); samples.push({ id: b.id, key, kn: l.kn }); (cells.get(key) ?? cells.set(key, []).get(key)!).push(l.kn);
    }
  }
  const med = new Map([...cells].filter(([, v]) => v.length >= minCell).map(([k, v]) => [k, median(v)]));
  const acc = new Map<string, number[]>();
  for (const s of samples) { const m = med.get(s.key); if (m) (acc.get(s.id) ?? acc.set(s.id, []).get(s.id)!).push(s.kn / m); }
  return new Map([...acc].map(([id, v]) => [id, { index: mean(v), n: v.length }]));
}
/** Time gained or lost by `a` against `b` on each tenth of the course, with the weather `a` sailed through. Times are seconds at each grid sample. */
export function segmentGains(aT: (number | null)[], bT: (number | null)[], pieces = 10) {
  const o: { from: number; to: number; gainH: number }[] = [];
  for (let k = 0; k < pieces; k++) {
    const j0 = Math.round((k / pieces) * (GRID - 1)), j1 = Math.round(((k + 1) / pieces) * (GRID - 1));
    const a0 = aT[j0], a1 = aT[j1], b0 = bT[j0], b1 = bT[j1]; if (a0 == null || a1 == null || b0 == null || b1 == null) continue;
    o.push({ from: k / pieces, to: (k + 1) / pieces, gainH: (b1 - b0 - (a1 - a0)) / 3600 });
  }
  return o;
}
export function segmentWeather(rw: RW | undefined, tAt: (number | null)[], v: string, pieces = 10): (number | null)[] {
  return Array.from({ length: pieces }, (_, k) => {
    const j0 = Math.round((k / pieces) * (GRID - 1)), j1 = Math.round(((k + 1) / pieces) * (GRID - 1)), xs: number[] = [];
    for (let j = j0; j <= j1; j++) { const t = tAt[j]; if (t == null) continue; const x = wxAt(rw, v, t); if (x != null) xs.push(x); }
    return xs.length ? mean(xs) : null;
  });
}

// ---- boat selector: route group label
export const GROUP_LABEL: Record<Group, string> = { north: 'Northern', direct: 'Central', south: 'Southern' };
/** "Northern", "Central", "Southern", with " (via Cape Verde)" for a boat that passed Cape Verde; null until the boat is far enough along to be grouped. */
export function routeLabel(p: Profile | undefined, t: number): string | null {
  if (!p) return null; const r = routeGroup(p, t); if (!r) return null;
  return GROUP_LABEL[r.group] + (p.viaCV ? ' (via Cape Verde)' : '');
}

// ---- speed: average over everything sailed up to t
export function avgSpeed(pts: Fix[], t: number): number | null {
  const L = legs(pts.filter((p) => p[0] <= t)); if (!L.length) return null;
  const secs = L[L.length - 1].t - L[0].t0; return secs > 0 ? L.reduce((s, l) => s + l.nm, 0) / (secs / 3600) : null;
}
