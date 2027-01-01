// One-off diagnostics on the published tracks (run by .github/workflows/diag.yml, result in the log).
import { cleanFixes, profileOf, attempted, isNonStarter, MAX_KN } from '../web/src/analysis.ts';
const site = process.argv[2];
const j: any = await (await fetch(`${site}/data/tracks.json?t=${Date.now()}`)).json();
const f = (t: number) => new Date(t * 1000).toISOString().slice(5, 16);
const rows: any[] = [];
for (const b of j.boats) {
  const raw = b.pts as [number, number, number][]; const pts = cleanFixes(raw); const p = profileOf(pts);
  let back = 0, dup = 0; for (let i = 1; i < raw.length; i++) { if (raw[i][0] < raw[i - 1][0]) back++; if (raw[i][0] === raw[i - 1][0]) dup++; }
  rows.push({ name: b.name, n: raw.length, dropped: raw.length - pts.length, back, dup, start: f(p.startT), finish: p.finishT ? f(p.finishT) : null, dur: p.finishT ? +((p.finishT - p.startT) / 86400).toFixed(2) : null, cv: p.viaCV, att: attempted(p), ns: isNonStarter(b.name), last: f(raw[raw.length - 1][0]) });
}
const fin = rows.filter((r) => r.dur != null);
console.log(`boats ${rows.length}, finished ${fin.length}, viaCV finishers ${fin.filter((r) => r.cv).length}`);
const by = (a: any[], k: string, dir = 1) => [...a].sort((x, y) => dir * (x[k] - y[k]));
console.log('SLOWEST all:', JSON.stringify(by(fin, 'dur', -1).slice(0, 6).map((r) => [r.name, r.dur, r.cv ? 'CV' : ''])));
console.log('SLOWEST excl CV:', JSON.stringify(by(fin.filter((r) => !r.cv), 'dur', -1).slice(0, 4).map((r) => [r.name, r.dur])));
console.log('FASTEST:', JSON.stringify(by(fin, 'dur').slice(0, 3).map((r) => [r.name, r.dur])));
console.log('CV finishers:', JSON.stringify(fin.filter((r) => r.cv).map((r) => [r.name, r.dur, r.finish])));
console.log('NOT finished (attempted, not non-starter):', JSON.stringify(rows.filter((r) => r.dur == null && r.att && !r.ns).map((r) => [r.name, r.last, r.n])));
console.log('non-monotonic / duplicate timestamps:', JSON.stringify(rows.filter((r) => r.back || r.dup > 3).map((r) => [r.name, r.back, r.dup])));
console.log('fixes dropped as impossible (>' + MAX_KN + ' kn):', JSON.stringify(rows.filter((r) => r.dropped).map((r) => [r.name, r.dropped])));
console.log('last finish:', fin.length ? by(fin, 'dur', -1)[0].finish : null, ' latest fix any boat:', rows.map((r) => r.last).sort().pop());
console.log('finishers by day:', JSON.stringify(fin.reduce((m: any, r) => ((m[r.finish.slice(0, 5)] = (m[r.finish.slice(0, 5)] ?? 0) + 1), m), {})));

import { referenceAt, GRID } from '../web/src/analysis.ts';
import { legs } from '../web/src/analytics.ts';
{
  const tracks = j.boats.map((b: any) => ({ ...b, pts: cleanFixes(b.pts) }));
  const profiles = new Map(tracks.map((t: any) => [t.id, profileOf(t.pts)] as [string, any]));
  for (const [label, skipCV] of [['ALL boats', false], ['without CV boats', true]] as const) {
    const use = tracks.filter((t: any) => !skipCV || !profiles.get(t.id).viaCV).filter((t: any) => { const p = profiles.get(t.id); return attempted(p) && !isNonStarter(t.name); });
    const ref = referenceAt(use, profiles, 1e12, false);
    const fin = ref!.finishers.map((id: string) => { const p = profiles.get(id), t = tracks.find((x: any) => x.id === id); return { name: t.name, dur: (p.finishT - p.startT) / 86400, nm: legs(t.pts.filter((q: number[]) => q[0] <= p.finishT + 1)).reduce((a: number, l: any) => a + l.nm, 0), cv: p.viaCV, c0: p.c[0], cN: p.c[GRID - 1] }; });
    const slow = fin.reduce((a: any, b: any) => (b.dur > a.dur ? b : a)), direct = fin.reduce((a: any, b: any) => (b.nm < a.nm ? b : a));
    console.log(`${label}: reference finishers ${fin.length}; slowest ${slow.name} ${slow.dur.toFixed(2)} d; most direct ${direct.name} ${Math.round(direct.nm)} nm; fastest ${ref!.fastest.name}`);
    console.log(`  CV boats in reference: ${JSON.stringify(fin.filter((x: any) => x.cv).map((x: any) => [x.name, x.dur.toFixed(1), Math.round(x.nm)]))}`);
  }
  const miss = [...profiles].filter(([id, p]: any) => p.finishT != null && (p.c[0] == null || p.c[GRID - 1] == null)).map(([id]: any) => tracks.find((t: any) => t.id === id).name);
  console.log('finishers with an empty end of the course frame (left out of the reference):', JSON.stringify(miss));
}
