import { record } from './audit'
import { canManageIntegrations } from './integrations'
import type { Env, SessionUser } from './types'

/**
 * Keys for the agent API.
 *
 * A key lets a company's own software — for AllStar, the AI assistant that
 * administers their GoHighLevel — read lead changes and write CRM updates back,
 * without anybody's login. Four rules, each closing a specific way this goes
 * wrong:
 *
 * **Only a hash is stored.** The key is shown once, when it is made, and never
 * again; the database holds its SHA-256. A dump of this table is useless to
 * whoever has it. A key is 256 random bits, so a plain hash (rather than a slow
 * password hash) is the right tool: there is nothing to brute-force.
 *
 * **A key acts as the admin who made it, and dies with that admin's access.**
 * Activity rows and notes need a real person to point at, and "the GoHighLevel
 * agent" acting with nobody behind it is how an orphaned credential keeps
 * working for a year after the person who set it up left. Every request
 * re-checks that the creator is active, in this company, and still an admin.
 *
 * **One company.** The key's row names its company, and that — never anything
 * in a request — decides whose data a request touches.
 *
 * **Bounded.** A per-key, per-minute request count, so a runaway loop on the
 * other side costs a 429 rather than the database.
 */

export const KEY_PREFIX = 'alsk_'
/** Enough for a production key and its replacement during a rotation, plus slack. */
export const MAX_ACTIVE_KEYS = 5
/** Per key, per minute. A sync loop polling every few seconds sits far below it. */
export const REQUESTS_PER_MINUTE = 300

async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function base64url(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export interface ApiKeyDTO {
  id: string
  name: string
  hint: string
  createdAt: number
  createdBy: string | null
  lastUsedAt: number | null
  revokedAt: number | null
}

export async function listApiKeys(env: Env, user: SessionUser): Promise<ApiKeyDTO[] | { error: string; status: number }> {
  if (!canManageIntegrations(user)) return { error: 'Not permitted.', status: 403 }
  const res = await env.DB.prepare(
    `SELECT k.id, k.name, k.key_hint, k.created_at, k.last_used_at, k.revoked_at, u.name AS created_by
       FROM api_keys k LEFT JOIN users u ON u.id = k.created_by
      WHERE k.client_id = ?1
      ORDER BY k.revoked_at IS NOT NULL, k.created_at DESC
      LIMIT 50`,
  )
    .bind(user.clientId)
    .all<Record<string, any>>()
  return (res.results ?? []).map((r) => ({
    id: r.id,
    name: r.name,
    hint: `••••${r.key_hint}`,
    createdAt: Number(r.created_at),
    createdBy: r.created_by ?? null,
    lastUsedAt: r.last_used_at == null ? null : Number(r.last_used_at),
    revokedAt: r.revoked_at == null ? null : Number(r.revoked_at),
  }))
}

/**
 * Make a key. The plaintext is in the return value and nowhere else, ever —
 * not in the audit log, not in an error, not in the database.
 */
export async function createApiKey(
  env: Env,
  user: SessionUser,
  input: { name?: unknown },
): Promise<{ key: string; apiKey: ApiKeyDTO } | { error: string; status: number }> {
  if (!canManageIntegrations(user)) return { error: 'Not permitted.', status: 403 }
  const name = typeof input.name === 'string' ? input.name.trim().slice(0, 60) : ''
  if (!name) return { error: 'Give the key a name, so you can tell it apart later.', status: 400 }

  const active = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM api_keys WHERE client_id = ?1 AND revoked_at IS NULL',
  )
    .bind(user.clientId)
    .first<{ n: number }>()
  if (Number(active?.n ?? 0) >= MAX_ACTIVE_KEYS) {
    return { error: `There are already ${MAX_ACTIVE_KEYS} active keys. Revoke one you no longer use first.`, status: 409 }
  }

  const key = `${KEY_PREFIX}${base64url(crypto.getRandomValues(new Uint8Array(32)))}`
  const id = `ak_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`
  const now = Date.now()
  await env.DB.prepare(
    `INSERT INTO api_keys (id, client_id, name, key_hash, key_hint, created_by, created_at)
     VALUES (?1,?2,?3,?4,?5,?6,?7)`,
  )
    .bind(id, user.clientId, name, await sha256Hex(key), key.slice(-4), user.id, now)
    .run()

  await record(env, user, {
    action: 'api_key.created',
    targetType: 'integration',
    targetId: id,
    targetLabel: name,
    // The hint, never the key.
    detail: { hint: key.slice(-4) },
  })

  return {
    key,
    apiKey: { id, name, hint: `••••${key.slice(-4)}`, createdAt: now, createdBy: user.name, lastUsedAt: null, revokedAt: null },
  }
}

