const { app } = require('@azure/functions');
const { requireUser, requireEditor, authErrorResponse } = require('../lib/auth');
const { fetchSheet, resolveColumns, updateJobCrew, crewCells, putRows, getSheetId, transformSheetToDispatch } = require('../lib/smartsheet');
const { runSync } = require('./smartsheetSync');
const { listUsers, matchDirectoryUser } = require('../lib/graph');
const { audit } = require('../lib/audit');

// Name -> email for writing contacts. Smartsheet's contactOptions is only its "suggested contacts", so it
// misses people who are on the roster but not recently suggested. A name with no email would silently be
// DROPPED from the cell, so fall back to the company directory; names still unresolved are returned so the
// page can say so.
async function crewEmails(sheet, names, context) {
  const { emailToName } = resolveColumns(sheet);
  const nameToEmail = new Map();
  emailToName.forEach((name, email) => nameToEmail.set(name, email));
  const needDir = [...new Set(names)].filter((n) => !nameToEmail.get(n));
  const unresolved = [];
  if (needDir.length) {
    let dir = [];
    try { dir = await listUsers(); } catch (e) { context.error('jobCrew directory lookup failed:', e); }
    needDir.forEach((n) => {
      const email = matchDirectoryUser(n, dir);
      if (email) nameToEmail.set(n, email);
      else unresolved.push(n);
    });
  }
  return { nameToEmail, unresolved };
}

const nameList = (a) => Array.isArray(a) && a.length <= 40 && a.every((n) => typeof n === 'string' && n.length <= 80);
const sameSet = (a, b) => JSON.stringify([...new Set(a || [])].sort()) === JSON.stringify([...new Set(b || [])].sort());

// The same crew on several jobs (a project's other days): one sheet read, one write and one re-sync, so each
// person gets a single alert. A day whose crew is no longer what the manager was shown (`was`) is left alone.
app.http('jobCrewBatch', {
  methods: ['PUT'],
  authLevel: 'anonymous',
  route: 'dispatch/crew-batch',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      requireEditor(user);
      const body = await request.json().catch(() => null);
      const items = body && Array.isArray(body.jobs) ? body.jobs : [];
      if (!body || !nameList(body.lead) || !nameList(body.technicians) || !items.length || items.length > 26
        || !items.every((i) => i && /^ss-\d{5,}$/.test(String(i.jobId || '')) && (!i.was || (nameList(i.was.lead) && nameList(i.was.technicians))))
        || new Set(items.map((i) => i.jobId)).size !== items.length) {
        return { status: 400, jsonBody: { error: 'Send lead, technicians and up to 26 jobs' } };
      }
      const sheet = await fetchSheet();
      const { COLUMNS } = resolveColumns(sheet);
      const { nameToEmail, unresolved } = await crewEmails(sheet, [...body.lead, ...body.technicians], context);
      // A name we can't turn into an email would be dropped from every ticked day, so write nothing at all.
      if (unresolved.length) return { jsonBody: { saved: [], failed: items.map((i) => ({ jobId: i.jobId, reason: 'nothing was saved' })), unresolved, syncFailed: false } };
      const current = new Map(transformSheetToDispatch(sheet).jobs.map((j) => [j.id, j]));
      const rows = [], saved = [], failed = [];
      for (const i of items) {
        const job = current.get(i.jobId);
        if (!job) failed.push({ jobId: i.jobId, reason: 'it is no longer on the calendar' });
        else if (job.cancelled) failed.push({ jobId: i.jobId, reason: 'it has been cancelled' });
        else if (i.was && !(sameSet(job.lead, i.was.lead) && sameSet(job.technicians, i.was.technicians))) failed.push({ jobId: i.jobId, reason: 'its crew was changed by someone else' });
        else {
          rows.push({ id: Number(i.jobId.slice(3)), cells: crewCells(COLUMNS.lead.id, COLUMNS.technicians.id, body.lead, body.technicians, nameToEmail) });
          saved.push(i.jobId);
        }
      }
      let syncFailed = false;
      if (rows.length) {
        await putRows(getSheetId(), rows); // all of these rows or none
        saved.forEach((id) => audit(context, user, 'dispatch.jobCrew.update', { jobId: id.slice(3), lead: body.lead.length, technicians: body.technicians.length, unresolved: unresolved.length, batch: saved.length }));
        try { await runSync(context, true); } catch (e) { syncFailed = true; context.error('sync after crew batch failed:', e); }
      }
      return { jsonBody: { saved, failed, unresolved, syncFailed } };
    } catch (e) {
      return authErrorResponse(e, context);
    }
  },
});

// The one write path back into Smartsheet, deliberately narrow: only the
// lead/technician assignment on an existing job. Everything else about a
// job (address, time, notes, creating/deleting jobs) stays Smartsheet-only,
// per the user's choice to keep this a small carve-out rather than
// reopening full Dispatch editing on the site.
app.http('jobCrew', {
  methods: ['PUT'],
  authLevel: 'anonymous',
  route: 'dispatch/jobs/{jobId}/crew',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      requireEditor(user); // reassigning crew changes shared job data — editors only

      const rowId = request.params.jobId.replace(/^ss-/, '');
      const body = await request.json();
      const leadNames = Array.isArray(body.lead) ? body.lead : [];
      const technicianNames = Array.isArray(body.technicians) ? body.technicians : [];

      const sheet = await fetchSheet();
      const { COLUMNS } = resolveColumns(sheet);
      const { nameToEmail, unresolved } = await crewEmails(sheet, [...leadNames, ...technicianNames], context);

      await updateJobCrew(rowId, COLUMNS.lead.id, COLUMNS.technicians.id, leadNames, technicianNames, nameToEmail);

      audit(context, user, 'dispatch.jobCrew.update', { jobId: rowId, lead: leadNames.length, technicians: technicianNames.length, unresolved: unresolved.length });

      // Re-sync immediately so the site reflects the change right away
      // instead of waiting for the next scheduled poll.
      // ?sync=0: the caller (multi-day Add job) is saving several jobs' crews and
      // re-syncs once at the end itself.
      const skipSync = request.query && request.query.get && request.query.get('sync') === '0';
      const result = skipSync ? {} : await runSync(context, true);
      return { jsonBody: { ...result, unresolved } };
    } catch (e) {
      return authErrorResponse(e, context);
    }
  },
});
