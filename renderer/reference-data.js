// renderer/reference-data.js
// Pure logic for the base's reference tables: Scripts, Models and AI Models.
// HiggTable caches them on disk (main.js, userData/reference-cache), the Claude
// server reads them from there (mcp-tools.js), and the renderer uses Models and
// AI Models to warn when a task uses a model meant for another app.
// No DOM, no IO.
//
// Tasks point at these tables by text, not by a linked field: `Model ID`
// (M60 → Models, A34 → AI Models; M0 / A0 = none) and `Script ID` (S2019), the
// same ids that sit in the task name APP_<New>_<Old>_<Model>_<Script>_…

const REFERENCE_TABLES = [
  { kind: 'scripts', tableName: 'Scripts', idField: 'ID', label: 'Scripts' },
  // The table is called "Models " in Airtable, with a trailing space: names are
  // compared trimmed. "Models TO DO" is a to-do list and is not cached.
  { kind: 'models', tableName: 'Models', idField: 'ID', label: 'Models' },
  { kind: 'aiModels', tableName: 'AI Models', idField: 'AI Model ID', label: 'AI Models' },
];
const REFERENCE_KINDS = REFERENCE_TABLES.map(t => t.kind);

// They change rarely: downloaded again when older than a day (and on demand).
const REFERENCE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

// A model tagged VCP may be used in every app except these (the owner's rule).
const VCP_EXCLUDED_APPS = ['PL'];
// Same app, two spellings: Models and PLM Creatives say PL, Scripts says PLM.
const PROJECT_ALIASES = { PLM: 'PL' };

const MONTH_INDEX = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

// { kind: { id, name } } for the reference tables found in a get-tables list.
function findReferenceTables(tables) {
  const out = {};
  REFERENCE_TABLES.forEach(def => {
    const hit = (tables || []).find(t => String(t.name || '').trim().toLowerCase() === def.tableName.toLowerCase());
    if (hit) out[def.kind] = { id: hit.id, name: hit.name };
  });
  return out;
}

function isAttachmentValue(v) {
  return Array.isArray(v) && v.length > 0 && v.every(x => x && typeof x === 'object' && 'url' in x && 'filename' in x);
}

// What is kept on disk: attachment fields (their links expire within hours) and
// e-mail addresses (creators' contact details) are dropped.
function cleanReferenceFields(fields) {
  const out = {};
  Object.entries(fields || {}).forEach(([k, v]) => {
    if (/e-?mail/i.test(k) || isAttachmentValue(v)) return;
    out[k] = v;
  });
  return out;
}

function referenceIsStale(syncedAt, now = Date.now()) {
  return !(Number(syncedAt) > 0) || now - Number(syncedAt) > REFERENCE_MAX_AGE_MS;
}

// "m060" → "M60", "S2019" → "S2019"; "", "M0", "A0", "-" → "".
function normalizeRefId(value, letters = 'MAS') {
  const m = /^\s*([A-Za-z])\s*0*(\d+)\s*$/.exec(String(value == null ? '' : value));
  if (!m) return '';
  const letter = m[1].toUpperCase();
  if (!letters.includes(letter) || Number(m[2]) === 0) return '';
  return `${letter}${Number(m[2])}`;
}

function nameParts(rec) {
  return String((rec && rec.fields && rec.fields.Name) || '').split('_');
}

// A task's model id: the Model ID field, else the 4th part of its name.
function taskModelId(rec) {
  const f = (rec && rec.fields) || {};
  const field = String(f['Model ID'] || '').trim();
  if (field) return normalizeRefId(field, 'MA');
  return normalizeRefId(nameParts(rec)[3], 'MA');
}

// A task's script id: the Script ID field, else the 5th part of its name.
function taskScriptId(rec) {
  const f = (rec && rec.fields) || {};
  const field = String(f['Script ID'] || '').trim();
  if (field) return normalizeRefId(field, 'S');
  return normalizeRefId(nameParts(rec)[4], 'S');
}

// The app a task belongs to: its Project (TL, OL, PL, SPT…), else the prefix
// of its name.
function taskApp(rec) {
  const f = (rec && rec.fields) || {};
  const project = Array.isArray(f.Project) ? f.Project[0] : f.Project;
  return String(project || nameParts(rec)[0] || '').trim();
}

