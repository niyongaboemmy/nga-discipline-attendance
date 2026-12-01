import type { Database } from 'sqlite';
import { config } from '../../config.js';
import { clockReady, clockRules, onTimeStreak, personStateFor, personWeek } from './clock.service.js';

/**
 * "My check-in today" for Amashuri (GET /api/integration/clock-today): what the
 * top-bar button and the Home "Your day" card show. Read-only: the tap itself
 * always happens on the check-in page (/c/<school>), where the device key, the
 * location and the zone are checked. Every number here comes from the same
 * functions the check-in page uses (personStateFor, personWeek), so the two
 * never disagree.
 */
export interface ClockTodaySchool { name: string; slug: string }

export type ClockToday =
  | { eligible: false }
  | { eligible: true; open: false; school: ClockTodaySchool; link: string }
  | {
      eligible: true;
      open: true;
      school: ClockTodaySchool;
      link: string;
      serverNow: string;
      schoolDate: string;
      timezone: string;
      /** check_in | check_out | done | closed (before opening time, or a refused day off) */
      next: string;
      dayOff: boolean;
      opensAt: string | null;
      /** check-out is refused until this time (shortest day not reached yet) */
      checkoutOpensAt: string | null;
      /** today's expected hours for this person ('' = none) */
      start: string;
      end: string;
      today: {
        checkIn: string | null; checkOut: string | null; status: string | null; outStatus: string | null; minutesAtSchool: number;
        /** exact times (ISO), so Amashuri's counters tick to the second */
        checkInAt: string | null; checkOutAt: string | null;
        /** a check-out time the person sent and the office has not confirmed yet */
        outClaim: string | null;
      } | null;
      /** today's hours come from the person's own calendar (not the school's) */
      ownHours: boolean;
      week: Array<{ date: string; isToday: boolean; future: boolean; start: string | null; end: string | null; checkIn: string | null; checkOut: string | null; status: string | null }>;
      /** a recent day left without a check-out and not explained yet */
      missedOut: { date: string; checkIn: string | null } | null;
      nextDay: { date: string; start: string | null } | null;
      /** this person has a signed-in check-in device (phone or computer) */
      device: { registered: boolean; pending: boolean; formFactor: string | null };
      /** this person gets check-in reminders on a phone (Web Push) */
      reminders: boolean;
      /** minutes before start/end a phone reminder goes out (0 = school turned them off) */
      remindMinutes: number;
      /** working days in a row checked in on time */
      streak: number;
      month: { workDays: number; worked: number; late: number; absent: number };
    };

export function clockLink(slug: string): string {
  return `${config.appPublicUrl}/c/${slug}`;
}

export async function buildClockToday(db: Database, userId: string, school: ClockTodaySchool): Promise<ClockToday> {
  const rules = clockRules();
  const link = clockLink(school.slug);
  if (!(await clockReady(db, rules))) return { eligible: true, open: false, school, link };

  const [state, week, streak] = await Promise.all([personStateFor(db, userId), personWeek(db, userId), onTimeStreak(db, userId)]);
  const device = await db.get<{ status: string; form_factor: string | null }>(
    `SELECT status, form_factor FROM attendance_devices WHERE user_id = ? AND status IN ('active','pending')
      ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, registered_at DESC LIMIT 1`,
    userId
  );
  let reminders = false;
  try {
    reminders = !!(await db.get(`SELECT 1 AS n FROM staff_clock_push WHERE user_id = ? LIMIT 1`, userId));
  } catch { /* no push table yet */ }

  const row = state.today
    ? await db.get<{ clock_in: string | null; clock_out: string | null; out_claim: string | null }>(
        `SELECT clock_in, clock_out, out_claim FROM staff_attendance WHERE staff_id = ? AND date = ?`, userId, state.schoolDate
      )
    : undefined;
  const iso = (v: string | null | undefined) => (v && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null);

  return {
    eligible: true,
    open: true,
    school,
    link,
    serverNow: state.serverNow,
    schoolDate: state.schoolDate,
    timezone: state.timezone,
    next: state.next,
    dayOff: state.dayOff,
    opensAt: state.opensAt ?? null,
    checkoutOpensAt: state.checkoutOpensAt,
    start: state.rules.lateAfter,
    end: state.rules.earlyLeaveBefore,
    today: state.today
      ? {
          checkIn: state.today.checkIn, checkOut: state.today.checkOut, status: state.today.status ?? null, outStatus: state.today.outStatus ?? null, minutesAtSchool: state.today.minutesAtSchool,
          checkInAt: iso(row?.clock_in), checkOutAt: iso(row?.clock_out), outClaim: row?.out_claim ?? null,
        }
      : null,
    ownHours: !!state.rules.own,
    week: state.week,
    missedOut: state.missedOut,
    nextDay: state.nextDay,
    device: { registered: device?.status === 'active', pending: device?.status === 'pending', formFactor: device?.form_factor ?? null },
    reminders,
    remindMinutes: rules.remindMinutes,
    streak,
    month: week.month,
  };
}
