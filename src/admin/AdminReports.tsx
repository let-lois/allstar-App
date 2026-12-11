import { useMemo, useState } from 'react'
import { FileSaveUnsupported, saveFile } from '../lib/download'
import { AdminPage, FilterBar } from './AdminLayout'
import { DataList } from './DataList'
import { TrendChart } from './charts/TrendChart'
import { Bars } from './charts/Bars'
import { StatTile } from './charts/StatTile'
import { Chip } from '../components/ui/Chip'
import { Button } from '../components/ui/Button'
import {
  RANGES,
  useDailyStats,
  useRangeSeries,
  useRangeTotals,
  useRepRangeRows,
  type RangeKey,
} from './useAdminData'
import { money, moneyFull } from '../lib/format'
import { useAppStore } from '../store/useAppStore'
import { Link } from 'react-router-dom'
import { UNASSIGNED_TERRITORY } from './useAdminData'

/**
 * Reports.
 *
 * The dashboard answers "how are we doing"; this answers "why, and who".
 * Adds a rep dimension to the same range filter, a per-rep comparison that
 * reads as a ranking rather than a rainbow, and CSV export — because the first
 * thing an operations manager does with a number is put it in a spreadsheet.
 */
export function AdminReports() {
  const [range, setRange] = useState<RangeKey>('30d')
  const [repId, setRepId] = useState<string | 'all'>('all')

  // The real roster on a live account, the seeded one in the demo. This screen
  // used to resolve names straight from the seed, so a live company's reports
  // named five people who don't work there.
  const team = useAppStore((s) => s.team)
  const scopedRep = repId === 'all' ? undefined : repId
  const totals = useRangeTotals(range, scopedRep)
  const series = useRangeSeries(range, scopedRep)
  const repRows = useRepRangeRows(range)
  const stats = useDailyStats()
  // Everybody who knocked, not only the Field Rep label — see useRepRangeRows.
  const reps = useMemo(() => {
    const worked = new Set(stats.map((s) => s.repId))
    return team.filter((m) => m.role === 'field_rep' || worked.has(m.id))
  }, [team, stats])

  const rangeLabel = RANGES.find((r) => r.key === range)?.label ?? ''

  /*
    Where the houses already have fiber, by territory: which areas are built
    out, so the office can stop sending reps there (and knows where to go back
    when the other provider's promotion ends). Every lead as it stands, not the
    date range: a house that had fiber in March still has it.
  */
  const properties = useAppStore((s) => s.properties)
  const territories = useAppStore((s) => s.territories)
  const fiberByTerritory = useMemo(() => {
    const by = new Map<string, { leads: number; fiber: number }>()
    for (const p of Object.values(properties)) {
      const key = p.territoryId ?? UNASSIGNED_TERRITORY
      const row = by.get(key) ?? { leads: 0, fiber: 0 }
      row.leads++
      if (p.status === 'already_fiber') row.fiber++
      by.set(key, row)
    }
    return [...by.entries()]
      .filter(([, r]) => r.fiber > 0)
      .map(([id, r]) => ({
        id,
        name: id === UNASSIGNED_TERRITORY ? 'No territory' : territories[id]?.name ?? 'Unknown territory',
        ...r,
        share: Math.round((r.fiber / r.leads) * 100),
      }))
      .sort((a, b) => b.share - a.share || b.fiber - a.fiber)
  }, [properties, territories])

  const trendPoints = series.days.map((d, i) => ({
    day: d,
    label: series.labels[i],
    values: [series.knocks[i], series.conversations[i]],
  }))

  // One measure per rep, ranked — a single hue, because these are a ranking of
  // the same quantity, not eight different things.
  const doorsByRep = repRows
    .map((r) => ({ key: r.id, label: r.name, value: r.knocks }))
    .sort((a, b) => b.value - a.value)

  const conversionByRep = repRows
    .map((r) => ({
      key: r.id,
      label: r.name,
      value: r.contactRate,
      meta: `${r.conversations} of ${r.knocks} doors`,
    }))
    .sort((a, b) => b.value - a.value)

  const csv = useMemo(() => {
    /*
      `closed_value`, not `pipeline_value`. The old header named a thing this
      column has never actually held: pipeline is money in play, this is money
      committed. Anyone with a saved spreadsheet keyed on the old name has to
      remap one column — worth it, because the figure under that header used to
      be a lifetime total summed across days and was wrong by an order of
      magnitude.
    */
    const header = 'rep,day,knocks,conversations,appointments,quotes,sold,closed_value'
    const lines = stats
      .filter((s) => !scopedRep || s.repId === scopedRep)
      .map((s) => {
        const name = team.find((r) => r.id === s.repId)?.name ?? s.repId
        return [
          `"${name}"`,
          s.day,
          s.knocks,
          s.conversations,
          s.appointments,
          s.quotes,
          s.sold,
          s.closedValue,
        ].join(',')
      })
    return [header, ...lines].join('\n')
  }, [stats, scopedRep])

  // Said, not swallowed: in the phone app a device with no file sharing is
  // told so here instead of getting a button that does nothing.
  const [saveError, setSaveError] = useState<string | null>(null)
  const download = async () => {
    setSaveError(null)
    try {
      await saveFile(new Blob([csv], { type: 'text/csv;charset=utf-8' }), `allstar-report-${range}.csv`)
    } catch (err) {
      setSaveError(err instanceof FileSaveUnsupported ? err.message : 'The report could not be saved. Try again.')
    }
  }

  return (
    <AdminPage
      title="Reports"
      description={`Performance over the last ${rangeLabel.toLowerCase()}`}
      actions={
        <Button size="sm" variant="secondary" onClick={() => void download()}>
          Export CSV
        </Button>
      }
    >
      {saveError && (
        <p role="alert" className="mb-3 rounded-field bg-bad-bg px-3 py-2.5 text-[13.5px] font-medium text-bad">
          {saveError}
        </p>
      )}
      <FilterBar>
        {RANGES.map((r) => (
          <Chip key={r.key} size="sm" selected={range === r.key} onClick={() => setRange(r.key)}>
            {r.label}
          </Chip>
        ))}
        <span className="mx-2 h-6 w-px bg-line" />
        <Chip size="sm" selected={repId === 'all'} onClick={() => setRepId('all')}>
          Whole team
        </Chip>
        {reps.map((r) => (
          <Chip key={r.id} size="sm" selected={repId === r.id} onClick={() => setRepId(r.id)}>
            {r.name.split(' ')[0]}
          </Chip>
        ))}
        <span className="ml-auto text-xs text-ink-mute">
          {totals.hasComparison
            ? `vs the previous ${rangeLabel.toLowerCase()}`
            : 'No earlier data to compare against'}
        </span>
      </FilterBar>

      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        <StatTile label="Doors" value={totals.knocks.toLocaleString()} delta={totals.knocksDelta} />
        <StatTile
          label="Conversations"
          value={totals.conversations.toLocaleString()}
          delta={totals.conversationsDelta}
        />
        <StatTile
          label="Appointments"
          value={totals.appointments.toLocaleString()}
          sub={`${totals.quotes} quotes requested`}
        />
        <StatTile
          label="Closed"
          value={moneyFull(totals.closedValue)}
          delta={totals.soldDelta}
          sub={`${totals.sold} deals`}
        />
      </div>

      <section className="mt-4 card p-5">
        <h2 className="text-sm font-bold">
          Daily volume{repId !== 'all' && ` — ${team.find((r) => r.id === repId)?.name ?? repId}`}
        </h2>
        <p className="mb-3 text-xs text-ink-mute">
          Weekends carry the volume in this business; the dip is Sunday.
        </p>
        <TrendChart points={trendPoints} seriesNames={['Doors knocked', 'Conversations']} />
      </section>

      <div className="mt-4 grid gap-4 xl:grid-cols-2">
        <section className="card p-5">
          <h2 className="text-sm font-bold">Doors by rep</h2>
          <p className="mb-3 text-xs text-ink-mute">Volume over the selected range.</p>
          <Bars data={doorsByRep} variant="single" format={(v) => v.toLocaleString()} />
        </section>

        <section className="card p-5">
          <h2 className="text-sm font-bold">Contact rate by rep</h2>
          <p className="mb-3 text-xs text-ink-mute">
            Conversations per door — the number volume alone can hide.
          </p>
          <Bars data={conversionByRep} variant="single" format={(v) => `${v}%`} />
        </section>
      </div>

      <section className="mt-4" data-testid="report-fiber">
        <h2 className="text-sm font-bold">Already Fiber, by territory</h2>
        <p className="mb-2 text-xs text-ink-mute">
          Houses a rep marked Already Fiber, as a share of the territory’s leads. A high share means the area is
          built out. Open a row to see the houses.
        </p>
        <DataList
          rows={fiberByTerritory}
          keyOf={(r) => r.id}
          empty="No house has been marked Already Fiber yet."
          columns={[
            {
              header: 'Territory',
              cell: (r) => (
                <Link
                  className="font-medium text-accent hover:underline"
                  to={`/admin/leads?status=already_fiber&territory=${r.id === UNASSIGNED_TERRITORY ? 'none' : encodeURIComponent(r.id)}`}
                >
                  {r.name}
                </Link>
              ),
              phone: 'title',
            },
            { header: 'Already Fiber', cell: (r) => r.fiber.toLocaleString(), align: 'right' },
            { header: 'Leads', cell: (r) => r.leads.toLocaleString(), align: 'right' },
            { header: 'Share', cell: (r) => `${r.share}%`, align: 'right', phone: 'trailing', className: 'font-semibold' },
          ]}
        />
      </section>

      {/*
        The breakdown was a plain eight-column table inside `overflow-hidden`,
        which on a phone meant columns three onward were clipped with no
        scrollbar and no hint they existed — a manager checking closed value
        from a truck saw a name and two numbers. DataList renders the same data
        as cards there and keeps the table on a desktop, where eight columns
        lining up across every rep is the whole point of it.

        The team totals moved with it rather than being dropped: `footer` was
        added to DataList for this, because a list component that could not
        carry them would have meant trading the team's own numbers for a phone
        layout.
      */}
      <section className="mt-4">
        <h2 className="mb-2 text-sm font-bold">Full breakdown</h2>
        <DataList
          rows={repRows}
          keyOf={(r) => r.id}
          empty="No rep activity in this period."
          columns={[
            { header: 'Rep', cell: (r) => r.name, phone: 'title', className: 'font-medium' },
            {
              header: 'Doors',
              cell: (r) => r.knocks.toLocaleString(),
              align: 'right',
            },
            { header: 'Conversations', cell: (r) => r.conversations, align: 'right' },
            {
              header: 'Contact rate',
              // The one a manager scans for, so it rides beside the name on a
              // phone instead of waiting in the grid below.
              cell: (r) => `${r.contactRate}%`,
              align: 'right',
              phone: 'trailing',
              className: 'font-semibold',
            },
            { header: 'Appointments', cell: (r) => r.appointments, align: 'right' },
            { header: 'Quotes', cell: (r) => r.quotes, align: 'right' },
            { header: 'Won', cell: (r) => r.sold, align: 'right' },
            {
              header: 'Closed value',
              cell: (r) => <span className="text-good">{money(r.closedValue)}</span>,
              align: 'right',
              className: 'font-semibold',
            },
          ]}
          footer={{
            label: 'Team',
            cell: (c) => {
              const sum = (pick: (r: (typeof repRows)[number]) => number) =>
                repRows.reduce((a, r) => a + pick(r), 0)
              switch (c.header) {
                case 'Doors':
                  return sum((r) => r.knocks).toLocaleString()
                case 'Conversations':
                  return sum((r) => r.conversations)
                case 'Contact rate':
                  // Recomputed from the totals, never averaged from the rows:
                  // a mean of per-rep rates weights a rep who knocked four
                  // doors the same as one who knocked four hundred.
                  return `${Math.round((sum((r) => r.conversations) / Math.max(1, sum((r) => r.knocks))) * 100)}%`
                case 'Appointments':
                  return sum((r) => r.appointments)
                case 'Quotes':
                  return sum((r) => r.quotes)
                case 'Won':
                  return sum((r) => r.sold)
                case 'Closed value':
                  return <span className="text-good">{money(sum((r) => r.closedValue))}</span>
                default:
                  return null
              }
            },
          }}
        />
      </section>
    </AdminPage>
  )
}
