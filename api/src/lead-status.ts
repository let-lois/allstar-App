/**
 * The lead statuses, in one place for the API.
 *
 * The phone mutation, the office's bulk change and the agent API all accept the
 * same set, and all write the same words into a lead's activity. Before this the
 * list lived inside mutations.ts, and a third caller would have meant a third copy.
 */

export const LEAD_STATUSES = [
  'new',
  'contacted',
  'follow_up',
  'working',
  'appointment',
  'quoted',
  'won',
  'lost',
  'dnc',
  'already_fiber',
] as const

export type LeadStatusCode = (typeof LEAD_STATUSES)[number]

/** The statuses a person (or the agent) may set by hand. All of them, today. */
export const SETTABLE_STATUSES: ReadonlySet<string> = new Set(LEAD_STATUSES)

export const STATUS_WORDS: Record<string, string> = {
  new: 'New',
  contacted: 'Contacted',
  follow_up: 'Follow-up',
  working: 'Working',
  appointment: 'Appointment',
  quoted: 'Quoted',
  won: 'Won',
  lost: 'Lost',
  dnc: 'Do Not Contact',
  already_fiber: 'Already Fiber',
}

export const isLeadStatus = (s: unknown): s is LeadStatusCode =>
  typeof s === 'string' && SETTABLE_STATUSES.has(s)
