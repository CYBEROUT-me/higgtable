// The Scripts / Models / AI Models tools of the Claude server (mcp-tools.js)
// and the server's reading of reference-cache/ (mcp-server.js).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { findScripts, getScript, findModels, getModel, getTask, referenceFreshness, runTool, TOOL_DEFINITIONS } = require('../renderer/mcp-tools');
const { loadReferences } = require('../mcp-server');

const NOW = new Date(2026, 11, 3, 18, 0);
const SYNC = new Date(2026, 11, 3, 17, 54).getTime();
const rec = (id, fields, createdTime = '2026-11-01T10:00:00.000Z') => ({ id, createdTime, fields });

function ctx(overrides = {}) {
  return {
    now: NOW,
    defaultDesigner: '',
    sources: [{
      tableName: 'VCP Creatives', syncedAt: SYNC, records: [
        rec('rec00000000000001', { Name: 'OL_16228_15565_M60_S2019_EN_usr_LAV_PAN_Video_ITR_Senior_9x16', Status: 'In work', DES: 'PAN', Project: 'OL', 'Model ID': 'M60', 'Script ID': 'S2019' }, '2026-12-02T10:00:00.000Z'),
        rec('rec00000000000002', { Name: 'LO_16001_15565_M60_S7_EN_usr_LAV_PAN_Video_ITR_Senior_9x16', Status: 'Done', DES: 'PAN', Project: 'LO', 'Model ID': 'M60' }, '2026-11-02T10:00:00.000Z'),
        rec('rec00000000000003', { Name: 'TL_1_1_M600_S0_EN_usr_X_Y_Video_NEW_9x16', Status: 'In work', DES: 'PAN', Project: 'TL' }),
      ],
    }],
    references: {
      scripts: { tableName: 'Scripts', syncedAt: SYNC, records: [
        rec('recS1', { ID: 'S2019', Project: 'CMC', 'Script Status': 'Win', 'Ours Script': 'Try SparklyTalk\\_now. Real people.', ES: 'Prueba SparklyTalk', 'PT (BR)': 'Experimente' }),
        rec('recS2', { ID: 'S7', Project: 'VCP', 'Ours Script': 'Meet someone new tonight' }),
        rec('recS3', { ID: 'S20', Project: 'PLM', 'Script Status': 'Test', Comment: 'cat hook' }),
      ] },
      models: { tableName: 'Models', syncedAt: SYNC, records: [
        rec('recM1', { ID: 'M60', Project: ['LO'], 'Model Status': 'Active', 'Perf Status': 'Win', Gender: 'Female', Age: '25-30', Insights: ['recAAAAAAAAAAAAAA'] }),
        rec('recM2', { ID: 'M600', Project: ['VCP'], 'Model Status': 'Active', Gender: 'Female', Country: 'Colombia' }),
        rec('recM3', { ID: 'M167', Project: ["Don't use!"], 'Model Status': 'Stopped', Gender: 'Male' }),
        rec('recM4', { ID: 'M5', Project: ['ALL', 'LB'], 'Model Status': 'Active', Gender: 'Male', Country: 'Colombia' }),
      ] },
      aiModels: { tableName: 'AI Models', syncedAt: SYNC, records: [
        rec('recA1', { 'AI Model ID': 'A34', Project: 'ALL', 'AI Service': 'heygen', 'Avatar Name': 'Luca', Gender: 'Male' }),
      ] },
    },
    ...overrides,
  };
}

describe('get_task with reference tables', () => {
  test('shows the model and script, and warns about a model of another app', () => {
    const { text } = getTask(ctx(), { task: 'OL_16228' });
    expect(text).toContain('Model: M60 (Models: LO · Active · Perf Win)');
    expect(text).toContain('Warning: M60 is a model for LO, but this task is OL');
    expect(text).toContain('Script: S2019 (CMC · Win)');
  });
  test('no warning when the model fits', () => {
    const { text } = getTask(ctx(), { task: 'TL_1_1' });
    expect(text).toContain('Model: M600 (Models: VCP · Active)');
    expect(text).not.toContain('Warning');
  });
  test('no Model / Script lines before the tables are downloaded', () => {
    const { text } = getTask(ctx({ references: {} }), { task: 'OL_16228' });
    expect(text).not.toMatch(/^Model:|^Script:|^Warning:/m);
  });
});

