const { app } = require('@azure/functions');
const { getContainer } = require('../lib/cosmos');
const { safeEqual } = require('../lib/secure');
const { sendMail } = require('../lib/graph');
const { audit } = require('../lib/audit');
const { gather, buildDigest } = require('../lib/managerDigest');

// Monday morning email to the managers: workload problems, crew spots still to fill, missing daily reports, the
// next four weeks against what the crew can do, and who hasn't submitted availability. Called by a GitHub
// Actions cron (managed Functions can't run timers) with the shared SYNC_SECRET, like the other scheduled
// jobs. ?dry=1 returns what the email would say and sends nothing.
const SENDER = 'Ericy@jetcityit.com';
// "a@jetcityit.com", "Name <a@jetcityit.com>", separated by commas or semicolons; anything else is dropped.
const recipients = () => String(process.env.MANAGER_DIGEST_TO || process.env.FEEDBACK_NOTIFY_TO || SENDER).split(/[,;]/)
  .map((s) => { const m = /<([^>]+)>/.exec(s); return (m ? m[1] : s).trim(); })
  .filter((s) => /^[^@\s]+@jetcityit\.com$/i.test(s));

app.http('managerDigest', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'manager-digest',
  handler: async (request, context) => {
    const expected = process.env.SYNC_SECRET;
    const provided = request.headers.get('x-sync-secret') || '';
    if (!expected || !safeEqual(provided, expected)) return { status: 401, jsonBody: { error: 'Invalid or missing sync secret' } };
    try {
      const dry = ['1', 'true'].includes((request.query.get('dry') || '').toLowerCase());
      const data = await gather({ dispatch: getContainer('dispatch'), avail: getContainer('availability') });
      const { subject, html, items, counts } = buildDigest(data);
      const to = recipients();
      if (!to.length) return { status: 500, jsonBody: { error: 'No valid recipient: set MANAGER_DIGEST_TO to @jetcityit.com addresses' } };
      if (dry) return { jsonBody: { dryRun: true, to, subject, items, counts } };
      let sent = 0;
      for (const address of to) {
        try { await sendMail({ from: SENDER, to: address, subject, html }); sent++; }
        catch (e) { context.log(`manager digest: could not send to one recipient (${String(e && e.message).slice(0, 100)})`); }
      }
      audit(context, null, 'managerDigest.sent', { recipients: to.length, sent, items: items.length });
      // Nothing delivered must not look like success (the scheduled run would stay green). Part delivered is a 200, so
      // a retry can't mail the same digest twice to the people who already have it.
      if (!sent) return { status: 502, jsonBody: { error: 'The digest could not be sent to anyone', of: to.length } };
      return { jsonBody: { sent, of: to.length, subject, counts } };
    } catch (e) {
      context.log(`manager digest failed: ${String((e && e.message) || e).slice(0, 200)}`);
      return { status: 500, jsonBody: { error: 'Digest failed' } };
    }
  },
});
