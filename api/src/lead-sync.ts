import { syncDealToStatus, updateDeal, setLeadPlan, dealIdFor } from './deals'
import { isErased } from './erase'
import { geocode, useCensusBase } from './geocode'
import { parseBoundary, polygonAreaSqMiles, territoryFor, type TerritoryShape } from './geo'
import { addressKey, propertyIdFor } from './import'
import { linkIds, localIdFor, remoteIdFor } from './integrations'
import { isLeadStatus, STATUS_WORDS, type LeadStatusCode } from './lead-status'
import { findStage, readPipeline, stageLabel, stageMove } from './pipeline'
import { effectiveStage } from './pipeline-rules'
import { EXTERNAL_NOTE_PREFIX } from './lead-snapshot'
import type { Env, SessionUser } from './types'

/**
 * Applying a lead update that came from the CRM side.
 *
 * Two callers: the agent API (a company's own software, holding a key, which
 * may change anything a manager may) and the inbound GoHighLevel webhook (a URL
 * secret, which may only add a lead and fill in what we do not already know).
 * One implementation, so a lead arriving by either door is matched the same
 * way — the duplicate pins AllStar saw came from the webhook matching on the
 * contact id alone.
 *
 * ## Matching, in order, and why it refuses to guess
 *
 *   1. `lead_id` — our id, which the agent has from the feed.
 *   2. `ghl_opportunity_id`, then `ghl_contact_id` — through the link table,
 *      once linked. For the agent, a link whose lead is at a different address
 *      than the one sent is refused: one contact can own several houses.
 *   3. The address — the door is the thing this app is about, so a contact at a
 *      house we already have is that house, whatever its CRM id.
 *   4. Phone or email — only when no address was sent. A landlord's number on
 *      ten houses must not merge ten doors into one.
 *
 * Anything that matches more than one lead, or where two of those disagree, is
 * answered with the candidates and changes nothing. A wrong merge into a
 * customer's data is silent and costly to unpick; a refusal is one more call.
 *
 * ## What it never does
 *
 *   - Change a lead's street address. The door is the door.
 *   - Lift a Do Not Contact, unless the agent asks in so many words.
 *   - Record its own writes on the change feed, or queue them for the built-in
 *     CRM push. Both would send the CRM's own change back to it.
 *   - Re-create an address the company erased.
 *   - From the webhook: change status, sales, value, plan or notes, or move or
 *     unassign a rep. It adds leads and fills blanks; a new house whose phone
 *     or email is on another lead is added with a `same_person` warning, since
 *     GoHighLevel never retries a webhook that was answered.
 */

export type SyncSource = 'agent' | 'webhook'

export interface UpsertNote {
  id: string
  body: string
  created_at?: number
}

export interface LeadUpsertInput {
  lead_id?: string
  ghl_contact_id?: string
  ghl_opportunity_id?: string
  name?: string
  first_name?: string
  last_name?: string
  phone?: string
  email?: string
  address1?: string
  city?: string
  state?: string
  zip?: string
  /** Present-and-null (or "") unassigns. Absent leaves the rep alone. */
  rep_email?: string | null
  status?: string
  /** One of the company's stages, by our id; null hands the lead back to its status's stage. */
  stage_id?: string | null
  /** One of the company's stages, by the GoHighLevel stage id paired with it in Settings → Pipeline. */
  ghl_stage_id?: string
  crm_stage?: string | null
  plan?: string | null
  value?: number | null
  notes?: UpsertNote[]
  allow_dnc_lift?: boolean
  contact_mode?: 'fill' | 'replace'
  /** When the address is new but the phone or email belongs to another lead: create anyway. */
  force_create?: boolean
  /** Point the lead's CRM links at the ids sent, even if it is linked to others. */
  relink?: boolean
  dry_run?: boolean
}

export type UpsertOutcome =
  | 'created'
  | 'updated'
  | 'unchanged'
  | 'not_found'
  | 'ambiguous'
  | 'conflict'
  | 'blocked'
  | 'invalid'
  /** We failed part-way. Every step sets a target value, so sending it again is safe. */
  | 'error'

export interface UpsertResult {
  result: UpsertOutcome
  lead_id: string | null
  matched_by: 'lead_id' | 'ghl_opportunity_id' | 'ghl_contact_id' | 'address' | 'phone' | 'email' | null
  changed: string[]
  warnings: string[]
  message?: string
  candidates?: string[]
  placed?: boolean
  dry_run?: boolean
}

/* --- input -------------------------------------------------------------- */

const LIMITS = {
  id: 100,
  name: 120,
  phone: 40,
  email: 200,
  address1: 200,
  city: 80,
  state: 40,
  zip: 20,
  crm_stage: 100,
  plan: 100,
  noteBody: 4000,
} as const
const MAX_NOTES = 20
const MAX_VALUE = 10_000_000

type Parsed = { ok: true; input: LeadUpsertInput } | { ok: false; message: string }

