import type { LocationStatus } from '../../api/staffClock';

/** Words for someone's location status (server locationStatus.ts), shared by LocationChip and the device tab. */
const hm = (iso: string) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
const SOURCE: Record<string, string> = { live: 'sharing live', phone: 'from the phone', check_in: 'at check-in', check_out: 'at check-out', shared: 'shared on request' };

export const locationWord = (s: LocationStatus) =>
  s.state === 'live' ? 'Live' : s.state === 'on' ? 'Location on' : s.state === 'blocked' ? 'Location blocked' : s.state === 'off' ? 'Location off' : 'Location not known';

export function agoWord(iso: string | null, now: number) {
  if (!iso) return '';
  const min = Math.round((now - new Date(iso).getTime()) / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  if (min < 24 * 60) return `${Math.round(min / 60)} h ago`;
  return new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}

/** one sentence for the tooltip / screen readers */
export function locationSentence(s: LocationStatus, now: number) {
  const parts = [locationWord(s)];
  if (s.state === 'live' && s.liveUntil) parts.push(`until ${hm(s.liveUntil)}`);
  if (s.at) parts.push(`last position ${agoWord(s.at, now)}${s.source && s.source !== 'live' ? ` ${SOURCE[s.source] ?? ''}` : ''}`.trim());
  else if (s.state !== 'blocked' && s.state !== 'off') parts.push('no position yet');
  if (s.state === 'blocked') parts.push('they need to allow location for the check-in page');
  return parts.join(' · ');
}
