import { bindChunks } from './d1'
import { STATUS_WORDS, isLeadStatus } from './lead-status'
import { readPipeline } from './pipeline'
import { effectiveStage } from './pipeline-rules'
import type { Env } from './types'

/**
 * A lead as the agent API describes it.
 *
 * One shape for every read — the change feed, a single lead, a search, and the
 * answer to a write — so the agent has one thing to parse and one thing to diff
 * against its CRM. Field names are snake_case and stable: this is a contract
 * with software somebody else wrote, and renaming a field breaks it silently on
 * their side. Add fields; never rename or repurpose one.
 *
 * Money is whole dollars, times are epoch milliseconds, and absent is `null`
 * rather than missing, so "we do not know" and "the field was dropped" never
 * look the same.
 */
export interface LeadSnapshot {
  lead_id: string
  status: string
  status_label: string
  /** The outcome code of the last visit — `interested`, `sold`, … — or null. */
  last_outcome: string | null
  last_visit_at: number | null
  next_action_at: number | null
  next_action_label: string | null
  /** The stage label the CRM last wrote back. Read-only in the app. */
  crm_stage: string | null
  /**
   * The company's pipeline stage this lead is in (Settings → Pipeline), or null
   * when the company has set none up or none fits its status. `ghl_stage_id`
   * is the GoHighLevel stage the company paired it with, if any.
   */
  stage: { id: string; name: string; behaves_as: string; ghl_stage_id: string | null; ghl_pipeline_id: string | null } | null
  dnc: boolean
  address: {
    address1: string
    city: string | null
    state: string | null
    zip: string | null
    lat: number | null
    lng: number | null
  }
  /** The primary contact, or null when the door has nobody's name on it yet. */
  contact: { name: string; first_name: string; last_name: string; phone: string | null; email: string | null } | null
  contacts: Array<{ name: string; phone: string | null; email: string | null; relationship: string | null; primary: boolean }>
  /** Who the lead belongs to. Null means unassigned — map it to your "No Rep" user. */
  rep: { name: string; email: string; active: boolean } | null
  plan: { id: string; name: string; value: number } | null
  /** What the lead is worth: the sale's value once won, otherwise the open estimate. */
  value: number | null
  /** The sale, once there is one. `cancelled` means it was won and then moved off Won. */
  sale: { status: string; value: number; plan_name: string | null; won_at: number; rep_email: string | null } | null
  tags: string[]
  /** The 25 most recent notes, newest first. `source: "crm"` marks notes your side wrote. */
  notes: Array<{ id: string; body: string; created_at: number; author_name: string | null; source: 'app' | 'crm' }>
  ghl: { contact_id: string | null; opportunity_id: string | null }
  updated_at: number
}

/** Notes the agent wrote carry ids made from its own ids; see lead-sync.ts. */
export const EXTERNAL_NOTE_PREFIX = 'n_ext_'

function splitName(name: string): { first: string; last: string } {
  const [first, ...rest] = name.trim().split(/\s+/)
  return { first: first ?? '', last: rest.join(' ') }
}

function tagsOf(text: string | null): string[] {
  if (!text) return []
  try {
    const v = JSON.parse(text)
    return Array.isArray(v) ? v.filter((t): t is string => typeof t === 'string') : []
  } catch {
    return []
  }
}

/**
 * Snapshots for these leads, keyed by id. A lead that does not exist in this
 * company is simply absent from the map — including one that belongs to another
 * company, which is indistinguishable from one that never existed.
 */