function str(v: unknown, max: number, field: string): string | undefined | Error {
  if (v === undefined || v === null) return undefined
  if (typeof v === 'number' && Number.isFinite(v) && (field === 'phone' || field === 'zip')) v = String(v)
  if (typeof v !== 'string') return new Error(`${field} must be a string`)
  const t = v.trim()
  if (t.length > max) return new Error(`${field} is longer than ${max} characters`)
  return t || undefined
}

/**
 * Strictly typed, bounded, and closed: a field this does not name is ignored,
 * and a field it does name with the wrong type is an error rather than a guess.
 * The webhook is narrower than the agent — see the `source` checks.
 */
export function parseUpsert(raw: unknown, source: SyncSource): Parsed {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, message: 'Each lead must be a JSON object.' }
  const b = raw as Record<string, unknown>
  const out: LeadUpsertInput = {}

  const fields: Array<[keyof LeadUpsertInput, number]> = [
    ['lead_id', LIMITS.id],
    ['ghl_contact_id', LIMITS.id],
    ['ghl_opportunity_id', LIMITS.id],
    ['name', LIMITS.name],
    ['first_name', LIMITS.name],
    ['last_name', LIMITS.name],
    ['phone', LIMITS.phone],
    ['email', LIMITS.email],
    ['address1', LIMITS.address1],
    ['city', LIMITS.city],
    ['state', LIMITS.state],
    ['zip', LIMITS.zip],
  ]
  for (const [field, max] of fields) {
    const v = str(b[field], max, field)
    if (v instanceof Error) return { ok: false, message: v.message }
    if (v !== undefined) (out as Record<string, unknown>)[field] = v
  }

  // Present-and-empty means "unassign"; absent means "leave alone".
  if ('rep_email' in b) {
    if (b.rep_email === null || b.rep_email === '') out.rep_email = null
    else {
      const v = str(b.rep_email, LIMITS.email, 'rep_email')
      if (v instanceof Error) return { ok: false, message: v.message }
      out.rep_email = v ?? null
    }
  }

  if ('crm_stage' in b) {
    if (b.crm_stage === null || b.crm_stage === '') out.crm_stage = null
    else {
      const v = str(b.crm_stage, LIMITS.crm_stage, 'crm_stage')
      if (v instanceof Error) return { ok: false, message: v.message }
      out.crm_stage = v ?? null
    }
  }

  if (source === 'agent') {
    if (b.status !== undefined) {
      if (!isLeadStatus(b.status)) {
        return { ok: false, message: `status must be one of: ${Object.keys(STATUS_WORDS).join(', ')}` }
      }
      out.status = b.status
    }
    if ('stage_id' in b) {
      if (b.stage_id === null || b.stage_id === '') out.stage_id = null
      else {
        const v = str(b.stage_id, LIMITS.id, 'stage_id')
        if (v instanceof Error) return { ok: false, message: v.message }
        out.stage_id = v ?? null
      }
    }
    if (b.ghl_stage_id !== undefined && b.ghl_stage_id !== null && b.ghl_stage_id !== '') {
      const v = str(b.ghl_stage_id, LIMITS.id, 'ghl_stage_id')
      if (v instanceof Error) return { ok: false, message: v.message }
      if (v) out.ghl_stage_id = v
    }
    if (out.stage_id !== undefined && out.ghl_stage_id !== undefined) {
      return { ok: false, message: 'send stage_id or ghl_stage_id, not both' }
    }
    if (out.status !== undefined && (out.stage_id !== undefined || out.ghl_stage_id !== undefined)) {
      return { ok: false, message: 'send a stage or a status, not both: the stage decides the status (see stages in /meta)' }
    }
    if ('plan' in b) {
      if (b.plan === null || b.plan === '') out.plan = null
      else {
        const v = str(b.plan, LIMITS.plan, 'plan')
        if (v instanceof Error) return { ok: false, message: v.message }
        out.plan = v ?? null
      }
    }
    if ('value' in b) {
      if (b.value === null) out.value = null
      else if (typeof b.value !== 'number' || !Number.isFinite(b.value) || b.value < 0 || b.value > MAX_VALUE) {
        return { ok: false, message: `value must be a number of dollars between 0 and ${MAX_VALUE}` }
      } else out.value = Math.round(b.value)
    }
    if (b.notes !== undefined) {
      if (!Array.isArray(b.notes)) return { ok: false, message: 'notes must be a list' }
      if (b.notes.length > MAX_NOTES) return { ok: false, message: `send at most ${MAX_NOTES} notes per lead` }
      const notes: UpsertNote[] = []
      for (const n of b.notes) {
        if (!n || typeof n !== 'object') return { ok: false, message: 'each note must be an object with id and body' }
        const id = str((n as any).id, LIMITS.id, 'note id')
        const body = str((n as any).body, LIMITS.noteBody, 'note body')
        if (id instanceof Error) return { ok: false, message: id.message }
        if (body instanceof Error) return { ok: false, message: body.message }
        if (!id || !body) return { ok: false, message: 'each note needs an id (yours, stable) and a body' }
        const at = (n as any).created_at
        notes.push({ id, body, created_at: typeof at === 'number' && Number.isFinite(at) && at > 0 ? Math.floor(at) : undefined })
      }
      out.notes = notes
    }
    for (const flag of ['allow_dnc_lift', 'force_create', 'relink', 'dry_run'] as const) {
      if (b[flag] !== undefined) {
        if (typeof b[flag] !== 'boolean') return { ok: false, message: `${flag} must be true or false` }
        out[flag] = b[flag] as boolean
      }
    }
    if (b.contact_mode !== undefined) {
      if (b.contact_mode !== 'fill' && b.contact_mode !== 'replace') {
        return { ok: false, message: 'contact_mode must be "fill" or "replace"' }
      }
      out.contact_mode = b.contact_mode
    }
  }

  if (out.email && !/^[^\s@]+@[^\s@]+$/.test(out.email)) return { ok: false, message: 'email does not look like an email address' }
  if (typeof out.rep_email === 'string' && !/^[^\s@]+@[^\s@]+$/.test(out.rep_email)) {
    return { ok: false, message: 'rep_email does not look like an email address' }
  }
  return { ok: true, input: out }
}

