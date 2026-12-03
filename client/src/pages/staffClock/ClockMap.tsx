import { useEffect, useRef } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import type { MapZone } from '../../api/staffClock';

/**
 * A small read-only map: the school area(s) and one or more points (a check-in, a
 * shared location), each with its precision circle, so anyone sees at a glance
 * whether the phone was at school. OpenStreetMap tiles, like the zone editor.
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

export function ClockMap({ zones, points, height = 220, label }: { zones: MapZone[]; points: MapPoint[]; height?: number; label: string }) {
  const el = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!el.current) return;
    const m = L.map(el.current, { zoomControl: true, attributionControl: true, scrollWheelZoom: false });
    L.tileLayer(TILE.url, { attribution: TILE.attribution, maxZoom: TILE.maxZoom }).addTo(m);
    const layers: L.Layer[] = [];
    for (const z of zones) {
      const style = { color: '#2563eb', weight: 2, fillColor: '#3b82f6', fillOpacity: 0.12, interactive: false };
      const shape = z.kind === 'polygon' && z.polygon?.length ? L.polygon(z.polygon.map(([lng, lat]) => [lat, lng] as [number, number]), style) : L.circle([z.lat, z.lng], { radius: z.radius ?? 100, ...style });
      shape.addTo(m).bindTooltip(z.name, { direction: 'top' });
      layers.push(shape);
    }
    for (const p of points) {
      const c = TONE[p.tone];
      const ring = L.circle([p.lat, p.lng], { radius: Math.max(5, p.accuracy), color: c, weight: 1, dashArray: '4 4', fillColor: c, fillOpacity: 0.1, interactive: false }).addTo(m);
      const dot = L.circleMarker([p.lat, p.lng], { radius: 7, color: '#fff', weight: 2, fillColor: c, fillOpacity: 1 }).addTo(m).bindTooltip(p.label, { permanent: true, direction: 'right', offset: [10, 0] });
      layers.push(ring, dot);
    }
    const group = L.featureGroup(layers);
    if (layers.length) m.fitBounds(group.getBounds().pad(0.25), { maxZoom: 18 });
    else m.setView([-1.9441, 30.0619], 13);
    // The map often mounts inside an opening sheet: measure again once it has its size.
    const t = window.setTimeout(() => m.invalidateSize(), 250);
    return () => {
      window.clearTimeout(t);
      m.remove();
    };
  }, [zones, points]);
  return <div ref={el} className="cm-map" style={{ height }} role="img" aria-label={label} />;
}
