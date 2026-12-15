const { app } = require('@azure/functions');
const { createHash } = require('crypto');
const { requireUser, requireEditor, authErrorResponse } = require('../lib/auth');
const { getContainer } = require('../lib/cosmos');
const { checkRateLimit } = require('../lib/ratelimit');
const { audit } = require('../lib/audit');

// Problems the site notices on a person's own phone or computer (a save that failed, a sign-in that had to be
// repeated, a page error), so managers see them in Manager view > Problems before anyone has to complain.
// One small document per day per distinct problem, with a count and the people it happened to, so a problem that
// hits 40 people is one line, not 40. The text is cut short and scrubbed of addresses and tokens before it is kept,
// and the sender comes from the sign-in token, never from the request body. Only editors can read or clear them.
//   'clientlog:<day>:<hash>' = { kind, message, page, day, count, users[], firstAt, lastAt }
const CONTAINER_ID = 'dispatch';
const PREFIX = 'clientlog:';
const KINDS = ['save', 'sign-in', 'page-error', 'request'];
const MAX_MESSAGE = 240;
const MAX_PAGE = 40;
const MAX_EVENTS = 5;               // per request
const MAX_USERS = 20;               // people remembered per problem per day
const MAX_BODY = 8000;              // bytes of request body
const MAX_DISTINCT_PER_DAY = 100;   // different problems kept per day; the rest are counted together
const SEND_LIMIT = 60;              // EVENTS per person per hour (in memory; fails open)
const SEND_WINDOW_MS = 60 * 60 * 1000;
const SHOW_DAYS = 7;
const KEEP_DAYS = 14;
const OTHER_MESSAGE = 'Other problems (too many different ones today to list each)';
const LIST_LIMIT = 300;
const DAY_MS = 24 * 60 * 60 * 1000;

