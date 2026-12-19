const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('codexDesktop', {
  isElectron: true,
  platform: process.platform,
  versions: {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
  },
  request: (method, params) => ipcRenderer.invoke('app-server:request', { method, params }),
  onEvent: (callback) => {
    const handler = (_event, frame) => callback(frame);
    ipcRenderer.on('app-server:event', handler);
    return () => ipcRenderer.removeListener('app-server:event', handler);
  },
  mcp: {
    list: () => ipcRenderer.invoke('mcp:list'),
    add: (input) => ipcRenderer.invoke('mcp:add', input),
    remove: (id) => ipcRenderer.invoke('mcp:remove', id),
    toggle: (id, enabled) => ipcRenderer.invoke('mcp:toggle', { id, enabled }),
    connect: (id) => ipcRenderer.invoke('mcp:connect', id),
    probe: (input) => ipcRenderer.invoke('mcp:probe', input),
  },
  threads: {
    pin: (threadId, pinned) => ipcRenderer.invoke('thread/pin', { threadId, pinned }),
    rename: (threadId, title) => ipcRenderer.invoke('thread/rename', { threadId, title }),
    remove: (threadIds) => ipcRenderer.invoke('thread/delete', { threadIds }),
    move: (threadId, beforeId) => ipcRenderer.invoke('thread/move', { threadId, beforeId }),
  },
  plugins: {
    list: () => ipcRenderer.invoke('plugins:list'),
    toggle: (id, enabled) => ipcRenderer.invoke('plugins:toggle', { id, enabled }),
    connect: (id) => ipcRenderer.invoke('plugins:connect', id),
  },
  browser: {
    list: () => ipcRenderer.invoke('browser/session/list'),
    create: (payload) => ipcRenderer.invoke('browser/session/create', payload),
    close: (id) => ipcRenderer.invoke('browser/session/close', id),
    activate: (id) => ipcRenderer.invoke('browser/session/activate', id),
    ensure: () => ipcRenderer.invoke('browser/session/ensure'),
    sync: (payload) => ipcRenderer.invoke('browser/session/sync', payload),
  },
  shell: {
    openExternal: (url) => ipcRenderer.invoke('shell:open-external', url),
  },
  approval: {
    respond: (id, verdict) => ipcRenderer.invoke('approval:respond', { id, verdict }),
  },
  review: {
    list: () => ipcRenderer.invoke('review:list'),
    decide: (id, decisions) => ipcRenderer.invoke('review:decide', { id, decisions }),
    rollback: (id) => ipcRenderer.invoke('review:rollback', id),
    acceptAll: (id) => ipcRenderer.invoke('review:accept-all', id),
  },
  terminal: {
    run: (threadId, command) => ipcRenderer.invoke('terminal:run', { threadId, command }),
    reset: (threadId) => ipcRenderer.invoke('terminal:reset', { threadId }),
  },
  workspace: {
    pick: (threadId) => ipcRenderer.invoke('workspace:pick', { threadId }),
    set: (threadId, path) => ipcRenderer.invoke('workspace:set', { threadId, path }),
    thread: (threadId) => ipcRenderer.invoke('workspace:thread', { threadId }),
    tree: (threadId) => ipcRenderer.invoke('workspace:tree', { threadId }),
    files: (threadId) => ipcRenderer.invoke('workspace:files', { threadId }),
    read: (threadId, path) => ipcRenderer.invoke('workspace:read', { threadId, path }),
  },
  model: {
    state: () => ipcRenderer.invoke('model:state'),
    save: (patch) => ipcRenderer.invoke('model:save', patch),
    test: (payload) => ipcRenderer.invoke('model:test', payload),
    list: (override) => ipcRenderer.invoke('model:list', override),
    addSaved: (entry) => ipcRenderer.invoke('model:add', entry),
    selectSaved: (payload) => ipcRenderer.invoke('model:select', payload),
    removeSaved: (payload) => ipcRenderer.invoke('model:remove-saved', payload),
    discover: (override) => ipcRenderer.invoke('model:discover', override),
    setVisibility: (input) => ipcRenderer.invoke('model:visibility', input),
    clearKey: (payload) => ipcRenderer.invoke('model:clear', payload),
    saveProvider: (payload) => ipcRenderer.invoke('model:provider-save', payload),
    removeProvider: (id) => ipcRenderer.invoke('model:provider-remove', { id }),
    selectProvider: (id) => ipcRenderer.invoke('model:provider-select', { id }),
  },
  window: {
    state: () => ipcRenderer.invoke('window:state'),
    setAlwaysOnTop: (value) => ipcRenderer.invoke('window:always-on-top', value),
    setFloating: (value) => ipcRenderer.invoke('window:floating', value),
    minimize: () => ipcRenderer.invoke('window:minimize'),
    toggleMaximize: () => ipcRenderer.invoke('window:toggle-maximize'),
    close: () => ipcRenderer.invoke('window:close'),
  },
});
