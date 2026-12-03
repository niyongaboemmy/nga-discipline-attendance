/**
 * Everything that can stop one person from checking in, or that the office should
 * sort out, in plain words with the quick fixes the office can use right there
 * (owner request 2026-12-03: "if anyone has an issue, display it here for quick
 * fix"). Pure: the Gate (day overview) and the Device tab (history) both build the
 * same list from the same facts, so they never disagree.
 */
export type IssueFix =
  | 'allow_device' // approve the waiting device
  | 'decline_device' // turn the waiting device down
  | 'copy_link' // copy the school's check-in link to send them
  | 'look_closer' // open the plain-language check of a flagged check-in
  | 'confirm_checkout' // save the check-out time they sent
  | 'ask_location' // ask them to share their location once
  | 'scan_card'; // they have a staff card: scan it at the gate

export interface PersonIssue {
  key: string;
  /** block: cannot check in until fixed · warn: needs the office · info: just so you know */
  severity: 'block' | 'warn' | 'info';
  title: string;
  detail: string;
  fixes: IssueFix[];
  deviceId?: number;
  recordId?: number;
  claim?: { date: string; time: string };
}

export interface IssueFacts {
  checkedIn: boolean;
  expected: boolean;
  device: { id: number; label: string | null; form_factor: string | null; location_state: string | null } | null;
  pending: { id: number; label: string | null; registered_at: string } | null;
  hasCard: boolean;
  reminders: boolean;
  /** today's refused taps, newest first */
  refused: Array<{ reason: string; at: string; distance: number | null; accuracy: number | null }>;
  openReview: { recordId: number; title: string | null } | null;
  claim: { recordId: number; date: string; time: string } | null;
  locationRequest: 'pending' | null;
}

const hhmm = (iso: string) => {
  const m = /T(\d{2}:\d{2})/.exec(iso);
  return m ? m[1] : iso.slice(0, 5);
};
const metres = (m: number | null) => (m == null ? '' : m >= 1000 ? ` (${(m / 1000).toFixed(1)} km away)` : ` (${Math.round(m)} m away)`);
const dayLabel = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });

/** Why a tap was refused, in plain words ('' = not worth showing). */
export function refusalText(r: { reason: string; at: string; distance: number | null; accuracy: number | null }): string {
  const at = r.at ? hhmm(r.at) : '';
  const reason = r.reason.replace(/^card:/, '');
  switch (reason) {
    case 'outside_zone': return `Tried to check in at ${at} but was outside the school area${metres(r.distance)}.`;
    case 'low_accuracy': return `Tried to check in at ${at} but the location was too rough${r.accuracy ? ` (about ${Math.round(r.accuracy)} m)` : ''}.`;
    case 'no_location': return `Tried to check in at ${at} but the phone gave no location.`;
    case 'not_open': return `Tried to check in at ${at}, before check-in opened.`;
    case 'non_school_day': return `Tried to check in at ${at} on a day off (check-in is closed on days off).`;
    case 'bad_signature': case 'device_unknown': return `Tried to check in at ${at} but the device was not recognised. It may need to be set up again.`;
    default: return '';
  }
}

export function personIssues(f: IssueFacts): PersonIssue[] {
  const out: PersonIssue[] = [];
  if (!f.device && !f.pending) {
    out.push({
      key: 'no_device', severity: f.hasCard ? 'warn' : 'block', title: 'No check-in device yet',
      detail: f.hasCard ? 'They can use their staff card at the gate, or set up a phone with the check-in link.' : 'Send them the check-in link: they sign in with Google once on their phone.',
      fixes: f.hasCard ? ['copy_link', 'scan_card'] : ['copy_link'],
    });
  }
  if (f.pending && !f.device) {
    out.push({
      key: 'device_waiting', severity: 'block', title: 'Device waiting for school approval',
      detail: `${f.pending.label || 'A device'} since ${hhmm(f.pending.registered_at)}. They cannot check in until it is allowed.`,
      fixes: ['allow_device', 'decline_device'], deviceId: f.pending.id,
    });
  }
  if (f.pending && f.device) {
    out.push({
      key: 'new_device_waiting', severity: 'warn', title: 'New phone waiting to replace the old one',
      detail: `${f.pending.label || 'A new device'} since ${hhmm(f.pending.registered_at)}. Until you decide, the old device still works.`,
      fixes: ['allow_device', 'decline_device'], deviceId: f.pending.id,
    });
  }
  if (f.device && f.device.location_state === 'blocked') {
    out.push({
      key: 'location_blocked', severity: f.checkedIn ? 'info' : 'block', title: 'Location is blocked on their phone',
      detail: 'The check-in page is not allowed to read where they are. On the phone: allow location for the browser in its settings, then open the check-in page again.',
      fixes: ['ask_location', ...(f.hasCard ? ['scan_card' as const] : [])],
    });
  } else if (f.device && (f.device.location_state === 'off' || f.device.location_state === 'unavailable')) {
    out.push({
      key: 'location_off', severity: f.checkedIn ? 'info' : 'warn', title: 'Their phone could not find its location',
      detail: 'Location may be turned off on the phone, or they were indoors without signal. Turning location on and stepping near a window usually fixes it.',
      fixes: ['ask_location'],
    });
  }
  if (!f.checkedIn && f.refused.length) {
    const text = refusalText(f.refused[0]);
    if (text) {
      const tries = f.refused.length;
      out.push({
        key: 'refused', severity: 'warn', title: tries > 1 ? `Tried to check in ${tries} times today` : 'Tried to check in, but it did not work',
        detail: text, fixes: ['ask_location', ...(f.hasCard ? ['scan_card' as const] : [])],
      });
    }
  }
  if (f.openReview) {
    out.push({
      key: 'needs_look', severity: 'warn', title: 'A check-in needs a look',
      detail: f.openReview.title ? `${f.openReview.title}. Were they at school?` : 'Were they at school?',
      fixes: ['look_closer'], recordId: f.openReview.recordId,
    });
  }
  if (f.claim) {
    out.push({
      key: 'checkout_claim', severity: 'warn', title: 'Forgot to check out',
      detail: `Says they left at ${f.claim.time} on ${dayLabel(f.claim.date)}. Confirm it so the day counts.`,
      fixes: ['confirm_checkout'], recordId: f.claim.recordId, claim: { date: f.claim.date, time: f.claim.time },
    });
  }
  if (f.locationRequest === 'pending') {
    out.push({ key: 'location_asked', severity: 'info', title: 'Asked for their location', detail: 'Waiting for them to answer on the check-in page.', fixes: [] });
  }
  if (f.device && !f.reminders) {
    out.push({ key: 'no_reminders', severity: 'info', title: 'Phone reminders are off', detail: 'They get no reminder before the day starts. Only they can turn reminders on, on the check-in page.', fixes: [] });
  }
  const rank = { block: 0, warn: 1, info: 2 };
  return out.sort((a, b) => rank[a.severity] - rank[b.severity]);
}
