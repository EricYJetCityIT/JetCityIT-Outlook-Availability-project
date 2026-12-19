const { app } = require('@azure/functions');
const { requireUser, authErrorResponse } = require('../lib/auth');
const { getContainer } = require('../lib/cosmos');
const { checkRateLimit } = require('../lib/ratelimit');
const geo = require('../lib/geo');
const W = require('../lib/workload');

// POST /api/eta  { jobId, lat, lon }  -> { ok: true, minutes, miles, traffic } | { ok: false, reason }
// "How long to drive to this job from where I am right now?" The page asks the phone for its position only when the
// person taps "ETA from here" and sends it here once. The position is used for this one lookup (Azure Maps, through
// AZURE_MAPS_KEY) and is NEVER stored, cached, logged or put in an audit entry. Only the job's own address is cached
// (as for every other drive time). Any signed-in person may ask for any job on the calendar (the calendar is readable by
// everyone signed in), at most 12 times a minute each. Reasons when there is no answer: maps-off (no key), job (not found
// or cancelled), address (no usable street address), route (no route found).
const isOnline = (a) => {
  const s = String(a || '');
  return /https:\/\/[^\s<>"']+/i.test(s) || (/\b(teams|zoom|webex|google meet|virtual|remote|online)\b/i.test(s) && !/\b\d{2,}\s+[A-Za-z]/.test(s));
};

app.http('eta', {
  methods: ['GET', 'POST'],
  authLevel: 'anonymous',
  route: 'eta',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      // GET: can drive times be worked out at all (is the Maps key set)? The page asks this before it asks the phone for its
      // position, so nobody is prompted for their location and then told the feature is off. No position is involved.
      if (request.method === 'GET') return { jsonBody: { enabled: geo.enabled() } };
      const rl = checkRateLimit(`eta:${String(user.upn || user.name || '').toLowerCase()}`, 12, 60 * 1000);
      if (!rl.allowed) return { status: 429, headers: { 'Retry-After': String(rl.retryAfterSec) }, jsonBody: { error: 'Too many ETA requests. Try again in a minute.' } };
      const body = await request.json().catch(() => null);
      const lat = body && typeof body.lat === 'number' ? body.lat : NaN, lon = body && typeof body.lon === 'number' ? body.lon : NaN;
      if (!body || !/^ss-\d{5,}$/.test(String(body.jobId || '')) || !(Math.abs(lat) <= 90) || !(Math.abs(lon) <= 180)) return { status: 400, jsonBody: { error: 'Send jobId, lat and lon' } };
      if (!geo.enabled()) return { jsonBody: { ok: false, reason: 'maps-off' } };
      const dispatch = getContainer('dispatch');
      const state = await W.readState(dispatch);
      const job = (state.jobs || []).find((j) => j.id === body.jobId);
      if (!job || job.cancelled) return { jsonBody: { ok: false, reason: 'job' } };
      if (!job.address || isOnline(job.address) || !/\d/.test(job.address)) return { jsonBody: { ok: false, reason: 'address' } };
      const budget = geo.newBudget({ calls: 4, ms: 9000 });
      const dest = await geo.geocode(dispatch, job.address, budget);
      if (!dest) return { jsonBody: { ok: false, reason: 'address' } };
      const r = await geo.routeLive({ lat, lon }, dest, budget);
      if (!r) return { jsonBody: { ok: false, reason: 'route' } };
      return { jsonBody: { ok: true, minutes: Math.max(1, Math.round(r.seconds / 60)), miles: r.meters == null ? null : Math.round((r.meters / 1609.344) * 10) / 10, traffic: !!r.traffic } };
    } catch (e) {
      return authErrorResponse(e, context);
    }
  },
});
