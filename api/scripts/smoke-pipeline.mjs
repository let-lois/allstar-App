import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * A company's own pipeline stages, against a real Worker and a real database.
 *
 * What it has to prove:
 *
 *   Settings     only an admin saves the pipeline; a bad list is refused
 *                whole; GoHighLevel's stages load for the editor.
 *   The rule     a lead shows the stage its status lands on until someone
 *                puts it in another; a stage decides the status only when the
 *                lead's status does not already fit it.
 *   The feed     saving a pipeline puts exactly the leads whose stage reads
 *                differently on the change feed; the agent's own stage moves
 *                never come back to it.
 *   The agent    reads stages in /meta and on every lead, and moves a lead by
 *                GoHighLevel stage id, with Do Not Contact protected.
 */

const here = dirname(fileURLToPath(import.meta.url))
const api = resolve(here, '..')
const PORT = Number(process.env.PORT || 8921)
const MOCK_PORT = Number(process.env.MOCK_PORT || 8922)
const BASE = `http://127.0.0.1:${PORT}`
const SETUP_TOKEN = 'local-setup-token'
const STATE = resolve(api, '.wrangler/pipeline-state')

const fails = []
const ok = (c, m, measured) => {
  console.log(`${c ? 'PASS' : 'FAIL'}  ${m}${measured !== undefined ? `  (${measured})` : ''}`)
  if (!c) fails.push(m)
}

const { Agent, setGlobalDispatcher } = await import('undici')
setGlobalDispatcher(new Agent({}))

/* --- stand-ins: Census geocoder and GoHighLevel -------------------------- */

const ghlRequests = []
const mock = createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8')
    if (req.url.startsWith('/locations/')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ location: { id: 'loc_test', name: 'AllStar (stand-in)' } }))
      return
    }
    if (req.url.startsWith('/opportunities/pipelines')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        pipelines: [{
          id: 'pipe_sales',
          name: 'Sales Pipeline',
          // Out of order on purpose: the editor gets them by position.
          stages: [
            { id: 'ghl_s2', name: 'Lead Contacted', position: 1 },
            { id: 'ghl_s1', name: 'Prospect', position: 0 },
            { id: 'ghl_s8', name: 'Cancelled Orders', position: 7 },
            { id: 'ghl_s4', name: 'Sale Closed, Waiting for Install', position: 3 },
          ],
        }],
      }))
      return
    }
    if (req.url.startsWith('/contacts')) {
      ghlRequests.push({ path: req.url, body: JSON.parse(body || '{}') })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ contact: { id: `ghl_pushed_${ghlRequests.length}` } }))
      return
    }
    const refs = [...body.matchAll(/"([^"]+)","[^"]*"/g)].map((m) => m[1]).filter((r) => r !== 'ref')
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(refs.map((r) => `"${r}","in","Match","Exact","OUT","-97.68,30.51","x","L"`).join('\n'))
  })
})
await new Promise((r) => mock.listen(MOCK_PORT, '127.0.0.1', r))

/* --- server lifecycle (as the other CRM smokes) ------------------------- */

function writeConfig(name) {
  const source = readFileSync(resolve(api, 'wrangler.toml'), 'utf8')
  const body = source.replace('main = "src/index.ts"', 'main = "../src/index.ts"')
  const path = resolve(api, '.wrangler', name)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, body)
  return path
}

