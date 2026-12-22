// renderer/mcp-tools.js
// Pure answers for HiggTable's read-only MCP server (mcp-server.js): turns the
// cached Airtable records into short text for Claude. No DOM, no IO. Unlike the
// other pure modules this one is never loaded by index.html; it runs only under
// Node (the server, started by Claude Desktop, and Jest).
//
// Shapes:
//   Source = { tableName: 'VCP Creatives', syncedAt: <ms>, records: [{ id, createdTime?, fields }] }
//   ctx    = { sources: Source[], defaultDesigner: string, now: Date,
//             references?: { scripts?, models?, aiModels? } }, each
//             { tableName, syncedAt, records } from userData/reference-cache
// Every tool returns { text, isError }.

const { searchTasks, normalizeForSearch, compareTaskNames, MIN_QUERY_LENGTH } = require('./task-search.js');
const { briefFromDescription } = require('./markdown-data.js');
const { resolveFieldName } = require('./task-refs.js');
const { computeWorkload, WORKLOAD_STATUSES } = require('./workload-data.js');
const {
  REFERENCE_TABLES, normalizeRefId, taskModelId, taskScriptId, buildModelIndex, modelWarning, modelFitsApp,
  projectList, VCP_EXCLUDED_APPS,
} = require('./reference-data.js');

const STALE_AFTER_MS = 24 * 60 * 60 * 1000;
const OPEN_STATUSES = ['Rework', 'Ready for Design', 'In work'];
const FIND_LIMIT_DEFAULT = 20;
const FIND_LIMIT_MAX = 50;
const SEVERAL_SHOWN = 10;
const DAY_MS = 24 * 60 * 60 * 1000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const NO_CACHE_TEXT = 'No HiggTable data found. Open HiggTable once and let it load the tables.';
const RECORD_ID_PATTERN = /^rec[A-Za-z0-9]{14}$/;

function shortTableName(tableName) {
  return String(tableName || '').replace(/ Creatives$/, '');
}

const pad2 = n => String(n).padStart(2, '0');

// "27 Nov 14:32", local time.
function formatSyncTime(ms) {
  const d = new Date(ms);
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function freshnessText(sources, now) {
  if (!sources || !sources.length) return NO_CACHE_TEXT;
  const synced = sources.map(s => `${shortTableName(s.tableName)} synced ${formatSyncTime(s.syncedAt)}`);
  const lines = [`From HiggTable · ${synced.join(', ')}`];
  sources.forEach(s => {
    const age = now.getTime() - s.syncedAt;
    if (age <= STALE_AFTER_MS) return;
    const days = Math.floor(age / DAY_MS);
    lines.push(`${shortTableName(s.tableName)} was last synced ${days} day${days === 1 ? '' : 's'} ago; open HiggTable to refresh it.`);
  });
  return lines.join('\n');
}

// Whole days from today to a "YYYY-MM-DD" deadline (negative = overdue), or null.
function daysUntil(deadline, now) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(deadline || ''));
  if (!m) return null;
  const due = new Date(+m[1], +m[2] - 1, +m[3]);
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((due - today) / DAY_MS);
}

function relativeDays(days) {
  if (days === 0) return 'today';
  const n = Math.abs(days);
  const unit = `${n} day${n === 1 ? '' : 's'}`;
  return days > 0 ? `in ${unit}` : `${unit} late`;
}

// Handed-in tasks keep their date but are never "late".
const FINISHED_STATUSES = ['To accept', 'Done'];

function dueText(deadline, now, status) {
  const days = daysUntil(deadline, now);
  if (days === null) return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(deadline);
  const date = `due ${+m[3]} ${MONTHS[+m[2] - 1]}`;
  return FINISHED_STATUSES.includes(status) ? date : `${date} (${relativeDays(days)})`;
}

function taskLine(rec, tableName, now) {
  const f = rec.fields || {};
  return [f.Name, f.Status, f.DES, dueText(f.Deadline, now, f.Status), f.Priority, shortTableName(tableName)]
    .map(v => String(v || '').trim())
    .filter(Boolean)
    .join(' · ');
}

const normalizeName = s => String(s || '').trim().replace(/\s+/g, ' ').toLowerCase();

// One display name per person: DES options are per table, so the same designer
// can be spelled "Olena" in one table and "olena " in another. The most common
// spelling wins.
function knownDesigners(sources) {
  const counts = new Map(); // normalized -> Map(spelling -> count)
  sources.forEach(s => s.records.forEach(r => {
    const des = String(r.fields.DES || '').trim();
    if (!des) return;
    const key = normalizeName(des);
    const spellings = counts.get(key) || new Map();
    spellings.set(des, (spellings.get(des) || 0) + 1);
    counts.set(key, spellings);
  }));
  return [...counts.values()]
    .map(spellings => [...spellings.entries()].sort((a, b) => b[1] - a[1])[0][0])
    .sort((a, b) => a.localeCompare(b));
}

