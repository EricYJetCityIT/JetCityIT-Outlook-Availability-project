// Which calendar job names a project plan covers. A plan always covers its own Project name; a planner can also tick
// other days whose jobs are named differently (e.g. "08:00 PSE … Day 2" next to "13:00 PSE … Day 1"), stored as
// `linkedProjects`. Matching stays case-insensitive and exact, like before. `linkedKeys` is the lowercased copy kept
// on the doc so Cosmos can look a name up with ARRAY_CONTAINS.

const MAX_LINKED = 30;
const key = (s) => String(s == null ? '' : s).trim().toLowerCase();

// The names a plan covers, lowercased, own Project name first, no repeats.
function planNameKeys(p) {
  const out = [];
  [p && p.project].concat(p && Array.isArray(p.linkedProjects) ? p.linkedProjects : []).forEach((n) => {
    const k = key(n);
    if (k && out.indexOf(k) < 0) out.push(k);
  });
  return out;
}

// Cleans the extra names from a request: trimmed, ≤200 chars, no repeats, not the plan's own name, at most 30.
function cleanLinked(list, project) {
  const own = key(project);
  const seen = new Set();
  const out = [];
  (Array.isArray(list) ? list : []).forEach((n) => {
    const s = String(n == null ? '' : n).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 200);
    const k = key(s);
    if (!k || k === own || seen.has(k) || out.length >= MAX_LINKED) return;
    seen.add(k);
    out.push(s);
  });
  return out;
}

module.exports = { planNameKeys, cleanLinked, MAX_LINKED };
