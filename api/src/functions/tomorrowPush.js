// POST /api/tomorrow-reminder   (header x-sync-secret)   ?dry=1 counts without sending
// Called on a schedule (infra/reminder-logicapp.json). The same send also piggybacks on the Smartsheet sync and the
// board's refresh check, which work without that schedule but only when something calls them in the evening.
const { app } = require('@azure/functions');
const { getContainer } = require('../lib/cosmos');
const { safeEqual } = require('../lib/secure');
const { maybeSendTomorrow } = require('../lib/tomorrowPush');
const { checkForChanges } = require('./smartsheetSync');

app.http('tomorrowReminder', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'tomorrow-reminder',
  handler: async (request, context) => {
    const expected = process.env.SYNC_SECRET;
    if (!expected || !safeEqual(request.headers.get('x-sync-secret') || '', expected)) return { status: 401, jsonBody: { error: 'Invalid or missing sync secret' } };
    try {
      const dry = new URL(request.url).searchParams.get('dry') === '1';
      if (!dry) { try { await checkForChanges(context); } catch (e) { context.log('tomorrow reminder: sheet check failed'); } }
      return { jsonBody: await maybeSendTomorrow(getContainer('dispatch'), { dry, log: (m) => context.log(m) }) };
    } catch (e) {
      context.error('tomorrow reminder failed:', e);
      return { status: 500, jsonBody: { error: 'Reminder failed' } };
    }
  },
});
