import { authenticateAgent } from './agent-keys'
import { listPlans } from './deals'
import { latestSeq, readChanges } from './lead-changes'
import { leadSnapshots } from './lead-snapshot'
import { LEAD_STATUSES, STATUS_WORDS } from './lead-status'
import { OUTCOME_TO_STATUS } from './mutations'
import { parseUpsert, upsertLead, type UpsertResult } from './lead-sync'
import { readGhlConfig, setGhlSettings } from './integrations'
import { readPipeline } from './pipeline'
import { defaultStageFor } from './pipeline-rules'
import type { Env } from './types'

/**
 * The agent API: `/api/agent/v1/…`, for a company's own software.
 *
 * For AllStar that is the AI assistant that runs their GoHighLevel. It reads
 * what reps did (the change feed), and writes back what the office did in the
 * CRM (the upsert). The full contract, with payloads, is docs/AGENT_API.md —
 * anything that changes here changes there in the same commit.
 *
 * Above the session boundary in index.ts because the caller has no login; the
 * key is the credential, and `authenticateAgent` is the first thing every
 * request meets. The company is the key's, never the request's.
 *
 * No CORS headers, on purpose. This is server-to-server; a browser has no
 * business calling it, and a key pasted into a web page is a key to revoke.
 */

const MAX_BODY_BYTES = 256 * 1024
/** Per upsert call. Each new lead may geocode, and a Worker's outbound calls are capped. */
const MAX_BATCH = 25

const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
const reply = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { ...headers, ...extra } })
const fail = (status: number, code: string, error: string, extra: Record<string, string> = {}) =>
  reply({ error, code }, status, extra)

const LEAD_PATH = /^leads\/([A-Za-z0-9_-]{1,100})$/

