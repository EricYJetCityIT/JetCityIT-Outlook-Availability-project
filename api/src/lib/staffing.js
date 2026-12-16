// Project staffing plan: "I need N people for these days. Who is free, and where are we short?"
// For each active person and each working day of the range it asks what a full day of work (start time + hours per
// day, default 8:00 AM for 8 h) would do to them, using the same numbers the Workload page and Suggested crew use
// (lib/workload.js). Read-only: it never changes a job.
//   good     free, nothing new to flag
//   caution  possible, but it means a long day or work that day with no start time to check against
//   avoid    marked unavailable then, or it overlaps a job they already have
// A person's week can also go into overtime; that is reported once per week on the person (weekNotes), not on every day.
//
// If a project name is given, jobs already on the calendar for that project inside the range are treated as the thing
// being planned: they are taken out of everyone's baseline (so they don't count against themselves), and the people on
// them are marked "already on this project" so the plan can keep the same people.
const W = require('./workload');
const { jobDay } = require('./jobAlerts');
const { mondayOf } = require('./assignCheck');
const { normNameKey } = require('./nameKey');

const MAX_DAYS = 31;
const MAX_NEED = 40;
const DEFAULT_START = '8:00 AM';
const DEFAULT_HOURS = 8;
const RANK = { good: 0, caution: 1, avoid: 2 };

