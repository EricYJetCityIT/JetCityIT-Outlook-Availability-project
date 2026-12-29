// Shared pieces of the crew tools (site tips, problem reports, gear list, photo guides): document ids, input
// checking, the trimmed shapes sent to the page, and what the day packet adds to each job.
// Everything lives in the Cosmos `dispatch` container under its own id prefixes, one photo per document. Photos use
// a prefix that no list query matches, so listing never pulls picture bytes.
const { AuthError } = require('./auth');
const { normNameKey } = require('./nameKey');

const P = { tip: 'sitetip:', problem: 'jobprob:', gear: 'gear:', guide: 'guide:', photo: 'crewimg:' };
const PROBLEM_TYPES = ['already', 'damaged', 'missing', 'hazard'];
const MAX_PHOTO_BYTES = 900 * 1024;
const MAX_GUIDE_PHOTOS = 6;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PHOTO_ID_RE = /^[pg]-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Keeps line breaks and tabs, drops other control characters, trims.
const clean = (s) => String(s == null ? '' : s).replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]+/g, ' ').trim();
const cut = (s, n) => clean(s).slice(0, n);
const oneLine = (s, n) => clean(s).replace(/\s+/g, ' ').slice(0, n);

// A text field with a hard limit: too long is refused rather than silently shortened.
function text(v, max, label, required) {
  if (v != null && typeof v !== 'string') throw new AuthError(400, `${label} must be text.`);
  const s = clean(v);
  if (s.length > max) throw new AuthError(400, `${label} is too long (${max} characters at most).`);
  if (required && !s) throw new AuthError(400, `${label} is required.`);
  return s;
}

// Base64 JPEG (no data: prefix) -> the cleaned base64, or a 400.
function readPhoto(b64) {
  if (typeof b64 !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw new AuthError(400, 'The photo could not be read.');
  if (b64.length > Math.ceil(MAX_PHOTO_BYTES / 3) * 4 + 4) throw new AuthError(400, 'The photo is too large.');
  const bytes = Buffer.from(b64, 'base64');
  if (bytes.length < 100 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) throw new AuthError(400, 'The photo must be a JPEG.');
  if (bytes.length > MAX_PHOTO_BYTES) throw new AuthError(400, 'The photo is too large.');
  return bytes.toString('base64');
}

async function readDoc(container, id) {
  try { return (await container.item(id, id).read()).resource || null; } catch (e) { if (e && e.code === 404) return null; throw e; }
}
async function removeDoc(container, id) {
  try { await container.item(id, id).delete(); } catch (e) { if (!(e && e.code === 404)) throw e; }
}
const ifMatch = (doc) => (doc._etag ? { accessCondition: { type: 'IfMatch', condition: doc._etag } } : undefined);
const isConflict = (e) => !!e && (e.code === 412 || e.code === 409);

// Read, change, write back only if nobody else wrote in between; on a clash start again from the fresh copy, so
// the rules in `change` are always applied to what is really there. change(doc) returns the new doc, or null for
// "nothing to write".
async function update(container, id, change, notFound) {
  for (let i = 0; i < 5; i++) {
    const cur = await readDoc(container, id);
    if (!cur) throw new AuthError(404, notFound || 'Not found');
    const next = await change(cur);
    if (!next) return cur;
    try { await container.item(id, id).replace(next, ifMatch(cur)); return next; } catch (e) {
      if (e && e.code === 404) throw new AuthError(404, notFound || 'Not found');
      if (!isConflict(e)) throw e;
    }
  }
  throw new AuthError(409, 'Someone else is changing this right now. Please try again.');
}

async function listDocs(container, prefix, where) {
  const { resources } = await container.items
    .query({ query: `SELECT * FROM c WHERE STARTSWITH(c.id, @p)${where ? ' AND ' + where : ''}`, parameters: [{ name: '@p', value: prefix }] })
    .fetchAll();
  return resources;
}
const newestFirst = (a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
const shortId = (doc, prefix) => doc.id.slice(prefix.length);

// May write guides: an editor, or someone who is lead on a job. The sign-in name must match no more than one
// roster name (two people sharing a key -> refuse rather than guess).
function canWriteGuides(user, state) {
  if (user.isEditor) return true;
  const key = normNameKey(user.name);
  if (!key) return false;
  const roster = [...new Set(((state && state.workers) || []).map((w) => w.name))];
  if (roster.filter((n) => normNameKey(n) === key).length > 1) return false;
  return ((state && state.jobs) || []).some((j) => (j.lead || []).some((n) => normNameKey(n) === key));
}

// What the day packet shows beside each job: tips, open hazards and the guides attached to its project. Each
// list loads on its own and a failure leaves it empty, so none of them can ever break the packet.
async function loadPacketExtras(container, context) {
  const safe = (p) => p.catch((e) => { try { context.error('packet crew tools load failed', e); } catch (_) { /* ignore */ } return []; });
  const [tips, hazards, guides] = await Promise.all([
    safe((async () => listDocs(container, P.tip))()),
    safe((async () => listDocs(container, P.problem, "c.type = 'hazard' AND c.resolved = false"))()),
    safe((async () => listDocs(container, P.guide))()),
  ]);
  return { tips, hazards, guides };
}

module.exports = {
  P, PROBLEM_TYPES, MAX_PHOTO_BYTES, MAX_GUIDE_PHOTOS, UUID_RE, PHOTO_ID_RE,
  clean, cut, oneLine, text, readPhoto, readDoc, removeDoc, ifMatch, isConflict, update, listDocs, newestFirst, shortId,
  canWriteGuides, loadPacketExtras,
};
