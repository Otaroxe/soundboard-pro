const {
  app,
  BrowserWindow,
  ipcMain,
  globalShortcut,
  desktopCapturer,
  session,
  Tray,
  Menu,
  nativeImage,
  dialog,
  screen
} = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
const { execFileSync } = require('child_process');
const { NativeAudioBridge } = require('./native-audio-bridge');
const { MobileDeckServer } = require('./mobile-deck-server');

let autoUpdater = null;
try {
  ({ autoUpdater } = require('electron-updater'));
} catch (err) {
  console.warn('[Main] electron-updater non disponible:', err.message);
}

// ============================================================================
// CHROMIUM FLAGS FOR ZERO-LATENCY AUDIO & UNINTERRUPTED IN-GAME DSP
// ============================================================================
app.commandLine.appendSwitch('no-sandbox');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('enable-experimental-web-platform-features');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('enable-features', 'AudioServiceOutOfProcess');
// Empêche le module WebRTC de Chromium de modifier le volume système du micro (AGC analogique)
app.commandLine.appendSwitch('disable-features', 'WebRtcAllowInputVolumeAdjustment');

if (process.platform === 'win32') {
  app.setAppUserModelId('com.soundboard.pro');
}

let mainWindow = null;
let osdWindow = null;
let osdHideTimer = null;
let tray = null;
let isQuitting = false;
let isOverlayMode = false;
let savedNormalBounds = null;
let isWindowHiddenOrMinimized = false;
let emergencyCleanupDone = false;
let updaterPeriodicTimer = null;

const updaterState = {
  status: 'idle',
  currentVersion: app.getVersion(),
  availableVersion: null,
  percent: 0,
  transferredBytes: 0,
  totalBytes: 0,
  error: null,
  checkedAt: null
};

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.exit(0);
} else {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
      notifyLowResourceState(false);
      updateTrayMenu();
    }
  });
}

// Portable / UserData local data directory
function resolveDataDir() {
  if (process.env.PORTABLE_EXECUTABLE_DIR) {
    return path.join(process.env.PORTABLE_EXECUTABLE_DIR, 'data');
  }
  if (app.isPackaged) {
    return path.join(app.getPath('userData'), 'data');
  }
  return path.join(__dirname, 'data');
}

const DATA_DIR = resolveDataDir();
const SOUNDS_DIR = path.join(DATA_DIR, 'sounds');
const IMAGES_DIR = path.join(DATA_DIR, 'images');
const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
const PROTECTED_STARTER_SOUNDS = new Set([
  'tactical_beep.wav',
  'flashbang_ring.wav',
  'siren_rp.wav',
  'airhorn.wav',
  'vine_boom.wav',
  'victory_fanfare.wav',
  'bruh_bass.wav',
  'cyber_drone.wav'
]);
const ALLOWED_AUDIO_EXTS = ['.wav', '.mp3', '.ogg', '.webm', '.flac', '.m4a', '.aac'];
const ALLOWED_IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.webp', '.gif'];
const mobileServer = new MobileDeckServer({ imagesDir: IMAGES_DIR, port: 38500 });

// Pont Natif C# CoreAudio Router
function resolveRouterExePath() {
  if (process.resourcesPath) {
    const resPath = path.join(process.resourcesPath, 'NativeAudioRouter.exe');
    if (fs.existsSync(resPath)) return resPath;
  }
  const unpackedPath = path.join(__dirname, 'NativeAudioRouter.exe').replace('app.asar', 'app.asar.unpacked');
  if (fs.existsSync(unpackedPath)) return unpackedPath;
  return path.join(__dirname, 'NativeAudioRouter.exe');
}

const ROUTER_CS_PATH = path.join(__dirname, 'native-audio-router.cs');
const ROUTER_EXE_PATH = resolveRouterExePath();

function ensureNativeAudioRouterCompiled() {
  if (fs.existsSync(ROUTER_EXE_PATH)) return true;
  const cscPath = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
  if (!fs.existsSync(cscPath) || !fs.existsSync(ROUTER_CS_PATH)) return false;
  try {
    execFileSync(cscPath, ['/nologo', '/optimize+', '/target:exe', `/out:${ROUTER_EXE_PATH}`, ROUTER_CS_PATH], {
      windowsHide: true,
      timeout: 15000
    });
    console.log('[NativeRouter] NativeAudioRouter.exe compilé avec succès via csc.exe.');
    return true;
  } catch (err) {
    console.error('[NativeRouter] Échec compilation NativeAudioRouter.exe:', err.message);
    return false;
  }
}

function runNativeAudioRouter(args = []) {
  ensureNativeAudioRouterCompiled();
  if (!fs.existsSync(ROUTER_EXE_PATH)) return null;
  try {
    const out = execFileSync(ROUTER_EXE_PATH, args, {
      windowsHide: true,
      timeout: 8000,
      encoding: 'utf8'
    });
    const trimmed = (out || '').trim();
    if (!trimmed) return null;
    return JSON.parse(trimmed);
  } catch (err) {
    console.warn(`[NativeRouter] Erreur exécution router (${args.join(' ')}):`, err.message);
    return null;
  }
}

const nativeBridge = new NativeAudioBridge(DATA_DIR);

// Track shortcut timestamps to avoid double-triggering between globalShortcut and WH_KEYBOARD_LL
const lastTriggerMap = new Map();
let currentConfig = null;
let shortcutCaptureMode = false;
let shortcutCaptureCooldownUntil = 0;

// ============================================================================
// PROCEDURAL WAV GENERATOR FOR BUILT-IN STARTER SOUNDS (100% AUTONOMOUS)
// ============================================================================
function createWavBufferFromSamples(samples, sampleRate = 48000) {
  const numSamples = samples.length;
  const buffer = Buffer.alloc(44 + numSamples * 2);

  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + numSamples * 2, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16); // PCM chunk size
  buffer.writeUInt16LE(1, 20);  // PCM format = 1
  buffer.writeUInt16LE(1, 22);  // Mono = 1 channel
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28); // Byte rate
  buffer.writeUInt16LE(2, 32);  // Block align
  buffer.writeUInt16LE(16, 34); // Bits per sample
  buffer.write('data', 36);
  buffer.writeUInt32LE(numSamples * 2, 40);

  for (let i = 0; i < numSamples; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    const intVal = s < 0 ? s * 0x8000 : s * 0x7FFF;
    buffer.writeInt16LE(Math.round(intVal), 44 + i * 2);
  }
  return buffer;
}

function generateBuiltInSound(type, sampleRate = 48000) {
  let duration = 1.1;
  if (type === 'airhorn') duration = 1.35;
  if (type === 'tactical_beep') duration = 0.65;
  if (type === 'victory_fanfare') duration = 1.6;
  if (type === 'siren_rp') duration = 1.8;
  if (type === 'vine_boom') duration = 1.25;
  if (type === 'bruh_bass') duration = 0.95;
  if (type === 'cyber_drone') duration = 2.4;
  if (type === 'flashbang_ring') duration = 1.5;

  const length = Math.floor(sampleRate * duration);
  const samples = new Float32Array(length);

  for (let i = 0; i < length; i++) {
    const t = i / sampleRate;
    const env = Math.min(1, t / 0.015) * Math.pow(1 - t / duration, 0.65);

    if (type === 'airhorn') {
      // Classic multi-detuned MLG horn
      const f1 = 466.16;
      const f2 = 471.0;
      const f3 = 932.32;
      const sig =
        0.45 * Math.tanh(2.5 * Math.sin(2 * Math.PI * f1 * t)) +
        0.35 * Math.tanh(2.5 * Math.sin(2 * Math.PI * f2 * t)) +
        0.25 * Math.sin(2 * Math.PI * f3 * t);
      samples[i] = sig * env * 0.85;
    } else if (type === 'tactical_beep') {
      // Double Walkie-Talkie Roger Beep
      const active = (t < 0.16 || (t >= 0.22 && t < 0.42)) ? 1 : 0;
      const freq = t < 0.2 ? 1480 : 1760;
      samples[i] = active * Math.sin(2 * Math.PI * freq * t) * 0.7;
    } else if (type === 'victory_fanfare') {
      // 4-note arcade triumph chord progression
      let freq = 523.25; // C5
      if (t >= 0.18 && t < 0.36) freq = 659.25; // E5
      else if (t >= 0.36 && t < 0.54) freq = 783.99; // G5
      else if (t >= 0.54) freq = 1046.5; // C6
      const subEnv = Math.pow(1 - (t / duration), 0.5);
      samples[i] = (
        0.5 * Math.sin(2 * Math.PI * freq * t) +
        0.25 * Math.sin(2 * Math.PI * (freq * 0.5) * t) +
        0.2 * Math.sin(2 * Math.PI * (freq * 1.5) * t)
      ) * subEnv * 0.8;
    } else if (type === 'siren_rp') {
      // Police / Emergency RP Dual-Tone Hi-Lo Siren
      const lfo = Math.sin(2 * Math.PI * 2.2 * t);
      const freq = lfo >= 0 ? 660 : 500;
      samples[i] = Math.tanh(1.8 * Math.sin(2 * Math.PI * freq * t)) * env * 0.75;
    } else if (type === 'vine_boom') {
      // Sub-bass cinematic impact boom
      const fDrop = 130 * Math.exp(-t * 4.2) + 34;
      const sub = Math.sin(2 * Math.PI * fDrop * t);
      const punch = t < 0.04 ? (Math.random() * 2 - 1) * 0.4 : 0;
      samples[i] = Math.tanh((sub * 1.6 + punch) * Math.exp(-t * 2.4)) * 0.9;
    } else if (type === 'bruh_bass') {
      // Downward synth drop
      const freq = 240 * Math.exp(-t * 2.5) + 55;
      samples[i] = Math.tanh(2.0 * Math.sin(2 * Math.PI * freq * t)) * env * 0.8;
    } else if (type === 'cyber_drone') {
      // Dark sci-fi atmospheric pad loopable
      const fade = Math.sin(Math.PI * (t / duration));
      const sig =
        0.4 * Math.sin(2 * Math.PI * 110 * t) +
        0.3 * Math.sin(2 * Math.PI * 110.8 * t) +
        0.25 * Math.sin(2 * Math.PI * 164.81 * t) +
        0.15 * Math.sin(2 * Math.PI * 220 * t);
      samples[i] = sig * fade * 0.75;
    } else if (type === 'flashbang_ring') {
      // High pitched tinnitus + low thump
      const thump = Math.sin(2 * Math.PI * (95 * Math.exp(-t * 8)) * t) * Math.exp(-t * 6);
      const ring = Math.sin(2 * Math.PI * 3120 * t) * Math.exp(-t * 1.3) * 0.45;
      samples[i] = Math.max(-0.9, Math.min(0.9, thump * 0.8 + ring));
    }
  }

  return createWavBufferFromSamples(samples, sampleRate);
}

