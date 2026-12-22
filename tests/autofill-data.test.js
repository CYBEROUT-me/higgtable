const {
  RATIOS, PREVIEW_RATIO_ORDER, VIDEO_RATIO_ORDER, PREVIEW_EXTS, VIDEO_EXTS,
  buildWantedFilenames, pickByRatioPreference,
  hasFieldValue, dateDoneToWrite, timingChange, previewStartsTicked, attachmentsAfterReplace, hoursForAll,
  tasksMissingHours,
} = require('../renderer/autofill-data');

test('buildWantedFilenames covers every ratio for every extension', () => {
  const wanted = buildWantedFilenames(['T'], ['1x1', '9x16']);
  expect(wanted).toEqual([
    'T_1x1.png', 'T_1x1.jpg', 'T_1x1.jpeg', 'T_1x1.mp4',
    'T_9x16.png', 'T_9x16.jpg', 'T_9x16.jpeg', 'T_9x16.mp4',
  ]);
});

test('buildWantedFilenames dedupes repeated bases', () => {
  expect(buildWantedFilenames(['T', 'T'], ['1x1']))
    .toEqual(['T_1x1.png', 'T_1x1.jpg', 'T_1x1.jpeg', 'T_1x1.mp4']);
});

test('buildWantedFilenames honours an explicit extension list', () => {
  expect(buildWantedFilenames(['T'], ['1x1'], ['png'])).toEqual(['T_1x1.png']);
  expect(buildWantedFilenames(['T'], ['1x1'], VIDEO_EXTS)).toEqual(['T_1x1.mp4']);
});

test('pickByRatioPreference prefers the first ratio that exists', () => {
  const found = { 'T_9x16.png': '/p/T_9x16.png', 'T_4x5.png': '/p/T_4x5.png' };
  expect(pickByRatioPreference('T', found, ['1x1', '9x16', '4x5'], 'png'))
    .toEqual({ filename: 'T_9x16.png', path: '/p/T_9x16.png', ratio: '9x16', ext: 'png' });
});

test('pickByRatioPreference returns the exact preferred ratio when present', () => {
  const found = { 'T_1x1.png': '/p/a', 'T_9x16.png': '/p/b' };
  expect(pickByRatioPreference('T', found, ['1x1', '9x16'], 'png').ratio).toBe('1x1');
});

test('pickByRatioPreference returns null when no ratio matches', () => {
  expect(pickByRatioPreference('T', { 'OTHER_1x1.png': '/p' }, ['1x1'], 'png')).toBeNull();
  expect(pickByRatioPreference('T', {}, ['1x1'], 'png')).toBeNull();
});

test('pickByRatioPreference accepts a single extension as a string', () => {
  const found = { 'T_1x1.png': '/p/a' };
  expect(pickByRatioPreference('T', found, ['1x1'], 'png').filename).toBe('T_1x1.png');
});

test('a JPG preview is found when no PNG exists', () => {
  const found = { 'T_1x1.jpg': '/p/T_1x1.jpg' };
  expect(pickByRatioPreference('T', found, PREVIEW_RATIO_ORDER, PREVIEW_EXTS))
    .toEqual({ filename: 'T_1x1.jpg', path: '/p/T_1x1.jpg', ratio: '1x1', ext: 'jpg' });
});

test('a .jpeg preview is found too', () => {
  const found = { 'T_1x1.jpeg': '/p/T_1x1.jpeg' };
  expect(pickByRatioPreference('T', found, PREVIEW_RATIO_ORDER, PREVIEW_EXTS).ext).toBe('jpeg');
});

test('PNG wins over JPG at the same ratio', () => {
  const found = { 'T_1x1.jpg': '/p/jpg', 'T_1x1.png': '/p/png' };
  expect(pickByRatioPreference('T', found, PREVIEW_RATIO_ORDER, PREVIEW_EXTS).ext).toBe('png');
});

