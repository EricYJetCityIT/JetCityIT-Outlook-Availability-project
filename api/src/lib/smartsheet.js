const SMARTSHEET_API_BASE = 'https://api.smartsheet.com/2.0';
const STATUS_VALUES = new Set(['In Progress', 'Complete', 'Cancelled', 'Postponed']);

function getSheetId() {
  const id = process.env.SMARTSHEET_SHEET_ID;
  if (!id) throw new Error('SMARTSHEET_SHEET_ID is not configured');
  return id;
}

function getToken() {
  const token = process.env.SMARTSHEET_API_TOKEN;
  if (!token) throw new Error('SMARTSHEET_API_TOKEN is not configured');
  return token;
}

// Fetches the full "JCIT 2026 Crew Calendar" sheet, including the
// structured objectValue on multi-value cells (contact/picklist columns)
// so names and picklist entries can be read reliably instead of splitting
// displayValue strings on commas.
async function fetchSheet() {
  const res = await fetch(`${SMARTSHEET_API_BASE}/sheets/${getSheetId()}?include=objectValue,attachments,format`, {
    headers: { Authorization: `Bearer ${getToken()}` },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Smartsheet API error ${res.status}: ${text}`);
  }
  return res.json();
}

// The crew calendar's version number only (GET /sheets/{id}/version — a tiny
// response, no rows). It goes up with every change to the sheet, so comparing
// it to the version the last sync saw tells us whether a full sync is needed.
// 10 s timeout: this runs behind a background refresh, never worth waiting on.
async function fetchSheetVersion() {
  const res = await fetch(`${SMARTSHEET_API_BASE}/sheets/${getSheetId()}/version`, {
    headers: { Authorization: `Bearer ${getToken()}` },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Smartsheet version error ${res.status}: ${text}`);
  }
  const body = await res.json();
  return body && body.version != null ? Number(body.version) : null;
}

// Fetches a single attachment's metadata, which is the only place Smartsheet
// exposes a download `url` — and only as a short-lived temporary link (the
// sheet-level include=attachments returns id/name/mimeType but no url). The
// /api/attachment endpoint calls this on demand so the browser gets a fresh
// link each click and the API token never leaves the server.
async function fetchAttachment(attachmentId) {
  const res = await fetch(
    `${SMARTSHEET_API_BASE}/sheets/${getSheetId()}/attachments/${encodeURIComponent(attachmentId)}`,
    { headers: { Authorization: `Bearer ${getToken()}` } }
  );
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Smartsheet attachment error ${res.status}: ${text}`);
  }
  return res.json();
}

// Fetches just the column definitions for an arbitrary sheet (used to look
// up a column id by title without pulling every row). Returns { columns }
// to match the shape fetchSheet/resolveColumns expect.
async function fetchSheetColumns(sheetId) {
  const res = await fetch(`${SMARTSHEET_API_BASE}/sheets/${sheetId}/columns?includeAll=true`, {
    headers: { Authorization: `Bearer ${getToken()}` },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Smartsheet columns error ${res.status}: ${text}`);
  }
  const data = await res.json();
  return { columns: data.data || [] };
}

