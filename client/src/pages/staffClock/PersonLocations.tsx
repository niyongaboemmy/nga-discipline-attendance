import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight, Radio } from 'lucide-react';
import { staffClockApi, type DayLocations, type DayPosition, type LocationStatus } from '../../api/staffClock';
import { LocationChip } from './LocationChip';
import { Skeleton } from '../../components/common/Skeleton';
import { ClockMap, type MapPoint } from './ClockMap';

/**
 * One person's positions on the map (Check-in device tab): the chosen day's
 * check-in, check-out and shared positions, and live sharing when it runs (path +
 * moving pin, refreshed every 5 s). In full screen, a side panel picks the day
 * (calendar, previous / next, the days that still have positions) and lists them.
 */
const KIND = { check_in: 'Check-in', check_out: 'Check-out', shared: 'Shared' } as const;
const hm = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : '');
const addDay = (d: string, n: number) => {
  const t = new Date(`${d}T12:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
};
const dayWord = (d: string, today: string) =>
  d === today ? 'Today' : d === addDay(today, -1) ? 'Yesterday' : new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const where = (p: { inside: boolean | null; distance: number | null }) =>
  p.inside === true ? 'inside the school area' : p.inside === false ? (p.distance != null ? `${p.distance >= 1000 ? `${(p.distance / 1000).toFixed(1)} km` : `${Math.round(p.distance)} m`} from school` : 'outside the school area') : '';

export function PersonLocations({ personId, name, watching = false, onLive, status, panelTop, panelExtra, overlay, onFullChange }: {
  personId: string; name: string; watching?: boolean; onLive?: (live: boolean) => void; status?: LocationStatus | null;
  /** full-screen panel: shown under the title (status, request button) */
  panelTop?: ReactNode;
  /** full-screen panel: shown after the day's positions (history); can move the map to a day */
  panelExtra?: (api: { date: string; today: string; keptFrom: string; setDate: (d: string) => void }) => ReactNode;
  overlay?: ReactNode;
  onFullChange?: (full: boolean) => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = window.setInterval(() => setNow(Date.now()), 30_000); return () => window.clearInterval(t); }, []);
  const [date, setDate] = useState<string | null>(null);
  const [data, setData] = useState<DayLocations | null>(null);
  const [failed, setFailed] = useState(false);
  const first = name.split(' ')[0];

  useEffect(() => {
    let alive = true;
    const load = () => staffClockApi.dayLocations(personId, date ?? undefined)
      .then((d) => { if (alive) { setData(d); setFailed(false); } })
      .catch(() => alive && setFailed(true));
    void load();
    return () => { alive = false; };
  }, [personId, date]);

  const live = data?.live && data.live.live ? data.live : null;
  const isToday = !!data && data.date === data.today;
  useEffect(() => { onLive?.(!!live); }, [live, onLive]);
  // Live sharing, or a request waiting for an answer: follow it every 5 s.
  useEffect(() => {
    if (!data || !isToday || (!live && !watching)) return;
    const t = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      void staffClockApi.dayLocations(personId, data.date).then(setData).catch(() => undefined);
    }, 5000);
    return () => window.clearInterval(t);
  }, [data, isToday, live, watching, personId]);

  const points = useMemo<MapPoint[]>(() => {
    if (!data) return [];
    const day: DayPosition[] = [...data.points].reverse(); // newest first
    const out: MapPoint[] = [];
    if (live && isToday && live.position) {
      out.push({ ...live.position, label: `Now ${hm(live.lastAt)}`, detail: `Sharing live · ${where(live) || 'position'}`, tone: live.inside === false ? 'amber' : 'green' });
    }
    for (const p of day) {
      if (live && p.kind === 'shared' && p.lat === live.position?.lat && p.lng === live.position?.lng) continue;
      out.push({ lat: p.lat, lng: p.lng, accuracy: p.accuracy, label: `${KIND[p.kind]} ${hm(p.at)}`, detail: where(p) || undefined, tone: out.length === 0 ? (p.inside === false ? 'amber' : 'green') : p.kind === 'check_out' ? 'blue' : p.inside === false ? 'amber' : 'blue' });
    }
    return out;
  }, [data, live, isToday]);
  const trails = useMemo(() => {
    if (!data) return [];
    const t = data.trails.map((x) => x.points.map((p) => [p.lat, p.lng] as [number, number]));
    if (live) t.push(live.trail.map((p) => [p.lat, p.lng] as [number, number]));
    return t;
  }, [data, live]);

  if (failed && !data) return <div className="dv-ok">The map could not be loaded. Try again in a moment.</div>;
  if (!data) return <Skeleton h={300} r={16} />;
  const cur = data.date;
  const canNext = cur < data.today;
  const canPrev = cur > data.keptFrom;

  const panel = (
    <div className="pl-panel">
      <div className="pl-h">{first}'s positions</div>
      {panelTop}
      <div className="pl-nav">
        <button type="button" className="cm-btn" disabled={!canPrev} onClick={() => setDate(addDay(cur, -1))} aria-label="Previous day"><ChevronLeft size={16} /></button>
        <input type="date" className="pl-date" value={cur} min={data.keptFrom} max={data.today} onChange={(e) => e.target.value && setDate(e.target.value)} aria-label="Pick a day" />
        <button type="button" className="cm-btn" disabled={!canNext} onClick={() => setDate(addDay(cur, 1))} aria-label="Next day"><ChevronRight size={16} /></button>
      </div>
      {data.days.length > 0 && (
        <div className="pl-days" aria-label="Days with positions">
          {data.days.slice(0, 21).map((d) => (
            <button key={d} type="button" className="pl-day" aria-pressed={d === cur} onClick={() => setDate(d)}>{dayWord(d, data.today)}</button>
          ))}
        </div>
      )}
      <div className="pl-sum">
        {data.checkIn ? `In ${hm(data.checkIn)}` : 'No check-in'}{data.checkOut ? ` · out ${hm(data.checkOut)}` : data.checkIn ? ' · no check-out' : ''}
      </div>
      <ol className="pl-list">
        {live && isToday && live.position && (
          <li data-live><b>Now {hm(live.lastAt)}</b><span>Sharing live · {where(live)}</span></li>
        )}
        {data.points.map((p, i) => (
          <li key={`${p.kind}-${i}`}><b>{KIND[p.kind]} {hm(p.at)}</b><span>{where(p)}{p.accuracy ? ` · about ${Math.round(p.accuracy)} m precise` : ''}</span></li>
        ))}
        {data.points.length === 0 && !live && <li><span>No positions on this day.</span></li>}
      </ol>
      {panelExtra?.({ date: cur, today: data.today, keptFrom: data.keptFrom, setDate })}
      <p className="pl-note">Locations are kept from {dayWord(data.keptFrom, data.today)}. A phone only sends its location while the check-in page is open on it.</p>
    </div>
  );

  return (
    <div className="pl" data-testid="person-locations">
      <div className="pl-top">
        <div className="pl-nav">
          <button type="button" className="cm-btn" disabled={!canPrev} onClick={() => setDate(addDay(cur, -1))} aria-label="Previous day"><ChevronLeft size={16} /></button>
          <b>{dayWord(cur, data.today)}</b>
          <button type="button" className="cm-btn" disabled={!canNext} onClick={() => setDate(addDay(cur, 1))} aria-label="Next day"><ChevronRight size={16} /></button>
        </div>
        <small>{data.points.length || live ? `${data.points.length + (live ? 1 : 0)} position${data.points.length + (live ? 1 : 0) === 1 ? '' : 's'}` : 'No positions'} · full screen for the calendar</small>
      </div>
      <ClockMap
        zones={data.zones}
        points={points}
        trails={trails}
        fitKey={cur}
        follow={!!live}
        height={300}
        label={`Map: ${first}'s positions on ${dayWord(cur, data.today)}`}
        panel={panel}
        fullOverlay={overlay}
        onFullChange={onFullChange}
        badge={live
          ? <span className="cm-live" data-testid="map-location-status"><Radio size={13} /> Live now · until {hm(live.liveUntil)}</span>
          : status ? <LocationChip status={status.state === 'live' ? { ...status, state: 'on' } : status} now={now} testId="map-location-status" /> : undefined}
      />
    </div>
  );
}
