const { app } = require('@azure/functions');
const { requireUser, authErrorResponse } = require('../lib/auth');
const { getContainer } = require('../lib/cosmos');
const { currentWeekKey } = require('../lib/availabilityDefaults');
const { normNameKey } = require('../lib/nameKey');
const geo = require('../lib/geo');
const W = require('../lib/workload');
const { summarize } = require('../lib/weekSummary');

// GET /api/myweek?week=wk:YYYY-MM-DD  -> the signed-in person's own week: each day's jobs with times and crew first
// names, hours against what they said they can do, drive-time notes between back-to-back jobs, and anything flagged.
// Only ever their own row: other people's hours and availability never leave the server.
const fmt = (m) => { if (m == null) return ''; const h = Math.floor(m / 60) % 24, mm = m % 60; return `${((h + 11) % 12) + 1}:${String(mm).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`; };
const first = (n) => String(n || '').trim().split(/\s+/)[0] || '';

app.http('myweek', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'myweek',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      const week = new URL(request.url).searchParams.get('week') || currentWeekKey();
      if (!W.isWeekKey(week)) return { status: 400, jsonBody: { error: 'week must be the Monday of a week, like wk:2026-12-07' } };
      const key = normNameKey(user.name);
      const dispatch = getContainer('dispatch'), avail = getContainer('availability');
      const state = await W.readState(dispatch);
      // Everyone on the roster who reduces to this sign-in name. Two people can share a first name and initial; showing one
      // of them the other's week would be worse than showing nothing, so an ambiguous match is treated as "not found".
      const matches = key ? [...new Set((state.workers || []).map((w) => w.name).filter((n) => normNameKey(n) === key))] : [];
      const mine = matches.length === 1 ? matches[0] : null;
      if (!mine) return { jsonBody: { onRoster: false, weekKey: week } };
      const jobs = state.jobs || [];
      const dates = W.weekDates(week);
      const defaults = await W.readDefaults(avail);
      const entries = await W.readWeekEntries(avail, week, defaults);
      const wl = W.buildWorkload({ weekKey: week, jobs, people: [mine], entries: entries.filter((e) => normNameKey(e.name) === key) });
      const travel = await geo.annotateTravel(dispatch, wl, new Map(jobs.map((j) => [j.id, j.address || ''])), geo.newBudget({ calls: 12, ms: 5000 })).catch(() => ({ enabled: geo.enabled(), partial: true }));
      const t = wl.techs[0];
      // The next week at a glance, so a heavy week is seen before it starts (hours only; no availability or drive times needed).
      const nextKey = W.weekKeyOf(W.addDays(week.slice(3), 7));
      const nextT = W.buildWorkload({ weekKey: nextKey, jobs, people: [mine], entries: [] }).techs[0];
      const byId = new Map(jobs.map((j) => [j.id, j]));
      return {
        jsonBody: {
          onRoster: true, weekKey: week, name: mine, dates, thresholds: wl.thresholds, travel,
          summary: summarize(t, wl.thresholds), next: { weekKey: nextKey, ...summarize(nextT, wl.thresholds) },
          totalHours: t.totalHours, jobCount: t.jobCount, availableHours: t.availableHours, submitted: t.submitted, flags: t.flags,
          days: t.days.map((d) => ({
            date: d.date, hours: d.hours, availableHours: d.availableHours, travel: d.travel || [],
            jobs: d.jobs.map((x) => {
              const j = byId.get(x.id) || {};
              return {
                id: x.id, project: x.project, address: j.address || '', startTime: x.startTime, endLabel: fmt(x.end), hours: x.hours, estimated: x.estimated, lead: x.lead,
                status: j.status || '', others: W.crewOf(j).filter((n) => normNameKey(n) !== key).map(first).filter(Boolean),
              };
            }),
          })),
        },
      };
    } catch (e) {
      return authErrorResponse(e, context);
    }
  },
});
