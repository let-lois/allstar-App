import { parseUpsert, upsertLead } from './lead-sync'
import type { Env } from './types'

/**
 * Leads arriving from GoHighLevel.
 *
 * The other half of the sync. Push is ours calling them and can be retried at
 * leisure; this is them calling us, once, with no second chance if we drop it —
 * so the shape of this file is about never losing an inbound lead and never
 * trusting one.
 *
 * ## Who is calling, and for whom
 *
 * **The URL is the credential.** Each company gets
 * `/api/webhooks/ghl/<secret>`, and that secret is what identifies them. The
 * payload's `locationId` is *checked against* the one on file and never used to
 * decide whose data this is — an attacker controls every byte of a webhook body,
 * so resolving a tenant from it would let anyone write leads into any company's
 * account by guessing an id.
 *
 * A signature would be better. GoHighLevel's documentation is unreachable from
 * this build environment, so rather than invent a signing scheme and give it the
 * appearance of verification, this uses the pattern that is correct for a vendor
 * that does not sign: a long, unguessable, rotatable URL. If their signing is
 * confirmed later, it belongs here as an additional check rather than a
 * replacement.
 *
 * ## What it costs
 *
 * **Inbound leads are geocoded with the free Census geocoder and nothing else.**
 * Never a paid key, even when the company has one configured and a rooftop pin
 * would be better.
 *
 * The reason is the guardrail on the import screen: this app does not spend a
 * customer's money without showing them the estimate first and having somebody
 * agree to it. A webhook has nobody to ask. Wiring inbound leads to a paid
 * provider would mean a stranger's traffic — or a loop, or a bad month at
 * GoHighLevel — billing a customer for lookups nobody authorised, which is the
 * precise failure the estimate exists to prevent.
 *
 * The cost is real and is accepted: an inbound lead gets a block-level Census
 * pin rather than a Google rooftop. A lead Census cannot place arrives unplaced
 * and shows up in the console's unassigned count, where somebody can act on it.
 */

/**
 * Deliberately narrow. Anything not named here is ignored rather than guessed at.
 *
 * `rep_email` and `crm_stage` are not GoHighLevel's own fields. A GoHighLevel
 * workflow's webhook action can send "custom data" alongside the contact, and
 * these are the names to give it there — the assigned user's email and the
 * opportunity's stage name — so a lead arrives with its rep and its stage label
 * rather than assigned to nobody. Status changes are not accepted here: they
 * move sales and need a person behind them, which is what the agent API's key
 * is for.
 */
export interface GhlWebhookBody {
  type?: string
  locationId?: string
  id?: string
  contactId?: string
  contact_id?: string
  firstName?: string
  lastName?: string
  first_name?: string
  last_name?: string
  name?: string
  full_name?: string
  email?: string
  phone?: string
  address1?: string
  city?: string
  state?: string
  postalCode?: string
  postal_code?: string
  country?: string
  rep_email?: string | null
  crm_stage?: string | null
}

export type InboundOutcome =
  | { status: 'created'; propertyId: string; placed: boolean }
  | { status: 'filled'; propertyId: string; filled: string[]; warnings?: string[] }
  | { status: 'ignored'; reason: string; candidates?: string[] }

/**
 * A company's webhook secret, created on first request.
 *
 * Stored rather than derived so it can be rotated without touching anything
 * else. It is returned to admins — who can already read and write this
 * integration — because an admin has to paste it into GoHighLevel, and a secret
 * shown once and then lost means a support conversation instead of a settings
 * page.
 */
export async function webhookSecret(
  env: Env,
  clientId: string,
  { rotate = false } = {},
): Promise<string | null> {
  const row = await env.DB.prepare(
    `SELECT config FROM client_integrations WHERE client_id = ?1 AND provider = 'ghl'`,
  )
    .bind(clientId)
    .first<{ config: string }>()
  if (!row) return null

  let cfg: Record<string, unknown> = {}
  try {
    cfg = JSON.parse(row.config ?? '{}') as Record<string, unknown>
  } catch {
    cfg = {}
  }

  const existing = typeof cfg.webhookSecret === 'string' ? cfg.webhookSecret : ''
  if (existing && !rotate) return existing

  // 32 bytes of randomness, hex. Long enough that guessing is not a strategy,
  // and URL-safe without encoding so it survives being pasted by hand.
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  const secret = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
  cfg.webhookSecret = secret

  await env.DB.prepare(
    `UPDATE client_integrations SET config = ?2 WHERE client_id = ?1 AND provider = 'ghl'`,
  )
    .bind(clientId, JSON.stringify(cfg))
    .run()
  return secret
}

