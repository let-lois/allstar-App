# AllStar Field App — Agent API

**Version 1** · for software a company runs on its own behalf, such as an AI assistant that
administers its GoHighLevel sub-account.

This API is how the Field App and your CRM stay in step without a person re-typing anything:

- **App → CRM.** You read a **change feed**: every lead a person touched in the app (an outcome at
  a door, a status set in the console, a new rep, a note, a plan or sale value, an erasure), as the
  lead is *now*. You decide what to write to your CRM.
- **CRM → App.** You **upsert** leads: create a door that started in the CRM, or update one the
  app already has with the rep, pipeline stage, status, value, notes, Do Not Contact and your CRM ids.

The app never calls your CRM on your agent's behalf, and your agent never needs a person's login.

### Setting up is self-serve

Everything below is done by your own team and your agent. There is nothing to request from us.

| Step | Who | Where |
|---|---|---|
| 1. Make an API key | Any **admin** of your company | Console: **Settings → Integrations → Agent API keys** |
| 2. Give the key and this document to your agent | You | Your agent's secret store |
| 3. Check the key works | Your agent | `GET /me` |
| 4. First backfill, then live sync | Your agent | Section 4 |
| 5. Switch off the app's built-in contact push, once your agent is writing contacts | Your agent (`PATCH /settings`) or an admin (console) | Section 3, `/settings` |
| 6. Set up your pipeline stages and pair them with GoHighLevel's | Any **admin** | Console: **Settings → Pipeline** (section 4) |
| 7. Rotate or revoke keys whenever you like | Any admin | Console, same page |

Not running an agent, or not sure yet? Section 7 covers what GoHighLevel needs either way.

---

## 1. Getting a key

Keys are made by your own admins; we don't issue them.

1. Sign in to the Field App console as an **admin** and open **Settings → Integrations → Agent API
   keys**.
2. Name the key after what will use it (e.g. "CRM assistant") and press **Make a key**.
3. Copy the key (`alsk_…`) straight into your agent's secret store. **It is shown once.** The app
   keeps only a hash; if it is lost, make a new one and revoke the old one.

Facts about keys that matter for how you run them:

| | |
|---|---|
| Scope | One company. The key alone decides whose data a request reads or writes. |
| Acts as | The admin who made it. Activity and notes written through the API are attributed to that person, labelled "from the CRM". |
| Stops working when | It is revoked, or the admin who made it is deactivated or is no longer an admin. Effective immediately. |
| Limit | 300 requests per minute per key → `429` with `Retry-After` (seconds). |
| Active keys | At most 5 per company, so you can rotate without downtime: make the new key, deploy it, revoke the old one. |

Never put a key in a web page, a browser extension or a shared document. The API sends no CORS
headers; it is for server-to-server use only.

## 2. Basics

```
Base URL:      https://allstar-api.josh-af6.workers.dev/api/agent/v1
Auth header:   Authorization: Bearer alsk_…
Content-Type:  application/json
```

- Field names are `snake_case` and stable. New fields may be **added** in v1; none will be renamed,
  removed or change meaning. Ignore fields you do not know.
- Money is **whole US dollars**. Times are **epoch milliseconds** (UTC).
- On a lead, an absent value is `null`, never a missing field. Upsert results leave out the
  optional `message`, `candidates`, `placed` and `dry_run` when they don't apply.
- Errors are `{"error": "words a person can read", "code": "machine_code"}` with these codes:

| Status | `code` | Meaning | What to do |
|---|---|---|---|
| 400 | `bad_request` | Malformed query or JSON body | Fix the request |
| 401 | `unauthorized` | Missing, unknown, revoked or orphaned key (deliberately not told apart) | Check the key in the console's key list |
| 404 | `not_found` | Unknown endpoint, or a lead that is not in your company | — |
| 413 | `too_large` | Body over 256 KB, or more than 25 leads in one upsert | Split it |
| 409 | `not_connected` | `PATCH /settings` changed the built-in push, but the built-in sync isn't connected | Nothing to switch off |
| 429 | `rate_limited` | Over 300 requests/minute | Wait `Retry-After` seconds |
| 500 | `server_error` | Our fault | Retry with backoff. Every endpoint is safe to repeat: reads change nothing, and an upsert sets target values, so sending it twice lands the same as once |

