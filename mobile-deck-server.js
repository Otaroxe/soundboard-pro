'use strict';

const http = require('http');
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');

// ============================================================================
// GÉNÉRATEUR QR CODE SVG PUR JS (ISO/IEC 18004, BYTE MODE, ECC LEVEL L, V1-V6)
// ============================================================================
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(function initGaloisField() {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(ecCount) {
  let poly = [1];
  for (let i = 0; i < ecCount; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsEncodeBlock(dataBytes, ecCount) {
  const gen = rsGeneratorPoly(ecCount);
  const res = new Uint8Array(dataBytes.length + ecCount);
  res.set(dataBytes, 0);
  for (let i = 0; i < dataBytes.length; i++) {
    const coef = res[i];
    if (coef !== 0) {
      for (let j = 0; j < gen.length; j++) {
        res[i + j] ^= gfMul(gen[j], coef);
      }
    }
  }
  return res.slice(dataBytes.length);
}

// Version tables for ECC Level L (Byte mode, versions 1..6)
const QR_VERSIONS_L = [
  { version: 1, size: 21, dataBytes: 19, ecPerBlock: 7, blocks: 1, blockData: [19], align: [] },
  { version: 2, size: 25, dataBytes: 34, ecPerBlock: 10, blocks: 1, blockData: [34], align: [6, 18] },
  { version: 3, size: 29, dataBytes: 55, ecPerBlock: 15, blocks: 1, blockData: [55], align: [6, 22] },
  { version: 4, size: 33, dataBytes: 80, ecPerBlock: 20, blocks: 1, blockData: [80], align: [6, 26] },
  { version: 5, size: 37, dataBytes: 108, ecPerBlock: 26, blocks: 1, blockData: [108], align: [6, 30] },
  { version: 6, size: 41, dataBytes: 136, ecPerBlock: 18, blocks: 2, blockData: [68, 68], align: [6, 34] }
];

function computeFormatInfoBits(maskPattern) {
  // ECC Level L = 0b01
  const data = (0b01 << 3) | (maskPattern & 0x7);
  let rem = data << 10;
  const poly = 0x537;
  for (let i = 14; i >= 10; i--) {
    if ((rem >> i) & 1) {
      rem ^= poly << (i - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function buildQrCodewords(textBytes, verInfo) {
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) {
      bits.push((val >> i) & 1);
    }
  };

  // Mode Byte (0100) + 8-bit length (for V1..V9)
  pushBits(0b0100, 4);
  pushBits(textBytes.length, 8);
  for (const byte of textBytes) {
    pushBits(byte, 8);
  }

  const maxBits = verInfo.dataBytes * 8;
  // Terminator (up to 4 zero bits)
  const termLen = Math.min(4, maxBits - bits.length);
  pushBits(0, termLen);
  // Byte align
  while (bits.length % 8 !== 0) bits.push(0);

  const dataStream = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    dataStream.push(b);
  }

  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (dataStream.length < verInfo.dataBytes) {
    dataStream.push(padBytes[padIdx % 2]);
    padIdx++;
  }

  // Split into blocks and compute Reed-Solomon ECC
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (const blkLen of verInfo.blockData) {
    const slice = Uint8Array.from(dataStream.slice(offset, offset + blkLen));
    dataBlocks.push(slice);
    ecBlocks.push(rsEncodeBlock(slice, verInfo.ecPerBlock));
    offset += blkLen;
  }

  const finalCodewords = [];
  const maxDataLen = Math.max(...verInfo.blockData);
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of dataBlocks) {
      if (i < blk.length) finalCodewords.push(blk[i]);
    }
  }
  for (let i = 0; i < verInfo.ecPerBlock; i++) {
    for (const ec of ecBlocks) {
      if (i < ec.length) finalCodewords.push(ec[i]);
    }
  }

  return finalCodewords;
}

function createQrMatrix(text) {
  const textBytes = Buffer.from(String(text || ''), 'utf8');
  const verInfo = QR_VERSIONS_L.find((v) => textBytes.length + 2 <= v.dataBytes) || QR_VERSIONS_L[QR_VERSIONS_L.length - 1];
  if (textBytes.length + 2 > verInfo.dataBytes) {
    throw new Error('URL trop longue pour un QR Code V6 ECC-L');
  }

  const size = verInfo.size;
  const base = Array.from({ length: size }, () => new Uint8Array(size));
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

  const setFunc = (r, c, val) => {
    if (r >= 0 && r < size && c >= 0 && c < size) {
      base[r][c] = val ? 1 : 0;
      isFunc[r][c] = 1;
    }
  };

  const placeFinder = (top, left) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const isDark = inOuter && (
          dr === 0 || dr === 6 || dc === 0 || dc === 6 ||
          (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)
        );
        setFunc(r, c, isDark ? 1 : 0);
      }
    }
  };

  placeFinder(0, 0);
  placeFinder(0, size - 7);
  placeFinder(size - 7, 0);

  // Alignment patterns
  for (const ar of verInfo.align) {
    for (const ac of verInfo.align) {
      if (isFunc[ar][ac]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const isDark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFunc(ar + dr, ac + dc, isDark ? 1 : 0);
        }
      }
    }
  }

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    const dark = i % 2 === 0 ? 1 : 0;
    if (!isFunc[6][i]) setFunc(6, i, dark);
    if (!isFunc[i][6]) setFunc(i, 6, dark);
  }

  // Reserve format info zones
  for (let i = 0; i <= 8; i++) {
    if (!isFunc[8][i]) setFunc(8, i, 0);
    if (!isFunc[i][8]) setFunc(i, 8, 0);
  }
  for (let i = 0; i < 8; i++) {
    setFunc(8, size - 1 - i, 0);
    if (i < 7) setFunc(size - 1 - i, 8, 0);
  }

  // Dark module
  setFunc(size - 8, 8, 1);

  // Place data bits in zig-zag
  const codewords = buildQrCodewords(textBytes, verInfo);
  const dataBits = [];
  for (const cw of codewords) {
    for (let i = 7; i >= 0; i--) dataBits.push((cw >> i) & 1);
  }

  let bitIdx = 0;
  let upward = true;
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? (size - 1 - step) : step;
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc;
        if (!isFunc[r][c]) {
          base[r][c] = bitIdx < dataBits.length ? dataBits[bitIdx++] : 0;
        }
      }
    }
    upward = !upward;
  }

  const applyMask = (mask) => {
    const mat = base.map((row) => Uint8Array.from(row));
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (isFunc[r][c]) continue;
        let invert = false;
        switch (mask) {
          case 0: invert = (r + c) % 2 === 0; break;
          case 1: invert = r % 2 === 0; break;
          case 2: invert = c % 3 === 0; break;
          case 3: invert = (r + c) % 3 === 0; break;
          case 4: invert = (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0; break;
          case 5: invert = ((r * c) % 2) + ((r * c) % 3) === 0; break;
          case 6: invert = (((r * c) % 2) + ((r * c) % 3)) % 2 === 0; break;
          case 7: invert = (((r + c) % 2) + ((r * c) % 3)) % 2 === 0; break;
        }
        if (invert) mat[r][c] ^= 1;
      }
    }

    // Write format info bits (bit 14 MSB .. bit 0 LSB)
    const fmt = computeFormatInfoBits(mask);
    const tlCoords = [
      [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
      [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]
    ];
    for (let i = 0; i < 15; i++) {
      const bit = (fmt >> (14 - i)) & 1;
      const [tr, tc] = tlCoords[i];
      mat[tr][tc] = bit;
      if (i < 7) {
        mat[size - 1 - i][8] = bit;
      } else {
        mat[8][size - 15 + i] = bit;
      }
    }
    mat[size - 8][8] = 1;
    return mat;
  };

  const scorePenalty = (mat) => {
    let score = 0;
    // Rule 1: Runs of same color
    for (let r = 0; r < size; r++) {
      let run = 1;
      for (let c = 1; c < size; c++) {
        if (mat[r][c] === mat[r][c - 1]) {
          run++;
          if (run === 5) score += 3;
          else if (run > 5) score += 1;
        } else {
          run = 1;
        }
      }
    }
    for (let c = 0; c < size; c++) {
      let run = 1;
      for (let r = 1; r < size; r++) {
        if (mat[r][c] === mat[r - 1][c]) {
          run++;
          if (run === 5) score += 3;
          else if (run > 5) score += 1;
        } else {
          run = 1;
        }
      }
    }
    // Rule 2: 2x2 blocks
    for (let r = 0; r < size - 1; r++) {
      for (let c = 0; c < size - 1; c++) {
        const v = mat[r][c];
        if (v === mat[r][c + 1] && v === mat[r + 1][c] && v === mat[r + 1][c + 1]) {
          score += 3;
        }
      }
    }
    // Rule 4: Dark ratio
    let dark = 0;
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) dark += mat[r][c];
    }
    const pct = (dark * 100) / (size * size);
    score += Math.floor(Math.abs(pct - 50) / 5) * 10;
    return score;
  };

  let bestMatrix = null;
  let bestScore = Infinity;
  for (let m = 0; m < 8; m++) {
    const candidate = applyMask(m);
    const sc = scorePenalty(candidate);
    if (sc < bestScore) {
      bestScore = sc;
      bestMatrix = candidate;
    }
  }

  return { version: verInfo.version, size, matrix: bestMatrix };
}

