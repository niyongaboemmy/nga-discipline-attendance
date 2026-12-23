import { config } from '../config.js';
import { getDb } from '../database.js';
import type { Role } from '../middleware/auth.js';
import { fetchWithTimeout } from '../access/snapshot.js';
import { recordAudit } from '../shared/audit.js';
import { scopedKey } from '../tenancy/index.js';

/**
 * The local role follows Amashuri (the MIS).
 *
 * `users.role_source` says who decides a person's role here:
 *   'mis'    -> Amashuri: recomputed at every sign-in and, while a session is
 *               open, from the verify-mis poll (no sign-out needed);
 *   'manual' -> an administrator chose it in Tendo: never touched from here.
 */

const levelForRole: Record<string, string> = { student: 'STUDENT', teacher: 'TEACHER', admin: 'ADMIN' };

/** The id of the seeded system role for a role string; null for 'unassigned'. */
export async function systemRoleIdFor(role: Role): Promise<number | null> {
  const level = levelForRole[role];
  if (!level) return null;
  const row = await getDb().get('SELECT id FROM roles WHERE level = ? AND is_system = 1', level);
  return row?.id ?? null;
}

/** Config allowlist: these people are always administrators here (lockout guard). */
export function isBootstrapAdmin(username: unknown, email: unknown): boolean {
  return (
    config.adminUsernames.includes(String(username ?? '').toLowerCase()) ||
    config.adminEmails.includes(String(email ?? '').toLowerCase())
  );
}

/**
 * Infer the role from the MIS permission list, most privileged first. Names
 * with a colon ("tm:...", "da:...") are other apps' capabilities, not MIS
 * permissions: matching keywords inside them would turn a student holding
 * "tm:COURSES_VIEW_OWN_GRADES" into a teacher.
 */
function roleFromPermissions(permissions: unknown): Role {
  const perms = (Array.isArray(permissions) ? permissions : [])
    .map((p) => String(p).toUpperCase())
    .filter((p) => !p.includes(':'));
  const has = (...keywords: string[]) => perms.some((p) => keywords.some((k) => p.includes(k)));

  // Institution-level administration.
  if (has('MANAGE_USER', 'MANAGE_ROLE', 'MANAGE_STAFF', 'MANAGE_SYSTEM', 'MANAGE_SCHOOL', 'ADMIN')) return 'admin';

  // Staff/teacher capabilities -- anything beyond read-only self-service.
  if (has('MARK_ATTENDANCE', 'TAKE_ATTENDANCE', 'MANAGE_ATTENDANCE',
          'MANAGE_DISCIPLINE', 'LOG_INCIDENT', 'MANAGE_LESSON', 'CREATE_LESSON',
          'MANAGE_RESULT', 'ENTER_RESULT', 'GRADE', 'MANAGE_CLASS',
          'MANAGE_STUDENT', 'TEACHER', 'STAFF'))
    return 'teacher';

  // Student / self-service signals.
  if (has('STUDENT', 'VIEW_RESULTS', 'VIEW_ATTENDANCE', 'VIEW_STUDENT_CALENDAR', 'VIEW_LESSON')) return 'student';

  // Nothing recognizable -- must be assigned by an administrator.
  return 'unassigned';
}

/** Role from words such as "SUPER_ADMIN", "Teacher" or "STAFF". */
function roleFromText(text: string): Role {
  const t = text.toLowerCase();
  if (t.includes('admin')) return 'admin';
  if (['teacher', 'instructor', 'faculty', 'tutor', 'staff'].some((w) => t.includes(w))) return 'teacher';
  if (['student', 'learner', 'pupil'].some((w) => t.includes(w))) return 'student';
  return 'unassigned';
}

/** Fallback role detection from an explicit role field, if a MIS ever sends one. */
function detectRoleFromMis(misUser: any): Role {
  return roleFromText(
    [
      misUser?.role, misUser?.role_name, misUser?.type, misUser?.user_type,
      misUser?.role?.name, misUser?.role?.role_name, misUser?.role?.code,
      misUser?.role_code, misUser?.user_role,
    ]
      .map((f) => (!f ? '' : typeof f === 'object' ? JSON.stringify(f) : String(f)))
      .join(' '),
  );
}

/** Resolve a MIS user's role: permissions first, then any explicit role field. */
export function resolveMisRole(misUser: any, permissions: unknown): Role {
  const fromPerms = roleFromPermissions(permissions);
  return fromPerms !== 'unassigned' ? fromPerms : detectRoleFromMis(misUser);
}

