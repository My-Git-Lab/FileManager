const { contextBridge, ipcRenderer } = require('electron');

// 只暴露当前界面实际使用的接口，缩小渲染进程可调用面。
// 主进程保留的 v0.1 底层文件操作接口（如搜索、整理、批量重命名）暂未接入界面，
// 后续需要时在下方补回对应桥接即可，无需改动主进程。
contextBridge.exposeInMainWorld('api', {
  list: (dir) => ipcRenderer.invoke('fs:list', dir),
  trash: (paths) => ipcRenderer.invoke('fs:trash', { paths }),
  open: (p) => ipcRenderer.invoke('fs:open', p),
  showInFolder: (p) => ipcRenderer.invoke('fs:showInFolder', p),
  homeDirs: () => ipcRenderer.invoke('sys:homeDirs'),
  pickFolder: () => ipcRenderer.invoke('dialog:pickFolder'),
  pickFolders: () => ipcRenderer.invoke('dialog:pickFolders'),
  pickFiles: () => ipcRenderer.invoke('dialog:pickFiles'),
  pickArchive: () => ipcRenderer.invoke('dialog:pickArchive'),
  readText: (p) => ipcRenderer.invoke('fs:readText', p),
  detail: (p) => ipcRenderer.invoke('fs:detail', p),
  libScan: (root) => ipcRenderer.invoke('lib:scan', root),
  libInspect: (root, taskId) => ipcRenderer.invoke('lib:inspect', { root, taskId }),
  libList: () => ipcRenderer.invoke('lib:list'),
  libCreate: (parentPath, name) => ipcRenderer.invoke('lib:create', { parentPath, name }),
  libMigrate: (oldPath, newParent, asZip, splitSize, taskId) => ipcRenderer.invoke('lib:migrate', { oldPath, newParent, asZip, splitSize, taskId }),
  libImportArchive: (zipPath, parentPath, taskId) => ipcRenderer.invoke('lib:importArchive', { zipPath, parentPath, taskId }),
  libRemove: (libPath) => ipcRenderer.invoke('lib:remove', libPath),
  libTrash: (libPath) => ipcRenderer.invoke('lib:trash', libPath),
  libRelocate: (oldPath, newPath) => ipcRenderer.invoke('lib:relocate', { oldPath, newPath }),
  libRename: (kind, target, newName) => ipcRenderer.invoke('lib:rename', { kind, target, newName }),
  libMove: (target, destDir) => ipcRenderer.invoke('lib:move', { target, destDir }),
  libCreateCategory: (root, name) => ipcRenderer.invoke('lib:createCategory', { root, name }),
  libCreateGroup: (root, categoryName, groupName) =>
    ipcRenderer.invoke('lib:createGroup', { root, categoryName, groupName }),
  libAddFiles: (groupPath, files, taskId) => ipcRenderer.invoke('lib:addFiles', { groupPath, files, taskId }),
  libSetMeta: (root, rel, level, patch) =>
    ipcRenderer.invoke('lib:setMeta', { root, rel, level, patch }),
  libTagBanks: () => ipcRenderer.invoke('lib:tagBanks'),
  libAuthorBanks: () => ipcRenderer.invoke('lib:authorBanks'),
  libTagWall: () => ipcRenderer.invoke('lib:tagWall'),
  libAuthorWall: () => ipcRenderer.invoke('lib:authorWall'),
  libSearchTag: (tag) => ipcRenderer.invoke('lib:searchTag', { tag }),
  libSearchAuthor: (author) => ipcRenderer.invoke('lib:searchAuthor', { author }),
  libSearchAdvanced: (payload) => ipcRenderer.invoke('lib:searchAdvanced', payload),
  libSetCover: (root, groupPath, cover) =>
    ipcRenderer.invoke('lib:setCover', { root, groupPath, cover }),
  libLocations: () => ipcRenderer.invoke('lib:locations'),
  libBatchAdd: (payload) => ipcRenderer.invoke('lib:batchAdd', payload),
  libBatchAddGroups: (payload) => ipcRenderer.invoke('lib:batchAddGroups', payload),
  thumbBatch: (srcs) => ipcRenderer.invoke('thumb:batch', srcs),
  thumbStats: () => ipcRenderer.invoke('thumb:stats'),
  thumbClear: () => ipcRenderer.invoke('thumb:clear'),
  taskCancel: (id) => ipcRenderer.invoke('task:cancel', { id: String(id || '') }),
  // 固定通道的单向进度订阅：渲染层只能收到主进程推来的进度，不能监听任意频道
  onTaskProgress: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const listener = (_event, payload) => {
      if (payload && typeof payload.id === 'string') cb(payload);
    };
    ipcRenderer.on('task:progress', listener);
    return () => ipcRenderer.removeListener('task:progress', listener);
  }
});
