/**
 * Run locally: npm run probe [lat] [lon] [YYYY-MM-DD]
 * Tests which Open-Meteo variables really return data for a mid-Atlantic point and a past date.
 * Defaults: 25N 35W, 10 days ago.
 */
import { SOURCES } from './weather.ts';

const lat = process.argv[2] ?? '25';
const lon = process.argv[3] ?? '-35';
const day = process.argv[4] ?? new Date(Date.now() - 10 * 86400_000).toISOString().slice(0, 10);

for (const s of SOURCES) {
  const q = new URLSearchParams({
    latitude: lat, longitude: lon, start_date: day, end_date: day,
    hourly: Object.keys(s.vars).join(','), timezone: 'GMT', ...s.params,
  });
  const url = `${s.url}?${q}`;
  console.log(`\n== ${s.id}\n${url}`);
  try {
    const res = await fetch(url);
    const body: any = await res.json();
    if (!res.ok || body.error) { console.log('FAILED:', res.status, body.reason ?? ''); continue; }
    for (const api of Object.keys(s.vars)) {
      const arr: any[] = body.hourly?.[api] ?? [];
      const n = arr.filter((v) => typeof v === 'number').length;
      console.log(`${n ? 'OK  ' : 'NONE'} ${api.padEnd(26)} ${n}/${arr.length} values  units=${body.hourly_units?.[api] ?? '?'}  sample=${arr.find((v) => v != null) ?? '-'}`);
    }
  } catch (e: any) {
    console.log('ERROR:', e.message);
  }
}
console.log('\nIf a variable shows NONE or the request FAILED, tell Claude which, and the model/params get adjusted.');
