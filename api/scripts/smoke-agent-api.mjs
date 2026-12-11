import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * The agent API, both directions, against a real Worker and a real database.
 *
 * What this has to prove, because each is a way a CRM sync quietly goes wrong:
 *
 *   App → CRM   every change a person makes lands on the feed, in order, with
 *               the rep, the plan and value, the notes and Do Not Contact; an
 *               erasure shows up as a deletion.
 *   CRM → App   a lead is matched to the door it belongs to (no second pin),
 *               the rep is matched by email, a stage moves the status and opens
 *               or cancels the sale, notes are idempotent, a Do Not Contact is
 *               not lifted by accident, and nothing is guessed when it is
 *               ambiguous.
 *   No echo     what the agent writes never comes back to it on the feed, and
 *               is never queued for the built-in push.
 *   Security    no key, a wrong key, a revoked key, an orphaned key and another
 *               company's key all fail; a key is stored only as a hash; a burst
 *               meets a 429; oversized and malformed input is refused.
 *
 * Stand-ins for the Census geocoder and GoHighLevel share one local server.
 */

const here = dirname(fileURLToPath(import.meta.url))
const api = resolve(here, '..')
const PORT = Number(process.env.PORT || 8895)
const MOCK_PORT = Number(process.env.MOCK_PORT || 8896)
const BASE = `http://127.0.0.1:${PORT}`
const SETUP_TOKEN = 'local-setup-token'
const STATE = resolve(api, '.wrangler/agent-api-state')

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
const OWNER = { email: `agent-owner-${stamp}@example.com`, password: 'correct-horse-battery-99' }
const REP_EMAIL = `rep-${stamp}@example.com`
let mutationSeq = 0
const mid = () => `m_${stamp}_${++mutationSeq}`

