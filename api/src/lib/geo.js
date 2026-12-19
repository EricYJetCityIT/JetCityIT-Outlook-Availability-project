// Drive-time estimates between a person's back-to-back jobs, from Azure Maps (app setting AZURE_MAPS_KEY).
// Without the key every function here reports "not available" and the site simply shows no travel estimates.
//
// Cost control: addresses and routes are cached in the dispatch container (a job address almost never changes, and
// the same two sites keep coming up), and every request is given a budget (calls + time) so a cold cache can
// never stall a page; whatever the budget does not cover is left out and reported as `partial`.
//   'geo:<hash>'   = { lat, lon, at }  or  { miss: true, at }   (misses are remembered for a day only)
//   'route:<hash>' = { seconds, meters, at }
const crypto = require('crypto');

const HOST = 'https://atlas.microsoft.com';
const GEO_TTL_MS = 180 * 24 * 3600000;
const MISS_TTL_MS = 24 * 3600000;
const ROUTE_TTL_MS = 30 * 24 * 3600000;
const CALL_TIMEOUT_MS = 6000;
const BUFFER_MIN = 10;      // parking, unloading and finding the door, on top of the drive
const TIGHT_SLACK_MIN = 15; // arriving with less than this to spare is called tight
const POOL = 4;

const enabled = () => !!String(process.env.AZURE_MAPS_KEY || '').trim();
const hash = (s) => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 24);

// "700 5th Ave, Suite 3100, Seattle WA" -> a stable key and a cleaner query (suite/floor/unit noise confuses geocoders)
function cleanAddress(a) {
  // Only a unit word followed by a unit number/letter is dropped, so street names that merely start with one of
  // those letters (Flint, Stevens, Roomy) are left alone.
  return String(a == null ? '' : a)
    .replace(/[\r\n\t]+/g, ', ')
    .replace(/\b(?:suite|ste|unit|fl|floor|room|rm|bldg|building)\b\.?\s*#?\s*(?:\d+[a-z]?|[a-z])\b/gi, ' ')
    .replace(/#\s*[\w-]+/g, ' ')
    .replace(/\s+,/g, ',')
    .replace(/(,\s*){2,}/g, ', ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s,-]+|[\s,-]+$/g, '')
    .slice(0, 200);
}
const addressKey = (a) => cleanAddress(a).toLowerCase();

function newBudget({ calls = 30, ms = 8000 } = {}) {
  const b = { calls, deadline: Date.now() + ms, used: 0, skipped: 0 };
  b.take = () => { if (b.used >= b.calls || Date.now() > b.deadline) { b.skipped++; return false; } b.used++; return true; };
  return b;
}

async function mapsFetch(path, init) {
  const key = String(process.env.AZURE_MAPS_KEY || '').trim();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), CALL_TIMEOUT_MS);
  try {
    return await fetch(`${HOST}${path}`, { ...init, headers: { 'subscription-key': key, Accept: 'application/json', ...((init && init.headers) || {}) }, signal: ctl.signal });
  } finally { clearTimeout(timer); }
}

async function readDoc(container, id) {
  try { return (await container.item(id, id).read()).resource || null; }
  catch (_) { return null; } // a cache that can't be read is just a cache miss
}
async function putDoc(container, doc) {
  try { await container.items.upsert(doc); } catch (_) { /* a cache write that fails only costs a repeat lookup */ }
}

// -> { lat, lon } | null (not found, not configured, or out of budget)
async function geocode(container, address, budget) {
  const q = cleanAddress(address);
  if (!enabled() || q.length < 6) return null;
  const id = `geo:${hash(addressKey(address))}`;
  const hit = await readDoc(container, id);
  if (hit) {
    const age = Date.now() - Date.parse(hit.at || 0);
    if (hit.miss ? age < MISS_TTL_MS : age < GEO_TTL_MS) return hit.miss ? null : { lat: hit.lat, lon: hit.lon };
  }
  if (!budget.take()) return null;
  try {
    const res = await mapsFetch(`/geocode?api-version=2025-01-01&top=1&countryRegion=US&query=${encodeURIComponent(q)}`);
    if (!res.ok) return null;
    const j = await res.json();
    const f = j && Array.isArray(j.features) ? j.features[0] : null;
    const c = f && f.geometry && f.geometry.coordinates;
    const low = f && f.properties && String(f.properties.confidence || '').toLowerCase() === 'low';
    if (!c || !Number.isFinite(c[0]) || !Number.isFinite(c[1]) || low) { await putDoc(container, { id, type: 'geo', miss: true, at: new Date().toISOString() }); return null; }
    await putDoc(container, { id, type: 'geo', lat: c[1], lon: c[0], at: new Date().toISOString() });
    return { lat: c[1], lon: c[0] };
  } catch (_) { return null; }
}

// Seconds and meters out of whichever response shape the service sent (the 2025 GeoJSON one, or the older v1 one).
function parseRoute(j) {
  // 2025 shape: a FeatureCollection whose RoutePath feature carries durationInSeconds / distanceInMeters directly
  // (older previews nested them under summary); v1 shape: routes[0].summary.travelTimeInSeconds / lengthInMeters.
  const feats = (j && Array.isArray(j.features)) ? j.features : [];
  const path = feats.find((f) => f && f.properties && f.properties.type === 'RoutePath') || feats.find((f) => f && f.properties && (Number.isFinite(f.properties.durationInSeconds) || f.properties.summary)) || null;
  const s = (path && path.properties && (Number.isFinite(path.properties.durationInSeconds) ? path.properties : path.properties.summary))
    || (j && j.routes && j.routes[0] && j.routes[0].summary) || null;
  if (!s) return null;
  const seconds = [s.durationTrafficInSeconds, s.durationInSeconds, s.travelTimeInSeconds, s.duration].find((n) => Number.isFinite(n)); // the 2025 service reports a traffic-aware time separately, when asked for one
  const meters = [s.distanceInMeters, s.lengthInMeters, s.lengthInMeter].find((n) => Number.isFinite(n));
  return Number.isFinite(seconds) && seconds >= 0 ? { seconds, meters: Number.isFinite(meters) ? meters : null, traffic: Number.isFinite(s.durationTrafficInSeconds) } : null;
}

// -> { seconds, meters } | null
async function routeBetween(container, a, b, budget) {
  if (!enabled() || !a || !b) return null;
  const r3 = (n) => Math.round(n * 1000) / 1000;
  if (r3(a.lat) === r3(b.lat) && r3(a.lon) === r3(b.lon)) return { seconds: 0, meters: 0 };
  const id = `route:${hash(`${r3(a.lat)},${r3(a.lon)}>${r3(b.lat)},${r3(b.lon)}`)}`;
  const hit = await readDoc(container, id);
  if (hit && Date.now() - Date.parse(hit.at || 0) < ROUTE_TTL_MS && Number.isFinite(hit.seconds)) return { seconds: hit.seconds, meters: hit.meters };
  if (!budget.take()) return null;
  let out = null;
  try {
    const body = { type: 'FeatureCollection', features: [a, b].map((p, i) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [p.lon, p.lat] }, properties: { pointIndex: i, pointType: 'waypoint' } })), travelMode: 'driving' };
    const res = await mapsFetch('/route/directions?api-version=2025-01-01', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (res.ok) out = parseRoute(await res.json());
    else if (res.status === 400 || res.status === 404) {
      // older route service as a fallback if the newer one rejects the request
      const res2 = await mapsFetch(`/route/directions/json?api-version=1.0&travelMode=car&query=${a.lat},${a.lon}:${b.lat},${b.lon}`);
      if (res2.ok) out = parseRoute(await res2.json());
    }
  } catch (_) { out = null; }
  if (out) await putDoc(container, { id, type: 'route', seconds: out.seconds, meters: out.meters, at: new Date().toISOString() });
  return out;
}

