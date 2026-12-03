import { MapPin, MapPinOff, Radio } from 'lucide-react';
import type { LocationStatus } from '../../api/staffClock';
import { agoWord, locationSentence, locationWord } from './locationWords';

/**
 * Where someone's location stands, one look (server locationStatus.ts): Live
 * (pulsing), On, Blocked, Off or Not known, with when the last position came in.
 * Used on Gate rows, over the map and in the Check-in device tab.
 */
export function LocationChip({ status, now, compact = false, onClick, testId = 'location-chip' }: {
  status: LocationStatus; now: number; compact?: boolean; onClick?: () => void; testId?: string;
}) {
  const Icon = status.state === 'live' ? Radio : status.state === 'blocked' || status.state === 'off' ? MapPinOff : MapPin;
  const label = compact
    ? (status.state === 'live' ? 'Live' : status.state === 'on' ? 'On' : status.state === 'blocked' ? 'Blocked' : status.state === 'off' ? 'Off' : '—')
    : locationWord(status);
  const sentence = locationSentence(status, now);
  const body = (
    <>
      <span className="lc-dot" aria-hidden><Icon size={compact ? 12 : 13} /></span>
      <span className="lc-word">{label}</span>
      {!compact && status.at && status.state !== 'blocked' && <span className="lc-ago sc-num">{agoWord(status.at, now)}</span>}
    </>
  );
  return onClick
    ? <button type="button" className="lc" data-state={status.state} data-compact={compact || undefined} title={sentence} aria-label={`${sentence}. Open on the map`} onClick={onClick} data-testid={testId}>{body}</button>
    : <span className="lc" data-state={status.state} data-compact={compact || undefined} title={sentence} role="status" aria-label={sentence} data-testid={testId}>{body}</span>;
}
