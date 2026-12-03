const { app, BrowserWindow, ipcMain, dialog, shell, clipboard, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const { autoUpdater } = require('electron-updater');
const { fetchBases, fetchTables, fetchRecords, uploadAttachment, updateRecord, updateRecords } = require('./airtable');
const { resolveBinary, probeVideo, renderPlan, compressVideo } = require('./resizer');
const resizePlan = require('./renderer/resize-plan');
const { recordIdsFormula } = require('./renderer/records-sync');
const referenceData = require('./renderer/reference-data');
const { DriveIndex } = require('./drive-rclone');
const os = require('os');
const claudeConfig = require('./claude-config');

// GitHub repo hosting releases — used for update checks below.
const UPDATE_REPO = 'CYBEROUT-me/higgtable';

// ── Logging ────────────────────────────────────────────────────────────
// Packaged apps have no visible console, so timing/diagnostic logs are also
// written to a file coworkers can send back when something feels slow.

const logFilePath = path.join(app.getPath('userData'), 'higgtable.log');
// Kept small: one current file up to 5 MB plus the previous one, so it never
// grows without bound (it had reached ~1.9 million lines).
const LOG_MAX_BYTES = 5 * 1024 * 1024;
const oldLogFilePath = path.join(app.getPath('userData'), 'higgtable.old.log');
let logWritesSinceCheck = Infinity; // check the size on the first write

function rotateLogIfBig() {
  try {
    if (fs.statSync(logFilePath).size > LOG_MAX_BYTES) fs.renameSync(logFilePath, oldLogFilePath);
  } catch {}
}

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  if (++logWritesSinceCheck > 500) { logWritesSinceCheck = 0; rotateLogIfBig(); }
  try { fs.appendFileSync(logFilePath, line + '\n'); } catch {}
}

// Event-loop lag monitor. Airtable page bodies were arriving ~200x slower than
// the measured link speed (61KB/s against 14MB/s available), which is either
// server-side throttling or this process being too busy to drain the response
// stream. Those need opposite fixes, and lag distinguishes them: high lag means
// the bottleneck is here, low lag means it is Airtable.
let lagWorst = 0;
let lagReported = 0;
(function watchEventLoopLag() {
  const TICK = 500;
  let expected = Date.now() + TICK;
  setInterval(() => {
    const drift = Date.now() - expected;
    expected = Date.now() + TICK;
    if (drift > lagWorst) lagWorst = drift;
    // Report at most once every 5s, and only when the loop actually stalled.
    if (lagWorst > 250 && Date.now() - lagReported > 5000) {
      log(`event-loop lag: worst ${lagWorst}ms in the last window`);
      lagReported = Date.now();
      lagWorst = 0;
    }
  }, TICK).unref?.();
})();


// ── Settings ───────────────────────────────────────────────────────────

const settingsPath = path.join(app.getPath('userData'), 'settings.json');

function loadSettingsFile() {
  try { return JSON.parse(fs.readFileSync(settingsPath, 'utf8')); }
  catch { return {}; }
}

function saveSettingsFile(data) {
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify(data, null, 2));
}

let cachedApiKey = null;
function getApiKey() {
  if (cachedApiKey) return cachedApiKey;
  const s = loadSettingsFile();
  if (s.apiKey) cachedApiKey = s.apiKey;
  return cachedApiKey || '';
}

// ── File dimensions ────────────────────────────────────────────────────

const IMAGE_EXTS = new Set(['.jpg','.jpeg','.png','.gif','.webp','.bmp','.tiff','.tif']);
const VIDEO_EXTS = new Set(['.mp4','.mov','.avi','.mkv','.m4v','.webm']);

function getFileDimensions(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (IMAGE_EXTS.has(ext)) return getImageDimensions(filePath);
  if (VIDEO_EXTS.has(ext)) return getMp4Dimensions(filePath);
  throw new Error(`Unsupported file type: ${ext}`);
}

function getImageDimensions(filePath) {
  const mod = require('image-size');
  const sizeOf = typeof mod === 'function' ? mod : (mod.imageSize || mod.default);
  const buf = fs.readFileSync(filePath);
  const dims = sizeOf(buf);
  return { width: dims.width, height: dims.height };
}

function getMp4Dimensions(filePath) {
  const buf = Buffer.alloc(8);
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const size = fs.statSync(filePath).size;
    const result = parseMp4Boxes(fd, 0, size, buf);
    if (!result) throw new Error('Could not find video dimensions in file');
    return result;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
}

function parseMp4Boxes(fd, start, end, buf) {
  let pos = start;
  while (pos < end - 8) {
    fs.readSync(fd, buf, 0, 8, pos);
    const size = buf.readUInt32BE(0);
    const type = buf.slice(4, 8).toString('ascii');
    if (size < 8) break;
    if (type === 'moov' || type === 'trak') {
      const found = parseMp4Boxes(fd, pos + 8, pos + size, buf);
      if (found) return found;
    } else if (type === 'tkhd') {
      const tkhd = Buffer.alloc(size);
      fs.readSync(fd, tkhd, 0, size, pos);
      const ver = tkhd[8];
      const wFixed = ver === 1 ? tkhd.readUInt32BE(96) : tkhd.readUInt32BE(84);
      const hFixed = ver === 1 ? tkhd.readUInt32BE(100) : tkhd.readUInt32BE(88);
      const w = wFixed >> 16;
      const h = hFixed >> 16;
      if (w > 0 && h > 0) return { width: w, height: h };
    }
    pos += size;
  }
  return null;
}

function getMp4DurationSeconds(filePath) {
  const buf = Buffer.alloc(8);
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const size = fs.statSync(filePath).size;
    const result = findMvhdDuration(fd, 0, size, buf);
    if (result == null) throw new Error('Could not find duration in file');
    return result;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
}

