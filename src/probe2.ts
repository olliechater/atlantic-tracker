/**
 * npm run probe2 [lat] [lon] [YYYY-MM-DD]
 * Tries candidate Open-Meteo models for the variables ERA5-Ocean did not return.
 * Model names are UNVERIFIED guesses from the docs; FAILED lines show the API's own reason.
 */
const lat = process.argv[2] ?? '25';
const lon = process.argv[3] ?? '-35';
const day = process.argv[4] ?? '2026-11-17';

const MARINE = 'https://marine-api.open-meteo.com/v1/marine';
const ARCHIVE = 'https://archive-api.open-meteo.com/v1/archive';

const tests: { label: string; base: string; vars: string[]; models?: string; extra?: Record<string, string> }[] = [
  ...['meteofrance_wave', 'ecmwf_wam025', 'ncep_gfswave025', 'best_match', ''].map((m) => ({
    label: `swell/windwave via ${m || '(no models param)'}`, base: MARINE, models: m || undefined,
    vars: ['swell_wave_height', 'swell_wave_direction', 'swell_wave_period', 'wind_wave_height'],
  })),
  ...['meteofrance_currents', 'meteofrance_smoc', 'best_match', ''].map((m) => ({
    label: `currents via ${m || '(no models param)'}`, base: MARINE, models: m || undefined,
    vars: ['ocean_current_velocity', 'ocean_current_direction'],
    extra: { current_velocity_unit: 'kn' },
  })),
  ...['meteofrance_sst', 'best_match', ''].map((m) => ({
    label: `sea temp via ${m || '(no models param)'}`, base: MARINE, models: m || undefined,
    vars: ['sea_surface_temperature'],
  })),
  { label: 'sea temp via archive API (ERA5)', base: ARCHIVE, vars: ['sea_surface_temperature'] },
];

for (const t of tests) {
  const q = new URLSearchParams({
    latitude: lat, longitude: lon, start_date: day, end_date: day,
    hourly: t.vars.join(','), timezone: 'GMT', ...(t.models ? { models: t.models } : {}), ...(t.extra ?? {}),
  });
  console.log(`\n-- ${t.label}`);
  try {
    const res = await fetch(`${t.base}?${q}`);
    const body: any = await res.json();
    if (!res.ok || body.error) { console.log(`   FAILED ${res.status}: ${body.reason ?? ''}`); continue; }
    for (const v of t.vars) {
      // multi-model responses can suffix names; accept any key starting with the variable
      const key = Object.keys(body.hourly ?? {}).find((k) => k === v || k.startsWith(v + '_')) ?? v;
      const arr: any[] = body.hourly?.[key] ?? [];
      const n = arr.filter((x) => typeof x === 'number').length;
      console.log(`   ${n ? 'OK  ' : 'NONE'} ${key.padEnd(34)} ${n}/${arr.length}  units=${body.hourly_units?.[key] ?? '?'}  sample=${arr.find((x) => x != null) ?? '-'}`);
    }
  } catch (e: any) {
    console.log('   ERROR:', e.message);
  }
}
console.log('\nPaste this whole output back to Claude.');
