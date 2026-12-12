// The overtime early warning: "what would this assignment do to these people's week?" Run by a manager BEFORE the
// crew change is saved. It compares each newly added person's week with and without the job, using the same numbers
// the Workload page shows (lib/workload.js), and reports only what the change itself causes: new overtime, a
// longer day, a double booking, a clash with time they marked unavailable, or a drive that does not fit.
const W = require('./workload');
const { jobDay } = require('./jobAlerts');
const geo = require('./geo');
const { normNameKey } = require('./nameKey');

const mondayOf = (day) => {
  const dow = new Date(`${day}T12:00:00Z`).getUTCDay();
  return W.addDays(day, dow === 0 ? -6 : 1 - dow);
};
const clean = (list) => [...new Set((Array.isArray(list) ? list : []).map((n) => String(n == null ? '' : n).trim()).filter(Boolean))].slice(0, 40);
const crewKeys = (job) => new Set(W.crewOf(job).map((n) => normNameKey(n)));

// What adding THIS job newly causes for one person: flags that weren't there before, plus any overlap or unavailable-time
// clash that involves this very job (a day that was already flagged keeps the same label, so the label alone can't show it).
function newIssues(b, t, idx, jobId) {
  const seen = new Set(((b && b.flags) || []).map((f) => `${f.kind}|${f.label}`));
  const issues = t.flags.filter((f) => f.kind !== 'no-availability' && !seen.has(`${f.kind}|${f.label}`)).map((f) => ({ kind: f.kind, label: f.label }));
  const d = t.days[idx];
  const dn = new Date(`${d.date}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
  if ((d.overlaps || []).some((p) => p.includes(jobId)) && !issues.some((i) => i.kind === 'double-booked')) issues.push({ kind: 'double-booked', label: `${dn}: this job overlaps another one` });
  if ((d.unavailableClash || []).includes(jobId) && !issues.some((i) => i.kind === 'unavailable')) issues.push({ kind: 'unavailable', label: `${dn}: this job is in time marked unavailable` });
  return issues;
}

// Pure part: given the jobs as they are and with the proposed crew, which of the added people would have new problems?
//   state jobs, the job id, the proposed lead/technicians, active people, this week's availability entries
// -> { week, added:[names], warnings:[{ name, issues:[{kind,label}], dayHours, weekHours }], after } (after = the workload, for travel)
function compare({ jobs, jobId, lead, technicians, people, entries }) {
  const job = (jobs || []).find((j) => j.id === jobId);
  if (!job || job.cancelled) return null;
  const day = jobDay(job.date);
  if (!day) return null;
  const weekKey = W.weekKeyOf(mondayOf(day));
  const proposed = { ...job, lead: clean(lead), technicians: clean(technicians) };
  const had = crewKeys(job);
  const added = W.crewOf(proposed).filter((n) => !had.has(normNameKey(n)));
  const roster = added.filter((n) => people.includes(n));
  if (!roster.length) return { weekKey, day, added, warnings: [], after: null, proposed };
  const withJob = (list) => W.buildWorkload({ weekKey, jobs: list, people: roster, entries, logs: [] });
  const before = withJob(jobs), after = withJob(jobs.map((j) => (j.id === jobId ? proposed : j)));
  const idx = W.weekDates(weekKey).indexOf(day);
  const warnings = [];
  for (const t of after.techs) {
    const b = before.techs.find((x) => x.name === t.name);
    const issues = newIssues(b, t, idx, jobId);
    if (issues.length) warnings.push({ name: t.name, issues, dayHours: t.days[idx].hours, weekHours: t.totalHours });
  }
  return { weekKey, day, added, warnings, after, proposed };
}

// Whole check, with the drive-time part: adds travel problems that involve THIS job for the added people.
async function checkAssignment({ dispatch, avail, jobId, lead, technicians }) {
  const state = await W.readState(dispatch);
  const jobs = state.jobs || [];
  const people = await W.activePeople(dispatch, state);
  const job = jobs.find((j) => j.id === jobId);
  if (!job) return { found: false, warnings: [] };
  const day = jobDay(job.date);
  if (!day) return { found: true, warnings: [] };
  const weekKey = W.weekKeyOf(mondayOf(day));
  const defaults = await W.readDefaults(avail);
  const entries = await W.readWeekEntries(avail, weekKey, defaults);
  const r = compare({ jobs, jobId, lead, technicians, people, entries });
  if (!r) return { found: true, warnings: [] };
  const out = { found: true, weekKey: r.weekKey, thresholds: W.THRESHOLDS, travel: { enabled: geo.enabled(), partial: false }, warnings: r.warnings.map((w) => ({ ...w, issues: w.issues.slice() })) };
  if (r.after && geo.enabled()) {
    const addr = new Map(jobs.map((j) => [j.id, j.address || '']));
    const travel = await geo.annotateTravel(dispatch, r.after, addr, geo.newBudget({ calls: 20, ms: 6000 })).catch(() => ({ enabled: true, partial: true }));
    out.travel = travel;
    for (const t of r.after.techs) t.days.forEach((d) => (d.travel || []).forEach((tr) => {
      if (tr.status === 'ok' || (tr.from !== jobId && tr.to !== jobId)) return;
      const label = `${new Date(`${d.date}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' })}: ${tr.driveMin} min drive from ${tr.fromProject || 'one job'} to ${tr.toProject || 'the next'}, ${Math.max(0, tr.gapMin)} min between them`;
      let w = out.warnings.find((x) => x.name === t.name);
      if (!w) { w = { name: t.name, issues: [], dayHours: d.hours, weekHours: t.totalHours }; out.warnings.push(w); }
      w.issues.push({ kind: tr.status === 'late' ? 'late-travel' : 'tight-travel', label });
    }));
  }
  return out;
}

module.exports = { compare, checkAssignment, mondayOf, newIssues };