/**
 * Whose webhook is this?
 *
 * Scans connected integrations for a matching secret. There is no index on a
 * JSON field, which is fine at this scale and is the reason the comparison is
 * written out rather than pushed into SQL — a `LIKE` over a config blob would
 * match a secret appearing anywhere in it, including inside a different key.
 */
export async function clientForSecret(env: Env, secret: string): Promise<string | null> {
  if (!secret || secret.length < 32) return null
  const rows = await env.DB.prepare(
    `SELECT client_id, config FROM client_integrations WHERE provider = 'ghl' AND status != 'disconnected'`,
  ).all<{ client_id: string; config: string }>()

  for (const row of rows.results ?? []) {
    try {
      const cfg = JSON.parse(row.config ?? '{}') as { webhookSecret?: string }
      if (cfg.webhookSecret && cfg.webhookSecret === secret) return row.client_id
    } catch {
      continue
    }
  }
  return null
}

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

/**
 * Apply one webhook.
 *
 * Everything it can refuse, it refuses with a reason rather than an error: a
 * webhook that 500s gets retried by the sender, and retrying a payload we have
 * decided not to act on is load without benefit for both sides.
 *
 * Matching and writing are lead-sync.ts's, shared with the agent API, so a
 * contact at a house we already have attaches to that house instead of
 * becoming a second pin. What the webhook may do is narrower than the agent:
 * fill blanks, never overwrite; add a lead; set the rep and the stage label.
 */
export async function applyInbound(
  env: Env,
  clientId: string,
  body: GhlWebhookBody,
): Promise<InboundOutcome> {
  /*
    The location check. Not how the tenant is chosen — the URL secret did that —
    but a mismatch means the secret and the sub-account have drifted apart, and
    writing a stranger's leads into this company's database is worse than
    dropping one.
  */
  const configured = await env.DB.prepare(
    `SELECT location_id FROM client_integrations WHERE client_id = ?1 AND provider = 'ghl'`,
  )
    .bind(clientId)
    .first<{ location_id: string | null }>()
  const claimed = text(body.locationId)
  if (claimed && configured?.location_id && claimed !== configured.location_id) {
    return { status: 'ignored', reason: 'that payload is for a different GoHighLevel sub-account' }
  }

  const remoteId = text(body.id) || text(body.contactId) || text(body.contact_id)
  if (!remoteId) return { status: 'ignored', reason: 'no contact id on the payload' }

  const raw: Record<string, unknown> = {
    ghl_contact_id: remoteId,
    name: text(body.name) || text(body.full_name) || undefined,
    first_name: text(body.firstName) || text(body.first_name) || undefined,
    last_name: text(body.lastName) || text(body.last_name) || undefined,
    phone: body.phone,
    email: text(body.email) || undefined,
    address1: body.address1,
    city: body.city,
    state: body.state,
    zip: body.postalCode ?? body.postal_code,
  }
  if ('rep_email' in body) raw.rep_email = body.rep_email
  if ('crm_stage' in body) raw.crm_stage = body.crm_stage

  const parsed = parseUpsert(raw, 'webhook')
  if (!parsed.ok) return { status: 'ignored', reason: parsed.message }

  const out = await upsertLead(env, clientId, null, parsed.input, 'webhook')
  switch (out.result) {
    case 'created':
      return { status: 'created', propertyId: out.lead_id!, placed: out.placed ?? false }
    case 'updated':
      return {
        status: 'filled',
        propertyId: out.lead_id!,
        filled: out.changed,
        ...(out.warnings.length ? { warnings: out.warnings } : {}),
      }
    case 'unchanged':
      return { status: 'ignored', reason: 'nothing to fill — Allstar already has a value for each' }
    case 'blocked':
      return { status: 'ignored', reason: 'that address was erased, and is not being recreated' }
    default:
      return {
        status: 'ignored',
        reason: out.message ?? out.result,
        ...(out.candidates ? { candidates: out.candidates } : {}),
      }
  }
}
