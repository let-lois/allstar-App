import { effectiveStage } from '@allstar/core/pipeline'
import { STATUS_LABEL } from '@allstar/core/outcomes'
import { useAppStore } from '../../store/useAppStore'
import type { Property } from '../../types'

/**
 * The company pipeline stage a lead is in, as a quiet pill beside its status.
 *
 * Nothing when the stage would only repeat the status (a company whose stage
 * is called "Won" for its Won leads gains nothing from seeing it twice). For a
 * company with no stages set up, the stage its CRM last sent, if any, marked
 * as the CRM's, since nothing in the app moves it.
 */
export function StagePill({ property, size = 'md' }: { property: Pick<Property, 'status' | 'stageId' | 'crmStage'>; size?: 'sm' | 'md' }) {
  const label = useStageLabel(property)
  if (!label) return null
  return (
    <span
      className={`inline-flex max-w-[14rem] shrink-0 items-center gap-1 truncate whitespace-nowrap rounded-full border border-line bg-surface-sunk font-semibold text-ink-soft ${
        size === 'sm' ? 'px-2 py-0.5 text-[11px]' : 'px-2.5 py-1 text-[11.5px]'
      }`}
      title={label}
      data-testid="lead-stage"
    >
      {label}
    </span>
  )
}

/** The stage to show for a lead, or null. */
export function useStageLabel(property: Pick<Property, 'status' | 'stageId' | 'crmStage'>): string | null {
  const pipeline = useAppStore((s) => s.pipeline)
  if (pipeline.stages.length === 0) return property.crmStage ? `CRM: ${property.crmStage}` : null
  const stage = effectiveStage(pipeline, property)
  if (!stage || stage.name.trim().toLowerCase() === STATUS_LABEL[property.status].toLowerCase()) return null
  return stage.name
}
