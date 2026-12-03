/** School-admin side of the staff clock (/api/staff/clock). */
import { apiGet, apiPost, apiPut, apiDelete } from './client';

export interface ClockRules {
  enabled: boolean;
  requireZone: boolean;
  maxAccuracy: number;
  allowance: number;
  opens: string;
  lateAfter: string;
  earlyLeaveBefore: string;
  minShiftMinutes: number;
  autoCloseAt: string;
  selfReplaceDays: number;
  googleDomains: string;
  schoolNetworks: string;
  /** off the school network with an imprecise reading: accept it for review, or refuse it */
  weakLocation?: 'review' | 'refuse';
  weakMaxAccuracy?: number;
  /** minutes before a person's own start / end that their phone reminds them; 0 = off */
  remindMinutes?: number;
  nonSchoolDays: 'allow_flag' | 'refuse';
  allowUnassignedStaff: boolean;
  setupDone?: string[];
}

export interface ClockZone {
  id: number;
  name: string;
  kind: 'circle' | 'polygon';
  center_lat: number | null;
  center_lng: number | null;
  radius_m: number | null;
  /** an outline zone: GeoJSON Polygon text, corners as [lng, lat] */
  polygon_geojson?: string | null;
  active: number;
}

/** An outline zone's [lng, lat] corners, or null. */
export function zoneCorners(z: Pick<ClockZone, 'kind' | 'polygon_geojson'>): Array<[number, number]> | null {
  if (z.kind !== 'polygon' || !z.polygon_geojson) return null;
  try {
    const g = JSON.parse(z.polygon_geojson);
    const ring = g?.type === 'Polygon' ? g.coordinates?.[0] : null;
    return Array.isArray(ring) && ring.length >= 3 ? ring : null;
  } catch {
    return null;
  }
}

export interface ClockConfig {
  rules: ClockRules;
  zones: ClockZone[];
  link: { slug: string; url: string; display: string };
  school: { name: string; slug: string; timezone: string };
  googleConfigured: boolean;
}

export interface ClockDevice {
  id: number;
  user_id: string;
  user_name: string;
  google_email: string;
  form_factor: 'phone' | 'tablet' | 'desktop';
  label: string | null;
  status: 'pending' | 'active' | 'revoked' | 'replaced' | 'declined';
  registered_at: string;
  approved_at: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
  revoke_reason: string | null;
}

/** Something that stops a person checking in, or that the office should sort out (server personIssues.ts). */
export type IssueFix = 'allow_device' | 'decline_device' | 'copy_link' | 'look_closer' | 'confirm_checkout' | 'ask_location' | 'scan_card';
export interface PersonIssue {
  key: string; severity: 'block' | 'warn' | 'info'; title: string; detail: string; fixes: IssueFix[];
  deviceId?: number; recordId?: number; claim?: { date: string; time: string };
}

/** server locationStatus.ts: one answer to "is their location on?" */
export interface LocationStatus {
  state: 'live' | 'on' | 'blocked' | 'off' | 'unknown';
  at: string | null;
  source: 'live' | 'phone' | 'check_in' | 'check_out' | 'shared' | null;
  liveUntil: string | null;
  autoShare: boolean;
  /** live sharing that ended earlier today */
  liveEndedAt?: string | null;
}

export interface OverviewRow {
  /** today only: is their location on, live or off */
  location?: LocationStatus | null;
  /** today's problems with their quick fixes */
  issues?: PersonIssue[];
  recordId: number | null;
  userId: string;
  name: string;
  role: string;
  checkIn: string | null;
  checkOut: string | null;
  /** day_off: not expected that day (their own week, or the school is closed) and did not come */
  status: 'present' | 'late' | 'not_in' | 'invalid' | 'day_off';
  expected?: boolean;
  /** the hours that apply to this person that day; own = their own week, not the school's rules */
  plan?: { own: boolean; works: boolean; start: string | null; end: string | null };
  /** today only: where the person stands at this minute */
  moment?: 'here' | 'left' | 'left_early' | 'due_now' | 'due_later' | 'missed' | 'day_off' | null;
  /** their phone gets reminders, so a leader's nudge reaches them */
  reminders?: boolean;
  outStatus: string | null;
  distance: number | null;
  source: string | null;
  device: string | null;
  flags: string[];
  needsReview: boolean;
  reviewState: string | null;
}

