const { app } = require('@azure/functions');
const { requireUser, requireEditor, authErrorResponse } = require('../lib/auth');
const { getContainer } = require('../lib/cosmos');
const { currentWeekKey } = require('../lib/availabilityDefaults');
const W = require('../lib/workload');

// Manager view → Workload and Capacity. Editors only: they show every person's hours and what they said they
// can't do. All the arithmetic is in lib/workload.js (shared with the Monday manager digest).
const MAX_WEEKS = 12;
const WEEK_RE = /^wk:\d{4}-\d{2}-\d{2}$/;
// A real Monday (the weeks are keyed by their Monday), not just something shaped like a date.
function isWeekKey(week) {
  if (!WEEK_RE.test(week)) return false;
  const day = week.slice(3), d = new Date(`${day}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === day && d.getUTCDay() === 1;
}

// GET /api/workload?week=wk:YYYY-MM-DD   (default: this week)
app.http('workload', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'workload',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      requireEditor(user);
      const week = new URL(request.url).searchParams.get('week') || currentWeekKey();
      if (!isWeekKey(week)) return { status: 400, jsonBody: { error: 'week must be the Monday of a week, like wk:2026-12-07' } };
      const dispatch = getContainer('dispatch'), avail = getContainer('availability');
      const state = await W.readState(dispatch);
      const [people, defaults] = await Promise.all([W.activePeople(dispatch, state), W.readDefaults(avail)]);
      const dates = W.weekDates(week);
      const [entries, logs] = await Promise.all([W.readWeekEntries(avail, week, defaults), W.readLogs(dispatch, dates[0], dates[6])]);
      return { jsonBody: W.buildWorkload({ weekKey: week, jobs: state.jobs || [], people, entries, logs }) };
    } catch (e) {
      return authErrorResponse(e, context);
    }
  },
});

// GET /api/capacity?weeks=8   (this week and the weeks after it)
app.http('capacity', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'capacity',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      requireEditor(user);
      const n = Math.max(1, Math.min(MAX_WEEKS, parseInt(new URL(request.url).searchParams.get('weeks') || '8', 10) || 8));
      const dispatch = getContainer('dispatch'), avail = getContainer('availability');
      const state = await W.readState(dispatch);
      const [people, defaults] = await Promise.all([W.activePeople(dispatch, state), W.readDefaults(avail)]);
      const start = currentWeekKey().replace(/^wk:/, '');
      const keys = Array.from({ length: n }, (_, i) => W.weekKeyOf(W.addDays(start, i * 7)));
      const weeks = await Promise.all(keys.map(async (weekKey) => ({ weekKey, entries: await W.readWeekEntries(avail, weekKey, defaults) })));
      return { jsonBody: { thresholds: W.THRESHOLDS, weeks: W.buildCapacity({ jobs: state.jobs || [], people, weeks }) } };
    } catch (e) {
      return authErrorResponse(e, context);
    }
  },
});
