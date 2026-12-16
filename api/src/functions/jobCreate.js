const { app } = require('@azure/functions');
const { requireUser, requireEditor, authErrorResponse } = require('../lib/auth');
const { addJobRow, addJobRows } = require('../lib/smartsheet');
const { runSync } = require('./smartsheetSync');
const { audit } = require('../lib/audit');

// In-app "Add job" — creates a new row in the "JCIT 2026 Crew Calendar"
// Smartsheet, then re-syncs so the board shows it immediately. Editors only
// (same bar as reassigning crew). This is the second deliberate write carve-out
// alongside jobCrew.js; everything else about a job (editing/deleting an
// existing one) still lives in Smartsheet. Crew is NOT set here — the new job
// is created unassigned and crew is added via the existing "Assign crew" flow.
//
// Multi-day jobs: send `days: [{ date, startTime? }, …]` (up to MAX_DAYS)
// instead of `date`. One row per day is created with the same details; a day's
// own startTime overrides the shared one. Returns `rowIds` in the same order.
//
// `?sync=0` skips the re-sync at the end, for a client that will make more
// writes (attachments, crew) and then re-sync once itself via /dispatch/refresh.
const STATUS_VALUES = new Set(['In Progress', 'Complete', 'Cancelled', 'Postponed']);
const MAX_DAYS = 14;
const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;

app.http('jobCreate', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'dispatch/jobs',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      requireEditor(user); // creating shared job data — editors only

      const body = await request.json().catch(() => ({}));
      const project = String(body.project || '').trim();
      if (!project) return { status: 400, jsonBody: { error: 'Project is required' } };

      const sharedStart = String(body.startTime || '').trim();
      let days;
      if (Array.isArray(body.days)) {
        days = body.days.map((d) => ({
          date: String((d && d.date) || '').trim(),
          startTime: String((d && d.startTime) || '').trim() || sharedStart,
        }));
        if (!days.length) return { status: 400, jsonBody: { error: 'Pick at least one day' } };
        if (days.length > MAX_DAYS) return { status: 400, jsonBody: { error: `At most ${MAX_DAYS} days at a time` } };
        if (new Set(days.map((d) => d.date)).size !== days.length) {
          return { status: 400, jsonBody: { error: 'The same day was picked twice' } };
        }
      } else {
        days = [{ date: String(body.date || '').trim(), startTime: sharedStart }];
      }
      if (days.some((d) => !ISO_RE.test(d.date))) {
        return { status: 400, jsonBody: { error: 'A valid date (YYYY-MM-DD) is required' } };
      }
      const addressRaw = String(body.address || '').trim();
      if (!addressRaw && days.some((d) => !d.startTime)) {
        // transformSheetToDispatch (smartsheet.js) treats any row with neither
        // field as a non-job calendar note (holidays, reminders, quarter
        // headers already live in this sheet that way) and drops it from the
        // board — so a job created with both blank would write successfully
        // to Smartsheet and then silently never appear anywhere in the app.
        return { status: 400, jsonBody: { error: 'Address or start time is required so this job shows up on the board.' } };
      }
      const statusRaw = String(body.status || '').trim();
      const status = STATUS_VALUES.has(statusRaw) ? statusRaw : ''; // '' = "Scheduled" (blank in the sheet)

      const shared = {
        project,
        address: addressRaw,
        duration: String(body.duration || '').trim(),
        poc: String(body.poc || '').trim(),
        notes: String(body.notes || '').trim(),
        client: String(body.client || '').trim(),
        crewSize: body.crewSize,
        status,
      };

      let rowIds;
      if (days.length === 1 && !Array.isArray(body.days)) {
        const added = await addJobRow({ ...shared, date: days[0].date, startTime: days[0].startTime });
        // Smartsheet's POST /rows returns { result: [{ id }] } — surface that new
        // row id so the client can attach any staged files to this job before it
        // re-pulls the board.
        const rowId = added && added.result && added.result[0] && added.result[0].id;
        rowIds = [rowId ? String(rowId) : null];
      } else {
        try {
          rowIds = await addJobRows(days.map((d) => ({ ...shared, date: d.date, startTime: d.startTime })));
        } catch (e) {
          if (e && e.created) {
            // Some days were written before Smartsheet refused the rest: say so
            // (and re-sync so they show) rather than a bare failure the user
            // would answer by trying again and duplicating those days.
            audit(context, user, 'dispatch.job.create', { project, days: e.created, partial: true });
            try { await runSync(context, true); } catch (_) { /* board catches up on the next poll */ }
            return { status: 502, jsonBody: { error: `Only ${e.created} of ${days.length} days were created; Smartsheet refused the rest. Check the board before trying again.`, rowIds: e.rowIds } };
          }
          throw e;
        }
      }
      audit(context, user, 'dispatch.job.create', { project, date: days[0].date, days: days.length });

      const skipSync = request.query && request.query.get && request.query.get('sync') === '0';
      // Re-sync immediately so the new row shows on the board right away
      // instead of waiting for the next scheduled poll.
      const result = skipSync ? {} : await runSync(context, true);
      return { jsonBody: { ...result, created: true, rowId: rowIds[0] || null, rowIds } };
    } catch (e) {
      return authErrorResponse(e, context);
    }
  },
});
