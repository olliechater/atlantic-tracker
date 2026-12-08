import test from 'node:test';
import assert from 'node:assert/strict';
import { START, FINISH, profileOf, referenceAt, deviation, frame, GRID, type TrackLite, type Fix } from '../web/src/analysis.ts';

const lerp = (a: number, b: number, f: number) => a + (b - a) * f;
// a synthetic boat: straight line start -> finish with an optional bulge north/south (degrees of latitude) mid-way, reporting every `step` hours
function boat(id: string, bulge: number, hours: number, t0 = 1_000_000): TrackLite {
  const pts: Fix[] = []; const n = 60;
  for (let i = 0; i <= n; i++) { const f = i / n; pts.push([t0 + f * hours * 3600, lerp(START.lat, FINISH.lat, f) + bulge * Math.sin(Math.PI * f), lerp(START.lon, FINISH.lon, f)]); }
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
