const { app } = require('@azure/functions');
const { requireUser, requireEditor, authErrorResponse } = require('../lib/auth');
const { getContainer } = require('../lib/cosmos');
const { normNameKey } = require('../lib/nameKey');
const geo = require('../lib/geo');
const W = require('../lib/workload');
const { jobDay } = require('../lib/jobAlerts');
const { mondayOf } = require('../lib/assignCheck');
const { buildPackets, attachTravel, isDay, MAX_PEOPLE } = require('../lib/packet');
const { planNameKeys } = require('../lib/planNames');
const { loadPacketExtras } = require('../lib/crewTools');

// GET /api/packet?date=YYYY-MM-DD                -> the signed-in person's own day packet
// GET /api/packet?date=YYYY-MM-DD&name=Full Name  -> one person's packet (editors only)
// GET /api/packet?date=YYYY-MM-DD&all=1           -> a packet for everyone working that day (editors only)
// Everything in it is already readable by any signed-in person (the calendar job, the project plan, the links); it only
// gathers it per person and per day. The "someone else" forms are editors only so a person cannot browse colleagues' days.
app.http('packet', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'packet',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      const q = new URL(request.url).searchParams;
      const date = q.get('date') || '';
      if (!isDay(date)) return { status: 400, jsonBody: { error: 'date must look like 2026-12-16' } };
      const wantAll = q.get('all') === '1', wantName = (q.get('name') || '').trim();
      if (wantAll || wantName) requireEditor(user);

      const dispatch = getContainer('dispatch');
      const state = await W.readState(dispatch);
      const jobs = state.jobs || [];
      const roster = [...new Set((state.workers || []).map((w) => w.name))];
      const dayJobs = jobs.filter((j) => !j.cancelled && jobDay(j.date) === date);

      let names;
      if (wantAll) {
        names = [...new Set(dayJobs.flatMap((j) => W.crewOf(j)))].sort((a, b) => a.localeCompare(b)).slice(0, MAX_PEOPLE);
      } else if (wantName) {
        const hit = roster.find((n) => n.toLowerCase() === wantName.toLowerCase()) || [...new Set(dayJobs.flatMap((j) => W.crewOf(j)))].find((n) => n.toLowerCase() === wantName.toLowerCase());
        if (!hit) return { status: 404, jsonBody: { error: 'No one by that name on the crew' } };
        names = [hit];
      } else {
        // Same rule as My week: the sign-in name must match exactly one roster person, or we show nothing rather than guess.
        const key = normNameKey(user.name);
        const matches = key ? roster.filter((n) => normNameKey(n) === key) : [];
        if (matches.length !== 1) return { jsonBody: { onRoster: false, date, packets: [] } };
        names = [matches[0]];
      }

      // Project plans (newest first) and hand-made Smartsheet links: both already readable by any signed-in person.
      const need = new Set(dayJobs.map((j) => String(j.project || '').trim().toLowerCase()).filter(Boolean));
      const [{ resources: plans }, { resources: linkDocs }, extras] = await Promise.all([
        dispatch.items.query({
          query: 'SELECT c.id, c.project, c.linkedProjects, c.managers, c.leads, c.scope, c.requirements, c.disconnect, c.reconnect, c.maps, c.sheet, c.attachments, c.updatedAt FROM c WHERE STARTSWITH(c.id, @p) ORDER BY c.updatedAt DESC',
          parameters: [{ name: '@p', value: 'plan:' }],
        }).fetchAll(),
        dispatch.items.query({ query: 'SELECT c.jobId, c.sheet FROM c WHERE STARTSWITH(c.id, @p)', parameters: [{ name: '@p', value: 'joblink:' }] }).fetchAll(),
        loadPacketExtras(dispatch, context), // site tips, hazards, guides; never fails the packet
      ]);
      const links = {};
      linkDocs.forEach((r) => { if (r.jobId && r.sheet && r.sheet.id) links[r.jobId] = r.sheet; });
      const out = buildPackets({ jobs, date, names, plans: plans.filter((p) => planNameKeys(p).some((k) => need.has(k))), links, extras });

      // Drive times between back-to-back jobs (cached, budgeted, skipped without a Maps key).
      let travel = { enabled: geo.enabled(), partial: false };
      if (geo.enabled() && out.packets.some((p) => p.jobs.length > 1)) {
        const weekKey = W.weekKeyOf(mondayOf(date));
        const wl = W.buildWorkload({ weekKey, jobs: dayJobs, people: out.packets.map((p) => p.name), entries: [] }); // only this day's jobs, so the lookup budget is not spent on other days
        travel = await geo.annotateTravel(dispatch, wl, new Map(jobs.map((j) => [j.id, j.address || ''])), geo.newBudget({ calls: 24, ms: 6000 })).catch(() => ({ enabled: true, partial: true }));
        out.packets.forEach((p) => attachTravel(p, wl));
      }
      return { jsonBody: { onRoster: true, date, travel, packets: out.packets } };
    } catch (e) {
      return authErrorResponse(e, context);
    }
  },
});
