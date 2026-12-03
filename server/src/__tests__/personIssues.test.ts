import { describe, it, expect } from 'vitest';
import { personIssues, refusalText, type IssueFacts } from '../modules/clock/personIssues.js';

const base: IssueFacts = {
  checkedIn: false, expected: true,
  device: { id: 1, label: 'Tecno Spark 10 · Chrome', form_factor: 'phone', location_state: 'on' },
  pending: null, hasCard: false, reminders: true, refused: [], openReview: null, claim: null, locationRequest: null,
};
const keys = (f: Partial<IssueFacts>) => personIssues({ ...base, ...f }).map((i) => i.key);

describe('person issues: what stops someone checking in, with quick fixes', () => {
  it('nothing to fix when all is well', () => {
    expect(personIssues(base)).toEqual([]);
  });

  it('no device: send the link (or use the staff card)', () => {
    const [i] = personIssues({ ...base, device: null });
    expect(i).toMatchObject({ key: 'no_device', severity: 'block', fixes: ['copy_link'] });
    expect(personIssues({ ...base, device: null, hasCard: true })[0]).toMatchObject({ severity: 'warn', fixes: ['copy_link', 'scan_card'] });
  });

  it('a device waiting for approval blocks; a new phone replacing the old one only warns', () => {
    const pending = { id: 9, label: 'Samsung A14 · Chrome', registered_at: '2026-12-03T07:12:00.000Z' };
    expect(personIssues({ ...base, device: null, pending })[0]).toMatchObject({ key: 'device_waiting', severity: 'block', deviceId: 9, fixes: ['allow_device', 'decline_device'] });
    expect(personIssues({ ...base, pending })[0]).toMatchObject({ key: 'new_device_waiting', severity: 'warn', deviceId: 9 });
  });

  it('location blocked or off on the phone; less urgent once they are in', () => {
    expect(personIssues({ ...base, device: { ...base.device!, location_state: 'blocked' } })[0]).toMatchObject({ key: 'location_blocked', severity: 'block', fixes: ['ask_location'] });
    expect(personIssues({ ...base, checkedIn: true, device: { ...base.device!, location_state: 'blocked' } })[0].severity).toBe('info');
    expect(keys({ device: { ...base.device!, location_state: 'unavailable' } })).toEqual(['location_off']);
  });

  it('refused taps today, in plain words, only while not checked in', () => {
    const refused = [{ reason: 'outside_zone', at: '2026-12-03T07:40:00.000Z', distance: 350, accuracy: 20 }, { reason: 'low_accuracy', at: '2026-12-03T07:38:00.000Z', distance: null, accuracy: 900 }];
    const [i] = personIssues({ ...base, refused, hasCard: true });
    expect(i).toMatchObject({ key: 'refused', title: 'Tried to check in 2 times today', fixes: ['ask_location', 'scan_card'] });
    expect(i.detail).toBe('Tried to check in at 07:40 but was outside the school area (350 m away).');
    expect(keys({ refused, checkedIn: true })).toEqual([]);
    expect(refusalText({ reason: 'low_accuracy', at: '2026-12-03T07:38:00Z', distance: null, accuracy: 900 })).toBe('Tried to check in at 07:38 but the location was too rough (about 900 m).');
    expect(refusalText({ reason: 'already_done', at: '', distance: null, accuracy: null })).toBe('');
  });

  it('a check-in to look at, a check-out time to confirm, a pending location request, reminders off', () => {
    const list = personIssues({ ...base, checkedIn: true, openReview: { recordId: 5, title: 'The location looked unusual' }, claim: { recordId: 4, date: '2026-12-02', time: '16:30' }, locationRequest: 'pending', reminders: false });
    expect(list.map((i) => i.key)).toEqual(['needs_look', 'checkout_claim', 'location_asked', 'no_reminders']);
    expect(list[0]).toMatchObject({ recordId: 5, fixes: ['look_closer'], detail: 'The location looked unusual. Were they at school?' });
    expect(list[1]).toMatchObject({ recordId: 4, fixes: ['confirm_checkout'], claim: { date: '2026-12-02', time: '16:30' } });
  });

  it('blocking problems come first', () => {
    const list = personIssues({ ...base, device: null, pending: { id: 2, label: null, registered_at: '2026-12-03T06:00:00Z' }, reminders: false, locationRequest: 'pending' });
    expect(list[0].severity).toBe('block');
  });
});