function generateQrSvg(text, quietZone = 3) {
  const { size, matrix } = createQrMatrix(text);
  const full = size + quietZone * 2;
  let paths = '';
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (matrix[r][c]) {
        paths += `M${c + quietZone},${r + quietZone}h1v1h-1z`;
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${full} ${full}" shape-rendering="crispEdges" role="img" aria-label="QR Code Stream Deck Mobile"><rect width="${full}" height="${full}" fill="#ffffff"/><path d="${paths}" fill="#090a0c"/></svg>`;
}

// ============================================================================
// DÉTECTION DES INTERFACES RÉSEAU LOCALES (IPv4)
// ============================================================================
function listLocalIpv4Interfaces() {
  const ifaces = os.networkInterfaces();
  const candidates = [];

  for (const [name, entries] of Object.entries(ifaces)) {
    if (!Array.isArray(entries)) continue;
    const lowerName = name.toLowerCase();
    const isVirtual = /vethernet|hyper-v|vmware|virtualbox|docker|wsl|loopback|tunnel|bluetooth|vpn|tap|tun/.test(lowerName);

    for (const info of entries) {
      const isV4 = info.family === 'IPv4' || info.family === 4;
      if (!isV4 || info.internal) continue;
      const ip = info.address;
      if (ip.startsWith('169.254.')) continue;

      let priority = 0;
      if (ip.startsWith('192.168.')) priority += 100;
      else if (ip.startsWith('10.')) priority += 80;
      else if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)) priority += 60;
      if (!isVirtual) priority += 50;
      if (/wi-?fi|wlan|wireless|ethernet|eth|en\d/i.test(name)) priority += 20;

      candidates.push({ name, ip, priority, isVirtual });
    }
  }

  candidates.sort((a, b) => b.priority - a.priority);
  return candidates;
}

