import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import { config } from '../config.js';
import { ensureTenantDb, getDb } from '../database.js';
import {
  TENANT_HEADER, gateTenant, legacyTidFallback, parseTid, runWithTenant, tenantOfMisPayload, tidOfMisToken,
} from '../tenancy/index.js';
import { AuthenticatedRequest, Role, resolvePermissions } from './auth.js';
import { fetchWithTimeout, noteAccessVersion } from '../access/snapshot.js';
import { noteAiPolicyVersion } from '../services/aiPolicy.js';
import { noteAiRoutesVersion } from '../services/myAiGateway.js';
import { resolveCurrentAcademicPeriod } from '../utils/misAcademics.js';

/**
 * Auth for /api/integration/* -- server-to-server calls the NGA Central MIS
 * makes on behalf of a signed-in user (the Home page), carrying that user's
 * OWN MIS session token rather than one of this app's session JWTs.
 *
 *   1. The token is verified with MIS (GET /auth/verify). 401/403 there ->
 *      401 MIS_TOKEN_INVALID here; MIS unreachable -> 503. A verification is
 *      cached for VERIFY_TTL_MS keyed by sha256(token) -- the token itself is
 *      never stored as a key and never logged. Failures (401, 5xx, network)
 *      are never cached, so a revoked token stops working within the TTL.
 *      The caller's current academic period rides on the same entry, so a
 *      cache hit costs MIS nothing.
 *   2. The MIS user id maps to the local user exactly as SSO does it:
 *      users.id IS String(MIS user id) (routes/sso.ts). No local user yet ->
 *      req.homeProvisioned = false and the route answers with an empty,
 *      provisioned:false summary. Nothing is created here -- the SSO exchange
 *      owns user creation.
 *   3. req.user is built like authMiddleware builds it (role + permissions
 *      fresh from the DB, the MIS token as misToken, the current academic
 *      period the same way the SSO exchange resolves it), so access/policy.ts
 *      and the MIS client work unchanged.
 */

const VERIFY_TTL_MS = 60_000;
/** Verified tokens kept at most (env override is for tests). */
const MAX_CACHE = Number(process.env.MIS_VERIFY_CACHE_MAX) || 2000;
/** Longer than any real MIS JWT; anything bigger is refused without asking MIS. */
// MIS session tokens carry the person's permissions and schools: a super admin's is
// ~8 KB and grows with every capability. 4096 refused them (Home "apps offline", the
// check-in card could not read the day). 32 KB is still far below the 64 KB header limit.
const MAX_TOKEN_LENGTH = 32 * 1024;

interface Verified {
  misUserId: number;
  /** The school the MIS token speaks for (verify response `tenant`, else the token's `tid`, else legacy). */
  tid: number | null;
  at: number;
  period?: { academicYearId?: number; academicTermId?: number };
  /**
   * The cache-version hints of a FRESH MIS answer, applied once inside the
   * tenant's context (TD-ISO-1): a hint noted outside it would land on
   * school 1's caches, count as a fallback and throw in enforce mode.
   */
  hints?: { accessVersion?: unknown; aiPolicyV?: unknown; aiRoutesV?: unknown };
}
const verified = new Map<string, Verified>();

const tokenKey = (token: string) => crypto.createHash('sha256').update(token).digest('hex');

export interface IntegrationRequest extends AuthenticatedRequest {
  /** false when the MIS user has never signed in to this app. */
  homeProvisioned?: boolean;
  misUserId?: number;
}

type VerifyResult =
  | { ok: true; entry: Verified }
  | { ok: false; status: 401 | 503; code?: 'TENANT_MISMATCH' };

/** Bounded: expired entries go first, then the oldest (Map insertion order). */
function remember(key: string, entry: Verified) {
  verified.delete(key);
  if (verified.size >= MAX_CACHE) {
    const now = Date.now();
    for (const [k, v] of verified) if (now - v.at >= VERIFY_TTL_MS) verified.delete(k);
    for (const k of verified.keys()) {
      if (verified.size < MAX_CACHE) break;
      verified.delete(k);
    }
  }
  verified.set(key, entry);
}

