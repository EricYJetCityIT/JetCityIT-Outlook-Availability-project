const { app } = require('@azure/functions');
const crypto = require('crypto');
const { requireUser, requireEditor, authErrorResponse } = require('../lib/auth');
const { getContainer } = require('../lib/cosmos');
const { normNameKey } = require('../lib/nameKey');
const { audit } = require('../lib/audit');
const { dayLabel, isUpcoming, pacificToday } = require('../lib/jobAlerts');
const { sendAlerts } = require('../lib/alertSend');
const { sendMail, listUsers, matchDirectoryUser } = require('../lib/graph');
const { fetchSheet, resolveColumns, updateJobCrew } = require('../lib/smartsheet');
const { readInactiveNames, applyInactive } = require('../lib/crewInactive');
const { runSync } = require('./smartsheetSync');

// Shift swaps: a tech on a job asks a colleague to cover it. Steps (status):
//   pending   -> the colleague answers: accept (-> accepted) or decline (-> declined); the asker can cancel
//   accepted  -> a manager (editor) approves (-> approved, the crew is changed in Smartsheet) or rejects
// Nothing changes on the job until a manager approves. Docs: dispatch container, id 'swap:<uuid>'.
// Everyone involved is told at each step through the same alerts as job changes (lib/alertSend.js).
const CONTAINER_ID = 'dispatch';
const SWAP_PREFIX = 'swap:';
const STATE_ID = 'state';
const MAX_OPEN_PER_PERSON = 5;
const MAX_NOTE = 200;
const KEEP_RESOLVED_DAYS = 14;
const LIST_MAX = 100;
const OPEN = new Set(['pending', 'accepted']);
const SENDER = 'Ericy@jetcityit.com';
const NOTIFY_TO = () => process.env.FEEDBACK_NOTIFY_TO || SENDER;
const SITE_URL = 'https://crew-calendar.jetcityit.com/';

const keyOf = (user) => normNameKey(user.name);
const clean = (s, n) => String(s == null ? '' : s).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const q = (container, query, parameters) => container.items.query({ query, parameters }).fetchAll().then((r) => r.resources);

class SwapError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (status, message) => new SwapError(status, message);

function swapError(e, context) {
  if (e instanceof SwapError) return { status: e.status, jsonBody: { error: e.message } };
  return authErrorResponse(e, context);
}

async function readState(container) {
  try { return (await container.item(STATE_ID, STATE_ID).read()).resource || { jobs: [], workers: [] }; }
  catch (e) { if (e.code === 404) return { jobs: [], workers: [] }; throw e; }
}
const crewNames = (job) => [...(job.lead || []), ...(job.technicians || [])];
const findByKey = (names, key) => names.find((n) => normNameKey(n) === key);

const publicSwap = (d, myKey) => ({
  id: d.id, jobId: d.jobId, project: d.project, date: d.date, startTime: d.startTime, address: d.address,
  from: d.fromName, to: d.toName, role: d.role, note: d.note || '', managerNote: d.managerNote || '',
  status: d.status, createdAt: d.createdAt, updatedAt: d.updatedAt,
  mine: myKey ? (d.fromKey === myKey ? 'from' : d.toKey === myKey ? 'to' : '') : '',
});

const whenWhere = (d) => [dayLabel(d.date), clean(d.startTime, 30), clean(d.address, 100)].filter(Boolean).join(' · ');
const ev = (name, kind, d, title, detail) => ({ name, toKey: normNameKey(name), kind, jobId: d.jobId, title: clean(title, 160), detail: clean(detail, 220) });

async function emailManagers(subject, html, log) {
  try { await sendMail({ from: SENDER, to: NOTIFY_TO(), subject, html }); } catch (e) { log(`swaps: manager email failed (${String(e && e.message).slice(0, 100)})`); }
}

// Replace one history entry + status on the doc, conditional on the doc as read (a second click or a competing
// answer gets a 409 instead of both succeeding).
async function transition(container, cur, patch, by, action, note) {
  const next = { ...cur, ...patch, updatedAt: new Date().toISOString(), history: [...(cur.history || []), { at: new Date().toISOString(), by, action, note: note || undefined }].slice(-20) };
  delete next._rid; delete next._self; delete next._attachments; delete next._ts;
  const etag = next._etag; delete next._etag;
  try {
    const { resource } = await container.item(cur.id, cur.id).replace(next, { accessCondition: { type: 'IfMatch', condition: etag } });
    return { ...next, _etag: resource && resource._etag }; // the new etag, so a later step (undoing a failed approval) can chain on it
  } catch (e) {
    if (e.code === 412 || e.statusCode === 412) throw bad(409, 'Someone else just changed this request. Reload and look again.');
    throw e;
  }
}

