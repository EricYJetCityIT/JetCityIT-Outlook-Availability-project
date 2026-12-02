const { app } = require('@azure/functions');
const { requireUser, requireTester, requireTesterOrPlanner, authErrorResponse, AuthError } = require('../lib/auth');
const ss = require('../lib/smartsheet');
const { logJobSheetActivity, listJobSheetActivity } = require('../lib/jobsheetActivity');
const { readRange, isDay, readTechDay } = require('../lib/jobsheetRollup');

// Auth failures (401/403/429) go through the shared handler; any other failure
// (e.g. a Smartsheet API error) returns its real message here. This tab is
// Testers-only, so surfacing the cause to the two testers is fine and makes the
// read path debuggable instead of a blank "Internal server error".
function jobsheetError(e, context) {
  if (e instanceof AuthError) return authErrorResponse(e, context);
  try { context.error(e); } catch (_) { /* logging must never break the response */ }
  return { status: 500, jsonBody: { error: String((e && e.message) || e || 'Unknown error') } };
}

// Best-effort "Completed By" stamp after a successful write (see recordCompletedBy): the tech's own save
// has already gone through, so a failure here is logged and never turned into a failed request.
async function completedBy(context, sheetId, rowId, columnId, opts, user) {
  try {
    await ss.recordCompletedBy(sheetId, rowId, columnId, { ...opts, name: user.name || user.upn });
  } catch (e) {
    try { context.warn('Completed By not recorded: ' + String((e && e.message) || e).slice(0, 300)); } catch (_) { /* logging must never break the response */ }
  }
}

// Job Sheets tab (Testers group). Serves a picker of the token's Smartsheet
// workspaces, the sheets inside whichever one is chosen, and one sheet's
// contents (items + live QA photos) to the in-app viewer, plus a write-back
// endpoint for the Notes/status columns. Gated to the Testers group; beyond
// that, the real access boundary is the app's SMARTSHEET_API_TOKEN's own
// Smartsheet permissions -- there is no app-side workspace allow-list, so a
// Tester can reach anything that token can see (same as every other
// Smartsheet-backed feature in this app; Job Sheets is no longer special-cased
// to one configured workspace). Every successful write also logs who/when to
// Cosmos (see jobsheetActivity.js) -- Smartsheet's own "modified by" is
// useless here since every write comes from the one shared app token.

// GET /api/jobsheet/workspaces — list every workspace the token can see, for
// the tab's workspace picker.
app.http('jobsheetWorkspaces', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'jobsheet/workspaces',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      requireTester(user);
      const workspaces = await ss.fetchAllWorkspaces();
      return { jsonBody: { workspaces } };
    } catch (e) {
      return jobsheetError(e, context);
    }
  },
});

// GET /api/jobsheet/search?q=<term> — account-wide sheet-name search, so a
// Tester can jump straight to a sheet without walking the workspace/sheet
// pickers. Returns [] for a missing/blank query rather than erroring.
app.http('jobsheetSearch', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'jobsheet/search',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      requireTesterOrPlanner(user); // Floor Plans (Project Planners) reads/writes through this too
      const params = new URL(request.url).searchParams;
      const q = (params.get('q') || '').trim();
      if (!q) return { jsonBody: { results: [], rows: [] } };
      // `cells=1` (the site's Search box) also returns rows whose cells match, such as a desk number. That reads
      // inside other people's sheets, so it is for Testers only; Planners still get the sheet names.
      if (params.get('cells') === '1' && user.isTester) {
        const { sheets, rows } = await ss.searchSmartsheet(q);
        return { jsonBody: { results: sheets, rows } };
      }
      const results = await ss.searchSheets(q);
      return { jsonBody: { results } };
    } catch (e) {
      return jobsheetError(e, context);
    }
  },
});

// GET /api/jobsheet/sheets?workspaceId=<id> — list the job sheets in one workspace.
app.http('jobsheetSheets', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'jobsheet/sheets',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      requireTester(user);
      const workspaceId = new URL(request.url).searchParams.get('workspaceId');
      if (!workspaceId) return { status: 400, jsonBody: { error: 'Missing workspaceId' } };
      const sheets = await ss.fetchWorkspaceSheets(workspaceId);
      return { jsonBody: { sheets: sheets.map((s) => ({ id: s.id, name: s.name })) } };
    } catch (e) {
      return jobsheetError(e, context);
    }
  },
});

// GET /api/jobsheet/sheet?id=<sheetId> — one sheet's viewer payload.
app.http('jobsheetSheet', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'jobsheet/sheet',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      requireTesterOrPlanner(user); // Floor Plans (Project Planners) reads/writes through this too
      const id = new URL(request.url).searchParams.get('id');
      if (!id) return { status: 400, jsonBody: { error: 'Missing sheet id' } };
      const view = await ss.fetchJobSheetView(id);
      return { jsonBody: view };
    } catch (e) {
      return jobsheetError(e, context);
    }
  },
});

