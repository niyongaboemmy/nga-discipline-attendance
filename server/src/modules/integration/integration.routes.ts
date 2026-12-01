import { Router, Request, Response, NextFunction } from 'express';
import { getDb } from '../../database.js';
import { misBearerAuth, IntegrationRequest } from '../../middleware/misBearerAuth.js';
import { DATE_RE } from '../../shared/validation.js';
import { addDays, schoolDateString } from '../../shared/schoolTime.js';
import { buildHomeSummary, emptyHomeSummary, LensHint, LessonHint } from './homeSummary.service.js';
import { getClassSectionReport } from '../reporting/attendanceReport.service.js';
import { resolveAcademicPeriod } from '../../utils/academicPeriod.js';
import { accessMode, accessScope, allowedStudents, decideAny, requestSnapshot, shadowListLeak } from '../../access/policy.js';
import { buildClockToday } from '../clock/clockToday.js';
import { ClockError, claimCheckoutFor } from '../clock/clock.service.js';
import { mcpCall, mcpTools } from './mcp.js';
import { currentTenant, scopedKey } from '../../tenancy/index.js';

/**
 * Server-to-server endpoints for the NGA Central MIS, authenticated with the
 * signed-in user's own MIS token (middleware/misBearerAuth.ts) rather than
 * this app's session JWT. Mounted at /api/integration (see app.ts).
 */
const router = Router();

// ---------------------------------------------------------------------------
// Rate limit: per MIS user, after authentication (so it cannot be spent on
// someone else's behalf). Same sliding-window shape as routes/sso.ts.
// ---------------------------------------------------------------------------
const RATE_WINDOW_MS = 60_000;
const RATE_MAX = 30;
/** Keyed `t<tid>:<MIS user id>`. */
const hits = new Map<string, number[]>();

function rateLimit(req: Request, res: Response, next: NextFunction) {
  const userId = (req as IntegrationRequest).misUserId;
  if (userId == null) return next();
  const now = Date.now();
  const key = scopedKey(userId);
  const recent = (hits.get(key) || []).filter((t) => now - t < RATE_WINDOW_MS);
  recent.push(now);
  hits.set(key, recent);
  if (hits.size > 10_000) {
    for (const [key, times] of hits) if (times.every((t) => now - t >= RATE_WINDOW_MS)) hits.delete(key);
  }
  if (recent.length > RATE_MAX) {
    res.setHeader('Retry-After', String(Math.ceil(RATE_WINDOW_MS / 1000)));
    return res.status(429).json({ success: false, code: 'RATE_LIMITED', message: 'Too many requests. Try again in a minute.' });
  }
  return next();
}

router.use(misBearerAuth, rateLimit);

// ---------------------------------------------------------------------------
// Body. Nothing in it is ever a 400: an unreadable `date` means today, and
// `lenses` and `lessons` are hints from MIS: an entry that cannot be read is
// dropped, oversized arrays are truncated, and one bad entry never costs the
// user the whole summary. `tz` is ignored -- the school TZ is authoritative.
// ---------------------------------------------------------------------------
const MAX_LESSONS = 50;
const MAX_LENSES = 50;
const MAX_LENS_CLASSES = 1000;
/** How far from today (school-local) a summary may be asked for. */
const DATE_WINDOW_DAYS = 14;

const isObject = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown, max: number): string | null => {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t && t.length <= max ? t : null;
};
const positiveInt = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};
/** A real calendar day (rejects 2026-02-31). */
const calendarDate = (v: unknown): string | null =>
  typeof v === 'string' && DATE_RE.test(v) && addDays(v, 0) === v ? v : null;
/** "8:00" / "08:00" / "08:00:00" -> "08:00"; out-of-range or garbage -> null. */
export function normaliseTime(v: unknown): string | null {
  const m = typeof v === 'string' ? /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(v.trim()) : null;
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return null;
  return `${m[1].padStart(2, '0')}:${m[2]}`;
}

function readLenses(raw: unknown): LensHint[] {
  if (!Array.isArray(raw)) return [];
  const out: LensHint[] = [];
  for (const l of raw) {
    if (out.length >= MAX_LENSES) break;
    if (!isObject(l)) continue;
    const key = text(l.key, 80);
    const type = text(l.type, 40)?.toUpperCase();
    if (!key || !type) continue;
    // Only an explicit null means "every class"; a missing list contains
    // nothing (except on SCHOOL, which is whole-school by definition).
    let ids: number[] | null;
    if (l.class_group_ids === null || (l.class_group_ids === undefined && type === 'SCHOOL')) ids = null;
    else if (Array.isArray(l.class_group_ids)) {
      ids = [...new Set(l.class_group_ids.map(positiveInt).filter((n): n is number => n != null))].slice(0, MAX_LENS_CLASSES);
    } else ids = [];
    out.push({ key, type, class_group_ids: ids });
  }
  return out;
}

