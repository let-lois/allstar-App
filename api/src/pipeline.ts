import { canInvite } from './invites'
import { canImport } from './import'
import { tokenFor } from './integrations'
import { baseFor, ghlFetch } from './ghl'
import { randomId } from './auth'
import { isLeadStatus, STATUS_WORDS, type LeadStatusCode } from './lead-status'
import {
  EMPTY_PIPELINE,
  effectiveStage,
  statusForStage,
  type PipelineConfig,
  type PipelineStage,
} from './pipeline-rules'
import type { Env, SessionUser } from './types'

/**
 * A company's own pipeline: the stages its leads move through.
 *
 * The app has nine statuses, and everything that counts (sales, reports, the
 * map's colours, the visit outcomes) is built on them. A company's CRM has
 * whatever stages it chose: AllStar's has sixteen, five of which mean "sold"
 * at different points of the install. So a stage is a name the company picks
 * that *behaves as* one status. Several stages may behave as the same status,
 * and a stage may also be where leads of other statuses land.
 *
 * Which stage a lead is in is never stored as a second truth that could drift
 * from its status. A lead keeps the stage someone chose for it only while its
 * status still fits that stage; otherwise it shows the stage its status lands
 * on. So every path that sets a status (a visit, the office's bulk change, the
 * CRM) keeps working untouched, and the stage follows. The rule is in
 * `pipeline-rules.ts`, shared with the phone.
 *
 * Admins edit the stages (Settings → Pipeline). Anyone signed in reads them:
 * a rep's phone shows a lead's stage.
 */

export const MAX_STAGES = 50
const NAME_MAX = 60
const GHL_ID_MAX = 100
const STAGE_ID = /^stg_[A-Za-z0-9_-]{4,40}$/

/** The company's stages and the stage each status lands on. Empty before migration 031 has run. */
export async function readPipeline(env: Env, clientId: string): Promise<PipelineConfig> {
  try {
    const [stages, overrides] = await env.DB.batch([
      env.DB.prepare(
        `SELECT id, name, behaves_as, position, hidden, ghl_stage_id, ghl_pipeline_id
           FROM pipeline_stages WHERE client_id = ?1 ORDER BY position, id`,
      ).bind(clientId),
      env.DB.prepare(`SELECT status, stage_id FROM pipeline_status_stages WHERE client_id = ?1`).bind(clientId),
    ])
    const list: PipelineStage[] = (stages.results as Record<string, unknown>[]).map((r) => ({
      id: String(r.id),
      name: String(r.name),
      behavesAs: String(r.behaves_as) as LeadStatusCode,
      position: Number(r.position),
      hidden: !!r.hidden,
      ghlStageId: r.ghl_stage_id ? String(r.ghl_stage_id) : undefined,
      ghlPipelineId: r.ghl_pipeline_id ? String(r.ghl_pipeline_id) : undefined,
    }))
    const known = new Set(list.map((s) => s.id))
    const stageForStatus: PipelineConfig['stageForStatus'] = {}
    for (const r of overrides.results as Array<{ status: string; stage_id: string }>) {
      if (isLeadStatus(r.status) && known.has(r.stage_id)) stageForStatus[r.status as LeadStatusCode] = r.stage_id
    }
    return { stages: list, stageForStatus }
  } catch {
    return EMPTY_PIPELINE
  }
}

/* --- saving ---------------------------------------------------------------- */

type SaveResult = { pipeline: PipelineConfig; leadsAffected: number } | { error: string; status: number }

/**
 * Replace the company's pipeline with the one sent, in one transaction.
 *
 * The whole list every time, in order: the editor is a list a person rearranges,
 * and a full replace has no partial state to reason about. A stage sent with
 * the id of one already saved is that stage, renamed or moved; one not sent is
 * deleted, and the leads someone had put in it go back to the stage their
 * status lands on. New stages arrive with an id the editor made, so the
 * status defaults in the same save can point at them.
 *
 * Every lead whose stage reads differently afterwards goes on the change feed,
 * so a company's agent moves its CRM opportunities to match.
 */