// "How long from here, right now?" One live lookup, never cached and never stored: the starting point is a person's
// current position, which must not end up in a cache document. Tries the route service that counts current traffic
// (departing now) first, then the newer one (typical time, no live traffic). -> { seconds, meters, traffic } | null
async function routeLive(a, b, budget) {
  if (!enabled() || !a || !b) return null;
  const ok = (p) => p && Number.isFinite(p.lat) && Number.isFinite(p.lon);
  if (!ok(a) || !ok(b)) return null;
  if (budget.take()) {
    try {
      const res = await mapsFetch(`/route/directions/json?api-version=1.0&travelMode=car&traffic=true&query=${a.lat},${a.lon}:${b.lat},${b.lon}`);
      if (res.ok) { const o = parseRoute(await res.json()); if (o) return { ...o, traffic: true }; }
    } catch (_) { /* fall through to the other service */ }
  }
  // The newer service: asks for a traffic-aware time first, then (if it refuses that) the plain one.
  for (const withTraffic of [true, false]) {
    if (!budget.take()) break;
    try {
      const body = { type: 'FeatureCollection', features: [a, b].map((p, i) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [p.lon, p.lat] }, properties: { pointIndex: i, pointType: 'waypoint' } })), travelMode: 'driving', ...(withTraffic ? { optimizeRoute: 'fastestWithTraffic' } : {}) };
      const res = await mapsFetch('/route/directions?api-version=2025-01-01', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (res.ok) { const o = parseRoute(await res.json()); if (o) return { seconds: o.seconds, meters: o.meters, traffic: !!o.traffic }; }
    } catch (_) { /* try the plain request, then give up */ }
  }
  return null;
}