let child = null
async function start(config) {
  child = spawn(
    resolve(api, 'node_modules/.bin/wrangler'),
    ['dev', '-c', config, '--port', String(PORT), '--ip', '127.0.0.1',
     '--local-protocol', 'http', '--persist-to', STATE, '--log-level', 'warn',
     '--var', `SETUP_TOKEN:${SETUP_TOKEN}`,
     '--var', 'SESSION_PEPPER:local-agent-pepper',
     '--var', 'INTEGRATION_KEY:local-agent-key-do-not-reuse',
     '--var', `GHL_BASE_URL:http://127.0.0.1:${MOCK_PORT}`,
     '--var', `CENSUS_BASE_URL:http://127.0.0.1:${MOCK_PORT}`],
    { cwd: api, stdio: ['ignore', 'pipe', 'pipe'], detached: true },
  )
  child.stdout.on('data', () => {})
  child.stderr.on('data', () => {})
  for (let i = 0; i < 90; i++) {
    try {
      const res = await fetch(`${BASE}/api/health`)
      if (res.ok) return await res.json()
    } catch { /* not up */ }
    await new Promise((r) => setTimeout(r, 1000))
  }
  throw new Error('wrangler dev never became healthy')
}

async function stop() {
  if (!child) return
  const dead = new Promise((r) => child.once('exit', r))
  try { process.kill(-child.pid, 'SIGTERM') } catch { child.kill('SIGTERM') }
  await Promise.race([dead, new Promise((r) => setTimeout(r, 8000))])
  child = null
  for (let i = 0; i < 30; i++) {
    try { await fetch(`${BASE}/api/health`) } catch { return }
    await new Promise((r) => setTimeout(r, 500))
  }
}

async function applySchema(config) {
  await new Promise((done, fail) => {
    const p = spawn(resolve(api, 'node_modules/.bin/wrangler'),
      ['d1', 'execute', 'allstar-db', '--local', '--persist-to', STATE, '--file', './schema.sql', '-c', config, '-y'],
      { cwd: api, stdio: 'ignore' })
    p.on('exit', (code) => (code === 0 ? done() : fail(new Error(`d1 execute exited ${code}`))))
  })
}

async function query(sql) {
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const run = promisify(execFile)
  const { stdout } = await run(resolve(api, 'node_modules/.bin/wrangler'),
    ['d1', 'execute', 'allstar-db', '--local', '--persist-to', STATE, '--json', '--command', sql],
    { cwd: api, maxBuffer: 8 * 1024 * 1024 })
  return JSON.parse(stdout.slice(stdout.indexOf('[')))[0]?.results ?? []
}

const q = (s) => String(s).replace(/'/g, "''")
const call = (path, opts = {}, token) =>
  fetch(`${BASE}${path}`, {
    ...opts,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...opts.headers },
  })
const agent = async (key, path, body, method) => {
  const res = await call(`/api/agent/v1/${path}`, body === undefined ? { method: method ?? 'GET' } : { method: method ?? 'POST', body: JSON.stringify(body) }, key)
  let json = null
  try { json = await res.json() } catch { /* empty */ }
  return { status: res.status, json, headers: res.headers }
}

const stamp = Date.now()
const OWNER = { email: `pipeline-owner-${stamp}@example.com`, password: 'correct-horse-battery-77' }
let mutationSeq = 0
const mid = () => `m_${stamp}_${++mutationSeq}`