// ============================================================================
// MINI-APPLICATION WEB TACTILE POUR SMARTPHONE / TABLETTE
// ============================================================================
function buildMobileDeckHtml(token) {
  const safeToken = JSON.stringify(token);
  return `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <meta name="theme-color" content="#090a0c" />
  <title>Soundboard Pro — Stream Deck Mobile</title>
  <style>
    :root {
      --bg: #090a0c;
      --surface: #12151c;
      --card: #161a24;
      --border: rgba(255,255,255,0.1);
      --accent: #38bdf8;
      --text: #f3f4f6;
      --muted: #94a3b8;
      --danger: #ef4444;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; -webkit-tap-highlight-color: transparent; user-select: none; }
    html, body {
      height: 100%;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      overflow: hidden;
    }
    .app {
      display: flex;
      flex-direction: column;
      height: 100dvh;
      padding: env(safe-area-inset-top) 0 env(safe-area-inset-bottom);
    }
    .topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 10px 12px;
      background: var(--surface);
      border-bottom: 1px solid var(--border);
      flex-shrink: 0;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 8px;
      font-weight: 800;
      font-size: 13px;
      letter-spacing: 0.04em;
    }
    .status-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #f59e0b;
      box-shadow: 0 0 8px rgba(245,158,11,0.5);
    }
    .status-dot.online {
      background: #22c55e;
      box-shadow: 0 0 10px rgba(34,197,94,0.65);
    }
    .kill-btn {
      background: rgba(239,68,68,0.18);
      border: 1px solid rgba(239,68,68,0.55);
      color: #fecaca;
      font-weight: 800;
      font-size: 12px;
      padding: 8px 14px;
      border-radius: 10px;
      cursor: pointer;
    }
    .kill-btn:active { background: var(--danger); color: #fff; transform: scale(0.96); }
    .cats {
      display: flex;
      gap: 6px;
      overflow-x: auto;
      padding: 8px 12px;
      background: rgba(18,21,28,0.7);
      border-bottom: 1px solid var(--border);
      flex-shrink: 0;
      scrollbar-width: none;
    }
    .cats::-webkit-scrollbar { display: none; }
    .cat-btn {
      flex-shrink: 0;
      background: transparent;
      border: 1px solid var(--border);
      color: var(--muted);
      padding: 6px 12px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    .cat-btn.active {
      background: #1f2736;
      border-color: var(--accent);
      color: #fff;
    }
    .grid-wrap {
      flex: 1;
      overflow-y: auto;
      padding: 12px;
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 10px;
    }
    @media (min-width: 600px) {
      .grid { grid-template-columns: repeat(4, minmax(0, 1fr)); }
    }
    @media (min-width: 900px) {
      .grid { grid-template-columns: repeat(6, minmax(0, 1fr)); }
    }
    .pad {
      --pc: #38bdf8;
      position: relative;
      aspect-ratio: 1 / 1;
      border-radius: 14px;
      background: var(--card);
      border: 1.5px solid color-mix(in srgb, var(--pc) 35%, rgba(255,255,255,0.08));
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 6px;
      padding: 8px;
      overflow: hidden;
      cursor: pointer;
      transition: transform 90ms ease, box-shadow 140ms ease, border-color 140ms ease;
    }
    .pad:active { transform: scale(0.93); }
    .pad.playing {
      border-color: var(--pc);
      box-shadow: 0 0 22px color-mix(in srgb, var(--pc) 48%, transparent), inset 0 0 18px color-mix(in srgb, var(--pc) 20%, transparent);
    }
    .pad-bg {
      position: absolute;
      inset: 0;
      background-size: cover;
      background-position: center;
      opacity: 0.34;
      z-index: 0;
    }
    .pad-bg-grad {
      position: absolute;
      inset: 0;
      background: linear-gradient(to top, rgba(9,10,12,0.88), rgba(9,10,12,0.18));
      z-index: 0;
    }
    .pad-fav {
      position: absolute;
      top: 6px;
      right: 7px;
      font-size: 11px;
      color: #fbbf24;
      z-index: 2;
    }
    .pad-emoji {
      position: relative;
      z-index: 2;
      font-size: 28px;
      line-height: 1;
    }
    .pad-name {
      position: relative;
      z-index: 2;
      font-size: 11px;
      font-weight: 700;
      text-align: center;
      color: #f8fafc;
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
      text-shadow: 0 1px 4px rgba(0,0,0,0.8);
    }
    .bottom {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 10px 12px;
      background: var(--surface);
      border-top: 1px solid var(--border);
      flex-shrink: 0;
    }
    .vol-wrap {
      display: flex;
      align-items: center;
      gap: 8px;
      flex: 1;
      font-size: 12px;
    }
    .vol-wrap input[type="range"] {
      flex: 1;
      accent-color: var(--accent);
      height: 6px;
    }
    .vol-val {
      font-family: ui-monospace, Consolas, monospace;
      font-size: 11px;
      min-width: 34px;
      text-align: right;
    }
    .fx-select {
      background: var(--card);
      border: 1px solid var(--border);
      color: var(--text);
      padding: 7px 8px;
      border-radius: 8px;
      font-size: 12px;
    }
    .empty {
      grid-column: 1 / -1;
      text-align: center;
      color: var(--muted);
      padding: 36px 16px;
      font-size: 13px;
    }
  </style>
</head>
<body>
  <div class="app">
    <div class="topbar">
      <div class="brand">
        <span id="dot" class="status-dot"></span>
        <span>⚡ SOUNDBOARD DECK</span>
      </div>
      <button id="btn-kill" class="kill-btn">🛑 KILL ALL</button>
    </div>
    <div id="cats" class="cats"></div>
    <div class="grid-wrap"><div id="grid" class="grid"></div></div>
    <div class="bottom">
      <div class="vol-wrap">
        <span>🔊</span>
        <input id="vol" type="range" min="0" max="200" step="1" value="90" />
        <span id="vol-val" class="vol-val">90%</span>
      </div>
      <select id="fx" class="fx-select" aria-label="Voix Live">
        <option value="none">🎙️ Naturel</option>
        <option value="ultra_deep">🌋 Léviathan</option>
        <option value="demon">👹 Démon</option>
        <option value="giant">🗿 Titan</option>
        <option value="narrator">🎬 Cinéma</option>
        <option value="vader">🖤 Sith</option>
        <option value="monster">👾 Monstre</option>
        <option value="anime">🌸 Aiguë</option>
        <option value="helium">🎈 Hélium</option>
        <option value="ultra_high">🐿️ Écureuil</option>
        <option value="mini_squeak">🐭 Souris</option>
        <option value="robot">🤖 Robot</option>
        <option value="cyborg">🦾 Cyborg</option>
        <option value="alien">👽 Alien</option>
        <option value="arcade">🕹️ 8-Bit</option>
        <option value="glitch">⚡ Glitch</option>
        <option value="synth_choir">🎹 Chœur</option>
        <option value="radio">📻 Radio</option>
        <option value="telephone">☎️ Tél.</option>
        <option value="vintage_radio">🎙️ Années 50</option>
        <option value="megaphone">📢 Méga</option>
        <option value="intercom">🛫 Intercom</option>
        <option value="stadium">🏟️ Stade</option>
        <option value="reverb">🌌 Cathédrale</option>
        <option value="cave">🦇 Grotte</option>
        <option value="ghost">👻 Fantôme</option>
        <option value="underwater">🌊 Sous l'Eau</option>
        <option value="celestial">✨ Céleste</option>
      </select>
    </div>
  </div>
  <script>
    const TOKEN = ${safeToken};
    let ws = null;
    let stateData = { categories: [], pads: [], playingPadIds: [], masterVolume: 90, liveVoiceFx: 'none' };
    let activeCat = 'all';

    function vibrate(ms) { try { navigator.vibrate && navigator.vibrate(ms); } catch (_) {} }

    function sendAction(payload) {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(payload));
        return;
      }
      fetch('/api/action?t=' + encodeURIComponent(TOKEN), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }).catch(() => {});
    }

    function renderCats() {
      const box = document.getElementById('cats');
      box.innerHTML = '';
      const list = [{ id: 'all', name: 'Tous', icon: '⚡' }, { id: '__fav__', name: 'Favoris', icon: '⭐' }];
      for (const c of (stateData.categories || [])) {
        if (c.id === 'all') continue;
        list.push(c);
      }
      for (const c of list) {
        const b = document.createElement('button');
        b.className = 'cat-btn' + (activeCat === c.id ? ' active' : '');
        b.textContent = (c.icon || '') + ' ' + c.name;
        b.onclick = () => { activeCat = c.id; renderCats(); renderGrid(); };
        box.appendChild(b);
      }
    }

    function renderGrid() {
      const grid = document.getElementById('grid');
      grid.innerHTML = '';
      const playingSet = new Set(stateData.playingPadIds || []);
      const pads = (stateData.pads || []).filter((p) => {
        if (!p.hasAudio) return false;
        if (activeCat === '__fav__') return Boolean(p.favorite);
        if (activeCat === 'all') return true;
        return p.category === activeCat;
      });
      pads.sort((a, b) => (b.favorite ? 1 : 0) - (a.favorite ? 1 : 0));

      if (!pads.length) {
        grid.innerHTML = '<div class="empty">Aucun pad dans cette catégorie.</div>';
        return;
      }

      for (const pad of pads) {
        const el = document.createElement('button');
        el.className = 'pad' + (playingSet.has(pad.id) ? ' playing' : '');
        el.style.setProperty('--pc', pad.color || '#38bdf8');
        if (pad.imageFile) {
          const bg = document.createElement('div');
          bg.className = 'pad-bg';
          bg.style.backgroundImage = 'url(/api/pad-image/' + encodeURIComponent(pad.imageFile) + '?t=' + encodeURIComponent(TOKEN) + ')';
          el.appendChild(bg);
          const grad = document.createElement('div');
          grad.className = 'pad-bg-grad';
          el.appendChild(grad);
        }
        if (pad.favorite) {
          const f = document.createElement('span');
          f.className = 'pad-fav';
          f.textContent = '★';
          el.appendChild(f);
        }
        if (!pad.imageFile) {
          const em = document.createElement('span');
          em.className = 'pad-emoji';
          em.textContent = pad.emoji || '🔊';
          el.appendChild(em);
        }
        const nm = document.createElement('span');
        nm.className = 'pad-name';
        nm.textContent = pad.name || 'Pad';
        el.appendChild(nm);

        if (pad.mode === 'hold') {
          el.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            vibrate(14);
            sendAction({ action: 'pad', padId: pad.id, eventType: 'keydown' });
          });
          const rel = () => sendAction({ action: 'pad', padId: pad.id, eventType: 'keyup' });
          el.addEventListener('pointerup', rel);
          el.addEventListener('pointercancel', rel);
          el.addEventListener('pointerleave', rel);
        } else {
          el.addEventListener('click', () => {
            vibrate(16);
            sendAction({ action: 'pad', padId: pad.id, eventType: 'keydown' });
          });
        }
        grid.appendChild(el);
      }
    }

    const MOBILE_THEMES = {
      obsidian:  { bg: '#090b0f', surface: '#12151c', card: '#161b24', accent: '#38bdf8', text: '#f8fafc', muted: '#94a3b8' },
      cyberpunk: { bg: '#090614', surface: '#130d27', card: '#1a1135', accent: '#00f0ff', text: '#ffffff', muted: '#c4b5fd' },
      tactical:  { bg: '#0d110e', surface: '#161c18', card: '#1d2620', accent: '#f59e0b', text: '#f4f7f0', muted: '#9aa794' },
      glass:     { bg: '#0c1427', surface: '#14203b', card: '#1c2c4f', accent: '#7dd3fc', text: '#ffffff', muted: '#cbd5e1' },
      crimson:   { bg: '#0b0a0d', surface: '#16141a', card: '#1f1b24', accent: '#ff2e4c', text: '#fafafa', muted: '#a1a1aa' },
      emerald:   { bg: '#070d0b', surface: '#0f1b17', card: '#152721', accent: '#10b981', text: '#f0fdf4', muted: '#86efac' },
      sunset:    { bg: '#110d0b', surface: '#1e1714', card: '#29201b', accent: '#fb923c', text: '#fffaf5', muted: '#c8b2a2' },
      arctic:    { bg: '#eef2f7', surface: '#f8fafc', card: '#ffffff', accent: '#0284c7', text: '#0f172a', muted: '#475569' }
    };

    function applyState(s) {
      if (!s || typeof s !== 'object') return;
      stateData = s;
      const th = MOBILE_THEMES[s.theme] || MOBILE_THEMES.obsidian;
      const r = document.documentElement.style;
      r.setProperty('--bg', th.bg);
      r.setProperty('--surface', th.surface);
      r.setProperty('--card', th.card);
      r.setProperty('--accent', th.accent);
      r.setProperty('--text', th.text);
      r.setProperty('--muted', th.muted);
      const vol = document.getElementById('vol');
      const volVal = document.getElementById('vol-val');
      if (document.activeElement !== vol && typeof s.masterVolume === 'number') {
        vol.value = Math.round(s.masterVolume);
        volVal.textContent = Math.round(s.masterVolume) + '%';
      }
      const fx = document.getElementById('fx');
      if (s.liveVoiceFx && document.activeElement !== fx) fx.value = s.liveVoiceFx;
      renderCats();
      renderGrid();
    }

    function connectWs() {
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const url = proto + '//' + location.host + '/ws?t=' + encodeURIComponent(TOKEN);
      ws = new WebSocket(url);
      ws.onopen = () => document.getElementById('dot').classList.add('online');
      ws.onmessage = (evt) => {
        try {
          const msg = JSON.parse(evt.data);
          if (msg && msg.type === 'state') applyState(msg.data);
        } catch (_) {}
      };
      ws.onclose = () => {
        document.getElementById('dot').classList.remove('online');
        setTimeout(connectWs, 1600);
      };
    }

    document.getElementById('btn-kill').onclick = () => {
      vibrate([25, 30, 25]);
      sendAction({ action: 'panic' });
    };
    let volTimer = null;
    document.getElementById('vol').oninput = (e) => {
      const val = Number(e.target.value);
      document.getElementById('vol-val').textContent = val + '%';
      clearTimeout(volTimer);
      volTimer = setTimeout(() => sendAction({ action: 'volume', value: val }), 50);
    };
    document.getElementById('fx').onchange = (e) => {
      vibrate(12);
      sendAction({ action: 'voice-fx', fx: e.target.value });
    };

    fetch('/api/state?t=' + encodeURIComponent(TOKEN)).then((r) => r.json()).then(applyState).catch(() => {});
    connectWs();
  </script>
</body>
</html>`;
}