export async function revokeApiKey(
  env: Env,
  user: SessionUser,
  id: string,
): Promise<{ ok: true } | { error: string; status: number }> {
  if (!canManageIntegrations(user)) return { error: 'Not permitted.', status: 403 }
  const row = await env.DB.prepare('SELECT name, revoked_at FROM api_keys WHERE id = ?1 AND client_id = ?2')
    .bind(id, user.clientId)
    .first<{ name: string; revoked_at: number | null }>()
  // The same answer for another company's key and for no key at all.
  if (!row) return { error: 'No such key.', status: 404 }
  if (row.revoked_at) return { ok: true }
  await env.DB.prepare('UPDATE api_keys SET revoked_at = ?3, revoked_by = ?4 WHERE id = ?1 AND client_id = ?2')
    .bind(id, user.clientId, Date.now(), user.id)
    .run()
  await record(env, user, {
    action: 'api_key.revoked',
    targetType: 'integration',
    targetId: id,
    targetLabel: row.name,
  })
  return { ok: true }
}

export type AgentAuth =
  | { ok: true; actor: SessionUser; keyId: string; keyName: string }
  | { ok: false; status: 401 | 429; error: string; retryAfter?: number }

/**
 * Who is calling, from the `Authorization: Bearer alsk_…` header.
 *
 * Every refusal for a bad credential reads the same — unknown, revoked, or
 * orphaned — so the response never tells a caller which of those it hit. The
 * console's key list says which, to the people allowed to know.
 */
export async function authenticateAgent(env: Env, req: Request): Promise<AgentAuth> {
  const header = req.headers.get('authorization') ?? ''
  const key = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
  const refused: AgentAuth = { ok: false, status: 401, error: 'A valid API key is required.' }
  if (!key.startsWith(KEY_PREFIX) || key.length < 40 || key.length > 100) return refused

  const row = await env.DB.prepare(
    `SELECT k.id, k.name, k.client_id, k.revoked_at,
            u.id AS user_id, u.email, u.name AS user_name, u.role, u.phone, u.active, u.client_id AS user_client,
            c.name AS client_name, c.timezone
       FROM api_keys k
       LEFT JOIN users u ON u.id = k.created_by
       JOIN clients c ON c.id = k.client_id
      WHERE k.key_hash = ?1`,
  )
    .bind(await sha256Hex(key))
    .first<Record<string, any>>()

  if (!row || row.revoked_at) return refused
  // The key's creator, still here, still an admin, still in this company.
  if (
    !row.user_id ||
    Number(row.active) !== 1 ||
    row.user_client !== row.client_id ||
    (row.role !== 'client_admin' && row.role !== 'super_admin')
  ) {
    return refused
  }

  /*
    The rate count and "last used" in one write. A fixed one-minute window is
    crude next to a token bucket, and that is fine: the point is that a loop on
    the other side meets a wall, not that a burst is shaped precisely.
  */
  const now = Date.now()
  const counted = await env.DB.prepare(
    `UPDATE api_keys
        SET window_count = CASE WHEN ?2 - window_start >= 60000 THEN 1 ELSE window_count + 1 END,
            window_start = CASE WHEN ?2 - window_start >= 60000 THEN ?2 ELSE window_start END,
            last_used_at = ?2
      WHERE id = ?1
      RETURNING window_count, window_start`,
  )
    .bind(row.id, now)
    .first<{ window_count: number; window_start: number }>()
  if (counted && Number(counted.window_count) > REQUESTS_PER_MINUTE) {
    const retryAfter = Math.max(1, Math.ceil((Number(counted.window_start) + 60_000 - now) / 1000))
    return { ok: false, status: 429, error: 'Too many requests for this key. Slow down and retry.', retryAfter }
  }

  return {
    ok: true,
    keyId: row.id,
    keyName: row.name,
    actor: {
      id: String(row.user_id),
      clientId: String(row.client_id),
      clientName: String(row.client_name),
      timezone: String(row.timezone ?? 'UTC'),
      email: String(row.email),
      name: String(row.user_name),
      role: row.role,
      phone: row.phone ? String(row.phone) : undefined,
    },
  }
}
