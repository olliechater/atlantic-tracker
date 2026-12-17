import test from 'node:test';
import assert from 'node:assert/strict';
import { START, FINISH, cleanFixes, profileOf, referenceAt, partialReferenceAt, shapeBands, attempted, isNonStarter, deviation, frame, GRID, type TrackLite, type Fix } from '../web/src/analysis.ts';

const lerp = (a: number, b: number, f: number) => a + (b - a) * f;
// a synthetic boat: straight line start -> finish with an optional bulge north/south (degrees of latitude) mid-way, reporting every `step` hours
function boat(id: string, bulge: number, hours: number, t0 = 1_000_000): TrackLite {
  const pts: Fix[] = []; const n = 60;
  for (let i = 0; i <= n; i++) { const f = i / n; pts.push([t0 + f * hours * 3600, lerp(START.lat, FINISH.lat, f) + bulge * Math.sin(Math.PI * f), lerp(START.lon, FINISH.lon, f)]); }
  { const l = pts[pts.length - 1]; pts.push([l[0] + 3600, l[1], l[2]]); } // moored: a second report at the same spot
  return { id, name: id, pts };
}
const profs = (ts: TrackLite[]) => new Map(ts.map((t) => [t.id, profileOf(t.pts)]));

test('frame: start is progress 0, finish is progress 1, north is positive cross-track', () => {
  assert.ok(Math.abs(frame(START.lat, START.lon).s) < 1e-9);
  assert.ok(Math.abs(frame(FINISH.lat, FINISH.lon).s - 1) < 1e-9);
  assert.ok(frame(lerp(START.lat, FINISH.lat, 0.5) + 1, lerp(START.lon, FINISH.lon, 0.5)).c > 0);
});

test('profile: finish is detected and the profile fills the whole course', () => {
  const p = profileOf(boat('a', 0, 300).pts);
  assert.ok(p.finishT != null); assert.equal(p.viaCV, false);
  assert.ok(p.c[0] != null && p.c[GRID - 1] != null);
  assert.ok(Math.abs(p.c[80]!) < 1);
});

test('reference only uses boats that have finished by the chosen time, and changes as more finish', () => {
  const a = boat('a', 0, 300), b = boat('b', 1, 330), c = boat('c', -1, 360);
  const ts = [a, b, c], p = profs(ts);
  const t0 = 1_000_000;
  assert.equal(referenceAt(ts, p, t0 + 100 * 3600, true), null);
  const r1 = referenceAt(ts, p, t0 + 310 * 3600, true)!; assert.deepEqual(r1.finishers, ['a']);
  const r3 = referenceAt(ts, p, t0 + 400 * 3600, true)!; assert.equal(r3.finishers.length, 3);
  assert.ok(r3.maxC[80] > r3.avgC[80] && r3.minC[80] < r3.avgC[80]);
  assert.equal(r3.fastest.id, 'a');
});

test('boats that pass Cape Verde are left out of the reference when asked', () => {
  const a = boat('a', 0, 300);
  const via: [number, number][] = [[START.lat, START.lon], [16.5, -23.5], [FINISH.lat, FINISH.lon]]; const pts: Fix[] = [];
  for (let i = 0; i <= 80; i++) { const f = i / 80, seg = f < 0.5 ? 0 : 1, g = f < 0.5 ? f * 2 : (f - 0.5) * 2; pts.push([1_000_000 + f * 320 * 3600, lerp(via[seg][0], via[seg + 1][0], g), lerp(via[seg][1], via[seg + 1][1], g)]); }
  { const l = pts[pts.length - 1]; pts.push([l[0] + 3600, l[1], l[2]]); }
  const south: TrackLite = { id: 's', name: 's', pts };
  const p = profs([a, south]);
  assert.equal(p.get('s')!.viaCV, true);
  assert.deepEqual(referenceAt([a, south], p, 1_000_000 + 400 * 3600, true)!.finishers, ['a']);
  assert.equal(referenceAt([a, south], p, 1_000_000 + 400 * 3600, false)!.finishers.length, 2);
});

test('deviation: a boat 60 nm north of the average reports about +60 nm and its time gap', () => {
  const a = boat('a', 0, 300), b = boat('b', 1, 330);
  const ts = [a, b], p = profs(ts);
  const ref = referenceAt([a], p, 1_000_000 + 400 * 3600, true)!;
  const d = deviation(p.get('b')!, 1_000_000 + 400 * 3600, ref.avgC, ref.avgT)!;
  assert.ok(d.maxC > 40 && d.maxC < 80, String(d.maxC));
  assert.ok(d.dtS != null && d.dtS > 0);
  assert.ok(d.sailedNm > d.refNm);
});