async function loadSwap(container, id) {
  if (typeof id !== 'string' || !id.startsWith(SWAP_PREFIX) || id.length > 80) throw bad(400, 'Bad request id');
  try { return (await container.item(id, id).read()).resource; }
  catch (e) { if (e.code === 404) throw bad(404, 'That request no longer exists'); throw e; }
}

// GET /api/swaps            -> { items }   my requests (asked by me, or asking me)
// GET /api/swaps?all=1      -> { items }   editors: every request, for the Manager view
// GET /api/swaps?summary=1  -> { incoming, approvals }   counts for the badges
app.http('swaps', {
  methods: ['GET', 'POST'],
  authLevel: 'anonymous',
  route: 'swaps',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      const myKey = keyOf(user);
      const container = getContainer(CONTAINER_ID);
      const log = (m) => context.log(m);

      if (request.method === 'GET') {
        const params = new URL(request.url).searchParams;
        const cutoff = new Date(Date.now() - KEEP_RESOLVED_DAYS * 86400000).toISOString();
        const base = [{ name: '@p', value: SWAP_PREFIX }];
        if (params.get('summary') === '1') {
          // Only requests for jobs still to come count: one for a job that has passed can no longer be acted on.
          const open = (await q(container, 'SELECT c.date, c.toKey, c.status FROM c WHERE STARTSWITH(c.id, @p) AND (c.status = "pending" OR c.status = "accepted")', base))
            .filter((d) => isUpcoming(d.date, pacificToday()));
          const incoming = myKey ? open.filter((d) => d.status === 'pending' && d.toKey === myKey).length : 0;
          const approvals = user.isEditor ? open.filter((d) => d.status === 'accepted').length : 0;
          return { jsonBody: { incoming, approvals } };
        }
        let rows;
        if (params.get('all') === '1') {
          requireEditor(user);
          rows = await q(container, `SELECT TOP ${LIST_MAX} * FROM c WHERE STARTSWITH(c.id, @p) ORDER BY c.createdAt DESC`, base);
        } else {
          if (!myKey) return { jsonBody: { items: [] } };
          rows = await q(container, `SELECT TOP ${LIST_MAX} * FROM c WHERE STARTSWITH(c.id, @p) AND (c.fromKey = @k OR c.toKey = @k) ORDER BY c.createdAt DESC`, [...base, { name: '@k', value: myKey }]);
        }
        const today = pacificToday();
        const items = rows
          .filter((d) => OPEN.has(d.status) ? true : String(d.updatedAt || d.createdAt) >= cutoff)
          .map((d) => ({ ...publicSwap(d, myKey), past: !isUpcoming(d.date, today) }));
        return { jsonBody: { items } };
      }

      // POST: ask a colleague to cover a job I am on
      if (!myKey) throw bad(400, 'No name on this sign-in');
      const body = await request.json().catch(() => null);
      const jobId = body && String(body.jobId || '');
      const toName = clean(body && body.toName, 80);
      if (!/^ss-\d{5,}$/.test(jobId) || !toName) throw bad(400, 'Pick a job and a colleague');
      const state = await readState(container);
      const job = (state.jobs || []).find((j) => j.id === jobId);
      if (!job) throw bad(404, 'That job is no longer on the calendar');
      if (job.cancelled) throw bad(409, 'That job is cancelled');
      if (!isUpcoming(job.date, pacificToday())) throw bad(409, 'That job has already happened');
      const fromName = findByKey(crewNames(job), myKey);
      if (!fromName) throw bad(403, 'You can only ask someone to cover a job you are on');
      const roster = applyInactive(state.workers || [], await readInactiveNames(container)).filter((w) => w.active).map((w) => w.name);
      const toRoster = roster.find((n) => n === toName);
      if (!toRoster) throw bad(400, 'Pick someone from the active crew');
      const toKey = normNameKey(toRoster);
      if (toKey === myKey) throw bad(400, 'Pick a colleague, not yourself');
      if (findByKey(crewNames(job), toKey)) throw bad(409, `${toRoster} is already on this job`);

      const mine = (await q(container, 'SELECT c.id, c.jobId, c.status, c.date FROM c WHERE STARTSWITH(c.id, @p) AND c.fromKey = @k AND (c.status = "pending" OR c.status = "accepted")', [{ name: '@p', value: SWAP_PREFIX }, { name: '@k', value: myKey }]))
        .filter((d) => isUpcoming(d.date, pacificToday())); // an unanswered request for a job that has passed no longer counts against the limit
      if (mine.some((d) => d.jobId === jobId)) throw bad(409, 'You already have an open request for this job');
      if (mine.length >= MAX_OPEN_PER_PERSON) throw bad(429, 'You have several open requests already. Cancel one or wait for an answer.');

      const now = new Date().toISOString();
      const doc = {
        id: SWAP_PREFIX + crypto.randomUUID(), type: 'swap', jobId, project: job.project, date: job.date, startTime: job.startTime, address: job.address,
        fromName, fromKey: myKey, toName: toRoster, toKey, role: (job.lead || []).includes(fromName) ? 'lead' : 'tech',
        note: clean(body.note, MAX_NOTE), status: 'pending', createdAt: now, updatedAt: now, history: [{ at: now, by: fromName, action: 'ask' }],
      };
      await container.items.create(doc);
      audit(context, user, 'swap.create', { id: doc.id, jobId });
      await sendAlerts(container, [ev(toRoster, 'swap-ask', doc, `${fromName} asked you to cover ${doc.project}`, `${whenWhere(doc)}${doc.note ? ` · "${doc.note}"` : ''} · Open the bell to answer.`)], { log });
      return { jsonBody: { ok: true, item: publicSwap(doc, myKey) } };
    } catch (e) {
      return swapError(e, context);
    }
  },
});

