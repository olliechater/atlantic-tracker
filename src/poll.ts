import { readFileSync, existsSync } from 'node:fs';
import { openDb, insertFixes } from './db.ts';
import { makeSource, type SourceConfig } from './sources.ts';
import { backfill } from './weather.ts';

const FOUR_HOURS = 4 * 3600_000;

export async function pollOnce(cfgPath = 'config.json') {
  if (!existsSync(cfgPath)) throw new Error(`Missing ${cfgPath}; copy config.example.json`);
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as { boat: string; source: SourceConfig };
  const db = openDb();
  const src = makeSource(cfg.source);
  const ran = new Date().toISOString();
  const logPoll = db.prepare(`INSERT INTO poll_log (ran_utc, source, status, fixes_seen, fixes_new, detail) VALUES (?,?,?,?,?,?)`);
  try {
    const fixes = await src.fetchFixes();            // one request per poll
    const added = insertFixes(db, fixes);            // duplicates ignored
    logPoll.run(ran, src.name, 'ok', fixes.length, added, null);
    console.log(`[${ran}] ${src.name}: ${fixes.length} fixes seen, ${added} new`);
  } catch (e: any) {
    logPoll.run(ran, src.name, 'error', null, null, String(e?.message ?? e));
    console.error(`[${ran}] position fetch failed: ${e?.message ?? e} (stored data untouched)`);
  }
  try {
    console.log('weather backfill:', await backfill(db, cfg.boat));
  } catch (e: any) {
    console.error('weather backfill failed:', e?.message ?? e);
  }
  db.close();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await pollOnce();
  if (process.argv.includes('--loop')) {
    setInterval(() => pollOnce().catch(console.error), FOUR_HOURS);
    console.log('Polling every 4 hours. Ctrl-C to stop.');
  }
}
