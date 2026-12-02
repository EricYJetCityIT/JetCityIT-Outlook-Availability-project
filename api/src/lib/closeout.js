// Job closeout: for every recent job, what is still open before it can be called finished. One row per job with
// five checks, built from the calendar's jobs and the crew's job-day records:
//   times     everyone on the crew checked in and out            (needed)
//   report    the daily report has been received                 (needed)
//   status    the job's Smartsheet Status is Complete            (needed)
//   photos    someone added photos to the job                    (recommended)
//   materials someone noted materials used                       (recommended)
// A manager can SKIP any check on a job (no photos were needed, no materials were used...). A skipped check counts as
// satisfied, is reported separately (`skipped`) so it can be shown and undone, and is stored per job (see readSkips).
// A job is `done` when the three needed checks pass or are skipped. Plain functions over their inputs, like lib/workload.js.
const { normNameKey } = require('./nameKey');
const { jobDay, pacificToday, dayLabel } = require('./jobAlerts');

const crewOf = (job) => [...new Set([...(job.lead || []), ...(job.technicians || [])].map((n) => String(n || '').trim()).filter(Boolean))];
const addDays = (day, n) => { const d = new Date(`${day}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

// jobs:  the calendar's jobs
// days:  job-day records [{ jobId, name, checkIn, checkOut, materials, photos }]
// skips: { [jobId]: { times?: true, report?: true, status?: true, photos?: true, materials?: true } }
// today: 'YYYY-MM-DD' in Pacific time; lookback: how many days back to list (jobs on `today` itself are included only once someone checked out)
const CHECKS = ['times', 'report', 'status', 'photos', 'materials'];
function buildCloseout({ jobs, days, skips = {}, today = pacificToday(), lookback = 14 }) {
  const byJob = new Map();
  for (const d of days || []) { if (!byJob.has(d.jobId)) byJob.set(d.jobId, []); byJob.get(d.jobId).push(d); }
  const from = addDays(today, -lookback);
  const rows = [];
  for (const j of jobs || []) {
    if (j.cancelled) continue;
    const day = jobDay(j.date);
    if (!day || day < from || day > today) continue;
    const logs = (byJob.get(j.id) || []).filter((l) => !l.date || l.date === day); // a record from before a reschedule isn't this day's
    const crew = crewOf(j);
    const logOf = (name) => logs.find((l) => normNameKey(l.name) === normNameKey(name));
    const crewLog = crew.map((name) => { const l = logOf(name); return { name, checkIn: (l && l.checkIn) || null, checkOut: (l && l.checkOut) || null }; });
    if (day === today && !(crew.length && crewLog.every((c) => c.checkOut))) continue; // still happening (or not started): not a closeout yet
    const checks = {
      times: crew.length > 0 && crewLog.every((c) => c.checkIn && c.checkOut),
      report: !!j.reportReceived,
      status: j.status === 'Complete',
      photos: logs.some((l) => l.photos > 0) || (j.attachments || []).length > 0,
      materials: logs.some((l) => String(l.materials || '').trim()),
    };
    // A skip was made for one date of the job. If the job has since moved, the old skip no longer applies.
    const sk0 = (skips && skips[j.id]) || {};
    const sk = sk0.date && sk0.date !== day ? {} : sk0;
    const skipped = Object.fromEntries(CHECKS.map((k) => [k, !!sk[k]]));
    // the crew can mark their own photos / materials step "not needed" on the job-day checklist
    const crewSkipped = { photos: logs.some((l) => l.photosSkipped), materials: logs.some((l) => l.materialsSkipped) };
    const ok = Object.fromEntries(CHECKS.map((k) => [k, !!(checks[k] || skipped[k] || crewSkipped[k])])); // satisfied for real, or skipped on purpose
    const missing = [];
    if (!ok.times) missing.push(crew.length ? (crewLog.some((c) => c.checkIn) ? 'Not everyone has checked out' : 'No check-ins') : 'No crew assigned');
    if (!ok.report) missing.push('Daily report not received');
    if (!ok.status) missing.push('Status is not Complete');
    rows.push({
      id: j.id, project: j.project || '', date: j.date, dayLabel: dayLabel(j.date), startTime: j.startTime || '', status: j.status || '',
      crew: crewLog, checks, skipped, crewSkipped, ok, missing,
      advice: [!ok.photos && 'No photos yet', !ok.materials && 'No materials noted'].filter(Boolean),
      done: ok.times && ok.report && ok.status,
      daysAgo: Math.round((Date.parse(`${today}T12:00:00Z`) - Date.parse(`${day}T12:00:00Z`)) / 86400000),
    });
  }
  rows.sort((a, b) => Number(a.done) - Number(b.done) || String(b.date).localeCompare(String(a.date)) || a.project.localeCompare(b.project));
  const open = rows.filter((r) => !r.done);
  return {
    today, lookback, jobs: rows,
    summary: { total: rows.length, open: open.length, done: rows.length - open.length, needTimes: rows.filter((r) => !r.ok.times).length, needReport: rows.filter((r) => !r.ok.report).length, needStatus: rows.filter((r) => !r.ok.status).length },
  };
}

// Job-day records whose job date falls in [fromDay, toDay]: everything buildCloseout needs from them.
async function readJobDays(container, fromDay, toDay) {
  const { resources } = await container.items
    .query({ query: 'SELECT c.jobId, c.name, c.date, c.checkIn, c.checkOut, c.materials, c.photos, c.photosSkipped, c.materialsSkipped FROM c WHERE STARTSWITH(c.id, @p)', parameters: [{ name: '@p', value: 'jobday:' }] })
    .fetchAll();
  return resources
    .filter((r) => { const d = jobDay(r.date); return d && d >= fromDay && d <= toDay; })
    .map((r) => ({ jobId: r.jobId, name: r.name, date: jobDay(r.date), checkIn: r.checkIn || null, checkOut: r.checkOut || null, materials: r.materials || '', photos: Array.isArray(r.photos) ? r.photos.length : 0, photosSkipped: !!r.photosSkipped, materialsSkipped: !!r.materialsSkipped }));
}

// The skips managers have set, as { jobId: { check: true, date } }. One document per job ('closeoutskip:<jobId>'),
// stamped with the job date it was made for.
const SKIP_PREFIX = 'closeoutskip:';
async function readSkips(container) {
  const { resources } = await container.items
    .query({ query: 'SELECT c.jobId, c.skips, c.date FROM c WHERE STARTSWITH(c.id, @p)', parameters: [{ name: '@p', value: SKIP_PREFIX }] })
    .fetchAll();
  const out = {};
  for (const r of resources) {
    const m = {};
    for (const k of CHECKS) if (r.skips && r.skips[k]) m[k] = true;
    if (r.jobId && Object.keys(m).length) out[r.jobId] = { ...m, date: r.date || null };
  }
  return out;
}

module.exports = { buildCloseout, readJobDays, readSkips, addDays, CHECKS, SKIP_PREFIX };
