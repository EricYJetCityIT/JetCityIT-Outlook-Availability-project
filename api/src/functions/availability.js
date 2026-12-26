const { app } = require('@azure/functions');
const { requireUser, requireEditor, deny, AuthError, authErrorResponse } = require('../lib/auth');
const { getContainer } = require('../lib/cosmos');
const { audit } = require('../lib/audit');
const { DEFAULT_PK, WEEK_RE, defaultsApplyTo, cleanSlots, readDefaults } = require('../lib/availabilityDefaults');

const CONTAINER_ID = 'availability';

function slugify(name) {
  return String(name).trim().toLowerCase().replace(/\s+/g, '-');
}

function docId(weekKey, name) {
  return `${weekKey}__${slugify(name)}`;
}

// Optional per-day "why I can't work" notes: { "0": "dentist at 2", ... } keyed by day index (0 = Monday).
// Days with no text are left out. Notes can be personal, so only editors and the person who wrote them are
// ever sent them (see canSeeNotes); everyone else gets the slots alone.
const NOTE_MAX = 200;
function cleanNotes(input) {
  if (input === null) return {};
  if (typeof input !== 'object') return undefined; // not a notes value at all
  const out = {};
  const entries = Array.isArray(input) ? input.map((v, i) => [i, v]) : Object.entries(input);
  for (const [k, v] of entries) {
    const day = Number(k);
    if (!Number.isInteger(day) || day < 0 || day > 6 || typeof v !== 'string') continue;
    const text = v.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, NOTE_MAX);
    if (text) out[String(day)] = text;
  }
  return out;
}
function canSeeNotes(user, name) {
  return !!user.isEditor || slugify(name) === slugify(user.name);
}

// Mirrors getNames()/getSlots(n) for a whole week at once (manager/crew calendar view),
// and mirrors deleteAll() via DELETE (manager's "clear all submissions for this week").
app.http('availabilityWeek', {
  methods: ['GET', 'DELETE'],
  authLevel: 'anonymous',
  route: 'availability/{weekKey}',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      const { weekKey } = request.params;
      const container = getContainer(CONTAINER_ID);

      if (request.method === 'DELETE') {
        requireEditor(user); // clearing everyone's submissions for a week is editor-only
        // Only real week keys: 'default' is the partition holding everyone's standing default week.
        if (!WEEK_RE.test(weekKey)) return { status: 400, jsonBody: { error: 'Bad week' } };
        const { resources } = await container.items
          .query({
            query: 'SELECT c.id FROM c WHERE c.weekKey = @weekKey',
            parameters: [{ name: '@weekKey', value: weekKey }],
          })
          .fetchAll();
        await Promise.all(resources.map((r) => container.item(r.id, weekKey).delete()));
        audit(context, user, 'availability.deleteWeek', { weekKey, deleted: resources.length });
        return { jsonBody: { ok: true } };
      }

      const { resources } = await container.items
        .query({
          query: 'SELECT c.name, c.slots, c.notes FROM c WHERE c.weekKey = @weekKey',
          parameters: [{ name: '@weekKey', value: weekKey }],
        })
        .fetchAll();
      const entries = resources.map((r) => {
        const e = { name: r.name, slots: r.slots };
        if (r.notes && canSeeNotes(user, r.name)) e.notes = r.notes;
        return e;
      });
      // Current and future weeks: anyone with a standing default week and no saved week of their own is
      // laid over with that default (flagged fromDefault so the page can say so). Their notes stay out of it.
      if (defaultsApplyTo(weekKey)) {
        const have = new Set(resources.map((r) => slugify(r.name)));
        (await readDefaults(container)).forEach((d) => {
          if (!have.has(slugify(d.name))) entries.push({ name: d.name, slots: d.slots, fromDefault: true });
        });
      }
      return { jsonBody: { names: entries.map((e) => e.name), entries } };
    } catch (e) {
      return authErrorResponse(e, context);
    }
  },
});

