import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { ensureTenantDb, getDb } from '../database.js';
import { sessionRevoked } from '../auth/revocation.js';
import { gateTenant, legacyDefaultTid, runWithTenant, tidOfClaims, tidOfMisToken, type TenantCtx } from '../tenancy/index.js';

export type Role = 'teacher' | 'admin' | 'student' | 'unassigned';
export type RoleLevel = 'STUDENT' | 'TEACHER' | 'ADMIN';

export interface AuthenticatedRequest extends Request {
  user?: {
    id: string;
    name: string;
    email: string;
    role: Role;
    misToken?: string;
    /** The school (tenant) this session belongs to (contract §6). */
    tid?: number;
    academicYearId?: number;
    academicTermId?: number;
    /** RBAC fields — resolved fresh from the DB on every request (not cached in
     *  the JWT), so a role/permission change takes effect on the very next
     *  request with no re-login needed. Empty/undefined for 'unassigned' users
     *  or a JWT whose subject no longer exists. */
    roleId?: number;
    roleName?: string;
    roleLevel?: RoleLevel;
    permissions: Set<string>;
  };
}

export async function authMiddleware(req: Request, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({
      success: false,
      message: 'Access denied. No authorization token provided.',
    });
  }

  const token = authHeader.split(' ')[1];

  let decoded: any;
  try {
    decoded = jwt.verify(token, config.jwtSecret);
  } catch (error) {
    return res.status(401).json({
      success: false,
      message: 'Invalid or expired authorization token.',
    });
  }

  // Tenancy (nga_central_mis/packages/tenancy/CONTRACT.md §6): the session
  // names its school; a token minted before tenancy belongs to tenant 1
  // while TENANCY_LEGACY_DEFAULT_TID allows it.
  const tid = tidOfClaims(decoded, undefined, 'session token');
  const gate = await gateTenant(tid);
  if (!gate.ok) {
    return res.status(gate.status).json({ success: false, code: gate.code, message: gate.message });
  }
  // The MIS token inside the session must speak for the same school.
  const misTid = tidOfMisToken(decoded.misToken);
  // TD-ISO-2: once there is no legacy default (strict mode, or
  // TENANCY_LEGACY_DEFAULT_TID=none), an MIS token naming no school is refused
  // too -- the outer session's tid alone is not proof of the MIS school.
  if (decoded.misToken && misTid == null && legacyDefaultTid() == null) {
    return res.status(401).json({
      success: false,
      code: 'TENANT_REQUIRED',
      message: 'This session carries no school. Please sign in again.',
    });
  }
  // A token naming no school is answered by the MIS in its legacy school (1):
  // compare with that, so a school-2 session can never carry it and read
  // school 1's people (the "other school's staff in my lists" bug).
  const misSchool = decoded.misToken ? (misTid ?? legacyDefaultTid()) : null;
  if (misSchool != null && misSchool !== gate.tenant.tid) {
    return res.status(401).json({
      success: false,
      code: 'TENANT_MISMATCH',
      message: 'This session belongs to a different school. Please sign in again.',
    });
  }

  try {
    await ensureTenantDb(gate.tenant.tid);
  } catch (err) {
    return next(err);
  }
  return runWithTenant(gate.tenant, () => continueAuth(req, res, next, decoded, gate.tenant));
}

async function continueAuth(req: Request, res: Response, next: NextFunction, decoded: any, tenant: TenantCtx) {
  // Single sign-out: this person signed out of NGA MIS after this token was
  // issued (back-channel logout) -- the session is over everywhere.
  try {
    if (await sessionRevoked(getDb(), decoded)) {
      return res.status(401).json({
        success: false,
        code: 'SESSION_ENDED',
        message: 'You signed out of NGA. Please sign in again.',
      });
    }
  } catch {
    /* never lock everyone out over a lookup failure */
  }

  let resolved: Awaited<ReturnType<typeof resolvePermissions>>;
  try {
    resolved = await resolvePermissions(decoded.id);
  } catch (err) {
    return next(err);
  }

  // A cryptographically valid token whose subject no longer exists locally
  // is a dangling session, not an authorization failure. Returning 403 here
  // left the user stuck on a permanent "Forbidden" on every single route
  // with no way out; 401 tells the client the session is dead so it can
  // clear it and send them back through SSO.
  if (!resolved) {
    return res.status(401).json({
      success: false,
      message: 'Your session is no longer valid. Please sign in again.',
    });
  }

  // The role comes from the database, not the token: it may have changed since sign-in.
  const { role, roleId, roleName, roleLevel, permissions } = resolved;
  (req as AuthenticatedRequest).user = { ...decoded, role, tid: tenant.tid, roleId, roleName, roleLevel, permissions };
  next();
}

/** Look up a user's current role + permission set directly from the DB.
 *  Returns null when the token's subject has no user row at all (a dangling
 *  session), which the caller turns into a 401 — distinct from a user who
 *  exists but holds no permissions (an 'unassigned' user, role_id NULL),
 *  who gets an empty set and the usual 403s. */
export async function resolvePermissions(
  userId: string
): Promise<{ role: Role; roleId?: number; roleName?: string; roleLevel?: RoleLevel; permissions: Set<string> } | null> {
  const db = getDb();
  const user = await db.get(`SELECT role, role_id FROM users WHERE id = ?`, userId);
  if (!user) return null;

  const row = await db.get(
    `SELECT r.id as roleId, r.name as roleName, r.level as roleLevel
     FROM users u JOIN roles r ON r.id = u.role_id
     WHERE u.id = ?`,
    userId
  );
  // User exists but has no role assigned yet (role_id NULL) — they're
  // 'unassigned' and legitimately hold no permissions until an admin
  // grants a role, so this stays a 403 rather than a forced sign-out.
  if (!row) return { role: user.role, permissions: new Set() };

  const perms = await db.all(
    `SELECT p.key FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id WHERE rp.role_id = ?`,
    row.roleId
  );
  return {
    role: user.role,
    roleId: row.roleId,
    roleName: row.roleName,
    roleLevel: row.roleLevel,
    permissions: new Set(perms.map((p: any) => p.key)),
  };
}
