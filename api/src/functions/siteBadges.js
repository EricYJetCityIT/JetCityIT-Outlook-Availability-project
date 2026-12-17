const { app } = require('@azure/functions');
const { requireUser, requireEditor, authErrorResponse } = require('../lib/auth');
const { getContainer } = require('../lib/cosmos');
const { audit } = require('../lib/audit');
const { pacificToday } = require('../lib/jobAlerts');
const { DOC_ID, readBadges, applyChange } = require('../lib/siteBadges');

// Manager view > Site badges: which crew hold client site badges (Amazon, Nintendo, …). Managers only
// (Editors) — both reading and changing, enforced here, not just hidden in the page. Also read by Assign crew
// (editors only too) to tag people who have the badge a job's client needs.
//
// GET → { types, people }.  PUT { op:'set'|'types', … } (see lib/siteBadges.js applyChange) → the new { types, people }.
// Each change is applied to the doc as stored right now (conditional replace, retried), so two managers editing
// different cells at once don't overwrite each other.
app.http('siteBadges', {
  methods: ['GET', 'PUT'],
  authLevel: 'anonymous',
  route: 'site-badges',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      requireEditor(user);
      const container = getContainer('dispatch');

      if (request.method === 'GET') {
        const { doc } = await readBadges(container);
        return { jsonBody: { types: doc.types, people: doc.people } };
      }

      const change = await request.json().catch(() => null);
      for (let attempt = 0; attempt < 4; attempt++) {
        const { doc, etag } = await readBadges(container);
        let next;
        try {
          next = applyChange(doc, change, { by: user.upn || null, today: pacificToday() });
        } catch (e) {
          if (e.status === 400) return { status: 400, jsonBody: { error: e.message } };
          throw e;
        }
        const body = { id: DOC_ID, types: next.types, people: next.people, updatedAt: new Date().toISOString(), updatedBy: user.upn || null };
        try {
          if (etag) await container.item(DOC_ID, DOC_ID).replace(body, { accessCondition: { type: 'IfMatch', condition: etag } });
          else await container.items.create(body);
        } catch (e) {
          // 412: someone else saved in between; 409: two first-ever saves at once. Re-read and apply again.
          if (e.code === 412 || e.statusCode === 412 || e.code === 409 || e.statusCode === 409) continue;
          throw e;
        }
        audit(context, user, 'siteBadges.update', { op: change && change.op, type: change && change.type, status: change && change.status });
        return { jsonBody: { types: next.types, people: next.people } };
      }
      return { status: 409, jsonBody: { error: 'Someone else was saving badges at the same moment — try again.' } };
    } catch (e) {
      return authErrorResponse(e, context);
    }
  },
});
