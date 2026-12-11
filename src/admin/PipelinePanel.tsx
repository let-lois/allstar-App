import { useEffect, useMemo, useState } from 'react'
import { IconArrowDown, IconArrowUp } from '../components/nav/icons'
import { Button } from '../components/ui/Button'
import { describeError } from '../lib/errors'
import { apiGhlPipelines } from '../lib/http'
import { liveToken } from '../lib/session'
import { uid } from '../lib/id'
import { useAppStore } from '../store/useAppStore'
import { STATUS_LABEL } from '@allstar/core/outcomes'
import {
  defaultStageFor,
  effectiveStage,
  guessBehavesAs,
  type PipelineConfig,
  type PipelineStage,
} from '@allstar/core/pipeline'
import type { LeadStatus } from '../types'

const STATUSES = Object.keys(STATUS_LABEL) as LeadStatus[]

type GhlPipeline = { id: string; name: string; stages: Array<{ id: string; name: string }> }

const input = 'focusable min-h-[44px] rounded-lg border border-line bg-surface px-2 text-sm md:min-h-[36px]'

/**
 * Settings → Pipeline: the company's own stages.
 *
 * A company names its stages the way its CRM does, and says which of the
 * app's nine statuses each one behaves as: that is what keeps sales, reports
 * and the map working whatever the stages are called. Several stages may
 * behave as one status ("Sale Closed", "Install Delayed" and "Install Paid"
 * are all Won). The second list says which stage a lead lands on when it
 * reaches a status; left on Automatic it is the first visible stage that
 * behaves as that status.
 *
 * Nothing here is saved until Save. Loading from GoHighLevel fills the editor
 * only, so an admin checks what each stage behaves as first.
 */