function ensureDirectoriesAndDefaultConfig() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(SOUNDS_DIR)) {
    fs.mkdirSync(SOUNDS_DIR, { recursive: true });
  }
  if (!fs.existsSync(IMAGES_DIR)) {
    fs.mkdirSync(IMAGES_DIR, { recursive: true });
  }

  // Copie des sons par défaut pré-packagés (assets/default-sounds ou resources/default-sounds)
  const defaultSoundsDir = (process.resourcesPath && fs.existsSync(path.join(process.resourcesPath, 'default-sounds')))
    ? path.join(process.resourcesPath, 'default-sounds')
    : path.join(__dirname, 'assets', 'default-sounds');

  if (fs.existsSync(defaultSoundsDir)) {
    try {
      const files = fs.readdirSync(defaultSoundsDir);
      for (const f of files) {
        const dest = path.join(SOUNDS_DIR, f);
        if (!fs.existsSync(dest)) {
          fs.copyFileSync(path.join(defaultSoundsDir, f), dest);
        }
      }
    } catch (e) {
      console.warn('[Bootstrap] Note copie default-sounds:', e.message);
    }
  }

  const starterSounds = [
    { file: 'tactical_beep.wav', type: 'tactical_beep' },
    { file: 'flashbang_ring.wav', type: 'flashbang_ring' },
    { file: 'siren_rp.wav', type: 'siren_rp' },
    { file: 'airhorn.wav', type: 'airhorn' },
    { file: 'vine_boom.wav', type: 'vine_boom' },
    { file: 'victory_fanfare.wav', type: 'victory_fanfare' },
    { file: 'bruh_bass.wav', type: 'bruh_bass' },
    { file: 'cyber_drone.wav', type: 'cyber_drone' }
  ];

  for (const item of starterSounds) {
    const filePath = path.join(SOUNDS_DIR, item.file);
    if (!fs.existsSync(filePath)) {
      fs.writeFileSync(filePath, generateBuiltInSound(item.type));
    }
  }

  if (!fs.existsSync(CONFIG_PATH)) {
    const defaultConfig = {
      version: 1,
      settings: {
        physicalMicDeviceId: 'default',
        headphoneOutputDeviceId: 'default',
        virtualInjectionSinkId: 'auto',
        gameInjectionActive: true,
        injectionMode: 'native_mix',
        micVolume: 1.0,
        voiceInjectionVolume: 1.0,
        soundboardInjectionVolume: 0.70,
        masterSoundboardVolume: 0.9,
        monitorSoundboardInHeadphones: true,
        noiseGateEnabled: true,
        noiseGateThresholdDb: -45,
        autoDuckingEnabled: true,
        autoDuckingRatio: 0.35,
        hardLimiterEnabled: true,
        broadcastBoost: 1.4,
        broadcastCompressorEnabled: true,
        autoNormalize: true,
        panicShortcut: 'num0',
        alwaysOnTop: false,
        minimizeToTray: true,
        theme: 'obsidian',
        sortMode: 'custom',
        favoritesOnly: false,
        headerMeterMode: 'vu',
        overlayOpacity: 0.90,
        gridDensity: 'md',
        inGameOsdEnabled: true,
        liveVoiceFx: 'none',
        lastVoiceFx: 'demon',
        voiceFxShortcut: '',
        globalCrossfade: false,
        mobileDeckEnabled: false,
        mobileDeckPort: 38500
      },
      categories: [
        { id: 'all', name: 'Tous les Pads', icon: '⚡' },
        { id: 'test', name: 'Sons de Test', icon: '🧪' }
      ],
      pads: [
        {
          id: 'pad-1',
          name: 'Roger Beep Tactique',
          category: 'test',
          emoji: '📻',
          color: '#00f2fe',
          shortcut: 'num1',
          mode: 'overlap',
          volume: 1.0,
          pitch: 1.0,
          fileName: 'tactical_beep.wav'
        },
        {
          id: 'pad-2',
          name: 'Flashbang Impact',
          category: 'test',
          emoji: '💥',
          color: '#ff5e62',
          shortcut: 'num2',
          mode: 'cut',
          volume: 1.0,
          pitch: 1.0,
          fileName: 'flashbang_ring.wav'
        },
        {
          id: 'pad-3',
          name: 'Sirène Police RP',
          category: 'test',
          emoji: '🚨',
          color: '#3b82f6',
          shortcut: 'num3',
          mode: 'hold',
          volume: 0.95,
          pitch: 1.0,
          fileName: 'siren_rp.wav'
        },
        {
          id: 'pad-4',
          name: 'MLG Airhorn',
          category: 'test',
          emoji: '📢',
          color: '#f59e0b',
          shortcut: 'num4',
          mode: 'overlap',
          volume: 1.0,
          pitch: 1.0,
          fileName: 'airhorn.wav'
        },
        {
          id: 'pad-5',
          name: 'Vine Sub Boom',
          category: 'test',
          emoji: '🗿',
          color: '#a855f7',
          shortcut: 'num5',
          mode: 'overlap',
          volume: 1.2,
          pitch: 1.0,
          fileName: 'vine_boom.wav'
        },
        {
          id: 'pad-6',
          name: 'Victory Fanfare',
          category: 'test',
          emoji: '🏆',
          color: '#10b981',
          shortcut: 'num6',
          mode: 'cut',
          volume: 1.0,
          pitch: 1.0,
          fileName: 'victory_fanfare.wav'
        },
        {
          id: 'pad-7',
          name: 'Bass Drop Impact',
          category: 'test',
          emoji: '🔊',
          color: '#ec4899',
          shortcut: 'num7',
          mode: 'toggle',
          volume: 1.0,
          pitch: 1.0,
          fileName: 'bruh_bass.wav'
        },
        {
          id: 'pad-8',
          name: 'Drone Cyber Ambiance',
          category: 'test',
          emoji: '🌌',
          color: '#6366f1',
          shortcut: 'num8',
          mode: 'loop',
          volume: 0.8,
          pitch: 1.0,
          fileName: 'cyber_drone.wav'
        },
        {
          id: 'pad-9',
          name: 'Slot Vide #9',
          category: 'all',
          emoji: '🎙️',
          color: '#334155',
          shortcut: 'num9',
          mode: 'cut',
          volume: 1.0,
          pitch: 1.0,
          fileName: null
        },
        {
          id: 'pad-10',
          name: 'Slot Vide #10',
          category: 'all',
          emoji: '🎙️',
          color: '#334155',
          shortcut: 'numadd',
          mode: 'cut',
          volume: 1.0,
          pitch: 1.0,
          fileName: null
        },
        {
          id: 'pad-11',
          name: 'Slot Vide #11',
          category: 'all',
          emoji: '🎙️',
          color: '#334155',
          shortcut: 'numsub',
          mode: 'cut',
          volume: 1.0,
          pitch: 1.0,
          fileName: null
        },
        {
          id: 'pad-12',
          name: 'Slot Vide #12',
          category: 'all',
          emoji: '🎙️',
          color: '#334155',
          shortcut: 'nummult',
          mode: 'cut',
          volume: 1.0,
          pitch: 1.0,
          fileName: null
        }
      ]
    };
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(defaultConfig, null, 2), 'utf8');
  }

  try {
    currentConfig = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    if (!currentConfig.settings || typeof currentConfig.settings !== 'object') {
      currentConfig.settings = {};
    }
    currentConfig.settings.gameInjectionActive = true;
    currentConfig.settings.injectionMode = 'native_mix';
    if (typeof currentConfig.settings.voiceInjectionVolume !== 'number') {
      currentConfig.settings.voiceInjectionVolume = 1.0;
    }
    if (typeof currentConfig.settings.soundboardInjectionVolume !== 'number') {
      currentConfig.settings.soundboardInjectionVolume = 0.70;
    }

    // Migration douce : si l'utilisateur a encore les anciennes catégories de base intactes
    // ET uniquement les sons d'origine (aucun son perso importé), on réorganise vers "Sons de Test".
    const legacyNames = {
      fps: 'FPS & Tactique',
      rp: 'Roleplay (RP)',
      memes: 'Memes & Fun',
      ambiances: 'Ambiances'
    };
    const cats = Array.isArray(currentConfig.categories) ? currentConfig.categories : [];
    const pads = Array.isArray(currentConfig.pads) ? currentConfig.pads : [];
    const isUntouchedLegacyCats =
      cats.length === 5 &&
      cats.every((c) => c.id === 'all' || legacyNames[c.id] === c.name);
    const hasOnlyStarterOrEmptyPads = pads.every(
      (p) => !p.fileName || PROTECTED_STARTER_SOUNDS.has(path.basename(p.fileName))
    );
    if (isUntouchedLegacyCats && hasOnlyStarterOrEmptyPads) {
      currentConfig.categories = [
        { id: 'all', name: 'Tous les Pads', icon: '⚡' },
        { id: 'test', name: 'Sons de Test', icon: '🧪' }
      ];
      for (const p of pads) {
        if (p.fileName && PROTECTED_STARTER_SOUNDS.has(path.basename(p.fileName))) {
          p.category = 'test';
        } else {
          p.category = 'all';
        }
      }
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(currentConfig, null, 2), 'utf8');
      console.log('[Main] Migration des catégories de base vers "Tous les Pads" + "Sons de Test".');
    }
  } catch (e) {
    currentConfig = {
      settings: {
        gameInjectionActive: true,
        injectionMode: 'native_mix',
        voiceInjectionVolume: 1.0,
        soundboardInjectionVolume: 0.70
      },
      categories: [],
      pads: []
    };
  }
}