// GET /api/jobsheet/activity?sheetId=<id> — the attribution log for one sheet
// (see jobsheetActivity.js), newest first. Powers the tab's Activity report
// (per-person summary + timeline). Testers-only.
app.http('jobsheetActivityList', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'jobsheet/activity',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      requireTesterOrPlanner(user); // Floor Plans (Project Planners) reads/writes through this too
      const params = new URL(request.url).searchParams;
      const sheetId = params.get('sheetId');
      if (!sheetId) return { status: 400, jsonBody: { error: 'Missing sheetId' } };
      // Optional ?limit=N (default 500, clamped to 5000 in listJobSheetActivity).
      // Floor Maps asks for more so a big floor's attribution isn't cut off.
      const limit = parseInt(params.get('limit') || '', 10);
      const items = await listJobSheetActivity(sheetId, Number.isFinite(limit) ? limit : undefined);
      return { jsonBody: { items } };
    } catch (e) {
      return jobsheetError(e, context);
    }
  },
});

// GET /api/jobsheet/techtracking?from=YYYY-MM-DD&to=YYYY-MM-DD — the per-tech,
// per-day, per-sheet rollup of the attribution log for the Manager view's Tech
// tracking tab (see jobsheetRollup.js). Both bounds are inclusive Pacific calendar
// days and either may be left off (open-ended). { records, truncated, healed,
// today }: truncated means some days were left out this time (a retry gets
// further). Testers-only, like the rest.
app.http('jobsheetTechTracking', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'jobsheet/techtracking',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      requireTester(user);
      const params = new URL(request.url).searchParams;
      const from = params.get('from') || null, to = params.get('to') || null;
      if ((from && !isDay(from)) || (to && !isDay(to))) {
        return { status: 400, jsonBody: { error: 'from and to must be YYYY-MM-DD days' } };
      }
      // An already-open page from before this route changed shape sends ?limit=; tell it to reload
      // rather than letting it read the new response as an empty report.
      if (params.has('limit')) return { status: 400, jsonBody: { error: 'Tech tracking was updated. Reload the page.' } };
      const out = await readRange(from, to);
      return { jsonBody: out };
    } catch (e) {
      return jobsheetError(e, context);
    }
  },
});

// GET /api/jobsheet/techday?user=<sign-in name>&day=YYYY-MM-DD — one tech's day as a time-ordered
// list of item visits across all their sheets (the Tech tracking "day timeline"). Pacific calendar
// day, same visit / time-on-item rules as the rollups. Testers-only, like the rest.
app.http('jobsheetTechDay', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'jobsheet/techday',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      requireTester(user);
      const params = new URL(request.url).searchParams;
      const who = String(params.get('user') || '').trim(), day = params.get('day') || '';
      if (!who || who.length > 200) return { status: 400, jsonBody: { error: 'Missing user' } };
      if (!isDay(day)) return { status: 400, jsonBody: { error: 'day must be a YYYY-MM-DD day' } };
      return { jsonBody: await readTechDay(day, who) };
    } catch (e) {
      return jobsheetError(e, context);
    }
  },
});

// POST /api/jobsheet/cell — writes one cell (Notes text / status checkbox) back
// to a row. Testers-only. Body: { sheetId, rowId, columnId, value, capturedAt,
// rowLabel, columnLabel, sheetName, durationSec, sessionId }. The last six are
// attribution/job-costing context (see jobsheetActivity.js) -- optional, but
// the client always sends them; capturedAt is when the tech made the edit,
// which for an offline-queued write can be well before this request actually
// reaches us; durationSec is the item-open->save elapsed time, already capped
// client-side and re-checked server-side; sessionId ties together every save
// made during the same open, so the report can dedupe instead of summing each
// save's duration (which would double-count -- see jsItemSessionId).
app.http('jobsheetCell', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'jobsheet/cell',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      requireTesterOrPlanner(user); // Floor Plans (Project Planners) reads/writes through this too
      const body = await request.json().catch(() => null);
      if (!body || !body.sheetId || !body.rowId || !body.columnId) {
        return { status: 400, jsonBody: { error: 'Missing sheetId, rowId, or columnId' } };
      }
      await ss.updateJobSheetCell(body.sheetId, body.rowId, body.columnId, body.value);
      await logJobSheetActivity({
        sheetId: body.sheetId, sheetName: body.sheetName, rowId: body.rowId, rowLabel: body.rowLabel,
        columnId: body.columnId, columnLabel: body.columnLabel, action: 'cell',
        user: user.upn, userName: user.name, capturedAt: body.capturedAt, durationSec: body.durationSec,
        sessionId: body.sessionId,
      }, context);
      // A checkbox tick/untick may be the item's completion: stamp / clear "Completed By" on the row.
      if (typeof body.value === 'boolean') {
        await completedBy(context, body.sheetId, body.rowId, body.columnId, { checked: body.value }, user);
      }
      return { jsonBody: { ok: true } };
    } catch (e) {
      return jobsheetError(e, context);
    }
  },
});

