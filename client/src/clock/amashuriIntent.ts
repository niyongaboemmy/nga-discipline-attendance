/**
 * Opened from Amashuri's "Check in" / "Check out" buttons:
 *   /c/<school>?do=in|out&from=amashuri
 *
 * The page does exactly what a tap on its own button does (doPunch, with the
 * location, the signed challenge and the zone check; check-out still asks
 * "Check out now?"), only without the person having to find the button. When
 * the tap is saved, the Amashuri tab that opened this one is told, so its
 * button and Home card change at once.
 */
export type ClockIntent = 'in' | 'out';

export interface IntentInfo {
  intent: ClockIntent | null;
  fromAmashuri: boolean;
}

export function readIntent(search: string): IntentInfo {
  const q = new URLSearchParams(search);
  const d = q.get('do');
  return { intent: d === 'in' || d === 'out' ? d : null, fromAmashuri: q.get('from') === 'amashuri' };
}

/** The address without do/from (so a reload or a Home Screen install never taps again). */
export function withoutIntent(pathname: string, search: string, hash = ''): string {
  const q = new URLSearchParams(search);
  q.delete('do');
  q.delete('from');
  const rest = q.toString();
  return `${pathname}${rest ? `?${rest}` : ''}${hash}`;
}

export type IntentStep = 'wait' | 'punch' | 'confirm-out' | 'drop';

/**
 * What to do with a pending intent given the day: tap now, open the check-out
 * question, wait for a good location reading, or drop it (the day has moved on:
 * already checked in, done, closed, or check-out not allowed yet).
 */
export function intentStep(intent: ClockIntent, day: { next: string; checkoutOpensAt?: string | null }, locationOk: boolean): IntentStep {
  if (intent === 'in') {
    if (day.next !== 'check_in') return 'drop';
    return locationOk ? 'punch' : 'wait';
  }
  if (day.next !== 'check_out' || day.checkoutOpensAt) return 'drop';
  return locationOk ? 'confirm-out' : 'wait';
}

/** Amashuri's origin, from the profile link the bootstrap carries (no extra setting). */
export function amashuriOrigin(profileUrl: string | null | undefined): string | null {
  if (!profileUrl) return null;
  try {
    const u = new URL(profileUrl);
    return u.protocol === 'https:' || u.hostname === 'localhost' || u.hostname === '127.0.0.1' ? u.origin : null;
  } catch {
    return null;
  }
}

export interface ClockReport {
  action: 'check_in' | 'check_out';
  at: string;
  status: string;
}

/** Tell the Amashuri tab that opened this page; true when a message was sent. */
export function reportToAmashuri(opener: Window | null, origin: string | null, report: ClockReport): boolean {
  if (!opener || !origin) return false;
  try {
    opener.postMessage({ type: 'amashuri:clock', ...report }, origin);
    return true;
  } catch {
    return false;
  }
}