function safeSend(channel, ...args) {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send(channel, ...args);
  }
}

function saveConfigToDisk(configObj) {
  if (!configObj || typeof configObj !== 'object') {
    throw new Error('Configuration invalide : un objet est attendu');
  }
  // Validation minimale du schéma
  if (!configObj.settings || typeof configObj.settings !== 'object') {
    configObj.settings = {};
  }
  if (!Array.isArray(configObj.categories)) {
    configObj.categories = [];
  }
  if (!Array.isArray(configObj.pads)) {
    configObj.pads = [];
  }

  currentConfig = configObj;

  // Sauvegarde atomique avec fichier temporaire et backup fail-safe
  const tempPath = `${CONFIG_PATH}.tmp`;
  const backupPath = `${CONFIG_PATH}.bak`;
  try {
    fs.writeFileSync(tempPath, JSON.stringify(configObj, null, 2), 'utf8');
    if (fs.existsSync(CONFIG_PATH)) {
      try {
        fs.copyFileSync(CONFIG_PATH, backupPath);
      } catch (_) {}
    }
    fs.renameSync(tempPath, CONFIG_PATH);
  } catch (err) {
    console.error('[Main] Échec sauvegarde atomique, fallback direct:', err);
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(configObj, null, 2), 'utf8');
  }

  registerAllGlobalShortcuts();
}

// ============================================================================
// GLOBAL SHORTCUTS & LOW-LEVEL DIRECTX/VULKAN HOOK DISPATCH
// ============================================================================
const KEY_TOKEN_ALIASES = {
  'ù': 'oem_3', '%': 'oem_3', '`': 'oem_3', '~': 'oem_3', 'oem_3': 'oem_3',
  '²': 'oem_7', "'": 'oem_7', 'oem_7': 'oem_7',
  '<': 'oem_102', '>': 'oem_102', 'oem_102': 'oem_102',
  '$': 'oem_1', '£': 'oem_1', '¤': 'oem_1', 'oem_1': 'oem_1',
  '=': 'oem_plus', '+': 'oem_plus', 'plus': 'oem_plus', 'oem_plus': 'oem_plus',
  ',': 'oem_comma', '?': 'oem_comma', 'comma': 'oem_comma', 'oem_comma': 'oem_comma',
  '-': 'oem_minus', 'minus': 'oem_minus', 'oem_minus': 'oem_minus',
  ';': 'oem_period', '.': 'oem_period', 'period': 'oem_period', 'oem_period': 'oem_period',
  ':': 'oem_2', '/': 'oem_2', 'oem_2': 'oem_2',
  ')': 'oem_4', '°': 'oem_4', '[': 'oem_4', 'oem_4': 'oem_4',
  '*': 'oem_5', 'µ': 'oem_5', '\\': 'oem_5', 'oem_5': 'oem_5',
  '^': 'oem_6', '¨': 'oem_6', ']': 'oem_6', 'oem_6': 'oem_6',
  '!': 'oem_8', '§': 'oem_8', 'oem_8': 'oem_8',
  'esc': 'escape',
  'return': 'enter',
  'spacebar': 'space',
  ' ': 'space'
};

function normalizeAccelerator(acc) {
  if (!acc || typeof acc !== 'string') return '';
  return acc.trim();
}

function canonicalizeAccelerator(acc) {
  const clean = normalizeAccelerator(acc);
  if (!clean) return '';

  // Gère le cas littéral "+" ou "Ctrl++" sans casser le split
  let rawParts;
  if (clean === '+') {
    rawParts = ['+'];
  } else if (clean.endsWith('++')) {
    rawParts = [...clean.slice(0, -2).split('+').filter(Boolean), '+'];
  } else {
    rawParts = clean.split('+').filter(Boolean);
  }
  if (rawParts.length === 0) return '';

  const keyRaw = rawParts[rawParts.length - 1].toLowerCase();
  const keyCanonical = KEY_TOKEN_ALIASES[keyRaw] || keyRaw;

  const modsSet = new Set();
  for (let i = 0; i < rawParts.length - 1; i++) {
    const m = rawParts[i].toLowerCase();
    if (m === 'ctrl' || m === 'control' || m === 'cmdorctrl' || m === 'commandorcontrol') {
      modsSet.add('commandorcontrol');
    } else if (m === 'alt') {
      modsSet.add('alt');
    } else if (m === 'shift') {
      modsSet.add('shift');
    }
  }

  const orderedMods = ['commandorcontrol', 'alt', 'shift'].filter((m) => modsSet.has(m));
  return [...orderedMods, keyCanonical].join('+');
}

function toElectronAccelerator(acc) {
  const canon = canonicalizeAccelerator(acc);
  if (!canon) return null;
  const parts = canon.split('+');
  const key = parts[parts.length - 1];
  const mods = parts.slice(0, -1).map((m) => {
    if (m === 'commandorcontrol') return 'CommandOrControl';
    if (m === 'alt') return 'Alt';
    if (m === 'shift') return 'Shift';
    return m;
  });

  const electronKeyMap = {
    'oem_plus': 'Plus',
    'oem_comma': ',',
    'oem_minus': '-',
    'oem_period': '.',
    'oem_2': '/',
    'capslock': 'Capslock',
    'numlock': 'Numlock',
    'scrolllock': 'Scrolllock',
    'printscreen': 'PrintScreen',
    'mediaplaypause': 'MediaPlayPause',
    'medianexttrack': 'MediaNextTrack',
    'mediaprevioustrack': 'MediaPreviousTrack',
    'mediastop': 'MediaStop',
    'volumeup': 'VolumeUp',
    'volumedown': 'VolumeDown',
    'volumemute': 'VolumeMute',
    'backspace': 'Backspace',
    'tab': 'Tab',
    'enter': 'Enter',
    'escape': 'Escape',
    'space': 'Space',
    'pageup': 'PageUp',
    'pagedown': 'PageDown',
    'end': 'End',
    'home': 'Home',
    'left': 'Left',
    'up': 'Up',
    'right': 'Right',
    'down': 'Down',
    'insert': 'Insert',
    'delete': 'Delete'
  };

  let elecKey = null;
  if (/^[a-z0-9]$/.test(key)) elecKey = key.toUpperCase();
  else if (/^f([1-9]|1[0-9]|2[0-4])$/.test(key)) elecKey = key.toUpperCase();
  else if (/^num([0-9]|add|sub|mult|div|dec)$/.test(key)) elecKey = key;
  else if (electronKeyMap[key]) elecKey = electronKeyMap[key];
  else return null; // Les touches OEM/AZERTY (ù, ², <, !, *, $, etc.) sont gérées par WH_KEYBOARD_LL + fallback local

  return [...mods, elecKey].join('+');
}

function dispatchShortcutEvent(accelerator, eventType = 'keydown') {
  if (!mainWindow || mainWindow.isDestroyed() || shortcutCaptureMode) return;
  const now = Date.now();
  if (now < shortcutCaptureCooldownUntil) return;

  const norm = canonicalizeAccelerator(accelerator);
  if (!norm) return;

  const dedupKey = `${eventType}:${norm}`;
  const lastTime = lastTriggerMap.get(dedupKey) || 0;
  const dedupWindow = eventType === 'keydown' ? 65 : 35;
  if (now - lastTime < dedupWindow) {
    return; // Prevent duplicate firing from globalShortcut + WH_KEYBOARD_LL + local DOM
  }
  lastTriggerMap.set(dedupKey, now);

  const panicKey = canonicalizeAccelerator(currentConfig?.settings?.panicShortcut || 'num0');
  if (eventType === 'keydown' && norm === panicKey) {
    safeSend('shortcut:panic');
    return;
  }

  const voiceFxKey = canonicalizeAccelerator(currentConfig?.settings?.voiceFxShortcut || '');
  if (eventType === 'keydown' && voiceFxKey && norm === voiceFxKey) {
    safeSend('shortcut:toggle-voice-fx');
    return;
  }

  if (!Array.isArray(currentConfig?.pads)) return;
  const matchingPads = currentConfig.pads.filter(
    (p) => p.fileName && canonicalizeAccelerator(p.shortcut) === norm
  );

  for (const pad of matchingPads) {
    safeSend('shortcut:pad', {
      padId: pad.id,
      type: eventType,
      shortcut: pad.shortcut
    });
  }
}

