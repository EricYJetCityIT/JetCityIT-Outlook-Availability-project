// The Monday manager digest: one email that says what needs attention this week. Built from the same numbers
// the Manager view shows (lib/workload.js). `gather` reads what it needs; `buildDigest` turns it into the email
// and is a plain function, so the content can be checked without sending anything.

const W = require('./workload');
const { currentWeekKey } = require('./availabilityDefaults');
const { jobDay, dayLabel, isUpcoming, pacificToday } = require('./jobAlerts');
const { readBadges, badgeAttention } = require('./siteBadges');

const SITE_URL = 'https://crew-calendar.jetcityit.com/';
const MAX_LIST = 12;

const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const line = (s) => String(s == null ? '' : s).replace(/[\r\n\t]+/g, ' ').trim();
const n1 = (n) => (Math.round(n * 10) / 10).toString();
const weekLabel = (monday) => {
  const a = new Date(`${monday}T12:00:00Z`), b = new Date(`${W.addDays(monday, 6)}T12:00:00Z`);
  const f = (d) => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  return `${f(a)} – ${f(b)}`;
};

// Reads everything the digest needs.
async function gather({ dispatch, avail, now = new Date() }) {
  const state = await W.readState(dispatch);
  const [people, defaults] = await Promise.all([W.activePeople(dispatch, state), W.readDefaults(avail)]);
  const thisKey = currentWeekKey(now), start = thisKey.replace(/^wk:/, '');
  const prevKey = W.weekKeyOf(W.addDays(start, -7)), nextKey = W.weekKeyOf(W.addDays(start, 7));
  const keys = Array.from({ length: 4 }, (_, i) => W.weekKeyOf(W.addDays(start, i * 7)));
  const entries = {};
  await Promise.all([prevKey, ...keys].map(async (k) => { entries[k] = await W.readWeekEntries(avail, k, defaults); }));
  const jobs = state.jobs || [];
  const today = pacificToday(now);
  const [open, swapRows] = await Promise.all([
    dispatch.items.query({ query: "SELECT VALUE COUNT(1) FROM c WHERE STARTSWITH(c.id, @p) AND (NOT IS_DEFINED(c.status) OR c.status != 'done')", parameters: [{ name: '@p', value: 'feedback:' }] }).fetchAll().then((r) => r.resources[0] || 0),
    dispatch.items.query({ query: 'SELECT c.date FROM c WHERE STARTSWITH(c.id, @p) AND c.status = "accepted"', parameters: [{ name: '@p', value: 'swap:' }] }).fetchAll().then((r) => r.resources),
  ]);
  return {
    thisKey, prevKey, nextKey, today, people, jobs,
    last: W.buildWorkload({ weekKey: prevKey, jobs, people, entries: entries[prevKey] }),
    thisWeek: W.buildWorkload({ weekKey: thisKey, jobs, people, entries: entries[thisKey] }),
    next: W.buildWorkload({ weekKey: nextKey, jobs, people, entries: entries[nextKey] }),
    capacity: W.buildCapacity({ jobs, people, weeks: keys.map((weekKey) => ({ weekKey, entries: entries[weekKey] })) }),
    openFeedback: open,
    swapsToApprove: swapRows.filter((r) => isUpcoming(r.date, today)).length,
    // Best effort: a badge read problem must not stop the digest.
    badges: await readBadges(dispatch).then(({ doc }) => badgeAttention(doc, { today, people })).catch(() => ({ expiring: [], waiting: [] })),
  };
}

function flagged(week) {
  return week.techs.filter((t) => t.flags.length).map((t) => ({ name: t.name, flags: t.flags.map((f) => f.label), hours: t.totalHours }));
}