/* --- matching ----------------------------------------------------------- */

/** Ten digits, US-style, so "+1 (512) 555-0199" and "512.555.0199" agree. */
export function phoneKey(phone: string | null | undefined): string | null {
  const digits = (phone ?? '').replace(/\D/g, '')
  if (digits.length < 7) return null
  return digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits.slice(-10)
}

const streetKey = (address1: string) => addressKey({ ref: '', address1 })
const zip5 = (zip: string | null | undefined) => (zip ?? '').replace(/\D/g, '').slice(0, 5)

/**
 * Leads at this address. Same street line once normalised ("Street" and "St"
 * agree, so do "N" and "North"), and, where both sides know it, the same ZIP —
 * or failing a ZIP, the same city. A different unit is a different door.
 */
async function leadsAtAddress(
  env: Env,
  clientId: string,
  a: { address1: string; city?: string; zip?: string },
): Promise<{ same: string[]; unsure: string[] }> {
  const key = streetKey(a.address1)
  if (!key) return { same: [], unsure: [] }
  const house = /^\s*(\d+[a-z]?)\b/i.exec(a.address1)?.[1]
  const res = house
    ? await env.DB.prepare(
        `SELECT id, address1, city, zip FROM properties
          WHERE client_id = ?1 AND (address1 LIKE ?2 OR address1 = ?3) LIMIT 1000`,
      )
        .bind(clientId, `${house} %`, house)
        .all<{ id: string; address1: string; city: string | null; zip: string | null }>()
    : await env.DB.prepare(
        `SELECT id, address1, city, zip FROM properties WHERE client_id = ?1 AND lower(address1) = lower(?2) LIMIT 200`,
      )
        .bind(clientId, a.address1)
        .all<{ id: string; address1: string; city: string | null; zip: string | null }>()

  const wantZip = zip5(a.zip)
  const wantCity = (a.city ?? '').trim().toLowerCase()
  const same: string[] = []
  const unsure: string[] = []
  for (const r of res.results ?? []) {
    if (streetKey(r.address1) !== key) continue
    const z = zip5(r.zip)
    const c = (r.city ?? '').trim().toLowerCase()
    if (wantZip && z) {
      if (wantZip === z) same.push(r.id)
    } else if (wantCity && c) {
      if (wantCity === c) same.push(r.id)
    } else if ((wantZip || wantCity) && (z || c)) {
      // A ZIP on one side and only a city on the other: same street, maybe
      // another town. Not a match, and not safely a new house either.
      unsure.push(r.id)
    } else {
      same.push(r.id)
    }
  }
  return { same, unsure }
}

async function leadsByPhoneOrEmail(
  env: Env,
  clientId: string,
  phone?: string,
  email?: string,
): Promise<{ ids: string[]; by: 'phone' | 'email' | null }> {
  const ids = new Set<string>()
  let by: 'phone' | 'email' | null = null
  const p = phoneKey(phone)
  if (p) {
    // Stripped of the usual punctuation in SQL, compared on the last ten digits.
    const res = await env.DB.prepare(
      `SELECT DISTINCT c.property_id AS id FROM contacts c
         JOIN properties pr ON pr.id = c.property_id AND pr.client_id = ?1
        WHERE c.phone IS NOT NULL
          AND substr(replace(replace(replace(replace(replace(replace(c.phone,'-',''),' ',''),'(',''),')',''),'.',''),'+',''), -10) = ?2
        LIMIT 20`,
    )
      .bind(clientId, p)
      .all<{ id: string }>()
    for (const r of res.results ?? []) ids.add(r.id)
    if (ids.size) by = 'phone'
  }
  if (email) {
    const res = await env.DB.prepare(
      `SELECT DISTINCT c.property_id AS id FROM contacts c
         JOIN properties pr ON pr.id = c.property_id AND pr.client_id = ?1
        WHERE lower(trim(c.email)) = lower(?2)
        LIMIT 20`,
    )
      .bind(clientId, email)
      .all<{ id: string }>()
    const before = ids.size
    for (const r of res.results ?? []) ids.add(r.id)
    if (!by && ids.size > before) by = 'email'
  }
  return { ids: [...ids], by }
}

