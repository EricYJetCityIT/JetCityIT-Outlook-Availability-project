// Client site badges (Amazon, Nintendo, …): who holds which badge, its status, expiry and a short note.
// Managers-only data (Editors), kept in ONE Cosmos doc in the dispatch container — never in the public repo,
// and no badge numbers are stored on purpose.
//
//   { id:'site-badges',
//     types:  [{ id:'amazon', name:'Amazon', clients:['Amazon'] }, …],   // clients = job Client values it covers
//     people: { '<crew list name>': { '<typeId>': { status:'active'|'requested', expires:'YYYY-MM-DD'|'',
//                                                    note:'', requestedAt:'YYYY-MM-DD'|'', updatedAt, updatedBy } } } }
//
// People are keyed by their crew-list name, the same way Assign crew works today (moves to sign-in email with the
// planned identity rework).

const DOC_ID = 'site-badges';
const MAX_TYPES = 20;
const MAX_PEOPLE = 400;
const STATUSES = new Set(['active', 'requested']);
const DEFAULT_TYPES = [
  { id: 'amazon', name: 'Amazon', clients: ['Amazon'] },
  { id: 'nintendo', name: 'Nintendo', clients: ['Nintendo'] },
];

function clean(s, max) {
  return String(s == null ? '' : s).replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}
const isoDay = (s) => (/^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) ? String(s) : '');
const slug = (s) => clean(s, 40).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

function emptyDoc() {
  return { id: DOC_ID, types: DEFAULT_TYPES.map((t) => ({ ...t, clients: t.clients.slice() })), people: {} };
}

// Returns { doc, etag } — the default (Amazon + Nintendo, nobody yet) when nothing has been saved.
async function readBadges(container) {
  try {
    const { resource } = await container.item(DOC_ID, DOC_ID).read();
    if (!resource) return { doc: emptyDoc(), etag: null };
    return {
      doc: { id: DOC_ID, types: Array.isArray(resource.types) ? resource.types : [], people: resource.people && typeof resource.people === 'object' ? resource.people : {} },
      etag: resource._etag || null,
    };
  } catch (e) {
    if (e.code === 404) return { doc: emptyDoc(), etag: null };
    throw e;
  }
}

// Cleans a submitted list of badge types. Ids stay stable for existing types (so a rename keeps who has it);
// new ones get an id from their name.
function sanitizeTypes(list, existing) {
  if (!Array.isArray(list)) return null;
  const out = [];
  const seen = new Set();
  const existingIds = new Set((existing || []).map((t) => t.id));
  for (const t of list.slice(0, MAX_TYPES)) {
    const name = clean(t && t.name, 40);
    if (!name) continue;
    let id = t && existingIds.has(t.id) ? t.id : slug(name);
    if (!id) continue;
    let n = 2;
    while (seen.has(id)) id = `${slug(name)}-${n++}`;
    seen.add(id);
    const clients = Array.from(new Set((Array.isArray(t.clients) ? t.clients : [name]).map((c) => clean(c, 60)).filter(Boolean))).slice(0, 10);
    out.push({ id, name, clients: clients.length ? clients : [name] });
  }
  return out;
}

// Applies one change to a copy of the doc and returns it, or throws a 400-style message.
//   { op:'set', person, type, status:'none'|'requested'|'active', expires, note }
//   { op:'types', types:[{ id?, name, clients[] }] }
function applyChange(doc, change, { by, today }) {
  const next = { ...doc, types: doc.types.slice(), people: { ...doc.people } };
  if (!change || typeof change !== 'object') throw badRequest('Nothing to change');
  if (change.op === 'types') {
    const types = sanitizeTypes(change.types, doc.types);
    if (!types || !types.length) throw badRequest('Keep at least one badge type');
    next.types = types;
    // A removed type takes its badge records with it.
    const keep = new Set(types.map((t) => t.id));
    Object.keys(next.people).forEach((p) => {
      const rec = {};
      Object.keys(next.people[p] || {}).forEach((tid) => { if (keep.has(tid)) rec[tid] = next.people[p][tid]; });
      if (Object.keys(rec).length) next.people[p] = rec; else delete next.people[p];
    });
    return next;
  }
  if (change.op === 'set') {
    const person = clean(change.person, 80);
    const type = String(change.type || '');
    if (!person || ['__proto__', 'constructor', 'prototype'].includes(person)) throw badRequest('Pick a person');
    if (!doc.types.some((t) => t.id === type)) throw badRequest('Unknown badge type');
    const status = String(change.status || 'none');
    const rec = { ...(next.people[person] || {}) };
    if (status === 'none') {
      delete rec[type];
    } else {
      if (!STATUSES.has(status)) throw badRequest('Unknown status');
      const prev = rec[type] || {};
      rec[type] = {
        status,
        expires: status === 'active' ? isoDay(change.expires) : '',
        note: clean(change.note, 140),
        // When it was first asked for, so the digest can point out requests that have been waiting a while.
        requestedAt: status === 'requested' ? (prev.status === 'requested' && prev.requestedAt ? prev.requestedAt : today) : '',
        updatedAt: new Date().toISOString(),
        updatedBy: by || null,
      };
    }
    if (Object.keys(rec).length) next.people[person] = rec; else delete next.people[person];
    if (Object.keys(next.people).length > MAX_PEOPLE) throw badRequest('Too many people');
    return next;
  }
  throw badRequest('Unknown change');
}

function badRequest(msg) { const e = new Error(msg); e.status = 400; return e; }

const addDays = (iso, n) => { const d = new Date(`${iso}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

// What the Monday digest mentions: active badges that expire within `days` (or already have, in the last
// `days`), and requests still waiting after `waitDays`. `people` (optional) limits it to the active crew.
function badgeAttention(doc, { today, days = 30, waitDays = 14, people }) {
  const names = people ? new Set(people) : null;
  const typeName = new Map((doc.types || []).map((t) => [t.id, t.name]));
  const soon = addDays(today, days), longAgo = addDays(today, -days), waitedSince = addDays(today, -waitDays);
  const expiring = [], waiting = [];
  Object.keys(doc.people || {}).forEach((person) => {
    if (names && !names.has(person)) return;
    Object.entries(doc.people[person] || {}).forEach(([tid, b]) => {
      if (!b || !typeName.has(tid)) return;
      if (b.status === 'active' && b.expires && b.expires <= soon && b.expires >= longAgo) {
        expiring.push({ person, badge: typeName.get(tid), expires: b.expires, expired: b.expires < today });
      }
      if (b.status === 'requested' && b.requestedAt && b.requestedAt <= waitedSince) {
        waiting.push({ person, badge: typeName.get(tid), requestedAt: b.requestedAt });
      }
    });
  });
  expiring.sort((a, b) => a.expires.localeCompare(b.expires));
  waiting.sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
  return { expiring, waiting };
}

module.exports = { DOC_ID, readBadges, applyChange, sanitizeTypes, badgeAttention, emptyDoc };