// d = gather() output
function buildDigest(d) {
  const lastDates = W.weekDates(d.prevKey), lastSet = new Set(lastDates);
  const missingReports = d.jobs
    .filter((j) => !j.cancelled && !j.reportReceived && lastSet.has(jobDay(j.date)))
    .sort((a, b) => String(a.date).localeCompare(String(b.date)))
    .map((j) => ({ project: line(j.project), when: [dayLabel(j.date), line(j.startTime)].filter(Boolean).join(' · '), crew: W.crewOf(j).join(', ') }));
  const noAvailThis = d.thisWeek.techs.filter((t) => !t.submitted).map((t) => t.name);
  const noAvailNext = d.next.techs.filter((t) => !t.submitted).map((t) => t.name);
  const thisCap = d.capacity[0], nextCap = d.capacity[1];
  const needing = [...thisCap.needing, ...nextCap.needing];
  // older ones are only counted: the Project reports view lists them
  const olderFrom = W.addDays(d.today, -30);
  const olderMissing = d.jobs.filter((j) => { const day = jobDay(j.date); return !j.cancelled && j.status !== 'Postponed' && !j.reportReceived && day && day >= olderFrom && day < lastDates[0]; }).length;
  const olderText = olderMissing ? `${olderMissing} older ${olderMissing === 1 ? 'job' : 'jobs'} from the last 30 days still ${olderMissing === 1 ? 'has' : 'have'} no daily report` : '';
  // the lists above are capped per week; the totals come from the full counts
  const spots = thisCap.unfilledSlots + nextCap.unfilledSlots, needingJobs = thisCap.needingJobs + nextCap.needingJobs;
  const thisFlags = flagged(d.thisWeek), nextFlags = flagged(d.next);

  const items = [];
  if (thisFlags.length) items.push(`${thisFlags.length} ${thisFlags.length === 1 ? 'person has' : 'people have'} a workload issue this week`);
  if (spots) items.push(`${spots} crew ${spots === 1 ? 'spot' : 'spots'} still to fill over the next two weeks`);
  if (missingReports.length) items.push(`${missingReports.length} ${missingReports.length === 1 ? 'job is' : 'jobs are'} missing a daily report from last week${olderMissing ? ` (plus ${olderMissing} older)` : ''}`);
  else if (olderMissing) items.push(olderText);
  if (d.swapsToApprove) items.push(`${d.swapsToApprove} shift ${d.swapsToApprove === 1 ? 'swap needs' : 'swaps need'} your approval`);
  if (noAvailThis.length) items.push(`${noAvailThis.length} ${noAvailThis.length === 1 ? 'person hasn\'t' : 'people haven\'t'} submitted availability for this week`);
  if (d.openFeedback) items.push(`${d.openFeedback} open feedback ${d.openFeedback === 1 ? 'item' : 'items'}`);
  const badges = d.badges || { expiring: [], waiting: [] };
  if (badges.expiring.length) items.push(`${badges.expiring.length} site ${badges.expiring.length === 1 ? 'badge expires' : 'badges expire'} within 30 days or just expired`);
  if (badges.waiting.length) items.push(`${badges.waiting.length} site badge ${badges.waiting.length === 1 ? 'request has' : 'requests have'} been waiting over 2 weeks`);
  const subject = items.length ? `Crew week of ${weekLabel(d.thisKey.replace(/^wk:/, ''))}: ${items.length} ${items.length === 1 ? 'thing needs' : 'things need'} attention` : `Crew week of ${weekLabel(d.thisKey.replace(/^wk:/, ''))}: nothing needs attention`;

  const li = (s) => `<li>${s}</li>`;
  const section = (title, body) => `<h3 style="margin:22px 0 6px;font-size:15px">${esc(title)}</h3>${body}`;
  const list = (rows) => `<ul style="margin:0;padding-left:20px">${rows.join('')}</ul>`;
  const more = (n, shown = MAX_LIST) => (n > shown ? `<li style="color:#667">…and ${n - shown} more (see the Manager view)</li>` : '');
  const td = 'padding:5px 10px;border-bottom:1px solid #e3e7ec;text-align:right';
  const tdl = 'padding:5px 10px;border-bottom:1px solid #e3e7ec;text-align:left';

  let html = `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;color:#0F1724;max-width:680px">`;
  html += `<h2 style="margin:0 0 4px;font-size:18px">Crew week of ${esc(weekLabel(d.thisKey.replace(/^wk:/, '')))}</h2>`;
  html += `<div style="color:#667;margin-bottom:10px">${d.thisWeek.summary.jobs} jobs · ${n1(d.thisWeek.summary.totalHours)} scheduled person-hours · ${d.people.length} active crew</div>`;
  html += items.length ? section('Needs attention', list(items.map((s) => li(esc(s))))) : '<p>Nothing needs attention this week.</p>';

  if (thisFlags.length) html += section('Workload issues this week', list(thisFlags.slice(0, MAX_LIST).map((t) => li(`<b>${esc(t.name)}</b> (${n1(t.hours)} h): ${esc(t.flags.join('; '))}`)).concat(more(thisFlags.length))));
  if (nextFlags.length) html += section('Workload issues next week', list(nextFlags.slice(0, MAX_LIST).map((t) => li(`<b>${esc(t.name)}</b> (${n1(t.hours)} h): ${esc(t.flags.join('; '))}`)).concat(more(nextFlags.length))));
  if (spots) html += section('Crew spots still to fill', list(needing.slice(0, MAX_LIST).map((x) => li(`<b>${esc(x.project)}</b> · ${esc([dayLabel(x.date), line(x.startTime)].filter(Boolean).join(' · '))}: needs ${x.need} more`)).concat(more(needingJobs, Math.min(MAX_LIST, needing.length)))));

  html += section('Next four weeks', `<table style="border-collapse:collapse;width:100%"><tr style="background:#f3f5f8"><th style="${tdl}">Week</th><th style="${td}">Booked h</th><th style="${td}">Still to fill h</th><th style="${td}">Crew can do h</th><th style="${td}">Load</th></tr>`
    + d.capacity.map((c) => `<tr><td style="${tdl}">${esc(weekLabel(c.monday))}</td><td style="${td}">${n1(c.scheduledHours)}</td><td style="${td}">${n1(c.unfilledHours)}</td><td style="${td}">${n1(c.capacityHours)}${c.assumedTechs ? '*' : ''}</td><td style="${td}">${c.utilization == null ? '—' : Math.round(c.utilization * 100) + '%'} ${c.status === 'over' ? '<b style="color:#B42318">over</b>' : (c.status === 'tight' ? '<b style="color:#9A5B00">tight</b>' : '')}</td></tr>`).join('')
    + '</table><div style="color:#667;font-size:12px;margin-top:4px">* includes people who haven\'t submitted availability, counted as a standard week.</div>');

  html += section('Last week', `<div>${n1(d.last.summary.totalHours)} h scheduled.</div>`
    + (missingReports.length ? list(missingReports.slice(0, MAX_LIST).map((r) => li(`Daily report missing: <b>${esc(r.project)}</b> · ${esc(r.when)}${r.crew ? ` (${esc(r.crew)})` : ''}`)).concat(more(missingReports.length))) : '<div>Every job last week has its daily report.</div>')
    + (olderMissing ? `<div>${esc(olderText)} (see Manager view, Project reports).</div>` : ''));

  const nag = [];
  if (noAvailThis.length) nag.push(li(`This week: ${esc(noAvailThis.slice(0, MAX_LIST).join(', '))}${noAvailThis.length > MAX_LIST ? ` and ${noAvailThis.length - MAX_LIST} more` : ''}`));
  if (noAvailNext.length) nag.push(li(`Next week: ${esc(noAvailNext.slice(0, MAX_LIST).join(', '))}${noAvailNext.length > MAX_LIST ? ` and ${noAvailNext.length - MAX_LIST} more` : ''}`));
  if (nag.length) html += section('Availability not submitted', list(nag));

  const shortDay = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const badgeRows = badges.expiring.slice(0, MAX_LIST).map((b) => li(`<b>${esc(b.person)}</b> · ${esc(b.badge)}: ${b.expired ? '<b style="color:#B42318">expired</b>' : 'expires'} ${esc(shortDay(b.expires))}`)).concat(more(badges.expiring.length))
    .concat(badges.waiting.slice(0, MAX_LIST).map((b) => li(`<b>${esc(b.person)}</b> · ${esc(b.badge)}: requested ${esc(shortDay(b.requestedAt))}, still not issued`)), more(badges.waiting.length));
  if (badges.expiring.length || badges.waiting.length) html += section('Site badges', list(badgeRows));

  html += `<p style="margin-top:22px"><a href="${SITE_URL}">Open the Manager view</a> for the full Workload and Capacity pages.</p></div>`;
  return { subject, html, items, counts: { workloadIssues: thisFlags.length, spotsToFill: spots, missingReports: missingReports.length, olderMissingReports: olderMissing, swapsToApprove: d.swapsToApprove, noAvailabilityThisWeek: noAvailThis.length, openFeedback: d.openFeedback, badgesExpiring: badges.expiring.length, badgeRequestsWaiting: badges.waiting.length } };
}

module.exports = { gather, buildDigest, weekLabel };