// Fetches an arbitrary sheet but only the rows modified at/after sinceISO
// (Smartsheet's rowsModifiedSince filter). Used by the report matcher to
// read just the newly-submitted Daily Project Report rows instead of the
// whole (~1,900 row) sheet each run. Returns the full sheet JSON (columns +
// the filtered rows). Omitting sinceISO returns all rows.
async function fetchRowsModifiedSince(sheetId, sinceISO) {
  const q = sinceISO ? `?rowsModifiedSince=${encodeURIComponent(sinceISO)}` : '';
  const res = await fetch(`${SMARTSHEET_API_BASE}/sheets/${sheetId}${q}`, {
    headers: { Authorization: `Bearer ${getToken()}` },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Smartsheet API error ${res.status}: ${text}`);
  }
  return res.json();
}

// Low-level PUT /rows for an arbitrary sheet. `rows` is the Smartsheet row
// array (each `{ id, cells: [...] }`). allowPartialSuccess makes Smartsheet
// apply the rows it can and report the rest in failedItems instead of
// rejecting the whole batch — important for the matcher, where one stale
// row id (a deleted job) shouldn't block every other tick.
async function putRows(sheetId, rows, { allowPartialSuccess = false } = {}) {
  const q = allowPartialSuccess ? '?allowPartialSuccess=true' : '';
  const res = await fetch(`${SMARTSHEET_API_BASE}/sheets/${sheetId}/rows${q}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(rows),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Smartsheet row update error ${res.status}: ${text}`);
  }
  return res.json();
}

// Multi-value cells (MULTI_CONTACT_LIST, MULTI_PICKLIST) carry their values
// in objectValue.values, either as plain strings (picklist) or {name,email}
// objects (contact). Falls back to splitting displayValue for older
// responses that lack objectValue.
function cellMultiValues(cell) {
  if (cell && cell.objectValue && Array.isArray(cell.objectValue.values)) {
    return cell.objectValue.values
      .map((v) => (typeof v === 'string' ? v : v.name || v.email))
      .filter(Boolean);
  }
  if (cell && cell.displayValue) {
    return cell.displayValue.split(',').map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

function cellText(cell) {
  if (!cell) return '';
  if (cell.displayValue != null) return String(cell.displayValue).trim();
  if (cell.value != null) return String(cell.value).trim();
  return '';
}

// Reads a single-contact cell (e.g. "Client Mover") into { name, email }.
// Contacts picked from the directory carry the email in objectValue; a plain
// name has none; and a free-typed email lands in displayValue. Returns null
// when the cell is empty. email is '' when only a name is known.
function contactCell(cell) {
  if (!cell) return null;
  let name = '', email = '';
  const ov = cell.objectValue;
  if (ov) {
    if (Array.isArray(ov.values) && ov.values.length) { name = ov.values[0].name || ''; email = ov.values[0].email || ''; }
    else { name = ov.name || ''; email = ov.email || ''; }
  }
  if (!name) name = cellText(cell);
  if (!email) {
    const m = String(cell.displayValue != null ? cell.displayValue : (cell.value || '')).match(/[^\s@]+@[^\s@]+\.[^\s@]+/);
    if (m) email = m[0];
  }
  if (!name && !email) return null;
  return { name: String(name).trim(), email: String(email).trim() };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Canonical display-name overrides for people whose Smartsheet contact label is
// wrong/inconsistent, so the app shows one name everywhere (crew, roster, and
// name-matching) without rewriting Smartsheet data. Add more as `email: name`.
// Also keyed by the bad name itself for the rare cell that has a name but no
// email.
//   - jason@jetcityit.com is labeled "Jason M" in Smartsheet but is Jason
//     Pletschette — standardized to "Jason P" (JCIT roster convention).
//   - shinnt@jetcityit.com (Shinn Thant Wunna) is labeled BOTH "Shinn T" and
//     "Shinn W" across rows — the same person, two labels. Standardized to
//     "Shinn W" so the roster/assign list shows one entry, not a dup.
const NAME_OVERRIDES_BY_EMAIL = { 'jason@jetcityit.com': 'Jason P', 'shinnt@jetcityit.com': 'Shinn W' };
const NAME_ALIASES = { 'jason m': 'Jason P', 'shinn t': 'Shinn W' };
function canonicalName(email, name) {
  const e = String(email || '').toLowerCase();
  if (NAME_OVERRIDES_BY_EMAIL[e]) return NAME_OVERRIDES_BY_EMAIL[e];
  const n = String(name || '').trim().toLowerCase();
  if (NAME_ALIASES[n]) return NAME_ALIASES[n];
  return name;
}

// Smartsheet doesn't reject free text typed into a contact-type cell — it
// just stores it as an ad-hoc {name: "<whatever was typed>"} contact object
// with no email, indistinguishable in shape from a real directory pick.
// Real names in this roster are consistently short ("First L" or "First
// Last"); a scheduling note or placeholder like "Optional - Open Event" is
// much longer/wordier or sentence-like, so reject on that basis instead of
// trusting any non-empty v.name.
function isPlausibleName(s) {
  if (!s) return false;
  const trimmed = s.trim();
  if (!trimmed || trimmed.length > 30) return false;
  if (/[.]/.test(trimmed)) return false;
  if (trimmed.split(/\s+/).length > 3) return false;
  return true;
}

// The "JCIT Lead"/"Technicians" columns are meant to only ever hold real
// people picked from the directory, but in practice a few rows have stray
// free text typed into them instead (e.g. a scheduling note, or a
// placeholder like "Optional - Open Event") and a few resolve to only a
// bare email with no name attached to that particular cell entry (even
// though the same email has a real name elsewhere via contactOptions).
// This resolves emails to their real name via emailToName and drops
// anything that isn't a real contact (a bare object value, an implausible
// name, or an unresolvable email) rather than accepting arbitrary strings.
function techNamesFromCell(cell, emailToName) {
  const names = [];
  const addResolved = (raw) => {
    const key = String(raw).toLowerCase();
    if (emailToName.has(key)) names.push(emailToName.get(key));
  };
  if (cell && cell.objectValue && Array.isArray(cell.objectValue.values)) {
    cell.objectValue.values.forEach((v) => {
      if (typeof v === 'string') {
        if (EMAIL_RE.test(v)) addResolved(v);
        return; // a bare non-email string here is free-text noise, not a name
      }
      if (v.name && isPlausibleName(v.name)) { names.push(canonicalName(v.email, v.name)); return; }
      if (v.email) { addResolved(v.email); return; }
    });
  } else if (cell && cell.displayValue) {
    cell.displayValue.split(',').map((s) => s.trim()).filter(Boolean).forEach((s) => {
      if (EMAIL_RE.test(s)) addResolved(s);
      else if (isPlausibleName(s)) names.push(canonicalName(null, s)); // no objectValue — best effort
    });
  }
  return names;
}

// Resolves the sheet's columns by title (throwing if the layout changed)
// and builds an email->name lookup from the "JCIT Lead"/"Technicians"
// columns' contact options. Shared by both reading (transformSheetToDispatch)
// and writing (updateJobCrew) so the two stay consistent.
function resolveColumns(sheet) {
  const colByTitle = {};
  sheet.columns.forEach((c) => {
    colByTitle[c.title] = c;
  });
  const requireColumn = (title) => {
    const c = colByTitle[title];
    if (!c) throw new Error(`Smartsheet column "${title}" not found — sheet layout may have changed`);
    return c;
  };

  const COLUMNS = {
    date: requireColumn('Date'),
    project: requireColumn('Project'),
    address: requireColumn('Address'),
    duration: requireColumn('Est Duration (hrs)'),
    startTime: requireColumn('Start Time'),
    lead: requireColumn('JCIT Lead'),
    technicians: requireColumn('Technicians'),
    poc: requireColumn('POC'),
    notes: requireColumn('Work Order Notes'),
    client: requireColumn('Client'),
    crewSize: requireColumn('Crew Size'),
    status: requireColumn('Status'),
    // Optional (not requireColumn): the "Proj Rpt Rec'd" checkbox drives the
    // Project-reports view's red/green. Absent → every job reads as "no report".
    reportReceived: colByTitle["Proj Rpt Rec'd"] || null,
    // Optional: the client-side contact ("Client Mover"). Mostly name-only, but
    // some carry a real email — surfaced so "Forward report" can offer it.
    clientMover: colByTitle['Client Mover'] || null,
  };

  const emailToName = new Map();
  (COLUMNS.lead.contactOptions || []).forEach((c) => c.email && c.name && emailToName.set(c.email.toLowerCase(), canonicalName(c.email, c.name)));
  (COLUMNS.technicians.contactOptions || []).forEach((c) => c.email && c.name && emailToName.set(c.email.toLowerCase(), canonicalName(c.email, c.name)));

  return { COLUMNS, emailToName };
}

// Pushes a crew assignment change for one job back into its Smartsheet row.
// Only touches the "JCIT Lead"/"Technicians" cells — everything else about
// the job (address, time, notes, etc.) stays Smartsheet-managed. Contacts
// with no resolvable email are silently dropped (can't write a name-only
// contact back reliably); this is a deliberate limitation, not a bug.
//
// Two gotchas found by testing against the real sheet, both fixed here:
// 1. Sending a CONTACT with only `email` (no `name`) let Smartsheet
//    substitute that email's own directory display name instead of the
//    abbreviated name ("Jason M") this sheet actually uses — so the name
//    is always sent explicitly alongside the email, never omitted.
// 2. Sending `objectValue: {values: []}` to clear a cell was rejected by
//    Smartsheet — clearing a cell requires `value: null` instead.
// The two crew cells for one job row (shared by the single save and the several-days save).
function crewCells(leadColumnId, technicianColumnId, leadNames, technicianNames, nameToEmail) {
  const toContacts = (names) =>
    names
      .map((n) => ({ name: n, email: nameToEmail.get(n) }))
      .filter((c) => c.email)
      .map((c) => ({ objectType: 'CONTACT', email: c.email, name: c.name }));

  const toCell = (columnId, names) => {
    const contacts = toContacts(names);
    return contacts.length
      ? { columnId, objectValue: { objectType: 'MULTI_CONTACT', values: contacts } }
      : { columnId, value: null };
  };

  return [toCell(leadColumnId, leadNames), toCell(technicianColumnId, technicianNames)];
}

async function updateJobCrew(rowId, leadColumnId, technicianColumnId, leadNames, technicianNames, nameToEmail) {
  const body = [{ id: rowId, cells: crewCells(leadColumnId, technicianColumnId, leadNames, technicianNames, nameToEmail) }];

  const res = await fetch(`${SMARTSHEET_API_BASE}/sheets/${getSheetId()}/rows`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Smartsheet row update error ${res.status}: ${text}`);
  }
  return res.json();
}

// Updates the "Work Order Notes" cell on one job row — the two-way notes field
// edited from the app's job detail popup (editors only, enforced at the
// endpoint). A plain text column: value:'' would leave an empty string, so we
// send value:null to clear when the note is emptied (mirrors updateJobCrew's
// clear-with-null gotcha).
async function updateJobNotes(rowId, notesColumnId, text) {
  const trimmed = (text == null ? '' : String(text));
  const body = [
    { id: rowId, cells: [{ columnId: notesColumnId, value: trimmed.length ? trimmed : null }] },
  ];
  const res = await fetch(`${SMARTSHEET_API_BASE}/sheets/${getSheetId()}/rows`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`Smartsheet notes update error ${res.status}: ${t}`);
  }
  return res.json();
}

// Sets the "Status" cell on one job row — used by the app's Cancel/Restore
// button (editors only, enforced at the endpoint). Passing '' clears it back to
// blank ("Scheduled"). strict:false lets the value through the picklist without
// tripping validation. Note: this sets the Status FIELD; it does not apply the
// manual strikethrough some rows use — the transform treats Status "Cancelled"
// as cancelled so the app still shows it struck through.
async function updateJobStatus(rowId, statusColumnId, status) {
  const val = status && String(status).trim() ? String(status).trim() : null;
  const cell = val === null ? { columnId: statusColumnId, value: null } : { columnId: statusColumnId, value: val, strict: false };
  const body = [{ id: rowId, cells: [cell] }];
  const res = await fetch(`${SMARTSHEET_API_BASE}/sheets/${getSheetId()}/rows`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`Smartsheet status update error ${res.status}: ${t}`);
  }
  return res.json();
}

// Checks/unchecks the "Proj Rpt Rec'd" checkbox on one job row — the app's
// "Mark report complete" button in the Project-reports popup (editors only,
// enforced at the endpoint). A CHECKBOX column: true checks it, false clears it.
async function updateReportReceived(rowId, colId, received) {
  const body = [{ id: rowId, cells: [{ columnId: colId, value: !!received }] }];
  const res = await fetch(`${SMARTSHEET_API_BASE}/sheets/${getSheetId()}/rows`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`Smartsheet report-received update error ${res.status}: ${t}`);
  }
  return res.json();
}

// Creates a brand-new job row from the in-app "Add job" form (editors only,
// enforced at the endpoint), inserted in DATE ORDER (see the positioning logic
// below) so it lands next to same-week jobs instead of at the bottom of the
// sheet. Deliberately does NOT set crew (JCIT Lead/Technicians) — crew is
// assigned afterward via the existing updateJobCrew path, which already handles
// email resolution. `strict: false` on the picklist-ish cells (Client, POC,
// Crew Size, Status) lets values through even if the column has validation,
// mirroring what a person typing in the sheet can do.
//
// Updates an existing job row's editable fields from the in-app "Edit job" form
// (editors only, enforced at the endpoint). Sets every editable cell to what the
// form submitted, clearing (value:null) any the user emptied. Deliberately does
// NOT touch crew (JCIT Lead/Technicians) — that's the Assign crew flow — so the
// edit form never drops assignments.
// Extracts a YYYY-MM-DD from a Smartsheet Date cell value/displayValue (or '').
function isoDateOf(s) {
  const m = String(s == null ? '' : s).match(/\d{4}-\d{2}-\d{2}/);
  return m ? m[0] : '';
}

