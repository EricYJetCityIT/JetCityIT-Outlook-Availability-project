// Sends alerts that don't come from a sync (shift swap steps): the bell entry, the digest email and the phone
// push, through the same recordAlerts the sync uses (lib/jobAlerts.js). `events` are
// { name, toKey, kind, jobId, title, detail }. Best effort: never throws.

const { recordAlerts } = require('./jobAlerts');
const { sendMail, listUsers, matchDirectoryUser } = require('./graph');
const { pushToPerson } = require('./webpush');
const { fetchSheet, resolveColumns } = require('./smartsheet');

const ALERT_FROM = 'Ericy@jetcityit.com';

// name -> company email: the crew sheet's contacts first (read once, only if needed), then the directory.
function lazyEmailResolver() {
  let byName = null, directory = null;
  return async (name) => {
    if (byName === null) {
      byName = new Map();
      try { resolveColumns(await fetchSheet()).emailToName.forEach((n, email) => byName.set(n, email)); } catch (_) { /* directory below */ }
    }
    if (byName.get(name)) return byName.get(name);
    if (directory === null) { try { directory = await listUsers(); } catch (_) { directory = []; } }
    return matchDirectoryUser(name, directory);
  };
}

async function sendAlerts(container, events, { log = () => {} } = {}) {
  try {
    return await recordAlerts(container, events, {
      sendMail, resolveEmail: lazyEmailResolver(), from: ALERT_FROM,
      sendPush: (toKey, payload) => pushToPerson(container, toKey, payload, { log }), log,
    });
  } catch (e) {
    log(`alerts: could not send (${String((e && e.message) || e).slice(0, 120)})`);
    return { stored: 0, emailed: 0, pushed: 0, suppressed: false };
  }
}

module.exports = { sendAlerts, lazyEmailResolver, ALERT_FROM };
