// Phone push for the job alerts (see lib/jobAlerts.js): the server's push identity (VAPID keys), the phones
// people have registered, and the send.
//
// Each person can register several devices. A device registration is { endpoint, keys:{p256dh,auth} } from the
// browser's PushManager; it is stored as 'pushsub:<name key>:<hash of endpoint>' in the dispatch container.
//
// The endpoint is a URL the BROWSER chose but our server will POST to, so it is only ever accepted (and only
// ever used) when it is https on one of the real push services' hosts. Anything else could turn a registration
// into a way to make the server call an arbitrary address.
//
// The sending library (`web-push`) is loaded only when a push is actually sent, so if it is ever missing the
// sync and everything else carry on and only the push is skipped.

const crypto = require('crypto');

const VAPID_DOC_ID = 'push-vapid';
const SUB_PREFIX = 'pushsub:';
const SUBJECT = 'mailto:Ericy@jetcityit.com';
const MAX_SUBS_PER_PERSON = 5;
const SEND_TIMEOUT_MS = 6000;

// Chrome / Edge / Android (FCM), Firefox (Mozilla autopush), Safari / iOS (Apple), Windows (WNS).
const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/i,
  /^updates\.push\.services\.mozilla\.com$/i,
  /^([a-z0-9-]+\.)*push\.apple\.com$/i,
  /^([a-z0-9-]+\.)*notify\.windows\.com$/i,
];

function isPushEndpoint(endpoint) {
  let u;
  try { u = new URL(String(endpoint)); } catch (_) { return false; }
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return false;
  return PUSH_HOSTS.some((re) => re.test(u.hostname));
}

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const BASE64URL = /^[A-Za-z0-9_-]+$/;

// The server's push identity. VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY app settings win if both are set; otherwise a
// key pair is made once and kept in the database (the private key never leaves the server).
async function getVapid(container) {
  const pub = process.env.VAPID_PUBLIC_KEY, priv = process.env.VAPID_PRIVATE_KEY;
  if (pub && priv) return { publicKey: pub, privateKey: priv };
  const read = async () => {
    try { return (await container.item(VAPID_DOC_ID, VAPID_DOC_ID).read()).resource || null; }
    catch (e) { if (e.code === 404) return null; throw e; }
  };
  const existing = await read();
  if (existing && existing.publicKey && existing.privateKey) return existing;
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const doc = { id: VAPID_DOC_ID, type: 'push-vapid', publicKey: b64url(ecdh.getPublicKey()), privateKey: b64url(ecdh.getPrivateKey()), createdAt: new Date().toISOString() };
  try {
    await container.items.create(doc);
    return doc;
  } catch (e) {
    if (e.code === 409) { const won = await read(); if (won) return won; } // someone else made it first: use theirs
    throw e;
  }
}

const subId = (toKey, endpoint) => `${SUB_PREFIX}${toKey}:${crypto.createHash('sha256').update(String(endpoint)).digest('hex').slice(0, 24)}`;

async function subsFor(container, toKey) {
  const { resources } = await container.items
    .query({ query: 'SELECT c.id, c.endpoint, c.keys, c.createdAt FROM c WHERE STARTSWITH(c.id, @p) AND c.toKey = @k', parameters: [{ name: '@p', value: SUB_PREFIX }, { name: '@k', value: toKey }] })
    .fetchAll();
  return resources;
}

// Stores (or refreshes) one device for a person. Returns false when the registration isn't acceptable.
async function saveSubscription(container, toKey, sub) {
  const keys = sub && sub.keys;
  if (!sub || !isPushEndpoint(sub.endpoint) || String(sub.endpoint).length > 600 || !keys
    || typeof keys.p256dh !== 'string' || typeof keys.auth !== 'string'
    || !BASE64URL.test(keys.p256dh) || !BASE64URL.test(keys.auth) || keys.p256dh.length > 130 || keys.auth.length > 40) return false;
  const id = subId(toKey, sub.endpoint);
  await container.items.upsert({ id, type: 'pushsub', toKey, endpoint: sub.endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth }, createdAt: new Date().toISOString() });
  // A device belongs to whoever registered it last. If this same phone was registered by someone else (a handed-over
  // or shared phone), that registration goes, so their alerts stop arriving here.
  const { resources: same } = await container.items
    .query({ query: 'SELECT c.id, c.toKey FROM c WHERE STARTSWITH(c.id, @p) AND c.endpoint = @e', parameters: [{ name: '@p', value: SUB_PREFIX }, { name: '@e', value: sub.endpoint }] })
    .fetchAll();
  await Promise.all(same.filter((d) => d.toKey !== toKey).map((d) => container.item(d.id, d.id).delete().catch(() => {})));
  // A person keeps at most MAX_SUBS_PER_PERSON devices: the oldest registrations go first.
  const all = (await subsFor(container, toKey)).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  await Promise.all(all.slice(MAX_SUBS_PER_PERSON).map((s) => container.item(s.id, s.id).delete().catch(() => {})));
  return true;
}

async function removeSubscription(container, toKey, endpoint) {
  const id = subId(toKey, endpoint);
  try { await container.item(id, id).delete(); } catch (e) { if (e.code !== 404) throw e; }
}

const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('push timed out')), ms))]);

function loadWebPush() {
  try { return require('web-push'); } catch (_) { return null; }
}

// Sends one notification { title, body, url } to every device a person has registered. Devices the push service
// says are gone (404 / 410) are forgotten. Never throws: returns { sent, failed, removed }. `webpush` can be passed
// in (tests); otherwise the real library is loaded here.
async function pushToPerson(container, toKey, payload, { log = () => {}, webpush, ttl = 86400 } = {}) {
  const result = { sent: 0, failed: 0, removed: 0 };
  const subs = (await subsFor(container, toKey)).filter((s) => isPushEndpoint(s.endpoint));
  if (!subs.length) return result;
  const wp = webpush || loadWebPush();
  if (!wp) { log('push: the web-push library is not installed, skipping phone notifications'); return result; }
  const vapid = await getVapid(container);
  wp.setVapidDetails(SUBJECT, vapid.publicKey, vapid.privateKey);
  const body = JSON.stringify({
    title: String(payload.title || 'Crew Calendar').slice(0, 100),
    body: String(payload.body || '').slice(0, 180),
    url: String(payload.url || '/'),
    tag: String(payload.tag || 'jcit-alerts'),
  });
  await Promise.all(subs.map(async (s) => {
    try {
      await withTimeout(wp.sendNotification({ endpoint: s.endpoint, keys: s.keys }, body, { TTL: ttl, urgency: 'normal', timeout: SEND_TIMEOUT_MS }), SEND_TIMEOUT_MS + 1000);
      result.sent++;
    } catch (e) {
      if (e && (e.statusCode === 404 || e.statusCode === 410)) {
        result.removed++;
        await container.item(s.id, s.id).delete().catch(() => {});
      } else {
        result.failed++;
        log(`push: send failed (${e && e.statusCode ? e.statusCode : String((e && e.message) || e).slice(0, 80)})`);
      }
    }
  }));
  return result;
}

module.exports = { SUB_PREFIX, isPushEndpoint, getVapid, subId, subsFor, saveSubscription, removeSubscription, pushToPerson };
