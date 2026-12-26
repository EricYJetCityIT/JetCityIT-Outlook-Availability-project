const { app } = require('@azure/functions');
const { requireUser, authErrorResponse } = require('../lib/auth');
const { getContainer } = require('../lib/cosmos');
const { normNameKey } = require('../lib/nameKey');
const { NOTIF_PREFIX, PREFS_PREFIX, keepSince } = require('../lib/jobAlerts');

// The in-app bell: the job alerts addressed to the signed-in person (see lib/jobAlerts.js). Everyone signed in
// gets their OWN list only; the person is found by the same name key the alerts were stored under, so a tech can
// never read or mark anyone else's. Nothing here is editor-only because nothing here is anyone else's.
const CONTAINER_ID = 'dispatch';
const LIST_MAX = 50;
const MARK_MAX = 200;

const keyOf = (user) => normNameKey(user.name);
const q = (container, query, parameters) => container.items.query({ query, parameters }).fetchAll().then((r) => r.resources);

async function readPrefs(container, toKey) {
  try {
    const { resource } = await container.item(PREFS_PREFIX + toKey, PREFS_PREFIX + toKey).read();
    return { emailOff: !!(resource && resource.emailOff), tomorrowOff: !!(resource && resource.tomorrowOff) };
  } catch (e) {
    if (e.code === 404) return { emailOff: false, tomorrowOff: false };
    throw e;
  }
}

// GET /api/notifications            -> { items:[...newest 50], unread, prefs }
// GET /api/notifications?summary=1  -> { unread }  (what the page polls for the red count)
app.http('notifications', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'notifications',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      const toKey = keyOf(user);
      if (!toKey) return { jsonBody: { items: [], unread: 0, prefs: { emailOff: false } } };
      const container = getContainer(CONTAINER_ID);
      // only the last week: older alerts are cleared (pruneAlerts deletes them) and never shown or counted in the meantime
      const mine = [{ name: '@p', value: NOTIF_PREFIX }, { name: '@k', value: toKey }, { name: '@since', value: keepSince() }];
      const countUnread = () => q(container, 'SELECT VALUE COUNT(1) FROM c WHERE STARTSWITH(c.id, @p) AND c.toKey = @k AND c.at >= @since AND c.read = false', mine).then((r) => r[0] || 0);

      if (new URL(request.url).searchParams.get('summary') === '1') return { jsonBody: { unread: await countUnread() } };

      const [items, unread, prefs] = await Promise.all([
        q(container, `SELECT TOP ${LIST_MAX} c.id, c.kind, c.jobId, c.title, c.detail, c.at, c.read, c.emailed FROM c WHERE STARTSWITH(c.id, @p) AND c.toKey = @k AND c.at >= @since ORDER BY c.at DESC`, mine),
        countUnread(),
        readPrefs(container, toKey),
      ]);
      return { jsonBody: { items, unread, prefs } };
    } catch (e) {
      return authErrorResponse(e, context);
    }
  },
});

// POST /api/notifications/read  { all: true } or { ids: ['notif:...'] }
app.http('notificationsRead', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'notifications/read',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      const toKey = keyOf(user);
      if (!toKey) return { jsonBody: { ok: true, marked: 0 } };
      const body = await request.json().catch(() => ({}));
      const container = getContainer(CONTAINER_ID);
      const base = [{ name: '@p', value: NOTIF_PREFIX }, { name: '@k', value: toKey }];
      // Only this person's unread alerts can be selected, whatever ids the request names.
      let rows;
      if (body && body.all === true) {
        rows = await q(container, `SELECT TOP ${MARK_MAX} c.id FROM c WHERE STARTSWITH(c.id, @p) AND c.toKey = @k AND c.read = false`, base);
      } else if (body && Array.isArray(body.ids) && body.ids.length) {
        const ids = body.ids.filter((i) => typeof i === 'string' && i.startsWith(NOTIF_PREFIX)).slice(0, MARK_MAX);
        rows = ids.length
          ? await q(container, 'SELECT c.id FROM c WHERE STARTSWITH(c.id, @p) AND c.toKey = @k AND c.read = false AND ARRAY_CONTAINS(@ids, c.id)', [...base, { name: '@ids', value: ids }])
          : [];
      } else {
        return { status: 400, jsonBody: { error: 'Send { all: true } or { ids: [...] }' } };
      }
      await Promise.all(rows.map((r) => container.item(r.id, r.id).patch([{ op: 'set', path: '/read', value: true }]).catch(() => {})));
      return { jsonBody: { ok: true, marked: rows.length } };
    } catch (e) {
      return authErrorResponse(e, context);
    }
  },
});

// PUT /api/notifications/prefs  { emailOff: true|false }  -- the person's own "email me about job changes" switch
app.http('notificationsPrefs', {
  methods: ['PUT'],
  authLevel: 'anonymous',
  route: 'notifications/prefs',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      const toKey = keyOf(user);
      if (!toKey) return { status: 400, jsonBody: { error: 'No name on this sign-in' } };
      const body = await request.json().catch(() => null);
      const given = ['emailOff', 'tomorrowOff'].filter((k) => body && typeof body[k] === 'boolean');
      if (!given.length) return { status: 400, jsonBody: { error: 'emailOff or tomorrowOff must be true or false' } };
      const id = PREFS_PREFIX + toKey;
      const container = getContainer(CONTAINER_ID);
      const prefs = await readPrefs(container, toKey); // one switch must not reset the other
      given.forEach((k) => { prefs[k] = body[k]; });
      await container.items.upsert({ id, type: 'notifprefs', toKey, ...prefs, updatedAt: new Date().toISOString() });
      return { jsonBody: { ok: true, prefs } };
    } catch (e) {
      return authErrorResponse(e, context);
    }
  },
});
