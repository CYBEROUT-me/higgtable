// renderer/pack-data.js
// Groups the table's rows into "packs": tasks made from the same parent on the
// same day (e.g. one creative localised into PT, CZ, GR, HU…, or a batch of
// VARs). No DOM access here, so it runs under plain Jest.
//
// Manual packs (⌘G / ⇧⌘G) override that, on this computer only: `manual` is a
// map of record id → group id. A group id puts the task in that hand-made
// pack; SOLO takes it out of any pack. Functions take `manual` as an optional
// last argument, so without it they behave exactly as before.
const SOLO = '-';
const MANUAL_PREFIX = 'manual:';

// Parent and day of a task. The parent is "Old ID"; when that field is empty it
// comes from the name, whose third segment is the parent id
// (APP_<New ID>_<Old ID>_…). A NEW task is its own parent, so it lands in the
// same pack as the VARs made from it that day. null = cannot tell.
function packKey(rec, manual) {
  const own = manual && rec.id ? manual[rec.id] : undefined;
  if (own === SOLO) return null;
  if (own) return `${MANUAL_PREFIX}${own}`;
  const f = rec.fields || {};
  let parent = f['Old ID'];
  if (parent == null || parent === '') {
    const m = /^[A-Za-z]+_\d+_(\d+)_/.exec(f['Name'] || '');
    parent = m ? m[1] : null;
  }
  if (parent == null) return null;
  return `${parent}|${f['Date'] || ''}`;
}

// For rows in display order, which pack each one is part of: consecutive rows
// with the same key form a pack. Returns one { size, index } per row (index =
// position within its pack). Rows with no key are packs of one.
function packLayout(records, manual) {
  const keys = records.map(r => packKey(r, manual));
  const out = new Array(records.length);
  let start = 0;
  for (let i = 1; i <= records.length; i++) {
    if (i < records.length && keys[i] !== null && keys[i] === keys[start]) continue;
    for (let j = start; j < i; j++) out[j] = { size: i - start, index: j - start };
    start = i;
  }
  return out;
}

// What a pack header says, from its tasks' names and fields: the parent id,
// the concept (the name segment before the ratio), the languages in it and
// the day. Name layout: APP_<New>_<Old>_<Model>_<Script>_<LANG>_…_<Concept>_<ratio>.
function packSummary(records) {
  const first = (records[0] && records[0].fields) || {};
  const parts = String(first['Name'] || '').split('_');
  const concept = parts.length > 2 ? parts[parts.length - 2] : '';
  const languages = [];
  records.forEach(r => {
    const lang = String((r.fields || {})['Name'] || '').split('_')[5] || '';
    if (/^[A-Z]{2}$/.test(lang) && !languages.includes(lang)) languages.push(lang);
  });
  // A hand-made pack can hold several parents: name up to three.
  const parents = [];
  records.forEach(r => {
    const key = packKey(r);
    const parent = key ? key.split('|')[0] : '';
    if (parent && !parents.includes(parent)) parents.push(parent);
  });
  return {
    parent: parents.length > 3 ? `${parents.slice(0, 3).join(', ')}…` : parents.join(', '),
    concept: /^[A-Za-z]/.test(concept) ? concept : '',
    languages,
    date: first['Date'] || '',
    count: records.length,
  };
}

// Packs for a list whose members need not be next to each other (a board
// column, sorted by priority and deadline): every task with the same key joins
// the group of the first one, in order of first appearance. Tasks with no key
// are groups of one. Returns [{ key, records }].
function groupIntoPacks(records, manual) {
  const groups = [];
  const byKey = new Map();
  records.forEach(rec => {
    const key = packKey(rec, manual);
    if (key !== null && byKey.has(key)) { byKey.get(key).records.push(rec); return; }
    const group = { key, records: [rec] };
    if (key !== null) byKey.set(key, group);
    groups.push(group);
  });
  return groups;
}

const isManualPackKey = key => typeof key === 'string' && key.startsWith(MANUAL_PREFIX);

// The table shows packs only where rows are next to each other. A hand-made
// pack is pulled together instead: its tasks move up to the first one's row,
// in their own order. Other rows keep their order.
function gatherManualPacks(records, manual) {
  if (!manual || !Object.keys(manual).length) return records;
  const byKey = new Map();
  const out = [];
  records.forEach(rec => {
    const key = packKey(rec, manual);
    if (!isManualPackKey(key)) { out.push(rec); return; }
    if (byKey.has(key)) { byKey.get(key).push(rec); return; }
    const members = [rec];
    byKey.set(key, members);
    out.push(members);
  });
  return out.flat();
}

// Drops hand-made groups with fewer than two tasks left (a pack of one is no
// pack). SOLO marks stay.
function pruneManualPacks(manual) {
  const counts = {};
  Object.values(manual).forEach(g => { if (g !== SOLO) counts[g] = (counts[g] || 0) + 1; });
  const out = {};
  Object.entries(manual).forEach(([id, g]) => { if (g === SOLO || counts[g] > 1) out[id] = g; });
  return out;
}

// ⌘G: the tasks `ids` become one pack, leaving whatever pack each was in.
// `groupId` must be new (the caller makes one). Returns a new map.
function groupManually(manual, ids, groupId) {
  const unique = [...new Set(ids)];
  if (unique.length < 2) return { ...manual };
  const out = { ...manual };
  unique.forEach(id => { out[id] = groupId; });
  return pruneManualPacks(out);
}

// ⇧⌘G: the tasks `ids` leave their pack. A task in a hand-made pack leaves
// it (back to how packs form by themselves); a task in an automatic pack
// (`autoPacked(id)` true) becomes a task on its own. Returns a new map.
function ungroupManually(manual, ids, autoPacked) {
  const out = { ...manual };
  [...new Set(ids)].forEach(id => {
    const own = out[id];
    if (own && own !== SOLO) delete out[id];
    else if (!own && autoPacked(id)) out[id] = SOLO;
  });
  return pruneManualPacks(out);
}

// Forget every hand-made choice for the tasks `ids`: they pack by Old ID and
// Date again. Returns a new map.
function resetManualPacks(manual, ids) {
  const out = { ...manual };
  ids.forEach(id => { delete out[id]; });
  return pruneManualPacks(out);
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    packKey, packLayout, packSummary, groupIntoPacks,
    SOLO, isManualPackKey, gatherManualPacks, pruneManualPacks, groupManually, ungroupManually, resetManualPacks,
  };
}