// mvhd (movie header) lives directly under moov and holds the file's
// overall duration as duration/timescale — unlike tkhd's dimensions, it
// doesn't need to recurse into individual tracks.
function findMvhdDuration(fd, start, end, buf) {
  let pos = start;
  while (pos < end - 8) {
    fs.readSync(fd, buf, 0, 8, pos);
    const size = buf.readUInt32BE(0);
    const type = buf.slice(4, 8).toString('ascii');
    if (size < 8) break;
    if (type === 'moov') {
      const found = findMvhdDuration(fd, pos + 8, pos + size, buf);
      if (found != null) return found;
    } else if (type === 'mvhd') {
      const mvhd = Buffer.alloc(size);
      fs.readSync(fd, mvhd, 0, size, pos);
      const ver = mvhd[8];
      if (ver === 1) {
        const timescale = mvhd.readUInt32BE(28);
        const duration = mvhd.readBigUInt64BE(32);
        return timescale > 0 ? Number(duration) / timescale : null;
      }
      const timescale = mvhd.readUInt32BE(20);
      const duration = mvhd.readUInt32BE(24);
      return timescale > 0 ? duration / timescale : null;
    }
    pos += size;
  }
  return null;
}

// ── Auto-update ────────────────────────────────────────────────────────
// Windows: electron-updater silently downloads and installs the next
// version. macOS: the app isn't code-signed (no paid Apple Developer
// account), so Squirrel.Mac can't verify a silent update — instead we
// just check GitHub Releases and point the user at the new .dmg.

function initAutoUpdate(win) {
  if (process.platform === 'win32') {
    autoUpdater.on('update-downloaded', (info) => {
      dialog.showMessageBox(win, {
        type: 'info',
        title: 'Update ready',
        message: `HiggTable ${info.version} has been downloaded.`,
        detail: 'Restart now to install it?',
        buttons: ['Restart', 'Later'],
      }).then(res => { if (res.response === 0) autoUpdater.quitAndInstall(); });
    });
    autoUpdater.on('error', err => console.error('AutoUpdater error:', err));
    autoUpdater.checkForUpdates().catch(err => console.error('AutoUpdater check failed:', err));
  } else if (process.platform === 'darwin') {
    checkMacUpdate(win).catch(err => console.error('Update check failed:', err));
  }
}

async function checkMacUpdate(win) {
  const res = await fetch(`https://api.github.com/repos/${UPDATE_REPO}/releases/latest`);
  if (!res.ok) return;
  const data = await res.json();
  const latest = (data.tag_name || '').replace(/^v/, '');
  const current = app.getVersion();
  if (!latest || !isNewerVersion(latest, current)) return;

  const asset = (data.assets || []).find(a => a.name.endsWith('.dmg'));
  const url = asset ? asset.browser_download_url : data.html_url;
  const result = await dialog.showMessageBox(win, {
    type: 'info',
    title: 'Update available',
    message: `HiggTable ${latest} is available (you have ${current}).`,
    detail: 'Download the new version and reinstall it to update.',
    buttons: ['Download', 'Later'],
  });
  if (result.response === 0) shell.openExternal(url);
}

function isNewerVersion(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x !== y) return x > y;
  }
  return false;
}

// ── Window ─────────────────────────────────────────────────────────────

function createWindow() {
  const win = new BrowserWindow({
    width: 1200,
    height: 820,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    }
  });
  win.loadFile('renderer/index.html');
  // A link clicked anywhere in the page must open in the system browser, never
  // replace the app or open an Electron window of its own.
  const openOutside = url => { if (/^https?:\/\//i.test(url)) shell.openExternal(url); };
  win.webContents.setWindowOpenHandler(({ url }) => { openOutside(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => {
    if (url.startsWith('file:')) return;
    e.preventDefault();
    openOutside(url);
  });
  win.webContents.once('did-finish-load', () => initAutoUpdate(win));
}

app.whenReady().then(() => { initClaudeAtStartup(); createWindow(); });
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });

// ── IPC ────────────────────────────────────────────────────────────────

ipcMain.handle('get-bases', async () => {
  const key = getApiKey();
  if (!key) throw new Error('NO_API_KEY');
  const t0 = Date.now();
  try {
    const bases = await fetchBases(key, log);
    log(`get-bases: ${bases.length} bases in ${Date.now() - t0}ms`);
    return bases;
  } catch (err) {
    log(`get-bases: FAILED after ${Date.now() - t0}ms — ${err.message}`);
    throw new Error(`get-bases failed: ${err.message}`);
  }
});
ipcMain.handle('get-tables', async (_e, baseId) => {
  const key = getApiKey();
  if (!key) throw new Error('NO_API_KEY');
  const t0 = Date.now();
  try {
    const tables = await fetchTables(key, baseId, log);
    log(`get-tables: ${tables.length} tables in ${Date.now() - t0}ms`);
    return tables;
  } catch (err) {
    log(`get-tables: FAILED after ${Date.now() - t0}ms — ${err.message}`);
    throw new Error(`get-tables failed: ${err.message}`);
  }
});
// `modifiedAfter` (ISO time, optional): only records changed since then.
ipcMain.handle('get-records', async (event, baseId, tableId, requestId, modifiedAfter) => {
  const key = getApiKey();
  if (!key) throw new Error('NO_API_KEY');
  const t0 = Date.now();
  if (modifiedAfter && !/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(modifiedAfter)) throw new Error('Bad modifiedAfter');
  const formula = modifiedAfter ? `IS_AFTER(LAST_MODIFIED_TIME(), '${modifiedAfter}')` : null;
  log(`get-records: starting fetch for table=${tableId}${formula ? ` modified after ${modifiedAfter}` : ''}`);
  try {
    const records = await fetchRecords(key, baseId, tableId, log, (newRecords, totalSoFar, page) => {
      event.sender.send('records-progress', { requestId, tableId, page, newRecords, totalSoFar });
    }, formula);
    log(`get-records: table=${tableId} got ${records.length} records in ${Date.now() - t0}ms`);
    return records;
  } catch (err) {
    log(`get-records: table=${tableId} FAILED after ${Date.now() - t0}ms — ${err.message}`);
    throw new Error(`get-records failed: ${err.message}`);
  }
});

// Fresh copies of a few records, for Preview links that have expired (Airtable
// signs attachment links for a few hours only). At most 50 ids per call.
ipcMain.handle('get-records-by-id', async (_e, baseId, tableId, ids) => {
  const key = getApiKey();
  if (!key) throw new Error('NO_API_KEY');
  const formula = recordIdsFormula((ids || []).slice(0, 50));
  if (!formula) return [];
  const t0 = Date.now();
  try {
    const records = await fetchRecords(key, baseId, tableId, log, undefined, formula);
    log(`get-records-by-id: table=${tableId} ${records.length}/${ids.length} record(s) in ${Date.now() - t0}ms`);
    return records;
  } catch (err) {
    log(`get-records-by-id: table=${tableId} FAILED after ${Date.now() - t0}ms — ${err.message}`);
    throw new Error(`get-records-by-id failed: ${err.message}`);
  }
});

const IMAGE_CONTENT_TYPES = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp',
  '.tiff': 'image/tiff', '.tif': 'image/tiff',
};

