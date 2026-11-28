import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { feature } from 'topojson-client';
import landTopo from 'world-atlas/land-50m.json';
import type { GridSpec, GridValues } from './api';
import { colorExpr, type LayerDef } from './colors';
import { Particles, type Field } from './particles';
import { bilinear, gridCorners, isolines, renderScalar } from './geo';

export interface FleetPt { id: string; name: string; lat: number; lon: number; t: number; stale: boolean; hb: boolean; sel: boolean }
export interface RoutePt { idx: number; lat: number; lon: number; v: number | null; rot: number | null }
export interface MapHandle {
  fitBoats(pts: [number, number][], maxZoom?: number): void;
  flyTo(lat: number, lon: number, zoom?: number): void;
}
interface Props {
  fleet: FleetPt[]; showFleet: boolean;
  hbTrack: [number, number][]; allTracks: [number, number][][];
  route: RoutePt[]; showRoute: boolean; layer: LayerDef;
  grid: GridSpec | null; scalar: GridValues | null; showScalar: boolean; showNumbers: boolean;
  sat: { url: string; maxzoom: number } | null;
  pressure: GridValues | null; showIsobars: boolean;
  dirArrows: { lat: number; lon: number; rot: number }[];
  windField: Field | null; currentField: Field | null;
  onPickBoat(id: string): void; onPickFix(idx: number): void; onReady(): void; onMapClick(): void;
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

const MapView = forwardRef<MapHandle, Props>((p, ref) => {
  const box = useRef<HTMLDivElement>(null); const cv = useRef<HTMLCanvasElement>(null); const cv2 = useRef<HTMLCanvasElement>(null);
  const mapRef = useRef<maplibregl.Map | null>(null); const [ready, setReady] = useState(false);
  const partsWind = useRef<Particles | null>(null); const partsCur = useRef<Particles | null>(null);
  const cb = useRef(p); cb.current = p;

  useImperativeHandle(ref, () => ({
    fitBoats(pts, maxZoom = 6) {
      const m = mapRef.current; if (!m || !pts.length) return;
      const b = new maplibregl.LngLatBounds(); pts.forEach(([la, lo]) => b.extend([lo, la]));
      const narrow = window.innerWidth < 800;
      m.fitBounds(b, { padding: narrow ? { top: 90, bottom: 260, left: 30, right: 30 } : { top: 80, bottom: 120, left: 340, right: 340 }, maxZoom, duration: 900 });
    },
    flyTo(lat, lon, zoom) { mapRef.current?.flyTo({ center: [lon, lat], zoom: zoom ?? Math.max(mapRef.current.getZoom(), 5), duration: 900 }); },
  }));

  useEffect(() => {
    const map = new maplibregl.Map({
      container: box.current!, attributionControl: { compact: true },
      style: { version: 8, glyphs: 'https://demotiles.maplibre.org/font/{fontstack}/{range}.pbf', sources: {}, layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#0a2236' } }] },
      center: [-35, 24], zoom: 3.1, minZoom: 1.6, maxZoom: 11, dragRotate: false, maxPitch: 0, pitch: 0, pitchWithRotate: false,
    });
    map.touchZoomRotate.disableRotation();
    mapRef.current = map;
    map.on('load', () => {
      const land = feature(landTopo as any, (landTopo as any).objects.land) as any;
      const grat: any[] = [];
      for (let lon = -180; lon <= 180; lon += 10) grat.push(line([[lon, -80], [lon, 80]]));
      for (let lat = -80; lat <= 80; lat += 10) grat.push(line([[-180, lat], [180, lat]]));
      map.addImage('arrow', arrowImage(), { sdf: true });
      const blank = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
      map.addSource('sat', { type: 'raster', tiles: ['https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/GOES-East_ABI_GeoColor/default/2026-01-01T00:00:00Z/GoogleMapsCompatible_Level7/{z}/{y}/{x}.png'], tileSize: 256, maxzoom: 7 });
      map.addLayer({ id: 'sat', type: 'raster', source: 'sat', layout: { visibility: 'none' }, paint: { 'raster-fade-duration': 0, 'raster-opacity': 0.9 } });
      map.addSource('overlay', { type: 'image', url: blank, coordinates: gridCorners({ latMin: 0, latMax: 50, lonMin: -84, lonMax: 0 } as GridSpec) });
      map.addLayer({ id: 'overlay', type: 'raster', source: 'overlay', paint: { 'raster-fade-duration': 0, 'raster-resampling': 'linear', 'raster-opacity': 1 } });
      map.addSource('land', { type: 'geojson', data: land });
      map.addLayer({ id: 'land', type: 'fill', source: 'land', paint: { 'fill-color': '#26352c' } });
      map.addLayer({ id: 'land-line', type: 'line', source: 'land', paint: { 'line-color': '#5a7a66', 'line-width': 0.8 } });
      map.addSource('grat', { type: 'geojson', data: fc(grat) });
      map.addLayer({ id: 'grat', type: 'line', source: 'grat', paint: { 'line-color': '#ffffff', 'line-opacity': 0.07, 'line-width': 0.6 } });
      map.moveLayer('sat', 'grat');
      map.addSource('isobars', { type: 'geojson', data: EMPTY as any });
      map.addLayer({ id: 'isobars', type: 'line', source: 'isobars', paint: { 'line-color': '#ffffff', 'line-opacity': 0.75, 'line-width': ['case', ['==', ['get', 'major'], 1], 1.4, 0.7] } });
      map.addLayer({ id: 'isobar-labels', type: 'symbol', source: 'isobars', filter: ['==', ['get', 'major'], 1], layout: { 'symbol-placement': 'line', 'text-field': ['to-string', ['get', 'hpa']], 'text-font': ['Noto Sans Regular'], 'text-size': 11, 'symbol-spacing': 280 }, paint: { 'text-color': '#fff', 'text-halo-color': '#0a2236', 'text-halo-width': 1.5 } });
      map.addSource('numbers', { type: 'geojson', data: EMPTY as any });
      map.addLayer({ id: 'numbers', type: 'symbol', source: 'numbers', layout: { 'text-field': ['get', 't'], 'text-font': ['Noto Sans Regular'], 'text-size': 12, 'text-allow-overlap': false, 'text-padding': 6 }, paint: { 'text-color': '#ffffff', 'text-halo-color': 'rgba(6,20,31,.85)', 'text-halo-width': 1.6 } });
      map.addSource('dirarrows', { type: 'geojson', data: EMPTY as any });
      map.addLayer({ id: 'dirarrows', type: 'symbol', source: 'dirarrows', layout: { 'icon-image': 'arrow', 'icon-size': 0.34, 'icon-rotate': ['get', 'rot'], 'icon-rotation-alignment': 'map', 'icon-allow-overlap': true }, paint: { 'icon-color': '#ffffff', 'icon-opacity': 0.8 } });
      map.addSource('tracks', { type: 'geojson', data: EMPTY as any });
      map.addLayer({ id: 'tracks', type: 'line', source: 'tracks', paint: { 'line-color': '#7fd1ff', 'line-opacity': 0.4, 'line-width': 1 } });
      map.addSource('hbtrack', { type: 'geojson', data: EMPTY as any });
      map.addLayer({ id: 'hbtrack-case', type: 'line', source: 'hbtrack', paint: { 'line-color': '#000', 'line-opacity': 0.5, 'line-width': 6 }, layout: { 'line-cap': 'round', 'line-join': 'round' } });
      map.addLayer({ id: 'hbtrack', type: 'line', source: 'hbtrack', paint: { 'line-color': '#ffb300', 'line-width': 3.2 }, layout: { 'line-cap': 'round', 'line-join': 'round' } });
      map.addSource('route', { type: 'geojson', data: EMPTY as any });
      map.addLayer({ id: 'route-arrows', type: 'symbol', source: 'route', filter: ['has', 'rot'], layout: { 'icon-image': 'arrow', 'icon-size': ['interpolate', ['linear'], ['zoom'], 3, 0.3, 8, 0.6], 'icon-rotate': ['get', 'rot'], 'icon-rotation-alignment': 'map', 'icon-allow-overlap': true }, paint: { 'icon-color': '#ffffff', 'icon-halo-color': '#000', 'icon-halo-width': 1.2 } });
      map.addLayer({ id: 'route-pts', type: 'circle', source: 'route', paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 3, 3.2, 8, 7], 'circle-color': ['case', ['has', 'v'], '#ffb300', '#8a98a5'], 'circle-stroke-color': '#0a2236', 'circle-stroke-width': 1.2, 'circle-opacity': 0.95 } });
      map.moveLayer('route-arrows', 'route-pts'); // arrows above dots
      map.addSource('fleet', { type: 'geojson', data: EMPTY as any });
      map.addLayer({ id: 'fleet', type: 'circle', source: 'fleet', filter: ['==', ['get', 'hb'], 0], paint: { 'circle-radius': ['case', ['==', ['get', 'sel'], 1], 7, 4.2], 'circle-color': ['case', ['==', ['get', 'stale'], 1], '#5d7080', '#7fd1ff'], 'circle-stroke-color': ['case', ['==', ['get', 'sel'], 1], '#fff', '#06141f'], 'circle-stroke-width': ['case', ['==', ['get', 'sel'], 1], 2, 1] } });
      map.addLayer({ id: 'fleet-labels', type: 'symbol', source: 'fleet', filter: ['==', ['get', 'hb'], 0], minzoom: 4.6, layout: { 'text-field': ['get', 'name'], 'text-font': ['Noto Sans Regular'], 'text-size': 11, 'text-offset': [0, 0.9], 'text-anchor': 'top', 'text-optional': true }, paint: { 'text-color': '#cfe8ff', 'text-halo-color': '#06141f', 'text-halo-width': 1.4 } });
      map.addLayer({ id: 'hb-halo', type: 'circle', source: 'fleet', filter: ['==', ['get', 'hb'], 1], paint: { 'circle-radius': 17, 'circle-color': '#ff3b30', 'circle-opacity': 0.25, 'circle-stroke-color': '#ff3b30', 'circle-stroke-width': 1.5 } });
      map.addLayer({ id: 'hb', type: 'circle', source: 'fleet', filter: ['==', ['get', 'hb'], 1], paint: { 'circle-radius': 8, 'circle-color': '#ff3b30', 'circle-stroke-color': '#fff', 'circle-stroke-width': 2.5 } });
      map.addLayer({ id: 'hb-label', type: 'symbol', source: 'fleet', filter: ['==', ['get', 'hb'], 1], layout: { 'text-field': ['get', 'name'], 'text-font': ['Noto Sans Regular'], 'text-size': 14, 'text-offset': [0, 1.6], 'text-anchor': 'top', 'text-allow-overlap': true }, paint: { 'text-color': '#fff', 'text-halo-color': '#06141f', 'text-halo-width': 2 } });

      const pickBoat = (e: any) => { const f = e.features?.[0]; if (f) cb.current.onPickBoat(String(f.properties.id)); };
      for (const l of ['fleet', 'hb', 'hb-halo']) map.on('click', l, pickBoat);
      map.on('click', (e) => { if (!map.queryRenderedFeatures(e.point, { layers: ['fleet', 'hb', 'hb-halo', 'route-pts'] }).length) cb.current.onMapClick(); });
      map.on('click', 'route-pts', (e) => { const f = e.features?.[0]; if (f) cb.current.onPickFix(Number(f.properties.idx)); });
      for (const l of ['fleet', 'hb', 'route-pts']) {
        map.on('mouseenter', l, () => (map.getCanvas().style.cursor = 'pointer'));
        map.on('mouseleave', l, () => (map.getCanvas().style.cursor = ''));
      }
      partsWind.current = new Particles(map, cv.current!); partsCur.current = new Particles(map, cv2.current!);
      const rs = () => { partsWind.current?.resize(); partsCur.current?.resize(); }; rs(); map.on('resize', rs);
      setReady(true); cb.current.onReady();
    });
    return () => { partsWind.current?.destroy(); partsCur.current?.destroy(); map.remove(); mapRef.current = null; };
  }, []);

  const src = (id: string) => mapRef.current?.getSource(id) as maplibregl.GeoJSONSource | undefined;

  useEffect(() => { if (!ready) return;
    src('fleet')?.setData(fc(p.showFleet ? p.fleet.map((b) => pt(b.lon, b.lat, { id: b.id, name: b.name, stale: b.stale ? 1 : 0, hb: b.hb ? 1 : 0, sel: b.sel ? 1 : 0 })) : p.fleet.filter((b) => b.hb || b.sel).map((b) => pt(b.lon, b.lat, { id: b.id, name: b.name, stale: b.stale ? 1 : 0, hb: b.hb ? 1 : 0, sel: b.sel ? 1 : 0 }))) as any);
  }, [ready, p.fleet, p.showFleet]);
  useEffect(() => { if (!ready) return; src('hbtrack')?.setData(fc(p.hbTrack.length > 1 ? [line(p.hbTrack.map(([la, lo]) => [lo, la]))] : []) as any); }, [ready, p.hbTrack]);
  useEffect(() => { if (!ready) return; src('tracks')?.setData(fc(p.allTracks.map((t) => line(t.map(([la, lo]) => [lo, la])))) as any); }, [ready, p.allTracks]);
  useEffect(() => { if (!ready) return; src('route')?.setData(fc(p.showRoute ? p.route.map((r) => pt(r.lon, r.lat, { idx: r.idx, ...(r.v != null ? { v: r.v } : {}), ...(r.rot != null ? { rot: r.rot } : {}) })) : []) as any); }, [ready, p.route, p.showRoute]);
  useEffect(() => { const m = mapRef.current; if (!ready || !m) return;
    m.setPaintProperty('route-pts', 'circle-color', ['case', ['has', 'v'], colorExpr(p.layer.stops, 'v'), '#8a98a5']);
  }, [ready, p.layer]);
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
    const s = m.getSource('overlay') as maplibregl.ImageSource;
    if (!p.scalar || !p.grid || !p.showScalar) { m.setLayoutProperty('overlay', 'visibility', 'none'); return; }
    const c = renderScalar(p.scalar, p.grid, p.layer.stops);
    s.updateImage({ url: c.toDataURL('image/png'), coordinates: gridCorners(p.grid) });
    m.setLayoutProperty('overlay', 'visibility', 'visible');
  }, [ready, p.scalar, p.grid, p.layer, p.showScalar]);
  useEffect(() => { const m = mapRef.current; if (!ready || !m) return;
    if (!p.sat) { m.setLayoutProperty('sat', 'visibility', 'none'); return; }
    (m.getSource('sat') as any).setTiles([p.sat.url]);
    m.setLayoutProperty('sat', 'visibility', 'visible');
  }, [ready, p.sat?.url]); // eslint-disable-line
  useEffect(() => { if (!ready) return;
    src('isobars')?.setData(fc(p.showIsobars && p.pressure && p.grid ? isolines(p.pressure, p.grid, 2) : []) as any);
  }, [ready, p.pressure, p.grid, p.showIsobars]);
  useEffect(() => { if (ready) partsWind.current?.setField(p.windField); }, [ready, p.windField]);
  useEffect(() => { if (ready) partsCur.current?.setField(p.currentField); }, [ready, p.currentField]);

  return (
    <div className="mapbox">
      <div ref={box} className="map" />
      <canvas ref={cv} className="particles" /><canvas ref={cv2} className="particles" />
    </div>
  );
});
export default MapView;