## 3. Endpoints

| Method | Path | Purpose |
|---|---|---|
| GET | `/me` | Check the key; see which company and admin it acts as |
| GET | `/meta` | The vocabulary: statuses, door outcomes, the price list (plans) |
| GET | `/team` | Team members' names and emails, for matching to CRM users |
| GET / PATCH | `/settings` | Read or change the sync settings your agent controls |
| GET | `/changes?after=<seq>&limit=<1-100>` | The change feed (app → CRM) |
| GET | `/leads?status=<a,b>&after_id=<id>&limit=<1-100>` | Leads by status, for a first backfill |
| GET | `/leads/<lead_id>` | One lead |
| POST | `/leads/upsert` | Create or update one lead, or up to 25 (CRM → app) |

### `GET /me`

```json
{
  "company": "AllStar",
  "key": "CRM assistant",
  "acting_as": { "name": "Office Admin", "email": "admin@example.com" },
  "feed_position": 4182
}
```

### `GET /meta`

```json
{
  "statuses": [
    { "code": "new",         "label": "New" },
    { "code": "contacted",   "label": "Contacted" },
    { "code": "follow_up",   "label": "Follow-up" },
    { "code": "working",     "label": "Working" },
    { "code": "appointment", "label": "Appointment" },
    { "code": "quoted",      "label": "Quoted" },
    { "code": "won",         "label": "Won" },
    { "code": "lost",        "label": "Lost" },
    { "code": "dnc",         "label": "Do Not Contact" },
    { "code": "already_fiber", "label": "Already Fiber" }
  ],
  "outcomes": [
    { "code": "interested", "sets_status": "working" },
    { "code": "sold",       "sets_status": "won" },
    …
  ],
  "plans": [
    { "id": "plan_…", "name": "Gig 1000", "value": 1200, "active": true }
  ],
  "stages": [
    { "id": "stg_…", "name": "Lead Contacted", "behaves_as": "contacted", "hidden": false,
      "ghl_stage_id": "8f2c…", "ghl_pipeline_id": "a91d…" },
    { "id": "stg_…", "name": "Install Delayed", "behaves_as": "won", "hidden": false,
      "ghl_stage_id": "77b0…", "ghl_pipeline_id": "a91d…" },
    …
  ],
  "stage_for_status": { "new": "stg_…", "working": "stg_…", "won": "stg_…", "dnc": null, … }
}
```

`stages` is your company's pipeline, in order, as set up in **Settings → Pipeline**. Each stage
**behaves as** one app status, and several stages may share one. `stage_for_status` is the stage a
lead shows when it reaches that status and nobody has put it in another (`null`: no stage).
Read `/meta` at every start; the office can change the pipeline at any time.

### The lead object

Every read returns leads in this one shape, and so does every upsert result.

```json
{
  "lead_id": "p_48ed3245c83617e6f4d73113",
  "status": "won",
  "status_label": "Won",
  "last_outcome": "sold",
  "last_visit_at": 1796849407250,
  "next_action_at": null,
  "next_action_label": null,
  "crm_stage": "Sale Closed, Waiting for Install",
  "stage": {
    "id": "stg_…", "name": "Sale Closed, Waiting for Install", "behaves_as": "won",
    "ghl_stage_id": "4c1e…", "ghl_pipeline_id": "a91d…"
  },
  "dnc": false,
  "address": {
    "address1": "13224 Gaffney Lane", "city": "Round Rock", "state": "TX",
    "zip": "78664", "lat": 30.51, "lng": -97.68
  },
  "contact": {
    "name": "Pat Doorstep", "first_name": "Pat", "last_name": "Doorstep",
    "phone": "(512) 555-0101", "email": "pat@example.com"
  },
  "contacts": [
    { "name": "Pat Doorstep", "phone": "(512) 555-0101", "email": "pat@example.com",
      "relationship": null, "primary": true }
  ],
  "rep": { "name": "Riley Rep", "email": "riley@example.com", "active": true },
  "plan": { "id": "plan_…", "name": "Gig 1000", "value": 1200 },
  "value": 1200,
  "sale": {
    "status": "won", "value": 1200, "plan_name": "Gig 1000",
    "won_at": 1796849407250, "rep_email": "riley@example.com"
  },
  "tags": [],
  "notes": [
    { "id": "n_…", "body": "Wants fiber, call after 5", "created_at": 1796849407250,
      "author_name": "Riley Rep", "source": "app" }
  ],
  "ghl": { "contact_id": "abc123", "opportunity_id": "opp456" },
  "updated_at": 1796849409000
}
```

