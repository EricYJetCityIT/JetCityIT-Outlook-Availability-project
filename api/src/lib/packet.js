// Day packet: everything one person needs for one day in one place. For each job they are on that day: time, address,
// who to ask for on site, the crew, the work order notes, and what the project plan says (contacts with phone numbers,
// scope, requirements, floors, linked floor plans, files). Between back-to-back jobs it adds the drive time.
// It only gathers what the site already holds (calendar job, project plan, links); it invents nothing. There is no
// separate equipment field anywhere, so "what to bring" is the plan's Requirements plus the work order notes.
const W = require('./workload');
const { jobDay } = require('./jobAlerts');
const { normNameKey } = require('./nameKey');
const { planNameKeys } = require('./planNames');
const { parseSite, matches } = require('./siteKey');

const MAX_NOTES = 2000;
const MAX_TEXT = 1500;
const MAX_PEOPLE = 60;
const MAX_SITE_ITEMS = 8, MAX_GUIDES = 5;
const projKey = (p) => String(p || '').trim().toLowerCase();
const cut = (s, n) => String(s == null ? '' : s).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, '').trim().slice(0, n);
const fmt = (m) => { if (m == null) return ''; const h = Math.floor(m / 60) % 24, mm = m % 60; return `${((h + 11) % 12) + 1}:${String(mm).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`; };