const isDay = (s) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s))) return false;
  const d = new Date(`${s}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};
const dow = (day) => new Date(`${day}T12:00:00Z`).getUTCDay(); // 0 = Sunday
const dayName = (day) => new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
const projKey = (p) => String(p || '').trim().toLowerCase();

// Checks the request and turns it into { need, days, startTime, hours, project }, or { error }.
function parseRequest(body) {
  const b = body && typeof body === 'object' ? body : {};
  const need = Number(b.need);
  if (!Number.isInteger(need) || need < 1 || need > MAX_NEED) return { error: `How many people: a whole number from 1 to ${MAX_NEED}` };
  if (!isDay(b.startDate) || !isDay(b.endDate)) return { error: 'Send startDate and endDate as YYYY-MM-DD' };
  if (b.endDate < b.startDate) return { error: 'The last day is before the first day' };
  const span = (new Date(`${b.endDate}T12:00:00Z`) - new Date(`${b.startDate}T12:00:00Z`)) / 86400000 + 1;
  if (span > MAX_DAYS) return { error: `Pick at most ${MAX_DAYS} days at a time` };
  const startTime = b.startTime == null || String(b.startTime).trim() === '' ? DEFAULT_START : String(b.startTime).trim().slice(0, 20);
  if (W.parseTimeOfDay(startTime) == null) return { error: 'Start time should look like 8:00 AM' };
  const hours = b.hours == null || b.hours === '' ? DEFAULT_HOURS : Number(b.hours);
  if (!Number.isFinite(hours) || hours < 1 || hours > 16) return { error: 'Hours per day: a number from 1 to 16' };
  const hoursRounded = Math.round(hours * 2) / 2; // what the plan really uses; the midnight check must use the same number
  if (W.parseTimeOfDay(startTime) + Math.round(hoursRounded * 60) > 24 * 60) return { error: 'That start time plus the hours runs past midnight' };
  const weekdaysOnly = b.weekdaysOnly !== false;
  const days = [];
  for (let i = 0; i < span; i++) {
    const d = W.addDays(b.startDate, i);
    if (weekdaysOnly && (dow(d) === 0 || dow(d) === 6)) continue;
    days.push(d);
  }
  if (!days.length) return { error: 'That range has no working days (weekends are skipped)' };
  const project = String(b.project == null ? '' : b.project).replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 200);
  return { need, days, startTime, hours: hoursRounded, project, weekdaysOnly };
}

// The weeks the days fall in (Monday keys), in order.
const weeksOf = (days) => [...new Set(days.map((d) => W.weekKeyOf(mondayOf(d))))];

// jobs, active people, the days, and availability entries per week -> the plan. Pure.
function buildStaffing({ jobs, people, days, need, startTime, hours, project, entriesByWeek }) {
  const key = projKey(project);
  const inRange = new Set(days);
  // Work already on the calendar for this project, inside the range: it is the plan, not competition for it.
  const isPlanned = (j) => key && projKey(j.project) === key && inRange.has(jobDay(j.date));
  const baseJobs = (jobs || []).filter((j) => !isPlanned(j));
  const onProject = new Map(); // normalized name -> Set(days)
  (jobs || []).filter((j) => !j.cancelled && isPlanned(j)).forEach((j) => W.crewOf(j).forEach((n) => {
    const k = normNameKey(n);
    if (!onProject.has(k)) onProject.set(k, new Set());
    onProject.get(k).add(jobDay(j.date));
  }));

  const out = people.map((name) => ({
    name, cells: new Array(days.length), submitted: true, missingWeeks: 0, fromDefault: false, loadHours: 0, weekNotes: [],
    onProjectDays: (onProject.get(normNameKey(name)) || new Set()).size,
  }));
  const hyp = (name, d) => ({ id: `plan-${d}`, date: d, project: 'This project', startTime, duration: String(hours), crewSize: 1, lead: [], technicians: [name], cancelled: false, status: '' });

  for (const weekKey of weeksOf(days)) {
    const dates = W.weekDates(weekKey);
    const wkDays = days.filter((d) => dates.includes(d));
    const entries = (entriesByWeek && entriesByWeek[weekKey]) || [];
    for (const p of out) {
      const base = W.buildWorkload({ weekKey, jobs: baseJobs, people: [p.name], entries }).techs[0];
      const withIt = W.buildWorkload({ weekKey, jobs: baseJobs.concat(wkDays.map((d) => hyp(p.name, d))), people: [p.name], entries }).techs[0];
      if (!base || !withIt) continue;
      if (!base.submitted) { p.submitted = false; p.missingWeeks++; } // no availability for this week: counted as free, but said so
      p.fromDefault = p.fromDefault || base.fromDefault;
      for (const d of wkDays) {
        const idx = dates.indexOf(d), id = `plan-${d}`;
        const t = withIt.days[idx], b = base.days[idx];
        const issues = [];
        if ((t.unavailableClash || []).includes(id)) issues.push({ kind: 'unavailable', label: 'Marked unavailable in that time' });
        if ((t.overlaps || []).some((pair) => pair.includes(id))) issues.push({ kind: 'double-booked', label: `Already on another job then${b.jobs.length ? ` (${b.jobs.map((x) => x.project || 'a job').slice(0, 2).join(', ')})` : ''}` });
        if (t.hours > W.THRESHOLDS.DAY_HIGH) issues.push({ kind: 'long-day-high', label: `${t.hours} h that day` });
        else if (t.hours > W.THRESHOLDS.DAY_WARN) issues.push({ kind: 'long-day', label: `${t.hours} h that day` });
        if (b.jobs.some((x) => x.start == null) && !issues.some((i) => i.kind === 'double-booked')) issues.push({ kind: 'same-day', label: 'On a job with no start time, so a clash can\'t be checked' });
        const rating = issues.some((i) => i.kind === 'unavailable' || i.kind === 'double-booked') ? 'avoid' : (issues.length ? 'caution' : 'good');
        p.cells[days.indexOf(d)] = { date: d, rating, issues, bookedHours: b.hours, jobs: b.jobs.slice(0, 3).map((x) => ({ project: x.project, startTime: x.startTime })) };
        p.loadHours += b.hours;
      }
      if (withIt.totalHours > W.THRESHOLDS.WEEK_WARN) {
        p.weekNotes.push({ weekKey, level: withIt.totalHours > W.THRESHOLDS.WEEK_HIGH ? 'high' : 'warn', label: `${withIt.totalHours} h in the week of ${weekKey.slice(3)}` });
      }
    }
  }

  for (const p of out) {
    p.loadHours = Math.round(p.loadHours * 10) / 10;
    const ratings = p.cells.map((c) => (c ? c.rating : 'avoid'));
    p.freeDays = ratings.filter((r) => r === 'good').length;
    p.availableDays = ratings.filter((r) => r !== 'avoid').length;
    p.tier = p.availableDays === 0 ? 3 : (p.availableDays < days.length ? 2 : (p.freeDays === days.length && !p.weekNotes.length ? 0 : 1));
  }
  const order = (a, b) => (a.tier - b.tier) || (b.onProjectDays - a.onProjectDays) || (a.loadHours - b.loadHours) || (Number(b.submitted) - Number(a.submitted)) || a.name.localeCompare(b.name);
  out.sort(order);

  const coverage = days.map((d, i) => {
    const r = out.map((p) => (p.cells[i] ? p.cells[i].rating : 'avoid'));
    const good = r.filter((x) => x === 'good').length, caution = r.filter((x) => x === 'caution').length;
    return { date: d, good, caution, avoid: r.length - good - caution, available: good + caution, short: Math.max(0, need - (good + caution)) };
  });

  // The crew to ask for: the best `need` people who can do at least some of the days (never someone free on none).
  const team = out.filter((p) => p.tier < 3).slice(0, need);
  const teamSet = new Set(team.map((p) => p.name));
  const shortDays = [];
  days.forEach((d, i) => {
    const have = team.filter((p) => p.cells[i] && p.cells[i].rating !== 'avoid').length;
    if (have >= need) return;
    const fillers = out.filter((p) => !teamSet.has(p.name) && p.cells[i] && p.cells[i].rating !== 'avoid').slice(0, 6).map((p) => p.name);
    shortDays.push({ date: d, have, need, fillers });
  });
  return {
    need, weeks: weeksOf(days).length, days: days.map((d) => ({ date: d, dow: dayName(d) })), startTime, hours, project: project || '',
    people: out.map((p) => ({ name: p.name, tier: p.tier, freeDays: p.freeDays, availableDays: p.availableDays, onProjectDays: p.onProjectDays, loadHours: p.loadHours, submitted: p.submitted, missingWeeks: p.missingWeeks, fromDefault: p.fromDefault, weekNotes: p.weekNotes, cells: p.cells })),
    coverage,
    summary: {
      people: out.length, wholeStretch: out.filter((p) => p.tier <= 1).length, perfect: out.filter((p) => p.tier === 0).length,
      partial: out.filter((p) => p.tier === 2).length, none: out.filter((p) => p.tier === 3).length,
      enough: out.filter((p) => p.tier <= 1).length >= need, shortDays: coverage.filter((c) => c.short > 0).length,
      notSubmitted: out.filter((p) => !p.submitted).length, plannedJobs: key ? (jobs || []).filter((j) => !j.cancelled && isPlanned(j)).length : 0,
    },
    team: { names: team.map((p) => p.name), unfilled: Math.max(0, need - team.length), shortDays },
  };
}

// Async wrapper: reads the roster, the jobs and each week's availability once, then builds the plan.
async function planStaffing({ dispatch, avail, request }) {
  const state = await W.readState(dispatch);
  const people = await W.activePeople(dispatch, state);
  const defaults = await W.readDefaults(avail);
  const entriesByWeek = {};
  await Promise.all(weeksOf(request.days).map(async (wk) => { entriesByWeek[wk] = await W.readWeekEntries(avail, wk, defaults); }));
  return buildStaffing({ jobs: state.jobs || [], people, days: request.days, need: request.need, startTime: request.startTime, hours: request.hours, project: request.project, entriesByWeek });
}

module.exports = { parseRequest, buildStaffing, planStaffing, MAX_DAYS, MAX_NEED };