function registerAllGlobalShortcuts() {
  globalShortcut.unregisterAll();
  if (!currentConfig || shortcutCaptureMode) return;

  const registered = new Set();
  const tryRegister = (accelerator) => {
    const elecAcc = toElectronAccelerator(accelerator);
    if (!elecAcc || registered.has(elecAcc.toLowerCase())) return;
    try {
      const ok = globalShortcut.register(elecAcc, () => {
        dispatchShortcutEvent(accelerator, 'keydown');
      });
      if (ok) {
        registered.add(elecAcc.toLowerCase());
      }
    } catch (e) {
      // Ignore invalid accelerator strings; low-level hook still handles them
    }
  };

  if (currentConfig.settings && currentConfig.settings.panicShortcut) {
    tryRegister(currentConfig.settings.panicShortcut);
  }
  if (currentConfig.settings && currentConfig.settings.voiceFxShortcut) {
    tryRegister(currentConfig.settings.voiceFxShortcut);
  }

  if (Array.isArray(currentConfig.pads)) {
    for (const pad of currentConfig.pads) {
      if (pad.shortcut && pad.fileName) {
        tryRegister(pad.shortcut);
      }
    }
  }
}

// ============================================================================
// SYSTEM TRAY & IN-GAME LOW-RESOURCE MODE
// ============================================================================
function resolveAppIconPath() {
  if (process.platform === 'win32') {
    const icoPath = path.join(__dirname, 'app.ico');
    if (fs.existsSync(icoPath)) return icoPath;
  }
  return path.join(__dirname, 'app-icon.png');
}

function createTrayIcon() {
  const iconPath = resolveAppIconPath();
  if (fs.existsSync(iconPath)) {
    return nativeImage.createFromPath(iconPath);
  }
  return nativeImage.createEmpty();
}

function updateTrayMenu() {
  if (!tray) return;
  const status = nativeBridge.getStatus();
  const contextMenu = Menu.buildFromTemplate([
    {
      label: '⚡ Soundboard Gaming Zero-Config',
      enabled: false
    },
    { type: 'separator' },
    {
      label: mainWindow && mainWindow.isVisible() ? 'Masquer en arrière-plan (0% GPU)' : 'Afficher la Soundboard',
      click: () => {
        if (!mainWindow) return;
        if (mainWindow.isVisible()) {
          mainWindow.hide();
          notifyLowResourceState(true);
        } else {
          mainWindow.show();
          mainWindow.focus();
          notifyLowResourceState(false);
        }
        updateTrayMenu();
      }
    },
    {
      label: status.injectionActive ? '🟢 Injection Jeu Active (Désactiver)' : '⚪ Activer Injection Jeu (Auto-Route)',
      click: async () => {
        if (status.injectionActive) {
          await nativeBridge.disableGameInjection();
        } else {
          await nativeBridge.enableGameInjection();
        }
        safeSend('bridge:status-changed', nativeBridge.getStatus());
        updateTrayMenu();
      }
    },
    {
      label: isOverlayMode ? '📌 Désactiver Mode Overlay' : '📌 Mode Overlay (Always on Top)',
      click: () => {
        toggleOverlayMode(!isOverlayMode);
      }
    },
    {
      label: currentConfig?.settings?.inGameOsdEnabled !== false ? '🔔 Notification In-Game OSD (Active)' : '🔕 Activer Notification In-Game OSD',
      click: () => {
        if (!currentConfig.settings) currentConfig.settings = {};
        currentConfig.settings.inGameOsdEnabled = !(currentConfig.settings.inGameOsdEnabled !== false);
        saveConfigToDisk(currentConfig);
        updateTrayMenu();
      }
    },
    {
      label: '🛑 STOP ALL (Panic Button)',
      click: () => {
        safeSend('shortcut:panic');
      }
    },
    { type: 'separator' },
    updaterState.status === 'downloaded'
      ? {
          label: `🚀 Installer la mise à jour v${updaterState.availableVersion || ''} et redémarrer`,
          click: () => {
            installAppUpdateNow();
          }
        }
      : {
          label: `🔄 Vérifier les mises à jour (v${app.getVersion()})`,
          click: () => {
            if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
              mainWindow.show();
              mainWindow.focus();
              notifyLowResourceState(false);
            }
            checkForAppUpdates(false);
          }
        },
    { type: 'separator' },
    {
      label: 'Quitter et Restaurer Micro Physique',
      click: () => {
        isQuitting = true;
        nativeBridge.restoreOriginalMicrophoneSync();
        app.quit();
      }
    }
  ]);

  tray.setToolTip(
    status.injectionActive
      ? 'Soundboard Gaming — Injection Jeu Active (Micro + Pads)'
      : 'Soundboard Gaming — Prêt'
  );
  tray.setContextMenu(contextMenu);
}

function notifyLowResourceState(isLowResource) {
  isWindowHiddenOrMinimized = isLowResource;
  safeSend('window:low-resource-mode', isLowResource);
}

function toggleOverlayMode(enable) {
  isOverlayMode = Boolean(enable);
  if (!mainWindow || mainWindow.isDestroyed()) return isOverlayMode;

  if (isOverlayMode) {
    if (!savedNormalBounds) {
      savedNormalBounds = mainWindow.getBounds();
    }
    mainWindow.setAlwaysOnTop(true, 'screen-saver');
    mainWindow.setSize(420, 560, true);
    const op = Math.max(0.30, Math.min(1.0, Number(currentConfig?.settings?.overlayOpacity ?? 0.90)));
    mainWindow.setOpacity(op);
  } else {
    mainWindow.setAlwaysOnTop(false);
    mainWindow.setOpacity(1.0);
    if (savedNormalBounds) {
      mainWindow.setBounds(savedNormalBounds, true);
      savedNormalBounds = null;
    } else {
      mainWindow.setSize(1280, 820, true);
    }
  }

  safeSend('window:overlay-changed', isOverlayMode);
  updateTrayMenu();
  return isOverlayMode;
}

// ============================================================================
// MAIN WINDOW, IN-GAME OSD & MEDIA PERMISSIONS
// ============================================================================
function createOsdWindow() {
  if (osdWindow && !osdWindow.isDestroyed()) return osdWindow;
  const display = screen.getPrimaryDisplay();
  const area = display ? display.workArea : { x: 0, y: 0, width: 1920, height: 1080 };
  const osdW = 328;
  const osdH = 84;

  osdWindow = new BrowserWindow({
    width: osdW,
    height: osdH,
    x: area.x + area.width - osdW - 14,
    y: area.y + 18,
    frame: false,
    transparent: true,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    resizable: false,
    movable: false,
    hasShadow: false,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  });

  osdWindow.setAlwaysOnTop(true, 'screen-saver');
  osdWindow.setIgnoreMouseEvents(true, { forward: true });
  osdWindow.loadFile(path.join(__dirname, 'osd.html'));
  osdWindow.on('closed', () => {
    osdWindow = null;
  });
  return osdWindow;
}

function showInGameOsd(payload = {}) {
  try {
    const enabled = currentConfig?.settings?.inGameOsdEnabled !== false;
    if (!enabled && !payload.forcePreview) return;

    if (
      payload.onlyWhenBackground &&
      mainWindow &&
      !mainWindow.isDestroyed() &&
      mainWindow.isVisible() &&
      mainWindow.isFocused()
    ) {
      return;
    }

    const win = createOsdWindow();
    if (!win || win.isDestroyed()) return;

    const display = screen.getPrimaryDisplay();
    const area = display ? display.workArea : { x: 0, y: 0, width: 1920, height: 1080 };
    win.setPosition(area.x + area.width - 328 - 14, area.y + 18, false);
    win.setAlwaysOnTop(true, 'screen-saver');
    win.showInactive();

    const safePayload = {
      kicker: String(payload.kicker || 'EN LECTURE'),
      title: String(payload.title || 'Soundboard Pro'),
      meta: String(payload.meta || ''),
      emoji: String(payload.emoji || '🔊'),
      color: String(payload.color || '#38bdf8'),
      imageUrl: payload.imageUrl ? String(payload.imageUrl) : '',
      displayMs: Math.max(800, Math.min(8000, Number(payload.displayMs) || 1900)),
      progressMs: Math.max(400, Math.min(8000, Number(payload.progressMs) || Number(payload.displayMs) || 1900))
    };

    const run = () => {
      if (win.isDestroyed()) return;
      win.webContents.executeJavaScript(`window.renderOsd && window.renderOsd(${JSON.stringify(safePayload)});`).catch(() => {});
    };

    if (win.webContents.isLoading()) {
      win.webContents.once('did-finish-load', run);
    } else {
      run();
    }

    if (osdHideTimer) clearTimeout(osdHideTimer);
    osdHideTimer = setTimeout(() => {
      if (osdWindow && !osdWindow.isDestroyed()) {
        osdWindow.hide();
      }
    }, safePayload.displayMs + 120);
  } catch (err) {
    console.warn('[OSD] Note affichage OSD:', err.message);
  }
}