| Field | Notes |
|---|---|
| `contact` | The primary contact, or `null` when nobody's name is on the door yet. Name-only doors are normal. |
| `rep` | `null` = unassigned. `active: false` = the rep has left. Map both to your **"No Rep"** user. |
| `value` | The sale's value once won. Before that: the plan's price if a plan is chosen (what the sale will take), else the estimate, else `null`. |
| `sale` | Present once the lead has been won. `status: "cancelled"` = it was won, then moved off Won. |
| `dnc` | `true` when the household asked not to be contacted. Turn **DND on** in your CRM. |
| `notes` | The 25 most recent. `source: "crm"` marks notes you wrote — don't send those back to the CRM. |
| `updated_at` | When anything about this lead last changed (including notes, sale value, rep or plan changes). Use it to resolve conflicts. |
| `ghl` | Your ids, as linked by an earlier upsert (or the built-in sync). |
| `stage` | The pipeline stage the lead is in (Settings → Pipeline), with the GoHighLevel stage it is paired with. `null` when your company has no stages, or none for this status (for example Do Not Contact). See section 4. |
| `crm_stage` | Whatever stage label you last sent, kept with the lead. A label only: it never changes how the app treats the lead. Use `ghl_stage_id` on upsert to move a lead. |

### `GET /team`

```json
{
  "team": [
    { "name": "Riley Rep", "email": "riley@example.com", "role": "field_rep", "active": true }
  ]
}
```

`role` is `field_rep`, `manager`, `client_admin` or `super_admin`. Match CRM users to team members
by email. A rep who has left stays listed with `active: false`.

### `GET /settings` and `PATCH /settings`

```json
{ "built_in_sync_connected": true, "built_in_contact_push": true }
```

| Setting | Meaning |
|---|---|
| `built_in_sync_connected` | Read-only. Whether the app's own GoHighLevel connection is set up (Integrations page). |
| `built_in_contact_push` | Whether that connection pushes contacts into GoHighLevel. **Set it to `false` once your agent is writing contacts**, so there is only one writer. |

```
PATCH /settings
{ "built_in_contact_push": false }
```

The answer is the settings as they now stand. Each change is in the company's audit log,
attributed to the key's admin. An unknown setting or a wrong type is a `400`; changing the push
when nothing is connected is a `409` with `code: "not_connected"`. More settings will be added here
over time, and `GET /settings` always lists all of them.

### `GET /changes` — the change feed

```
GET /changes?after=0&limit=50
```

```json
{
  "changes": [
    { "seq": 4181, "lead_id": "p_…", "changed_at": 1796849407250,
      "deleted": false, "lead": { … } },
    { "seq": 4182, "lead_id": "p_…", "changed_at": 1796849412000,
      "deleted": true, "lead": null }
  ],
  "next_after": 4182,
  "has_more": false
}
```

How it behaves:

- **One entry per lead.** A lead edited five times since you last looked appears once, at the
  position of its latest change, with its current state. Treat each entry as *"this lead's current
  state; sync it"*, not as an event.
- **`seq` only increases**, in the order changes were saved. Store `next_after` after you have
  processed a page and pass it back as `after`. Nothing can land behind your cursor.
- **`has_more: true`** → fetch again straight away with the new `after`.
- **`deleted: true`** → the office erased the lead (usually a privacy request). `lead` is `null`.
  Decide with the business what the CRM should do; at minimum stop syncing it.
- **`after=latest`** → returns no changes and the current position: use it once to start from
  "now" instead of reading history.
- **What is on it:** changes **people** make in the app — door outcomes, statuses set in the
  console (single or bulk), lead and contact edits, notes, plan and sale-value edits, rep
  assignments made from the console, erasures — and changes that alter how a lead reads without
  touching it: a rep switched off or back on (every lead of theirs, so `rep.active` reaches the
  CRM), a rep's email changed or a rep deleted (every lead of theirs), and a plan renamed,
  repriced or deleted (every lead on it), a lead put in a pipeline stage by the office, and a
  pipeline saved in Settings → Pipeline (every lead whose `stage` now reads differently).
