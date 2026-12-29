const { app } = require('@azure/functions');
const { randomUUID } = require('crypto');
const { requireUser, requireEditor, AuthError, authErrorResponse } = require('../lib/auth');
const { getContainer } = require('../lib/cosmos');
const { checkRateLimit } = require('../lib/ratelimit');
const { audit } = require('../lib/audit');
const { parseSite, matches } = require('../lib/siteKey');
const W = require('../lib/workload');
const C = require('../lib/crewTools');

// The crew tools: site tips, problem reports, gear list and photo guides. Every route needs a signed-in
// @jetcityit.com account; names and emails always come from the sign-in token, never from the request body.
const HOUR = 60 * 60 * 1000;
const MAX_TIP = 500, MAX_NOTE = 600, MAX_RESOLUTION = 600, MAX_GEAR_NAME = 80, MAX_GEAR_NOTE = 200;
const MAX_TITLE = 120, MAX_STEPS = 4000, MAX_MISTAKES = 2000, MAX_PROJECTS = 20;
const OPEN_LIMIT = 200, DONE_LIMIT = 100;

const who = (user) => C.oneLine(user.name, 200);
const now = () => new Date().toISOString();

function limit(user, bucket, max) {
  const rl = checkRateLimit(`${bucket}:${user.upn}`, max, HOUR);
  if (!rl.allowed) throw new AuthError(429, 'Too many changes in the last hour. Please try again later.', { retryAfterSec: rl.retryAfterSec, upn: user.upn });
}
async function readBody(request) {
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new AuthError(400, 'The request could not be read.');
  return body;
}
// The id from the URL -> the document id. Anything that is not one of ours is simply "not found".
function docId(prefix, id) {
  if (!C.UUID_RE.test(String(id || ''))) throw new AuthError(404, 'Not found');
  return prefix + String(id).toLowerCase();
}

function http(name, methods, route, handler) {
  app.http(name, {
    methods, route, authLevel: 'anonymous',
    handler: async (request, context) => {
      try {
        const user = await requireUser(request);
        return await handler({ request, context, user, container: getContainer('dispatch') });
      } catch (e) {
        return authErrorResponse(e, context);
      }
    },
  });
}

// ---------- site tips and hazards
const publicTip = (d, user) => ({ id: C.shortId(d, C.P.tip), text: d.text, by: d.byName, at: d.createdAt, mine: d.byUpn === user.upn });

http('crewSite', ['GET'], 'crew/site', async ({ request, user, container }) => {
  const site = parseSite(request.query.get('address') || '');
  if (!site.key) return { jsonBody: { key: '', tips: [], hazards: [], canEdit: !!user.isEditor } };
  const here = (d) => matches(site, parseSite(d.address));
  const [tips, hazards] = await Promise.all([
    C.listDocs(container, C.P.tip),
    C.listDocs(container, C.P.problem, "c.type = 'hazard' AND c.resolved = false"),
  ]);
  return {
    jsonBody: {
      key: site.key,
      tips: tips.filter(here).sort(C.newestFirst).map((d) => publicTip(d, user)),
      hazards: hazards.filter(here).sort(C.newestFirst).map((d) => ({ id: C.shortId(d, C.P.problem), project: d.project, type: d.type, note: d.note, by: d.byName, at: d.createdAt, photoId: d.photoId || null })),
      canEdit: !!user.isEditor,
    },
  };
});

// Line breaks become commas, so the stored address keys the same way as the job's own.
const keptAddress = (v) => C.oneLine(String(v || '').replace(/[\r\n\t]+/g, ', '), 300);