// Computes where to place a row so the sheet stays in ascending date order:
// ABOVE the first row (top-down) whose Date is later than `newDate`, skipping
// undated/older rows and the row being moved (`excludeRowId`). Returns a
// Smartsheet location object ({siblingId,above} or {toBottom}). Falls back to
// the bottom if there's no later-dated row or the layout can't be read.
function datePositionLocation(sheet, dateColId, newDate, excludeRowId) {
  try {
    const nd = isoDateOf(newDate);
    if (nd && Array.isArray(sheet.rows)) {
      for (const row of sheet.rows) {
        if (excludeRowId && String(row.id) === String(excludeRowId)) continue;
        const dc = (row.cells || []).find((c) => c.columnId === dateColId);
        const rowDate = isoDateOf(dc && (dc.value != null ? dc.value : dc.displayValue));
        if (rowDate && rowDate > nd) return { siblingId: row.id, above: true };
      }
    }
  } catch (e) { /* fall through to bottom */ }
  return { toBottom: true };
}

async function updateJobFields(rowId, fields) {
  const sheet = await fetchSheet();
  const { COLUMNS } = resolveColumns(sheet);

  const cells = [];
  const setCell = (col, value, extra) => {
    const v = (value === undefined || value === null || value === '') ? null : value;
    cells.push({ columnId: col.id, value: v, ...(extra || {}) });
  };
  setCell(COLUMNS.project, fields.project);
  setCell(COLUMNS.date, fields.date); // 'YYYY-MM-DD'
  // The address gets a map link when it changed, or when it has none yet. An unchanged address that already has a
  // link (maybe one someone set by hand in Smartsheet) keeps it.
  const oldAddr = (() => {
    const row = (sheet.rows || []).find((r) => String(r.id) === String(rowId));
    return row ? (row.cells || []).find((c) => c.columnId === COLUMNS.address.id) : null;
  })();
  const addrChanged = String((oldAddr && (oldAddr.value != null ? oldAddr.value : oldAddr.displayValue)) || '').trim() !== String(fields.address || '').trim();
  setCell(COLUMNS.address, fields.address, (addrChanged || !(oldAddr && oldAddr.hyperlink)) ? linkExtra(fields.address) : undefined);
  setCell(COLUMNS.startTime, fields.startTime);
  setCell(COLUMNS.duration, fields.duration);
  // POC and Client are (multi)picklist columns; strict:false lets a free-typed
  // value through like a person typing into the dropdown (else Smartsheet 400s).
  setCell(COLUMNS.poc, fields.poc, { strict: false });
  setCell(COLUMNS.notes, fields.notes);
  setCell(COLUMNS.client, fields.client, { strict: false });

  let cs = null;
  if (fields.crewSize !== undefined && fields.crewSize !== null && fields.crewSize !== '') {
    const n = Number(fields.crewSize);
    if (!Number.isNaN(n) && n > 0) cs = n;
  }
  // Crew Size is a picklist ("1".."20"); strict:false so a numeric value is
  // accepted without a validation error.
  cells.push({ columnId: COLUMNS.crewSize.id, value: cs, strict: false });

  const status = (fields.status && String(fields.status).trim()) ? String(fields.status).trim() : null;
  cells.push({ columnId: COLUMNS.status.id, value: status, strict: false });

  // If the DATE changed, move the row to its new date slot (Smartsheet doesn't
  // re-order a row just because you edit its date cell). Same-date edits leave
  // the row where it is. The move rides along in the same row-update PUT.
  let location = null;
  try {
    const curRow = (sheet.rows || []).find((r) => String(r.id) === String(rowId));
    const curDateCell = curRow && (curRow.cells || []).find((c) => c.columnId === COLUMNS.date.id);
    const curDate = isoDateOf(curDateCell && (curDateCell.value != null ? curDateCell.value : curDateCell.displayValue));
    const newDate = isoDateOf(fields.date);
    if (newDate && newDate !== curDate) {
      location = datePositionLocation(sheet, COLUMNS.date.id, newDate, rowId);
    }
  } catch (e) { location = null; }

  const body = [location ? { id: rowId, cells, ...location } : { id: rowId, cells }];
  const res = await fetch(`${SMARTSHEET_API_BASE}/sheets/${getSheetId()}/rows`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Smartsheet row update error ${res.status}: ${text}`);
  }
  return res.json();
}

// Permanently deletes one job row from the sheet — the app's "Delete job"
// button (editors only, enforced at the endpoint). Cannot be undone.
async function deleteJobRow(rowId) {
  const res = await fetch(`${SMARTSHEET_API_BASE}/sheets/${getSheetId()}/rows?ids=${encodeURIComponent(rowId)}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${getToken()}` },
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`Smartsheet row delete error ${res.status}: ${t}`);
  }
  return res.json();
}

async function addJobRow(fields) {
  const sheet = await fetchSheet();
  const { COLUMNS } = resolveColumns(sheet);
  const cells = newJobCells(COLUMNS, fields);

  // Position the new row in date order (see datePositionLocation) instead of
  // dumping it at the bottom of the sheet.
  const location = datePositionLocation(sheet, COLUMNS.date.id, fields.date, null);

  const body = { ...location, cells };
  const res = await fetch(`${SMARTSHEET_API_BASE}/sheets/${getSheetId()}/rows`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Smartsheet add row error ${res.status}: ${text}`);
  }
  return res.json();
}

// Multi-day "Add job": one row per day, each with its own fields (date, and
// possibly its own start time). Smartsheet needs every row in one POST to share
// the same location, so rows are grouped by the date-order slot they belong in
// (computed once from the sheet as it is now — those sibling rows don't move)
// and inserted in ascending date order, one POST per slot. Returns the new row
// ids in the same order as `fieldsList`. If a later POST fails, the error says
// how many rows were already created so the caller can report it honestly.
async function addJobRows(fieldsList) {
  const sheet = await fetchSheet();
  const { COLUMNS } = resolveColumns(sheet);
  const order = fieldsList.map((f, i) => i).sort((a, b) => String(fieldsList[a].date).localeCompare(String(fieldsList[b].date)));
  const groups = []; // [{ location, idx: [original indexes] }]
  order.forEach((i) => {
    const loc = datePositionLocation(sheet, COLUMNS.date.id, fieldsList[i].date, null);
    const key = JSON.stringify(loc);
    const last = groups[groups.length - 1];
    if (last && last.key === key) last.idx.push(i);
    else groups.push({ key, location: loc, idx: [i] });
  });
  const ids = new Array(fieldsList.length).fill(null);
  let made = 0;
  for (const g of groups) {
    const body = g.idx.map((i) => ({ ...g.location, cells: newJobCells(COLUMNS, fieldsList[i]) }));
    const res = await fetch(`${SMARTSHEET_API_BASE}/sheets/${getSheetId()}/rows`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const err = new Error(`Smartsheet add row error ${res.status}: ${text}`);
      err.created = made;
      err.rowIds = ids;
      throw err;
    }
    const out = await res.json();
    const rows = (out && out.result) || [];
    g.idx.forEach((i, k) => { ids[i] = rows[k] && rows[k].id != null ? String(rows[k].id) : null; });
    made += g.idx.length;
  }
  return ids;
}