// PUT /api/swaps/{id}  { action: 'accept' | 'decline' | 'cancel' | 'approve' | 'reject', note? }
app.http('swapAction', {
  methods: ['PUT'],
  authLevel: 'anonymous',
  route: 'swaps/{id}',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      const myKey = keyOf(user);
      const container = getContainer(CONTAINER_ID);
      const log = (m) => context.log(m);
      const body = await request.json().catch(() => null);
      const action = body && body.action;
      const note = clean(body && body.note, MAX_NOTE);
      const cur = await loadSwap(container, request.params.id);
      const who = user.name || user.upn;

      const need = (cond, msg) => { if (!cond) throw bad(409, msg); };
      const isTo = !!myKey && cur.toKey === myKey, isFrom = !!myKey && cur.fromKey === myKey;

      if (action === 'accept' || action === 'decline') {
        if (!isTo) throw bad(403, 'Only the person who was asked can answer this');
        need(cur.status === 'pending', 'This request has already been answered or cancelled');
        if (action === 'accept') {
          need(isUpcoming(cur.date, pacificToday()), 'That job has already happened');
          const next = await transition(container, cur, { status: 'accepted' }, who, 'accept', note);
          audit(context, user, 'swap.accept', { id: cur.id });
          await sendAlerts(container, [ev(cur.fromName, 'swap-accepted', cur, `${cur.toName} will cover ${cur.project}`, `Waiting for a manager to approve. ${whenWhere(cur)}`)], { log });
          await emailManagers(`Shift swap to approve: ${clean(cur.project, 80)}`,
            `<p>${esc(cur.toName)} has agreed to cover <b>${esc(cur.project)}</b> (${esc(whenWhere(cur))}) for ${esc(cur.fromName)}.</p>${cur.note ? `<p>Note from ${esc(cur.fromName)}: ${esc(cur.note)}</p>` : ''}<p><a href="${SITE_URL}">Open the crew calendar</a> → Manager view → Swaps to approve or decline it. Nothing changes on the job until you do.</p>`, log);
          return { jsonBody: { ok: true, item: publicSwap(next, myKey) } };
        }
        const next = await transition(container, cur, { status: 'declined' }, who, 'decline', note);
        audit(context, user, 'swap.decline', { id: cur.id });
        await sendAlerts(container, [ev(cur.fromName, 'swap-declined', cur, `${cur.toName} can't cover ${cur.project}`, `${whenWhere(cur)}${note ? ` · "${note}"` : ''}`)], { log });
        return { jsonBody: { ok: true, item: publicSwap(next, myKey) } };
      }

      if (action === 'cancel') {
        if (!isFrom) throw bad(403, 'Only the person who asked can cancel this');
        need(OPEN.has(cur.status), 'This request is already closed');
        const next = await transition(container, cur, { status: 'cancelled' }, who, 'cancel', note);
        audit(context, user, 'swap.cancel', { id: cur.id });
        await sendAlerts(container, [ev(cur.toName, 'swap-cancelled', cur, `${cur.fromName} cancelled the request to cover ${cur.project}`, whenWhere(cur))], { log });
        return { jsonBody: { ok: true, item: publicSwap(next, myKey) } };
      }

      if (action === 'reject') {
        requireEditor(user);
        need(OPEN.has(cur.status), 'This request is already closed');
        const next = await transition(container, cur, { status: 'rejected', managerNote: note }, who, 'reject', note);
        audit(context, user, 'swap.reject', { id: cur.id });
        const detail = `${whenWhere(cur)}${note ? ` · "${note}"` : ''}`;
        await sendAlerts(container, [ev(cur.fromName, 'swap-rejected', cur, `Swap not approved: ${cur.project}`, `You're still on this job. ${detail}`), ev(cur.toName, 'swap-rejected', cur, `Swap not approved: ${cur.project}`, detail)], { log });
        return { jsonBody: { ok: true, item: publicSwap(next, myKey) } };
      }

      if (action === 'approve') {
        requireEditor(user);
        need(cur.status === 'accepted', 'The colleague has not accepted this yet');
        need(isUpcoming(cur.date, pacificToday()), 'That job has already happened');
        // Claim it first (conditional write), so two managers approving at once can't both change the crew.
        const claimed = await transition(container, cur, { status: 'approved', managerNote: note }, who, 'approve', note);
        try {
          await applySwap(context, container, claimed);
        } catch (e) {
          // Nothing was written to Smartsheet (applySwap throws only before or at the write), so put it back to be tried again.
          await transition(container, claimed, { status: 'accepted', managerNote: '' }, 'system', 'approve-failed', String(e.message).slice(0, 100)).catch(() => {});
          throw e;
        }
        // The crew IS changed now, so the request stays approved whatever happens next. This sync only refreshes the
        // site's copy of the jobs; its own job alerts for this job are muted because the swap tells both people itself.
        try { await runSync(context, true, { muteJobIds: [cur.jobId] }); } catch (e) { log(`swaps: refresh after approving failed (${String((e && e.message) || e).slice(0, 100)}); the next scheduled sync will catch up`); }
        audit(context, user, 'swap.approve', { id: cur.id, jobId: cur.jobId });
        await sendAlerts(container, [ev(cur.fromName, 'swap-approved', cur, `Swap approved: ${cur.project}`, `${cur.toName} is covering. You're off this job. ${whenWhere(cur)}`), ev(cur.toName, 'swap-approved', cur, `Swap approved: ${cur.project}`, `You're covering for ${cur.fromName}. ${whenWhere(cur)}`)], { log });
        return { jsonBody: { ok: true, item: publicSwap(claimed, myKey) } };
      }

      throw bad(400, 'Unknown action');
    } catch (e) {
      return swapError(e, context);
    }
  },
});

