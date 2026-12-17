// Route analysis: how each boat's path compares with the average and the fastest finisher, measured in a course frame.
// Everything here uses only reported fixes (straight lines between consecutive reports), never predicted positions.
export type Fix = [number, number, number]; // [unix seconds, lat, lon]
/** Drops impossible fixes (the tracker sometimes injects a pair of bogus reports at the finish a day before a boat gets there): a fix that implies more than MAX_KN from the last good one is skipped when a later fix (within 6) is back in line. */
export const MAX_KN = 25;
export function cleanFixes<T extends [number, number, number]>(pts: T[]): T[] {
  const kn = (a: T, b: T) => dist(toNm(a[1], a[2]), toNm(b[1], b[2])) / (Math.max(60, b[0] - a[0]) / 3600);
  const out: T[] = [];
  for (let i = 0; i < pts.length; i++) {
    const l = out[out.length - 1], p = pts[i];
    // a fix is only a spike if the track later comes back in line with the last good fix; a jump that is never undone (e.g. a boat that ends up in Lisbon) is kept
    if (l && kn(l, p) > MAX_KN) { let back = false; for (let j = i + 1; j < Math.min(pts.length, i + 7); j++) if (kn(l, pts[j]) <= MAX_KN) { back = true; break; } if (back) continue; }
    out.push(p);
  }
  return out;
}
export interface TrackLite { id: string; name: string; pts: Fix[] }

export const START = { lat: 28.14, lon: -15.43 }; // Las Palmas
export const FINISH = { lat: 14.08, lon: -60.96 }; // Rodney Bay
export const FINISH_RADIUS_NM = 1.5;
export const FINISH_WINDOW_S = 30 * 60;
/** The finish line point: the position the tracker itself reports for boats as they cross (about 1 nm NNW of the Rodney Bay marina). */
export const FINISH_LINE = { lat: 14.0935, lon: -60.9698 };
export const CV_RADIUS_NM = 60;
export const CAPE_VERDE: [number, number][] = [[16.75, -22.93], [16.1, -22.8], [15.2, -23.2], [15.05, -23.6], [14.9, -24.4], [16.6, -24.3], [16.85, -25.0], [17.0, -25.2]];
export const GRID = 160; // samples along the course

const LAT0 = START.lat, LON0 = START.lon, COS = Math.cos((((START.lat + FINISH.lat) / 2) * Math.PI) / 180);
export const toNm = (lat: number, lon: number): [number, number] => [(lon - LON0) * COS * 60, (lat - LAT0) * 60];
export const fromNm = (x: number, y: number): [number, number] => [LAT0 + y / 60, LON0 + x / (COS * 60)]; // [lat, lon]
const F = toNm(FINISH.lat, FINISH.lon), FL = toNm(FINISH_LINE.lat, FINISH_LINE.lon);
export const COURSE_NM = Math.hypot(F[0], F[1]);
const U: [number, number] = [F[0] / COURSE_NM, F[1] / COURSE_NM]; // along the course
const N: [number, number] = [U[1], -U[0]]; // perpendicular, pointing north of the course line
/** progress (0 = start, 1 = finish) and cross-track nm (+ north of the straight course line). */
export function frame(lat: number, lon: number): { s: number; c: number } {
  const [x, y] = toNm(lat, lon);
  return { s: (x * U[0] + y * U[1]) / COURSE_NM, c: x * N[0] + y * N[1] };
}
const dist = (a: [number, number], b: [number, number]) => Math.hypot(a[0] - b[0], a[1] - b[1]);

