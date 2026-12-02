const { app } = require('@azure/functions');
const { requireUser, authErrorResponse } = require('../lib/auth');
const { getContainer } = require('../lib/cosmos');
const { normNameKey } = require('../lib/nameKey');
const { audit } = require('../lib/audit');
const { jobDay, pacificToday } = require('../lib/jobAlerts');
const { addRowAttachment, startJobIfNotStarted } = require('../lib/smartsheet');
const { runSync } = require('./smartsheetSync');

// Job-day checklist for a tech on a job: check in / check out (times recorded by the server, with an optional
// earlier time for a forgotten tap), photos added to the job in Smartsheet, free-text materials used, and the
// numbers the Daily Report link is prefilled with. One record per person per job in the dispatch container:
//   'jobday:<jobId>:<name key>' = { checkIn, checkInAdjusted, checkOut, checkOutAdjusted, materials, photos }
// Times only: no location is ever asked for or stored. Only people on the job's crew (and editors, read-only)
// can see or change a record.
const CONTAINER_ID = 'dispatch';
const STATE_ID = 'state';
const PREFIX = 'jobday:';
const MAX_MATERIALS = 1000;
const WORK_DAYS_AFTER = 3;        // materials and photos can still be added this many days after the job day
const BACKDATE_MS = 18 * 3600000; // an earlier time may be up to this long ago
const SKEW_MS = 2 * 60000;        // and never in the future (a little slack for phone clocks)
const ADJUST_MS = 3 * 60000;      // more than this away from "now" is flagged as typed in
const MAX_SPAN_MS = 24 * 3600000; // check-out within a day of check-in
const PHOTO_MAX_BYTES = 15 * 1024 * 1024;
const PHOTOS_PER_REQUEST = 5;
const PHOTOS_PER_JOB = 30;

class JobDayError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (status, message) => new JobDayError(status, message);
function fail(e, context) {
  if (e instanceof JobDayError) return { status: e.status, jsonBody: { error: e.message } };
  return authErrorResponse(e, context);
}

const keyOf = (user) => normNameKey(user.name);
const clean = (s, n) => String(s == null ? '' : s).replace(/\r\n?/g, '\n').replace(/[^\S\n]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, n);
const crewNames = (job) => [...(job.lead || []), ...(job.technicians || [])];