function createMainWindow() {
  // Automatically grant all media, audio capture, speaker selection, and desktop loopback permissions
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    callback(true);
  });
  session.defaultSession.setPermissionCheckHandler(() => true);

  // Enable system loopback audio capture via getDisplayMedia as well as desktopCapturer
  if (typeof session.defaultSession.setDisplayMediaRequestHandler === 'function') {
    session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
      desktopCapturer.getSources({ types: ['screen'] }).then((sources) => {
        if (sources && sources.length > 0) {
          callback({ video: sources[0], audio: 'loopback' });
        } else {
          callback({});
        }
      }).catch(() => callback({}));
    });
  }

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 420,
    minHeight: 500,
    backgroundColor: '#090a0c',
    frame: false,
    titleBarStyle: 'hidden',
    title: 'Zero-Config Gaming Soundboard — Studio & Auto-Injection DSP',
    icon: resolveAppIconPath(),
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  });

  mainWindow.webContents.on('console-message', (event, level, message) => {
    console.log('[Renderer]', message);
  });

  mainWindow.loadFile(path.join(__dirname, 'index.html'));

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    if (currentConfig?.settings?.alwaysOnTop) {
      toggleOverlayMode(true);
    }
  });

  mainWindow.on('minimize', () => {
    notifyLowResourceState(true);
    updateTrayMenu();
  });

  mainWindow.on('restore', () => {
    notifyLowResourceState(false);
    updateTrayMenu();
  });

  mainWindow.on('hide', () => {
    notifyLowResourceState(true);
    updateTrayMenu();
  });

  mainWindow.on('show', () => {
    notifyLowResourceState(false);
    updateTrayMenu();
  });

  mainWindow.on('maximize', () => {
    safeSend('window:maximized-changed', true);
  });

  mainWindow.on('unmaximize', () => {
    safeSend('window:maximized-changed', false);
  });

  mainWindow.on('close', (event) => {
    if (!isQuitting && currentConfig?.settings?.minimizeToTray) {
      event.preventDefault();
      mainWindow.hide();
      notifyLowResourceState(true);
      updateTrayMenu();
    }
  });
}