export async function leadSnapshots(
  env: Env,
  clientId: string,
  ids: readonly string[],
): Promise<Map<string, LeadSnapshot>> {
  const out = new Map<string, LeadSnapshot>()
  const wanted = [...new Set(ids.filter(Boolean))]
  if (wanted.length === 0) return out
  const pipeline = await readPipeline(env, clientId)

  for (const chunk of bindChunks(wanted, 1)) {
    const holes = chunk.map((_, n) => `?${n + 2}`).join(',')

    const props = await env.DB.prepare(
      `SELECT p.id, p.address1, p.city, p.state, p.zip, p.lat, p.lng, p.status, p.last_outcome,
              p.last_visit_at, p.next_action_at, p.next_action_label, p.crm_stage, p.stage_id, p.tags,
              p.opportunity_value,
              -- Not every change touches the lead row (a note, a sale value, a rep or
              -- plan edit), but each is recorded on the feed: the later of the two is
              -- when this lead last changed, which is what an agent resolves conflicts by.
              MAX(COALESCE(p.updated_at, 0), COALESCE(lc.at, 0)) AS updated_at,
              u.name AS rep_name, u.email AS rep_email, u.active AS rep_active,
              pl.id AS plan_id, pl.name AS plan_name, pl.value AS plan_value,
              d.status AS sale_status, d.value AS sale_value, d.plan_name AS sale_plan_name,
              d.won_at AS sale_won_at, du.email AS sale_rep_email
         FROM properties p
         LEFT JOIN users u  ON u.id = p.assigned_rep_id
         LEFT JOIN plans pl ON pl.id = p.plan_id
         LEFT JOIN deals d  ON d.id = 'deal_' || p.id AND d.client_id = p.client_id
         LEFT JOIN users du ON du.id = d.rep_id
         LEFT JOIN lead_changes lc ON lc.client_id = p.client_id AND lc.property_id = p.id
        WHERE p.client_id = ?1 AND p.id IN (${holes})`,
    )
      .bind(clientId, ...chunk)
      .all<Record<string, any>>()

    const contacts = await env.DB.prepare(
      `SELECT c.property_id, c.name, c.phone, c.email, c.relationship, c.is_primary
         FROM contacts c
         JOIN properties p ON p.id = c.property_id AND p.client_id = ?1
        WHERE c.property_id IN (${holes})
        ORDER BY c.is_primary DESC, c.id`,
    )
      .bind(clientId, ...chunk)
      .all<Record<string, any>>()

    const notes = await env.DB.prepare(
      `SELECT * FROM (
         SELECT n.id, n.property_id, n.body, n.created_at, u.name AS author_name,
                ROW_NUMBER() OVER (PARTITION BY n.property_id ORDER BY n.created_at DESC, n.id DESC) AS rn
           FROM notes n
           LEFT JOIN users u ON u.id = n.author_id
          WHERE n.client_id = ?1 AND n.property_id IN (${holes}) AND n.body != ''
       ) WHERE rn <= 25
       ORDER BY property_id, created_at DESC`,
    )
      .bind(clientId, ...chunk)
      .all<Record<string, any>>()

    const links = await env.DB.prepare(
      `SELECT kind, local_id, remote_id FROM integration_links
        WHERE client_id = ?1 AND provider = 'ghl' AND kind IN ('contact','opportunity')
          AND local_id IN (${holes})`,
    )
      .bind(clientId, ...chunk)
      .all<{ kind: string; local_id: string; remote_id: string }>()

    const contactsBy = new Map<string, Record<string, any>[]>()
    for (const c of contacts.results ?? []) {
      const list = contactsBy.get(c.property_id) ?? []
      list.push(c)
      contactsBy.set(c.property_id, list)
    }
    const notesBy = new Map<string, Record<string, any>[]>()
    for (const n of notes.results ?? []) {
      const list = notesBy.get(n.property_id) ?? []
      list.push(n)
      notesBy.set(n.property_id, list)
    }
    const linkBy = new Map<string, { contact: string | null; opportunity: string | null }>()
    for (const l of links.results ?? []) {
      const entry = linkBy.get(l.local_id) ?? { contact: null, opportunity: null }
      if (l.kind === 'contact') entry.contact = l.remote_id
      if (l.kind === 'opportunity') entry.opportunity = l.remote_id
      linkBy.set(l.local_id, entry)
    }

    for (const p of props.results ?? []) {
      const people = contactsBy.get(p.id) ?? []
      const primary = people[0]
      const placed = Number(p.lat) !== 0 || Number(p.lng) !== 0
      const saleWon = p.sale_status === 'won'
      const link = linkBy.get(p.id) ?? { contact: null, opportunity: null }
      const name = primary ? splitName(String(primary.name)) : null
      const stage = isLeadStatus(p.status) ? effectiveStage(pipeline, { status: p.status, stageId: p.stage_id }) : undefined

      out.set(p.id, {
        lead_id: p.id,
        status: p.status,
        status_label: STATUS_WORDS[p.status] ?? p.status,
        last_outcome: p.last_outcome ?? null,
        last_visit_at: p.last_visit_at ?? null,
        next_action_at: p.next_action_at ?? null,
        next_action_label: p.next_action_label ?? null,
        crm_stage: p.crm_stage ?? null,
        stage: stage
          ? {
              id: stage.id,
              name: stage.name,
              behaves_as: stage.behavesAs,
              ghl_stage_id: stage.ghlStageId ?? null,
              ghl_pipeline_id: stage.ghlPipelineId ?? null,
            }
          : null,
        dnc: p.status === 'dnc',
        address: {
          address1: p.address1,
          city: p.city ?? null,
          state: p.state ?? null,
          zip: p.zip ?? null,
          lat: placed ? Number(p.lat) : null,
          lng: placed ? Number(p.lng) : null,
        },
        contact: primary
          ? {
              name: String(primary.name),
              first_name: name!.first,
              last_name: name!.last,
              phone: primary.phone ?? null,
              email: primary.email ?? null,
            }
          : null,
        contacts: people.map((c) => ({
          name: String(c.name),
          phone: c.phone ?? null,
          email: c.email ?? null,
          relationship: c.relationship ?? null,
          primary: Number(c.is_primary) === 1,
        })),
        rep: p.rep_email
          ? { name: String(p.rep_name), email: String(p.rep_email), active: Number(p.rep_active) === 1 }
          : null,
        plan: p.plan_id ? { id: p.plan_id, name: p.plan_name, value: Number(p.plan_value) } : null,
        // Won: the sale's value. Open: the plan's price once one is chosen (the
        // price the sale will take), else the estimate — as deals.ts values it.
        value: saleWon
          ? Number(p.sale_value)
          : p.plan_id && p.plan_value != null
            ? Number(p.plan_value)
            : p.opportunity_value == null
              ? null
              : Number(p.opportunity_value),
        sale: p.sale_status
          ? {
              status: p.sale_status,
              value: Number(p.sale_value),
              plan_name: p.sale_plan_name ?? null,
              won_at: Number(p.sale_won_at),
              rep_email: p.sale_rep_email ?? null,
            }
          : null,
        tags: tagsOf(p.tags),
        notes: (notesBy.get(p.id) ?? []).map((n) => ({
          id: n.id,
          body: n.body,
          created_at: Number(n.created_at),
          author_name: n.author_name ?? null,
          source: String(n.id).startsWith(EXTERNAL_NOTE_PREFIX) ? 'crm' : 'app',
        })),
        ghl: { contact_id: link.contact, opportunity_id: link.opportunity },
        updated_at: Number(p.updated_at),
      })
    }
  }
  return out
}