export async function handleAgentRequest(env: Env, req: Request, route: string, url: URL): Promise<Response> {
  const auth = await authenticateAgent(env, req)
  if (!auth.ok) {
    return fail(auth.status, auth.status === 429 ? 'rate_limited' : 'unauthorized', auth.error, {
      ...(auth.retryAfter ? { 'retry-after': String(auth.retryAfter) } : {}),
      ...(auth.status === 401 ? { 'www-authenticate': 'Bearer' } : {}),
    })
  }
  const clientId = auth.actor.clientId

  try {
    /* --- who am I ------------------------------------------------------- */
    if (route === 'me' && req.method === 'GET') {
      return reply({
        company: auth.actor.clientName,
        key: auth.keyName,
        acting_as: { name: auth.actor.name, email: auth.actor.email },
        feed_position: await latestSeq(env, clientId),
      })
    }

    /* --- the vocabulary: statuses, outcomes, plans ---------------------- */
    if (route === 'meta' && req.method === 'GET') {
      const [plans, pipeline] = await Promise.all([listPlans(env, clientId), readPipeline(env, clientId)])
      return reply({
        statuses: LEAD_STATUSES.map((s) => ({ code: s, label: STATUS_WORDS[s] })),
        outcomes: Object.entries(OUTCOME_TO_STATUS).map(([code, status]) => ({ code, sets_status: status ?? null })),
        plans: plans.map((p) => ({ id: p.id, name: p.name, value: p.value, active: p.active })),
        // The company's pipeline (Settings → Pipeline), in order, and the stage
        // each status lands on when nobody has chosen one.
        stages: pipeline.stages.map((st) => ({
          id: st.id,
          name: st.name,
          behaves_as: st.behavesAs,
          hidden: st.hidden,
          ghl_stage_id: st.ghlStageId ?? null,
          ghl_pipeline_id: st.ghlPipelineId ?? null,
        })),
        stage_for_status: Object.fromEntries(LEAD_STATUSES.map((s) => [s, defaultStageFor(pipeline, s)?.id ?? null])),
      })
    }

    /* --- the company's sync settings the agent may read and change -------- */
    if (route === 'settings' && (req.method === 'GET' || req.method === 'PATCH')) {
      if (req.method === 'PATCH') {
        const text = await req.text()
        if (text.length > 4096) return fail(413, 'too_large', 'Send at most 4 KB.')
        let body: Record<string, unknown>
        try {
          body = JSON.parse(text) as Record<string, unknown>
        } catch {
          return fail(400, 'bad_request', 'The body is not valid JSON.')
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) return fail(400, 'bad_request', 'Send a JSON object.')
        const known = ['built_in_contact_push']
        const unknown = Object.keys(body).filter((k) => !known.includes(k))
        if (unknown.length) return fail(400, 'bad_request', `Unknown setting: ${unknown.join(', ')}. Settable: ${known.join(', ')}.`)
        if ('built_in_contact_push' in body) {
          const set = await setGhlSettings(env, auth.actor, { pushContacts: body.built_in_contact_push })
          if (!set.ok) return fail(set.status === 404 ? 409 : set.status, set.status === 404 ? 'not_connected' : 'bad_request', set.error)
        }
      }
      const connected = await env.DB.prepare(
        `SELECT 1 AS x FROM client_integrations WHERE client_id = ?1 AND provider = 'ghl'`,
      )
        .bind(clientId)
        .first()
      const { pushContacts } = await readGhlConfig(env, clientId)
      return reply({
        built_in_sync_connected: !!connected,
        built_in_contact_push: !!connected && pushContacts,
      })
    }

    /* --- the team, for matching CRM users by email ---------------------- */
    if (route === 'team' && req.method === 'GET') {
      const res = await env.DB.prepare(
        `SELECT name, email, role, active FROM users WHERE client_id = ?1 ORDER BY active DESC, name`,
      )
        .bind(clientId)
        .all<{ name: string; email: string; role: string; active: number }>()
      return reply({
        team: (res.results ?? []).map((u) => ({ name: u.name, email: u.email, role: u.role, active: Number(u.active) === 1 })),
      })
    }

    /* --- the change feed ------------------------------------------------- */
    if (route === 'changes' && req.method === 'GET') {
      const afterRaw = url.searchParams.get('after') ?? '0'
      // `after=latest`: start from now, without reading history.
      if (afterRaw === 'latest') {
        return reply({ changes: [], next_after: await latestSeq(env, clientId), has_more: false })
      }
      const after = Number(afterRaw)
      if (!Number.isInteger(after) || after < 0) return fail(400, 'bad_request', 'after must be a whole number, or "latest".')
      const limit = Number(url.searchParams.get('limit') ?? 50)
      const { rows, hasMore } = await readChanges(env, clientId, after, limit)
      const snaps = await leadSnapshots(env, clientId, rows.map((r) => r.propertyId))
      return reply({
        changes: rows.map((r) => {
          const lead = snaps.get(r.propertyId) ?? null
          return { seq: r.seq, lead_id: r.propertyId, changed_at: r.at, deleted: lead === null, lead }
        }),
        next_after: rows.length ? rows[rows.length - 1].seq : after,
        has_more: hasMore,
      })
    }

    /* --- leads by status, for a first backfill --------------------------- */
    if (route === 'leads' && req.method === 'GET') {
      const statuses = (url.searchParams.get('status') ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
      const bad = statuses.find((s) => !(LEAD_STATUSES as readonly string[]).includes(s))
      if (bad) return fail(400, 'bad_request', `Unknown status "${bad}".`)
      const limit = Math.max(1, Math.min(100, Math.floor(Number(url.searchParams.get('limit') ?? 50)) || 50))
      const afterId = url.searchParams.get('after_id') ?? ''
      const holes = statuses.map((_, n) => `?${n + 4}`).join(',')
      const res = await env.DB.prepare(
        `SELECT id FROM properties
          WHERE client_id = ?1 AND id > ?2 ${statuses.length ? `AND status IN (${holes})` : ''}
          ORDER BY id LIMIT ?3`,
      )
        .bind(clientId, afterId, limit + 1, ...statuses)
        .all<{ id: string }>()
      const ids = (res.results ?? []).map((r) => r.id)
      const page = ids.slice(0, limit)
      const snaps = await leadSnapshots(env, clientId, page)
      return reply({
        leads: page.map((id) => snaps.get(id)).filter(Boolean),
        next_after_id: page.length ? page[page.length - 1] : afterId || null,
        has_more: ids.length > limit,
      })
    }

    /* --- one lead -------------------------------------------------------- */
    {
      const one = LEAD_PATH.exec(route)
      if (one && one[1] !== 'upsert' && req.method === 'GET') {
        const snap = (await leadSnapshots(env, clientId, [one[1]])).get(one[1])
        // Another company's lead and no lead at all read the same.
        if (!snap) return fail(404, 'not_found', 'No such lead.')
        return reply({ lead: snap })
      }
    }

    /* --- writing back ---------------------------------------------------- */
    if (route === 'leads/upsert' && req.method === 'POST') {
      const declared = Number(req.headers.get('content-length') ?? 0)
      if (declared > MAX_BODY_BYTES) return fail(413, 'too_large', `Send at most ${MAX_BODY_BYTES / 1024} KB per request.`)
      const text = await req.text()
      if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) return fail(413, 'too_large', `Send at most ${MAX_BODY_BYTES / 1024} KB per request.`)
      let body: unknown
      try {
        body = JSON.parse(text)
      } catch {
        return fail(400, 'bad_request', 'The body is not valid JSON.')
      }
      const batch = body && typeof body === 'object' && Array.isArray((body as any).leads)
      const items: unknown[] = batch ? (body as any).leads : [body]
      if (items.length === 0) return fail(400, 'bad_request', 'No leads to apply.')
      if (items.length > MAX_BATCH) return fail(413, 'too_large', `Send at most ${MAX_BATCH} leads per request.`)

      const results: Array<UpsertResult & { lead?: unknown }> = []
      for (const item of items) {
        const parsed = parseUpsert(item, 'agent')
        if (!parsed.ok) {
          results.push({ result: 'invalid', lead_id: null, matched_by: null, changed: [], warnings: [], message: parsed.message })
          continue
        }
        try {
          results.push(await upsertLead(env, clientId, auth.actor, parsed.input, 'agent'))
        } catch (err) {
          // One lead's failure is that lead's answer, not the batch's.
          console.error('agent upsert failed', { clientId, error: err instanceof Error ? err.message : String(err) })
          results.push({ result: 'error', lead_id: null, matched_by: null, changed: [], warnings: [], message: 'Something went wrong applying this lead; part of it may have been applied. It is safe to send it again.' })
        }
      }
      const snaps = await leadSnapshots(env, clientId, results.map((r) => r.lead_id ?? '').filter(Boolean))
      const withLeads = results.map((r) => ({ ...r, lead: r.lead_id ? snaps.get(r.lead_id) ?? null : null }))
      return reply(batch ? { results: withLeads } : withLeads[0])
    }

    return fail(404, 'not_found', 'No such endpoint. See the Agent API document for the list.')
  } catch (err) {
    console.error('agent api failed', { route, error: err instanceof Error ? err.message : String(err) })
    return fail(500, 'server_error', 'Something went wrong on our side. It is safe to retry.')
  }
}