http('crewTips', ['POST', 'PUT', 'DELETE'], 'crew/tips/{id?}', async ({ request, context, user, container }) => {
  limit(user, 'crewtip', 60);
  if (request.method === 'POST') {
    const body = await readBody(request);
    const address = keptAddress(body.address);
    if (!parseSite(address).key) throw new AuthError(400, 'This job has no street address to attach a tip to.');
    const doc = { id: C.P.tip + randomUUID(), address, text: C.text(body.text, MAX_TIP, 'The tip', true), byName: who(user), byUpn: user.upn, createdAt: now() };
    await container.items.create(doc);
    return { jsonBody: { tip: publicTip(doc, user) } };
  }
  const id = docId(C.P.tip, request.params.id);
  const mayChange = (d) => { if (d.byUpn !== user.upn) requireEditor(user); };
  if (request.method === 'DELETE') {
    const cur = await C.readDoc(container, id);
    if (!cur) throw new AuthError(404, 'Not found');
    mayChange(cur);
    await C.removeDoc(container, id);
    audit(context, user, 'crew.tip.delete', { id });
    return { jsonBody: { ok: true } };
  }
  const body = await readBody(request);
  const next = await C.update(container, id, (cur) => {
    mayChange(cur);
    return { ...cur, text: C.text(body.text, MAX_TIP, 'The tip', true), editedBy: user.upn, editedAt: now() };
  });
  return { jsonBody: { tip: publicTip(next, user) } };
});

// ---------- problem reports
const publicProblem = (d, user) => ({
  id: C.shortId(d, C.P.problem), jobId: d.jobId, project: d.project, address: d.address, type: d.type, note: d.note, by: d.byName,
  at: d.createdAt, photoId: d.photoId || null, resolved: !!d.resolved, resolution: d.resolution || '', resolvedBy: d.resolvedBy || '',
  resolvedAt: d.resolvedAt || '', mine: d.byUpn === user.upn,
});

// A report saved offline is sent later, so its own time is kept; a missing or future one is replaced with now.
function capturedTime(v) {
  const t = typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isFinite(t) && t <= Date.now() + 5 * 60 * 1000 && t > Date.parse('2020-01-01') ? new Date(t).toISOString() : now();
}

async function createProblem({ request, user, container }) {
  const body = await readBody(request);
  const clientId = String(body.clientId || '').toLowerCase();
  if (!C.UUID_RE.test(clientId)) throw new AuthError(400, 'clientId must be a UUID.');
  const id = C.P.problem + clientId;
  // A repeat of the same report (the reply to the first send was lost) is a success, not a second report.
  const repeat = (d) => {
    if (d.byUpn !== user.upn) throw new AuthError(409, 'That report id is already in use.');
    return { jsonBody: { ok: true, id: clientId } };
  };
  const existing = await C.readDoc(container, id);
  if (existing) return repeat(existing);
  limit(user, 'crewprob', 60);
  if (!C.PROBLEM_TYPES.includes(body.type)) throw new AuthError(400, 'Choose what kind of problem this is.');
  const note = C.text(body.note, MAX_NOTE, 'The note');
  const photo = body.photo ? C.readPhoto(body.photo) : null;
  const doc = {
    id, jobId: C.oneLine(body.jobId, 100), project: C.oneLine(body.project, 200), address: keptAddress(body.address),
    type: body.type, note, photoId: photo ? 'p-' + clientId : null, byName: who(user), byUpn: user.upn,
    createdAt: capturedTime(body.capturedAt), receivedAt: now(), resolved: false,
  };
  if (photo) { // picture first, so a report never points at a photo that was not saved
    const img = { id: C.P.photo + doc.photoId, mime: 'image/jpeg', data: photo, owner: user.upn, hazard: body.type === 'hazard', savedAt: now() };
    try { await container.items.create(img); } catch (e) {
      if (!(e && e.code === 409)) throw e;
      const old = await C.readDoc(container, img.id);
      if (old && old.owner !== user.upn) throw new AuthError(409, 'That report id is already in use.');
      await container.items.upsert(img);
    }
  }
  try { await container.items.create(doc); } catch (e) {
    if (!(e && e.code === 409)) throw e;
    return repeat(await C.readDoc(container, id) || {});
  }
  return { jsonBody: { ok: true, id: clientId } };
}

