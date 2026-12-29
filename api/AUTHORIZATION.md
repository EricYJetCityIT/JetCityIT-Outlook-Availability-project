# API Authorization, Rate Limiting & Audit

This describes the access model enforced by the `/api` Functions and how to
administer it.

## Access model

| Capability | Who |
|---|---|
| **Read** availability, crew calendar, and dispatch — **including client phone numbers** | Any signed-in `@jetcityit.com` user (techs need this to call/text on site) |
| **Refresh** the board from Smartsheet on demand (`POST /api/dispatch/refresh`) | Any signed-in `@jetcityit.com` user (read-only pull; runs the same sync the cron uses, guarded by the per-user rate limit) |
| **Submit / edit own** availability, including an optional short note per day saying why (up to 200 characters, stored with the week's record) | Any signed-in tech (own record only) |
| **Job alerts** (`GET /api/notifications`, `GET /api/notifications?summary=1`, `POST /api/notifications/read`, `PUT /api/notifications/prefs`; the bell in the site header). Each Smartsheet sync compares the stored jobs with the ones it is about to store and writes one alert doc (`notif:<uuid>`, dispatch container) per person per job change: added to a job, removed, the job's date / start time / duration / location changed, cancelled or put back. Only upcoming jobs alert, and a sync in which more than 30 different jobs change is treated as a bulk edit and sends nothing. The write is conditional on the stored state it replaces, so two syncs running at once alert for a change only once, and a sync that finds a newer one got in first starts again from the sheet instead of writing its older copy. A job that disappears from the sheet (deleted, or its date / address cleared) tells the crew it was removed from the calendar. Each person also gets one digest email per sync (company addresses only, from the shared sender, best effort; turned off per person from the bell). The bell lists and counts only the last 7 days of alerts, and alerts older than 7 days are removed. The person is found by name key (first name + initial, as in the roster) from their sign-in, and every route returns or changes only that person's own alerts | Any signed-in user (own alerts only) |
| **Phone notifications for job alerts** (`GET /api/push/key`, `POST /api/push/subscribe`, `POST /api/push/unsubscribe`; service worker `sw.js` shows them; `api/src/lib/webpush.js` sends them). Each person registers their own devices (up to 5, the newest kept), filed under the same name key as their alerts, so nobody can register for or remove someone else's device. The registration's address is a URL the browser chose and the server will POST to, so it is accepted and used only if it is `https` on a real push service host (Google FCM, Mozilla, Apple, Windows) with no credentials or custom port; a device the push service reports gone (404 / 410) is forgotten, and a phone belongs to whoever registered it last (registering a phone someone else had registered removes theirs, so a handed-over phone stops showing the previous person's alerts). The server's push identity (VAPID keys) is made once and kept in the dispatch container (`push-vapid`; the private key is never returned), or taken from the `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` app settings when both are set. One push per person per sync, independent of the email setting, best effort and time-boxed; if the `web-push` library isn't installed the push is skipped and nothing else is affected. The installed app shows a dialog the first time it is opened after this shipped and keeps showing it on later opens until the person taps its button, which requests the phone's own permission prompt (that prompt still decides, and is asked only once per device); everyone else uses the "Notify this phone" switch in the bell | Any signed-in user (own devices only) |
| **Shift swaps** (`GET /api/swaps`, `GET /api/swaps?summary=1`, `GET /api/swaps?all=1`, `POST /api/swaps`, `PUT /api/swaps/{id}`; job popup button "Ask someone to cover", the bell, and Manager view → Swaps). A tech **on the job** (checked server-side against the stored crew, upcoming, not cancelled) asks an active colleague who is not already on it; at most 5 open requests per person and one per job. Steps: `pending` → the **asked person** accepts (`accepted`) or declines, or the asker cancels → an **editor** approves or rejects. Nothing changes on the job until an editor approves; approving claims the request with a conditional write (two managers at once can't both apply it), works from a fresh sync of the job as it is now, refuses if the asker has left or the colleague has joined the crew meanwhile or anyone on the new crew has no email to match (the crew is not written and the request goes back to `accepted`), then replaces the asker with the colleague in the same role in Smartsheet. Once the crew is written the request stays approved whatever happens after; the refresh sync that follows mutes the usual job alerts for that job, because the swap tells both people itself. Requests for jobs that have passed no longer count toward the badge or the open-request limit. Everyone involved is told at each step through the same bell / email / push alerts, and managers get an email when a colleague accepts. Each person sees only requests they asked or were asked; editors see all. The list read (`?all=1`) and approve / reject are **editors only** | Any signed-in user (own requests; approvals editors only) |
| **Workload and Capacity** (`GET /api/workload?week=`, `GET /api/capacity?weeks=`; Manager view → Workload and Capacity). Each person's scheduled hours per day for a week (from each job's Start Time and Duration; everyone on a job is scheduled for all of it; a job with no duration counts 4 h and is marked estimated), with overtime (a day over 8 h, a week over 40 h; red over 12 h / 50 h), jobs that overlap, jobs booked into time the person marked unavailable, and who hasn't submitted availability; Capacity compares each coming week's booked work (plus crew spots still to fill, from the calendar's Crew Size) with what the crew can do: each person's standard 40-hour week less time marked unavailable, with anyone who hasn't submitted counted as a standard week and said so. These read every person's hours and availability, so both are **editors only**. The arithmetic is in `api/src/lib/workload.js`, shared with the manager digest | Editors only |
| **My week** (`GET /api/myweek?week=`; the "My week" card on the My availability tab). The signed-in person's own jobs for the week with times, co-workers' first names, hours against what they said they can do, drive-time notes, and a plain-language summary of the week and of the next one (days worked, longest and lightest day, a heads-up when overtime, a long day or six working days in a row is coming; `api/src/lib/weekSummary.js`). Any signed-in person, **their own row only**: the server matches the sign-in name to the roster and never returns another person's hours or availability. | Any signed-in tech (own data only) |
| **Overtime early warning** (`POST /api/workload/check` with `{jobId, lead, technicians}`; asked by the page before a crew change is saved). Compares each newly added person's week with and without the job and returns only what the change itself causes (overtime, a longer day, a double booking, a clash with time they marked unavailable, or a drive that does not fit). Reads other people's hours and availability, so **editors only**; the warning never blocks a save by itself (the person confirms). | **Editors only** |
| **Suggested crew** (`POST /api/workload/suggest` with `{jobId}`; the "Suggested crew" list in the Assign crew window). For one job, ranks everyone not yet on it by what adding them would do to their week (free / overtime or long day or tight drive / unavailable or double-booked or a drive that won't fit). Reads other people's hours and availability, so **editors only**; it only suggests, adding someone still needs the Save crew click. | **Editors only** |
| **Staffing plan** (`POST /api/staffing/plan` with `{need, startDate, endDate, weekdaysOnly?, startTime?, hours?, project?}`; Manager view → Staffing). "I need N people for these days": for every active person and working day it asks what a full day of that work would do to them (free / long day or unchecked clash / marked unavailable or already on another job), with overtime counted once per week, then lists who is free every day, who is free some days and where the crew is short, plus the best-fit crew. At most 40 people and 31 days; jobs already on the calendar for the named project inside the range are treated as the plan, not as competition. Read-only: it never changes a job. Reads everyone's hours and availability, so **editors only**. The arithmetic is in `api/src/lib/staffing.js`. | **Editors only** |
| **Day packet** (`GET /api/packet?date=`, `&name=` and `&all=1`; "Packet" on a day in My week, and in Manager view → Workload). One person's jobs for one day gathered in one place: time, address, who to ask for on site, crew, work order notes, and the project plan's contacts with phone numbers, scope, requirements, floors, linked floor-plan names, Smartsheet link and file names, plus drive times between back-to-back jobs. Everything in it is already readable by any signed-in person (the calendar job, its project plan, the job links). The plain form returns **only the signed-in person's own day** (the sign-in name must match exactly one roster person, as in My week); asking for another person (`name=`) or everyone working that day (`all=1`, at most 60 people) is **editors only**. The floor plans themselves stay behind their own access; only their names are listed. | Any signed-in user (own day); editors for anyone else |
| **ETA from here** (`POST /api/eta` with `{jobId, lat, lon}`; the "ETA from here" button in the job popup and the day packet). The page asks the phone for its position only when the button is tapped, rounds it to about 10 m and sends it once; the server looks up the drive from there to the job's address with Azure Maps (live traffic when the service supports it) and answers `{ok, minutes, miles, traffic}` or `{ok:false, reason}` (maps-off without `AZURE_MAPS_KEY`, job, address, route). **The position is never stored, cached, logged or audited**; only the job's address lookup is cached, as for every other drive time. `GET /api/eta` only says whether drive times are switched on (`{enabled}`), so the page can skip the location prompt when they are not. The site's `Permissions-Policy` header now allows geolocation for the site itself (`geolocation=(self)`, was off for everyone) so the browser can ask the person; it stays off for any embedded content. Any signed-in person may ask about any job on the calendar (it is readable by everyone signed in), at most 12 times a minute each (in memory per server instance). | Any signed-in user |
| **Drive times** (`api/src/lib/geo.js`; Azure Maps through the `AZURE_MAPS_KEY` app setting, off without it; `GET /api/travel/test` checks the key). Job addresses are sent to Azure Maps to be located and routed; results are cached in the `dispatch` container (`geo:` and `route:` documents) and every request has a call and time budget. Shown on Workload, My week and the overtime warning. `GET /api/travel/test` is **editors only**. | **Editors only** (the test); read through the pages above |
| **Site theme** (`GET`/`PUT /api/theme`; Manager view → Themes). One document `sitetheme` in `dispatch`: a theme from a fixed list plus optional start/end dates, and `upcoming` themes saved for later dates (one per theme). The answer to everyone is the theme, its dates and the list; who changed it last is returned to editors only. Cosmetic only. | Read: any signed-in user. Change: **editors only** |
| **Job status from the site** (the Status dropdown in the job popup, `PUT /api/dispatch/jobs/{id}/status`: Scheduled / In Progress / Complete / Postponed; Cancel stays its own button) | **Editors only** |
| **Personal preferences** (`GET/PUT /api/prefs`; the gear menu on a phone: how a touch marks a time slot on the availability grid, touch sensitivity, slot size). One small document per person (`userprefs:<sign-in address>`), so a person only ever reads or changes their own (two crew members who share a first name and last initial do not share a record). Changes are written with a version check so two phones can't undo each other. Values are fixed choices from a short list, now including which maps app an address opens in (`mapApp`: auto, apple or google) (anything else is refused with 400), so the document can never hold free text. | Any signed-in person (own preferences only) |
| **Search** (the header magnifier, Ctrl/Cmd+K or "/"). Runs in the page against what the person can already read: jobs and the team contacts list for any signed-in user; project plans and floor maps for Planners (the tabs they open); sheet names and the **contents of sheets** (a desk number) for Testers only (the Job Sheets tab is theirs), which is `GET /api/jobsheet/search?q=&cells=1` (the server returns rows only when the caller is a Tester) | Per kind, as above |
| **Standing default week** (`GET/PUT/DELETE /api/availability-default/{name}`; one pattern per person, stored as `default__<name>` in the availability container's own `default` partition). It fills in every **current or future** week the person has no saved week for: the week read (`GET /api/availability/{week}`) lays it over and marks those entries `fromDefault`, nothing is copied into the weeks, so changing or removing it changes every unsaved week at once and a saved week is never touched. Past weeks keep showing only what was submitted. Day notes are not part of it. A default is **not** pushed to the shared mailbox calendar (only an explicit save of a week is). Anyone signed in can read one (the slots are already visible through the week read); only the person, or an editor, can change it. The Monday reminder email treats someone with a default as up to date. "Clear all submissions" for a week removes saved weeks only, so people with a default show from it again | Any signed-in tech (own default only) |
| **Read the day notes** (`notes` on `GET /api/availability/{week}` and `/{week}/{name}`) | **Editors, and the person who wrote them.** The server leaves the notes out of everyone else's response, so a tech never receives another tech's reasons. An older page that saves slots without a `notes` field keeps the notes already saved |
| **Send feedback / a suggestion** (`POST /api/feedback`, the header's Feedback button; stored in Cosmos as `feedback:<uuid>` and emailed to the team lead; sender identity comes from the sign-in token; about 10 per person per hour, counted in memory per server instance so it resets on restart; the stored items, with the sender's name and email, can be read by any editor) | Any signed-in `@jetcityit.com` user |
| **Report a problem the site noticed** (`POST /api/clientlog` with up to 5 `{kind,message,page}`; sent by the page itself when a save fails, a sign-in has to be repeated or a page error happens; stored as one document per day per distinct problem with a count and up to 20 people; text is cut to 240 characters and scrubbed of e-mail addresses, tokens, web-address query strings and long numbers; the person comes from the sign-in token; 60 events per person per hour, 8 KB per request, at most 100 different problems a day with the rest counted together on one line, each document carries a 14-day time-to-live) | Any signed-in user | Can add to the list but never read it. |
| **Read or clear the problem list** (`GET /api/clientlog`, `DELETE /api/clientlog`; Manager view > Problems; entries older than 14 days are dropped when an editor loads it) | Editors only | Shows what failed and for whom, never anything people typed. |
| **Read the feedback list / mark items done / delete an item / the count of unfinished ones** (`GET /api/feedback`, `GET /api/feedback?summary=1`, `PUT /api/feedback/{id}`, `DELETE /api/feedback/{id}`; shown in the Manager view's Feedback tab with a red count on the Manager view tab; delete removes the stored item for good, not the emailed copy; marking done can carry an optional note and, if the editor ticks it, one email to the sender saying it is done, never to an external address or to yourself). Regular techs can send feedback but can never read anyone's, including their own, once sent | **Editors only** (the same people who see the Manager view) |
| **Manage who has Editor / Finance / Planner / Tester access** (Manager view → Access tab: `GET /api/access`, `PUT /api/access`). People added there are stored in Cosmos (`access-config`) and ADDED to the Azure lists on every request (cached about 30 s per server instance); the people in the Azure settings are shown but can only be changed in Azure. A change reaches the server within about a minute and the person at their next page load. Only real changes are written and audit-logged (group + the people really added/removed). A person is matched by their **sign-in name** (the directory's `upn`), not their mail address. If Cosmos can't be read, the last good copy is used (retry every ~5 s, each read gives up after 2.5 s); with nothing cached the Azure lists alone apply, and a check that depends on the page lists answers **503 (try again)** instead of 403, so nobody is told "no" when it really means "couldn't check" | **Access admins only**: editors through Azure (`EDITOR_UPNS` or the Entra `DataEditor` role), narrowed to the people in the optional `ACCESS_ADMIN_UPNS` setting when that is set. Someone made an editor from the page cannot open or change this, so access can't be escalated from the page. **Every access admin can add themselves or anyone else to Finance, Planner and Tester**, so set `ACCESS_ADMIN_UPNS` if the Finance group must stay smaller than the editor group |
| **Reassign crew** on a job (`PUT /api/dispatch/jobs/{id}/crew`) | **Editors only** |
| **Mark crew inactive** — hide people who left from Assign crew, the Individual availability view and the weekly reminder (`PUT /api/dispatch/inactive-crew`; the list is one Cosmos doc, `crew-inactive`, laid over the synced roster on read — no one is deleted and Smartsheet is untouched) | **Editors only**. The roster from `GET /api/dispatch` marks them `active:false` for everyone; the raw list (`inactiveNames`) is only returned to editors |
| **Clear a whole week's** availability (`DELETE /api/availability/{week}`) | **Editors only** |
| Edit **another** tech's availability | **Editors only** |

Enforcement is entirely server-side (in the Functions). The frontend may hide
controls for read-only users as a convenience, but that is not the security
boundary.

## Who is an "editor"?

A caller is treated as an editor if **any** is true:

1. **Entra App Role** — their token carries the `DataEditor` role (preferred;
   managed in the Entra portal, no code/redeploy to change who has it).
2. **`EDITOR_UPNS` app setting** — their email is in this comma-separated list
   (quick start / fallback; no app-registration change needed).
3. **Added on the Manager view's Access tab** by an access admin (stored in the
   Cosmos doc `access-config`; see the access row in the table above).

Everyone else is read-only. You can start with `EDITOR_UPNS` today and move to
App Roles later with no code change. Only 1 and 2 make someone an access admin.

## Separate access groups (Invoice, Project Planners, Testers)

These groups gate their own tabs and are **independent** of editor status —
being an editor does not make someone a member, and vice versa, **except that an
access admin can add anyone (themselves included) from the Access tab** (see
`ACCESS_ADMIN_UPNS` above). Each group is a comma-separated list of
`@jetcityit.com` emails in an app setting **plus** anyone added on the Access
tab; if both are empty nobody is in the group and the tab stays hidden for
everyone.

| App setting | Grants | Frontend flag |
|---|---|---|
| `FINANCE_UPNS` | **Financial** tab — job / client profitability; cost rates and prices live in Cosmos `finance:settings`, never in code (`isFinance`, `requireFinance` on every `/api/finance/*` route) | `is-finance` body class reveals `#tab-invoice` |
| `PLANNER_UPNS` | **Project Planning** tab — the "Project Planners" group (`isPlanner`, `requirePlanner`) | `is-planner` body class reveals `#tab-planning` |
| `TESTER_UPNS` | **Job Sheets** + **Floor Maps** tabs — the "Testers" group for in-progress features (`isTester`, `requireTester`; every `/api/jobsheet/*` and `/api/floormaps/*` route, read and write, except the signed-url photo proxy and the secret-guarded `POST /api/jobsheet/rollup`, see "Scheduled endpoints" below) | `is-tester` body class reveals `#tab-jobsheet` + `#tab-floormap` |

Set them in the Static Web App → **Configuration** (application settings for the
managed Functions), e.g.:

```
PLANNER_UPNS = dylanm@jetcityit.com,someone@jetcityit.com
```

`GET /api/me` returns `{ upn, name, isEditor, isFinance, isPlanner, isTester, isAccessAdmin }`
(or 503 while the page-granted lists can't be read and the caller has no access at all, so the
browser keeps the role it already knew), which the frontend uses to reveal each tab. As always, the tab-hiding is only a UX aid — any data
endpoint behind these tabs must call `requireFinance` / `requirePlanner`
server-side to actually enforce the group.

## Floor Map client share links (the only no-sign-in data routes)

Testers create a link for ONE floor map (`POST /api/floormaps/{id}/shares`,
revoke with `DELETE …/shares/{token}`; both `requireTester`). The client opens
`share.html#t=<token>` with **no sign-in**; the page sends the token in the
`X-Share-Token` header to:

| Route | Needs link level |
|---|---|
| `GET /api/share`, `GET /api/share/image` | view |
| `POST /api/share/feedback` (comment) | comment |
| `POST /api/share/feedback` (approval) | approve |
| `POST /api/share/photo` | edit |

Each request checks the token exists, isn't revoked and hasn't expired, is
rate-limited per IP and per token, and is audit-logged as `share:<link name>`.
The payload is filtered server-side: identifier, photo and checkbox columns
(text columns only if the link allows notes); never Smartsheet ids, the
activity log, tech names or another link's feedback. Error messages are
generic (no internal error text). Tokens are 192-bit random and live only in
the URL fragment, so they don't reach server logs or Referer headers.

### Option A — quick start with `EDITOR_UPNS`

In the Static Web App → **Configuration** (application settings for the managed
Functions), add:

```
EDITOR_UPNS = dylanm@jetcityit.com,eric@jetcityit.com
```

Save. Those users can now change data; everyone else is read-only.

### Option B — Entra App Role (recommended long-term)

1. Entra admin center → **App registrations** → the crew-calendar app →
   **App roles** → **Create app role**:
   - Display name: `Data Editor`
   - Allowed member types: **Users/Groups**
   - Value: `DataEditor`  ← must match exactly
   - Description: "Can change dispatch/crew and clear availability."
2. **Enterprise applications** → same app → **Users and groups** → **Add user/group**
   → assign the `Data Editor` role to the few people who should have it (or a
   security group).
3. Done — their next token includes `"roles": ["DataEditor"]` and the API grants
   edit. No `EDITOR_UPNS` needed (though it still works as an override).

## Scheduled endpoints (shared secret, no sign-in)

Static Web Apps' managed Functions only run HTTP triggers, so the scheduled jobs
are plain `POST` endpoints called by GitHub Actions cron workflows
(`.github/workflows/*-schedule.yml`). They send the `SYNC_SECRET` app setting in an
`X-Sync-Secret` header, compared in constant time; a missing or wrong secret is a
401 and an unset `SYNC_SECRET` rejects everything. Anyone holding that one secret
can trigger all of these, so treat it like a password.

| Route | What it does | Workflow |
|---|---|---|
| `POST /api/smartsheet-sync` | Mirrors the Crew Calendar sheet into Cosmos | `smartsheet-sync-schedule.yml` |
| `POST /api/report-match` | Ticks "Proj Rpt Rec'd" for filed reports | `smartsheet-sync-schedule.yml` |
| `POST /api/availability-reminder` | Emails techs who haven't submitted availability (`?dry=1` reports who would be emailed, including names/emails, and sends nothing) | `availability-reminder-schedule.yml` |
| `POST /api/jobsheet/rollup` | Nightly per-tech per-day rollup of the Job Sheets / Floor Maps activity log (replies with day counts only; failure details go to the function log) | `jobsheet-rollup-schedule.yml` |
| `POST /api/feedback-digest` | Weekly (Monday) email to the team lead listing site feedback nobody has marked done; sends nothing when none is open (replies with counts only; `FEEDBACK_DIGEST_TO` overrides the recipient) | `feedback-digest-schedule.yml` |
| `POST /api/manager-digest` | Monday email to the managers: workload problems this and next week, crew spots still to fill, jobs missing last week's daily report, the next four weeks against capacity, shift swaps waiting for approval, open feedback, who hasn't submitted availability. `?dry=1` returns what it would say (recipients, subject, counts) and sends nothing. Recipients: `MANAGER_DIGEST_TO` (comma-separated `@jetcityit.com` addresses), else `FEEDBACK_NOTIFY_TO`, else the default sender; one mail per address, a failure on one doesn't stop the others | `manager-digest-schedule.yml` |

The rollup feeds `GET /api/jobsheet/techtracking` (the Manager view's **Tech
tracking** tab), which is **Testers-only** (`requireTester`) and returns per-tech
pace and time data. The tab stays correct even if the nightly job never runs
(missing days are built on demand); the job only keeps reads fast. Reads reach back
at most two years. `GET /api/jobsheet/techday?user=&day=` (also **Testers-only**)
returns one tech's day as a time-ordered list of item visits for the tab's day
timeline; it reads that day's raw log on request and saves nothing.

**Completed By (Smartsheet).** When a tester ticks a job sheet's done checkbox
(`POST /api/jobsheet/cell`) or, on a photo-only sheet, adds the photo
(`POST /api/jobsheet/photo-upload`), the server writes their sign-in display name
to a "Completed By" text column on that row; unticking clears it, and whoever
ticks last wins. "Done" is the same column the viewer's progress bar uses. The
column is added to the sheet the first time it's needed, which needs Admin on that
sheet; if the app's Smartsheet token can't add columns the stamp is skipped (retry
after 10 minutes) and nothing is shown to the tech. A failure never fails the
tech's own save. The text column is hidden from the Job Sheets / Floor Maps viewer
and is never part of a client share link, since it holds tech names. A same-named
picklist / contact / date column that someone made by hand is left alone (not
written, still shown).

## Rate limiting (anti-scraping)

`requireUser` applies a per-user fixed-window limit (default **120 requests/min**
per signed-in identity) and returns **429** with a `Retry-After` header when
exceeded. This caps how fast any one account — or a leaked token — can pull data.
It is in-memory (per Function instance); if the app is scaled to multiple
instances, move the counter to Azure Cache for Redis or a Cosmos TTL container.
See `src/lib/ratelimit.js`.

## Audit logging

Writes, permission denials, and sensitive actions emit a structured
`AUDIT {...}` line to Application Insights (`src/lib/audit.js`) — actor + action
+ resource ids only, never the PII values. Query these to spot abnormal access,
e.g. a user reading an unusual volume of dispatch data, and alert on it.

## Optional: hide edit controls for read-only users (frontend)

A `GET /api/me` endpoint returns `{ upn, name, isEditor }`. After sign-in, the
app can call it and hide/disable "change crew" controls when `isEditor` is false,
so techs don't see a control that would 403. Sketch:

```js
const meRes = await fetch('/api/me', { headers: { 'X-Jetcity-Authorization': 'Bearer ' + await getApiToken() } });
const me = await meRes.json();
if (!me.isEditor) document.body.classList.add('read-only'); // CSS hides .editor-only controls
```

## Testing

- **As an editor** (in `EDITOR_UPNS` or with the role): reassign crew and clear a
  week → succeed (200).
- **As a plain tech**: reassign crew / clear a week → **403**; submit *own*
  availability → 200; submit *another* name's availability → **403**; read
  dispatch (phone numbers) → 200.
- Hammer any endpoint > 120x/min → **429**.
- **Access tab**: as an access admin, add someone to Testers → they get Job Sheets after a
  reload (within about a minute); remove them → the tab is gone and `/api/jobsheet/*` is 403.
  As an editor who was only added from the page: no Access tab, `/api/access` is **403**.
  As a plain tech: `/api/access` is **403**.

## Crew tools (/api/crew)

The base rules are in `api/src/lib/auth.js`: every route needs a signed-in company account (`requireUser`), and
"editors" may change shared data (`requireEditor`). This page lists who may do what under `/api/crew`. Names and
emails on anything saved come from the sign-in token, never from the request body.

| Route | Any signed-in person | Limited to |
|---|---|---|
| `GET crew/site` | tips and open hazards for an address | |
| `crew/tips` | add a tip | edit or delete: the author or an editor |
| `crew/problems` | send a report; list their own | list everyone's and resolve / reopen: editors |
| `GET crew/photo/{id}` | hazard photos, guide photos, photos on their own reports | other reports' photos: editors |
| `crew/gear` | list; take, return their own, broken / fixed, low / restocked; `take` with `force` | add or delete items, return for someone else: editors |
| `crew/guides` and their photos | read | write: editors, or a lead on a job in the schedule (refused when two roster names match the same person key) |

The day packet (`GET /api/packet`) keeps its own rules and additionally carries, as text, the site tips, open
hazard notes and project guides for each job on it.
