import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { Database } from 'sqlite';
import { setupTestDb, createTestUser, authHeader } from './testUtils.js';
import { config } from '../config.js';
import { app } from '../app.js';
import { __resetRoleSync, nextRole, resolveMisRole, roleOfMisProfile } from '../services/roleSync.js';

/** The local role follows Amashuri at sign-in and in an open session. */

const REPORTS = '/api/staff/clock/reports/data?preset=today';
const ME = '/api/roles-permissions/me';
const SUPER = { permissions: ['MANAGE_USERS', 'MARK_ATTENDANCE'], roles: [{ name: 'SUPER_ADMIN', status: 'ACTIVE' }] };
const TEACHER = { permissions: ['MARK_ATTENDANCE'], roles: [{ name: 'TEACHER', status: 'ACTIVE' }] };
const STAFF = { permissions: [], roles: [{ name: 'STAFF', status: 'ACTIVE' }] };
const UNKNOWN = { permissions: [], roles: [{ name: 'LIBRARIAN', status: 'ACTIVE' }] };

const misTokenOf = (id: string) => jwt.sign({ userId: Number(id), tid: 1 }, 'mis-secret');
const session = (id: string, role: string) =>
  jwt.sign({ id, name: 'P', email: 'p@school.test', role, tid: 1, tenantSlug: 'nga', misToken: misTokenOf(id) }, config.jwtSecret, { expiresIn: '1h' });

describe('role follows Amashuri', { timeout: 30_000 }, () => {
  let db: Database;
  const realFetch = globalThis.fetch;
  let person: { permissions: string[]; roles: any[] };
  let version: number;
  let id: string;
  let profileCalls: number;
  let profileStatus: number;
  let profileId: string | null;

  beforeAll(async () => { db = await setupTestDb(); });
  beforeEach(() => {
    __resetRoleSync();
    version = 1; profileCalls = 0; profileStatus = 200; profileId = null;
    globalThis.fetch = (async (url: any) => {
      const u = String(url);
      const user = { user_id: Number(profileId ?? id), username: 'p', email: 'p@school.test', status: 'ACTIVE' };
      if (u.endsWith('/auth/verify')) return Response.json({ success: true, data: { access_version: version } });
      if (u.endsWith('/users/me')) {
        profileCalls++;
        return Response.json({ success: true, data: { user, ...person } }, { status: profileStatus });
      }
      if (u.endsWith('/sso/token')) {
        return Response.json({ success: true, data: { token: misTokenOf(id), user, permissions: person.permissions, tenant: { tid: 1, slug: 'nga' } } });
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;
  });
  afterEach(() => { globalThis.fetch = realFetch; });

  const row = () => db.get('SELECT role, role_source FROM users WHERE id = ?', id);
  const poll = (t: string) => request(app).get('/api/sso/verify-mis').set(authHeader(t));
  const signIn = () => request(app).post('/api/sso/exchange').send({ code: 'c' });
  const start = async (n: string, level: 'TEACHER' | 'ADMIN' | 'STUDENT') => {
    id = n;
    await createTestUser(db, { id, name: 'P', email: 'p@school.test', roleLevel: level });
    return session(id, level.toLowerCase());
  };

  it('a teacher made super admin opens the staff reports in the same session', async () => {
    const token = await start('7001', 'TEACHER');
    person = TEACHER;
    await poll(token);
    expect((await request(app).get(REPORTS).set(authHeader(token))).status).toBe(403);

    person = SUPER; version = 2;
    expect((await poll(token)).status).toBe(200);
    expect((await request(app).get(REPORTS).set(authHeader(token))).status).toBe(200);
    const me = await request(app).get(ME).set(authHeader(token));
    expect(me.body.data.role).toBe('admin');
    expect(me.body.data.permissionKeys).toContain('STAFF_ATTENDANCE_VIEW_ALL');
    expect(await db.get(`SELECT COUNT(*) n FROM audit_log WHERE action = 'role.sync' AND entity_id = '7001'`)).toEqual({ n: 1 });
  });

  it('losing admin rights in Amashuri ends them here in the same session', async () => {
    const token = await start('7002', 'ADMIN');
    person = TEACHER;
    await poll(token);
    expect((await row()).role).toBe('teacher');
    expect((await request(app).get(REPORTS).set(authHeader(token))).status).toBe(403);
  });

  it('sign-in moves the role both ways', async () => {
    await start('7003', 'TEACHER');
    person = SUPER;
    const up = await signIn();
    expect(up.body.data.user.role).toBe('admin');
    expect(up.body.data.rolePermissions).toContain('STAFF_ATTENDANCE_VIEW_ALL');
    person = STAFF; // no permission at all: known by the role name
    expect((await signIn()).body.data.user.role).toBe('teacher');
  });

  it('a role chosen in Tendo is never changed', async () => {
    const admin = await createTestUser(db, { id: '7900', name: 'A', email: 'a@school.test', roleLevel: 'ADMIN' });
    const token = await start('7004', 'STUDENT');
    const teacher = await db.get(`SELECT id FROM roles WHERE level = 'TEACHER' AND is_system = 1`);
    const put = await request(app).put('/api/admin/users/7004/role').set(authHeader(admin.token)).send({ role_id: teacher.id });
    expect(put.status).toBe(200);
    person = SUPER;
    await poll(token);
    await signIn();
    expect(await row()).toEqual({ role: 'teacher', role_source: 'manual' });
  });

  it('an unknown role name never locks a teacher out, but ends admin rights', async () => {
    let token = await start('7005', 'TEACHER');
    person = UNKNOWN;
    await poll(token);
    expect((await row()).role).toBe('teacher');
    token = await start('7006', 'ADMIN');
    await poll(token);
    expect((await row()).role).toBe('unassigned');
  });

  it('changes nothing when Amashuri fails or answers about someone else', async () => {
    const token = await start('7007', 'ADMIN');
    person = TEACHER; profileStatus = 500;
    expect((await poll(token)).status).toBe(200);
    expect((await row()).role).toBe('admin');
    profileStatus = 200; profileId = '1';
    await poll(token);
    expect((await row()).role).toBe('admin');
    profileId = null; // the failures were not remembered as "done"
    await poll(token);
    expect((await row()).role).toBe('teacher');
  });

  it('asks for the profile only when the access version moves', async () => {
    const token = await start('7008', 'TEACHER');
    person = TEACHER;
    await poll(token); await poll(token);
    expect(profileCalls).toBe(1);
    version = 2;
    await poll(token);
    expect(profileCalls).toBe(2);
  });

  it('reads roles from permissions and names', () => {
    expect(resolveMisRole({}, ['tm:COURSES_VIEW_OWN_GRADES', 'VIEW_RESULTS'])).toBe('student');
    expect(roleOfMisProfile({ permissions: [] })).toBeNull();
    expect(roleOfMisProfile({ permissions: [], roles: [{ name: 'SUPER_ADMIN', status: 'INACTIVE' }] })).toBe('unassigned');
    expect(nextRole({ role: 'admin', role_source: 'mis' }, 'unassigned')).toBe('admin'); // incomplete answer
  });
});