// Text that came from the browser: one line, no control characters, no e-mail addresses, no web-address query
// strings, no sign-in tokens, no long digit runs (phone numbers, ids), and short.
function scrub(s, max) {
  // Cut first: the patterns below must never run over text of any length a caller chooses to send.
  return String(s == null ? '' : s).slice(0, max * 3)
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/eyJ[\w-]{8,300}\.[\w.-]{1,600}/g, '[token]')
    .replace(/[A-Za-z0-9._%+'-]{1,64}@[A-Za-z0-9.-]{1,120}\.[A-Za-z]{2,}/g, '[address]')
    .replace(/(https?:\/\/[^\s?#]{1,200})[?#]\S*/g, '$1')
    .replace(/\b\d{7,}\b/g, '[number]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const hashOf = (kind, message) => createHash('sha256').update(kind + '|' + message).digest('hex').slice(0, 24);

function cleanEvent(e) {
  if (!e || typeof e !== 'object') return null;
  if (!KINDS.includes(e.kind)) return null;
  const message = scrub(e.message, MAX_MESSAGE);
  if (!message) return null;
  return { kind: e.kind, message, page: scrub(e.page, MAX_PAGE) };
}

async function record(container, ev, upn, nowMs) {
  const day = dayOf(nowMs);
  let id = `${PREFIX}${day}:${hashOf(ev.kind, ev.message)}`;
  const nowIso = new Date(nowMs).toISOString();
  for (let attempt = 0; attempt < 3; attempt++) {
    let cur = null;
    try { cur = (await container.item(id, id).read()).resource || null; } catch (e) { if (e.code !== 404) throw e; }
    if (!cur && ev.message !== OTHER_MESSAGE) {
      // A new kind of problem today: once there are plenty, fold further new ones into one "other" line, so nobody can
      // fill the database with different texts.
      const { resources } = await container.items
        .query({ query: 'SELECT VALUE COUNT(1) FROM c WHERE STARTSWITH(c.id, @p)', parameters: [{ name: '@p', value: `${PREFIX}${day}:` }] })
        .fetchAll();
      if ((Number(resources[0]) || 0) >= MAX_DISTINCT_PER_DAY) { ev = { kind: ev.kind, message: OTHER_MESSAGE, page: '' }; id = `${PREFIX}${day}:other:${ev.kind}`; continue; }
    }
    const users = (cur && Array.isArray(cur.users)) ? cur.users.slice() : [];
    if (upn && !users.includes(upn) && users.length < MAX_USERS) users.push(upn);
    const doc = {
      id, type: 'clientlog', kind: ev.kind, message: ev.message, page: (cur && cur.page) || ev.page, day,
      count: ((cur && cur.count) || 0) + 1, users, firstAt: (cur && cur.firstAt) || nowIso, lastAt: nowIso,
      ttl: KEEP_DAYS * 24 * 60 * 60, // the database drops it by itself once the container has time-to-live switched on
    };
    try {
      if (!cur) await container.items.create(doc);
      else await container.item(id, id).replace(doc, cur._etag ? { accessCondition: { type: 'IfMatch', condition: cur._etag } } : undefined);
      return;
    } catch (e) {
      if (e.code === 409 || e.code === 412 || e.statusCode === 412) continue;
      throw e;
    }
  }
  // Two writers kept colliding; the count is only a count, so give up quietly.
}

// Several days' documents for one problem become one line.
function group(docs) {
  const by = new Map();
  for (const d of docs) {
    const k = d.kind + '|' + d.message;
    const g = by.get(k) || { kind: d.kind, message: d.message, page: d.page || '', count: 0, users: new Set(), firstAt: d.firstAt, lastAt: d.lastAt };
    g.count += Number(d.count) || 0;
    (d.users || []).forEach((u) => g.users.add(u));
    if (d.firstAt < g.firstAt) g.firstAt = d.firstAt;
    if (d.lastAt > g.lastAt) { g.lastAt = d.lastAt; g.page = d.page || g.page; }
    by.set(k, g);
  }
  return [...by.values()]
    .map((g) => ({ kind: g.kind, message: g.message, page: g.page, count: g.count, people: [...g.users].slice(0, MAX_USERS), firstAt: g.firstAt, lastAt: g.lastAt }))
    .sort((a, b) => (a.lastAt < b.lastAt ? 1 : -1));
}

// Only what is needed: the days shown (the query filters by day), and separately the ids of anything past the keeping period.
async function recentDocs(container, since) {
  const { resources } = await container.items
    .query({ query: 'SELECT * FROM c WHERE STARTSWITH(c.id, @p) AND c.day >= @since', parameters: [{ name: '@p', value: PREFIX }, { name: '@since', value: since }] })
    .fetchAll();
  return (resources || []).filter((d) => String(d.day || '') >= since);
}
async function oldIds(container, keepSince) {
  const { resources } = await container.items
    .query({ query: 'SELECT TOP 100 c.id FROM c WHERE STARTSWITH(c.id, @p) AND c.day < @keep', parameters: [{ name: '@p', value: PREFIX }, { name: '@keep', value: keepSince }] })
    .fetchAll();
  return (resources || []).map((d) => d.id);
}
async function someIds(container) {
  const { resources } = await container.items
    .query({ query: 'SELECT TOP 200 c.id FROM c WHERE STARTSWITH(c.id, @p)', parameters: [{ name: '@p', value: PREFIX }] })
    .fetchAll();
  return (resources || []).map((d) => d.id);
}
async function removeAll(container, ids) {
  const r = await Promise.allSettled(ids.map((id) => container.item(id, id).delete()));
  return r.filter((x) => x.status === 'fulfilled').length;
}

// POST   /api/clientlog  { events: [{ kind, message, page? }] }  -> any signed-in user (max 5 events)
// GET    /api/clientlog  -> { items, days } the last 7 days, newest first (editors only)
// DELETE /api/clientlog  -> editors only; clears the list
app.http('clientLog', {
  methods: ['GET', 'POST', 'DELETE'],
  authLevel: 'anonymous',
  route: 'clientlog',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      const container = getContainer(CONTAINER_ID);

      if (request.method === 'POST') {
        const len = Number(request.headers && request.headers.get && request.headers.get('content-length')) || 0;
        if (len > MAX_BODY) return { status: 413, jsonBody: { error: 'Too large' } };
        const body = await request.json().catch(() => null);
        const list = body && Array.isArray(body.events) ? body.events.slice(0, MAX_EVENTS) : null;
        if (!list) return { status: 400, jsonBody: { error: 'Send { events: [...] }' } };
        const events = list.map(cleanEvent).filter(Boolean);
        const upn = String(user.upn || '').replace(/[\x00-\x1f\x7f\s]+/g, '').slice(0, 120).toLowerCase(); // the sign-in address is meant to be kept (not scrubbed like free text)
        const now = Date.now();
        let kept = 0, limited = false;
        for (const ev of events) {
          const rl = checkRateLimit('clientlog:' + user.upn, SEND_LIMIT, SEND_WINDOW_MS); // each event counts
          if (!rl.allowed) { limited = true; break; }
          try { await record(container, ev, upn, now); kept++; } catch (e) { try { context.error('clientlog write failed', e && e.message); } catch (_) { /* ignore */ } }
        }
        if (limited && !kept) return { status: 429, headers: { 'Retry-After': '300' }, jsonBody: { error: 'Too many reports' } };
        return { status: 202, jsonBody: { ok: true, kept } };
      }

      requireEditor(user);

      if (request.method === 'GET') {
        const now = Date.now();
        const showSince = dayOf(now - (SHOW_DAYS - 1) * DAY_MS), keepSince = dayOf(now - (KEEP_DAYS - 1) * DAY_MS);
        const recent = await recentDocs(container, showSince);
        // Tidy as we go (the database also drops them itself when time-to-live is on): up to 100 old ones per visit.
        await removeAll(container, await oldIds(container, keepSince));
        return { jsonBody: { days: SHOW_DAYS, items: group(recent).slice(0, LIST_LIMIT) } };
      }

      // DELETE
      let removed = 0, left = false;
      for (let round = 0; round < 10; round++) {
        const ids = await someIds(container);
        if (!ids.length) break;
        const n = await removeAll(container, ids);
        removed += n;
        if (!n) { left = true; break; } // nothing could be deleted (database busy): say so instead of pretending
        if (round === 9) left = true;
      }
      audit(context, user, 'clientlog.cleared', { removed, left });
      return { jsonBody: { ok: !left, removed, left } };
    } catch (e) {
      return authErrorResponse(e, context);
    }
  },
});

module.exports = { scrub, cleanEvent, group };
