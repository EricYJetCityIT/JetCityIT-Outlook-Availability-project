const { app } = require('@azure/functions');
const { requireUser, requireEditor, authErrorResponse } = require('../lib/auth');
const { getContainer } = require('../lib/cosmos');
const { pacificToday } = require('../lib/jobAlerts');
const { readState } = require('../lib/workload');
const { buildCloseout, readJobDays, addDays } = require('../lib/closeout');

// GET /api/closeout?days=14 -> the Manager view's Closeout list: recent jobs and what is still open on each
// (check-ins/outs, daily report, Smartsheet status, photos, materials). Editors only: it shows everyone's times.
app.http('closeout', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'closeout',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      requireEditor(user);
      const lookback = Math.max(1, Math.min(60, parseInt(new URL(request.url).searchParams.get('days') || '14', 10) || 14));
      const dispatch = getContainer('dispatch');
      const today = pacificToday();
      const [state, days] = await Promise.all([readState(dispatch), readJobDays(dispatch, addDays(today, -lookback), today)]);
      return { jsonBody: buildCloseout({ jobs: state.jobs || [], days, today, lookback }) };
    } catch (e) {
      return authErrorResponse(e, context);
    }
  },
});