test('before anyone finishes: a bounding area of every boat and the average of the three furthest along', () => {
  const t0 = 1_000_000, mid = t0 + 100 * 3600;
  const ts = [boat('a', 0, 300), boat('b', 3, 330), boat('c', -3, 360), boat('d', 1, 400)], p = profs(ts);
  assert.equal(referenceAt(ts, p, mid, false), null);
  const r = partialReferenceAt(ts, p, mid)!;
  assert.ok(r.partial && r.partial.boats === 4 && r.partial.leaders.length === 3);
  assert.deepEqual([...r.partial.leaders].sort(), ['a', 'b', 'c']); // the three furthest along (d is slowest)
  const j = 20; // a stretch every boat has reached
  assert.ok(r.maxC[j]! > r.minC[j]! && r.maxC[j]! >= r.avgC[j]! && r.minC[j]! <= r.avgC[j]!);
  assert.equal(r.maxC[GRID - 1], null); // nobody is there yet
  const skip = partialReferenceAt(ts, p, mid, new Set(['b', 'c']))!; assert.equal(skip.partial!.boats, 2);
  assert.equal(shapeBands(r).length, 8); const outer = shapeBands(r)[0].ring; assert.ok(outer.length > 4); // outermost band = the full bounding area
  assert.ok(shapeBands(referenceAt(ts, p, t0 + 400 * 3600, false)!).length === 8);
});

test('a boat that turns for Portugal never counts as having attempted the crossing', () => {
  const pt: Fix[] = []; for (let i = 0; i <= 40; i++) pt.push([1_000_000 + i * 3600, lerp(START.lat, 38.7, i / 40), lerp(START.lon, -9.1, i / 40)]);
  assert.equal(attempted(profileOf(pt)), false);
  assert.equal(attempted(profileOf(boat('a', 0, 300).pts)), true);
  assert.equal(attempted(profileOf(boat('a', 0, 300).pts.slice(0, 8))), true); // ~13% of the way is an attempt
});

test('a boat that sailed west for a day and then turned for Portugal still did not attempt the crossing', () => {
  const t0 = 1_000_000, pts: Fix[] = [];
  for (let i = 0; i <= 10; i++) pts.push([t0 + i * 3600 * 3, lerp(START.lat, START.lat - 1, i / 10), lerp(START.lon, START.lon - 3.5, i / 10)]); // ~5% west
  for (let i = 1; i <= 30; i++) pts.push([t0 + (10 + i) * 3600 * 3, lerp(START.lat - 1, 38.7, i / 30), lerp(START.lon - 3.5, -9.1, i / 30)]);
  const p = profileOf(pts); assert.ok(p.maxS > 0.04); assert.equal(attempted(p), false);
});

test('boats on the known non-starter list are matched whatever the spelling', () => {
  assert.ok(isNonStarter('Firesong') && isNonStarter('FREE AT LAST') && isNonStarter(' free  at-last '));
  assert.equal(isNonStarter('Hummingbird'), false);
});

test('finish = closest approach to the finish line, not when the boat slows down further out', () => {
  const pts: Fix[] = []; const t0 = 1_000_000;
  // slow (3 kn) hour-long stretch 3 nm out, then 7 kn in to the bay
  for (let h = 0; h < 40; h++) { const nmToGo = Math.max(0, 200 - h * 7); pts.push([t0 + h * 3600, FINISH.lat, FINISH.lon + (nmToGo / 60) / Math.cos((FINISH.lat * Math.PI) / 180)]); }
  const arrive = pts.findIndex((q) => Math.abs(q[2] - FINISH.lon) < 1e-9);
  const ft = profileOf(pts).finishT!; assert.ok(ft >= pts[arrive - 1][0] && ft <= pts[arrive][0], `${ft}`);
  assert.equal(profileOf(pts.slice(0, arrive - 1)).finishT, null); // still 7+ nm out
});

test('cleanFixes drops bogus reports at the finish a day early', () => {
  const t0 = 2_000_000, nearF: Fix[] = [[t0 + 6 * 3600, FINISH.lat + 0.01, FINISH.lon], [t0 + 6 * 3600 + 600, FINISH.lat, FINISH.lon]];
  const pts: Fix[] = [[t0, 14.5, -58.3], [t0 + 4 * 3600, 14.51, -58.9], ...nearF, [t0 + 16 * 3600, 14.52, -59.4], [t0 + 20 * 3600, 14.55, -59.9]];
  const c = cleanFixes(pts); assert.equal(c.length, 4); assert.ok(c.every((q) => Math.abs(q[1] - FINISH.lat) > 0.3));
});

test('cleanFixes keeps a jump that is never undone', () => {
  const t0 = 3_000_000; const pts: Fix[] = [[t0, 16.9, -25], [t0 + 3600, 16.9, -25], [t0 + 24 * 3600, 38.77, -9.14]];
  assert.equal(cleanFixes(pts).length, 3);
});