export interface Profile {
  c: (number | null)[]; t: (number | null)[]; // cross-track and time at each progress sample (first time the boat reached it)
  finishT: number | null; viaCV: boolean; startT: number;
  maxS: number; // furthest progress along the course the boat ever reached (0 = never left the start, 1 = at the finish)
  lastS: number; // progress along the course at its latest report (negative = it ended up on the far side of the start, e.g. off Portugal)
}
/** A boat whose latest report is still not this far along the course (e.g. it turned for Portugal, even after a short start) is counted as not having attempted the crossing. */
export const ATTEMPT_S = 0.05;
export const attempted = (p: Profile | undefined) => !p || p.lastS >= ATTEMPT_S;
/** Boats known not to have attempted the crossing, whatever their track looks like. Add a name here to have "Hide boats that didn't attempt transatlantic" hide it too. */
export const NON_STARTERS = ['Firesong', 'Free at last', 'Salix']; // Salix finished but its tracker stopped working; add it back if an official finish time ever appears in the data
const norm = (n: string) => n.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const nonStarterSet = new Set(NON_STARTERS.map(norm));
export const isNonStarter = (name: string) => nonStarterSet.has(norm(name));
/** Resample one boat's track onto the common progress grid. */
export function profileOf(pts: Fix[]): Profile {
  const c: (number | null)[] = new Array(GRID).fill(null), t: (number | null)[] = new Array(GRID).fill(null);
  const fr = pts.map((p) => ({ ...frame(p[1], p[2]), t: p[0], xy: toNm(p[1], p[2]) }));
  let maxS = -Infinity, j = 0, viaCV = false, enterT: number | null = null, best: { d: number; t: number } | null = null;
  const reach = fr.reduce((m, f) => Math.max(m, f.s), 0);
  const cv = CAPE_VERDE.map((p) => toNm(p[0], p[1]));
  for (let k = 0; k < fr.length; k++) {
    if (!viaCV) for (const q of cv) if (dist(fr[k].xy, q) <= CV_RADIUS_NM) { viaCV = true; break; }
    if (k > 0) {
      const a = fr[k - 1], b = fr[k];
      // Finish = the boat's closest approach to the finish line (the point every boat passes, about 1 nm off the Rodney Bay marina): the closest point of the first pass within FINISH_RADIUS_NM.
      { const dx = b.xy[0] - a.xy[0], dy = b.xy[1] - a.xy[1], L2 = dx * dx + dy * dy;
        const f = L2 > 0 ? Math.min(1, Math.max(0, ((FL[0] - a.xy[0]) * dx + (FL[1] - a.xy[1]) * dy) / L2)) : 0;
        const dd = dist([a.xy[0] + f * dx, a.xy[1] + f * dy], FL), tc = a.t + f * (b.t - a.t);
        if (dd <= FINISH_RADIUS_NM && (enterT == null || tc <= enterT + FINISH_WINDOW_S)) { if (enterT == null) enterT = tc; if (!best || dd < best.d) best = { d: dd, t: tc }; } }
      if (b.s > maxS) { // fill every grid sample this leg first reaches
        const lo = Math.max(maxS, a.s);
        while (j < GRID && j / (GRID - 1) <= b.s) {
          const sj = j / (GRID - 1);
          if (sj >= lo - 1e-12 || j === 0) {
            const f = b.s !== a.s ? (sj - a.s) / (b.s - a.s) : 0, ff = Math.min(1, Math.max(0, f));
            c[j] = a.c + ff * (b.c - a.c); t[j] = a.t + ff * (b.t - a.t);
          }
          j++;
        }
        maxS = b.s;
      }
    } else { maxS = fr[0].s; if (fr[0].s <= 0) { c[0] = fr[0].c; t[0] = fr[0].t; j = 1; } }
  }
  const finishT: number | null = best ? best.t : null;
  return { c, t, finishT, viaCV, startT: pts.length ? pts[0][0] : 0, maxS: reach, lastS: fr.length ? fr[fr.length - 1].s : 0 };
}

export interface Reference {
  finishers: string[]; excludedCV: string[];
  avgC: (number | null)[]; minC: (number | null)[]; maxC: (number | null)[]; avgT: (number | null)[];
  fastest: { id: string; name: string; c: (number | null)[]; t: (number | null)[]; durationS: number };
  /** Set while nobody has finished: the reference is built from every boat on the water, and "fastest" is the average of the three furthest along. */
  partial?: { boats: number; leaders: string[]; leaderNames: string[] };
}
const smooth = (a: number[], w = 3) => a.map((_, i) => { let s = 0, n = 0; for (let k = i - w; k <= i + w; k++) if (k >= 0 && k < a.length) { s += a[k]; n++; } return s / n; });