- **What is not:** anything *you* write through `/leads/upsert`, and anything the inbound
  GoHighLevel webhook writes. Those came from the CRM, so they are never echoed back to you. Bulk
  additions of unworked leads — CSV imports and addresses discovered on the map — and map-territory
  reshuffles of unworked leads are also not on the feed (use `GET /leads?status=new` if you need
  them). Each appears on the feed as soon as a person works it.

Poll every 30–60 seconds. One request when there is nothing new is cheap.

### `GET /leads` — backfill

```
GET /leads?status=working,appointment,quoted,won&limit=100
GET /leads?status=working,appointment,quoted,won&limit=100&after_id=p_7d70…
```

`{ "leads": [ … ], "next_after_id": "p_…", "has_more": true }`. Paged by `lead_id`. Use it once
when you first connect, then live off the feed (start the feed at `after=latest` *before* the
backfill so nothing between them is missed).

### `GET /leads/<lead_id>`

`{ "lead": { … } }` or `404`.

### `POST /leads/upsert` — CRM → app

Send one lead as the body, or `{ "leads": [ … ] }` with up to 25. A batch answers per lead, in
order, in `results`; one bad lead does not stop the others.

**Every field is optional.** Send only what you want to set. A field you leave out is left alone.

| Field | Type | Effect |
|---|---|---|
| `lead_id` | string | Our id. The strongest match; use it whenever you have it. |
| `ghl_contact_id` | string | Your contact id. Matches through the link once linked, and is linked on success. |
| `ghl_opportunity_id` | string | Your opportunity id — one per house, so the best CRM id to match on. Linked on success, returned in `lead.ghl`. |
| `name` *or* `first_name` + `last_name` | string | The homeowner. |
| `phone`, `email` | string | |
| `address1`, `city`, `state`, `zip` | string | Used to match, and to create a lead that is not in the app yet. |
| `contact_mode` | `"fill"` (default) \| `"replace"` | `fill`: only fill blanks on the app's contact. `replace`: the CRM's name/phone/email win. |
| `rep_email` | string \| `null` | Assigns the active team member with that email. `null` or `""` unassigns. An email that is not an active member **unassigns** and returns a `rep_not_found` warning — so your "No Rep" user (who is not on the app's team) maps to *unassigned*, as intended. |
| `ghl_stage_id` | string | **The way to move a lead from your CRM.** The GoHighLevel stage its opportunity is in. The lead goes to the app stage paired with it; its status changes only if it does not already fit that stage (a `working` lead sent to a stage that `working` leads land on stays `working`), so leads never move backwards. Unpaired id → `stage_not_found` warning, nothing changes. |
| `stage_id` | string \| `null` | The same, by the app's stage id from `/meta`. `null` takes away a stage someone chose, so the lead shows the stage its status lands on. |
| `status` | one of `/meta` statuses | Moves the lead's status directly. `won` opens the sale (credited to the lead's rep, never to the key's admin); leaving `won` cancels it. Don't send with a stage: the stage decides the status, and sending both is `invalid`. |
| `crm_stage` | string \| `null` | Your stage name, kept with the lead and returned in every read. Label only. |
| `plan` | plan name or id \| `null` | Sets the plan (and, if sold, the sale's plan and price). Case-insensitive name match against active plans; unknown → `plan_not_found` warning. |
| `value` | number \| `null` | Whole dollars. On a won lead it sets the **sale value** (recorded as "Set from the CRM"); `null` is ignored there, since a sale always has a value. On an open lead it sets the estimate — but an open lead **on a plan** is valued at the plan's price, so you get a `value_from_plan` warning and `lead.value` stays the plan price. |
| `notes` | `[{ "id", "body", "created_at"? }]` (≤20) | Adds notes. `id` is **your** stable note id: sending the same id again does nothing, or updates the body if you edited it. |
| `allow_dnc_lift` | boolean | Required to move a Do Not Contact lead to any other status. Without it you get a `dnc_protected` warning and nothing changes. |
| `force_create` | boolean | Create a new lead at a new address even though its phone/email already belongs to another lead (see matching). |
| `relink` | boolean | Point the lead's CRM links at the ids you sent even if they are linked elsewhere. |
| `dry_run` | boolean | Match and report, write nothing. |

**Result** (single lead, or each item of `results`):

```json
{
  "result": "updated",
  "lead_id": "p_48ed…",
  "matched_by": "address",
  "changed": ["phone", "email", "rep", "status", "ghl_contact_id"],
  "warnings": [],
  "lead": { … }
}
```

| `result` | Meaning | Wrote anything? |
|---|---|---|
| `created` | A new door was added (geocoded with the free Census geocoder; `placed: false` if it could not be put on the map) | Yes |
| `updated` | Matched; `changed` lists what moved | Yes |
| `unchanged` | Matched; everything already agreed | No |
| `not_found` | `lead_id` not in your company, or nothing matched and no `address1` to create at | No |
| `ambiguous` | More than one possible lead. `candidates` lists their ids. Resend with `lead_id` (or `force_create`) | No |
| `conflict` | Two things you sent point at different leads: `lead_id` vs a CRM link (resend with `relink: true` if you mean it), or a CRM link vs the address (resend with `lead_id`) | No |
| `blocked` | The address was erased from the app (privacy) and will not be re-created | No |
| `invalid` | A field had the wrong type or was too long; `message` says which | No |
| `error` | We failed part-way through (our fault). Part of it may have been applied | Maybe — send the same lead again; every field sets a target value, so a repeat is safe |

**Warnings** never stop the rest of the update. Each is a sentence that starts with a code —
`rep_not_found:`, `plan_not_found:`, `dnc_protected:`, `link_kept:`, `note_elsewhere:`,
`value_from_plan:`, `stage_not_found:` (and, from the webhook only, `same_person:`) — so match on the text before the
first colon. Log them.

### How a CRM lead is matched to an app lead

In this order; the first that answers wins:

1. `lead_id`.
2. `ghl_opportunity_id`, then `ghl_contact_id`, through the link table. **A link is checked
   against the address you send.** One GoHighLevel contact can own several houses (a landlord, a
   family that moved), so a contact id with a *different* house's address is not taken as a match:
   if another lead is at that address you get `conflict`; if no lead is there, `ambiguous` (send
   `lead_id`, or `force_create: true` to add the new house). Prefer sending `ghl_opportunity_id` —
   it is per house.
3. **The address.** Same street line once normalised (`Lane`/`Ln.`, `North`/`N`, capitals and
   punctuation all agree), and the same 5-digit ZIP when both sides have one, else the same city.
   A different unit (`Apt 2`) is a different door. If one side has only a ZIP and the other only
   a city, it can't tell whether it is the same town and answers `ambiguous` — send both.
4. **Phone or email — only when you sent no address.** A landlord's number on ten houses must
   not merge ten doors.

It **refuses to guess**: two leads at one address, or a *new* address whose phone/email belongs
to an existing lead, comes back `ambiguous` with `candidates` and writes nothing. That second
case is exactly the "order sheet already made the contact" situation, so check the candidates
and resend with the right `lead_id`.

What an upsert never does: change a lead's street address (the door is the door), lift Do Not
Contact without `allow_dnc_lift`, re-create an erased address, or appear on your own change feed.

---

## 4. Running a two-way sync with this API (recommended design)

### State your agent keeps

- `feed_after` — the last `next_after` you fully processed.
- Per lead, the **last state you synced** (stage, status, rep email, value, DNC, note ids) and the
  CRM contact/opportunity ids. This is what makes the sync converge instead of ping-pong.

### First run, and every start

1. `GET /settings`. Once your agent is the one writing contacts, if `built_in_contact_push` is
   `true`, switch it off with `PATCH /settings`. Checking at every start matters: reconnecting the
   app's built-in GoHighLevel connection turns the push back on.
2. `GET /meta` for the pipeline: the stages, their GoHighLevel ids, and `stage_for_status`.
   Re-read it on every start and whenever you meet a stage id you don't know.
3. `GET /changes?after=latest` → save `next_after` as `feed_after` (first run only).
4. `GET /leads?status=working,appointment,quoted,won,dnc` → for each, run *App → CRM* below
   (first run only).

### Every 30–60 seconds: App → CRM

```
page = GET /changes?after=feed_after
for each change:
    if change.deleted: stop syncing that lead in the CRM (business decides what else); continue
    lead = change.lead
    find the CRM contact: lead.ghl.contact_id,
        else search the CRM by address, then phone/email
    compute what the CRM should look like (see "Pipeline stages" below)
    write only the fields that differ from the CRM *and* from your last-synced state
    if you created a contact/opportunity:
        POST /leads/upsert { lead_id, ghl_contact_id, ghl_opportunity_id }
    store the new last-synced state
save page.next_after as feed_after; if page.has_more, loop
```

### When the CRM changes: CRM → App

From a GoHighLevel webhook, or a periodic check of recently updated opportunities:

```
if the change matches your stored last-synced state: ignore it  (it is your own write echoing)
POST /leads/upsert {
  lead_id (if linked) or ghl_contact_id + address/phone/email,
  ghl_stage_id (if the stage changed), rep_email, value, notes, ghl_opportunity_id
}
store the returned lead as the last-synced state
```

**Why this cannot loop:** the app never puts your writes on the feed, and you never write a value
that already matches what you last synced. Both halves are needed: GoHighLevel *does* fire its own
webhooks for changes your agent makes, so the second rule is what stops that echo.

**Conflicts:** if both sides changed the same lead since your last sync, take the newer one
(`lead.updated_at`, which covers every change on the feed, vs. the CRM record's last-updated
time). Doors move faster than the CRM before
a sale; the CRM owns everything after it.

### Pipeline stages: set up once in the app, used by both sides

The mapping between your GoHighLevel stages and the app lives in the app, where your office can
see and change it, not in your agent. An admin opens **Settings → Pipeline**, presses **Load from
GoHighLevel**, picks the Sales Pipeline, and checks what each stage **behaves as**. Saving puts
every lead whose stage now reads differently on the feed, so your agent catches up on its own.

A suggested setup for AllStar's Sales Pipeline (your office's call, and easy to change later):

| GoHighLevel stage | Behaves as | Why |
|---|---|---|
| 1. Prospect | `new` | |
| 2. Lead Contacted | `contacted` | Set **Working** and **Follow-up** to land here too, under "Where each status lands". |
| 3. Negotiation | `quoted` | Set **Appointment** to land here too. |
| 4. Sale Closed, Waiting for Install | `won` | The first Won stage, so a door marked Sold lands here. |
| 5–13. Install Delayed … Install Paid and Complete | `won` | The sale stands; the stage just says where the install is. |
| 14. Chargeback Pending - Deduct Friday | `won` | Your call: the sale still counts until the chargeback lands. |
| 15. Chargeback | `lost` | Your call: cancels the sale in the app's numbers. |
| 16. Cancelled Orders | `lost` | Cancels the sale. |

Stage names can change in GoHighLevel ("Commission Pending - This Friday 12/11" is renamed every
week); the pairing is by **id**, so nothing breaks. Rename the app's stage whenever you like.

*App → CRM.* For each lead on the feed with a `stage` that has a `ghl_stage_id`, the opportunity
belongs in that GoHighLevel stage. Move it there when it is somewhere else, **except**:

- **Leave it** when the opportunity's current stage is paired with an app stage that behaves as the
  same status as `lead.stage.behaves_as`, *and* `lead.stage.id` is `stage_for_status[lead.status]`
  from `/meta`. That lead is only in the stage its status lands on, and the CRM knows more (it is
  at Install Delayed; the app only knows "sold"). When the office put the lead in a stage by hand,
  `lead.stage.id` is that stage, and you move the opportunity.
- **Never move a sold opportunity backwards by accident.** If the opportunity is in a stage that
  behaves as `won` and `lead.sale` is `null`, leave it and flag it to the office: the order sheet
  got there first. A sale the app cancelled has `lead.sale.status: "cancelled"`.
- `lead.status` `lost` or `dnc` with no `stage`: mark the opportunity lost (GoHighLevel's opportunity
  status) only if it is not in a stage that behaves as `won`; turn DND on for `dnc` either way.
- `lead.status` `already_fiber` (a rep found the house already has fiber from someone else): not
  a no and not a sale. Don't create anything for it; if the contact already exists, tag it (for
  example "already-fiber") so a future campaign can find it when the other provider's promotion
  ends. A later visit or the office can move it to any other status.
