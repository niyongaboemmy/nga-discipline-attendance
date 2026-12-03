/** The public staff clock API (/api/clock/:slug). No session: the device token proves the device. */

export class ClockApiError extends Error {
  status: number;
  code: string;
  data: Record<string, unknown>;
  constructor(status: number, code: string, message: string, data: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

export class OfflineError extends ClockApiError {
  constructor() {
    super(0, 'OFFLINE', 'No connection');
  }
}

export interface Zone {
  id: number;
  name: string;
  kind: 'circle' | 'polygon' | string;
  lat: number | null;
  lng: number | null;
  radius: number | null;
  /** an outline zone's [lng, lat] corners */
  polygon?: Array<[number, number]> | null;
}

export interface Bootstrap {
  school: { name: string; slug: string; logoUrl?: string | null };
  open: boolean;
  googleClientId: string | null;
  /** Amashuri profile card where staff link the Gmail they check in with */
  profileUrl?: string;
  serverNow: string;
  schoolDate: string;
  timezone: string;
  rules: { allowance?: number; opens: string; lateAfter: string; earlyLeaveBefore: string; minShiftMinutes: number; maxAccuracy: number; requireZone: boolean; weakMaxAccuracy?: number; remindMinutes?: number };
  zones: Zone[];
  /** Web Push key for reminders; null when the school turned reminders off */
  pushKey?: string | null;
}

export interface Person {
  name: string;
  firstName: string;
  initials: string;
  role: string | null;
}

export interface WeekDay {
  date: string;
  isToday: boolean;
  future: boolean;
  checkIn: string | null;
  checkOut: string | null;
  status: string | null;
  /** the hours expected of the person that day */
  start?: string | null;
  end?: string | null;
}

export interface DayState {
  serverNow: string;
  schoolDate: string;
  timezone: string;
  schoolDay: boolean;
  next: 'check_in' | 'check_out' | 'done' | 'closed';
  checkoutOpensAt: string | null;
  opensAt: string;
  today: { checkIn: string | null; checkOut: string | null; status: string; outStatus: string | null; minutesAtSchool: number } | null;
  week: WeekDay[];
  /** today is not a working day for this person */
  dayOff?: boolean;
  /** ...and the school closes check-in on a day off */
  dayOffClosed?: boolean;
  /** the next day they are expected */
  nextDay?: { date: string; start: string | null } | null;
  /** their working week: keys '0'..'6', 0 = Sunday */
  myWeek?: { own: boolean; days: Record<string, { works: boolean; start: string; end: string }> };
  /** a recent day left without a check-out that the person has not explained yet */
  missedOut?: { date: string; checkIn: string | null } | null;
  /** today's times for this person: their own hours (own) or the school's */
  rules: { lateAfter: string; earlyLeaveBefore: string; minShiftMinutes: number; own?: boolean };
}

export type MyDayKind = 'on_time' | 'late' | 'absent' | 'today' | 'planned' | 'off' | 'closed' | 'untracked';
export interface MyDay { date: string; kind: MyDayKind; start: string | null; end: string | null; in: string | null; out: string | null; early: boolean; noOut: boolean; own: boolean }
/** One month of the person's own days. */
export interface MyCalendar {
  month: string; today: string; min: string; max: string; days: MyDay[];
  summary: { workDays: number; worked: number; late: number; absent: number; daysOff: number; plannedMinutes: number; left: number };
}

export interface Me extends DayState {
  school: { name: string; slug: string };
  open: boolean;
  person: Person;
  email: string;
  device: { status: 'active' | 'pending'; label: string | null; formFactor: string; registeredAt: string };
  /** this device gets check-in / check-out reminders */
  reminders?: { on: boolean };
}

export interface RegisterPreview {
  preview: true;
  deviceStatus: 'active' | 'pending';
  replaces: boolean;
  person: Person;
  email: string;
}

export interface Registered {
  deviceToken: string;
  deviceStatus: 'active' | 'pending';
  replaced: boolean;
  person: Person;
  email: string;
}

export interface PunchResult {
  action: 'check_in' | 'check_out';
  at: string;
  status: string;
  distance: number | null;
  zone: string | null;
  flags: string[];
  state: DayState;
}

async function call<T>(slug: string, path: string, init: RequestInit & { token?: string | null } = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (init.body) headers['Content-Type'] = 'application/json';
  if (init.token) headers['X-Clock-Device'] = init.token;
  let res: Response;
  try {
    res = await fetch(`/api/clock/${encodeURIComponent(slug)}${path}`, { ...init, headers, cache: 'no-store' });
  } catch {
    throw new OfflineError();
  }
  let body: { success?: boolean; code?: string; message?: string; data?: unknown } | null = null;
  try {
    body = await res.json();
  } catch {
    /* not JSON */
  }
  if (!res.ok || !body?.success) {
    throw new ClockApiError(res.status, body?.code || 'ERROR', body?.message || 'Something went wrong. Try again.', (body as Record<string, unknown>) || {});
  }
  return body.data as T;
}

export interface PhoneTapStatus {
  state: 'waiting' | 'locating' | 'done' | 'failed';
  expiresIn: number;
  result: Omit<PunchResult, 'state'> | null;
  error: { code: string; message: string; data: Record<string, unknown> } | null;
  dayState: DayState | null;
}

/** "Ask for location": the school office asks where you are, once. */
export interface LocationAsk { id: number; status: string; mode?: 'once' | 'live'; reason: string; requestedBy: string | null; createdAt: string; expiresAt: string }

export const clockApi = {
  bootstrap: (slug: string) => call<Bootstrap>(slug, '/bootstrap'),
  register: (slug: string, payload: Record<string, unknown>) => call<RegisterPreview | Registered>(slug, '/register', { method: 'POST', body: JSON.stringify(payload) }),
  me: (slug: string, token: string) => call<Me>(slug, '/me', { token }),
  challenge: (slug: string, token: string) => call<{ nonce: string; expiresIn: number; serverNow: string }>(slug, '/challenge', { method: 'POST', token, body: '{}' }),
  punch: (slug: string, token: string, payload: Record<string, unknown>) => call<PunchResult>(slug, '/punch', { method: 'POST', token, body: JSON.stringify(payload) }),
  /** A short-lived code the installed app (Home Screen) trades for its own sign-in on the same phone. */
  handoff: (slug: string, token: string) => call<{ code: string; expiresIn: number }>(slug, '/handoff', { method: 'POST', token, body: '{}' }),
  claimHandoff: (slug: string, payload: Record<string, unknown>) => call<Registered>(slug, '/handoff/claim', { method: 'POST', body: JSON.stringify(payload) }),
  /** Sign this device out: the page asks for Google sign-in again. */
  signOut: (slug: string, token: string) => call<{ signedOut: boolean }>(slug, '/signout', { method: 'POST', token, body: '{}' }),
  /** live sharing running now (resumed after a reload) */
  locationLive: (slug: string, token: string) => call<{ id: number; liveUntil: string; reason: string } | null>(slug, '/location-live', { token }),
  liveUpdate: (slug: string, token: string, id: number, position: { lat: number; lng: number; accuracy: number; ts?: number }) =>
    call<unknown>(slug, `/location-request/${id}/live`, { method: 'POST', token, body: JSON.stringify({ position }) }),
  liveStop: (slug: string, token: string, id: number) => call<unknown>(slug, `/location-request/${id}/stop`, { method: 'POST', token, body: '{}' }),
  /** "share automatically when the school asks" */
  autoShare: (slug: string, token: string) => call<{ on: boolean }>(slug, '/auto-share', { token }),
  setAutoShare: (slug: string, token: string, on: boolean) => call<{ on: boolean }>(slug, '/auto-share', { method: 'POST', token, body: JSON.stringify({ on }) }),
  /** whether location works on this device: on / blocked / off / unavailable */
  locationState: (slug: string, token: string, state: 'on' | 'blocked' | 'off' | 'unavailable') =>
    call<unknown>(slug, '/location-state', { method: 'POST', token, body: JSON.stringify({ state }) }),
  /** the office asks where you are (Ask for location): the waiting request, if any */
  locationRequest: (slug: string, token: string) => call<LocationAsk | null>(slug, '/location-request', { token }),
  answerLocation: (slug: string, token: string, id: number, body: { answer: 'share' | 'share_live' | 'decline'; position?: { lat: number; lng: number; accuracy: number; ts?: number } }) =>
    call<LocationAsk>(slug, `/location-request/${id}`, { method: 'POST', token, body: JSON.stringify(body) }),
  calendar: (slug: string, token: string, month?: string) => call<MyCalendar>(slug, `/calendar${month ? `?month=${month}` : ''}`, { token }),
  pushOn: (slug: string, token: string, payload: { subscription: unknown; lang: string; test?: boolean }) =>
    call<{ on: boolean; tested: boolean }>(slug, '/push', { method: 'POST', token, body: JSON.stringify(payload) }),
  pushOff: (slug: string, token: string) => call<{ on: boolean }>(slug, '/push', { method: 'DELETE', token }),
  /** A day left without a check-out: say when you left (the office confirms it). */
  missedCheckout: (slug: string, token: string, payload: { date: string; time: string }) =>
    call<DayState>(slug, '/missed-checkout', { method: 'POST', token, body: JSON.stringify(payload) }),
  /** Computer: a 2-minute code a phone scans to lend its location to this tap. */
  phoneTap: (slug: string, token: string, payload: { nonce: string; signature: string }) =>
    call<{ code: string; url: string; expiresIn: number }>(slug, '/phone-tap', { method: 'POST', token, body: JSON.stringify(payload) }),
  phoneTapStatus: (slug: string, token: string, code: string) => call<PhoneTapStatus>(slug, `/phone-tap/${encodeURIComponent(code)}`, { token }),
  /** Phone (no sign-in): whose tap the code is for, then send the location. */
  tapPreview: (slug: string, code: string) =>
    call<{ school: { name: string; slug: string }; firstName: string; next: DayState['next']; expiresIn: number }>(slug, `/tap/${encodeURIComponent(code)}`),
  tapSend: (slug: string, code: string, payload: Record<string, unknown>) =>
    call<Omit<PunchResult, 'state'>>(slug, `/tap/${encodeURIComponent(code)}`, { method: 'POST', body: JSON.stringify(payload) }),
};