function resolveDesigner(sources, name) {
  const known = knownDesigners(sources);
  const wanted = normalizeName(name);
  const hit = known.find(n => normalizeName(n) === wanted);
  if (hit) return { name: hit };
  return { error: `Unknown designer "${String(name || '').trim()}". Known designers: ${known.join(', ')}.` };
}

const isDesigner = (rec, name) => normalizeName(rec.fields.DES) === normalizeName(name);

// The sources a `table` argument selects: all of them when empty.
function selectSources(sources, table) {
  if (!table || !String(table).trim()) return { sources };
  const wanted = String(table).trim().toLowerCase();
  const hit = sources.filter(s =>
    shortTableName(s.tableName).toLowerCase() === wanted || String(s.tableName).toLowerCase() === wanted);
  if (hit.length) return { sources: hit };
  const names = sources.map(s => shortTableName(s.tableName)).sort((a, b) => a.localeCompare(b));
  return { error: `Unknown table "${String(table).trim()}". Tables: ${names.join(', ')}.` };
}

// One entry per named record, in source order: { id, name, table, rec }.
function flatten(sources) {
  const out = [];
  sources.forEach(s => s.records.forEach(r => {
    const name = String((r.fields && r.fields.Name) || '').trim();
    if (name) out.push({ id: r.id, name, table: s.tableName, rec: r });
  }));
  return out;
}

const result = (text, isError = false) => ({ text, isError });

function findTasks(ctx, { query, table, status, designer, limit } = {}) {
  const { sources, now } = ctx;
  if (!sources.length) return result(NO_CACHE_TEXT);
  const q = normalizeForSearch(query);
  if (q.length < MIN_QUERY_LENGTH) {
    return result(`The search needs at least ${MIN_QUERY_LENGTH} characters: a task name, a number like LO_15945, or words from the brief.`, true);
  }
  const picked = selectSources(sources, table);
  if (picked.error) return result(picked.error, true);
  let des = null;
  if (designer && String(designer).trim()) {
    const d = resolveDesigner(sources, designer);
    if (d.error) return result(d.error, true);
    des = d.name;
  }
  const max = Math.min(Math.max(1, Number(limit) || FIND_LIMIT_DEFAULT), FIND_LIMIT_MAX);
  const wantedStatus = status && String(status).trim() ? normalizeName(status) : null;
  const keep = t => (!des || isDesigner(t.rec, des))
    && (!wantedStatus || normalizeName(t.rec.fields.Status) === wantedStatus);

  const flat = flatten(picked.sources);
  const nameHits = searchTasks(query, flat, { limit: Infinity }).filter(keep).slice(0, max);
  const hitIds = new Set(nameHits.map(t => t.id));
  const briefHits = flat
    .map((t, index) => ({ t, index }))
    .filter(({ t }) => !hitIds.has(t.id) && keep(t)
      && normalizeForSearch(briefFromDescription(t.rec.fields.Description)).includes(q))
    .sort((a, b) => String(b.t.rec.createdTime || '').localeCompare(String(a.t.rec.createdTime || '')) || a.index - b.index)
    .slice(0, max - nameHits.length)
    .map(({ t }) => t);

  const parts = [];
  if (nameHits.length) parts.push(nameHits.map(t => taskLine(t.rec, t.table, now)).join('\n'));
  if (briefHits.length) parts.push(`Brief mentions it:\n${briefHits.map(t => taskLine(t.rec, t.table, now)).join('\n')}`);
  if (!parts.length) parts.push(`No tasks match "${String(query).trim()}".`);
  parts.push(freshnessText(sources, now));
  return result(parts.join('\n\n'));
}

function linkFields(source) {
  const keys = new Set();
  source.records.forEach(r => Object.keys(r.fields || {}).forEach(k => keys.add(k)));
  const names = [...keys];
  return {
    creative: resolveFieldName(names, 'Creative Link'),
    figma: resolveFieldName(names, 'Figma/Canvas link') || names.find(n => /^fig/i.test(n) && /link/i.test(n)) || null,
    ref: resolveFieldName(names, 'REF'),
    // Moderation fields exist only in some tables (PLM Creatives in Dec 2026),
    // so they are looked up per table and simply left out where missing.
    moderationStatus: resolveFieldName(names, 'Moderation Status'),
    moderationComment: resolveFieldName(names, 'Moderation Comment'),
  };
}