function readLessons(raw: unknown): LessonHint[] {
  if (!Array.isArray(raw)) return [];
  const out: LessonHint[] = [];
  const seen = new Set<string>();
  for (const l of raw) {
    if (out.length >= MAX_LESSONS) break;
    if (!isObject(l)) continue;
    const lessonKey = text(l.lesson_key, 80);
    const classGroupId = positiveInt(l.class_group_id);
    const subjectId = positiveInt(l.subject_id);
    const date = l.date == null ? undefined : calendarDate(l.date);
    if (!lessonKey || classGroupId == null || subjectId == null || date === null || seen.has(lessonKey)) continue;
    seen.add(lessonKey);
    out.push({
      lesson_key: lessonKey,
      class_group_id: classGroupId,
      subject_id: subjectId,
      date,
      // '' = unknown start: never counts as started today.
      start_time: normaliseTime(l.start_time) ?? '',
      end_time: normaliseTime(l.end_time) ?? undefined,
      subject_name: text(l.subject_name, 160),
      class_group_name: text(l.class_group_name, 160),
    });
  }
  return out;
}

// POST /api/integration/home-summary (GET with no body works too) -- this
// user's Discipline & Attendance slice of the MIS Home page. Read-only.
async function homeSummary(req: any, res: Response) {
  const r = req as IntegrationRequest;
  if (r.homeProvisioned === false || !r.user) return res.json(emptyHomeSummary(false));

  const body = req.method === 'GET' || !isObject(req.body) ? {} : req.body;
  // Lenient like the other satellites: an unreadable date, or one further than
  // DATE_WINDOW_DAYS from today, is read as today (the default) -- never a 400.
  const today = schoolDateString();
  const asked = calendarDate(body.date);
  const date = asked && asked >= addDays(today, -DATE_WINDOW_DAYS) && asked <= addDays(today, DATE_WINDOW_DAYS)
    ? asked
    : undefined;

  try {
    const summary = await buildHomeSummary(r, getDb(), {
      date,
      lenses: readLenses(body.lenses),
      lessons: readLessons(body.lessons),
    });
    return res.json(summary);
  } catch (error) {
    console.error('Error building home summary:', (error as Error).message);
    return res.status(500).json({ success: false, message: 'Could not build the home summary.' });
  }
}

router.post('/home-summary', homeSummary);
router.get('/home-summary', homeSummary);

// GET /api/integration/clock-today -- this person's staff check-in today, for the
// Amashuri top-bar button and Home card. Read-only; the tap happens on /c/<school>.
// Staff only: the same key the check-in itself needs (STAFF_ATTENDANCE_CLOCK);
// anyone else (students, parents) gets { eligible: false } and sees nothing.
router.get('/clock-today', async (req: any, res: Response) => {
  const r = req as IntegrationRequest;
  if (r.homeProvisioned === false || !r.user) return res.json({ success: true, data: { eligible: false } });
  try {
    const allowed = accessMode() === 'enforce'
      ? decideAny(await requestSnapshot(r), ['STAFF_ATTENDANCE_CLOCK']).allowed
      : r.user.permissions.has('STAFF_ATTENDANCE_CLOCK');
    if (!allowed) return res.json({ success: true, data: { eligible: false } });
    const tenant = currentTenant();
    const data = await buildClockToday(getDb(), String(r.user.id), { name: tenant.name, slug: tenant.slug });
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ success: true, data });
  } catch (error) {
    console.error('Error building clock-today:', (error as Error).message);
    return res.status(500).json({ success: false, message: 'Could not read your check-in.' });
  }
});