ipcMain.handle('upload-attachment', async (_e, baseId, recordId, fieldName, filePath) => {
  const key = getApiKey();
  if (!key) throw new Error('NO_API_KEY');
  const ext = path.extname(filePath).toLowerCase();
  const contentType = IMAGE_CONTENT_TYPES[ext];
  if (!contentType) throw new Error(`Not a supported image file: ${ext}`);
  const filename = path.basename(filePath);
  const buf = fs.readFileSync(filePath);
  log(`upload-attachment: uploading ${filename} (${buf.length} bytes) to record=${recordId} field=${fieldName}`);
  try {
    const result = await uploadAttachment(key, baseId, recordId, fieldName, filename, contentType, buf.toString('base64'), log);
    // The upload endpoint keys `fields` by field ID, not by name.
    const att = result.fields?.[fieldName] || Object.values(result.fields || {})[0] || [];
    log(`upload-attachment: success, ${fieldName} now has ${att.length} attachment(s)`);
    return result;
  } catch (err) {
    log(`upload-attachment: FAILED — ${err.message}`);
    throw new Error(`upload-attachment failed: ${err.message}`);
  }
});

ipcMain.handle('update-record', async (_e, baseId, tableId, recordId, fields) => {
  const key = getApiKey();
  if (!key) throw new Error('NO_API_KEY');
  log(`update-record: record=${recordId} fields=${Object.keys(fields).join(',')}`);
  try {
    const result = await updateRecord(key, baseId, tableId, recordId, fields, log);
    log(`update-record: success for record=${recordId}`);
    return result;
  } catch (err) {
    log(`update-record: FAILED — ${err.message}`);
    throw new Error(`update-record failed: ${err.message}`);
  }
});

ipcMain.handle('update-records', async (_e, baseId, tableId, records) => {
  const key = getApiKey();
  if (!key) throw new Error('NO_API_KEY');
  log(`update-records: batch of ${records.length} record(s) on table=${tableId}`);
  try {
    const result = await updateRecords(key, baseId, tableId, records, log);
    log(`update-records: success for ${result.length} record(s)`);
    return result;
  } catch (err) {
    log(`update-records: FAILED — ${err.message}`);
    throw new Error(`update-records failed: ${err.message}`);
  }
});

ipcMain.handle('log', (_e, msg) => log(`[renderer] ${msg}`));

// On-disk copy of each table's records, so the app opens instantly and then
// only fetches what changed. One JSON file per table in userData/records-cache.
const recordsCacheDir = path.join(app.getPath('userData'), 'records-cache');
const cacheFile = key => path.join(recordsCacheDir, `${String(key).replace(/[^A-Za-z0-9_-]/g, '')}.json`);

ipcMain.handle('records-cache-read', async (_e, key) => {
  try { return JSON.parse(await fs.promises.readFile(cacheFile(key), 'utf8')); }
  catch { return null; }
});

ipcMain.handle('records-cache-write', async (_e, key, payload) => {
  await fs.promises.mkdir(recordsCacheDir, { recursive: true });
  const file = cacheFile(key);
  // Temp + rename, so a crash mid-write never leaves a half file behind.
  await fs.promises.writeFile(`${file}.tmp`, JSON.stringify(payload));
  await fs.promises.rename(`${file}.tmp`, file);
});
ipcMain.handle('get-log-path', () => logFilePath);

// The sync time of an incremental sync that found nothing new: the table file
// itself isn't rewritten then (34 MB every few minutes), so the time goes to a
// small sidecar the Claude server (mcp-server.js) reads for its "synced at" line
// (with the table's name, for files written before the payload carried it).
ipcMain.handle('records-cache-touch', async (_e, key, syncedAt, tableName) => {
  if (!(Number(syncedAt) > 0)) throw new Error('Bad syncedAt');
  await fs.promises.mkdir(recordsCacheDir, { recursive: true });
  const file = cacheFile(key).replace(/\.json$/, '.meta.json');
  const meta = { syncedAt: Number(syncedAt), tableName: String(tableName || '') };
  await fs.promises.writeFile(`${file}.tmp`, JSON.stringify(meta));
  await fs.promises.rename(`${file}.tmp`, file);
});

// ── Reference tables (Scripts, Models, AI Models) ──────────────────────
// Rarely changing tables tasks point at by id (M60, A34, S2019). Each is
// downloaded whole into userData/reference-cache/<kind>.json when it is older
// than a day (or on demand: Settings, ⌘K), for the model-app warnings and for
// Claude (mcp-server.js reads the same files, with the app closed too).
const referenceCacheDir = path.join(app.getPath('userData'), 'reference-cache');
const referenceFile = kind => path.join(referenceCacheDir, `${String(kind).replace(/[^A-Za-z0-9_-]/g, '')}.json`);

async function readReferencePayload(kind) {
  try { return JSON.parse(await fs.promises.readFile(referenceFile(kind), 'utf8')); }
  catch { return null; }
}

// { kind: payload | null } for the kinds asked for (the renderer needs only
// the models; Scripts are for Claude).
ipcMain.handle('reference-cache-read', async (_e, kinds) => {
  const out = {};
  for (const kind of (kinds || []).filter(k => referenceData.REFERENCE_KINDS.includes(k))) {
    out[kind] = await readReferencePayload(kind);
  }
  return out;
});

let referenceRefresh = null; // one download at a time; callers share it