// Changes the crew in Smartsheet: the asker out, the colleague in, in the same role. Works from the job as it is
// NOW (a fresh sync first), refuses if it has moved on, and refuses to write when anyone on the new crew has no
// email to match (updateJobCrew would silently drop them). It throws only before or at the write, never after.
async function applySwap(context, container, swap) {
  await runSync(context, true);
  const state = await readState(container);
  const job = (state.jobs || []).find((j) => j.id === swap.jobId);
  if (!job) throw bad(409, 'That job is no longer on the calendar');
  if (job.cancelled) throw bad(409, 'That job is cancelled');
  if (!isUpcoming(job.date, pacificToday())) throw bad(409, 'That job has already happened');
  const fromName = findByKey(crewNames(job), swap.fromKey);
  if (!fromName) throw bad(409, `${swap.fromName} is no longer on this job`);
  if (findByKey(crewNames(job), swap.toKey)) throw bad(409, `${swap.toName} is already on this job`);

  const swapIn = (list) => list.map((n) => (n === fromName ? swap.toName : n));
  const lead = (job.lead || []).includes(fromName) ? swapIn(job.lead || []) : [...(job.lead || [])];
  const technicians = (job.technicians || []).includes(fromName) ? swapIn(job.technicians || []) : [...(job.technicians || [])];

  const sheet = await fetchSheet();
  const { COLUMNS, emailToName } = resolveColumns(sheet);
  const nameToEmail = new Map();
  emailToName.forEach((n, email) => nameToEmail.set(n, email));
  const names = [...new Set([...lead, ...technicians])];
  const missing = names.filter((n) => !nameToEmail.get(n));
  if (missing.length) {
    let dir = [];
    try { dir = await listUsers(); } catch (e) { context.log('swaps: directory lookup failed'); }
    missing.forEach((n) => { const email = matchDirectoryUser(n, dir); if (email) nameToEmail.set(n, email); });
  }
  const unresolved = names.filter((n) => !nameToEmail.get(n));
  if (unresolved.length) throw bad(409, `Could not find an email for ${unresolved.join(', ')}, so the crew was not changed`);

  await updateJobCrew(swap.jobId.replace(/^ss-/, ''), COLUMNS.lead.id, COLUMNS.technicians.id, lead, technicians, nameToEmail);
}

module.exports = { SWAP_PREFIX };
