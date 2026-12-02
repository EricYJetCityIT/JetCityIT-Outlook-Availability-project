// Workload and capacity: how many hours each person is scheduled for, where that clashes with itself or with
// what they said they can't do, and how the crew's total hours compare with the work booked, week by week.
// Used by the Manager view (Workload, Capacity) and the Monday manager digest, so both always agree.
//
// Everything that decides something is a plain function of its inputs (buildWorkload, buildCapacity); the
// readers at the bottom only fetch the inputs from Cosmos.
//
// Hours come from the calendar's Start Time and Duration columns. A job with no usable duration counts as
// DEFAULT_JOB_HOURS and is marked `estimated`; one with no usable start time still counts its hours but can't be
// checked for overlaps or for clashes with unavailable time. Every person on a job (lead or technician) is
// scheduled for its full duration. A job belongs to the day of its date (an overnight job is not split).

const { normNameKey } = require('./nameKey');
const { jobDay } = require('./jobAlerts');
const { readDefaults, defaultsApplyTo, DEFAULT_PK } = require('./availabilityDefaults');
const { readInactiveNames, applyInactive } = require('./crewInactive');

const WINDOW_START = 6;           // the availability grid runs 6 am to 9 pm (START / END in index.html)
const WINDOW_END = 21;
const DEFAULT_JOB_HOURS = 4;
const STANDARD_WEEK_HOURS = 40;   // what a person who hasn't told us anything is assumed to be able to do
const DAY_WARN = 8;               // a day of scheduled work over this is amber, over DAY_HIGH red
const DAY_HIGH = 12;
const WEEK_WARN = 40;             // a week over this is overtime (amber), over WEEK_HIGH red
const WEEK_HIGH = 50;
const THRESHOLDS = { DAY_WARN, DAY_HIGH, WEEK_WARN, WEEK_HIGH, STANDARD_WEEK_HOURS, DEFAULT_JOB_HOURS, WINDOW_START, WINDOW_END };

const round1 = (n) => Math.round(n * 10) / 10;

