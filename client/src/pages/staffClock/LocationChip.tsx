import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Map as MapIcon, MapPin, MapPinOff, Radio, History } from 'lucide-react';
import type { LocationStatus } from '../../api/staffClock';
import { chipWord, locationFacts, locationSentence, lookOf } from './locationWords';

/**
 * Where someone's location stands, one look (server locationStatus.ts): Live now
 * (pulsing), Live earlier, Seen … ago, Blocked, Off or No location. With `card`, hover
 * or click opens a card with the facts and actions (open the map, ask for a location).
 */
export function LocationChip({ status, now, compact = false, card = false, onOpenMap, onAsk, testId = 'location-chip' }: {
  status: LocationStatus; now: number; compact?: boolean; card?: boolean;
  onOpenMap?: () => void; onAsk?: () => void; testId?: string;
}) {
  const look = lookOf(status);
  const Icon = look === 'live' ? Radio : look === 'was_live' ? History : look === 'blocked' || look === 'off' ? MapPinOff : MapPin;
  const label = chipWord(status, now, compact);
  const sentence = locationSentence(status, now);
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number; up: boolean } | null>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const timer = useRef<number | undefined>(undefined);

  const show = () => { window.clearTimeout(timer.current); timer.current = window.setTimeout(() => setOpen(true), 120); };
  const hide = () => { window.clearTimeout(timer.current); if (!pinned) timer.current = window.setTimeout(() => setOpen(false), 180); };
  const close = () => { window.clearTimeout(timer.current); setOpen(false); setPinned(false); };
  useEffect(() => () => window.clearTimeout(timer.current), []);

  // Place the card under the chip (above it near the bottom of the screen), kept on screen.
  useLayoutEffect(() => {
    if (!open || !btn.current) return;
    const place = () => {
      const r = btn.current!.getBoundingClientRect();
      const w = 300, h = pop.current?.offsetHeight ?? 280;
      const up = r.bottom + h + 12 > window.innerHeight && r.top > h + 12;
      setPos({ top: up ? r.top - h - 8 : r.bottom + 8, left: Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w)), up });
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => { window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true); };
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    const onDown = (e: MouseEvent) => { if (!pop.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node)) close(); };
    window.addEventListener('keydown', onKey);
    window.addEventListener('mousedown', onDown);
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('mousedown', onDown); };
  }, [open]);

  const body = (
    <>
      <span className="lc-dot" aria-hidden><Icon size={compact ? 12 : 13} /></span>
      <span className="lc-word">{label}</span>
    </>
  );
  const attrs = { className: 'lc', 'data-state': status.state, 'data-look': look, 'data-compact': compact || undefined, 'data-testid': testId };
  if (!card) return <span {...attrs} title={sentence} role="status" aria-label={sentence}>{body}</span>;

  const f = locationFacts(status, now);
  const off = status.state === 'blocked' || status.state === 'off';
  return (
    <>
      <button ref={btn} type="button" {...attrs} aria-label={`${sentence}. Show details`} aria-expanded={open} aria-haspopup="dialog"
        onMouseEnter={show} onMouseLeave={hide} onFocus={show} onBlur={hide}
        onClick={(e) => { e.stopPropagation(); if (pinned) close(); else { setOpen(true); setPinned(true); } }}>
        {body}
      </button>
      {open && createPortal(
        <div ref={pop} className="lc-card" data-look={look} data-up={pos?.up || undefined} role="dialog" aria-label="Location details" data-testid="location-card"
          style={{ top: pos?.top ?? -9999, left: pos?.left ?? -9999 }}
          onMouseEnter={() => window.clearTimeout(timer.current)} onMouseLeave={hide}>
          <div className="lc-card-head"><span className="lc-dot" aria-hidden><Icon size={14} /></span><b>{f.headline}</b></div>
          <dl>
            <div><dt>Right now</dt><dd>{f.rightNow}</dd></div>
            <div><dt>Location on the phone</dt><dd>{f.phone}</dd></div>
            <div><dt>Last position</dt><dd>{f.last}</dd></div>
            <div><dt>When the school asks</dt><dd>{f.sharing}</dd></div>
          </dl>
          <p>A phone only sends its location while the check-in page is open on it.</p>
          {(onOpenMap || onAsk) && (
            <div className="lc-card-actions">
              {onOpenMap && <button type="button" className="sc-btn sc-btn-sm" onClick={() => { close(); onOpenMap(); }} data-testid="location-card-map"><MapIcon size={14} /> Open map</button>}
              {onAsk && status.state !== 'live' && <button type="button" className="sc-btn sc-btn-sm sc-btn-primary" onClick={() => { close(); onAsk(); }} data-testid="location-card-ask"><MapPin size={14} /> {off ? 'Ask to turn it on' : 'Get a fresh location'}</button>}
            </div>
          )}
        </div>,
        document.body,
      )}
    </>
  );
}