// ============================================================================
// IPC HANDLERS (AUDIO BRIDGE, STORAGE, DESKTOP LOOPBACK, PACK IMPORT/EXPORT)
// ============================================================================
function setupIpcHandlers() {
  ipcMain.handle('app:init-data', async () => {
    const endpoints = await nativeBridge.getOsAudioEndpoints();
    return {
      config: currentConfig,
      soundsDir: SOUNDS_DIR,
      imagesDir: IMAGES_DIR,
      imagesBaseUrl: pathToFileURL(IMAGES_DIR).href,
      appVersion: app.getVersion(),
      bridgeStatus: nativeBridge.getStatus(),
      osEndpoints: endpoints
    };
  });

  ipcMain.handle('config:save', async (_event, newConfig) => {
    saveConfigToDisk(newConfig);
    return { ok: true };
  });

  ipcMain.handle('shortcut:set-capture-mode', async (_event, enabled) => {
    const next = Boolean(enabled);
    if (shortcutCaptureMode && !next) {
      shortcutCaptureCooldownUntil = Date.now() + 280;
    }
    shortcutCaptureMode = next;
    if (shortcutCaptureMode) {
      globalShortcut.unregisterAll();
    } else {
      registerAllGlobalShortcuts();
    }
    return { ok: true, captureMode: shortcutCaptureMode };
  });

  ipcMain.on('shortcut:local-dom', (_event, payload) => {
    if (payload && payload.accelerator) {
      dispatchShortcutEvent(payload.accelerator, payload.type || 'keydown');
    }
  });

  ipcMain.handle('bridge:toggle-injection', async (_event, enable, preferredPhysicalMicId, injectionMode) => {
    let status;
    if (enable) {
      status = await nativeBridge.enableGameInjection(preferredPhysicalMicId, injectionMode);
    } else {
      status = await nativeBridge.disableGameInjection();
    }
    updateTrayMenu();
    return status;
  });

  ipcMain.handle('bridge:get-endpoints', async () => {
    return await nativeBridge.getOsAudioEndpoints();
  });

  ipcMain.handle('bridge:get-status', async () => {
    return nativeBridge.getStatus();
  });

  ipcMain.handle('bridge:get-audio-health', async () => {
    return await nativeBridge.getAudioHealth();
  });

  ipcMain.handle('bridge:enable-virtual-device', async (_event, deviceId) => {
    return await nativeBridge.enableVirtualDevice(deviceId);
  });

  ipcMain.handle('bridge:verify-native-injection', async () => {
    return await nativeBridge.verifyNativeInjection();
  });

  // Vrai Moteur d'Auto-Routage Windows en C# (NativeAudioRouter.exe)
  ipcMain.handle('bridge:scan-router', async () => {
    return runNativeAudioRouter(['--scan']);
  });

  ipcMain.handle('bridge:set-default-mic', async (_event, deviceId) => {
    if (!deviceId) return { ok: false };
    return runNativeAudioRouter(['--set-default', deviceId]);
  });

  ipcMain.handle('bridge:restore-default-mic', async () => {
    return runNativeAudioRouter(['--restore-default']);
  });

  ipcMain.on('bridge:pcm-chunk', (_event, payload) => {
    if (payload && payload.pcm) {
      nativeBridge.pushPcmChunk(payload.pcm, payload.peak);
    }
  });

  ipcMain.handle('bridge:install-virtual-driver', async () => {
    const verification = await nativeBridge.verifyNativeInjection();
    const health = await nativeBridge.getAudioHealth();
    return {
      ok: true,
      method: 'native_coreaudio_bridge',
      verification,
      health
    };
  });

  ipcMain.handle('desktop:get-sources', async () => {
    const sources = await desktopCapturer.getSources({
      types: ['screen', 'window'],
      fetchWindowIcons: false
    });
    return sources.map((s) => ({
      id: s.id,
      name: s.name
    }));
  });

  // Read audio file into ArrayBuffer for Web Audio decoding with strict path validation
  ipcMain.handle('sound:read-buffer', async (_event, fileName) => {
    if (!fileName || typeof fileName !== 'string') return null;
    const safeName = path.basename(fileName);
    const ext = path.extname(safeName).toLowerCase();
    const allowedExts = ['.wav', '.mp3', '.ogg', '.flac', '.webm', '.aac', '.m4a'];
    if (!allowedExts.includes(ext)) return null;

    const fullPath = path.resolve(SOUNDS_DIR, safeName);
    if (!fullPath.startsWith(path.resolve(SOUNDS_DIR))) return null;
    if (!fs.existsSync(fullPath)) return null;

    try {
      const buf = await fs.promises.readFile(fullPath);
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    } catch (e) {
      console.warn('[Main] Erreur lecture buffer audio:', e.message);
      return null;
    }
  });

  // Test de réactivité du thread globalShortcut (Suite de Tests Audio Test 5)
  ipcMain.handle('shortcut:test-register', async (_event, accelerator = 'Alt+Shift+T') => {
    try {
      const already = globalShortcut.isRegistered(accelerator);
      if (already) {
        return { ok: true, accelerator, alreadyRegistered: true };
      }
      const ok = globalShortcut.register(accelerator, () => {});
      if (ok) {
        globalShortcut.unregister(accelerator);
        return { ok: true, accelerator };
      }
      return { ok: false, error: `Raccourci ${accelerator} occupé par Windows` };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  // Save recorded or trimmed WAV/WebM buffer to local sounds directory
  ipcMain.handle('sound:save-buffer', async (_event, payload) => {
    if (!payload || typeof payload !== 'object') {
      return { ok: false, error: 'Payload invalide' };
    }
    const { fileName, arrayBuffer } = payload;
    if (!fileName || typeof fileName !== 'string' || !arrayBuffer) {
      return { ok: false, error: 'Paramètres invalides ou manquants.' };
    }

    const byteLength = arrayBuffer.byteLength || arrayBuffer.length || 0;
    if (byteLength > 50 * 1024 * 1024) {
      return { ok: false, error: 'Fichier trop volumineux (> 50 Mo).' };
    }

    const safeName = path.basename(fileName).replace(/[^a-zA-Z0-9._-]/g, '_');
    const ext = (path.extname(safeName) || '.wav').toLowerCase();
    const allowedExts = ['.wav', '.mp3', '.ogg', '.webm', '.flac', '.m4a', '.aac'];
    if (!allowedExts.includes(ext)) {
      return { ok: false, error: 'Extension de fichier non autorisée.' };
    }

    const base = path.basename(safeName, ext).replace(/[^a-zA-Z0-9_-]/g, '_');
    const finalName = `${Date.now()}_${base}${ext}`;
    const fullPath = path.resolve(SOUNDS_DIR, finalName);
    if (!fullPath.startsWith(path.resolve(SOUNDS_DIR))) {
      return { ok: false, error: 'Chemin de destination non autorisé.' };
    }

    try {
      fs.writeFileSync(fullPath, Buffer.from(arrayBuffer));
      return { ok: true, fileName: finalName, fullPath };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  // Import external audio file (via Drag & Drop path or file dialog)
  ipcMain.handle('sound:import-file', async (_event, sourceFilePath) => {
    let targetSource = sourceFilePath;
    if (!targetSource || typeof targetSource !== 'string') {
      const result = await dialog.showOpenDialog(mainWindow, {
        title: 'Importer un fichier audio sur le Pad',
        filters: [
          { name: 'Fichiers Audio', extensions: ['wav', 'mp3', 'ogg', 'webm', 'flac', 'm4a', 'aac'] }
        ],
        properties: ['openFile']
      });
      if (result.canceled || !result.filePaths.length) {
        return { ok: false, canceled: true };
      }
      targetSource = result.filePaths[0];
    }

    if (!fs.existsSync(targetSource)) {
      return { ok: false, error: 'Fichier source introuvable.' };
    }

    const ext = (path.extname(targetSource) || '.wav').toLowerCase();
    const allowedExts = ['.wav', '.mp3', '.ogg', '.webm', '.flac', '.m4a', '.aac'];
    if (!allowedExts.includes(ext)) {
      return { ok: false, error: 'Format audio non pris en charge.' };
    }

    const base = path.basename(targetSource, ext).replace(/[^a-zA-Z0-9_-]/g, '_');
    const finalName = `${Date.now()}_${base}${ext}`;
    const destPath = path.resolve(SOUNDS_DIR, finalName);
    if (!destPath.startsWith(path.resolve(SOUNDS_DIR))) {
      return { ok: false, error: 'Chemin de destination invalide.' };
    }

    try {
      fs.copyFileSync(targetSource, destPath);
      return {
        ok: true,
        fileName: finalName,
        suggestedName: path.basename(targetSource, ext)
      };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('sound:delete-file', async (_event, fileName) => {
    if (!fileName || typeof fileName !== 'string') return { ok: true };
    const safeName = path.basename(fileName);
    const fullPath = path.resolve(SOUNDS_DIR, safeName);
    if (!fullPath.startsWith(path.resolve(SOUNDS_DIR))) {
      return { ok: false, error: 'Chemin invalide' };
    }
    if (fs.existsSync(fullPath)) {
      try {
        fs.unlinkSync(fullPath);
      } catch (e) {
        // Ignorer si verrouillé temporairement
      }
    }
    return { ok: true };
  });

  // Importation en masse de fichiers audio (Multi-Drop ou sélection multiple)
  ipcMain.handle('sound:import-multiple', async (_event, sourceFilePaths) => {
    let targets = Array.isArray(sourceFilePaths)
      ? sourceFilePaths.filter((p) => typeof p === 'string' && p.length > 0)
      : [];

    if (targets.length === 0) {
      const result = await dialog.showOpenDialog(mainWindow, {
        title: 'Importer plusieurs fichiers audio en masse',
        filters: [
          { name: 'Fichiers Audio', extensions: ['wav', 'mp3', 'ogg', 'webm', 'flac', 'm4a', 'aac'] }
        ],
        properties: ['openFile', 'multiSelections']
      });
      if (result.canceled || !result.filePaths.length) {
        return { ok: false, canceled: true, items: [] };
      }
      targets = result.filePaths;
    }

    const items = [];
    const stamp = Date.now();
    targets.forEach((src, idx) => {
      try {
        if (!fs.existsSync(src)) return;
        const ext = (path.extname(src) || '').toLowerCase();
        if (!ALLOWED_AUDIO_EXTS.includes(ext)) return;
        const base = path.basename(src, ext).replace(/[^a-zA-Z0-9_-]/g, '_');
        const finalName = `${stamp}_${idx}_${base}${ext}`;
        const destPath = path.resolve(SOUNDS_DIR, finalName);
        if (!destPath.startsWith(path.resolve(SOUNDS_DIR))) return;
        fs.copyFileSync(src, destPath);
        items.push({
          fileName: finalName,
          suggestedName: path.basename(src, ext)
        });
      } catch (err) {
        console.warn('[MultiImport] Ignoré:', src, err.message);
      }
    });

    return { ok: true, items };
  });

  // Import d'une pochette Image / GIF pour un pad
  ipcMain.handle('image:import-file', async (_event, sourceFilePath) => {
    let targetSource = sourceFilePath;
    if (!targetSource || typeof targetSource !== 'string') {
      const result = await dialog.showOpenDialog(mainWindow, {
        title: 'Choisir une pochette Image ou GIF pour le Pad',
        filters: [
          { name: 'Images & GIFs', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }
        ],
        properties: ['openFile']
      });
      if (result.canceled || !result.filePaths.length) {
        return { ok: false, canceled: true };
      }
      targetSource = result.filePaths[0];
    }

    if (!fs.existsSync(targetSource)) {
      return { ok: false, error: 'Image introuvable.' };
    }
    const stats = fs.statSync(targetSource);
    if (stats.size > 15 * 1024 * 1024) {
      return { ok: false, error: 'Image trop volumineuse (> 15 Mo).' };
    }

    const ext = (path.extname(targetSource) || '').toLowerCase();
    if (!ALLOWED_IMAGE_EXTS.includes(ext)) {
      return { ok: false, error: 'Format image non pris en charge (png, jpg, webp, gif).' };
    }

    const base = path.basename(targetSource, ext).replace(/[^a-zA-Z0-9_-]/g, '_');
    const finalName = `${Date.now()}_${base}${ext}`;
    const destPath = path.resolve(IMAGES_DIR, finalName);
    if (!destPath.startsWith(path.resolve(IMAGES_DIR))) {
      return { ok: false, error: 'Chemin de destination invalide.' };
    }

    try {
      fs.copyFileSync(targetSource, destPath);
      return {
        ok: true,
        imageFile: finalName,
        imageUrl: pathToFileURL(destPath).href
      };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('image:save-buffer', async (_event, payload) => {
    if (!payload || !payload.fileName || !payload.arrayBuffer) {
      return { ok: false, error: 'Paramètres image invalides.' };
    }
    const byteLength = payload.arrayBuffer.byteLength || payload.arrayBuffer.length || 0;
    if (byteLength > 15 * 1024 * 1024) {
      return { ok: false, error: 'Image trop volumineuse (> 15 Mo).' };
    }
    const safeName = path.basename(payload.fileName).replace(/[^a-zA-Z0-9._-]/g, '_');
    const ext = (path.extname(safeName) || '.png').toLowerCase();
    if (!ALLOWED_IMAGE_EXTS.includes(ext)) {
      return { ok: false, error: 'Format image non autorisé.' };
    }
    const base = path.basename(safeName, ext).replace(/[^a-zA-Z0-9_-]/g, '_');
    const finalName = `${Date.now()}_${base}${ext}`;
    const destPath = path.resolve(IMAGES_DIR, finalName);
    if (!destPath.startsWith(path.resolve(IMAGES_DIR))) {
      return { ok: false, error: 'Chemin invalide.' };
    }
    try {
      fs.writeFileSync(destPath, Buffer.from(payload.arrayBuffer));
      return {
        ok: true,
        imageFile: finalName,
        imageUrl: pathToFileURL(destPath).href
      };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  // Scan & Purge des fichiers audio et images orphelins
  function findOrphanFiles() {
    const usedSounds = new Set();
    const usedImages = new Set();
    for (const p of (currentConfig?.pads || [])) {
      if (p.fileName) usedSounds.add(path.basename(p.fileName));
      if (p.imageFile) usedImages.add(path.basename(p.imageFile));
    }

    const orphanSounds = [];
    const orphanImages = [];
    let totalBytes = 0;

    if (fs.existsSync(SOUNDS_DIR)) {
      for (const f of fs.readdirSync(SOUNDS_DIR)) {
        if (PROTECTED_STARTER_SOUNDS.has(f) || usedSounds.has(f)) continue;
        const fp = path.join(SOUNDS_DIR, f);
        try {
          const st = fs.statSync(fp);
          if (st.isFile()) {
            orphanSounds.push({ fileName: f, size: st.size });
            totalBytes += st.size;
          }
        } catch (_) {}
      }
    }

    if (fs.existsSync(IMAGES_DIR)) {
      for (const f of fs.readdirSync(IMAGES_DIR)) {
        if (usedImages.has(f)) continue;
        const fp = path.join(IMAGES_DIR, f);
        try {
          const st = fs.statSync(fp);
          if (st.isFile()) {
            orphanImages.push({ fileName: f, size: st.size });
            totalBytes += st.size;
          }
        } catch (_) {}
      }
    }

    return {
      ok: true,
      orphanSounds,
      orphanImages,
      totalCount: orphanSounds.length + orphanImages.length,
      totalBytes
    };
  }

  ipcMain.handle('storage:scan-orphans', async () => findOrphanFiles());

  ipcMain.handle('storage:purge-orphans', async () => {
    const scan = findOrphanFiles();
    let deletedCount = 0;
    let freedBytes = 0;

    for (const item of scan.orphanSounds) {
      const fp = path.resolve(SOUNDS_DIR, path.basename(item.fileName));
      if (!fp.startsWith(path.resolve(SOUNDS_DIR))) continue;
      try {
        fs.unlinkSync(fp);
        deletedCount++;
        freedBytes += item.size;
      } catch (_) {}
    }

    for (const item of scan.orphanImages) {
      const fp = path.resolve(IMAGES_DIR, path.basename(item.fileName));
      if (!fp.startsWith(path.resolve(IMAGES_DIR))) continue;
      try {
        fs.unlinkSync(fp);
        deletedCount++;
        freedBytes += item.size;
      } catch (_) {}
    }

    return { ok: true, deletedCount, freedBytes };
  });

  // Diagnostic Système & QA complet côté Core Process (Stockage, Mémoire, Pont CoreAudio)
  ipcMain.handle('app:run-diagnostics', async () => {
    const mem = process.memoryUsage();
    let fsWriteOk = false;
    let configValid = false;

    // Test d'écriture / lecture temporaire FS
    try {
      const testFile = path.join(DATA_DIR, '.diag_test.tmp');
      fs.writeFileSync(testFile, 'OK_TEST_' + Date.now(), 'utf8');
      const readBack = fs.readFileSync(testFile, 'utf8');
      fs.unlinkSync(testFile);
      fsWriteOk = readBack.startsWith('OK_TEST_');
    } catch (_) {
      fsWriteOk = false;
    }

    // Test intégrité config
    try {
      if (fs.existsSync(CONFIG_PATH)) {
        const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
        configValid = Boolean(parsed && typeof parsed === 'object' && Array.isArray(parsed.pads));
      }
    } catch (_) {
      configValid = false;
    }

    const bridgeStatus = nativeBridge.getStatus();
    const audioHealth = await nativeBridge.getAudioHealth();

    return {
      ok: fsWriteOk && configValid && Boolean(bridgeStatus.nativeCompiled),
      timestamp: new Date().toISOString(),
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      electronVersion: process.versions.electron,
      uptimeSeconds: Math.floor(process.uptime()),
      memory: {
        rssMb: Math.round(mem.rss / 1024 / 1024),
        heapUsedMb: Math.round(mem.heapUsed / 1024 / 1024),
        heapTotalMb: Math.round(mem.heapTotal / 1024 / 1024)
      },
      storage: {
        dataDir: DATA_DIR,
        soundsDir: SOUNDS_DIR,
        fsWriteOk,
        configValid,
        padsCount: currentConfig?.pads?.length || 0
      },
      bridge: bridgeStatus,
      audioHealth
    };
  });

  // Export complete Soundboard Pack (.sbpack) or single category in a single self-contained file
  ipcMain.handle('pack:export', async (_event, options = {}) => {
    const categoryId = options && typeof options.categoryId === 'string' ? options.categoryId : null;
    const isPartialCategory = Boolean(categoryId && categoryId !== 'all');
    let targetCategory = null;
    let exportPads = Array.isArray(currentConfig.pads) ? currentConfig.pads : [];
    let defaultFileName = 'Gaming-Soundboard-Pack.sbpack';

    if (isPartialCategory) {
      targetCategory = (currentConfig.categories || []).find((c) => c.id === categoryId) || {
        id: categoryId,
        name: categoryId,
        icon: '📁'
      };
      exportPads = exportPads.filter((p) => p.category === categoryId);
      const safeCatSlug = (targetCategory.name || categoryId)
        .replace(/[^a-zA-Z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '') || 'Categorie';
      defaultFileName = `Soundboard-${safeCatSlug}.sbpack`;
    }

    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      title: isPartialCategory
        ? `Exporter la catégorie "${targetCategory.name}" (.sbpack)`
        : 'Exporter le Pack Soundboard Complet (.sbpack)',
      defaultPath: path.join(app.getPath('desktop'), defaultFileName),
      filters: [{ name: 'Soundboard Pack', extensions: ['sbpack', 'json'] }]
    });
    if (canceled || !filePath) return { ok: false, canceled: true };

    const filesPayload = {};
    const imageFilesPayload = {};
    for (const pad of exportPads) {
      if (pad.fileName) {
        const safeName = path.basename(pad.fileName);
        const fPath = path.join(SOUNDS_DIR, safeName);
        if (fs.existsSync(fPath)) {
          filesPayload[safeName] = fs.readFileSync(fPath).toString('base64');
        }
      }
      if (pad.imageFile) {
        const safeImg = path.basename(pad.imageFile);
        const imgPath = path.join(IMAGES_DIR, safeImg);
        if (fs.existsSync(imgPath)) {
          imageFilesPayload[safeImg] = fs.readFileSync(imgPath).toString('base64');
        }
      }
    }

    let bundleConfig;
    if (isPartialCategory) {
      bundleConfig = { version: 1, categories: [targetCategory], pads: exportPads };
    } else {
      bundleConfig = JSON.parse(JSON.stringify(currentConfig));
      if (bundleConfig.settings && typeof bundleConfig.settings === 'object') {
        bundleConfig.settings.physicalMicDeviceId = 'default';
        bundleConfig.settings.headphoneOutputDeviceId = 'default';
        bundleConfig.settings.virtualInjectionSinkId = '';
        bundleConfig.settings.broadcastOutputDeviceId = '';
        bundleConfig.settings.masterSoundboardVolume = 0.8;
      }
    }

    const bundle = {
      format: 'zero-config-soundboard-pack',
      exportedAt: new Date().toISOString(),
      partialCategory: isPartialCategory,
      ...(isPartialCategory ? { category: targetCategory } : {}),
      config: bundleConfig,
      audioFiles: filesPayload,
      imageFiles: imageFilesPayload
    };

    fs.writeFileSync(filePath, JSON.stringify(bundle, null, 2), 'utf8');
    return {
      ok: true,
      filePath,
      partialCategory: isPartialCategory,
      padsCount: exportPads.length
    };
  });

  // Import complete or partial category Soundboard Pack (.sbpack)
  ipcMain.handle('pack:import', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: 'Importer un Pack Soundboard (.sbpack)',
      filters: [{ name: 'Soundboard Pack', extensions: ['sbpack', 'json'] }],
      properties: ['openFile']
    });
    if (canceled || !filePaths.length) return { ok: false, canceled: true };

    try {
      const raw = fs.readFileSync(filePaths[0], 'utf8');
      const bundle = JSON.parse(raw);
      if (!bundle || bundle.format !== 'zero-config-soundboard-pack' || !bundle.config) {
        return { ok: false, error: 'Format de pack invalide.' };
      }

      if (bundle.audioFiles && typeof bundle.audioFiles === 'object') {
        for (const [fName, b64] of Object.entries(bundle.audioFiles)) {
          const safeName = path.basename(fName);
          const dest = path.join(SOUNDS_DIR, safeName);
          if (!dest.startsWith(path.resolve(SOUNDS_DIR))) continue;
          fs.writeFileSync(dest, Buffer.from(b64, 'base64'));
        }
      }
      if (bundle.imageFiles && typeof bundle.imageFiles === 'object') {
        for (const [fName, b64] of Object.entries(bundle.imageFiles)) {
          const safeName = path.basename(fName);
          const dest = path.join(IMAGES_DIR, safeName);
          if (!dest.startsWith(path.resolve(IMAGES_DIR))) continue;
          fs.writeFileSync(dest, Buffer.from(b64, 'base64'));
        }
      }

      if (bundle.partialCategory === true) {
        if (!Array.isArray(currentConfig.categories)) currentConfig.categories = [];
        if (!Array.isArray(currentConfig.pads)) currentConfig.pads = [];

        const importedCats = Array.isArray(bundle.config.categories)
          ? bundle.config.categories
          : (bundle.category ? [bundle.category] : []);

        let targetCatId = null;
        for (const cat of importedCats) {
          if (!cat || !cat.id || cat.id === 'all') continue;
          const existing = currentConfig.categories.find((c) => c.id === cat.id);
          if (!existing) {
            currentConfig.categories.push({
              id: cat.id,
              name: cat.name || 'Catégorie Importée',
              icon: cat.icon || '📁'
            });
          }
          if (!targetCatId) targetCatId = cat.id;
        }

        const importedPads = Array.isArray(bundle.config.pads) ? bundle.config.pads : [];
        const stamp = Date.now();
        importedPads.forEach((pad, idx) => {
          const cloned = JSON.parse(JSON.stringify(pad));
          cloned.id = `pad-${stamp}-${idx}`;
          if (targetCatId && (!cloned.category || cloned.category === 'all')) {
            cloned.category = targetCatId;
          }
          currentConfig.pads.push(cloned);
        });

        saveConfigToDisk(currentConfig);
        registerAllGlobalShortcuts();
        return {
          ok: true,
          config: currentConfig,
          partialCategory: true,
          importedPadsCount: importedPads.length
        };
      }

      const mergedConfig = JSON.parse(JSON.stringify(bundle.config));
      if (!mergedConfig.settings || typeof mergedConfig.settings !== 'object') {
        mergedConfig.settings = {};
      }
      const localSettings = (currentConfig && currentConfig.settings) || {};
      const preserveLocalKeys = [
        'physicalMicDeviceId',
        'headphoneOutputDeviceId',
        'virtualInjectionSinkId',
        'broadcastOutputDeviceId',
        'gameInjectionActive',
        'injectionMode',
        'masterSoundboardVolume',
        'micVolume',
        'soundboardInjectionVolume',
        'voiceInjectionVolume',
        'micPassthroughEnabled'
      ];
      for (const k of preserveLocalKeys) {
        if (localSettings[k] !== undefined) {
          mergedConfig.settings[k] = localSettings[k];
        }
      }

      saveConfigToDisk(mergedConfig);
      registerAllGlobalShortcuts();
      return {
        ok: true,
        config: currentConfig,
        partialCategory: false,
        importedPadsCount: Array.isArray(currentConfig.pads) ? currentConfig.pads.length : 0
      };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('window:toggle-overlay', async (_event, enable) => {
    const state = toggleOverlayMode(enable !== undefined ? enable : !isOverlayMode);
    return { ok: true, overlay: state };
  });

  ipcMain.handle('window:set-opacity', async (_event, opacity) => {
    const clamped = Math.max(0.30, Math.min(1.0, Number(opacity) || 1.0));
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setOpacity(clamped);
    }
    return { ok: true, opacity: clamped };
  });

  ipcMain.handle('window:minimize-to-tray', async () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.hide();
      notifyLowResourceState(true);
      updateTrayMenu();
    }
    return { ok: true };
  });

  // Contrôles de la barre de titre Frameless
  ipcMain.handle('window:minimize', async () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.minimize();
    return { ok: true };
  });

  ipcMain.handle('window:maximize-toggle', async () => {
    if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, maximized: false };
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize();
    } else {
      mainWindow.maximize();
    }
    return { ok: true, maximized: mainWindow.isMaximized() };
  });

  ipcMain.handle('window:close', async () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
    return { ok: true };
  });

  // Micro-notification In-Game OSD (transparent click-through)
  ipcMain.on('osd:notify', (_event, payload) => {
    showInGameOsd(payload || {});
  });

  // Stream Deck Mobile Wi-Fi Local (QR Code + WebSocket)
  ipcMain.handle('mobile:get-status', async () => {
    return mobileServer.getStatus();
  });

  ipcMain.handle('mobile:toggle-server', async (_event, enable, preferredIp) => {
    if (preferredIp) mobileServer.setPreferredIp(preferredIp);
    const port = Number(currentConfig?.settings?.mobileDeckPort) || 38500;
    const status = enable ? await mobileServer.start(port) : await mobileServer.stop();
    if (currentConfig?.settings) {
      currentConfig.settings.mobileDeckEnabled = Boolean(status.running);
      saveConfigToDisk(currentConfig);
    }
    return status;
  });

  ipcMain.handle('mobile:regenerate-token', async (_event, preferredIp) => {
    if (preferredIp) mobileServer.setPreferredIp(preferredIp);
    return mobileServer.regenerateToken();
  });

  ipcMain.handle('mobile:set-ip', async (_event, preferredIp) => {
    return mobileServer.setPreferredIp(preferredIp);
  });

  ipcMain.on('mobile:sync-state', (_event, snapshot) => {
    mobileServer.updateState(snapshot);
  });

  // Auto-Updater GitHub Releases (electron-updater)
  ipcMain.handle('updater:get-status', async () => ({ ...updaterState }));
  ipcMain.handle('updater:check', async () => checkForAppUpdates(false));
  ipcMain.handle('updater:install-now', async () => installAppUpdateNow());
}

// ============================================================================
// AUTO-UPDATER GITHUB RELEASES (ELECTRON-UPDATER)
// ============================================================================
function emitUpdaterState() {
  safeSend('updater:status-changed', { ...updaterState });
}

async function checkForAppUpdates(silent = false) {
  updaterState.currentVersion = app.getVersion();
  updaterState.checkedAt = new Date().toISOString();

  if (!app.isPackaged) {
    updaterState.status = 'dev-mode';
    updaterState.error = null;
    if (!silent) emitUpdaterState();
    return { ok: true, devMode: true, state: { ...updaterState } };
  }

  if (!autoUpdater) {
    updaterState.status = 'error';
    updaterState.error = 'Module auto-updater absent.';
    if (!silent) emitUpdaterState();
    return { ok: false, error: updaterState.error, state: { ...updaterState } };
  }

  try {
    await autoUpdater.checkForUpdates();
    return { ok: true, state: { ...updaterState } };
  } catch (err) {
    updaterState.status = 'error';
    updaterState.error = err?.message || String(err);
    if (!silent) emitUpdaterState();
    return { ok: false, error: updaterState.error, state: { ...updaterState } };
  }
}

function installAppUpdateNow() {
  if (!autoUpdater || updaterState.status !== 'downloaded') {
    return { ok: false, error: 'Aucune mise à jour prête à installer.' };
  }
  isQuitting = true;
  performEmergencyCleanup();
  setImmediate(() => {
    try {
      autoUpdater.quitAndInstall(false, true);
    } catch (err) {
      console.error('[AutoUpdater] Erreur quitAndInstall:', err.message);
    }
  });
  return { ok: true };
}

function initAutoUpdater() {
  updaterState.currentVersion = app.getVersion();
  if (!autoUpdater) return;

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.allowDowngrade = false;
  // Option 5C : autorise les mises à jour automatiques sur les releases GitHub non signées
  autoUpdater.verifyUpdateCodeSignature = async () => null;
  autoUpdater.logger = console;

  autoUpdater.on('checking-for-update', () => {
    updaterState.status = 'checking';
    updaterState.error = null;
    emitUpdaterState();
  });

  autoUpdater.on('update-available', (info) => {
    const nextVer = info?.version ? String(info.version).trim() : null;
    if (!nextVer || nextVer === app.getVersion()) {
      updaterState.status = 'not-available';
      updaterState.availableVersion = null;
      updaterState.percent = 0;
      updaterState.error = null;
      emitUpdaterState();
      updateTrayMenu();
      return;
    }
    updaterState.status = 'available';
    updaterState.availableVersion = nextVer;
    updaterState.percent = 0;
    updaterState.error = null;
    emitUpdaterState();
    updateTrayMenu();
  });

  autoUpdater.on('update-not-available', () => {
    updaterState.status = 'not-available';
    updaterState.availableVersion = null;
    updaterState.percent = 0;
    updaterState.error = null;
    emitUpdaterState();
    updateTrayMenu();
  });

  autoUpdater.on('download-progress', (progress) => {
    if (!updaterState.availableVersion || updaterState.availableVersion === app.getVersion()) return;
    updaterState.status = 'downloading';
    updaterState.percent = Math.max(0, Math.min(100, Number(progress?.percent) || 0));
    updaterState.transferredBytes = Number(progress?.transferred) || 0;
    updaterState.totalBytes = Number(progress?.total) || 0;
    emitUpdaterState();
  });

  autoUpdater.on('update-downloaded', (info) => {
    const nextVer = info?.version ? String(info.version).trim() : updaterState.availableVersion;
    if (!nextVer || nextVer === app.getVersion()) {
      updaterState.status = 'not-available';
      updaterState.availableVersion = null;
      updaterState.percent = 0;
      updaterState.error = null;
      emitUpdaterState();
      updateTrayMenu();
      return;
    }
    updaterState.status = 'downloaded';
    updaterState.availableVersion = nextVer;
    updaterState.percent = 100;
    updaterState.error = null;
    emitUpdaterState();
    updateTrayMenu();
  });

  autoUpdater.on('error', (err) => {
    updaterState.status = 'error';
    updaterState.error = err?.message || 'Erreur réseau auto-update';
    emitUpdaterState();
    updateTrayMenu();
  });

  if (app.isPackaged) {
    setTimeout(() => {
      checkForAppUpdates(true).catch(() => {});
    }, 4500);
    updaterPeriodicTimer = setInterval(() => {
      checkForAppUpdates(true).catch(() => {});
    }, 4 * 60 * 60 * 1000);
  }
}

// ============================================================================
// APPLICATION LIFECYCLE & FAIL-SAFE OS MICROPHONE RESTORE
// ============================================================================
if (gotSingleInstanceLock) {
  app.whenReady().then(async () => {
    ensureDirectoriesAndDefaultConfig();
    await nativeBridge.initialize();

    // Start hardware-level Win32 keyboard hook for DirectX/Vulkan fullscreen games & Hold-to-play
    nativeBridge.on('key-event', (evt) => {
      if (shortcutCaptureMode && evt.type === 'keydown') {
        safeSend('shortcut:captured-raw', evt);
        return;
      }
      dispatchShortcutEvent(evt.accelerator, evt.type);
    });
    nativeBridge.startLowLevelKeyHook();

    setupIpcHandlers();
    createMainWindow();
    createOsdWindow();

    mobileServer.on('remote-action', (action) => {
      safeSend('mobile:remote-action', action);
    });
    mobileServer.on('clients-changed', (info) => {
      safeSend('mobile:status-changed', info);
    });
    if (currentConfig?.settings?.mobileDeckEnabled) {
      mobileServer.start(Number(currentConfig.settings.mobileDeckPort) || 38500).catch(() => {});
    }

    try {
      const icon = createTrayIcon();
      if (icon && !icon.isEmpty()) {
        tray = new Tray(icon);
        tray.on('double-click', () => {
          if (mainWindow) {
            mainWindow.show();
            mainWindow.focus();
            notifyLowResourceState(false);
            updateTrayMenu();
          }
        });
        updateTrayMenu();
      }
    } catch (err) {
      console.warn('[Main] Tray init warning:', err.message);
    }

    registerAllGlobalShortcuts();
    initAutoUpdater();
  });
}

function performEmergencyCleanup() {
  if (!gotSingleInstanceLock) return;
  if (emergencyCleanupDone) return;
  emergencyCleanupDone = true;
  if (updaterPeriodicTimer) {
    clearInterval(updaterPeriodicTimer);
    updaterPeriodicTimer = null;
  }
  try {
    globalShortcut.unregisterAll();
  } catch (e) {
    // Ignore
  }
  try {
    if (osdHideTimer) clearTimeout(osdHideTimer);
    if (osdWindow && !osdWindow.isDestroyed()) {
      osdWindow.destroy();
      osdWindow = null;
    }
  } catch (_) {}
  try {
    mobileServer.stop();
  } catch (_) {}
  try {
    if (fs.existsSync(ROUTER_EXE_PATH)) {
      execFileSync(ROUTER_EXE_PATH, ['--restore-default'], { windowsHide: true, timeout: 2500 });
      console.log('[Main] Restauration automatique du microphone physique (ROG DELTA II) effectuée.');
    }
  } catch (err) {
    console.warn('[Main] Note restauration micro:', err.message);
  }
  nativeBridge.restoreOriginalMicrophoneSync();
}

app.on('will-quit', () => {
  isQuitting = true;
  performEmergencyCleanup();
});

app.on('before-quit', () => {
  isQuitting = true;
  performEmergencyCleanup();
});

process.on('SIGINT', () => {
  performEmergencyCleanup();
  process.exit(0);
});

process.on('SIGTERM', () => {
  performEmergencyCleanup();
  process.exit(0);
});

process.on('uncaughtException', (err) => {
  console.error('[Main] Exception non gérée:', err);
  performEmergencyCleanup();
});

process.on('unhandledRejection', (reason) => {
  console.error('[Main] Rejet de promesse non géré:', reason);
  performEmergencyCleanup();
});