// The link to put on a job's Address cell, so the address is clickable in Smartsheet like the ones people add by
// hand. A street address → a Google Maps search (floor / suite / "#250" / a leading building code taken out, the
// same clean-up the site does for its own map links). An online meeting ("Teams Meeting", "Zoom", …) is not a
// place: its own https link if it has one, otherwise no link.
function addressLink(address) {
  const a = String(address == null ? '' : address).trim();
  if (!a) return null;
  const url = a.match(/https:\/\/[^\s<>"']+/i);
  if (url) return url[0].replace(/[),.;]+$/, '');
  if (/\b(teams|zoom|webex|google meet|virtual|remote|online)\b/i.test(a) && !/\b\d{2,}\s+[A-Za-z]/.test(a)) return null;
  let s = a;
  s = s.replace(/^[^,]{1,25}?\s-\s+(?=\d)/, '');
  s = s.replace(/(,\s*)?\b\d+(?:st|nd|rd|th)\s+(?:floors?|fl)\b\.?/ig, '');
  s = s.replace(/(,\s*)?\b(?:floors?|fl|suites?|ste|units?|apt|rm|room)\b\.?\s*(?:#\s*)?(?:[A-Za-z]?\d[\w\-]*|[A-Za-z]\b)/ig, '');
  s = s.replace(/(,\s*)?#\s*\d[\w\-]*/g, '');
  s = s.replace(/\s{2,}/g, ' ').replace(/\s*,(?:\s*,)+/g, ',').replace(/,\s*$/, '').replace(/^\s*,\s*/, '').trim();
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(s || a)}`;
}
const linkExtra = (address) => { const url = addressLink(address); return url ? { hyperlink: { url } } : undefined; };

// The cells for a new job row (shared by addJobRow and addJobRows).
function newJobCells(COLUMNS, fields) {
  const cells = [];
  const put = (col, value, extra) => {
    if (value === undefined || value === null || value === '') return;
    cells.push({ columnId: col.id, value, ...(extra || {}) });
  };

  put(COLUMNS.project, fields.project);
  put(COLUMNS.date, fields.date); // 'YYYY-MM-DD' — Smartsheet DATE columns take ISO
  put(COLUMNS.address, fields.address, linkExtra(fields.address)); // clickable in Smartsheet, like a hand-added link
  put(COLUMNS.startTime, fields.startTime);
  put(COLUMNS.duration, fields.duration);
  // POC/Client are (multi)picklist columns; strict:false accepts a free-typed
  // value like a person typing into the dropdown (else Smartsheet 400s).
  put(COLUMNS.poc, fields.poc, { strict: false });
  put(COLUMNS.notes, fields.notes);
  put(COLUMNS.client, fields.client, { strict: false });
  if (fields.crewSize !== undefined && fields.crewSize !== null && fields.crewSize !== '') {
    const n = Number(fields.crewSize);
    if (!Number.isNaN(n) && n > 0) put(COLUMNS.crewSize, n, { strict: false }); // picklist "1".."20"
  }
  if (fields.status) put(COLUMNS.status, fields.status, { strict: false });
  return cells;
}

// Attaches a file (photo, map, PDF, …) to an existing row using Smartsheet's
// "simple upload" form: the raw bytes go in the body with the file's mime type
// and a Content-Disposition naming it. Returns the created attachment's
// metadata. Used by the in-app "Add attachment" affordance on New/Edit job.
async function addRowAttachment(rowId, fileName, contentType, bytes) {
  const safeName = String(fileName || 'file').replace(/["\r\n\\]/g, '_');
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const res = await fetch(
    `${SMARTSHEET_API_BASE}/sheets/${getSheetId()}/rows/${encodeURIComponent(rowId)}/attachments`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${getToken()}`,
        'Content-Type': contentType || 'application/octet-stream',
        'Content-Disposition': `attachment; filename="${safeName}"`,
        'Content-Length': String(buf.length),
      },
      body: buf,
    }
  );
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Smartsheet attach error ${res.status}: ${text}`);
  }
  return res.json();
}

// Maps the sheet's columns/rows onto the app's {workers, jobs} schema
// (see JCITDispatch in index.html for the exact shape this must match).
// Rows without a Project name or Date are treated as blank/placeholder
// rows and skipped. The worker roster is the union of every name actually
// assigned as a lead/technician on a real job, plus the "JCIT Lead" and
// "Technicians" columns' contact options as a supplement. contactOptions
// alone isn't reliable — it's Smartsheet's contextual "suggested contacts"
// list for the calling account, not a fixed complete picklist, and it was
// found to silently omit real technicians who don't happen to be in that
// account's suggestion list.
function transformSheetToDispatch(sheet) {
  const { COLUMNS, emailToName } = resolveColumns(sheet);
  const cellFor = (row, column) => row.cells.find((c) => c.columnId === column.id);

  const workerNames = new Set();
  (COLUMNS.lead.contactOptions || []).forEach((c) => c.name && workerNames.add(canonicalName(c.email, c.name)));
  (COLUMNS.technicians.contactOptions || []).forEach((c) => c.name && workerNames.add(canonicalName(c.email, c.name)));

  const jobs = [];
  sheet.rows.forEach((row) => {
    const project = cellText(cellFor(row, COLUMNS.project));
    const date = cellText(cellFor(row, COLUMNS.date));
    if (!project || !date) return;

    const address = cellText(cellFor(row, COLUMNS.address));
    const startTime = cellText(cellFor(row, COLUMNS.startTime));
    // Rows with neither an address nor a start time aren't real jobs — the
    // sheet has at least one non-job banner row (e.g. a confidentiality
    // notice) that only fills in Project/Date/POC to look non-blank.
    if (!address && !startTime) return;

    // Row attachments (populated by include=attachments on fetchSheet). Only
    // id/name/mimeType are kept — the actual download url is fetched on demand
    // per click (fetchAttachment) since Smartsheet's are short-lived.
    const attachments = (row.attachments || [])
      .map((a) => ({ id: a.id, name: a.name, mimeType: a.mimeType || '', type: a.attachmentType || '' }))
      .filter((a) => a.id && a.name);

    const status = cellText(cellFor(row, COLUMNS.status));
    const crewSizeRaw = cellText(cellFor(row, COLUMNS.crewSize));
    const crewSize = crewSizeRaw ? parseInt(crewSizeRaw, 10) : null;
    const lead = techNamesFromCell(cellFor(row, COLUMNS.lead), emailToName);
    const technicians = techNamesFromCell(cellFor(row, COLUMNS.technicians), emailToName);
    lead.forEach((n) => workerNames.add(n));
    technicians.forEach((n) => workerNames.add(n));

    // A job struck through in Smartsheet (line through the whole row) means it's
    // cancelled. Smartsheet's cell `format` descriptor is a comma-separated
    // string of format indices; index 5 is the strikethrough flag (1 = on),
    // confirmed against the real cancelled rows. Check the Project cell, which
    // gets struck when the whole row is.
    const projFmt = (cellFor(row, COLUMNS.project) || {}).format || '';
    // Cancelled = the row is struck through (manual strikethrough, format index
    // 5) OR the Status field is "Cancelled" (set by the app's Cancel button).
    const cancelled = projFmt.split(',')[5] === '1' || status === 'Cancelled';

    // "Proj Rpt Rec'd" checkbox: a checked box has cell.value === true; an
    // unchecked one usually has no cell entry at all, so absent === false.
    const rptCell = COLUMNS.reportReceived ? cellFor(row, COLUMNS.reportReceived) : null;
    const reportReceived = !!(rptCell && (rptCell.value === true || rptCell.value === 'true'));

    jobs.push({
      id: 'ss-' + row.id,
      date,
      project,
      address,
      startTime,
      duration: cellText(cellFor(row, COLUMNS.duration)),
      client: cellMultiValues(cellFor(row, COLUMNS.client)).join(', '),
      status: STATUS_VALUES.has(status) ? status : '',
      lead,
      technicians,
      crewSize: crewSize && crewSize > 0 ? crewSize : null,
      poc: cellMultiValues(cellFor(row, COLUMNS.poc)).join('; '),
      notes: cellText(cellFor(row, COLUMNS.notes)),
      attachments,
      cancelled,
      reportReceived,
      clientMover: contactCell(cellFor(row, COLUMNS.clientMover)),
    });
  });

  const workers = Array.from(workerNames)
    .sort()
    .map((name) => ({ name, active: true }));

  // The Client column's dropdown options, passed through so the app's Add/Edit
  // job "Client" field always offers the current list (no hardcoded copy to keep
  // in sync). Empty array if the column has no options.
  const clientOptions = Array.isArray(COLUMNS.client.options) ? COLUMNS.client.options.slice() : [];

  return { workers, jobs, clientOptions };
}

// Fetches the submitted Daily Project Report row(s) for one job from the report
// sheet, matched on the hidden "Job ID" cell (the "ss-<rowid>" the app button
// stamps). Two light calls: a sheet search to find candidate row ids, then a
// rowIds-filtered read for their full cells. Returns the latest matching row as
// an ordered {label,value} field list (empty cells and the Job ID column
// dropped). { found:false } when no report carries this job's id (e.g. it was
// filed from the bare form, or none exists yet). jobId is "ss-<rowid>".
async function fetchReportByJobId(reportSheetId, jobId) {
  const term = String(jobId);
  const headers = { Authorization: `Bearer ${getToken()}` };

  const sres = await fetch(`${SMARTSHEET_API_BASE}/search/sheets/${reportSheetId}?query=${encodeURIComponent(term)}`, { headers });
  if (!sres.ok) {
    const t = await sres.text().catch(() => '');
    throw new Error(`Smartsheet search error ${sres.status}: ${t}`);
  }
  const sjson = await sres.json();
  const rowIds = [...new Set((sjson.results || [])
    .filter((r) => r.objectType === 'row' && r.objectId != null)
    .map((r) => String(r.objectId)))];
  if (!rowIds.length) return { found: false };

  const rres = await fetch(`${SMARTSHEET_API_BASE}/sheets/${reportSheetId}?rowIds=${rowIds.join(',')}&include=objectValue,attachments`, { headers });
  if (!rres.ok) {
    const t = await rres.text().catch(() => '');
    throw new Error(`Smartsheet rows error ${rres.status}: ${t}`);
  }
  const sheet = await rres.json();
  const cols = sheet.columns || [];
  const jobIdCol = cols.find((c) => c.title === 'Job ID');

  // Keep only rows whose Job ID cell exactly equals the job's id (search can
  // also hit the substring inside a longer note); newest (by createdAt) first.
  const matches = (sheet.rows || []).filter((row) => {
    if (!jobIdCol) return true;
    const cell = (row.cells || []).find((c) => c.columnId === jobIdCol.id);
    const v = cell ? (cell.value != null ? cell.value : cell.displayValue || '') : '';
    return String(v).trim() === term;
  });
  if (!matches.length) return { found: false };
  matches.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  const row = matches[0];

  const orderedCols = cols.slice().sort((a, b) => (a.index || 0) - (b.index || 0));
  const fields = [];
  orderedCols.forEach((c) => {
    if (c.title === 'Job ID') return; // internal linking field, not report content
    const cell = (row.cells || []).find((x) => x.columnId === c.id);
    if (!cell) return;
    let val;
    if (cell.objectValue && Array.isArray(cell.objectValue.values)) val = cellMultiValues(cell).join(', ');
    else if (c.type === 'CHECKBOX') val = (cell.value === true || cell.value === 'true') ? 'Yes' : '';
    else val = cellText(cell);
    if (val == null || String(val).trim() === '') return;
    fields.push({ label: c.title, value: String(val) });
  });

  // The photos/files the tech uploaded on the report form (FILE attachments;
  // LINK attachments have no downloadable bytes and are skipped). id/name/
  // mimeType only — bytes are fetched on demand via fetchAttachmentBytes.
  const attachments = (row.attachments || [])
    .filter((a) => a.id && a.name && (a.attachmentType === 'FILE' || !a.attachmentType))
    .map((a) => ({ id: a.id, name: a.name, mimeType: a.mimeType || '', sizeInKb: a.sizeInKb || 0 }));

  return { found: true, rowId: String(row.id), createdAt: row.createdAt || null, matchCount: matches.length, fields, attachments };
}

// Downloads one attachment's bytes from an arbitrary sheet. Smartsheet only
// exposes the (short-lived, pre-signed) download url via the per-attachment
// metadata endpoint, so this fetches that first, then the file. Returns a
// Buffer plus name/contentType for emailing.
async function fetchAttachmentBytes(sheetId, attachmentId) {
  const headers = { Authorization: `Bearer ${getToken()}` };
  const metaRes = await fetch(`${SMARTSHEET_API_BASE}/sheets/${sheetId}/attachments/${encodeURIComponent(attachmentId)}`, { headers });
  if (!metaRes.ok) {
    const t = await metaRes.text().catch(() => '');
    throw new Error(`Smartsheet attachment meta error ${metaRes.status}: ${t}`);
  }
  const meta = await metaRes.json();
  if (!meta.url) throw new Error('Attachment has no downloadable url');
  const fileRes = await fetch(meta.url);
  if (!fileRes.ok) {
    const t = await fileRes.text().catch(() => '');
    throw new Error(`Attachment download error ${fileRes.status}: ${t}`);
  }
  const bytes = Buffer.from(await fileRes.arrayBuffer());
  return { name: meta.name || String(attachmentId), contentType: meta.mimeType || 'application/octet-stream', bytes };
}

// ── Job Sheets tab (Testers group) ─────────────────────────────────────────
// A generic, READ-ONLY-schema view of an arbitrary per-job sheet (e.g. a
// T-Mobile floor sheet: Desk Number / QA Pic / Notes) plus write-back for the
// Notes/status columns. Unlike the crew-calendar sheet above, these have no
// fixed schema, so columns are classified by shape (identifier / photo /
// checkbox / text) and the client's data is fetched live — it never lives in
// the repo. The picker lets a Tester browse ANY workspace/sheet the app's
// Smartsheet token can see (fetchAllWorkspaces + fetchWorkspaceSheets); the
// real access boundary is that token's own Smartsheet permissions (same
// principle as the rest of this file), with the Testers group as the app-side
// gate on who can reach this tab at all.

// Lists every workspace the token's Smartsheet account can see (id + name),
// alphabetical -- powers the Job Sheets tab's workspace picker.
async function fetchAllWorkspaces() {
  const res = await fetch(`${SMARTSHEET_API_BASE}/workspaces?includeAll=true`, {
    headers: { Authorization: `Bearer ${getToken()}` },
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`Smartsheet workspaces error ${res.status}: ${t}`);
  }
  const data = await res.json();
  const items = Array.isArray(data.data) ? data.data : [];
  return items
    .map((w) => ({ id: String(w.id), name: w.name || String(w.id) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

// Searches sheet names/content across the whole Smartsheet account (the
// account-wide Search API) and returns just the sheet matches, each tagged
// with its containing workspace when the API gives us one -- powers the Job
// Sheets tab's "search Smartsheet for a sheet" box, so a Tester can jump
// straight to a sheet instead of walking the workspace/sheet pickers.
async function searchSheets(query) {
  return (await searchSmartsheet(query)).sheets;
}

// Rows whose cells match (a desk number, a name) from the same account-wide search: [{ sheetId, sheetName, rowId, text }].
async function searchSheetRows(query) {
  return (await searchSmartsheet(query)).rows;
}

// One account-wide Smartsheet search; returns the sheets whose NAME matches and the rows whose CELLS match.
async function searchSmartsheet(query) {
  const res = await fetch(`${SMARTSHEET_API_BASE}/search?query=${encodeURIComponent(query)}`, {
    headers: { Authorization: `Bearer ${getToken()}` },
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`Smartsheet search error ${res.status}: ${t}`);
  }
  const data = await res.json();
  const items = Array.isArray(data.results) ? data.results : [];
  const rows = items
    .filter((r) => r.objectType === 'row' && r.parentObjectId != null && r.objectId != null)
    .slice(0, 15)
    .map((r) => ({ sheetId: String(r.parentObjectId), sheetName: String(r.parentObjectName || ''), rowId: String(r.objectId), text: String(r.text || '').replace(/\s+/g, ' ').trim().slice(0, 140) }));
  const sheets = items
    .filter((r) => r.objectType === 'sheet')
    .slice(0, 20)
    .map((r) => ({
      id: String(r.objectId),
      name: r.text || String(r.objectId),
      workspaceId: r.parentObjectType === 'workspace' && r.parentObjectId ? String(r.parentObjectId) : null,
      workspaceName: r.parentObjectType === 'workspace' ? (r.parentObjectName || null) : null,
    }));
  return { sheets, rows };
}

// One sheet's name + permalink, without its rows (rowsModifiedSince=now
// returns the sheet header with no rows). Used to link a Project Plan to a
// Smartsheet.
async function fetchSheetInfo(sheetId) {
  if (!/^\d{1,20}$/.test(String(sheetId))) throw new Error('Bad sheet id');
  const since = encodeURIComponent(new Date().toISOString());
  const res = await fetch(`${SMARTSHEET_API_BASE}/sheets/${sheetId}?rowsModifiedSince=${since}`, {
    headers: { Authorization: `Bearer ${getToken()}` },
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    const err = new Error(`Smartsheet sheet error ${res.status}: ${t}`);
    err.status = res.status;
    throw err;
  }
  const data = await res.json();
  return { id: String(data.id), name: data.name || String(data.id), permalink: data.permalink || '' };
}

// Lists the sheets directly in a workspace (id + name), newest-modified first.
async function fetchWorkspaceSheets(workspaceId) {
  const res = await fetch(`${SMARTSHEET_API_BASE}/workspaces/${encodeURIComponent(workspaceId)}`, {
    headers: { Authorization: `Bearer ${getToken()}` },
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`Smartsheet workspace error ${res.status}: ${t}`);
  }
  const data = await res.json();
  const sheets = Array.isArray(data.sheets) ? data.sheets : [];
  return sheets
    .map((s) => ({ id: String(s.id), name: s.name || String(s.id), modifiedAt: s.modifiedAt || '' }))
    .sort((a, b) => String(b.modifiedAt).localeCompare(String(a.modifiedAt)));
}

// Fetches a full sheet including the cell-image metadata Smartsheet embeds on
// cells that hold an image (cell.image = {id,width,height}; cell.value is the
// filename). No special include is needed for cell images.
async function fetchGenericSheet(sheetId) {
  const res = await fetch(`${SMARTSHEET_API_BASE}/sheets/${encodeURIComponent(sheetId)}?include=objectValue`, {
    headers: { Authorization: `Bearer ${getToken()}` },
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`Smartsheet sheet error ${res.status}: ${t}`);
  }
  return res.json();
}

// Resolves Smartsheet cell-image ids to temporary display URLs via POST
// /imageurls (batched, ≤100 per call). Returns Map(imageId -> url). The urls
// are short-lived, so the viewer fetches them fresh each load.
async function fetchImageUrls(images) {
  const out = new Map();
  const list = (images || []).filter((x) => x && x.imageId);
  for (let i = 0; i < list.length; i += 100) {
    const batch = list.slice(i, i + 100).map((x) => ({
      imageId: x.imageId,
      ...(x.width ? { width: x.width } : {}),
      ...(x.height ? { height: x.height } : {}),
    }));
    const res = await fetch(`${SMARTSHEET_API_BASE}/imageurls`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(batch),
    });
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      throw new Error(`Smartsheet imageurls error ${res.status}: ${t}`);
    }
    const data = await res.json();
    (data.imageUrls || []).forEach((u) => { if (u.imageId && u.url) out.set(u.imageId, u.url); });
  }
  return out;
}

// The column that means "this item is done": a checkbox that clearly means completion (Complete/Done/
// Verified/QC/Ready/Installed -- NOT just any checkbox, e.g. a T-Mobile "Mismatched Arm" flag isn't
// completion); with no such checkbox a photo column stands in (a desk is done once it has a QA Pic); else
// the first checkbox. Takes classifyJobSheetColumns() output; drives the viewer's progress bar and
// "Completed By".
const DONE_CHECKBOX_RE = /\b(complete|completed|done|finished|verif|verified|qc|ready|installed)\b/i;
function pickProgressColumn(cols) {
  const doneCheckbox = cols.find((c) => c.type === 'checkbox' && DONE_CHECKBOX_RE.test(c.label));
  return doneCheckbox || cols.find((c) => c.type === 'photo') || cols.find((c) => c.type === 'checkbox') || null;
}

// "Completed By": when a tech finishes an item (ticks the sheet's done checkbox, or adds the photo on a
// photo-only sheet) their name is written to a "Completed By" text column on that row; unticking clears it,
// and whoever ticks last wins. The column is added the first time it's needed (needs Admin on the sheet; if
// the app's token can't add columns the write is skipped and not retried for COMPLETED_BY_RETRY_MS). A
// failure here never fails the tech's own save (the caller catches it): the tick already went through.
const COMPLETED_BY_RE = /^\s*completed[\s_-]*by\s*$/i;
const COMPLETED_BY_TITLE = 'Completed By';
const COMPLETED_BY_RETRY_MS = 10 * 60 * 1000;
const completedByAddFailed = new Map(); // sheetId -> when adding the column last failed
const DONE_COLUMN_TTL_MS = 5 * 60 * 1000;
const doneColumnCache = new Map(); // sheetId -> { columnId, type, at }: the sheet's "done" column
// The column the app owns: titled "Completed By" and plain text. A same-titled picklist / contact / date
// column is someone's own and is left alone (still shown in the viewer, never written).
const isAppCompletedByColumn = (c) => COMPLETED_BY_RE.test(c.title || '') && (!c.type || c.type === 'TEXT_NUMBER');
async function addTextColumn(sheetId, title, index) {
  const res = await fetch(`${SMARTSHEET_API_BASE}/sheets/${encodeURIComponent(sheetId)}/columns`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${getToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, type: 'TEXT_NUMBER', index }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Smartsheet add column error ${res.status}: ${text}`);
  }
  const data = await res.json();
  return data.result || null;
}
// `writtenColumnId` is the column the tech just wrote; `photo` says it was a photo upload (else a checkbox
// write, `checked` = the new value). Returns 'written' | 'cleared' | 'skipped' (not a completion write, or
// nothing to do) and throws on a Smartsheet failure.
async function recordCompletedBy(sheetId, rowId, writtenColumnId, { photo = false, checked = false, name = '' } = {}) {
  // Which column is "done" is worked out from the whole sheet (image columns with odd titles, a non-primary
  // identifier), exactly as the viewer does. That is heavy, so a checkbox write reuses the answer for a few
  // minutes; a photo upload always re-reads it, since the upload may be what makes its column an image column.
  const key = String(sheetId);
  let done = photo ? null : doneColumnCache.get(key);
  if (!done || Date.now() - done.at > DONE_COLUMN_TTL_MS) {
    const { progressCol } = analyzeJobSheet(await fetchGenericSheet(sheetId));
    done = { columnId: progressCol ? progressCol.columnId : null, type: progressCol ? progressCol.type : null, at: Date.now() };
    if (doneColumnCache.size > 200) doneColumnCache.clear();
    doneColumnCache.set(key, done);
  }
  if (done.columnId == null || done.columnId !== Number(writtenColumnId) || done.type !== (photo ? 'photo' : 'checkbox')) return 'skipped';
  const set = photo || checked;
  let { columns } = await fetchSheetColumns(sheetId);
  if (columns.some((c) => COMPLETED_BY_RE.test(c.title || '') && !isAppCompletedByColumn(c))) return 'skipped'; // a hand-made contact / picklist / date column: leave it alone
  let cb = columns.find(isAppCompletedByColumn);
  if (!cb) {
    if (!set) return 'skipped'; // nothing to clear
    const failedAt = completedByAddFailed.get(String(sheetId));
    if (failedAt && Date.now() - failedAt < COMPLETED_BY_RETRY_MS) return 'skipped';
    try {
      cb = await addTextColumn(sheetId, COMPLETED_BY_TITLE, columns.length);
    } catch (e) {
      // Two techs ticking at once can both try to add it; the loser's add is refused as a duplicate title.
      ({ columns } = await fetchSheetColumns(sheetId));
      cb = columns.find(isAppCompletedByColumn);
      if (!cb) { completedByAddFailed.set(String(sheetId), Date.now()); throw e; }
    }
  }
  const value = set ? (String(name || '').trim().slice(0, 100) || null) : null;
  await putRows(sheetId, [{ id: rowId, cells: [{ columnId: cb.id, value, strict: false }] }]);
  return value ? 'written' : 'cleared';
}

