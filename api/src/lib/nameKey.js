// One key for "the same person" across the places a name is spelled differently: the Smartsheet roster
// abbreviates ("Dylan M"), the sign-in gives the full display name ("Dylan McCormack"), and a few first
// names have variants. First name + initial of the second word, lowercased. Mirrors normNameKey() in
// index.html and availabilityReminder.js (keep the alias list in step with the page's FIRST_NAME_ALIASES).
const FIRST_NAME_ALIASES = { abylai: 'abylay', matt: 'matthew' };

function normNameKey(s) {
  const t = String(s || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!t.length) return '';
  const first = FIRST_NAME_ALIASES[t[0]] || t[0];
  return t.length > 1 ? `${first}|${t[1][0]}` : first;
}

module.exports = { normNameKey };
