const { app } = require('@azure/functions');
const { requireUser, requireAccessKnown, authErrorResponse } = require('../lib/auth');
const { getContainer } = require('../lib/cosmos');
const { readInactive, applyInactive } = require('../lib/crewInactive');

const CONTAINER_ID = 'dispatch';
const DOC_ID = 'state';

// Mirrors the JCITDispatch module's load() — a single shared document
// holding the whole worker roster + job list. The Smartsheet sync
// (smartsheetSync.js, a timer trigger) is now the sole writer of this
// document, pulling from the "JCIT 2026 Crew Calendar" sheet — PUT is
// rejected so jobs/roster are only ever edited in Smartsheet, never here.
app.http('dispatch', {
  methods: ['GET', 'PUT'],
  authLevel: 'anonymous',
  route: 'dispatch',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      const container = getContainer(CONTAINER_ID);

      if (request.method === 'GET') {
        try {
          // The inactive-crew list is read at the same time as the schedule (two reads in a row cost a second round trip).
          const inactiveP = readInactive(container).then((v) => ({ v }), (e) => ({ e }));
          // The page can say which version it already holds (?v=). The version is the schedule document's etag plus the
          // inactive-list version and the caller's editor flag, so "unchanged" is only ever answered when the page
          // would have received exactly the same payload. Cosmos itself is asked "only if changed" (a 304 is cheap).
          const wanted = String(request.query.get('v') || '').slice(0, 300);
          const readState = async (tag) => {
            try {
              const r = await container.item(DOC_ID, DOC_ID).read(tag ? { accessCondition: { type: 'IfNoneMatch', condition: tag } } : undefined);
              if (r && r.statusCode === 304) return { notModified: true };
              return { resource: r && r.resource };
            } catch (e) {
              if (e && e.code === 304) return { notModified: true };
              throw e;
            }
          };
          let st = await readState(wanted.split('|')[0]);
          // The inactive-crew list (see lib/crewInactive.js) is laid over the synced roster here,
          // so it takes effect immediately and survives every re-sync. If it can't be read the
          // board still loads (everyone shows), the failure is logged, and editors are told the
          // list is unavailable (inactiveError) so the Team screen can't mistake "unreadable" for
          // "empty" and save over the real list.
          let inactive = { names: [], version: '' }, inactiveError = false;
          const ir = await inactiveP;
          if (ir.e) { inactiveError = true; context.error('inactive crew list unreadable', ir.e); } else inactive = ir.v;
          if (!user.isEditor) requireAccessKnown(user); // 503 rather than a non-editor payload when a page-granted editor can't be recognised right now
          const etag = st.notModified ? wanted.split('|')[0] : String((st.resource && st.resource._etag) || '');
          const version = etag && !inactiveError ? `${etag}|${inactive.version || ''}|${user.isEditor ? 1 : 0}` : '';
          if (version && wanted === version) return { jsonBody: { unchanged: true, version } };
          if (st.notModified) st = await readState(''); // the schedule is the same but the inactive list or the caller's role is not: send the whole answer
          const resource = st.resource;
          const extra = user.isEditor ? { inactiveNames: inactiveError ? [] : inactive.names, inactiveVersion: inactive.version, inactiveError } : { inactiveNames: [] };
          return {
            jsonBody: resource
              ? { workers: applyInactive(resource.workers, inactive.names), ...extra, jobs: resource.jobs, clientOptions: resource.clientOptions || [], updatedAt: resource.updatedAt || null, source: resource.source || null, version }
              : { workers: [], ...extra, jobs: [], clientOptions: [], updatedAt: null, source: null },
          };
        } catch (e) {
          if (e.code === 404) return { jsonBody: { workers: [], jobs: [], clientOptions: [], updatedAt: null, source: null } };
          throw e;
        }
      }

      return {
        status: 409,
        jsonBody: { error: 'Dispatch data now syncs automatically from the "JCIT 2026 Crew Calendar" Smartsheet — edit jobs there instead.' },
      };
    } catch (e) {
      return authErrorResponse(e, context);
    }
  },
});