export interface Overview {
  /** the school's check-in link (quick fix: send it) */
  link?: string;
  /** people with something to sort out today */
  needFix?: number;
  date: string;
  isToday: boolean;
  serverNow: string;
  rosterSource: 'mis' | 'local';
  rules: { lateAfter: string; earlyLeaveBefore: string; opens: string; enabled: boolean };
  /** staff who follow their own working week on this day */
  ownPlans?: number;
  holiday?: boolean;
  /** today only: the school at this minute */
  now?: { at: string; expectedToday: number; shouldBeHere: number; here: number; notHere: number; startsLater: number; left: number; leftEarly: number; missed: number; dayOff: number; late: number } | null;
  kpis: { staff: number; checkedIn: number; onTime: number; late: number; notIn: number; dayOff?: number; checkedOut: number; earlyLeave: number; needsReview: number; medianLateMinutes: number | null };
  arrivals: Array<{ from: string; to: string; onTime: number; late: number }>;
  rows: OverviewRow[];
  review: Array<{ recordId: number; userId: string; name: string; at: string | null; flags: string[]; flagText: string[]; distance: number | null; accuracy: number | null }>;
  phones: { registered: number; staff: number; pending: ClockDevice[]; unregistered: Array<{ id: string; name: string }> };
  missing?: { checkoutOpen: boolean; noCheckoutToday: MissingCheckout[]; recentNoCheckout: MissingCheckout[] };
  health?: { google: boolean; zones: number; enabled: boolean; tested: boolean; shared: boolean; unregistered: number; staff: number };
}

export interface MissingCheckout { userId: string; name: string; date: string; checkIn: string | null; autoClosed: boolean; recordId?: number;
  /** the time the person says they left (HH:MM), waiting for the office to confirm */
  claim?: string | null }

export interface IssuedCard {
  userId: string;
  name: string;
  code: string;
  cardId: number;
}

export interface ScanResult {
  action: 'check_in' | 'check_out';
  at: string;
  status: string;
  distance: number | null;
  person: { name: string; firstName: string; initials: string };
  checkIn: string | null;
  checkOut: string | null;
}

const data = async <T>(p: Promise<{ data?: T }>) => (await p).data as T;

export type HistoryKind = 'on_time' | 'late' | 'absent' | 'invalid' | 'off' | 'today' | 'future' | 'untracked';
export interface HistoryDay {
  date: string; kind: HistoryKind; in: string | null; out: string | null; early: boolean; noOut: boolean; minutes: number | null; card: boolean;
  /** the hours expected of this person that day (null: not a working day for them) */
  start?: string | null; end?: string | null;
  /** came on a day they were not expected */
  extra?: boolean;
  recordId?: number | null;
  /** forgot to check out: the time the person says they left */
  claim?: string | null;
  /** the check-out time was entered by the office */
  manualOut?: boolean;
}

export interface MyWeekDay {
  date: string; kind: 'on_time' | 'late' | 'absent' | 'today' | 'planned' | 'off' | 'closed' | 'untracked';
  start: string | null; end: string | null; in: string | null; out: string | null; early: boolean; noOut: boolean; own: boolean;
}
/** The signed-in person's own week (Monday to Sunday) and month so far. */
export interface MyWeek {
  today: string; nowMinutes: number; own: boolean; days: MyWeekDay[];
  summary: { workDays: number; worked: number; late: number; absent: number; daysOff: number; plannedMinutes: number; left: number };
  month: { workDays: number; worked: number; late: number; absent: number };
  /** the phone or browser they check in with (null: none signed in) */
  device?: { id: number; label: string | null; form_factor: string; google_email: string; status: 'active' | 'pending'; registered_at: string; last_used_at: string | null } | null;
}

export interface DayPlan { works: boolean; start: string; end: string }
/** Keys '0'..'6', 0 = Sunday. */
export type WeekPlan = Record<string, DayPlan>;
/** A person's working week: their own, or the school's rules. */
export interface StaffPlan {
  own: boolean;
  days: WeekPlan;
  school: WeekPlan;
  effectiveFrom: string | null;
  note: string | null;
  updatedByName: string | null;
  updatedAt: string | null;
  upcoming: { effectiveFrom: string; days: WeekPlan | null; note: string | null } | null;
  versions: Array<{ effectiveFrom: string; own: boolean; updatedByName: string | null; updatedAt: string }>;
}
/** A school area for the small maps. */
export interface MapZone { id: number; name: string; kind: 'circle' | 'polygon'; lat: number; lng: number; radius: number | null; polygon: Array<[number, number]> | null }

