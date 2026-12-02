const { app } = require('@azure/functions');
const { requireUser, requireEditor, authErrorResponse } = require('../lib/auth');
const { getContainer } = require('../lib/cosmos');
const { pacificToday, jobDay } = require('../lib/jobAlerts');
const { readState } = require('../lib/workload');
const { audit } = require('../lib/audit');
const { buildCloseout, readJobDays, readSkips, addDays, CHECKS, SKIP_PREFIX } = require('../lib/closeout');

// GET /api/closeout?days=14 -> the Manager view's Closeout list: recent jobs and what is still open on each
// (check-ins/outs, daily report, Smartsheet status, photos, materials). Editors only: it shows everyone's times.
app.http('closeout', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'closeout',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      requireEditor(user);
      const lookback = Math.max(1, Math.min(60, parseInt(new URL(request.url).searchParams.get('days') || '14', 10) || 14));
      const dispatch = getContainer('dispatch');
      const today = pacificToday();
      const [state, days, skips] = await Promise.all([readState(dispatch), readJobDays(dispatch, addDays(today, -lookback), today), readSkips(dispatch)]);
      return { jsonBody: buildCloseout({ jobs: state.jobs || [], days, skips, today, lookback }) };
    } catch (e) {
      return authErrorResponse(e, context);
    }
  },
});

// PUT /api/closeout/{jobId}  { check: 'photos', skipped: true|false }  -> { ok, skips }
// Skip (or un-skip) one check on one job: "no photos were needed", "no materials were used". Editors only. Kept as one
// small document per job, changed with a version check so two managers clicking at once can't undo each other.
app.http('closeoutSkip', {
  methods: ['PUT'],
  authLevel: 'anonymous',
  route: 'closeout/{jobId}',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      requireEditor(user);
      const jobId = String(request.params.jobId || '');
      if (!/^ss-\d{5,}$/.test(jobId)) return { status: 400, jsonBody: { error: 'Invalid job id' } };
      const body = await request.json().catch(() => null);
      if (!body || !CHECKS.includes(body.check) || typeof body.skipped !== 'boolean') return { status: 400, jsonBody: { error: 'Send check and skipped' } };
      const dispatch = getContainer('dispatch');
      const state = await readState(dispatch);
      if (!(state.jobs || []).some((j) => j.id === jobId)) return { status: 404, jsonBody: { error: 'That job is no longer on the calendar' } };
      const id = SKIP_PREFIX + jobId;
      const job = (state.jobs || []).find((j) => j.id === jobId);
      const day = jobDay(job.date);
      for (let attempt = 0; attempt < 3; attempt++) {
        let cur = null;
        try { cur = (await dispatch.item(id, id).read()).resource || null; } catch (e) { if (e.code !== 404) throw e; }
        // skips made for an earlier date of this job (it was rescheduled) are dropped
        const skips = { ...((cur && (!cur.date || cur.date === day) && cur.skips) || {}) };
        if (body.skipped) skips[body.check] = { by: user.upn, at: new Date().toISOString() }; else delete skips[body.check];
        const none = !Object.keys(skips).length;
        const guard = cur && cur._etag ? { accessCondition: { type: 'IfMatch', condition: cur._etag } } : undefined;
        try {
          if (!cur) { if (!none) await dispatch.items.create({ id, type: 'closeoutskip', jobId, date: day, skips }); }
          else if (none) await dispatch.item(id, id).delete(guard);
          else {
            const next = { ...cur, date: day, skips }; delete next._rid; delete next._self; delete next._ts; delete next._attachments;
            await dispatch.item(id, id).replace(next, guard);
          }
        } catch (e) {
          if (e.code === 409 || e.code === 412 || e.statusCode === 412) continue;   // someone else changed it first: read again
          if (e.code === 404 && cur) continue;                                      // it vanished between the read and the write: read again (a delete of nothing is fine next time)
          throw e;
        }
        audit(context, user, 'closeout.skip', { jobId, check: body.check, skipped: body.skipped });
        return { jsonBody: { ok: true, skips: Object.keys(skips) } };
      }
      return { status: 409, jsonBody: { error: 'That was just changed. Try again.' } };
    } catch (e) {
      return authErrorResponse(e, context);
    }
  },
});