async function refreshReferenceTables(baseId, force) {
  const key = getApiKey();
  if (!key) throw new Error('NO_API_KEY');
  const stale = [];
  for (const def of referenceData.REFERENCE_TABLES) {
    const old = force ? null : await readReferencePayload(def.kind);
    if (force || !old || referenceData.referenceIsStale(old.syncedAt)) stale.push(def);
  }
  const result = {};
  if (!stale.length) return result;
  const found = referenceData.findReferenceTables(await fetchTables(key, baseId, log));
  await fs.promises.mkdir(referenceCacheDir, { recursive: true });
  // One table after another: they are small, and the creatives tables may be
  // syncing at the same time (airtable.js caps requests app-wide anyway).
  for (const def of stale) {
    const table = found[def.kind];
    if (!table) {
      log(`reference-refresh: table "${def.tableName}" not found in the base`);
      result[def.kind] = { error: `table "${def.tableName}" not found` };
      continue;
    }
    const t0 = Date.now();
    try {
      const records = await fetchRecords(key, baseId, table.id, log);
      const payload = {
        kind: def.kind, tableName: table.name.trim(), tableId: table.id, syncedAt: Date.now(),
        records: records.map(r => ({ id: r.id, createdTime: r.createdTime, fields: referenceData.cleanReferenceFields(r.fields) })),
      };
      const file = referenceFile(def.kind);
      await fs.promises.writeFile(`${file}.tmp`, JSON.stringify(payload));
      await fs.promises.rename(`${file}.tmp`, file);
      log(`reference-refresh: ${def.label} ${records.length} records in ${Date.now() - t0}ms`);
      result[def.kind] = { refreshed: true, count: records.length, syncedAt: payload.syncedAt };
    } catch (err) {
      log(`reference-refresh: ${def.label} FAILED after ${Date.now() - t0}ms — ${err.message}`);
      result[def.kind] = { error: err.message };
    }
  }
  return result;
}

// Downloads the tables that are older than a day (all of them with `force`).
// Returns { kind: { refreshed, count, syncedAt } | { error } } for those tried.
ipcMain.handle('reference-refresh', async (_e, baseId, force = false) => {
  if (!/^app[A-Za-z0-9]{14}$/.test(String(baseId || ''))) throw new Error('Bad base id');
  // An automatic check joins a download already running; a manual one (force)
  // waits for it and then downloads everything again.
  if (referenceRefresh && !force) return referenceRefresh;
  const prev = referenceRefresh;
  const job = Promise.resolve(prev && prev.catch(() => {})).then(() => refreshReferenceTables(baseId, !!force));
  referenceRefresh = job;
  job.finally(() => { if (referenceRefresh === job) referenceRefresh = null; }).catch(() => {});
  return job;
});

// ── Claude (read-only MCP server) ──────────────────────────────────────
// Settings → Claude → Connect adds HiggTable to Claude Desktop's config, so
// Claude can read tasks through mcp-server.js instead of the Airtable connector
// (the shared Airtable account allows only 10 connections). Only the
// `higgtable` entry is ever written or removed; see claude-config.js.

function claudeServerEntry() {
  // Run-as-node loads the script (and the renderer modules it requires)
  // straight from app.asar; checked on a packaged 1.10 build.
  return claudeConfig.buildServerEntry({
    execPath: process.execPath,
    scriptPath: path.join(app.getAppPath(), 'mcp-server.js'),
    userDataPath: app.getPath('userData'),
  });
}

const claudeConfigFile = () => claudeConfig.claudeDesktopConfigPath(process.platform, process.env, os.homedir());

function readClaudeConfigText(file) {
  try { return fs.readFileSync(file, 'utf8'); }
  catch (err) { if (err.code === 'ENOENT') return null; throw err; }
}

function writeClaudeConfigText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.higgtable.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

// Set once at startup: true on Windows when this run follows an update, since
// the installer most likely closed the server Claude was running.
let claudeUpdatedSinceLastRun = false;

function claudeStatusNow() {
  const configPath = claudeConfigFile();
  const base = { configPath, updatedSinceLastRun: claudeUpdatedSinceLastRun };
  if (!configPath) return { ...base, status: 'unsupported' };
  try {
    return { ...base, status: claudeConfig.entryStatus(readClaudeConfigText(configPath), claudeServerEntry()) };
  } catch (err) {
    log(`claude: reading ${configPath} FAILED — ${err.message}`);
    return { ...base, status: 'invalid' };
  }
}

function changeClaudeConfig(transform, label) {
  const configPath = claudeConfigFile();
  if (!configPath) return { status: 'unsupported' };
  const text = readClaudeConfigText(configPath);
  if (claudeConfig.entryStatus(text, claudeServerEntry()) === 'invalid') {
    log(`claude: ${label} refused — ${configPath} is not valid JSON`);
    return { status: 'invalid' };
  }
  writeClaudeConfigText(configPath, transform(text));
  log(`claude: ${label} (${configPath})`);
  return { status: claudeConfig.entryStatus(readClaudeConfigText(configPath), claudeServerEntry()) };
}

ipcMain.handle('claude-status', () => claudeStatusNow());
ipcMain.handle('claude-connect', (_e, selectedDesigner) => {
  saveSettingsFile({ ...loadSettingsFile(), selectedDesigner: String(selectedDesigner || '') });
  return changeClaudeConfig(text => claudeConfig.withServerEntry(text, claudeServerEntry()), 'connected');
});
ipcMain.handle('claude-disconnect', () => changeClaudeConfig(text => claudeConfig.withoutServerEntry(text), 'disconnected'));
ipcMain.handle('claude-code-command', () => claudeConfig.claudeCodeCommand(claudeServerEntry()));

// At startup: remember which version ran (to spot an update), and if Claude's
// entry points at an old location (the app was moved), point it here. Only a
// packaged app repairs, so `npm start` never redirects the owner's Claude to
// the dev checkout, and not from a mounted .dmg or a translocated copy, whose
// path goes away. The entry is never added here, only by Connect.
function initClaudeAtStartup() {
  try {
    let settingsText = null;
    try { settingsText = fs.readFileSync(settingsPath, 'utf8'); }
    catch (err) { if (err.code !== 'ENOENT') throw err; }
    const plan = claudeConfig.planRunVersion(settingsText, app.getVersion(), process.platform);
    claudeUpdatedSinceLastRun = plan.updatedSinceLastRun;
    if (plan.settingsToWrite) saveSettingsFile(plan.settingsToWrite);
    if (!app.isPackaged || claudeConfig.isTransientAppPath(process.execPath)) return;
    if (claudeStatusNow().status === 'outdated') {
      changeClaudeConfig(text => claudeConfig.withServerEntry(text, claudeServerEntry()), 'repaired MCP entry path');
    }
  } catch (err) {
    // Never keep the window from opening.
    log(`claude: startup check FAILED — ${err.message}`);
  }
}