// ============================================================================
// SERVEUR HTTP + WEBSOCKET RFC 6455 (SANS DÉPENDANCE EXTERNE)
// ============================================================================
const IMAGE_MIME_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif'
};

class MobileDeckServer extends EventEmitter {
  constructor(options = {}) {
    super();
    this.imagesDir = options.imagesDir || '';
    this.port = options.port || 38500;
    this.token = crypto.randomBytes(4).toString('hex');
    this.preferredIp = null;
    this.server = null;
    this.running = false;
    this.clients = new Set();
    this.lastState = {
      categories: [],
      pads: [],
      playingPadIds: [],
      masterVolume: 90,
      liveVoiceFx: 'none',
      theme: 'obsidian'
    };
  }

  getClientCount() {
    return this.clients.size;
  }

  setPreferredIp(ip) {
    this.preferredIp = ip || null;
    return this.getStatus();
  }

  regenerateToken() {
    this.token = crypto.randomBytes(4).toString('hex');
    for (const sock of this.clients) {
      try { sock.destroy(); } catch (_) {}
    }
    this.clients.clear();
    this.emit('clients-changed', { clientsCount: 0 });
    return this.getStatus();
  }

  getStatus() {
    const interfaces = listLocalIpv4Interfaces();
    const chosen = (this.preferredIp && interfaces.find((i) => i.ip === this.preferredIp)?.ip)
      || (interfaces[0] ? interfaces[0].ip : '127.0.0.1');
    const primaryUrl = `http://${chosen}:${this.port}/?t=${this.token}`;
    const urls = interfaces.map((i) => ({
      name: i.name,
      ip: i.ip,
      isVirtual: i.isVirtual,
      url: `http://${i.ip}:${this.port}/?t=${this.token}`
    }));

    let qrSvg = '';
    if (this.running) {
      try {
        qrSvg = generateQrSvg(primaryUrl);
      } catch (err) {
        console.warn('[MobileDeck] QR generation error:', err.message);
      }
    }

    return {
      running: this.running,
      port: this.port,
      token: this.token,
      primaryIp: chosen,
      primaryUrl,
      urls,
      interfaces,
      qrSvg,
      clientsCount: this.clients.size
    };
  }

