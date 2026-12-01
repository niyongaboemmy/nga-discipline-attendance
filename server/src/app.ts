import express from 'express';
import cors from 'cors';
import { config } from './config.js';

// Import Route Handlers
import avatarRoutes from './routes/avatars.js';
import ssoRoutes from './routes/sso.js';
import attendanceRoutes from './routes/attendance.js';
import disciplineRoutes from './routes/discipline.js';
import staffRoutes from './routes/staff.js';
import reportsRoutes from './routes/reports.js';
import notificationsRoutes from './routes/notifications.js';
import adminRoutes from './routes/admin.js';
import settingsRoutes from './routes/settings.js';
import misRoutes from './routes/mis.js';
import academicsRoutes from './routes/academics.js';
import rolesPermissionsRoutes from './routes/rolesPermissions.js';
import disciplineRulesRoutes from './modules/discipline/rules.routes.js';
import subjectAttendanceRoutes from './modules/attendance/subjectAttendance.routes.js';
import scheduleRoutes from './modules/attendance/schedule.routes.js';
import reportingRoutes from './modules/reporting/reporting.routes.js';
import accessRoutes from './routes/access.js';
import aiRoutes from './routes/ai.js';
import integrationRoutes, { integrationErrorHandler } from './modules/integration/integration.routes.js';
import { activityRouter } from './routes/activity.js';
import { activityRelay } from './activity/relay.js';
import rfidRoutes from './modules/rfid/rfid.routes.js';
import tenantRoutes from './routes/tenants.js';
import clockRoutes from './modules/clock/clock.routes.js';
import clockAdminRoutes from './modules/clock/clockAdmin.routes.js';
import { installMisTenantFetch } from './tenancy/misTenantFetch.js';

/** The Express app, with no side effects (no DB init, no `listen`) — so
 *  tests can import it directly against an in-memory DB via supertest.
 *  Actual startup lives in index.ts. */
export const app = express();

app.disable('x-powered-by');
// nginx on the same host proxies /api here: take the client IP from its
// X-Forwarded-For (only when the hop is loopback), so req.ip is the real
// visitor rather than 127.0.0.1 -- per-IP rate limits and usage analytics
// both depend on it.
app.set('trust proxy', 'loopback');
// Every user-token MIS call names this request's school (tenancy/misTenantFetch.ts).
installMisTenantFetch();

// Amashuri (the MIS frontend) reads and acts on the signed-in person's own check-in
// straight from the browser with its bearer token (GET /api/integration/clock-today,
// POST /api/integration/clock-missed-checkout): only those paths accept its origin.
const misOrigin = (() => {
  try {
    return new URL(config.ngaMisFrontendUrl).origin;
  } catch {
    return null;
  }
})();
app.use(cors((req, cb) => {
  const clockPath = /^\/api\/integration\/clock-/.test(req.path || '');
  cb(null, { origin: clockPath && misOrigin ? [...config.corsOrigins, misOrigin] : config.corsOrigins, credentials: true });
}));

// Usage analytics relay -- before the global JSON parser: it has its own
// 256 kB parser that also accepts the browser's text/plain beacons.
app.use('/api/activity', activityRouter(activityRelay));

app.use(express.json({ limit: '200kb' }));

app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

app.use('/api/sso', ssoRoutes);
app.use('/api/avatars', avatarRoutes);
app.use('/api/attendance', attendanceRoutes);
app.use('/api/attendance', subjectAttendanceRoutes);
app.use('/api/attendance', scheduleRoutes);
app.use('/api/discipline', disciplineRoutes);
app.use('/api/discipline', disciplineRulesRoutes);
// Staff attendance clock: the public page (/c/<school>) and its school-admin side.
app.use('/api/clock/:slug', clockRoutes);
app.use('/api/staff/clock', clockAdminRoutes);
app.use('/api/staff', staffRoutes);
app.use('/api/reports', reportsRoutes);
app.use('/api/reporting', reportingRoutes);
app.use('/api/notifications', notificationsRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/roles-permissions', rolesPermissionsRoutes);
app.use('/api/settings', settingsRoutes);
// Access control v2: the user's MIS access snapshot (see access/snapshot.ts).
app.use('/api/access', accessRoutes);
// My AI: the person's own AI keys (held in the MIS) they may pick in AI panels.
app.use('/api/ai', aiRoutes);

// Server-to-server calls from the NGA Central MIS (the Home page), made with
// the user's own MIS token -- see middleware/misBearerAuth.ts.
// Tenancy control-plane hooks (provisioning secret, not a user token) --
// before the /api/integration router, whose misBearerAuth would refuse them.
app.use('/api/integration/tenants', tenantRoutes);
app.use('/api/integration', integrationRoutes, integrationErrorHandler);

// RFID cards, scan log, scanners and check-in sessions (modules/rfid).
app.use('/api/rfid', rfidRoutes);

// MIS roster proxy — classes, students, staff and timetables are read from the
// NGA Central MIS using the signed-in user's MIS token (see routes/mis.ts).
app.use('/api/mis', misRoutes);

// Academic year/term integration — the MIS is the source of truth (see routes/academics.ts).
app.use('/api/academics', academicsRoutes);

app.get('/health', (_req, res) => {
  res.json({ status: 'healthy', date: new Date().toISOString() });
});
