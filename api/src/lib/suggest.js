// "Who should I put on this job?" For one job, rank every active person who isn't already on it by what adding them would
// do to their week, using the same numbers the Workload page and the overtime warning use (lib/workload.js, lib/geo.js).
//   good     free at that time, nothing new to flag
//   caution  possible, but it means overtime / a long day / a tight drive
//   avoid    marked unavailable then, already booked then, or a drive that won't fit
// Within a rating the people with the lightest week come first, so the work is spread out. Pure functions plus one
// async wrapper (suggest) that adds drive times for the best few.
const W = require('./workload');
const { jobDay } = require('./jobAlerts');
const { normNameKey } = require('./nameKey');
const geo = require('./geo');
const { mondayOf, newIssues } = require('./assignCheck');

const AVOID = new Set(['unavailable', 'double-booked', 'late-travel', 'overtime-high', 'long-day-high']);
const CAUTION = new Set(['overtime', 'long-day', 'tight-travel', 'same-day']);
const RATING_RANK = { good: 0, caution: 1, avoid: 2 };
const TRAVEL_TOP = 8; // drive times are looked up for this many of the best candidates only

const rate = (issues) => (issues.some((i) => AVOID.has(i.kind)) ? 'avoid' : (issues.some((i) => CAUTION.has(i.kind)) ? 'caution' : 'good'));
const sortKey = (a, b) => (RATING_RANK[a.rating] - RATING_RANK[b.rating]) || (a.weekHoursAfter - b.weekHoursAfter) || (a.dayHoursAfter - b.dayHoursAfter) || (Number(b.submitted) - Number(a.submitted)) || a.name.localeCompare(b.name);

function note(c) {
  const parts = [];
  if (c.rating === 'good') parts.push(c.noTime ? 'No start time set, so clashes can\'t be checked' : (c.submitted ? 'Free then' : 'Free as far as we can tell'));
  if (c.issues.length) parts.push(c.issues.map((i) => i.label).join('; '));
  parts.push(`${c.weekHoursBefore} → ${c.weekHoursAfter} h this week`);
  if (!c.submitted) parts.push('hasn\'t submitted availability');
  return parts.join(' · ');
}

// jobs, the job id, active people, and this week's availability entries -> candidates (best first) or null
function rank({ jobs, jobId, people, entries }) {
  const job = (jobs || []).find((j) => j.id === jobId);
  if (!job || job.cancelled) return null;
  const day = jobDay(job.date);
  if (!day) return null;
  const weekKey = W.weekKeyOf(mondayOf(day));
  const idx = W.weekDates(weekKey).indexOf(day);
  const onJob = new Set(W.crewOf(job).map((n) => normNameKey(n)));
  const need = job.crewSize ? Math.max(0, job.crewSize - W.crewOf(job).length) : null;
  const noTime = W.parseTimeOfDay(job.startTime) == null; // without a start time the workload can't see overlaps or unavailable time
  const out = [];
  for (const name of people) {
    if (onJob.has(normNameKey(name))) continue;
    const proposed = { ...job, technicians: [...(job.technicians || []), name] };
    const withJob = W.buildWorkload({ weekKey, jobs: jobs.map((j) => (j.id === jobId ? proposed : j)), people: [name], entries });
    const base = W.buildWorkload({ weekKey, jobs, people: [name], entries });
    const t = withJob.techs[0], b = base.techs[0];
    if (!t || !b) continue;
    const issues = newIssues(b, t, idx, jobId);
    if (noTime) {
      // Check the day by hand instead: wholly unavailable, or already on another job that day.
      if (b.days[idx].availableHours === 0) issues.push({ kind: 'unavailable', label: 'Marked unavailable all day' });
      else if (b.days[idx].jobs.length) issues.push({ kind: 'same-day', label: `Already on ${b.days[idx].jobs.length === 1 ? 'a job' : b.days[idx].jobs.length + ' jobs'} that day` });
    }
    const c = {
      name, rating: rate(issues), issues, submitted: t.submitted, noTime,
      dayHoursBefore: b.days[idx].hours, dayHoursAfter: t.days[idx].hours, weekHoursBefore: b.totalHours, weekHoursAfter: t.totalHours,
      _after: withJob,
    };
    out.push(c);
  }
  out.sort(sortKey);
  return { weekKey, day, need, candidates: out, job };
}

// Adds drive times (for the best few) and returns what the page needs.
async function suggest({ dispatch, avail, jobId }) {
  const state = await W.readState(dispatch);
  const jobs = state.jobs || [];
  const people = await W.activePeople(dispatch, state);
  const job = jobs.find((j) => j.id === jobId);
  const day = job && jobDay(job.date);
  if (!job || !day) return { found: false, suggestions: [] };
  const weekKey = W.weekKeyOf(mondayOf(day));
  const defaults = await W.readDefaults(avail);
  const entries = await W.readWeekEntries(avail, weekKey, defaults);
  const r = rank({ jobs, jobId, people, entries });
  if (!r) return { found: true, suggestions: [] };
  const travel = { enabled: geo.enabled(), partial: false };
  if (geo.enabled()) {
    const addr = new Map(jobs.map((j) => [j.id, j.address || '']));
    const budget = geo.newBudget({ calls: 24, ms: 6000 });
    for (const c of r.candidates.filter((x) => x.rating !== 'avoid').slice(0, TRAVEL_TOP)) {
      const m = await geo.annotateTravel(dispatch, c._after, addr, budget).catch(() => ({ enabled: true, partial: true }));
      if (m.partial) travel.partial = true;
      for (const d of (c._after.techs[0] && c._after.techs[0].days) || []) for (const tr of d.travel || []) {
        if (tr.status === 'ok' || (tr.from !== jobId && tr.to !== jobId)) continue;
        const dn = new Date(`${d.date}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
        c.issues.push({ kind: tr.status === 'late' ? 'late-travel' : 'tight-travel', label: `${dn}: ${tr.driveMin} min drive from ${tr.fromProject || 'one job'} to ${tr.toProject || 'the next'}, ${Math.max(0, tr.gapMin)} min between them` });
      }
      c.rating = rate(c.issues);
    }
    r.candidates.sort(sortKey);
  }
  return {
    found: true, weekKey: r.weekKey, need: r.need, travel,
    suggestions: r.candidates.map((c) => ({ name: c.name, rating: c.rating, note: note(c), issues: c.issues, dayHoursAfter: c.dayHoursAfter, weekHoursBefore: c.weekHoursBefore, weekHoursAfter: c.weekHoursAfter, submitted: c.submitted })),
  };
}

module.exports = { rank, suggest, rate, note };
