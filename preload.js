const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('soundboardAPI', {
  // Initialisation & Configuration
  initData: () => ipcRenderer.invoke('app:init-data'),
  saveConfig: (config) => ipcRenderer.invoke('config:save', config),

  // Pont Audio OS CoreAudio & Auto-Injection
  toggleGameInjection: (enable, preferredPhysicalMicId, injectionMode) =>
    ipcRenderer.invoke('bridge:toggle-injection', enable, preferredPhysicalMicId, injectionMode),
  getOsEndpoints: () => ipcRenderer.invoke('bridge:get-endpoints'),
  getBridgeStatus: () => ipcRenderer.invoke('bridge:get-status'),
  getAudioHealth: () => ipcRenderer.invoke('bridge:get-audio-health'),
  enableVirtualDevice: (deviceId) => ipcRenderer.invoke('bridge:enable-virtual-device', deviceId),
  verifyNativeInjection: () => ipcRenderer.invoke('bridge:verify-native-injection'),
  sendPcmChunk: (pcm, peak) => ipcRenderer.send('bridge:pcm-chunk', { pcm, peak }),
  runDiagnostics: () => ipcRenderer.invoke('app:run-diagnostics'),

  // Vrai Moteur d'Auto-Routage Windows en C# (NativeAudioRouter.exe)
  scanRouter: () => ipcRenderer.invoke('bridge:scan-router'),
  setDefaultMic: (deviceId) => ipcRenderer.invoke('bridge:set-default-mic', deviceId),
  restoreDefaultMic: () => ipcRenderer.invoke('bridge:restore-default-mic'),

  // Capture Audio Système (Desktop Loopback)
  getDesktopSources: () => ipcRenderer.invoke('desktop:get-sources'),

  // Gestion locale des fichiers audio & pochettes images/GIFs
  readSoundBuffer: (fileName) => ipcRenderer.invoke('sound:read-buffer', fileName),
  saveSoundBuffer: (fileName, arrayBuffer) =>
    ipcRenderer.invoke('sound:save-buffer', { fileName, arrayBuffer }),
  importSoundFile: (sourceFilePath) => ipcRenderer.invoke('sound:import-file', sourceFilePath),
  importMultipleSoundFiles: (filePaths) => ipcRenderer.invoke('sound:import-multiple', filePaths),
  deleteSoundFile: (fileName) => ipcRenderer.invoke('sound:delete-file', fileName),
  importPadImage: (sourceFilePath) => ipcRenderer.invoke('image:import-file', sourceFilePath),
  savePadImageBuffer: (fileName, arrayBuffer) =>
    ipcRenderer.invoke('image:save-buffer', { fileName, arrayBuffer }),
  scanOrphanFiles: () => ipcRenderer.invoke('storage:scan-orphans'),
  purgeOrphanFiles: () => ipcRenderer.invoke('storage:purge-orphans'),

  // Résolution du chemin système d'un fichier glissé-déposé (Drag & Drop Electron 32+)
  getDroppedFilePath: (file) => {
    try {
      if (webUtils && typeof webUtils.getPathForFile === 'function') {
        return webUtils.getPathForFile(file);
      }
      return file && file.path ? file.path : '';
    } catch (e) {
      return file && file.path ? file.path : '';
    }
  },

  // Export / Import de Packs complets (.sbpack)
  exportPack: (options) => ipcRenderer.invoke('pack:export', options),
  importPack: () => ipcRenderer.invoke('pack:import'),

  // Fenêtre Frameless, Mode Overlay, OSD & System Tray
  toggleOverlayMode: (enable) => ipcRenderer.invoke('window:toggle-overlay', enable),
  setWindowOpacity: (opacity) => ipcRenderer.invoke('window:set-opacity', opacity),
  minimizeToTray: () => ipcRenderer.invoke('window:minimize-to-tray'),
  windowMinimize: () => ipcRenderer.invoke('window:minimize'),
  windowMaximizeToggle: () => ipcRenderer.invoke('window:maximize-toggle'),
  windowClose: () => ipcRenderer.invoke('window:close'),
  notifyOsd: (payload) => ipcRenderer.send('osd:notify', payload),
  setShortcutCaptureMode: (enabled) => ipcRenderer.invoke('shortcut:set-capture-mode', enabled),
  triggerLocalShortcut: (accelerator, type = 'keydown') =>
    ipcRenderer.send('shortcut:local-dom', { accelerator, type }),
  testShortcutRegister: (acc) => ipcRenderer.invoke('shortcut:test-register', acc),

  // Stream Deck Mobile Wi-Fi Local (QR Code + WebSocket)
  getMobileDeckStatus: () => ipcRenderer.invoke('mobile:get-status'),
  toggleMobileDeckServer: (enable, preferredIp) =>
    ipcRenderer.invoke('mobile:toggle-server', enable, preferredIp),
  regenerateMobileDeckToken: (preferredIp) =>
    ipcRenderer.invoke('mobile:regenerate-token', preferredIp),
  setMobileDeckIp: (preferredIp) => ipcRenderer.invoke('mobile:set-ip', preferredIp),
  syncMobileDeckState: (snapshot) => ipcRenderer.send('mobile:sync-state', snapshot),

  // Auto-Updater GitHub Releases (electron-updater)
  getUpdaterStatus: () => ipcRenderer.invoke('updater:get-status'),
  checkForUpdates: () => ipcRenderer.invoke('updater:check'),
  installUpdateNow: () => ipcRenderer.invoke('updater:install-now'),

  // Écouteurs d'événements temps réel (Raccourcis globaux, Hook DirectX/Vulkan, Mode Performance)
  onPadShortcut: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('shortcut:pad', handler);
    return () => ipcRenderer.removeListener('shortcut:pad', handler);
  },
  onPanicShortcut: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('shortcut:panic', handler);
    return () => ipcRenderer.removeListener('shortcut:panic', handler);
  },
  onVoiceFxShortcut: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('shortcut:toggle-voice-fx', handler);
    return () => ipcRenderer.removeListener('shortcut:toggle-voice-fx', handler);
  },
  onCapturedRawShortcut: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('shortcut:captured-raw', handler);
    return () => ipcRenderer.removeListener('shortcut:captured-raw', handler);
  },
  onLowResourceMode: (callback) => {
    const handler = (_event, isLowResource) => callback(isLowResource);
    ipcRenderer.on('window:low-resource-mode', handler);
    return () => ipcRenderer.removeListener('window:low-resource-mode', handler);
  },
  onOverlayChanged: (callback) => {
    const handler = (_event, isOverlay) => callback(isOverlay);
    ipcRenderer.on('window:overlay-changed', handler);
    return () => ipcRenderer.removeListener('window:overlay-changed', handler);
  },
  onWindowMaximizedChanged: (callback) => {
    const handler = (_event, isMax) => callback(isMax);
    ipcRenderer.on('window:maximized-changed', handler);
    return () => ipcRenderer.removeListener('window:maximized-changed', handler);
  },
  onBridgeStatusChanged: (callback) => {
    const handler = (_event, status) => callback(status);
    ipcRenderer.on('bridge:status-changed', handler);
    return () => ipcRenderer.removeListener('bridge:status-changed', handler);
  },
  onMobileRemoteAction: (callback) => {
    const handler = (_event, action) => callback(action);
    ipcRenderer.on('mobile:remote-action', handler);
    return () => ipcRenderer.removeListener('mobile:remote-action', handler);
  },
  onMobileStatusChanged: (callback) => {
    const handler = (_event, info) => callback(info);
    ipcRenderer.on('mobile:status-changed', handler);
    return () => ipcRenderer.removeListener('mobile:status-changed', handler);
  },
  onUpdaterStatusChanged: (callback) => {
    const handler = (_event, status) => callback(status);
    ipcRenderer.on('updater:status-changed', handler);
    return () => ipcRenderer.removeListener('updater:status-changed', handler);
  }
});