type Match =
  | { kind: 'found'; id: string; by: UpsertResult['matched_by'] }
  | { kind: 'none'; warning?: string }
  | { kind: 'refuse'; result: UpsertResult }

/**
 * Which lead a CRM record is, in order: our id, their opportunity (one per
 * house), their contact, the address, then phone or email.
 *
 * A link is not trusted over an address that says otherwise. One GoHighLevel
 * contact can own several houses (a landlord, a family that moved), so a
 * contact id with a *different* house's address is a question, not a match —
 * answering it by link would put one house's sale on another.
 */
async function match(env: Env, clientId: string, input: LeadUpsertInput, source: SyncSource): Promise<Match> {
  const refuse = (result: UpsertOutcome, message: string, candidates?: string[]): Match => ({
    kind: 'refuse',
    result: { result, lead_id: null, matched_by: null, changed: [], warnings: [], message, candidates },
  })
  const alive = async (id: string | null) =>
    id
      ? !!(await env.DB.prepare('SELECT id FROM properties WHERE id = ?1 AND client_id = ?2').bind(id, clientId).first())
      : false

  let byId: string | null = null
  if (input.lead_id) {
    if (!(await alive(input.lead_id))) return refuse('not_found', 'No lead with that lead_id in this company.')
    byId = input.lead_id
  }

  // A link to a lead that has since been erased is not a match.
  const oppLink = input.ghl_opportunity_id ? await localIdFor(env, clientId, 'opportunity', input.ghl_opportunity_id) : null
  const byOpp = (await alive(oppLink)) ? oppLink : null
  const contactLink = input.ghl_contact_id ? await localIdFor(env, clientId, 'contact', input.ghl_contact_id) : null
  const byContact = (await alive(contactLink)) ? contactLink : null

  for (const [name, linked] of [
    ['ghl_opportunity_id', byOpp],
    ['ghl_contact_id', byContact],
  ] as const) {
    if (byId && linked && linked !== byId && !input.relink) {
      return refuse('conflict', `That ${name} is linked to a different lead. Send relink: true to move the link.`, [linked])
    }
  }
  if (byId) return { kind: 'found', id: byId, by: 'lead_id' }

  const at = input.address1
    ? await leadsAtAddress(env, clientId, { address1: input.address1, city: input.city, zip: input.zip })
    : null
  const here = at ? at.same : null

  // The opportunity is per house; the contact is per person. A link is taken
  // when no address was sent, or when the linked lead is at it (a link also
  // settles a same-street lead the address alone was unsure of).
  for (const [by, linked] of [
    ['ghl_opportunity_id', byOpp],
    ['ghl_contact_id', byContact],
  ] as const) {
    if (!linked) continue
    if (at === null || at.same.includes(linked) || at.unsure.includes(linked)) return { kind: 'found', id: linked, by }
    // The webhook has nobody to ask: a contact sent with another house's
    // address is matched by that address instead, which adds the house if it
    // is new, and never fills one house's blanks with another's.
    if (source === 'webhook') continue
    if (here!.length > 0) {
      return refuse(
        'conflict',
        `That ${by} is linked to a lead at a different address than the one sent. Send lead_id to say which lead, or relink: true with lead_id to move the link.`,
        [linked, ...here!].slice(0, 10),
      )
    }
    if (by === 'ghl_opportunity_id' || !input.force_create) {
      return refuse(
        'ambiguous',
        `That ${by} is linked to a lead at a different address, and there is no lead at the address sent. ` +
          (by === 'ghl_opportunity_id'
            ? 'Send lead_id to update the linked lead.'
            : 'Send lead_id to update the linked lead, or force_create: true to add a new lead at this address.'),
        [linked],
      )
    }
    // force_create with a contact that owns another house: a new house it is.
    break
  }

  if (here) {
    if (here.length === 1) return { kind: 'found', id: here[0], by: 'address' }
    if (here.length > 1) {
      return refuse('ambiguous', 'More than one lead is at that address. Send lead_id to say which.', here.slice(0, 10))
    }
    if (at!.unsure.length && !input.force_create) {
      return refuse(
        'ambiguous',
        'A lead on the same street line has a city where you sent a ZIP (or the other way round), so it may be another town. ' +
          'Send lead_id if it is that lead, or the city and ZIP, or force_create: true to add a new lead.',
        at!.unsure.slice(0, 10),
      )
    }
    // A new address — unless the person on it is already somebody else's lead.
    if (!input.force_create) {
      const people = await leadsByPhoneOrEmail(env, clientId, input.phone, input.email)
      if (people.ids.length) {
        // The webhook has nobody to ask and GoHighLevel never retries a 200, so
        // it adds the house and says so: a second house is the common case.
        if (source === 'webhook') {
          return { kind: 'none', warning: `same_person: its ${people.by} is also on lead ${people.ids[0]}` }
        }
        return refuse(
          'ambiguous',
          `No lead at that address, but its ${people.by} belongs to ${people.ids.length === 1 ? 'another lead' : 'other leads'}. ` +
            'Send lead_id to update one of them, or force_create: true to add a new lead at this address.',
          people.ids.slice(0, 10),
        )
      }
    }
    return { kind: 'none' }
  }

  const people = await leadsByPhoneOrEmail(env, clientId, input.phone, input.email)
  if (people.ids.length === 1) return { kind: 'found', id: people.ids[0], by: people.by }
  if (people.ids.length > 1) {
    return refuse('ambiguous', `That ${people.by} belongs to more than one lead. Send lead_id to say which.`, people.ids.slice(0, 10))
  }
  return { kind: 'none' }
}

