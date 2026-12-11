import { bindChunks } from './d1'
import type { Env } from './types'

/**
 * The feed of lead changes a company's own software reads.
 *
 * ## What goes in it
 *
 * Every change a *person* makes to a lead in this app: an outcome at the door, a
 * status set by hand, an edit to the address or the homeowner, a note, a plan
 * or a sale value, an assignment from the office, an erasure. One row per lead,
 * replaced on each change, so a lead edited five times before the agent next
 * looks appears once — and what the agent reads is the lead as it is *now*, not
 * a replay of the five edits.
 *
 * ## What does not, and why that matters
 *
 * Changes written by the agent API or by the inbound GoHighLevel webhook are
 * not recorded. Those came *from* the CRM; feeding them back out would have the
 * agent write them into the CRM again, which would come back in again — an echo
 * between two systems that each think the other changed something. Leaving them
 * out is the whole of the loop prevention on this side. (The agent still diffs
 * before it writes, so a missed edge cannot loop either; see docs/AGENT_API.md.)
 *
 * ## Why a sequence and not `updated_at`
 *
 * A cursor on a timestamp misses things. A request stamps `Date.now()` at its
 * start and commits a few hundred milliseconds later; a faster request that
 * started after it commits first, the agent polls in between, and its cursor
 * moves past the slow write's timestamp for good. `seq` is AUTOINCREMENT and
 * assigned when the row is written, after the change it describes — so the
 * order of the feed is the order changes became visible, and nothing can land
 * behind the cursor.
 *
 * ## Never fails the caller
 *
 * Recording is called from inside a rep's sync. A failure here is logged and
 * swallowed, for the same reason `queueForCrm` swallows: the rep's visit is the
 * product; the CRM's copy of it is a convenience for the office.
 */
export async function recordLeadChanges(
  env: Env,
  clientId: string,
  propertyIds: readonly string[],
): Promise<void> {
  const ids = [...new Set(propertyIds.filter(Boolean))]
  if (ids.length === 0) return
  const at = Date.now()
  try {
    for (const chunk of bindChunks(ids, 2)) {
      const rows = chunk.map((_, n) => `(?1, ?${n + 3}, ?2)`).join(',')
      // OR REPLACE deletes the lead's old row and inserts a new one, which
      // takes the next AUTOINCREMENT value: one row per lead, at the head of
      // the feed. Never a reused number, so a cursor cannot be overtaken.
      await env.DB.prepare(
        `INSERT OR REPLACE INTO lead_changes (client_id, property_id, at) VALUES ${rows}`,
      )
        .bind(clientId, at, ...chunk)
        .run()
    }
  } catch (err) {
    console.error('lead change not recorded', {
      clientId,
      leads: ids.length,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

/**
 * Every lead of a company that has this rep, or this plan — for a change made to
 * the rep or the plan rather than the lead (a rep switched off, a plan renamed,
 * repriced or deleted), which still changes what each of those leads reads as.
 * One statement, however many leads. Call it before a change that clears the
 * column, while the leads still carry it. Never throws, like the above.
 */
export async function recordLeadsWith(
  env: Env,
  clientId: string,
  column: 'assigned_rep_id' | 'plan_id',
  value: string,
): Promise<void> {
  try {
    await env.DB.prepare(
      `INSERT OR REPLACE INTO lead_changes (client_id, property_id, at)
       SELECT client_id, id, ?3 FROM properties WHERE client_id = ?1 AND ${column} = ?2`,
    )
      .bind(clientId, value, Date.now())
      .run()
  } catch (err) {
    console.error('lead changes not recorded', { clientId, column, error: err instanceof Error ? err.message : String(err) })
  }
}

export interface ChangeRow {
  seq: number
  propertyId: string
  at: number
}

/** The next page of the feed, oldest first. `limit` is clamped to 1–100. */
export async function readChanges(
  env: Env,
  clientId: string,
  after: number,
  limit: number,
): Promise<{ rows: ChangeRow[]; hasMore: boolean }> {
  const n = Math.max(1, Math.min(100, Math.floor(limit) || 50))
  const res = await env.DB.prepare(
    `SELECT seq, property_id, at FROM lead_changes
      WHERE client_id = ?1 AND seq > ?2
      ORDER BY seq
      LIMIT ?3`,
  )
    .bind(clientId, Math.max(0, Math.floor(after) || 0), n + 1)
    .all<{ seq: number; property_id: string; at: number }>()
  const all = (res.results ?? []).map((r) => ({ seq: Number(r.seq), propertyId: r.property_id, at: Number(r.at) }))
  return { rows: all.slice(0, n), hasMore: all.length > n }
}

/** The newest position in the feed: where an agent starting fresh may begin. */
export async function latestSeq(env: Env, clientId: string): Promise<number> {
  const row = await env.DB.prepare('SELECT MAX(seq) AS seq FROM lead_changes WHERE client_id = ?1')
    .bind(clientId)
    .first<{ seq: number | null }>()
  return Number(row?.seq ?? 0)
}
