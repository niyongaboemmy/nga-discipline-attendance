import type { Database } from 'sqlite';
import { ClockError, clockNow, clockRules, loadZones, type DeviceRow } from './clock.service.js';
import { judge, validFix, type Fix } from './geofence.js';
import { pushToUser } from './reminders.js';

/**
 * Where is this person? (owner requests 2026-12-03). Everything is the person's own
 * choice, and a browser can only read a position while the check-in page is open:
 *
 *  - The office asks (a reason the person sees): once, or live for 15 minutes.
 *  - The person answers on the check-in page: share once / share live / not now.
 *    Or they chose "share automatically when the school asks" (auto_share on the
 *    device): the open page answers by itself, and a notification opens it.
 *  - Location off or blocked: the same request asks them to turn it on, and the
 *    page shows the steps before sharing.
 *  - Live: the page sends a position about every 10 s until 15 minutes pass or
 *    they press Stop; the office's map follows the path.
 *
 * Requests expire after 30 minutes unanswered; positions (latest + live path) are
 * blanked with check-in coordinates (blankOldCoordinates); routes audit each ask.
 */
export const REQUEST_TTL_MIN = 30;
export const LIVE_MIN = 15;
const TRAIL_CAP = 400;

export type RequestMode = 'once' | 'live';

export interface LocationRequestView {
  id: number;
  status: 'pending' | 'shared' | 'declined' | 'expired' | 'cancelled';
  mode: RequestMode;
  reason: string;
  requestedBy: string | null;
  createdAt: string;
  expiresAt: string;
  answeredAt: string | null;
  /** live sharing runs until (null: not live) */
  liveUntil: string | null;
  /** live right now */
  live: boolean;
  /** last position received */
  lastAt: string | null;
  position: { lat: number; lng: number; accuracy: number } | null;
  distance: number | null;
  inside: boolean | null;
}

const nowIso = () => new Date(clockNow()).toISOString();

const view = (r: any): LocationRequestView => ({
  id: r.id,
  status: r.status,
  mode: r.mode === 'live' ? 'live' : 'once',
  reason: r.reason,
  requestedBy: r.requested_by_name ?? null,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
  answeredAt: r.answered_at ?? null,
  liveUntil: r.live_until ?? null,
  live: r.status === 'shared' && r.mode === 'live' && !!r.live_until && r.live_until > nowIso(),
  lastAt: r.last_at ?? r.answered_at ?? null,
  position: r.lat != null && r.lng != null ? { lat: r.lat, lng: r.lng, accuracy: r.accuracy_m } : null,
  distance: r.distance_m ?? null,
  inside: r.inside == null ? null : !!r.inside,
});

async function expireOld(db: Database): Promise<void> {
  await db.run(`UPDATE staff_location_requests SET status = 'expired' WHERE status = 'pending' AND expires_at < ?`, nowIso());
}

/** Inside the school area? How far? (no precision limit: this is information only) */
async function place(db: Database, fix: Fix): Promise<{ distance: number | null; inside: boolean }> {
  const v = judge(fix, await loadZones(db, true), { maxAccuracy: Number.POSITIVE_INFINITY, allowance: clockRules().allowance });
  return { distance: v.distance == null ? null : Math.round(v.distance), inside: v.inside };
}