// Whole minutes by road between two street addresses, or null.
async function driveMinutes(container, fromAddress, toAddress, budget) {
  const [a, b] = [await geocode(container, fromAddress, budget), await geocode(container, toAddress, budget)];
  if (!a || !b) return null;
  const r = await routeBetween(container, a, b, budget);
  return r ? Math.max(1, Math.round(r.seconds / 60)) : null;
}

async function pool(items, size, fn) {
  let next = 0;
  const run = async () => { while (next < items.length) { const i = next++; await fn(items[i], i); } };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, run));
}

// How a gap between two jobs compares with the drive: 'late' (can't make it), 'tight' (barely), or 'ok'.
function judge(gapMin, driveMin) {
  const slack = gapMin - (driveMin + BUFFER_MIN);
  return slack < 0 ? 'late' : (slack < TIGHT_SLACK_MIN ? 'tight' : 'ok');
}

// The consecutive back-to-back pairs worth looking at in one person's day (timed jobs, different sites, no overlap).
function pairsOfDay(day) {
  const timed = (day.jobs || []).filter((x) => x.start != null && x.end != null && x.address).sort((a, b) => a.start - b.start);
  const out = [];
  // `prev` is the job that ends latest so far, so a short job overlapping a long one doesn't hide the real
  // transition from the long job to whatever comes after it.
  let prev = null;
  for (const b of timed) {
    if (prev && addressKey(prev.address) !== addressKey(b.address)) {
      const gap = b.start - prev.end;
      if (gap >= 0) out.push({ a: prev, b, gapMin: gap }); // overlapping jobs are already a "double-booked" flag; a drive time adds nothing
    }
    if (!prev || b.end >= prev.end) prev = b;
  }
  return out;
}

// Adds `travel` to every day of buildWorkload() output and `tight-travel` / `late-travel` flags to the people.
// jobAddr: Map jobId -> address (the workload day entries carry only id/project/times). Returns { enabled, partial }.
async function annotateTravel(container, workload, jobAddr, budget = newBudget()) {
  const meta = { enabled: enabled(), partial: false };
  if (!meta.enabled) return meta;
  const wanted = [];
  for (const t of workload.techs) t.days.forEach((d) => {
    d.jobs.forEach((x) => { x.address = jobAddr.get(x.id) || ''; });
    d.travel = [];
    for (const p of pairsOfDay(d)) wanted.push({ t, d, ...p });
  });
  const memo = new Map();
  await pool(wanted, POOL, async (w) => {
    const k = `${w.a.id}>${w.b.id}`;
    if (!memo.has(k)) memo.set(k, driveMinutes(container, w.a.address, w.b.address, budget));
    const driveMin = await memo.get(k);
    if (driveMin == null) { meta.partial = true; return; }
    const status = judge(w.gapMin, driveMin);
    w.d.travel.push({ from: w.a.id, to: w.b.id, fromProject: w.a.project, toProject: w.b.project, driveMin, gapMin: w.gapMin, status });
  });
  const dn = (date) => new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
  for (const t of workload.techs) t.days.forEach((d) => {
    d.travel.sort((x, y) => String(x.from).localeCompare(String(y.from)));
    for (const tr of d.travel) {
      if (tr.status === 'ok') continue;
      t.flags.push({ kind: tr.status === 'late' ? 'late-travel' : 'tight-travel', day: d.date,
        label: `${dn(d.date)}: ${tr.driveMin} min drive from ${tr.fromProject || 'one job'} to ${tr.toProject || 'the next'}, ${Math.max(0, tr.gapMin)} min between them` });
    }
  });
  if (budget.skipped) meta.partial = true;
  return meta;
}

// What the Maps service itself answers to one geocode call: for /api/travel/test only, so a wrong key, a wrong plan or a blocked
// account shows up as a status and a short reason instead of silently missing drive times. Never includes the key.
async function probe() {
  if (!enabled()) return { status: 0, reason: 'not configured' };
  try {
    const res = await mapsFetch('/geocode?api-version=2025-01-01&top=1&countryRegion=US&query=' + encodeURIComponent('400 Broad St, Seattle, WA'));
    const text = await res.text();
    return { status: res.status, ok: res.ok, reason: res.ok ? '' : String(text).replace(/[A-Za-z0-9_-]{30,}/g, '[…]').slice(0, 300) };
  } catch (e) { return { status: 0, reason: String((e && e.message) || e).slice(0, 200) }; }
}

module.exports = { probe, enabled, cleanAddress, addressKey, newBudget, geocode, routeBetween, routeLive, driveMinutes, parseRoute, judge, pairsOfDay, annotateTravel, BUFFER_MIN, TIGHT_SLACK_MIN };
