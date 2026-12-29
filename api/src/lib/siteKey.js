// One key for "the same building" across the ways a job's free-text address is typed, used by site tips and hazards.
// Suite / floor / unit / building codes are dropped, so tenants of one building share a key (each tip keeps its own
// raw address). State, ZIP and country are ignored because they are typed inconsistently; the city is compared only
// when both addresses have one. Computed on the server only, from the stored address, so the rules can change.

const WORDS = {
  avenue: 'ave', av: 'ave', street: 'st', road: 'rd', boulevard: 'blvd', drive: 'dr', lane: 'ln', court: 'ct', place: 'pl',
  parkway: 'pkwy', highway: 'hwy', square: 'sq', terrace: 'ter', circle: 'cir',
  north: 'n', south: 's', east: 'e', west: 'w', northeast: 'ne', northwest: 'nw', southeast: 'se', southwest: 'sw',
};
const SUFFIXES = new Set(['ave', 'st', 'rd', 'blvd', 'dr', 'ln', 'ct', 'pl', 'pkwy', 'hwy', 'sq', 'ter', 'cir', 'way']);
const DIRECTIONS = new Set(['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']);
const STATES = new Set(('al ak az ar ca co ct de fl ga hi id il in ia ks ky la me md ma mi mn ms mo mt ne nv nh nj nm ny nc nd oh ok or pa ri sc sd tn tx ut vt va wa wv wi wy dc ' +
  'washington oregon california usa us').split(' '));

const meetingUrl = (s) => /https:\/\/[^\s<>"']+/i.test(s);
// Same rule as the page's isOnlineLocation: a link or a meeting word, unless it also holds a real street number.
const isOnline = (s) => meetingUrl(s) || (/\b(teams|zoom|webex|google meet|virtual|remote|online)\b/i.test(s) && !/\b\d{2,}\s+[A-Za-z]/.test(s));

// "SEA40 - 1000 Broadway" or "St. Francis - 34515 9th Ave S" loses the name. The prefix is kept when it starts with
// a house number ("400 Pine St - 3rd floor") or what follows is not a house number and a street ("700 - 5th Ave").
function dropCode(a) {
  const m = a.match(/^([^,]{1,25}?)\s-\s+(?=\d+\s+(?!floors?\b|fl\b)\S)/i);
  if (!m || /^\s*\d+\s+\S/.test(m[1])) return a;
  return a.slice(m[0].length);
}

function strip(a) {
  return dropCode(a.replace(/[\r\n\t]+/g, ', '))
    .replace(/(,\s*)?\b\d+(?:st|nd|rd|th)\s+(?:floors?|fl)\b\.?/ig, '')
    .replace(/(,\s*)?\b(?:floors?|fl|suites?|ste|units?|apt|rm|room|bldg|building)\b\.?\s*(?:#\s*)?(?:[A-Za-z]?\d[\w-]*|[A-Za-z]\b)/ig, '')
    .replace(/(,\s*)?#\s*\d[\w-]*/g, '');
}

const words = (s) => s.toLowerCase().replace(/['’.]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').filter(Boolean).map((w) => (Object.prototype.hasOwnProperty.call(WORDS, w) ? WORDS[w] : w));

// Drops trailing state / ZIP / country words, leaving the city (or nothing).
function cityOf(tokens) {
  const t = tokens.slice();
  while (t.length && (/^\d+$/.test(t[t.length - 1]) || STATES.has(t[t.length - 1]))) t.pop();
  return t.join(' ');
}

// address -> { key, city }. key is '' when there is no street number to attach anything to (empty, online, "TBD").
function parseSite(address) {
  const raw = String(address == null ? '' : address).trim().slice(0, 300);
  const none = { key: '', city: '' };
  if (!raw || isOnline(raw)) return none;
  const segs = strip(raw).split(',').map(words).filter((s) => s.length);
  if (!segs.length) return none;
  const i = segs.findIndex((s) => /^\d/.test(s[0]) && s.length > 1);
  // No street number: "Seattle, WA" or "Client site" would put one client's hazards on another's job.
  if (i < 0) return none;
  let street = segs[i];
  let rest = segs.slice(i + 1);
  // "700 5th Ave Seattle WA 98104" (no commas): cut after the street suffix and an optional direction.
  let end = street.findIndex((w, n) => n >= 2 && SUFFIXES.has(w));
  if (end >= 0) {
    while (SUFFIXES.has(street[end + 1])) end++;
    if (DIRECTIONS.has(street[end + 1])) end++;
    if (end + 1 < street.length) { rest = [street.slice(end + 1), ...rest]; street = street.slice(0, end + 1); }
  } else {
    const t = street.slice();
    while (t.length > 2 && (/^\d{5}$/.test(t[t.length - 1]) || /^\d{4}$/.test(t[t.length - 1]) && t.length > 3 || STATES.has(t[t.length - 1]))) t.pop();
    street = t;
  }
  const city = rest.map(cityOf).find(Boolean) || '';
  return { key: street.join(' '), city };
}

const siteKey = (address) => parseSite(address).key;
const matches = (a, b) => !!a.key && a.key === b.key && (!a.city || !b.city || a.city === b.city);
const sameSite = (a, b) => matches(parseSite(a), parseSite(b));

module.exports = { siteKey, parseSite, matches, sameSite };