  updateState(snapshot) {
    if (snapshot && typeof snapshot === 'object') {
      this.lastState = snapshot;
    }
    if (this.running && this.clients.size > 0) {
      this.broadcastJson({ type: 'state', data: this.lastState });
    }
  }

  encodeWsTextFrame(text) {
    const payload = Buffer.from(text, 'utf8');
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[0] = 0x81;
      header[1] = len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x81;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x81;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    return Buffer.concat([header, payload]);
  }

  broadcastJson(obj) {
    if (this.clients.size === 0) return;
    const frame = this.encodeWsTextFrame(JSON.stringify(obj));
    for (const sock of this.clients) {
      if (!sock.destroyed && sock.writable) {
        try { sock.write(frame); } catch (_) {}
      }
    }
  }

  handleWsUpgrade(req, socket) {
    const parsedUrl = new URL(req.url || '/', `http://localhost:${this.port}`);
    if (parsedUrl.pathname !== '/ws' || parsedUrl.searchParams.get('t') !== this.token) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.destroy();
      return;
    }

    const accept = crypto
      .createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');

    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );

    this.clients.add(socket);
    this.emit('clients-changed', { clientsCount: this.clients.size });

    // Send initial state snapshot
    try {
      socket.write(this.encodeWsTextFrame(JSON.stringify({ type: 'state', data: this.lastState })));
    } catch (_) {}

    let recvBuf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      recvBuf = Buffer.concat([recvBuf, chunk]);
      while (recvBuf.length >= 2) {
        const opcode = recvBuf[0] & 0x0f;
        const masked = (recvBuf[1] & 0x80) !== 0;
        let payloadLen = recvBuf[1] & 0x7f;
        let offset = 2;

        if (payloadLen === 126) {
          if (recvBuf.length < 4) return;
          payloadLen = recvBuf.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (recvBuf.length < 10) return;
          payloadLen = Number(recvBuf.readBigUInt64BE(2));
          offset = 10;
        }

        const maskLen = masked ? 4 : 0;
        if (recvBuf.length < offset + maskLen + payloadLen) return;

        let payload = recvBuf.slice(offset + maskLen, offset + maskLen + payloadLen);
        if (masked) {
          const maskKey = recvBuf.slice(offset, offset + 4);
          const unmasked = Buffer.alloc(payloadLen);
          for (let i = 0; i < payloadLen; i++) {
            unmasked[i] = payload[i] ^ maskKey[i % 4];
          }
          payload = unmasked;
        }

        recvBuf = recvBuf.slice(offset + maskLen + payloadLen);

        if (opcode === 0x8) {
          try { socket.end(Buffer.from([0x88, 0x00])); } catch (_) {}
          return;
        }
        if (opcode === 0x9) {
          // Ping -> Pong
          const pong = Buffer.alloc(2 + payload.length);
          pong[0] = 0x8a;
          pong[1] = payload.length;
          payload.copy(pong, 2);
          try { socket.write(pong); } catch (_) {}
          continue;
        }
        if (opcode === 0x1) {
          try {
            const msg = JSON.parse(payload.toString('utf8'));
            if (msg && typeof msg === 'object' && msg.action) {
              this.emit('remote-action', msg);
            }
          } catch (_) {}
        }
      }
    });

    const cleanup = () => {
      if (this.clients.delete(socket)) {
        this.emit('clients-changed', { clientsCount: this.clients.size });
      }
    };
    socket.on('close', cleanup);
    socket.on('end', cleanup);
    socket.on('error', cleanup);
  }

  handleHttpRequest(req, res) {
    const parsedUrl = new URL(req.url || '/', `http://localhost:${this.port}`);
    const pathname = parsedUrl.pathname;
    const reqToken = parsedUrl.searchParams.get('t');

    if (reqToken !== this.token) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Accès refusé — scannez le QR Code affiché dans Soundboard Pro.');
      return;
    }

    if (pathname === '/' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(buildMobileDeckHtml(this.token));
      return;
    }

    if (pathname === '/api/state' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(JSON.stringify(this.lastState));
      return;
    }

    if (pathname === '/api/action' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => {
        if (body.length < 16384) body += c.toString('utf8');
      });
      req.on('end', () => {
        try {
          const msg = JSON.parse(body || '{}');
          if (msg && msg.action) {
            this.emit('remote-action', msg);
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        }
      });
      return;
    }

    if (pathname.startsWith('/api/pad-image/') && req.method === 'GET' && this.imagesDir) {
      const rawName = decodeURIComponent(pathname.slice('/api/pad-image/'.length));
      const safeName = path.basename(rawName);
      const ext = path.extname(safeName).toLowerCase();
      const mime = IMAGE_MIME_TYPES[ext];
      const fullPath = path.resolve(this.imagesDir, safeName);
      if (!mime || !fullPath.startsWith(path.resolve(this.imagesDir)) || !fs.existsSync(fullPath)) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'public, max-age=3600' });
      fs.createReadStream(fullPath).pipe(res);
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  }

  start(preferredPort = null) {
    if (this.running) return Promise.resolve(this.getStatus());
    if (preferredPort) this.port = preferredPort;

    return new Promise((resolve) => {
      this.server = http.createServer((req, res) => this.handleHttpRequest(req, res));
      this.server.on('upgrade', (req, socket) => this.handleWsUpgrade(req, socket));
      this.server.on('error', (err) => {
        if (err.code === 'EADDRINUSE' && this.port < 38550) {
          this.port += 1;
          this.server.listen(this.port, '0.0.0.0');
        } else {
          console.error('[MobileDeck] Erreur serveur:', err.message);
          this.running = false;
          resolve(this.getStatus());
        }
      });
      this.server.listen(this.port, '0.0.0.0', () => {
        this.running = true;
        console.log(`[MobileDeck] Serveur Wi-Fi actif sur 0.0.0.0:${this.port}`);
        resolve(this.getStatus());
      });
    });
  }

  stop() {
    if (!this.running && !this.server) return Promise.resolve(this.getStatus());
    for (const sock of this.clients) {
      try { sock.destroy(); } catch (_) {}
    }
    this.clients.clear();
    return new Promise((resolve) => {
      const srv = this.server;
      this.server = null;
      this.running = false;
      this.emit('clients-changed', { clientsCount: 0 });
      if (!srv) {
        resolve(this.getStatus());
        return;
      }
      srv.close(() => resolve(this.getStatus()));
    });
  }
}

module.exports = {
  MobileDeckServer,
  generateQrSvg,
  listLocalIpv4Interfaces
};
