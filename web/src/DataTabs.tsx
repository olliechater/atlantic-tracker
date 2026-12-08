import { useMemo, useState, type ReactNode } from 'react';
import type { Track } from './api';
import type { Profile, Reference } from './analysis';
import { GRID } from './analysis';
import { dailyRuns, eligible, exposure, extremeLegs, fullDays, groupStats, leaderboard, legs, mean, median, paceIndex, rankSeries, segmentGains, segmentWeather, speedBins, spreadSeries, wxAt, type RW, DAY } from './analytics';

const PAL = ['#ffb300', '#4fc3f7', '#f06292', '#81c784', '#ba68c8', '#ff8a65', '#4db6ac', '#fff176', '#90a4ae', '#a1887f'];
const fmtD = (t: number) => new Date(t * 1000).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' });
const fmtDay = (t: number) => new Date(t * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const f0 = (n: number) => (Number.isFinite(n) ? Math.round(n).toLocaleString() : '–');
const f1 = (n: number | null | undefined) => (n == null || !Number.isFinite(n) ? '–' : n.toFixed(1));
const dur = (s: number) => { const h = Math.round(s / 3600); return h >= 48 ? `${Math.floor(h / 24)} d ${h % 24} h` : `${h} h`; };

interface S { id: string; label: string; color: string; y: (number | null)[]; w?: number; dash?: string; op?: number }
function Chart({ xs, series, xFmt, yFmt = (v: number) => String(Math.round(v)), now, yRev, h = 150, yMin, bars, xRev }: { xRev?: boolean; xs: number[]; series: S[]; xFmt: (x: number) => string; yFmt?: (v: number) => string; now?: number; yRev?: boolean; h?: number; yMin?: number; bars?: boolean }) {
  const W = 360, L = 34, Rr = 8, T = 8, B = 18;
  const vals = series.flatMap((s) => s.y).filter((v): v is number => v != null && Number.isFinite(v));
  if (!xs.length || !vals.length) return <div className="note">Nothing to plot yet.</div>;
  let lo = yMin ?? Math.min(...vals), hi = Math.max(...vals); if (hi - lo < 1e-6) hi = lo + 1;
  const x0 = xs[0], x1 = xs[xs.length - 1] || x0 + 1, X = (x: number) => { const f = (x - x0) / (x1 - x0 || 1); return L + (xRev ? 1 - f : f) * (W - L - Rr); };
  const Y = (v: number) => { const f = (v - lo) / (hi - lo); return T + (yRev ? f : 1 - f) * (h - T - B); };
  const path = (s: S) => { let d = '', pen = false; s.y.forEach((v, i) => { if (v == null || !Number.isFinite(v)) { pen = false; return; } d += `${pen ? 'L' : 'M'}${X(xs[i]).toFixed(1)},${Y(v).toFixed(1)}`; pen = true; }); return d; };
  const yt = [0, 1, 2, 3].map((k) => lo + ((hi - lo) * k) / 3), xt = [0, 1, 2, 3].map((k) => x0 + ((x1 - x0) * k) / 3);
  const bw = Math.max(2, ((W - L - Rr) / Math.max(1, xs.length)) * 0.7 / Math.max(1, series.length));
  return (
    <svg className="anachart" viewBox={`0 0 ${W} ${h}`}>
      {yt.map((v, i) => <g key={i}><line x1={L} x2={W - Rr} y1={Y(v)} y2={Y(v)} stroke="rgba(255,255,255,.08)" /><text x={L - 3} y={Y(v) + 3} textAnchor="end" className="ct">{yFmt(v)}</text></g>)}
      {xt.map((x, i) => <text key={i} x={X(x)} y={h - 4} textAnchor={(xRev ? 3 - i : i) === 0 ? 'start' : (xRev ? 3 - i : i) === 3 ? 'end' : 'middle'} className="ct">{xFmt(x)}</text>)}
      {now != null && now >= x0 && now <= x1 && <line x1={X(now)} x2={X(now)} y1={T} y2={h - B} stroke="#fff" strokeOpacity=".5" strokeDasharray="3 3" />}
      {bars ? series.map((s, si) => s.y.map((v, i) => (v == null ? null : <rect key={`${si}-${i}`} x={X(xs[i]) + si * bw - (series.length * bw) / 2} y={Y(v)} width={bw} height={Math.max(0, Y(lo) - Y(v))} fill={s.color} opacity={s.op ?? 0.9} />)))
        : series.map((s) => <path key={s.id} d={path(s)} fill="none" stroke={s.color} strokeWidth={s.w ?? 1.5} strokeDasharray={s.dash} opacity={s.op ?? 1} strokeLinejoin="round" />)}
    </svg>
  );
}
const Key = ({ items }: { items: { label: string; color: string }[] }) => <div className="chartkey" style={{ flexWrap: 'wrap' }}>{items.map((i) => <span key={i.label} style={{ color: i.color }}>━ {i.label}</span>)}</div>;
function Tbl({ head, rows }: { head: string[]; rows: ReactNode[][] }) {
  return <table className="kv tight"><thead><tr>{head.map((h, i) => <th key={i}>{h}</th>)}</tr></thead><tbody>{rows.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j}>{c}</td>)}</tr>)}</tbody></table>;
}