export async function savePipeline(env: Env, actor: SessionUser, body: unknown): Promise<SaveResult> {
  if (!canInvite(actor)) return { error: 'Only an admin can change the pipeline.', status: 403 }
  const parsed = parsePipeline(body)
  if ('error' in parsed) return { error: parsed.error, status: 400 }
  const next = parsed.pipeline
  const clientId = actor.clientId

  // An id is a key across every company. One that is another company's is not
  // this editor's to rename; refusing it beats quietly moving their stage.
  const ids = next.stages.map((s) => s.id)
  if (ids.length) {
    const taken = await env.DB.prepare(
      `SELECT id FROM pipeline_stages WHERE client_id != ?1 AND id IN (${ids.map((_, i) => `?${i + 2}`).join(',')}) LIMIT 1`,
    )
      .bind(clientId, ...ids)
      .first<{ id: string }>()
    if (taken) return { error: 'One of those stages belongs to a different account. Reload and try again.', status: 409 }
  }

  const before = await readPipeline(env, clientId)
  // Every kind of lead there is, by status and chosen stage: a few dozen rows
  // however many leads, and enough to tell which leads read differently after.
  const kinds = await env.DB.prepare(
    `SELECT status, stage_id FROM properties WHERE client_id = ?1 GROUP BY status, stage_id`,
  )
    .bind(clientId)
    .all<{ status: string; stage_id: string | null }>()

  const kept = new Set(ids)
  const gone = before.stages.filter((s) => !kept.has(s.id)).map((s) => s.id)
  const now = Date.now()
  const writes: D1PreparedStatement[] = []
  if (gone.length) {
    // The foreign key does this too; said here so it does not depend on it.
    writes.push(
      env.DB.prepare(
        `UPDATE properties SET stage_id = NULL WHERE client_id = ?1 AND stage_id IN (${gone.map((_, i) => `?${i + 2}`).join(',')})`,
      ).bind(clientId, ...gone),
    )
  }
  writes.push(env.DB.prepare(`DELETE FROM pipeline_status_stages WHERE client_id = ?1`).bind(clientId))
  writes.push(
    ids.length
      ? env.DB.prepare(
          `DELETE FROM pipeline_stages WHERE client_id = ?1 AND id NOT IN (${ids.map((_, i) => `?${i + 2}`).join(',')})`,
        ).bind(clientId, ...ids)
      : env.DB.prepare(`DELETE FROM pipeline_stages WHERE client_id = ?1`).bind(clientId),
  )
  // Two stages swapping their GoHighLevel ids would trip the unique index
  // half-way through; cleared first, every stage then writes its own.
  writes.push(env.DB.prepare(`UPDATE pipeline_stages SET ghl_stage_id = NULL WHERE client_id = ?1`).bind(clientId))
  for (const s of next.stages) {
    writes.push(
      env.DB.prepare(
        `INSERT INTO pipeline_stages
           (id, client_id, name, behaves_as, position, hidden, ghl_stage_id, ghl_pipeline_id, created_at, updated_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?9)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name, behaves_as = excluded.behaves_as, position = excluded.position,
           hidden = excluded.hidden, ghl_stage_id = excluded.ghl_stage_id,
           ghl_pipeline_id = excluded.ghl_pipeline_id, updated_at = excluded.updated_at
         WHERE pipeline_stages.client_id = excluded.client_id`,
      ).bind(s.id, clientId, s.name, s.behavesAs, s.position, s.hidden ? 1 : 0, s.ghlStageId ?? null, s.ghlPipelineId ?? null, now),
    )
  }
  for (const [status, stageId] of Object.entries(next.stageForStatus)) {
    writes.push(
      env.DB.prepare(`INSERT INTO pipeline_status_stages (client_id, status, stage_id) VALUES (?1,?2,?3)`).bind(
        clientId,
        status,
        stageId,
      ),
    )
  }
  await env.DB.batch(writes)

  /*
    The change feed. A lead reads differently if the stage it shows is another
    stage, or the same one renamed, re-pointed at another CRM stage or made to
    behave as another status. Worked out per kind of lead, then written for
    each kind in one statement. A lead whose chosen stage was deleted now
    has none; its kind is recorded with the leads that never had one, which
    may put a few unchanged leads on the feed. The feed says "look again",
    never "this changed", so that is harmless.
  */
  const sig = (s: PipelineStage | undefined) =>
    s ? [s.id, s.name, s.ghlStageId ?? '', s.ghlPipelineId ?? '', s.behavesAs].join('\u0000') : ''
  const goneSet = new Set(gone)
  const record = new Map<string, { status: string; stageId: string | null }>()
  for (const k of kinds.results ?? []) {
    if (!isLeadStatus(k.status)) continue
    const status = k.status as LeadStatusCode
    const was = sig(effectiveStage(before, { status, stageId: k.stage_id }))
    const stageNow = k.stage_id && !goneSet.has(k.stage_id) ? k.stage_id : null
    const is = sig(effectiveStage(next, { status, stageId: stageNow }))
    if (was !== is) record.set(`${status}\u0000${stageNow ?? ''}`, { status, stageId: stageNow })
  }
  let leadsAffected = 0
  if (record.size) {
    try {
      const results = await env.DB.batch(
        [...record.values()].map(({ status, stageId }) =>
          env.DB.prepare(
            `INSERT OR REPLACE INTO lead_changes (client_id, property_id, at)
             SELECT client_id, id, ?3 FROM properties WHERE client_id = ?1 AND status = ?2 AND stage_id IS ?4`,
          ).bind(clientId, status, Date.now(), stageId),
        ),
      )
      leadsAffected = results.reduce((n, r) => n + Number(r.meta?.changes ?? 0), 0)
    } catch (err) {
      // Never fails the save, which has happened: same rule as every feed write.
      console.error('pipeline: lead changes not recorded', { clientId, error: err instanceof Error ? err.message : String(err) })
    }
  }

  return { pipeline: await readPipeline(env, clientId), leadsAffected }
}