export async function createLocationRequest(
  db: Database,
  input: { userId: string; userName: string; by: string; byName: string | null; reason: string; slug: string; mode?: RequestMode }
): Promise<{ request: LocationRequestView; notified: boolean; automatic: boolean; locationOff: boolean }> {
  const reason = input.reason.trim().slice(0, 200);
  if (reason.length < 3) throw new ClockError(400, 'REASON_REQUIRED', 'Say why you need the location: the person sees it.');
  const mode: RequestMode = input.mode === 'live' ? 'live' : 'once';
  const now = new Date(clockNow());
  const device = await db.get<any>(`SELECT location_state, auto_share FROM attendance_devices WHERE user_id = ? AND status = 'active' ORDER BY registered_at DESC LIMIT 1`, input.userId);
  const locationOff = device?.location_state === 'blocked' || device?.location_state === 'off' || device?.location_state === 'unavailable';
  // One open request per person: a new one replaces the old.
  await db.run(`UPDATE staff_location_requests SET status = 'cancelled' WHERE user_id = ? AND status = 'pending'`, input.userId);
  const r = await db.run(
    `INSERT INTO staff_location_requests (user_id, user_name, requested_by, requested_by_name, reason, created_at, expires_at, mode) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    input.userId, input.userName, input.by, input.byName, reason, now.toISOString(), new Date(now.getTime() + REQUEST_TTL_MIN * 60_000).toISOString(), mode
  );
  const automatic = !!device?.auto_share && !locationOff;
  const sent = await pushToUser(db, input.userId, locationOff
    ? { title: 'Please turn on location', body: `${reason} The school needs your location: open to turn it on.`, url: `/c/${input.slug}?ask=location`, tag: 'clock-location' }
    : automatic
      ? { title: 'The school needs your location', body: `${reason} Open to send it (you chose to share automatically).`, url: `/c/${input.slug}?ask=location`, tag: 'clock-location' }
      : { title: 'The school asks where you are', body: `${reason} Open to share your location, or say not now.`, url: `/c/${input.slug}?ask=location`, tag: 'clock-location' });
  const row = await db.get(`SELECT * FROM staff_location_requests WHERE id = ?`, r.lastID);
  return { request: view(row), notified: sent === 'sent', automatic, locationOff };
}

/** The latest request for a person (any state), for the office's Device tab. */
export async function latestRequest(db: Database, userId: string): Promise<LocationRequestView | null> {
  await expireOld(db);
  const row = await db.get(`SELECT * FROM staff_location_requests WHERE user_id = ? ORDER BY id DESC LIMIT 1`, userId);
  return row ? view(row) : null;
}

/** The request waiting for this device's person, for their check-in page. */
export async function pendingFor(db: Database, userId: string): Promise<LocationRequestView | null> {
  await expireOld(db);
  const row = await db.get(`SELECT * FROM staff_location_requests WHERE user_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1`, userId);
  return row ? view(row) : null;
}

/** Their live sharing running now (the check-in page resumes it after a reload). */
export async function liveFor(db: Database, userId: string): Promise<(LocationRequestView & { trail: Array<{ at: string; lat: number; lng: number; accuracy: number }> }) | null> {
  const row = await db.get<any>(
    `SELECT * FROM staff_location_requests WHERE user_id = ? AND status = 'shared' AND mode = 'live' AND live_until > ? ORDER BY id DESC LIMIT 1`, userId, nowIso()
  );
  if (!row) return null;
  const trail = await db.all<any[]>(`SELECT at, lat, lng, accuracy_m FROM staff_location_trail WHERE request_id = ? AND lat IS NOT NULL ORDER BY id`, row.id);
  return { ...view(row), trail: trail.map((t) => ({ at: t.at, lat: t.lat, lng: t.lng, accuracy: t.accuracy_m ?? 0 })) };
}

async function savePosition(db: Database, row: any, device: DeviceRow, fix: Fix, extra: string, extraArgs: unknown[]) {
  const at = nowIso();
  const { distance, inside } = await place(db, fix);
  await db.run(
    `UPDATE staff_location_requests SET device_id = ?, lat = ?, lng = ?, accuracy_m = ?, distance_m = ?, inside = ?, last_at = ?${extra} WHERE id = ?`,
    device.id, fix.lat, fix.lng, Math.round(fix.accuracy), distance, inside ? 1 : 0, at, ...extraArgs, row.id
  );
  await db.run(`INSERT INTO staff_location_trail (request_id, at, lat, lng, accuracy_m) VALUES (?, ?, ?, ?, ?)`, row.id, at, fix.lat, fix.lng, Math.round(fix.accuracy));
  await db.run(
    `DELETE FROM staff_location_trail WHERE request_id = ? AND id NOT IN (SELECT id FROM staff_location_trail WHERE request_id = ? ORDER BY id DESC LIMIT ${TRAIL_CAP})`, row.id, row.id
  );
  await db.run(`UPDATE attendance_devices SET location_state = 'on', location_at = ? WHERE id = ?`, at, device.id);
}

/** The person answers: share once / share live / not now (also used by automatic sharing). */
export async function answerRequest(db: Database, device: DeviceRow, id: number, body: { answer?: unknown; position?: unknown }): Promise<LocationRequestView> {
  await expireOld(db);
  const row = await db.get<any>(`SELECT * FROM staff_location_requests WHERE id = ? AND user_id = ?`, id, device.user_id);
  if (!row) throw new ClockError(404, 'NOT_FOUND', 'This request no longer exists.');
  if (row.status !== 'pending') throw new ClockError(409, 'ANSWERED', row.status === 'expired' ? 'This request expired.' : 'This request is already answered.');
  if (body.answer === 'decline') {
    await db.run(`UPDATE staff_location_requests SET status = 'declined', answered_at = ?, device_id = ? WHERE id = ?`, nowIso(), device.id, id);
  } else if (body.answer === 'share' || body.answer === 'share_live') {
    const fix = validFix(body.position);
    if (!fix) throw new ClockError(400, 'NO_LOCATION', 'Your location could not be read. Turn location on and try again.');
    const live = body.answer === 'share_live';
    await savePosition(db, row, device, fix, `, status = 'shared', answered_at = ?, mode = ?, live_until = ?`, [
      nowIso(), live ? 'live' : row.mode === 'live' ? 'once' : row.mode, live ? new Date(clockNow() + LIVE_MIN * 60_000).toISOString() : null,
    ]);
  } else {
    throw new ClockError(400, 'INVALID', 'Answer share, share_live or decline.');
  }
  return view(await db.get(`SELECT * FROM staff_location_requests WHERE id = ?`, id));
}

/** A new position during live sharing (about every 10 s from the open check-in page). */
export async function updateLive(db: Database, device: DeviceRow, id: number, position: unknown): Promise<LocationRequestView> {
  const row = await db.get<any>(`SELECT * FROM staff_location_requests WHERE id = ? AND user_id = ?`, id, device.user_id);
  if (!row || row.status !== 'shared' || row.mode !== 'live') throw new ClockError(404, 'NOT_LIVE', 'Live sharing is not running.');
  if (!row.live_until || row.live_until <= nowIso()) throw new ClockError(409, 'LIVE_ENDED', 'Live sharing has ended.');
  const fix = validFix(position);
  if (!fix) throw new ClockError(400, 'NO_LOCATION', 'Your location could not be read.');
  await savePosition(db, row, device, fix, '', []);
  return view(await db.get(`SELECT * FROM staff_location_requests WHERE id = ?`, id));
}

/** The person stops live sharing. */
export async function stopLive(db: Database, device: DeviceRow, id: number): Promise<void> {
  await db.run(`UPDATE staff_location_requests SET live_until = ? WHERE id = ? AND user_id = ? AND mode = 'live'`, nowIso(), id, device.user_id);
}

export const LOCATION_STATES = ['on', 'blocked', 'off', 'unavailable'] as const;
export type LocationState = (typeof LOCATION_STATES)[number];

/** The check-in page reports whether location works on this device. */
export async function reportLocationState(db: Database, device: DeviceRow, state: unknown): Promise<void> {
  if (!LOCATION_STATES.includes(state as LocationState)) throw new ClockError(400, 'INVALID', 'Unknown location state.');
  await db.run(`UPDATE attendance_devices SET location_state = ?, location_at = ? WHERE id = ?`, state, nowIso(), device.id);
}

/** "Share automatically when the school asks": the person's own switch on their check-in page. */
export async function setAutoShare(db: Database, device: DeviceRow, on: unknown): Promise<boolean> {
  const v = on === true;
  await db.run(`UPDATE attendance_devices SET auto_share = ? WHERE id = ?`, v ? 1 : 0, device.id);
  return v;
}
export async function autoShareOf(db: Database, device: DeviceRow): Promise<boolean> {
  return !!(await db.get<any>(`SELECT auto_share FROM attendance_devices WHERE id = ?`, device.id))?.auto_share;
}

/** A day's positions for the office map (fullscreen date picker): check-in, check-out, shared ones. */
export async function dayPositions(db: Database, userId: string, date: string) {
  const rec = await db.get<any>(`SELECT * FROM staff_attendance WHERE staff_id = ? AND date = ?`, userId, date);
  const pts: Array<{ kind: 'check_in' | 'check_out' | 'shared'; at: string; lat: number; lng: number; accuracy: number; inside: boolean | null; distance: number | null }> = [];
  if (rec?.in_lat != null && rec?.in_lng != null) pts.push({ kind: 'check_in', at: rec.clock_in, lat: rec.in_lat, lng: rec.in_lng, accuracy: rec.in_accuracy_m ?? 0, inside: rec.in_zone_id != null, distance: rec.in_distance_m ?? null });
  if (rec?.out_lat != null && rec?.out_lng != null && rec.clock_out) pts.push({ kind: 'check_out', at: rec.clock_out, lat: rec.out_lat, lng: rec.out_lng, accuracy: rec.out_accuracy_m ?? 0, inside: rec.out_zone_id != null, distance: rec.out_distance_m ?? null });
  const shared = await db.all<any[]>(
    `SELECT id, answered_at, last_at, lat, lng, accuracy_m, inside, distance_m, mode FROM staff_location_requests WHERE user_id = ? AND status = 'shared' AND lat IS NOT NULL AND substr(answered_at, 1, 10) = ? ORDER BY id`, userId, date
  );
  const trails: Array<{ requestId: number; points: Array<{ at: string; lat: number; lng: number }> }> = [];
  for (const s of shared) {
    pts.push({ kind: 'shared', at: s.last_at ?? s.answered_at, lat: s.lat, lng: s.lng, accuracy: s.accuracy_m ?? 0, inside: s.inside == null ? null : !!s.inside, distance: s.distance_m ?? null });
    if (s.mode === 'live') {
      const t = await db.all<any[]>(`SELECT at, lat, lng FROM staff_location_trail WHERE request_id = ? AND lat IS NOT NULL ORDER BY id`, s.id);
      if (t.length > 1) trails.push({ requestId: s.id, points: t.map((x) => ({ at: x.at, lat: x.lat, lng: x.lng })) });
    }
  }
  return {
    date,
    checkIn: rec?.clock_in ?? null,
    checkOut: rec?.clock_out ?? null,
    status: rec?.status ?? null,
    points: pts.sort((a, b) => (a.at < b.at ? -1 : 1)),
    trails,
  };
}

/** Days (newest first, last 60) that still have positions, for the date picker's strip. */
export async function daysWithPositions(db: Database, userId: string, since: string): Promise<string[]> {
  const a = await db.all<any[]>(`SELECT date FROM staff_attendance WHERE staff_id = ? AND date >= ? AND (in_lat IS NOT NULL OR out_lat IS NOT NULL) ORDER BY date DESC LIMIT 60`, userId, since);
  const b = await db.all<any[]>(`SELECT DISTINCT substr(answered_at, 1, 10) AS date FROM staff_location_requests WHERE user_id = ? AND status = 'shared' AND lat IS NOT NULL AND substr(answered_at, 1, 10) >= ?`, userId, since).catch(() => []);
  return [...new Set([...a, ...b].map((r) => String(r.date)))].sort().reverse().slice(0, 60);
}
