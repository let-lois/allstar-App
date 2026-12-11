import type { LeadStatusCode as LeadStatus } from './lead-status'

/**
 * A company's own pipeline stages, laid over the nine built-in statuses.
 *
 * The statuses stay what everything runs on — pin colours, open and closed,
 * sales, reports, the offline cache — so a company cannot add or remove one.
 * What it can do is name the stages it actually works in ("Install Delayed",
 * "Commission Pending") and say how each behaves: every stage behaves as one
 * status. AllStar's sixteen GoHighLevel stages become sixteen stages here, ten
 * of which behave as Won.
 *
 * ## The one rule
 *
 * A lead's stage is derived, not stored on every write. `stageId` is the stage
 * somebody *chose*; the stage a lead *shows* is that one while the lead's status
 * is still in its group, and otherwise the stage its status lands on by
 * default. So a rep's outcome at the door, a bulk status change and an import
 * all move the stage with no code of their own, and a lead set to "Install
 * Delayed" stays there for as long as it is Won.
 *
 * A stage's **group** is the status it behaves as, plus every status whose
 * default stage it is. "Lead Contacted" behaving as Contacted, and chosen as
 * the default for Follow-up and Working too, groups all three — which is what
 * stops a CRM update to "Lead Contacted" from moving a Working lead back to
 * Contacted.
 *
 * A copy of `packages/core/src/pipeline.ts`: the Worker cannot import the app's
 * package, and the phone must answer this offline. `verify:pipeline-parity`
 * runs both over the same cases.
 */

export interface PipelineStage {
  id: string
  name: string
  /** The built-in status a lead at this stage behaves as. */
  behavesAs: LeadStatus
  position: number
  /** Not offered when choosing a stage, and never picked as a default automatically. Leads already in it keep it. */
  hidden: boolean
  ghlStageId?: string
  ghlPipelineId?: string
}

export interface PipelineConfig {
  stages: PipelineStage[]
  /** Overrides only: the stage a lead lands on when it reaches this status in the app. */
  stageForStatus: Partial<Record<LeadStatus, string>>
}

export const EMPTY_PIPELINE: PipelineConfig = { stages: [], stageForStatus: {} }

export function stagesInOrder(cfg: PipelineConfig | null | undefined): PipelineStage[] {
  return [...(cfg?.stages ?? [])].sort((a, b) => a.position - b.position || a.name.localeCompare(b.name))
}

/** The stage a lead reaching `status` lands on, or undefined when the company has none for it. */
export function defaultStageFor(cfg: PipelineConfig | null | undefined, status: LeadStatus): PipelineStage | undefined {
  if (!cfg || cfg.stages.length === 0) return undefined
  const chosen = cfg.stageForStatus[status]
  if (chosen) {
    const stage = cfg.stages.find((s) => s.id === chosen)
    if (stage) return stage
  }
  return stagesInOrder(cfg).find((s) => !s.hidden && s.behavesAs === status)
}

/** The statuses a lead may have while it sits in this stage. */
export function stageGroup(cfg: PipelineConfig, stage: PipelineStage): Set<LeadStatus> {
  const group = new Set<LeadStatus>([stage.behavesAs])
  for (const [status, id] of Object.entries(cfg.stageForStatus)) {
    if (id === stage.id) group.add(status as LeadStatus)
  }
  return group
}

/** The stage a lead shows: its chosen stage while its status fits, else its status's default. */
export function effectiveStage(
  cfg: PipelineConfig | null | undefined,
  lead: { status: LeadStatus; stageId?: string | null },
): PipelineStage | undefined {
  if (!cfg || cfg.stages.length === 0) return undefined
  if (lead.stageId) {
    const chosen = cfg.stages.find((s) => s.id === lead.stageId)
    if (chosen && stageGroup(cfg, chosen).has(lead.status)) return chosen
  }
  return defaultStageFor(cfg, lead.status)
}

/**
 * The status a lead takes when someone puts it in `stage`: its own, if that is
 * in the stage's group (so nothing moves backwards), else what the stage
 * behaves as.
 */
export function statusForStage(cfg: PipelineConfig, stage: PipelineStage, current: LeadStatus): LeadStatus {
  return stageGroup(cfg, stage).has(current) ? current : stage.behavesAs
}

/**
 * A first guess at what a stage behaves as, from its name — for stages loaded
 * from a CRM, which the office then checks before saving. Order matters:
 * "Cancelled Orders" must read as lost before "Orders" could read as anything.
 */
export function guessBehavesAs(name: string, index: number): LeadStatus {
  const n = name.toLowerCase()
  if (/do not (contact|call)|\bdnc\b|\bdnd\b/.test(n)) return 'dnc'
  if (/already (has )?fiber|has fiber|other provider|competitor/.test(n)) return 'already_fiber'
  if (/cancel|chargeback|lost|dead|refund|declin|not interested/.test(n)) return 'lost'
  if (/sale|sold|closed|won|install|paid|complete|commission|activated|order/.test(n)) return 'won'
  if (/negotiat|quote|proposal|estimate|pricing/.test(n)) return 'quoted'
  if (/appoint|meeting|booked|scheduled/.test(n)) return 'appointment'
  if (/follow/.test(n)) return 'follow_up'
  if (/interest|working|engaged/.test(n)) return 'working'
  if (/contact|reached|attempt/.test(n)) return 'contacted'
  if (/new|prospect|lead in|incoming/.test(n) || index === 0) return 'new'
  return 'working'
}
