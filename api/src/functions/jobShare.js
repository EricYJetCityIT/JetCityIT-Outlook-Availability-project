const { app } = require('@azure/functions');
const { randomBytes } = require('crypto');
const { requireUser, requireEditor, authErrorResponse } = require('../lib/auth');
const { getContainer } = require('../lib/cosmos');
const { checkRateLimit } = require('../lib/ratelimit');
const { sendMail } = require('../lib/graph');
const { audit } = require('../lib/audit');
const { jobDay, pacificToday, dayLabel } = require('../lib/jobAlerts');
const { normNameKey } = require('../lib/nameKey');

// Customer job status link.
//
// A manager (editor) creates a link for ONE job and can email it to the site contact. Anyone holding the link can open
// a small status page WITHOUT signing in until it expires (a few days after the job date) or is turned off. Like the
// Floor Map client links, the token rides in the URL fragment (jobstatus.html#t=...) so it never reaches server logs
// or Referer headers, and the page sends it back in the X-Share-Token header.
//
// What the customer sees is deliberately small: the project name, the date and arrival time, where the visit stands
// (scheduled / crew on site / complete / rescheduled / cancelled) and the first names of the crew. Never an address,
// phone number, notes, times worked, photos, or anything about other jobs.
//
//   jobshare:<token>  { jobId, project, createdAt, createdBy, expiresAt, revokedAt?, openCount, lastOpenedAt }
const CONTAINER_ID = 'dispatch';
const PREFIX = 'jobshare:';
const TOKEN_RE = /^[A-Za-z0-9_-]{20,64}$/;
const SITE_URL = 'https://crew-calendar.jetcityit.com/';
const DAYS_AFTER = 3;           // a link keeps working this many days after the job day
const DEFAULT_DAYS = 30;        // for a job whose date can't be read
const EMAIL_RE = /^[^@\s,;<>]{1,64}@[^@\s,;<>]{1,255}\.[A-Za-z]{2,}$/;

const clean = (s, n) => String(s == null ? '' : s).replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, n);
const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const first = (n) => String(n || '').trim().split(/\s+/)[0] || '';
const crewOf = (j) => [...new Set([...(j.lead || []), ...(j.technicians || [])].map((n) => String(n || '').trim()).filter(Boolean))];

class ShareError extends Error { constructor(status, message) { super(message); this.status = status; } }
const bad = (status, message) => new ShareError(status, message);
function failResp(e, context) {
  if (e instanceof ShareError) return { status: e.status, jsonBody: { error: e.message } };
  return authErrorResponse(e, context);
}

async function readDoc(container, id) {
  try { return (await container.item(id, id).read()).resource || null; }
  catch (e) { if (e.code === 404) return null; throw e; }
}
async function readState(container) {
  try { return (await container.item('state', 'state').read()).resource || { jobs: [] }; }
  catch (e) { if (e.code === 404) return { jobs: [] }; throw e; }
}
async function jobShares(container, jobId) {
  const { resources } = await container.items
    .query({ query: 'SELECT * FROM c WHERE STARTSWITH(c.id, @p) AND c.jobId = @j', parameters: [{ name: '@p', value: PREFIX }, { name: '@j', value: jobId }] })
    .fetchAll();
  return resources;
}
// A link lives until a few days after the job's CURRENT date, so moving the job in Smartsheet keeps the customer's link working.
const stateOf = (sh, job) => {
  if (sh.revokedAt) return 'revoked';
  const until = Math.max(Date.parse(sh.expiresAt) || 0, job ? Date.parse(expiryFor(job, new Date(0))) || 0 : 0);
  return until && until < Date.now() ? 'expired' : 'active';
};
const linkOf = (token) => `${SITE_URL}jobstatus.html#t=${token}`;
const summary = (sh, job) => ({ url: linkOf(sh.token), expiresAt: sh.expiresAt, createdAt: sh.createdAt, openCount: sh.openCount || 0, lastOpenedAt: sh.lastOpenedAt || null, status: stateOf(sh, job) });

// The end of the last day a link works: DAYS_AFTER days after the job day, to the end of that day in Pacific time.
function expiryFor(job, now = new Date()) {
  const day = jobDay(job.date);
  if (!day) return new Date(now.getTime() + DEFAULT_DAYS * 86400000).toISOString();
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + DAYS_AFTER + 1);
  return new Date(Math.max(d.getTime() - 4 * 3600000, now.getTime() + 86400000)).toISOString(); // 08:00 UTC = midnight (1 am in summer) Pacific; and at least a day from now
}