/* --- creating a lead ---------------------------------------------------- */

/**
 * A new door, from the CRM.
 *
 * Geocoded with the free Census geocoder only — never a company's paid key. A
 * CRM sync has nobody to show a spend estimate to (see crm-inbound.ts). A lead
 * Census cannot place arrives unplaced, where the console's unassigned count
 * shows it to somebody who can.
 */
async function createLead(
  env: Env,
  clientId: string,
  a: { address1: string; city?: string; state?: string; zip?: string },
): Promise<{ id: string; placed: boolean } | { blocked: true } | { existing: string }> {
  const row = { address1: a.address1, city: a.city ?? '', state: a.state ?? '', zip: a.zip ?? '' }
  const propertyId = await propertyIdFor(clientId, { ref: 'crm', ...row })
  if (await isErased(env, clientId, propertyId)) return { blocked: true }
  const existing = await env.DB.prepare('SELECT id FROM properties WHERE id = ?1 AND client_id = ?2')
    .bind(propertyId, clientId)
    .first<{ id: string }>()
  if (existing) return { existing: existing.id }

  let lat = 0
  let lng = 0
  let placed = false
  try {
    useCensusBase(env.CENSUS_BASE_URL)
    const [hit] = await geocode([{ ref: 'crm', ...row }], {})
    if (hit?.status === 'match' && typeof hit.lat === 'number' && typeof hit.lng === 'number') {
      lat = hit.lat
      lng = hit.lng
      placed = true
    }
  } catch {
    placed = false
  }

  let territoryId: string | null = null
  if (placed) {
    const drawn = await env.DB.prepare(
      `SELECT id, rep_id, boundary FROM territories WHERE client_id = ?1 AND boundary IS NOT NULL`,
    )
      .bind(clientId)
      .all<{ id: string; rep_id: string | null; boundary: string }>()
    const shapes: TerritoryShape[] = []
    for (const t of drawn.results ?? []) {
      const boundary = parseBoundary(t.boundary)
      if (!boundary) continue
      shapes.push({ id: String(t.id), repId: t.rep_id == null ? null : String(t.rep_id), boundary, areaSqMiles: polygonAreaSqMiles(boundary) })
    }
    territoryId = shapes.length ? (territoryFor({ lat, lng }, shapes)?.id ?? null) : null
  }

  await env.DB.prepare(
    `INSERT OR IGNORE INTO properties
       (id, client_id, address1, city, state, zip, lat, lng, status, score, territory_id, updated_at)
     VALUES (?1,?2,?3,?4,?5,?6,?7,?8,'new',50,?9,?10)`,
  )
    .bind(propertyId, clientId, row.address1, row.city || null, row.state || null, row.zip || null, lat, lng, territoryId, Date.now())
    .run()
  return { id: propertyId, placed }
}

/* --- applying ----------------------------------------------------------- */

const newId = (prefix: string) => `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`

async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function incomingName(i: LeadUpsertInput): string | undefined {
  const joined = [i.first_name, i.last_name].filter(Boolean).join(' ')
  return i.name || joined || undefined
}

/**
 * Upsert one lead. `actor` is the admin an agent key acts as; the webhook has
 * none, and the fields that need one (status, plan, value, notes) are never
 * parsed for it.
 */
