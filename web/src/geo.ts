import type { GridSpec, GridValues } from './api';
import { colorRGB, type Stop } from './colors';

export const mercY = (lat: number) => Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
export const invMercY = (y: number) => ((2 * Math.atan(Math.exp(y)) - Math.PI / 2) * 180) / Math.PI;

export function bilinear(values: ArrayLike<number | null>, g: GridSpec, lat: number, lon: number): number | null {
  const fi = (lat - g.latMin) / g.step, fj = (lon - g.lonMin) / g.step;
  if (fi < 0 || fj < 0 || fi > g.nlat - 1 || fj > g.nlon - 1) return null;
  const i0 = Math.min(Math.floor(fi), g.nlat - 2), j0 = Math.min(Math.floor(fj), g.nlon - 2);
  const ti = fi - i0, tj = fj - j0;
  let sum = 0, wsum = 0;
  for (let di = 0; di < 2; di++) for (let dj = 0; dj < 2; dj++) {
    const v = values[(i0 + di) * g.nlon + (j0 + dj)];
    if (v == null || Number.isNaN(v)) continue;
    const w = (di ? ti : 1 - ti) * (dj ? tj : 1 - tj);
    sum += v * w; wsum += w;
  }
  return wsum > 0.35 ? sum / wsum : null; // need a meaningful share of valid neighbours, else transparent
}

/** Canvas whose rows are linear in Web-Mercator Y, so it can sit on a MapLibre image source. */
export function scalarSize(g: GridSpec, pxPerDeg = 8) {
  const W = Math.round((g.lonMax - g.lonMin) * pxPerDeg), y0 = mercY(g.latMax), y1 = mercY(g.latMin);
  return { W, H: Math.round(((y0 - y1) / ((g.lonMax - g.lonMin) * Math.PI / 180)) * W) };
}
const imgCache = new WeakMap<HTMLCanvasElement, ImageData>();
const lutCache = new WeakMap<Stop[], { lo: number; k: number; rgb: Uint8Array }>();
/** 4096-step colour table over the stops' value range (the per-pixel colour search was the slow part of replay). */
function colourLut(stops: Stop[]) {
  let t = lutCache.get(stops); if (t) return t;
  const lo = stops[0][0], hi = stops[stops.length - 1][0], N = 4096, rgb = new Uint8Array(N * 3);
  for (let i = 0; i < N; i++) { const [r, g, b] = colorRGB(stops, lo + ((hi - lo) * i) / (N - 1)); rgb[i * 3] = r; rgb[i * 3 + 1] = g; rgb[i * 3 + 2] = b; }
  lutCache.set(stops, (t = { lo, k: (N - 1) / (hi - lo), rgb })); return t;
}
/** Paints the grid into a canvas (a given one is reused when the size matches, so a MapLibre canvas source can keep showing it). */
export function renderScalar(values: GridValues, g: GridSpec, stops: Stop[], alpha = 0.78, pxPerDeg = 8, into?: HTMLCanvasElement) {
  const W = Math.round((g.lonMax - g.lonMin) * pxPerDeg);
  const y0 = mercY(g.latMax), y1 = mercY(g.latMin);
  const H = Math.round(((y0 - y1) / ((g.lonMax - g.lonMin) * Math.PI / 180)) * W);
  const c = into && into.width === W && into.height === H ? into : (into ?? document.createElement('canvas'));
  if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
  const ctx = c.getContext('2d')!;
  let img = imgCache.get(c); if (!img || img.width !== W || img.height !== H) imgCache.set(c, (img = ctx.createImageData(W, H))); else img.data.fill(0);
  const px = new Uint32Array(img.data.buffer), A = Math.round(alpha * 255) << 24;
  const lut = colourLut(stops), n = lut.rgb.length / 3 - 1;
  // per-column and per-row interpolation positions, computed once
  const cj = new Int32Array(W), ct = new Float32Array(W);
  for (let x = 0; x < W; x++) {
    const fj = (g.lonMin + ((g.lonMax - g.lonMin) * (x + 0.5)) / W - g.lonMin) / g.step;
    if (fj < 0 || fj > g.nlon - 1) { cj[x] = -1; continue; }
    const j0 = Math.min(Math.floor(fj), g.nlon - 2); cj[x] = j0; ct[x] = fj - j0;
  }
  for (let y = 0; y < H; y++) {
    const lat = invMercY(y0 + ((y1 - y0) * (y + 0.5)) / H), fi = (lat - g.latMin) / g.step;
    if (fi < 0 || fi > g.nlat - 1) continue;
    const i0 = Math.min(Math.floor(fi), g.nlat - 2), ti = fi - i0, r0 = i0 * g.nlon, r1 = r0 + g.nlon, row = y * W;
    for (let x = 0; x < W; x++) {
      const j0 = cj[x]; if (j0 < 0) continue;
      const tj = ct[x];
      const a = values[r0 + j0], b = values[r0 + j0 + 1], c2 = values[r1 + j0], d = values[r1 + j0 + 1];
      let sum = 0, ws = 0, w: number;
      if (a != null && a === a) { w = (1 - ti) * (1 - tj); sum += a * w; ws += w; }
      if (b != null && b === b) { w = (1 - ti) * tj; sum += b * w; ws += w; }
      if (c2 != null && c2 === c2) { w = ti * (1 - tj); sum += c2 * w; ws += w; }
      if (d != null && d === d) { w = ti * tj; sum += d * w; ws += w; }
      if (ws <= 0.35) continue; // too few valid neighbours: transparent
      let k = ((sum / ws - lut.lo) * lut.k) | 0; k = k < 0 ? 0 : k > n ? n : k; k *= 3;
      px[row + x] = A | (lut.rgb[k + 2] << 16) | (lut.rgb[k + 1] << 8) | lut.rgb[k];
    }
  }
  ctx.putImageData(img, 0, 0);
  return c;
}
export const gridCorners = (g: GridSpec): [[number, number], [number, number], [number, number], [number, number]] =>
  [[g.lonMin, g.latMax], [g.lonMax, g.latMax], [g.lonMax, g.latMin], [g.lonMin, g.latMin]];