// Classifies a sheet's columns by shape so the viewer can adapt to any job
// sheet: identifierId is the item identifier (see pickIdentifierColumnId); a
// column is a photo column if any row actually holds a cell image in it
// (imageColumnIds) or it's named like one (pic/picture/photo/image/before/
// after/qa); checkboxes are status toggles; everything else is free text.
// Hidden columns are dropped.
const PHOTO_TITLE_RE = /\b(pics?|pictures?|photos?|images?|imgs?|before|after|qa)\b/i;
function classifyJobSheetColumns(columns, imageColumnIds, identifierId) {
  const withImages = imageColumnIds || new Set();
  return (columns || [])
    .filter((c) => !c.hidden)
    .map((c) => {
      const title = c.title || '';
      let type = 'text';
      if (identifierId != null ? c.id === identifierId : c.primary) type = 'identifier';
      else if (withImages.has(c.id) || PHOTO_TITLE_RE.test(title)) type = 'photo';
      else if (c.type === 'CHECKBOX') type = 'checkbox';
      return { key: 'c' + c.id, columnId: c.id, label: title, type };
    });
}

// Which column names each item (desk / space / station number)? Usually the
// primary column, but job sheets get built every which way -- e.g. a sheet
// whose primary column is free-text notes and whose desk numbers live in a
// "Space #" column. The primary column is kept when it looks like identifiers
// (filled on most rows, values unique and short); otherwise the visible text
// column that best does, preferring desk/space/station-style names.
const ID_TITLE_RE = /(#|\b(space|desk|station|seat|cube|cubicle|office|workstation|ws|location|loc|room|item|asset|tag|id|number|num|no)\b)/i;
function pickIdentifierColumnId(columns, rows, imageColumnIds) {
  const total = (rows || []).length;
  const primary = (columns || []).find((c) => c.primary) || null;
  if (!total) return primary ? primary.id : null;
  const stats = (col) => {
    const vals = [];
    rows.forEach((row) => {
      const cell = (row.cells || []).find((x) => x.columnId === col.id);
      const v = cellText(cell);
      if (v) vals.push(v);
    });
    const fill = vals.length / total;
    const unique = vals.length ? new Set(vals.map((v) => v.toLowerCase())).size / vals.length : 0;
    const short = vals.length ? vals.filter((v) => v.length <= 16).length / vals.length : 0;
    return { fill, unique, short };
  };
  const looksLikeIds = (s) => s.fill >= 0.5 && s.unique >= 0.9 && s.short >= 0.9;
  const candidates = (columns || []).filter((c) => !c.hidden && c.type !== 'CHECKBOX'
    && !(imageColumnIds && imageColumnIds.has(c.id)) && !PHOTO_TITLE_RE.test(c.title || ''));
  // Best non-primary column that looks like ids. An id-style title (desk /
  // station / office / #) adds 1; a "new / destination" title adds 0.5, so a
  // move list's New Station beats its Current Station.
  const bestOther = (requireIdTitle) => {
    let best = null;
    candidates.forEach((c) => {
      if (primary && c.id === primary.id) return;
      const title = c.title || '';
      if (requireIdTitle && !ID_TITLE_RE.test(title)) return;
      const s = stats(c);
      if (!looksLikeIds(s)) return;
      const score = s.fill * s.unique + (ID_TITLE_RE.test(title) ? 1 : 0) + (DEST_TITLE_RE.test(title) ? 0.5 : 0);
      if (!best || score > best.score) best = { id: c.id, score };
    });
    return best;
  };
  if (primary && !primary.hidden && looksLikeIds(stats(primary))) {
    // A move list keyed by person ("Name") also looks unique and short, but
    // floor-map pins are desk numbers: when the primary column holds people's
    // names, use a station/desk-titled column instead if the sheet has one.
    if (!ID_TITLE_RE.test(primary.title || '') && mostlyPersonNames(rows, primary.id)) {
      const alt = bestOther(true);
      if (alt) return alt.id;
    }
    return primary.id;
  }
  const best = bestOther(false);
  return best ? best.id : (primary ? primary.id : null);
}
const DEST_TITLE_RE = /\b(new|destination|dest|to)\b/i;
// True when most filled cells in the column read like "First Last" names.
function mostlyPersonNames(rows, columnId) {
  let filled = 0, names = 0;
  (rows || []).forEach((row) => {
    const v = cellText((row.cells || []).find((x) => x.columnId === columnId));
    if (!v) return;
    filled++;
    if (/^[A-Za-z][A-Za-z.'À-ɏ-]*(,? [A-Za-z][A-Za-z.'À-ɏ-]*)+( \([^)]*\))?$/.test(v) && !/\d/.test(v)) names++;
  });
  return filled > 0 && names / filled >= 0.8;
}