/** Average / spread / fastest of everyone who has finished by `tNow` (optionally leaving out boats that went via Cape Verde). */
export function referenceAt(tracks: TrackLite[], profiles: Map<string, Profile>, tNow: number, excludeCV: boolean, skip?: Set<string>): Reference | null {
  const fin: { id: string; name: string; p: Profile }[] = []; const excludedCV: string[] = [];
  for (const t of tracks) {
    const p = profiles.get(t.id); if (!p || skip?.has(t.id) || p.finishT == null || p.finishT > tNow) continue;
    if (excludeCV && p.viaCV) { excludedCV.push(t.id); continue; }
    if (p.c[0] == null || p.c[GRID - 1] == null) continue;
    fin.push({ id: t.id, name: t.name, p });
  }
  if (!fin.length) return null;
  const avgC: number[] = [], minC: number[] = [], maxC: number[] = [], avgT: number[] = [];
  for (let j = 0; j < GRID; j++) {
    let s = 0, n = 0, lo = Infinity, hi = -Infinity, st = 0, nt = 0;
    for (const f of fin) { const v = f.p.c[j], tv = f.p.t[j]; if (v != null) { s += v; n++; if (v < lo) lo = v; if (v > hi) hi = v; } if (tv != null) { st += tv; nt++; } }
    avgC.push(n ? s / n : 0); minC.push(n ? lo : 0); maxC.push(n ? hi : 0); avgT.push(nt ? st / nt : 0);
  }
  let best = fin[0]; for (const f of fin) if (f.p.finishT! - f.p.startT < best.p.finishT! - best.p.startT) best = f;
  return { finishers: fin.map((f) => f.id), excludedCV, avgC: smooth(avgC), minC: smooth(minC), maxC: smooth(maxC), avgT,
    fastest: { id: best.id, name: best.name, c: best.p.c, t: best.p.t, durationS: best.p.finishT! - best.p.startT } };
}

/** Before anyone has finished: bounding area of every boat so far, the average of all of them, and the average path of the three boats furthest along. */
export function partialReferenceAt(tracks: TrackLite[], profiles: Map<string, Profile>, tNow: number, skip?: Set<string>): Reference | null {
  const reached = (p: Profile, j: number) => p.c[j] != null && p.t[j] != null && p.t[j]! <= tNow;
  const boats: { id: string; name: string; p: Profile; top: number }[] = [];
  for (const t of tracks) {
    const p = profiles.get(t.id); if (!p || skip?.has(t.id)) continue;
    let top = -1; for (let j = 0; j < GRID; j++) if (reached(p, j)) top = j;
    if (top >= 1) boats.push({ id: t.id, name: t.name, p, top });
  }
  if (!boats.length) return null;
  const leaders = [...boats].sort((a, b) => b.top - a.top || a.p.t[a.top]! - b.p.t[b.top]!).slice(0, 3);
  const avgC: (number | null)[] = [], minC: (number | null)[] = [], maxC: (number | null)[] = [], avgT: (number | null)[] = [], fc: (number | null)[] = [], ft: (number | null)[] = [];
  for (let j = 0; j < GRID; j++) {
    let s = 0, n = 0, lo = Infinity, hi = -Infinity, st = 0;
    for (const b of boats) if (reached(b.p, j)) { const v = b.p.c[j]!; s += v; n++; st += b.p.t[j]!; if (v < lo) lo = v; if (v > hi) hi = v; }
    avgC.push(n ? s / n : null); minC.push(n ? lo : null); maxC.push(n ? hi : null); avgT.push(n ? st / n : null);
    let ls = 0, ln = 0, lt = 0; for (const b of leaders) if (reached(b.p, j)) { ls += b.p.c[j]!; lt += b.p.t[j]!; ln++; }
    fc.push(ln ? ls / ln : null); ft.push(ln ? lt / ln : null);
  }
  const sm = (a: (number | null)[], w = 3) => a.map((v, i) => { if (v == null) return null; let s = 0, n = 0; for (let k = i - w; k <= i + w; k++) if (k >= 0 && k < a.length && a[k] != null) { s += a[k]!; n++; } return s / n; });
  return { finishers: [], excludedCV: [], avgC: sm(avgC), minC: sm(minC), maxC: sm(maxC), avgT,
    fastest: { id: leaders[0].id, name: `Average of the ${leaders.length === 1 ? 'leading boat' : `${leaders.length} leading boats`}`, c: sm(fc), t: ft, durationS: 0 },
    partial: { boats: boats.length, leaders: leaders.map((l) => l.id), leaderNames: leaders.map((l) => l.name) } };
}

