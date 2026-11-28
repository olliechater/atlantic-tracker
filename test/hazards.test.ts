import test from 'node:test';
import assert from 'node:assert/strict';
import { coordsIn, nearRoute, fetchHazards } from '../src/hazards.ts';

test('coordinates are parsed and route proximity detected', () => {
  const c = coordsIn('DERELICT VESSEL IN 25-30.0N 030-15.0W. KEEP CLEAR.');
  assert.equal(c.length, 1); assert.ok(Math.abs(c[0].lat - 25.5) < 1e-9); assert.ok(Math.abs(c[0].lon + 30.25) < 1e-9);
  assert.equal(nearRoute('BUOY ADRIFT 41-10N 050-00W'), false);
  assert.equal(nearRoute('BUOY ADRIFT 18-10N 050-00W'), true);
});

test('outages fail soft and are reported as unavailable, not as all-clear', async () => {
  const h = await fetchHazards(async () => { throw new Error('down'); });
  assert.deepEqual(h.sources, { nga: 'unavailable', nhc: 'unavailable' });
  assert.equal(h.warnings.length, 0);
});

test('NGA + NHC payloads are mapped and filtered to the route', async () => {
  const f = async (u: string) => ({ ok: true, json: async () =>
    u.includes('nhc') ? { activeStorms: [{ name: 'Test', classification: 'TS', latitudeNumeric: 15, longitudeNumeric: -45, intensity: 40 }] }
      : { 'broadcast-warn': [{ msgNumber: 1, msgYear: 2026, text: 'HAZARD 20-00N 040-00W', issueDate: 'x' }, { msgNumber: 2, msgYear: 2026, text: 'FAR AWAY 60-00N 010-00E' }] } });
  const h = await fetchHazards(f as any);
  assert.equal(h.sources.nga, 'ok'); assert.equal(h.storms.length, 1);
  assert.equal(h.warnings.length, 2); // same fake list returned for both areas; only the route-area one is kept from each
  assert.ok(h.warnings.every((w) => w.nearRoute));
});