const httpLink = v => (/^https?:\/\//i.test(String(v || '').trim()) ? String(v).trim() : '');

function taskDetails(t, ctx) {
  const { sources, now } = ctx;
  const f = t.rec.fields;
  const source = sources.find(s => s.tableName === t.table);
  const links = linkFields(source);
  const days = daysUntil(f.Deadline, now);
  const rows = [
    ['Table', shortTableName(t.table)],
    ['Status', f.Status],
    ['Designer', f.DES],
    ['Priority', f.Priority],
    ['Deadline', f.Deadline ? `${f.Deadline}${days === null || FINISHED_STATUSES.includes(f.Status) ? '' : ` (${relativeDays(days)})`}` : ''],
    ['Type', f.Type],
    ['Format', f.Format],
    ['Project', f.Project],
    ...referenceRows(t.rec, ctx),
    ['Date', f.Date],
    ['Date Done', f['Date Done']],
    ['Hours', f.Hours],
    ['Timing', f.Timing],
    ['Old ID', f['Old ID']],
    ['New ID', f['New ID']],
    ['Creative Link', links.creative && httpLink(f[links.creative])],
    ['Figma', links.figma && httpLink(f[links.figma])],
    ['REF', links.ref && httpLink(f[links.ref])],
    ['Moderation', links.moderationStatus && cleanText(f[links.moderationStatus])],
  ].filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== '');
  const brief = briefFromDescription(f.Description);
  const moderationComment = links.moderationComment ? cleanText(f[links.moderationComment]) : '';
  return [
    t.name,
    ...rows.map(([k, v]) => `${k}: ${v}`),
    '',
    `Brief:\n${brief || '(no brief)'}`,
    ...(moderationComment ? ['', `Moderation Comment:\n${moderationComment}`] : []),
    '',
    freshnessText(sources, now),
  ].join('\n');
}

function getTask(ctx, { task } = {}) {
  const { sources, now } = ctx;
  if (!sources.length) return result(NO_CACHE_TEXT);
  const wanted = String(task || '').trim();
  const flat = flatten(sources);
  let hit = null;
  if (RECORD_ID_PATTERN.test(wanted)) hit = flat.find(t => t.id === wanted) || null;
  if (!hit) hit = flat.find(t => normalizeForSearch(t.name) === normalizeForSearch(wanted)) || null;
  if (hit) return result(taskDetails(hit, ctx));

  const matches = searchTasks(wanted, flat, { limit: Infinity });
  if (matches.length === 1) return result(taskDetails(matches[0], ctx));
  if (!matches.length) return result(`No task matches "${wanted}".\n\n${freshnessText(sources, now)}`, true);
  const shown = matches.slice(0, SEVERAL_SHOWN).map(t => taskLine(t.rec, t.table, now));
  if (matches.length > SEVERAL_SHOWN) shown.push(`…and ${matches.length - SEVERAL_SHOWN} more`);
  return result(`Several tasks match "${wanted}". Ask for one by its full name:\n${shown.join('\n')}\n\n${freshnessText(sources, now)}`);
}

function myTasks(ctx, { designer } = {}) {
  const { sources, now, defaultDesigner } = ctx;
  if (!sources.length) return result(NO_CACHE_TEXT);
  const asked = designer && String(designer).trim() ? designer : defaultDesigner;
  if (!asked || !String(asked).trim()) {
    return result(`No designer given, and none is set in HiggTable's Settings → Claude → "I am". Known designers: ${knownDesigners(sources).join(', ')}.`, true);
  }
  const d = resolveDesigner(sources, asked);
  if (d.error) return result(d.error, true);
  const open = flatten(sources).filter(t =>
    isDesigner(t.rec, d.name) && OPEN_STATUSES.includes(t.rec.fields.Status));
  const rank = t => { const n = daysUntil(t.rec.fields.Deadline, now); return n === null ? Infinity : n; };
  open.sort((a, b) => (rank(a) - rank(b)) || compareTaskNames(a.name, b.name));
  const body = open.length
    ? `Open tasks for ${d.name} (${OPEN_STATUSES.join(', ')}):\n${open.map(t => taskLine(t.rec, t.table, now)).join('\n')}`
    : `${d.name} has no open tasks (${OPEN_STATUSES.join(', ')}).`;
  return result(`${body}\n\n${freshnessText(sources, now)}`);
}