const TABS = ['Route', 'Speed', 'Daily runs', 'Leaderboard', 'Latitude', 'Weather', 'Spread'] as const;
type Tab = (typeof TABS)[number];
const WX = [['wind_speed_kn', 'Wind (kn)'], ['wave_height_m', 'Waves (m)'], ['current_speed_kn', 'Current (kn)']] as const;

export default function DataTabs({ tracks, profiles, tEff, nowS, exclCV, masterId, ticked, rws, reference, onPick, onPlay, playing, route, onClose }: {
  tracks: Track[]; profiles: Map<string, Profile> | null; tEff: number; nowS: number; exclCV: boolean; masterId: string | null; ticked: string[];
  rws: Map<string, RW> | null; reference: Reference | null; onPick(id: string): void; onPlay(): void; playing: boolean; route: ReactNode; onClose(): void;
}) {
  const [tab, setTab] = useState<Tab>('Route');
  const [wxSub, setWxSub] = useState<'Exposure' | 'Pace' | 'Gains'>('Exposure'); const [wxVar, setWxVar] = useState<string>('wind_speed_kn');
  const tq = Math.floor(tEff / 1800) * 1800;
  const el = useMemo(() => (profiles && tab !== 'Route' ? eligible(tracks, profiles, nowS, exclCV) : []), [tracks, profiles, nowS, exclCV, tab]);
  const names = useMemo(() => new Map(tracks.map((t) => [t.id, t.name])), [tracks]);
  const chartIds = useMemo(() => { const s = new Set(el.map((t) => t.id)); const ids = ticked.filter((i) => s.has(i)); return ids.length ? ids : masterId && s.has(masterId) ? [masterId] : []; }, [el, ticked, masterId]);
  const col = (id: string) => PAL[Math.max(0, chartIds.indexOf(id)) % PAL.length];
  const tStart = useMemo(() => (el.length ? Math.min(...el.map((t) => t.pts[0][0])) : 0), [el]);
  const tEnd = useMemo(() => (el.length ? Math.max(...el.map((t) => t.pts[t.pts.length - 1][0])) : 0), [el]);
  const upTo = Math.min(tq, tEnd);
  const cut = (xs: number[]) => xs.filter((x) => x <= upTo);
  const view = (n: number) => (profiles ? (tab === 'Route' ? null : n) : null);
  void view;

  // ---- per-tab data
  const speed = useMemo(() => (tab === 'Speed' && el.length ? speedBins(el, tStart, tEnd) : null), [tab, el, tStart, tEnd]);
  const days = useMemo(() => { if (tab !== 'Daily runs') return null; const per = new Map<string, { t: number; nm: number }[]>(); for (const b of el) { const r = dailyRuns(b.pts, upTo); if (r) per.set(b.id, fullDays(r, b.pts[0][0], upTo)); } return per; }, [tab, el, upTo]);
  const rank = useMemo(() => (tab === 'Leaderboard' && profiles && el.length ? rankSeries(el, profiles, tStart, tEnd) : null), [tab, el, profiles, tStart, tEnd]);
  const spread = useMemo(() => (tab === 'Spread' && profiles && el.length ? spreadSeries(el, profiles, tStart + 86400, tEnd) : null), [tab, el, profiles, tStart, tEnd]);
  const lat = useMemo(() => (tab === 'Latitude' && profiles && el.length ? groupStats(el, profiles, tq) : null), [tab, el, profiles, tq]);
  const pace = useMemo(() => (tab === 'Weather' && wxSub === 'Pace' && rws ? paceIndex(el, rws, tq) : null), [tab, wxSub, el, rws, tq]);

  const body = (() => {
    if (tab === 'Route') return route;
    if (!profiles) return <div className="note">Working…</div>;
    if (!el.length) return <div className="note">No boats to analyse yet.</div>;
    const noBoat = !chartIds.length && <div className="note">Tick a boat in the Boat Selector to plot it here.</div>;

    if (tab === 'Speed' && speed) {
      const xs = Array.from({ length: speed.fleet.length }, (_, i) => speed.t0 + (i + 0.5) * speed.binS), keep = xs.map((x) => x <= upTo);
      const cl = (a: (number | null)[]) => a.map((v, i) => (keep[i] ? v : null));
      const series: S[] = [{ id: 'fleet', label: 'Fleet median', color: '#9aa7b4', y: cl(speed.fleet), w: 2, dash: '4 3' }, ...chartIds.map((id) => ({ id, label: names.get(id)!, color: col(id), y: cl(speed.per.get(id) ?? []) }))];
      return <>
        <div className="note">Average speed over each 6 hours, from the distance between consecutive reports.</div>
        <Chart xs={xs} series={series} xFmt={fmtDay} yFmt={(v) => v.toFixed(0)} now={tq} />
        <Key items={series.map((s) => ({ label: s.label, color: s.color }))} />{noBoat}
        <Tbl head={['Boat', 'Avg kn', 'Fastest leg', 'Slowest leg']} rows={chartIds.map((id) => { const b = tracks.find((t) => t.id === id)!, p = b.pts.filter((x) => x[0] <= tq), L = legs(p), e = extremeLegs(p), d = L.reduce((s, l) => s + l.nm, 0), t = L.length ? p[p.length - 1][0] - p[0][0] : 0;
          return [<span style={{ color: col(id) }}>{names.get(id)}</span>, f1(t ? d / (t / 3600) : null), e ? `${f1(e.fast.kn)} kn · ${fmtDay(e.fast.t)}` : '–', e ? `${f1(e.slow.kn)} kn · ${fmtDay(e.slow.t)}` : '–']; })} />
      </>;
    }

    if (tab === 'Daily runs' && days) {
      const all = [...days].flatMap(([id, d]) => d.map((x) => ({ id, ...x }))), best = [...all].sort((a, b) => b.nm - a.nm).slice(0, 5), worst = [...all].filter((x) => x.nm > 20).sort((a, b) => a.nm - b.nm).slice(0, 3);
      const keys = [...new Set(all.map((x) => x.t))].sort((a, b) => a - b);
      const by = (t: number) => all.filter((x) => x.t === t).map((x) => x.nm);
      const series: S[] = [
        { id: 'best', label: 'Fleet best', color: '#4ade80', y: keys.map((t) => Math.max(...by(t))), w: 1.2, op: 0.7 }, { id: 'med', label: 'Fleet median', color: '#9aa7b4', y: keys.map((t) => median(by(t))), w: 2, dash: '4 3' },
        { id: 'worst', label: 'Fleet slowest', color: '#f87171', y: keys.map((t) => Math.min(...by(t))), w: 1.2, op: 0.7 },
        ...chartIds.map((id) => ({ id, label: names.get(id)!, color: col(id), w: 2, y: keys.map((t) => days.get(id)?.find((x) => x.t === t)?.nm ?? null) }))];
      return <>
        <div className="note">Miles sailed in each ship’s day (12:00 to 12:00 UTC), complete days only. A leg’s distance is shared across days by time.</div>
        <Chart xs={keys} series={series} xFmt={fmtDay} now={tq} yMin={0} />
        <Key items={series.map((s) => ({ label: s.label, color: s.color }))} />{noBoat}
        <div className="wx-h">Best days</div>
        <Tbl head={['Boat', 'Day', 'nm']} rows={best.map((x) => [names.get(x.id), fmtDay(x.t), f0(x.nm)])} />
        <div className="wx-h">Slowest days</div>
        <Tbl head={['Boat', 'Day', 'nm']} rows={worst.map((x) => [names.get(x.id), fmtDay(x.t), f0(x.nm)])} />
        {chartIds.length > 0 && <><div className="wx-h">Average per day</div><Tbl head={['Boat', 'Avg nm', 'Best', 'Days']} rows={chartIds.map((id) => { const d = days.get(id) ?? []; return [<span style={{ color: col(id) }}>{names.get(id)}</span>, f0(mean(d.map((x) => x.nm))), f0(Math.max(...d.map((x) => x.nm))), d.length]; })} />
        </>}
      </>;
    }

    if (tab === 'Leaderboard' && rank) {
      const rows = leaderboard(el, profiles, tq), prev = new Map(leaderboard(el, profiles, tq - DAY).map((r) => [r.id, r.rank])), lead = rows[0]?.dtg ?? 0;
      const xs = cut(rank.ts), series: S[] = chartIds.map((id) => ({ id, label: names.get(id)!, color: col(id), w: 2, y: (rank.per.get(id) ?? []).slice(0, xs.length) }));
      return <>
        <div className="note">Ranked by distance still to go to Rodney Bay at each boat’s latest report; finishers rank by finish time. Press play on the timeline to watch it change.</div>
        <div className="anabtns"><button onClick={onPlay}>{playing ? 'Pause timeline' : 'Play timeline'}</button></div>
        <Tbl head={['#', 'Boat', 'To go', 'Gap', '24 h']} rows={rows.slice(0, 40).map((r) => { const p = prev.get(r.id), d = p == null ? null : p - r.rank;
          return [r.rank, <a className="lnk" onClick={() => onPick(r.id)} style={ticked.includes(r.id) ? { color: col(r.id), fontWeight: 700 } : undefined}>{r.name}{tq - r.lastT > 36 * 3600 ? ' ·' : ''}</a>, r.finished ? 'finished' : `${f0(r.dtg)} nm`, r.finished ? fmtDay(r.finishT!) : r.rank === 1 ? '–' : `+${f0(r.dtg - lead)}`, d == null ? 'new' : d > 0 ? `▲${d}` : d < 0 ? `▼${-d}` : '–']; })} />
        {rows.length > 40 && <div className="note">Showing the first 40 of {rows.length}.</div>}
        <div className="wx-h">Rank over time</div>
        <Chart xs={xs} series={series} xFmt={fmtDay} yRev yMin={1} now={tq} />
        <Key items={series.map((s) => ({ label: s.label, color: s.color }))} />{noBoat}
      </>;
    }

    if (tab === 'Latitude' && lat) {
      const G: ['north' | 'direct' | 'south', string, string][] = [['north', 'Northern', '#4fc3f7'], ['direct', 'Direct', '#9aa7b4'], ['south', 'Southern', '#ff8a65']];
      const xs = Array.from({ length: GRID }, (_, j) => j / (GRID - 1));
      const line = (id: string): (number | null)[] => { const p = profiles.get(id)!; return p.c.map((v, j) => (v != null && p.t[j] != null && p.t[j]! <= tq ? v : null)); };
      const series: S[] = [...el.filter((t) => lat.of.has(t.id) && !chartIds.includes(t.id)).map((t) => ({ id: t.id, label: t.name, color: G.find((g) => g[0] === lat.of.get(t.id))![2], y: line(t.id), w: 1, op: 0.35 })), ...chartIds.map((id) => ({ id, label: names.get(id)!, color: col(id), y: line(id), w: 2.5 }))];
      return <>
        <div className="note">Distance north or south of the straight course (nm) along the way. Boats are grouped by their average from 10 to 80% of the course, with 40 nm either side counted as direct.</div>
        <Chart xs={xs} series={series} xFmt={(x) => (x === 0 ? 'Las Palmas' : x === 1 ? 'Rodney Bay' : `${Math.round(x * 100)}%`)} yFmt={(v) => `${v > 0 ? '+' : ''}${Math.round(v)}`} h={170} xRev />
        <Key items={G.map((g) => ({ label: g[1], color: g[2] }))} />
        <Tbl head={['Route', 'Boats', 'Finished', 'Avg time', 'Best']} rows={G.map(([k, l]) => { const d = lat.g[k].durs; return [l, lat.g[k].n, d.length, d.length ? dur(mean(d)) : '–', d.length ? dur(Math.min(...d)) : '–']; })} />
        <div className="note">Boats need to be 30% of the way before they are grouped. Finish times only count boats that have arrived by the timeline time.</div>
      </>;
    }

    if (tab === 'Spread' && spread) {
      const d = spread.filter((s) => s.t <= upTo), xs = d.map((s) => s.t), cur = d[d.length - 1];
      return <>
        <div className="note">How far apart the fleet is, by distance still to go to Rodney Bay among boats that have reported.</div>
        <Chart xs={xs} series={[{ id: 'r', label: 'Leader to last boat', color: '#ffb300', y: d.map((s) => s.range), w: 2 }, { id: 'i', label: 'Middle half of the fleet', color: '#4fc3f7', y: d.map((s) => s.iqr), w: 2 }]} xFmt={fmtDay} now={tq} yMin={0} />
        <Key items={[{ label: 'Leader to last boat', color: '#ffb300' }, { label: 'Middle half of the fleet', color: '#4fc3f7' }]} />
        {cur && <Tbl head={['At', 'Boats', 'Leader to last', 'Middle half', 'Median to go']} rows={[[fmtD(cur.t), cur.n, `${f0(cur.range)} nm`, `${f0(cur.iqr)} nm`, `${f0(cur.median)} nm`]]} />}
      </>;
    }

    if (tab === 'Weather') {
      const sub = (
        <div className="anaopts" style={{ gridAutoFlow: 'column', gridAutoColumns: '1fr' }}>{(['Exposure', 'Pace', 'Gains'] as const).map((s) => <button key={s} className={`subtab ${wxSub === s ? 'on' : ''}`} onClick={() => setWxSub(s)}>{s}</button>)}</div>);
      if (!rws) return <>{sub}<div className="note">Loading route weather…</div></>;
      const note = <div className="note">Model values at each boat’s position, not measured on the boat.</div>;
      if (wxSub === 'Exposure') {
        const xs = cut(Array.from({ length: Math.max(0, Math.floor((tEnd - tStart) / 21600)) + 1 }, (_, i) => tStart + i * 21600)), v = wxVar;
        const at = (id: string, t: number) => { const b = el.find((x) => x.id === id)!; return t <= b.pts[b.pts.length - 1][0] && t >= b.pts[0][0] ? wxAt(rws.get(id), v, t) : null; };
        const fleetY = xs.map((t) => { const a = el.map((b) => at(b.id, t)).filter((x): x is number => x != null); return a.length ? mean(a) : null; });
        const series: S[] = [{ id: 'f', label: 'Fleet average', color: '#9aa7b4', y: fleetY, w: 2, dash: '4 3' }, ...chartIds.map((id) => ({ id, label: names.get(id)!, color: col(id), y: xs.map((t) => at(id, t)) }))];
        return <>{sub}{note}
          <select value={wxVar} onChange={(e) => setWxVar(e.target.value)} className="wxsel">{WX.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
          <Chart xs={xs} series={series} xFmt={fmtDay} yFmt={(x) => x.toFixed(1)} now={tq} yMin={0} /><Key items={series.map((s) => ({ label: s.label, color: s.color }))} />{noBoat}
          <Tbl head={['Boat', 'Wind kn', 'Calm', 'Strong', 'Waves m', 'Current kn']} rows={chartIds.map((id) => { const e = exposure(tracks.find((t) => t.id === id)!.pts, rws.get(id), tq); return [<span style={{ color: col(id) }}>{names.get(id)}</span>, f1(e?.wind), e ? `${Math.round(e.calmPct)}%` : '–', e ? `${Math.round(e.strongPct)}%` : '–', f1(e?.wave), e ? `${e.helpCurrent >= 0 ? '+' : ''}${e.helpCurrent.toFixed(2)}` : '–']; })} />
          <div className="note">Calm = under 8 kn, strong = over 25 kn, as a share of time. Current is the push along the boat’s track (+ helping, − against).</div></>;
      }
      if (wxSub === 'Pace') {
        const rows = pace ? [...pace].filter(([, v]) => v.n >= 12).sort((a, b) => b[1].index - a[1].index) : [], pick = new Set([...rows.slice(0, 3).map((r) => r[0]), ...rows.slice(-3).map((r) => r[0]), ...chartIds]);
        return <>{sub}{note}<div className="note">Each leg’s speed against the fleet’s median speed in the same wind strength and point of sail (upwind, reaching, downwind). 1.00 is typical; above 1 is quicker than the conditions would suggest.</div>
          <Tbl head={['#', 'Boat', 'Pace', 'Legs']} rows={rows.map((r, i) => [i + 1, names.get(r[0]), r[1].index.toFixed(2), r[1].n] as ReactNode[]).filter((_, i) => pick.has(rows[i][0]))} />
          {!rows.length && <div className="note">Not enough route weather yet.</div>}</>;
      }
      if (!reference) return <>{sub}<div className="note">Needs at least one finisher by this time. Move the timeline forward.</div></>;
      const fast = reference.fastest, g = segmentGains(fast.t, reference.avgT), fin = reference.finishers;
      const fw = (v: string) => segmentWeather(rws.get(fast.id), fast.t, v);
      const aw = (v: string) => { const per = fin.map((id) => segmentWeather(rws.get(id), profiles.get(id)!.t, v)); return per[0].map((_, k) => { const a = per.map((p) => p[k]).filter((x): x is number => x != null); return a.length ? mean(a) : null; }); };
      const W = fw('wind_speed_kn'), AW = aw('wind_speed_kn'), V = fw('wave_height_m'), AV = aw('wave_height_m'), C = fw('current_speed_kn'), AC = aw('current_speed_kn');
      return <>{sub}{note}<div className="note">Where {fast.name}, the fastest finisher, gained or lost time on the average finisher, with the wind, waves and current each sailed through (fastest / average).</div>
        <Tbl head={['Course', 'Time', 'Wind kn', 'Waves m', 'Current kn']} rows={g.map((s, k) => [`${Math.round(s.from * 100)}–${Math.round(s.to * 100)}%`, <span style={{ color: s.gainH >= 0 ? '#4ade80' : '#f87171' }}>{s.gainH >= 0 ? '+' : '−'}{Math.abs(s.gainH).toFixed(1)} h</span>, `${f1(W[k])} / ${f1(AW[k])}`, `${f1(V[k])} / ${f1(AV[k])}`, `${f1(C[k])} / ${f1(AC[k])}`])} /></>;
    }
    return null;
  })();

  return (
    <>
      <div className="info-h"><div className="bn">Data</div><button className="x" onClick={onClose} aria-label="Close">✕</button></div>
      <div className="dtabs">{TABS.map((t) => <button key={t} className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>{t}</button>)}</div>
      <div className="dbody">{body}</div>
    </>
  );
}
