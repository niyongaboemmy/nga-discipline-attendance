import { Component, useEffect, useRef, type ReactNode } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import type { MapZone } from '../../api/staffClock';

/**
 * A small read-only map: the school area(s) and one or more points (a check-in, a
 * shared location), each with its precision circle, so anyone sees at a glance
 * whether the phone was at school. OpenStreetMap tiles, like the zone editor.
 *
 * The bounds are computed from the coordinates themselves (LatLng.toBounds), never
 * from layer.getBounds(): a circle's getBounds needs the map to have a view first,
 * and calling it too early threw "Cannot read properties of undefined (reading
 * 'layerPointToLatLng')" and blanked the whole page (2026-12-03).
 */
export interface MapPoint {
  lat: number;
  lng: number;
  /** metres; drawn as a light circle */
  accuracy: number;
  label: string;
  tone: 'blue' | 'amber' | 'green' | 'red';
}

const TONE: Record<MapPoint['tone'], string> = { blue: '#2563eb', amber: '#d97706', green: '#059669', red: '#dc2626' };
const TILE = { url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', attribution: '© OpenStreetMap contributors', maxZoom: 19 };
const KIGALI: [number, number] = [-1.9441, 30.0619];
const ok = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);

/** The area to show: every zone and point with its radius (pure; no map needed). */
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

function MapInner({ zones, points, height, label }: { zones: MapZone[]; points: MapPoint[]; height: number; label: string }) {
  const el = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!el.current) return;
    const bounds = mapBounds(zones, points);
    // A view first, so every layer is attached to the map as it is added.
    const m = L.map(el.current, { zoomControl: true, attributionControl: true, scrollWheelZoom: false }).setView(bounds ? bounds.getCenter() : KIGALI, 16);
    L.tileLayer(TILE.url, { attribution: TILE.attribution, maxZoom: TILE.maxZoom }).addTo(m);
    for (const z of zones) {
      const style = { color: '#2563eb', weight: 2, fillColor: '#3b82f6', fillOpacity: 0.12, interactive: false };
      if (z.kind === 'polygon' && z.polygon?.length) L.polygon(z.polygon.map(([lng, lat]) => [lat, lng] as [number, number]), style).addTo(m);
      else if (ok(z.lat) && ok(z.lng)) L.circle([z.lat, z.lng], { radius: z.radius ?? 100, ...style }).addTo(m);
    }
    for (const p of points) {
      if (!ok(p.lat) || !ok(p.lng)) continue;
      const c = TONE[p.tone];
      L.circle([p.lat, p.lng], { radius: Math.max(5, p.accuracy || 0), color: c, weight: 1, dashArray: '4 4', fillColor: c, fillOpacity: 0.1, interactive: false }).addTo(m);
      L.circleMarker([p.lat, p.lng], { radius: 7, color: '#fff', weight: 2, fillColor: c, fillOpacity: 1 }).addTo(m).bindTooltip(p.label, { permanent: true, direction: 'right', offset: [10, 0] });
    }
    if (bounds) m.fitBounds(bounds.pad(0.2), { maxZoom: 18 });
    // The map often mounts inside an opening sheet: measure again once it has its size.
    const t = window.setTimeout(() => {
      try {
        m.invalidateSize();
        if (bounds) m.fitBounds(bounds.pad(0.2), { maxZoom: 18 });
      } catch (err) {
        console.error('[clock map]', err); // a timer error is outside React's boundary: never let it escape
      }
    }, 250);
    return () => {
      window.clearTimeout(t);
      m.remove();
    };
  }, [zones, points]);
  return <div ref={el} className="cm-map" style={{ height }} role="img" aria-label={label} />;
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
      return <div className="cm-map" style={{ height: this.props.height, display: 'grid', placeItems: 'center', color: 'var(--text-tertiary)', fontSize: 13 }}>The map could not be shown.</div>;
    }
    return this.props.children;
  }
}

export function ClockMap({ zones, points, height = 220, label }: { zones: MapZone[]; points: MapPoint[]; height?: number; label: string }) {
  return (
    <MapBoundary height={height}>
      <MapInner zones={zones} points={points} height={height} label={label} />
    </MapBoundary>
  );
}
