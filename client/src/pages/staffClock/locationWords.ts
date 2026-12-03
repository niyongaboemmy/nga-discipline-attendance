import type { LocationStatus } from '../../api/staffClock';

/** Words for someone's location status (server locationStatus.ts), shared by LocationChip, the map and the device tab. */
export const hm = (iso: string) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
const SOURCE: Record<string, string> = { live: 'while sharing live', phone: 'reported by the phone', check_in: 'at check-in', check_out: 'at check-out', shared: 'when they shared it' };

export function agoWord(iso: string | null, now: number) {
  if (!iso) return '';
  const min = Math.round((now - new Date(iso).getTime()) / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  if (min < 24 * 60) return `${Math.round(min / 60)} h ago`;
  return new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}

/** what the chip shows: live now, live earlier, seen …, blocked, off, nothing */
export type LocationLook = 'live' | 'was_live' | 'seen' | 'blocked' | 'off' | 'none';
export const lookOf = (s: LocationStatus): LocationLook =>
  s.state === 'live' ? 'live' : s.state === 'blocked' ? 'blocked' : s.state === 'off' ? 'off' : s.liveEndedAt ? 'was_live' : s.state === 'on' ? 'seen' : 'none';

export function chipWord(s: LocationStatus, now: number, compact: boolean) {
  const look = lookOf(s);
  if (look === 'live') return compact ? 'Live now' : `Live now${s.liveUntil ? ` · until ${hm(s.liveUntil)}` : ''}`;
  if (look === 'was_live') return compact ? 'Live earlier' : `Live earlier · ended ${hm(s.liveEndedAt!)}`;
  if (look === 'seen') return compact ? `Seen ${agoWord(s.at, now)}` : `Location on · seen ${agoWord(s.at, now)}`;
  if (look === 'blocked') return 'Location blocked';
  if (look === 'off') return 'Location off';
  return 'No location yet';
}

/** the plain facts behind the chip, for its card */
export function locationFacts(s: LocationStatus, now: number) {
  const look = lookOf(s);
  return {
    headline: look === 'live' ? 'Sharing live now' : look === 'was_live' ? 'Shared live earlier today' : look === 'blocked' ? 'Location is blocked' : look === 'off' ? 'Location could not be found' : look === 'seen' ? 'Not sharing right now' : 'No location yet',
    rightNow: s.state === 'live'
      ? `Live${s.liveUntil ? ` until ${hm(s.liveUntil)}` : ''}: the map follows them`
      : s.liveEndedAt ? `Not sharing · live sharing ended at ${hm(s.liveEndedAt)}` : 'Not sharing',
    phone: s.state === 'live' || s.state === 'on' ? 'Working' : s.state === 'blocked' ? 'Blocked: they must allow it for the check-in page' : s.state === 'off' ? 'Off, or no signal' : 'Not known yet',
    last: s.at ? `${hm(s.at)} ${SOURCE[s.source ?? ''] ?? ''} · ${agoWord(s.at, now)}`.replace(/\s+·/, ' ·') : 'None yet',
    sharing: s.autoShare ? 'Automatically, when the school asks' : 'They are asked each time',
  };
}

/** one sentence (screen readers, the device tab) */
export function locationSentence(s: LocationStatus, now: number) {
  const f = locationFacts(s, now);
  return [f.headline, s.at ? `last position ${f.last}` : 'no position yet'].join(' · ');
}