export async function upsertLead(
  env: Env,
  clientId: string,
  actor: SessionUser | null,
  input: LeadUpsertInput,
  source: SyncSource,
): Promise<UpsertResult> {
  const dry = !!input.dry_run
  const found = await match(env, clientId, input, source)
  if (found.kind === 'refuse') return { ...found.result, dry_run: dry || undefined }

  const changed: string[] = []
  const warnings: string[] = []
  let leadId: string
  let created = false
  let placed: boolean | undefined
  let matchedBy: UpsertResult['matched_by'] = found.kind === 'found' ? found.by : null
  if (found.kind === 'none' && found.warning) warnings.push(found.warning)

  if (found.kind === 'none') {
    if (!input.address1) {
      return {
        result: 'not_found',
        lead_id: null,
        matched_by: null,
        changed,
        warnings,
        message: source === 'webhook' ? 'no street address, so there is no door to knock on' : 'No matching lead, and no address1 to create one at.',
        dry_run: dry || undefined,
      }
    }
    if (dry) {
      const wouldBe = await propertyIdFor(clientId, { ref: 'crm', address1: input.address1, city: input.city ?? '', state: input.state ?? '', zip: input.zip ?? '' })
      if (await isErased(env, clientId, wouldBe)) {
        return { result: 'blocked', lead_id: null, matched_by: null, changed, warnings, message: 'That address was erased from this company and is not being re-created.', dry_run: true }
      }
      return { result: 'created', lead_id: null, matched_by: null, changed: ['lead'], warnings, message: 'Would create a new lead at this address.', dry_run: true }
    }
    const made = await createLead(env, clientId, { address1: input.address1, city: input.city, state: input.state, zip: input.zip })
    if ('blocked' in made) {
      return { result: 'blocked', lead_id: null, matched_by: null, changed, warnings, message: 'That address was erased from this company and is not being re-created.' }
    }
    if ('existing' in made) {
      leadId = made.existing
      matchedBy = 'address'
    } else {
      leadId = made.id
      placed = made.placed
      created = true
      changed.push('lead')
    }
  } else {
    leadId = found.id
  }

  const lead = await env.DB.prepare(
    `SELECT id, city, state, zip, status, assigned_rep_id, crm_stage, opportunity_value, plan_id, stage_id
       FROM properties WHERE id = ?1 AND client_id = ?2`,
  )
    .bind(leadId, clientId)
    .first<{
      id: string
      city: string | null
      state: string | null
      zip: string | null
      status: string
      assigned_rep_id: string | null
      crm_stage: string | null
      opportunity_value: number | null
      plan_id: string | null
      stage_id: string | null
    }>()
  if (!lead) {
    return { result: 'not_found', lead_id: null, matched_by: null, changed, warnings, message: 'That lead no longer exists.' }
  }

  const write = async (sql: string, ...binds: unknown[]) => {
    if (!dry) await env.DB.prepare(sql).bind(...binds).run()
  }
  const activity = async (type: string, summary: string) => {
    if (dry || !actor) return
    await env.DB.prepare(
      `INSERT INTO activity (id, client_id, property_id, rep_id, type, summary, at)
       VALUES (?1,?2,?3,?4,?5,?6,?7)`,
    )
      .bind(newId('act'), clientId, leadId, actor.id, type, summary.slice(0, 300), Date.now())
      .run()
  }
  const via = source === 'agent' ? 'from the CRM' : 'from GoHighLevel'

  /* --- the address's blanks: city, state, ZIP. Never the street line. --- */
  const fills: Array<['city' | 'state' | 'zip', string | undefined, string | null]> = [
    ['city', input.city, lead.city],
    ['state', input.state, lead.state],
    ['zip', input.zip, lead.zip],
  ]
  for (const [field, incoming, current] of fills) {
    if (incoming && !(current ?? '').trim()) {
      changed.push(field)
      await write(`UPDATE properties SET ${field} = ?3 WHERE id = ?1 AND client_id = ?2`, leadId, clientId, incoming)
    }
  }

  /* --- the homeowner ------------------------------------------------------ */
  {
    const contact = await env.DB.prepare(
      `SELECT id, name, phone, email FROM contacts WHERE property_id = ?1 ORDER BY is_primary DESC, id LIMIT 1`,
    )
      .bind(leadId)
      .first<{ id: string; name: string; phone: string | null; email: string | null }>()
    const name = incomingName(input)
    const replace = source === 'agent' && input.contact_mode === 'replace'

    if (!contact) {
      if (name || input.phone || input.email) {
        changed.push('contact')
        await write(
          // Conditional in one statement: two upserts of one new house at once
          // must not give it two primary contacts.
          `INSERT INTO contacts (id, property_id, name, phone, email, is_primary)
           SELECT ?1,?2,?3,?4,?5,1 WHERE NOT EXISTS (SELECT 1 FROM contacts WHERE property_id = ?2 AND is_primary = 1)`,
          newId('c'),
          leadId,
          name || 'Unknown',
          input.phone ?? null,
          input.email ?? null,
        )
      }
    } else {
      const next = { name: contact.name, phone: contact.phone, email: contact.email }
      const blankName = !contact.name.trim() || contact.name === 'Unknown'
      if (name && (replace ? name !== contact.name : blankName)) next.name = name
      if (input.phone && (replace ? phoneKey(input.phone) !== phoneKey(contact.phone) : !(contact.phone ?? '').trim())) next.phone = input.phone
      if (input.email && (replace ? input.email.toLowerCase() !== (contact.email ?? '').toLowerCase() : !(contact.email ?? '').trim())) next.email = input.email
      for (const f of ['name', 'phone', 'email'] as const) if (next[f] !== contact[f]) changed.push(f)
      if (next.name !== contact.name || next.phone !== contact.phone || next.email !== contact.email) {
        await write(`UPDATE contacts SET name = ?2, phone = ?3, email = ?4 WHERE id = ?1`, contact.id, next.name, next.phone, next.email)
      }
    }
  }

  /* --- the rep, matched by email ------------------------------------------ */
  let repId = lead.assigned_rep_id
  // The webhook fills blanks and never overwrites: it may give an unassigned
  // lead its rep, but never move or unassign one (GoHighLevel's "No Rep" user
  // would otherwise take reps off every house it touched).
  const repAllowed = source === 'agent' || (!lead.assigned_rep_id && !!input.rep_email)
  if (input.rep_email !== undefined && repAllowed) {
    let wanted: string | null = null
    let wantedName = 'nobody'
    if (input.rep_email) {
      const rep = await env.DB.prepare(
        `SELECT id, name FROM users WHERE client_id = ?1 AND lower(email) = lower(?2) AND active = 1`,
      )
        .bind(clientId, input.rep_email)
        .first<{ id: string; name: string }>()
      if (rep) {
        wanted = rep.id
        wantedName = rep.name
      } else if (source === 'webhook') {
        // Nothing to fill it with; the lead stays as it is.
      } else {
        // Their "No Rep" user, or someone who has left: unassigned here.
        warnings.push(`rep_not_found: no active team member has ${input.rep_email}, so the lead is unassigned`)
      }
    }
    if (wanted !== lead.assigned_rep_id) {
      changed.push('rep')
      repId = wanted
      await write(`UPDATE properties SET assigned_rep_id = ?3 WHERE id = ?1 AND client_id = ?2`, leadId, clientId, wanted)
      await activity('crm', `Assigned to ${wantedName} ${via}`)
    }
  }

  /* --- the CRM's stage label --------------------------------------------- */
  if (input.crm_stage !== undefined && (input.crm_stage ?? null) !== (lead.crm_stage ?? null)) {
    changed.push('crm_stage')
    await write(`UPDATE properties SET crm_stage = ?3 WHERE id = ?1 AND client_id = ?2`, leadId, clientId, input.crm_stage)
  }

  /* --- the company's pipeline stage --------------------------------------- */
  // A stage decides a status (pipeline.ts): the lead keeps its status if that
  // fits the stage, or takes the one the stage behaves as. The status that
  // follows goes through the status step below, with its DNC and sale rules.
  let wantedStatus = input.status
  if (input.stage_id !== undefined || input.ghl_stage_id !== undefined) {
    const cfg = await readPipeline(env, clientId)
    const stage = input.stage_id === null ? null : findStage(cfg, { id: input.stage_id ?? undefined, ghlStageId: input.ghl_stage_id })
    if (stage === undefined) {
      warnings.push(
        input.ghl_stage_id
          ? `stage_not_found: no stage in Settings → Pipeline is paired with GoHighLevel stage ${input.ghl_stage_id}; the lead's stage and status are unchanged`
          : `stage_not_found: this company has no stage ${input.stage_id}; the lead's stage and status are unchanged`,
      )
    } else {
      const current = (isLeadStatus(lead.status) ? lead.status : 'new') as LeadStatusCode
      const move = stageMove(cfg, current, stage)
      if (lead.status === 'dnc' && move.status !== 'dnc' && !input.allow_dnc_lift) {
        warnings.push('dnc_protected: this lead is Do Not Contact; send allow_dnc_lift: true to move it to that stage')
      } else {
        // Sending the stage a lead already shows changes nothing: the agent
        // replays its CRM, and a lead in its status's own stage needs no pin.
        const shown = effectiveStage(cfg, { status: current, stageId: lead.stage_id })
        const already = move.status === lead.status && shown?.id === move.stageId
        if (!already && move.stageId !== (lead.stage_id ?? null)) {
          changed.push('stage')
          await write(`UPDATE properties SET stage_id = ?3 WHERE id = ?1 AND client_id = ?2`, leadId, clientId, move.stageId)
          if (move.status === lead.status) {
            await activity('status', `Stage set to ${stageLabel(cfg, current, move.stageId)} (was ${stageLabel(cfg, current, lead.stage_id)}) ${via}`)
          }
        }
        wantedStatus = move.status
      }
    }
  }

  /* --- status, and the sale that follows it ------------------------------ */
  if (wantedStatus && wantedStatus !== lead.status) {
    if (lead.status === 'dnc' && !input.allow_dnc_lift) {
      warnings.push('dnc_protected: this lead is Do Not Contact; send allow_dnc_lift: true to change its status')
    } else if (actor) {
      changed.push('status')
      if (!dry) {
        await env.DB.prepare('UPDATE properties SET status = ?3 WHERE id = ?1 AND client_id = ?2')
          .bind(leadId, clientId, wantedStatus)
          .run()
        await activity('status', `Status set to ${STATUS_WORDS[wantedStatus] ?? wantedStatus} (was ${STATUS_WORDS[lead.status] ?? lead.status}) ${via}`)
        // Credited to the lead's rep — never to the admin whose key this is.
        await syncDealToStatus(env, actor, leadId, wantedStatus, { repId, wonAt: Date.now() })
      }
    }
  }

  /* --- the plan ----------------------------------------------------------- */
  if (input.plan !== undefined && actor) {
    let planId: string | null = null
    if (input.plan) {
      const plan = await env.DB.prepare(
        `SELECT id FROM plans WHERE client_id = ?1 AND active = 1 AND (id = ?2 OR lower(name) = lower(?2))
          ORDER BY id = ?2 DESC LIMIT 1`,
      )
        .bind(clientId, input.plan)
        .first<{ id: string }>()
      if (!plan) warnings.push(`plan_not_found: no active plan is called "${input.plan}"`)
      else planId = plan.id
    }
    if ((input.plan === null || planId) && planId !== lead.plan_id) {
      changed.push('plan')
      if (!dry) {
        const summary = await setLeadPlan(env, actor, leadId, planId)
        if (summary) await activity('deal', `${summary} ${via}`)
      }
    }
  }

  /* --- the value: the sale's once won, the estimate before ---------------- */
  if (input.value !== undefined && actor) {
    const sale = await env.DB.prepare(`SELECT value, status FROM deals WHERE id = ?1 AND client_id = ?2`)
      .bind(dealIdFor(leadId), clientId)
      .first<{ value: number; status: string }>()
    const statusNow = changed.includes('status') ? wantedStatus : lead.status
    if (sale?.status === 'won' || (dry && statusNow === 'won')) {
      if (input.value !== null && (!sale || Number(sale.value) !== input.value)) {
        changed.push('value')
        if (!dry) {
          const summary = await updateDeal(env, actor, { propertyId: leadId, value: input.value, reason: `Set ${via}` })
          if (summary) await activity('deal', summary)
        }
      }
    } else {
      if ((input.value ?? null) !== (lead.opportunity_value ?? null)) {
        changed.push('value')
        await write(`UPDATE properties SET opportunity_value = ?3 WHERE id = ?1 AND client_id = ?2`, leadId, clientId, input.value)
      }
      // An open lead with a plan is worth the plan's price (it is what the sale
      // will take), so the estimate is kept but does not show. Say so, or an
      // agent comparing values would send it again forever.
      const planNow = await env.DB.prepare(
        `SELECT pl.name, pl.value FROM properties p JOIN plans pl ON pl.id = p.plan_id AND pl.client_id = p.client_id
          WHERE p.id = ?1 AND p.client_id = ?2`,
      )
        .bind(leadId, clientId)
        .first<{ name: string; value: number }>()
      if (planNow && input.value !== null && Number(planNow.value) !== input.value) {
        warnings.push(`value_from_plan: this lead is on ${planNow.name}, so it is valued at ${planNow.value} until it is won; the estimate was kept`)
      }
    }
  }

  /* --- notes, idempotent on the CRM's own note id ------------------------- */
  if (input.notes?.length && actor) {
    for (const n of input.notes) {
      const id = `${EXTERNAL_NOTE_PREFIX}${(await sha256Hex(`${clientId}:${n.id}`)).slice(0, 24)}`
      const have = await env.DB.prepare('SELECT body, property_id FROM notes WHERE id = ?1 AND client_id = ?2')
        .bind(id, clientId)
        .first<{ body: string; property_id: string }>()
      if (!have) {
        changed.push('notes')
        await write(
          `INSERT OR IGNORE INTO notes (id, client_id, property_id, visit_id, body, tags, author_id, created_at)
           VALUES (?1,?2,?3,NULL,?4,'["crm"]',?5,?6)`,
          id,
          clientId,
          leadId,
          n.body,
          actor.id,
          n.created_at ?? Date.now(),
        )
      } else if (have.property_id !== leadId) {
        warnings.push(`note_elsewhere: note ${n.id} is already on another lead and was left there`)
      } else if (have.body !== n.body) {
        changed.push('notes')
        await write('UPDATE notes SET body = ?3 WHERE id = ?1 AND client_id = ?2', id, clientId, n.body)
      }
    }
  }

  /* --- the links to their records ---------------------------------------- */
  for (const [kind, remote] of [
    ['contact', input.ghl_contact_id],
    ['opportunity', input.ghl_opportunity_id],
  ] as const) {
    if (!remote) continue
    const current = await remoteIdFor(env, clientId, kind, leadId)
    if (current === remote) continue
    const owner = await localIdFor(env, clientId, kind, remote)
    if ((current || (owner && owner !== leadId)) && !input.relink) {
      warnings.push(
        current
          ? `link_kept: this lead is already linked to ${kind} ${current}; send relink: true to replace it`
          : `link_kept: ${kind} ${remote} is linked to lead ${owner}; send relink: true to move it`,
      )
      continue
    }
    changed.push(`ghl_${kind}_id`)
    if (!dry) {
      if (owner && owner !== leadId) {
        await env.DB.prepare(
          `DELETE FROM integration_links WHERE client_id = ?1 AND provider = 'ghl' AND kind = ?2 AND remote_id = ?3`,
        )
          .bind(clientId, kind, remote)
          .run()
      }
      await linkIds(env, clientId, kind, leadId, remote)
    }
  }

  const unique = [...new Set(changed)]
  if (unique.length && !dry) {
    await env.DB.prepare('UPDATE properties SET updated_at = ?3 WHERE id = ?1 AND client_id = ?2')
      .bind(leadId, clientId, Date.now())
      .run()
  }

  return {
    result: created ? 'created' : unique.length ? 'updated' : 'unchanged',
    lead_id: leadId,
    matched_by: matchedBy,
    changed: unique,
    warnings,
    ...(placed !== undefined ? { placed } : {}),
    ...(dry ? { dry_run: true } : {}),
  }
}