export function PipelinePanel() {
  const stored = useAppStore((s) => s.pipeline)
  const properties = useAppStore((s) => s.properties)
  const mode = useAppStore((s) => s.mode)
  const user = useAppStore((s) => s.user)
  const savePipeline = useAppStore((s) => s.savePipeline)
  const canEdit = user?.role === 'client_admin' || user?.role === 'super_admin'

  const [draft, setDraft] = useState<PipelineConfig>(stored)
  const [dirty, setDirty] = useState(false)
  useEffect(() => {
    if (!dirty) setDraft(stored)
  }, [stored, dirty])

  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [ghl, setGhl] = useState<GhlPipeline[] | null>(null)
  const [ghlChoice, setGhlChoice] = useState('')

  const change = (fn: (d: PipelineConfig) => PipelineConfig) => {
    setDraft((d) => {
      const next = fn(d)
      return { ...next, stages: next.stages.map((s, i) => ({ ...s, position: i })) }
    })
    setDirty(true)
    setNotice(null)
  }
  const patchStage = (id: string, patch: Partial<PipelineStage>) =>
    change((d) => ({ ...d, stages: d.stages.map((s) => (s.id === id ? { ...s, ...patch } : s)) }))
  const move = (i: number, by: -1 | 1) =>
    change((d) => {
      const stages = [...d.stages]
      ;[stages[i], stages[i + by]] = [stages[i + by], stages[i]]
      return { ...d, stages }
    })
  const remove = (id: string) =>
    change((d) => ({
      stages: d.stages.filter((s) => s.id !== id),
      stageForStatus: Object.fromEntries(Object.entries(d.stageForStatus).filter(([, v]) => v !== id)),
    }))
  const add = () =>
    change((d) => ({
      ...d,
      stages: [...d.stages, { id: uid('stg'), name: `Stage ${d.stages.length + 1}`, behavesAs: 'working', position: d.stages.length, hidden: false }],
    }))

  // How many leads are in each stage now, as saved — so a delete says what it moves.
  const counts = useMemo(() => {
    const by = new Map<string, number>()
    let none = 0
    for (const p of Object.values(properties)) {
      const st = effectiveStage(stored, p)
      if (st) by.set(st.id, (by.get(st.id) ?? 0) + 1)
      else none++
    }
    return { by, none }
  }, [properties, stored])

  async function loadGhl() {
    setError(null)
    setNotice(null)
    const token = liveToken()
    if (!token) {
      setError('Loading from GoHighLevel needs a live account.')
      return
    }
    setBusy(true)
    try {
      const res = await apiGhlPipelines(token)
      setGhl(res.pipelines)
      setGhlChoice(res.pipelines[0]?.id ?? '')
      if (!res.pipelines.length) setError('GoHighLevel has no pipelines in this location.')
    } catch (err) {
      setError(describeError(err, 'Could not read your GoHighLevel pipelines.'))
    } finally {
      setBusy(false)
    }
  }

  /** The chosen GoHighLevel pipeline's stages into the editor. Stages already paired keep their settings. */
  function applyGhl() {
    const p = ghl?.find((x) => x.id === ghlChoice)
    if (!p) return
    change((d) => {
      const byGhl = new Map(d.stages.filter((s) => s.ghlStageId).map((s) => [s.ghlStageId!, s]))
      const byName = new Map(d.stages.map((s) => [s.name.toLowerCase(), s]))
      const used = new Set<string>()
      const fromGhl: PipelineStage[] = p.stages.map((g, i) => {
        // Paired by id first; else an unpaired stage of ours with that name, used once only.
        const named = byName.get(g.name.toLowerCase())
        const had = byGhl.get(g.id) ?? (named && !named.ghlStageId && !used.has(named.id) ? named : undefined)
        if (had && used.has(had.id)) return { id: uid('stg'), name: g.name, behavesAs: guessBehavesAs(g.name, i), position: i, hidden: false, ghlStageId: g.id, ghlPipelineId: p.id }
        if (had) used.add(had.id)
        return had
          ? { ...had, name: g.name, ghlStageId: g.id, ghlPipelineId: p.id }
          : { id: uid('stg'), name: g.name, behavesAs: guessBehavesAs(g.name, i), position: i, hidden: false, ghlStageId: g.id, ghlPipelineId: p.id }
      })
      // Stages of ours that are not in that pipeline stay, at the end, to delete or keep.
      const rest = d.stages.filter((s) => !used.has(s.id))
      return { ...d, stages: [...fromGhl, ...rest] }
    })
    setGhl(null)
    setNotice(`Loaded ${p.stages.length} stages from “${p.name}”. Check what each behaves as, then save.`)
  }

  async function save() {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const { leadsAffected } = await savePipeline(draft)
      setDirty(false)
      setNotice(
        mode === 'live'
          ? `Saved.${leadsAffected ? ` ${leadsAffected.toLocaleString()} lead${leadsAffected === 1 ? '' : 's'} now show a different stage, and are on the change feed for your CRM agent.` : ''} Phones pick this up when they next sync.`
          : 'Saved on this device (demo).',
      )
    } catch (err) {
      setError(describeError(err, 'Could not save. Nothing was changed.'))
    } finally {
      setBusy(false)
    }
  }

  const names = new Map<string, number>()
  for (const s of draft.stages) names.set(s.name.trim().toLowerCase(), (names.get(s.name.trim().toLowerCase()) ?? 0) + 1)
  const problem =
    draft.stages.find((s) => !s.name.trim())
      ? 'Every stage needs a name.'
      : [...names.values()].some((n) => n > 1)
        ? 'Two stages have the same name.'
        : draft.stages.length > 50
          ? 'At most 50 stages.'
          : null

  return (
    <div className="space-y-4" data-testid="pipeline-panel">
      <section className="overflow-hidden card">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line-soft px-5 py-3">
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-bold">Pipeline stages</h2>
            <p className="mt-0.5 max-w-2xl text-xs leading-relaxed text-ink-mute">
              Name your stages the way your CRM does. Each one behaves as one of the app’s statuses, which is
              what sales, reports and the map count by, and several stages can share one (three “sold” stages
              can all be Won). Pair a stage with its GoHighLevel stage and your CRM agent can move opportunities
              by it. With no stages here, leads simply show their status.
            </p>
          </div>
          {canEdit && mode === 'live' && (
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => void loadGhl()} data-testid="pipeline-load-ghl">
              Load from GoHighLevel
            </Button>
          )}
        </div>

        {ghl && ghl.length > 0 && (
          <div className="flex flex-wrap items-center gap-3 border-b border-line-soft bg-surface-sunk px-5 py-3 text-sm">
            <label className="flex items-center gap-2">
              <span className="text-xs font-semibold text-ink-mute">Pipeline</span>
              <select value={ghlChoice} onChange={(e) => setGhlChoice(e.target.value)} className={input} data-testid="pipeline-ghl-choice">
                {ghl.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} · {p.stages.length} stages
                  </option>
                ))}
              </select>
            </label>
            <Button size="sm" onClick={applyGhl} data-testid="pipeline-ghl-use">
              Use these stages
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setGhl(null)}>
              Cancel
            </Button>
            <span className="text-xs text-ink-mute">Fills the list below. Nothing is saved until you press Save.</span>
          </div>
        )}

        <div className="overflow-x-auto">
          <table className="w-full min-w-[760px] text-sm">
            <thead className="bg-surface-sunk text-xs text-ink-mute">
              <tr>
                <th className="w-12 px-5 py-2.5 text-left font-semibold">#</th>
                <th className="px-3 py-2.5 text-left font-semibold">Stage</th>
                <th className="px-3 py-2.5 text-left font-semibold">Behaves as</th>
                <th className="px-3 py-2.5 text-left font-semibold">GoHighLevel stage id</th>
                <th className="px-3 py-2.5 text-left font-semibold">Hidden</th>
                <th className="px-3 py-2.5 text-right font-semibold">Leads</th>
                <th className="px-5 py-2.5" />
              </tr>
            </thead>
            <tbody>
              {draft.stages.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-5 py-6 text-center text-sm text-ink-mute">
                    No stages yet.{canEdit ? ' Add one, or load them from GoHighLevel.' : ''}
                  </td>
                </tr>
              )}
              {draft.stages.map((s, i) => (
                <tr key={s.id} className="border-t border-line-soft" data-testid="pipeline-stage-row">
                  <td className="px-5 py-2">
                    <span className="flex items-center gap-1">
                      <span className="nums w-5 text-ink-mute">{i + 1}</span>
                      {canEdit && (
                        <>
                          <button
                            aria-label={`Move ${s.name} up`}
                            disabled={i === 0}
                            onClick={() => move(i, -1)}
                            className="icon-xs focusable grid h-11 w-11 place-items-center rounded text-ink-mute disabled:opacity-30 lg:h-6 lg:w-6"
                          >
                            <IconArrowUp />
                          </button>
                          <button
                            aria-label={`Move ${s.name} down`}
                            disabled={i === draft.stages.length - 1}
                            onClick={() => move(i, 1)}
                            className="icon-xs focusable grid h-11 w-11 place-items-center rounded text-ink-mute disabled:opacity-30 lg:h-6 lg:w-6"
                          >
                            <IconArrowDown />
                          </button>
                        </>
                      )}
                    </span>
                  </td>
                  <td className="px-3 py-2">
                    <input
                      aria-label="Stage name"
                      value={s.name}
                      maxLength={60}
                      disabled={!canEdit}
                      onChange={(e) => patchStage(s.id, { name: e.target.value })}
                      className={`${input} w-56`}
                      data-testid="pipeline-stage-name"
                    />
                  </td>
                  <td className="px-3 py-2">
                    <select
                      aria-label={`What ${s.name} behaves as`}
                      value={s.behavesAs}
                      disabled={!canEdit}
                      onChange={(e) => patchStage(s.id, { behavesAs: e.target.value as LeadStatus })}
                      className={input}
                      data-testid="pipeline-stage-behaves"
                    >
                      {STATUSES.map((st) => (
                        <option key={st} value={st}>
                          {STATUS_LABEL[st]}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td className="px-3 py-2">
                    <input
                      aria-label={`GoHighLevel stage id for ${s.name}`}
                      value={s.ghlStageId ?? ''}
                      maxLength={100}
                      disabled={!canEdit}
                      placeholder="optional"
                      // Typed by hand: the pipeline it belongs to is no longer known.
                      onChange={(e) => patchStage(s.id, { ghlStageId: e.target.value.trim() || undefined, ghlPipelineId: undefined })}
                      className={`${input} w-48 font-mono text-xs`}
                    />
                  </td>
                  <td className="px-3 py-2">
                    <label className="inline-flex min-h-[44px] items-center gap-2 text-xs md:min-h-0">
                      <input
                        type="checkbox"
                        checked={s.hidden}
                        disabled={!canEdit}
                        onChange={(e) => patchStage(s.id, { hidden: e.target.checked })}
                      />
                      Hidden
                    </label>
                  </td>
                  <td className="nums px-3 py-2 text-right text-ink-mute">{(counts.by.get(s.id) ?? 0).toLocaleString()}</td>
                  <td className="px-5 py-2 text-right">
                    {canEdit && (
                      <Button size="sm" variant="ghost" onClick={() => remove(s.id)} aria-label={`Delete ${s.name}`}>
                        Delete
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {canEdit && (
          <div className="border-t border-line-soft px-5 py-3">
            <Button size="sm" variant="secondary" onClick={add} disabled={draft.stages.length >= 50} data-testid="pipeline-add-stage">
              Add stage
            </Button>
            <span className="ml-3 text-xs text-ink-mute">
              Hidden stages are not offered for new leads but keep the leads already in them. Deleting a stage
              moves its leads to the stage their status lands on.
            </span>
          </div>
        )}
      </section>

      {draft.stages.length > 0 && (
        <section className="overflow-hidden card">
          <div className="border-b border-line-soft px-5 py-3">
            <h2 className="text-sm font-bold">Where each status lands</h2>
            <p className="mt-0.5 max-w-2xl text-xs leading-relaxed text-ink-mute">
              When a lead reaches a status (a rep’s visit, the office, your CRM), this is the stage it shows. A lead
              someone put in a particular stage stays there while its status still fits that stage.
            </p>
          </div>
          <div className="grid gap-x-8 gap-y-2 px-5 py-4 md:grid-cols-2">
            {STATUSES.map((st) => {
              const auto = defaultStageFor({ ...draft, stageForStatus: { ...draft.stageForStatus, [st]: undefined } }, st)
              return (
                <label key={st} className="flex items-center gap-3 text-sm">
                  <span className="w-28 shrink-0 font-medium">{STATUS_LABEL[st]}</span>
                  <select
                    value={draft.stageForStatus[st] ?? ''}
                    disabled={!canEdit}
                    onChange={(e) =>
                      change((d) => ({ ...d, stageForStatus: { ...d.stageForStatus, [st]: e.target.value || undefined } }))
                    }
                    className={`${input} min-w-0 flex-1`}
                    data-testid={`pipeline-status-${st}`}
                  >
                    <option value="">Automatic{auto ? ` (${auto.name})` : ' (no stage)'}</option>
                    {draft.stages.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                        {s.hidden ? ' (hidden)' : ''}
                      </option>
                    ))}
                  </select>
                </label>
              )
            })}
          </div>
        </section>
      )}

      <div className="flex flex-wrap items-center justify-end gap-3">
        {!canEdit && <span className="text-xs text-ink-mute">Only an admin can change the pipeline.</span>}
        {problem && <span className="text-xs font-medium text-bad">{problem}</span>}
        {notice && <span className="text-xs font-medium text-good">{notice}</span>}
        {error && <span className="text-xs font-medium text-bad">{error}</span>}
        {canEdit && (
          <>
            {dirty && (
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  setDirty(false)
                  setDraft(stored)
                  setNotice(null)
                }}
              >
                Discard changes
              </Button>
            )}
            <Button size="sm" disabled={busy || !dirty || !!problem} onClick={() => void save()} data-testid="pipeline-save">
              {busy ? 'Saving…' : 'Save pipeline'}
            </Button>
          </>
        )}
      </div>
    </div>
  )
}