/** "Ask for location": the office asks one person to share where their phone is, once. */
export interface LocationRequest {
  id: number; status: 'pending' | 'shared' | 'declined' | 'expired' | 'cancelled'; reason: string; requestedBy: string | null;
  mode?: 'once' | 'live'; live?: boolean; liveUntil?: string | null; lastAt?: string | null;
  createdAt: string; expiresAt: string; answeredAt: string | null;
  position: { lat: number; lng: number; accuracy: number } | null; distance: number | null; inside: boolean | null;
}

export interface LiveShare extends LocationRequest { trail: Array<{ at: string; lat: number; lng: number; accuracy: number }> }
export interface DayPosition { kind: 'check_in' | 'check_out' | 'shared'; at: string; lat: number; lng: number; accuracy: number; inside: boolean | null; distance: number | null }
/** One person's positions on a day (map date picker), the days that still have some, live sharing. */
export interface DayLocations {
  date: string; today: string; keptFrom: string; checkIn: string | null; checkOut: string | null; status: string | null;
  points: DayPosition[]; trails: Array<{ requestId: number; points: Array<{ at: string; lat: number; lng: number }> }>;
  days: string[]; live: LiveShare | null; zones: MapZone[];
}

/** What a check-in flag means, in plain words (server flagInfo.ts). */
export interface FlagDetail { key: string; title: string; means: string; harmless: string | null; todo: string; look: boolean }

/** "Look closer" at one check-in. */
export interface CheckDetail {
  recordId: number; person: { id: string; name: string }; date: string; checkIn: string | null; checkOut: string | null; status: string; source: string;
  reviewState: string | null; reviewNote: string | null; needsReview: boolean; flags: FlagDetail[]; readings: number[]; accuracy: number | null; distance: number | null;
  position: { lat: number; lng: number; accuracy: number } | null; insideZone: boolean; zones: MapZone[];
  device: { id: number; label: string | null; form_factor: string; os: string | null; browser: string | null; registered_at: string } | null;
  pattern: { of: number; flagged: number };
}

export interface PersonHistory {
  person: { id: string; name: string; role: string | null };
  from: string; to: string; today: string; trackingFrom: string;
  rules: { lateAfter: string | null; earlyLeaveBefore: string };
  plan?: StaffPlan;
  /** the phone or browser they check in with (null: none registered) */
  device?: {
    id: number; label: string | null; form_factor: string; os?: string | null; browser?: string | null; google_email: string; status: 'active' | 'pending';
    registered_at: string; last_used_at: string | null; reminders: number;
    /** does location work on it: on / blocked / off / unavailable (null: not known yet) */
    location_state?: 'on' | 'blocked' | 'off' | 'unavailable' | null; location_at?: string | null;
    /** they chose "share automatically when the school asks" */
    auto_share?: number;
  } | null;
  /** a new phone waiting for the office to allow it */
  pendingDevice?: { id: number; label: string | null; form_factor: string; os: string | null; browser: string | null; google_email: string; registered_at: string } | null;
  earlierDevices?: Array<{ id: number; label: string | null; form_factor: string; os: string | null; browser: string | null; status: string; registered_at: string; revoked_at: string | null; revoke_reason: string | null }>;
  /** of their last check-ins, how many needed a look (and are still open) */
  recentChecks?: { of: number; needed: number; open: number };
  locationRequest?: LocationRequest | null;
  /** live sharing running now, with its path */
  live?: LiveShare | null;
  locationStatus?: LocationStatus;
  /** where their phone last was (check-in, check-out, shared), newest first; last 7 days */
  lastKnown?: Array<{ kind: 'check_in' | 'check_out' | 'shared'; at: string; lat: number; lng: number; accuracy: number; inside: boolean | null; distance: number | null }>;
  link?: string;
  /** today's problems with their quick fixes */
  issues?: PersonIssue[];
  zones?: MapZone[];
  /** they have a printed staff card */
  card?: boolean;
  days: HistoryDay[];
  summary: { schoolDays: number; attended: number; onTime: number; late: number; absent: number; noOut: number; early: number; rate: number | null; punctuality: number | null; avgIn: string | null; streak: number; bestStreak: number };
}

