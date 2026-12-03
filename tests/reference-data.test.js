const {
  findReferenceTables, cleanReferenceFields, referenceIsStale, normalizeRefId,
  taskModelId, taskScriptId, taskApp, buildModelIndex, modelFitsApp, activeTillDate, modelWarning,
  REFERENCE_MAX_AGE_MS,
} = require('../renderer/reference-data');

const task = (name, fields = {}) => ({ id: 'rec1', fields: { Name: name, ...fields } });
const model = (id, Project, extra = {}) => ({ id: `rec${id}`, fields: { ID: id, Project, ...extra } });

describe('findReferenceTables', () => {
  test('matches names trimmed, so "Models " is Models and "Models TO DO" is not', () => {
    const tables = [
      { id: 't1', name: 'Scripts' }, { id: 't2', name: 'Models ' }, { id: 't3', name: 'Models TO DO' },
      { id: 't4', name: 'AI Models' }, { id: 't5', name: 'VCP Creatives' },
    ];
    expect(findReferenceTables(tables)).toEqual({
      scripts: { id: 't1', name: 'Scripts' },
      models: { id: 't2', name: 'Models ' },
      aiModels: { id: 't4', name: 'AI Models' },
    });
  });
  test('missing tables are left out', () => {
    expect(findReferenceTables([{ id: 't1', name: 'Scripts' }])).toEqual({ scripts: { id: 't1', name: 'Scripts' } });
    expect(findReferenceTables(null)).toEqual({});
  });
});

describe('cleanReferenceFields', () => {
  test('drops attachments and e-mail fields, keeps the rest', () => {
    const fields = {
      ID: 'M1', Project: ['VCP'],
      Preview: [{ id: 'att1', url: 'https://x', filename: 'a.png' }],
      "Creator's email if available": 'a@b.c',
      'Insights': ['recA'],
    };
    expect(cleanReferenceFields(fields)).toEqual({ ID: 'M1', Project: ['VCP'], Insights: ['recA'] });
  });
});

test('referenceIsStale', () => {
  const now = 10 * REFERENCE_MAX_AGE_MS;
  expect(referenceIsStale(0, now)).toBe(true);
  expect(referenceIsStale(undefined, now)).toBe(true);
  expect(referenceIsStale(now - REFERENCE_MAX_AGE_MS + 1, now)).toBe(false);
  expect(referenceIsStale(now - REFERENCE_MAX_AGE_MS - 1, now)).toBe(true);
});

describe('ids', () => {
  test('normalizeRefId', () => {
    expect(normalizeRefId('M60')).toBe('M60');
    expect(normalizeRefId(' m060 ')).toBe('M60');
    expect(normalizeRefId('A34')).toBe('A34');
    expect(normalizeRefId('M0')).toBe('');
    expect(normalizeRefId('A0')).toBe('');
    expect(normalizeRefId('MO')).toBe('');
    expect(normalizeRefId('W5')).toBe('');
    expect(normalizeRefId('S12', 'MA')).toBe('');
    expect(normalizeRefId(null)).toBe('');
  });
  test('taskModelId prefers the field, falls back to the name', () => {
    expect(taskModelId(task('OL_16228_15565_M60_S1_EN_usr_Video_9x16', { 'Model ID': 'M61' }))).toBe('M61');
    expect(taskModelId(task('OL_16228_15565_M60_S1_EN_usr_Video_9x16'))).toBe('M60');
    expect(taskModelId(task('LO_15642_12801_A0_S2034_EN_usr_Video_9x16'))).toBe('');
    expect(taskModelId(task('LO_1_1_A7_S2_EN'))).toBe('A7');
  });
  test('taskScriptId', () => {
    expect(taskScriptId(task('SPT_3789_3789_M919_S2019_EN', { 'Script ID': 'S2019' }))).toBe('S2019');
    expect(taskScriptId(task('SPT_3789_3789_M919_S2019_EN'))).toBe('S2019');
    expect(taskScriptId(task('SPT_3789_3789_M919_S0_EN'))).toBe('');
  });
  test('taskApp: Project, else the name prefix', () => {
    expect(taskApp(task('SPT_1_1_M1_S1', { Project: 'SPT' }))).toBe('SPT');
    expect(taskApp(task('OL_1_1_M1_S1'))).toBe('OL');
  });
});

describe('buildModelIndex', () => {
  test('indexes Models and AI Models and merges duplicate ids', () => {
    const index = buildModelIndex({
      models: [model('M1', ['VCP']), model('M1', ['PL']), model('M2', ["Don't use!"], { 'Model Status': 'Stopped' }), model('', ['VCP'])],
      aiModels: [{ id: 'recA', fields: { 'AI Model ID': 'A3', Project: 'ALL' } }],
    });
    expect([...index.keys()]).toEqual(['M1', 'M2', 'A3']);
    expect(index.get('M1').projects).toEqual(['VCP', 'PL']);
    expect(index.get('M2').status).toBe('Stopped');
    expect(index.get('A3')).toMatchObject({ kind: 'aiModels', projects: ['ALL'] });
  });
});