const lonlat = (s: number, c: number): [number, number] => { const x = s * COURSE_NM * U[0] + c * N[0], y = s * COURSE_NM * U[1] + c * N[1]; const [la, lo] = fromNm(x, y); return [lo, la]; };
export const pathLonLat = (c: (number | null)[]): [number, number][] => { const o: [number, number][] = []; c.forEach((v, j) => { if (v != null) o.push(lonlat(j / (GRID - 1), v)); }); return o; };
/** Closed rings (lon/lat) from `avg` out towards `min` / `max`, one per fraction (1 = the full spread). Samples with no value are skipped. */
export function ringsFor(avg: (number | null)[], min: (number | null)[], max: (number | null)[], fractions: number[]): [number, number][][] {
  const out: [number, number][][] = [];
  for (const f of fractions) {
    const up: [number, number][] = [], dn: [number, number][] = [];
    for (let j = 0; j < GRID; j++) {
      const a = avg[j], hi = max[j], lo = min[j]; if (a == null || hi == null || lo == null) continue;
      const s = j / (GRID - 1); up.push(lonlat(s, a + f * (hi - a))); dn.push(lonlat(s, a - f * (a - lo)));
    }
    if (up.length >= 2) out.push([...up, ...dn.reverse(), up[0]]);
  }
  return out;
}
/** Nested bands from the average out to the edge of the fleet. */
export function shapeBands(r: Reference, bands = 8): { f: number; ring: [number, number][] }[] {
  const fr = Array.from({ length: bands }, (_, k) => (bands - k) / bands);
  return ringsFor(r.avgC, r.minC, r.maxC, fr).map((ring, k) => ({ f: fr[k], ring }));
}

export interface Deviation { latestS: number; nowC: number; meanAbsC: number; maxC: number; maxAtS: number; dtS: number | null; sailedNm: number; refNm: number }
/** How one boat compares with a reference path (average or fastest), over the stretch it has covered so far. */
export function deviation(p: Profile, tNow: number, refC: (number | null)[], refT: (number | null)[]): Deviation | null {
  let last = -1; for (let j = 0; j < GRID; j++) if (p.c[j] != null && p.t[j] != null && p.t[j]! <= tNow) last = j; else if (p.t[j] != null && p.t[j]! > tNow) break;
  if (last < 1) return null;
  let sum = 0, n = 0, mx = 0, mxs = 0; let sailed = 0, refl = 0; let pp: [number, number] | null = null, rp: [number, number] | null = null;
  for (let j = 0; j <= last; j++) {
    if (p.c[j] == null || refC[j] == null) continue;
    const d = p.c[j]! - refC[j]!; sum += Math.abs(d); n++; if (Math.abs(d) > Math.abs(mx)) { mx = d; mxs = j / (GRID - 1); }
    const s = j / (GRID - 1) * COURSE_NM, a: [number, number] = [s, p.c[j]!], b: [number, number] = [s, refC[j]!];
    if (pp) sailed += dist(pp, a); if (rp) refl += dist(rp, b); pp = a; rp = b;
  }
  const dt = p.t[last] != null && refT[last] != null ? p.t[last]! - refT[last]! : null;
  return { latestS: last / (GRID - 1), nowC: (p.c[last] ?? 0) - (refC[last] ?? 0), meanAbsC: n ? sum / n : 0, maxC: mx, maxAtS: mxs, dtS: dt, sailedNm: sailed, refNm: refl };
}