// Electron's own clipboard rather than navigator.clipboard: the renderer is
// loaded with loadFile, so it runs on a file:// origin where the web clipboard
// API is not dependable.
ipcMain.handle('copy-to-clipboard', (_e, text) => {
  clipboard.writeText(String(text == null ? '' : text));
  return true;
});

ipcMain.handle('open-external', (_e, url) => {
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) shell.openExternal(url);
});

// Google Drive through rclone, read only (drive-rclone.js): find each task's
// folder for its Creative Link, and the month folders for "Open GD Folder".
const driveIndex = new DriveIndex({
  getSettings: loadSettingsFile,
  saveSettings: data => saveSettingsFile({ ...loadSettingsFile(), ...data }),
  log,
  bundledRclone: () => resizeBinary('rclone'),
});
ipcMain.handle('drive-find-task-folders', async (_e, names, months) => {
  if (!Array.isArray(names) || !Array.isArray(months)) throw new Error('Bad arguments');
  const t0 = Date.now();
  try {
    const result = await driveIndex.findTaskFolders(names.map(String).slice(0, 500), months.map(String).slice(0, 6));
    const found = Object.values(result.matches).filter(m => m.length).length;
    log(`drive-find-task-folders: ${found}/${names.length} found in ${Date.now() - t0}ms`);
    return result;
  } catch (err) {
    log(`drive-find-task-folders: FAILED after ${Date.now() - t0}ms — ${err.message}`);
    throw new Error(err.message);
  }
});
ipcMain.handle('drive-status', async () => {
  try { return await driveIndex.status(); }
  catch (err) { log(`drive-status: FAILED — ${err.message}`); throw new Error(err.message); }
});
ipcMain.handle('drive-connect', async () => {
  try { return await driveIndex.connect(); }
  catch (err) { log(`drive-connect: FAILED — ${err.message}`); throw new Error(err.message); }
});
ipcMain.handle('drive-check', async () => {
  try { return await driveIndex.check(); }
  catch (err) { log(`drive-check: FAILED — ${err.message}`); throw new Error(err.message); }
});

ipcMain.handle('get-settings', () => loadSettingsFile());
ipcMain.handle('save-settings', (_e, data) => {
  const merged = { ...loadSettingsFile(), ...data };
  saveSettingsFile(merged);
  if (data.apiKey) cachedApiKey = data.apiKey;
});
ipcMain.handle('has-api-key', () => !!getApiKey());

ipcMain.handle('open-file-dialog', async () => {
  const win = BrowserWindow.getFocusedWindow();
  const result = await dialog.showOpenDialog(win, {
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'Media', extensions: ['mp4','mov','avi','mkv','m4v','jpg','jpeg','png','gif','webp'] },
      { name: 'All Files', extensions: ['*'] }
    ]
  });
  return result.canceled ? [] : result.filePaths;
});

ipcMain.handle('pick-directory', async () => {
  const win = BrowserWindow.getFocusedWindow();
  const result = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
  return result.canceled ? null : result.filePaths[0];
});

// Walks the working directory once and returns a map of the requested
// filenames to their full path, so "Autofill" doesn't re-scan the
// filesystem once per task per asset type (preview image, 9x16 video, ...).
// `wanted` maps a lowercased filename to the caller's canonical spelling, so
// matching ignores case while the result stays keyed by the name the caller
// asked for. Render pipelines emit ".JPG" as readily as ".jpg", and a
// case-sensitive compare would silently skip those files.
function walkDirCollecting(dir, wanted, found) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { walkDirCollecting(full, wanted, found); continue; }
    const key = wanted.get(entry.name.toLowerCase());
    if (key && !found[key]) found[key] = full;
  }
}

ipcMain.handle('find-asset-files', (_e, dir, filenames) => {
  const wanted = new Map((filenames || []).map(n => [String(n).toLowerCase(), n]));
  const found = {};
  walkDirCollecting(dir, wanted, found);
  return found;
});

// Like walkDirCollecting, but keeps EVERY match per name instead of the first.
// The Resizer must see duplicates (collected AE projects hold copies of
// *_9x16.mp4 files) to avoid picking one at random; Autofill keeps its own walk.
function walkDirCollectingAll(dir, wanted, found) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { walkDirCollectingAll(full, wanted, found); continue; }
    const key = wanted.get(entry.name.toLowerCase());
    if (key) (found[key] = found[key] || []).push(full);
  }
}

ipcMain.handle('find-all-files', (_e, dir, filenames) => {
  const wanted = new Map((filenames || []).map(n => [String(n).toLowerCase(), n]));
  const found = {};
  walkDirCollectingAll(dir, wanted, found);
  return found;
});

// ── Video resizer ──────────────────────────────────────────────────────
// Makes the 1x1 / 4x5 / 16x9 (and custom) versions of a task's 9x16 master
// with the bundled ffmpeg, one ffmpeg per task, a few tasks at once
// (resizePlan.resizeConcurrency). Compress runs one task at a time: it gained
// nothing from running side by side. No Airtable writes: Autofill
// stays the way to fill the fields from the files this produces.

function resizeBinary(name) {
  return resolveBinary(name, { isPackaged: app.isPackaged, resourcesPath: process.resourcesPath, appDir: __dirname });
}

function existingResizeVideos(task, targets) {
  const dir = path.dirname(task.source);
  return targets.filter(t => fs.existsSync(path.join(dir, resizePlan.resizeOutputName(task.base, t))));
}

function notNineBySixteen(info) {
  return resizePlan.isNineBySixteen(info.width, info.height)
    ? null : `source is ${info.width}×${info.height}, not 9:16`;
}