http('crewProblems', ['GET', 'POST', 'PUT'], 'crew/problems/{id?}', async (ctx) => {
  const { request, context, user, container } = ctx;
  if (request.method === 'POST') return createProblem(ctx);
  if (request.method === 'PUT') {
    requireEditor(user);
    limit(user, 'crewresolve', 200);
    const id = docId(C.P.problem, request.params.id);
    const body = await readBody(request);
    if (typeof body.resolved !== 'boolean') throw new AuthError(400, 'resolved must be true or false.');
    const resolution = C.text(body.resolution, MAX_RESOLUTION, 'The note');
    const next = await C.update(container, id, (cur) => ({
      ...cur, resolved: body.resolved,
      resolution: body.resolved ? resolution : '', resolvedBy: body.resolved ? who(user) : '', resolvedAt: body.resolved ? now() : '',
    }));
    audit(context, user, 'crew.problem.resolve', { id, resolved: body.resolved });
    return { jsonBody: { ok: true, item: publicProblem(next, user) } };
  }
  const all = request.query.get('status') === 'all';
  const docs = (await C.listDocs(container, C.P.problem)).filter((d) => user.isEditor || d.byUpn === user.upn).sort(C.newestFirst);
  const open = docs.filter((d) => !d.resolved);
  let items = open.slice(0, OPEN_LIMIT);
  if (all) items = items.concat(docs.filter((d) => d.resolved).slice(0, DONE_LIMIT)).sort(C.newestFirst);
  return { jsonBody: { items: items.map((d) => publicProblem(d, user)), openCount: open.length, canResolve: !!user.isEditor } };
});