// ---------------------------------------------------------------------------
// GET /api/integration/attendance/class/:classId/term?academic_term_id=
// A class's homeroom attendance for one term, per student, in days -- what
// Task Mentor's report card workbench imports (present / absent / late /
// excused; this app has no "sick" status). Same rows and the same access
// rules as GET /api/reporting/attendance/class/:classId, without the
// per-day marks. Callers need REPORTS_VIEW or ATTENDANCE_VIEW_ALL; under
// access v2 enforce, rows are filtered to the students they may see.
// ---------------------------------------------------------------------------
// POST /api/integration/clock-missed-checkout { date, time } -- "I forgot to check out,
// I left at 16:30", sent from Amashuri (asked 5 h after the end of the person's day).
// Stored as a claim the office confirms, exactly like the check-in page's own claim.
router.post('/clock-missed-checkout', async (req: any, res: Response) => {
  const r = req as IntegrationRequest;
  if (r.homeProvisioned === false || !r.user) return res.status(403).json({ success: false, code: 'NOT_STAFF', message: 'Staff check-in is not open to you.' });
  try {
    const allowed = accessMode() === 'enforce'
      ? decideAny(await requestSnapshot(r), ['STAFF_ATTENDANCE_CLOCK']).allowed
      : r.user.permissions.has('STAFF_ATTENDANCE_CLOCK');
    if (!allowed) return res.status(403).json({ success: false, code: 'NOT_STAFF', message: 'Staff check-in is not open to you.' });
    const ip = (req.ip || '').replace(/^::ffff:/, '') || null;
    const done = await claimCheckoutFor(getDb(), String(r.user.id), null, req.body ?? {}, { ip, userAgent: req.get('user-agent') || null }, { allowToday: true });
    return res.json({ success: true, data: done });
  } catch (error) {
    if (error instanceof ClockError) return res.status(error.status).json({ success: false, code: error.code, message: error.message });
    console.error('Error saving missed check-out:', (error as Error).message);
    return res.status(500).json({ success: false, message: 'Could not send your check-out time.' });
  }
});

router.get('/attendance/class/:classId/term', async (req: any, res: Response) => {
  const r = req as IntegrationRequest;
  if (r.homeProvisioned === false || !r.user) {
    return res.status(403).json({ success: false, code: 'NOT_PROVISIONED', message: 'Sign in to the attendance app once first.' });
  }
  const permissions: Set<string> = (r.user as any).permissions ?? new Set();
  if (!permissions.has('REPORTS_VIEW') && !permissions.has('ATTENDANCE_VIEW_ALL')) {
    return res.status(403).json({ success: false, code: 'FORBIDDEN', message: 'Not allowed to read attendance for this class.' });
  }
  const classId = String(req.params.classId ?? '').trim();
  if (!/^\d+$/.test(classId)) return res.status(400).json({ success: false, message: 'classId must be a number.' });
  const { academicTermId } = resolveAcademicPeriod(r);
  try {
    const data = await getClassSectionReport(getDb(), { classId, academicTermId, sessionType: 'homeroom' });
    let students = data.students;
    const classGroupId = Number(classId);
    const v2 = await accessScope(req, 'ATTENDANCE_VIEW_ALL', 'detail');
    if (!v2.unrestricted) {
      const ids = students.map((s) => s.studentId);
      const ok = v2.scope
        ? await allowedStudents(req, v2.snapshot, 'ATTENDANCE_VIEW_ALL', 'detail', ids, new Map(ids.map((id) => [id, classGroupId])), null)
        : new Set<string>();
      students = students.filter((s) => ok.has(s.studentId));
    } else {
      shadowListLeak(req, 'ATTENDANCE_VIEW_ALL', 'detail', students.map((s) => ({ studentId: s.studentId, classGroupId, subjectId: null })));
    }
    return res.json({
      success: true,
      data: {
        classId,
        academicTermId: academicTermId ?? null,
        sessions: data.dateColumns?.length ?? 0,
        students: students.map((s) => ({
          studentId: s.studentId,
          studentName: s.studentName,
          present: s.present,
          absent: s.absent,
          late: s.late,
          excused: s.excused,
          total: s.total,
          rate: s.rate,
        })),
      },
    });
  } catch (error) {
    console.error('Error building term attendance for integration:', (error as Error).message);
    return res.status(500).json({ success: false, message: 'Could not build the term attendance.' });
  }
});

// The NGA connector: tools the MIS MCP server relays for this person (mcp.ts).
const wrap = (fn: (req: any, res: Response) => Promise<unknown>) => (req: any, res: Response, next: NextFunction) => {
  fn(req, res).catch(next);
};
router.get('/mcp/tools', wrap(mcpTools));
router.post('/mcp/call', wrap(mcpCall));

/**
 * JSON errors for /api/integration/* (mounted after the router in app.ts, so
 * it also catches a malformed JSON body from express.json). Express's default
 * handler would answer with an HTML stack trace outside production.
 */
export function integrationErrorHandler(err: any, _req: Request, res: Response, next: NextFunction) {
  if (res.headersSent) return next(err);
  if (err?.type === 'entity.parse.failed' || err?.type === 'entity.too.large') {
    const status = err.type === 'entity.too.large' ? 413 : 400;
    return res.status(status).json({ success: false, code: 'BAD_BODY', message: 'The request body could not be read.' });
  }
  console.error('Integration request failed:', (err as Error)?.message ?? err);
  return res.status(500).json({ success: false, message: 'Something went wrong.' });
}

/** Test hook. */
export function __resetIntegrationRateLimit() {
  hits.clear();
}

export default router;