// ---------------------------------------------------------------------------------------------------------
// What the customer sees. A plain function of the job and the crew's job-day records (so it can be checked on its own).
//   logs: [{ name, date, checkIn, checkOut }]   today: 'YYYY-MM-DD' (Pacific)
function customerView(job, logs, today = pacificToday(), now = new Date()) {
  const day = jobDay(job.date);
  const crew = crewOf(job);
  const mine = (logs || []).filter((l) => !l.date || jobDay(l.date) === day);
  const ins = mine.filter((l) => l.checkIn);
  const allOut = crew.length > 0 && crew.every((n) => mine.some((l) => normNameKey(l.name) === normNameKey(n) && l.checkOut));
  let stage, headline, detail = '';
  if (job.cancelled || job.status === 'Cancelled') { stage = 'cancelled'; headline = 'This visit has been cancelled'; detail = 'Jet City IT will be in touch about next steps.'; }
  else if (job.status === 'Postponed') { stage = 'postponed'; headline = 'This visit is being rescheduled'; detail = 'Jet City IT will confirm the new date with you.'; }
  else if (job.status === 'Complete' || (day && day < today) || (day === today && allOut)) { stage = 'complete'; headline = 'The visit is complete'; detail = 'Thank you for choosing Jet City IT.'; }
  else if (day === today && ins.length) {
    stage = 'onsite'; headline = 'The crew is on site';
    const t = ins.map((l) => Date.parse(l.checkIn)).filter(Number.isFinite).sort((a, b) => a - b)[0];
    if (t) detail = `Arrived ${new Date(t).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/Los_Angeles' })}.`;
  } else if (day === today) { stage = 'today'; headline = 'The crew is scheduled for today'; detail = job.startTime ? `Arrival time: ${job.startTime}.` : ''; }
  else { stage = 'scheduled'; headline = 'The visit is scheduled'; detail = job.startTime ? `Arrival time: ${job.startTime}.` : ''; }
  return {
    stage, headline, detail,
    project: clean(job.project, 160), date: day ? dayLabel(job.date) : clean(job.date, 40), startTime: clean(job.startTime, 40),
    crew: crew.map((n) => ({ name: first(n), lead: (job.lead || []).includes(n) })).filter((c) => c.name),
    asOf: now.toISOString(),
  };
}

// ---------------------------------------------------------------------------------------------------------
// Manager side: GET (list), POST (create + optionally email), DELETE (turn off) — editors only.
app.http('jobShare', {
  methods: ['GET', 'POST', 'DELETE'],
  authLevel: 'anonymous',
  route: 'dispatch/jobs/{jobId}/share',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      requireEditor(user);
      const jobId = String(request.params.jobId || '');
      if (!/^ss-\d{5,}$/.test(jobId)) throw bad(400, 'Invalid job id');
      const container = getContainer(CONTAINER_ID);
      const job = ((await readState(container)).jobs || []).find((j) => j.id === jobId);
      if (!job) throw bad(404, 'That job is no longer on the calendar');
      const existing = await jobShares(container, jobId);

      if (request.method === 'GET') return { jsonBody: { shares: existing.filter((s) => stateOf(s, job) === 'active').map((s) => summary(s, job)) } };

      if (request.method === 'DELETE') {
        let n = 0;
        for (const s of existing) if (!s.revokedAt) { s.revokedAt = new Date().toISOString(); s.revokedBy = user.upn; await container.items.upsert(s); n++; }
        audit(context, user, 'jobshare.revoke', { jobId, revoked: n });
        return { jsonBody: { revoked: n } };
      }

      // POST: a fresh link; any earlier link for this job stops working (one live link per job, no stray copies).
      if (job.cancelled) throw bad(409, 'That job is cancelled');
      const body = await request.json().catch(() => ({}));
      const email = body && body.email ? clean(body.email, 320) : '';
      if (email && !EMAIL_RE.test(email)) throw bad(400, 'That email address does not look right');
      if (email && !checkRateLimit(`jobshare-mail:${user.upn}`, 20, 3600000).allowed) throw bad(429, 'That is a lot of customer emails in an hour. Try again later.');
      const token = randomBytes(24).toString('base64url');
      const now = new Date().toISOString();
      const doc = { id: PREFIX + token, type: 'jobshare', token, jobId, project: clean(job.project, 160), createdAt: now, createdBy: user.upn, expiresAt: expiryFor(job), openCount: 0 };
      await container.items.create(doc);
      for (const s of existing) if (!s.revokedAt) { s.revokedAt = now; s.revokedBy = user.upn; await container.items.upsert(s); }
      audit(context, user, 'jobshare.create', { jobId, emailed: !!email });

      let emailed = false, emailError = '';
      if (email) {
        const when = [dayLabel(job.date), clean(job.startTime, 40)].filter(Boolean).join(' at ');
        const html = `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;color:#0F1724;max-width:560px">
<p>Hello,</p><p>Here is the status page for your upcoming Jet City IT visit: <b>${esc(job.project)}</b>${when ? `, ${esc(when)}` : ''}.</p>
<p><a href="${esc(linkOf(token))}">Open the visit status page</a></p>
<p style="color:#667;font-size:12.5px">It shows the arrival time, who is coming, and when the crew is on site. No sign-in needed.</p></div>`;
        try { await sendMail({ from: user.upn, to: email, subject: `Your Jet City IT visit: ${clean(job.project, 80)}`, html }); emailed = true; }
        catch (e) { emailError = 'The link was made, but the email could not be sent. Copy the link and send it yourself.'; context.log(`jobshare: email failed (${String((e && e.message) || e).slice(0, 100)})`); }
      }
      return { jsonBody: { share: summary(doc, job), emailed, emailError } };
    } catch (e) {
      return failResp(e, context);
    }
  },
});

