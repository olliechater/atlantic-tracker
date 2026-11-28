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
export function renderScalar(values: GridValues, g: GridSpec, stops: Stop[], alpha = 0.78, pxPerDeg = 8) {
  const W = Math.round((g.lonMax - g.lonMin) * pxPerDeg);
  const y0 = mercY(g.latMax), y1 = mercY(g.latMin);
  const H = Math.round(((y0 - y1) / ((g.lonMax - g.lonMin) * Math.PI / 180)) * W);
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const ctx = c.getContext('2d')!; const img = ctx.createImageData(W, H);
  for (let y = 0; y < H; y++) {
    const lat = invMercY(y0 + ((y1 - y0) * (y + 0.5)) / H);
    for (let x = 0; x < W; x++) {
      const lon = g.lonMin + ((g.lonMax - g.lonMin) * (x + 0.5)) / W;
      const v = bilinear(values, g, lat, lon);
      if (v == null) continue;
      const [r, gg, b] = colorRGB(stops, v); const o = (y * W + x) * 4;
      img.data[o] = r; img.data[o + 1] = gg; img.data[o + 2] = b; img.data[o + 3] = alpha * 255;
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
export function isolines(values: GridValues, g: GridSpec, interval: number, up = 4) {
  const nlat = (g.nlat - 1) * up + 1, nlon = (g.nlon - 1) * up + 1, step = g.step / up;
  const f = new Float32Array(nlat * nlon);
  for (let i = 0; i < nlat; i++) for (let j = 0; j < nlon; j++) {
    const v = bilinear(values, g, g.latMin + i * step, g.lonMin + j * step);
    f[i * nlon + j] = v == null ? NaN : v;
  }
  let lo = Infinity, hi = -Infinity;
  for (const v of f) if (!Number.isNaN(v)) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
  const feats: any[] = [];
  if (!isFinite(lo)) return feats;
  const pos = (i: number, j: number): [number, number] => [g.lonMin + j * step, g.latMin + i * step];
  for (let th = Math.ceil(lo / interval) * interval; th <= hi; th += interval) {
    const segs: [[number, number], [number, number]][] = [];
    const at = (i: number, j: number) => f[i * nlon + j];
    const interp = (a: [number, number], va: number, b: [number, number], vb: number): [number, number] => {
      const t = (th - va) / (vb - va); return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    };
    for (let i = 0; i < nlat - 1; i++) for (let j = 0; j < nlon - 1; j++) {
      const v0 = at(i, j), v1 = at(i, j + 1), v2 = at(i + 1, j + 1), v3 = at(i + 1, j);
      if (Number.isNaN(v0 + v1 + v2 + v3)) continue;
      const p0 = pos(i, j), p1 = pos(i, j + 1), p2 = pos(i + 1, j + 1), p3 = pos(i + 1, j);
      const c = (v0 >= th ? 1 : 0) | (v1 >= th ? 2 : 0) | (v2 >= th ? 4 : 0) | (v3 >= th ? 8 : 0);
      if (c === 0 || c === 15) continue;
      const e = [() => interp(p0, v0, p1, v1), () => interp(p1, v1, p2, v2), () => interp(p3, v3, p2, v2), () => interp(p0, v0, p3, v3)];
      // edges: 0 top(p0-p1) 1 right(p1-p2) 2 bottom(p3-p2) 3 left(p0-p3)
      const tbl: Record<number, number[][]> = {
        1: [[3, 0]], 2: [[0, 1]], 3: [[3, 1]], 4: [[1, 2]], 5: [[3, 0], [1, 2]], 6: [[0, 2]], 7: [[3, 2]],
        8: [[2, 3]], 9: [[0, 2]], 10: [[0, 1], [2, 3]], 11: [[1, 2]], 12: [[1, 3]], 13: [[0, 1]], 14: [[3, 0]],
      };
      for (const [a, b] of tbl[c]) segs.push([e[a](), e[b]()]);
    }
    // join segments into polylines by endpoint
    const key = (p: [number, number]) => `${Math.round(p[0] * 1e4)},${Math.round(p[1] * 1e4)}`;
    const ends = new Map<string, number[]>();
    segs.forEach((s, k) => { for (const p of s) { const kk = key(p); (ends.get(kk) ?? ends.set(kk, []).get(kk)!).push(k); } });
    const used = new Uint8Array(segs.length);
    for (let k = 0; k < segs.length; k++) {
      if (used[k]) continue; used[k] = 1;
      const line = [segs[k][0], segs[k][1]];
      for (const dir of [1, 0]) {
        for (;;) {
          const tip = dir ? line[line.length - 1] : line[0];
          const nxt = (ends.get(key(tip)) ?? []).find((q) => !used[q]);
          if (nxt === undefined) break;
          used[nxt] = 1;
          const [a, b] = segs[nxt]; const nextPt = key(a) === key(tip) ? b : a;
          if (dir) line.push(nextPt); else line.unshift(nextPt);
        }
      }
      if (line.length >= 6) feats.push({ type: 'Feature', properties: { hpa: Math.round(th), major: Math.round(th) % (interval * 2) === 0 ? 1 : 0 }, geometry: { type: 'LineString', coordinates: line } });
    }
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
