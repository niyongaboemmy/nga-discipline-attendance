import { Component, useEffect, useRef, useState, type ReactNode } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { Crosshair, ExternalLink, Layers, Maximize2, Minimize2, Minus, Plus } from 'lucide-react';
import type { MapZone } from '../../api/staffClock';

/**
 * The staff check-in map (owner request 2026-12-03: "modern, interactive, full
 * screen, clear satellite view"): the school area(s) and the person's last known
 * positions (newest first), with
 *  - Map / Satellite (Esri imagery with street and place labels), remembered;
 *  - full screen (Esc leaves it), round zoom and re-centre buttons;
 *  - a pulsing pin for the latest position and its precision circle;
 *  - a dashed line and distance to the school when a position is outside;
 *  - one chip per position: tap to fly there; "Open in Google Maps" for directions.
 *
 * Bounds come from the coordinates (LatLng.toBounds), never from layer.getBounds()
 * before the map has a view (that blanked the page once, 2026-12-03), and an error
 * boundary keeps any map problem inside the map.
 */
export interface MapPoint {
  lat: number;
  lng: number;
  /** metres; drawn as a light circle */
  accuracy: number;
  label: string;
  tone: 'blue' | 'amber' | 'green' | 'red';
  /** a line under the label in the pin's details card (e.g. "inside the school area") */
  detail?: string;
}

