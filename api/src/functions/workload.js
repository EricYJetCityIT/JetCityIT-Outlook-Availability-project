const { app } = require('@azure/functions');
const { requireUser, requireEditor, authErrorResponse } = require('../lib/auth');
const { getContainer } = require('../lib/cosmos');
const { currentWeekKey } = require('../lib/availabilityDefaults');
const W = require('../lib/workload');
const geo = require('../lib/geo');
const { checkAssignment, checkAssignmentMany } = require('../lib/assignCheck');
const { suggest } = require('../lib/suggest');

// Manager view → Workload and Capacity. Editors only: they show every person's hours and what they said they
// can't do. All the arithmetic is in lib/workload.js (shared with the Monday manager digest).
const MAX_WEEKS = 12;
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
      if (!W.isWeekKey(week)) return { status: 400, jsonBody: { error: 'week must be the Monday of a week, like wk:2026-12-07' } };
      const dispatch = getContainer('dispatch'), avail = getContainer('availability');
      const state = await W.readState(dispatch);
      const [people, defaults] = await Promise.all([W.activePeople(dispatch, state), W.readDefaults(avail)]);
      const entries = await W.readWeekEntries(avail, week, defaults);
      const out = W.buildWorkload({ weekKey: week, jobs: state.jobs || [], people, entries });
      // Back-to-back jobs at different sites: can they get from one to the next? (cached; budgeted; skipped without a Maps key)
      out.travel = await geo.annotateTravel(dispatch, out, new Map((state.jobs || []).map((j) => [j.id, j.address || ''])), geo.newBudget()).catch(() => ({ enabled: geo.enabled(), partial: true }));
      return { jsonBody: out };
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

// POST /api/workload/check   { jobId, lead: [], technicians: [] }  -> { warnings: [{ name, issues, dayHours, weekHours }] }
// The overtime early warning: asked by a manager before a crew change is saved.
const NAME_OK = (a) => Array.isArray(a) && a.length <= 40 && a.every((n) => typeof n === 'string' && n.length <= 80);
app.http('workloadCheck', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'workload/check',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      requireEditor(user);
      const body = await request.json().catch(() => null);
      if (!body || !/^ss-\d{5,}$/.test(String(body.jobId || '')) || !NAME_OK(body.lead || []) || !NAME_OK(body.technicians || [])) return { status: 400, jsonBody: { error: 'Send jobId, lead and technicians' } };
      const also = body.also || [];
      if (!Array.isArray(also) || also.length > 25 || !also.every((id) => /^ss-\d{5,}$/.test(String(id)))) return { status: 400, jsonBody: { error: 'Bad list of jobs' } };
      if (also.length) return { jsonBody: await checkAssignmentMany({ dispatch: getContainer('dispatch'), avail: getContainer('availability'), jobIds: [body.jobId, ...also], lead: body.lead || [], technicians: body.technicians || [] }) };
      const r = await checkAssignment({ dispatch: getContainer('dispatch'), avail: getContainer('availability'), jobId: body.jobId, lead: body.lead || [], technicians: body.technicians || [] });
      return { jsonBody: r };
    } catch (e) {
      return authErrorResponse(e, context);
    }
  },
});

// POST /api/workload/suggest   { jobId }  -> { found, need, suggestions: [{ name, rating, note, issues, ... }] }
// "Suggested crew" in the Assign crew window: everyone not yet on the job, best fit first (good / caution / avoid).
app.http('workloadSuggest', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'workload/suggest',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      requireEditor(user);
      const body = await request.json().catch(() => null);
      if (!body || !/^ss-\d{5,}$/.test(String(body.jobId || ''))) return { status: 400, jsonBody: { error: 'Send jobId' } };
      return { jsonBody: await suggest({ dispatch: getContainer('dispatch'), avail: getContainer('availability'), jobId: body.jobId }) };
    } catch (e) {
      return authErrorResponse(e, context);
    }
  },
});

// GET /api/travel/test   (editors) -> proves the Azure Maps key works: looks up two well-known Seattle addresses.
// Meant for the person setting AZURE_MAPS_KEY, so a wrong key or region shows up here instead of as silently missing estimates.
app.http('travelTest', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'travel/test',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      requireEditor(user);
      if (!geo.enabled()) return { jsonBody: { configured: false, message: 'AZURE_MAPS_KEY is not set, so drive times are switched off.' } };
      const a = '400 Broad St, Seattle, WA', b = '1 NE 4th St, Bellevue, WA';
      const budget = geo.newBudget({ calls: 6, ms: 12000 });
      const dispatch = getContainer('dispatch');
      const [pa, pb] = [await geo.geocode(dispatch, a, budget), await geo.geocode(dispatch, b, budget)];
      const r = pa && pb ? await geo.routeBetween(dispatch, pa, pb, budget) : null;
      const out = { configured: true, geocoded: !!(pa && pb), routed: !!r, minutes: r ? Math.round(r.seconds / 60) : null, from: a, to: b };
      if (!out.geocoded || !out.routed) out.service = await geo.probe(); // why it failed: the service's own status and reason (never the key)
      return { jsonBody: out };
    } catch (e) {
      return authErrorResponse(e, context);
    }
  },
});
