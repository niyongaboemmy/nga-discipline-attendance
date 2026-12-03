import { describe, it, expect } from 'vitest';
import { locationStatusOf } from '../modules/clock/locationStatus.js';

const dev = (state: string | null, at: string | null, auto = 0) => ({ location_state: state, location_at: at, auto_share: auto });

describe('location status: live, on, blocked, off, not known', () => {
  it('a check-in position proves location worked, even before the phone ever reported', () => {
    expect(locationStatusOf({ device: dev(null, null), positions: [{ kind: 'check_in', at: '2026-12-03T05:38:00Z' }], live: null }))
      .toMatchObject({ state: 'on', source: 'check_in', at: '2026-12-03T05:38:00Z' });
  });
  it('the newest signal wins: blocked after the check-in, or a later position after a block', () => {
    const pos = [{ kind: 'check_in' as const, at: '2026-12-03T05:38:00Z' }];
    expect(locationStatusOf({ device: dev('blocked', '2026-12-03T08:00:00Z'), positions: pos, live: null })).toMatchObject({ state: 'blocked', source: 'phone' });
    expect(locationStatusOf({ device: dev('blocked', '2026-12-03T05:00:00Z'), positions: pos, live: null })).toMatchObject({ state: 'on', source: 'check_in' });
    expect(locationStatusOf({ device: dev('unavailable', '2026-12-03T09:00:00Z'), positions: pos, live: null }).state).toBe('off');
  });
  it('live beats everything; nothing known says so; automatic sharing is carried', () => {
    expect(locationStatusOf({ device: dev('blocked', '2026-12-03T09:00:00Z', 1), positions: [], live: { lastAt: '2026-12-03T09:01:00Z', liveUntil: '2026-12-03T09:15:00Z' } }))
      .toMatchObject({ state: 'live', liveUntil: '2026-12-03T09:15:00Z', autoShare: true });
    expect(locationStatusOf({ device: null, positions: [], live: null })).toMatchObject({ state: 'unknown', at: null });
    // live earlier today: kept as a fact, but not while sharing live again
    expect(locationStatusOf({ device: null, positions: [], live: null, liveEndedAt: '2026-12-03T08:15:00Z' })).toMatchObject({ state: 'unknown', liveEndedAt: '2026-12-03T08:15:00Z' });
    expect(locationStatusOf({ device: null, positions: [], live: { lastAt: null, liveUntil: '2026-12-03T09:15:00Z' }, liveEndedAt: '2026-12-03T08:15:00Z' }).liveEndedAt).toBeNull();
  });
});
