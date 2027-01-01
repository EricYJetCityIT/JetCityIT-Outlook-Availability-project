// Job alerts: tell a tech when they are added to (or removed from) a job, or when a job they are on moves,
// changes place, or is cancelled. Smartsheet is the source of truth for jobs, so the changes are found by
// comparing the stored dispatch state with the one each sync is about to write (see smartsheetSync.js).
//
//   diffJobs(prev, next)  -> events, one per (person, job), pure
//   recordAlerts(...)     -> stores one doc per event for the in-app bell and emails each person one digest
//
// Alert docs live in the dispatch container, id 'notif:<uuid>':
//   { id, type:'notif', to, toKey, kind, jobId, title, detail, at, read, emailed }
// `toKey` is normNameKey(roster name), which is also what the signed-in person's name reduces to.

const crypto = require('crypto');
const { normNameKey } = require('./nameKey');

const NOTIF_PREFIX = 'notif:';
const PREFS_PREFIX = 'notifprefs:';
const MAX_JOBS_PER_SYNC = 30;     // more distinct jobs than this changing in one sync is a bulk edit or a column remap, not news
const MAX_EMAILS_PER_SYNC = 25;
const EMAIL_BUDGET_MS = 12000;    // the request that triggered the sync is cut off at 45 s; stay well inside
const PUSH_BUDGET_MS = 10000;
const KEEP_DAYS = 7; // the bell shows, and keeps, the last week of alerts; older ones are removed (and never listed even before they are)
const TO_RE = /^[a-z0-9][a-z0-9._%+'-]{0,63}@jetcityit\.com$/i;
const SITE_URL = 'https://crew-calendar.jetcityit.com/';

const FIELD_LABELS = [['date', 'Date'], ['startTime', 'Start time'], ['duration', 'Duration'], ['address', 'Location']];
const MERGE_MS = 15 * 60000;       // edits to one job this close together stay one unread alert
const SOFT_FIELDS = new Set(['notes', 'poc', 'clientMover', 'files']); // worth showing, not worth a second email

const str = (v) => String(v == null ? '' : v).trim();
const crewOf = (j) => new Set([...(j.lead || []), ...(j.technicians || [])].map(str).filter(Boolean));

// Smartsheet dates come back as 'YYYY-MM-DD' or 'M/D/YY[YY]'; anything else counts as upcoming (alert rather than miss).
function jobDay(s) {
  const t = str(s);
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(t);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(t);
  if (m) {
    const y = m[3].length === 2 ? `20${m[3]}` : m[3];
    return `${y}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  }
  return null;
}
const isUpcoming = (dateStr, today) => {
  const d = jobDay(dateStr);
  return d === null || d >= today;
};

// Today's date in Pacific time, 'YYYY-MM-DD'.
function pacificToday(now = new Date()) {
  return now.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
}

function dayLabel(dateStr) {
  const d = jobDay(dateStr);
  if (!d) return str(dateStr);
  const dt = new Date(`${d}T12:00:00Z`);
  return dt.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
}

function cleanLine(s, max = 160) {
  return str(s).replace(/[\r\n\t]+/g, ' ').slice(0, max);
}

function eventText(ev) {
  const when = [dayLabel(ev.date), cleanLine(ev.startTime, 30)].filter(Boolean).join(' · ');
  const where = cleanLine(ev.address, 120);
  const base = [when, where].filter(Boolean).join(' · ');
  switch (ev.kind) {
    case 'added': return { title: `Added to ${cleanLine(ev.project, 100)}`, detail: (ev.role === 'lead' ? 'As lead. ' : '') + base };
    case 'removed': return { title: `Removed from ${cleanLine(ev.project, 100)}`, detail: ev.gone ? `No longer on the calendar. ${base}` : base };
    case 'cancelled': return { title: `Cancelled: ${cleanLine(ev.project, 100)}`, detail: base };
    case 'restored': return { title: `Back on: ${cleanLine(ev.project, 100)}`, detail: base };
    default: return {
      title: `Changed: ${cleanLine(ev.project, 100)}`,
      detail: changeDetail(ev.changes || []),
    };
  }
}

const flat = (v) => str(v).replace(/\s+/g, ' ');

// Notes with something added at the end show just the addition; any other edit shows the new note.
function addedText(was, is) {
  const whole = was && is.startsWith(was) && (/[\s;,.|!?-]$/.test(was) || /^[\s;,.|!?-]/.test(is.slice(was.length)));
  const added = whole ? is.slice(was.length).replace(/^[\s;,.|!?-]+/, '') : '';
  return (added || is).slice(0, 140);
}

// What changed on a job a person is already on. Date, time, place and postponing come first.
function jobChanges(p, j) {
  const changes = FIELD_LABELS.filter(([f]) => str(p[f]) !== str(j[f])).map(([f, label]) => ({ field: f, label, from: p[f], to: j[f] }));
  // other status moves (in progress, complete) are the crew's own progress, not news
  if (str(p.status) !== str(j.status) && (p.status === 'Postponed' || j.status === 'Postponed')) {
    changes.push({ field: 'status', label: 'Status', from: p.status || 'Scheduled', to: j.status || 'Scheduled' });
  }
  if (flat(p.notes) !== flat(j.notes)) {
    const was = flat(p.notes), is = flat(j.notes); // 4000 is a Smartsheet cell's limit
    changes.push({ field: 'notes', label: 'Notes', from: was.slice(0, 4000), full: is.slice(0, 4000), to: addedText(was, is) });
  }
  if (flat(p.poc) !== flat(j.poc)) changes.push({ field: 'poc', label: 'Site contact', from: p.poc, to: j.poc });
  const mover = (x) => flat(x.clientMover && x.clientMover.name);
  if (mover(p) !== mover(j)) changes.push({ field: 'clientMover', label: 'Client contact', from: mover(p), to: mover(j) });
  if (Array.isArray(p.attachments)) {
    const had = new Set(p.attachments.map((a) => a.id));
    const names = (j.attachments || []).filter((a) => !had.has(a.id)).map((a) => cleanLine(a.name, 60));
    if (names.length) changes.push({ field: 'files', label: 'New file', names });
  }
  return changes;
}

function changeText(c) {
  if (c.field === 'notes') return c.to ? `Notes updated: ${cleanLine(c.to, 140)}` : 'Notes cleared';
  if (c.field === 'files') return `New file: ${cleanLine(c.names.join(', '), 120)}`;
  return `${c.label}: ${cleanLine(c.from, 60) || '(blank)'} → ${cleanLine(c.to, 60) || '(blank)'}`;
}
const changeDetail = (changes) => changes.map(changeText).join(' · ').slice(0, 500);

// Folds a newer set of changes into an unread one: "from" stays the value the person last saw.
function mergeChanges(older, newer) {
  const by = new Map((older || []).map((c) => [c.field, c]));
  for (const c of newer) {
    const o = by.get(c.field);
    if (!o) by.set(c.field, c);
    else if (c.field === 'files') by.set(c.field, { ...c, names: [...new Set([...(o.names || []), ...c.names])] });
    else if (c.field === 'notes') by.set(c.field, { ...c, from: o.from, to: addedText(str(o.from), str(c.full)) }); // everything added since
    // changed back: say so ("Tue → Mon"), because the person was already told about Tuesday
    else by.set(c.field, str(o.from) === str(c.to) ? c : { ...c, from: o.from });
  }
  return [...by.values()];
}

// Compares the stored jobs with the jobs about to be stored. Only upcoming jobs (today or later, before or
// after the change) alert. A tech hears about: being added, being removed, the job being cancelled / put
// back, and a change to its date, start time, duration or location while they are on it.
function diffJobs(prevJobs, nextJobs, { today = pacificToday() } = {}) {
  const events = [];
  const prevById = new Map((prevJobs || []).map((j) => [j.id, j]));
  const nextIds = new Set((nextJobs || []).map((j) => j.id));
  const push = (name, kind, j, extra) => {
    events.push({ name, toKey: normNameKey(name), kind, jobId: j.id, project: j.project, date: j.date, startTime: j.startTime, address: j.address,
      role: (j.lead || []).some((n) => str(n) === name) ? 'lead' : 'tech', ...extra });
  };

  for (const j of nextJobs || []) {
    const p = prevById.get(j.id);
    if (!isUpcoming(j.date, today) && !(p && isUpcoming(p.date, today))) continue;
    const nextCrew = crewOf(j), prevCrew = p ? crewOf(p) : new Set();

    if (p && !p.cancelled && j.cancelled) { prevCrew.forEach((n) => push(n, 'cancelled', j)); continue; }
    if (p && p.cancelled && !j.cancelled) { nextCrew.forEach((n) => push(n, 'restored', j)); continue; }
    if (j.cancelled) continue;

    nextCrew.forEach((n) => { if (!prevCrew.has(n)) push(n, 'added', j); });
    prevCrew.forEach((n) => { if (!nextCrew.has(n)) push(n, 'removed', p); });
    if (p) {
      const changes = jobChanges(p, j);
      if (changes.length) nextCrew.forEach((n) => { if (prevCrew.has(n)) push(n, 'changed', j, { changes }); });
    }
  }
  // A job that vanished from the sheet while upcoming and not already cancelled. This is also what a row looks
  // like while someone has its date or address cleared mid-edit, or after a copy-and-delete, so it says
  // "removed" and says why, rather than claiming a cancellation.
  for (const p of prevJobs || []) {
    if (nextIds.has(p.id) || p.cancelled || !isUpcoming(p.date, today)) continue;
    crewOf(p).forEach((n) => push(n, 'removed', p, { gone: true }));
  }
  return events;
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function buildEmail(name, items) {
  const first = cleanLine(name.split(/\s+/)[0], 40);
  const one = items.length === 1;
  const subject = one ? `JCIT: ${items[0].title}`.replace(/[\r\n]+/g, ' ').slice(0, 150) : `JCIT: ${items.length} updates to your jobs`;
  const rows = items.map((i) => `<li><b>${esc(i.title)}</b>${i.detail ? `<br/>${esc(i.detail)}` : ''}</li>`).join('');
  const html = `<p>Hey ${esc(first)},</p>
<p>${one ? 'There is an update to one of your jobs:' : 'There are updates to your jobs:'}</p>
<ul>${rows}</ul>
<p><a href="${SITE_URL}">Open the crew calendar</a> to see the details. You can turn these emails off from the bell on the site.</p>
<p>Thanks,<br/>Eric</p>`;
  return { subject, html };
}

// Stores the events and emails each person once. Best effort throughout: the sync that found the change has
// already saved it, so nothing here is allowed to fail it (the caller catches). `resolveEmail(name)` returns a
// company address or null; `sendMail` is lib/graph's.
async function recordAlerts(container, events, { sendMail, resolveEmail, from, sendPush, log = () => {}, now = new Date() }) {
  if (!events.length) return { stored: 0, emailed: 0, suppressed: false };
  const countJobs = (list) => new Set(list.map((e) => e.jobId)).size;
  // A bulk tidy-up of notes or contacts must not silence a real cancellation or assignment in the same sync.
  if (countJobs(events) > MAX_JOBS_PER_SYNC) {
    const hard = events.filter((e) => !(e.kind === 'changed' && e.changes && e.changes.every((c) => SOFT_FIELDS.has(c.field))));
    if (hard.length && countJobs(hard) <= MAX_JOBS_PER_SYNC) events = hard;
  }
  const jobCount = countJobs(events);
  if (jobCount > MAX_JOBS_PER_SYNC) {
    log(`job alerts: ${jobCount} jobs changed in one sync (${events.length} alerts), treated as a bulk edit and not sent`);
    return { stored: 0, emailed: 0, suppressed: true };
  }
  const at = now.toISOString();
  const byPerson = new Map(), quiet = new Set(), noBuzz = new Set();
  for (const ev of events) {
    // Alerts that aren't about a change to a job (shift swaps) bring their own text.
    const { title, detail } = ev.title ? { title: ev.title, detail: ev.detail || '' } : eventText(ev);
    const doc = { id: NOTIF_PREFIX + crypto.randomUUID(), type: 'notif', to: ev.name, toKey: ev.toKey, kind: ev.kind, jobId: ev.jobId, title, detail, at, read: false, emailed: false };
    if (ev.kind === 'changed' && ev.changes) {
      doc.changes = ev.changes;
      const older = await recentChange(container, ev, new Date(now.getTime() - MERGE_MS).toISOString(), log);
      if (older) {
        doc.id = older.id;
        doc.changes = mergeChanges(older.changes, ev.changes);
        doc.detail = changeDetail(doc.changes);
        doc.emailed = !!older.emailed;
        if (ev.changes.every((c) => SOFT_FIELDS.has(c.field))) {
          noBuzz.add(doc.id); // the bell updates; the phone does not ring again
          if (older.emailed) quiet.add(doc.id);
        }
      }
    }
    if (!byPerson.has(ev.toKey)) byPerson.set(ev.toKey, { name: ev.name, docs: [] });
    byPerson.get(ev.toKey).docs.push(doc);
  }

  const started = Date.now();
  let emailed = 0, stored = 0;
  for (const [toKey, { name, docs }] of byPerson) {
    let prefs = null;
    try { prefs = (await container.item(PREFS_PREFIX + toKey, PREFS_PREFIX + toKey).read()).resource; } catch (e) { if (e.code !== 404) log(`job alerts: prefs read failed (${e.message})`); }
    const mail = docs.filter((d) => !quiet.has(d.id));
    if (mail.length && !(prefs && prefs.emailOff) && emailed < MAX_EMAILS_PER_SYNC && Date.now() - started < EMAIL_BUDGET_MS) {
      try {
        const to = await resolveEmail(name);
        if (to && TO_RE.test(to)) {
          const { subject, html } = buildEmail(name, mail);
          await sendMail({ from, to, subject, html });
          mail.forEach((d) => { d.emailed = true; });
          emailed++;
        }
      } catch (e) { log(`job alerts: email to ${toKey} failed (${String(e && e.message).slice(0, 120)})`); }
    }
    for (const d of docs) {
      try { await container.items.upsert(d); stored++; } catch (e) { log(`job alerts: could not store an alert (${e.message})`); }
    }
  }

  // Phone notifications: one per person, whatever their email setting (they only get one if they turned it on
  // for a device). Best effort and time-boxed like the email; sendPush(toKey, { title, body, url }) never throws.
  let pushed = 0;
  if (sendPush) {
    const ring = [...byPerson].map(([toKey, { docs }]) => [toKey, docs.filter((d) => !noBuzz.has(d.id))]).filter(([, docs]) => docs.length);
    const jobs = ring.map(([toKey, docs]) => Promise.resolve()
      .then(() => sendPush(toKey, pushText(docs)))
      .then((r) => { if (r && r.sent) pushed += r.sent; })
      .catch((e) => log(`job alerts: push for ${toKey} failed (${String(e && e.message).slice(0, 100)})`)));
    await Promise.race([Promise.all(jobs), new Promise((resolve) => setTimeout(resolve, PUSH_BUDGET_MS))]);
  }
  return { stored, emailed, pushed, suppressed: false };
}

// This person's unread "changed" alert for the same job from the last few minutes, if any.
async function recentChange(container, ev, since, log) {
  try {
    const { resources } = await container.items.query({
      query: "SELECT TOP 1 c.id, c.changes, c.emailed FROM c WHERE STARTSWITH(c.id, @p) AND c.toKey = @k AND c.jobId = @j AND c.kind = 'changed' AND c.read = false AND c.at >= @since ORDER BY c.at DESC",
      parameters: [{ name: '@p', value: NOTIF_PREFIX }, { name: '@k', value: ev.toKey }, { name: '@j', value: ev.jobId }, { name: '@since', value: since }],
    }).fetchAll();
    return (resources && resources[0]) || null;
  } catch (e) { log(`job alerts: could not look for an earlier alert (${e.message})`); return null; }
}

// The phone-sized version of a person's alerts from one sync.
function pushText(docs) {
  if (docs.length === 1) return { title: docs[0].title, body: docs[0].detail || '', url: '/?alerts=1', tag: 'jcit-alerts' };
  return { title: `${docs.length} updates to your jobs`, body: docs.slice(0, 3).map((d) => d.title).join(' · '), url: '/?alerts=1', tag: 'jcit-alerts' };
}

// The oldest time an alert may have to still count: the bell lists and counts only alerts at or after this.
const keepSince = (now = new Date()) => new Date(now.getTime() - KEEP_DAYS * 86400000).toISOString();
// Removes alerts older than KEEP_DAYS (a batch per call, so a sync never spends long here).
async function pruneAlerts(container, now = new Date(), limit = 100) {
  const cutoff = keepSince(now);
  const { resources } = await container.items
    .query({ query: `SELECT TOP ${limit} c.id FROM c WHERE STARTSWITH(c.id, @p) AND c.at < @cut`, parameters: [{ name: '@p', value: NOTIF_PREFIX }, { name: '@cut', value: cutoff }] })
    .fetchAll();
  await Promise.all(resources.map((r) => container.item(r.id, r.id).delete().catch(() => {})));
  return resources.length;
}

module.exports = { KEEP_DAYS, keepSince, NOTIF_PREFIX, PREFS_PREFIX, diffJobs, eventText, buildEmail, pushText, recordAlerts, pruneAlerts, pacificToday, jobDay, dayLabel, isUpcoming, TO_RE };