/** The editor's list, checked. Positions are the order sent. */
export function parsePipeline(body: unknown): { pipeline: PipelineConfig } | { error: string } {
  const b = (body ?? {}) as Record<string, unknown>
  if (!Array.isArray(b.stages)) return { error: 'Send stages: a list, in order.' }
  if (b.stages.length > MAX_STAGES) return { error: `A pipeline can have at most ${MAX_STAGES} stages.` }
  const stages: PipelineStage[] = []
  const names = new Set<string>()
  const ids = new Set<string>()
  const ghlIds = new Set<string>()
  for (const [i, raw] of b.stages.entries()) {
    if (!raw || typeof raw !== 'object') return { error: `Stage ${i + 1} is not a stage.` }
    const r = raw as Record<string, unknown>
    const id = r.id === undefined || r.id === null || r.id === '' ? `stg_${randomId(9)}` : r.id
    if (typeof id !== 'string' || !STAGE_ID.test(id)) return { error: `Stage ${i + 1} has an id this app did not make.` }
    if (ids.has(id)) return { error: `Stage ${i + 1} is listed twice.` }
    ids.add(id)
    const name = typeof r.name === 'string' ? r.name.trim().replace(/\s+/g, ' ') : ''
    if (!name) return { error: `Stage ${i + 1} needs a name.` }
    if (name.length > NAME_MAX) return { error: `"${name.slice(0, 20)}…" is longer than ${NAME_MAX} characters.` }
    if (names.has(name.toLowerCase())) return { error: `Two stages are called "${name}".` }
    names.add(name.toLowerCase())
    if (typeof r.behavesAs !== 'string' || !isLeadStatus(r.behavesAs)) {
      return { error: `"${name}" must behave as one of: ${Object.keys(STATUS_WORDS).join(', ')}.` }
    }
    if (r.hidden !== undefined && typeof r.hidden !== 'boolean') return { error: `"${name}": hidden must be true or false.` }
    const ghlStageId = optionalId(r.ghlStageId)
    const ghlPipelineId = optionalId(r.ghlPipelineId)
    if (ghlStageId instanceof Error || ghlPipelineId instanceof Error) {
      return { error: `"${name}": a GoHighLevel id is text of at most ${GHL_ID_MAX} characters.` }
    }
    if (ghlStageId) {
      if (ghlIds.has(ghlStageId)) return { error: `Two stages point at the same GoHighLevel stage (${ghlStageId}).` }
      ghlIds.add(ghlStageId)
    }
    stages.push({
      id,
      name,
      behavesAs: r.behavesAs as LeadStatusCode,
      position: i,
      hidden: r.hidden === true,
      ghlStageId,
      ghlPipelineId,
    })
  }
  const stageForStatus: PipelineConfig['stageForStatus'] = {}
  const sfs = b.stageForStatus
  if (sfs !== undefined && sfs !== null) {
    if (typeof sfs !== 'object' || Array.isArray(sfs)) return { error: 'stageForStatus must map a status to a stage id.' }
    for (const [status, stageId] of Object.entries(sfs as Record<string, unknown>)) {
      if (!isLeadStatus(status)) return { error: `"${status}" is not a lead status.` }
      if (stageId === null || stageId === undefined || stageId === '') continue
      if (typeof stageId !== 'string' || !ids.has(stageId)) return { error: `The stage for ${STATUS_WORDS[status] ?? status} is not in the list.` }
      stageForStatus[status as LeadStatusCode] = stageId
    }
  }
  return { pipeline: { stages, stageForStatus } }
}

