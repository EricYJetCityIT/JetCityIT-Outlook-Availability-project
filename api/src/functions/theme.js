const { app } = require('@azure/functions');
const { requireUser, requireEditor, authErrorResponse } = require('../lib/auth');
const { getContainer } = require('../lib/cosmos');

// Which decorative theme the whole site wears (Manager view > Themes). One small document:
//   'sitetheme' = { theme, start, end, upcoming: [{ theme, start, end }], updatedAt, updatedBy }   in 'dispatch'
// theme/start/end is what was applied; 'upcoming' holds themes saved for a later date, at most one per theme. While an
// upcoming theme's dates cover today it shows instead (the latest start wins). Nothing but Cancel, or applying that
// same theme now, removes one that has not started, so saving something else can never lose a holiday.
// start/end are Seattle days ('' = open-ended); the page shows the theme only between them and is its original self
// otherwise. Anyone signed in reads it; only editors change it. Every value is a fixed choice or a date, never free text.
const ID = 'sitetheme';
// The themes that may be applied to everyone. A theme the page has (holiday.js) but that is not listed here can be
// previewed by an editor and not applied.
const THEMES = ['original', 'christmas', 'newyear', 'valentine', 'stpatricks', 'easter', 'july4', 'halloween'];
// Before anyone has chosen: the Christmas theme that was already running, ending as announced.
const DEFAULT = { theme: 'christmas', start: '', end: '2026-12-30', upcoming: [] };

const isDay = (s) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};
// Whatever is stored, hand back only valid values.
function clean(doc) {
  if (!doc || !THEMES.includes(doc.theme)) return { ...DEFAULT, upcoming: [] };
  const day = (v) => (typeof v === 'string' && isDay(v) ? v : '');
  const entry = (x) => ({ theme: x.theme, start: day(x.start), end: day(x.end) });
  const seen = new Set();
  const upcoming = (Array.isArray(doc.upcoming) ? doc.upcoming : [])
    .filter((x) => x && x.theme !== 'original' && THEMES.includes(x.theme) && day(x.start))
    .filter((x) => !seen.has(x.theme) && seen.add(x.theme))
    .map(entry);
  return { ...entry(doc), upcoming };
}
const seattleToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const byStart = (a, b) => a.start.localeCompare(b.start);

// What to store when 'entry' is saved over 'doc'.
function plan(doc, entry, today) {
  const cur = clean(doc);
  const live = cur.upcoming.filter((u) => !u.end || u.end >= today); // finished ones are dropped
  const others = live.filter((u) => u.theme !== entry.theme);
  // A later date: it waits on its own; what is applied now stays as it is.
  if (entry.theme !== 'original' && entry.start > today) {
    return { theme: cur.theme, start: cur.start, end: cur.end, upcoming: [...others, entry].sort(byStart) };
  }
  // Apply now: a waiting theme that has already taken over would hide the new choice, so those go; later ones stay.
  return { ...entry, upcoming: others.filter((u) => u.start > today) };
}

// GET /api/theme                          -> { theme, start, end, upcoming, available, updatedAt?, updatedBy? }
// PUT /api/theme { theme, start?, end? }  -> the same, after saving (editors)
// PUT /api/theme { cancel: theme }        -> removes that theme's saved later date (editors)
app.http('siteTheme', {
  methods: ['GET', 'PUT'],
  authLevel: 'anonymous',
  route: 'theme',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      const container = getContainer('dispatch');
      const answer = (doc) => ({
        jsonBody: {
          ...clean(doc), available: THEMES,
          // who changed it last is only for the people who can change it
          ...(user.isEditor && doc ? { updatedAt: doc.updatedAt || null, updatedBy: doc.updatedBy || null } : {}),
        },
      });

      const read = async () => { try { return (await container.item(ID, ID).read()).resource || null; } catch (e) { if (e.code === 404) return null; throw e; } };
      if (request.method === 'GET') return answer(await read());

      requireEditor(user);
      const body = await request.json().catch(() => null);
      const bad = (error) => ({ status: 400, jsonBody: { error } });
      if (!body || typeof body !== 'object') return bad('Send the theme to use');
      const store = async (data) => {
        const doc = { id: ID, type: 'sitetheme', ...data, updatedAt: new Date().toISOString(), updatedBy: String(user.name || '').slice(0, 100) };
        await container.items.upsert(doc);
        return answer(doc);
      };
      if (body.cancel !== undefined) {
        if (!THEMES.includes(body.cancel)) return bad('There is nothing to cancel for that theme');
        const cur = clean(await read());
        return store({ ...cur, upcoming: cur.upcoming.filter((u) => u.theme !== body.cancel) });
      }
      if (!THEMES.includes(body.theme)) return bad('That theme cannot be applied');
      // The original look has no dates: it is what shows when nothing else does.
      const start = body.theme === 'original' || body.start == null ? '' : String(body.start);
      const end = body.theme === 'original' || body.end == null ? '' : String(body.end);
      if ((start && !isDay(start)) || (end && !isDay(end))) return bad('Dates must be real dates');
      if (start && end && end < start) return bad('The end date is before the start date');
      return store(plan(await read(), { theme: body.theme, start, end }, seattleToday()));
    } catch (e) {
      return authErrorResponse(e, context);
    }
  },
});
