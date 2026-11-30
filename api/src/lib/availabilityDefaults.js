// A person's standing "default week": the unavailable slots they want applied to every current or future
// week they haven't saved themselves. One small doc per person in the availability container, in its own
// partition ('default'), so no week's queries ever see it:
//   { id: 'default__<name slug>', weekKey: 'default', name, slots: [[...] x7], updatedBy, updatedAt }
// Nothing is copied into the weeks. The week read lays the default over anyone with no doc for that week
// (see availability.js), so changing or removing a default changes every unsaved week at once and a week
// the person has saved is never touched.

const DEFAULT_PK = 'default';
const WEEK_RE = /^wk:\d{4}-\d{2}-\d{2}$/;
const SLOTS_PER_DAY = 48; // half-hour slot numbers 0..47 (the page uses 12..39)

function pad(n) {
  return String(n).padStart(2, '0');
}

// 'wk:YYYY-MM-DD' of this week's Monday in Pacific time (the week keys the page writes are local dates).
function currentWeekKey(now = new Date()) {
  const [y, m, d] = now.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' }).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dow = dt.getUTCDay();
  dt.setUTCDate(dt.getUTCDate() - (dow === 0 ? 6 : dow - 1));
  return `wk:${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
}

// Whether defaults apply to this week: a real week key that is the current week or later (past weeks keep
// showing what was actually submitted).
function defaultsApplyTo(weekKey) {
  return WEEK_RE.test(String(weekKey)) && weekKey >= currentWeekKey();
}

// Validates a slots value from the page: up to 7 days, each a list of whole numbers 0..47. Returns exactly 7
// sorted, de-duplicated arrays, or null when the value isn't that shape.
function cleanSlots(input) {
  if (!Array.isArray(input) || input.length > 7) return null;
  const out = [];
  for (let i = 0; i < 7; i++) {
    const day = input[i] === undefined ? [] : input[i];
    if (!Array.isArray(day) || day.length > SLOTS_PER_DAY) return null;
    if (!day.every((n) => Number.isInteger(n) && n >= 0 && n < SLOTS_PER_DAY)) return null;
    out.push([...new Set(day)].sort((a, b) => a - b));
  }
  return out;
}

async function readDefaults(container) {
  const { resources } = await container.items
    .query({
      query: 'SELECT c.name, c.slots FROM c WHERE c.weekKey = @pk',
      parameters: [{ name: '@pk', value: DEFAULT_PK }],
    })
    .fetchAll();
  return resources;
}

module.exports = { DEFAULT_PK, WEEK_RE, currentWeekKey, defaultsApplyTo, cleanSlots, readDefaults };
