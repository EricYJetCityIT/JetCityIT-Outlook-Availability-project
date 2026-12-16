const { app } = require('@azure/functions');
const { requireUser, requireEditor, authErrorResponse } = require('../lib/auth');
const { getContainer } = require('../lib/cosmos');
const { parseRequest, planStaffing } = require('../lib/staffing');

// POST /api/staffing/plan  { need, startDate, endDate, weekdaysOnly?, startTime?, hours?, project? }
// Manager view → Staffing. "I need N people for these days: who is free, and where are we short?" Read-only; it never
// changes a job. Reads everyone's hours and availability, so editors only. The arithmetic is in lib/staffing.js.
app.http('staffingPlan', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'staffing/plan',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      requireEditor(user);
      const body = await request.json().catch(() => null);
      const req = parseRequest(body);
      if (req.error) return { status: 400, jsonBody: { error: req.error } };
      return { jsonBody: await planStaffing({ dispatch: getContainer('dispatch'), avail: getContainer('availability'), request: req }) };
    } catch (e) {
      return authErrorResponse(e, context);
    }
  },
});
