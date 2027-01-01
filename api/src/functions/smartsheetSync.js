const { app } = require('@azure/functions');
const { getContainer } = require('../lib/cosmos');
const { fetchSheet, fetchSheetVersion, transformSheetToDispatch, resolveColumns } = require('../lib/smartsheet');
const { safeEqual } = require('../lib/secure');
const { sendMail, listUsers, matchDirectoryUser } = require('../lib/graph');
const { diffJobs, recordAlerts, pruneAlerts } = require('../lib/jobAlerts');
const { pushToPerson } = require('../lib/webpush');

const CONTAINER_ID = 'dispatch';
const STATE_DOC_ID = 'state';
const SYNC_DOC_ID = 'smartsheet-sync-state';
const ALERT_FROM = 'Ericy@jetcityit.com';

async function readSyncState(container) {
  try {
    const { resource } = await container.item(SYNC_DOC_ID, SYNC_DOC_ID).read();
    return resource || null;
  } catch (e) {
    if (e.code === 404) return null;
    throw e;
  }
}

// name -> company email: the sheet's own contact list first, then the company directory (fetched once, and
// only if someone is missing), the same two-step lookup the crew assignment write-back uses.
function makeEmailResolver(sheet) {
  const { emailToName } = resolveColumns(sheet);
  const nameToEmail = new Map();
  emailToName.forEach((name, email) => nameToEmail.set(name, email));
  let directory = null;
  return async (name) => {
    const known = nameToEmail.get(name);
    if (known) return known;
    if (directory === null) {
      try { directory = await listUsers(); } catch (e) { directory = []; }
    }
    return matchDirectoryUser(name, directory);
  };
}

// Mirrors the "JCIT 2026 Crew Calendar" Smartsheet into the shared dispatch
// doc that both the Manager Dispatch view and Crew calendar read from.
// Smartsheet is the sole source of truth now — this always fully replaces
// workers/jobs with what's currently in the sheet, it does not merge.
// Skips the (expensive) transform+write entirely when the sheet's
// modifiedAt hasn't changed since the last check (unless force is set —
// used to bypass that cache after a transform-logic change, since the
// cache only tracks whether the *sheet* changed, not the code).
// `muteJobIds`: jobs whose job alerts this run should not send (a shift swap sends its own, clearer ones).
// `muteSelf`: { key, jobId, fields } of whoever just saved an edit. They are not told about their own change to that
// job (only those fields, when given); anything else that changed in the same sync still reaches them.
async function runSync(context, force, { muteJobIds, muteSelf } = {}) {
  const container = getContainer(CONTAINER_ID);
  const syncState = await readSyncState(container);
  let sheet = await fetchSheet();
  const now = new Date().toISOString();

  if (!force && syncState && syncState.lastSheetModifiedAt === sheet.modifiedAt) {
    context.log('Smartsheet unchanged since last sync, skipping.');
    await container.items.upsert({ ...syncState, id: SYNC_DOC_ID, lastCheckedAt: now, lastSheetVersion: sheet.version != null ? sheet.version : (syncState.lastSheetVersion ?? null) });
    return { synced: false, jobCount: syncState.jobCount, workerCount: syncState.workerCount };
  }

  // The write is conditional on the state it replaces, and the job alerts are the difference between exactly
  // that stored state and this one. Two syncs running at once (the schedule plus a crew change on the site)
  // therefore can't both alert for the same change. If a newer sync got in first (our write is refused, or
  // the stored state came from a later read of the sheet than ours), we start again from the sheet as it is
  // now rather than writing our older copy over theirs, which would undo their change and then re-announce it.
  const stateRef = container.item(STATE_DOC_ID, STATE_DOC_ID);
  let workers, jobs, clientOptions;
  let events = [];
  let wrote = false;
  for (let attempt = 0; attempt < 4 && !wrote; attempt++) {
    if (attempt > 0) sheet = await fetchSheet();
    ({ workers, jobs, clientOptions } = transformSheetToDispatch(sheet));
    const stateDoc = {
      id: STATE_DOC_ID,
      workers,
      jobs,
      clientOptions: clientOptions || [],
      updatedBy: 'smartsheet-sync',
      updatedAt: now,
      source: 'smartsheet',
      sheetModifiedAt: sheet.modifiedAt || null,
    };
    let prev = null;
    try {
      ({ resource: prev } = await stateRef.read());
    } catch (e) {
      if (e.code !== 404) throw e;
    }
    if (!prev || !prev._etag) { await container.items.upsert(stateDoc); wrote = true; break; } // first state: nothing to compare with
    if (prev.sheetModifiedAt && sheet.modifiedAt && prev.sheetModifiedAt > sheet.modifiedAt) continue;
    try {
      await stateRef.replace(stateDoc, { accessCondition: { type: 'IfMatch', condition: prev._etag } });
      events = diffJobs(prev.jobs, jobs);
      wrote = true;
    } catch (e) {
      if (e.code === 412 || e.statusCode === 412) continue;
      throw e;
    }
  }
  if (muteJobIds && muteJobIds.length) events = events.filter((e) => !muteJobIds.includes(e.jobId));
  if (muteSelf) {
    events = events.map((e) => {
      if (e.kind !== 'changed' || e.toKey !== muteSelf.key || e.jobId !== muteSelf.jobId) return e;
      const changes = muteSelf.fields ? e.changes.filter((c) => !muteSelf.fields.includes(c.field)) : [];
      return changes.length ? { ...e, changes } : null;
    }).filter(Boolean);
  }
  if (!wrote) {
    // Other syncs kept getting in first; they hold newer data than ours. The next scheduled sync catches up.
    context.log('Smartsheet sync: a newer sync kept getting in first, nothing written this time.');
    return { synced: false, jobCount: syncState ? syncState.jobCount : 0, workerCount: syncState ? syncState.workerCount : 0 };
  }

  await container.items.upsert({
    id: SYNC_DOC_ID,
    lastSheetModifiedAt: sheet.modifiedAt,
    lastSheetVersion: sheet.version != null ? sheet.version : null,
    lastCheckedAt: now,
    lastSyncedAt: now,
    jobCount: jobs.length,
    workerCount: workers.length,
  });

  context.log(`Smartsheet synced: ${jobs.length} jobs, ${workers.length} workers.`);
  // Job alerts (see lib/jobAlerts.js) are best effort: the sync above is already saved.
  try {
    if (events.length) {
      const log = (m) => context.log(m);
      const r = await recordAlerts(container, events, { sendMail, resolveEmail: makeEmailResolver(sheet), from: ALERT_FROM, sendPush: (toKey, payload) => pushToPerson(container, toKey, payload, { log }), log });
      context.log(`Job alerts: ${events.length} changes, ${r.stored} stored, ${r.emailed} emailed, ${r.pushed || 0} pushed${r.suppressed ? ' (suppressed as a bulk edit)' : ''}.`);
    }
    await pruneAlerts(container);
  } catch (e) {
    context.log(`Job alerts failed (the sync itself is fine): ${String((e && e.message) || e).slice(0, 200)}`);
  }
  return { synced: true, jobCount: jobs.length, workerCount: workers.length };
}

