// Rebuilds web/src/land-fill.json and land-lines.json from world-atlas land-50m. Needs: npm i polygon-clipping topojson-client (not a project dependency). The source rings jump across the whole map where they cross the antimeridian; this unwraps and splits them, and clips at 84.9 degrees (web-mercator limit).
import pc from 'polygon-clipping';
import { feature, mesh } from 'topojson-client';
import { readFileSync, writeFileSync } from 'node:fs';
const topo = JSON.parse(readFileSync('/home/claude/atlantic-tracker/web/node_modules/world-atlas/land-50m.json'));
const land = feature(topo, topo.objects.land);
const gs = land.features ? land.features.map((f) => f.geometry) : [land.geometry];
const polys = gs.flatMap((g) => (g.type === 'MultiPolygon' ? g.coordinates : [g.coordinates]));
const MAXLAT = 84.9, S = 10, R = (n) => Math.round(n * 1e4) / 1e4;
/** The source rings jump from -180 to +180 across the whole map where they cross the antimeridian: unwrap them into one continuous longitude run. */
function unwrap(r) {
  const o = [[r[0][0], r[0][1]]]; let off = 0;
  for (let i = 1; i < r.length; i++) { const dx = r[i][0] - r[i - 1][0]; if (dx > 180) off -= 360; else if (dx < -180) off += 360; o.push([r[i][0] + off, r[i][1]]); }
  if (off !== 0) { // the ring winds round a pole (Antarctica): close it along the pole
    const pole = r[0][1] < 0 ? -89.999 : 89.999, last = o[o.length - 1];
    o.pop(); o.push([last[0], pole], [o[0][0], pole], o[0]);
  }
  return o;
}
const chunks = [];
for (const poly of polys) {
  const rings = poly.map(unwrap);
  let w = 1e9, e = -1e9, s = 1e9, n = -1e9;
  for (const [x, y] of rings[0]) { w = Math.min(w, x); e = Math.max(e, x); s = Math.min(s, y); n = Math.max(n, y); }
  if (e - w <= S && n - s <= S && w >= -180 && e <= 180 && n <= MAXLAT && s >= -MAXLAT) { chunks.push(rings); continue; }
  for (let x0 = Math.floor(w / S) * S; x0 < e; x0 += S) for (let y0 = Math.floor(s / S) * S; y0 < n; y0 += S) {
    const ya = Math.max(y0, -MAXLAT), yb = Math.min(y0 + S, MAXLAT); if (yb <= ya) continue;
    const shift = x0 >= 180 ? -360 : x0 < -180 ? 360 : 0;
    for (const p of pc.intersection(rings, [[[x0, ya], [x0 + S, ya], [x0 + S, yb], [x0, yb], [x0, ya]]])) chunks.push(p.map((ring) => ring.map(([x, y]) => [x + shift, y])));
  }
}
writeFileSync('land-fill.json', JSON.stringify({ type: 'FeatureCollection', features: chunks.map((c) => ({ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: c.map((ring) => ring.map(([x, y]) => [R(x), R(y)])) } })) }));
const m = mesh(topo, topo.objects.land);
const out = [];
for (const l of (m.type === 'MultiLineString' ? m.coordinates : [m.coordinates])) { // cut where a line jumps across the antimeridian or beyond the mercator limit
  let cur = []; for (const p of l) { const prev = cur[cur.length - 1]; if (Math.abs(p[1]) > MAXLAT || (prev && Math.abs(p[0] - prev[0]) > 180)) { if (cur.length > 1) out.push(cur); cur = Math.abs(p[1]) > MAXLAT ? [] : [p]; } else cur.push(p); }
  if (cur.length > 1) out.push(cur);
}
writeFileSync('land-lines.json', JSON.stringify({ type: 'Feature', properties: {}, geometry: { type: 'MultiLineString', coordinates: out.map((l) => l.map(([x, y]) => [R(x), R(y)])) } }));
console.log(chunks.length, 'chunks', out.length, 'lines');