// How the viewer reads a fetched sheet's columns: classified columns plus the "done" (progress) column.
// Shared with recordCompletedBy so "Completed By" follows exactly the column the progress bar counts.
// The app's own "Completed By" text column holds tech names, so it is dropped here: not editable by hand,
// and never reaches a client share link.
function analyzeJobSheet(sheet) {
  const imageColumnIds = new Set();
  (sheet.rows || []).forEach((row) => (row.cells || []).forEach((c) => { if (c.image && c.image.id) imageColumnIds.add(c.columnId); }));
  const sheetColumns = (sheet.columns || []).filter((c) => !isAppCompletedByColumn(c));
  const identifierId = pickIdentifierColumnId(sheetColumns, sheet.rows || [], imageColumnIds);
  const cols = classifyJobSheetColumns(sheetColumns, imageColumnIds, identifierId);
  return { cols, progressCol: pickProgressColumn(cols) };
}

// How far along one job sheet is, for the Project Planning client tabs:
// {id, name, permalink, total, done, progressLabel}. Counts the same way the
// Job Sheets viewer and Floor Maps do: rows with an identifier are items, and
// an item is done when its progress column (a Done-style checkbox, else a
// photo column, else the first checkbox) is ticked / has a photo. No photo
// URLs are resolved, so this is one Smartsheet call per sheet.
async function sheetProgress(sheetId) {
  const sheet = await fetchGenericSheet(sheetId);
  const { cols, progressCol } = analyzeJobSheet(sheet);
  const idCol = cols.find((c) => c.type === 'identifier');
  let total = 0, done = 0;
  (sheet.rows || []).forEach((row) => {
    const cellOf = (columnId) => (row.cells || []).find((c) => c.columnId === columnId);
    if (idCol && !cellText(cellOf(idCol.columnId))) return; // spacer row
    total++;
    if (!progressCol) return;
    const cell = cellOf(progressCol.columnId);
    if (progressCol.type === 'photo' ? !!(cell && (cell.image || cellText(cell))) : !!(cell && (cell.value === true || cell.value === 'true'))) done++;
  });
  return {
    id: String(sheet.id), name: sheet.name || '', permalink: sheet.permalink || '',
    total, done, progressLabel: progressCol ? progressCol.label : '',
  };
}