/** The role in a MIS `/users/me` answer; null when it does not list the roles. */
export function roleOfMisProfile(data: any): Role | null {
  if (!data || !Array.isArray(data.permissions) || !Array.isArray(data.roles)) return null;
  const fromPerms = roleFromPermissions(data.permissions);
  if (fromPerms !== 'unassigned') return fromPerms;
  // Staff whose MIS role carries no MIS permission (STAFF) are known by its name.
  return roleFromText(
    data.roles
      .filter((r: any) => !r?.status || r.status === 'ACTIVE')
      .map((r: any) => String(r?.name ?? r ?? ''))
      .join(' '),
  );
}

export async function fetchMisProfile(misToken: string): Promise<any | null> {
  try {
    const resp = await fetchWithTimeout(`${config.ngaMisBaseUrl}/users/me`, {
      headers: { Authorization: `Bearer ${misToken}`, Accept: 'application/json' },
    });
    if (!resp.ok) return null;
    const body = (await resp.json()) as any;
    return body?.data ?? null;
  } catch {
    return null;
  }
}

/**
 * What the role becomes, given what Amashuri says now.
 *
 * 'unassigned' means "nothing this app recognizes", which is not proof that
 * someone lost their place: a teacher or student keeps their role then, so
 * nobody is locked out by a role name we do not know. Administrator rights are
 * the exception: they end once Amashuri's complete answer (`complete`: the role
 * list was read) no longer supports them.
 */
export function nextRole(
  existing: { role: Role; role_source?: string | null },
  misRole: Role,
  opts: { force?: boolean; complete?: boolean } = {},
): Role {
  if (opts.force) return misRole;
  if (existing.role_source === 'manual') return existing.role;
  if (misRole !== 'unassigned') return misRole;
  return existing.role === 'admin' && opts.complete ? 'unassigned' : existing.role;
}

/** Store a role decided from Amashuri, with its history. */
export async function applyMisRole(id: string, from: Role, to: Role): Promise<void> {
  if (from === to) return;
  const db = getDb();
  const roleId = await systemRoleIdFor(to);
  // Guarded on the role we decided from, so a change made meanwhile by an
  // administrator is never overwritten.
  const done = await db.run(
    `UPDATE users SET role = ?, role_id = ?, role_source = 'mis', updated_at = CURRENT_TIMESTAMP
     WHERE id = ? AND role = ?`,
    to, roleId, id, from,
  );
  if (!done.changes) return;
  await recordAudit(db, { id: 'system', name: 'Amashuri' }, 'role.sync', 'user', id, { from: { role: from }, to: { role: to, roleId } });
}

/** Without a new access_version, look again at most this often. */
const RECHECK_MS = 5 * 60 * 1000;
/** `t<tid>:<user>` -> the access_version last synced, and when. */
const synced = new Map<string, { v: number | null; at: number }>();

/**
 * Bring an open session's role in step with Amashuri (verify-mis poll). Asks
 * MIS only when the person's access_version moved, or every RECHECK_MS. Never
 * throws; any doubt (MIS down, unexpected answer) leaves the role as it is.
 */
export async function syncOpenSessionRole(
  user: { id: string; email?: string; misToken?: string },
  accessVersion: unknown,
): Promise<void> {
  if (!user.misToken) return;
  const key = scopedKey(user.id);
  const v = typeof accessVersion === 'number' ? accessVersion : null;
  const last = synced.get(key);
  if (last && last.v === v && Date.now() - last.at < RECHECK_MS) return;
  try {
    const existing = await getDb().get('SELECT role, role_source FROM users WHERE id = ?', user.id);
    if (!existing) return;
    if (existing.role_source !== 'manual') {
      const data = await fetchMisProfile(user.misToken);
      const misRole = roleOfMisProfile(data);
      // The answer must be about this very person.
      if (misRole === null || String(data?.user?.user_id) !== String(user.id)) return;
      if (!isBootstrapAdmin(data.user.username, data.user.email)) {
        await applyMisRole(user.id, existing.role, nextRole(existing, misRole, { complete: true }));
      }
    }
    if (synced.size > 10_000) synced.clear();
    synced.set(key, { v, at: Date.now() });
  } catch (err) {
    console.warn(`[role-sync] user ${user.id}: ${(err as Error)?.message ?? err}`);
  }
}

/** Test hook. */
export function __resetRoleSync() {
  synced.clear();
}