// Azure Static Web Apps' *managed* Functions integration only supports
// HTTP-triggered functions — Timer triggers are silently never invoked
// there (a real, documented limitation, not a config mistake). So this
// runs as a plain HTTP endpoint instead, called on a schedule by a GitHub
// Actions cron workflow (.github/workflows/smartsheet-sync-schedule.yml).
// Guarded by a shared secret rather than user auth, since the caller is a
// GitHub Actions job, not a signed-in @jetcityit.com user.
app.http('smartsheetSync', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'smartsheet-sync',
  handler: async (request, context) => {
    const expected = process.env.SYNC_SECRET;
    const provided = request.headers.get('x-sync-secret') || '';
    if (!expected || !safeEqual(provided, expected)) {
      return { status: 401, jsonBody: { error: 'Invalid or missing sync secret' } };
    }

    try {
      const force = new URL(request.url).searchParams.get('force') === 'true';
      const result = await runSync(context, force);
      await eveningReminder(context);
      return { jsonBody: result };
    } catch (e) {
      context.error('Smartsheet sync failed:', e);
      return { status: 500, jsonBody: { error: 'Sync failed' } };
    }
  },
});

// The "Tomorrow" phone reminder rides along (it does nothing outside the evening). Never fails its caller.
async function eveningReminder(context) {
  try { await require('../lib/tomorrowPush').maybeSendTomorrow(getContainer(CONTAINER_ID), { log: (m) => context.log(m) }); }
  catch (e) { context.log(`tomorrow reminder failed: ${String((e && e.message) || e).slice(0, 200)}`); }
}

// The cheap check behind the site's 5-minute auto-refresh (POST /api/dispatch/sync-check). GitHub's schedule
// for /smartsheet-sync really fires every 6–18 hours, not every 10 minutes, so without this an edit made
// straight in Smartsheet could take hours to reach the board. Every open board calls this, so:
//   - at most one real check per CHECK_EVERY_MS across everyone (lastCheckedAt in the sync-state doc; two
//     callers in the same instant can both check, which runSync already handles safely);
//   - a check is one tiny Smartsheet call (the sheet's version number); only when that moved does it run the
//     normal sync, which downloads the sheet, writes the board and sends job alerts.
const CHECK_EVERY_MS = 60 * 1000;
async function checkForChanges(context) {
  const container = getContainer(CONTAINER_ID);
  const syncState = await readSyncState(container);
  const nowMs = Date.now();
  const last = syncState && Date.parse(syncState.lastCheckedAt || '');
  if (last && nowMs - last < CHECK_EVERY_MS) return { checked: false, changed: false };

  const version = await fetchSheetVersion();
  if (syncState && version != null && syncState.lastSheetVersion != null && Number(syncState.lastSheetVersion) === version) {
    await container.items.upsert({ ...syncState, id: SYNC_DOC_ID, lastCheckedAt: new Date(nowMs).toISOString() });
    return { checked: true, changed: false };
  }
  // Version moved (or we've never recorded one): the normal sync. Not forced, so it still skips the
  // transform+write if the sheet's modifiedAt turns out unchanged.
  const r = await runSync(context, false);
  return { checked: true, changed: !!r.synced };
}

module.exports = { runSync, checkForChanges, eveningReminder };
