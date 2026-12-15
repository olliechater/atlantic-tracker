import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import landFill from './land-fill.json'; // Natural Earth 50m land, pre-split at the antimeridian and into 10-degree pieces (tools/make-land.mjs)
import landLines from './land-lines.json';
import type { GridSpec, GridValues } from './api';
import { type LayerDef } from './colors';
import { Particles, type Field } from './particles';
import { ISLANDS } from './islands';
import { bilinear, gridCorners, isolines, renderScalar, scalarSize } from './geo';
const isoMemo = new WeakMap<object, any[]>(); // one pressure array per hour: replaying an hour never recomputes its lines
const isoCached = (v: any, g: GridSpec) => { let r = isoMemo.get(v); if (!r) isoMemo.set(v, (r = isolines(v, g, 2, 4, [850, 1100]))); return r; };

export interface FleetPt { id: string; name: string; lat: number; lon: number; t: number; stale: boolean; hb: boolean; sel: boolean; hdg: number }
export interface RoutePt { idx: number; lat: number; lon: number; v: number | null; rot: number | null }
export interface MapHandle {
  fitBoats(pts: [number, number][], maxZoom?: number): void;
  flyTo(lat: number, lon: number, zoom?: number): void;
  prefetchSat(templates: string[], maxzoom: number): void;
  prefetchImages(urls: string[]): void;
}
interface Props {
  fleet: FleetPt[]; showFleet: boolean;
  hbTrack: [number, number][]; postMaster: [number, number][]; postOthers: [number, number][][]; selTrack: [number, number][]; allTracks: [number, number][][];
  route: RoutePt[]; showRoute: boolean; hbGrad: { p: number; c: string }[] | null; ana: { bands: { f: number; ring: [number, number][]; box?: boolean }[]; avg: [number, number][]; fast: [number, number][] } | null; selGrad: { p: number; c: string }[] | null; layer: LayerDef;
  grid: GridSpec | null; scalar: GridValues | null; showScalar: boolean; showNumbers: boolean;
  sat: { url: string; maxzoom: number; kind?: 'image'; bbox?: { west: number; south: number; east: number; north: number } } | null;
  pressure: GridValues | null; pressureGrid: GridSpec | null; showIsobars: boolean; // pressure always comes on the 2 degree grid, even when the rain layer is drawn on the fine one
  dirArrows: { lat: number; lon: number; rot: number }[];
  windField: Field | null; currentField: Field | null;
  onPickBoat(id: string): void; onHoverBoat?(id: string | null): void; onPickFix(idx: number): void; onReady(): void; onMapClick(): void; onSatStatus?(s: { ok: number; bad: number; total: number }): void;
}
const EMPTY = { type: 'FeatureCollection', features: [] as any[] };
const pt = (lon: number, lat: number, properties: any = {}) => ({ type: 'Feature', properties, geometry: { type: 'Point', coordinates: [lon, lat] } });
const line = (c: [number, number][], properties: any = {}) => ({ type: 'Feature', properties, geometry: { type: 'LineString', coordinates: c } });
const fc = (features: any[]): any => ({ type: 'FeatureCollection', features });

function arrowImage(): ImageData {
  const s = 48, c = document.createElement('canvas'); c.width = c.height = s; const x = c.getContext('2d')!;
  x.fillStyle = '#fff'; x.beginPath(); x.moveTo(s / 2, 4); x.lineTo(s * 0.8, s * 0.72); x.lineTo(s / 2, s * 0.58); x.lineTo(s * 0.2, s * 0.72); x.closePath(); x.fill();
  return x.getImageData(0, 0, s, s);
}

/** Top-down hull, bow up (rotated to the direction of travel by icon-rotate), with its outline drawn into the picture. */
function boatImage(fill: string, stroke: string, lw: number): ImageData {
  const w = 64, h = 112, c = document.createElement('canvas'); c.width = w; c.height = h; const x = c.getContext('2d')!;
  x.translate(w / 2, h / 2); x.scale(1.6, 1.6);
  x.beginPath();
  x.moveTo(0, -25); x.bezierCurveTo(7, -14, 9, 0, 8, 14); x.bezierCurveTo(7.5, 21, 4, 25, 0, 25);
  x.bezierCurveTo(-4, 25, -7.5, 21, -8, 14); x.bezierCurveTo(-9, 0, -7, -14, 0, -25); x.closePath();
  x.lineJoin = 'round'; x.lineWidth = lw / 1.6; x.strokeStyle = stroke; x.stroke(); x.fillStyle = fill; x.fill();
  x.lineWidth = lw / 1.6; x.strokeStyle = stroke; x.save(); x.globalCompositeOperation = 'destination-over'; x.stroke(); x.restore();
  return x.getImageData(0, 0, w, h);
}