const isDay = (s) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s))) return false;
  const d = new Date(`${s}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
};

// The newest plan per lowercased project name (plans arrive newest first) -> a trimmed copy safe to send to any signed-in person.
function planByProject(plans) {
  const m = new Map();
  (plans || []).forEach((p) => {
    const keys = planNameKeys(p).filter((k) => !m.has(k)); // its Project name + other days ticked on the plan; newest plan wins
    if (!keys.length) return;
    const contacts = [];
    (p.managers || []).forEach((c) => contacts.push({ role: 'Manager', name: cut(c.name, 120), phone: cut(c.phone, 40), org: cut(c.org, 80) }));
    (p.leads || []).forEach((c) => contacts.push({ role: 'Lead', name: cut(c.name, 120), phone: cut(c.phone, 40), org: cut(c.org, 80) }));
    const card = {
      id: p.id, project: cut(p.project, 200), contacts: contacts.filter((c) => c.name || c.phone).slice(0, 12),
      scope: cut(p.scope, MAX_TEXT), requirements: cut(p.requirements, MAX_TEXT),
      disconnect: (p.disconnect || []).slice(0, 30).map((r) => ({ floor: cut(r.floor, 40), hc: Number(r.hc) || 0 })),
      reconnect: (p.reconnect || []).slice(0, 30).map((r) => ({ floor: cut(r.floor, 40), hc: Number(r.hc) || 0 })),
      maps: (p.maps || []).filter((x) => x && x.id).slice(0, 20).map((x) => ({ id: String(x.id), name: cut(x.name, 200) })),
      sheet: p.sheet && p.sheet.id ? { id: String(p.sheet.id), name: cut(p.sheet.name, 200), url: /^https:\/\/app\.smartsheet\.(com|eu|au)\//.test(p.sheet.url || '') ? p.sheet.url : '' } : null,
      attachments: (p.attachments || []).filter((a) => a && a.id).slice(0, 30).map((a) => ({ id: String(a.id), name: cut(a.name, 200) || 'File', mimeType: cut(a.mimeType, 120) })),
    };
    keys.forEach((k) => m.set(k, card));
  });
  return m;
}

// Tips, open hazards and project guides (from lib/crewTools loadPacketExtras) -> a lookup per job. Text only.
function extrasFor(extras) {
  const x = extras || {};
  const newest = (a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
  const prep = (list) => (list || []).slice().sort(newest).map((d) => ({ d, site: parseSite(d.address) }));
  const tips = prep(x.tips), hazards = prep((x.hazards || []).filter((h) => h.type === 'hazard' && !h.resolved));
  const guides = (x.guides || []).slice().sort((a, b) => String(a.title).localeCompare(String(b.title)));
  return (j) => {
    const site = parseSite(j.address), pk = projKey(j.project);
    const here = (list) => list.filter((e) => matches(site, e.site)).slice(0, MAX_SITE_ITEMS).map((e) => e.d);
    return {
      site: {
        tips: here(tips).map((t) => ({ text: cut(t.text, 500), by: cut(t.byName, 120) })),
        hazards: here(hazards).map((h) => ({ note: cut(h.note, 600), by: cut(h.byName, 120), at: h.createdAt || '' })),
      },
      guides: pk ? guides.filter((g) => (g.projects || []).some((p) => projKey(p) === pk)).slice(0, MAX_GUIDES)
        .map((g) => ({ id: String(g.id).replace(/^guide:/, ''), title: cut(g.title, 120), steps: cut(g.steps, 4000), mistakes: cut(g.mistakes, 2000) })) : [],
    };
  };
}

// One job -> the packet's card. `plan` is the project's plan (or undefined), `link` a hand-linked Smartsheet for this job.
function jobCard(j, name, plan, link) {
  const dur = W.parseHours(j.duration), start = W.parseTimeOfDay(j.startTime), hours = dur == null ? W.THRESHOLDS.DEFAULT_JOB_HOURS : dur;
  const lead = new Set((j.lead || []).map((n) => normNameKey(n)));
  return {
    id: j.id, project: cut(j.project, 200), client: cut(j.client, 200), status: j.status || '', date: jobDay(j.date),
    startTime: cut(j.startTime, 30), endLabel: start == null ? '' : fmt(start + Math.round(hours * 60)), hours, estimated: dur == null,
    address: cut(j.address, 300), poc: cut(j.poc, 300),
    clientMover: j.clientMover && (j.clientMover.name || j.clientMover.email) ? { name: cut(j.clientMover.name, 120), email: cut(j.clientMover.email, 160) } : null,
    notes: cut(j.notes, MAX_NOTES), iLead: lead.has(normNameKey(name)),
    crew: W.crewOf(j).map((n) => ({ name: n, lead: lead.has(normNameKey(n)), me: normNameKey(n) === normNameKey(name) })),
    attachments: (j.attachments || []).slice(0, 20).map((a) => ({ id: a.id, name: cut(a.name, 200), mimeType: cut(a.mimeType, 120) })),
    sheet: link ? { id: String(link.id), name: cut(link.name, 200), url: link.url || '' } : (plan && plan.sheet) || null,
    plan: plan || null,
  };
}

// state jobs, the day, the people to build for, plans, hand-made links -> { date, packets: [{ name, jobs:[card], totalHours }] }.
// `names` are exact crew names; a person with no job that day gets an empty packet. Pure.
function buildPackets({ jobs, date, names, plans, links, extras }) {
  const planFor = planByProject(plans);
  const crewInfo = extrasFor(extras);
  const dayJobs = (jobs || []).filter((j) => !j.cancelled && jobDay(j.date) === date);
  const packets = names.slice(0, MAX_PEOPLE).map((name) => {
    const k = normNameKey(name);
    const mine = dayJobs.filter((j) => W.crewOf(j).some((n) => normNameKey(n) === k));
    mine.sort((a, b) => {
      const x = W.parseTimeOfDay(a.startTime), y = W.parseTimeOfDay(b.startTime);
      return (x == null ? 1e9 : x) - (y == null ? 1e9 : y) || String(a.project).localeCompare(String(b.project));
    });
    const cards = mine.map((j) => ({ ...jobCard(j, name, planFor.get(projKey(j.project)), links && links[j.id]), ...crewInfo(j) }));
    return { name, date, jobs: cards, totalHours: Math.round(cards.reduce((n, c) => n + c.hours, 0) * 10) / 10 };
  });
  return { date, packets };
}

// Adds "about N min drive to the next job" to each card but the last. Only if the workload's travel annotation produced it.
function attachTravel(packet, workload) {
  const t = workload && workload.techs && workload.techs.find((x) => x.name === packet.name);
  const day = t && t.days.find((d) => d.date === packet.date);
  const byFrom = new Map(((day && day.travel) || []).map((x) => [x.from, x]));
  packet.jobs.forEach((c) => {
    const tr = byFrom.get(c.id);
    if (tr) c.driveToNext = { minutes: tr.driveMin, gapMin: tr.gapMin, status: tr.status, toProject: tr.toProject || '' };
  });
}

module.exports = { buildPackets, planByProject, jobCard, attachTravel, isDay, MAX_PEOPLE };