function workload(ctx, { table, product } = {}) {
  const { sources, now } = ctx;
  if (!sources.length) return result(NO_CACHE_TEXT);
  const picked = selectSources(sources, table);
  if (picked.error) return result(picked.error, true);
  const fullName = table && String(table).trim() ? picked.sources[0].tableName : null;
  const { rows, totals } = computeWorkload(
    sources.map(s => ({ tableName: s.tableName, records: s.records })),
    { table: fullName, product: String(product || '').trim() });
  const scope = [fullName && `in ${shortTableName(fullName)}`, product && String(product).trim() && `product ${String(product).trim()}`]
    .filter(Boolean).join(', ');
  const header = `Open tasks per designer (${WORKLOAD_STATUSES.join(' + ')})${scope ? `, ${scope}` : ''}:`;
  const statusText = st => WORKLOAD_STATUSES.map(s => `${s} ${st[s]}`).join(', ');
  const lines = rows.map(r => `${r.des}: ${r.open} open (${r.high} High) — ${statusText(r.statuses)}`);
  const body = rows.length
    ? `${header}\n${lines.join('\n')}\nTotal: ${totals.open} open (${totals.high} High)`
    : `${header}\nNo open tasks.`;
  return result(`${body}\n\n${freshnessText(sources, now)}`);
}

// ── Scripts, Models and AI Models ──────────────────────────────────────────
// Cached by HiggTable once a day (reference-cache); tasks point at them by id:
// Model ID M60 / A34, Script ID S2019.

const REFERENCE_STALE_AFTER_MS = 2 * DAY_MS;
const REFERENCE_LIMIT_DEFAULT = 20;
const USED_IN_SHOWN = 5;
const SNIPPET_LENGTH = 140;

const referenceLabel = kind => (REFERENCE_TABLES.find(t => t.kind === kind) || {}).label || kind;
const refSource = (ctx, kind) => {
  const s = ctx.references && ctx.references[kind];
  return s && Array.isArray(s.records) ? s : null;
};
const noReferenceText = labels =>
  `No ${labels.join(' / ')} data yet. Open an up-to-date HiggTable once while online: it downloads Scripts, Models and AI Models and refreshes them daily.`;

function referenceFreshness(ctx, kinds) {
  const have = kinds.map(k => [k, refSource(ctx, k)]).filter(([, s]) => s);
  if (!have.length) return '';
  const lines = [`From HiggTable · ${have.map(([k, s]) => `${referenceLabel(k)} synced ${formatSyncTime(s.syncedAt)}`).join(', ')}`];
  have.forEach(([k, s]) => {
    const age = ctx.now.getTime() - s.syncedAt;
    if (age <= REFERENCE_STALE_AFTER_MS) return;
    const days = Math.floor(age / DAY_MS);
    lines.push(`${referenceLabel(k)} was last synced ${days} days ago; open HiggTable to refresh it.`);
  });
  return lines.join('\n');
}