// For the dialog's task list: source size, and which resizes already exist for
// the sizes currently ticked. tasks: [{ id, base, source }].
ipcMain.handle('resize-inspect', async (_e, tasks, keys) => {
  const targets = resizePlan.resolveTargets(keys);
  const ffprobe = resizeBinary('ffprobe');
  const out = [];
  for (const task of tasks || []) {
    try {
      const info = await probeVideo(ffprobe, task.source);
      out.push({
        id: task.id, width: info.width, height: info.height, duration: info.duration,
        error: notNineBySixteen(info),
        existing: existingResizeVideos(task, targets).map(t => t.key),
      });
    } catch (err) {
      log(`resize-inspect: ${path.basename(task.source)} FAILED — ${err.message}`);
      out.push({ id: task.id, error: err.message });
    }
  }
  return out;
});

// { cancelled, jobs } while a Resize or Compress batch runs; jobs holds every
// running ffmpeg job (renderPlan / compressVideo), so Cancel and quit reach all.
let activeResize = null;

// Runs a job of renderPlan / compressVideo as part of `run`, so a Cancel or a
// quit while it runs reaches it.
async function runJob(run, job) {
  run.jobs.add(job);
  try { return await job.finished; } finally { run.jobs.delete(job); }
}

// A task's delivered videos next to its 9x16 master (the master included).
function listTaskVideos(task) {
  const dir = path.dirname(task.source);
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names
    .filter(name => resizePlan.isTaskVideoName(task.base, name))
    .sort()
    .map(name => {
      const full = path.join(dir, name);
      return { name, path: full, bytes: fs.statSync(full).size };
    });
}

// "<base>_1x1.mp4" → "1x1", for progress and log lines.
function videoLabel(task, file) {
  return path.basename(file).slice(task.base.length + 1).replace(/\.mp4$/i, '');
}

// Compresses, one after another, every file of `files` that is over the 32 MB
// limit. Returns what was compressed; a failure fails the task.
async function compressOverLimit(run, task, files, send, ffmpeg, ffprobe) {
  const over = files.filter(f => fs.existsSync(f) && resizePlan.isOverDeliveryLimit(fs.statSync(f).size));
  const compressed = [];
  for (const [i, file] of over.entries()) {
    if (run.cancelled) throw Object.assign(new Error('Cancelled'), { cancelled: true });
    const label = videoLabel(task, file);
    send({ id: task.id, state: 'compressing', label, fraction: i / over.length });
    let lastSent = 0;
    const job = compressVideo(ffmpeg, ffprobe, file, fraction => {
      const now = Date.now();
      if (now - lastSent < 250) return;
      lastSent = now;
      send({ id: task.id, state: 'compressing', label, fraction: (i + fraction) / over.length });
    });
    try {
      const r = await runJob(run, job);
      log(`compress: ${path.basename(file)} ${resizePlan.formatMB(r.before)} → ${resizePlan.formatMB(r.after)}`
        + ` at ${(r.bitrate / 1e6).toFixed(2)} Mbps${r.attempts > 1 ? ` (${r.attempts} attempts)` : ''}`);
      compressed.push({ label, before: r.before, after: r.after });
    } catch (err) {
      if (!err.cancelled) err.message = `${label}: ${err.message}`;
      throw err;
    }
  }
  return compressed;
}