http('crewPhoto', ['GET'], 'crew/photo/{photoId}', async ({ request, user, container }) => {
  const photoId = String(request.params.photoId || '');
  const img = C.PHOTO_ID_RE.test(photoId) ? await C.readDoc(container, C.P.photo + photoId) : null;
  // A report's photo is for its sender and editors; hazard and guide photos are for everyone.
  const allowed = img && (photoId.startsWith('g-') || img.hazard || img.owner === user.upn || user.isEditor);
  if (!allowed || !img.data) return { status: 404, jsonBody: { error: 'Photo not found' } };
  return { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400' }, body: Buffer.from(img.data, 'base64') };
});

// ---------- gear
const publicGear = (d, user) => ({
  id: C.shortId(d, C.P.gear), name: d.name, holder: d.holderName || '', heldSince: d.heldSince || '', mine: !!d.holderUpn && d.holderUpn === user.upn,
  broken: !!d.broken, brokenNote: d.brokenNote || '', low: !!d.low, lowNote: d.lowNote || '', updatedBy: d.updatedBy || '', updatedAt: d.updatedAt || '',
});

http('crewGear', ['GET', 'POST', 'DELETE'], 'crew/gear/{id?}', async ({ request, context, user, container }) => {
  if (request.method === 'GET') {
    const docs = (await C.listDocs(container, C.P.gear)).sort((a, b) => String(a.name).localeCompare(String(b.name)));
    return { jsonBody: { items: docs.map((d) => publicGear(d, user)), canManage: !!user.isEditor } };
  }
  requireEditor(user);
  limit(user, 'crewgearadmin', 200);
  if (request.method === 'POST') {
    const body = await readBody(request);
    const name = C.text(body.name, MAX_GEAR_NAME, 'The name', true).replace(/\s+/g, ' ');
    const doc = { id: C.P.gear + randomUUID(), name, updatedBy: who(user), updatedAt: now() };
    await container.items.create(doc);
    return { jsonBody: { item: publicGear(doc, user) } };
  }
  const id = docId(C.P.gear, request.params.id);
  if (!await C.readDoc(container, id)) throw new AuthError(404, 'Not found');
  await C.removeDoc(container, id);
  audit(context, user, 'crew.gear.delete', { id });
  return { jsonBody: { ok: true } };
});

const GEAR_ACTIONS = ['take', 'return', 'broken', 'fixed', 'low', 'restocked'];

http('crewGearAction', ['POST'], 'crew/gear/{id}/action', async ({ request, user, container }) => {
  limit(user, 'crewgear', 200);
  const id = docId(C.P.gear, request.params.id);
  const body = await readBody(request);
  const action = body.action;
  if (!GEAR_ACTIONS.includes(action)) throw new AuthError(400, 'Unknown action.');
  const note = C.text(body.note, MAX_GEAR_NOTE, 'The note');
  let heldBy = null;
  // C.update re-runs this on the fresh copy if two people act at once, so the second "take" sees the first.
  const next = await C.update(container, id, (cur) => {
    heldBy = null;
    const d = { ...cur };
    const mine = d.holderUpn === user.upn;
    if (action === 'take') {
      if (mine) return null;
      if (d.holderUpn && body.force !== true) { heldBy = d.holderName; return null; }
      Object.assign(d, { holderName: who(user), holderUpn: user.upn, heldSince: now() });
    } else if (action === 'return') {
      if (!d.holderUpn) return null;
      if (!mine) requireEditor(user);
      Object.assign(d, { holderName: '', holderUpn: '', heldSince: '' });
    } else if (action === 'broken') Object.assign(d, { broken: true, brokenNote: note });
    else if (action === 'fixed') Object.assign(d, { broken: false, brokenNote: '' });
    else if (action === 'low') Object.assign(d, { low: true, lowNote: note });
    else Object.assign(d, { low: false, lowNote: '' });
    return Object.assign(d, { updatedBy: who(user), updatedAt: now() });
  });
  if (heldBy !== null) return { status: 409, jsonBody: { error: `${heldBy} has this right now.`, holder: heldBy } };
  return { jsonBody: { item: publicGear(next, user) } };
});

// ---------- photo guides
const publicGuide = (d) => ({
  id: C.shortId(d, C.P.guide), title: d.title, steps: d.steps || '', mistakes: d.mistakes || '', projects: d.projects || [],
  photoIds: d.photoIds || [], updatedBy: d.updatedBy || '', updatedAt: d.updatedAt || '', rev: d.rev || 0,
});

async function requireGuideWriter(user, container) {
  if (C.canWriteGuides(user, user.isEditor ? null : await W.readState(container))) return;
  if (user.accessUnavailable) requireEditor(user); // answers 503 "try again" rather than a wrong "no"
  throw new AuthError(403, 'Only job leads and editors can change guides.');
}

function guideFields(body) {
  if (body.projects != null && !Array.isArray(body.projects)) throw new AuthError(400, 'projects must be a list.');
  const list = body.projects || [];
  if (list.length > MAX_PROJECTS) throw new AuthError(400, `A guide can be attached to ${MAX_PROJECTS} projects at most.`);
  const projects = new Map();
  list.forEach((p) => {
    if (typeof p !== 'string') throw new AuthError(400, 'Each project must be text.');
    const name = C.oneLine(p, 200);
    if (name && !projects.has(name.toLowerCase())) projects.set(name.toLowerCase(), name);
  });
  return {
    title: C.text(body.title, MAX_TITLE, 'The title', true).replace(/\s+/g, ' '),
    steps: C.text(body.steps, MAX_STEPS, 'The steps'),
    mistakes: C.text(body.mistakes, MAX_MISTAKES, 'Common mistakes'),
    projects: [...projects.values()],
  };
}

http('crewGuides', ['GET', 'POST', 'PUT', 'DELETE'], 'crew/guides/{id?}', async ({ request, context, user, container }) => {
  if (request.method === 'GET') {
    const [docs, state] = await Promise.all([C.listDocs(container, C.P.guide), user.isEditor ? null : W.readState(container)]);
    docs.sort((a, b) => String(a.title).localeCompare(String(b.title)));
    return { jsonBody: { guides: docs.map(publicGuide), canWrite: C.canWriteGuides(user, state) } };
  }
  await requireGuideWriter(user, container);
  limit(user, 'crewguide', 100);
  if (request.method === 'POST') {
    const fields = guideFields(await readBody(request));
    const doc = { id: C.P.guide + randomUUID(), ...fields, photoIds: [], updatedBy: who(user), updatedAt: now() };
    await container.items.create(doc);
    return { jsonBody: { guide: publicGuide(doc) } };
  }
  const id = docId(C.P.guide, request.params.id);
  if (request.method === 'PUT') {
    const body = await readBody(request);
    const fields = guideFields(body);
    // rev counts text saves only (adding a photo does not), so an old form cannot wipe someone else's newer text.
    const next = await C.update(container, id, (cur) => {
      if (body.rev !== (cur.rev || 0)) throw new AuthError(409, 'Someone else changed this guide. Copy your text, then close it and open it again.');
      return { ...cur, ...fields, rev: (cur.rev || 0) + 1, updatedBy: who(user), updatedAt: now() };
    });
    return { jsonBody: { guide: publicGuide(next) } };
  }
  // DELETE: the guide goes first (only if unchanged since it was read), then the photos it listed.
  for (let i = 0; ; i++) {
    const cur = await C.readDoc(container, id);
    if (!cur) throw new AuthError(404, 'Not found');
    try { await container.item(id, id).delete(C.ifMatch(cur)); } catch (e) {
      if (C.isConflict(e) && i < 4) continue;
      if (!(e && e.code === 404)) throw e;
    }
    await Promise.all((cur.photoIds || []).map((p) => C.removeDoc(container, C.P.photo + p)));
    audit(context, user, 'crew.guide.delete', { id });
    return { jsonBody: { ok: true } };
  }
});

http('crewGuidePhotos', ['POST', 'DELETE'], 'crew/guides/{id}/photos/{photoId?}', async ({ request, user, container }) => {
  await requireGuideWriter(user, container);
  limit(user, 'crewguidephoto', 200);
  const id = docId(C.P.guide, request.params.id);
  const touch = () => ({ updatedBy: who(user), updatedAt: now() });
  const full = () => new AuthError(400, `A guide can have ${C.MAX_GUIDE_PHOTOS} photos at most.`);
  if (request.method === 'POST') {
    const body = await readBody(request);
    const cur = await C.readDoc(container, id);
    if (!cur) throw new AuthError(404, 'Not found');
    if ((cur.photoIds || []).length >= C.MAX_GUIDE_PHOTOS) throw full();
    const data = C.readPhoto(body.photo);
    const photoId = 'g-' + randomUUID();
    await container.items.create({ id: C.P.photo + photoId, mime: 'image/jpeg', data, owner: user.upn, savedAt: now() });
    try {
      await C.update(container, id, (d) => {
        if ((d.photoIds || []).length >= C.MAX_GUIDE_PHOTOS) throw full();
        return { ...d, photoIds: [...(d.photoIds || []), photoId], ...touch() };
      });
    } catch (e) {
      await C.removeDoc(container, C.P.photo + photoId).catch(() => {});
      throw e;
    }
    return { jsonBody: { photoId } };
  }
  const photoId = String(request.params.photoId || '');
  await C.update(container, id, (d) => {
    // Only a photo this guide lists can be removed through it.
    if (!(d.photoIds || []).includes(photoId)) throw new AuthError(404, 'Photo not found');
    return { ...d, photoIds: d.photoIds.filter((p) => p !== photoId), ...touch() };
  });
  await C.removeDoc(container, C.P.photo + photoId);
  return { jsonBody: { ok: true } };
});