function addDays(day, n) {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// Which actions are open for a job right now, by its date in Pacific time: check-in only on the job day itself;
// check-out, materials and photos from the job day until a few days after.
function windowFor(job, today = pacificToday()) {
  const day = jobDay(job.date);
  if (!day) return { phase: 'open', can: { checkIn: true, work: true } };
  if (today < day) return { phase: 'before', can: { checkIn: false, work: false } };
  if (today > addDays(day, WORK_DAYS_AFTER)) return { phase: 'after', can: { checkIn: false, work: false } };
  return { phase: 'open', can: { checkIn: today === day, work: true } };
}

async function readState(container) {
  try { return (await container.item(STATE_ID, STATE_ID).read()).resource || { jobs: [] }; }
  catch (e) { if (e.code === 404) return { jobs: [] }; throw e; }
}
async function loadJob(container, jobId) {
  if (!/^ss-\d{5,}$/.test(String(jobId || ''))) throw bad(400, 'Bad job id');
  const job = ((await readState(container)).jobs || []).find((j) => j.id === jobId);
  if (!job) throw bad(404, 'That job is no longer on the calendar');
  return job;
}
// The roster spelling of the signed-in person's name on this job, or null if they are not on it.
const myNameOn = (job, myKey) => (myKey ? crewNames(job).find((n) => normNameKey(n) === myKey) || null : null);

const recId = (jobId, toKey) => `${PREFIX}${jobId}:${toKey}`;
const pub = (d) => d && ({
  name: d.name, checkIn: d.checkIn || null, checkInAdjusted: !!d.checkInAdjusted, checkOut: d.checkOut || null, checkOutAdjusted: !!d.checkOutAdjusted,
  materials: d.materials || '', photos: (d.photos || []).length, photosSkipped: !!d.photosSkipped, materialsSkipped: !!d.materialsSkipped, updatedAt: d.updatedAt,
});

async function readRec(container, id) {
  try { return (await container.item(id, id).read()).resource || null; }
  catch (e) { if (e.code === 404) return null; throw e; }
}
// Create or update one record, conditional on the copy that was read (a second tap racing the first gets a 409).
async function writeRec(container, cur, next) {
  next.updatedAt = new Date().toISOString();
  if (!cur) {
    try { await container.items.create(next); }
    catch (e) { if (e.code === 409) throw bad(409, 'That was just updated. Look again.'); throw e; }
    return next;
  }
  const etag = cur._etag;
  try { await container.item(next.id, next.id).replace(next, { accessCondition: { type: 'IfMatch', condition: etag } }); }
  catch (e) { if (e.code === 412 || e.statusCode === 412) throw bad(409, 'That was just updated. Look again.'); throw e; }
  return next;
}
// An open record (checked in, not out) that belongs to an earlier day of this job (it was rescheduled) or is more
// than a day old (a forgotten check-out) is dead: it no longer blocks a new check-in, and nothing builds on it.
const isStale = (d, job) => !!(d && d.checkIn && !d.checkOut && (d.date !== job.date || Date.now() - Date.parse(d.checkIn) > MAX_SPAN_MS));
const fresh = (job, name, toKey) => ({ id: recId(job.id, toKey), type: 'jobday', jobId: job.id, project: job.project, date: job.date, name, toKey, photos: [] });

// The time an action counts as: now, or an earlier time the person typed (not in the future, not too long ago).
function pickTime(at, now = Date.now()) {
  if (at == null || at === '') return { iso: new Date(now).toISOString(), adjusted: false };
  const t = Date.parse(at);
  if (Number.isNaN(t)) throw bad(400, 'That time is not valid');
  if (t > now + SKEW_MS) throw bad(400, 'That time is in the future');
  if (t < now - BACKDATE_MS) throw bad(400, 'That time is too long ago. Ask a manager to fix it.');
  const useT = Math.min(t, now);
  return { iso: new Date(useT).toISOString(), adjusted: Math.abs(now - useT) > ADJUST_MS };
}

// GET /api/jobday/{jobId}  -> { job, window, can, mine, others? }   (others: editors only)
// POST /api/jobday/{jobId} -> { action: 'checkin' | 'checkout' | 'materials', at?, text? }
app.http('jobday', {
  methods: ['GET', 'POST'],
  authLevel: 'anonymous',
  route: 'jobday/{jobId}',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      const myKey = keyOf(user);
      const container = getContainer(CONTAINER_ID);
      const job = await loadJob(container, request.params.jobId);
      const me = myNameOn(job, myKey);
      const win = windowFor(job);

      if (request.method === 'GET') {
        if (!me && !user.isEditor) throw bad(403, 'This is for the people on the job');
        const rec = me ? await readRec(container, recId(job.id, myKey)) : null;
        // "Not needed" marks were made for one date of the job; after a reschedule they no longer show or count.
        const liveRec = isStale(rec, job) ? null : rec;
        const mine = me ? pub(liveRec && liveRec.date !== job.date ? { ...liveRec, photosSkipped: false, materialsSkipped: false } : liveRec) : null;
        const body = { job: { id: job.id, project: job.project, date: job.date }, window: win.phase, can: win.can, mine, onCrew: !!me };
        if (user.isEditor) {
          const rows = await container.items
            .query({ query: 'SELECT * FROM c WHERE STARTSWITH(c.id, @p)', parameters: [{ name: '@p', value: `${PREFIX}${job.id}:` }] })
            .fetchAll().then((r) => r.resources);
          body.others = rows.filter((d) => d.toKey !== myKey).map(pub);
        }
        return { jsonBody: body };
      }

      if (!me) throw bad(403, 'You can only do this on a job you are on');
      if (job.cancelled) throw bad(409, 'That job is cancelled');
      const body = await request.json().catch(() => null);
      const action = body && body.action;
      const id = recId(job.id, myKey);
      const cur = await readRec(container, id);   // kept for its etag
      const stale = isStale(cur, job);
      const live = stale ? null : cur;            // the record the actions below build on
      const next = live ? { ...live } : fresh(job, me, myKey);
      delete next._rid; delete next._self; delete next._attachments; delete next._ts; delete next._etag;
      if (live && live.date !== job.date) { next.photosSkipped = false; next.materialsSkipped = false; } // made for the old date
      next.date = job.date; next.project = job.project;

      if (action === 'checkin') {
        if (live && live.checkIn && !live.checkOut) return { jsonBody: { ok: true, mine: pub(live), unchanged: true } }; // a second tap
        if (live && live.checkOut) throw bad(409, 'You already checked out of this job');
        if (!win.can.checkIn) throw bad(409, win.phase === 'before' ? 'You can check in on the day of the job' : 'Check-in is only open on the day of the job');
        const t = pickTime(body.at);
        next.checkIn = t.iso; next.checkInAdjusted = t.adjusted;
        const saved = await writeRec(container, cur, next);
        audit(context, user, 'jobday.checkin', { jobId: job.id, adjusted: t.adjusted });
        // Smartsheet stays the record of how the job is going: the first check-in on a job that has not been started moves its
        // Status to In Progress. Best effort: a check-in is never refused or delayed by this.
        let started = false;
        try {
          // The site's copy can be a few minutes old, so it is only used to SKIP the sheet read (already started or finished);
          // the write itself still re-reads the live row.
          if (!job.status || job.status === 'Not Started') {
            started = await startJobIfNotStarted(job.id.replace(/^ss-/, ''));
            if (started) {
              audit(context, user, 'jobday.status', { jobId: job.id, status: 'In Progress' });
              await Promise.race([runSync(context, true), new Promise((r) => setTimeout(r, 8000))]); // never hold a check-in on the refresh
            }
          }
        } catch (e) { context.log(`jobday: could not mark the job In Progress (${String((e && e.message) || e).slice(0, 120)})`); }
        return { jsonBody: { ok: true, mine: pub(saved), started } };
      }
      if (action === 'checkout') {
        if (!live || !live.checkIn) throw bad(409, 'Check in first');
        if (live.checkOut) return { jsonBody: { ok: true, mine: pub(live), unchanged: true } };
        if (!win.can.work) throw bad(409, 'This job is closed for changes');
        const t = pickTime(body.at);
        const ms = Date.parse(t.iso) - Date.parse(live.checkIn);
        if (ms < 0) throw bad(400, 'Check-out can\'t be before check-in');
        if (ms > MAX_SPAN_MS) throw bad(400, 'That is more than a day after check-in. Ask a manager to fix it.');
        next.checkOut = t.iso; next.checkOutAdjusted = t.adjusted;
        const saved = await writeRec(container, cur, next);
        audit(context, user, 'jobday.checkout', { jobId: job.id, adjusted: t.adjusted });
        return { jsonBody: { ok: true, mine: pub(saved) } };
      }
      if (action === 'materials') {
        if (!win.can.work) throw bad(409, win.phase === 'before' ? 'This opens on the day of the job' : 'This job is closed for changes');
        if (typeof body.text !== 'string') throw bad(400, 'Send the materials as text');
        next.materials = clean(body.text, MAX_MATERIALS);
        if (next.materials) next.materialsSkipped = false; // they did use some after all
        const saved = await writeRec(container, cur, next);
        audit(context, user, 'jobday.materials', { jobId: job.id, chars: next.materials.length });
        return { jsonBody: { ok: true, mine: pub(saved) } };
      }
      if (action === 'skip') {
        // "No photos were needed" / "We didn't use any materials": the step is marked as not needed instead of left open.
        if (!win.can.work) throw bad(409, win.phase === 'before' ? 'This opens on the day of the job' : 'This job is closed for changes');
        if (!['photos', 'materials'].includes(body.item) || typeof body.skipped !== 'boolean') throw bad(400, 'Say which step to skip');
        next[`${body.item}Skipped`] = body.skipped;
        const saved = await writeRec(container, cur, next);
        audit(context, user, 'jobday.skip', { jobId: job.id, item: body.item, skipped: body.skipped });
        return { jsonBody: { ok: true, mine: pub(saved) } };
      }
      throw bad(400, 'Unknown action');
    } catch (e) {
      return fail(e, context);
    }
  },
});