// POST /api/jobsheet/photo-upload — uploads a photo INTO a cell (a QA Pic /
// Before / After column), the write side of the photo columns the read path
// already renders. multipart/form-data: sheetId, rowId, columnId (the "c123"
// key as returned by /sheet -- the leading "c" is stripped to get the numeric
// Smartsheet columnId, same convention /cell already uses) + one file part.
// Testers-only. Nothing is stored on our side; the bytes stream straight to
// Smartsheet's cellimages endpoint (see addCellImage).
const JS_PHOTO_MAX_BYTES = 15 * 1024 * 1024; // 15 MB — phone camera photos, not scans
app.http('jobsheetPhotoUpload', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'jobsheet/photo-upload',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      requireTesterOrPlanner(user); // Floor Plans (Project Planners) reads/writes through this too
      let form;
      try { form = await request.formData(); } catch (e) { return { status: 400, jsonBody: { error: 'Expected a multipart file upload' } }; }
      const sheetId = form.get('sheetId');
      const rowId = form.get('rowId');
      const rawColumnKey = form.get('columnId');
      if (!sheetId || !rowId || !rawColumnKey) {
        return { status: 400, jsonBody: { error: 'Missing sheetId, rowId, or columnId' } };
      }
      const columnId = String(rawColumnKey).replace(/^c/, '');
      let file = null;
      for (const value of form.values()) {
        if (value && typeof value === 'object' && typeof value.arrayBuffer === 'function') { file = value; break; }
      }
      if (!file) return { status: 400, jsonBody: { error: 'No photo was uploaded' } };
      if (!/^image\//i.test(file.type || '') && !/\.(jpe?g|png|gif|webp|heic|heif|bmp)$/i.test(file.name || '')) {
        return { status: 400, jsonBody: { error: 'Only image files are allowed' } };
      }
      const bytes = Buffer.from(await file.arrayBuffer());
      if (!bytes.length) return { status: 400, jsonBody: { error: 'Empty file' } };
      if (bytes.length > JS_PHOTO_MAX_BYTES) return { status: 400, jsonBody: { error: 'Photo is too large (max 15 MB)' } };
      await ss.addCellImage(sheetId, rowId, columnId, file.name || 'photo.jpg', file.type || 'image/jpeg', bytes);
      await logJobSheetActivity({
        sheetId, sheetName: form.get('sheetName'), rowId, rowLabel: form.get('rowLabel'),
        columnId, columnLabel: form.get('columnLabel'), action: 'photo',
        user: user.upn, userName: user.name, capturedAt: form.get('capturedAt'), durationSec: form.get('durationSec'),
        sessionId: form.get('sessionId'),
      }, context);
      await completedBy(context, sheetId, rowId, columnId, { photo: true }, user);
      return { jsonBody: { ok: true } };
    } catch (e) {
      return jobsheetError(e, context);
    }
  },
});

// GET /api/jobsheet/photo?u=<encoded signed url> — streams one QA cell-image.
// Anonymous by necessity (an <img> tag can't send our custom auth header), but
// the capability is the signed url itself: it's only handed out by the
// Testers-gated /sheet endpoint, is short-lived, and is validated here to be a
// Smartsheet-signed, non-expired image-proxy url (SSRF guard — never fetches an
// arbitrary host).
app.http('jobsheetPhoto', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'jobsheet/photo',
  handler: async (request, context) => {
    try {
      const u = new URL(request.url).searchParams.get('u');
      if (!u) return { status: 400, jsonBody: { error: 'Missing image url' } };
      let target;
      try { target = new URL(u); } catch (_) { return { status: 400, jsonBody: { error: 'Bad image url' } }; }
      if (target.protocol !== 'https:' || target.hostname !== 'aws.smartsheet.com' || !target.pathname.startsWith('/storageProxy/')) {
        return { status: 403, jsonBody: { error: 'Image host not permitted' } };
      }
      if (!target.searchParams.get('hmac')) return { status: 403, jsonBody: { error: 'Unsigned image url' } };
      const exp = target.searchParams.get('expirationDate');
      if (exp && new Date(exp).getTime() < Date.now()) return { status: 410, jsonBody: { error: 'Image link expired' } };
      const { contentType, bytes } = await ss.fetchImageBytes(u);
      return { status: 200, headers: { 'Content-Type': contentType, 'Cache-Control': 'private, max-age=300' }, body: bytes };
    } catch (e) {
      return jobsheetError(e, context);
    }
  },
});