/** Invite someone and sign in as them: the production path, not a row insert. */
async function mint(adminToken, name, role) {
  const email = `${name.toLowerCase()}-${stamp}@example.com`
  const password = `${name}-password-1234`
  const invite = await (await call('/api/invites', { method: 'POST', body: JSON.stringify({ email, name, role }) }, adminToken)).json()
  await fetch(invite.url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ password, confirm: password }),
  })
  const session = await (await call('/api/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) })).json()
  return { id: session.user.id, token: session.token }
}

const stg = (name) => `stg_${name}_${stamp}`
const S = {
  prospect: stg('prospect'),
  contacted: stg('contacted'),
  negotiation: stg('negotiation'),
  closed: stg('closed'),
  delayed: stg('delayed'),
  cancelled: stg('cancelled'),
}
const pipelineBody = (over = {}) => ({
  stages: [
    { id: S.prospect, name: 'Prospect', behavesAs: 'new', ghlStageId: 'ghl_s1' },
    { id: S.contacted, name: 'Lead Contacted', behavesAs: 'contacted', ghlStageId: 'ghl_s2' },
    { id: S.negotiation, name: 'Negotiation', behavesAs: 'quoted', ghlStageId: 'ghl_s3' },
    { id: S.closed, name: 'Sale Closed, Waiting for Install', behavesAs: 'won', ghlStageId: 'ghl_s4' },
    { id: S.delayed, name: 'Install Delayed', behavesAs: 'won', ghlStageId: 'ghl_s5' },
    { id: S.cancelled, name: 'Cancelled Orders', behavesAs: 'lost', ghlStageId: 'ghl_s8' },
  ],
  stageForStatus: { working: S.contacted, follow_up: S.contacted, appointment: S.negotiation },
  ...over,
})

try {
  rmSync(STATE, { recursive: true, force: true })
  const config = writeConfig('pipeline-smoke.toml')
  await start(config)
  await applySchema(config)
  await stop()
  await start(config)

  await call('/setup', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token: SETUP_TOKEN, clientName: 'Pipeline Test', name: 'Owner', email: OWNER.email, password: OWNER.password }),
  })
  const login = await call('/api/auth/login', { method: 'POST', body: JSON.stringify(OWNER) })
  ok(login.ok, `the owner can sign in (${login.status})`)
  const { token: session, user } = await login.json()
  const clientId = user.clientId
  const rep = await mint(session, 'Rowan', 'field_rep')
  const manager = await mint(session, 'Morgan', 'manager')
  ok(!!rep.token && !!manager.token, 'a rep and a manager can sign in')
  const sync = async (token, kind, payload) => {
    const res = await call('/api/mutations', { method: 'POST', body: JSON.stringify({ mutations: [{ id: mid(), kind, payload, createdAt: Date.now() }] }) }, token)
    const out = await res.json()
    return out.results?.[0]?.status
  }
  const connected = await call('/api/integrations/ghl', { method: 'POST', body: JSON.stringify({ token: 'pit-stand-in-token', locationId: 'loc_test' }) }, session)
  ok(connected.ok, 'the CRM connects (against the stand-in)', connected.status)
  const key = (await (await call('/api/integrations/agent-keys', { method: 'POST', body: JSON.stringify({ name: 'CRM assistant' }) }, session)).json()).key
  ok(!!key, 'an agent key is made')

  // Four doors: Working, Won (with a sale), Quoted, Do Not Contact.
  const L = { working: `p_work_${stamp}`, won: `p_won_${stamp}`, quoted: `p_quote_${stamp}`, dnc: `p_dnc_${stamp}` }
  for (const [status, id] of Object.entries(L)) {
    await query(`INSERT INTO properties (id, client_id, address1, city, state, zip, lat, lng, status, score, assigned_rep_id, updated_at)
                 VALUES ('${id}','${q(clientId)}','${status} street','Round Rock','TX','78664',30.5,-97.6,'${status}',50,'${rep.id}',${stamp})`)
  }
  await query(`INSERT INTO deals (id, client_id, property_id, rep_id, value, status, won_at, created_at, updated_at)
               VALUES ('deal_${L.won}','${q(clientId)}','${L.won}','${rep.id}',1000,'won',${stamp},${stamp},${stamp})`).catch(() => [])

  /* ===== 1. before anything is set up, nothing changes ===================== */
  {
    const lead = await agent(key, `leads/${L.working}`)
    ok(lead.status === 200 && lead.json?.lead?.stage === null, 'a company with no stages has no stage on any lead', JSON.stringify(lead.json?.lead?.stage))
    const meta = await agent(key, 'meta')
    ok(Array.isArray(meta.json?.stages) && meta.json.stages.length === 0, '/meta lists no stages')
  }

  /* ===== 2. who may change it, and what it refuses ======================== */
  {
    const asRep = await call('/api/pipeline', { method: 'PUT', body: JSON.stringify(pipelineBody()) }, rep.token)
    ok(asRep.status === 403, 'a rep cannot save the pipeline', asRep.status)
    const asManager = await call('/api/pipeline', { method: 'PUT', body: JSON.stringify(pipelineBody()) }, manager.token)
    ok(asManager.status === 403, 'nor can a manager: it is a company setting', asManager.status)
    const ghlAsRep = await call('/api/pipeline/ghl', {}, rep.token)
    ok(ghlAsRep.status === 403, 'a rep cannot read the CRM\'s pipelines', ghlAsRep.status)
    const readAsRep = await call('/api/pipeline', {}, rep.token)
    ok(readAsRep.status === 200, 'but anyone signed in reads the stages', readAsRep.status)

    const bad = async (body, why) => {
      const r = await call('/api/pipeline', { method: 'PUT', body: JSON.stringify(body) }, session)
      ok(r.status === 400, why, `${r.status} ${(await r.json().catch(() => ({}))).error ?? ''}`)
    }
    const base = pipelineBody()
    await bad({ ...base, stages: [...base.stages, { name: 'prospect', behavesAs: 'new' }] }, 'two stages with one name are refused')
    await bad({ ...base, stages: [{ name: 'Odd', behavesAs: 'sold' }] }, 'a stage must behave as a real status')
    await bad({ ...base, stages: [{ name: 'A', behavesAs: 'new', ghlStageId: 'x' }, { name: 'B', behavesAs: 'won', ghlStageId: 'x' }], stageForStatus: {} }, 'two stages cannot share a GoHighLevel stage')
    await bad({ ...base, stageForStatus: { won: 'stg_nowhere_1234' } }, 'a status cannot land on a stage that is not in the list')
    await bad({ ...base, stages: [{ id: 'abc', name: 'A', behavesAs: 'new' }], stageForStatus: {} }, 'an id the app did not make is refused')
    await bad({ stages: Array.from({ length: 51 }, (_, i) => ({ name: `S${i}`, behavesAs: 'new' })) }, 'more than 50 stages are refused')
    const stillEmpty = await (await call('/api/pipeline', {}, session)).json()
    ok(stillEmpty.pipeline?.stages?.length === 0, 'and a refused list changes nothing')
  }

  /* ===== 3. GoHighLevel's stages, for the editor ========================== */
  {
    const res = await call('/api/pipeline/ghl', {}, session)
    const body = await res.json()
    const names = body.pipelines?.[0]?.stages?.map((s) => s.name)
    ok(res.status === 200 && body.pipelines?.[0]?.name === 'Sales Pipeline', 'an admin loads their GoHighLevel pipelines', res.status)
    ok(names?.[0] === 'Prospect' && names?.[1] === 'Lead Contacted' && names?.[3] === 'Cancelled Orders', 'with the stages in their order', names?.join(' / '))
    const saved = await (await call('/api/pipeline', {}, session)).json()
    ok(saved.pipeline?.stages?.length === 0, 'and nothing is saved by looking')
  }

  /* ===== 4. saving it: every lead whose stage changes goes on the feed ===== */
  let cursor
  {
    cursor = (await agent(key, 'changes?after=latest')).json?.next_after
    const res = await call('/api/pipeline', { method: 'PUT', body: JSON.stringify(pipelineBody()) }, session)
    const body = await res.json()
    ok(res.status === 200 && body.pipeline?.stages?.length === 6, 'an admin saves six stages', res.status)
    ok(body.pipeline?.stages?.[4]?.name === 'Install Delayed' && body.pipeline?.stages?.[4]?.position === 4, 'in the order sent')
    ok(body.leadsAffected === 3, 'three leads now show a stage (DNC has none)', body.leadsAffected)
    const feed = await agent(key, `changes?after=${cursor}`)
    const ids = new Set(feed.json?.changes?.map((c) => c.lead_id))
    ok(ids.has(L.working) && ids.has(L.won) && ids.has(L.quoted) && !ids.has(L.dnc), 'and exactly those are on the feed', [...ids].join(','))
    const work = feed.json?.changes?.find((c) => c.lead_id === L.working)?.lead
    ok(work?.stage?.name === 'Lead Contacted' && work?.stage?.ghl_stage_id === 'ghl_s2', 'Working lands on the stage chosen for it', work?.stage?.name)
    ok(work?.status === 'working', 'and stays Working')
    const won = feed.json?.changes?.find((c) => c.lead_id === L.won)?.lead
    ok(won?.stage?.name === 'Sale Closed, Waiting for Install' && won?.stage?.behaves_as === 'won', 'Won lands on the first Won stage', won?.stage?.name)
    cursor = feed.json?.next_after

    const again = await call('/api/pipeline', { method: 'PUT', body: JSON.stringify(pipelineBody()) }, session)
    ok((await again.json()).leadsAffected === 0, 'saving the same pipeline again moves nobody')
    const audit = await query(`SELECT detail FROM audit_log WHERE client_id = '${q(clientId)}' AND action = 'pipeline.changed'`)
    ok(audit.length === 2, 'each save is in the audit log', audit.length)

    const meta = await agent(key, 'meta')
    ok(meta.json?.stages?.length === 6 && meta.json?.stages?.[3]?.ghl_stage_id === 'ghl_s4', '/meta lists the stages with their GoHighLevel ids')
    ok(meta.json?.stage_for_status?.working === S.contacted && meta.json?.stage_for_status?.won === S.closed && meta.json?.stage_for_status?.dnc === null,
      'and where each status lands', JSON.stringify(meta.json?.stage_for_status))

    const boot = await (await call('/api/bootstrap', {}, rep.token)).json()
    ok(boot.pipeline?.stages?.length === 6, 'a rep\'s phone gets the stages')
  }

  /* ===== 5. the agent moves leads by GoHighLevel stage ===================== */
  {
    const delayed = await agent(key, 'leads/upsert', { lead_id: L.won, ghl_stage_id: 'ghl_s5' })
    ok(delayed.json?.result === 'updated' && delayed.json?.changed?.includes('stage'), 'the agent moves a sold lead to Install Delayed', delayed.json?.result)
    ok(delayed.json?.lead?.status === 'won' && delayed.json?.lead?.stage?.name === 'Install Delayed', 'it stays Won, now in that stage', `${delayed.json?.lead?.status}/${delayed.json?.lead?.stage?.name}`)
    ok(delayed.json?.lead?.sale?.status === 'won' && delayed.json?.lead?.sale?.value === 1000, 'and its sale is untouched', delayed.json?.lead?.sale?.value)

    const sold = await agent(key, 'leads/upsert', { lead_id: L.quoted, ghl_stage_id: 'ghl_s4' })
    ok(sold.json?.lead?.status === 'won' && sold.json?.lead?.sale?.status === 'won', 'a Quoted lead moved to a sold stage becomes Won, with a sale', `${sold.json?.lead?.status}/${sold.json?.lead?.sale?.status}`)

    const backwards = await agent(key, 'leads/upsert', { lead_id: L.working, ghl_stage_id: 'ghl_s2' })
    ok(backwards.json?.result === 'unchanged' && backwards.json?.lead?.status === 'working', 'Lead Contacted leaves a Working lead Working: nothing moves backwards', `${backwards.json?.result}/${backwards.json?.lead?.status}`)

    const both = await agent(key, 'leads/upsert', { lead_id: L.working, ghl_stage_id: 'ghl_s4', status: 'won' })
    ok(both.json?.result === 'invalid', 'a stage and a status together are refused', both.json?.message)
    const unknown = await agent(key, 'leads/upsert', { lead_id: L.working, ghl_stage_id: 'ghl_nope' })
    ok(unknown.json?.result === 'unchanged' && unknown.json?.warnings?.some((w) => w.startsWith('stage_not_found')), 'an unpaired GoHighLevel stage changes nothing, and says so', unknown.json?.warnings?.[0])

    const dnc = await agent(key, 'leads/upsert', { lead_id: L.dnc, ghl_stage_id: 'ghl_s4' })
    ok(dnc.json?.lead?.status === 'dnc' && dnc.json?.lead?.stage === null && dnc.json?.warnings?.some((w) => w.startsWith('dnc_protected')),
      'a Do Not Contact is not moved to a sold stage by accident', `${dnc.json?.lead?.status}`)
    const lifted = await agent(key, 'leads/upsert', { lead_id: L.dnc, ghl_stage_id: 'ghl_s4', allow_dnc_lift: true })
    ok(lifted.json?.lead?.status === 'won', 'unless the agent says so', lifted.json?.lead?.status)

    const echo = await agent(key, `changes?after=${cursor}`)
    ok(echo.json?.changes?.length === 0, 'none of the agent\'s moves come back on the feed', echo.json?.changes?.length)
  }

  /* ===== 6. the office puts a lead in a stage ============================= */
  {
    ok(await sync(rep.token, 'property.stage', { propertyId: L.working, stageId: S.negotiation }) === 'rejected', 'a rep cannot put a lead in a stage')
    ok(await sync(manager.token, 'property.stage', { propertyId: L.working, stageId: S.negotiation }) === 'applied', 'a manager can')
    const lead = (await agent(key, `leads/${L.working}`)).json?.lead
    ok(lead?.stage?.name === 'Negotiation' && lead?.status === 'quoted', 'Working moved to Negotiation becomes Quoted', `${lead?.stage?.name}/${lead?.status}`)
    const feed = await agent(key, `changes?after=${cursor}`)
    ok(feed.json?.changes?.some((c) => c.lead_id === L.working), 'and goes on the feed for the CRM')
    cursor = feed.json?.next_after
    const act = await query(`SELECT summary FROM activity WHERE property_id = '${L.working}' AND summary LIKE 'Stage set to Negotiation%'`)
    ok(act.length === 1, 'with a line in the lead\'s history', act[0]?.summary)
    ok(await sync(manager.token, 'property.stage', { propertyId: L.working, stageId: 'stg_gone_12345' }) === 'rejected', 'a stage that does not exist is refused')

    // A status set by hand lets go of a stage that no longer fits it.
    ok(await sync(manager.token, 'property.status', { id: L.working, status: 'won' }) === 'applied', 'the office marks it Won')
    const won = (await agent(key, `leads/${L.working}`)).json?.lead
    ok(won?.stage?.name === 'Sale Closed, Waiting for Install', 'and it shows the stage Won lands on', won?.stage?.name)
    const boot = await (await call('/api/bootstrap', {}, manager.token)).json()
    ok(boot.properties?.find((p) => p.id === L.working)?.stageId === S.negotiation, 'the phone has the choice, and works the stage out the same way')
    cursor = (await agent(key, `changes?after=${cursor}`)).json?.next_after
  }

  /* ===== 7. renaming and deleting stages ================================== */
  {
    const renamed = pipelineBody()
    renamed.stages[4] = { ...renamed.stages[4], name: 'Install Delayed (weather)' }
    const res = await (await call('/api/pipeline', { method: 'PUT', body: JSON.stringify(renamed) }, session)).json()
    const feed = await agent(key, `changes?after=${cursor}`)
    const ids = feed.json?.changes?.map((c) => c.lead_id) ?? []
    ok(res.leadsAffected === 1 && ids.length === 1 && ids[0] === L.won, 'renaming a stage puts only its leads on the feed', ids.join(','))
    ok(feed.json?.changes?.[0]?.lead?.stage?.name === 'Install Delayed (weather)', 'with the new name')
    cursor = feed.json?.next_after

    const without = pipelineBody()
    without.stages.splice(4, 1)
    const del = await (await call('/api/pipeline', { method: 'PUT', body: JSON.stringify(without) }, session)).json()
    ok(del.pipeline?.stages?.length === 5, 'a stage is deleted', del.pipeline?.stages?.length)
    const lead = (await agent(key, `leads/${L.won}`)).json?.lead
    ok(lead?.stage?.name === 'Sale Closed, Waiting for Install' && lead?.status === 'won', 'its leads go to the stage their status lands on, still Won', lead?.stage?.name)
    const rows = await query(`SELECT stage_id IS NULL AS gone, typeof(stage_id) AS t FROM properties WHERE id = '${L.won}'`)
    ok(rows.length === 1 && Number(rows[0].gone) === 1, 'and keep no pointer to the deleted stage', JSON.stringify(rows))
    const feed2 = await agent(key, `changes?after=${cursor}`)
    ok(feed2.json?.changes?.some((c) => c.lead_id === L.won), 'and are on the feed')

    const other = await call('/api/pipeline', { method: 'PUT', body: JSON.stringify({ stages: [], stageForStatus: {} }) }, session)
    ok(other.status === 200 && (await agent(key, `leads/${L.won}`)).json?.lead?.stage === null, 'clearing the pipeline leaves leads with just their status')
  }

  /* ===== 8. Already Fiber: its own outcome and status ===================== */
  {
    const house = `p_fiber_${stamp}`
    await query(`INSERT INTO properties (id, client_id, address1, city, state, zip, lat, lng, status, score, assigned_rep_id, updated_at)
                 VALUES ('${house}','${q(clientId)}','1 Fiber Way','Crescent City','CA','95531',41.75,-124.2,'new',50,'${rep.id}',${stamp})`)
    const meta = await agent(key, 'meta')
    ok(meta.json?.statuses?.some((st) => st.code === 'already_fiber' && st.label === 'Already Fiber'), '/meta lists the Already Fiber status')
    ok(meta.json?.outcomes?.some((o) => o.code === 'already_fiber' && o.sets_status === 'already_fiber'), 'and the outcome that sets it')

    const before = (await agent(key, 'changes?after=latest')).json?.next_after
    ok(await sync(rep.token, 'visit.complete', { id: `v_fiber_${stamp}`, propertyId: house, outcome: 'already_fiber', endedAt: Date.now() }) === 'applied', 'a rep marks a door Already Fiber')
    const lead = (await agent(key, `leads/${house}`)).json?.lead
    ok(lead?.status === 'already_fiber' && lead?.last_outcome === 'already_fiber', 'the lead is Already Fiber, not Lost', `${lead?.status}/${lead?.last_outcome}`)
    ok(lead?.sale === null && lead?.dnc === false, 'with no sale, and still contactable')
    const feed = await agent(key, `changes?after=${before}`)
    ok(feed.json?.changes?.some((c) => c.lead_id === house), 'it goes on the feed for the CRM')
    const repBoot = await (await call('/api/bootstrap', {}, rep.token)).json()
    ok(repBoot.properties?.find((p) => p.id === house)?.status === 'already_fiber', 'the next rep\'s phone has it as Already Fiber')

    ok(await sync(rep.token, 'visit.complete', { id: `v_fiber2_${stamp}`, propertyId: house, outcome: 'interested', endedAt: Date.now() + 1000 }) === 'applied', 'months later a rep knocks again')
    ok((await agent(key, `leads/${house}`)).json?.lead?.status === 'working', 'and it is a live lead again')
    ok(await sync(manager.token, 'property.status', { id: house, status: 'already_fiber' }) === 'applied', 'the office can set it by hand too')

    const settings = await call('/api/settings', { method: 'POST', body: JSON.stringify({ settings: { outcomes: [{ code: 'already_fiber', label: 'Has Fiber', order: 0 }] } }) }, session)
    ok(settings.ok, 'an admin can rename and reorder the new outcome', settings.status)
  }
} finally {
  await stop().catch(() => {})
  mock.close()
  rmSync(STATE, { recursive: true, force: true })
}

if (fails.length) {
  console.log(`\n${fails.length} failed:`)
  fails.forEach((f) => console.log(`  - ${f}`))
  process.exit(1)
}
console.log('\n=== pipeline stages: set up by the company, followed by every lead, and kept in step with the CRM ===')