describe('modelFitsApp', () => {
  test.each([
    [['LO'], 'LO', true],
    [['LO'], 'OL', false],
    [['VCP'], 'TL', true],
    [['VCP'], 'LC', true],
    [['VCP'], 'SPT', true],
    [['VCP'], 'CMC', true],
    [['VCP'], 'LB', true],
    [['VCP'], 'PL', false],
    [['VCP'], 'PLM', false],
    [['VCP', 'PL'], 'PL', true],
    [['ALL'], 'CMC', true],
    [['All'], 'CMC', true],
    [['PL', 'TL'], 'PL', true],
    [['PL'], 'PLM', true],
    [["Don't use!"], 'OL', true],
    [["PL", "Don't use!"], 'OL', false],
    [[], 'OL', true],
  ])('%j fits %s → %s', (projects, app, expected) => {
    expect(modelFitsApp(projects, app)).toBe(expected);
  });
});

test('activeTillDate', () => {
  expect(activeTillDate('Active till 15 Sept 2025')).toEqual(new Date(2025, 8, 15));
  expect(activeTillDate('Active till 11 June 2026')).toEqual(new Date(2026, 5, 11));
  expect(activeTillDate('Active')).toBeNull();
  expect(activeTillDate('Active till 1 Foo 2025')).toBeNull();
});

describe('modelWarning', () => {
  const index = buildModelIndex({
    models: [
      model('M60', ['LO'], { 'Model Status': 'Active' }),
      model('M919', ['VCP']),
      model('M5', ['ALL', 'LB']),
      model('M167', ["Don't use!"], { 'Model Status': 'Stopped' }),
      model('M7', ['OL'], { 'Model Status': 'Active till 15 Sept 2025' }),
    ],
    aiModels: [{ id: 'recA', fields: { 'AI Model ID': 'A9', Project: 'TL' } }],
  });
  const now = new Date(2026, 11, 3);

  test('a model of another app', () => {
    const w = modelWarning(task('OL_16228_15565_M60_M60_EN', { Project: 'OL', 'Model ID': 'M60' }), index, now);
    expect(w.modelId).toBe('M60');
    expect(w.problems.map(p => p.kind)).toEqual(['otherApp']);
    expect(w.short).toBe('M60 is for LO');
    expect(w.text).toBe('M60 is a model for LO, but this task is OL');
  });
  test('VCP models fit every app except PL', () => {
    expect(modelWarning(task('TL_1_1_M919_S1', { Project: 'TL' }), index, now)).toBeNull();
    expect(modelWarning(task('SPT_3789_3789_M919_S2019', { Project: 'SPT' }), index, now)).toBeNull();
    expect(modelWarning(task('PL_7001_7001_M919_S1', { Project: 'PL' }), index, now).short).toBe('M919 is for VCP');
  });
  test('ALL fits anything; unknown and empty models are not judged', () => {
    expect(modelWarning(task('CMC_1_1_M5_S1', { Project: 'CMC' }), index, now)).toBeNull();
    expect(modelWarning(task('CMC_1_1_M999_S1'), index, now)).toBeNull();
    expect(modelWarning(task('CMC_1_1_A0_S1'), index, now)).toBeNull();
    expect(modelWarning(task('CMC_1_1_M60_S1'), new Map(), now)).toBeNull();
  });
  test("Don't use! and Stopped", () => {
    const w = modelWarning(task('OL_1_1_M167_S1', { Project: 'OL' }), index, now);
    expect(w.problems.map(p => p.kind)).toEqual(['dontUse', 'stopped']);
    expect(w.short).toBe("M167: Don't use! · M167 stopped");
  });
  test('an "Active till" date in the past', () => {
    const w = modelWarning(task('OL_1_1_M7_S1', { Project: 'OL' }), index, now);
    expect(w.problems.map(p => p.kind)).toEqual(['expired']);
    expect(modelWarning(task('OL_1_1_M7_S1', { Project: 'OL' }), index, new Date(2025, 8, 15))).toBeNull();
  });
  test('AI models use the same rule', () => {
    expect(modelWarning(task('LO_1_1_A9_S1', { Project: 'LO' }), index, now).text).toBe('A9 is a model for TL, but this task is LO');
    expect(modelWarning(task('TL_1_1_A9_S1', { Project: 'TL' }), index, now)).toBeNull();
  });
});