// One client job sheet for the Project Planning client tabs (KP / PSE /
// Brooks): READ-ONLY, one Smartsheet call, no photo links. Returns
// {id, name, permalink, columns:[{key,label,type}], progressKey, statusKey,
// photoKey, rows}. Rows hold text, booleans for checkboxes, and true/false
// for "has a photo". statusKey = a dropdown column worth counting (one titled
// "status", else the first dropdown with a short list of values), or null.
const DETAIL_MAX_COLUMNS = 16;
const DETAIL_MAX_ROWS = 3000;
async function sheetDetail(sheetId) {
  const sheet = await fetchGenericSheet(sheetId);
  const { cols, progressCol } = analyzeJobSheet(sheet);
  const srcType = new Map((sheet.columns || []).map((c) => [c.id, c.type]));
  const idCol = cols.find((c) => c.type === 'identifier');
  const cellOf = (row, columnId) => (row.cells || []).find((c) => c.columnId === columnId);
  const rows = [];
  (sheet.rows || []).forEach((row) => {
    if (rows.length >= DETAIL_MAX_ROWS) return;
    if (idCol && !cellText(cellOf(row, idCol.columnId))) return; // spacer row
    const obj = {};
    cols.forEach((col) => {
      const cell = cellOf(row, col.columnId);
      if (col.type === 'photo') obj[col.key] = !!(cell && (cell.image || cellText(cell)));
      else if (col.type === 'checkbox') obj[col.key] = !!(cell && (cell.value === true || cell.value === 'true'));
      else obj[col.key] = (cell ? cellText(cell) : '').slice(0, 300);
    });
    rows.push(obj);
  });
  // Dropdown columns whose values are worth a stat card each.
  const pick = cols.filter((c) => c.type === 'text' && /PICKLIST/.test(srcType.get(c.columnId) || ''))
    .map((c) => {
      const vals = rows.map((r) => r[c.key]).filter(Boolean);
      return { c, filled: rows.length ? vals.length / rows.length : 0, distinct: new Set(vals).size };
    })
    .filter((x) => x.distinct >= 1 && x.distinct <= 12);
  const statusCol = (pick.find((x) => /status/i.test(x.c.label)) || pick.find((x) => x.filled >= 0.3) || {}).c || null;
  const photoCol = cols.find((c) => c.type === 'photo') || null;
  return {
    id: String(sheet.id), name: sheet.name || '', permalink: sheet.permalink || '',
    columns: cols.slice(0, DETAIL_MAX_COLUMNS).map((c) => ({ key: c.key, label: c.label, type: c.type })),
    progressKey: progressCol ? progressCol.key : null,
    statusKey: statusCol ? statusCol.key : null,
    photoKey: photoCol ? photoCol.key : null,
    rows,
  };
}

