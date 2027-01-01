// Crew tools: the Toolbox tab (gear list, photo guides), site tips and hazards on a job, problem reports that are kept
// on the phone until they are sent, and Manager view > Job reports. Server: /api/crew/*.
// Loaded BEFORE the main script in index.html, so nothing here touches the main script's globals while loading; they are
// only used inside functions that run later (msalAccount, getApiToken, JCITDispatch, jcConfirm and friends).
(function (root) {
  'use strict';

  // ── The report queue (no page or database code in here, so it can be tested) ──
  // store: put(item), all(), update(id, patch) (only if it still exists), remove(id). Items are only ever removed once the
  // server has them, or when their owner deletes one or signs out.
  const PERMANENT = [400, 409, 413, 415, 422];
  function makeQueue(o) {
    let running = null, again = false, retryFailed = false, gen = 0, inFlight = '';
    const changed = () => { if (o.onChange) o.onChange(); };
    async function mine() {
      const me = o.owner();
      if (!me) return [];
      return (await o.store.all()).filter((i) => i.owner === me).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    }
    async function add(item) { // throws when the device cannot save: the caller keeps the form open
      if (!item.owner) throw new Error('Not signed in');
      await o.store.put(Object.assign({ status: 'pending', error: '', createdAt: Date.now() }, item));
      changed();
    }
    async function pass(retry) {
      const g = gen, me = o.owner();
      for (const item of await mine()) {
        if (g !== gen || o.owner() !== me || !o.online()) return;
        if (item.status === 'failed' && !retry) continue;
        // deleted while an earlier one was sending: do not send it
        if (!(await o.store.all()).some((i) => i.clientId === item.clientId && i.owner === me)) continue;
        try {
          inFlight = item.clientId;
          changed();
          await o.send(item, retry);
          await o.store.remove(item.clientId);
          changed();
          if (o.onSent) o.onSent(item);
        } catch (e) {
          if (g !== gen) return;
          const st = e && e.status;
          await o.store.update(item.clientId, { status: PERMANENT.indexOf(st) >= 0 ? 'failed' : 'pending', error: String((e && e.message) || e).slice(0, 200) });
          changed();
          // no connection, not signed in or told to slow down: the rest would fail the same way
          if (!st || st === 401 || st === 403 || st === 429) return;
        } finally { inFlight = ''; }
      }
    }
    // One sender at a time in this page, and (through the lock) across tabs. A call while sending runs once more afterwards.
    function flush(opts) {
      if (opts && opts.retryFailed) retryFailed = true;
      if (running) { again = true; return running; }
      running = (async () => {
        try {
          do {
            again = false;
            const retry = retryFailed; retryFailed = false;
            await o.lock(() => pass(retry));
          } while (again);
        } catch (_) { /* the database could not be read: the next trigger tries again */ } finally { running = null; changed(); }
      })();
      return running;
    }
    async function count() { return (await mine()).length; }
    async function discard(id) { if ((await mine()).some((i) => i.clientId === id)) { await o.store.remove(id); changed(); } }
    async function wipeMine() { gen++; for (const i of await mine()) await o.store.remove(i.clientId); changed(); }
    return { add, flush, mine, count, discard, wipeMine, sending: () => inFlight };
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = { makeQueue };
  if (typeof document === 'undefined') return;

  // ── Small helpers ─────────────────────────────────────────────────────────
  const x = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const owner = () => { try { return msalAccount && msalAccount.username ? msalAccount.username.toLowerCase() : ''; } catch (_) { return ''; } };
  const stay = () => { try { return !!AUTH_STAY; } catch (_) { return false; } };
  const editor = () => { try { return !!currentUserIsEditor; } catch (_) { return false; } };
  const note = (t, kind) => { try { jcNotify(t, kind ? { kind } : undefined); } catch (_) { /* page not ready */ } };
  const when = (iso) => { const d = new Date(iso); return iso && !Number.isNaN(d.getTime()) ? d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : ''; };
  const day = (iso) => { const d = new Date(iso); return iso && !Number.isNaN(d.getTime()) ? d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : ''; };
  const TYPES = { already: 'Damage was already there', damaged: 'Something got damaged', missing: 'Something is missing', hazard: 'Hazard on site' };
  const TIP_HINT = 'No door codes or passwords.';
  const isOnline = (a) => { try { return JCITDispatch.isOnlineLocation(a); } catch (_) { return false; } };
  const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, (c) => (c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (c / 4)))).toString(16)));

  async function call(method, path, body, opts) {
    const o = opts || {};
    let token;
    try { token = await (o.silent ? getApiTokenSilent() : getApiToken()); }
    catch (e) { const er = new Error(navigator.onLine === false ? 'No connection' : 'Sign-in needed'); er.offline = navigator.onLine === false; throw er; }
    const headers = { 'X-Jetcity-Authorization': 'Bearer ' + token };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 50000);
    try {
      let res;
      try { res = await fetch('/api/' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: ctl.signal }); }
      catch (_) { const er = new Error('No connection'); er.offline = true; throw er; }
      if (o.blob && res.ok) return await res.blob();
      let data = null;
      try { data = await res.json(); } catch (_) { /* no body */ }
      if (!res.ok || !data) { const er = new Error((data && data.error) || ('Request failed (' + res.status + ')')); er.status = res.ok ? 502 : res.status; er.data = data; throw er; }
      return data;
    } finally { clearTimeout(timer); }
  }

  // ── Device storage ────────────────────────────────────────────────────────
  function openDb(name, store, opts) {
    let p = null;
    const get = function () {
      if (!p) p = new Promise((resolve, reject) => {
        const timer = setTimeout(() => { p = null; reject(new Error('Storage did not answer')); }, 8000);
        const req = indexedDB.open(name, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(store, opts);
        req.onsuccess = () => { clearTimeout(timer); req.result.onversionchange = () => { req.result.close(); p = null; }; req.result.onclose = () => { p = null; }; resolve(req.result); };
        req.onerror = () => { clearTimeout(timer); p = null; reject(req.error); };
      });
      return p;
    };
    get.reset = () => { p = null; };
    return get;
  }
  // A phone can drop the database connection while the app is in the background: open it again and retry once.
  async function run(db, store, mode, fn) {
    try { return await runOnce(db, store, mode, fn); }
    catch (e) {
      if (!e || (e.name !== 'InvalidStateError' && e.name !== 'UnknownError')) throw e;
      db.reset();
      return runOnce(db, store, mode, fn);
    }
  }
  async function runOnce(db, store, mode, fn) {
    const d = await db();
    return new Promise((resolve, reject) => {
      const tx = d.transaction(store, mode), req = fn(tx.objectStore(store));
      tx.oncomplete = () => resolve(req ? req.result : undefined);
      tx.onabort = () => reject(tx.error || new Error('Could not save'));
    });
  }
  // Unsent reports have their own database: nothing that clears saved copies may touch them.
  const qDb = openDb('jcit-problems', 'queue', { keyPath: 'clientId' });
  const qStore = {
    put: (i) => run(qDb, 'queue', 'readwrite', (s) => s.put(i)),
    all: () => run(qDb, 'queue', 'readonly', (s) => s.getAll()),
    remove: (id) => run(qDb, 'queue', 'readwrite', (s) => s.delete(id)),
    update: (id, patch) => run(qDb, 'queue', 'readwrite', (s) => { const g = s.get(id); g.onsuccess = () => { if (g.result) s.put(Object.assign(g.result, patch)); }; }),
  };
  // Saved copies (guides, photos, gear list, site tips), per account, only while "Stay signed in" is on.
  const cDb = openDb('jcit-crewinfo', 'kv');
  let gen = 0;
  async function cacheGet(key) {
    const me = owner(); if (!me) return null;
    try { const r = await run(cDb, 'kv', 'readonly', (s) => s.get(me + '|' + key)); return r === undefined ? null : r; } catch (_) { return null; }
  }
  async function cachePut(key, val, g) {
    const me = owner(); if (!me || !stay() || (g !== undefined && g !== gen)) return;
    try { await run(cDb, 'kv', 'readwrite', (s) => s.put(val, me + '|' + key)); } catch (_) { /* a full or blocked cache never breaks the live page */ }
  }

  // ── Sending reports ───────────────────────────────────────────────────────
  const queue = makeQueue({
    store: qStore, owner, online: () => navigator.onLine !== false,
    lock: (fn) => (navigator.locks ? navigator.locks.request('jcit-problem-send', fn) : fn()),
    send: (i, byHand) => {
      const body = { clientId: i.clientId, jobId: i.jobId, project: i.project, address: i.address, type: i.type, note: i.note, capturedAt: i.capturedAt };
      if (i.photo) body.photo = i.photo;
      return call('POST', 'crew/problems', body, { silent: !byHand }); // Retry may ask to sign in again
    },
    onSent: (i) => { sites.clear(); if (i.type === 'hazard') fill(document.body); if (editor()) refreshCount(); },
    onChange: () => updateBar(),
  });

  let barSeq = 0;
  async function updateBar() {
    const my = ++barSeq;
    let items = [];
    try { items = await queue.mine(); } catch (_) { /* cannot read: show nothing */ }
    if (my !== barSeq || !document.body) return;
    if (items.length && document.getElementById('cw-unsent')) paintUnsent(items); // an open Details list stays true
    let bar = document.getElementById('cw-bar');
    if (!items.length) { if (bar) bar.remove(); closeIf('cw-unsent'); return; }
    if (!bar) { bar = document.createElement('div'); bar.id = 'cw-bar'; bar.setAttribute('role', 'status'); document.body.appendChild(bar); }
    const failed = items.filter((i) => i.status === 'failed').length;
    bar.innerHTML = '<span>' + items.length + ' report' + (items.length === 1 ? '' : 's') + ' waiting to send' + (failed ? ' (' + failed + ' refused)' : '') + '</span>'
      + '<button type="button" data-cw="retry">Retry</button><button type="button" data-cw="unsent">Details</button>';
  }
  async function showUnsent() {
    const items = await queue.mine().catch(() => []);
    if (!items.length) return;
    dialog('cw-unsent', 'Waiting to send', '');
    paintUnsent(items);
  }
  function paintUnsent(items) {
    const body = document.querySelector('#cw-unsent .dp-modal-bd');
    if (body) body.innerHTML = items.map((i) => '<div class="cw-item"><b>' + x(TYPES[i.type] || i.type) + '</b><div class="cw-sub">' + x(i.project) + ' · ' + x(when(i.capturedAt)) + '</div><div>' + x(i.note) + '</div>'
      + (i.error ? '<div class="cw-err">' + x(i.error) + '</div>' : '') + (queue.sending() === i.clientId ? '<div class="cw-sub">Sending now…</div>' : '<div class="cw-acts"><button type="button" class="btn btn-sm" data-cw="discard" data-id="' + x(i.clientId) + '">Delete this report</button></div>') + '</div>').join('');
  }

  // ── Dialogs ───────────────────────────────────────────────────────────────
  function closeIf(id) { const o = document.getElementById(id); if (o) o.remove(); }
  function dialog(id, title, bodyHtml, footHtml, canClose) {
    closeIf(id);
    const ov = document.createElement('div'); ov.className = 'dp-overlay cw-ov'; ov.id = id;
    ov.innerHTML = '<div class="dp-modal" role="dialog" aria-modal="true" aria-label="' + x(title) + '"><div class="dp-modal-hd"><span class="dp-modal-title">' + x(title) + '</span><button type="button" class="dp-close cw-x" data-cw="close" aria-label="Close">✕</button></div>'
      + '<div class="dp-modal-bd">' + bodyHtml + '</div><div class="dp-modal-ft"><span></span><span class="cw-ft">' + (footHtml || '') + '<button type="button" class="btn btn-sm" data-cw="close">Close</button></span></div></div>';
    const close = () => { if (ov.cwOnClose) ov.cwOnClose(); ov.remove(); };
    ov.cwClose = () => { if (!canClose || canClose()) close(); };
    ov.addEventListener('mousedown', (e) => { if (e.target === ov && !canClose) close(); }); // a stray tap never throws away typing
    document.body.appendChild(ov);
    try { dlgKeys(ov, ov.cwClose); dlgFocus(ov); } catch (_) { /* main script not ready */ }
    return { ov, body: ov.querySelector('.dp-modal-bd'), close };
  }

  // ── Photos ────────────────────────────────────────────────────────────────
  // Shrunk when picked (longest side 1280, under 600 KB), so a photo that cannot be read is reported at once.
  async function shrink(file) {
    let src;
    try { src = await createImageBitmap(file); } catch (_) { throw new Error('That photo could not be read. Take it again with the camera.'); }
    for (const [max, q] of [[1280, 0.75], [1280, 0.6], [1000, 0.6], [800, 0.55], [640, 0.5]]) {
      const s = Math.min(1, max / Math.max(src.width, src.height)), c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(src.width * s)); c.height = Math.max(1, Math.round(src.height * s));
      const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(src, 0, 0, c.width, c.height);
      const url = c.toDataURL('image/jpeg', q), data = url.slice(url.indexOf(',') + 1);
      if (data.length > 100 && data.length * 0.75 < 600 * 1024) { if (src.close) src.close(); return { url, data }; }
    }
    if (src.close) src.close();
    throw new Error('That photo is too large. Try a closer, simpler shot.');
  }
  const urls = new Map();
  async function photoUrl(id, keep) {
    if (urls.has(id)) return urls.get(id);
    const g = gen;
    let blob = await cacheGet('img|' + id);
    if (!blob) {
      blob = await call('GET', 'crew/photo/' + encodeURIComponent(id), undefined, { silent: true, blob: true });
      if (keep) await cachePut('img|' + id, blob, g);
    }
    if (g !== gen) throw new Error('Signed out');
    if (!urls.has(id)) urls.set(id, URL.createObjectURL(blob));
    return urls.get(id);
  }
  async function hydrate(el) { // fills <img data-cwimg="id">, one at a time
    for (const img of el.querySelectorAll('img[data-cwimg]:not([src])')) {
      try { img.src = await photoUrl(img.getAttribute('data-cwimg'), img.hasAttribute('data-cwkeep')); }
      catch (_) { img.alt = 'Photo not available without a connection'; }
    }
  }
  const thumbs = (ids, keep) => (ids && ids.length ? '<div class="cw-thumbs">' + ids.map((id) => '<button type="button" class="cw-thumb" data-cw="zoom" data-id="' + x(id) + '"><img data-cwimg="' + x(id) + '"' + (keep ? ' data-cwkeep' : '') + ' alt="Photo"></button>').join('') + '</div>' : '');
  async function zoom(id) {
    try {
      const u = await photoUrl(id, false);
      const d = dialog('cw-zoom', 'Photo', '<img class="cw-big" alt="Photo">');
      d.body.querySelector('img').src = u;
    } catch (e) { note(e.message || String(e), 'error'); }
  }

  // ── Report a problem ──────────────────────────────────────────────────────
  function reportAttrs(j) { return ' data-jobid="' + x(j.id) + '" data-project="' + x(j.project) + '" data-address="' + x(j.address) + '"'; }
  const reportButtonHtml = (j) => '<button type="button" class="btn btn-sm cw-report" data-cw="report"' + reportAttrs(j) + '>⚠️ Report a problem</button>';

  function reportForm(job, was) {
    let photo = '', busy = false, saving = false;
    const dirty = () => !!(photo || (note_.value || '').trim());
    const d = dialog('cw-report', 'Report a problem',
      '<div class="cw-sub">' + x(job.project || '(no name)') + (job.address ? ' · ' + x(job.address) : '') + '</div>'
      + '<label class="dp-fld" for="cw-r-type">What is it?</label><select id="cw-r-type">' + Object.keys(TYPES).map((k) => '<option value="' + k + '">' + x(TYPES[k]) + '</option>').join('') + '</select>'
      + '<label class="dp-fld" for="cw-r-note">One line about it</label><input id="cw-r-note" maxlength="600" autocomplete="off">'
      + '<label class="dp-fld" for="cw-r-photo">Photo (optional)</label><input id="cw-r-photo" type="file" accept="image/*" capture="environment">'
      + '<div id="cw-r-prev"></div><div id="cw-r-msg" class="cw-err" role="alert"></div>',
      '<button type="button" class="btn btn-sm btn-primary" id="cw-r-send">Send report</button>',
      () => !dirty() || confirm2());
    const q = (s) => d.ov.querySelector(s), note_ = q('#cw-r-note'), msg = q('#cw-r-msg'), send = q('#cw-r-send');
    // The typing (not the photo) is kept as it happens, so a reload while the camera is open loses nothing else.
    // It is dropped when the form is closed or sent.
    let askedPhoto = !!(was && was.hadPhoto);
    const keep = () => saveDraft({ job: { id: job.id, project: job.project, address: job.address }, type: q('#cw-r-type').value, note: note_.value, hadPhoto: askedPhoto });
    d.ov.addEventListener('input', keep);
    d.ov.addEventListener('change', keep);
    q('#cw-r-photo').addEventListener('click', () => { askedPhoto = true; keep(); });
    d.ov.cwOnClose = clearDraft;
    if (was) { // put back before the first save, or a second reload would find an empty form
      q('#cw-r-type').value = TYPES[was.type] ? was.type : 'already';
      note_.value = was.note || '';
      if (was.hadPhoto) msg.textContent = 'The app reloaded. Add your photo again.';
    }
    keep();
    function confirm2() { jcConfirm({ title: 'Throw this report away?', yes: 'Throw away', no: 'Keep writing', danger: true }).then((ok) => { if (ok) d.close(); }); return false; }
    q('#cw-r-photo').addEventListener('change', async (e) => {
      const f = e.target.files && e.target.files[0];
      photo = ''; q('#cw-r-prev').innerHTML = ''; msg.textContent = '';
      if (!f) return;
      busy = true; send.disabled = true;
      try { const p = await shrink(f); photo = p.data; q('#cw-r-prev').innerHTML = '<img class="cw-big" src="' + p.url + '" alt="Your photo">'; }
      catch (err) { msg.textContent = err.message || String(err); e.target.value = ''; }
      busy = false; send.disabled = false;
    });
    send.addEventListener('click', async () => {
      if (busy || saving) return;
      const text = note_.value.trim();
      if (!text && !photo) { msg.textContent = 'Write one line about it, or add a photo.'; return; }
      saving = true; send.disabled = true; msg.textContent = '';
      const clientId = uuid();
      try {
        await queue.add({ clientId, owner: owner(), jobId: String(job.id || ''), project: job.project || '', address: job.address || '', type: q('#cw-r-type').value, note: text, photo, capturedAt: new Date().toISOString() });
      } catch (err) {
        saving = false; send.disabled = false;
        msg.textContent = 'This device could not save the report (' + String((err && err.message) || err).slice(0, 80) + '). Keep this open and try again, or call your manager.';
        return;
      }
      d.close();
      try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (_) { /* optional */ }
      await queue.flush();
      const mine = await queue.mine().catch(() => null); // only this report, not older ones still waiting
      const left = mine && mine.find((i) => i.clientId === clientId);
      if (mine && !left) note('Report sent.');
      else if (left && left.status === 'failed') note('Not accepted: ' + left.error + ' Open Details.', 'error');
      else note('Saved on this phone. It will send when there is a connection.', 'info');
    });
  }

  const DRAFT_KEY = 'jc-report-draft', DRAFT_MS = 4 * 3600000;
  const draftStore = () => (stay() ? localStorage : sessionStorage);
  function saveDraft(d) { try { draftStore().setItem(DRAFT_KEY, JSON.stringify(Object.assign({ u: owner(), at: Date.now() }, d))); } catch (_) { /* optional */ } }
  function clearDraft() { try { localStorage.removeItem(DRAFT_KEY); sessionStorage.removeItem(DRAFT_KEY); } catch (_) { /* optional */ } }
  function resume() {
    let d = null;
    try { d = JSON.parse(draftStore().getItem(DRAFT_KEY) || 'null'); } catch (_) { return; }
    if (!d || !d.job || d.u !== owner() || Date.now() - d.at > DRAFT_MS || document.getElementById('cw-report')) return;
    reportForm(d.job, d);
  }

  // ── Site tips, hazards and guides on a job ────────────────────────────────
  const hazardsHtml = (list) => (list && list.length
    ? '<div class="cw-haz" role="note"><b>⚠️ Watch out</b>' + list.map((h) => '<div class="cw-haz-row"><div>' + x(h.note || 'Hazard reported (see photo)') + '</div><div class="cw-sub">' + x([h.project, h.by, day(h.at)].filter(Boolean).join(' · ')) + '</div>'
      + (h.photoId ? '<button type="button" class="btn btn-sm pkt-noprint" data-cw="zoom" data-id="' + x(h.photoId) + '">View photo</button>' : '') + '</div>').join('') + '</div>'
    : '');
  function tipsHtml(list, address, canEdit, live) {
    const rows = (list || []).map((t) => '<div class="cw-tip"><div>' + x(t.text) + ' <span class="cw-sub">' + x(t.by) + '</span></div>'
      + (live && t.id && (t.mine || canEdit) ? '<div class="cw-acts pkt-noprint"><button type="button" class="btn btn-sm" data-cw="tip-edit" data-id="' + x(t.id) + '" data-text="' + x(t.text) + '">Edit</button><button type="button" class="btn btn-sm" data-cw="tip-del" data-id="' + x(t.id) + '">Delete</button></div>' : '') + '</div>').join('');
    if (!live) return rows ? '<div class="cw-h">💡 Site tips</div>' + rows : '';
    return '<div class="cw-h">💡 Site tips</div>' + (rows || '<div class="cw-sub">No tips for this address yet.</div>')
      + '<div class="cw-add pkt-noprint"><input class="cw-tip-new" maxlength="500" placeholder="Add a tip (parking, dock, who to see)" aria-label="New site tip"><button type="button" class="btn btn-sm" data-cw="tip-add" data-address="' + x(address) + '">Add</button></div>'
      + '<div class="cw-sub pkt-noprint">' + TIP_HINT + '</div>';
  }

  const sites = new Map(); // address -> { at, p }, so one screen asks once
  function loadSite(address) {
    const hit = sites.get(address);
    if (hit && Date.now() - hit.at < 30000) return hit.p;
    const g = gen;
    const p = call('GET', 'crew/site?address=' + encodeURIComponent(address), undefined, { silent: true }).then((d) => { cachePut('site|' + address, Object.assign({ at: Date.now() }, d), g); return d; });
    p.catch(() => sites.delete(address));
    sites.set(address, { at: Date.now(), p });
    return p;
  }
  // packetAt: set when painting a saved copy over a day packet, so an older copy never replaces newer packet data.
  function paintSite(el, address, d, packetAt) {
    el.querySelectorAll('[data-cwslot="hazards"],[data-cwslot="tips"]').forEach((s) => {
      if (s.getAttribute('data-address') !== address) return;
      if (packetAt && s.hasAttribute('data-cwpkt') && !(d.at > packetAt)) return;
      if (s.getAttribute('data-cwslot') === 'hazards') { s.innerHTML = hazardsHtml(d.hazards); return; }
      const old = s.querySelector('.cw-tip-new'), typed = old ? old.value : '', focus = old && document.activeElement === old;
      if (d.key === '') { s.innerHTML = '<div class="cw-sub">This address has no street number to keep tips under.</div>'; return; }
      s.innerHTML = tipsHtml(d.tips, address, d.canEdit, true);
      const nw = s.querySelector('.cw-tip-new');
      if (nw && typed) nw.value = typed;
      if (nw && focus) nw.focus();
    });
  }
  async function fillSite(el, address, packetAt) {
    let live = false;
    const cached = cacheGet('site|' + address).then((c) => { if (c && !live) paintSite(el, address, c, packetAt); return c; });
    try { const d = await loadSite(address); live = true; paintSite(el, address, d); }
    catch (e) {
      if (await cached) return;
      el.querySelectorAll('[data-cwslot="tips"]').forEach((s) => { // keep what the packet already shows
        if (s.getAttribute('data-address') === address && /Loading/.test(s.textContent)) s.innerHTML = '<div class="cw-sub">Site tips are not available without a connection.</div>';
      });
    }
  }
  const guidesFor = (project) => { const k = String(project || '').trim().toLowerCase(); return k ? (st.guides || []).filter((g) => (g.projects || []).some((p) => String(p).trim().toLowerCase() === k)) : []; };
  async function fillGuides(el) {
    const slots = el.querySelectorAll('[data-cwslot="guides"]');
    if (!slots.length) return;
    const paint = () => slots.forEach((s) => {
      const list = guidesFor(s.getAttribute('data-project'));
      s.innerHTML = list.length ? '<div class="cw-h">📘 Guides for this project</div>' + list.map((g) => '<button type="button" class="btn btn-sm cw-gbtn" data-cw="guide" data-id="' + x(g.id) + '">' + x(g.title) + '</button>').join('') : '';
    });
    await loadGuides(paint, false);
  }
  // Fills the slots a job popup or day packet left open. It never re-renders the window around them.
  function fill(el, opts) {
    if (!el || (opts && opts.live === false) || !owner()) return;
    const addresses = new Set();
    el.querySelectorAll('[data-cwslot="tips"]').forEach((s) => addresses.add(s.getAttribute('data-address')));
    const packetAt = (opts && opts.savedAt) || Date.now(); // a live packet is newer than any saved copy
    addresses.forEach((a) => fillSite(el, a, packetAt));
    fillGuides(el);
  }

  // Job popup: right under the address, and after the files.
  function popupTopHtml(j) {
    if (!j.address) return '<div class="cw-sub">No address on this job, so it has no site tips.</div>';
    return isOnline(j.address) ? '' : '<div data-cwslot="hazards" data-address="' + x(j.address) + '"></div>';
  }
  function popupBottomHtml(j) {
    const site = j.address && !isOnline(j.address) ? '<div data-cwslot="tips" data-address="' + x(j.address) + '"><div class="cw-sub">Loading site tips…</div></div>' : '';
    return '<div class="cw-job">' + site + '<div data-cwslot="guides" data-project="' + x(j.project) + '"></div></div>';
  }
  // Day packet: drawn from the packet's own data, so it works from the copy saved on the phone.
  function packetHazardsHtml(c) {
    if (!c.address || isOnline(c.address)) return '';
    return '<div data-cwslot="hazards" data-cwpkt data-address="' + x(c.address) + '">' + hazardsHtml(c.site && c.site.hazards) + '</div>';
  }
  function packetExtraHtml(c) {
    let h = '';
    if (c.address && !isOnline(c.address)) h += '<div data-cwslot="tips" data-cwpkt data-address="' + x(c.address) + '">' + tipsHtml(c.site && c.site.tips, c.address, false, false) + '</div>';
    if (c.guides && c.guides.length) h += '<div class="cw-h">📘 Guides for this project</div>' + c.guides.map((g) => '<details class="cw-details"><summary>' + x(g.title) + '</summary>'
      + (g.steps ? '<div class="pkt-txt">' + x(g.steps) + '</div>' : '') + (g.mistakes ? '<div class="pkt-txt"><b>Common mistakes:</b> ' + x(g.mistakes) + '</div>' : '')
      + '<button type="button" class="btn btn-sm pkt-noprint" data-cw="guide" data-id="' + x(g.id) + '">Open with photos</button></details>').join('');
    return '<div class="cw-job">' + h + '<div class="cw-acts pkt-noprint">' + reportButtonHtml(c) + '</div></div>';
  }

  async function tipChange(method, path, body) {
    try {
      await call(method, path, body);
      sites.clear();
      fill(document.body);
      return true;
    } catch (e) { note(e.message || String(e), 'error'); return false; }
  }

  // ── Toolbox tab ───────────────────────────────────────────────────────────
  const st = { owner: '', mode: 'gear', restock: false, q: '', gear: null, canManage: false, gearNote: '', guides: null, canWrite: false, guideNote: '', guidesAt: 0 };
  function sameAccount() {
    if (st.owner === owner()) return;
    Object.assign(st, { owner: owner(), gear: null, canManage: false, gearNote: '', guides: null, canWrite: false, guideNote: '', guidesAt: 0, q: '' });
  }
  const failNote = (e) => (e.offline ? 'No connection. Showing the copy saved on this phone.' : String(e.message || e).slice(0, 140));
  async function forbidden(e) { if (e && (e.status === 401 || e.status === 403)) await wipeCaches(); }

  function showTab() {
    const el = document.getElementById('tb-root');
    if (!el) return;
    sameAccount();
    el.innerHTML = '<div class="section-head"><div><h1>Toolbox</h1><p>Shared gear and photo guides for the crew.</p></div></div>'
      + '<div class="js-mode-toggle">' + [['gear', 'Gear'], ['guides', 'Photo guides']].map(([k, l]) => '<button type="button" class="js-mode-btn' + (st.mode === k ? ' active' : '') + '" data-cw="mode" data-mode="' + k + '">' + l + '</button>').join('') + '</div>'
      + '<div id="tb-body"></div>';
    if (st.mode === 'gear') { paintGear(); loadGear(); } else { paintGuides(); loadGuides(paintGuideList, true).then(paintGuides); }
  }

  // Gear
  async function loadGear() {
    const g = gen, me = owner();
    if (!me) return;
    if (!st.gear) { const c = await cacheGet('gear'); if (c && !st.gear && me === owner()) { st.gear = c.items; st.canManage = c.canManage; paintGear(); } }
    try {
      const d = await call('GET', 'crew/gear', undefined, { silent: true });
      if (g !== gen || me !== owner()) return;
      st.gear = d.items || []; st.canManage = !!d.canManage; st.gearNote = '';
      cachePut('gear', { items: st.gear, canManage: st.canManage }, g);
    } catch (e) { await forbidden(e); st.gearNote = st.gear || !e.offline ? failNote(e) : 'No connection, and no copy saved on this phone yet.'; }
    paintGear();
  }
  function gearItemHtml(i) {
    const b = (act, label, primary) => '<button type="button" class="btn btn-sm' + (primary ? ' btn-primary' : '') + '" data-cw="gear" data-act="' + act + '" data-id="' + x(i.id) + '">' + label + '</button>';
    return '<div class="cw-item"><div class="cw-row"><b>' + x(i.name) + '</b><span class="cw-sub">' + (i.holder ? (i.mine ? 'You have it' : 'With ' + x(i.holder)) + (i.heldSince ? ' since ' + x(day(i.heldSince)) : '') : 'Available') + '</span></div>'
      + (i.broken ? '<div class="cw-err">Broken' + (i.brokenNote ? ': ' + x(i.brokenNote) : '') + '</div>' : '')
      + (i.low ? '<div class="cw-warn">Running low' + (i.lowNote ? ': ' + x(i.lowNote) : '') + '</div>' : '')
      + (i.updatedBy ? '<div class="cw-sub">Updated by ' + x(i.updatedBy) + ' ' + x(when(i.updatedAt)) + '</div>' : '')
      + '<div class="cw-acts">' + (i.mine ? '' : b('take', 'I have it', true)) + (i.holder && (i.mine || st.canManage) ? b('return', 'Returned', i.mine) : '')
      + (i.broken ? b('fixed', 'Fixed') : b('broken', 'Broken')) + (i.low ? b('restocked', 'Restocked') : b('low', 'Running low'))
      + (st.canManage ? '<button type="button" class="btn btn-sm" data-cw="gear-del" data-id="' + x(i.id) + '">Remove</button>' : '') + '</div></div>';
  }
  function paintGear() {
    const el = document.getElementById('tb-body');
    if (!el || st.mode !== 'gear') return;
    const old = el.querySelector('#cw-gear-new'), typed = old ? old.value : '', focus = old && document.activeElement === old;
    const all = st.gear || [], low = all.filter((i) => i.low || i.broken);
    const list = st.restock ? low : all;
    el.innerHTML = (st.gearNote ? '<div class="fm-banner">' + x(st.gearNote) + '</div>' : '')
      + '<div class="cw-acts cw-filter"><button type="button" class="btn btn-sm' + (st.restock ? '' : ' btn-primary') + '" data-cw="restock" data-on="0">All gear</button><button type="button" class="btn btn-sm' + (st.restock ? ' btn-primary' : '') + '" data-cw="restock" data-on="1">Restock list (' + low.length + ')</button></div>'
      + (st.canManage && !st.restock ? '<div class="cw-add"><input id="cw-gear-new" maxlength="80" placeholder="New item name" aria-label="New gear item"><button type="button" class="btn btn-sm" data-cw="gear-add">Add item</button></div>' : '')
      + (list.map(gearItemHtml).join('') || '<div class="empty"><p>' + (!st.gear ? (st.gearNote ? '' : 'Loading…') : st.restock ? 'Nothing is running low or broken.' : 'No gear on the list yet.') + '</p></div>');
    const nw = el.querySelector('#cw-gear-new');
    if (nw && typed) nw.value = typed;
    if (nw && focus) nw.focus();
  }
  async function gearAction(id, action, force) {
    const item = (st.gear || []).find((i) => i.id === id);
    const body = { action };
    if (action === 'broken' || action === 'low') {
      const text = await jcPrompt({ title: action === 'broken' ? 'What is broken?' : 'What is running low?', label: 'Note (optional)', max: 200, yes: 'Save' });
      if (text === null) return;
      body.note = String(text).trim();
    }
    if (force) body.force = true;
    try {
      const d = await call('POST', 'crew/gear/' + encodeURIComponent(id) + '/action', body);
      if (d.item && st.gear) st.gear = st.gear.map((i) => (i.id === id ? d.item : i));
      paintGear();
    } catch (e) {
      if (e.status === 409 && action === 'take' && !force) {
        const holder = (e.data && e.data.holder) || (item && item.holder) || 'Someone else';
        if (await jcConfirm({ title: holder + ' has it', body: 'Take it over only if you really have it now.', yes: 'I have it now', no: 'Cancel' })) return gearAction(id, 'take', true);
      } else note(e.message || String(e), 'error');
    }
    loadGear();
  }
  let adding = false;
  async function gearAdd() {
    if (adding) return;
    const inp = document.getElementById('cw-gear-new'), name = inp ? inp.value.trim() : '';
    if (!name) return;
    adding = true;
    try { await call('POST', 'crew/gear', { name }); const now = document.getElementById('cw-gear-new'); if (now) now.value = ''; loadGear(); } catch (e) { note(e.message || String(e), 'error'); }
    adding = false;
  }
  async function gearDelete(id) {
    const item = (st.gear || []).find((i) => i.id === id);
    if (!(await jcConfirm({ title: 'Remove "' + (item ? item.name : 'this item') + '" from the gear list?', yes: 'Remove', no: 'Keep', danger: true }))) return;
    try { await call('DELETE', 'crew/gear/' + encodeURIComponent(id)); loadGear(); } catch (e) { note(e.message || String(e), 'error'); }
  }

  // Guides
  async function loadGuides(paint, force) {
    sameAccount();
    const g = gen, me = owner();
    if (!me) return;
    if (!st.guides) { const c = await cacheGet('guides'); if (c && !st.guides && me === owner()) { st.guides = c.guides; st.canWrite = c.canWrite; } }
    if (st.guides) paint();
    if (!force && Date.now() - st.guidesAt < 5 * 60000) return;
    try {
      const d = await call('GET', 'crew/guides', undefined, { silent: true });
      if (g !== gen || me !== owner()) return;
      st.guides = d.guides || []; st.canWrite = !!d.canWrite; st.guideNote = ''; st.guidesAt = Date.now();
      await cachePut('guides', { guides: st.guides, canWrite: st.canWrite }, g);
      syncPhotos();
    } catch (e) { await forbidden(e); st.guideNote = st.guides || !e.offline ? failNote(e) : 'No connection, and no copy saved on this phone yet.'; }
    paint();
  }
  let syncing = false;
  async function syncPhotos() { // saves guide photos for offline, one at a time, and drops ones no guide uses
    if (syncing || !stay() || !st.guides) return;
    syncing = true;
    const g = gen, me = owner();
    try {
      const want = new Set(st.guides.flatMap((q) => q.photoIds || []));
      const prefix = me + '|img|';
      const keys = await run(cDb, 'kv', 'readonly', (s) => s.getAllKeys());
      const have = new Set(keys.map(String).filter((k) => k.indexOf(prefix) === 0).map((k) => k.slice(prefix.length)));
      for (const id of have) if (!want.has(id)) await run(cDb, 'kv', 'readwrite', (s) => s.delete(prefix + id));
      for (const id of want) {
        if (have.has(id)) continue;
        if (g !== gen || me !== owner() || navigator.onLine === false) break;
        try { await cachePut('img|' + id, await call('GET', 'crew/photo/' + encodeURIComponent(id), undefined, { silent: true, blob: true }), g); }
        catch (e) { if (e.offline || e.status === 429 || e.status === 401 || e.status === 403) break; }
        await new Promise((r) => setTimeout(r, 700)); // well under the per-person request limit
      }
    } catch (_) { /* tried again next time */ }
    syncing = false;
  }
  function paintGuides() {
    const el = document.getElementById('tb-body');
    if (!el || st.mode !== 'guides') return;
    if (!el.querySelector('#cw-guide-q')) {
      el.innerHTML = '<div id="cw-guide-top"></div><div class="cw-add"><input id="cw-guide-q" type="search" placeholder="Search guides" aria-label="Search guides"></div><div id="cw-guide-list"></div>';
      el.querySelector('#cw-guide-q').value = st.q;
    }
    paintGuideList();
  }
  function paintGuideList() {
    const list = document.getElementById('cw-guide-list'), top = document.getElementById('cw-guide-top');
    if (!list || !top) return;
    top.innerHTML = (st.guideNote ? '<div class="fm-banner">' + x(st.guideNote) + '</div>' : '')
      + (st.canWrite ? '<div class="cw-acts cw-filter"><button type="button" class="btn btn-sm btn-primary" data-cw="guide-new">Add a guide</button></div>' : '');
    const words = st.q.toLowerCase().split(/\s+/).filter(Boolean);
    const rows = (st.guides || []).filter((g) => { const t = [g.title, g.steps, g.mistakes].concat(g.projects || []).join(' ').toLowerCase(); return words.every((w) => t.indexOf(w) >= 0); });
    list.innerHTML = rows.map((g) => '<button type="button" class="cw-item cw-link" data-cw="guide" data-id="' + x(g.id) + '"><b>' + x(g.title) + '</b><span class="cw-sub">' + x((g.projects || []).join(', ')) + ((g.photoIds || []).length ? ' · ' + g.photoIds.length + ' photo' + (g.photoIds.length === 1 ? '' : 's') : '') + '</span></button>').join('')
      || '<div class="empty"><p>' + (!st.guides ? (st.guideNote ? '' : 'Loading…') : words.length ? 'No guide matches.' : 'No guides yet.') + '</p></div>';
  }
  async function openGuide(id) {
    if (!(st.guides || []).some((g) => g.id === id)) await loadGuides(() => {}, true);
    const g = (st.guides || []).find((q) => q.id === id);
    if (!g) { note('That guide is not saved on this phone.', 'info'); return; }
    const d = dialog('cw-guide', g.title,
      (g.steps ? '<div class="cw-h">Steps</div><div class="cw-pre">' + x(g.steps) + '</div>' : '')
      + (g.mistakes ? '<div class="cw-h">Common mistakes</div><div class="cw-pre">' + x(g.mistakes) + '</div>' : '')
      + thumbs(g.photoIds, true)
      + ((g.projects || []).length ? '<div class="cw-sub">Projects: ' + x(g.projects.join(', ')) + '</div>' : '')
      + (g.updatedBy ? '<div class="cw-sub">Updated by ' + x(g.updatedBy) + ' ' + x(day(g.updatedAt)) + '</div>' : ''),
      st.canWrite ? '<button type="button" class="btn btn-sm" data-cw="guide-edit" data-id="' + x(g.id) + '">Edit</button>' : '');
    hydrate(d.body);
  }
  async function editGuide(id) {
    if (id && navigator.onLine !== false) await loadGuides(() => {}, true); // edit the newest text, not a saved copy
    if (id && !document.getElementById('cw-guide')) return; // closed while loading
    const g = id ? (st.guides || []).find((q) => q.id === id) : null;
    if (id && !g) return;
    let guideId = id || '', changed = false, rev = (g && g.rev) || 0;
    const picked = new Set((g && g.projects) || []);
    let photos = ((g && g.photoIds) || []).slice();
    closeIf('cw-guide');
    const d = dialog('cw-edit', g ? 'Edit guide' : 'New guide',
      '<label class="dp-fld" for="cw-g-title">Title</label><input id="cw-g-title" maxlength="120">'
      + '<label class="dp-fld" for="cw-g-steps">Steps</label><textarea id="cw-g-steps" rows="6" maxlength="4000"></textarea>'
      + '<label class="dp-fld" for="cw-g-mist">Common mistakes</label><textarea id="cw-g-mist" rows="3" maxlength="2000"></textarea>'
      + '<div class="cw-h">Show on these projects</div><div id="cw-g-proj" class="cw-checks"></div>'
      + '<div class="cw-add"><input id="cw-g-other" maxlength="200" placeholder="Another project name" aria-label="Another project name"><button type="button" class="btn btn-sm" id="cw-g-otheradd">Add</button></div>'
      + '<div class="cw-h">Photos (up to 6)</div><div id="cw-g-photos"></div><div id="cw-g-msg" class="cw-err" role="alert"></div>',
      (g ? '<button type="button" class="btn btn-sm dp-btn-danger" id="cw-g-del">Delete</button>' : '') + '<button type="button" class="btn btn-sm btn-primary" id="cw-g-save">Save</button>',
      () => { if (!changed) return true; jcConfirm({ title: 'Leave without saving?', yes: 'Leave', no: 'Keep editing', danger: true }).then((ok) => { if (ok) d.close(); }); return false; });
    const q = (s) => d.ov.querySelector(s), msg = q('#cw-g-msg');
    q('#cw-g-title').value = g ? g.title || '' : '';
    q('#cw-g-steps').value = g ? g.steps || '' : '';
    q('#cw-g-mist').value = g ? g.mistakes || '' : '';
    d.body.addEventListener('input', () => { changed = true; });
    let names = [];
    const paintProjects = () => {
      const all = [...new Set([...picked, ...names])];
      q('#cw-g-proj').innerHTML = all.map((n) => '<label class="cw-check"><input type="checkbox" value="' + x(n) + '"' + (picked.has(n) ? ' checked' : '') + '><span>' + x(n) + '</span></label>').join('') || '<div class="cw-sub">No project names loaded.</div>';
    };
    paintProjects();
    q('#cw-g-proj').addEventListener('change', (e) => { const c = e.target; if (c.checked) picked.add(c.value); else picked.delete(c.value); changed = true; });
    q('#cw-g-otheradd').addEventListener('click', () => { const v = q('#cw-g-other').value.trim(); if (!v) return; picked.add(v); q('#cw-g-other').value = ''; changed = true; paintProjects(); });
    (async () => {
      try {
        const jobs = await JCITDispatch.searchJobs('', { back: 60, ahead: 365, limit: 2000 });
        names = [...new Set(jobs.map((j) => String(j.project || '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
        paintProjects();
      } catch (_) { /* the typed box still works */ }
    })();
    const paintPhotos = () => {
      q('#cw-g-photos').innerHTML = !guideId ? '<div class="cw-sub">Save the guide first, then add photos.</div>'
        : '<div class="cw-thumbs">' + photos.map((p) => '<span class="cw-thumbwrap"><button type="button" class="cw-thumb" data-cw="zoom" data-id="' + x(p) + '"><img data-cwimg="' + x(p) + '" data-cwkeep alt="Photo"></button><button type="button" class="btn btn-sm cw-rm" data-photo="' + x(p) + '">Remove</button></span>').join('') + '</div>'
          + (photos.length < 6 ? '<input id="cw-g-file" type="file" accept="image/*" aria-label="Add a photo">' : '');
      hydrate(q('#cw-g-photos'));
    };
    paintPhotos();
    const refresh = () => { st.guidesAt = 0; return loadGuides(paintGuideList, true); };
    q('#cw-g-photos').addEventListener('change', async (e) => {
      const f = e.target.files && e.target.files[0];
      if (!f) return;
      msg.textContent = 'Adding the photo…'; e.target.disabled = true;
      try {
        const p = await shrink(f);
        const r = await call('POST', 'crew/guides/' + encodeURIComponent(guideId) + '/photos', { photo: p.data });
        photos.push(r.photoId); msg.textContent = ''; refresh();
      } catch (err) { msg.textContent = err.message || String(err); }
      paintPhotos();
    });
    q('#cw-g-photos').addEventListener('click', async (e) => {
      const b = e.target.closest('[data-photo]');
      if (!b || !(await jcConfirm({ title: 'Remove this photo?', yes: 'Remove', no: 'Keep', danger: true }))) return;
      try {
        await call('DELETE', 'crew/guides/' + encodeURIComponent(guideId) + '/photos/' + encodeURIComponent(b.getAttribute('data-photo')));
        photos = photos.filter((p) => p !== b.getAttribute('data-photo')); paintPhotos(); refresh();
      } catch (err) { msg.textContent = err.message || String(err); }
    });
    q('#cw-g-save').addEventListener('click', async (e) => {
      const body = { title: q('#cw-g-title').value.trim(), steps: q('#cw-g-steps').value.trim(), mistakes: q('#cw-g-mist').value.trim(), projects: [...picked] };
      if (!body.title) { msg.textContent = 'Give the guide a title.'; return; }
      if (body.projects.length > 20) { msg.textContent = 'Pick 20 projects at most.'; return; }
      const btn = e.currentTarget; btn.disabled = true; msg.textContent = '';
      try {
        const isNew = !guideId;
        const r = await call(isNew ? 'POST' : 'PUT', 'crew/guides' + (isNew ? '' : '/' + encodeURIComponent(guideId)), Object.assign({ rev }, body));
        rev = (r.guide && r.guide.rev) || 0;
        guideId = (r.guide && r.guide.id) || guideId; changed = false;
        await refresh();
        note('Guide saved.');
        if (isNew) paintPhotos(); else d.close();
      } catch (err) { msg.textContent = err.message || String(err); }
      btn.disabled = false;
    });
    if (g) q('#cw-g-del').addEventListener('click', async () => {
      if (!(await jcConfirm({ title: 'Delete this guide and its photos?', yes: 'Delete', no: 'Keep', danger: true }))) return;
      try { await call('DELETE', 'crew/guides/' + encodeURIComponent(guideId)); d.close(); refresh(); } catch (err) { msg.textContent = err.message || String(err); }
    });
  }

  // ── Manager view > Job reports ────────────────────────────────────────────
  const jr = { all: false, items: null, canResolve: false, err: '', open: 0, seq: 0, timer: 0 };
  const openReports = () => (editor() ? jr.open : 0);
  const badgeHtml = () => '<span class="mgr-badge" id="mgr-jr-subbadge"' + (jr.open > 0 ? '' : ' style="display:none"') + '>' + (jr.open > 99 ? '99+' : (jr.open || '')) + '</span>';
  function applyCount() {
    const el = document.getElementById('mgr-jr-subbadge');
    if (el) { el.textContent = jr.open > 0 ? (jr.open > 99 ? '99+' : String(jr.open)) : ''; el.style.display = jr.open > 0 ? '' : 'none'; }
    try { fbApplyCount(); } catch (_) { /* the Manager tab's total */ }
  }
  async function refreshCount() {
    if (!editor() || !owner()) return;
    try { const d = await call('GET', 'crew/problems?status=open', undefined, { silent: true }); jr.open = Number(d.openCount) || 0; applyCount(); } catch (_) { /* keep the last number */ }
  }
  function startBadge() {
    if (jr.timer || !editor()) return;
    refreshCount();
    jr.timer = setInterval(() => { if (!document.hidden) refreshCount(); }, 180000);
  }
  function showReports() { jr.items = null; jr.err = ''; paintReports(); loadReports(); }
  async function loadReports() {
    const my = ++jr.seq;
    try {
      const d = await call('GET', 'crew/problems?status=' + (jr.all ? 'all' : 'open'));
      if (my !== jr.seq) return;
      jr.items = d.items || []; jr.canResolve = !!d.canResolve; jr.open = Number(d.openCount) || 0; jr.err = '';
      applyCount();
    } catch (e) { if (my !== jr.seq) return; jr.err = String(e.message || e).slice(0, 140); }
    paintReports();
  }
  function paintReports() {
    const el = document.getElementById('jr-root');
    if (!el) return;
    el.innerHTML = '<div class="cw-acts cw-filter"><button type="button" class="btn btn-sm' + (jr.all ? '' : ' btn-primary') + '" data-cw="jr-filter" data-all="0">Open</button><button type="button" class="btn btn-sm' + (jr.all ? ' btn-primary' : '') + '" data-cw="jr-filter" data-all="1">All</button></div>'
      + (jr.err ? '<div class="fm-banner fm-warn">' + x(jr.err) + '</div>' : '')
      + (!jr.items ? (jr.err ? '' : '<div class="empty"><p>Loading…</p></div>') : (jr.items.map((r) => '<div class="cw-item"><div class="cw-row"><b>' + x(TYPES[r.type] || r.type) + '</b><span class="cw-sub">' + x(r.by) + ' · ' + x(when(r.at)) + '</span></div>'
        + '<div>' + x(r.project) + (r.address ? ' <span class="cw-sub">' + x(r.address) + '</span>' : '') + '</div>'
        + (r.note ? '<div class="cw-pre">' + x(r.note) + '</div>' : '') + thumbs(r.photoId ? [r.photoId] : [], false)
        + (r.resolved ? '<div class="cw-sub">Done by ' + x(r.resolvedBy) + ' ' + x(when(r.resolvedAt)) + (r.resolution ? ': ' + x(r.resolution) : '') + '</div>' : '')
        + (jr.canResolve ? '<div class="cw-acts"><button type="button" class="btn btn-sm' + (r.resolved ? '' : ' btn-primary') + '" data-cw="resolve" data-id="' + x(r.id) + '" data-to="' + (r.resolved ? '0' : '1') + '">' + (r.resolved ? 'Reopen' : 'Mark done') + '</button></div>' : '') + '</div>').join('')
        || '<div class="empty"><p>' + (jr.all ? 'No reports yet.' : 'No open reports.') + '</p></div>'));
    hydrate(el);
  }
  async function resolveReport(id, done) {
    let resolution = '';
    if (done) {
      const text = await jcPrompt({ title: 'Mark this report done', label: 'What was done (optional)', max: 600, yes: 'Mark done' });
      if (text === null) return;
      resolution = String(text).trim();
    }
    try { await call('PUT', 'crew/problems/' + encodeURIComponent(id), { resolved: done, resolution }); sites.clear(); loadReports(); }
    catch (e) { note(e.message || String(e), 'error'); }
  }

  // ── One click handler for everything with data-cw ─────────────────────────
  document.addEventListener('click', async (e) => {
    const el = e.target.closest && e.target.closest('[data-cw]');
    if (!el) return;
    const act = el.getAttribute('data-cw'), id = el.getAttribute('data-id');
    if (act === 'close') { const ov = el.closest('.cw-ov'); if (ov && ov.cwClose) ov.cwClose(); }
    else if (act === 'report') reportForm({ id: el.getAttribute('data-jobid'), project: el.getAttribute('data-project'), address: el.getAttribute('data-address') });
    else if (act === 'retry') {
      await queue.flush({ retryFailed: true });
      if (await queue.count().catch(() => 0)) note(navigator.onLine === false ? 'Still no connection.' : 'Not sent yet. Open Details to see why.', 'info');
      else note('Reports sent.');
    } else if (act === 'unsent') showUnsent();
    else if (act === 'discard') {
      if (await jcConfirm({ title: 'Delete this unsent report?', body: 'It has not reached anyone.', yes: 'Delete', no: 'Keep', danger: true })) {
        if (queue.sending() === id) { note('That report is being sent right now.', 'info'); return; }
        await queue.discard(id); closeIf('cw-unsent'); showUnsent();
      }
    } else if (act === 'zoom') zoom(id);
    else if (act === 'tip-add') {
      const inp = el.parentElement.querySelector('.cw-tip-new'), text = inp ? inp.value.trim() : '';
      if (!text || el.disabled) return;
      el.disabled = true;
      inp.value = '';
      if (!(await tipChange('POST', 'crew/tips', { address: el.getAttribute('data-address'), text }))) { inp.value = text; el.disabled = false; }
    } else if (act === 'tip-edit') {
      const text = await jcPrompt({ title: 'Edit tip', label: TIP_HINT, value: el.getAttribute('data-text'), max: 500, yes: 'Save' });
      if (text !== null && String(text).trim()) tipChange('PUT', 'crew/tips/' + encodeURIComponent(id), { text: String(text).trim() });
    } else if (act === 'tip-del') {
      if (await jcConfirm({ title: 'Delete this tip?', yes: 'Delete', no: 'Keep', danger: true })) tipChange('DELETE', 'crew/tips/' + encodeURIComponent(id));
    } else if (act === 'mode') { st.mode = el.getAttribute('data-mode'); showTab(); }
    else if (act === 'restock') { st.restock = el.getAttribute('data-on') === '1'; paintGear(); }
    else if (act === 'gear') gearAction(id, el.getAttribute('data-act'), false);
    else if (act === 'gear-add') gearAdd();
    else if (act === 'gear-del') gearDelete(id);
    else if (act === 'guide') openGuide(id);
    else if (act === 'guide-new') editGuide('');
    else if (act === 'guide-edit') { if (!el.disabled) { el.disabled = true; el.textContent = 'Opening…'; editGuide(id); } }
    else if (act === 'jr-filter') { jr.all = el.getAttribute('data-all') === '1'; showReports(); }
    else if (act === 'resolve') resolveReport(id, el.getAttribute('data-to') === '1');
  });
  document.addEventListener('input', (e) => { if (e.target && e.target.id === 'cw-guide-q') { st.q = e.target.value; paintGuideList(); } });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || !e.target || !e.target.classList) return;
    const add = e.target.id === 'cw-gear-new' || e.target.classList.contains('cw-tip-new');
    if (add) { e.preventDefault(); const b = e.target.parentElement.querySelector('button'); if (b) b.click(); }
  });

  // ── Sign-in, sign-out and when to send ────────────────────────────────────
  function signedIn() {
    sameAccount();
    resume(); // a report that was being typed when the app reloaded; needs no role or connection
    updateBar();
    queue.flush();
    const tab = document.getElementById('view-toolbox');
    if (tab && tab.classList.contains('active')) showTab();
    // guides and their photos are saved ahead of time, so they are there with no signal
    else if (stay()) setTimeout(() => { if (navigator.onLine !== false) loadGuides(() => {}, true); }, 8000);
  }
  async function wipeCaches() {
    gen++; sites.clear();
    urls.forEach((u) => URL.revokeObjectURL(u)); urls.clear();
    st.owner = ''; st.gear = null; st.guides = null; st.guidesAt = 0;
    jr.items = null;
    try { await run(cDb, 'kv', 'readwrite', (s) => s.clear()); } catch (_) { /* nothing saved */ }
  }
  async function signOutWipe() {
    try { await queue.wipeMine(); } catch (_) { /* nothing queued */ }
    await wipeCaches();
    clearDraft();
    jr.open = 0;
  }
  window.addEventListener('online', () => { if (owner()) queue.flush(); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && owner()) { updateBar(); queue.flush(); } });
  setInterval(() => { if (!document.hidden && owner() && document.getElementById('cw-bar')) queue.flush(); }, 60000);

  const css = document.createElement('style');
  css.textContent = [
    'body[data-tab="toolbox"] .week-bar{display:none}',
    '#tb-body,#jr-root{max-width:720px}',
    '.cw-item{display:block;width:100%;box-sizing:border-box;text-align:left;border:1px solid var(--border);border-radius:10px;background:var(--surface);color:var(--text);padding:10px 12px;margin-bottom:8px;font:inherit;overflow-wrap:anywhere}',
    '.cw-link{cursor:pointer;min-height:44px}.cw-link b,.cw-link span{display:block}',
    '.cw-row{display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap}',
    '.cw-sub{font-size:12.5px;color:var(--text3)}',
    '.cw-err{font-size:13px;color:var(--red)}.cw-warn{font-size:13px;color:#B45309}',
    '.cw-acts{display:flex;gap:8px;flex-wrap:wrap;margin-top:8px}.cw-filter{margin:0 0 10px}',
    '.cw-acts .btn,.cw-add .btn,.cw-ft .btn,.cw-report,.cw-gbtn,.cw-haz .btn{min-height:40px;justify-content:center}',
    '.cw-ft{display:flex;gap:8px;flex-wrap:wrap;justify-content:flex-end}.cw-x{min-width:40px;min-height:40px}',
    '.cw-add{display:flex;gap:8px;margin:8px 0;align-items:center}',
    '.cw-add input{flex:1;min-width:0;min-height:40px;box-sizing:border-box;font-size:16px;font-family:inherit;padding:8px 11px;border-radius:8px;border:1.5px solid var(--border2);background:var(--surface);color:var(--text)}',
    '.cw-ov .dp-modal input,.cw-ov .dp-modal select,.cw-ov .dp-modal textarea,.dp-modal .cw-add input{font-size:16px;min-height:40px}',
    '.cw-checks{max-height:200px;overflow:auto;border:1px solid var(--border);border-radius:8px;padding:4px 10px}',
    '.cw-check{display:flex;gap:10px;align-items:center;min-height:40px;cursor:pointer}',
    '.cw-check input,.cw-ov .dp-modal .cw-check input{width:20px;height:20px;min-height:0;flex:none;margin:0;padding:0}',
    '.cw-h{font-weight:600;font-size:13px;margin:12px 0 4px}',
    '.cw-pre{white-space:pre-wrap;overflow-wrap:anywhere}',
    '.cw-haz{border:2px solid var(--red);border-radius:10px;padding:8px 10px;margin:8px 0;font-size:13.5px;color:var(--text);overflow-wrap:anywhere}.cw-haz>b{color:var(--red)}.cw-haz-row{margin-top:6px}',
    '.cw-job{margin-top:8px;font-size:13.5px;overflow-wrap:anywhere}.cw-tip{padding:6px 0;border-top:1px solid var(--border)}',
    '.cw-gbtn{margin:0 8px 8px 0;white-space:normal}',
    '.cw-details{margin-bottom:6px}.cw-details summary{cursor:pointer;min-height:40px;display:flex;align-items:center}',
    '.cw-thumbs{display:flex;flex-wrap:wrap;gap:8px;margin:8px 0}.cw-thumbwrap{display:flex;flex-direction:column;gap:4px}',
    '.cw-thumb{width:96px;height:96px;padding:0;border:1px solid var(--border2);border-radius:8px;overflow:hidden;background:var(--surface2);cursor:pointer}.cw-thumb img{width:100%;height:100%;object-fit:cover;font-size:11px}',
    '.cw-big{max-width:100%;max-height:70vh;display:block;margin:8px auto 0;border-radius:8px}',
    '#cw-bar{position:fixed;left:50%;transform:translateX(-50%);bottom:calc(76px + env(safe-area-inset-bottom,0px));z-index:950;display:flex;gap:8px;align-items:center;flex-wrap:wrap;justify-content:center;width:max-content;max-width:calc(100vw - 24px);box-sizing:border-box;padding:6px 12px;border-radius:10px;border:1px solid #d9822b;background:#fff4e5;color:#6b3d00;font-size:13px;box-shadow:0 4px 14px rgba(0,0,0,.18)}',
    '#cw-bar button{min-height:40px;padding:0 14px;border-radius:8px;border:1px solid #d9822b;background:#fff;color:#6b3d00;font:inherit;font-weight:600;cursor:pointer}',
    '@media print{#cw-bar{display:none}}',
  ].join('\n');
  document.head.appendChild(css);

  root.CrewTools = {
    showTab, clearDraft, mode: () => st.mode, setMode: (m) => { if (m === 'gear' || m === 'guides') st.mode = m; }, showReports, startBadge, badgeHtml, openReports, signedIn, wipeCaches, signOutWipe, fill,
    unsentCount: () => queue.count(),
    popupTopHtml, popupBottomHtml, reportButtonHtml, packetHazardsHtml, packetExtraHtml,
  };
})(typeof window !== 'undefined' ? window : globalThis);
