/**
 * One person's location status for the office (Gate rows, the map, the Device tab):
 * live now, on, blocked, off, or not known. Pure.
 *
 * Signals, newest wins: the phone's own report (the check-in page says on / blocked /
 * unavailable) and the positions the school received (a check-in, a check-out or a
 * shared position proves location worked at that moment). Live sharing beats both.
 */
export type LocationStateWord = 'live' | 'on' | 'blocked' | 'off' | 'unknown';

export interface LocationStatus {
  state: LocationStateWord;
  /** when that was last known */
  at: string | null;
  /** what told us: the live share, the phone's report, or a position */
  source: 'live' | 'phone' | 'check_in' | 'check_out' | 'shared' | null;
  liveUntil: string | null;
  autoShare: boolean;
  /** live sharing that ended earlier today (null: none today, or still live) */
  liveEndedAt: string | null;
}

export function locationStatusOf(i: {
  device: { location_state: string | null; location_at: string | null; auto_share?: number | boolean | null } | null;
  positions: Array<{ kind: 'check_in' | 'check_out' | 'shared'; at: string | null }>;
  live: { lastAt: string | null; liveUntil: string | null } | null;
  /** when today's last live share ended (it is over) */
  liveEndedAt?: string | null;
}): LocationStatus {
  const autoShare = !!i.device?.auto_share;
  const liveEndedAt = i.live ? null : i.liveEndedAt ?? null;
  if (i.live) return { state: 'live', at: i.live.lastAt, source: 'live', liveUntil: i.live.liveUntil, autoShare, liveEndedAt };
  const pos = i.positions.filter((p) => !!p.at).sort((a, b) => (a.at! < b.at! ? 1 : -1))[0] ?? null;
  const rep = i.device?.location_state && i.device.location_at ? { state: i.device.location_state, at: i.device.location_at } : null;
  const word = (s: string): LocationStateWord => (s === 'on' ? 'on' : s === 'blocked' ? 'blocked' : s === 'off' || s === 'unavailable' ? 'off' : 'unknown');
  if (rep && (!pos || rep.at >= pos.at!)) return { state: word(rep.state), at: rep.at, source: 'phone', liveUntil: null, autoShare, liveEndedAt };
  if (pos) return { state: 'on', at: pos.at, source: pos.kind, liveUntil: null, autoShare, liveEndedAt };
  return { state: 'unknown', at: null, source: null, liveUntil: null, autoShare, liveEndedAt };
}