test('ratio preference beats extension preference', () => {
  // A 1x1 JPG is a better preview than a 9x16 PNG: the ratio is what the field
  // is for, the container format is incidental.
  const found = { 'T_1x1.jpg': '/p/jpg', 'T_9x16.png': '/p/png' };
  const hit = pickByRatioPreference('T', found, PREVIEW_RATIO_ORDER, PREVIEW_EXTS);
  expect(hit.ratio).toBe('1x1');
  expect(hit.ext).toBe('jpg');
});

test('a JPG in a fallback ratio is found when nothing preferred exists', () => {
  const found = { 'T_4x5.jpg': '/p/T_4x5.jpg' };
  const hit = pickByRatioPreference('T', found, PREVIEW_RATIO_ORDER, PREVIEW_EXTS);
  expect(hit).toEqual({ filename: 'T_4x5.jpg', path: '/p/T_4x5.jpg', ratio: '4x5', ext: 'jpg' });
});

test('video matching stays mp4-only', () => {
  expect(VIDEO_EXTS).toEqual(['mp4']);
  expect(pickByRatioPreference('T', { 'T_9x16.jpg': '/p' }, VIDEO_RATIO_ORDER, VIDEO_EXTS)).toBeNull();
});

test('preview prefers a square image, video prefers vertical', () => {
  expect(PREVIEW_RATIO_ORDER[0]).toBe('1x1');
  expect(VIDEO_RATIO_ORDER[0]).toBe('9x16');
  // every known ratio remains reachable as a fallback
  RATIOS.forEach(r => {
    expect(PREVIEW_RATIO_ORDER).toContain(r);
    expect(VIDEO_RATIO_ORDER).toContain(r);
  });
});

describe('running Autofill again on a filled task', () => {
  test('Date Done keeps the first date unless re-stamping is ticked', () => {
    expect(dateDoneToWrite(undefined, '2026-12-22')).toBe('2026-12-22');
    expect(dateDoneToWrite('', '2026-12-22')).toBe('2026-12-22');
    expect(dateDoneToWrite('2026-12-10', '2026-12-22')).toBeNull();
    expect(dateDoneToWrite('2026-12-10', '2026-12-22', { restamp: true })).toBe('2026-12-22');
  });
  test('Timing: new is ticked, the same is skipped, a different one waits for a tick', () => {
    expect(timingChange(undefined, '30s')).toEqual({ kind: 'new', include: true });
    expect(timingChange('30s', '30s')).toEqual({ kind: 'same', include: false });
    expect(timingChange('30s', '45s')).toEqual({ kind: 'replace', include: false });
  });
  test('a preview is ticked only when the task has none', () => {
    expect(previewStartsTicked(undefined)).toBe(true);
    expect(previewStartsTicked([])).toBe(true);
    expect(previewStartsTicked([{ id: 'att1' }])).toBe(false);
  });
  test('replacing a preview keeps only what the upload added', () => {
    expect(attachmentsAfterReplace([{ id: 'att1' }], [{ id: 'att1' }, { id: 'att2' }])).toEqual([{ id: 'att2' }]);
    expect(attachmentsAfterReplace([{ id: 'att1' }], [{ id: 'att1' }])).toBeNull();
    expect(attachmentsAfterReplace(undefined, [{ id: 'att2' }])).toEqual([{ id: 'att2' }]);
  });
  test('"Set for all" Hours fills only tasks without Hours', () => {
    expect(hoursForAll(undefined, '01:30')).toBe('01:30');
    expect(hoursForAll('00:45', '01:30')).toBeNull();
    expect([hasFieldValue(' '), hasFieldValue(0), hasFieldValue(['x'])]).toEqual([false, true, true]);
  });
});

test('tasksMissingHours lists tasks going to To accept without Hours', () => {
  const r = (id, fields) => ({ id, fields });
  const list = [r('a', { Status: 'In work' }), r('b', { Status: 'In work', Hours: '01:00' }), r('c', { Status: 'To accept' }), null, r('d', { Status: 'Rework', Hours: '' })];
  expect(tasksMissingHours(list).map(x => x.id)).toEqual(['a', 'd']);
});
