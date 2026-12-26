const { app } = require('@azure/functions');
const { requireUser, authErrorResponse } = require('../lib/auth');
const { getContainer } = require('../lib/cosmos');
const { normNameKey } = require('../lib/nameKey');

// A person's own display preferences for the site (how the availability grid reacts to touch on a phone, how big its
// rows are). One small document per person, found by their sign-in address (two crew members who share a first name
// and last initial must not share one record), so a person only ever reads or changes THEIR OWN. Nothing here is
// anyone else's, so nothing here is editor-only. The values are fixed choices from a short list; anything else is
// refused, so the document can never hold free text.
//   'userprefs:<sign-in address>' = { toKey, prefs: { availTouch, availSens, availRows, mapApp, decor }, updatedAt }
const CONTAINER_ID = 'dispatch';
const PREFIX = 'userprefs:';
const CHOICES = {
  availTouch: ['tap', 'double', 'hold', 'lock'],       // how a touch marks a time slot
  availSens: ['sensitive', 'normal', 'careful'],       // how far a finger may move and still count as a tap
  availRows: ['standard', 'comfortable', 'large'],     // size of the time slots
  mapApp: ['auto', 'apple', 'google'],                  // which maps app an address opens in (auto = Apple on an iPhone or iPad, else Google)
  decor: ['on', 'off'],                                 // holiday decorations for this person
};
const NAMES = Object.keys(CHOICES);
const DEFAULTS = { availTouch: 'tap', availSens: 'normal', availRows: 'standard', mapApp: 'auto', decor: 'on' };

// The sign-in address when there is one (stable and unique); the name key only as a fallback.
const keyOf = (user) => String((user && user.upn) || '').trim().toLowerCase() || normNameKey(user && user.name);
// Whatever is stored, hand back only valid choices (a hand-edited document can't poison the page).
function clean(prefs) {
  const out = { ...DEFAULTS };
  for (const k of NAMES) if (prefs && CHOICES[k].includes(prefs[k])) out[k] = prefs[k];
  return out;
}

// GET /api/prefs  -> { prefs }
// PUT /api/prefs  { availTouch?, availSens?, availRows?, mapApp?, decor? }  -> { ok, prefs }   (only the fields sent change)
app.http('userPrefs', {
  methods: ['GET', 'PUT'],
  authLevel: 'anonymous',
  route: 'prefs',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      const toKey = keyOf(user);
      if (!toKey) return { status: 400, jsonBody: { error: 'No name on this sign-in' } };
      const container = getContainer(CONTAINER_ID);
      const id = PREFIX + toKey;
      const read = async () => { try { return (await container.item(id, id).read()).resource || null; } catch (e) { if (e.code === 404) return null; throw e; } };

      if (request.method === 'GET') { const cur = await read(); return { jsonBody: { prefs: clean(cur && cur.prefs) } }; }

      const body = await request.json().catch(() => null);
      if (!body || typeof body !== 'object') return { status: 400, jsonBody: { error: 'Send the preferences to change' } };
      // Only our own names are looked at (never a name inherited from Object.prototype).
      const changes = {};
      for (const k of NAMES) {
        if (!Object.prototype.hasOwnProperty.call(body, k)) continue;
        if (!CHOICES[k].includes(body[k])) return { status: 400, jsonBody: { error: `${k} must be one of: ${CHOICES[k].join(', ')}` } };
        changes[k] = body[k];
      }
      if (!Object.keys(changes).length) return { status: 400, jsonBody: { error: 'Nothing to change' } };

      // Read, change, write back only if nobody changed it in between (two phones, or two quick taps), else read again.
      for (let attempt = 0; attempt < 3; attempt++) {
        const cur = await read();
        const next = { ...clean(cur && cur.prefs), ...changes };
        const doc = { id, type: 'userprefs', toKey, prefs: next, updatedAt: new Date().toISOString() };
        try {
          if (!cur) await container.items.create(doc);
          else await container.item(id, id).replace(doc, cur._etag ? { accessCondition: { type: 'IfMatch', condition: cur._etag } } : undefined);
        } catch (e) {
          if (e.code === 409 || e.code === 412 || e.statusCode === 412) continue;
          throw e;
        }
        return { jsonBody: { ok: true, prefs: next } };
      }
      return { status: 409, jsonBody: { error: 'That was just changed. Try again.' } };
    } catch (e) {
      return authErrorResponse(e, context);
    }
  },
});

module.exports = { clean, DEFAULTS, CHOICES };
