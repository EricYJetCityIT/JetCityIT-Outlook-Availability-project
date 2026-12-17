const { app } = require('@azure/functions');
const { requireUser, requireEditor, authErrorResponse } = require('../lib/auth');
const { getContainer } = require('../lib/cosmos');
const { audit } = require('../lib/audit');

// Company info > Amazon buildings: building number, name and address of the client's Seattle-area buildings.
// The list lives ONLY in Cosmos (doc 'amazon-buildings' in the dispatch container) — never in this public repo.
// Any signed-in @jetcityit.com user can read it; editors replace the whole list (PUT { buildings:[…] }).
// Decommissioned buildings are simply left out when the list is loaded.
const DOC_ID = 'amazon-buildings';
const MAX = 400;

function clean(s, max) {
  return String(s == null ? '' : s).replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

app.http('amazonBuildings', {
  methods: ['GET', 'PUT'],
  authLevel: 'anonymous',
  route: 'amazon-buildings',
  handler: async (request, context) => {
    try {
      const user = await requireUser(request);
      const container = getContainer('dispatch');

      if (request.method === 'GET') {
        let doc = null;
        try {
          ({ resource: doc } = await container.item(DOC_ID, DOC_ID).read());
        } catch (e) {
          if (e.code !== 404) throw e;
        }
        return { jsonBody: { buildings: (doc && doc.buildings) || [], updatedAt: (doc && doc.updatedAt) || null, canEdit: !!user.isEditor } };
      }

      requireEditor(user);
      const body = await request.json().catch(() => ({}));
      if (!Array.isArray(body.buildings)) return { status: 400, jsonBody: { error: 'Send { buildings: [...] }' } };
      if (body.buildings.length > MAX) return { status: 400, jsonBody: { error: `Too many buildings (max ${MAX})` } };
      const buildings = body.buildings
        .map((b) => ({ bldg: clean(b && b.bldg, 20), name: clean(b && b.name, 80), address: clean(b && b.address, 160) }))
        .filter((b) => b.bldg || b.name);
      const updatedAt = new Date().toISOString();
      await container.items.upsert({ id: DOC_ID, buildings, updatedAt, updatedBy: user.upn || null });
      audit(context, user, 'amazonBuildings.replace', { count: buildings.length });
      return { jsonBody: { buildings, updatedAt, canEdit: true } };
    } catch (e) {
      return authErrorResponse(e, context);
    }
  },
});