export type ReportDayKind = 'school' | 'off' | 'untracked' | 'future';
/** One calendar day for the whole staff. On today, `absent` is the staff not in yet. */
export interface ReportDay { date: string; kind: ReportDayKind; onTime: number; late: number; absent: number; staff: number; today: boolean }
export interface ReportGroup { key: 'conversation' | 'often_late' | 'rarely_absent' | 'on_time'; label: string; rule: string; count: number }
export interface ClockReport {
  today: string; from: string; to: string; trackingFrom: string; staff: number; countedDays: number; lateAfter: string;
  ownPlans?: number;
  term: { name: string; start: string; end: string } | null;
  rosterSource: 'mis' | 'local';
  /** whole months covering the period */
  days: ReportDay[];
  totals: { schoolDays: number; onTime: number; late: number; absent: number; staffDays: number; rate: number | null; prevRate: number | null };
  weeks: Array<{ start: string; rate: number | null; late: number; prevRate: number | null }>;
  weekdays: Array<{ dow: number; rate: number | null }>;
  arrivals: Array<{ from: string; to: string; onTime: number; late: number }>;
  groups: ReportGroup[];
}
export interface ReportPerson { userId: string; name: string; schoolDays: number; attended: number; late: number; absent: number; rate: number | null; punctuality: number | null }

const range = (from?: string, to?: string, group?: string) => {
  const q = new URLSearchParams();
  if (from) q.set('from', from);
  if (to) q.set('to', to);
  if (group) q.set('group', group);
  const s = q.toString();
  return s ? `?${s}` : '';
};

// ---- Reports page (GET /api/staff/clock/reports/data) ----------------------------
export type ReportsPreset = 'today' | 'yesterday' | 'week' | 'month' | 'term';
export interface ReportsEntry {
  date: string; userId: string; status: 'on_time' | 'late' | 'absent' | 'not_in';
  in: string | null; out: string | null; start: string | null; end: string | null; own: boolean;
  lateBy: number; earlyBy: number; outState: 'on_time' | 'early' | 'missing' | 'open' | null;
  minutes: number | null; expectedMinutes: number | null; source: string | null; flags: string[];
  needsReview: boolean; invalid: boolean; extra: boolean; distance: number | null;
}
export interface ReportsDay {
  date: string; kind: 'school' | 'off' | 'untracked'; today: boolean; expected: number; present: number; onTime: number;
  late: number; absent: number; notIn: number; earlyLeave: number; noCheckout: number; rate: number | null;
}
export interface ReportsPerson {
  userId: string; name: string; role: string | null; own: boolean; expectedDays: number; present: number; onTime: number;
  late: number; absent: number; earlyLeave: number; noCheckout: number; extraDays: number; lateMinutes: number;
  minutesWorked: number; daysWithHours: number; expectedMinutes: number; avgIn: string | null; avgOut: string | null;
  rate: number | null; punctuality: number | null; longestAbsence: number;
}
export interface ReportsKpis {
  staff: number; schoolDays: number; expected: number; present: number; onTime: number; late: number; absent: number;
  notInToday: number; rate: number | null; punctuality: number | null; earlyLeave: number; noCheckout: number;
  avgIn: string | null; avgLateMinutes: number | null; minutesWorked: number; avgMinutesPerDay: number | null;
  needsReview: number; invalid: number; cardCheckIns: number; perfect: number;
}
export interface ReportsData {
  from: string; to: string; today: string; trackingFrom: string; preset: ReportsPreset | 'custom';
  kpis: ReportsKpis; days: ReportsDay[]; persons: ReportsPerson[]; entries: ReportsEntry[];
  previous: { from: string; to: string; kpis: ReportsKpis };
  term: { name: string; start: string; end: string } | null;
  rosterSource: 'mis' | 'local';
  rules: { lateAfter: string; earlyLeaveBefore: string; enabled: boolean };
  serverNow: string;
}