// ---------------------------------------------------------------------------------------------------------
// Public side: GET /api/jobstatus with X-Share-Token. No sign-in. Never echoes internal error text.
app.http('jobStatusPublic', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'jobstatus',
  handler: async (request, context) => {
    try {
      // the platform's own client-IP header when there is one, else the first forwarded address; a ':port' suffix would make every connection look new
      const ip = String(request.headers.get('x-azure-clientip') || request.headers.get('x-forwarded-for') || '').split(',')[0].trim().replace(/:\d+$/, '') || 'unknown';
      if (!checkRateLimit('jobstatus-ip:' + ip, 90).allowed) return { status: 429, jsonBody: { error: 'Too many requests. Please wait a minute and try again.' } };
      const token = String(request.headers.get('x-share-token') || '');
      if (!TOKEN_RE.test(token)) return { status: 404, jsonBody: { error: 'This link is not valid.' } };
      if (!checkRateLimit('jobstatus-tok:' + token, 120).allowed) return { status: 429, jsonBody: { error: 'Too many requests. Please wait a minute and try again.' } };
      const container = getContainer(CONTAINER_ID);
      const sh = await readDoc(container, PREFIX + token);
      if (!sh) return { status: 404, jsonBody: { error: 'This link is not valid.' } };
      const job = ((await readState(container)).jobs || []).find((j) => j.id === sh.jobId);
      const st = stateOf(sh, job);
      if (st !== 'active') return { status: 410, jsonBody: { error: st === 'revoked' ? 'This link has been turned off. Ask Jet City IT for a new one.' : 'This link has expired. Ask Jet City IT for a new one.' } };
      if (!job) return { status: 404, jsonBody: { error: 'This visit is no longer on the schedule. Please contact Jet City IT.' } };
      const { resources } = await container.items
        .query({ query: 'SELECT c.name, c.date, c.checkIn, c.checkOut FROM c WHERE STARTSWITH(c.id, @p)', parameters: [{ name: '@p', value: `jobday:${sh.jobId}:` }] })
        .fetchAll();
      // The page re-asks every minute while it is open (X-Share-Poll); only a real visit counts as an "open".
      if (request.headers.get('x-share-poll') !== '1') {
        sh.openCount = (sh.openCount || 0) + 1; sh.lastOpenedAt = new Date().toISOString();
        // Best effort, and only if nobody changed the link since it was read: a plain overwrite here could undo a "turn off".
        container.item(sh.id, sh.id).replace(sh, sh._etag ? { accessCondition: { type: 'IfMatch', condition: sh._etag } } : undefined).catch(() => {});
      }
      return { jsonBody: customerView(job, resources), headers: { 'Cache-Control': 'no-store' } };
    } catch (e) {
      try { context.error(e); } catch (_) { /* ignore */ }
      return { status: 500, jsonBody: { error: 'Something went wrong. Please try again.' } };
    }
  },
});

module.exports = { customerView, expiryFor, stateOf };