- `lead.stage` is `null` and the lead is `new`: don't create anything yet. Create the contact and
  opportunity when the lead first has a stage at or after the one `working` lands on.

Opportunity monetary value = `lead.value`. Assigned user = the CRM user whose email is
`lead.rep.email`; if `lead.rep` is `null` or `lead.rep.active` is `false`, use **No Rep**.
Notes: copy `lead.notes` with `source: "app"` that you have not copied before.

*CRM → App.* When an opportunity's stage changes, send its stage id as `ghl_stage_id` (and its
name as `crm_stage`, if you like). The app works out the status, and never moves a lead backwards:
a `working` lead sent to "Lead Contacted" stays `working`. Don't send `status` as well.

Assigned user → `rep_email` (the user's email; **No Rep** → `null`). Opportunity value → `value`.
DND turned on in the CRM → `status: "dnc"`. DND turned off in the CRM does **not** lift Do Not
Contact in the app unless the office decides it should (`allow_dnc_lift: true`); the same holds for
a stage sent for a Do Not Contact lead (`dnc_protected` warning).

### The built-in sync: switch it off once your agent writes contacts

The app also has a simple built-in sync (Integrations → GoHighLevel) that pushes contacts, tagged
`allstar-<status>`, and sends Do Not Contact as DND. Once your agent is writing contacts, **switch
the built-in contact push off** so there is exactly one writer — two writers that match contacts
differently is how duplicates are made. This is yours to do, either way:

- your agent: `PATCH /settings` with `{ "built_in_contact_push": false }`, or
- an admin: untick **"Send contacts with the built-in sync"** on the Integrations page.

The agent feed is unaffected by that switch.

### The inbound webhook (optional, simpler)

The "Leads from GoHighLevel" webhook URL on the Integrations page still works and now matches by
address first, so a contact at an existing house no longer becomes a second pin. A contact link is
only used when the linked lead is at the address sent; otherwise the address decides. It adds
leads and fills blanks: a new house whose phone or email is already on another lead is still added
(GoHighLevel never retries a webhook, so there is nobody to ask). As **custom data** on the
workflow's webhook action it also accepts `rep_email` — which only gives a rep to a lead that has
none, and never moves or unassigns one — and `crm_stage`, which it sets as sent. It does **not**
change status or sales — use this API for that.

---

## 5. Worked example

A rep marks 13224 Gaffney Lane **Sold** at the door; the order sheet had already made the
contact and a "Sale Closed" opportunity in GoHighLevel.

1. Feed: `{ "lead_id": "p_48ed…", "lead": { "status": "won", "ghl": { "contact_id": null }, … } }`
2. Agent searches GoHighLevel by address, finds the order-sheet contact `abc123` and its
   opportunity `opp456` already in "Sale Closed". The lead's `stage` is paired with that same
   GoHighLevel stage, so nothing moves. It sets the assigned user from `lead.rep.email` if
   different, and copies new app notes.
3. Agent links them so the next sync is direct:

   ```bash
   curl -s "$BASE/leads/upsert" \
     -H "Authorization: Bearer $KEY" \
     -H 'content-type: application/json' \
     -d '{"lead_id":"p_48ed…","ghl_contact_id":"abc123",
          "ghl_opportunity_id":"opp456"}'
   ```

4. A week later the office moves the opportunity to **Install Delayed**. The agent sends
   `{"ghl_opportunity_id":"opp456","ghl_stage_id":"<Install Delayed's id>"}` → `updated`,
   `changed: ["stage"]`. The lead stays `won` with its sale, and now shows Install Delayed in the
   app. Nothing comes back on the feed.

---

## 6. Testing your side

- Use `"dry_run": true` on upserts until matching behaves as you expect.
- `GET /me` is the cheapest health check.
- Make a separate key for testing and revoke it afterwards; the key list shows when each was last
  used.
- Try the sync on a handful of leads before switching off the built-in contact push.

## 7. GoHighLevel setup: who does the syncing

There are two ways to run the sync. Pick one, so that only one thing is writing contacts.

### Option A: your agent syncs both directions (recommended)

The agent reads the app's change feed, writes to GoHighLevel with its own access, and sends
GoHighLevel's changes back with `/leads/upsert` (section 4). This is the only option that moves
**opportunities and pipeline stages** both ways.

**In the app**

- An admin makes a key (Settings → Integrations → Agent API keys).
- The agent switches off the built-in contact push (`PATCH /settings`).
- Keep the app's own GoHighLevel connection only for **Load from GoHighLevel** on Settings →
  Pipeline. That token then needs only *View Opportunities* and *View Locations*. The "Leads from
  GoHighLevel" webhook is not needed.

**In GoHighLevel, for the agent's own token**

| The agent needs to | Permission |
|---|---|
| Find, create and update contacts, tags, DND and notes | View + Edit Contacts |
| Create opportunities, move stages, set value and assigned user | View + Edit Opportunities |
| Match `lead.rep.email` to a GoHighLevel user | View Users |
| Check it is connected to the right sub-account | View Locations |

**Hearing about changes in GoHighLevel.** The agent needs one of these:

- a workflow per change (trigger *Opportunity Stage Changed*, *Opportunity Changed* or *Contact
  Changed*, action *Webhook*) pointed at the agent's own URL, or
- a check of recently updated opportunities every few minutes.

There is nothing for us to set up for this option.

### Option B: no agent, so the app's built-in sync does the work

**What it does**

- **App → GoHighLevel.** Creates or updates the contact for each lead, tags it `allstar-<status>`
  (for example `allstar-already_fiber`), turns on DND for Do Not Contact, and books appointments
  into one calendar if a calendar is set.
- **GoHighLevel → App.** A workflow webhook turns new contacts into leads. It fills in blanks, gives
  a rep only to a lead that has none, and sets the stage label.

**What it does not do**

- It does not create or move **opportunities**.
- It does not change a lead's **status or sale** from GoHighLevel.

So this option is not a full two-way pipeline sync.

**GoHighLevel setup, done by your GoHighLevel admin**

1. **Private Integration permissions.** Go to Settings → Private Integrations → ⋯ → Edit. You can
   change permissions without generating a new token, and the current token keeps working.

   | What the app does | GoHighLevel call | Permission |
   |---|---|---|
   | Check the connection | `GET /locations/{id}` | View Locations |
   | Push contacts, tags and DND | `POST /contacts/upsert` | View + Edit Contacts |
   | Book appointments (only if a calendar is set) | `POST /calendars/events/appointments` | Edit Calendar Events |
   | Load from GoHighLevel (Settings → Pipeline) | `GET /opportunities/pipelines` | View Opportunities |

   The labels on GoHighLevel's screen may be worded a little differently. The scope names behind
   them are `locations.readonly`, `contacts.write`, `calendars/events.write` and
   `opportunities.readonly`.
2. **A workflow for GoHighLevel → App.**
   - Under Automation → Workflows, create a workflow with the trigger *Contact Created*.
   - Add the action *Webhook*, POST to the **Leads from GoHighLevel** URL shown on the app's
     Integrations page.
   - Under custom data, add `rep_email` (the assigned user's email) and `crm_stage` (the
     opportunity's stage name).
   - Publish it.
3. **In the app.** On Integrations → GoHighLevel, the connection shows Active and **Send contacts
   with the built-in sync** is ticked.

**Full two-way sync without an agent** means opportunities and stages moving in both directions
and GoHighLevel changing a lead's status. That has not been built. Ask us if you want it. It would
also need *Edit Opportunities* on the Private Integration.

---

## Changelog

- **v1** — first release: keys, change feed, backfill, single-lead read, upsert with address
  matching, rep by email, status/sale, stage label, value, notes, DNC, CRM id links, and the
  `/settings` endpoint (built-in contact push on/off). Pipeline stages: `stages` and
  `stage_for_status` in `/meta`, `stage` on every lead, and `ghl_stage_id` / `stage_id` on upsert.
  New status and outcome `already_fiber` (the house already has fiber; closed for knocking, never a
  sale, not Lost). Section 7: GoHighLevel setup with and without an agent.