export function windUV(speed: GridValues, dir: GridValues) {
  const n = speed.length, u = new Float32Array(n), v = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    const s = speed[k], d = dir[k];
    if (s == null || d == null) { u[k] = NaN; v[k] = NaN; continue; }
    const r = (d * Math.PI) / 180; // meteorological "from": flow is toward d+180
    u[k] = -s * Math.sin(r); v[k] = -s * Math.cos(r);
  }
  return { u, v };
}
export function currentUV(speed: GridValues, dir: GridValues) {
  const n = speed.length, u = new Float32Array(n), v = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    const s = speed[k], d = dir[k];
    if (s == null || d == null) { u[k] = NaN; v[k] = NaN; continue; }
    const r = (d * Math.PI) / 180; // oceanographic "toward"
    u[k] = s * Math.sin(r); v[k] = s * Math.cos(r);
  }
  return { u, v };
}

/** Upsample a grid with bilinear interpolation, then trace iso-lines (marching squares) joined into polylines. */
export function isolines(values: GridValues, g: GridSpec, interval: number, up = 4, valid: [number, number] = [-Infinity, Infinity]) {
  const nlat = (g.nlat - 1) * up + 1, nlon = (g.nlon - 1) * up + 1, step = g.step / up;
  const f = new Float32Array(nlat * nlon);
  for (let i = 0; i < nlat; i++) for (let j = 0; j < nlon; j++) {
    const v = bilinear(values, g, g.latMin + i * step, g.lonMin + j * step);
    f[i * nlon + j] = v == null || v < valid[0] || v > valid[1] ? NaN : v; // out-of-range values (missing data stored as 0) would otherwise create hundreds of empty thresholds
  }
  let lo = Infinity, hi = -Infinity;
  for (let k = 0; k < f.length; k++) { const v = f[k]; if (v === v) { if (v < lo) lo = v; if (v > hi) hi = v; } }
  const feats: any[] = [];
  if (!isFinite(lo)) return feats;
  // Marching squares. A crossing is named by the grid edge it lies on (2 per node: 0 = to the east, 1 = to the north),
  // so neighbouring cells join up exactly, with no string keys or per-cell objects.
  const nE = nlat * nlon * 2, n0 = new Int32Array(nE), n1 = new Int32Array(nE), seen = new Uint8Array(nE);
  const H = (i: number, j: number) => (i * nlon + j) * 2, V = (i: number, j: number) => (i * nlon + j) * 2 + 1;
  const T = [[], [3, 0], [0, 1], [3, 1], [1, 2], [3, 0, 1, 2], [0, 2], [3, 2], [2, 3], [0, 2], [0, 1, 2, 3], [1, 2], [1, 3], [0, 1], [3, 0], []];
  const link = (a: number, b: number) => { if (n0[a] < 0) n0[a] = b; else n1[a] = b; if (n0[b] < 0) n0[b] = a; else n1[b] = a; };
  for (let th = Math.ceil(lo / interval) * interval; th <= hi; th += interval) {
    n0.fill(-1); n1.fill(-1); seen.fill(0);
    for (let i = 0; i < nlat - 1; i++) for (let j = 0; j < nlon - 1; j++) {
      const q = i * nlon + j, v0 = f[q], v1 = f[q + 1], v2 = f[q + nlon + 1], v3 = f[q + nlon];
      if (v0 !== v0 || v1 !== v1 || v2 !== v2 || v3 !== v3) continue;
      const c = (v0 >= th ? 1 : 0) | (v1 >= th ? 2 : 0) | (v2 >= th ? 4 : 0) | (v3 >= th ? 8 : 0);
      if (c === 0 || c === 15) continue;
      const ed = [H(i, j), V(i, j + 1), H(i + 1, j), V(i, j)], t = T[c]; // top, right, bottom, left
      for (let k = 0; k < t.length; k += 2) link(ed[t[k]], ed[t[k + 1]]);
    }
    const pt = (e: number): [number, number] => {
      const idx = e >> 1, i = (idx / nlon) | 0, j = idx - i * nlon, va = f[idx];
      if (e & 1) { const vb = f[idx + nlon]; return [g.lonMin + j * step, g.latMin + (i + (th - va) / (vb - va)) * step]; }
      const vb = f[idx + 1]; return [g.lonMin + (j + (th - va) / (vb - va)) * step, g.latMin + i * step];
    };
    const walk = (start: number) => { // follow a line from one end, marking edges as used
      const line: [number, number][] = []; let prev = -1, cur = start;
      while (cur >= 0 && !seen[cur]) {
        seen[cur] = 1; line.push(pt(cur));
        const a = n0[cur], b = n1[cur]; const nx = a >= 0 && a !== prev && !seen[a] ? a : b >= 0 && b !== prev && !seen[b] ? b : -1;
        prev = cur; cur = nx;
      }
      return line;
    };
    const emit = (line: [number, number][]) => { if (line.length >= 6) feats.push({ type: 'Feature', properties: { hpa: Math.round(th), major: Math.round(th) % (interval * 2) === 0 ? 1 : 0 }, geometry: { type: 'LineString', coordinates: line } }); };
    for (let e = 0; e < nE; e++) if (!seen[e] && n0[e] >= 0 && n1[e] < 0) emit(walk(e)); // open lines start at a loose end
    for (let e = 0; e < nE; e++) if (!seen[e] && n0[e] >= 0) emit(walk(e)); // what remains is closed loops
  }
  return feats;
}

export function haversineNm(a: [number, number], b: [number, number]) {
  const R = 3440.065, r = Math.PI / 180;
  const dLat = (b[0] - a[0]) * r, dLon = (b[1] - a[1]) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
export function bearing(a: [number, number], b: [number, number]) {
  const r = Math.PI / 180, y = Math.sin((b[1] - a[1]) * r) * Math.cos(b[0] * r);
  const x = Math.cos(a[0] * r) * Math.sin(b[0] * r) - Math.sin(a[0] * r) * Math.cos(b[0] * r) * Math.cos((b[1] - a[1]) * r);
  return ((Math.atan2(y, x) / r) + 360) % 360;
}