// Mirrors getSlots(n)/setSlots(n, ss) for a single tech's week.
app.http('availabilityUser', {
  methods: ['GET', 'PUT'],
  authLevel: 'anonymous',
  route: 'availability/{weekKey}/{name}',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      const { weekKey, name } = request.params;
      const decodedName = decodeURIComponent(name);
      const container = getContainer(CONTAINER_ID);
      if (request.method === 'PUT' && !WEEK_RE.test(weekKey)) return { status: 400, jsonBody: { error: 'Bad week' } };
      const id = docId(weekKey, decodedName);

      if (request.method === 'GET') {
        try {
          const { resource } = await container.item(id, weekKey).read();
          const out = { slots: resource ? resource.slots : null };
          if (resource && resource.notes && canSeeNotes(user, decodedName)) out.notes = resource.notes;
          return { jsonBody: out };
        } catch (e) {
          if (e.code === 404) return { jsonBody: { slots: null } };
          throw e;
        }
      }

      // A tech may submit/edit only their OWN availability; editors may edit anyone's.
      // (Matches on display-name slug since availability is keyed by name. A future
      // migration should key by the immutable oid/upn to make this airtight.)
      if (!user.isEditor && slugify(decodedName) !== slugify(user.name)) {
        deny(user, 'You can only change your own availability.');
      }

      const body = await request.json();
      // `notes` left out (an older page that only knows slots) keeps whatever notes are already saved;
      // `notes: null` or an empty object clears them.
      let notes;
      if (body.notes === undefined) {
        try {
          const { resource } = await container.item(id, weekKey).read();
          notes = (resource && resource.notes) || {};
        } catch (e) {
          if (e.code !== 404) throw e;
          notes = {};
        }
      } else {
        notes = cleanNotes(body.notes);
        if (notes === undefined) return { status: 400, jsonBody: { error: 'notes must be an object of day notes' } };
      }
      const deviceId = typeof body.deviceId === 'string' ? body.deviceId.slice(0, 40) : '';
      // A save sent late (queued on a device while it could not reach us) says how old the edit is. If another
      // device has saved something different since that edit was made, don't overwrite it.
      if (Number.isFinite(body.editAgeMs)) {
        let cur = null;
        try {
          cur = (await container.item(id, weekKey).read()).resource;
        } catch (e) {
          if (e.code !== 404) throw e;
        }
        if (cur && !(deviceId && cur.deviceId === deviceId) && Date.parse(cur.updatedAt) > Date.now() - Math.max(0, body.editAgeMs)) {
          const sig = (slots, n) => JSON.stringify([
            [0, 1, 2, 3, 4, 5, 6].map((i) => [...((slots && slots[i]) || [])].sort((a, b) => a - b)),
            Object.entries(n || {}).sort(),
          ]);
          if (sig(cur.slots, cur.notes) !== sig(body.slots, notes)) {
            return { status: 409, jsonBody: { error: 'This week was changed somewhere else after your edit.' } };
          }
        }
      }
      const doc = {
        id,
        weekKey,
        name: decodedName.trim(),
        slots: body.slots,
        deviceId,
        updatedBy: user.upn,
        updatedAt: new Date().toISOString(),
      };
      if (Object.keys(notes).length) doc.notes = notes;
      await container.items.upsert(doc);
      audit(context, user, 'availability.put', { weekKey, name: decodedName.trim(), notes: Object.keys(notes).length });
      return { jsonBody: { ok: true } };
    } catch (e) {
      return authErrorResponse(e, context);
    }
  },
});

// A person's standing default week (see lib/availabilityDefaults.js). Anyone signed in may read one (the slots
// are already visible to everyone through the week read); only the person, or an editor, may change it.
app.http('availabilityDefault', {
  methods: ['GET', 'PUT', 'DELETE'],
  authLevel: 'anonymous',
  route: 'availability-default/{name}',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      const decodedName = decodeURIComponent(request.params.name).trim();
      if (!decodedName || decodedName.length > 120) return { status: 400, jsonBody: { error: 'Bad name' } };
      const container = getContainer(CONTAINER_ID);
      const id = `${DEFAULT_PK}__${slugify(decodedName)}`;

      if (request.method === 'GET') {
        try {
          const { resource } = await container.item(id, DEFAULT_PK).read();
          return { jsonBody: { slots: resource ? resource.slots : null } };
        } catch (e) {
          if (e.code === 404) return { jsonBody: { slots: null } };
          throw e;
        }
      }

      if (!user.isEditor && slugify(decodedName) !== slugify(user.name)) {
        deny(user, 'You can only change your own default week.');
      }

      if (request.method === 'DELETE') {
        try {
          await container.item(id, DEFAULT_PK).delete();
        } catch (e) {
          if (e.code !== 404) throw e;
        }
        audit(context, user, 'availability.default.delete', { name: decodedName });
        return { jsonBody: { ok: true } };
      }

      const body = await request.json().catch(() => null);
      const slots = body ? cleanSlots(body.slots) : null;
      if (!slots) return { status: 400, jsonBody: { error: 'slots must be seven days of slot numbers' } };
      await container.items.upsert({
        id,
        weekKey: DEFAULT_PK,
        name: decodedName,
        slots,
        updatedBy: user.upn,
        updatedAt: new Date().toISOString(),
      });
      audit(context, user, 'availability.default.put', { name: decodedName });
      return { jsonBody: { ok: true } };
    } catch (e) {
      return authErrorResponse(e, context);
    }
  },
});