function quoteArg(a) {
  return /[\s'"()[\];]/.test(a) ? JSON.stringify(a) : a;
}

ipcMain.handle('resize-render', async (event, { tasks, keys, previews, sides, fitLimit = true }) => {
  if (activeResize) throw new Error('A resize is already running');
  const targets = resizePlan.resolveTargets(keys);
  if (!targets.length) throw new Error('No sizes chosen');
  const ffmpeg = resizeBinary('ffmpeg');
  const ffprobe = resizeBinary('ffprobe');
  const send = payload => { if (!event.sender.isDestroyed()) event.sender.send('resize-progress', payload); };

  // Asked once for the whole batch, about videos only. "Skip existing" renders
  // only the sizes that are missing (a hand-made 16x9 stays, and adding one new
  // size re-renders just that one); its PNG previews are left alone too.
  // "Don't render" (also Esc) cancels the whole run.
  let skipExisting = false;
  const existing = (tasks || []).flatMap(task =>
    existingResizeVideos(task, targets).map(t => resizePlan.resizeOutputName(task.base, t)));
  if (existing.length) {
    const shown = existing.slice(0, 6).join('\n') + (existing.length > 6 ? `\n… and ${existing.length - 6} more` : '');
    const { response } = await dialog.showMessageBox(BrowserWindow.fromWebContents(event.sender), {
      type: 'warning',
      message: existing.length === 1 ? 'This resized video already exists' : `${existing.length} resized videos already exist`,
      detail: shown,
      buttons: ['Skip existing', 'Overwrite', "Don't render"],
      defaultId: 0,
      cancelId: 2,
    });
    if (response === 2) {
      log(`resize: declined to overwrite ${existing.length} existing video(s)`);
      return { declined: true };
    }
    skipExisting = response === 0;
    log(`resize: ${existing.length} existing video(s) → ${skipExisting ? 'skip' : 'overwrite'}`);
  }

  const atOnce = resizePlan.resizeConcurrency(loadSettingsFile().resizeConcurrency, os.cpus().length, os.totalmem());
  log(`resize: batch of ${tasks.length} task(s), ${atOnce} at once, sizes ${targets.map(t => t.key).join(', ')}${previews ? ' + previews' : ''}, ffmpeg=${ffmpeg}`);
  const run = { cancelled: false, jobs: new Set() };
  activeResize = run;
  const results = [];
  const finish = (id, state, extra = {}) => {
    send({ id, state, ...extra });
    results.push({ id, state, ...extra });
  };
  // One task: render the sizes, then fit them (and the master) under 32 MB.
  // Never throws: each outcome becomes the task's result.
  const resizeTask = async task => {
    if (run.cancelled) { finish(task.id, 'cancelled'); return; }
    const t0 = Date.now();
    send({ id: task.id, state: 'rendering', fraction: 0 });
    try {
      const info = await probeVideo(ffprobe, task.source);
      const bad = notNineBySixteen(info);
      if (bad) throw new Error(bad);
      if (run.cancelled) throw Object.assign(new Error('Cancelled'), { cancelled: true });
      const dir = path.dirname(task.source);
      // Checked here, right before the run, not when the dialog opened.
      const sourcePreview = !!previews && !fs.existsSync(path.join(dir, resizePlan.sourcePreviewName(task.base)));
      const kept = skipExisting ? existingResizeVideos(task, targets) : [];
      const todo = targets.filter(t => !kept.includes(t));
      let videos = [];
      if (todo.length) {
        const plan = resizePlan.buildResizePlan({
          source: task.source, dir, base: task.base, info, targets: todo, previews: !!previews, sourcePreview,
          platform: process.platform, sep: path.sep, sides, fitLimit,
        });
        log(`resize: ${task.base} ${info.codec} ${info.width}x${info.height} ${info.duration.toFixed(2)}s → ${todo.map(t => t.key).join(', ')}`
          + `${kept.length ? ` (kept ${kept.map(t => t.key).join(', ')})` : ''}, encoders ${plan.encoders.join(', ')}`);
        log(`resize: ffmpeg ${plan.args.map(quoteArg).join(' ')}`);
        let lastSent = 0;
        await runJob(run, renderPlan(ffmpeg, plan, info.duration, fraction => {
          const now = Date.now();
          if (now - lastSent < 250) return;
          lastSent = now;
          send({ id: task.id, state: 'rendering', fraction });
        }));
        videos = plan.videos;
        log(`resize: ${task.base} rendered in ${((Date.now() - t0) / 1000).toFixed(1)}s (${plan.outputs.length} file(s))`);
      } else {
        log(`resize: ${task.base} every chosen size exists, kept them`);
      }
      // The resizes are encoded under the limit already; this catches an
      // encoder overshoot, and the master itself (compressed only now, after
      // the resizes were made from it at full quality). Off when the user
      // unticked "Fit under 32 MB".
      const compressed = fitLimit
        ? await compressOverLimit(run, task, [...videos, task.source], send, ffmpeg, ffprobe) : [];
      const seconds = (Date.now() - t0) / 1000;
      log(`resize: ${task.base} done in ${seconds.toFixed(1)}s`);
      finish(task.id, 'done', { seconds, fraction: 1, compressed, kept: kept.map(t => t.key) });
    } catch (err) {
      if (err.cancelled) {
        log(`resize: ${task.base} cancelled`);
        finish(task.id, 'cancelled');
      } else {
        const tail = (err.stderr || '').trim().split('\n').slice(-8).join(' | ');
        log(`resize: ${task.base} FAILED after ${((Date.now() - t0) / 1000).toFixed(1)}s — ${err.message}${tail ? ` — stderr: ${tail}` : ''}`);
        finish(task.id, 'failed', { error: err.message });
      }
    }
  };
  const tBatch = Date.now();
  try {
    await resizePlan.runPool(tasks, atOnce, resizeTask);
  } finally {
    activeResize = null;
  }
  log(`resize: batch finished in ${((Date.now() - tBatch) / 1000).toFixed(1)}s`);
  return { results };
});

// For the Compress dialog: each task's videos and which are over the limit.
// tasks: [{ id, base, source }].
ipcMain.handle('compress-inspect', (_e, tasks) => (tasks || []).map(task => {
  const videos = listTaskVideos(task);
  return {
    id: task.id,
    count: videos.length,
    over: videos.filter(v => resizePlan.isOverDeliveryLimit(v.bytes)).map(v => ({ label: videoLabel(task, v.name), bytes: v.bytes })),
  };
}));

ipcMain.handle('compress-render', async (event, { tasks }) => {
  if (activeResize) throw new Error('A resize or compress is already running');
  const ffmpeg = resizeBinary('ffmpeg');
  const ffprobe = resizeBinary('ffprobe');
  const send = payload => { if (!event.sender.isDestroyed()) event.sender.send('resize-progress', payload); };
  log(`compress: batch of ${tasks.length} task(s), ffmpeg=${ffmpeg}`);
  const run = { cancelled: false, jobs: new Set() };
  activeResize = run;
  const results = [];
  const finish = (id, state, extra = {}) => {
    send({ id, state, ...extra });
    results.push({ id, state, ...extra });
  };
  try {
    for (const task of tasks) {
      if (run.cancelled) { finish(task.id, 'cancelled'); continue; }
      const t0 = Date.now();
      try {
        const compressed = await compressOverLimit(run, task, listTaskVideos(task).map(v => v.path), send, ffmpeg, ffprobe);
        const seconds = (Date.now() - t0) / 1000;
        log(`compress: ${task.base} done in ${seconds.toFixed(1)}s, ${compressed.length} file(s)`);
        finish(task.id, 'done', { seconds, fraction: 1, compressed });
      } catch (err) {
        if (err.cancelled) {
          log(`compress: ${task.base} cancelled`);
          finish(task.id, 'cancelled');
        } else {
          const tail = (err.stderr || '').trim().split('\n').slice(-8).join(' | ');
          log(`compress: ${task.base} FAILED — ${err.message}${tail ? ` — stderr: ${tail}` : ''}`);
          finish(task.id, 'failed', { error: err.message });
        }
      }
    }
  } finally {
    activeResize = null;
  }
  return { results };
});

ipcMain.handle('resize-cancel', () => {
  if (!activeResize) return false;
  activeResize.cancelled = true;
  activeResize.jobs.forEach(job => job.cancel());
  log(`resize: cancel requested (${activeResize.jobs.size} running)`);
  return true;
});

// Quitting mid-render must not leave a .resizing temp (or a running ffmpeg) behind.
app.on('before-quit', () => {
  if (activeResize) activeResize.jobs.forEach(job => job.kill());
});

// Finds a directory whose basename EXACTLY equals `name`, anywhere under `dir`.
// Exact match only: delivering into a similarly-named folder would put one
// task's files under another task's name.
function findDirByExactName(dir, name) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const full = path.join(dir, entry.name);
    if (entry.name === name) return full;
    const nested = findDirByExactName(full, name);
    if (nested) return nested;
  }
  return null;
}



// Opens a task's folder: the folder named exactly after the task, else the
// folder holding its <base>_9x16.mp4. Returns what was opened, or null.
ipcMain.handle('open-task-folder', (_e, dir, taskName, base) => {
  if (!dir) return null;
  const folder = findDirByExactName(dir, taskName);
  if (folder) { shell.openPath(folder); return folder; }
  const wanted = `${base}_9x16.mp4`;
  const found = {};
  walkDirCollectingAll(dir, new Map([[wanted.toLowerCase(), wanted]]), found);
  const file = (found[wanted] || [])[0];
  if (file) { shell.showItemInFolder(file); return path.dirname(file); }
  return null;
});