function optionalId(v: unknown): string | undefined | Error {
  if (v === undefined || v === null || v === '') return undefined
  if (typeof v !== 'string') return new Error()
  const t = v.trim()
  if (!t) return undefined
  return t.length > GHL_ID_MAX ? new Error() : t
}

/* --- one lead's stage ------------------------------------------------------ */

export interface StageMove {
  /** The stage to store on the lead: null for "whatever its status lands on". */
  stageId: string | null
  /** The status the lead ends with. The same as now unless the stage needs another. */
  status: LeadStatusCode
}

/**
 * Where a lead ends up when someone puts it in a stage.
 *
 * Its status stays if it already fits the stage (a Working lead moved to a
 * "Contacted" stage that Working leads land on stays Working); otherwise it
 * becomes the status the stage behaves as. `null` takes the choice away, and
 * changes no status. Whether a Do Not Contact may be lifted is the caller's.
 */
export function stageMove(cfg: PipelineConfig, current: LeadStatusCode, stage: PipelineStage | null): StageMove {
  if (!stage) return { stageId: null, status: current }
  return { stageId: stage.id, status: statusForStage(cfg, stage, current) }
}

/** A stage of this company by our id or by its GoHighLevel stage id. */
export function findStage(cfg: PipelineConfig, ref: { id?: string; ghlStageId?: string }): PipelineStage | undefined {
  if (ref.id) return cfg.stages.find((s) => s.id === ref.id)
  if (ref.ghlStageId) return cfg.stages.find((s) => s.ghlStageId === ref.ghlStageId)
  return undefined
}

/** For an activity line: "Install Delayed". */
export function stageLabel(cfg: PipelineConfig, status: LeadStatusCode, stageId: string | null | undefined): string {
  return effectiveStage(cfg, { status, stageId })?.name ?? STATUS_WORDS[status] ?? status
}

/** Who may put a lead in a stage by hand: the office. A rep's door outcomes set status. */
export function canSetStage(user: SessionUser): boolean {
  return canImport(user)
}


/* --- the company's CRM pipelines, to start the editor from ------------------ */

export interface GhlPipeline {
  id: string
  name: string
  stages: Array<{ id: string; name: string }>
}

/**
 * The pipelines in the company's GoHighLevel, read live with their own token.
 *
 * Nothing is saved: the editor fills itself from this and the admin decides
 * what each stage behaves as before saving. Admin only, like the token.
 */
export async function ghlPipelines(
  env: Env,
  actor: SessionUser,
): Promise<{ pipelines: GhlPipeline[] } | { error: string; status: number }> {
  if (!canInvite(actor)) return { error: 'Only an admin can load stages from GoHighLevel.', status: 403 }
  const creds = await tokenFor(env, actor.clientId)
  if (!creds) return { error: 'GoHighLevel is not connected. Connect it in Settings → Integrations first.', status: 409 }
  const res = await ghlFetch<{ pipelines?: Array<Record<string, unknown>> }>(creds.token, '/opportunities/pipelines', {
    query: { locationId: creds.locationId },
    base: baseFor(env),
  })
  if (!res.ok) return { error: res.error ?? 'GoHighLevel did not answer.', status: 502 }
  const pipelines = (res.data?.pipelines ?? []).slice(0, 50).map((p) => ({
    id: String(p.id ?? ''),
    name: String(p.name ?? 'Pipeline'),
    stages: (Array.isArray(p.stages) ? (p.stages as Array<Record<string, unknown>>) : [])
      .slice()
      .sort((a, b) => Number(a.position ?? 0) - Number(b.position ?? 0))
      .slice(0, MAX_STAGES)
      .map((s) => ({ id: String(s.id ?? ''), name: String(s.name ?? '').slice(0, NAME_MAX) }))
      .filter((s) => s.id && s.name),
  }))
  return { pipelines: pipelines.filter((p) => p.id) }
}
