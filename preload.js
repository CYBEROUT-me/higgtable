const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('airtable', {
  getBases: () => ipcRenderer.invoke('get-bases'),
  getTables: (baseId) => ipcRenderer.invoke('get-tables', baseId),
  getRecords: (baseId, tableId, requestId, modifiedAfter) =>
    ipcRenderer.invoke('get-records', baseId, tableId, requestId, modifiedAfter),
  getRecordsById: (baseId, tableId, ids) => ipcRenderer.invoke('get-records-by-id', baseId, tableId, ids),
  refreshReferenceTables: (baseId, force) => ipcRenderer.invoke('reference-refresh', baseId, force),
  onRecordsProgress: (callback) => {
    const listener = (_e, payload) => callback(payload);
    ipcRenderer.on('records-progress', listener);
    return () => ipcRenderer.removeListener('records-progress', listener);
  },
  uploadAttachment: (baseId, recordId, fieldName, filePath) =>
    ipcRenderer.invoke('upload-attachment', baseId, recordId, fieldName, filePath),
  updateRecord: (baseId, tableId, recordId, fields) =>
    ipcRenderer.invoke('update-record', baseId, tableId, recordId, fields),
  updateRecords: (baseId, tableId, records) =>
    ipcRenderer.invoke('update-records', baseId, tableId, records),
});

contextBridge.exposeInMainWorld('app', {
  getSettings:       ()            => ipcRenderer.invoke('get-settings'),
  saveSettings:      (data)        => ipcRenderer.invoke('save-settings', data),
  hasApiKey:         ()            => ipcRenderer.invoke('has-api-key'),
  openFileDialog:    ()            => ipcRenderer.invoke('open-file-dialog'),
  pickDirectory:     ()            => ipcRenderer.invoke('pick-directory'),
  findAssetFiles:    (dir, names)  => ipcRenderer.invoke('find-asset-files', dir, names),
  readImageDataUrl:  (p)           => ipcRenderer.invoke('read-image-data-url', p),
  getVideoDuration:  (p)           => ipcRenderer.invoke('get-video-duration', p),
  getFileDimensions: (p)           => ipcRenderer.invoke('get-file-dimensions', p),
  renameFile:        (from, to)    => ipcRenderer.invoke('rename-file', from, to),
  log:               (msg)         => ipcRenderer.invoke('log', msg),
  readRecordsCache:  (key)         => ipcRenderer.invoke('records-cache-read', key),
  writeRecordsCache: (key, data)   => ipcRenderer.invoke('records-cache-write', key, data),
  touchRecordsCache: (key, syncedAt, tableName) => ipcRenderer.invoke('records-cache-touch', key, syncedAt, tableName),
  readReferenceCache: (kinds)      => ipcRenderer.invoke('reference-cache-read', kinds),
  claudeStatus:      ()            => ipcRenderer.invoke('claude-status'),
  claudeConnect:     (designer)    => ipcRenderer.invoke('claude-connect', designer),
  claudeDisconnect:  ()            => ipcRenderer.invoke('claude-disconnect'),
  claudeCodeCommand: ()            => ipcRenderer.invoke('claude-code-command'),
  getLogPath:        ()            => ipcRenderer.invoke('get-log-path'),
  openExternal:      (url)         => ipcRenderer.invoke('open-external', url),
  copyToClipboard:   (text)        => ipcRenderer.invoke('copy-to-clipboard', text),
  normalizeImage:    (p, plan)     => ipcRenderer.invoke('normalize-image', p, plan),
  findAllFiles:      (dir, names)  => ipcRenderer.invoke('find-all-files', dir, names),
  openTaskFolder:    (dir, name, base) => ipcRenderer.invoke('open-task-folder', dir, name, base),
  revealFile:        (p)           => ipcRenderer.invoke('reveal-file', p),
  indexTaskFiles:    (dir)         => ipcRenderer.invoke('index-task-files', dir),
  promoteRepeatRender: (p)         => ipcRenderer.invoke('promote-repeat-render', p),
  driveFindTaskFolders: (names, months) => ipcRenderer.invoke('drive-find-task-folders', names, months),
  driveCheck:        ()            => ipcRenderer.invoke('drive-check'),
  driveStatus:       ()            => ipcRenderer.invoke('drive-status'),
  driveConnect:      ()            => ipcRenderer.invoke('drive-connect'),
  resizeInspect:     (tasks, keys) => ipcRenderer.invoke('resize-inspect', tasks, keys),
  resizeRender:      (job)         => ipcRenderer.invoke('resize-render', job),
  resizeCancel:      ()            => ipcRenderer.invoke('resize-cancel'),
  compressInspect:   (tasks)       => ipcRenderer.invoke('compress-inspect', tasks),
  compressRender:    (job)         => ipcRenderer.invoke('compress-render', job),
  onResizeProgress:  (callback)    => {
    const listener = (_e, payload) => callback(payload);
    ipcRenderer.on('resize-progress', listener);
    return () => ipcRenderer.removeListener('resize-progress', listener);
  },
});