async function verifyWithMis(token: string): Promise<VerifyResult> {
  const key = tokenKey(token);
  const hit = verified.get(key);
  if (hit && Date.now() - hit.at < VERIFY_TTL_MS) return { ok: true, entry: hit };
  if (hit) verified.delete(key);

  let resp: globalThis.Response;
  try {
    resp = await fetchWithTimeout(`${config.ngaMisBaseUrl}/auth/verify`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    });
  } catch (err) {
    console.warn(`[integration] MIS /auth/verify unreachable: ${(err as Error)?.message ?? err}`);
    return { ok: false, status: 503 };
  }
  if (resp.status === 401 || resp.status === 403) return { ok: false, status: 401 };
  if (!resp.ok) return { ok: false, status: 503 };

  let body: any = null;
  try {
    body = await resp.json();
  } catch {
    body = null;
  }
  const data = body && typeof body === 'object' && 'data' in body ? body.data : body;
  const misUserId = Number(data?.userId ?? data?.user_id);
  if (!Number.isInteger(misUserId) || misUserId <= 0) return { ok: false, status: 401 };

  // TD-ISO-5: MIS's answer and the token itself must name the same school
  // (the SSO exchange applies the same rule). Never cached.
  const bodyTid = tenantOfMisPayload(data)?.tid ?? null;
  const tokenTid = tidOfMisToken(token);
  if (bodyTid != null && tokenTid != null && bodyTid !== tokenTid) {
    return { ok: false, status: 401, code: 'TENANT_MISMATCH' };
  }
  const tid = bodyTid ?? tokenTid ?? legacyTidFallback('legacy_tid', 'MIS bearer token');
  const entry: Verified = {
    misUserId,
    tid,
    at: Date.now(),
    // Same hints the verify-mis poll gives (access_version, ai_policy_v,
    // ai_routes_v); noted by applyHints once the tenant is entered.
    hints: { accessVersion: data?.access_version, aiPolicyV: data?.ai_policy_v, aiRoutesV: data?.ai_routes_v },
  };
  remember(key, entry);
  return { ok: true, entry };
}

export async function misBearerAuth(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header ?? '');
  const token = match?.[1] ?? '';
  if (!token) {
    return res.status(401).json({ success: false, code: 'MIS_TOKEN_INVALID', message: 'An MIS bearer token is required.' });
  }
  if (token.length > MAX_TOKEN_LENGTH) {
    return res.status(401).json({ success: false, code: 'MIS_TOKEN_INVALID', message: 'The MIS session is not valid.' });
  }

  try {
    const result = await verifyWithMis(token);
    if (!result.ok) {
      if (result.code === 'TENANT_MISMATCH') {
        return res.status(401).json({ success: false, code: 'TENANT_MISMATCH', message: 'The MIS answered for a different school than the session names.' });
      }
      return result.status === 401
        ? res.status(401).json({ success: false, code: 'MIS_TOKEN_INVALID', message: 'The MIS session is not valid.' })
        : res.status(503).json({ success: false, code: 'MIS_UNAVAILABLE', message: 'Could not verify the session with the MIS.' });
    }

    const { entry } = result;
    // Tenancy (contract §3, §6): the token names the school; a service
    // header naming another one is refused.
    const headerRaw = req.headers[TENANT_HEADER];
    if (headerRaw !== undefined) {
      const headerTid = parseTid(Array.isArray(headerRaw) ? headerRaw[0] : headerRaw);
      if (headerTid == null || headerTid !== entry.tid) {
        return res.status(403).json({ success: false, code: 'TENANT_MISMATCH', message: 'The tenant header does not match the MIS session.' });
      }
    }
    const gate = await gateTenant(entry.tid);
    if (!gate.ok) {
      return res.status(gate.status).json({ success: false, code: gate.code, message: gate.message });
    }
    await ensureTenantDb(gate.tenant.tid);
    return await runWithTenant(gate.tenant, () => {
      applyHints(entry);
      return attachUser(req, next, token, entry);
    });
  } catch (err) {
    return next(err);
  }
}

/**
 * Note a fresh verification's version hints, inside the tenant's context, so
 * they evict only that school's cached access snapshot / AI policy / AI
 * routes (TD-ISO-1). Once per verification: a cache hit carries no news.
 */
function applyHints(entry: Verified) {
  const h = entry.hints;
  if (!h) return;
  entry.hints = undefined;
  // A changed access_version drops the cached access snapshot so this
  // request decides with fresh grants.
  noteAccessVersion(entry.misUserId, h.accessVersion);
  noteAiPolicyVersion(h.aiPolicyV);
  // My AI: a new ai_routes_v (or ai_policy_v) drops this person's cached route map.
  noteAiRoutesVersion(entry.misUserId, h.aiRoutesV, h.aiPolicyV);
}

/** The local user behind a verified MIS token, inside its tenant's context. */
async function attachUser(req: Request, next: NextFunction, token: string, entry: Verified) {
  const r = req as IntegrationRequest;
  r.misUserId = entry.misUserId;
  const id = String(entry.misUserId);
  const user = await getDb().get('SELECT id, name, email, role FROM users WHERE id = ?', id);
  if (!user) {
    r.homeProvisioned = false;
    return next();
  }

  const resolved = (await resolvePermissions(id)) ?? { role: user.role as Role, permissions: new Set<string>() };
  // Once per verification, not per request (it may call MIS /users/me).
  entry.period ??= await resolveCurrentAcademicPeriod(token);
  const { academicYearId, academicTermId } = entry.period;
  r.homeProvisioned = true;
  r.user = {
    id,
    name: user.name,
    email: user.email ?? '',
    role: user.role as Role,
    misToken: token,
    tid: entry.tid ?? undefined,
    academicYearId,
    academicTermId,
    roleId: resolved.roleId,
    roleName: resolved.roleName,
    roleLevel: resolved.roleLevel,
    permissions: resolved.permissions,
  };
  return next();
}

/** Test hook. */
export function __resetMisBearerCache() {
  verified.clear();
}

/** Test hook. */
export function __misBearerCacheSize() {
  return verified.size;
}