const esc = (t: string) => t.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!));
const metresWord = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`);
const info = (title: string, body: string) => `<b>${esc(title)}</b><span>${esc(body)}</span>`;

const TONE: Record<MapPoint['tone'], string> = { blue: '#2563eb', amber: '#d97706', green: '#059669', red: '#dc2626' };
const BASES = {
  map: [{ url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', attribution: '© OpenStreetMap contributors', maxZoom: 19 }],
  sat: [
    { url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', attribution: 'Imagery © Esri, Maxar, Earthstar Geographics', maxZoom: 19 },
    { url: 'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}', attribution: 'Labels © Esri', maxZoom: 19 },
    { url: 'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}', attribution: '', maxZoom: 19 },
  ],
} as const;
type Base = keyof typeof BASES;
const BASE_KEY = 'tendo.clockMap.base';
const KIGALI: [number, number] = [-1.9441, 30.0619];
const ok = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);

function mapBounds(zones: MapZone[], points: MapPoint[]): L.LatLngBounds | null {
  let b: L.LatLngBounds | null = null;
  const add = (x: L.LatLngBounds) => { b = b ? b.extend(x) : x; };
  for (const z of zones) {
    if (z.kind === 'polygon' && z.polygon?.length) {
      const pts = z.polygon.filter(([lng, lat]) => ok(lat) && ok(lng)).map(([lng, lat]) => L.latLng(lat, lng));
      if (pts.length) add(L.latLngBounds(pts));
    } else if (ok(z.lat) && ok(z.lng)) {
      add(L.latLng(z.lat, z.lng).toBounds(Math.max(20, (z.radius ?? 100) * 2)));
    }
  }
  for (const p of points) if (ok(p.lat) && ok(p.lng)) add(L.latLng(p.lat, p.lng).toBounds(Math.max(20, (p.accuracy || 0) * 2)));
  return b;
}

/** The school point nearest to a position (centre of a circle, nearest corner of an outline). */
function nearestSchool(zones: MapZone[], p: L.LatLng): L.LatLng | null {
  let best: L.LatLng | null = null;
  for (const z of zones) {
    const cands = z.kind === 'polygon' && z.polygon?.length ? z.polygon.map(([lng, lat]) => L.latLng(lat, lng)) : ok(z.lat) && ok(z.lng) ? [L.latLng(z.lat, z.lng)] : [];
    for (const c of cands) if (!best || p.distanceTo(c) < p.distanceTo(best)) best = c;
  }
  return best;
}

const pin = (color: string, pulse: boolean) =>
  L.divIcon({
    className: 'cm-pin',
    html: `<span class="cm-pin-wrap">${pulse ? `<span class="cm-pulse" style="background:${color}"></span>` : ''}<span class="cm-dot" style="background:${color}"></span></span>`,
    iconSize: [22, 22],
    iconAnchor: [11, 11],
  });

interface MapProps {
  zones: MapZone[];
  points: MapPoint[];
  height: number;
  label: string;
  /** paths to draw (a live share), each a list of [lat, lng] */
  trails?: Array<Array<[number, number]>>;
  /** change it to frame everything again (e.g. another day picked) */
  fitKey?: string;
  /** live: keep the newest position in view as it moves */
  follow?: boolean;
  /** a side panel shown in full screen (the day picker) */
  panel?: ReactNode;
  /** a badge over the map (e.g. "Live now") */
  badge?: ReactNode;
  /** shown over the map in full screen only (a dialog opened from the side panel) */
  fullOverlay?: ReactNode;
  /** told when full screen opens or closes */
  onFullChange?: (full: boolean) => void;
}

function MapInner({ zones, points, height, label, trails = [], fitKey = '', follow = false, panel, badge, fullOverlay, onFullChange }: MapProps) {
  const wrap = useRef<HTMLDivElement>(null);
  const el = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const baseLayers = useRef<L.TileLayer[]>([]);
  const boundsRef = useRef<L.LatLngBounds | null>(null);
  const overlay = useRef<L.LayerGroup | null>(null);
  const fitted = useRef<string | null>(null);
  const [base, setBase] = useState<Base>(() => {
    try { return localStorage.getItem(BASE_KEY) === 'sat' ? 'sat' : 'map'; } catch { return 'map'; }
  });
  const [full, setFull] = useState(false);
  useEffect(() => { onFullChange?.(full); }, [full, onFullChange]);
  const [active, setActive] = useState(0);

  const fit = (animate = true) => {
    const m = mapRef.current;
    const b = boundsRef.current;
    if (m && b) m.fitBounds(b.pad(0.2), { maxZoom: 18, animate });
  };

  // The map and the school area (once per set of zones).
  useEffect(() => {
    if (!el.current) return;
    const zb = mapBounds(zones, []);
    const m = L.map(el.current, { zoomControl: false, attributionControl: true, scrollWheelZoom: false }).setView(zb ? zb.getCenter() : KIGALI, 16);
    mapRef.current = m;
    for (const z of zones) {
      const style = { color: '#3b82f6', weight: 2, fillColor: '#3b82f6', fillOpacity: 0.14, interactive: true, bubblingMouseEvents: true };
      const isPoly = z.kind === 'polygon' && !!z.polygon?.length;
      const shape = isPoly ? L.polygon(z.polygon!.map(([lng, lat]) => [lat, lng] as [number, number]), style) : ok(z.lat) && ok(z.lng) ? L.circle([z.lat, z.lng], { radius: z.radius ?? 100, ...style }) : null;
      if (!shape) continue;
      shape.addTo(m).bindTooltip(
        info(z.name || 'School area', `${isPoly ? 'The school grounds as drawn by the office' : `Within ${z.radius ?? 100} m of the school`}. A check-in inside this area counts as at school.`),
        { sticky: true, direction: 'top', offset: [0, -8], className: 'cm-info' },
      );
      shape.on('mouseover', () => shape.setStyle({ weight: 3, fillOpacity: 0.24 }));
      shape.on('mouseout', () => shape.setStyle({ weight: 2, fillOpacity: 0.14 }));
    }
    overlay.current = L.layerGroup().addTo(m);
    fitted.current = null;
    const t = window.setTimeout(() => { try { m.invalidateSize(); } catch (err) { console.error('[clock map]', err); } }, 250);
    return () => {
      window.clearTimeout(t);
      m.remove();
      mapRef.current = null;
      overlay.current = null;
      baseLayers.current = [];
    };
  }, [zones]);

  // The positions and paths: redrawn in place (live updates never rebuild the map).
  useEffect(() => {
    const m = mapRef.current;
    const g = overlay.current;
    if (!m || !g) return;
    g.clearLayers();
    for (const tr of trails) {
      const pts = tr.filter(([a, b]) => ok(a) && ok(b));
      if (pts.length > 1) {
        L.polyline(pts, { color: '#ffffff', weight: 7, opacity: 0.7, interactive: false }).addTo(g);
        L.polyline(pts, { color: '#2563eb', weight: 4, opacity: 0.95, interactive: false }).addTo(g);
      }
    }
    points.forEach((p, n) => {
      if (!ok(p.lat) || !ok(p.lng)) return;
      const c = TONE[p.tone];
      const acc = L.circle([p.lat, p.lng], { radius: Math.max(5, p.accuracy || 0), color: c, weight: 1.5, dashArray: '5 5', fillColor: c, fillOpacity: 0.12, interactive: true })
        .addTo(g)
        .bindTooltip(
          info(`Phone accuracy · ${p.label}`, p.accuracy ? `The phone said it was within about ${metresWord(p.accuracy)}: the person was somewhere inside this dashed circle. Smaller is more exact.` : 'The phone did not say how exact this position is.'),
          { sticky: true, direction: 'top', offset: [0, -8], className: 'cm-info' },
        );
      acc.on('mouseover', () => acc.setStyle({ weight: 2.5, fillOpacity: 0.24, dashArray: undefined }));
      acc.on('mouseout', () => acc.setStyle({ weight: 1.5, fillOpacity: 0.12, dashArray: '5 5' }));
      const gmaps = `https://www.google.com/maps/search/?api=1&query=${p.lat},${p.lng}`;
      L.marker([p.lat, p.lng], { icon: pin(c, n === 0), zIndexOffset: n === 0 ? 1000 : 0, keyboard: false, riseOnHover: true })
        .addTo(g)
        .bindTooltip(p.label, { permanent: n === 0, direction: 'right', offset: [12, 0], className: 'cm-tip' })
        .bindPopup(
          `<div class="cm-pop"><i style="background:${c}"></i><b>${esc(p.label)}</b>${p.detail ? `<span>${esc(p.detail)}</span>` : ''}`
          + `<span>${p.accuracy ? `Exact to about ${metresWord(p.accuracy)}` : 'Accuracy not known'}</span>`
          + `<small>${p.lat.toFixed(5)}, ${p.lng.toFixed(5)}</small>`
          + `<a href="${gmaps}" target="_blank" rel="noopener noreferrer">Open in Google Maps</a></div>`,
          { className: 'cm-popup', offset: [0, -6], closeButton: true, autoPanPadding: [24, 24] },
        );
      // Outside the school area: how far, on a dashed line to the nearest school point.
      if (n === 0 && (p.tone === 'amber' || p.tone === 'red')) {
        const here = L.latLng(p.lat, p.lng);
        const school = nearestSchool(zones, here);
        if (school) {
          const metres = Math.round(here.distanceTo(school));
          L.polyline([here, school], { color: c, weight: 2, dashArray: '6 6', interactive: false }).addTo(g)
            .bindTooltip(metres >= 1000 ? `${(metres / 1000).toFixed(1)} km to school` : `${metres} m to school`, { permanent: true, direction: 'center', className: 'cm-tip' });
        }
      }
    });
    const bounds = mapBounds(zones, points);
    boundsRef.current = bounds;
    try {
      if (fitted.current !== fitKey) {
        fitted.current = fitKey;
        if (bounds) m.fitBounds(bounds.pad(0.2), { maxZoom: 18, animate: false });
      } else if (follow && points[0] && ok(points[0].lat)) {
        m.panTo([points[0].lat, points[0].lng], { animate: true });
      }
    } catch (err) { console.error('[clock map]', err); }
  }, [zones, points, trails, fitKey, follow]);

  // Map or satellite (with labels), remembered on this browser.
  useEffect(() => {
    const m = mapRef.current;
    if (!m) return;
    for (const l of baseLayers.current) l.remove();
    baseLayers.current = BASES[base].map((b) => L.tileLayer(b.url, { attribution: b.attribution, maxZoom: b.maxZoom }).addTo(m));
    baseLayers.current.forEach((l) => l.bringToBack());
    try { localStorage.setItem(BASE_KEY, base); } catch { /* private mode */ }
  }, [base, zones]);

  // Full screen: the browser's own when it can, else a full-window layer.
  useEffect(() => {
    const onChange = () => setFull(document.fullscreenElement === wrap.current);
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);
  useEffect(() => {
    const m = mapRef.current;
    if (!m) return;
    if (full) m.scrollWheelZoom.enable(); else m.scrollWheelZoom.disable();
    const t = window.setTimeout(() => {
      try {
        m.invalidateSize();
        const b = boundsRef.current;
        if (b) m.fitBounds(b.pad(0.2), { maxZoom: 18, animate: false });
      } catch (err) { console.error('[clock map]', err); }
    }, 120);
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && full && !document.fullscreenElement) setFull(false); };
    document.addEventListener('keydown', onKey);
    return () => { window.clearTimeout(t); document.removeEventListener('keydown', onKey); };
  }, [full]);
  const toggleFull = async () => {
    const w = wrap.current;
    if (!w) return;
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else if (w.requestFullscreen && !full) await w.requestFullscreen();
      else setFull((f) => !f);
    } catch {
      setFull((f) => !f);
    }
  };

  const fly = (i: number) => {
    const p = points[i];
    const m = mapRef.current;
    if (!p || !m) return;
    setActive(i);
    m.flyTo([p.lat, p.lng], Math.max(m.getZoom(), 18), { duration: 0.8 });
  };
  const current = points[active] ?? points[0];

  return (
    <div ref={wrap} className={`cm-wrap${full ? ' cm-full' : ''}`} style={full ? undefined : { height }}>
      <div ref={el} className="cm-map" role="img" aria-label={label} />
      {badge && <div className="cm-badge">{badge}</div>}
      {(zones.length > 0 || points.length > 0) && (
        <div className="cm-legend" aria-label="What the map shows">
          {zones.length > 0 && <span title="A check-in inside this area counts as at school"><i className="cm-lg-zone" />School area</span>}
          {points.length > 0 && <span title="The person was somewhere inside the dashed circle; smaller is more exact"><i className="cm-lg-acc" />Phone accuracy</span>}
        </div>
      )}
      {full && panel && <div className="cm-panel">{panel}</div>}
      {full && fullOverlay}
      <div className="cm-tools">
        <div className="cm-seg" role="group" aria-label="Map style">
          <button type="button" aria-pressed={base === 'map'} onClick={() => setBase('map')}>Map</button>
          <button type="button" aria-pressed={base === 'sat'} onClick={() => setBase('sat')}><Layers size={13} />Satellite</button>
        </div>
        <button type="button" className="cm-btn" onClick={() => void toggleFull()} aria-label={full ? 'Leave full screen' : 'Full screen'} title={full ? 'Leave full screen (Esc)' : 'Full screen'} data-testid="map-fullscreen">
          {full ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
        </button>
      </div>
      <div className="cm-zoom">
        <button type="button" className="cm-btn" onClick={() => mapRef.current?.zoomIn()} aria-label="Zoom in"><Plus size={16} /></button>
        <button type="button" className="cm-btn" onClick={() => mapRef.current?.zoomOut()} aria-label="Zoom out"><Minus size={16} /></button>
        <button type="button" className="cm-btn" onClick={() => fit()} aria-label="Show everything" title="Show everything"><Crosshair size={16} /></button>
      </div>
      {points.length > 0 && (
        <div className="cm-chips">
          {points.map((p, i) => (
            <button key={`${p.label}-${i}`} type="button" className="cm-chip" aria-pressed={i === active} onClick={() => fly(i)}>
              <i style={{ background: TONE[p.tone] }} />{p.label}
            </button>
          ))}
          {current && (
            <a className="cm-chip cm-chip-link" href={`https://www.google.com/maps/search/?api=1&query=${current.lat},${current.lng}`} target="_blank" rel="noopener noreferrer">
              <ExternalLink size={13} />Open in Google Maps
            </a>
          )}
        </div>
      )}
    </div>
  );
}

/** A map problem must never blank the page: it only replaces the map with a note. */
class MapBoundary extends Component<{ height: number; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(err: unknown) {
    console.error('[clock map]', err);
  }
  render() {
    if (this.state.failed) {
      return <div className="cm-wrap" style={{ height: this.props.height, display: 'grid', placeItems: 'center', color: 'var(--text-tertiary)', fontSize: 13 }}>The map could not be shown.</div>;
    }
    return this.props.children;
  }
}

export function ClockMap(props: Omit<MapProps, 'height'> & { height?: number }) {
  const height = props.height ?? 260;
  return (
    <MapBoundary height={height}>
      <MapInner {...props} height={height} />
    </MapBoundary>
  );
}