// POST /api/jobday/{jobId}/photos  (multipart, 'file' parts) -- adds job photos to the job's Smartsheet row, the
// same place a manager's "Add attachment" puts them, so everyone with the job sees them. Images only.
app.http('jobdayPhotos', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'jobday/{jobId}/photos',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      const myKey = keyOf(user);
      const container = getContainer(CONTAINER_ID);
      const job = await loadJob(container, request.params.jobId);
      const me = myNameOn(job, myKey);
      if (!me) throw bad(403, 'You can only add photos to a job you are on');
      if (job.cancelled) throw bad(409, 'That job is cancelled');
      const win = windowFor(job);
      if (!win.can.work) throw bad(409, win.phase === 'before' ? 'This opens on the day of the job' : 'This job is closed for changes');

      let form;
      try { form = await request.formData(); } catch (_) { throw bad(400, 'Expected a photo upload'); }
      const files = [];
      for (const v of form.values()) if (v && typeof v === 'object' && typeof v.arrayBuffer === 'function') files.push(v);
      if (!files.length) throw bad(400, 'No photo was uploaded');
      if (files.length > PHOTOS_PER_REQUEST) throw bad(400, `Add up to ${PHOTOS_PER_REQUEST} photos at a time`);

      const id = recId(job.id, myKey);
      const before = await readRec(container, id);
      if (((before && before.photos) || []).length + files.length > PHOTOS_PER_JOB) throw bad(409, `That is more than ${PHOTOS_PER_JOB} photos for one job`);

      // Check every file BEFORE attaching any, so a bad one can't leave the others half-added.
      for (const file of files) {
        if (!/^image\//i.test(String(file.type || '')) && !/\.(jpe?g|png|gif|webp|heic|heif|bmp)$/i.test(String(file.name || ''))) throw bad(400, 'Only photos can be added here');
        if (!(file.size > 0)) throw bad(400, 'A photo was empty');
        if (file.size > PHOTO_MAX_BYTES) throw bad(400, 'A photo is too large (max 15 MB)');
      }
      // Smartsheet takes the file name in a header, so keep it to plain ASCII.
      const ascii = (s) => String(s).normalize('NFKD').replace(/[^\x20-\x7E]+/g, '_').replace(/[\\/:*?"<>|]+/g, '_').trim();
      const stamp = new Date().toLocaleString('en-CA', { timeZone: 'America/Los_Angeles', hour12: false }).replace(/[,:]/g, '').replace(/\s+/g, ' ').slice(0, 15);
      const rowId = job.id.replace(/^ss-/, '');
      const added = [];
      let failure = null;
      for (const file of files) {
        try {
          const bytes = Buffer.from(await file.arrayBuffer());
          const name = `${stamp} ${ascii(me)} ${ascii(file.name || 'photo.jpg').slice(-60)}`.slice(0, 120);
          await addRowAttachment(rowId, name, String(file.type || 'image/jpeg'), bytes);
          added.push({ name, at: new Date().toISOString() });
        } catch (e) { failure = e; break; }
      }
      // Whatever did land on the row is recorded, even if a later file failed (a retry would otherwise duplicate it).
      let saved = null;
      if (added.length) {
        for (let attempt = 0; attempt < 3 && !saved; attempt++) {
          const cur = await readRec(container, id);
          const base = isStale(cur, job) ? fresh(job, me, myKey) : (cur ? { ...cur } : fresh(job, me, myKey));
          delete base._rid; delete base._self; delete base._attachments; delete base._ts; delete base._etag;
          base.date = job.date; base.project = job.project;
          base.photos = [...(base.photos || []), ...added].slice(-PHOTOS_PER_JOB);
          base.photosSkipped = false; // photos were added after all
          try { saved = await writeRec(container, cur, base); }
          catch (e) { if (!(e instanceof JobDayError) || attempt === 2) throw e; } // lost a race with another save: read again and retry
        }
        audit(context, user, 'jobday.photos', { jobId: job.id, added: added.length });
      }
      if (failure) {
        if (failure instanceof JobDayError) throw failure;
        context.log(`jobday: photo upload failed (${String((failure && failure.message) || failure).slice(0, 120)})`);
        throw bad(502, added.length ? `Added ${added.length} of ${files.length} photos, then it stopped. Try the rest again.` : 'Could not add the photo right now. Try again.');
      }
      // Refresh the site's copy so the new 📎 shows on the job (the client skips it for all but the last photo).
      if (form.get('refresh') !== '0') { try { await runSync(context, true); } catch (e) { context.log('jobday: refresh after photos failed'); } }
      return { jsonBody: { ok: true, mine: pub(saved), added: added.length } };
    } catch (e) {
      return fail(e, context);
    }
  },
});

module.exports = { windowFor, pickTime, PREFIX };