describe('find_scripts / get_script', () => {
  test('an id finds that script only', () => {
    const { text } = findScripts(ctx(), { query: 'S20' });
    expect(text.split('\n')[0]).toBe('S20 · PLM · Test · cat hook');
    expect(text).not.toContain('S2019 ·');
  });
  test('words search the texts; filters by project (PLM = PL) and status', () => {
    expect(findScripts(ctx(), { query: 'sparkly' }).text).toContain('S2019 · CMC · Win · Try SparklyTalk_now. Real people.');
    expect(findScripts(ctx(), { project: 'PL' }).text.split('\n')[0]).toMatch(/^S20 /);
    expect(findScripts(ctx(), { status: 'win' }).text.split('\n')[0]).toMatch(/^S2019 /);
    expect(findScripts(ctx(), { query: 'nothing like this' }).text).toContain('No scripts match.');
  });
  test('needs something to search for', () => {
    expect(findScripts(ctx(), {}).isError).toBe(true);
  });
  test('get_script: text, translations, usage', () => {
    const { text } = getScript(ctx(), { script: 's2019' });
    expect(text).toContain('Script:\nTry SparklyTalk_now. Real people.');
    expect(text).toContain('Translations: ES, PT (BR) (ask with language).');
    expect(text).toContain('Used in 1 task (OL 1). Latest:');
    expect(text).toContain('Scripts synced 3 Dec 17:54');
    expect(getScript(ctx(), { script: 'S2019', language: 'es' }).text).toContain('ES:\nPrueba SparklyTalk');
    expect(getScript(ctx(), { script: 'S2019', language: 'BR' }).text).toContain('PT (BR):\nExperimente');
    expect(getScript(ctx(), { script: 'S2019', language: 'DE' }).text).toContain('No DE translation.');
    expect(getScript(ctx(), { script: 'S99' }).isError).toBe(true);
  });
  test('says what to do before the first download', () => {
    expect(findScripts(ctx({ references: {} }), { query: 'S1' }).text).toMatch(/^No Scripts data yet/);
    expect(getScript(ctx({ references: undefined }), { script: 'S1' }).text).toMatch(/^No Scripts data yet/);
  });
});

describe('find_models / get_model', () => {
  test('an id finds that model only, across Models and AI Models', () => {
    expect(findModels(ctx(), { query: 'M60' }).text.split('\n\n')[0]).toBe('M60 · LO · Active · Perf Win · Female, 25-30');
    expect(findModels(ctx(), { query: 'a34' }).text.split('\n')[0]).toBe('A34 · AI model · ALL · heygen · Luca · Male');
  });
  test('words and filters', () => {
    const lines = findModels(ctx(), { query: 'colombia' }).text.split('\n');
    expect(lines.slice(0, 2).map(l => l.split(' ·')[0])).toEqual(['M600', 'M5']);
    // For OL: OL, VCP and ALL models, never "Don't use!".
    const ol = findModels(ctx(), { project: 'OL' }).text;
    expect(ol).toContain('M600 ·');
    expect(ol).toContain('M5 ·');
    expect(ol).toContain('A34 ·');
    expect(ol).not.toContain('M60 ·');
    expect(ol).not.toContain('M167');
    expect(findModels(ctx(), { status: 'stopped' }).text.split('\n')[0]).toMatch(/^M167 /);
    expect(findModels(ctx(), { gender: 'male', project: 'CMC' }).text.split('\n')[0]).toMatch(/^M5 /);
    expect(findModels(ctx(), {}).isError).toBe(true);
  });
  test('get_model: fits, fields, links as counts, usage', () => {
    const { text } = getModel(ctx(), { model: 'M60' });
    expect(text.split('\n').slice(0, 2)).toEqual(['M60 (Models)', 'Fits tasks of: LO']);
    expect(text).toContain('Insights: 1 linked');
    expect(text).toContain('Used in 2 tasks (OL 1, LO 1). Latest:');
    expect(getModel(ctx(), { model: 'M600' }).text).toContain('Fits tasks of: VCP (every app except PL)');
    expect(findModels(ctx(), { project: 'PL' }).text).not.toContain('M600');
    expect(findModels(ctx(), { project: 'CMC' }).text).toContain('M600 ·');
    expect(getModel(ctx(), { model: 'M167' }).text).toContain(`Warning: marked "Don't use!"`);
    expect(getModel(ctx(), { model: 'A34' }).text).toContain('Fits tasks of: any app (ALL)');
    expect(getModel(ctx(), { model: 'M999' }).isError).toBe(true);
  });
});

test('referenceFreshness warns about a download older than two days', () => {
  const old = ctx();
  old.references.models.syncedAt = NOW.getTime() - 3 * 24 * 60 * 60 * 1000;
  expect(referenceFreshness(old, ['models'])).toContain('Models was last synced 3 days ago');
  expect(referenceFreshness(ctx(), ['scripts'])).toBe('From HiggTable · Scripts synced 3 Dec 17:54');
});

test('the new tools are listed and routed', () => {
  const names = TOOL_DEFINITIONS.map(t => t.name);
  expect(names).toEqual(expect.arrayContaining(['find_scripts', 'get_script', 'find_models', 'get_model']));
  expect(runTool('get_model', { model: 'M60' }, ctx()).text).toMatch(/^M60 \(Models\)/);
});

describe('loadReferences', () => {
  test('reads the cached kinds, skips missing and broken files', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'higgtable-ref-'));
    fs.mkdirSync(path.join(dir, 'reference-cache'));
    fs.writeFileSync(path.join(dir, 'reference-cache', 'models.json'), JSON.stringify({ kind: 'models', tableName: 'Models', syncedAt: SYNC, records: [rec('recM1', { ID: 'M1' })] }));
    fs.writeFileSync(path.join(dir, 'reference-cache', 'scripts.json'), '{broken');
    const refs = loadReferences(dir);
    expect(Object.keys(refs)).toEqual(['models']);
    expect(refs.models).toMatchObject({ tableName: 'Models', syncedAt: SYNC });
    expect(refs.models.records).toHaveLength(1);
    expect(loadReferences(fs.mkdtempSync(path.join(os.tmpdir(), 'higgtable-ref-empty-')))).toEqual({});
  });
});