// "8:00 AM", "3:00PM", "8am", "15:30" -> minutes after midnight; null when there is no usable time.
function parseTimeOfDay(s) {
  const t = String(s == null ? '' : s).trim().toLowerCase();
  let m = /^(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m?\.?/.exec(t);
  if (m) {
    let h = Number(m[1]) % 12;
    if (m[3] === 'p') h += 12;
    const min = m[2] ? Number(m[2]) : 0;
    return h <= 23 && min <= 59 ? h * 60 + min : null;
  }
  m = /^(\d{1,2}):(\d{2})/.exec(t);
  if (m && Number(m[1]) <= 23 && Number(m[2]) <= 59) return Number(m[1]) * 60 + Number(m[2]);
  return null;
}

// "4", "4.5", "4 hrs" -> hours (0 < h <= 24); null otherwise.
function parseHours(s) {
  const m = /(\d+(?:\.\d+)?)/.exec(String(s == null ? '' : s));
  if (!m) return null;
  const h = Number(m[1]);
  return h > 0 && h <= 24 ? h : null;
}

function addDays(day, n) {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const weekDates = (weekKey) => {
  const mon = String(weekKey).replace(/^wk:/, '');
  return Array.from({ length: 7 }, (_, i) => addDays(mon, i));
};
const weekKeyOf = (monDay) => `wk:${monDay}`;
// A real Monday written as wk:YYYY-MM-DD (the weeks are keyed by their Monday), not just something shaped like a date.
const WEEK_RE = /^wk:\d{4}-\d{2}-\d{2}$/;
function isWeekKey(week) {
  if (!WEEK_RE.test(week)) return false;
  const day = week.slice(3), d = new Date(`${day}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === day && d.getUTCDay() === 1;
}


const crewOf = (job) => [...new Set([...(job.lead || []), ...(job.technicians || [])].map((n) => String(n || '').trim()).filter(Boolean))];

// Which availability entry belongs to a roster name: an exact name first, else the first-name + initial key.
function entryFinder(entries) {
  const exact = new Map(), byKey = new Map();
  (entries || []).forEach((e) => {
    exact.set(String(e.name || '').trim().toLowerCase(), e);
    const k = normNameKey(e.name);
    if (k) byKey.set(k, byKey.has(k) ? null : e); // two different people with one key: don't guess
  });
  return (name) => exact.get(String(name).trim().toLowerCase()) || byKey.get(normNameKey(name)) || null;
}

const slotSet = (entry, dayIdx) => new Set(((entry && entry.slots && entry.slots[dayIdx]) || []).filter((n) => Number.isInteger(n)));

// ---------------------------------------------------------------------------------------------------------
// One week for everyone.
//   jobs:      the calendar's jobs (any dates)
//   people:    active roster names
//   entries:   availability entries for this week [{ name, slots:[7 arrays of unavailable slot numbers], fromDefault? }]
//   logs:      job-day records [{ name, date, checkIn, checkOut }] (optional; adds actual hours)
function buildWorkload({ weekKey, jobs, people, entries, logs }) {
  const dates = weekDates(weekKey);
  const dayIdx = new Map(dates.map((d, i) => [d, i]));
  const findEntry = entryFinder(entries);
  const techs = new Map(people.map((name) => [name, {
    name, jobCount: 0, totalHours: 0, actualHours: 0, daysWorked: 0, availableHours: null, submitted: false, fromDefault: false,
    days: dates.map((date) => ({ date, hours: 0, actualHours: 0, jobs: [], overlaps: [], unavailableClash: [] })), flags: [],
  }]));

  const weekJobs = (jobs || []).filter((j) => !j.cancelled && dayIdx.has(jobDay(j.date)));
  for (const j of weekJobs) {
    const i = dayIdx.get(jobDay(j.date));
    const dur = parseHours(j.duration);
    const hours = dur == null ? DEFAULT_JOB_HOURS : dur;
    const start = parseTimeOfDay(j.startTime);
    for (const name of crewOf(j)) {
      const t = techs.get(name);
      if (!t) continue; // someone not on the active roster (inactive, or a name that isn't one of the crew)
      const d = t.days[i];
      d.jobs.push({ id: j.id, project: j.project || '', startTime: j.startTime || '', start, end: start == null ? null : start + Math.round(hours * 60), hours, estimated: dur == null, lead: (j.lead || []).includes(name) });
      d.hours += hours;
    }
  }

  for (const t of techs.values()) {
    const entry = findEntry(t.name);
    t.submitted = !!entry;
    t.fromDefault = !!(entry && entry.fromDefault);
    let avail = 0;
    t.days.forEach((d, i) => {
      d.hours = round1(d.hours);
      const unavail = slotSet(entry, i);
      if (entry) {
        const inWindow = [...unavail].filter((s) => s >= WINDOW_START * 2 && s < WINDOW_END * 2).length;
        d.availableHours = (WINDOW_END - WINDOW_START) - inWindow * 0.5;
        avail += d.availableHours;
      } else d.availableHours = null;
      // overlaps between two of this person's jobs on one day
      const timed = d.jobs.filter((x) => x.start != null).sort((a, b) => a.start - b.start);
      for (let k = 1; k < timed.length; k++) if (timed[k].start < Math.max(...timed.slice(0, k).map((x) => x.end))) d.overlaps.push([timed[k - 1].id, timed[k].id]);
      // jobs that run into time they marked unavailable
      if (entry) d.jobs.forEach((x) => { if (x.start != null) for (const s of unavail) if (x.start < (s + 1) * 30 && x.end > s * 30) { d.unavailableClash.push(x.id); break; } });
      t.jobCount += d.jobs.length;
      if (d.jobs.length) t.daysWorked++;
    });
    t.totalHours = round1(t.days.reduce((n, d) => n + d.hours, 0));
    t.availableHours = entry ? round1(avail) : null;
  }

  for (const l of logs || []) {
    const i = dayIdx.get(String(l.date || '').slice(0, 10));
    const t = [...techs.values()].find((x) => x.name === l.name || normNameKey(x.name) === normNameKey(l.name));
    const ms = Date.parse(l.checkOut) - Date.parse(l.checkIn);
    if (i == null || !t || !(ms > 0)) continue;
    t.days[i].actualHours += ms / 3600000;
  }

  for (const t of techs.values()) {
    t.days.forEach((d) => { d.actualHours = round1(d.actualHours); });
    t.actualHours = round1(t.days.reduce((n, d) => n + d.actualHours, 0));
    const flag = (kind, label, day) => t.flags.push({ kind, label, day: day == null ? null : dates[day] });
    if (t.totalHours > WEEK_HIGH) flag('overtime-high', `${t.totalHours} h this week`);
    else if (t.totalHours > WEEK_WARN) flag('overtime', `${t.totalHours} h this week`);
    t.days.forEach((d, i) => {
      const dn = new Date(`${d.date}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
      if (d.hours > DAY_HIGH) flag('long-day-high', `${dn}: ${d.hours} h`, i);
      else if (d.hours > DAY_WARN) flag('long-day', `${dn}: ${d.hours} h`, i);
      if (d.overlaps.length) flag('double-booked', `${dn}: two jobs overlap`, i);
      if (d.unavailableClash.length) flag('unavailable', `${dn}: booked into time marked unavailable`, i);
    });
    if (!t.submitted && t.jobCount) flag('no-availability', 'Availability not submitted');
  }

  const list = [...techs.values()].sort((a, b) => b.totalHours - a.totalHours || a.name.localeCompare(b.name));
  const count = (kinds) => list.filter((t) => t.flags.some((f) => kinds.includes(f.kind))).length;
  return {
    weekKey, dates, thresholds: THRESHOLDS, techs: list,
    summary: {
      jobs: weekJobs.length, totalHours: round1(list.reduce((n, t) => n + t.totalHours, 0)), actualHours: round1(list.reduce((n, t) => n + t.actualHours, 0)),
      overtime: count(['overtime', 'overtime-high']), doubleBooked: count(['double-booked']), unavailableClashes: count(['unavailable']), noAvailability: list.filter((t) => !t.submitted && t.jobCount).length,
    },
  };
}

