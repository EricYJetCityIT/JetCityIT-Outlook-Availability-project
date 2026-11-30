const { app } = require('@azure/functions');
const { requireUser, authErrorResponse } = require('../lib/auth');
const { getContainer } = require('../lib/cosmos');
const { normNameKey } = require('../lib/nameKey');
const { getVapid, saveSubscription, removeSubscription, isPushEndpoint } = require('../lib/webpush');

// Where a phone (or browser) registers to get the job alerts as push notifications. Everyone signed in manages
// only their own devices: they are filed under the same name key the alerts use, so there is no way to name
// someone else's. Only the PUBLIC key is ever returned.
const CONTAINER_ID = 'dispatch';
const keyOf = (user) => normNameKey(user.name);

// GET /api/push/key -> { publicKey }
app.http('pushKey', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'push/key',
  handler: async (request, context) => {
    try {
      await requireUser(request);
      const vapid = await getVapid(getContainer(CONTAINER_ID));
      return { jsonBody: { publicKey: vapid.publicKey } };
    } catch (e) {
      return authErrorResponse(e, context);
    }
  },
});

// POST /api/push/subscribe { endpoint, keys: { p256dh, auth } }
app.http('pushSubscribe', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'push/subscribe',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      const toKey = keyOf(user);
      if (!toKey) return { status: 400, jsonBody: { error: 'No name on this sign-in' } };
      const body = await request.json().catch(() => null);
      if (!body || !isPushEndpoint(body.endpoint)) return { status: 400, jsonBody: { error: 'Not a push registration this site accepts' } };
      const ok = await saveSubscription(getContainer(CONTAINER_ID), toKey, body);
      if (!ok) return { status: 400, jsonBody: { error: 'Not a valid push registration' } };
      return { jsonBody: { ok: true } };
    } catch (e) {
      return authErrorResponse(e, context);
    }
  },
});

// POST /api/push/unsubscribe { endpoint }
app.http('pushUnsubscribe', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'push/unsubscribe',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      const toKey = keyOf(user);
      const body = await request.json().catch(() => null);
      if (!toKey || !body || typeof body.endpoint !== 'string' || body.endpoint.length > 600) return { status: 400, jsonBody: { error: 'endpoint required' } };
      await removeSubscription(getContainer(CONTAINER_ID), toKey, body.endpoint);
      return { jsonBody: { ok: true } };
    } catch (e) {
      return authErrorResponse(e, context);
    }
  },
});
