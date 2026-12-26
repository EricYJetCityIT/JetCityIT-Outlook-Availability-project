// The evening "Tomorrow" phone reminder: first start, project and address, to each person on a job tomorrow who has
// phone notifications on. Safe to call from several triggers: it only does anything in the Seattle evening window,
// and a claim document per person per day means each gets one. A reminder, nothing more: there is nothing to answer.
const W = require('./workload');
const { jobDay, pacificToday, PREFS_PREFIX } = require('./jobAlerts');
const { buildPackets } = require('./packet');
const { normNameKey } = require('./nameKey');
const { pushToPerson, SUB_PREFIX } = require('./webpush');

const FROM_HOUR = 16, TO_HOUR = 21; // send from 4 PM up to 9 PM; after that it is skipped, never sent late at night
const BUDGET_MS = 15000;
const CLAIM = 'tomorrow:';

const seattleHour = (now) => Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour: '2-digit', hourCycle: 'h23' }).format(now));

function messageFor(jobs, date) {
  const first = jobs[0];
  const more = jobs.length > 1 ? ` (+${jobs.length - 1} more)` : '';
  const text = [first.project || '(no name)', first.address].filter(Boolean).join(' · ');
  return {
    title: first.startTime ? `Tomorrow: first start ${first.startTime}` : 'Tomorrow: start time not set',
    body: text.slice(0, 180 - more.length) + more,
    url: `/?packet=${date}`,
    tag: 'jcit-tomorrow',
  };
}

// container = the dispatch container. Returns counts only: callers may log them somewhere public.
async function maybeSendTomorrow(container, { now = new Date(), log = () => {}, dry = false, push = pushToPerson, clock = Date.now } = {}) {
  const out = { inWindow: false, people: 0, sent: 0, skipped: 0, failed: 0 };
  const hour = seattleHour(now);
  if (!dry && (hour < FROM_HOUR || hour >= TO_HOUR)) return out;
  out.inWindow = hour >= FROM_HOUR && hour < TO_HOUR;
  const started = clock();
  const date = W.addDays(pacificToday(now), 1);
  const q = (query, parameters) => container.items.query({ query, parameters }).fetchAll().then((r) => r.resources);

  // Only people with a registered phone cost anything.
  const keys = [...new Set((await q('SELECT c.toKey FROM c WHERE STARTSWITH(c.id, @p)', [{ name: '@p', value: SUB_PREFIX }])).map((r) => r.toKey).filter(Boolean))];
  if (!keys.length) return out;
  const state = await W.readState(container);
  const jobs = (state.jobs || []).filter((j) => jobDay(j.date) === date && !j.cancelled && j.status !== 'Postponed');
  const byKey = new Map(); // name key -> the roster names on tomorrow's jobs that share it
  for (const j of jobs) for (const n of W.crewOf(j)) {
    const k = normNameKey(n);
    if (!byKey.has(k)) byKey.set(k, new Set());
    byKey.get(k).add(n.toLowerCase());
  }
  const roster = new Map();
  for (const n of state.workers || []) {
    const name = String((n && n.name) || n || '');
    const k = normNameKey(name);
    if (!roster.has(k)) roster.set(k, new Set());
    roster.get(k).add(name.toLowerCase());
  }

  for (const toKey of keys) {
    const names = byKey.get(toKey);
    if (!names) continue;
    // two different people under one key: rather send nothing than send someone a colleague's day
    if (names.size > 1 || (roster.get(toKey) || names).size > 1) { out.skipped++; continue; }
    if (clock() - started > BUDGET_MS) break; // the request is cut off at 45 s; the next trigger carries on
    let off = false;
    try { const { resource } = await container.item(PREFS_PREFIX + toKey, PREFS_PREFIX + toKey).read(); off = !!(resource && resource.tomorrowOff); } catch (e) { if (e.code !== 404) throw e; }
    if (off) { out.skipped++; continue; }
    const mine = jobs.filter((j) => W.crewOf(j).some((n) => normNameKey(n) === toKey));
    const packet = buildPackets({ jobs: mine, date, names: [W.crewOf(mine[0]).find((n) => normNameKey(n) === toKey)], plans: [], links: {} }).packets[0];
    if (!packet || !packet.jobs.length) continue;
    out.people++;
    if (dry) continue;
    const id = `${CLAIM}${date}:${toKey}`;
    try {
      await container.items.create({ id, type: 'tomorrowpush', date, at: now.toISOString() });
    } catch (e) {
      if (e.code === 409) continue; // already sent
      throw e;
    }
    let r = null;
    try { r = await push(container, toKey, messageFor(packet.jobs, date), { log, ttl: 9 * 3600 }); } catch (e) { log(`tomorrow push failed: ${String((e && e.message) || e).slice(0, 80)}`); }
    if (r && r.sent) out.sent++;
    else if (!r || r.failed) { out.failed++; await container.item(id, id).delete().catch(() => {}); } // try again on the next trigger
  }

  if (!dry) {
    const old = await q('SELECT TOP 40 c.id FROM c WHERE STARTSWITH(c.id, @p) AND c.date < @d', [{ name: '@p', value: CLAIM }, { name: '@d', value: W.addDays(date, -1) }]);
    await Promise.all(old.map((o) => container.item(o.id, o.id).delete().catch(() => {})));
  }
  return out;
}

module.exports = { maybeSendTomorrow, messageFor, seattleHour };
