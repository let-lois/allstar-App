import * as app from '../packages/core/src/pipeline.ts'
import * as worker from '../api/src/pipeline-rules.ts'

/**
 * Two copies of "which stage a lead is in", kept honest — and the rule itself,
 * checked on the cases that matter to a company like AllStar.
 *
 * The phone works the stage out offline from `packages/core/src/pipeline.ts`;
 * the Worker works it out for the agent API and the change feed from
 * `api/src/pipeline-rules.ts`. If they drift, a rep's phone shows one stage
 * and the CRM is sent another, and nothing errors.
 */

const fails = []
const ok = (cond, msg, measured) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${msg}${measured !== undefined ? `  (${measured})` : ''}`)
  if (!cond) fails.push(msg)
}

// AllStar's Sales Pipeline, roughly as they would set it up.
const stage = (id, name, behavesAs, position, extra = {}) => ({ id, name, behavesAs, position, hidden: false, ...extra })
const cfg = {
  stages: [
    stage('s1', 'Prospect', 'new', 0),
    stage('s2', 'Lead Contacted', 'contacted', 1),
    stage('s3', 'Negotiation', 'quoted', 2),
    stage('s4', 'Sale Closed, Waiting for Install', 'won', 3),
    stage('s5', 'Install Delayed', 'won', 4),
    stage('s6', 'Install Paid and Complete', 'won', 5),
    stage('s7', 'Old Won Stage', 'won', 6, { hidden: true }),
    stage('s8', 'Cancelled Orders', 'lost', 7),
  ],
  stageForStatus: { follow_up: 's2', working: 's2', appointment: 's3' },
}

const statuses = ['new', 'contacted', 'follow_up', 'working', 'appointment', 'quoted', 'won', 'lost', 'dnc', 'already_fiber']
const stageIds = [undefined, null, 's1', 's2', 's3', 's4', 's5', 's6', 's7', 's8', 'gone']

/* --- the two copies agree on every combination ------------------------------ */
let compared = 0
for (const c of [cfg, app.EMPTY_PIPELINE, { stages: cfg.stages, stageForStatus: {} }]) {
  for (const status of statuses) {
    const a = app.defaultStageFor(c, status)?.id
    const b = worker.defaultStageFor(c, status)?.id
    if (a !== b) ok(false, `default stage for ${status}`, `${a} vs ${b}`)
    for (const stageId of stageIds) {
      compared++
      const x = app.effectiveStage(c, { status, stageId })?.id
      const y = worker.effectiveStage(c, { status, stageId })?.id
      if (x !== y) ok(false, `effective stage for ${status} at ${stageId}`, `${x} vs ${y}`)
    }
    for (const s of c.stages) {
      const x = app.statusForStage(c, s, status)
      const y = worker.statusForStage(c, s, status)
      if (x !== y) ok(false, `status for ${s.name} from ${status}`, `${x} vs ${y}`)
    }
  }
}
for (const [name, i] of [['Prospect', 0], ['Chargeback', 9], ['Install Scheduled', 5], ['Negotiation', 2], ['Whatever', 3], ['Already Fiber', 4]]) {
  if (app.guessBehavesAs(name, i) !== worker.guessBehavesAs(name, i)) ok(false, `guess for ${name}`)
}
ok(fails.length === 0, 'the phone and the Worker agree on every stage, status and default', `${compared} combinations`)

/* --- the rule, on the cases it exists for ----------------------------------- */
const eff = (status, stageId) => app.effectiveStage(cfg, { status, stageId })?.name
ok(eff('working') === 'Lead Contacted', 'a status with a chosen default lands there', eff('working'))
ok(eff('won') === 'Sale Closed, Waiting for Install', 'otherwise the first visible stage behaving as it', eff('won'))
ok(eff('won', 's5') === 'Install Delayed', 'a chosen stage holds while the status fits it', eff('won', 's5'))
ok(eff('follow_up', 's5') === 'Lead Contacted', 'and is let go when the status leaves its group', eff('follow_up', 's5'))
ok(eff('dnc') === undefined, 'a status with no stage has none', eff('dnc'))
ok(eff('won', 's7') === 'Old Won Stage', 'a hidden stage still holds the leads already in it', eff('won', 's7'))
ok(eff('won', 'gone') === 'Sale Closed, Waiting for Install', 'a deleted stage falls back to the default', eff('won', 'gone'))
ok(app.effectiveStage(app.EMPTY_PIPELINE, { status: 'won' }) === undefined, 'a company with no stages has no stage on any lead')

const byId = (id) => cfg.stages.find((s) => s.id === id)
ok(app.statusForStage(cfg, byId('s2'), 'working') === 'working', 'CRM stage "Lead Contacted" leaves a Working lead Working (nothing moves backwards)')
ok(app.statusForStage(cfg, byId('s3'), 'appointment') === 'appointment', 'and "Negotiation" leaves an Appointment an Appointment')
ok(app.statusForStage(cfg, byId('s3'), 'contacted') === 'quoted', 'while moving a Contacted lead forward to Quoted')
ok(app.statusForStage(cfg, byId('s5'), 'quoted') === 'won', 'an install stage makes the lead Won')
ok(app.statusForStage(cfg, byId('s8'), 'won') === 'lost', 'Cancelled Orders makes it Lost')

ok(app.guessBehavesAs('Cancelled Orders', 15) === 'lost', 'a guess reads "Cancelled Orders" as Lost, not as an order')
ok(app.guessBehavesAs('Install Paid and Complete', 12) === 'won', 'and an install stage as Won')
ok(app.guessBehavesAs('Prospect', 0) === 'new', 'and the first stage as New')
ok(app.guessBehavesAs('Already Has Fiber', 9) === 'already_fiber', 'and "Already Has Fiber" as Already Fiber')

if (fails.length) {
  console.log(`\n${fails.length} failed`)
  process.exit(1)
}
console.log('\n=== pipeline rules agree, and do what they are for ===')