// Builds the read-only viewer payload for one job sheet: {name, columns,
// progressKey, rows}. Photo cells become a temporary image URL (or null when
// empty); checkboxes booleans; everything else text. Rows with a blank
// identifier are skipped (spacer rows). progressKey is the first checkbox
// column, else the first photo column (a T-Mobile desk is "done" once it has a
// QA Pic).
async function fetchJobSheetView(sheetId) {
  const sheet = await fetchGenericSheet(sheetId);
  const { cols, progressCol } = analyzeJobSheet(sheet);
  const photoCols = cols.filter((c) => c.type === 'photo');
  const cellAt = (row, columnId) => (row.cells || []).find((c) => c.columnId === columnId);

  const imgReqs = [];
  (sheet.rows || []).forEach((row) => {
    photoCols.forEach((pc) => {
      const cell = cellAt(row, pc.columnId);
      if (cell && cell.image && cell.image.id) imgReqs.push({ imageId: cell.image.id });
    });
  });
  const urlMap = await fetchImageUrls(imgReqs);

  const idCol = cols.find((c) => c.type === 'identifier');
  const rows = [];
  (sheet.rows || []).forEach((row) => {
    const obj = {};
    cols.forEach((col) => {
      const cell = cellAt(row, col.columnId);
      if (col.type === 'photo') {
        // Return a SAME-ORIGIN proxy URL, not the raw aws.smartsheet.com signed
        // URL: Smartsheet's storageProxy 503s cross-origin browser requests, so
        // /api/jobsheet/photo fetches the bytes server-side. `true` = has an
        // image we couldn't resolve a url for (shows a generic photo marker).
        const url = cell && cell.image && cell.image.id ? urlMap.get(cell.image.id) : null;
        obj[col.key] = url ? ('/api/jobsheet/photo?u=' + encodeURIComponent(url)) : ((cell && cell.image && cell.image.id) ? true : null);
      } else if (col.type === 'checkbox') {
        obj[col.key] = !!(cell && (cell.value === true || cell.value === 'true'));
      } else {
        let t = cell ? cellText(cell) : '';
        // A number column can come back as "52.0"; desk numbers read as "52".
        if (col.type === 'identifier' && /^\d+\.0+$/.test(t)) t = t.replace(/\.0+$/, '');
        obj[col.key] = t;
      }
    });
    if (idCol && String(obj[idCol.key] || '').trim() === '') return; // skip spacer rows
    obj._rowId = String(row.id); // needed to write edits back to this row
    rows.push(obj);
  });

  // "Done" is a checkbox that clearly means completion (Complete/Done/Verified/
  // QC/Ready/Installed) — NOT just any checkbox (e.g. a T-Mobile "Mismatched
  // Arm" flag isn't completion). If there's no such checkbox, a photo column
  // stands in (a desk is done once it has a QA Pic); else the first checkbox.
  return {
    name: sheet.name || '',
    columns: cols.map((c) => ({ key: c.key, label: c.label, type: c.type })),
    progressKey: progressCol ? progressCol.key : null,
    rows,
  };
}

// Fetches a Smartsheet cell-image by its signed storageProxy URL, SERVER-SIDE.
// Browsers get a 503 from that proxy on cross-origin image loads, so the app
// proxies the bytes instead. Retries once on a 503 (the proxy is occasionally
// slow to produce the image). Returns { contentType, bytes }.
async function fetchImageBytes(signedUrl) {
  let lastStatus;
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(signedUrl, { headers: { 'User-Agent': 'JetCityCrewCalendar/1.0' } });
    if (res.ok) {
      const bytes = Buffer.from(await res.arrayBuffer());
      return { contentType: res.headers.get('content-type') || 'image/jpeg', bytes };
    }
    lastStatus = res.status;
    if (res.status !== 503) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Smartsheet image fetch failed (${lastStatus})`);
}

// Writes a single cell on one row of an arbitrary job sheet — the Job Sheets
// tab's inline editing (Notes text, status checkboxes). '' clears the cell
// (value:null); a boolean sets a checkbox; strict:false lets a value through a
// validated column like a person typing into it. One cell per call keeps edits
// atomic and easy to reason about.
async function updateJobSheetCell(sheetId, rowId, columnId, value) {
  let v;
  if (typeof value === 'boolean') v = value;
  else v = (value === undefined || value === null || value === '') ? null : value;
  const rows = [{ id: rowId, cells: [{ columnId: Number(columnId), value: v, strict: false }] }];
  return putRows(sheetId, rows);
}

// Uploads a photo INTO a cell (not a row attachment) — the write side of the
// Job Sheets photo columns (QA Pic / Before / After). This is a DIFFERENT
// Smartsheet API from addRowAttachment: POST
// /sheets/{id}/rows/{id}/columns/{id}/cellimages with the raw image bytes,
// same simple-upload header shape (Content-Type/-Disposition/-Length) as
// addRowAttachment. Smartsheet auto-fits the cell's value/image to what was
// uploaded — no follow-up cell write needed.
async function addCellImage(sheetId, rowId, columnId, fileName, contentType, bytes) {
  const safeName = String(fileName || 'photo.jpg').replace(/["\r\n\\]/g, '_');
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const res = await fetch(
    `${SMARTSHEET_API_BASE}/sheets/${encodeURIComponent(sheetId)}/rows/${encodeURIComponent(rowId)}/columns/${encodeURIComponent(columnId)}/cellimages`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${getToken()}`,
        'Content-Type': contentType || 'application/octet-stream',
        'Content-Disposition': `attachment; filename="${safeName}"`,
        'Content-Length': String(buf.length),
      },
      body: buf,
    }
  );
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Smartsheet cell image error ${res.status}: ${text}`);
  }
  return res.json();
}

// ── Floor Maps tab (Testers group) ─────────────────────────────────────────
// A floor map's background image (the rendered floor plan) is stored as a
// SHEET-level attachment on the job sheet the map is built from, so the plan
// lives with the job's data instead of in this repo or a new storage account.
// Same simple-upload header shape as addRowAttachment, on an arbitrary sheet.
async function addSheetAttachment(sheetId, fileName, contentType, bytes) {
  const safeName = String(fileName || 'file').replace(/["\r\n\\]/g, '_');
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const res = await fetch(
    `${SMARTSHEET_API_BASE}/sheets/${encodeURIComponent(sheetId)}/attachments`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${getToken()}`,
        'Content-Type': contentType || 'application/octet-stream',
        'Content-Disposition': `attachment; filename="${safeName}"`,
        'Content-Length': String(buf.length),
      },
      body: buf,
    }
  );
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Smartsheet attach error ${res.status}: ${text}`);
  }
  const data = await res.json();
  return data.result || data;
}

// Removes one attachment from a sheet (a floor map's image, when the map is
// deleted). A 404 means it's already gone, which counts as success.
async function deleteSheetAttachment(sheetId, attachmentId) {
  const res = await fetch(
    `${SMARTSHEET_API_BASE}/sheets/${encodeURIComponent(sheetId)}/attachments/${encodeURIComponent(attachmentId)}`,
    { method: 'DELETE', headers: { Authorization: `Bearer ${getToken()}` } }
  );
  if (!res.ok && res.status !== 404) {
    const text = await res.text().catch(() => '');
    throw new Error(`Smartsheet attachment delete error ${res.status}: ${text}`);
  }
}

module.exports = {
  fetchSheet,
  addSheetAttachment,
  getSheetId,
  crewCells,
  deleteSheetAttachment,
  fetchAllWorkspaces,
  searchSheets,
  searchSheetRows,
  searchSmartsheet,
  fetchSheetInfo,
  sheetProgress,
  sheetDetail,
  fetchWorkspaceSheets,
  fetchGenericSheet,
  fetchImageUrls,
  fetchJobSheetView,
  updateJobSheetCell,
  recordCompletedBy,
  addCellImage,
  fetchImageBytes,
  fetchAttachment,
  fetchSheetColumns,
  fetchRowsModifiedSince,
  putRows,
  transformSheetToDispatch,
  resolveColumns,
  updateJobCrew,
  updateJobNotes,
  updateJobStatus,
  updateReportReceived,
  updateJobFields,
  deleteJobRow,
  addJobRow,
  addJobRows,
  fetchSheetVersion,
  addRowAttachment,
  fetchReportByJobId,
  fetchAttachmentBytes,
};