const tileLon = (x: number, z: number) => (x / 2 ** z) * 360 - 180;
const tileLat = (y: number, z: number) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / 2 ** z))) * 180) / Math.PI;
const tileX = (lo: number, z: number) => Math.floor(((lo + 180) / 360) * 2 ** z);
const tileY = (la: number, z: number) => Math.floor((1 - Math.log(Math.tan((la * Math.PI) / 180) + 1 / Math.cos((la * Math.PI) / 180)) / Math.PI) / 2 * 2 ** z);
/** Web-mercator tiles covering the current view. */
function tilesFor(m: maplibregl.Map, maxz: number) {
  const z = Math.max(1, Math.min(maxz, Math.round(m.getZoom()))), n = 2 ** z, b = m.getBounds();
  const x0 = Math.max(0, tileX(b.getWest(), z)), x1 = Math.min(n - 1, tileX(b.getEast(), z));
  const y0 = Math.max(0, tileY(Math.min(85, b.getNorth()), z)), y1 = Math.min(n - 1, tileY(Math.max(-85, b.getSouth()), z));
  const list: [number, number][] = [];
  if ((x1 - x0 + 1) * (y1 - y0 + 1) <= 64) for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) list.push([x, y]);
  return { z, list };
}

const MapView = forwardRef<MapHandle, Props>((p, ref) => {
  const box = useRef<HTMLDivElement>(null); const cv = useRef<HTMLCanvasElement>(null); const cv2 = useRef<HTMLCanvasElement>(null);
  const mapRef = useRef<maplibregl.Map | null>(null); const [ready, setReady] = useState(false);
  const ovCv = useRef<HTMLCanvasElement | null>(null);
  const partsWind = useRef<Particles | null>(null); const partsCur = useRef<Particles | null>(null);
  const cb = useRef(p); cb.current = p;

  useImperativeHandle(ref, () => ({
    fitBoats(pts, maxZoom = 6) {
      const m = mapRef.current; if (!m || !pts.length) return;
      const b = new maplibregl.LngLatBounds(); pts.forEach(([la, lo]) => b.extend([lo, la]));
      const narrow = window.innerWidth < 800;
      // Fit into the part of the map that is actually visible: not under the Boat Selector on the left or the Data panel on the right.
      const covered = (sel: string, side: 'left' | 'right') => { const el = document.querySelector(sel) as HTMLElement | null; if (!el || getComputedStyle(el).display === 'none' || getComputedStyle(el).visibility === 'hidden') return 0; const r = el.getBoundingClientRect(); const w = box.current?.getBoundingClientRect().width ?? window.innerWidth; const v = side === 'left' ? r.right : w - r.left; return Math.max(0, Math.min(v, w * 0.7)); };
      const left = narrow ? 0 : covered('.sidebar', 'left'), right = narrow ? 0 : covered('.datap.open', 'right') + 72; // 72: the zoom / replay buttons beside the right edge
      m.fitBounds(b, { padding: narrow ? { top: 90, bottom: 260, left: 30, right: 30 } : { top: 80, bottom: 150, left: left + 40, right: right + 40 }, maxZoom, duration: 900 });
    },
    prefetchImages(urls) { const pool = satPool.current; for (const u of urls) { let mp = pool.get(u); if (!mp) { mp = new Map(); pool.set(u, mp); const im = new Image(); im.src = u; mp.set('img', im); } } while (pool.size > 64) pool.delete(pool.keys().next().value!); },
    prefetchSat(templates, maxzoom) { // load upcoming frames into detached <img>s kept in memory (NASA tiles are not browser-cacheable)
      const m = mapRef.current; if (!m) return; const t = tilesFor(m, maxzoom); const pool = satPool.current;
      for (const tpl of templates) {
        let mp = pool.get(tpl); if (!mp) { mp = new Map(); pool.set(tpl, mp); }
        for (const [x, y] of t.list) { const k = `${t.z}/${y}/${x}`; if (!mp.has(k)) { const im = new Image(); im.src = tpl.replace('{z}', String(t.z)).replace('{y}', String(y)).replace('{x}', String(x)); mp.set(k, im); } }
      }
      while (pool.size > 48) pool.delete(pool.keys().next().value!);
    },
    flyTo(lat, lon, zoom) { mapRef.current?.flyTo({ center: [lon, lat], zoom: zoom ?? Math.max(mapRef.current.getZoom(), 5), duration: 900 }); },
  }));

  useEffect(() => {
    const map = new maplibregl.Map({
      container: box.current!, attributionControl: { compact: true },
      style: { version: 8, glyphs: new URL('.', document.baseURI).href + 'fonts/{fontstack}/{range}.pbf', sources: {}, layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#0a2236' } }] },
      center: [-35, 24], zoom: 3.1, minZoom: 1.6, maxZoom: 11, dragRotate: false, maxPitch: 0, pitch: 0, pitchWithRotate: false,
    });
    map.touchZoomRotate.disableRotation();
    mapRef.current = map;
    map.on('load', () => {
      const grat: any[] = [];
      for (let lon = -180; lon <= 180; lon += 10) grat.push(line([[lon, -80], [lon, 80]]));
      for (let lat = -80; lat <= 80; lat += 10) grat.push(line([[-180, lat], [180, lat]]));
      map.addImage('arrow', arrowImage(), { sdf: true });
      map.addImage('boat', boatImage('#7fd1ff', '#06141f', 5));
      map.addImage('boat-stale', boatImage('#5d7080', '#06141f', 5));
      map.addImage('boat-master', boatImage('#ff3b30', '#ffffff', 6));
      // The colour map is drawn straight into a canvas source (no PNG encode/decode per frame, which is what made replay choppy).
      ovCv.current = document.createElement('canvas'); ovCv.current.width = ovCv.current.height = 1;
      map.addSource('overlay', { type: 'canvas', canvas: ovCv.current, animate: false, coordinates: gridCorners({ latMin: 0, latMax: 50, lonMin: -84, lonMax: 0 } as GridSpec) } as any);
      map.addLayer({ id: 'overlay', type: 'raster', source: 'overlay', paint: { 'raster-fade-duration': 0, 'raster-resampling': 'linear', 'raster-opacity': 1 } });
      map.addSource('land', { type: 'geojson', data: landFill as any });
      map.addSource('land-edge', { type: 'geojson', data: landLines as any });
      map.addLayer({ id: 'land', type: 'fill', source: 'land', paint: { 'fill-color': '#26352c' } });
      map.addLayer({ id: 'land-line', type: 'line', source: 'land-edge', paint: { 'line-color': '#5a7a66', 'line-width': 0.8 } });
      map.addSource('grat', { type: 'geojson', data: fc(grat) });
      map.addLayer({ id: 'grat', type: 'line', source: 'grat', paint: { 'line-color': '#ffffff', 'line-opacity': 0.07, 'line-width': 0.6 } });
      map.addSource('islands', { type: 'geojson', data: fc(ISLANDS.map(([name, la, lo, size]) => pt(lo, la, { name, size }))) as any });
      for (const [sz, mz] of [[1, 3.2], [2, 4.6], [3, 6]] as const) {
        map.addLayer({ id: `island-names-${sz}`, type: 'symbol', source: 'islands', minzoom: mz, filter: ['==', ['get', 'size'], sz], layout: { 'text-field': ['get', 'name'], 'text-font': ['Aeonik-Medium'], 'text-size': ['interpolate', ['linear'], ['zoom'], 3, 10, 8, 13], 'text-anchor': 'top', 'text-offset': [0, 0.5], 'text-padding': 3 }, paint: { 'text-color': '#dfeadf', 'text-halo-color': '#0a2236', 'text-halo-width': 1.5 } });
      }
      (window as any).__map = map;
      map.addSource('isobars', { type: 'geojson', data: EMPTY as any });
      map.addLayer({ id: 'isobars', type: 'line', source: 'isobars', paint: { 'line-color': '#ffffff', 'line-opacity': 0.75, 'line-width': ['case', ['==', ['get', 'major'], 1], 1.4, 0.7] } });
      map.addLayer({ id: 'isobar-labels', type: 'symbol', source: 'isobars', filter: ['==', ['get', 'major'], 1], layout: { 'symbol-placement': 'line', 'text-field': ['to-string', ['get', 'hpa']], 'text-font': ['Aeonik-Medium'], 'text-size': 11, 'symbol-spacing': 280 }, paint: { 'text-color': '#fff', 'text-halo-color': '#0a2236', 'text-halo-width': 1.5 } });
      map.addSource('numbers', { type: 'geojson', data: EMPTY as any });
      map.addLayer({ id: 'numbers', type: 'symbol', source: 'numbers', layout: { 'text-field': ['get', 't'], 'text-font': ['Aeonik-Medium'], 'text-size': 12, 'text-allow-overlap': false, 'text-padding': 6 }, paint: { 'text-color': '#ffffff', 'text-halo-color': 'rgba(6,20,31,.85)', 'text-halo-width': 1.6 } });
      map.addSource('dirarrows', { type: 'geojson', data: EMPTY as any });
      map.addLayer({ id: 'dirarrows', type: 'symbol', source: 'dirarrows', layout: { 'icon-image': 'arrow', 'icon-size': 0.3, 'icon-rotate': ['get', 'rot'], 'icon-rotation-alignment': 'map', 'icon-allow-overlap': true }, paint: { 'icon-color': '#ffffff', 'icon-opacity': 0.8 } });
      map.addSource('tracks', { type: 'geojson', data: EMPTY as any });
      map.addLayer({ id: 'tracks', type: 'line', source: 'tracks', paint: { 'line-color': '#7fd1ff', 'line-opacity': 0.8, 'line-width': ['interpolate', ['linear'], ['zoom'], 3, 1.125, 8, 1.875] }, layout: { 'line-cap': 'round', 'line-join': 'round' } });
      for (const id of ['ana-shape', 'ana-avg', 'ana-fast']) map.addSource(id, { type: 'geojson', data: EMPTY as any });
      // Data overlay: purple (strong, near the average) fading out to blue (medium) at the edge of the fleet; nested bands add up towards the middle
      map.addLayer({ id: 'ana-shape', type: 'fill', source: 'ana-shape', paint: { 'fill-color': ['interpolate', ['linear'], ['get', 'f'], 0.125, '#8b3dff', 1, '#3b82f6'], 'fill-opacity': ['case', ['==', ['get', 'f'], 1], 0.45, 0.11] } });
      map.addLayer({ id: 'ana-shape-edge', type: 'line', source: 'ana-shape', filter: ['==', ['get', 'f'], 1], paint: { 'line-color': '#60a5fa', 'line-opacity': 0.8, 'line-width': 1.2 } });
      map.addLayer({ id: 'ana-avg', type: 'line', source: 'ana-avg', paint: { 'line-color': '#ffffff', 'line-width': 2.5, 'line-dasharray': [2, 1.5] }, layout: { 'line-join': 'round' } });
      map.addLayer({ id: 'ana-fast', type: 'line', source: 'ana-fast', paint: { 'line-color': '#4ade80', 'line-width': 2.5, 'line-opacity': 0.95 }, layout: { 'line-cap': 'round', 'line-join': 'round' } });
      map.addSource('seltrack', { type: 'geojson', data: EMPTY as any, lineMetrics: true });
      map.addLayer({ id: 'seltrack-case', type: 'line', source: 'seltrack', paint: { 'line-color': '#000', 'line-opacity': 0.55, 'line-width': ['interpolate', ['linear'], ['zoom'], 3, 7, 8, 11] }, layout: { 'line-cap': 'round', 'line-join': 'round' } });
      map.addLayer({ id: 'seltrack', type: 'line', source: 'seltrack', paint: { 'line-color': '#4de1ff', 'line-width': ['interpolate', ['linear'], ['zoom'], 3, 4.5, 8, 7.5] }, layout: { 'line-cap': 'round', 'line-join': 'round' } });
      map.addSource('post-others', { type: 'geojson', data: EMPTY as any });
      map.addLayer({ id: 'post-others', type: 'line', source: 'post-others', paint: { 'line-color': '#7fd1ff', 'line-opacity': 0.8, 'line-dasharray': [2, 2], 'line-width': ['interpolate', ['linear'], ['zoom'], 3, 1.125, 8, 1.875] }, layout: { 'line-join': 'round' } });
      map.addSource('post-master', { type: 'geojson', data: EMPTY as any });
      map.addLayer({ id: 'post-master', type: 'line', source: 'post-master', paint: { 'line-color': '#ffb300', 'line-dasharray': [1.6, 1.6], 'line-width': ['interpolate', ['linear'], ['zoom'], 3, 4.5, 8, 7.5] }, layout: { 'line-join': 'round' } });
      map.addSource('hbtrack', { type: 'geojson', data: EMPTY as any, lineMetrics: true });
      map.addLayer({ id: 'hbtrack-case', type: 'line', source: 'hbtrack', paint: { 'line-color': '#000', 'line-opacity': 0.55, 'line-width': ['interpolate', ['linear'], ['zoom'], 3, 7, 8, 11] }, layout: { 'line-cap': 'round', 'line-join': 'round' } });
      map.addLayer({ id: 'hbtrack', type: 'line', source: 'hbtrack', paint: { 'line-color': '#ffb300', 'line-width': ['interpolate', ['linear'], ['zoom'], 3, 4.5, 8, 7.5] }, layout: { 'line-cap': 'round', 'line-join': 'round' } });
      map.addSource('route', { type: 'geojson', data: EMPTY as any });
      map.addLayer({ id: 'route-pts', type: 'circle', source: 'route', paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 3, 5, 8, 8], 'circle-color': '#ffffff', 'circle-opacity': 0, 'circle-stroke-width': 0 } });
      map.addSource('fleet', { type: 'geojson', data: EMPTY as any });
      map.addLayer({ id: 'fleet', type: 'symbol', source: 'fleet', filter: ['==', ['get', 'hb'], 0], layout: { 'icon-image': ['case', ['==', ['get', 'stale'], 1], 'boat-stale', 'boat'], 'icon-size': 0.3, 'icon-rotate': ['get', 'hdg'], 'icon-rotation-alignment': 'map', 'icon-pitch-alignment': 'map', 'icon-allow-overlap': true } });
      map.addLayer({ id: 'fleet-labels', type: 'symbol', source: 'fleet', filter: ['==', ['get', 'hb'], 0], minzoom: 4.6, layout: { 'text-field': ['get', 'name'], 'text-font': ['Aeonik-Medium'], 'text-size': 11, 'text-offset': [0, 0.9], 'text-anchor': 'top', 'text-optional': true }, paint: { 'text-color': '#cfe8ff', 'text-halo-color': '#06141f', 'text-halo-width': 1.4 } });
      map.addLayer({ id: 'hb-halo', type: 'circle', source: 'fleet', filter: ['==', ['get', 'hb'], 1], paint: { 'circle-radius': 12, 'circle-color': '#ff3b30', 'circle-opacity': 0.25, 'circle-stroke-color': '#ff3b30', 'circle-stroke-width': 1.5 } });
      map.addLayer({ id: 'hb', type: 'symbol', source: 'fleet', filter: ['==', ['get', 'hb'], 1], layout: { 'icon-image': 'boat-master', 'icon-size': 0.3, 'icon-rotate': ['get', 'hdg'], 'icon-rotation-alignment': 'map', 'icon-pitch-alignment': 'map', 'icon-allow-overlap': true } });
      map.addLayer({ id: 'hb-label', type: 'symbol', source: 'fleet', filter: ['==', ['get', 'hb'], 1], layout: { 'text-field': ['get', 'name'], 'text-font': ['Aeonik-Medium'], 'text-size': 14, 'text-offset': [0, 1.6], 'text-anchor': 'top', 'text-allow-overlap': true }, paint: { 'text-color': '#fff', 'text-halo-color': '#06141f', 'text-halo-width': 2 } });

      // stacking, bottom to top: all trails, other boats, purple bounds, average line, fastest line, the selected boat's trail, the selected boat
      map.moveLayer('hbtrack-case', 'hb-halo'); map.moveLayer('hbtrack', 'hb-halo'); map.moveLayer('post-master', 'hb-halo');
      for (const id of ['ana-shape', 'ana-shape-edge', 'ana-avg', 'ana-fast']) map.moveLayer(id, 'hbtrack-case');
      const pickBoat = (e: any) => { const f = e.features?.[0]; if (f) cb.current.onPickBoat(String(f.properties.id)); };
      for (const l of ['fleet', 'hb', 'hb-halo']) map.on('click', l, pickBoat);
      map.on('click', (e) => { if (!map.queryRenderedFeatures(e.point, { layers: ['fleet', 'hb', 'hb-halo', 'route-pts'] }).length) cb.current.onMapClick(); });
      map.on('click', 'route-pts', (e) => { const f = e.features?.[0]; if (f) cb.current.onPickFix(Number(f.properties.idx)); });
      for (const l of ['fleet', 'hb', 'route-pts']) {
        map.on('mouseenter', l, () => (map.getCanvas().style.cursor = 'pointer'));
        map.on('mouseleave', l, () => (map.getCanvas().style.cursor = ''));
      }
      for (const l of ['fleet', 'hb', 'hb-halo']) { // hovering a boat shows its details
        map.on('mousemove', l, (e: any) => { const f = e.features?.[0]; if (f) cb.current.onHoverBoat?.(String(f.properties.id)); });
        map.on('mouseleave', l, () => cb.current.onHoverBoat?.(null));
      }
      partsWind.current = new Particles(map, cv.current!); partsCur.current = new Particles(map, cv2.current!);
      const rs = () => { partsWind.current?.resize(); partsCur.current?.resize(); }; rs(); map.on('resize', rs);
      setReady(true); cb.current.onReady();
    });
    return () => { partsWind.current?.destroy(); partsCur.current?.destroy(); map.remove(); mapRef.current = null; };
  }, []);

  const src = (id: string) => mapRef.current?.getSource(id) as maplibregl.GeoJSONSource | undefined;

  useEffect(() => { if (!ready) return;
    src('fleet')?.setData(fc(p.fleet.map((b) => pt(b.lon, b.lat, { id: b.id, name: b.name, stale: b.stale ? 1 : 0, hb: b.hb ? 1 : 0, sel: b.sel ? 1 : 0, hdg: b.hdg }))) as any);
  }, [ready, p.fleet, p.showFleet]);
  useEffect(() => { if (!ready) return; src('seltrack')?.setData(fc(p.selTrack.length > 1 ? [line(p.selTrack.map(([la, lo]) => [lo, la]))] : []) as any); }, [ready, p.selTrack]);
  useEffect(() => { if (!ready) return; src('hbtrack')?.setData(fc(p.hbTrack.length > 1 ? [line(p.hbTrack.map(([la, lo]) => [lo, la]))] : []) as any); }, [ready, p.hbTrack]);
  useEffect(() => { if (!ready) return; src('post-master')?.setData(fc(p.postMaster.length > 1 ? [line(p.postMaster.map(([la, lo]) => [lo, la]))] : []) as any); }, [ready, p.postMaster]);
  useEffect(() => { if (!ready) return; src('post-others')?.setData(fc(p.postOthers.map((t) => line(t.map(([la, lo]) => [lo, la])))) as any); }, [ready, p.postOthers]);
  useEffect(() => { if (!ready) return; src('tracks')?.setData(fc(p.allTracks.map((t) => line(t.map(([la, lo]) => [lo, la])))) as any); }, [ready, p.allTracks]);
  useEffect(() => { if (!ready) return; src('route')?.setData(fc(p.showRoute ? p.route.map((r) => pt(r.lon, r.lat, { idx: r.idx, ...(r.v != null ? { v: r.v } : {}), ...(r.rot != null ? { rot: r.rot } : {}) })) : []) as any); }, [ready, p.route, p.showRoute]);
  useEffect(() => { const m = mapRef.current; if (!ready || !m) return;
    const a = p.ana, put = (id: string, d: any) => (m.getSource(id) as any)?.setData(d);
    put('ana-shape', a ? { type: 'FeatureCollection', features: a.bands.map((b) => ({ type: 'Feature', properties: { f: b.f, box: b.box ? 1 : 0 }, geometry: { type: 'Polygon', coordinates: [b.ring] } })) } : EMPTY);
    put('ana-avg', a && a.avg.length > 1 ? { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: a.avg } } : EMPTY);
    put('ana-fast', a && a.fast.length > 1 ? { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: a.fast } } : EMPTY);
  }, [ready, p.ana]);
  useEffect(() => { const m = mapRef.current; if (!ready || !m) return;
    m.setPaintProperty('hbtrack', 'line-gradient', p.hbGrad && p.hbGrad.length >= 2 ? ['interpolate', ['linear'], ['line-progress'], ...p.hbGrad.flatMap((s) => [s.p, s.c])] : undefined);
  }, [ready, p.hbGrad]);
  useEffect(() => { const m = mapRef.current; if (!ready || !m) return;
    m.setPaintProperty('seltrack', 'line-gradient', p.selGrad && p.selGrad.length >= 2 ? ['interpolate', ['linear'], ['line-progress'], ...p.selGrad.flatMap((s) => [s.p, s.c])] : undefined);
  }, [ready, p.selGrad]);
  // Grid of numbers: values at lattice nodes in view; denser lattice (bilinear between model points) as you zoom in.
  useEffect(() => {
    const m = mapRef.current; if (!ready || !m) return;
    const draw = () => {
      if (!p.showNumbers || !p.scalar || !p.grid) { src('numbers')?.setData(fc([]) as any); return; }
      const z = m.getZoom(), b = m.getBounds(), g = p.grid;
      const step = z < 3.6 ? 4 : z < 4.8 ? 2 : z < 5.8 ? 1 : z < 6.8 ? 0.5 : 0.25;
      const la0 = Math.max(g.latMin, Math.ceil(b.getSouth() / step) * step), la1 = Math.min(g.latMax, b.getNorth());
      const lo0 = Math.max(g.lonMin, Math.ceil(b.getWest() / step) * step), lo1 = Math.min(g.lonMax, b.getEast());
      const feats: any[] = []; const d = p.layer.decimals;
      for (let la = la0; la <= la1 && feats.length < 2500; la += step) for (let lo = lo0; lo <= lo1 && feats.length < 2500; lo += step) {
        const v = bilinear(p.scalar, g, la, lo); if (v == null) continue;
        feats.push(pt(lo, la, { t: d === 0 ? String(Math.round(v)) : v.toFixed(d) }));
      }
      src('numbers')?.setData(fc(feats) as any);
    };
    draw(); m.on('moveend', draw); return () => { m.off('moveend', draw); };
  }, [ready, p.scalar, p.grid, p.layer, p.showNumbers]); // eslint-disable-line
  useEffect(() => { if (!ready) return; src('dirarrows')?.setData(fc(p.dirArrows.map((a) => pt(a.lon, a.lat, { rot: a.rot }))) as any); }, [ready, p.dirArrows]);

  useEffect(() => { const m = mapRef.current; if (!ready || !m) return;
    if (!p.scalar || !p.grid || !p.showScalar) { m.setLayoutProperty('overlay', 'visibility', 'none'); return; }
    const ppd = p.grid.step <= 0.5 ? 4 : 8; // the fine rain lattice is drawn at one pixel per cell and smoothed by the GPU: 4x fewer pixels to paint per hour
    const { W, H } = scalarSize(p.grid, ppd);
    let cv = ovCv.current;
    if (!cv || cv.width !== W || cv.height !== H) { // a different grid: a canvas source cannot be resized, so swap it in at the same place in the layer stack
      const layers = m.getStyle().layers, at = layers.findIndex((l) => l.id === 'overlay'), before = at >= 0 ? layers[at + 1]?.id : undefined;
      if (m.getLayer('overlay')) m.removeLayer('overlay');
      if (m.getSource('overlay')) m.removeSource('overlay');
      cv = ovCv.current = document.createElement('canvas'); cv.width = W; cv.height = H;
      m.addSource('overlay', { type: 'canvas', canvas: cv, animate: false, coordinates: gridCorners(p.grid) } as any);
      m.addLayer({ id: 'overlay', type: 'raster', source: 'overlay', paint: { 'raster-fade-duration': 0, 'raster-resampling': 'linear', 'raster-opacity': 1 } }, before);
    }
    renderScalar(p.scalar, p.grid, p.layer.stops, 0.78, ppd, cv);
    const cs = m.getSource('overlay') as any; cs.setCoordinates(gridCorners(p.grid));
    cs.play(); m.triggerRepaint(); m.once('render', () => cs.pause()); // upload the new pixels once
    m.setLayoutProperty('overlay', 'visibility', 'visible');
  }, [ready, p.scalar, p.grid, p.layer, p.showScalar]);
  // Satellite tiles are plain <img> elements under a transparent map canvas: NASA GIBS sends no CORS headers,
  // so MapLibre's own fetch-based raster loader is blocked in real browsers (e.g. iPhone Safari).
  const satPool = useRef(new Map<string, Map<string, HTMLImageElement>>());
  const satBox = useRef<HTMLDivElement>(null);
  const satSt = useRef({ url: '', cur: new Map<string, HTMLImageElement>(), old: new Set<HTMLImageElement>(), ok: 0, bad: 0 });
  useEffect(() => { const m = mapRef.current, box = satBox.current; if (!ready || !m || !box) return;
    const st = satSt.current;
    m.setPaintProperty('bg', 'background-color', p.sat ? 'rgba(0,0,0,0)' : '#0a2236');
    if (!p.sat) { st.cur.forEach((i) => i.remove()); st.old.forEach((i) => i.remove()); st.cur.clear(); st.old.clear(); st.url = ''; return; }
    const url = p.sat.url, maxz = p.sat.maxzoom;
    if (st.url !== url) { // keep the previous frame on screen until the new one has loaded (no flicker while playing)
      st.cur.forEach((i) => st.old.add(i)); st.cur = new Map(); st.url = url; st.ok = 0; st.bad = 0;
      setTimeout(() => { if (st.url === url) { st.old.forEach((i) => i.remove()); st.old.clear(); } }, 6000);
    }
    const place = (im: HTMLImageElement) => {
      if (bb) { const a = m.project([bb.west, bb.north]), c = m.project([bb.east, bb.south]); im.style.transform = `translate(${a.x}px,${a.y}px)`; im.style.width = `${c.x - a.x}px`; im.style.height = `${c.y - a.y}px`; return; }
      const z = +im.dataset.z!, x = +im.dataset.x!, y = +im.dataset.y!;
      const a = m.project([tileLon(x, z), tileLat(y, z)]), c = m.project([tileLon(x + 1, z), tileLat(y + 1, z)]);
      im.style.transform = `translate(${a.x}px,${a.y}px)`; im.style.width = `${c.x - a.x + 0.6}px`; im.style.height = `${c.y - a.y + 0.6}px`;
    };
    const settle = () => {
      cb.current.onSatStatus?.({ ok: st.ok, bad: st.bad, total: st.cur.size });
      if (st.ok + st.bad >= st.cur.size && st.ok > 0) { st.old.forEach((i) => i.remove()); st.old.clear(); }
    };
    const bb = p.sat.kind === 'image' ? p.sat.bbox! : null;
    const update = () => {
      const t = bb ? { z: 0, list: [[0, 0]] as [number, number][] } : tilesFor(m, maxz); const want = new Set<string>();
      for (const [x, y] of t.list) {
        const k = bb ? 'img' : `${t.z}/${y}/${x}`; want.add(k);
        let im = st.cur.get(k);
        if (!im) {
          const pooled = satPool.current.get(url)?.get(k); satPool.current.get(url)?.delete(k);
          im = pooled ?? document.createElement('img');
          im.draggable = false; im.className = 'sat-tile';
          im.dataset.z = String(t.z); im.dataset.x = String(x); im.dataset.y = String(y);
          const el = im;
          if (pooled && el.complete && el.naturalWidth > 0) { el.style.opacity = ''; st.ok++; }
          else {
            el.style.opacity = '0'; el.onload = () => { el.style.opacity = ''; st.ok++; settle(); }; el.onerror = () => { st.bad++; settle(); };
            if (!pooled) el.src = bb ? url : url.replace('{z}', String(t.z)).replace('{y}', String(y)).replace('{x}', String(x));
          }
          box.appendChild(im); st.cur.set(k, im);
        }
        place(im);
      }
      st.cur.forEach((im, k) => { if (!want.has(k)) { im.remove(); st.cur.delete(k); } });
      st.old.forEach(place);
      settle();
    };
    update(); m.on('render', update);
    return () => { m.off('render', update); };
  }, [ready, p.sat?.url]); // eslint-disable-line
  useEffect(() => { if (!ready) return;
    src('isobars')?.setData(fc(p.showIsobars && p.pressure && p.pressureGrid ? isoCached(p.pressure, p.pressureGrid) : []) as any);
  }, [ready, p.pressure, p.pressureGrid, p.showIsobars]);
  useEffect(() => { if (ready) partsWind.current?.setField(p.windField); }, [ready, p.windField]);
  useEffect(() => { if (ready) partsCur.current?.setField(p.currentField); }, [ready, p.currentField]);

  return (
    <div className="mapbox">
      <div ref={satBox} className="satbox" />
      <div ref={box} className="map" />
      <canvas ref={cv} className="particles" /><canvas ref={cv2} className="particles" />
    </div>
  );
});
export default MapView;