// One walk of the working directory for the step bar, Ready column and side
// panel: every "<name>_<ratio|WxH>.(mp4|png|jpg|jpeg)" with its size, as
// [lowercased name, bytes, path]. Folders AE collects footage into are walked
// too; the renderer keeps the first hit per name.
// Task files end in "_<ratio>.<ext>"; "_9x16_1.mp4" (After Effects' repeat
// render when the master exists) is indexed too, for the duplicate warning.
const TASK_FILE_RE = /_\d+(?:\.\d+)?x\d+(?:_\d+)?\.(mp4|png|jpe?g)$/i;
ipcMain.handle('index-task-files', (_e, dir) => {
  const t0 = Date.now();
  const out = [];
  const walk = d => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!TASK_FILE_RE.test(entry.name)) continue;
      try {
        const st = fs.statSync(full);
        out.push([entry.name.toLowerCase(), st.size, full, st.mtimeMs]);
      } catch {}
    }
  };
  if (dir) walk(dir);
  log(`index-task-files: ${out.length} file(s) in ${Date.now() - t0}ms`);
  return out;
});

// Makes a repeat render ("X_9x16_1.mp4") the master ("X_9x16.mp4") in the same
// folder. One rename over the old master, never delete-then-rename, so a crash
// cannot lose both. The old master is replaced, like Compress does.
ipcMain.handle('promote-repeat-render', (_e, repeatPath) => {
  if (typeof repeatPath !== 'string' || !fs.existsSync(repeatPath)) throw new Error('The repeat render is gone');
  const name = path.basename(repeatPath);
  const m = /^(.+_\d+(?:\.\d+)?x\d+)_\d+(\.mp4)$/i.exec(name);
  if (!m) throw new Error(`Not a repeat render: ${name}`);
  const target = path.join(path.dirname(repeatPath), m[1] + m[2]);
  fs.renameSync(repeatPath, target);
  log(`promote-repeat-render: ${name} -> ${path.basename(target)} in ${path.dirname(repeatPath)}`);
  return target;
});

ipcMain.handle('reveal-file', (_e, filePath) => {
  if (typeof filePath === 'string' && fs.existsSync(filePath)) shell.showItemInFolder(filePath);
});

// For the Autofill approval modal — lets it show a thumbnail before upload.
ipcMain.handle('read-image-data-url', (_e, filePath) => {
  const ext = path.extname(filePath).toLowerCase();
  const contentType = IMAGE_CONTENT_TYPES[ext];
  if (!contentType) throw new Error(`Not a supported image file: ${ext}`);
  const buf = fs.readFileSync(filePath);
  return `data:${contentType};base64,${buf.toString('base64')}`;
});

ipcMain.handle('get-video-duration', (_e, filePath) => {
  try { return getMp4DurationSeconds(filePath); }
  catch (err) { throw new Error(err.message); }
});

ipcMain.handle('get-file-dimensions', (_e, filePath) => {
  try { return getFileDimensions(filePath); }
  catch (err) { throw new Error(err.message); }
});

// Corrects an image in place: crop to the exact aspect ratio, then downscale to
// the canonical delivery size (1080x1920 / 1920x1080 / 1080x1080). Either step may be
// absent. Uses Electron's own nativeImage, so no image dependency is added.
//
// The file is re-measured after writing: a correction that silently produced
// the wrong size would ship a distorted or off-spec creative, which is the very
// thing this exists to prevent. PNG re-encodes losslessly; JPEG is written back
// at quality 95.
ipcMain.handle('normalize-image', (_e, filePath, plan) => {
  const ext = path.extname(filePath).toLowerCase();
  if (!IMAGE_EXTS.has(ext)) throw new Error(`Not an image: ${ext}`);
  if (!fs.existsSync(filePath)) throw new Error(`No such file: ${filePath}`);
  const crop = plan && plan.crop;
  const resize = plan && plan.resize;
  if (!crop && !resize) throw new Error('Nothing to do');

  const before = getImageDimensions(filePath);
  let img = nativeImage.createFromPath(filePath);
  if (img.isEmpty()) throw new Error('Could not decode the image');
  let w = before.width;
  let h = before.height;

  if (crop) {
    if (crop.x < 0 || crop.y < 0 || crop.x + crop.width > w || crop.y + crop.height > h) {
      throw new Error(`Crop ${crop.width}x${crop.height}+${crop.x}+${crop.y} does not fit in ${w}x${h}`);
    }
    img = img.crop({ x: crop.x, y: crop.y, width: crop.width, height: crop.height });
    w = crop.width;
    h = crop.height;
  }

  if (resize) {
    // Scales either way: the delivery spec is a fixed size, and frames below it
    // (768x1365 from Higgsfield) must be brought up to it. The ratio is already
    // exact at this point, so the scale is uniform — nothing is stretched.
    img = img.resize({ width: resize.width, height: resize.height, quality: 'best' });
    w = resize.width;
    h = resize.height;
  }

  const out = (ext === '.jpg' || ext === '.jpeg') ? img.toJPEG(95) : img.toPNG();
  if (!out || !out.length) throw new Error('Re-encoding produced no data');
  fs.writeFileSync(filePath, out);

  const after = getImageDimensions(filePath);
  if (after.width !== w || after.height !== h) {
    throw new Error(`Wrote ${after.width}x${after.height}, expected ${w}x${h}`);
  }
  log(`normalize-image: ${path.basename(filePath)} ${before.width}x${before.height} -> ${after.width}x${after.height}`
    + `${crop ? ' (cropped)' : ''}${resize ? ' (scaled)' : ''}`);
  return { before, after };
});

ipcMain.handle('rename-file', (_e, fromPath, toPath) => {
  if (fs.existsSync(toPath)) throw new Error(`Already exists: ${path.basename(toPath)}`);
  fs.mkdirSync(path.dirname(toPath), { recursive: true });
  fs.renameSync(fromPath, toPath);
  return true;
});