// Project is a multiple select in Models and a single select in AI Models.
function projectList(value) {
  if (Array.isArray(value)) return value.map(v => String(v).trim()).filter(Boolean);
  const s = String(value == null ? '' : value).trim();
  return s ? [s] : [];
}

const isDontUse = p => /don'?t\s*use/i.test(p);
const projectKey = p => {
  const up = String(p).trim().toUpperCase();
  return PROJECT_ALIASES[up] || up;
};

// id → { id, kind, projects, status, perf, recordId }. Models has a couple of
// ids typed twice; their projects are merged, so a duplicate never makes a
// false warning.
function buildModelIndex({ models, aiModels } = {}) {
  const index = new Map();
  const add = (records, kind, idField) => (records || []).forEach(r => {
    const f = r.fields || {};
    const id = normalizeRefId(f[idField], kind === 'models' ? 'M' : 'A');
    if (!id) return;
    const entry = {
      id, kind, recordId: r.id,
      projects: projectList(f.Project),
      status: String(f['Model Status'] || '').trim(),
      perf: String(f['Perf Status'] || '').trim(),
    };
    const old = index.get(id);
    if (old) old.projects = [...new Set([...old.projects, ...entry.projects])];
    else index.set(id, entry);
  });
  add(models, 'models', 'ID');
  add(aiModels, 'aiModels', 'AI Model ID');
  return index;
}

// Does a model tagged with `projects` fit a task of `app`? ALL fits every app,
// VCP fits every app except PL. A model with no Project is not judged.
function modelFitsApp(projects, app) {
  const tags = (projects || []).filter(p => !isDontUse(p)).map(projectKey);
  if (!tags.length || !app) return true;
  const want = projectKey(app);
  if (tags.includes('ALL') || tags.includes(want)) return true;
  return tags.includes('VCP') && !VCP_EXCLUDED_APPS.includes(want);
}

// "Active till 15 Sept 2025" → that day (local), or null.
function activeTillDate(status) {
  const m = /active\s+till\s+(\d{1,2})\s+([A-Za-z]+)\.?\s+(\d{4})/i.exec(String(status || ''));
  if (!m) return null;
  const month = MONTH_INDEX[m[2].slice(0, 3).toLowerCase()];
  if (month == null) return null;
  return new Date(Number(m[3]), month, Number(m[1]));
}

function startOfDay(d) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

// Problems with the model a task uses, or null. Each problem:
// { kind: 'dontUse' | 'stopped' | 'expired' | 'otherApp', short, text }.
// A model that isn't in the cache (new, or misspelt) is not judged.
function modelWarning(rec, index, now = new Date()) {
  if (!index || !index.size) return null;
  const id = taskModelId(rec);
  const model = id ? index.get(id) : null;
  if (!model) return null;
  const app = taskApp(rec);
  const tables = model.kind === 'models' ? 'Models' : 'AI Models';
  const problems = [];
  if (model.projects.some(isDontUse)) {
    problems.push({ kind: 'dontUse', short: `${id}: Don't use!`, text: `${id} is marked "Don't use!" in ${tables}` });
  }
  if (/^stopped$/i.test(model.status)) {
    problems.push({ kind: 'stopped', short: `${id} stopped`, text: `${id} is Stopped in ${tables}` });
  }
  const till = activeTillDate(model.status);
  if (till && till < startOfDay(now)) {
    problems.push({ kind: 'expired', short: `${id} expired`, text: `${id} was ${model.status.replace(/^active/i, 'active')} (${tables})` });
  }
  if (!modelFitsApp(model.projects, app)) {
    const tags = model.projects.filter(p => !isDontUse(p)).join(', ');
    problems.push({
      kind: 'otherApp',
      short: `${id} is for ${tags}`,
      text: `${id} is a model for ${tags}, but this task is ${app}`,
    });
  }
  if (!problems.length) return null;
  return {
    modelId: id,
    model,
    problems,
    short: problems.map(p => p.short).join(' · '),
    text: problems.map(p => p.text).join('. '),
  };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    REFERENCE_TABLES, REFERENCE_KINDS, REFERENCE_MAX_AGE_MS, VCP_EXCLUDED_APPS,
    findReferenceTables, cleanReferenceFields, referenceIsStale, normalizeRefId,
    taskModelId, taskScriptId, taskApp, projectList, buildModelIndex, modelFitsApp,
    activeTillDate, modelWarning,
  };
}