try {
  rmSync(STATE, { recursive: true, force: true })
  const config = writeConfig('agent-api-smoke.toml')
  await start(config)
  await applySchema(config)
  await stop()
  await start(config)

  await call('/setup', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token: SETUP_TOKEN, clientName: 'AllStar Test', name: 'Owner', email: OWNER.email, password: OWNER.password }),
  })
  const login = await call('/api/auth/login', { method: 'POST', body: JSON.stringify(OWNER) })
  ok(login.ok, `the owner can sign in (${login.status})`)
  const { token: session, user } = await login.json()
  const clientId = user.clientId
  const sync = async (kind, payload) => {
    const res = await call('/api/mutations', { method: 'POST', body: JSON.stringify({ mutations: [{ id: mid(), kind, payload, createdAt: Date.now() }] }) }, session)
    const out = await res.json()
    return out.results?.[0]?.status
  }

  // A rep, a plan, and a connected CRM.
  await query(`INSERT INTO users (id, client_id, email, name, role, active, created_at)
               VALUES ('u_rep_${stamp}','${q(clientId)}','${REP_EMAIL}','Riley Rep','field_rep',1,${stamp})`)
  await query(`INSERT INTO plans (id, client_id, name, value, active, sort, created_at, updated_at)
               VALUES ('plan_gig_${stamp}','${q(clientId)}','Gig 1000',1200,1,0,${stamp},${stamp})`)
  const connected = await call('/api/integrations/ghl', { method: 'POST', body: JSON.stringify({ token: 'pit-stand-in-token', locationId: 'loc_test' }) }, session)
  ok(connected.ok, 'the CRM connects (against the stand-in)', connected.status)

  /* ===== 1. keys: made by an admin, shown once, stored as a hash ======== */
  let key
  {
    const none = await agent(undefined, 'me')
    ok(none.status === 401, 'no key is refused', none.status)
    const junk = await agent('alsk_' + 'x'.repeat(43), 'me')
    ok(junk.status === 401, 'a well-formed key nobody issued is refused', junk.status)
    const session401 = await agent(session, 'me')
    ok(session401.status === 401, 'a user session is not an API key', session401.status)

    const bad = await call('/api/integrations/agent-keys', { method: 'POST', body: '{}' }, session)
    ok(bad.status === 400, 'a key needs a name', bad.status)
    const made = await call('/api/integrations/agent-keys', { method: 'POST', body: JSON.stringify({ name: 'Hermes' }) }, session)
    const out = await made.json()
    key = out.key
    ok(made.status === 201 && /^alsk_[A-Za-z0-9_-]{43}$/.test(key ?? ''), 'an admin can make a key', made.status)
    ok(made.headers.get('cache-control') === 'no-store', 'and the response is not cacheable')

    const list = await (await call('/api/integrations/agent-keys', {}, session)).json()
    ok(list.keys?.length === 1 && list.keys[0].hint === `••••${key.slice(-4)}`, 'the list shows a hint', list.keys?.[0]?.hint)
    ok(!JSON.stringify(list).includes(key), 'and never the key')
    const rows = await query(`SELECT * FROM api_keys`)
    ok(!JSON.stringify(rows).includes(key), 'the database holds no copy of the key')
    ok(rows[0]?.key_hash === createHash('sha256').update(key).digest('hex'), 'only its SHA-256')
    const audit = await query(`SELECT detail FROM audit_log WHERE action = 'api_key.created'`)
    ok(audit.length === 1 && !String(audit[0].detail).includes(key), 'the audit log records it, without the key')

    const me = await agent(key, 'me')
    ok(me.status === 200 && me.json?.company === 'AllStar Test', 'the key reads its own company', me.json?.company)
    ok(!me.headers.get('access-control-allow-origin'), 'and the agent API sends no CORS header')
  }

  /* ===== 2. App → CRM: what a rep does lands on the feed ================ */
  const door = `p_door_${stamp}`
  let cursor = 0
  {
    const start = await agent(key, 'changes?after=latest')
    ok(start.status === 200 && typeof start.json?.next_after === 'number', '"after=latest" gives a starting point', start.json?.next_after)

    // A rep adds a door with a name only — the case the built-in push drops.
    ok(await sync('property.status', {
      id: door, created: true, address1: '13224 Gaffney Lane', city: 'Round Rock', state: 'TX', zip: '78664',
      lat: 30.51, lng: -97.68, contacts: [{ id: `c_${stamp}`, name: 'Pat Doorstep', isPrimary: true }],
    }) === 'applied', 'a rep adds a door')
    ok(await sync('visit.complete', { id: `v1_${stamp}`, propertyId: door, outcome: 'interested', endedAt: Date.now() }) === 'applied', 'and marks it Interested')

    const feed = await agent(key, `changes?after=${cursor}`)
    const entry = feed.json?.changes?.find((c) => c.lead_id === door)
    ok(feed.json?.changes?.length === 1 && !!entry, 'the feed has the lead once, not once per edit', feed.json?.changes?.length)
    ok(entry?.lead?.status === 'working' && entry?.lead?.last_outcome === 'interested', 'as Working, from Interested', `${entry?.lead?.status}/${entry?.lead?.last_outcome}`)
    ok(entry?.lead?.contact?.first_name === 'Pat' && entry?.lead?.contact?.last_name === 'Doorstep', 'with the homeowner, name split for the CRM')
    ok(entry?.lead?.rep?.email === OWNER.email, 'and the rep who knocked, by email', entry?.lead?.rep?.email)
    ok(entry?.lead?.address?.address1 === '13224 Gaffney Lane' && entry?.lead?.address?.zip === '78664', 'and the address')
    cursor = feed.json?.next_after

    ok(await sync('note.create', { id: `n_${stamp}`, propertyId: door, body: 'Wants fiber, call after 5', createdAt: Date.now() }) === 'applied', 'a note is added')
    ok(await sync('visit.complete', { id: `v2_${stamp}`, propertyId: door, outcome: 'sold', endedAt: Date.now(), deal: { planId: `plan_gig_${stamp}` } }) === 'applied', 'and the door is Sold on a plan')
    const after = await agent(key, `changes?after=${cursor}`)
    const sold = after.json?.changes?.find((c) => c.lead_id === door)?.lead
    ok(sold?.status === 'won' && sold?.sale?.status === 'won', 'the feed shows the sale', `${sold?.status}/${sold?.sale?.status}`)
    ok(sold?.plan?.name === 'Gig 1000' && sold?.value === 1200, 'with the plan and its value', `${sold?.plan?.name}/${sold?.value}`)
    ok(sold?.notes?.[0]?.body === 'Wants fiber, call after 5' && sold?.notes?.[0]?.source === 'app', 'and the note, marked as the app\'s')
    ok(after.json?.changes?.[0]?.seq > cursor, 'and positions only move forward', `${cursor} → ${after.json?.changes?.[0]?.seq}`)
    cursor = after.json?.next_after

    const again = await agent(key, `changes?after=${cursor}`)
    ok(again.json?.changes?.length === 0 && again.json?.next_after === cursor, 'a caught-up feed is empty and keeps its place')

    // The office reassigns it from the console.
    const assign = await call('/api/properties/assign', { method: 'POST', body: JSON.stringify({ propertyIds: [door], repId: `u_rep_${stamp}` }) }, session)
    ok(assign.ok, 'the office reassigns the lead', assign.status)
    const reassigned = await agent(key, `changes?after=${cursor}`)
    ok(reassigned.json?.changes?.[0]?.lead?.rep?.email === REP_EMAIL, 'and the new rep is on the feed', reassigned.json?.changes?.[0]?.lead?.rep?.email)
    cursor = reassigned.json?.next_after
  }

  /* ===== 3. CRM → App: the agent writes back ============================ */
  {
    // The order sheet's contact for the same house, spelled differently.
    const same = await agent(key, 'leads/upsert', {
      ghl_contact_id: 'ghl_orders_1', ghl_opportunity_id: 'opp_orders_1',
      first_name: 'Pat', last_name: 'Doorstep', phone: '(512) 555-0101', email: 'pat@example.com',
      address1: '13224 GAFFNEY LN.', city: 'Round Rock', zip: '78664-1234',
      rep_email: REP_EMAIL, status: 'won', crm_stage: 'Sale Closed, Waiting for Install',
    })
    ok(same.json?.result === 'updated' && same.json?.lead_id === door, 'the order sheet\'s contact attaches to the door, not a second pin', `${same.json?.result}/${same.json?.matched_by}`)
    ok(same.json?.matched_by === 'address', 'matched by address despite "Ln." vs "Lane" and ZIP+4')
    const pins = await query(`SELECT COUNT(*) AS n FROM properties WHERE client_id = '${q(clientId)}'`)
    ok(Number(pins[0]?.n) === 1, 'still exactly one lead', pins[0]?.n)
    ok(same.json?.lead?.contact?.phone === '(512) 555-0101' && same.json?.lead?.contact?.email === 'pat@example.com', 'blank phone and email are filled in')
    ok(same.json?.lead?.ghl?.contact_id === 'ghl_orders_1' && same.json?.lead?.ghl?.opportunity_id === 'opp_orders_1', 'and both CRM ids are linked')
    ok(same.json?.lead?.crm_stage === 'Sale Closed, Waiting for Install', 'the stage label is kept')

    const echo = await agent(key, `changes?after=${cursor}`)
    ok(echo.json?.changes?.length === 0, 'what the agent wrote does not come back on the feed', echo.json?.changes?.length)
    const outbox = await query(`SELECT COUNT(*) AS n FROM integration_outbox WHERE payload LIKE '%${door}%' AND created_at > ${Date.now() - 5000}`)
    ok(Number(outbox[0]?.n) === 0, 'and is not queued for the built-in push either', outbox[0]?.n)

    const replay = await agent(key, 'leads/upsert', { ghl_contact_id: 'ghl_orders_1', rep_email: REP_EMAIL, status: 'won', crm_stage: 'Sale Closed, Waiting for Install' })
    ok(replay.json?.result === 'unchanged' && replay.json?.matched_by === 'ghl_contact_id', 'the same write again changes nothing', replay.json?.result)

    // Install delayed, value corrected, a CRM note.
    const moved = await agent(key, 'leads/upsert', {
      lead_id: door, crm_stage: 'Install Delayed', value: 1500,
      notes: [{ id: 'ghl_note_1', body: 'Install pushed to Friday' }],
    })
    ok(moved.json?.changed?.includes('value') && moved.json?.lead?.value === 1500, 'the sale value can be corrected', moved.json?.lead?.value)
    ok(moved.json?.lead?.sale?.status === 'won' && moved.json?.lead?.status === 'won', 'a post-sale stage leaves the lead Won')
    const crmNote = moved.json?.lead?.notes?.find((n) => n.body === 'Install pushed to Friday')
    ok(crmNote?.source === 'crm', 'the CRM note arrives, marked as the CRM\'s')
    const noteAgain = await agent(key, 'leads/upsert', { lead_id: door, notes: [{ id: 'ghl_note_1', body: 'Install pushed to Friday' }] })
    ok(noteAgain.json?.result === 'unchanged', 'and is not duplicated when sent again')
    const sale = await query(`SELECT value, override_reason FROM deals WHERE property_id = '${door}'`)
    ok(Number(sale[0]?.value) === 1500 && /CRM/.test(sale[0]?.override_reason ?? ''), 'the override says where it came from', sale[0]?.override_reason)

    // Cancelled order: the sale is cancelled.
    const cancelled = await agent(key, 'leads/upsert', { lead_id: door, status: 'lost', crm_stage: 'Cancelled Orders' })
    ok(cancelled.json?.lead?.status === 'lost' && cancelled.json?.lead?.sale?.status === 'cancelled', 'a cancelled order cancels the sale', `${cancelled.json?.lead?.status}/${cancelled.json?.lead?.sale?.status}`)
    const act = await query(`SELECT summary FROM activity WHERE property_id = '${door}' AND type = 'status' ORDER BY at DESC LIMIT 1`)
    ok(/from the CRM/.test(act[0]?.summary ?? ''), 'and the lead\'s history says the CRM did it', act[0]?.summary)

    // A lead that starts in the CRM.
    const fresh = await agent(key, 'leads/upsert', {
      ghl_contact_id: 'ghl_new_1', name: 'Morgan Newlead', phone: '512-555-0202',
      address1: '500 Oak Street', city: 'Round Rock', state: 'TX', zip: '78664',
      rep_email: REP_EMAIL, status: 'appointment', crm_stage: 'Lead Contacted', value: 900,
    })
    ok(fresh.json?.result === 'created' && fresh.json?.placed === true, 'a lead that starts in the CRM is created, with a pin', `${fresh.json?.result}/${fresh.json?.placed}`)
    ok(fresh.json?.lead?.rep?.email === REP_EMAIL && fresh.json?.lead?.status === 'appointment', 'assigned to the rep by email, at the right status')
    ok(fresh.json?.lead?.value === 900, 'with its value as the open estimate', fresh.json?.lead?.value)
    const freshFeed = await agent(key, `changes?after=${cursor}`)
    ok(!freshFeed.json?.changes?.some((c) => c.lead_id === fresh.json?.lead_id), 'and is not echoed back on the feed')

    // Unknown rep: unassigned, with a warning.
    const gone = await agent(key, 'leads/upsert', { lead_id: fresh.json?.lead_id, rep_email: 'norep@example.com' })
    ok(gone.json?.lead?.rep === null && gone.json?.warnings?.some((w) => w.startsWith('rep_not_found')), 'a rep who is not on the team leaves the lead unassigned, and says so')

    // A different house, same phone as the first: refuse to guess.
    const landlord = await agent(key, 'leads/upsert', { name: 'Pat Doorstep', phone: '512.555.0101', address1: '77 Elm St', city: 'Round Rock', zip: '78664' })
    ok(landlord.json?.result === 'ambiguous' && landlord.json?.candidates?.includes(door), 'a new address whose phone belongs to another lead is not merged', landlord.json?.result)
    const forced = await agent(key, 'leads/upsert', { name: 'Pat Doorstep', phone: '512.555.0101', address1: '77 Elm St', city: 'Round Rock', zip: '78664', force_create: true })
    ok(forced.json?.result === 'created', 'unless the agent says to create it', forced.json?.result)
    const byPhone = await agent(key, 'leads/upsert', { phone: '+1 512 555 0202', crm_stage: 'Negotiation' })
    ok(byPhone.json?.result === 'updated' && byPhone.json?.matched_by === 'phone' && byPhone.json?.lead_id === fresh.json?.lead_id, 'with no address, a unique phone finds the lead', byPhone.json?.matched_by)

    // Do Not Contact is protected.
    ok(await sync('visit.complete', { id: `v3_${stamp}`, propertyId: fresh.json?.lead_id, outcome: 'do_not_contact', endedAt: Date.now() }) === 'applied', 'a rep marks a door Do Not Contact')
    const dncFeed = await agent(key, `changes?after=${cursor}`)
    const dncLead = dncFeed.json?.changes?.find((c) => c.lead_id === fresh.json?.lead_id)?.lead
    ok(dncLead?.dnc === true, 'the feed says dnc: true')
    cursor = dncFeed.json?.next_after
    const lift = await agent(key, 'leads/upsert', { lead_id: fresh.json?.lead_id, status: 'working' })
    ok(lift.json?.lead?.status === 'dnc' && lift.json?.warnings?.some((w) => w.startsWith('dnc_protected')), 'the CRM cannot lift it by accident')
    const lifted = await agent(key, 'leads/upsert', { lead_id: fresh.json?.lead_id, status: 'working', allow_dnc_lift: true })
    ok(lifted.json?.lead?.status === 'working', 'only when it says so in so many words')

    // Dry run.
    const before = await query(`SELECT COUNT(*) AS n FROM properties`)
    const dry = await agent(key, 'leads/upsert', { address1: '1 Dry Run Rd', city: 'Round Rock', zip: '78664', dry_run: true })
    const afterDry = await query(`SELECT COUNT(*) AS n FROM properties`)
    ok(dry.json?.dry_run === true && dry.json?.result === 'created' && before[0].n === afterDry[0].n, 'a dry run reports and writes nothing')

    // Batch, with one bad item that does not sink the rest.
    const batch = await agent(key, 'leads/upsert', { leads: [{ lead_id: door, crm_stage: 'Need Review' }, { status: 'sold-ish' }] })
    ok(batch.json?.results?.[0]?.result === 'updated' && batch.json?.results?.[1]?.result === 'invalid', 'a batch answers per lead', batch.json?.results?.map((r) => r.result).join(','))
  }

  /* ===== 4. erasure travels, and is not undone by the CRM ================ */
  {
    const erased = await call('/api/leads/erase', { method: 'DELETE', body: JSON.stringify({ propertyId: door, reason: 'Homeowner asked to be removed' }) }, session)
    ok(erased.ok, 'the office erases the first door', erased.status)
    const feed = await agent(key, `changes?after=${cursor}`)
    const gone = feed.json?.changes?.find((c) => c.lead_id === door)
    ok(gone?.deleted === true && gone?.lead === null, 'the feed reports it deleted, with nothing about the person')
    cursor = feed.json?.next_after
    const back = await agent(key, 'leads/upsert', { ghl_contact_id: 'ghl_orders_1', name: 'Pat Doorstep', address1: '13224 Gaffney Lane', city: 'Round Rock', state: 'TX', zip: '78664' })
    ok(back.json?.result === 'blocked', 'and the CRM cannot bring the household back', back.json?.result)
  }

  /* ===== 5. the built-in push: DND, and the off switch =================== */
  {
    const door2 = `p_door2_${stamp}`
    await sync('property.status', { id: door2, created: true, address1: '9 Birch Ct', city: 'Round Rock', zip: '78664', lat: 30.5, lng: -97.6, contacts: [{ id: `c2_${stamp}`, name: 'Lee Quiet', phone: '512-555-0303', isPrimary: true }] })
    await sync('visit.complete', { id: `v4_${stamp}`, propertyId: door2, outcome: 'do_not_contact', endedAt: Date.now() })
    const drained = await call('/api/integrations/ghl/drain', { method: 'POST', body: '{}' }, session)
    ok(drained.ok, 'the queue drains', drained.status)
    const sent = ghlRequests.filter((r) => r.body?.address1 === '9 Birch Ct').pop()
    ok(sent?.body?.dnd === true, 'a Do Not Contact lead is sent with dnd: true', JSON.stringify(sent?.body?.dnd))

    const off = await call('/api/integrations/ghl/settings', { method: 'PUT', body: JSON.stringify({ pushContacts: false }) }, session)
    ok(off.ok, 'the office can turn the built-in contact push off', off.status)
    const seen = await agent(key, 'settings')
    ok(seen.json?.built_in_sync_connected === true && seen.json?.built_in_contact_push === false, 'the agent sees it is off', JSON.stringify(seen.json))
    const agentOn = await agent(key, 'settings', { built_in_contact_push: true }, 'PATCH')
    ok(agentOn.json?.built_in_contact_push === true, 'the agent can switch it itself (on)', JSON.stringify(agentOn.json))
    const agentOff = await agent(key, 'settings', { built_in_contact_push: false }, 'PATCH')
    ok(agentOff.json?.built_in_contact_push === false, 'and off again', JSON.stringify(agentOff.json))
    const junkSetting = await agent(key, 'settings', { delete_everything: true }, 'PATCH')
    ok(junkSetting.status === 400, 'an unknown setting is refused', junkSetting.status)
    const badType = await agent(key, 'settings', { built_in_contact_push: 'no' }, 'PATCH')
    ok(badType.status === 400, 'and so is a setting of the wrong type', badType.status)
    const audit = await query(`SELECT COUNT(*) AS n FROM audit_log WHERE action = 'integration.settings_changed'`)
    ok(Number(audit[0]?.n) >= 3, 'each change is in the audit log', audit[0]?.n)
    const pending = await query(`SELECT COUNT(*) AS n FROM integration_outbox WHERE status = 'pending'`)
    await sync('note.create', { id: `n2_${stamp}`, propertyId: door2, body: 'x', createdAt: Date.now() })
    await sync('property.update', { id: door2, city: 'Round Rock' })
    const pendingAfter = await query(`SELECT COUNT(*) AS n FROM integration_outbox WHERE status = 'pending'`)
    ok(pendingAfter[0].n === pending[0].n, 'after which edits queue nothing for it', `${pending[0].n} → ${pendingAfter[0].n}`)
    const still = await agent(key, `changes?after=${cursor}`)
    ok(still.json?.changes?.some((c) => c.lead_id === door2), 'while the agent feed still carries them')
    const errs = await query(`SELECT COUNT(*) AS n FROM error_log WHERE route = 'crm.queue'`)
    ok(Number(errs[0]?.n) === 0, 'and no queue write failed along the way', errs[0]?.n)
  }

  /* ===== 5b. links against addresses, the webhook's limits, quieter feeds == */
  {
    const addr = (n) => ({ address1: `${n} Maple Ave`, city: 'Round Rock', state: 'TX', zip: '78664' })
    // One CRM contact (a landlord) who owns two houses, one opportunity each.
    const a = await agent(key, 'leads/upsert', { ...addr(10), name: 'Lana Lord', phone: '512-555-0404', ghl_contact_id: 'ghl_landlord', ghl_opportunity_id: 'opp_A' })
    const b = await agent(key, 'leads/upsert', { ...addr(12), ghl_opportunity_id: 'opp_B' })
    ok(a.json?.result === 'created' && b.json?.result === 'created', 'two houses, one CRM contact', `${a.json?.result}/${b.json?.result}`)
    const A = a.json?.lead_id
    const B = b.json?.lead_id

    const wrongHouse = await agent(key, 'leads/upsert', { ...addr(12), ghl_contact_id: 'ghl_landlord', status: 'won' })
    ok(wrongHouse.json?.result === 'conflict', 'a contact link with the other house\'s address is refused, not merged', wrongHouse.json?.result)
    const aNow = await agent(key, `leads/${A}`)
    ok(aNow.json?.lead?.status !== 'won', 'and the first house was not sold by it', aNow.json?.lead?.status)
    const byOpp = await agent(key, 'leads/upsert', { ...addr(12), ghl_contact_id: 'ghl_landlord', ghl_opportunity_id: 'opp_B', crm_stage: 'Negotiation' })
    ok(byOpp.json?.result === 'updated' && byOpp.json?.lead_id === B && byOpp.json?.matched_by === 'ghl_opportunity_id', 'the per-house opportunity id finds the right house', `${byOpp.json?.matched_by}`)
    const third = await agent(key, 'leads/upsert', { ...addr(14), ghl_contact_id: 'ghl_landlord' })
    ok(third.json?.result === 'ambiguous', 'a third, new house for that contact is a question', third.json?.result)
    const thirdForced = await agent(key, 'leads/upsert', { ...addr(14), ghl_contact_id: 'ghl_landlord', force_create: true })
    ok(thirdForced.json?.result === 'created' && thirdForced.json?.lead_id !== A, 'which force_create answers with a new house', thirdForced.json?.result)

    // ZIP on one side, only a city on the other: maybe another town.
    await query(`INSERT INTO properties (id, client_id, address1, city, lat, lng, status, score, updated_at) VALUES ('p_cityonly_${stamp}','${q(clientId)}','300 Pecan St','Georgetown',30.6,-97.7,'new',50,${stamp})`)
    const unsure = await agent(key, 'leads/upsert', { address1: '300 Pecan St', zip: '78664', dry_run: true })
    ok(unsure.json?.result === 'ambiguous', 'a ZIP-only address is not matched to a city-only lead', unsure.json?.result)

    // An open lead on a plan is worth the plan.
    await agent(key, 'leads/upsert', { lead_id: A, plan: 'gig 1000' })
    const priced = await agent(key, 'leads/upsert', { lead_id: A, value: 900 })
    ok(priced.json?.lead?.value === 1200 && priced.json?.warnings?.some((w) => w.startsWith('value_from_plan')), 'an open lead on a plan reads its plan price, and says why', `${priced.json?.lead?.value}`)

    // A rep switched off: their leads come back on the feed, rep.active false.
    await agent(key, 'leads/upsert', { lead_id: A, rep_email: REP_EMAIL })
    let at = (await agent(key, 'changes?after=latest')).json?.next_after
    const off = await call(`/api/users/u_rep_${stamp}/active`, { method: 'POST', body: JSON.stringify({ active: false }) }, session)
    ok(off.ok, 'the office switches the rep off', off.status)
    const repFeed = await agent(key, `changes?after=${at}`)
    const repLead = repFeed.json?.changes?.find((c) => c.lead_id === A)?.lead
    ok(repLead?.rep?.active === false, 'and their leads come back on the feed with rep.active: false', JSON.stringify(repLead?.rep))
    const onAgain = await call(`/api/users/u_rep_${stamp}/active`, { method: 'POST', body: JSON.stringify({ active: true }) }, session)
    ok(onAgain.ok, 'and back on', onAgain.status)

    // A plan renamed: every lead on it is on the feed.
    at = (await agent(key, 'changes?after=latest')).json?.next_after
    const renamed = await call(`/api/plans/plan_gig_${stamp}`, { method: 'PATCH', body: JSON.stringify({ name: 'Gig 1000 Plus' }) }, session)
    if (renamed.ok) {
      const planFeed = await agent(key, `changes?after=${at}`)
      ok(planFeed.json?.changes?.find((c) => c.lead_id === A)?.lead?.plan?.name === 'Gig 1000 Plus', 'a renamed plan puts its leads on the feed')
    } else {
      ok(false, 'the plan rename route answers', renamed.status)
    }

    // The webhook fills blanks: it never unassigns or moves a rep …
    const hookUrl = (await (await call('/api/integrations/ghl/webhook', { method: 'POST', body: '{}' }, session)).json()).url
    const post = (body) => fetch(hookUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json())
    await post({ type: 'ContactUpdate', locationId: 'loc_test', id: 'ghl_landlord_2', address1: '10 Maple Ave', city: 'Round Rock', postalCode: '78664', rep_email: 'norep@allstar.example' })
    const keptRep = await agent(key, `leads/${A}`)
    ok(keptRep.json?.lead?.rep?.email === REP_EMAIL, 'the webhook\'s "No Rep" does not take a rep off a lead', JSON.stringify(keptRep.json?.lead?.rep))
    // … and adds a second house for a known phone instead of dropping it.
    const second = await post({ type: 'ContactCreate', locationId: 'loc_test', id: 'ghl_landlord_3', phone: '512-555-0404', address1: '16 Maple Ave', city: 'Round Rock', postalCode: '78664' })
    ok(second.status === 'created', 'the webhook adds a new house whose phone is on another lead', JSON.stringify(second))

    // Erasing a second pin at a house does not hide the live lead there.
    const live = await agent(key, 'leads/upsert', { ...addr(20) })
    const pin = `p_pin_${stamp}`
    await sync('property.status', { id: pin, created: true, address1: '20 Maple Ave', city: 'Round Rock', state: 'TX', zip: '78664', lat: 30.5, lng: -97.6 })
    const erasePin = await call('/api/leads/erase', { method: 'DELETE', body: JSON.stringify({ propertyId: pin, reason: 'Duplicate pin' }) }, session)
    ok(erasePin.ok, 'the office erases a duplicate pin', erasePin.status)
    const tomb = await query(`SELECT COUNT(*) AS n FROM deletions WHERE entity_id = '${q(live.json?.lead_id)}'`)
    ok(Number(tomb[0]?.n) === 0, 'without tombstoning the live lead at the same address', tomb[0]?.n)

    // The webhook: a linked contact sent with another house's address adds that
    // house rather than filling the linked one's blanks with it.
    const beforeA = (await agent(key, `leads/${A}`)).json?.lead
    const moved = await post({ type: 'ContactUpdate', locationId: 'loc_test', id: 'ghl_landlord', address1: '18 Maple Ave', city: 'Round Rock', postalCode: '78665' })
    ok(moved.status === 'created', 'the webhook adds the other house for a linked contact', JSON.stringify(moved))
    const afterA = (await agent(key, `leads/${A}`)).json?.lead
    ok(afterA?.address?.zip === beforeA?.address?.zip && afterA?.address?.address1 === beforeA?.address?.address1, 'and leaves the linked house as it was')

    // updated_at moves for a change that never touches the lead row.
    const stampBefore = afterA?.updated_at
    await new Promise((r) => setTimeout(r, 5))
    await sync('note.create', { id: `n_upd_${stamp}`, propertyId: A, body: 'call after 6', createdAt: Date.now() })
    const afterNote = (await agent(key, `leads/${A}`)).json?.lead
    ok(afterNote?.updated_at > stampBefore, 'a note moves the lead\'s updated_at', `${stampBefore} → ${afterNote?.updated_at}`)

    // A rep's new email reaches the CRM through the feed.
    const before = (await agent(key, 'changes?after=latest')).json?.next_after
    const newEmail = `riley-new-${stamp}@example.com`
    const changedEmail = await call(`/api/users/u_rep_${stamp}/email`, { method: 'POST', body: JSON.stringify({ email: newEmail }) }, session)
    ok(changedEmail.ok, 'the office changes the rep\'s email', changedEmail.status)
    const emailFeed = await agent(key, `changes?after=${before}`)
    ok(emailFeed.json?.changes?.find((c) => c.lead_id === A)?.lead?.rep?.email === newEmail, 'and their leads come back on the feed with it')
  }

  /* ===== 6. another company, and keys that should no longer work ========= */
  {
    const other = `c_other_${stamp}`
    await query(`INSERT INTO clients (id, name, created_at) VALUES ('${other}','Elsewhere Inc',${stamp})`)
    await query(`INSERT INTO users (id, client_id, email, name, role, active, created_at) VALUES ('u_other_${stamp}','${other}','boss@elsewhere.example','Other Boss','client_admin',1,${stamp})`)
    const otherKey = 'alsk_' + 'O'.repeat(43)
    await query(`INSERT INTO api_keys (id, client_id, name, key_hash, key_hint, created_by, created_at)
                 VALUES ('ak_other','${other}','Theirs','${createHash('sha256').update(otherKey).digest('hex')}','OOOO','u_other_${stamp}',${stamp})`)

    const leads = await query(`SELECT id FROM properties WHERE client_id = '${q(clientId)}' LIMIT 1`)
    const peek = await agent(otherKey, `leads/${leads[0].id}`)
    ok(peek.status === 404, 'another company\'s key cannot read this company\'s lead', peek.status)
    const poke = await agent(otherKey, 'leads/upsert', { lead_id: leads[0].id, status: 'lost' })
    ok(poke.json?.result === 'not_found', 'or write to it by id', poke.json?.result)
    const theirFeed = await agent(otherKey, 'changes?after=0')
    ok(theirFeed.json?.changes?.length === 0, 'and its feed holds none of this company\'s changes', theirFeed.json?.changes?.length)
    const byAddress = await agent(otherKey, 'leads/upsert', { address1: '500 Oak Street', city: 'Round Rock', zip: '78664', dry_run: true })
    ok(byAddress.json?.lead_id === null, 'or find it by address')

    await query(`UPDATE users SET active = 0 WHERE id = 'u_other_${stamp}'`)
    const orphan = await agent(otherKey, 'me')
    ok(orphan.status === 401, 'a key stops working when the admin who made it is deactivated', orphan.status)

    // Rate limit.
    await query(`UPDATE api_keys SET window_start = ${Date.now()}, window_count = 300 WHERE client_id = '${q(clientId)}'`)
    const limited = await agent(key, 'me')
    ok(limited.status === 429 && Number(limited.headers.get('retry-after')) > 0, 'a burst meets a 429 with Retry-After', `${limited.status}/${limited.headers.get('retry-after')}`)
    await query(`UPDATE api_keys SET window_start = 0, window_count = 0 WHERE client_id = '${q(clientId)}'`)

    // Malformed and oversized.
    const notJson = await call('/api/agent/v1/leads/upsert', { method: 'POST', body: '{nope' }, key)
    ok(notJson.status === 400, 'a body that is not JSON is refused', notJson.status)
    const tooMany = await agent(key, 'leads/upsert', { leads: Array.from({ length: 26 }, () => ({ lead_id: 'x' })) })
    ok(tooMany.status === 413, 'more than 25 leads in a batch is refused', tooMany.status)
    const huge = await agent(key, 'leads/upsert', { name: 'x'.repeat(300 * 1024) })
    ok(huge.status === 413, 'a body over 256 KB is refused', huge.status)
    const wrongType = await agent(key, 'leads/upsert', { lead_id: 42 })
    ok(wrongType.json?.result === 'invalid', 'a wrongly typed field is refused, not guessed at', wrongType.json?.message)
    const unknown = await agent(key, 'nope')
    ok(unknown.status === 404, 'an unknown endpoint is a 404', unknown.status)

    // Revocation.
    const keys = await (await call('/api/integrations/agent-keys', {}, session)).json()
    const rv = await call(`/api/integrations/agent-keys/${keys.keys[0].id}/revoke`, { method: 'POST', body: '{}' }, session)
    ok(rv.ok, 'an admin can revoke the key', rv.status)
    const dead = await agent(key, 'me')
    ok(dead.status === 401, 'and it stops working at once', dead.status)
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
console.log('\n=== the agent API works both ways, without echoes, and only for the key\'s own company ===')