// ---------------------------------------------------------------------------------------------------------
// Several weeks ahead: demand (booked work, including crew spots still to fill) against what the crew can do.
//   weeks: [{ weekKey, entries }]   availability entries per week (people who have told us something)
// A person's capacity is the smaller of their standard week and the hours they left open; someone who hasn't
// told us anything counts as a standard week, and is counted in `assumed` so the figure can be read honestly.
function buildCapacity({ jobs, people, weeks }) {
  return weeks.map(({ weekKey, entries }) => {
    const dates = weekDates(weekKey);
    const findEntry = entryFinder(entries);
    const set = new Set(dates);
    const weekJobs = (jobs || []).filter((j) => !j.cancelled && set.has(jobDay(j.date)));
    let scheduled = 0, unfilled = 0, unfilledSlots = 0, unstaffedJobs = 0;
    const needing = [];
    for (const j of weekJobs) {
      const hours = parseHours(j.duration) == null ? DEFAULT_JOB_HOURS : parseHours(j.duration);
      const assigned = crewOf(j).filter((n) => people.includes(n)).length;
      scheduled += hours * assigned;
      const want = Number(j.crewSize) > 0 ? Number(j.crewSize) : 0;
      if (want > assigned) {
        unfilled += hours * (want - assigned); unfilledSlots += want - assigned;
        needing.push({ id: j.id, project: j.project || '', date: j.date, startTime: j.startTime || '', need: want - assigned });
      }
      if (!assigned) unstaffedJobs++;
    }
    let capacity = 0, assumed = 0, away = 0;
    for (const name of people) {
      const entry = findEntry(name);
      if (!entry) { capacity += STANDARD_WEEK_HOURS; assumed++; continue; }
      let open = 0;
      dates.forEach((_, i) => { open += (WINDOW_END - WINDOW_START) - [...slotSet(entry, i)].filter((s) => s >= WINDOW_START * 2 && s < WINDOW_END * 2).length * 0.5; });
      const cap = Math.min(STANDARD_WEEK_HOURS, open);
      if (cap <= 0) away++;
      capacity += cap;
    }
    const demand = scheduled + unfilled;
    const utilization = capacity > 0 ? demand / capacity : (demand > 0 ? Infinity : 0);
    return {
      weekKey, monday: dates[0], jobs: weekJobs.length, scheduledHours: round1(scheduled), unfilledHours: round1(unfilled), unfilledSlots, unstaffedJobs,
      demandHours: round1(demand), capacityHours: round1(capacity), slackHours: round1(capacity - demand),
      utilization: Number.isFinite(utilization) ? Math.round(utilization * 100) / 100 : null,
      status: demand > capacity ? 'over' : (capacity > 0 && demand / capacity >= 0.9 ? 'tight' : 'ok'),
      techs: people.length, assumedTechs: assumed, awayTechs: away, needing: needing.slice(0, 12), needingJobs: needing.length,
    };
  });
}

// ---------------------------------------------------------------------------------------------------------
// Readers

async function readState(container) {
  try { return (await container.item('state', 'state').read()).resource || { jobs: [], workers: [] }; }
  catch (e) { if (e.code === 404) return { jobs: [], workers: [] }; throw e; }
}
async function activePeople(container, state) {
  return applyInactive(state.workers || [], await readInactiveNames(container)).filter((w) => w.active).map((w) => w.name);
}
// A week's availability entries, with each person's standing default laid over the weeks they haven't saved.
async function readWeekEntries(availContainer, weekKey, defaults) {
  const { resources } = await availContainer.items
    .query({ query: 'SELECT c.name, c.slots FROM c WHERE c.weekKey = @wk', parameters: [{ name: '@wk', value: weekKey }] })
    .fetchAll();
  const entries = resources.map((r) => ({ name: r.name, slots: r.slots }));
  if (defaultsApplyTo(weekKey)) {
    const have = new Set(entries.map((e) => String(e.name).trim().toLowerCase()));
    (defaults || []).forEach((d) => { if (!have.has(String(d.name).trim().toLowerCase())) entries.push({ name: d.name, slots: d.slots, fromDefault: true }); });
  }
  return entries;
}
// Job-day records whose job date falls in [fromDay, toDay].
async function readLogs(container, fromDay, toDay) {
  const { resources } = await container.items
    .query({ query: 'SELECT c.name, c.date, c.checkIn, c.checkOut FROM c WHERE STARTSWITH(c.id, @p) AND IS_DEFINED(c.checkOut)', parameters: [{ name: '@p', value: 'jobday:' }] })
    .fetchAll();
  return resources.filter((r) => { const d = jobDay(r.date); return d && d >= fromDay && d <= toDay; }).map((r) => ({ name: r.name, date: jobDay(r.date), checkIn: r.checkIn, checkOut: r.checkOut }));
}

module.exports = {
  THRESHOLDS, parseTimeOfDay, parseHours, addDays, weekDates, weekKeyOf, isWeekKey, crewOf,
  buildWorkload, buildCapacity, readState, activePeople, readWeekEntries, readLogs, readDefaults, DEFAULT_PK,
};
