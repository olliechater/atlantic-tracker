// Route analysis: how each boat's path compares with the average and the fastest finisher, measured in a course frame.
// Everything here uses only reported fixes (straight lines between consecutive reports), never predicted positions.
export type Fix = [number, number, number]; // [unix seconds, lat, lon]
export interface TrackLite { id: string; name: string; pts: Fix[] }

export const START = { lat: 28.14, lon: -15.43 }; // Las Palmas
export const FINISH = { lat: 14.08, lon: -60.96 }; // Rodney Bay
export const FINISH_RADIUS_NM = 12;
export const CV_RADIUS_NM = 60;
export const CAPE_VERDE: [number, number][] = [[16.75, -22.93], [16.1, -22.8], [15.2, -23.2], [15.05, -23.6], [14.9, -24.4], [16.6, -24.3], [16.85, -25.0], [17.0, -25.2]];
export const GRID = 160; // samples along the course

const LAT0 = START.lat, LON0 = START.lon, COS = Math.cos((((START.lat + FINISH.lat) / 2) * Math.PI) / 180);
export const toNm = (lat: number, lon: number): [number, number] => [(lon - LON0) * COS * 60, (lat - LAT0) * 60];
export const fromNm = (x: number, y: number): [number, number] => [LAT0 + y / 60, LON0 + x / (COS * 60)]; // [lat, lon]
const F = toNm(FINISH.lat, FINISH.lon);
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
}
/** Resample one boat's track onto the common progress grid. */
export function profileOf(pts: Fix[]): Profile {
  const c: (number | null)[] = new Array(GRID).fill(null), t: (number | null)[] = new Array(GRID).fill(null);
  const fr = pts.map((p) => ({ ...frame(p[1], p[2]), t: p[0], xy: toNm(p[1], p[2]) }));
  let maxS = -Infinity, j = 0, finishT: number | null = null, viaCV = false;
  const cv = CAPE_VERDE.map((p) => toNm(p[0], p[1]));
  for (let k = 0; k < fr.length; k++) {
    if (!viaCV) for (const q of cv) if (dist(fr[k].xy, q) <= CV_RADIUS_NM) { viaCV = true; break; }
    if (k > 0) {
      const a = fr[k - 1], b = fr[k];
      if (finishT == null) { // closest approach of this leg to the finish point
        const dx = b.xy[0] - a.xy[0], dy = b.xy[1] - a.xy[1], L2 = dx * dx + dy * dy;
        const f = L2 > 0 ? Math.min(1, Math.max(0, ((F[0] - a.xy[0]) * dx + (F[1] - a.xy[1]) * dy) / L2)) : 0;
        if (dist([a.xy[0] + f * dx, a.xy[1] + f * dy], F) <= FINISH_RADIUS_NM) finishT = a.t + f * (b.t - a.t);
      }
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
    if (finishT != null && j >= GRID) break;
  }
  return { c, t, finishT, viaCV, startT: pts.length ? pts[0][0] : 0 };
}

export interface Reference {
  finishers: string[]; excludedCV: string[];
  avgC: number[]; minC: number[]; maxC: number[]; avgT: number[];
  fastest: { id: string; name: string; c: (number | null)[]; t: (number | null)[]; durationS: number };
}
const smooth = (a: number[], w = 3) => a.map((_, i) => { let s = 0, n = 0; for (let k = i - w; k <= i + w; k++) if (k >= 0 && k < a.length) { s += a[k]; n++; } return s / n; });

/** Average / spread / fastest of everyone who has finished by `tNow` (optionally leaving out boats that went via Cape Verde). */
export function referenceAt(tracks: TrackLite[], profiles: Map<string, Profile>, tNow: number, excludeCV: boolean): Reference | null {
  const fin: { id: string; name: string; p: Profile }[] = []; const excludedCV: string[] = [];
  for (const t of tracks) {
    const p = profiles.get(t.id); if (!p || p.finishT == null || p.finishT > tNow) continue;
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

const lonlat = (s: number, c: number): [number, number] => { const x = s * COURSE_NM * U[0] + c * N[0], y = s * COURSE_NM * U[1] + c * N[1]; const [la, lo] = fromNm(x, y); return [lo, la]; };
export const pathLonLat = (c: (number | null)[]): [number, number][] => { const o: [number, number][] = []; c.forEach((v, j) => { if (v != null) o.push(lonlat(j / (GRID - 1), v)); }); return o; };
/** Nested bands from the average out to the edge of the fleet, drawn translucent so the middle reads strongest. */
export function shapeBands(r: Reference, bands = 8): { f: number; ring: [number, number][] }[] {
  const out: { f: number; ring: [number, number][] }[] = [];
  for (let b = bands; b >= 1; b--) {
    const f = b / bands, up: [number, number][] = [], dn: [number, number][] = [];
    for (let j = 0; j < GRID; j++) { const s = j / (GRID - 1); up.push(lonlat(s, r.avgC[j] + f * (r.maxC[j] - r.avgC[j]))); dn.push(lonlat(s, r.avgC[j] - f * (r.avgC[j] - r.minC[j]))); }
    out.push({ f, ring: [...up, ...dn.reverse(), up[0]] });
  }
  return out;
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
