import type { Database } from 'sqlite';
import { ClockError, clockNow, clockRules, loadZones, type DeviceRow } from './clock.service.js';
import { judge, validFix } from './geofence.js';
import { pushToUser } from './reminders.js';

/**
 * "Ask for location" (owner request 2026-12-03): the office asks ONE person to share
 * where their phone is, once, with a reason they see. The person decides on their
 * check-in page (share / not now); nothing is read in the background, and a browser
 * could not anyway. Requests expire after 30 minutes; a shared position is kept as
 * long as check-in coordinates (blankOldCoordinates) and every request is audited by
 * the route.
 */
export const REQUEST_TTL_MIN = 30;

export interface LocationRequestView {
  id: number;
  status: 'pending' | 'shared' | 'declined' | 'expired' | 'cancelled';
  reason: string;
  requestedBy: string | null;
  createdAt: string;
  expiresAt: string;
  answeredAt: string | null;
  position: { lat: number; lng: number; accuracy: number } | null;
  distance: number | null;
  inside: boolean | null;
}

const view = (r: any): LocationRequestView => ({
  id: r.id,
  status: r.status,
  reason: r.reason,
  requestedBy: r.requested_by_name ?? null,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
  answeredAt: r.answered_at ?? null,
  position: r.lat != null && r.lng != null ? { lat: r.lat, lng: r.lng, accuracy: r.accuracy_m } : null,
  distance: r.distance_m ?? null,
  inside: r.inside == null ? null : !!r.inside,
});

async function expireOld(db: Database): Promise<void> {
  await db.run(`UPDATE staff_location_requests SET status = 'expired' WHERE status = 'pending' AND expires_at < ?`, new Date(clockNow()).toISOString());
}

export async function createLocationRequest(
  db: Database,
  input: { userId: string; userName: string; by: string; byName: string | null; reason: string; slug: string }
): Promise<{ request: LocationRequestView; notified: boolean }> {
  const reason = input.reason.trim().slice(0, 200);
  if (reason.length < 3) throw new ClockError(400, 'REASON_REQUIRED', 'Say why you need the location: the person sees it.');
  const now = new Date(clockNow());
  // One open request per person: a new one replaces the old.
  await db.run(`UPDATE staff_location_requests SET status = 'cancelled' WHERE user_id = ? AND status = 'pending'`, input.userId);
  const r = await db.run(
    `INSERT INTO staff_location_requests (user_id, user_name, requested_by, requested_by_name, reason, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    input.userId, input.userName, input.by, input.byName, reason, now.toISOString(), new Date(now.getTime() + REQUEST_TTL_MIN * 60_000).toISOString()
  );
  const sent = await pushToUser(db, input.userId, {
    title: 'The school asks where you are',
    body: `${reason} Open to share your location once, or say not now.`,
    url: `/c/${input.slug}?ask=location`,
    tag: 'clock-location',
  });
  const row = await db.get(`SELECT * FROM staff_location_requests WHERE id = ?`, r.lastID);
  return { request: view(row), notified: sent === 'sent' };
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

/** The person answers on their check-in page: share their position once, or not now. */
export async function answerRequest(db: Database, device: DeviceRow, id: number, body: { answer?: unknown; position?: unknown }): Promise<LocationRequestView> {
  await expireOld(db);
  const row = await db.get<any>(`SELECT * FROM staff_location_requests WHERE id = ? AND user_id = ?`, id, device.user_id);
  if (!row) throw new ClockError(404, 'NOT_FOUND', 'This request no longer exists.');
  if (row.status !== 'pending') throw new ClockError(409, 'ANSWERED', row.status === 'expired' ? 'This request expired.' : 'This request is already answered.');
  const nowIso = new Date(clockNow()).toISOString();
  if (body.answer === 'decline') {
    await db.run(`UPDATE staff_location_requests SET status = 'declined', answered_at = ?, device_id = ? WHERE id = ?`, nowIso, device.id, id);
  } else if (body.answer === 'share') {
    const fix = validFix(body.position);
    if (!fix) throw new ClockError(400, 'NO_LOCATION', 'Your location could not be read. Turn location on and try again.');
    const rules = clockRules();
    const verdict = judge(fix, await loadZones(db, true), { maxAccuracy: Number.POSITIVE_INFINITY, allowance: rules.allowance });
    await db.run(
      `UPDATE staff_location_requests SET status = 'shared', answered_at = ?, device_id = ?, lat = ?, lng = ?, accuracy_m = ?, distance_m = ?, inside = ? WHERE id = ?`,
      nowIso, device.id, fix.lat, fix.lng, Math.round(fix.accuracy), verdict.distance == null ? null : Math.round(verdict.distance), verdict.inside ? 1 : 0, id
    );
    await db.run(`UPDATE attendance_devices SET location_state = 'on', location_at = ? WHERE id = ?`, nowIso, device.id);
  } else {
    throw new ClockError(400, 'INVALID', 'Answer share or decline.');
  }
  return view(await db.get(`SELECT * FROM staff_location_requests WHERE id = ?`, id));
}

export const LOCATION_STATES = ['on', 'blocked', 'off', 'unavailable'] as const;
export type LocationState = (typeof LOCATION_STATES)[number];

/** The check-in page reports whether location works on this device. */
export async function reportLocationState(db: Database, device: DeviceRow, state: unknown): Promise<void> {
  if (!LOCATION_STATES.includes(state as LocationState)) throw new ClockError(400, 'INVALID', 'Unknown location state.');
  await db.run(`UPDATE attendance_devices SET location_state = ?, location_at = ? WHERE id = ?`, state, new Date(clockNow()).toISOString(), device.id);
}