export const staffClockApi = {
  /** the school's name and documents logo (a data URL) for exported reports */
  /** one period as facts for the Reports page: a named period, one date, or from..to */
  reportsData: (q: { preset?: ReportsPreset; from?: string; to?: string }) => data(apiGet<ReportsData>(`/api/staff/clock/reports/data?${new URLSearchParams(Object.entries(q).filter(([, v]) => !!v) as string[][]).toString()}`)),
  documentBrand: () => data(apiGet<{ name: string; logo: string | null }>('/api/staff/clock/document-brand')),
  report: (from?: string, to?: string) => data(apiGet<ClockReport>(`/api/staff/clock/report${range(from, to)}`)),
  reportStaff: (from: string, to: string, group?: string) => data(apiGet<{ from: string; to: string; schoolDays: number; people: ReportPerson[] }>(`/api/staff/clock/report/staff${range(from, to, group)}`)),
  myWeek: () => data(apiGet<MyWeek>('/api/staff/clock/my-week')),
  /** Sign my own check-in device out (a lost phone, a shared computer). */
  signOutMyDevice: () => apiPost('/api/staff/clock/my-device/signout'),
  /** A leader reminds named people to check in (or out) now; only phones with reminders on get it. */
  nudge: (kind: 'in' | 'out', userIds: string[]) => apiPost<{ sent: number; noReminders: number; already: number; notNeeded: number }>('/api/staff/clock/nudge', { kind, userIds }),
  /** The office records when someone left on a day they forgot to check out. */
  setCheckout: (recordId: number, time: string, note?: string) => apiPost<{ outStatus: string }>(`/api/staff/clock/attendance/${recordId}/checkout`, { time, note }),
  /** Save a person's own week from a day on (days null: the school's hours again). */
  savePlan: (id: string, body: { days: WeekPlan | null; effectiveFrom?: string; note?: string }) =>
    apiPut<{ plan: StaffPlan; rejudged: number }>(`/api/staff/clock/people/${encodeURIComponent(id)}/plan`, body),
  history: (id: string, days = 365) => data(apiGet<PersonHistory>(`/api/staff/clock/people/${encodeURIComponent(id)}/history?days=${days}`)),
  config: () => data(apiGet<ClockConfig>('/api/staff/clock/config')),
  saveRules: (rules: Partial<ClockRules>) => data(apiPut<{ rules: ClockRules }>('/api/staff/clock/config', rules)),
  createZone: (z: { name: string; kind?: 'circle' | 'polygon'; lat: number; lng: number; radius?: number; polygon?: Array<[number, number]>; active?: boolean }) => data(apiPost<ClockZone>('/api/staff/clock/zones', z)),
  updateZone: (id: number, z: Partial<{ name: string; kind: 'circle' | 'polygon'; lat: number; lng: number; radius: number; polygon: Array<[number, number]>; active: boolean }>) =>
    apiPut<ClockZone>(`/api/staff/clock/zones/${id}`, z),
  deleteZone: (id: number) => apiDelete(`/api/staff/clock/zones/${id}`),
  overview: (date?: string) => data(apiGet<Overview>(`/api/staff/clock/overview${date ? `?date=${date}` : ''}`)),
  devices: (status?: string) => data(apiGet<ClockDevice[]>(`/api/staff/clock/devices${status ? `?status=${status}` : ''}`)),
  deviceAction: (id: number, action: 'approve' | 'decline' | 'revoke', reason?: string) => apiPost<ClockDevice>(`/api/staff/clock/devices/${id}/${action}`, { reason }),
  review: (recordId: number, decision: 'accepted' | 'invalid', note?: string) => apiPost(`/api/staff/clock/attendance/${recordId}/review`, { decision, note }),
  checkDetail: (recordId: number) => data(apiGet<CheckDetail>(`/api/staff/clock/attendance/${recordId}/check`)),
  askLocation: (personId: string, reason: string, mode: 'once' | 'live' = 'once') =>
    apiPost<{ request: LocationRequest; notified: boolean; automatic: boolean; locationOff: boolean }>(`/api/staff/clock/people/${encodeURIComponent(personId)}/location-request`, { reason, mode }),
  dayLocations: (personId: string, date?: string) => data(apiGet<DayLocations>(`/api/staff/clock/people/${encodeURIComponent(personId)}/locations${date ? `?date=${date}` : ''}`)),
  cards: () => data(apiGet<Array<{ id: number; user_id: string; user_name: string; issued_at: string; last_used_at: string | null }>>('/api/staff/clock/cards')),
  issueCards: (people: Array<{ id: string; name: string }>) => data(apiPost<{ school: string; cards: IssuedCard[] }>('/api/staff/clock/cards', { people })),
  revokeCard: (id: number) => apiPost(`/api/staff/clock/cards/${id}/revoke`),
  scan: (body: { code: string; position: unknown; samples?: unknown }) => apiPost<ScanResult>('/api/staff/clock/scan', body),
  pair: () => data(apiPost<{ code: string; url: string; expiresIn: number }>('/api/staff/clock/pair')),
  readPair: (code: string) => data(apiGet<{ readings: Array<{ lat: number; lng: number; accuracy: number; ts?: number; at: number }>; expiresIn: number }>(`/api/staff/clock/pair/${encodeURIComponent(code)}`)),
};

export function initialsOf(name: string): string {
  return String(name || '').trim().split(/\s+/).slice(0, 2).map((w) => w[0]?.toUpperCase() ?? '').join('');
}