// Rich text arrives with Airtable's markdown escapes (\_ etc.).
const cleanText = v => briefFromDescription(Array.isArray(v) ? v.join(', ') : v);
const oneLine = (v, max = SNIPPET_LENGTH) => {
  const t = cleanText(v).replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
const idNumber = id => Number(String(id || '').replace(/\D/g, '')) || 0;
const projectKey = p => (String(p).trim().toUpperCase() === 'PLM' ? 'PL' : String(p).trim().toUpperCase());

// Every string value of a record, for "contains" searches.
function searchableText(fields) {
  return normalizeForSearch(Object.values(fields || {})
    .map(v => (Array.isArray(v) ? v.filter(x => typeof x === 'string').join(' ') : typeof v === 'string' || typeof v === 'number' ? String(v) : ''))
    .join('\n'));
}

// Tasks across the cached tables whose model / script id is `id`, newest first.
function tasksUsing(sources, id, idOf) {
  const out = [];
  sources.forEach(s => s.records.forEach(r => {
    if (r.fields && r.fields.Name && idOf(r) === id) out.push({ rec: r, table: s.tableName });
  }));
  return out.sort((a, b) => String(b.rec.createdTime || '').localeCompare(String(a.rec.createdTime || ''))
    || compareTaskNames(b.rec.fields.Name, a.rec.fields.Name));
}

function usedInText(ctx, id, idOf) {
  if (!ctx.sources.length) return '';
  const used = tasksUsing(ctx.sources, id, idOf);
  if (!used.length) return `Used in no cached task.`;
  const byApp = {};
  used.forEach(u => { const app = String(u.rec.fields.Name).split('_')[0]; byApp[app] = (byApp[app] || 0) + 1; });
  const apps = Object.entries(byApp).sort((a, b) => b[1] - a[1]).map(([a, n]) => `${a} ${n}`).join(', ');
  const latest = used.slice(0, USED_IN_SHOWN).map(u => `  ${taskLine(u.rec, u.table, ctx.now)}`);
  return `Used in ${used.length} task${used.length === 1 ? '' : 's'} (${apps}). Latest:\n${latest.join('\n')}`;
}

// Model / Script lines for get_task, once those tables have been downloaded
// (the id itself is in the task name already).
function referenceRows(rec, ctx) {
  const rows = [];
  const modelId = taskModelId(rec);
  if (modelId) {
    const kind = modelId[0] === 'M' ? 'models' : 'aiModels';
    const src = refSource(ctx, kind);
    const hit = src && src.records.find(r => normalizeRefId(r.fields[kind === 'models' ? 'ID' : 'AI Model ID']) === modelId);
    const facts = hit ? [projectList(hit.fields.Project).join(', '), hit.fields['Model Status'], hit.fields['Perf Status'] && `Perf ${hit.fields['Perf Status']}`].filter(Boolean) : [];
    if (src) rows.push(['Model', hit ? `${modelId} (${referenceLabel(kind)}: ${facts.join(' · ') || 'no project'})` : `${modelId} (not in ${referenceLabel(kind)})`]);
    const index = buildModelIndex({
      models: (refSource(ctx, 'models') || {}).records, aiModels: (refSource(ctx, 'aiModels') || {}).records,
    });
    const warning = modelWarning(rec, index, ctx.now);
    if (warning) rows.push(['Warning', warning.text]);
  }
  const scriptId = taskScriptId(rec);
  if (scriptId) {
    const src = refSource(ctx, 'scripts');
    const hit = src && src.records.find(r => normalizeRefId(r.fields.ID, 'S') === scriptId);
    const facts = hit ? [hit.fields.Project, hit.fields['Script Status']].filter(Boolean) : [];
    if (src) rows.push(['Script', hit ? `${scriptId}${facts.length ? ` (${facts.join(' · ')})` : ''}` : `${scriptId} (not in Scripts)`]);
  }
  return rows;
}

// Matching records: an exact id first, then the rest newest (highest id) first.
function searchReference(records, idField, letter, query, keep) {
  const wantedId = normalizeRefId(query, letter) || (/^\s*\d+\s*$/.test(String(query || '')) ? `${letter}${Number(query)}` : '');
  const q = normalizeForSearch(query);
  return records
    .filter(r => keep(r.fields || {}))
    .map(r => ({ r, exact: !!wantedId && normalizeRefId(r.fields[idField], letter) === wantedId }))
    // An id ("M60") finds that record only, not M600–M609 by text.
    .filter(({ r, exact }) => exact || (!wantedId && (!q || searchableText(r.fields).includes(q))))
    .sort((a, b) => (b.exact - a.exact) || (idNumber(b.r.fields[idField]) - idNumber(a.r.fields[idField])))
    .map(({ r }) => r);
}

const pickLimit = limit => Math.min(Math.max(1, Number(limit) || REFERENCE_LIMIT_DEFAULT), FIND_LIMIT_MAX);
const hasArg = v => v !== undefined && v !== null && String(v).trim() !== '';
const sameText = (a, b) => normalizeName(a) === normalizeName(b);

const SCRIPT_MAIN_FIELDS = ['ID', 'Project', 'Script Status', 'Status Reason', 'Status Updated', 'Asset Link',
  "Competitor's Hook/Script", 'win Script'];
const SCRIPT_TEXT_FIELDS = ['Ours Script', 'Brief for models', 'Comment'];
const isLanguageField = name => !SCRIPT_MAIN_FIELDS.includes(name) && !SCRIPT_TEXT_FIELDS.includes(name)
  && /^[A-Z]{2,3}( \([A-Z]{2}\))?$/.test(name);

function scriptLine(r) {
  const f = r.fields;
  return [f.ID, f.Project, f['Script Status'], oneLine(f['Ours Script'] || f['Brief for models'] || f.Comment)]
    .map(v => String(v || '').trim()).filter(Boolean).join(' · ');
}

function findScripts(ctx, { query, project, status, limit } = {}) {
  const src = refSource(ctx, 'scripts');
  if (!src) return result(noReferenceText(['Scripts']));
  if (!hasArg(query) && !hasArg(project) && !hasArg(status)) {
    return result('Give a query (a script id like S2019, or words from the script), a project or a status.', true);
  }
  if (hasArg(query) && normalizeForSearch(query).length < MIN_QUERY_LENGTH && !/^\s*[sS]?\d+\s*$/.test(query)) {
    return result(`The search needs at least ${MIN_QUERY_LENGTH} characters.`, true);
  }
  const keep = f => (!hasArg(project) || projectKey(f.Project || '') === projectKey(project))
    && (!hasArg(status) || sameText(f['Script Status'], status));
  const hits = searchReference(src.records, 'ID', 'S', query, keep);
  const max = pickLimit(limit);
  const lines = hits.slice(0, max).map(scriptLine);
  if (hits.length > max) lines.push(`…and ${hits.length - max} more`);
  const body = lines.length ? lines.join('\n') : 'No scripts match.';
  return result(`${body}\n\n${referenceFreshness(ctx, ['scripts'])}`);
}

function getScript(ctx, { script, language } = {}) {
  const src = refSource(ctx, 'scripts');
  if (!src) return result(noReferenceText(['Scripts']));
  const id = normalizeRefId(script, 'S') || (/^\s*\d+\s*$/.test(String(script || '')) ? `S${Number(script)}` : '');
  const rec = id && src.records.find(r => normalizeRefId(r.fields.ID, 'S') === id);
  if (!rec) return result(`No script "${String(script || '').trim()}" in Scripts. Use find_scripts to search.`, true);
  const f = rec.fields;
  const languages = Object.keys(f).filter(k => isLanguageField(k) && cleanText(f[k]));
  const lines = [String(f.ID)];
  SCRIPT_MAIN_FIELDS.slice(1).forEach(k => { if (cleanText(f[k])) lines.push(`${k}: ${cleanText(f[k])}`); });
  SCRIPT_TEXT_FIELDS.forEach(k => { if (cleanText(f[k])) lines.push('', `${k === 'Ours Script' ? 'Script' : k}:`, cleanText(f[k])); });
  if (hasArg(language)) {
    const want = String(language).trim().toUpperCase();
    const field = languages.find(k => k.toUpperCase() === want || k.toUpperCase().startsWith(`${want} `) || (want === 'BR' && k === 'PT (BR)'));
    if (field) lines.push('', `${field}:`, cleanText(f[field]));
    else lines.push('', `No ${want} translation. Translations: ${languages.join(', ') || 'none'}.`);
  } else if (languages.length) {
    lines.push('', `Translations: ${languages.join(', ')} (ask with language).`);
  }
  lines.push('', usedInText(ctx, id, taskScriptId), '', referenceFreshness(ctx, ['scripts']));
  return result(lines.filter((l, i, a) => !(l === '' && a[i - 1] === '')).join('\n').trim());
}

const MODEL_SUMMARY_FIELDS = ['Gender', 'Age', 'Race', 'Country'];

function modelLine(r, kind) {
  const f = r.fields;
  if (kind === 'aiModels') {
    return [f['AI Model ID'], 'AI model', projectList(f.Project).join(', '), f['AI Service'], f['Avatar Name'] && oneLine(f['Avatar Name'], 40),
      f.Gender, f['Perf Status'] && `Perf ${f['Perf Status']}`]
      .map(v => String(v || '').trim()).filter(Boolean).join(' · ');
  }
  const looks = projectList(f['Look Type']).slice(0, 4).join(', ');
  return [f.ID, projectList(f.Project).join(', '), f['Model Status'], f['Perf Status'] && `Perf ${f['Perf Status']}`,
    MODEL_SUMMARY_FIELDS.map(k => f[k]).filter(Boolean).join(', '), looks]
    .map(v => String(v || '').trim()).filter(Boolean).join(' · ');
}

function modelSources(ctx) {
  return [['models', 'ID', 'M'], ['aiModels', 'AI Model ID', 'A']]
    .map(([kind, idField, letter]) => ({ kind, idField, letter, src: refSource(ctx, kind) }))
    .filter(m => m.src);
}

function findModels(ctx, { query, project, gender, status, limit } = {}) {
  const all = modelSources(ctx);
  if (!all.length) return result(noReferenceText(['Models', 'AI Models']));
  if (!hasArg(query) && !hasArg(project) && !hasArg(gender) && !hasArg(status)) {
    return result('Give a query (a model id like M60 or A34, a name, a country, a look), a project, a gender or a status.', true);
  }
  if (hasArg(query) && normalizeForSearch(query).length < MIN_QUERY_LENGTH && !/^\s*[mMaA]?\d+\s*$/.test(query)) {
    return result(`The search needs at least ${MIN_QUERY_LENGTH} characters.`, true);
  }
  const keep = f => (!hasArg(project) || (modelFitsApp(projectList(f.Project), String(project).trim())
      && !projectList(f.Project).some(p => /don'?t\s*use/i.test(p))))
    && (!hasArg(gender) || sameText(f.Gender, gender))
    && (!hasArg(status) || sameText(f['Model Status'], status) || sameText(f['Perf Status'], status));
  const max = pickLimit(limit);
  const hits = [];
  all.forEach(m => {
    // A bare number ("60") means an M model; A ids are always written with A.
    if (/^\s*\d+\s*$/.test(String(query || '')) && m.letter === 'A') return;
    searchReference(m.src.records, m.idField, m.letter, query, keep).forEach(r => hits.push({ r, kind: m.kind }));
  });
  const lines = hits.slice(0, max).map(h => modelLine(h.r, h.kind));
  if (hits.length > max) lines.push(`…and ${hits.length - max} more`);
  const scope = hasArg(project) ? `\n(Models that may be used in ${String(project).trim()} tasks: tagged ${String(project).trim()}, ALL${VCP_EXCLUDED_APPS.includes(projectKey(project)) ? '' : ' or VCP'}.)` : '';
  const body = lines.length ? lines.join('\n') + scope : 'No models match.';
  return result(`${body}\n\n${referenceFreshness(ctx, all.map(m => m.kind))}`);
}

function fitsText(projects) {
  const tags = projects.filter(p => !/don'?t\s*use/i.test(p));
  if (!tags.length) return '';
  if (tags.some(p => projectKey(p) === 'ALL')) return 'any app (ALL)';
  return tags.map(p => (projectKey(p) === 'VCP' ? `VCP (every app except ${VCP_EXCLUDED_APPS.join(', ')})` : p)).join(', ');
}

function getModel(ctx, { model } = {}) {
  const all = modelSources(ctx);
  if (!all.length) return result(noReferenceText(['Models', 'AI Models']));
  const raw = String(model || '').trim();
  const id = normalizeRefId(raw, 'MA') || (/^\d+$/.test(raw) ? `M${Number(raw)}` : '');
  const m = id && all.find(x => x.letter === id[0]);
  const rec = m && m.src.records.find(r => normalizeRefId(r.fields[m.idField], m.letter) === id);
  if (!rec) return result(`No model "${raw}" in Models or AI Models. Use find_models to search.`, true);
  const f = rec.fields;
  const lines = [`${id} (${referenceLabel(m.kind)})`];
  const fits = fitsText(projectList(f.Project));
  if (fits) lines.push(`Fits tasks of: ${fits}`);
  if (projectList(f.Project).some(p => /don'?t\s*use/i.test(p))) lines.push(`Warning: marked "Don't use!"`);
  Object.keys(f).filter(k => k !== m.idField).forEach(k => {
    const v = f[k];
    if (Array.isArray(v) && v.every(x => typeof x === 'string' && /^rec[A-Za-z0-9]{14}$/.test(x))) {
      if (v.length) lines.push(`${k}: ${v.length} linked`);
      return;
    }
    const text = typeof v === 'boolean' ? (v ? 'yes' : '') : cleanText(v);
    if (text) lines.push(`${k}: ${text}`);
  });
  lines.push('', usedInText(ctx, id, taskModelId), '', referenceFreshness(ctx, [m.kind]));
  return result(lines.join('\n').trim());
}

const TOOL_PREAMBLE = 'Read-only. UT Marketing Team Airtable tasks as last synced by HiggTable on this computer.';
const REF_PREAMBLE = 'Read-only. UT Marketing Team reference tables (Scripts, Models, AI Models) as last downloaded by HiggTable on this computer.';
const TABLE_PROP = { type: 'string', description: 'Table short name: VCP, PLM, CMC, LB or OMGF. Omit for all tables.' };

const TOOL_DEFINITIONS = [
  {
    name: 'find_tasks',
    description: `${TOOL_PREAMBLE} Finds creative tasks by name, by number (e.g. LO_15945) or by words in the brief. Returns one line per task: name, status, designer, deadline, priority, table.`,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Task name or part of it, a number like LO_15945, or words from the brief (at least 2 characters).' },
        table: TABLE_PROP,
        status: { type: 'string', description: 'Only tasks with this Status: Backlog, Rework, Ready for Design, In work, To accept or Done.' },
        designer: { type: 'string', description: 'Only tasks of this designer (the DES field).' },
        limit: { type: 'integer', minimum: 1, maximum: FIND_LIMIT_MAX, description: `How many tasks to return (default ${FIND_LIMIT_DEFAULT}, max ${FIND_LIMIT_MAX}).` },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_task',
    description: `${TOOL_PREAMBLE} One task in full: the brief, links (Creative Link, Figma, REF), fields (status, designer, deadline, type, format, hours…) and, where the table has them, the moderation status and Moderation Comment.`,
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'The full task name, a unique part of it such as LO_15945, or the Airtable record id.' },
      },
      required: ['task'],
      additionalProperties: false,
    },
  },
  {
    name: 'my_tasks',
    description: `${TOOL_PREAMBLE} A designer's open tasks (${OPEN_STATUSES.join(', ')}), soonest deadline first. Without a designer it uses the person set as "I am" in HiggTable.`,
    inputSchema: {
      type: 'object',
      properties: {
        designer: { type: 'string', description: 'Designer name (DES). Omit for the person using this computer.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'workload',
    description: `${TOOL_PREAMBLE} Open tasks (${WORKLOAD_STATUSES.join(' + ')}) and High-priority ones per designer, as in HiggTable's Workload tab.`,
    inputSchema: {
      type: 'object',
      properties: {
        table: TABLE_PROP,
        product: { type: 'string', description: 'Only tasks of this product (the Project field), e.g. OL.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'find_scripts',
    description: `${REF_PREAMBLE} Finds scripts in the Scripts table by id (S2019), by words in the script, its brief or comment, by project or by status. One line per script: id, project, status, start of the script.`,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'A script id like S2019, or words from the script.' },
        project: { type: 'string', description: 'Only scripts of this Project, e.g. VCP, TL, CMC, PLM, LB, ALL.' },
        status: { type: 'string', description: 'Only scripts with this Script Status: Win, Iterate, Test, Retired or Low data.' },
        limit: { type: 'integer', minimum: 1, maximum: FIND_LIMIT_MAX, description: `How many to return (default ${REFERENCE_LIMIT_DEFAULT}, max ${FIND_LIMIT_MAX}).` },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_script',
    description: `${REF_PREAMBLE} One script in full: the script text, brief for models, comment, status, which translations exist, and the tasks that use it (Script ID).`,
    inputSchema: {
      type: 'object',
      properties: {
        script: { type: 'string', description: 'The script id, e.g. S2019.' },
        language: { type: 'string', description: 'Also return this translation, e.g. ES, DE, FR, PT (BR).' },
      },
      required: ['script'],
      additionalProperties: false,
    },
  },
  {
    name: 'find_models',
    description: `${REF_PREAMBLE} Finds models (creators) in the Models and AI Models tables by id (M60, A34), name, username, country, look or comment, or by the app they may be used in, gender or status. One line per model: id, project, status, gender, age, race, country, look.`,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'A model id like M60 or A34, or words such as a name, country or look.' },
        project: { type: 'string', description: 'Only models that may be used in tasks of this app, e.g. OL (also those tagged ALL, and VCP for every app except PL).' },
        gender: { type: 'string', description: 'Female or Male.' },
        status: { type: 'string', description: 'Model Status (Active, Stopped) or Perf Status (Win, Iterate, Test, Retired, Low data).' },
        limit: { type: 'integer', minimum: 1, maximum: FIND_LIMIT_MAX, description: `How many to return (default ${REFERENCE_LIMIT_DEFAULT}, max ${FIND_LIMIT_MAX}).` },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_model',
    description: `${REF_PREAMBLE} One model in full: the apps it may be used in, status, performance, look and the creator's details from Models or AI Models, and the tasks that use it (Model ID).`,
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string', description: 'The model id, e.g. M60 or A34.' },
      },
      required: ['model'],
      additionalProperties: false,
    },
  },
];

const TOOL_HANDLERS = {
  find_tasks: findTasks, get_task: getTask, my_tasks: myTasks, workload,
  find_scripts: findScripts, get_script: getScript, find_models: findModels, get_model: getModel,
};

function runTool(name, args, ctx) {
  const handler = Object.prototype.hasOwnProperty.call(TOOL_HANDLERS, name) ? TOOL_HANDLERS[name] : null;
  if (!handler) return { isError: true, text: `Unknown tool: ${name}` };
  return handler(ctx, args || {});
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    STALE_AFTER_MS, OPEN_STATUSES, NO_CACHE_TEXT,
    shortTableName, freshnessText, taskLine, resolveDesigner,
    findTasks, getTask, myTasks, workload, findScripts, getScript, findModels, getModel,
    referenceFreshness, TOOL_DEFINITIONS, runTool,
  };
}
