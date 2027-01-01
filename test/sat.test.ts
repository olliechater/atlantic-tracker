import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { frameKey, keyToWmsTime, planKeys, SAT_LAYERS, updateSat, wmsUrl } from '../src/sat.ts';

const ir = SAT_LAYERS.find((l) => l.id === 'ir4')!, sst = SAT_LAYERS.find((l) => l.id === 'sst3')!;
test('frame keys round-trip to WMS times', () => {
  const k = frameKey(Date.parse('2026-11-28T08:30:00Z') / 1000, 3600);
  assert.equal(k, '2026-11-28T08-00-00Z'); assert.equal(keyToWmsTime(k), '2026-11-28T08:00:00Z');
  assert.equal(frameKey(Date.parse('2026-11-25T13:00:00Z') / 1000, 86400), '2026-11-25');
  assert.ok(wmsUrl(ir, k).includes('TIME=2026-11-28T08:00:00Z') && wmsUrl(sst, '2026-11-25').includes('TIME=2026-11-25'));
});
test('plans hourly keys inside the window', () => {
  const a = Date.parse('2026-11-22T00:00:00Z') / 1000;
  assert.equal(planKeys(ir, a, a + 3 * 3600).length, 4);
});
test('downloads only missing frames, skips blank answers, keeps what it already has', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sat-'));
  const from = Date.parse('2026-11-22T00:00:00Z') / 1000, now = from + 30 * 3600;
  const fetcher = async (u: string) => ({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(u.includes('T05:') ? 100 : 70000) });
  const idx = await updateSat({ dataDir: dir, prev: null, fromSec: from, endSec: from + 999 * 3600, nowSec: now, fetcher: fetcher as any });
  assert.ok(idx.layers.ir4.frames.length > 20 && !idx.layers.ir4.frames.includes('2026-11-22T05-00-00Z'));
  assert.ok(readdirSync(path.join(dir, 'sat', 'ir4')).length === idx.layers.ir4.frames.length);
  let calls = 0;
  await updateSat({ dataDir: dir, prev: idx, fromSec: from, endSec: from + 999 * 3600, nowSec: now, fetcher: (async (u: string) => { calls++; return fetcher(u); }) as any });
  assert.equal(calls, 0, 'nothing new to fetch');
});
