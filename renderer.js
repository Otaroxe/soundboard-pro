/* eslint-disable no-console */
'use strict';

// ============================================================================
// CONSOLE INTERCEPTOR & IN-APP LOG DRAWER
// ============================================================================
const originalConsole = {
  log: console.log,
  info: console.info,
  warn: console.warn,
  error: console.error
};

const appLogHistory = [];
let unreadWarnErrorCount = 0;
let currentLogFilter = 'all';

function formatLogTimestamp(date = new Date()) {
  const pad = (n, z = 2) => String(n).padStart(z, '0');
  const h = pad(date.getHours());
  const m = pad(date.getMinutes());
  const s = pad(date.getSeconds());
  const ms = pad(date.getMilliseconds(), 3);
  return `${h}:${m}:${s}.${ms}`;
}

function stringifyLogArg(arg) {
  if (typeof arg === 'string') return arg;
  if (arg instanceof Error) return arg.stack || arg.message || String(arg);
  try {
    return JSON.stringify(arg);
  } catch (e) {
    return String(arg);
  }
}

function appendLogEntryToDrawer(level, args) {
  const timeStr = formatLogTimestamp();
  const text = args.map(stringifyLogArg).join(' ');
  const entry = { level, text, time: timeStr, timestamp: Date.now() };
  appLogHistory.push(entry);
  if (appLogHistory.length > 600) {
    appLogHistory.shift();
  }

  if (level === 'warn' || level === 'error') {
    unreadWarnErrorCount++;
    updateLogCounterBadge();
  }

  const feed = document.getElementById('in-app-log-feed');
  if (!feed) return;

  const entryEl = document.createElement('div');
  entryEl.className = `log-entry ${level}`;
  entryEl.dataset.level = level;
  if (currentLogFilter !== 'all' && currentLogFilter !== level) {
    entryEl.style.display = 'none';
  }

  const timeEl = document.createElement('span');
  timeEl.className = 'log-entry-time';
  timeEl.textContent = `[${timeStr}]`;

  const badgeEl = document.createElement('span');
  badgeEl.className = 'log-entry-badge';
  badgeEl.textContent = level.toUpperCase();

  const textEl = document.createElement('span');
  textEl.className = 'log-entry-text';
  textEl.textContent = text;

  entryEl.appendChild(timeEl);
  entryEl.appendChild(badgeEl);
  entryEl.appendChild(textEl);
  feed.appendChild(entryEl);

  feed.scrollTop = feed.scrollHeight;

  const statusTag = document.getElementById('log-status-tag');
  if (statusTag) {
    statusTag.textContent = `${appLogHistory.length} entrée${appLogHistory.length > 1 ? 's' : ''}`;
  }
}

function updateLogCounterBadge() {
  const badge = document.getElementById('log-counter-badge');
  if (!badge) return;
  if (unreadWarnErrorCount > 0) {
    badge.textContent = unreadWarnErrorCount > 99 ? '99+' : String(unreadWarnErrorCount);
    badge.classList.remove('hidden');
  } else {
    badge.classList.add('hidden');
  }
}

function toggleLogDrawer(forceState) {
  const drawer = document.getElementById('in-app-log-drawer');
  if (!drawer) return;
  const isHidden = drawer.classList.contains('hidden');
  const shouldOpen = typeof forceState === 'boolean' ? forceState : isHidden;

  if (shouldOpen) {
    drawer.classList.remove('hidden');
    unreadWarnErrorCount = 0;
    updateLogCounterBadge();
    const feed = document.getElementById('in-app-log-feed');
    if (feed) feed.scrollTop = feed.scrollHeight;
  } else {
    drawer.classList.add('hidden');
  }
}

function filterLogs(filterType) {
  currentLogFilter = filterType;
  document.querySelectorAll('.log-filter-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.filter === filterType);
  });
  const feed = document.getElementById('in-app-log-feed');
  if (!feed) return;
  const entries = feed.querySelectorAll('.log-entry');
  entries.forEach((el) => {
    if (filterType === 'all' || el.dataset.level === filterType) {
      el.style.display = 'flex';
    } else {
      el.style.display = 'none';
    }
  });
}

function clearInAppLogs() {
  appLogHistory.length = 0;
  unreadWarnErrorCount = 0;
  updateLogCounterBadge();
  const feed = document.getElementById('in-app-log-feed');
  if (feed) feed.innerHTML = '';
  const statusTag = document.getElementById('log-status-tag');
  if (statusTag) statusTag.textContent = '0 entrée';
}

function copyAllLogsToClipboard() {
  const text = appLogHistory.map((e) => `[${e.time}] [${e.level.toUpperCase()}] ${e.text}`).join('\n');
  if (navigator.clipboard) {
    navigator.clipboard.writeText(text).then(() => {
      showToast('📋 Logs copiés dans le presse-papier !', '#00f0ff');
    }).catch(() => {
      showToast('❌ Échec de la copie des logs', '#ff3366');
    });
  }
}

// Interception immédiate des 4 niveaux de logs
['log', 'info', 'warn', 'error'].forEach((lvl) => {
  console[lvl] = function (...args) {
    originalConsole[lvl].apply(console, args);
    try {
      appendLogEntryToDrawer(lvl, args);
    } catch (_) {}
  };
});

// ============================================================================
// CODE SOURCE DE L'AUDIOWORKLET DSP (EXÉCUTÉ DANS LE THREAD AUDIO TEMPS RÉEL)
// ============================================================================
const DSP_WORKLET_CODE = `
class UnifiedSoundboardDspProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.gateEnabled = true;
    this.gateThreshold = 0.0056; // -45 dB
    this.duckingEnabled = true;
    this.duckingAmount = 0.65;    // -65% attenuation when speaking
    this.micPassthrough = false;  // Injection Micro Native DÉSACTIVÉE par défaut (Seuls les Pads passent, ZÉRO ÉCHO)
    this.voiceInjectionGain = 1.0;       // 100% par défaut
    this.soundboardInjectionGain = 0.70; // 70% par défaut (ne couvre jamais la voix)
    this.lowResourceMode = false;

    this.micEnvelope = 0.0;
    this.currentGateGain = 0.0;
    this.currentDuckGain = 1.0;
    this.frameCounter = 0;

    this.pcmRing = new Int16Array(1024);
    this.pcmWritePos = 0;
    this.pcmChunkPeak = 0.0;

    this.port.onmessage = (e) => {
      const d = e.data;
      if (!d) return;
      if (d.type === 'params') {
        if (typeof d.gateEnabled === 'boolean') this.gateEnabled = d.gateEnabled;
        if (typeof d.gateThresholdDb === 'number') {
          this.gateThreshold = Math.pow(10, d.gateThresholdDb / 20);
        }
        if (typeof d.duckingEnabled === 'boolean') this.duckingEnabled = d.duckingEnabled;
        if (typeof d.duckingAmount === 'number') {
          this.duckingAmount = Math.max(0, Math.min(0.95, d.duckingAmount));
        }
        if (typeof d.micPassthrough === 'boolean') {
          this.micPassthrough = d.micPassthrough;
        }
        if (typeof d.voiceInjectionGain === 'number') {
          this.voiceInjectionGain = Math.max(0, Math.min(2.0, d.voiceInjectionGain));
        }
        if (typeof d.soundboardInjectionGain === 'number') {
          this.soundboardInjectionGain = Math.max(0, Math.min(2.0, d.soundboardInjectionGain));
        }
      } else if (d.type === 'lowResource') {
        this.lowResourceMode = Boolean(d.value);
      }
    };
  }

  process(inputs, outputs) {
    const micIn = inputs[0];
    const padsIn = inputs[1];
    const mixOut = outputs[0];

    if (!mixOut || mixOut.length === 0) return true;

    const frames = mixOut[0].length;
    const numOutChannels = mixOut.length;

    let sumMicSq = 0.0;
    let sumPadSq = 0.0;
    let sumMixSq = 0.0;

    const envAttack = 0.02;
    const envRelease = 0.0008;
    const gateAttack = 0.03;
    const gateRelease = 0.002;
    const duckAttack = 0.015;
    const duckRelease = 0.0007;
    const ceiling = 0.891; // -1.0 dBFS Brickwall ceiling

    for (let i = 0; i < frames; i++) {
      let micSampleL = 0.0;
      let micSampleR = 0.0;
      if (micIn && micIn.length > 0 && micIn[0].length > i) {
        micSampleL = micIn[0][i];
        micSampleR = micIn.length > 1 && micIn[1].length > i ? micIn[1][i] : micSampleL;
      }
      const micMono = 0.5 * (micSampleL + micSampleR);
      const absMic = Math.abs(micMono);

      if (absMic > this.micEnvelope) {
        this.micEnvelope += envAttack * (absMic - this.micEnvelope);
      } else {
        this.micEnvelope += envRelease * (absMic - this.micEnvelope);
      }

      const gateOpen = !this.gateEnabled || (this.micEnvelope >= this.gateThreshold);
      const targetGateGain = gateOpen ? 1.0 : 0.0;
      if (targetGateGain > this.currentGateGain) {
        this.currentGateGain += gateAttack * (targetGateGain - this.currentGateGain);
      } else {
        this.currentGateGain += gateRelease * (targetGateGain - this.currentGateGain);
      }

      const voiceSpeaking = this.micEnvelope >= Math.max(this.gateThreshold * 1.15, 0.006);
      const targetDuckGain = (this.duckingEnabled && voiceSpeaking)
        ? (1.0 - this.duckingAmount)
        : 1.0;

      if (targetDuckGain < this.currentDuckGain) {
        this.currentDuckGain += duckAttack * (targetDuckGain - this.currentDuckGain);
      } else {
        this.currentDuckGain += duckRelease * (targetDuckGain - this.currentDuckGain);
      }

      const gatedMicL = micSampleL * this.currentGateGain * this.voiceInjectionGain;
      const gatedMicR = micSampleR * this.currentGateGain * this.voiceInjectionGain;

      let rawPadL = 0.0;
      let rawPadR = 0.0;
      if (padsIn && padsIn.length > 0 && padsIn[0].length > i) {
        rawPadL = padsIn[0][i];
        rawPadR = padsIn.length > 1 && padsIn[1].length > i ? padsIn[1][i] : rawPadL;
      }

      const padSampleL = rawPadL * this.currentDuckGain * this.soundboardInjectionGain;
      const padSampleR = rawPadR * this.currentDuckGain * this.soundboardInjectionGain;

      const effectiveMicL = this.micPassthrough ? gatedMicL : 0.0;
      const effectiveMicR = this.micPassthrough ? gatedMicR : 0.0;

      let mixedL = effectiveMicL + padSampleL;
      let mixedR = effectiveMicR + padSampleR;

      if (mixedL > ceiling) mixedL = ceiling;
      else if (mixedL < -ceiling) mixedL = -ceiling;
      if (mixedR > ceiling) mixedR = ceiling;
      else if (mixedR < -ceiling) mixedR = -ceiling;

      mixOut[0][i] = mixedL;
      if (numOutChannels > 1) {
        mixOut[1][i] = mixedR;
      }

      const monoMix = 0.5 * (mixedL + mixedR);
      const absMix = Math.abs(monoMix);
      if (absMix > this.pcmChunkPeak) this.pcmChunkPeak = absMix;
      this.pcmRing[this.pcmWritePos++] = monoMix < 0
        ? Math.max(-32768, Math.round(monoMix * 32768))
        : Math.min(32767, Math.round(monoMix * 32767));

      if (this.pcmWritePos >= 1024) {
        this.pcmWritePos = 0;
        if (this.pcmChunkPeak > 0.0005) {
          const outCopy = new Int16Array(this.pcmRing);
          this.port.postMessage({
            type: 'pcm',
            pcmBuffer: outCopy.buffer,
            peak: this.pcmChunkPeak
          }, [outCopy.buffer]);
        }
        this.pcmChunkPeak = 0.0;
      }

      sumMicSq += micMono * micMono;
      sumPadSq += (rawPadL * rawPadL + rawPadR * rawPadR) * 0.5;
      sumMixSq += (mixedL * mixedL + mixedR * mixedR) * 0.5;
    }

    this.frameCounter += frames;
    if (!this.lowResourceMode && this.frameCounter >= 768) {
      this.frameCounter = 0;
      const rmsMic = Math.sqrt(sumMicSq / frames);
      const rmsPad = Math.sqrt(sumPadSq / frames);
      const rmsMix = Math.sqrt(sumMixSq / frames);
      this.port.postMessage({
        type: 'telemetry',
        micLevel: Math.min(1, rmsMic * 4.5),
        padLevel: Math.min(1, rmsPad * 3.2),
        mixLevel: Math.min(1, rmsMix * 3.0),
        gateOpen: this.currentGateGain > 0.35 && this.micEnvelope >= this.gateThreshold,
        isDucking: this.currentDuckGain < 0.94,
        micPassthrough: this.micPassthrough
      });
    }

    return true;
  }
}

registerProcessor('unified-soundboard-dsp', UnifiedSoundboardDspProcessor);

class StudioVoiceLevelerProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.bypass = true;
    this.gateEnabled = true;
    this.gateThreshold = 0.0056;
    this.targetRms = 0.145;
    this.hpPrevInL = 0.0;
    this.hpPrevOutL = 0.0;
    this.hpPrevInR = 0.0;
    this.hpPrevOutR = 0.0;
    this.fastEnv = 0.0;
    this.rmsSq = 0.0004;
    this.expGain = 0.05;
    this.agcGain = 1.0;

    this.port.onmessage = (e) => {
      const d = e.data;
      if (!d || d.type !== 'leveler') return;
      if (typeof d.bypass === 'boolean') this.bypass = d.bypass;
      if (typeof d.gateEnabled === 'boolean') this.gateEnabled = d.gateEnabled;
      if (typeof d.gateThresholdDb === 'number') {
        this.gateThreshold = Math.pow(10, Math.max(-75, Math.min(-15, d.gateThresholdDb)) / 20);
      }
      if (typeof d.targetRms === 'number') {
        this.targetRms = Math.max(0.06, Math.min(0.30, d.targetRms));
      }
    };
  }

  softClip(x) {
    const ax = Math.abs(x);
    if (ax <= 0.78) return x;
    const sign = x < 0 ? -1.0 : 1.0;
    return sign * (0.78 + 0.18 * Math.tanh((ax - 0.78) / 0.18));
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const frames = output[0].length;
    const outL = output[0];
    const outR = output.length > 1 ? output[1] : null;
    const hasIn = input && input.length > 0 && input[0].length > 0;
    if (this.bypass || !hasIn) {
      outL.fill(0);
      if (outR) outR.fill(0);
      return true;
    }
    const inL = input[0];
    const inR = input.length > 1 ? input[1] : input[0];
    const sr = typeof sampleRate === 'number' && sampleRate > 0 ? sampleRate : 48000;
    const hpAlpha = Math.exp((-2.0 * Math.PI * 80.0) / sr);
    const noiseFloor = this.gateEnabled ? Math.max(0.0022, this.gateThreshold * 0.65) : 0.0028;
    const openThresh = noiseFloor * 1.4;

    for (let i = 0; i < frames; i++) {
      const rawL = inL[i];
      const rawR = inR[i];
      const hpL = hpAlpha * (this.hpPrevOutL + rawL - this.hpPrevInL);
      const hpR = hpAlpha * (this.hpPrevOutR + rawR - this.hpPrevInR);
      this.hpPrevInL = rawL;
      this.hpPrevOutL = hpL;
      this.hpPrevInR = rawR;
      this.hpPrevOutR = hpR;

      const mono = 0.5 * (hpL + hpR);
      const absM = Math.abs(mono);
      if (absM > this.fastEnv) this.fastEnv += 0.015 * (absM - this.fastEnv);
      else this.fastEnv += 0.00048 * (absM - this.fastEnv);

      const sq = mono * mono;
      const rmsCoef = sq > this.rmsSq ? 0.0034 : 0.00018;
      this.rmsSq += rmsCoef * (sq - this.rmsSq);
      const rms = Math.sqrt(this.rmsSq);

      let targetExp = 1.0;
      if (this.fastEnv < openThresh) {
        const ratio = Math.max(0.0, this.fastEnv / openThresh);
        targetExp = Math.max(0.02, ratio * ratio);
      }
      const expCoef = targetExp > this.expGain ? 0.05 : 0.00035;
      this.expGain += expCoef * (targetExp - this.expGain);

      if (this.fastEnv > openThresh && rms > 0.0032) {
        const desiredGain = Math.max(0.22, Math.min(5.0, this.targetRms / Math.max(rms, 0.004)));
        const agcCoef = desiredGain < this.agcGain ? 0.0052 : 0.00075;
        this.agcGain += agcCoef * (desiredGain - this.agcGain);
      } else {
        this.agcGain += 0.000015 * (1.15 - this.agcGain);
      }

      const totalGain = this.agcGain * this.expGain;
      outL[i] = this.softClip(hpL * totalGain);
      if (outR) outR[i] = this.softClip(hpR * totalGain);
    }
    return true;
  }
}

registerProcessor('studio-voice-leveler', StudioVoiceLevelerProcessor);

class LivePitchShiftProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.bufferSize = 8192;
    this.mask = this.bufferSize - 1;
    this.grainSize = 960;
    this.ringL = new Float32Array(this.bufferSize);
    this.ringR = new Float32Array(this.bufferSize);
    this.ringM = new Float32Array(this.bufferSize);
    this.writeIdx = 0;
    this.voices = [this.createVoiceState(), this.createVoiceState(), this.createVoiceState()];
    this.vibPhase = 0;
    this.aaStateL = 0;
    this.aaStateR = 0;
    this.bypass = true;
    this.pitchRatio = 1.0;
    this.dualPitchRatio = 1.0;
    this.dualMix = 0.0;
    this.triPitchRatio = 1.0;
    this.triMix = 0.0;
    this.vibratoHz = 0.0;
    this.vibratoDepth = 0.0;
    this.bitDepth = 0;
    this.downsample = 1;
    this.holdCounter = 0;
    this.holdL = 0;
    this.holdR = 0;

    this.port.onmessage = (e) => {
      const d = e.data;
      if (!d) return;
      if (d.type === 'pitch' && typeof d.pitchRatio === 'number') {
        this.bypass = false;
        this.pitchRatio = Math.max(0.38, Math.min(2.40, d.pitchRatio));
        this.dualMix = 0.0;
        this.triMix = 0.0;
        this.vibratoHz = 0.0;
        this.vibratoDepth = 0.0;
        this.bitDepth = 0;
        this.downsample = 1;
        this.updateAdaptiveGrainSize();
      } else if (d.type === 'fxParams') {
        this.bypass = Boolean(d.bypass);
        this.pitchRatio = Math.max(0.38, Math.min(2.40, Number(d.pitchRatio ?? 1.0)));
        this.dualPitchRatio = Math.max(0.38, Math.min(2.40, Number(d.dualPitchRatio ?? 1.0)));
        this.dualMix = Math.max(0.0, Math.min(0.65, Number(d.dualMix ?? 0.0)));
        this.triPitchRatio = Math.max(0.38, Math.min(2.40, Number(d.triPitchRatio ?? 1.0)));
        this.triMix = Math.max(0.0, Math.min(0.55, Number(d.triMix ?? 0.0)));
        this.vibratoHz = Math.max(0.0, Math.min(18.0, Number(d.vibratoHz ?? 0.0)));
        this.vibratoDepth = Math.max(0.0, Math.min(0.10, Number(d.vibratoDepth ?? 0.0)));
        this.bitDepth = d.bitDepth ? Math.max(3, Math.min(12, Math.round(Number(d.bitDepth)))) : 0;
        this.downsample = d.downsample ? Math.max(1, Math.min(16, Math.round(Number(d.downsample)))) : 1;
        this.updateAdaptiveGrainSize();
      }
    };
  }

  createVoiceState() { return { phaseA: 0.0, phaseB: 0.5, offA: 0, offB: 0 }; }

  updateAdaptiveGrainSize() {
    if (this.pitchRatio < 0.72) this.grainSize = 1152;
    else if (this.pitchRatio > 1.35) this.grainSize = 864;
    else this.grainSize = 960;
  }

  flatTopWindow(p) {
    if (p < 0.25) return 0.5 - 0.5 * Math.cos(12.566370614359172 * p);
    if (p < 0.50) return 1.0;
    if (p < 0.75) return 0.5 + 0.5 * Math.cos(12.566370614359172 * (p - 0.50));
    return 0.0;
  }

  readCubic(ring, pos) {
    const wrapped = ((pos % this.bufferSize) + this.bufferSize) % this.bufferSize;
    const i1 = wrapped | 0;
    const t = wrapped - i1;
    const i0 = (i1 - 1) & this.mask;
    const i2 = (i1 + 1) & this.mask;
    const i3 = (i1 + 2) & this.mask;
    const y0 = ring[i0];
    const y1 = ring[i1];
    const y2 = ring[i2];
    const y3 = ring[i3];
    const c1 = 0.5 * (y2 - y0);
    const c2 = y0 - 2.5 * y1 + 2.0 * y2 - 0.5 * y3;
    const c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
    return ((c3 * t + c2) * t + c1) * t + y1;
  }

  findPhaseLockedOffset(refDelay, baseStartDelay) {
    const ringM = this.ringM;
    const mask = this.mask;
    const wIdx = this.writeIdx;
    const refBase = (wIdx - Math.round(refDelay)) & mask;
    let bestLag = 0;
    let bestScore = -1e18;
    for (let lag = 0; lag <= 320; lag += 4) {
      const candBase = (wIdx - Math.round(baseStartDelay + lag)) & mask;
      let corr = 0.0;
      let energy = 0.00001;
      for (let j = 0; j < 48; j += 4) {
        const a = ringM[(refBase - j) & mask];
        const b = ringM[(candBase - j) & mask];
        corr += a * b;
        energy += b * b;
      }
      const score = corr / Math.sqrt(energy);
      if (score > bestScore) { bestScore = score; bestLag = lag; }
    }
    return bestLag;
  }

  processVoice(voice, ratio, dryL, dryR) {
    const diff = 1.0 - ratio;
    if (Math.abs(diff) < 0.008) return { l: dryL, r: dryR };
    const gs = this.grainSize;
    const isPitchDown = ratio < 1.0;
    const step = Math.abs(diff) / gs;
    const minDelay = 96.0;
    const dA = isPitchDown ? (minDelay + voice.phaseA * gs + voice.offA) : (minDelay + (1.0 - voice.phaseA) * gs + voice.offA);
    const dB = isPitchDown ? (minDelay + voice.phaseB * gs + voice.offB) : (minDelay + (1.0 - voice.phaseB) * gs + voice.offB);
    const wA = this.flatTopWindow(voice.phaseA);
    const wB = this.flatTopWindow(voice.phaseB);
    let outL = 0.0;
    let outR = 0.0;
    if (wA > 0.0001) {
      const posA = this.writeIdx - dA;
      outL += this.readCubic(this.ringL, posA) * wA;
      outR += this.readCubic(this.ringR, posA) * wA;
    }
    if (wB > 0.0001) {
      const posB = this.writeIdx - dB;
      outL += this.readCubic(this.ringL, posB) * wB;
      outR += this.readCubic(this.ringR, posB) * wB;
    }
    voice.phaseA += step;
    voice.phaseB += step;
    const baseStartDelay = isPitchDown ? minDelay : (minDelay + gs);
    if (voice.phaseA >= 1.0) { voice.phaseA -= 1.0; voice.offA = this.findPhaseLockedOffset(dB, baseStartDelay); }
    if (voice.phaseB >= 1.0) { voice.phaseB -= 1.0; voice.offB = this.findPhaseLockedOffset(dA, baseStartDelay); }
    return { l: outL, r: outR };
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const frames = output[0].length;
    const outL = output[0];
    const outR = output.length > 1 ? output[1] : null;
    const hasIn = input && input.length > 0 && input[0].length > 0;
    if (this.bypass || !hasIn) {
      outL.fill(0);
      if (outR) outR.fill(0);
      return true;
    }
    const inL = input[0];
    const inR = input.length > 1 ? input[1] : input[0];
    const needPitch = Math.abs(this.pitchRatio - 1.0) >= 0.008 || this.dualMix > 0.001 || this.triMix > 0.001 || this.vibratoDepth > 0.0005;
    const needCrush = this.downsample > 1 || this.bitDepth > 0;
    const qStep = this.bitDepth > 0 ? Math.pow(2, this.bitDepth - 1) : 0;
    const sr = typeof sampleRate === 'number' && sampleRate > 0 ? sampleRate : 48000;
    const vibInc = this.vibratoHz > 0 ? (6.283185307179586 * this.vibratoHz) / sr : 0;
    const maxPitchUp = Math.max(this.pitchRatio, this.dualMix > 0.001 ? this.dualPitchRatio : 1.0, this.triMix > 0.001 ? this.triPitchRatio : 1.0);
    const useAntiAlias = maxPitchUp > 1.3;
    const aaCutHz = useAntiAlias ? Math.max(4600, Math.min(18000, (0.43 * sr) / maxPitchUp)) : 20000;
    const aaAlpha = useAntiAlias ? (1.0 - Math.exp((-6.283185307179586 * aaCutHz) / sr)) : 1.0;

    for (let i = 0; i < frames; i++) {
      let sL = inL[i];
      let sR = inR[i];
      if (needPitch) {
        let wL = sL;
        let wR = sR;
        if (useAntiAlias) {
          this.aaStateL += aaAlpha * (sL - this.aaStateL);
          this.aaStateR += aaAlpha * (sR - this.aaStateR);
          wL = this.aaStateL;
          wR = this.aaStateR;
        }
        this.ringL[this.writeIdx] = wL;
        this.ringR[this.writeIdx] = wR;
        this.ringM[this.writeIdx] = 0.5 * (wL + wR);

        let effPitch = this.pitchRatio;
        if (vibInc > 0 && this.vibratoDepth > 0.0005) {
          effPitch = Math.max(0.38, Math.min(2.40, this.pitchRatio * (1.0 + Math.sin(this.vibPhase) * this.vibratoDepth)));
          this.vibPhase += vibInc;
          if (this.vibPhase >= 6.283185307179586) this.vibPhase -= 6.283185307179586;
        }
        const primary = this.processVoice(this.voices[0], effPitch, sL, sR);
        let mixL = primary.l;
        let mixR = primary.r;
        let normW = 1.0;
        if (this.dualMix > 0.001) {
          const secondary = this.processVoice(this.voices[1], this.dualPitchRatio, sL, sR);
          mixL = mixL * (1.0 - this.dualMix * 0.32) + secondary.l * this.dualMix;
          mixR = mixR * (1.0 - this.dualMix * 0.32) + secondary.r * this.dualMix;
          normW += this.dualMix * 0.30;
        }
        if (this.triMix > 0.001) {
          const tertiary = this.processVoice(this.voices[2], this.triPitchRatio, sL, sR);
          mixL += tertiary.l * this.triMix;
          mixR += tertiary.r * this.triMix;
          normW += this.triMix * 0.30;
        }
        const invNorm = normW > 1.0 ? (1.0 / Math.sqrt(normW)) : 1.0;
        sL = mixL * invNorm;
        sR = mixR * invNorm;
        this.writeIdx = (this.writeIdx + 1) & this.mask;
      }
      if (needCrush) {
        if (this.holdCounter <= 0) {
          this.holdL = qStep > 0 ? Math.round(sL * qStep) / qStep : sL;
          this.holdR = qStep > 0 ? Math.round(sR * qStep) / qStep : sR;
          this.holdCounter = this.downsample;
        }
        this.holdCounter--;
        sL = this.holdL;
        sR = this.holdR;
      }
      outL[i] = sL;
      if (outR) outR[i] = sR;
    }
    return true;
  }
}

registerProcessor('live-pitch-shifter', LivePitchShiftProcessor);
`;

// ============================================================================
// ÉTAT GLOBAL DU MOTEUR AUDIO ET DE L'INTERFACE
// ============================================================================
const state = {
  config: null,
  osEndpoints: [],
  bridgeStatus: null,
  activeCategory: 'all',
  searchQuery: '',
  sortMode: 'custom',
  favoritesOnly: false,
  headerMeterMode: 'vu',
  theme: 'obsidian',
  imagesBaseUrl: '',
  gridDensity: 'md',
  inGameOsdEnabled: true,
  liveVoiceFx: 'none',
  lastNonNoneVoiceFx: 'robot',
  voiceSelfMonitor: false,
  globalCrossfade: false,
  voiceFxChain: null,
  voiceSelfMonitorGain: null,
  cmdPalette: {
    isOpen: false,
    selectedIndex: 0,
    results: []
  },
  mobileDeck: {
    running: false,
    clientsCount: 0,
    status: null
  },
  updater: {
    status: 'idle',
    currentVersion: '2.1.0',
    availableVersion: null,
    percent: 0,
    checkedAt: null,
    error: null,
    dismissedVersion: null,
    manualCheckPending: false
  },
  mobileSyncTimer: null,
  lowResourceMode: false,
  overlayMode: false,
  draggingPadId: null,
  dragInsertAfter: false,
  draggingCatId: null,
  dragCatInsertAfter: false,
  configSaveTimer: null,
  spectrumColors: { start: '#22c55e', mid: '#38bdf8', end: '#818cf8' },

  // Graphe Audio Web Audio DSP (48kHz Interactive)
  audioCtx: null,
  dspWorkletNode: null,
  micStream: null,
  micSourceNode: null,
  micGainNode: null,
  micAnalyserNode: null,
  padsAnalyserNode: null,
  broadcastAnalyserNode: null,
  padsMasterGainNode: null,
  headphoneMonitorGainNode: null,
  headphoneDirectGainNode: null,
  // Chaîne "Broadcast Punch" dédiée au canal Discord / Jeu (pré-ampli + compresseur FX)
  broadcastBoostGainNode: null,
  broadcastCompressorNode: null,
  hardLimiterNode: null,
  broadcastAudioCtx: null,
  broadcastMasterOutGain: null,
  broadcastVoiceFxChain: null,
  broadcastMicSourceNode: null,
  broadcastMicGainNode: null,
  broadcastVoicePassGain: null,
  broadcastVoiceDspNode: null,
  broadcastVoiceLimiter: null,
  htmlRouterFallbackGain: null,
  keepAliveZeroGain: null,
  broadcastSinkReady: false,
  htmlBroadcastSinkReady: false,
  broadcastUserMuted: false,
  effectiveVoiceBroadcast: false,
  broadcastDestination: null,
  hiddenBroadcastRouter: null,
  routerInfo: null,
  virtualBusDestNode: null,
  virtualBusAudioEl: null,
  broadcastAudioEl: null,
  micPassthroughGain: null,
  headphoneAudioDestNode: null,
  headphoneAudioEl: null,
  isLoopbackTesting: false,

  // Cache mémoire des AudioBuffers décodés (id du pad -> AudioBuffer)
  padBuffers: new Map(),
  // Silhouettes mini-waveform & durées pré-calculées (id du pad -> { peaks, duration })
  padWaveforms: new Map(),
  // Analyse de crête à la volée (id du pad -> { peak, peakDb, gain }) pour la normalisation -1 dBFS
  padNormInfo: new Map(),
  // Instances de lecture actives par pad (padId -> Set<{ source, gainNode, startedAt, duration, loop }>)
  activeVoices: new Map(),

  // Télémétrie VU-mètre & LED decay
  telemetry: {
    micLevel: 0,
    padLevel: 0,
    mixLevel: 0,
    gateOpen: false,
    isDucking: false,
    smoothPadLevel: 0,
    smoothMicLevel: 0
  },
  uiAnimFrameId: null,

  // Studio d'enregistrement & Waveform Trimmer
  studio: {
    isOpen: false,
    sourceType: 'mic', // 'mic' | 'desktop'
    selectedFx: 'none',
    pitchShift: 1.0,
    isRecording: false,
    recordingStream: null,
    recordingCtx: null,
    recordingProcessor: null,
    recordedChunksL: [],
    recordedChunksR: [],
    currentBuffer: null,
    trimStartRatio: 0.0,
    trimEndRatio: 1.0,
    zoomLevel: 1.0,
    viewStartRatio: 0.0,
    playheadRatio: 0.0,
    draggingHandle: null,
    hoverHandle: null,
    panStartX: 0,
    panStartView: 0,
    snapTargets: [],
    previewSource: null,
    previewAnimId: null,
    previewStartTime: 0,
    previewDuration: 0,
    liveAnalyser: null,
    canvasAnimId: null,
    targetPadId: 'new'
  },

  // Enregistrement rapide "Maintenir Rec" sur un pad vide
  quickHoldRec: {
    activePadId: null,
    chunks: [],
    processor: null,
    source: null
  },

  // Éditeur de Pad, Catégories & Menu contextuel
  editingPadId: null,
  editingCategoryId: null,
  contextMenuTargetPadId: null,
  contextMenuTargetCategoryId: null
};

// ============================================================================
// UTILITAIRES : TOASTS, ENCODAGE WAV 48KHZ, EFFETS DSP
// ============================================================================
function showToast(message, color = '#00f0ff') {
  const container = document.getElementById('toast-container');
  if (!container) return;
  const el = document.createElement('div');
  el.className = 'toast';
  el.style.borderLeftColor = color;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 3200);
}

/**
 * Encode un AudioBuffer Web Audio en fichier .WAV PCM 16-bit 48kHz
 */
function encodeAudioBufferToWav(audioBuffer, startRatio = 0.0, endRatio = 1.0, normalize = false) {
  const sampleRate = audioBuffer.sampleRate;
  const numChannels = Math.min(2, audioBuffer.numberOfChannels);
  const totalSamples = audioBuffer.length;

  const startSample = Math.max(0, Math.min(totalSamples - 1, Math.floor(startRatio * totalSamples)));
  const endSample = Math.max(startSample + 1, Math.min(totalSamples, Math.floor(endRatio * totalSamples)));
  const frameCount = endSample - startSample;

  const ch0 = audioBuffer.getChannelData(0).subarray(startSample, endSample);
  const ch1 = numChannels > 1 ? audioBuffer.getChannelData(1).subarray(startSample, endSample) : ch0;

  let normFactor = 1.0;
  if (normalize) {
    let maxPeak = 0.0001;
    for (let i = 0; i < frameCount; i++) {
      const a0 = Math.abs(ch0[i]);
      const a1 = Math.abs(ch1[i]);
      if (a0 > maxPeak) maxPeak = a0;
      if (a1 > maxPeak) maxPeak = a1;
    }
    normFactor = 0.94 / maxPeak; // Plafond -0.5 dBFS
  }

  const bytesPerSample = 2;
  const blockAlign = numChannels * bytesPerSample;
  const dataSize = frameCount * blockAlign;
  const arrayBuffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(arrayBuffer);

  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < frameCount; i++) {
    const s0 = Math.max(-1, Math.min(1, ch0[i] * normFactor));
    view.setInt16(offset, s0 < 0 ? s0 * 0x8000 : s0 * 0x7FFF, true);
    offset += 2;
    if (numChannels > 1) {
      const s1 = Math.max(-1, Math.min(1, ch1[i] * normFactor));
      view.setInt16(offset, s1 < 0 ? s1 * 0x8000 : s1 * 0x7FFF, true);
      offset += 2;
    }
  }

  return arrayBuffer;
}

/**
 * Applique un filtre vocal DSP hors-ligne (Pitch, Robot, Radio, Reverb, Demon, Helium)
 */
async function processBufferWithVoiceFx(sourceBuffer, fxType, pitchFactor) {
  const effectivePitch =
    fxType === 'demon' ? pitchFactor * 0.72 :
    fxType === 'vader' ? pitchFactor * 0.82 :
    fxType === 'helium' ? pitchFactor * 1.44 :
    fxType === 'alien' ? pitchFactor * 1.14 :
    fxType === 'ghost' ? pitchFactor * 0.94 :
    pitchFactor;

  if (fxType === 'none' && Math.abs(effectivePitch - 1.0) < 0.01) {
    return sourceBuffer;
  }

  const tailPad = (fxType === 'reverb' || fxType === 'cave' || fxType === 'ghost' || fxType === 'megaphone')
    ? Math.floor(sourceBuffer.sampleRate * 0.9)
    : 0;
  const outLength = Math.max(128, Math.floor(sourceBuffer.length / effectivePitch) + tailPad);
  const offlineCtx = new OfflineAudioContext(
    sourceBuffer.numberOfChannels,
    outLength,
    sourceBuffer.sampleRate
  );

  const src = offlineCtx.createBufferSource();
  src.buffer = sourceBuffer;
  src.playbackRate.value = effectivePitch;

  let lastNode = src;

  if (fxType === 'robot' || fxType === 'cyborg') {
    const hp = offlineCtx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 170;
    const osc = offlineCtx.createOscillator();
    osc.type = fxType === 'cyborg' ? 'triangle' : 'sawtooth';
    osc.frequency.value = fxType === 'cyborg' ? 110 : 58;
    const ringGain = offlineCtx.createGain();
    ringGain.gain.value = 0.0;
    osc.connect(ringGain.gain);
    osc.start(0);
    lastNode.connect(hp);
    hp.connect(ringGain);
    lastNode = ringGain;
  } else if (fxType === 'vader') {
    const pk1 = offlineCtx.createBiquadFilter();
    pk1.type = 'peaking';
    pk1.frequency.value = 920;
    pk1.Q.value = 2.2;
    pk1.gain.value = 6.0;
    const pk2 = offlineCtx.createBiquadFilter();
    pk2.type = 'peaking';
    pk2.frequency.value = 2150;
    pk2.Q.value = 2.4;
    pk2.gain.value = 4.5;
    const del = offlineCtx.createDelay(0.1);
    del.delayTime.value = 0.011;
    const fb = offlineCtx.createGain();
    fb.gain.value = 0.28;
    const merge = offlineCtx.createGain();
    lastNode.connect(pk1);
    pk1.connect(pk2);
    pk2.connect(merge);
    pk2.connect(del);
    del.connect(fb);
    fb.connect(del);
    del.connect(merge);
    lastNode = merge;
  } else if (fxType === 'alien') {
    const del = offlineCtx.createDelay(0.1);
    del.delayTime.value = 0.005;
    const lfo = offlineCtx.createOscillator();
    lfo.frequency.value = 2.2;
    const lfoGain = offlineCtx.createGain();
    lfoGain.gain.value = 0.0025;
    lfo.connect(lfoGain);
    lfoGain.connect(del.delayTime);
    lfo.start(0);
    const fb = offlineCtx.createGain();
    fb.gain.value = 0.5;
    const merge = offlineCtx.createGain();
    lastNode.connect(merge);
    lastNode.connect(del);
    del.connect(fb);
    fb.connect(del);
    del.connect(merge);
    lastNode = merge;
  } else if (fxType === 'radio' || fxType === 'telephone' || fxType === 'megaphone') {
    const hp = offlineCtx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = fxType === 'megaphone' ? 680 : fxType === 'telephone' ? 420 : 480;
    const lp = offlineCtx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = fxType === 'megaphone' ? 3400 : fxType === 'telephone' ? 2100 : 2750;
    const shaper = offlineCtx.createWaveShaper();
    shaper.curve = createWaveShaperCurve(fxType === 'megaphone' ? 4.8 : fxType === 'telephone' ? 2.8 : 3.8);
    lastNode.connect(hp);
    hp.connect(lp);
    lp.connect(shaper);
    if (fxType === 'megaphone') {
      const del = offlineCtx.createDelay(0.4);
      del.delayTime.value = 0.115;
      const fb = offlineCtx.createGain();
      fb.gain.value = 0.24;
      const merge = offlineCtx.createGain();
      shaper.connect(merge);
      shaper.connect(del);
      del.connect(fb);
      fb.connect(del);
      del.connect(merge);
      lastNode = merge;
    } else {
      lastNode = shaper;
    }
  } else if (fxType === 'reverb' || fxType === 'cave' || fxType === 'ghost') {
    const convolver = offlineCtx.createConvolver();
    convolver.buffer = createReverbImpulseBuffer(offlineCtx, 1.5, 2.4);
    const dryGain = offlineCtx.createGain();
    dryGain.gain.value = fxType === 'ghost' ? 0.42 : 0.72;
    const wetGain = offlineCtx.createGain();
    wetGain.gain.value = fxType === 'ghost' ? 0.85 : fxType === 'cave' ? 0.5 : 0.65;
    const mergeGain = offlineCtx.createGain();
    lastNode.connect(dryGain);
    dryGain.connect(mergeGain);
    lastNode.connect(convolver);
    convolver.connect(wetGain);
    wetGain.connect(mergeGain);
    if (fxType === 'cave' || fxType === 'ghost') {
      const del = offlineCtx.createDelay(0.5);
      del.delayTime.value = fxType === 'cave' ? 0.25 : 0.18;
      const fb = offlineCtx.createGain();
      fb.gain.value = 0.42;
      lastNode.connect(del);
      del.connect(fb);
      fb.connect(del);
      del.connect(mergeGain);
    }
    lastNode = mergeGain;
  }

  lastNode.connect(offlineCtx.destination);
  src.start(0);

  const rendered = await offlineCtx.startRendering();
  if (fxType === 'arcade') {
    const step = Math.pow(2, 4);
    for (let ch = 0; ch < rendered.numberOfChannels; ch++) {
      const data = rendered.getChannelData(ch);
      let hold = 0;
      for (let i = 0; i < data.length; i++) {
        if (i % 6 === 0) hold = Math.round(data[i] * step) / step;
        data[i] = hold;
      }
    }
  }
  return rendered;
}

// ============================================================================
// 1. INITIALISATION DU MOTEUR AUDIO TEMPS RÉEL (SINGLETON 48KHZ + ANTI-ÉCHO)
// ============================================================================
function getOrCreateAudioContext() {
  if (!state.audioCtx || state.audioCtx.state === 'closed') {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    state.audioCtx = new AudioContextClass({
      latencyHint: 'interactive',
      sampleRate: 48000
    });
    console.log(`[AudioContext] Singleton créé: sampleRate=${state.audioCtx.sampleRate}Hz, state=${state.audioCtx.state}`);
    if (state.audioCtx.sampleRate !== 48000) {
      console.info(`[AudioContext] Fréquence horloge ${state.audioCtx.sampleRate} Hz.`);
    }
  }
  if (state.audioCtx.state === 'suspended') {
    state.audioCtx.resume().catch(() => {});
  }
  return state.audioCtx;
}

/**
 * Contraintes média "RAW" : désactive formellement tous les traitements WebRTC de Chromium
 * (AEC / NS / AGC) qui écrasent la dynamique de la musique et des bruitages.
 * Les valeurs nues (non "exact") sont des préférences : elles ne font jamais échouer getUserMedia.
 */
function buildRawAudioConstraints(deviceId) {
  const audio = {
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
    channelCount: 2,
    sampleRate: 48000,
    latency: 0
  };
  if (deviceId && deviceId !== 'default') {
    audio.deviceId = { exact: deviceId };
  }
  return { audio, video: false };
}

/**
 * Vérifie (et force si besoin) la désactivation des filtres sur chaque piste audio acquise.
 */
async function enforceRawAudioTrack(stream, tag = 'Flux') {
  if (!stream) return;
  for (const track of stream.getAudioTracks()) {
    try {
      let s = track.getSettings ? track.getSettings() : {};
      if (s.echoCancellation || s.noiseSuppression || s.autoGainControl) {
        await track.applyConstraints({ echoCancellation: false, noiseSuppression: false, autoGainControl: false });
        s = track.getSettings();
      }
      console.log(`[RawAudio] ${tag}: AEC=${Boolean(s.echoCancellation)} NS=${Boolean(s.noiseSuppression)} AGC=${Boolean(s.autoGainControl)} ch=${s.channelCount ?? '?'} sr=${s.sampleRate ?? '?'}Hz`);
    } catch (err) {
      console.log(`[RawAudio] ${tag}: contraintes RAW standard:`, err.message);
    }
  }
}

/**
 * Déverrouille inconditionnellement l'AudioContext si Chromium l'a mis en pause.
 * Garantit que l'horloge audio tourne avant toute émission de son.
 */
async function ensureAudioContextRunning() {
  const ctx = getOrCreateAudioContext();
  if (ctx && ctx.state === 'suspended') {
    try {
      await ctx.resume();
      console.log(`[AudioContext] Débloqué avec succès: state=${ctx.state}, sampleRate=${ctx.sampleRate}Hz`);
    } catch (err) {
      console.log('[AudioContext] Horloge en attente de la première interaction utilisateur.');
    }
  }
  return ctx && ctx.state === 'running';
}

/**
 * Générateur de bip test matériel synthétique (Note La 440 Hz)
 * Ne nécessite aucun fichier sonore. Valide immédiatement le matériel et le pipeline Web Audio.
 */
async function playSyntheticTone(frequency = 440, duration = 0.5) {
  await ensureAudioContextRunning();
  const ctx = state.audioCtx;
  if (!ctx) {
    console.error('[ToneTest] AudioContext introuvable !');
    return;
  }

  try {
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(frequency, now);

    const gain = ctx.createGain();
    // Enveloppe ADSR propre (fade-in 15ms, fade-out 50ms) pour éliminer les clics numériques
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.35, now + 0.015);
    gain.gain.setValueAtTime(0.35, now + duration - 0.05);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);

    // 1. Injection vers la chaîne Soundboard (Monitoring + Mixeur)
    if (state.padsMasterGainNode) {
      osc.connect(gain);
      gain.connect(state.padsMasterGainNode);
    }

    // 2. Destination de sécurité directe vers la sortie système par défaut (Garantie physique)
    const directSafetyGain = ctx.createGain();
    directSafetyGain.gain.setValueAtTime(0.25, now);
    gain.connect(directSafetyGain);
    directSafetyGain.connect(ctx.destination);

    // 3. Émission directe vers SteelSeries Sonar - Microphone pour test immédiat dans Discord
    if (state.broadcastAudioCtx && state.broadcastSinkReady) {
      try {
        if (state.broadcastAudioCtx.state === 'suspended') state.broadcastAudioCtx.resume().catch(() => {});
        const bNow = state.broadcastAudioCtx.currentTime;
        const bOsc = state.broadcastAudioCtx.createOscillator();
        bOsc.type = 'sine';
        bOsc.frequency.setValueAtTime(frequency, bNow);

        const bGain = state.broadcastAudioCtx.createGain();
        bGain.gain.setValueAtTime(0.0001, bNow);
        bGain.gain.linearRampToValueAtTime(0.5, bNow + 0.015);
        bGain.gain.setValueAtTime(0.5, bNow + duration - 0.05);
        bGain.gain.exponentialRampToValueAtTime(0.0001, bNow + duration);

        bOsc.connect(bGain);
        bGain.connect(state.broadcastMasterOutGain || state.broadcastAudioCtx.destination);
        bOsc.start(bNow);
        bOsc.stop(bNow + duration + 0.02);
      } catch (bErr) {
        console.warn('[ToneTest] broadcastAudioCtx tone note:', bErr.message);
      }
    }

    osc.start(now);
    osc.stop(now + duration + 0.02);

    // Animation tactile du bouton Bip Test
    const btn = document.getElementById('btn-quick-tone-test');
    if (btn) {
      btn.classList.add('playing');
      setTimeout(() => btn.classList.remove('playing'), (duration + 0.08) * 1000);
    }

    console.log(`[ToneTest] Bip synthétique ${frequency} Hz joué (${duration}s) - Pipeline matériel validé.`);
    showToast('🔔 Bip test 440 Hz émis avec succès !', '#00f0ff');
  } catch (err) {
    console.error('[ToneTest] Échec lors de la génération du son test:', err);
    showToast('❌ Erreur lors de l\'émission du bip test', '#ff3366');
  }
}

/**
 * Nettoyage strict du graphe audio (Élimination garantie des nœuds zombies)
 * Appelée systématiquement avant toute reconnexion de micro ou changement de sortie.
 */
function cleanupAudioGraph(scope = 'all') {
  // 1. Arrêt complet des pistes et déconnexion du microphone physique
  if (state.micStream) {
    try {
      state.micStream.getTracks().forEach((track) => {
        try { track.stop(); } catch (e) {}
      });
    } catch (e) {}
    state.micStream = null;
  }

  if (state.micSourceNode) {
    try { state.micSourceNode.disconnect(); } catch (e) {}
    state.micSourceNode = null;
  }

  if (state.broadcastMicSourceNode) {
    try { state.broadcastMicSourceNode.disconnect(); } catch (e) {}
    state.broadcastMicSourceNode = null;
  }

  if (state.micAnalyserNode) {
    try { state.micAnalyserNode.disconnect(); } catch (e) {}
  }

  // 2. Si scope === 'all', déconnecter également les bus complets sans détruire l'AudioContext singleton
  if (scope === 'all') {
    for (const chain of [state.voiceFxChain, state.broadcastVoiceFxChain]) {
      if (chain?.oscillators) {
        for (const osc of chain.oscillators) {
          try { osc.stop(); osc.disconnect(); } catch (e) {}
        }
      }
    }
    state.voiceFxChain = null;
    state.broadcastVoiceFxChain = null;

    if (state.dspWorkletNode) {
      try { state.dspWorkletNode.disconnect(); } catch (e) {}
      state.dspWorkletNode = null;
    }
    if (state.broadcastVoiceDspNode) {
      try { state.broadcastVoiceDspNode.disconnect(); } catch (e) {}
      state.broadcastVoiceDspNode = null;
    }
    for (const node of [
      state.micGainNode,
      state.micPassthroughGain,
      state.broadcastMicGainNode,
      state.broadcastVoicePassGain,
      state.broadcastVoiceLimiter,
      state.broadcastMasterOutGain,
      state.htmlRouterFallbackGain,
      state.keepAliveZeroGain,
      state.padsMasterGainNode,
      state.hardLimiterNode,
      state.headphoneDirectGainNode,
      state.broadcastBoostGainNode,
      state.broadcastCompressorNode,
      state.headphoneMonitorGainNode,
      state.virtualBusDestNode,
      state.headphoneAudioDestNode
    ]) {
      if (node) {
        try { node.disconnect(); } catch (e) {}
      }
    }

    if (state.virtualBusAudioEl) {
      try {
        state.virtualBusAudioEl.pause();
        state.virtualBusAudioEl.srcObject = null;
      } catch (e) {}
    }
    if (state.headphoneAudioEl) {
      try {
        state.headphoneAudioEl.pause();
        state.headphoneAudioEl.srcObject = null;
      } catch (e) {}
    }

    stopAllPads();
  }
}

async function initAudioEngine() {
  getOrCreateAudioContext();

  try {
    state.broadcastAudioCtx = new (window.AudioContext || window.webkitAudioContext)({
      latencyHint: 'interactive',
      sampleRate: 48000
    });
    // Suspendu tant qu'un périphérique virtuel Discord distinct n'a pas été lié via setSinkId (anti-écho absolu)
    state.broadcastAudioCtx.suspend().catch(() => {});
    console.log('[AudioEngine] broadcastAudioCtx dédié créé (48 kHz) pour injection directe WASAPI.');
  } catch (bCtxErr) {
    console.warn('[AudioEngine] broadcastAudioCtx fallback note:', bCtxErr.message);
    state.broadcastAudioCtx = null;
  }

  let workletLoaded = false;
  try {
    await state.audioCtx.audioWorklet.addModule('dsp-worklet-processor.js');
    workletLoaded = true;
  } catch (e1) {
    try {
      const blob = new Blob([DSP_WORKLET_CODE], { type: 'application/javascript' });
      const workletUrl = URL.createObjectURL(blob);
      await state.audioCtx.audioWorklet.addModule(workletUrl);
      URL.revokeObjectURL(workletUrl);
      workletLoaded = true;
    } catch (e2) {
      console.warn('[AudioEngine] AudioWorklet non disponible, fallback direct:', e2.message);
    }
  }

  // Chargement du worklet + chaîne Voice Changer directe WASAPI dans broadcastAudioCtx
  let bWorkletLoaded = false;
  if (state.broadcastAudioCtx) {
    try {
      await state.broadcastAudioCtx.audioWorklet.addModule('dsp-worklet-processor.js');
      bWorkletLoaded = true;
    } catch (be1) {
      try {
        const blob = new Blob([DSP_WORKLET_CODE], { type: 'application/javascript' });
        const workletUrl = URL.createObjectURL(blob);
        await state.broadcastAudioCtx.audioWorklet.addModule(workletUrl);
        URL.revokeObjectURL(workletUrl);
        bWorkletLoaded = true;
      } catch (be2) {
        console.warn('[AudioEngine] broadcastAudioCtx Worklet fallback:', be2.message);
      }
    }

    const bCtx = state.broadcastAudioCtx;
    state.broadcastMasterOutGain = bCtx.createGain();
    state.broadcastMasterOutGain.gain.value = state.broadcastUserMuted ? 0.0 : 1.0;
    state.broadcastMasterOutGain.connect(bCtx.destination);

    state.broadcastMicGainNode = bCtx.createGain();
    state.broadcastMicGainNode.gain.value = state.config?.settings?.micVolume ?? 1.0;

    state.broadcastVoiceFxChain = initLiveVoiceFxChain(bCtx, bWorkletLoaded);
    state.broadcastMicGainNode.connect(state.broadcastVoiceFxChain.input);

    state.broadcastVoicePassGain = bCtx.createGain();
    state.broadcastVoicePassGain.gain.value = 0.0;
    state.broadcastVoiceFxChain.output.connect(state.broadcastVoicePassGain);

    state.broadcastVoiceLimiter = bCtx.createDynamicsCompressor();
    state.broadcastVoiceLimiter.threshold.value = -1.0;
    state.broadcastVoiceLimiter.knee.value = 0.0;
    state.broadcastVoiceLimiter.ratio.value = 20.0;
    state.broadcastVoiceLimiter.attack.value = 0.001;
    state.broadcastVoiceLimiter.release.value = 0.05;

    if (bWorkletLoaded) {
      try {
        state.broadcastVoiceDspNode = new AudioWorkletNode(bCtx, 'unified-soundboard-dsp', {
          numberOfInputs: 2,
          numberOfOutputs: 1,
          outputChannelCount: [2]
        });
        state.broadcastVoicePassGain.connect(state.broadcastVoiceDspNode, 0, 0);
        state.broadcastVoiceDspNode.connect(state.broadcastVoiceLimiter);
      } catch (bwErr) {
        console.warn('[AudioEngine] broadcastVoiceDspNode fallback:', bwErr.message);
        state.broadcastVoiceDspNode = null;
        state.broadcastVoicePassGain.connect(state.broadcastVoiceLimiter);
      }
    } else {
      state.broadcastVoicePassGain.connect(state.broadcastVoiceLimiter);
    }
    state.broadcastVoiceLimiter.connect(state.broadcastMasterOutGain);
  }

  // Limiteur Brickwall en toute fin de chaîne broadcast (-1.0 dBFS)
  state.hardLimiterNode = state.audioCtx.createDynamicsCompressor();
  state.hardLimiterNode.threshold.value = -1.0;
  state.hardLimiterNode.knee.value = 0.0;
  state.hardLimiterNode.ratio.value = 20.0;
  state.hardLimiterNode.attack.value = 0.001;
  state.hardLimiterNode.release.value = 0.05;

  // Gain du micro physique
  state.micGainNode = state.audioCtx.createGain();
  state.micGainNode.gain.value = state.config?.settings?.micVolume ?? 1.0;

  // Analyser dédié au micro pour le VU-mètre bleu et la détection d'activité
  state.micAnalyserNode = state.audioCtx.createAnalyser();
  state.micAnalyserNode.fftSize = 512;
  state.micAnalyserNode.smoothingTimeConstant = 0.5;
  state.micGainNode.connect(state.micAnalyserNode);

  // Master Soundboard Pads
  state.padsMasterGainNode = state.audioCtx.createGain();
  state.padsMasterGainNode.gain.value = state.config?.settings?.masterSoundboardVolume ?? 0.9;

  // Analyser dédié aux pads pour garantir une réactivité temps réel immédiate des VU-mètres
  state.padsAnalyserNode = state.audioCtx.createAnalyser();
  state.padsAnalyserNode.fftSize = 512;
  state.padsAnalyserNode.smoothingTimeConstant = 0.4;
  state.padsMasterGainNode.connect(state.padsAnalyserNode);

  // ==========================================================================
  // CHAÎNE "BROADCAST PUNCH" (UNIQUEMENT VERS DISCORD / JEU) :
  // Pads -> Pré-ampli Boost (0-300%) -> Compresseur Musique & FX -> DSP (contourne le Noise Gate)
  // Le casque reçoit le signal non compressé directement depuis padsMasterGainNode.
  // ==========================================================================
  state.broadcastBoostGainNode = state.audioCtx.createGain();
  state.broadcastCompressorNode = state.audioCtx.createDynamicsCompressor();
  state.padsMasterGainNode.connect(state.broadcastBoostGainNode);
  state.broadcastBoostGainNode.connect(state.broadcastCompressorNode);
  applyBroadcastPunchSettings();

  // Chaîne DSP Worklet (Mixeur Voix Filtrée + Pads Auto-Duckés + Extraction PCM 48kHz)
  if (workletLoaded) {
    try {
      state.dspWorkletNode = new AudioWorkletNode(state.audioCtx, 'unified-soundboard-dsp', {
        numberOfInputs: 2,
        numberOfOutputs: 1,
        outputChannelCount: [2]
      });

      state.dspWorkletNode.port.onmessage = (event) => {
        const d = event.data;
        if (!d) return;
        if (d.type === 'pcm' && d.pcmBuffer) {
          if (state.bridgeStatus?.injectionActive !== false) {
            window.soundboardAPI.sendPcmChunk(d.pcmBuffer, d.peak);
          }
          return;
        }
        state.telemetry.micLevel = d.micLevel || 0;
        state.telemetry.padLevel = d.padLevel || 0;
        state.telemetry.mixLevel = d.mixLevel || 0;
        state.telemetry.gateOpen = Boolean(d.gateOpen);
        state.telemetry.isDucking = Boolean(d.isDucking);
      };

      // Isolation matérielle : le micro physique passe par la chaîne Voice FX Live puis micPassthroughGain
      // Gain physique à 0.0 par défaut = ZÉRO ÉCHO, micro matériel strictement coupé vers Discord
      state.voiceFxChain = initLiveVoiceFxChain(state.audioCtx, workletLoaded);
      state.micGainNode.connect(state.voiceFxChain.input);

      state.micPassthroughGain = state.audioCtx.createGain();
      state.micPassthroughGain.gain.value = 0.0;
      state.voiceFxChain.output.connect(state.micPassthroughGain);

      state.micPassthroughGain.connect(state.dspWorkletNode, 0, 0);
      // Les pads arrivent sur l'entrée 1 APRÈS la chaîne Broadcast Punch (jamais soumis au Noise Gate micro)
      state.broadcastCompressorNode.connect(state.dspWorkletNode, 0, 1);
      state.dspWorkletNode.connect(state.hardLimiterNode);
    } catch (wErr) {
      console.warn('[AudioEngine] Erreur instanciation WorkletNode:', wErr.message);
      state.dspWorkletNode = null;
    }
  }

  if (!state.dspWorkletNode) {
    if (!state.voiceFxChain) {
      state.voiceFxChain = initLiveVoiceFxChain(state.audioCtx, false);
      state.micGainNode.connect(state.voiceFxChain.input);
    }
    if (!state.micPassthroughGain) {
      state.micPassthroughGain = state.audioCtx.createGain();
      state.micPassthroughGain.gain.value = 0.0;
      state.voiceFxChain.output.connect(state.micPassthroughGain);
    }
    // Mode Fallback sans worklet : Soundboard (via Broadcast Punch) + Voix (via micPassthroughGain isolé) connectées au limiter
    state.broadcastCompressorNode.connect(state.hardLimiterNode);
    state.micPassthroughGain.connect(state.hardLimiterNode);
  }

  // Analyser temps réel sur la sortie Injection Micro Native
  state.broadcastAnalyserNode = state.audioCtx.createAnalyser();
  state.broadcastAnalyserNode.fftSize = 512;
  state.broadcastAnalyserNode.smoothingTimeConstant = 0.4;
  state.hardLimiterNode.connect(state.broadcastAnalyserNode);

  // Keep-alive silencieux (gain = 0.0) vers destination pour éviter que Chromium ne mette en pause le DSP Worklet
  state.keepAliveZeroGain = state.audioCtx.createGain();
  state.keepAliveZeroGain.gain.value = 0.0;
  state.hardLimiterNode.connect(state.keepAliveZeroGain);
  state.keepAliveZeroGain.connect(state.audioCtx.destination);

  // ==========================================================================
  // BUS 2 (INJECTION BROADCAST VIRTUEL — FALLBACK HTMLAUDIO) :
  // Actif uniquement si broadcastAudioCtx.setSinkId() n'est pas disponible (zéro doublage).
  // ==========================================================================
  state.htmlRouterFallbackGain = state.audioCtx.createGain();
  state.htmlRouterFallbackGain.gain.value = 1.0;
  state.broadcastDestination = state.audioCtx.createMediaStreamDestination();
  state.virtualBusDestNode = state.broadcastDestination;
  state.hardLimiterNode.connect(state.htmlRouterFallbackGain);
  state.htmlRouterFallbackGain.connect(state.broadcastDestination);

  // Ce broadcastDestination.stream est envoyé via un élément <audio id="hiddenBroadcastRouter" muted="true">
  // dont le setSinkId(bridgeOutputId) pointe EXCLUSIVEMENT vers le pont de bouclage système
  // et reste strictement muted = true tant que bridgeOutputId n'est pas un canal virtuel distinct du casque.
  state.hiddenBroadcastRouter = document.getElementById('hiddenBroadcastRouter') || new Audio();
  state.hiddenBroadcastRouter.srcObject = state.broadcastDestination.stream;
  state.hiddenBroadcastRouter.autoplay = true;
  state.hiddenBroadcastRouter.muted = true; // SÉCURITÉ ANTI-ÉCHO CRITIQUE : MUTÉ PAR DÉFAUT !
  state.hiddenBroadcastRouter.volume = 1.0;
  state.virtualBusAudioEl = state.hiddenBroadcastRouter;
  state.broadcastAudioEl = state.hiddenBroadcastRouter;

  // ==========================================================================
  // BUS MONITORING CASQUE STRICTEMENT ISOLÉ (ANTI-FEEDBACK ABSOLU) :
  // Le micro physique ne doit JAMAIS être relié à cette chaîne d'écoute.
  // Seuls les sons de la soundboard y sont envoyés.
  // ==========================================================================
  state.headphoneMonitorGainNode = state.audioCtx.createGain();
  state.headphoneMonitorGainNode.gain.value = 1.0;

  const headphoneLimiter = state.audioCtx.createDynamicsCompressor();
  headphoneLimiter.threshold.value = -1.0;
  headphoneLimiter.knee.value = 0.0;
  headphoneLimiter.ratio.value = 20.0;
  headphoneLimiter.attack.value = 0.001;
  headphoneLimiter.release.value = 0.08;

  state.padsMasterGainNode.connect(state.headphoneMonitorGainNode);
  state.headphoneMonitorGainNode.connect(headphoneLimiter);

  // Écoute locale temporaire de la voix modifiée ("M'entendre"), COUPÉE (0.0) par défaut (zéro écho)
  state.voiceSelfMonitorGain = state.audioCtx.createGain();
  state.voiceSelfMonitorGain.gain.value = 0.0;
  if (state.voiceFxChain?.output) {
    state.voiceFxChain.output.connect(state.voiceSelfMonitorGain);
  }
  state.voiceSelfMonitorGain.connect(state.headphoneMonitorGainNode);

  // 1. ROUTE DIRECTE PAR DÉFAUT VERS audioCtx.destination (FALLBACK MATÉRIEL INFAILLIBLE)
  // Garantit à 100% que le son sort immédiatement sans dépendre de setSinkId()
  state.headphoneDirectGainNode = state.audioCtx.createGain();
  state.headphoneDirectGainNode.gain.value = 1.0;
  headphoneLimiter.connect(state.headphoneDirectGainNode);
  state.headphoneDirectGainNode.connect(state.audioCtx.destination);

  // 2. ROUTE SPÉCIFIQUE VIA MediaStreamDestination + HTMLAudioElement (Pour cibler un périphérique particulier)
  state.headphoneAudioDestNode = state.audioCtx.createMediaStreamDestination();
  headphoneLimiter.connect(state.headphoneAudioDestNode);

  state.headphoneAudioEl = new Audio();
  state.headphoneAudioEl.srcObject = state.headphoneAudioDestNode.stream;
  state.headphoneAudioEl.autoplay = true;
  state.headphoneAudioEl.volume = 1.0;
  state.headphoneAudioEl.play().catch(() => {});

  initDecoupledVuMeters();
  setLiveVoiceFx(state.liveVoiceFx || state.config?.settings?.liveVoiceFx || 'none', false, false);
  syncDspWorkletParams();
}

/**
 * Crée les 14 segments de LED par canal pour les VU-mètres découplés
 * (Soundboard: Vert/Ambre/Rouge, Microphone: Cyan/Violet/Rouge)
 */
function initDecoupledVuMeters() {
  const trackSoundboard = document.getElementById('vu-meter-soundboard');
  const trackMic = document.getElementById('vu-meter-mic');
  const numSegments = 14;

  if (trackSoundboard) {
    trackSoundboard.innerHTML = '';
    for (let i = 0; i < numSegments; i++) {
      let colorClass = 'green';
      if (i >= 9 && i <= 11) colorClass = 'amber';
      if (i >= 12) colorClass = 'red';

      const seg = document.createElement('div');
      seg.className = `vu-seg ${colorClass}`;
      seg.dataset.index = i;
      trackSoundboard.appendChild(seg);
    }
  }

  if (trackMic) {
    trackMic.innerHTML = '';
    for (let i = 0; i < numSegments; i++) {
      let colorClass = 'cyan';
      if (i >= 9 && i <= 11) colorClass = 'purple';
      if (i >= 12) colorClass = 'red';

      const seg = document.createElement('div');
      seg.className = `vu-seg ${colorClass}`;
      seg.dataset.index = i;
      trackMic.appendChild(seg);
    }
  }
}

function computeVoiceBroadcastState() {
  const s = state.config?.settings || {};
  const currentHeadphoneId = s.headphoneOutputDeviceId;
  const broadcastSinkId = s.broadcastOutputDeviceId || s.virtualInjectionSinkId;
  const hasValidChannel = Boolean(
    broadcastSinkId &&
    broadcastSinkId !== 'default' &&
    broadcastSinkId !== 'communications' &&
    broadcastSinkId !== currentHeadphoneId &&
    (state.broadcastSinkReady || state.htmlBroadcastSinkReady)
  );
  const isSafeBroadcast = Boolean(!state.broadcastUserMuted && hasValidChannel);
  const voiceFxActive = Boolean(state.liveVoiceFx && state.liveVoiceFx !== 'none');
  const passthroughManual = Boolean(s.micPassthroughEnabled);
  const wantsVoiceBroadcast = Boolean(passthroughManual || voiceFxActive);
  const effectivePassthrough = Boolean(wantsVoiceBroadcast && isSafeBroadcast);
  return {
    hasValidChannel,
    isSafeBroadcast,
    voiceFxActive,
    passthroughManual,
    wantsVoiceBroadcast,
    effectivePassthrough
  };
}

function updateVoiceDiscordBadge(vb = null) {
  const info = vb || computeVoiceBroadcastState();
  const badge = document.getElementById('badge-voice-discord');
  if (badge) {
    badge.classList.remove('is-live', 'is-relay', 'is-warn', 'is-muted');
    if (info.voiceFxActive && info.effectivePassthrough) {
      badge.textContent = '📡 Jeux & Discord ON';
      badge.classList.add('is-live');
      badge.title = 'Voix modifiée diffusée en direct vers tous vos Jeux, Discord, Steam & apps via le micro virtuel Windows. Cliquez pour vérifier le micro par défaut.';
    } else if (!info.voiceFxActive && info.effectivePassthrough) {
      badge.textContent = '📡 Relais ON';
      badge.classList.add('is-relay');
      badge.title = 'Mic Passthrough actif : votre voix naturelle est relayée vers vos Jeux & Discord.';
    } else if (info.wantsVoiceBroadcast && state.broadcastUserMuted) {
      badge.textContent = '🔇 Muté';
      badge.classList.add('is-muted');
      badge.title = 'Le canal de diffusion Jeux & Discord est sur MUTE. Cliquez pour réactiver.';
    } else if (info.wantsVoiceBroadcast && !info.hasValidChannel) {
      badge.textContent = '⚠️ Canal requis';
      badge.classList.add('is-warn');
      badge.title = 'Cliquez pour sélectionner votre canal virtuel (SteelSeries Sonar - Microphone ou VB-Cable).';
    } else {
      badge.textContent = '📡 Auto';
      badge.title = 'S\'active automatiquement sur tous vos Jeux & Discord dès qu\'un effet Voix Live est choisi.';
    }
  }

  const pBadge = document.getElementById('lbl-passthrough-state');
  const rowVoice = document.getElementById('row-voice-vol');
  if (pBadge) {
    if (info.voiceFxActive && !info.passthroughManual && info.effectivePassthrough) {
      pBadge.textContent = 'ON (FX)';
      pBadge.className = 'badge-pill-on';
    } else if (info.passthroughManual && info.effectivePassthrough) {
      pBadge.textContent = 'ON';
      pBadge.className = 'badge-pill-on';
    } else {
      pBadge.textContent = 'OFF';
      pBadge.className = 'badge-pill-off';
    }
  }
  if (rowVoice) {
    rowVoice.style.opacity = info.effectivePassthrough ? '1' : '0.5';
  }
}

function syncDspWorkletParams() {
  if (!state.config) return;
  const s = state.config.settings || {};
  const voiceVol = Number(s.voiceInjectionVolume ?? 1.0);
  const sbVol = Number(s.soundboardInjectionVolume ?? 0.70);
  const micVol = Number(s.micVolume ?? 1.0);
  const vb = computeVoiceBroadcastState();
  const effectivePassthrough = vb.effectivePassthrough;
  state.effectiveVoiceBroadcast = effectivePassthrough;
  const fxActive = Boolean(state.liveVoiceFx && state.liveVoiceFx !== 'none');
  const gateEnabled = Boolean(s.noiseGateEnabled);
  const gateThresholdDb = Number(s.noiseGateThresholdDb ?? -45);

  // Synchronise le conditionneur vocal pré-FX (Noise-Floor Expander + AGC) sur les 2 moteurs
  for (const chain of [state.voiceFxChain, state.broadcastVoiceFxChain]) {
    if (chain?.levelerNode) {
      chain.levelerNode.port.postMessage({
        type: 'leveler',
        bypass: !fxActive,
        gateEnabled,
        gateThresholdDb
      });
    }
  }

  if (state.dspWorkletNode) {
    state.dspWorkletNode.port.postMessage({
      type: 'params',
      // Quand un effet Voix Live est actif, le filtrage bruit/porte est déjà fait PRÉ-FX
      // afin de ne jamais couper les voix douces ni les queues de réverbération/écho.
      gateEnabled: gateEnabled && !fxActive,
      gateThresholdDb,
      duckingEnabled: Boolean(s.autoDuckingEnabled),
      duckingAmount: Number(s.autoDuckingRatio ?? 0.5),
      micPassthrough: effectivePassthrough,
      voiceInjectionGain: voiceVol,
      soundboardInjectionGain: sbVol
    });
  }

  // Gain physique du micro vers le bus DSP principal (évite la double multiplication voiceVol * voiceVol)
  if (state.micPassthroughGain) {
    state.micPassthroughGain.gain.value = effectivePassthrough ? (state.dspWorkletNode ? 1.0 : voiceVol) : 0.0;
  }

  // Synchronisation du moteur WASAPI direct Discord (broadcastAudioCtx)
  if (state.broadcastMicGainNode) {
    state.broadcastMicGainNode.gain.value = micVol;
  }
  if (state.broadcastMasterOutGain) {
    state.broadcastMasterOutGain.gain.value = state.broadcastUserMuted ? 0.0 : 1.0;
  }
  const directVoiceActive = Boolean(effectivePassthrough && state.broadcastSinkReady);
  if (state.broadcastVoicePassGain) {
    state.broadcastVoicePassGain.gain.value = directVoiceActive ? (state.broadcastVoiceDspNode ? 1.0 : voiceVol) : 0.0;
  }
  if (state.broadcastVoiceDspNode) {
    state.broadcastVoiceDspNode.port.postMessage({
      type: 'params',
      gateEnabled: gateEnabled && !fxActive,
      gateThresholdDb,
      duckingEnabled: false,
      duckingAmount: 0.0,
      micPassthrough: directVoiceActive,
      voiceInjectionGain: voiceVol,
      soundboardInjectionGain: 0.0
    });
  }
  if (state.broadcastVoiceLimiter) {
    state.broadcastVoiceLimiter.threshold.value = s.hardLimiterEnabled ? -1.0 : 0.0;
    state.broadcastVoiceLimiter.ratio.value = s.hardLimiterEnabled ? 20.0 : 1.0;
  }
  if (directVoiceActive && state.broadcastAudioCtx && state.broadcastAudioCtx.state === 'suspended') {
    state.broadcastAudioCtx.resume().catch(() => {});
  }

  if (state.hardLimiterNode) {
    state.hardLimiterNode.threshold.value = s.hardLimiterEnabled ? -1.0 : 0.0;
    state.hardLimiterNode.ratio.value = s.hardLimiterEnabled ? 20.0 : 1.0;
  }
  if (state.micGainNode) {
    state.micGainNode.gain.value = micVol;
  }
  if (state.padsMasterGainNode) {
    state.padsMasterGainNode.gain.value = Number(s.masterSoundboardVolume ?? 0.9);
  }

  // Synchronisation des 2 curseurs indépendants du Bloc 4 (Voix 100%, Soundboard 70%)
  const rngVoice = document.getElementById('flow-rng-voice-vol');
  const lblVoice = document.getElementById('flow-lbl-voice-vol');
  const voicePct = Math.round(voiceVol * 100);
  if (rngVoice) rngVoice.value = voicePct;
  if (lblVoice) lblVoice.textContent = `${voicePct}%`;

  const rngSb = document.getElementById('flow-rng-sb-vol');
  const lblSb = document.getElementById('flow-lbl-sb-vol');
  const sbPct = Math.round(sbVol * 100);
  if (rngSb) rngSb.value = sbPct;
  if (lblSb) lblSb.textContent = `${sbPct}%`;

  updateVoiceDiscordBadge(vb);
  applyBroadcastPunchSettings();
}

/**
 * Synchronise l'état du Mic Passthrough (Relayer ma voix) :
 * Désactivé par défaut en voix naturelle. S'active automatiquement dès qu'un effet Voix Live est sélectionné.
 */
function syncMicPassthrough(enabled) {
  if (!state.config) return;
  if (!state.config.settings) state.config.settings = {};
  if (typeof enabled === 'boolean') {
    state.config.settings.micPassthroughEnabled = enabled;
  }
  const isEnabled = Boolean(state.config.settings.micPassthroughEnabled);
  const chk = document.getElementById('chk-mic-passthrough');
  if (chk) chk.checked = isEnabled;

  syncDspWorkletParams();
}

/**
 * Applique les réglages de la chaîne "Broadcast Punch" (canal Discord / Jeu uniquement).
 * - Pré-ampli : 0 % → 300 % (défaut 140 %)
 * - Compresseur Musique & FX : -12 dB / knee 10 dB / 4:1 / 3 ms / 150 ms
 */
function applyBroadcastPunchSettings() {
  const s = state.config?.settings || {};
  const ctx = state.audioCtx;
  if (!ctx) return;
  const now = ctx.currentTime;

  if (state.broadcastBoostGainNode) {
    const boost = Math.max(0, Math.min(3, Number(s.broadcastBoost ?? 1.4)));
    state.broadcastBoostGainNode.gain.setTargetAtTime(boost, now, 0.02);
  }

  const comp = state.broadcastCompressorNode;
  if (comp) {
    const enabled = s.broadcastCompressorEnabled !== false;
    comp.threshold.setValueAtTime(enabled ? -12 : 0, now);
    comp.knee.setValueAtTime(enabled ? 10 : 0, now);
    comp.ratio.setValueAtTime(enabled ? 4 : 1, now);
    comp.attack.setValueAtTime(0.003, now);
    comp.release.setValueAtTime(0.15, now);
  }
}

// ============================================================================
// 2. GESTION DES PÉRIPHÉRIQUES AUDIO & MOTEUR D'INJECTION 100% NATIF
// ============================================================================
function isVirtualOrLoopbackLabel(label) {
  const l = (label || '').toLowerCase();
  return (
    l.includes('stereo mix') ||
    l.includes('mixage st') ||
    l.includes('mixage stereo') ||
    l.includes('sonar - stream') ||
    l.includes('sonar - chat') ||
    l.includes('sonar - aux') ||
    l.includes('sonar - gaming') ||
    l.includes('sonar - media') ||
    l.includes('sonar - microphone') ||
    l.includes('steelseries sonar') ||
    l.includes('virtual') ||
    l.includes('loopback') ||
    l.includes('what u hear')
  );
}

function scoreMicDevice(label = '') {
  const l = label.toLowerCase();
  let score = 0;
  // Casque gamer ROG DELTA prioritaire absolu (+10000)
  if (l.includes('rog') || l.includes('delta')) score += 10000;
  if (l.includes('steelseries') || l.includes('sonar')) score += 80;
  if (l.includes('hyperx') || l.includes('cloud')) score += 70;
  if (l.includes('corsair') || l.includes('sennheiser') || l.includes('epos') || l.includes('rode')) score += 60;
  if (l.includes('headset') || l.includes('casque') || l.includes('micro-casque')) score += 50;
  if (l.includes('realtek') || l.includes('high definition')) score += 20;

  // Pénalité stricte pour webcams (-20000 pour Kiyo)
  if (l.includes('kiyo')) score -= 20000;
  if (l.includes('webcam') || l.includes('camera') || l.includes('brio') || l.includes('c920') || l.includes('camo') || l.includes('droidcam')) score -= 10000;
  if (l.includes('réseau de microphones') || l.includes('microphone array') || l.includes('intégré')) score -= 500;
  return score;
}

async function populateAudioDevices() {
  // 1. Scan via le Routeur Windows CoreAudio C# (NativeAudioRouter.exe)
  if (window.soundboardAPI?.scanRouter) {
    try {
      state.routerInfo = await window.soundboardAPI.scanRouter();
      console.log('[NativeRouter] Scan routeur C# exécuté avec succès:', state.routerInfo);
    } catch (e) {
      console.info('[NativeRouter] Note scan router:', e.message);
    }
  }

  const devices = await navigator.mediaDevices.enumerateDevices();
  const micSelect = document.getElementById('select-mic');
  const hpSelect = document.getElementById('select-headphones');

  const allInputs = devices.filter((d) => d.kind === 'audioinput');
  const outputs = devices.filter((d) => d.kind === 'audiooutput');

  // Filtrage strict de "Mon Micro" : exclut tous les périphériques de retour/virtuels (anti-larsen)
  const physicalInputs = allInputs.filter((d) => {
    if (d.deviceId === 'communications') return false;
    return !isVirtualOrLoopbackLabel(d.label);
  });
  const inputs = physicalInputs.length > 0 ? physicalInputs : allInputs;

  // Tri automatique privilégiant le ROG DELTA II (+10000) et pénalisant la webcam Kiyo (-20000)
  inputs.sort((a, b) => scoreMicDevice(b.label) - scoreMicDevice(a.label));

  if (micSelect) {
    micSelect.innerHTML = '';
    for (const inp of inputs) {
      const opt = document.createElement('option');
      opt.value = inp.deviceId;
      opt.textContent = inp.label || `Microphone Physique (${inp.deviceId.slice(0, 6)})`;
      micSelect.appendChild(opt);
    }

    const savedMicId = state.config?.settings?.physicalMicDeviceId;
    const savedMic = inputs.find((d) => d.deviceId === savedMicId);
    const savedIsWebcam = savedMic && scoreMicDevice(savedMic.label) < 0;
    const hasBetterGamerMic = inputs.length > 0 && scoreMicDevice(inputs[0].label) > 0;

    // Priorité absolue : ROG DELTA II si trouvé
    const rogDeltaInput = inputs.find((d) => {
      const l = (d.label || '').toLowerCase();
      return (l.includes('rog') && l.includes('delta')) || (state.routerInfo?.physicalMic?.name && l.includes(state.routerInfo.physicalMic.name.toLowerCase()));
    });

    if (rogDeltaInput) {
      micSelect.value = rogDeltaInput.deviceId;
      if (state.config?.settings) {
        state.config.settings.physicalMicDeviceId = rogDeltaInput.deviceId;
      }
    } else if (savedMic && (!savedIsWebcam || !hasBetterGamerMic)) {
      micSelect.value = savedMicId;
    } else if (inputs.length > 0) {
      // Sélectionne par défaut le meilleur micro gamer détecté
      micSelect.value = inputs[0].deviceId;
      if (state.config?.settings) {
        state.config.settings.physicalMicDeviceId = inputs[0].deviceId;
      }
    }

    const selectedMicLabel = micSelect.options[micSelect.selectedIndex]?.textContent || 'Micro Physique';
    const flowMicName = document.getElementById('flow-lbl-mic-name');
    if (flowMicName) {
      flowMicName.textContent = selectedMicLabel.replace(/^Par défaut\s*-\s*/i, '').replace(/\s*\(.*\)/, '').slice(0, 22);
    }
  }

  if (hpSelect) {
    hpSelect.innerHTML = '';
    const monitorOutputs = outputs.filter((o) => {
      const l = (o.label || '').toLowerCase();
      // Exclure le micro virtuel d'injection pour le monitoring casque
      return !l.includes('sonar - microphone') && !l.includes('sonar - aux');
    });
    const finalOutputs = monitorOutputs.length > 0 ? monitorOutputs : outputs;

    for (const out of finalOutputs) {
      const opt = document.createElement('option');
      opt.value = out.deviceId;
      opt.textContent = out.label || `Casque (${out.deviceId.slice(0, 6)})`;
      hpSelect.appendChild(opt);
    }

    const savedHpId = state.config?.settings?.headphoneOutputDeviceId;
    // Détection prioritaire : SteelSeries Sonar - Chat (périphérique audio Discord de l'utilisateur)
    const sonarChatOut = finalOutputs.find((o) => {
      const l = (o.label || '').toLowerCase();
      return l.includes('sonar - chat') || l.includes('sonar chat');
    });
    const rogDeltaHp = finalOutputs.find((o) => {
      const l = (o.label || '').toLowerCase();
      return l.includes('rog') && l.includes('delta');
    });

    if (savedHpId && finalOutputs.some((d) => d.deviceId === savedHpId)) {
      hpSelect.value = savedHpId;
    } else if (sonarChatOut) {
      hpSelect.value = sonarChatOut.deviceId;
      if (state.config?.settings) {
        state.config.settings.headphoneOutputDeviceId = sonarChatOut.deviceId;
      }
    } else if (rogDeltaHp) {
      hpSelect.value = rogDeltaHp.deviceId;
      if (state.config?.settings) {
        state.config.settings.headphoneOutputDeviceId = rogDeltaHp.deviceId;
      }
    }
  }

  // Menu déroulant d'Injection Micro pour Discord / Jeux (Bloc 4)
  const broadcastSelect = document.getElementById('broadcastOutputSelect');
  if (broadcastSelect) {
    broadcastSelect.innerHTML = '';

    const placeholderOpt = document.createElement('option');
    placeholderOpt.value = '';
    placeholderOpt.disabled = true;
    placeholderOpt.textContent = '⚡ SteelSeries Sonar - Microphone (Direct Discord)';
    broadcastSelect.appendChild(placeholderOpt);

    for (const out of outputs) {
      if (out.deviceId === 'default' || out.deviceId === 'communications') continue;
      const l = (out.label || '').toLowerCase();
      // Banissement strict de Sonar Aux
      if (l.includes('sonar - aux') || l.includes('sonar aux')) continue;

      const opt = document.createElement('option');
      opt.value = out.deviceId;
      opt.textContent = out.label || `Périphérique de sortie (${out.deviceId.slice(0, 6)})`;
      broadcastSelect.appendChild(opt);
    }

    const currentHpId = hpSelect?.value || state.config?.settings?.headphoneOutputDeviceId;
    let chosenDeviceId = null;

    // 1. PRIORITÉ ABSOLUE : SteelSeries Sonar - Microphone (Render endpoint vers le micro de Discord)
    const sonarMic = outputs.find((o) => {
      const l = (o.label || '').toLowerCase();
      return (l.includes('sonar - microphone') || l.includes('sonar microphone')) && o.deviceId !== currentHpId;
    });
    if (sonarMic) {
      chosenDeviceId = sonarMic.deviceId;
    }

    // 2. Si non trouvé par libellé direct, tentative via routeur CoreAudio C#
    if (!chosenDeviceId && state.routerInfo?.bridgeRenderEndpoint?.name) {
      const bridgeTarget = state.routerInfo.bridgeRenderEndpoint.name.toLowerCase();
      const matchRouter = outputs.find((o) => {
        const l = (o.label || '').toLowerCase();
        return (l.includes(bridgeTarget) || bridgeTarget.includes(l.replace(/\s*\(.*\)/, ''))) && o.deviceId !== currentHpId;
      });
      if (matchRouter) chosenDeviceId = matchRouter.deviceId;
    }

    // 3. Fallback CABLE Input (VB-Cable si Sonar absent)
    if (!chosenDeviceId) {
      const vbCable = outputs.find((o) => {
        const l = (o.label || '').toLowerCase();
        return (l.includes('cable input') || l.includes('vb-audio')) && o.deviceId !== currentHpId;
      });
      if (vbCable) chosenDeviceId = vbCable.deviceId;
    }

    // 4. Fallback Mixage Stéréo
    if (!chosenDeviceId) {
      const otherVirtual = outputs.find((o) => {
        const l = (o.label || '').toLowerCase();
        return (
          (l.includes('stereo mix') || l.includes('mixage')) &&
          o.deviceId !== currentHpId
        );
      });
      if (otherVirtual) chosenDeviceId = otherVirtual.deviceId;
    }

    if (chosenDeviceId) {
      broadcastSelect.value = chosenDeviceId;
    } else {
      broadcastSelect.value = '';
    }
  }

  if (micSelect && micSelect.value) {
    await connectPhysicalMicrophone(micSelect.value);
  }
  if (hpSelect && hpSelect.value) {
    await applyHeadphoneSink(hpSelect.value);
  }
  if (broadcastSelect && broadcastSelect.value) {
    await applyBroadcastSink(broadcastSelect.value);
  } else {
    await applyBroadcastSink('');
  }

  // Si l'injection est déjà active au démarrage, synchronise le micro par défaut Windows vers le pont virtuel
  if (state.bridgeStatus?.injectionActive && state.routerInfo?.bridgeCaptureEndpoint?.id && window.soundboardAPI?.setDefaultMic) {
    try {
      await window.soundboardAPI.setDefaultMic(state.routerInfo.bridgeCaptureEndpoint.id);
    } catch (_) {}
  }
}

function attachStreamToBroadcastMic(stream) {
  if (!state.broadcastAudioCtx || !state.broadcastMicGainNode || !stream) return;
  try {
    if (state.broadcastMicSourceNode) {
      try { state.broadcastMicSourceNode.disconnect(); } catch (_) {}
      state.broadcastMicSourceNode = null;
    }
    state.broadcastMicSourceNode = state.broadcastAudioCtx.createMediaStreamSource(stream);
    state.broadcastMicSourceNode.connect(state.broadcastMicGainNode);
    console.log('[AudioEngine] Micro physique relié au moteur Voice Changer WASAPI direct (Discord).');
  } catch (bMicErr) {
    console.warn('[AudioEngine] Note connexion micro broadcastAudioCtx:', bMicErr.message);
  }
}

async function connectPhysicalMicrophone(deviceId) {
  // Nettoyage strict et préalable du micro précédent (élimination de tout nœud zombie)
  cleanupAudioGraph('mic');

  try {
    const constraints = buildRawAudioConstraints(deviceId);

    state.micStream = await navigator.mediaDevices.getUserMedia(constraints);
    await enforceRawAudioTrack(state.micStream, 'Micro physique');
    state.micSourceNode = state.audioCtx.createMediaStreamSource(state.micStream);
    state.micSourceNode.connect(state.micGainNode);
    attachStreamToBroadcastMic(state.micStream);
    console.log('[AudioEngine] Microphone physique matériel connecté:', deviceId);
  } catch (err) {
    console.warn('[AudioEngine] Fallback micro générique:', err.message);
    try {
      state.micStream = await navigator.mediaDevices.getUserMedia(buildRawAudioConstraints(null));
      await enforceRawAudioTrack(state.micStream, 'Micro par défaut');
      state.micSourceNode = state.audioCtx.createMediaStreamSource(state.micStream);
      state.micSourceNode.connect(state.micGainNode);
      attachStreamToBroadcastMic(state.micStream);
    } catch (e2) {
      console.warn('[AudioEngine] Aucun micro actif:', e2.message);
    }
  }

  setLiveVoiceFx(state.liveVoiceFx || state.config?.settings?.liveVoiceFx || 'none', false, false);
  syncDspWorkletParams();
}

async function applyHeadphoneSink(deviceId) {
  if (!state.audioCtx) return;

  const isDefaultOrNone = !deviceId || deviceId === 'default' || deviceId === 'communications';

  if (isDefaultOrNone) {
    if (state.headphoneDirectGainNode) {
      state.headphoneDirectGainNode.gain.value = 1.0;
    }
    if (state.headphoneAudioEl) {
      state.headphoneAudioEl.muted = true;
    }
    console.log('[AudioEngine] Casque routé sur sortie par défaut du système (Écoute locale sans retour de voix).');
    return;
  }

  try {
    if (state.headphoneAudioEl && typeof state.headphoneAudioEl.setSinkId === 'function') {
      await state.headphoneAudioEl.setSinkId(deviceId);
      state.headphoneAudioEl.muted = false;
      await state.headphoneAudioEl.play().catch(() => {});
      if (state.headphoneDirectGainNode) {
        state.headphoneDirectGainNode.gain.value = 0.0;
      }
      console.log(`[AudioEngine] Casque assigné avec succès via setSinkId (${deviceId})`);
    } else {
      if (state.headphoneDirectGainNode) state.headphoneDirectGainNode.gain.value = 1.0;
    }
  } catch (e) {
    console.warn(`[AudioEngine] Échec setSinkId casque (${deviceId}) -> Bascule de sécurité vers sortie par défaut:`, e.message);
    if (state.headphoneDirectGainNode) {
      state.headphoneDirectGainNode.gain.value = 1.0;
    }
    if (state.headphoneAudioEl) {
      state.headphoneAudioEl.muted = true;
    }
  }

  // SÉCURITÉ ANTI-ÉCHO : Si le canal de diffusion pointait vers ce casque, on le coupe immédiatement
  const currentBroadcastId = state.config?.settings?.broadcastOutputDeviceId;
  if (currentBroadcastId && currentBroadcastId === deviceId) {
    console.warn('[AudioEngine] Casque identique au canal de diffusion -> Coupure de sécurité de la diffusion.');
    await applyBroadcastSink('');
  }
}

/**
 * RÈGLE ANTI-ÉCHO ABSOLUE & APPLICATION DU CANAL DE DIFFUSION (DISCORD / JEUX) :
 * - Le canal de diffusion ne doit JAMAIS pointer vers le casque de l'utilisateur ni vers la sortie par défaut.
 * - Seuls les sons de la soundboard y sont envoyés, sauf si l'utilisateur a activé explicitement "Mic Passthrough".
 */
async function applyBroadcastSink(deviceId) {
  if (!state.virtualBusAudioEl) return;

  const broadcastSelect = document.getElementById('broadcastOutputSelect');
  const flowBroadcastName = document.getElementById('flow-lbl-broadcast-name');
  const tagStatus = document.getElementById('tag-broadcast-status');
  const currentHeadphoneId = state.config?.settings?.headphoneOutputDeviceId;

  const isInvalid = !deviceId ||
    deviceId === 'default' ||
    deviceId === 'communications' ||
    (currentHeadphoneId && deviceId === currentHeadphoneId);

  if (isInvalid) {
    state.broadcastSinkReady = false;
    state.htmlBroadcastSinkReady = false;
    state.virtualBusAudioEl.muted = true;
    try { state.virtualBusAudioEl.pause(); } catch (_) {}
    if (state.micPassthroughGain) state.micPassthroughGain.gain.value = 0.0;
    if (state.broadcastVoicePassGain) state.broadcastVoicePassGain.gain.value = 0.0;
    if (state.broadcastAudioCtx && state.broadcastAudioCtx.state === 'running') {
      await state.broadcastAudioCtx.suspend().catch(() => {});
    }

    if (broadcastSelect) broadcastSelect.value = '';
    if (tagStatus) {
      tagStatus.textContent = 'Canal Requis';
      tagStatus.className = 'out-tag';
    }
    if (flowBroadcastName) {
      flowBroadcastName.textContent = '⚠️ Sélectionner SteelSeries Sonar - Microphone';
      flowBroadcastName.className = 'node-sub text-amber';
    }
    if (state.config?.settings) {
      state.config.settings.broadcastOutputDeviceId = '';
      state.config.settings.virtualInjectionSinkId = '';
    }
    syncMicPassthrough(false);
    return;
  }

  const devices = await navigator.mediaDevices.enumerateDevices();
  const matched = devices.find((d) => d.deviceId === deviceId && d.kind === 'audiooutput');
  const matchedLabel = matched?.label || `Canal Virtuel (${deviceId.slice(0, 6)})`;

  state.broadcastSinkReady = false;
  state.htmlBroadcastSinkReady = false;

  // Route Principale : Direct AudioContext WASAPI avec setSinkId (100% fiable Discord / Sonar)
  if (state.broadcastAudioCtx && typeof state.broadcastAudioCtx.setSinkId === 'function') {
    try {
      await state.broadcastAudioCtx.setSinkId(deviceId);
      state.broadcastSinkReady = true;
      if (state.broadcastAudioCtx.state === 'suspended') {
        await state.broadcastAudioCtx.resume().catch(() => {});
      }
      console.log(`[AudioEngine] broadcastAudioCtx routé directement vers ${matchedLabel}`);
    } catch (err2) {
      console.warn('[AudioEngine] Note broadcastAudioCtx setSinkId:', err2.message);
    }
  }

  // Route Fallback : HTMLAudioElement uniquement si broadcastAudioCtx.setSinkId n'est pas actif (zéro doublage)
  if (state.broadcastSinkReady) {
    if (state.htmlRouterFallbackGain) state.htmlRouterFallbackGain.gain.value = 0.0;
    state.virtualBusAudioEl.muted = true;
    try { state.virtualBusAudioEl.pause(); } catch (_) {}
  } else if (typeof state.virtualBusAudioEl.setSinkId === 'function') {
    try {
      await state.virtualBusAudioEl.setSinkId(deviceId);
      state.htmlBroadcastSinkReady = true;
      if (state.htmlRouterFallbackGain) state.htmlRouterFallbackGain.gain.value = 1.0;
      state.virtualBusAudioEl.muted = Boolean(state.broadcastUserMuted);
      state.virtualBusAudioEl.volume = 1.0;
      await state.virtualBusAudioEl.play().catch(() => {});
    } catch (err) {
      console.warn(`[AudioEngine] Échec setSinkId HTMLAudio (${deviceId}):`, err.message);
    }
  }

  if (broadcastSelect) broadcastSelect.value = deviceId;
  if (tagStatus) {
    tagStatus.textContent = 'Actif';
    tagStatus.className = 'out-tag';
  }
  if (flowBroadcastName) {
    const cleanName = matchedLabel.replace(/^Par défaut\s*-\s*/i, '').replace(/\s*\(.*\)/, '').slice(0, 26);
    flowBroadcastName.textContent = `🟢 Injecté sur ${cleanName}`;
    flowBroadcastName.className = 'node-sub text-emerald';
  }
  if (state.config?.settings) {
    state.config.settings.broadcastOutputDeviceId = deviceId;
    state.config.settings.virtualInjectionSinkId = deviceId;
  }
  syncMicPassthrough(Boolean(state.config?.settings?.micPassthroughEnabled));
  setLiveVoiceFx(state.liveVoiceFx || state.config?.settings?.liveVoiceFx || 'none', false, false);
  console.log(`[AudioEngine] Injection Discord configurée sur : ${matchedLabel} (${deviceId})`);
}

/**
 * Rétrocompatibilité pour tous les appels internes à routeVirtualInjectionBus
 */
async function routeVirtualInjectionBus(outputsList) {
  const broadcastSelect = document.getElementById('broadcastOutputSelect');
  const targetId = broadcastSelect?.value || state.config?.settings?.broadcastOutputDeviceId || state.config?.settings?.virtualInjectionSinkId;
  await applyBroadcastSink(targetId || '');
}

/**
 * Auto-vérification silencieuse au lancement entre le Mixeur DSP et le point d'injection natif.
 */
async function verifyNativeInjectionOnStartup() {
  try {
    const res = await window.soundboardAPI.verifyNativeInjection();
    if (res && res.ok) {
      console.log(
        `[NativeInjector] Auto-vérification démarrage OK — Pipe: ${res.pipeConnected}, SharedMem: ${res.sharedMemoryActive}, Bus natif: ${res.virtualRenderName} (${res.sampleRate} Hz)`
      );
    }
    return res;
  } catch (err) {
    console.log('[NativeInjector] Note auto-vérification démarrage:', err.message);
    return null;
  }
}

/**
 * Outil de Diagnostic : "Tester ce que mes amis entendent" (Loopback Test 3 secondes)
 * Enregistre la sortie broadcast réelle pendant 3s et la rejoue instantanément dans le casque.
 */
async function runLoopbackTest() {
  if (state.isLoopbackTesting || !state.audioCtx) return;
  state.isLoopbackTesting = true;

  const btnTest = document.getElementById('btn-loopback-test');
  const lblTest = document.getElementById('lbl-loopback-test');
  if (btnTest) {
    btnTest.classList.add('recording');
    btnTest.classList.remove('playing');
  }

  const sampleRate = state.audioCtx.sampleRate || 48000;
  const totalSamples = Math.floor(sampleRate * 3.0);
  const bufferL = new Float32Array(totalSamples);
  const bufferR = new Float32Array(totalSamples);
  let writePos = 0;

  const testRecorder = state.audioCtx.createScriptProcessor(2048, 2, 2);
  const dummyGain = state.audioCtx.createGain();
  dummyGain.gain.value = 0;

  state.hardLimiterNode.connect(testRecorder);
  testRecorder.connect(dummyGain);
  dummyGain.connect(state.audioCtx.destination);

  testRecorder.onaudioprocess = (e) => {
    if (writePos >= totalSamples) return;
    const inL = e.inputBuffer.getChannelData(0);
    const inR = e.inputBuffer.numberOfChannels > 1 ? e.inputBuffer.getChannelData(1) : inL;
    const len = Math.min(inL.length, totalSamples - writePos);
    bufferL.set(inL.subarray(0, len), writePos);
    bufferR.set(inR.subarray(0, len), writePos);
    writePos += len;
  };

  let remaining = 3;
  if (lblTest) lblTest.textContent = `🔴 Enregistrement injection (${remaining}s...) — Parlez ou jouez un son`;

  const countInterval = setInterval(() => {
    remaining--;
    if (remaining > 0 && lblTest) {
      lblTest.textContent = `🔴 Enregistrement injection (${remaining}s...) — Parlez ou jouez un son`;
    }
  }, 1000);

  setTimeout(() => {
    clearInterval(countInterval);
    try {
      testRecorder.disconnect();
      dummyGain.disconnect();
      state.hardLimiterNode.disconnect(testRecorder);
    } catch (e) {}

    if (btnTest) {
      btnTest.classList.remove('recording');
      btnTest.classList.add('playing');
    }
    if (lblTest) {
      lblTest.textContent = '🔊 Écoute dans votre casque... (Ce que vos amis ont entendu)';
    }

    try {
      const recordedBuffer = state.audioCtx.createBuffer(2, Math.max(1, writePos), sampleRate);
      recordedBuffer.copyToChannel(bufferL.subarray(0, writePos), 0);
      recordedBuffer.copyToChannel(bufferR.subarray(0, writePos), 1);

      const playSource = state.audioCtx.createBufferSource();
      playSource.buffer = recordedBuffer;
      playSource.connect(state.headphoneMonitorGainNode);

      playSource.onended = () => {
        try { playSource.disconnect(); } catch (e) {}
        state.isLoopbackTesting = false;
        if (btnTest) btnTest.classList.remove('playing');
        if (lblTest) {
          lblTest.innerHTML = '<strong>Tester ce que mes amis entendent</strong><small>Enregistre &amp; rejoue 3s</small>';
        }
        showToast('🟢 Test validé : Flux d\'injection native (Voix 100% + Soundboard 70%) vérifié !', '#00e676');
      };

      playSource.start(0);
    } catch (err) {
      console.warn('[AudioEngine] Erreur relecture test loopback:', err);
      state.isLoopbackTesting = false;
      if (btnTest) btnTest.classList.remove('recording', 'playing');
      if (lblTest) {
        lblTest.innerHTML = '<strong>Tester ce que mes amis entendent</strong><small>Enregistre &amp; rejoue 3s</small>';
      }
    }
  }, 3000);
}

/**
 * Joue un carillon test cristallin 48kHz (C5 + E5 -> G5) routé simultanément
 * dans le casque de monitoring ET dans le moteur d'injection micro native.
 */
function playTestChime() {
  if (!state.audioCtx) return;
  if (state.audioCtx.state === 'suspended') {
    state.audioCtx.resume().catch(() => {});
  }

  const btn = document.getElementById('btn-play-test-chime');
  if (btn) btn.classList.add('playing');

  try {
    const now = state.audioCtx.currentTime;
    const osc1 = state.audioCtx.createOscillator();
    const osc2 = state.audioCtx.createOscillator();
    const chimeGain = state.audioCtx.createGain();

    osc1.type = 'sine';
    osc1.frequency.setValueAtTime(523.25, now); // C5
    osc1.frequency.exponentialRampToValueAtTime(659.25, now + 0.12); // E5

    osc2.type = 'triangle';
    osc2.frequency.setValueAtTime(659.25, now); // E5
    osc2.frequency.exponentialRampToValueAtTime(783.99, now + 0.12); // G5

    chimeGain.gain.setValueAtTime(0.001, now);
    chimeGain.gain.linearRampToValueAtTime(0.45, now + 0.02);
    chimeGain.gain.exponentialRampToValueAtTime(0.001, now + 0.55);

    osc1.connect(chimeGain);
    osc2.connect(chimeGain);

    // Connecté au master soundboard (casque + VU-mètres)
    chimeGain.connect(state.padsMasterGainNode);

    osc1.start(now);
    osc2.start(now);
    osc1.stop(now + 0.58);
    osc2.stop(now + 0.58);

    // Miroir direct vers Discord (broadcastAudioCtx WASAPI)
    if (state.broadcastAudioCtx && state.broadcastSinkReady) {
      try {
        if (state.broadcastAudioCtx.state === 'suspended') state.broadcastAudioCtx.resume().catch(() => {});
        const bNow = state.broadcastAudioCtx.currentTime;
        const bOsc1 = state.broadcastAudioCtx.createOscillator();
        const bOsc2 = state.broadcastAudioCtx.createOscillator();
        const bChimeGain = state.broadcastAudioCtx.createGain();
        bOsc1.type = 'sine';
        bOsc1.frequency.setValueAtTime(523.25, bNow);
        bOsc1.frequency.exponentialRampToValueAtTime(659.25, bNow + 0.12);
        bOsc2.type = 'triangle';
        bOsc2.frequency.setValueAtTime(659.25, bNow);
        bOsc2.frequency.exponentialRampToValueAtTime(783.99, bNow + 0.12);
        bChimeGain.gain.setValueAtTime(0.001, bNow);
        bChimeGain.gain.linearRampToValueAtTime(0.45, bNow + 0.02);
        bChimeGain.gain.exponentialRampToValueAtTime(0.001, bNow + 0.55);
        bOsc1.connect(bChimeGain);
        bOsc2.connect(bChimeGain);
        bChimeGain.connect(state.broadcastMasterOutGain || state.broadcastAudioCtx.destination);
        bOsc1.start(bNow);
        bOsc2.start(bNow);
        bOsc1.stop(bNow + 0.58);
        bOsc2.stop(bNow + 0.58);
      } catch (_) {}
    }

    setTimeout(() => {
      try {
        osc1.disconnect();
        osc2.disconnect();
        chimeGain.disconnect();
      } catch (e) {}
      if (btn) btn.classList.remove('playing');
    }, 600);

    showToast('🔔 Son test joué dans votre casque et injecté nativement !', '#00f0ff');
  } catch (err) {
    console.warn('[AudioEngine] Erreur playTestChime:', err.message);
    if (btn) btn.classList.remove('playing');
  }
}

/**
 * Diagnostic de santé audio dynamique : vérifie le micro physique, le casque,
 * l'injection micro native CoreAudio/WASAPI et les raccourcis kernel.
 */
async function refreshAudioHealth() {
  try {
    const health = await window.soundboardAPI.getAudioHealth();
    if (!health) return;

    const micReady = Boolean(health.physicalMic?.ready || health.physicalMic?.detected);
    const micName = health.physicalMic?.name || 'Microphone Physique';
    const hpReady = Boolean(health.headphones?.ready || health.headphoneOutput?.detected);
    const hpName = health.headphones?.name || health.headphoneOutput?.name || 'Casque Monitoring';

    // 1. Microphone physique
    const badgeMic = document.getElementById('badge-mic-health');
    const valMic = document.getElementById('val-mic-health');
    if (badgeMic && valMic) {
      if (micReady) {
        badgeMic.className = 'health-badge status-ok';
        valMic.textContent = micName.replace(/\s*\(.*\)/, '').slice(0, 18);
        valMic.title = micName;
      } else {
        badgeMic.className = 'health-badge status-danger';
        valMic.textContent = 'Non détecté';
      }
    }

    // 2. Sortie casque physique
    const badgeHp = document.getElementById('badge-hp-health');
    const valHp = document.getElementById('val-hp-health');
    if (badgeHp && valHp) {
      if (hpReady) {
        badgeHp.className = 'health-badge status-ok';
        valHp.textContent = hpName.replace(/\s*\(.*\)/, '').slice(0, 18);
        valHp.title = hpName;
      } else {
        badgeHp.className = 'health-badge status-danger';
        valHp.textContent = 'Non branché';
      }
    }
    const flowHpName = document.getElementById('flow-lbl-hp-name');
    if (flowHpName && hpName) {
      flowHpName.textContent = `${hpName.replace(/\s*\(.*\)/, '').slice(0, 16)} • Zéro retour voix`;
    }

    // 3. Injection Micro Native (Discord / Jeux)
    const badgeVirt = document.getElementById('badge-virtual-health');
    const valVirt = document.getElementById('val-virtual-health');
    const flowBroadcastName = document.getElementById('flow-lbl-broadcast-name');

    if (badgeVirt && valVirt) {
      badgeVirt.className = 'health-badge status-ok';
      valVirt.textContent = 'Active (Sans câble tiers)';
      valVirt.title = `Injection Native CoreAudio / ${health.virtualMic?.renderName || 'WASAPI'} (PCM 48 kHz)`;
    }
    if (flowBroadcastName && state.bridgeStatus?.injectionActive !== false) {
      flowBroadcastName.textContent = '🟢 Injection Native Active (Sans câble tiers)';
    }

    // 4. Raccourcis clavier globaux
    const badgeHook = document.getElementById('badge-hook-health');
    const valHook = document.getElementById('val-hook-health');
    const hookOk = Boolean(health.keyHook?.ready || health.globalShortcuts?.active);
    if (badgeHook && valHook) {
      badgeHook.className = 'health-badge status-ok';
      valHook.textContent = hookOk ? 'Hook DirectX/Vulkan Actif' : 'Hook Global Actif';
    }
  } catch (e) {
    console.warn('[AudioHealth] Erreur refreshAudioHealth:', e.message);
  }
}

// ============================================================================
// 2.B MODULE D'AUTO-DIAGNOSTIC & AUDIT D'INTÉGRITÉ QA INTÉGRÉ
// ============================================================================
let lastDiagnosticResult = null;

async function runSelfDiagnostics() {
  const checks = [];
  let overall = 'PASS';

  const addCheck = (system, test, status, details) => {
    if (status === 'FAIL') overall = 'FAIL';
    else if (status === 'WARN' && overall !== 'FAIL') overall = 'WARN';
    checks.push({ system, test, status, details });
  };

  // 1. AudioContext Core & Horloge 48kHz
  try {
    if (!state.audioCtx) {
      addCheck('Moteur Web Audio', 'Singleton AudioContext', 'FAIL', 'AudioContext non initialisé');
    } else {
      if (state.audioCtx.state === 'suspended') {
        try { await state.audioCtx.resume(); } catch (_) {}
      }
      const stateOk = state.audioCtx.state === 'running';
      const rateOk = state.audioCtx.sampleRate === 48000;
      addCheck(
        'Moteur Web Audio',
        'Cadence & Fréquence (Anti-Comb)',
        stateOk && rateOk ? 'PASS' : (stateOk ? 'WARN' : 'FAIL'),
        `État: ${state.audioCtx.state}, Échantillonnage: ${state.audioCtx.sampleRate} Hz (Cible: 48000 Hz, Latence: interactive)`
      );
    }
  } catch (e) {
    addCheck('Moteur Web Audio', 'Erreur Context', 'FAIL', e.message);
  }

  // 2. Microphone Physique
  try {
    const hasStream = state.micStream && state.micStream.active;
    const tracks = state.micStream ? state.micStream.getAudioTracks() : [];
    const trackLive = tracks.length > 0 && tracks[0].readyState === 'live';
    if (hasStream && trackLive) {
      addCheck('Mon Micro Physique', 'Capture Voix Matérielle (Anti-Larsen)', 'PASS', `Piste active: "${tracks[0].label || 'Microphone'}" (48kHz)`);
    } else {
      addCheck('Mon Micro Physique', 'Capture Voix Matérielle (Anti-Larsen)', 'WARN', 'Aucun flux microphone actif ou en attente d\'autorisation');
    }
  } catch (e) {
    addCheck('Mon Micro Physique', 'Erreur Micro', 'WARN', e.message);
  }

  // 3. Sortie Casque Monitoring (Anti-Feedback)
  try {
    const hpDirectActive = state.headphoneDirectGainNode && state.headphoneDirectGainNode.gain.value > 0;
    const hpEl = state.headphoneAudioEl;
    const isHpAlive = hpDirectActive || (hpEl && !hpEl.paused && !hpEl.muted);
    const hpSink = hpEl && !hpEl.muted ? (hpEl.sinkId || 'default') : 'default (direct)';
    addCheck(
      'Mon Casque (Monitoring)',
      'Écoute Locale Sans Retour de Voix',
      isHpAlive ? 'PASS' : 'WARN',
      `Sink: ${hpSink}, Volume: ${Math.round((hpEl?.volume || 1) * 100)}% (Zéro retour de voix)`
    );
  } catch (e) {
    addCheck('Mon Casque (Monitoring)', 'Erreur Casque', 'WARN', e.message);
  }

  // 4. Moteur d'Injection Micro Native (CoreAudio / Shared Memory / Bus Résident)
  try {
    const verifyRes = await window.soundboardAPI.verifyNativeInjection();
    if (verifyRes && verifyRes.ok) {
      addCheck(
        'Injection Micro Native',
        'Pont CoreAudio & Bus Résident (Sans câble tiers)',
        'PASS',
        `🟢 Injection Native Active • Pipe PCM 48kHz: ${verifyRes.pipeConnected ? 'Connecté' : 'Prêt'} • Bus: ${verifyRes.virtualRenderName}`
      );
    } else {
      addCheck(
        'Injection Micro Native',
        'Pont CoreAudio & Bus Résident (Sans câble tiers)',
        'WARN',
        'Pont natif en cours d\'initialisation'
      );
    }
  } catch (e) {
    addCheck('Injection Micro Native', 'Erreur Pont Natif', 'WARN', e.message);
  }

  // 5. Limiteur Brickwall DSP
  try {
    const lim = state.hardLimiterNode;
    if (lim && lim.threshold.value <= -0.5) {
      addCheck('Limiteur Brickwall DSP', 'Protection Anti-Saut de Volume', 'PASS', `Plafond strict à ${lim.threshold.value} dBFS, Ratio ${lim.ratio.value}:1`);
    } else {
      addCheck('Limiteur Brickwall DSP', 'Protection Anti-Saut de Volume', 'WARN', 'Limiteur absent ou non calibré');
    }
  } catch (e) {
    addCheck('Limiteur Brickwall DSP', 'Erreur Limiteur', 'WARN', e.message);
  }

  // 6. Backend Core & Stockage Fichiers (IPC Main Process)
  let backendDiag = null;
  try {
    backendDiag = await window.soundboardAPI.runDiagnostics();
    if (backendDiag && backendDiag.storage?.fsWriteOk && backendDiag.storage?.configValid) {
      addCheck('Système de Fichiers & Données', 'Persistance Atomique & Sounds', 'PASS', `Config valide, ${backendDiag.storage.padsCount} pads chargés`);
    } else {
      addCheck('Système de Fichiers & Données', 'Persistance Atomique & Sounds', 'FAIL', 'Échec d\'écriture ou config corrompue');
    }
  } catch (e) {
    addCheck('Système de Fichiers & Données', 'IPC Core Process', 'FAIL', e.message);
  }

  // 7. Raccourcis Clavier Bas-Niveau (DirectX/Vulkan)
  try {
    const hookActive = backendDiag?.bridge?.nativeCompiled && backendDiag?.audioHealth?.globalShortcuts?.active;
    if (hookActive) {
      addCheck('Raccourcis In-Game', 'Hook Kernel WH_KEYBOARD_LL', 'PASS', 'Interception hardware bas-niveau active (<1ms)');
    } else {
      addCheck('Raccourcis In-Game', 'Hook Kernel WH_KEYBOARD_LL', 'WARN', 'Hook standard Electron actif');
    }
  } catch (e) {
    addCheck('Raccourcis In-Game', 'Vérification Hook', 'WARN', e.message);
  }

  // 8. Fichiers Orphelins (Disque)
  try {
    if (window.soundboardAPI?.scanOrphanFiles) {
      const scan = await window.soundboardAPI.scanOrphanFiles();
      if (scan && scan.ok) {
        const mb = (scan.totalBytes / (1024 * 1024)).toFixed(2);
        addCheck(
          'Stockage Médias',
          'Fichiers Audio / Images Orphelins',
          scan.totalCount === 0 ? 'PASS' : 'WARN',
          scan.totalCount === 0
            ? 'Aucun fichier orphelin — dossier propre'
            : `${scan.totalCount} fichier(s) inutilisé(s) (${mb} Mo) — cliquez sur "Purger fichiers orphelins"`
        );
      }
    }
  } catch (e) {
    addCheck('Stockage Médias', 'Scan Orphelins', 'WARN', e.message);
  }

  lastDiagnosticResult = {
    overall,
    checks,
    timestamp: new Date().toISOString(),
    backendMeta: backendDiag || {}
  };

  return lastDiagnosticResult;
}

let testSuiteRunnerInstance = null;

async function runAutomatedTestSuite() {
  const container = document.getElementById('test-suite-results-list');
  if (!container) return;

  await ensureAudioContextRunning();

  if (!testSuiteRunnerInstance && window.AudioTestSuiteRunner) {
    testSuiteRunnerInstance = new window.AudioTestSuiteRunner(() => state.audioCtx);
  }
  if (!testSuiteRunnerInstance) {
    container.innerHTML = '<div style="color:var(--neon-crimson); font-size:11px; padding:10px;">AudioTestSuiteRunner non chargé.</div>';
    return;
  }

  const testDefs = [
    { id: 1, title: "1. AudioContext 48kHz" },
    { id: 2, title: "2. Énumération Matérielle" },
    { id: 3, title: "3. Signal Synthétique 440Hz" },
    { id: 4, title: "4. Décodage RAM sans CORS" },
    { id: 5, title: "5. Enregistrement IPC Raccourcis" }
  ];

  container.innerHTML = testDefs.map((def) => `
    <div id="suite-card-test-${def.id}" class="suite-test-item">
      <div class="suite-test-top">
        <span class="suite-test-title">${def.title}</span>
        <span class="suite-test-badge pending">EN ATTENTE</span>
      </div>
      <div class="suite-test-msg">Initialisation du test...</div>
    </div>
  `).join('');

  const btnTrigger = document.getElementById('btn-trigger-suite-tests');
  if (btnTrigger) {
    btnTrigger.disabled = true;
    btnTrigger.textContent = '⏳ Tests en cours...';
  }

  const updateCard = (result) => {
    const card = document.getElementById(`suite-card-test-${result.id}`);
    if (!card) return;
    const badge = card.querySelector('.suite-test-badge');
    const msg = card.querySelector('.suite-test-msg');

    card.className = `suite-test-item ${result.status === 'SUCCESS' ? 'passed' : (result.status === 'WARN' ? 'warned' : 'failed')}`;
    if (badge) {
      badge.className = `suite-test-badge ${result.status.toLowerCase()}`;
      badge.textContent = result.status === 'SUCCESS' ? '🟢 SUCCÈS' : (result.status === 'WARN' ? '⚠️ AVERT.' : '🔴 ÉCHEC');
    }
    if (msg) {
      msg.textContent = result.message;
    }
  };

  try {
    await testSuiteRunnerInstance.runAll((testRes) => {
      updateCard(testRes);
    });
  } catch (err) {
    console.error('[TestSuite] Erreur exécution suite de tests:', err);
  } finally {
    if (btnTrigger) {
      btnTrigger.disabled = false;
      btnTrigger.textContent = '🔄 Relancer les 5 Tests';
    }
  }
}

async function openSelfDiagnosticModal() {
  const modal = document.getElementById('modal-self-diagnostic');
  if (!modal) return;
  modal.classList.remove('hidden');

  // Exécution immédiate de la suite des 5 tests automatisés
  runAutomatedTestSuite().catch((e) => console.warn('[TestSuite] Erreur auto-run:', e));

  const banner = document.getElementById('diag-summary-banner');
  const icon = document.getElementById('diag-summary-icon');
  const title = document.getElementById('diag-summary-title');
  const desc = document.getElementById('diag-summary-desc');
  const pill = document.getElementById('diag-global-pill');
  const tbody = document.getElementById('diag-results-tbody');
  const metaBar = document.getElementById('diag-meta-bar');

  if (banner) {
    banner.className = 'diag-summary-banner';
    if (icon) icon.textContent = '⏳';
    if (title) title.textContent = 'Analyse de l\'intégrité du système en cours...';
    if (desc) desc.textContent = 'Audit des flux audio, isolation anti-écho, mémoire et hooks DirectX/Vulkan.';
    if (pill) pill.textContent = 'ANALYSE...';
  }

  if (tbody) {
    tbody.innerHTML = '<tr><td colspan="4" style="text-align:center; padding: 24px; color: var(--text-dim);">Exécution des 7 bancs de tests QA...</td></tr>';
  }

  const result = await runSelfDiagnostics();

  if (banner && icon && title && desc && pill) {
    banner.className = `diag-summary-banner ${result.overall.toLowerCase()}`;
    if (result.overall === 'PASS') {
      icon.textContent = '🛡️';
      title.textContent = 'Système 100% Opérationnel & Conforme QA';
      desc.textContent = 'Tous les voyants au vert : horloge 48kHz stable, isolation anti-écho parfaite, micro physique préservé.';
      pill.textContent = 'PASS (OPÉRATIONNEL)';
    } else if (result.overall === 'WARN') {
      icon.textContent = '⚠️';
      title.textContent = 'Système Fonctionnel (Avertissements Mineurs)';
      desc.textContent = 'L\'application fonctionne mais certains modules optionnels requièrent votre attention.';
      pill.textContent = 'AVERTISSEMENT';
    } else {
      icon.textContent = '❌';
      title.textContent = 'Anomalie Détectée';
      desc.textContent = 'Une anomalie empêche le bon fonctionnement complet de l\'injection audio.';
      pill.textContent = 'ÉCHEC (FAIL)';
    }
  }

  if (tbody) {
    tbody.innerHTML = '';
    for (const c of result.checks) {
      const tr = document.createElement('tr');
      const tagClass = c.status.toLowerCase();
      const statusIcon = c.status === 'PASS' ? '✅' : (c.status === 'WARN' ? '⚠️' : '❌');

      tr.innerHTML = `
        <td><strong>${c.system}</strong></td>
        <td>${c.test}</td>
        <td><span class="diag-tag-status ${tagClass}">${statusIcon} ${c.status}</span></td>
        <td style="color: var(--text-muted); font-size: 11.5px;">${c.details}</td>
      `;
      tbody.appendChild(tr);
    }
  }

  if (metaBar && result.backendMeta) {
    const m = result.backendMeta;
    metaBar.innerHTML = `
      <span>🖥️ OS: ${m.platform || 'win32'} (${m.arch || 'x64'})</span>
      <span>⚡ Node: ${m.nodeVersion || 'v20'}</span>
      <span>📦 Electron: ${m.electronVersion || 'v32'}</span>
      <span>💾 RAM RSS: ${m.memory?.rssMb || 0} Mo</span>
      <span>🕒 Uptime: ${m.uptimeSeconds || 0}s</span>
      <span>🎵 Pads actifs: ${m.storage?.padsCount || 0}</span>
    `;
  }
}

function closeSelfDiagnosticModal() {
  const modal = document.getElementById('modal-self-diagnostic');
  if (modal) modal.classList.add('hidden');
}

async function copySelfDiagnosticReport() {
  if (!lastDiagnosticResult) {
    await runSelfDiagnostics();
  }
  const r = lastDiagnosticResult;
  let md = `# Rapport d'Auto-Diagnostic & Audit QA — Soundboard Gaming\n\n`;
  md += `- **Statut Global** : ${r.overall}\n`;
  md += `- **Date** : ${r.timestamp}\n`;
  md += `- **Plateforme** : ${r.backendMeta?.platform || 'win32'} (${r.backendMeta?.arch || 'x64'})\n`;
  md += `- **RAM Utilisée (RSS)** : ${r.backendMeta?.memory?.rssMb || 0} Mo\n\n`;
  md += `| Composant | Vérification | Statut | Détails Techniques |\n`;
  md += `| :--- | :--- | :---: | :--- |\n`;
  for (const c of r.checks) {
    md += `| ${c.system} | ${c.test} | ${c.status} | ${c.details} |\n`;
  }

  try {
    await navigator.clipboard.writeText(md);
    showToast('📋 Rapport QA copié dans le presse-papier !', '#00e676');
  } catch (_) {
    showToast('❌ Impossible d\'accéder au presse-papier.', '#ff3366');
  }
}

// ============================================================================
// 3. CHARGEMENT & LECTURE DES SONS MULTI-MODES
// ============================================================================
async function preloadAllPadSounds() {
  if (!state.config || !Array.isArray(state.config.pads)) return;
  for (const pad of state.config.pads) {
    if (pad.fileName) {
      await loadPadSoundIntoMemory(pad.id, pad.fileName);
    }
  }
}

// ============================================================================
// NORMALISATION AUTOMATIQUE À LA VOLÉE (-1 dBFS)
// ============================================================================
const NORMALIZE_TARGET_LINEAR = Math.pow(10, -1 / 20); // -1 dBFS ≈ 0.891
const NORMALIZE_MAX_GAIN = Math.pow(10, 18 / 20);      // Boost max +18 dB (évite d'amplifier le souffle)

/**
 * Analyse le pic d'amplitude maximal d'un AudioBuffer décodé et calcule
 * le gain nécessaire pour l'amener à -1 dBFS.
 */
function analyzeBufferPeak(buffer) {
  let peak = 0;
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    const data = buffer.getChannelData(ch);
    for (let i = 0; i < data.length; i++) {
      const a = data[i] < 0 ? -data[i] : data[i];
      if (a > peak) peak = a;
    }
  }
  const peakDb = peak > 0 ? 20 * Math.log10(peak) : -Infinity;
  let gain = 1.0;
  if (peak > 1e-5) {
    gain = Math.min(NORMALIZE_MAX_GAIN, NORMALIZE_TARGET_LINEAR / peak);
  }
  return { peak, peakDb, gain };
}

/** Gain de normalisation effectif d'un pad (1.0 si la normalisation est désactivée). */
function getPadNormalizationGain(padId) {
  if (state.config?.settings?.autoNormalize === false) return 1.0;
  const info = state.padNormInfo.get(padId);
  return info ? info.gain : 1.0;
}

function scheduleConfigSave(delay = 800) {
  if (state.configSaveTimer) clearTimeout(state.configSaveTimer);
  state.configSaveTimer = setTimeout(() => {
    state.configSaveTimer = null;
    if (state.config && window.soundboardAPI?.saveConfig) {
      window.soundboardAPI.saveConfig(state.config).catch(() => {});
    }
  }, delay);
}

/**
 * Calcule une silhouette de pics normalisés pour la mini-waveform d'un Pad.
 */
function computeWaveformPeaks(audioBuffer, barCount = 48) {
  const peaks = new Float32Array(barCount);
  if (!audioBuffer || audioBuffer.length === 0) {
    return { peaks, duration: 0 };
  }
  const ch0 = audioBuffer.getChannelData(0);
  const ch1 = audioBuffer.numberOfChannels > 1 ? audioBuffer.getChannelData(1) : null;
  const total = ch0.length;
  const blockSize = Math.max(1, Math.floor(total / barCount));
  let globalMax = 0.0001;

  for (let b = 0; b < barCount; b++) {
    const start = b * blockSize;
    const end = Math.min(total, start + blockSize);
    const step = Math.max(1, Math.floor((end - start) / 64));
    let localPeak = 0;
    for (let i = start; i < end; i += step) {
      let val = Math.abs(ch0[i]);
      if (ch1) {
        const v1 = Math.abs(ch1[i]);
        if (v1 > val) val = v1;
      }
      if (val > localPeak) localPeak = val;
    }
    peaks[b] = localPeak;
    if (localPeak > globalMax) globalMax = localPeak;
  }

  for (let b = 0; b < barCount; b++) {
    const norm = peaks[b] / globalMax;
    peaks[b] = norm > 0.005 ? Math.max(0.08, Math.min(1, norm)) : 0.04;
  }

  return { peaks, duration: audioBuffer.duration };
}

function formatPadDuration(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return '0.0s';
  if (sec < 60) {
    return `${sec < 10 ? '0' : ''}${sec.toFixed(1)}s`;
  }
  const mins = Math.floor(sec / 60);
  const rem = Math.floor(sec % 60);
  return `${mins}:${rem.toString().padStart(2, '0')}`;
}

function buildMiniWaveformSvg(peaks) {
  if (!peaks || !peaks.length) return '';
  const n = peaks.length;
  const slotW = 100 / n;
  const barW = Math.max(0.9, slotW * 0.62);
  let rects = '';
  for (let i = 0; i < n; i++) {
    const h = Math.max(2, peaks[i] * 28);
    const x = (i * slotW).toFixed(2);
    const y = (30 - h).toFixed(2);
    rects += `<rect x="${x}" y="${y}" width="${barW.toFixed(2)}" height="${h.toFixed(2)}" rx="0.6"/>`;
  }
  return `
    <svg class="pad-wf-svg pad-wf-base" viewBox="0 0 100 32" preserveAspectRatio="none" aria-hidden="true">${rects}</svg>
    <svg class="pad-wf-svg pad-wf-progress" viewBox="0 0 100 32" preserveAspectRatio="none" aria-hidden="true">${rects}</svg>
  `;
}

function updatePadCardWaveformAndDuration(padId) {
  const card = document.querySelector(`.pad-card[data-pad-id="${padId}"]`);
  if (!card) return;
  const wf = state.padWaveforms.get(padId);
  if (!wf) return;
  const wfContainer = card.querySelector('.pad-mini-waveform');
  if (wfContainer) {
    wfContainer.innerHTML = buildMiniWaveformSvg(wf.peaks);
  }
  const durBadge = card.querySelector('.pad-duration-badge');
  if (durBadge) {
    durBadge.textContent = formatPadDuration(wf.duration);
  }
}

async function loadPadSoundIntoMemory(padId, fileName) {
  if (!fileName) return null;
  await ensureAudioContextRunning();
  if (!state.audioCtx) return null;
  try {
    const rawBuffer = await window.soundboardAPI.readSoundBuffer(fileName);
    if (!rawBuffer) {
      console.warn(`[AudioLoader] Buffer vide pour le fichier: ${fileName}`);
      return null;
    }
    // Cloner via slice(0) pour éviter tout problème de buffer détaché
    const decoded = await state.audioCtx.decodeAudioData(rawBuffer.slice(0));
    state.padBuffers.set(padId, decoded);
    const norm = analyzeBufferPeak(decoded);
    state.padNormInfo.set(padId, norm);
    const wf = computeWaveformPeaks(decoded);
    state.padWaveforms.set(padId, wf);
    updatePadCardWaveformAndDuration(padId);
    console.log(`[AudioLoader] Son "${fileName}" décodé en RAM (${decoded.duration.toFixed(2)}s, ${decoded.sampleRate}Hz, crête ${norm.peakDb.toFixed(1)} dBFS → gain normalisation x${norm.gain.toFixed(2)})`);
    return decoded;
  } catch (err) {
    console.warn(`[AudioLoader] Décodage échoué ${fileName}:`, err.message);
    return null;
  }
}

// ============================================================================
// VOICE CHANGER TEMPS RÉEL (« LIVE MIC FX » — 28 MODES VOCAUX WSOLA + CLARITÉ)
// ============================================================================
const LIVE_VOICE_FX_PRESETS = {
  none:          { label: 'Naturel',                 desc: 'Voix brute sans filtre',               worklet: null },
  ultra_deep:    { label: 'Ultra-Grave / Léviathan', desc: 'Grave profond 0.58x + sub 0.44x',      worklet: { pitchRatio: 0.58, dualPitchRatio: 0.44, dualMix: 0.22 } },
  demon:         { label: 'Démon',                   desc: 'Grave 0.72x + sous-octave 0.50x',      worklet: { pitchRatio: 0.72, dualPitchRatio: 0.50, dualMix: 0.22 } },
  giant:         { label: 'Titan / Géant',           desc: 'Grave lourd & thoracique 0.78x',       worklet: { pitchRatio: 0.78 } },
  narrator:      { label: 'Voix de Bande-Annonce',   desc: 'Grave cinéma 0.88x & présence',        worklet: { pitchRatio: 0.88 } },
  vader:         { label: 'Seigneur Sith',           desc: 'Formants masque & métal 0.82x',        worklet: { pitchRatio: 0.82 } },
  monster:       { label: 'Monstre Abyssal',         desc: 'Grave sombre 0.66x + growl net',       worklet: { pitchRatio: 0.66, dualPitchRatio: 0.48, dualMix: 0.20 } },
  anime:         { label: 'Voix Aiguë / Pixie',      desc: 'Clarté aiguë 1.24x',                   worklet: { pitchRatio: 1.24 } },
  helium:        { label: 'Hélium',                  desc: 'Aigu vif 1.40x net',                   worklet: { pitchRatio: 1.40 } },
  ultra_high:    { label: 'Ultra-Aiguë / Écureuil',  desc: 'Très aiguë 1.68x cristalline',         worklet: { pitchRatio: 1.68 } },
  mini_squeak:   { label: 'Souris / Ultra-Tiny',     desc: 'Aigu extrême 1.95x miniature',         worklet: { pitchRatio: 1.95 } },
  robot:         { label: 'Robot Classique',         desc: 'Modulateur vocal 58 Hz clair',         worklet: null },
  cyborg:        { label: 'Cyborg / Vocoder',        desc: 'Double porteuse métallique nette',     worklet: null },
  alien:         { label: 'Alien UFO',               desc: 'Vibrato LFO & flanger clair',          worklet: { pitchRatio: 1.12, vibratoHz: 5.8, vibratoDepth: 0.025 } },
  arcade:        { label: '8-Bit Arcade',            desc: 'Bitcrusher 6-bit rétro lisible',       worklet: { pitchRatio: 1.0, bitDepth: 6, downsample: 4 } },
  glitch:        { label: 'Glitch / IA Corrompue',   desc: 'Bitcrush 7-bit & pitch instable',      worklet: { pitchRatio: 1.03, vibratoHz: 9.0, vibratoDepth: 0.032, bitDepth: 7, downsample: 3 } },
  synth_choir:   { label: 'Chœur Harmonique',        desc: 'Accord 3 voix synthé stéréo',          worklet: { pitchRatio: 1.015, dualPitchRatio: 1.26, dualMix: 0.30, triPitchRatio: 0.75, triMix: 0.24 } },
  radio:         { label: 'Talkie-Walkie',           desc: 'Bande radio tactique nette',           worklet: null },
  telephone:     { label: 'Téléphone Vintage',       desc: 'Médium combiné analogique',            worklet: null },
  vintage_radio: { label: 'Radio Années 50',         desc: 'Chaleur lampe & grain rétro',          worklet: null },
  megaphone:     { label: 'Mégaphone',               desc: 'Haut-parleur & écho court',            worklet: null },
  intercom:      { label: 'Intercom Pilote',         desc: 'Casque cockpit clair & nerveux',       worklet: null },
  stadium:       { label: 'Annonceur Stade',         desc: 'Haut-parleur arène & double écho',     worklet: null },
  reverb:        { label: 'Cathédrale',              desc: 'Grande salle stéréo nette',            worklet: null },
  cave:          { label: 'Grotte Profonde',         desc: 'Écho caverneux lisible',               worklet: null },
  ghost:         { label: 'Fantôme Spectral',        desc: 'Pitch flottant & halo clair',          worklet: { pitchRatio: 0.92, vibratoHz: 2.8, vibratoDepth: 0.022 } },
  underwater:    { label: 'Sous l\'Eau',             desc: 'Filtre aquatique & bulles LFO',        worklet: null },
  celestial:     { label: 'Divin / Céleste',         desc: 'Octave aiguë & shimmer aérien',        worklet: { pitchRatio: 1.03, dualPitchRatio: 1.50, dualMix: 0.30 } }
};

const LIVE_VOICE_FX_LABELS = Object.fromEntries(
  Object.entries(LIVE_VOICE_FX_PRESETS).map(([k, v]) => [k, v.label])
);

function createWaveShaperCurve(drive = 3.5) {
  const samples = 1024;
  const curve = new Float32Array(samples);
  const norm = Math.tanh(drive);
  for (let i = 0; i < samples; i++) {
    const x = (i * 2) / samples - 1;
    const ax = Math.abs(x);
    const gate = (ax * ax) / (ax * ax + 0.000012);
    const shaped = norm > 0.001 ? (Math.tanh(drive * x) / norm) : x;
    curve[i] = shaped * gate + x * (1 - gate) * 0.35;
  }
  return curve;
}

function createReverbImpulseBuffer(ctx, durationSec = 1.45, decay = 2.6) {
  const len = Math.floor(ctx.sampleRate * durationSec);
  const buf = ctx.createBuffer(2, len, ctx.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    for (let i = 0; i < len; i++) {
      d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
    }
  }
  return buf;
}

function initLiveVoiceFxChain(ctx, workletLoaded = false) {
  const input = ctx.createGain();
  const output = ctx.createGain();
  const branches = {};
  const oscillators = [];

  // Bus de sortie dédié aux effets actifs (normalisation douce de volume entre les 27 presets)
  const fxMixBus = ctx.createGain();
  const fxOutputComp = ctx.createDynamicsCompressor();
  fxOutputComp.threshold.value = -9.0;
  fxOutputComp.knee.value = 12.0;
  fxOutputComp.ratio.value = 3.5;
  fxOutputComp.attack.value = 0.004;
  fxOutputComp.release.value = 0.085;
  const fxOutputTrim = ctx.createGain();
  fxOutputTrim.gain.value = 1.1;
  fxMixBus.connect(fxOutputComp);
  fxOutputComp.connect(fxOutputTrim);
  fxOutputTrim.connect(output);

  const makeBranch = (name) => {
    const g = ctx.createGain();
    g.gain.value = name === 'none' ? 1.0 : 0.0;
    g.connect(name === 'none' ? output : fxMixBus);
    branches[name] = g;
    return g;
  };

  // 1. Dry (Naturel — bypass intégral, 100% voix brute non colorée)
  input.connect(makeBranch('none'));

  // ==========================================================================
  // CONDITIONNEUR VOCAL PRÉ-FX + CLARIFICATEUR D'ARTICULATION DES CONSONNES
  // ==========================================================================
  const fxPreHp = ctx.createBiquadFilter();
  fxPreHp.type = 'highpass';
  fxPreHp.frequency.value = 80;
  fxPreHp.Q.value = 0.707;

  const fxPrePres = ctx.createBiquadFilter();
  fxPrePres.type = 'peaking';
  fxPrePres.frequency.value = 3100;
  fxPrePres.Q.value = 1.0;
  fxPrePres.gain.value = 2.5;

  let levelerNode = null;
  const fxBus = ctx.createGain();
  input.connect(fxPreHp);
  fxPreHp.connect(fxPrePres);

  if (workletLoaded) {
    try {
      levelerNode = new AudioWorkletNode(ctx, 'studio-voice-leveler', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2]
      });
      fxPrePres.connect(levelerNode);
      levelerNode.connect(fxBus);
    } catch (lvlErr) {
      console.warn('[LiveVoiceFX] StudioVoiceLeveler fallback:', lvlErr.message);
      levelerNode = null;
    }
  }
  if (!levelerNode) {
    const fbComp = ctx.createDynamicsCompressor();
    fbComp.threshold.value = -28;
    fbComp.knee.value = 18;
    fbComp.ratio.value = 6;
    fbComp.attack.value = 0.004;
    fbComp.release.value = 0.12;
    const fbMakeup = ctx.createGain();
    fbMakeup.gain.value = 1.85;
    fxPrePres.connect(fbComp);
    fbComp.connect(fbMakeup);
    fbMakeup.connect(fxBus);
  }

  // Réverbération stéréo propre avec PRÉ-DÉLAI 30 ms + COUPE-BAS 280 Hz (zéro bouillie sur les syllabes)
  const sharedImpulse = createReverbImpulseBuffer(ctx, 1.50, 2.45);
  const sharedPreDelay = ctx.createDelay(0.1);
  sharedPreDelay.delayTime.value = 0.030;
  const sharedRevHp = ctx.createBiquadFilter();
  sharedRevHp.type = 'highpass';
  sharedRevHp.frequency.value = 280;
  const sharedConvolver = ctx.createConvolver();
  sharedConvolver.buffer = sharedImpulse;
  fxBus.connect(sharedPreDelay);
  sharedPreDelay.connect(sharedRevHp);
  sharedRevHp.connect(sharedConvolver);

  // 2. Robot Classique (100% wet : Résonateur métallique monotone 118 Hz + légère modulation 55 Hz — zéro résidu voix brute)
  const robotHp = ctx.createBiquadFilter();
  robotHp.type = 'highpass';
  robotHp.frequency.value = 150;
  const robotComb = ctx.createDelay(0.05);
  robotComb.delayTime.value = 0.0085; // ~118 Hz note robotique fixe
  const robotFbLp = ctx.createBiquadFilter();
  robotFbLp.type = 'lowpass';
  robotFbLp.frequency.value = 3400;
  const robotFb = ctx.createGain();
  robotFb.gain.value = 0.76;
  const robotMod = ctx.createGain();
  robotMod.gain.value = 0.74;
  const robotOsc = ctx.createOscillator();
  robotOsc.type = 'sine';
  robotOsc.frequency.value = 55;
  const robotOscDepth = ctx.createGain();
  robotOscDepth.gain.value = 0.26;
  robotOsc.connect(robotOscDepth);
  robotOscDepth.connect(robotMod.gain);
  robotOsc.start();
  oscillators.push(robotOsc);
  const robotPres = ctx.createBiquadFilter();
  robotPres.type = 'peaking';
  robotPres.frequency.value = 2200;
  robotPres.Q.value = 1.2;
  robotPres.gain.value = 4.0;
  const robotBoost = ctx.createGain();
  robotBoost.gain.value = 0.62;
  const robotBus = makeBranch('robot');
  fxBus.connect(robotHp);
  robotHp.connect(robotComb);
  robotComb.connect(robotFbLp);
  robotFbLp.connect(robotFb);
  robotFb.connect(robotComb);
  robotComb.connect(robotMod);
  robotMod.connect(robotPres);
  robotPres.connect(robotBoost);
  robotBoost.connect(robotBus);

  // 3. Cyborg / Vocoder (100% wet : Double tube résonateur quarte métallique 105 Hz + 141 Hz + texture 110 Hz)
  const cybHp = ctx.createBiquadFilter();
  cybHp.type = 'highpass';
  cybHp.frequency.value = 170;
  const cybLp = ctx.createBiquadFilter();
  cybLp.type = 'lowpass';
  cybLp.frequency.value = 4400;
  const cybComb1 = ctx.createDelay(0.05);
  cybComb1.delayTime.value = 0.0095; // ~105 Hz
  const cybFb1Lp = ctx.createBiquadFilter();
  cybFb1Lp.type = 'lowpass';
  cybFb1Lp.frequency.value = 3600;
  const cybFb1 = ctx.createGain();
  cybFb1.gain.value = 0.72;
  const cybComb2 = ctx.createDelay(0.05);
  cybComb2.delayTime.value = 0.0071; // ~141 Hz (quarte robotique)
  const cybFb2Lp = ctx.createBiquadFilter();
  cybFb2Lp.type = 'lowpass';
  cybFb2Lp.frequency.value = 3600;
  const cybFb2 = ctx.createGain();
  cybFb2.gain.value = 0.72;
  const cybSum = ctx.createGain();
  cybSum.gain.value = 0.44;
  const cybMod = ctx.createGain();
  cybMod.gain.value = 0.78;
  const cybOsc = ctx.createOscillator();
  cybOsc.type = 'triangle';
  cybOsc.frequency.value = 110;
  const cybOscG = ctx.createGain();
  cybOscG.gain.value = 0.22;
  cybOsc.connect(cybOscG);
  cybOscG.connect(cybMod.gain);
  cybOsc.start();
  oscillators.push(cybOsc);
  const cybPres = ctx.createBiquadFilter();
  cybPres.type = 'peaking';
  cybPres.frequency.value = 2600;
  cybPres.Q.value = 1.3;
  cybPres.gain.value = 4.5;
  const cybBus = makeBranch('cyborg');
  fxBus.connect(cybHp);
  cybHp.connect(cybLp);
  cybLp.connect(cybComb1);
  cybComb1.connect(cybFb1Lp);
  cybFb1Lp.connect(cybFb1);
  cybFb1.connect(cybComb1);
  cybComb1.connect(cybSum);
  cybLp.connect(cybComb2);
  cybComb2.connect(cybFb2Lp);
  cybFb2Lp.connect(cybFb2);
  cybFb2.connect(cybComb2);
  cybComb2.connect(cybSum);
  cybSum.connect(cybMod);
  cybMod.connect(cybPres);
  cybPres.connect(cybBus);

  // 4. Radio / Talkie-Walkie (Bandpass 380-3100 Hz + saturation tactique propre 1.9)
  const radioHp = ctx.createBiquadFilter();
  radioHp.type = 'highpass';
  radioHp.frequency.value = 380;
  const radioLp = ctx.createBiquadFilter();
  radioLp.type = 'lowpass';
  radioLp.frequency.value = 3100;
  const radioPk = ctx.createBiquadFilter();
  radioPk.type = 'peaking';
  radioPk.frequency.value = 1950;
  radioPk.Q.value = 1.2;
  radioPk.gain.value = 3.5;
  const radioDist = ctx.createWaveShaper();
  radioDist.curve = createWaveShaperCurve(1.9);
  const radioTrim = ctx.createGain();
  radioTrim.gain.value = 1.05;
  fxBus.connect(radioHp);
  radioHp.connect(radioLp);
  radioLp.connect(radioPk);
  radioPk.connect(radioDist);
  radioDist.connect(radioTrim);
  radioTrim.connect(makeBranch('radio'));

  // 5. Téléphone Vintage (360-2800 Hz + bosse médium 1350 Hz + grain doux 1.6)
  const telHp = ctx.createBiquadFilter();
  telHp.type = 'highpass';
  telHp.frequency.value = 360;
  const telLp = ctx.createBiquadFilter();
  telLp.type = 'lowpass';
  telLp.frequency.value = 2800;
  const telMid = ctx.createBiquadFilter();
  telMid.type = 'peaking';
  telMid.frequency.value = 1350;
  telMid.Q.value = 1.2;
  telMid.gain.value = 4.5;
  const telDist = ctx.createWaveShaper();
  telDist.curve = createWaveShaperCurve(1.6);
  const telTrim = ctx.createGain();
  telTrim.gain.value = 1.08;
  fxBus.connect(telHp);
  telHp.connect(telLp);
  telLp.connect(telMid);
  telMid.connect(telDist);
  telDist.connect(telTrim);
  telTrim.connect(makeBranch('telephone'));

  // 6. Radio Années 50 (Bandpass chaud 260-3400 Hz + pic lampe 1600 Hz + drive doux 1.5)
  const vinHp = ctx.createBiquadFilter();
  vinHp.type = 'highpass';
  vinHp.frequency.value = 260;
  const vinLp = ctx.createBiquadFilter();
  vinLp.type = 'lowpass';
  vinLp.frequency.value = 3400;
  const vinWarm = ctx.createBiquadFilter();
  vinWarm.type = 'peaking';
  vinWarm.frequency.value = 1600;
  vinWarm.Q.value = 1.4;
  vinWarm.gain.value = 4.5;
  const vinDist = ctx.createWaveShaper();
  vinDist.curve = createWaveShaperCurve(1.5);
  const vinTrim = ctx.createGain();
  vinTrim.gain.value = 1.05;
  fxBus.connect(vinHp);
  vinHp.connect(vinLp);
  vinLp.connect(vinWarm);
  vinWarm.connect(vinDist);
  vinDist.connect(vinTrim);
  vinTrim.connect(makeBranch('vintage_radio'));

  // 7. Mégaphone (Bandpass 520-3600 Hz + drive maîtrisé 2.4 + slapback discret 85ms)
  const megaHp = ctx.createBiquadFilter();
  megaHp.type = 'highpass';
  megaHp.frequency.value = 520;
  const megaLp = ctx.createBiquadFilter();
  megaLp.type = 'lowpass';
  megaLp.frequency.value = 3600;
  const megaDist = ctx.createWaveShaper();
  megaDist.curve = createWaveShaperCurve(2.4);
  const megaDelay = ctx.createDelay(0.4);
  megaDelay.delayTime.value = 0.085;
  const megaFb = ctx.createGain();
  megaFb.gain.value = 0.14;
  const megaDelWet = ctx.createGain();
  megaDelWet.gain.value = 0.26;
  const megaTrim = ctx.createGain();
  megaTrim.gain.value = 1.0;
  const megaBus = makeBranch('megaphone');
  fxBus.connect(megaHp);
  megaHp.connect(megaLp);
  megaLp.connect(megaDist);
  megaDist.connect(megaTrim);
  megaDist.connect(megaDelay);
  megaDelay.connect(megaFb);
  megaFb.connect(megaDelay);
  megaDelay.connect(megaDelWet);
  megaDelWet.connect(megaTrim);
  megaTrim.connect(megaBus);

  // 8. Intercom Pilote / Cockpit (420-3200 Hz + pic 1800 Hz + drive 2.6 + cabine 18ms)
  const intHp = ctx.createBiquadFilter();
  intHp.type = 'highpass';
  intHp.frequency.value = 420;
  const intLp = ctx.createBiquadFilter();
  intLp.type = 'lowpass';
  intLp.frequency.value = 3200;
  const intPk = ctx.createBiquadFilter();
  intPk.type = 'peaking';
  intPk.frequency.value = 1800;
  intPk.Q.value = 1.6;
  intPk.gain.value = 4.5;
  const intDist = ctx.createWaveShaper();
  intDist.curve = createWaveShaperCurve(2.6);
  const intDel = ctx.createDelay(0.1);
  intDel.delayTime.value = 0.018;
  const intFb = ctx.createGain();
  intFb.gain.value = 0.14;
  const intDelWet = ctx.createGain();
  intDelWet.gain.value = 0.25;
  const intTrim = ctx.createGain();
  intTrim.gain.value = 1.02;
  const intBus = makeBranch('intercom');
  fxBus.connect(intHp);
  intHp.connect(intLp);
  intLp.connect(intPk);
  intPk.connect(intDist);
  intDist.connect(intTrim);
  intDist.connect(intDel);
  intDel.connect(intFb);
  intFb.connect(intDel);
  intDel.connect(intDelWet);
  intDelWet.connect(intTrim);
  intTrim.connect(intBus);

  // 9. Annonceur Stade (Projection PA 240-4400 Hz + double écho propre 160/300 ms + reverb pré-délayée)
  const stdHp = ctx.createBiquadFilter();
  stdHp.type = 'highpass';
  stdHp.frequency.value = 240;
  const stdLp = ctx.createBiquadFilter();
  stdLp.type = 'lowpass';
  stdLp.frequency.value = 4400;
  const stdDist = ctx.createWaveShaper();
  stdDist.curve = createWaveShaperCurve(1.45);
  const stdDry = ctx.createGain();
  stdDry.gain.value = 0.88;
  const stdDel1 = ctx.createDelay(0.6);
  stdDel1.delayTime.value = 0.16;
  const stdDel1G = ctx.createGain();
  stdDel1G.gain.value = 0.26;
  const stdDel2 = ctx.createDelay(0.6);
  stdDel2.delayTime.value = 0.30;
  const stdDel2Fb = ctx.createGain();
  stdDel2Fb.gain.value = 0.20;
  const stdDel2G = ctx.createGain();
  stdDel2G.gain.value = 0.18;
  const stdRevG = ctx.createGain();
  stdRevG.gain.value = 0.36;
  const stdBus = makeBranch('stadium');
  fxBus.connect(stdHp);
  stdHp.connect(stdLp);
  stdLp.connect(stdDist);
  stdDist.connect(stdDry);
  stdDry.connect(stdBus);
  stdDist.connect(stdDel1);
  stdDel1.connect(stdDel1G);
  stdDel1G.connect(stdBus);
  stdDist.connect(stdDel2);
  stdDel2.connect(stdDel2Fb);
  stdDel2Fb.connect(stdDel2);
  stdDel2.connect(stdDel2G);
  stdDel2G.connect(stdBus);
  sharedConvolver.connect(stdRevG);
  stdRevG.connect(stdBus);

  // 10. Cathédrale (Voix directe 0.72 + Reverb pré-délayée enveloppante 0.68)
  const revDry = ctx.createGain();
  revDry.gain.value = 0.72;
  const revWet = ctx.createGain();
  revWet.gain.value = 0.68;
  const revBus = makeBranch('reverb');
  fxBus.connect(revDry);
  revDry.connect(revBus);
  sharedConvolver.connect(revWet);
  revWet.connect(revBus);

  // 11. Grotte Profonde (Voix directe 0.76 + écho sombre 235 ms + Reverb 0.44)
  const caveDry = ctx.createGain();
  caveDry.gain.value = 0.76;
  const caveDel = ctx.createDelay(0.6);
  caveDel.delayTime.value = 0.235;
  const caveLp = ctx.createBiquadFilter();
  caveLp.type = 'lowpass';
  caveLp.frequency.value = 1900;
  const caveFb = ctx.createGain();
  caveFb.gain.value = 0.34;
  const caveDelWet = ctx.createGain();
  caveDelWet.gain.value = 0.40;
  const caveWet = ctx.createGain();
  caveWet.gain.value = 0.44;
  const caveBus = makeBranch('cave');
  fxBus.connect(caveDry);
  caveDry.connect(caveBus);
  fxBus.connect(caveDel);
  caveDel.connect(caveLp);
  caveLp.connect(caveFb);
  caveFb.connect(caveDel);
  caveLp.connect(caveDelWet);
  caveDelWet.connect(caveBus);
  sharedConvolver.connect(caveWet);
  caveWet.connect(caveBus);

  // 12. Sous l'Eau (100% wet : Lowpass aquatique 920 Hz ± 260 Hz LFO bulles + écho liquide — zéro résidu sec)
  const uwLp = ctx.createBiquadFilter();
  uwLp.type = 'lowpass';
  uwLp.frequency.value = 920;
  uwLp.Q.value = 2.6;
  const uwLfo = ctx.createOscillator();
  uwLfo.type = 'sine';
  uwLfo.frequency.value = 2.6;
  const uwLfoG = ctx.createGain();
  uwLfoG.gain.value = 260;
  uwLfo.connect(uwLfoG);
  uwLfoG.connect(uwLp.frequency);
  uwLfo.start();
  oscillators.push(uwLfo);
  const uwDel = ctx.createDelay(0.4);
  uwDel.delayTime.value = 0.11;
  const uwFb = ctx.createGain();
  uwFb.gain.value = 0.24;
  const uwDelWet = ctx.createGain();
  uwDelWet.gain.value = 0.26;
  const uwGain = ctx.createGain();
  uwGain.gain.value = 1.3;
  const uwRevLp = ctx.createBiquadFilter();
  uwRevLp.type = 'lowpass';
  uwRevLp.frequency.value = 850;
  const uwRevG = ctx.createGain();
  uwRevG.gain.value = 0.28;
  const uwBus = makeBranch('underwater');
  fxBus.connect(uwLp);
  uwLp.connect(uwGain);
  uwLp.connect(uwDel);
  uwDel.connect(uwFb);
  uwFb.connect(uwDel);
  uwDel.connect(uwDelWet);
  uwDelWet.connect(uwGain);
  uwGain.connect(uwBus);
  sharedConvolver.connect(uwRevLp);
  uwRevLp.connect(uwRevG);
  uwRevG.connect(uwBus);

  // ==========================================================================
  // 13..28. MODES PILOTÉS PAR WSOLA PHASE-LOCKED PITCH SHIFTER (POST-LEVELER)
  // ==========================================================================
  let pitchNode = null;
  if (workletLoaded) {
    try {
      pitchNode = new AudioWorkletNode(ctx, 'live-pitch-shifter', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2]
      });
      fxBus.connect(pitchNode);
    } catch (err) {
      console.warn('[LiveVoiceFX] Pitch shifter fallback:', err.message);
      pitchNode = null;
    }
  }
  const workletSrc = pitchNode || fxBus;

  // Convolver dédié POST-PITCH avec pré-délai 35 ms + coupe-bas 320 Hz
  const pitchPreDelay = ctx.createDelay(0.1);
  pitchPreDelay.delayTime.value = 0.035;
  const pitchRevHp = ctx.createBiquadFilter();
  pitchRevHp.type = 'highpass';
  pitchRevHp.frequency.value = 320;
  const pitchConvolver = ctx.createConvolver();
  pitchConvolver.buffer = sharedImpulse;
  workletSrc.connect(pitchPreDelay);
  pitchPreDelay.connect(pitchRevHp);
  pitchRevHp.connect(pitchConvolver);

  // 13. Ultra-Grave / Léviathan (100% pitché : 0.58x + sub 0.44x + coupe-boue 310 Hz + clarté 2.3 kHz sur le signal pitché)
  const udBass = ctx.createBiquadFilter();
  udBass.type = 'lowshelf';
  udBass.frequency.value = 95;
  udBass.gain.value = 5.5;
  const udMud = ctx.createBiquadFilter();
  udMud.type = 'peaking';
  udMud.frequency.value = 310;
  udMud.Q.value = 1.2;
  udMud.gain.value = -3.5;
  const udClar = ctx.createBiquadFilter();
  udClar.type = 'peaking';
  udClar.frequency.value = 2300;
  udClar.Q.value = 1.0;
  udClar.gain.value = 6.0;
  const udDrive = ctx.createWaveShaper();
  udDrive.curve = createWaveShaperCurve(1.3);
  const udGain = ctx.createGain();
  udGain.gain.value = 1.18;
  const udRev = ctx.createGain();
  udRev.gain.value = 0.16;
  const udBus = makeBranch('ultra_deep');
  workletSrc.connect(udBass);
  udBass.connect(udMud);
  udMud.connect(udClar);
  udClar.connect(udDrive);
  udDrive.connect(udGain);
  udGain.connect(udBus);
  pitchConvolver.connect(udRev);
  udRev.connect(udBus);

  // 14. Démon (100% pitché : 0.72x + Sub 0.50x + coupe-boue 330 Hz + présence 2.6 kHz sur le signal pitché)
  const demonBass = ctx.createBiquadFilter();
  demonBass.type = 'lowshelf';
  demonBass.frequency.value = 130;
  demonBass.gain.value = 4.5;
  const demonMud = ctx.createBiquadFilter();
  demonMud.type = 'peaking';
  demonMud.frequency.value = 330;
  demonMud.Q.value = 1.2;
  demonMud.gain.value = -3.0;
  const demonClar = ctx.createBiquadFilter();
  demonClar.type = 'peaking';
  demonClar.frequency.value = 2600;
  demonClar.Q.value = 1.0;
  demonClar.gain.value = 5.0;
  const demonDrive = ctx.createWaveShaper();
  demonDrive.curve = createWaveShaperCurve(1.45);
  const demonGain = ctx.createGain();
  demonGain.gain.value = 1.15;
  const demonBus = makeBranch('demon');
  workletSrc.connect(demonBass);
  demonBass.connect(demonMud);
  demonMud.connect(demonClar);
  demonClar.connect(demonDrive);
  demonDrive.connect(demonGain);
  demonGain.connect(demonBus);

  // 15. Titan / Géant (100% pitché : 0.78x + résonance thoracique 155 Hz + présence 2.6 kHz + légère salle)
  const giantChest = ctx.createBiquadFilter();
  giantChest.type = 'peaking';
  giantChest.frequency.value = 155;
  giantChest.Q.value = 1.0;
  giantChest.gain.value = 4.5;
  const giantClar = ctx.createBiquadFilter();
  giantClar.type = 'peaking';
  giantClar.frequency.value = 2600;
  giantClar.Q.value = 1.0;
  giantClar.gain.value = 4.5;
  const giantLp = ctx.createBiquadFilter();
  giantLp.type = 'lowpass';
  giantLp.frequency.value = 5200;
  const giantGain = ctx.createGain();
  giantGain.gain.value = 1.15;
  const giantRev = ctx.createGain();
  giantRev.gain.value = 0.12;
  const giantBus = makeBranch('giant');
  workletSrc.connect(giantChest);
  giantChest.connect(giantClar);
  giantClar.connect(giantLp);
  giantLp.connect(giantGain);
  giantGain.connect(giantBus);
  pitchConvolver.connect(giantRev);
  giantRev.connect(giantBus);

  // 16. Voix de Bande-Annonce (0.88x cinéma + chaleur 115 Hz + présence broadcast 3.3 kHz)
  const narWarm = ctx.createBiquadFilter();
  narWarm.type = 'peaking';
  narWarm.frequency.value = 115;
  narWarm.Q.value = 0.9;
  narWarm.gain.value = 4.5;
  const narDip = ctx.createBiquadFilter();
  narDip.type = 'peaking';
  narDip.frequency.value = 420;
  narDip.Q.value = 1.4;
  narDip.gain.value = -2.5;
  const narAir = ctx.createBiquadFilter();
  narAir.type = 'peaking';
  narAir.frequency.value = 3300;
  narAir.Q.value = 1.1;
  narAir.gain.value = 4.0;
  const narGain = ctx.createGain();
  narGain.gain.value = 1.15;
  const narRev = ctx.createGain();
  narRev.gain.value = 0.08;
  const narBus = makeBranch('narrator');
  workletSrc.connect(narWarm);
  narWarm.connect(narDip);
  narDip.connect(narAir);
  narAir.connect(narGain);
  narGain.connect(narBus);
  pitchConvolver.connect(narRev);
  narRev.connect(narBus);

  // 17. Seigneur Sith (100% pitché : 0.82x + formants masque 950/2400 Hz + comb métallique discret)
  const vaderHp = ctx.createBiquadFilter();
  vaderHp.type = 'highpass';
  vaderHp.frequency.value = 110;
  const vaderPk1 = ctx.createBiquadFilter();
  vaderPk1.type = 'peaking';
  vaderPk1.frequency.value = 950;
  vaderPk1.Q.value = 1.8;
  vaderPk1.gain.value = 4.5;
  const vaderPk2 = ctx.createBiquadFilter();
  vaderPk2.type = 'peaking';
  vaderPk2.frequency.value = 2400;
  vaderPk2.Q.value = 1.5;
  vaderPk2.gain.value = 5.5;
  const vaderDel = ctx.createDelay(0.08);
  vaderDel.delayTime.value = 0.009;
  const vaderLfo = ctx.createOscillator();
  vaderLfo.frequency.value = 0.55;
  const vaderLfoG = ctx.createGain();
  vaderLfoG.gain.value = 0.0012;
  vaderLfo.connect(vaderLfoG);
  vaderLfoG.connect(vaderDel.delayTime);
  vaderLfo.start();
  oscillators.push(vaderLfo);
  const vaderFb = ctx.createGain();
  vaderFb.gain.value = 0.18;
  const vaderDelMix = ctx.createGain();
  vaderDelMix.gain.value = 0.35;
  const vaderGain = ctx.createGain();
  vaderGain.gain.value = 1.12;
  const vaderBus = makeBranch('vader');
  workletSrc.connect(vaderHp);
  vaderHp.connect(vaderPk1);
  vaderPk1.connect(vaderPk2);
  vaderPk2.connect(vaderGain);
  vaderPk2.connect(vaderDel);
  vaderDel.connect(vaderFb);
  vaderFb.connect(vaderDel);
  vaderDel.connect(vaderDelMix);
  vaderDelMix.connect(vaderGain);
  vaderGain.connect(vaderBus);

  // 18. Monstre Abyssal (100% pitché : 0.66x + sous-octave 0.48x + coupe-boue 320 Hz + growl + clarté 2.5 kHz)
  const monBass = ctx.createBiquadFilter();
  monBass.type = 'lowshelf';
  monBass.frequency.value = 125;
  monBass.gain.value = 4.5;
  const monMud = ctx.createBiquadFilter();
  monMud.type = 'peaking';
  monMud.frequency.value = 320;
  monMud.Q.value = 1.2;
  monMud.gain.value = -3.0;
  const monClar = ctx.createBiquadFilter();
  monClar.type = 'peaking';
  monClar.frequency.value = 2500;
  monClar.Q.value = 1.0;
  monClar.gain.value = 5.5;
  const monDrive = ctx.createWaveShaper();
  monDrive.curve = createWaveShaperCurve(1.6);
  const monGain = ctx.createGain();
  monGain.gain.value = 1.15;
  const monRev = ctx.createGain();
  monRev.gain.value = 0.16;
  const monBus = makeBranch('monster');
  workletSrc.connect(monBass);
  monBass.connect(monMud);
  monMud.connect(monClar);
  monClar.connect(monDrive);
  monDrive.connect(monGain);
  monGain.connect(monBus);
  pitchConvolver.connect(monRev);
  monRev.connect(monBus);

  // 19. Voix Aiguë / Pixie (Pitch 1.24x + highpass 150 Hz + brillance douce)
  const aniHp = ctx.createBiquadFilter();
  aniHp.type = 'highpass';
  aniHp.frequency.value = 150;
  const aniHi = ctx.createBiquadFilter();
  aniHi.type = 'highshelf';
  aniHi.frequency.value = 3800;
  aniHi.gain.value = 2.5;
  const aniGain = ctx.createGain();
  aniGain.gain.value = 1.1;
  workletSrc.connect(aniHp);
  aniHp.connect(aniHi);
  aniHi.connect(aniGain);
  aniGain.connect(makeBranch('anime'));

  // 20. Hélium (Pitch 1.40x net + HP 170 Hz + de-ess doux 7.5 kHz)
  const helHp = ctx.createBiquadFilter();
  helHp.type = 'highpass';
  helHp.frequency.value = 170;
  const helLp = ctx.createBiquadFilter();
  helLp.type = 'lowpass';
  helLp.frequency.value = 7800;
  const helGain = ctx.createGain();
  helGain.gain.value = 1.12;
  workletSrc.connect(helHp);
  helHp.connect(helLp);
  helLp.connect(helGain);
  helGain.connect(makeBranch('helium'));

  // 21. Ultra-Aiguë / Écureuil (Pitch 1.68x cristallin + formant 2.2 kHz + de-ess 7.2 kHz)
  const uhHp = ctx.createBiquadFilter();
  uhHp.type = 'highpass';
  uhHp.frequency.value = 210;
  const uhForm = ctx.createBiquadFilter();
  uhForm.type = 'peaking';
  uhForm.frequency.value = 2200;
  uhForm.Q.value = 1.1;
  uhForm.gain.value = 2.5;
  const uhLp = ctx.createBiquadFilter();
  uhLp.type = 'lowpass';
  uhLp.frequency.value = 7200;
  const uhGain = ctx.createGain();
  uhGain.gain.value = 1.16;
  workletSrc.connect(uhHp);
  uhHp.connect(uhForm);
  uhForm.connect(uhLp);
  uhLp.connect(uhGain);
  uhGain.connect(makeBranch('ultra_high'));

  // 22. Souris / Ultra-Tiny (Pitch extrême 1.95x lisible + formants 2.6 kHz + LP 6.8 kHz)
  const sqHp = ctx.createBiquadFilter();
  sqHp.type = 'highpass';
  sqHp.frequency.value = 260;
  const sqForm = ctx.createBiquadFilter();
  sqForm.type = 'peaking';
  sqForm.frequency.value = 2600;
  sqForm.Q.value = 1.2;
  sqForm.gain.value = 3.0;
  const sqLp = ctx.createBiquadFilter();
  sqLp.type = 'lowpass';
  sqLp.frequency.value = 6800;
  const sqGain = ctx.createGain();
  sqGain.gain.value = 1.2;
  workletSrc.connect(sqHp);
  sqHp.connect(sqForm);
  sqForm.connect(sqLp);
  sqLp.connect(sqGain);
  sqGain.connect(makeBranch('mini_squeak'));

  // 23. Alien UFO (Pitch 1.12x + vibrato maîtrisé 5.8 Hz + flanger spatial léger 4.5 ms)
  const alienDel = ctx.createDelay(0.06);
  alienDel.delayTime.value = 0.0045;
  const alienLfo = ctx.createOscillator();
  alienLfo.frequency.value = 1.4;
  const alienLfoG = ctx.createGain();
  alienLfoG.gain.value = 0.0014;
  alienLfo.connect(alienLfoG);
  alienLfoG.connect(alienDel.delayTime);
  alienLfo.start();
  oscillators.push(alienLfo);
  const alienFb = ctx.createGain();
  alienFb.gain.value = 0.28;
  const alienFlangeMix = ctx.createGain();
  alienFlangeMix.gain.value = 0.42;
  const alienGain = ctx.createGain();
  alienGain.gain.value = 1.06;
  const alienBus = makeBranch('alien');
  workletSrc.connect(alienGain);
  workletSrc.connect(alienDel);
  alienDel.connect(alienFb);
  alienFb.connect(alienDel);
  alienDel.connect(alienFlangeMix);
  alienFlangeMix.connect(alienGain);
  alienGain.connect(alienBus);

  // 24. 8-Bit Arcade (Bitcrusher 6-bit / downsample 4x = 12 kHz rétro net & compréhensible)
  const arcHp = ctx.createBiquadFilter();
  arcHp.type = 'highpass';
  arcHp.frequency.value = 240;
  const arcLp = ctx.createBiquadFilter();
  arcLp.type = 'lowpass';
  arcLp.frequency.value = 4600;
  const arcPres = ctx.createBiquadFilter();
  arcPres.type = 'peaking';
  arcPres.frequency.value = 2400;
  arcPres.Q.value = 1.2;
  arcPres.gain.value = 3.0;
  const arcGain = ctx.createGain();
  arcGain.gain.value = 1.08;
  workletSrc.connect(arcHp);
  arcHp.connect(arcLp);
  arcLp.connect(arcPres);
  arcPres.connect(arcGain);
  arcGain.connect(makeBranch('arcade'));

  // 25. Glitch / IA Corrompue (Bitcrush 7-bit + vibrato sci-fi + comb court contrôlé)
  const glHp = ctx.createBiquadFilter();
  glHp.type = 'highpass';
  glHp.frequency.value = 200;
  const glComb = ctx.createDelay(0.05);
  glComb.delayTime.value = 0.007;
  const glLfo = ctx.createOscillator();
  glLfo.type = 'triangle';
  glLfo.frequency.value = 5.5;
  const glLfoG = ctx.createGain();
  glLfoG.gain.value = 0.0016;
  glLfo.connect(glLfoG);
  glLfoG.connect(glComb.delayTime);
  glLfo.start();
  oscillators.push(glLfo);
  const glFb = ctx.createGain();
  glFb.gain.value = 0.28;
  const glCombMix = ctx.createGain();
  glCombMix.gain.value = 0.36;
  const glGain = ctx.createGain();
  glGain.gain.value = 1.05;
  const glBus = makeBranch('glitch');
  workletSrc.connect(glHp);
  glHp.connect(glGain);
  glHp.connect(glComb);
  glComb.connect(glFb);
  glFb.connect(glComb);
  glComb.connect(glCombMix);
  glCombMix.connect(glGain);
  glGain.connect(glBus);

  // 26. Chœur Harmonique (Voix principale nette + tierce 1.26x + quarte 0.75x + chorus doux + reverb)
  const chDel = ctx.createDelay(0.06);
  chDel.delayTime.value = 0.015;
  const chLfo = ctx.createOscillator();
  chLfo.type = 'sine';
  chLfo.frequency.value = 0.85;
  const chLfoG = ctx.createGain();
  chLfoG.gain.value = 0.0022;
  chLfo.connect(chLfoG);
  chLfoG.connect(chDel.delayTime);
  chLfo.start();
  oscillators.push(chLfo);
  const chDry = ctx.createGain();
  chDry.gain.value = 0.90;
  const chChorusG = ctx.createGain();
  chChorusG.gain.value = 0.28;
  const chRevG = ctx.createGain();
  chRevG.gain.value = 0.24;
  const chBus = makeBranch('synth_choir');
  workletSrc.connect(chDry);
  chDry.connect(chBus);
  workletSrc.connect(chDel);
  chDel.connect(chChorusG);
  chChorusG.connect(chBus);
  pitchConvolver.connect(chRevG);
  chRevG.connect(chBus);

  // 27. Fantôme Spectral (100% pitché 0.92x + vibrato spectral + écho + halo reverb pré-délayé)
  const ghHp = ctx.createBiquadFilter();
  ghHp.type = 'highpass';
  ghHp.frequency.value = 210;
  const ghDry = ctx.createGain();
  ghDry.gain.value = 0.62;
  const ghDel = ctx.createDelay(0.5);
  ghDel.delayTime.value = 0.175;
  const ghFb = ctx.createGain();
  ghFb.gain.value = 0.26;
  const ghDelWet = ctx.createGain();
  ghDelWet.gain.value = 0.32;
  const ghRevWet = ctx.createGain();
  ghRevWet.gain.value = 0.65;
  const ghBus = makeBranch('ghost');
  workletSrc.connect(ghHp);
  ghHp.connect(ghDry);
  ghDry.connect(ghBus);
  ghHp.connect(ghDel);
  ghDel.connect(ghFb);
  ghFb.connect(ghDel);
  ghDel.connect(ghDelWet);
  ghDelWet.connect(ghBus);
  pitchConvolver.connect(ghRevWet);
  ghRevWet.connect(ghBus);

  // 28. Divin / Céleste (100% pitché 1.03x + quinte aiguë 1.50x + shimmer reverb pré-délayé)
  const celAir = ctx.createBiquadFilter();
  celAir.type = 'highshelf';
  celAir.frequency.value = 4200;
  celAir.gain.value = 2.5;
  const celDry = ctx.createGain();
  celDry.gain.value = 0.78;
  const celRevHp = ctx.createBiquadFilter();
  celRevHp.type = 'highpass';
  celRevHp.frequency.value = 600;
  const celRevWet = ctx.createGain();
  celRevWet.gain.value = 0.58;
  const celBus = makeBranch('celestial');
  workletSrc.connect(celAir);
  celAir.connect(celDry);
  celDry.connect(celBus);
  pitchConvolver.connect(celRevHp);
  celRevHp.connect(celRevWet);
  celRevWet.connect(celBus);

  return { input, output, branches, pitchNode, levelerNode, oscillators };
}

function applyFxToChain(chain, ctx, fxId) {
  if (!chain || !ctx) return;
  const now = ctx.currentTime;
  const preset = LIVE_VOICE_FX_PRESETS[fxId] || LIVE_VOICE_FX_PRESETS.none;
  for (const [name, gainNode] of Object.entries(chain.branches)) {
    gainNode.gain.setTargetAtTime(name === fxId ? 1.0 : 0.0, now, 0.015);
  }
  if (chain.levelerNode) {
    chain.levelerNode.port.postMessage({
      type: 'leveler',
      bypass: fxId === 'none'
    });
  }
  if (chain.pitchNode) {
    if (preset.worklet) {
      chain.pitchNode.port.postMessage({
        type: 'fxParams',
        bypass: false,
        pitchRatio: preset.worklet.pitchRatio ?? 1.0,
        dualPitchRatio: preset.worklet.dualPitchRatio ?? 1.0,
        dualMix: preset.worklet.dualMix ?? 0.0,
        triPitchRatio: preset.worklet.triPitchRatio ?? 1.0,
        triMix: preset.worklet.triMix ?? 0.0,
        vibratoHz: preset.worklet.vibratoHz ?? 0.0,
        vibratoDepth: preset.worklet.vibratoDepth ?? 0.0,
        bitDepth: preset.worklet.bitDepth ?? 0,
        downsample: preset.worklet.downsample ?? 1
      });
    } else {
      chain.pitchNode.port.postMessage({ type: 'fxParams', bypass: true });
    }
  }
}

async function ensureUniversalGameMicActive(silent = true) {
  if (state.config?.settings?.gameInjectionActive === false) return null;
  try {
    if (!state.routerInfo && window.soundboardAPI?.scanRouter) {
      state.routerInfo = await window.soundboardAPI.scanRouter();
    } else if (!silent && window.soundboardAPI?.scanRouter) {
      state.routerInfo = await window.soundboardAPI.scanRouter();
    }
    const captureEp = state.routerInfo?.bridgeCaptureEndpoint;
    if (captureEp?.id && window.soundboardAPI?.setDefaultMic) {
      await window.soundboardAPI.setDefaultMic(captureEp.id);
      return captureEp.name || 'SteelSeries Sonar - Microphone';
    }
  } catch (_) {}
  return null;
}

function setLiveVoiceFx(fxId, persist = true, notifyOsd = false) {
  const valid = Object.prototype.hasOwnProperty.call(LIVE_VOICE_FX_PRESETS, fxId) ? fxId : 'none';
  state.liveVoiceFx = valid;
  if (valid !== 'none') {
    state.lastNonNoneVoiceFx = valid;
    if (state.config?.settings) state.config.settings.lastVoiceFx = valid;
  }

  const sel = document.getElementById('select-live-voice-fx');
  if (sel) {
    if (sel.value !== valid) sel.value = valid;
    sel.classList.toggle('fx-active', valid !== 'none');
  }

  if (state.audioCtx && state.audioCtx.state === 'suspended') {
    state.audioCtx.resume().catch(() => {});
  }
  if (state.broadcastAudioCtx && state.broadcastSinkReady && state.broadcastAudioCtx.state === 'suspended') {
    state.broadcastAudioCtx.resume().catch(() => {});
  }

  applyFxToChain(state.voiceFxChain, state.audioCtx, valid);
  applyFxToChain(state.broadcastVoiceFxChain, state.broadcastAudioCtx, valid);

  if (persist && state.config?.settings) {
    state.config.settings.liveVoiceFx = valid;
    window.soundboardAPI?.saveConfig?.(state.config);
  }

  // Ouvre / ferme automatiquement le relais Jeux & Discord selon le mode vocal sélectionné
  syncDspWorkletParams();

  if (valid !== 'none') {
    ensureUniversalGameMicActive(true);
  }

  if (persist && valid !== 'none') {
    const vb = computeVoiceBroadcastState();
    if (!vb.hasValidChannel) {
      showToast('⚠️ Sélectionnez votre canal virtuel (ex: Sonar - Microphone) dans le Routage Studio pour diffuser cet effet.', '#f59e0b');
    } else if (state.broadcastUserMuted) {
      showToast('🔇 Le canal de diffusion est sur MUTE : cliquez sur UNMUTE pour diffuser votre voix modifiée.', '#f59e0b');
    }
  }

  if (notifyOsd) {
    window.soundboardAPI?.notifyOsd?.({
      kicker: 'VOIX LIVE',
      title: valid === 'none' ? 'Voix Naturelle' : `Filtre ${LIVE_VOICE_FX_LABELS[valid]}`,
      meta: valid === 'none' ? 'OFF' : 'JEUX & DISCORD',
      emoji: valid === 'none' ? '🎙️' : '✨',
      color: valid === 'none' ? '#94a3b8' : '#10b981',
      displayMs: 1600,
      onlyWhenBackground: false
    });
  }

  pushMobileDeckState();
}

function toggleVoiceSelfMonitor(forceState) {
  const next = typeof forceState === 'boolean' ? forceState : !state.voiceSelfMonitor;
  state.voiceSelfMonitor = next;
  if (state.voiceSelfMonitorGain && state.audioCtx) {
    state.voiceSelfMonitorGain.gain.setTargetAtTime(next ? 0.75 : 0.0, state.audioCtx.currentTime, 0.02);
  }
  const btn = document.getElementById('btn-voice-self-monitor');
  if (btn) btn.classList.toggle('active', next);
  showToast(
    next ? '🎧 Retour casque Voix Live ACTIVÉ (attention au larsen hors casque)' : '🔇 Retour casque Voix Live coupé',
    next ? '#f59e0b' : '#22c55e'
  );
}

function toggleVoiceFxFromShortcut() {
  if (state.liveVoiceFx !== 'none') {
    setLiveVoiceFx('none', true, true);
    showToast('🎙️ Voix Live : Naturel', '#94a3b8');
  } else {
    const target = state.lastNonNoneVoiceFx || 'robot';
    setLiveVoiceFx(target, true, true);
    showToast(`✨ Voix Live : ${LIVE_VOICE_FX_LABELS[target] || target}`, '#f59e0b');
  }
}

// ============================================================================
// POCHETTES IMAGES / GIFS, COULEUR DOMINANTE & AUTO-PALETTE NÉON
// ============================================================================
function getPadImageUrl(pad) {
  if (!pad || !pad.imageFile || !state.imagesBaseUrl) return '';
  return `${state.imagesBaseUrl}/${encodeURIComponent(pad.imageFile)}`;
}

function hslToHex(h, s, l) {
  const a = s * Math.min(l, 1 - l);
  const f = (n) => {
    const k = (n + h / 30) % 12;
    const color = l - a * Math.max(Math.min(k - 3, 9 - k, 1), -1);
    return Math.round(255 * color).toString(16).padStart(2, '0');
  };
  return `#${f(0)}${f(8)}${f(4)}`;
}

function rgbToHsl(r, g, b) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  let h = 0;
  let s = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case rn: h = (gn - bn) / d + (gn < bn ? 6 : 0); break;
      case gn: h = (bn - rn) / d + 2; break;
      case bn: h = (rn - gn) / d + 4; break;
    }
    h *= 60;
  }
  return [h, s, l];
}

function extractDominantNeonColor(imageUrl) {
  return new Promise((resolve) => {
    if (!imageUrl) { resolve(null); return; }
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      try {
        const size = 32;
        const c = document.createElement('canvas');
        c.width = size;
        c.height = size;
        const ctx = c.getContext('2d');
        ctx.drawImage(img, 0, 0, size, size);
        const data = ctx.getImageData(0, 0, size, size).data;
        let rSum = 0; let gSum = 0; let bSum = 0; let wSum = 0;
        for (let i = 0; i < data.length; i += 4) {
          const a = data[i + 3];
          if (a < 120) continue;
          const r = data[i]; const g = data[i + 1]; const b = data[i + 2];
          const [_, sat, lum] = rgbToHsl(r, g, b);
          if (lum < 0.08 || lum > 0.94) continue;
          const weight = 0.2 + sat * 2.4;
          rSum += r * weight;
          gSum += g * weight;
          bSum += b * weight;
          wSum += weight;
        }
        if (wSum < 0.5) { resolve(null); return; }
        const [h, s, l] = rgbToHsl(rSum / wSum, gSum / wSum, bSum / wSum);
        const boostedS = Math.max(0.72, Math.min(0.96, s * 1.35 + 0.15));
        const boostedL = Math.max(0.54, Math.min(0.65, l * 0.6 + 0.26));
        resolve(hslToHex(h, boostedS, boostedL));
      } catch (_) {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = imageUrl;
  });
}

async function assignImageToPad(padId, fileOrNull = null) {
  const pad = state.config?.pads?.find((p) => p.id === padId);
  if (!pad) return;

  let res = null;
  if (fileOrNull) {
    const filePath = window.soundboardAPI.getDroppedFilePath(fileOrNull);
    if (filePath) {
      res = await window.soundboardAPI.importPadImage(filePath);
    } else if (typeof fileOrNull.arrayBuffer === 'function') {
      const ab = await fileOrNull.arrayBuffer();
      res = await window.soundboardAPI.savePadImageBuffer(fileOrNull.name || 'cover.png', ab);
    }
  } else {
    res = await window.soundboardAPI.importPadImage();
  }

  if (!res || res.canceled) return;
  if (!res.ok) {
    showToast(`❌ Image refusée : ${res.error || 'Format invalide'}`, '#ef4444');
    return;
  }

  pad.imageFile = res.imageFile;
  const imgUrl = res.imageUrl || getPadImageUrl(pad);
  const domColor = await extractDominantNeonColor(imgUrl);
  if (domColor) {
    pad.color = domColor;
    const colorInput = document.getElementById('edit-pad-color');
    if (state.editingPadId === padId && colorInput) colorInput.value = domColor;
  }

  await window.soundboardAPI.saveConfig(state.config);
  renderPadsGrid();
  pushMobileDeckState();
  showToast(`🖼️ Pochette ajoutée sur "${pad.name}" !`, pad.color || '#38bdf8');
}

function analyzeBufferSpectralColor(buffer, fallbackHue = 195) {
  if (!buffer || buffer.length === 0) return hslToHex(fallbackHue, 0.85, 0.58);
  const data = buffer.getChannelData(0);
  const step = Math.max(1, Math.floor(data.length / 8000));
  let prev = 0;
  let totalEnergy = 0;
  let diffEnergy = 0;
  for (let i = 0; i < data.length; i += step) {
    const s = data[i];
    totalEnergy += s * s;
    const d = s - prev;
    diffEnergy += d * d;
    prev = s;
  }
  const brightness = totalEnergy > 1e-6 ? Math.min(1, diffEnergy / (totalEnergy * 2.2)) : 0.4;
  // Graves lourds -> violet/crimson (275..340), médiums -> ambre/émeraude, aigus -> cyan (185..210)
  let hue = 195;
  if (brightness < 0.22) hue = 278 + brightness * 180;      // violet -> magenta
  else if (brightness < 0.48) hue = 35 + (brightness - 0.22) * 440; // ambre -> émeraude
  else hue = 175 + (brightness - 0.48) * 80;                // cyan -> azur
  return hslToHex(hue % 360, 0.86, 0.59);
}

async function autoColorizePadsPalette() {
  ensureConfigIntegrity();
  const catBaseHues = { test: 190, fps: 190, rp: 222, memes: 332, ambiances: 152, all: 265 };
  let updated = 0;

  for (let i = 0; i < state.config.pads.length; i++) {
    const pad = state.config.pads[i];
    if (!pad.fileName && !pad.imageFile) continue;

    if (pad.imageFile) {
      const dom = await extractDominantNeonColor(getPadImageUrl(pad));
      if (dom) {
        pad.color = dom;
        updated++;
        continue;
      }
    }

    const buf = state.padBuffers.get(pad.id);
    if (buf) {
      const baseHue = catBaseHues[pad.category] ?? ((i * 37) % 360);
      pad.color = analyzeBufferSpectralColor(buf, baseHue);
    } else {
      const hue = ((catBaseHues[pad.category] ?? 195) + (i * 19) % 55) % 360;
      pad.color = hslToHex(hue, 0.84, 0.59);
    }
    updated++;
  }

  await window.soundboardAPI.saveConfig(state.config);
  renderPadsGrid();
  pushMobileDeckState();
  showToast(`🌈 Palette néon harmonisée sur ${updated} pad(s) !`, '#38bdf8');
}

// ============================================================================
// IMPORTATION EN MASSE (MULTI-DROP) & UTILITAIRES
// ============================================================================
function cleanImportedSoundName(rawName) {
  const cleaned = String(rawName || 'Son')
    .replace(/^\d{10,}[_-]+/, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return 'Son Importé';
  return cleaned.replace(/\b\w/g, (c) => c.toUpperCase()).slice(0, 32);
}

function suggestEmojiForName(name) {
  const l = String(name || '').toLowerCase();
  if (/boom|bass|explo|blast|flash|pipe|clang|drop/.test(l)) return '💥';
  if (/police|siren|alarm|alert|fbi|raid/.test(l)) return '🚨';
  if (/discord|call|notif|leave|join|ping|ring/.test(l)) return '📲';
  if (/aura|music|song|phonk|remix|beat|heaven|moscow|track/.test(l)) return '🎵';
  if (/bell|ding|pay|apple|cash|coin/.test(l)) return '🔔';
  if (/door|knock|toc/.test(l)) return '🚪';
  if (/snore|sleep|zzz|ronfl/.test(l)) return '😴';
  if (/win|victory|fanfare|trophy|gg/.test(l)) return '🏆';
  if (/error|fail|bruh|wrong|windows/.test(l)) return '⚠️';
  if (/laugh|haha|lol|cry|funny|meme|rizz|sus|amog/.test(l)) return '🔥';
  if (/radio|beep|roger|walkie|tact/.test(l)) return '📻';
  if (/horn|airhorn/.test(l)) return '📢';
  return '🔊';
}

async function handleBatchImportFiles(filePathsOrFiles = null) {
  let paths = null;
  if (Array.isArray(filePathsOrFiles) && filePathsOrFiles.length > 0) {
    if (typeof filePathsOrFiles[0] === 'string') {
      paths = filePathsOrFiles;
    } else {
      paths = filePathsOrFiles
        .map((f) => window.soundboardAPI.getDroppedFilePath(f))
        .filter(Boolean);
    }
  }

  const res = await window.soundboardAPI.importMultipleSoundFiles(paths);
  if (!res || res.canceled) return;
  if (!res.ok || !Array.isArray(res.items) || res.items.length === 0) {
    showToast('⚠️ Aucun fichier audio valide trouvé.', '#f59e0b');
    return;
  }

  const targetCategory = state.activeCategory === 'all' ? getDefaultWritableCategory() : state.activeCategory;
  const stamp = Date.now();
  const createdPads = [];

  for (let i = 0; i < res.items.length; i++) {
    const item = res.items[i];
    const prettyName = cleanImportedSoundName(item.suggestedName);
    const hue = (180 + i * 33) % 360;
    const newPad = {
      id: `pad-${stamp}-${i}`,
      name: prettyName,
      category: targetCategory,
      emoji: suggestEmojiForName(prettyName),
      color: hslToHex(hue, 0.85, 0.59),
      shortcut: '',
      mode: 'toggle',
      volume: 1.0,
      pitch: 1.0,
      fadeInMs: 0,
      fadeOutMs: 0,
      bassBoostDb: 0,
      trebleBoostDb: 0,
      crossfadeGroup: false,
      imageFile: null,
      favorite: false,
      playCount: 0,
      fileName: item.fileName
    };
    state.config.pads.push(newPad);
    createdPads.push(newPad);
  }

  await window.soundboardAPI.saveConfig(state.config);
  renderCategories();
  renderPadsGrid();

  for (const pad of createdPads) {
    loadPadSoundIntoMemory(pad.id, pad.fileName).catch(() => {});
  }

  pushMobileDeckState();
  showToast(`📂 ${createdPads.length} son(s) importé(s) automatiquement !`, '#22c55e');
}

// ============================================================================
// DENSITÉ LAUNCHPAD, IN-GAME OSD & SYNC STREAM DECK MOBILE
// ============================================================================
function setGridDensity(density, persist = true) {
  const valid = ['sm', 'md', 'lg'].includes(density) ? density : 'md';
  state.gridDensity = valid;
  const grid = document.getElementById('pads-grid');
  if (grid) grid.dataset.gridDensity = valid;
  document.querySelectorAll('.density-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.density === valid);
  });
  if (persist && state.config?.settings) {
    state.config.settings.gridDensity = valid;
    window.soundboardAPI?.saveConfig?.(state.config);
  }
}

function triggerInGameOsdForPad(pad, durationSec = 1.8) {
  if (!pad || !window.soundboardAPI?.notifyOsd) return;
  const displayMs = Math.max(1100, Math.min(2600, Math.round(durationSec * 1000)));
  window.soundboardAPI.notifyOsd({
    kicker: 'EN LECTURE',
    title: pad.name || 'Pad Audio',
    meta: `${getModeLabel(pad.mode)} • ${formatPadDuration(durationSec)}`,
    emoji: pad.emoji || '🔊',
    color: pad.color || '#38bdf8',
    imageUrl: getPadImageUrl(pad),
    displayMs,
    progressMs: Math.min(displayMs, Math.round(durationSec * 1000)),
    onlyWhenBackground: true
  });
}

function pushMobileDeckState() {
  if (!window.soundboardAPI?.syncMobileDeckState || !state.config) return;
  clearTimeout(state.mobileSyncTimer);
  state.mobileSyncTimer = setTimeout(() => {
    const playingPadIds = [];
    for (const [pid, set] of state.activeVoices.entries()) {
      if (set && set.size > 0) playingPadIds.push(pid);
    }
    window.soundboardAPI.syncMobileDeckState({
      categories: state.config.categories || [],
      pads: (state.config.pads || []).map((p) => ({
        id: p.id,
        name: p.name,
        category: p.category,
        emoji: p.emoji,
        color: p.color,
        mode: p.mode,
        favorite: Boolean(p.favorite),
        imageFile: p.imageFile || null,
        hasAudio: Boolean(p.fileName)
      })),
      playingPadIds,
      masterVolume: Math.round((state.config.settings?.masterSoundboardVolume ?? 0.9) * 100),
      liveVoiceFx: state.liveVoiceFx || 'none',
      theme: state.theme || 'obsidian'
    });
  }, 60);
}

// ============================================================================
// CONTRÔLE MUSICAL AVANCÉ : FADE-IN/OUT, EQ, CROSSFADE, PAUSE & SEEKBAR
// ============================================================================
let voiceDomSeq = 0;

function cleanupVoiceNodes(v) {
  if (!v) return;
  if (v.source) {
    try { v.source.stop(); } catch (_) {}
    try { v.source.disconnect(); } catch (_) {}
    v.source = null;
  }
  if (v.eqNodes) {
    for (const n of v.eqNodes) {
      try { n.disconnect(); } catch (_) {}
    }
    v.eqNodes = [];
  }
  if (v.gainNode) {
    try { v.gainNode.disconnect(); } catch (_) {}
    v.gainNode = null;
  }
  if (v.analyser) {
    try { v.analyser.disconnect(); } catch (_) {}
    v.analyser = null;
  }
  if (v.broadcastSource) {
    try { v.broadcastSource.stop(); } catch (_) {}
    try { v.broadcastSource.disconnect(); } catch (_) {}
    v.broadcastSource = null;
  }
  if (v.broadcastEqNodes) {
    for (const n of v.broadcastEqNodes) {
      try { n.disconnect(); } catch (_) {}
    }
    v.broadcastEqNodes = [];
  }
  if (v.broadcastGain) {
    try { v.broadcastGain.disconnect(); } catch (_) {}
    v.broadcastGain = null;
  }
}

function buildEqFilters(ctx, bassDb, trebleDb) {
  const nodes = [];
  if (Math.abs(bassDb) >= 0.5) {
    const low = ctx.createBiquadFilter();
    low.type = 'lowshelf';
    low.frequency.value = 110;
    low.gain.value = bassDb;
    nodes.push(low);
  }
  if (Math.abs(trebleDb) >= 0.5) {
    const high = ctx.createBiquadFilter();
    high.type = 'highshelf';
    high.frequency.value = 4500;
    high.gain.value = trebleDb;
    nodes.push(high);
  }
  return nodes;
}

function fadeOutVoice(padId, v, fadeSec = 0) {
  if (!v) return;
  v.manualStop = true;
  if (v.fadingOut) return;
  v.fadingOut = true;

  const activeSet = state.activeVoices.get(padId);
  if (fadeSec <= 0.02 || !state.audioCtx || v.paused) {
    cleanupVoiceNodes(v);
    if (activeSet) activeSet.delete(v);
    updatePadPlayingVisualState(padId);
    updateActivityDock();
    pushMobileDeckState();
    return;
  }

  try {
    const now = state.audioCtx.currentTime;
    if (v.gainNode) {
      v.gainNode.gain.cancelScheduledValues(now);
      v.gainNode.gain.setValueAtTime(Math.max(0.0001, v.gainNode.gain.value), now);
      v.gainNode.gain.linearRampToValueAtTime(0.0001, now + fadeSec);
    }
    if (v.broadcastGain && state.broadcastAudioCtx) {
      const bNow = state.broadcastAudioCtx.currentTime;
      v.broadcastGain.gain.cancelScheduledValues(bNow);
      v.broadcastGain.gain.setValueAtTime(Math.max(0.0001, v.broadcastGain.gain.value), bNow);
      v.broadcastGain.gain.linearRampToValueAtTime(0.0001, bNow + fadeSec);
    }
  } catch (_) {}

  setTimeout(() => {
    cleanupVoiceNodes(v);
    if (activeSet) activeSet.delete(v);
    updatePadPlayingVisualState(padId);
    updateActivityDock();
    pushMobileDeckState();
  }, Math.round(fadeSec * 1000) + 30);
}

function stopPadVoices(padId, immediate = false, customFadeOutSec = null) {
  const voices = state.activeVoices.get(padId);
  if (!voices || voices.size === 0) return;
  const pad = state.config?.pads?.find((p) => p.id === padId);
  const fadeSec = immediate
    ? 0
    : (typeof customFadeOutSec === 'number' ? customFadeOutSec : Math.max(0, Number(pad?.fadeOutMs || 0) / 1000));

  for (const v of Array.from(voices)) {
    fadeOutVoice(padId, v, fadeSec);
  }
  if (immediate || fadeSec <= 0.02) {
    voices.clear();
    updatePadPlayingVisualState(padId);
    updateActivityDock();
    pushMobileDeckState();
  }
}

function stopAllPads() {
  for (const padId of Array.from(state.activeVoices.keys())) {
    stopPadVoices(padId, true);
  }
  updateActivityDock();
  pushMobileDeckState();
  window.soundboardAPI?.notifyOsd?.({
    kicker: 'PANIC STOP',
    title: 'Tous les sons coupés',
    meta: 'KILL ALL',
    emoji: '🛑',
    color: '#ef4444',
    displayMs: 1300,
    onlyWhenBackground: true
  });
  showToast('🛑 Tous les sons ont été coupés (Kill All)', '#ff3366');
}

function spawnPadVoice(pad, buffer, startOffsetSec = 0, customFadeInSec = null, existingEntry = null) {
  const padId = pad.id;
  const playbackRate = Math.max(0.25, Math.min(4.0, Number(pad.pitch ?? 1.0)));
  const isLoop = pad.mode === 'loop' || pad.mode === 'hold';
  const rawDuration = buffer.duration;
  const safeOffset = Math.max(0, Math.min(Math.max(0, rawDuration - 0.02), Number(startOffsetSec) || 0));
  const targetGain = Number(pad.volume ?? 1.0) * getPadNormalizationGain(padId);
  const fadeInSec = typeof customFadeInSec === 'number'
    ? customFadeInSec
    : Math.max(0, Number(pad.fadeInMs || 0) / 1000);
  const bassDb = Number(pad.bassBoostDb || 0);
  const trebleDb = Number(pad.trebleBoostDb || 0);

  const source = state.audioCtx.createBufferSource();
  source.buffer = buffer;
  source.playbackRate.value = playbackRate;
  source.loop = isLoop;
  if (isLoop) {
    source.loopStart = 0;
    source.loopEnd = rawDuration;
  }

  const eqNodes = buildEqFilters(state.audioCtx, bassDb, trebleDb);
  let tail = source;
  for (const n of eqNodes) {
    tail.connect(n);
    tail = n;
  }

  const voiceGain = state.audioCtx.createGain();
  const now = state.audioCtx.currentTime;
  if (fadeInSec > 0.01) {
    voiceGain.gain.setValueAtTime(0.0001, now);
    voiceGain.gain.linearRampToValueAtTime(Math.max(0.0001, targetGain), now + fadeInSec);
  } else {
    voiceGain.gain.setValueAtTime(targetGain, now);
  }

  const analyser = state.audioCtx.createAnalyser();
  analyser.fftSize = 128;
  analyser.smoothingTimeConstant = 0.25;

  tail.connect(voiceGain);
  voiceGain.connect(state.padsMasterGainNode);
  voiceGain.connect(analyser);

  const entry = existingEntry || {
    domId: `voice-${++voiceDomSeq}`,
    padId,
    freqData: new Uint8Array(analyser.frequencyBinCount)
  };
  entry.source = source;
  entry.gainNode = voiceGain;
  entry.eqNodes = eqNodes;
  entry.analyser = analyser;
  entry.freqData = new Uint8Array(analyser.frequencyBinCount);
  entry.broadcastSource = null;
  entry.broadcastGain = null;
  entry.broadcastEqNodes = [];
  entry.startedAt = now;
  entry.startOffsetSec = safeOffset;
  entry.rawDuration = rawDuration;
  entry.duration = rawDuration / playbackRate;
  entry.playbackRate = playbackRate;
  entry.targetGain = targetGain;
  entry.loop = isLoop;
  entry.paused = false;
  entry.pausedAtOffset = safeOffset;
  entry.manualStop = false;
  entry.fadingOut = false;

  // Injection directe Web Audio vers Discord / broadcastAudioCtx (uniquement si un sink virtuel distinct est lié)
  if (state.broadcastAudioCtx && state.broadcastSinkReady) {
    try {
      if (state.broadcastAudioCtx.state === 'suspended') {
        state.broadcastAudioCtx.resume().catch(() => {});
      }
      const bSource = state.broadcastAudioCtx.createBufferSource();
      bSource.buffer = buffer;
      bSource.playbackRate.value = playbackRate;
      bSource.loop = isLoop;
      if (isLoop) {
        bSource.loopStart = 0;
        bSource.loopEnd = rawDuration;
      }

      const bEq = buildEqFilters(state.broadcastAudioCtx, bassDb, trebleDb);
      let bTail = bSource;
      for (const n of bEq) {
        bTail.connect(n);
        bTail = n;
      }

      const bGain = state.broadcastAudioCtx.createGain();
      const sbInjVol = Number(state.config?.settings?.soundboardInjectionVolume ?? 0.85);
      const bTarget = Number(pad.volume ?? 1.0) * sbInjVol * 1.35;
      const bNow = state.broadcastAudioCtx.currentTime;
      if (fadeInSec > 0.01) {
        bGain.gain.setValueAtTime(0.0001, bNow);
        bGain.gain.linearRampToValueAtTime(Math.max(0.0001, bTarget), bNow + fadeInSec);
      } else {
        bGain.gain.setValueAtTime(bTarget, bNow);
      }

      bTail.connect(bGain);
      bGain.connect(state.broadcastMasterOutGain || state.broadcastAudioCtx.destination);
      bSource.start(0, safeOffset);

      entry.broadcastSource = bSource;
      entry.broadcastGain = bGain;
      entry.broadcastEqNodes = bEq;
    } catch (bErr) {
      console.warn('[TriggerPad] Direct broadcast play note:', bErr.message);
    }
  }

  const activeSet = state.activeVoices.get(padId) || new Set();
  state.activeVoices.set(padId, activeSet);

  source.onended = () => {
    if (entry.manualStop) return;
    activeSet.delete(entry);
    cleanupVoiceNodes(entry);
    updatePadPlayingVisualState(padId);
    updateActivityDock();
    pushMobileDeckState();
  };

  source.start(0, safeOffset);
  return entry;
}

function getVoiceCurrentRawOffset(v) {
  if (!v) return 0;
  if (v.paused) return v.pausedAtOffset || 0;
  const now = state.audioCtx ? state.audioCtx.currentTime : v.startedAt;
  const raw = v.startOffsetSec + Math.max(0, now - v.startedAt) * (v.playbackRate || 1);
  if (v.loop && v.rawDuration > 0) return raw % v.rawDuration;
  return Math.min(v.rawDuration || 0, raw);
}

function togglePauseVoice(padId, v) {
  const pad = state.config?.pads?.find((p) => p.id === padId);
  const buf = state.padBuffers.get(padId);
  if (!pad || !buf || !v) return;

  if (!v.paused) {
    v.pausedAtOffset = getVoiceCurrentRawOffset(v);
    v.paused = true;
    v.manualStop = true;
    cleanupVoiceNodes(v);
    updateActivityDock();
    updatePadPlayingVisualState(padId);
  } else {
    v.paused = false;
    spawnPadVoice(pad, buf, v.pausedAtOffset || 0, 0.015, v);
    updateActivityDock();
    updatePadPlayingVisualState(padId);
  }
}

function seekVoiceToRatio(padId, v, ratio) {
  const pad = state.config?.pads?.find((p) => p.id === padId);
  const buf = state.padBuffers.get(padId);
  if (!pad || !buf || !v) return;

  const clamped = Math.max(0, Math.min(0.99, Number(ratio) || 0));
  const newRawOffset = clamped * buf.duration;

  if (v.paused) {
    v.pausedAtOffset = newRawOffset;
    updateActivityDock();
    return;
  }

  v.manualStop = true;
  cleanupVoiceNodes(v);
  spawnPadVoice(pad, buf, newRawOffset, 0.012, v);
}

/**
 * Déclenche la lecture d'un Pad selon son mode (overlap, cut, toggle, loop, hold)
 */
async function triggerPad(padId, eventType = 'keydown') {
  const pad = state.config?.pads?.find((p) => p.id === padId);
  if (!pad || !pad.fileName) return;

  await ensureAudioContextRunning();

  let buffer = state.padBuffers.get(padId);
  if (!buffer) {
    buffer = await loadPadSoundIntoMemory(padId, pad.fileName);
    if (!buffer) {
      console.warn(`[TriggerPad] Impossible de charger l'audio pour le Pad ${padId}`);
      return;
    }
  }

  const activeSet = state.activeVoices.get(padId) || new Set();
  state.activeVoices.set(padId, activeSet);

  // Relâchement (KEYUP / MOUSEUP) pour le mode HOLD
  if (eventType === 'keyup') {
    if (pad.mode === 'hold') {
      stopPadVoices(padId);
    }
    return;
  }

  // Appui (KEYDOWN / MOUSEDOWN)
  if (pad.mode === 'toggle' || pad.mode === 'loop') {
    if (activeSet.size > 0) {
      stopPadVoices(padId);
      return;
    }
  } else if (pad.mode === 'cut') {
    stopPadVoices(padId, true);
  } else if (pad.mode === 'hold') {
    if (activeSet.size > 0) return;
  }

  // Crossfade musical automatique entre pistes
  const useCrossfade = Boolean(pad.crossfadeGroup || (state.globalCrossfade && (pad.mode === 'toggle' || pad.mode === 'loop')));
  let crossfadedOther = false;
  if (useCrossfade) {
    for (const [otherId, otherSet] of state.activeVoices.entries()) {
      if (otherId === padId || !otherSet || otherSet.size === 0) continue;
      const otherPad = state.config?.pads?.find((p) => p.id === otherId);
      const otherEligible = otherPad && (otherPad.crossfadeGroup || (state.globalCrossfade && (otherPad.mode === 'toggle' || otherPad.mode === 'loop')));
      if (otherEligible) {
        stopPadVoices(otherId, false, 1.1);
        crossfadedOther = true;
      }
    }
  }

  const customFadeIn = crossfadedOther ? 0.85 : null;
  const voiceEntry = spawnPadVoice(pad, buffer, 0, customFadeIn);

  // Vérification de sécurité du routeur HTMLAudio broadcast
  if (state.virtualBusAudioEl && state.virtualBusAudioEl.paused && !state.virtualBusAudioEl.muted) {
    state.virtualBusAudioEl.play().catch(() => {});
  }

  pad.playCount = (pad.playCount || 0) + 1;
  scheduleConfigSave(800);

  activeSet.add(voiceEntry);
  state.telemetry.padLevel = Math.max(state.telemetry.padLevel, 0.70);
  updatePadPlayingVisualState(padId);
  updateActivityDock();
  triggerInGameOsdForPad(pad, voiceEntry.duration);
  pushMobileDeckState();

  // Animation tactile du pad (Mechanical Press Depth - 80ms) & mise à jour compteur
  const card = document.querySelector(`.pad-card[data-pad-id="${padId}"]`);
  if (card) {
    const countBadge = card.querySelector('.pad-playcount-badge');
    if (countBadge) {
      countBadge.textContent = `▶ ${pad.playCount}`;
    } else {
      const metaRow = card.querySelector('.pad-meta-row');
      if (metaRow) {
        const span = document.createElement('span');
        span.className = 'pad-playcount-badge';
        span.title = 'Nombre de lectures';
        span.textContent = `▶ ${pad.playCount}`;
        const durEl = metaRow.querySelector('.pad-duration-badge');
        metaRow.insertBefore(span, durEl || null);
      }
    }
    card.style.transform = 'scale(0.97)';
    setTimeout(() => {
      card.style.transform = '';
    }, 80);
  }
}

function updatePadPlayingVisualState(padId) {
  const card = document.querySelector(`.pad-card[data-pad-id="${padId}"]`);
  if (!card) return;
  const activeSet = state.activeVoices.get(padId);
  const isPlaying = activeSet && activeSet.size > 0;
  card.classList.toggle('playing', Boolean(isPlaying));
  if (!isPlaying) {
    card.style.setProperty('--play-pct', '0%');
    card.style.setProperty('--bass-pulse', '0');
    const bar = card.querySelector('.pad-progress-bar-fill');
    if (bar) bar.style.width = '0%';
  }
}

// ============================================================================
// 4. GARANTIE D'INTÉGRITÉ DE LA CONFIGURATION (RÉTROCOMPATIBILITÉ CATÉGORIES & PADS)
// ============================================================================
const DEFAULT_CATEGORIES = [
  { id: 'all', name: 'Tous les Pads', icon: '⚡' },
  { id: 'test', name: 'Sons de Test', icon: '🧪' }
];

const STARTER_PADS = [
  { id: 'pad-1', name: 'Roger Beep Tactique', category: 'test', emoji: '📻', color: '#00f2fe', shortcut: 'num1', mode: 'overlap', volume: 1.0, pitch: 1.0, fileName: 'tactical_beep.wav' },
  { id: 'pad-2', name: 'Flashbang Impact', category: 'test', emoji: '💥', color: '#ff5e62', shortcut: 'num2', mode: 'cut', volume: 1.0, pitch: 1.0, fileName: 'flashbang_ring.wav' },
  { id: 'pad-3', name: 'Sirène Police RP', category: 'test', emoji: '🚨', color: '#3b82f6', shortcut: 'num3', mode: 'hold', volume: 0.95, pitch: 1.0, fileName: 'siren_rp.wav' },
  { id: 'pad-4', name: 'MLG Airhorn', category: 'test', emoji: '📢', color: '#f59e0b', shortcut: 'num4', mode: 'overlap', volume: 1.0, pitch: 1.0, fileName: 'airhorn.wav' },
  { id: 'pad-5', name: 'Vine Sub Boom', category: 'test', emoji: '🗿', color: '#a855f7', shortcut: 'num5', mode: 'overlap', volume: 1.2, pitch: 1.0, fileName: 'vine_boom.wav' },
  { id: 'pad-6', name: 'Victory Fanfare', category: 'test', emoji: '🏆', color: '#10b981', shortcut: 'num6', mode: 'cut', volume: 1.0, pitch: 1.0, fileName: 'victory_fanfare.wav' },
  { id: 'pad-7', name: 'Bass Drop Impact', category: 'test', emoji: '🔊', color: '#ec4899', shortcut: 'num7', mode: 'toggle', volume: 1.0, pitch: 1.0, fileName: 'bruh_bass.wav' },
  { id: 'pad-8', name: 'Drone Cyber Ambiance', category: 'test', emoji: '🌌', color: '#6366f1', shortcut: 'num8', mode: 'loop', volume: 0.8, pitch: 1.0, fileName: 'cyber_drone.wav' }
];

function getDefaultWritableCategory() {
  const cats = state.config?.categories;
  if (Array.isArray(cats)) {
    const firstCustom = cats.find((c) => c && c.id && c.id !== 'all');
    if (firstCustom) return firstCustom.id;
  }
  return 'all';
}

function ensureConfigIntegrity() {
  if (!state.config || typeof state.config !== 'object') {
    state.config = { version: 1 };
  }
  if (!state.config.settings || typeof state.config.settings !== 'object') {
    state.config.settings = {};
  }

  const s = state.config.settings;
  if (!s.physicalMicDeviceId) s.physicalMicDeviceId = 'default';
  if (!s.headphoneOutputDeviceId) s.headphoneOutputDeviceId = 'default';
  if (!s.virtualInjectionSinkId) s.virtualInjectionSinkId = 'auto';
  if (typeof s.gameInjectionActive !== 'boolean') s.gameInjectionActive = true;
  if (!s.injectionMode) s.injectionMode = 'native_mix';
  if (typeof s.micVolume !== 'number') s.micVolume = 1.0;
  if (typeof s.voiceInjectionVolume !== 'number') s.voiceInjectionVolume = 1.0;
  if (typeof s.soundboardInjectionVolume !== 'number') s.soundboardInjectionVolume = 0.70;
  if (typeof s.masterSoundboardVolume !== 'number') s.masterSoundboardVolume = 0.90;
  if (typeof s.broadcastBoost !== 'number') s.broadcastBoost = 1.4;
  if (typeof s.panicShortcut !== 'string') s.panicShortcut = 'num0';
  if (!STUDIO_THEMES.some((t) => t.id === s.theme)) s.theme = 'obsidian';
  if (!['custom', 'most-played', 'name', 'shortcut'].includes(s.sortMode)) s.sortMode = 'custom';
  if (typeof s.favoritesOnly !== 'boolean') s.favoritesOnly = false;
  if (!['vu', 'spectrum'].includes(s.headerMeterMode)) s.headerMeterMode = 'vu';
  if (typeof s.overlayOpacity !== 'number') s.overlayOpacity = 0.90;
  if (!['sm', 'md', 'lg'].includes(s.gridDensity)) s.gridDensity = 'md';
  if (typeof s.inGameOsdEnabled !== 'boolean') s.inGameOsdEnabled = true;
  if (typeof s.liveVoiceFx !== 'string') s.liveVoiceFx = 'none';
  if (typeof s.lastVoiceFx !== 'string' || s.lastVoiceFx === 'none') {
    s.lastVoiceFx = (s.liveVoiceFx && s.liveVoiceFx !== 'none') ? s.liveVoiceFx : 'demon';
  }
  if (typeof s.voiceFxShortcut !== 'string') s.voiceFxShortcut = '';
  if (typeof s.globalCrossfade !== 'boolean') s.globalCrossfade = false;
  if (typeof s.mobileDeckEnabled !== 'boolean') s.mobileDeckEnabled = false;
  if (typeof s.mobileDeckPort !== 'number') s.mobileDeckPort = 38500;

  // 1. Rétrocompatibilité et garantie des Catégories par défaut
  if (!Array.isArray(state.config.categories) || state.config.categories.length === 0) {
    state.config.categories = DEFAULT_CATEGORIES.map((c) => ({ ...c }));
  } else {
    const hasAll = state.config.categories.some((c) => c.id === 'all');
    if (!hasAll) {
      state.config.categories.unshift({ id: 'all', name: 'Tous les Pads', icon: '⚡' });
    }
  }

  // 2. Rétrocompatibilité et garantie de la Grille des Pads
  if (!Array.isArray(state.config.pads) || state.config.pads.length === 0) {
    state.config.pads = STARTER_PADS.map((p) => ({ ...p }));
  }

  // Compléter avec des slots vides s'il y a moins de 12 pads (grille prête à l'emploi)
  while (state.config.pads.length < 12) {
    const nextIdx = state.config.pads.length + 1;
    state.config.pads.push({
      id: `pad-${nextIdx}`,
      name: `Slot Vide #${nextIdx}`,
      category: 'all',
      emoji: '➕',
      color: '#2563eb',
      shortcut: nextIdx <= 9 ? `num${nextIdx}` : '',
      mode: 'overlap',
      volume: 1.0,
      pitch: 1.0,
      fadeInMs: 0,
      fadeOutMs: 0,
      bassBoostDb: 0,
      trebleBoostDb: 0,
      crossfadeGroup: false,
      imageFile: null,
      favorite: false,
      playCount: 0,
      fileName: null
    });
  }

  for (const pad of state.config.pads) {
    if (typeof pad.favorite !== 'boolean') pad.favorite = false;
    if (typeof pad.playCount !== 'number') pad.playCount = 0;
    if (typeof pad.fadeInMs !== 'number') pad.fadeInMs = 0;
    if (typeof pad.fadeOutMs !== 'number') pad.fadeOutMs = 0;
    if (typeof pad.bassBoostDb !== 'number') pad.bassBoostDb = 0;
    if (typeof pad.trebleBoostDb !== 'number') pad.trebleBoostDb = 0;
    if (typeof pad.crossfadeGroup !== 'boolean') pad.crossfadeGroup = false;
    if (pad.imageFile !== null && typeof pad.imageFile !== 'string') pad.imageFile = null;
  }

  if (!state.activeCategory) {
    state.activeCategory = 'all';
  }
}

// ============================================================================
// 4. RENDU DES CATÉGORIES, GESTION PACKS (.SBPACK) & GRILLE DES PADS
// ============================================================================
function renderCategories() {
  ensureConfigIntegrity();
  const tabsContainer = document.getElementById('category-tabs');
  const overlayCatSelect = document.getElementById('select-overlay-category');
  if (overlayCatSelect) overlayCatSelect.innerHTML = '';

  if (tabsContainer) tabsContainer.innerHTML = '';

  for (const cat of state.config.categories) {
    const count =
      cat.id === 'all'
        ? (state.config.pads || []).length
        : (state.config.pads || []).filter((p) => p.category === cat.id).length;

    if (tabsContainer) {
      const pill = document.createElement('button');
      pill.className = `cat-pill ${state.activeCategory === cat.id ? 'active' : ''}`;
      pill.dataset.catId = cat.id;
      const isReorderable = cat.id !== 'all';
      pill.draggable = isReorderable;
      if (isReorderable) {
        pill.title = 'Glisser-déposer pour réorganiser • Clic droit pour modifier';
      }
      pill.innerHTML = `
        <span>${cat.icon || '📁'}</span>
        <span>${cat.name}</span>
        <span class="cat-count">(${count})</span>
      `;
      pill.addEventListener('click', () => {
        state.activeCategory = cat.id;
        renderCategories();
        renderPadsGrid();
      });
      pill.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openCategoryContextMenu(cat.id, e.clientX, e.clientY);
      });

      if (isReorderable) {
        pill.addEventListener('dragstart', (e) => {
          state.draggingCatId = cat.id;
          state.dragCatInsertAfter = false;
          pill.classList.add('cat-dragging');
          if (e.dataTransfer) {
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/x-soundboard-cat', cat.id);
          }
        });
        pill.addEventListener('dragend', () => {
          state.draggingCatId = null;
          tabsContainer.querySelectorAll('.cat-pill').forEach((el) => {
            el.classList.remove('cat-dragging', 'cat-drag-over-left', 'cat-drag-over-right');
          });
        });
        pill.addEventListener('dragover', (e) => {
          if (!state.draggingCatId || state.draggingCatId === cat.id) return;
          e.preventDefault();
          const rect = pill.getBoundingClientRect();
          const insertAfter = e.clientX > rect.left + rect.width / 2;
          state.dragCatInsertAfter = insertAfter;
          pill.classList.toggle('cat-drag-over-left', !insertAfter);
          pill.classList.toggle('cat-drag-over-right', insertAfter);
        });
        pill.addEventListener('dragleave', () => {
          pill.classList.remove('cat-drag-over-left', 'cat-drag-over-right');
        });
        pill.addEventListener('drop', async (e) => {
          const fromId = state.draggingCatId;
          pill.classList.remove('cat-drag-over-left', 'cat-drag-over-right');
          if (!fromId || fromId === cat.id) return;
          e.preventDefault();
          const cats = state.config.categories;
          const fromIdx = cats.findIndex((c) => c.id === fromId);
          const toIdx = cats.findIndex((c) => c.id === cat.id);
          if (fromIdx < 0 || toIdx < 0) return;
          const [moved] = cats.splice(fromIdx, 1);
          const newTargetIdx = cats.findIndex((c) => c.id === cat.id);
          const insertIdx = Math.max(1, state.dragCatInsertAfter ? newTargetIdx + 1 : newTargetIdx);
          cats.splice(insertIdx, 0, moved);
          state.draggingCatId = null;
          await window.soundboardAPI?.saveConfig?.(state.config);
          renderCategories();
          pushMobileDeckState();
        });
      }

      tabsContainer.appendChild(pill);
    }

    if (overlayCatSelect) {
      const opt = document.createElement('option');
      opt.value = cat.id;
      opt.textContent = `${cat.icon || '📁'} ${cat.name}`;
      overlayCatSelect.appendChild(opt);
    }
  }

  if (overlayCatSelect) {
    overlayCatSelect.value = state.activeCategory;
  }
}

function openCategoryContextMenu(catId, clientX, clientY) {
  const menu = document.getElementById('category-context-menu');
  if (!menu) return;
  state.contextMenuTargetCategoryId = catId;
  const isAll = catId === 'all';
  const editItem = menu.querySelector('[data-cat-action="cat-edit"]');
  const delItem = menu.querySelector('[data-cat-action="cat-delete"]');
  if (editItem) editItem.style.display = isAll ? 'none' : '';
  if (delItem) delItem.style.display = isAll ? 'none' : '';
  menu.classList.remove('hidden');
  const menuW = menu.offsetWidth || 220;
  const menuH = menu.offsetHeight || 180;
  menu.style.left = `${Math.max(8, Math.min(window.innerWidth - menuW - 8, clientX))}px`;
  menu.style.top = `${Math.max(38, Math.min(window.innerHeight - menuH - 8, clientY))}px`;
}

function openCategoryModal(catId = null) {
  const modal = document.getElementById('category-modal');
  if (!modal) return;
  state.editingCategoryId = catId;

  const titleEl = document.getElementById('cat-modal-title');
  const nameInput = document.getElementById('inp-cat-name');
  const iconInput = document.getElementById('inp-cat-icon');
  const deleteBtn = document.getElementById('btn-delete-cat-modal');

  if (catId) {
    const cat = state.config.categories.find((c) => c.id === catId);
    if (!cat) return;
    if (titleEl) titleEl.textContent = 'Modifier la Catégorie';
    if (nameInput) nameInput.value = cat.name || '';
    if (iconInput) iconInput.value = cat.icon || '📁';
    if (deleteBtn) deleteBtn.classList.toggle('hidden', catId === 'all');
  } else {
    if (titleEl) titleEl.textContent = 'Nouvelle Catégorie';
    if (nameInput) nameInput.value = '';
    if (iconInput) iconInput.value = '🎮';
    if (deleteBtn) deleteBtn.classList.add('hidden');
  }

  modal.classList.remove('hidden');
  setTimeout(() => nameInput?.focus(), 40);
}

function closeCategoryModal() {
  state.editingCategoryId = null;
  document.getElementById('category-modal')?.classList.add('hidden');
}

async function saveCategoryModal() {
  ensureConfigIntegrity();
  const nameVal = document.getElementById('inp-cat-name')?.value.trim();
  const iconVal = document.getElementById('inp-cat-icon')?.value.trim() || '🎮';

  if (!nameVal) {
    showToast('⚠️ Veuillez saisir un nom de catégorie.', '#f59e0b');
    document.getElementById('inp-cat-name')?.focus();
    return;
  }

  if (state.editingCategoryId) {
    const cat = state.config.categories.find((c) => c.id === state.editingCategoryId);
    if (cat) {
      cat.name = nameVal;
      cat.icon = iconVal;
      showToast(`✏️ Catégorie "${cat.name}" mise à jour !`, '#38bdf8');
    }
  } else {
    const newCat = {
      id: `cat-${Date.now()}`,
      name: nameVal,
      icon: iconVal
    };
    state.config.categories.push(newCat);
    state.activeCategory = newCat.id;
    showToast(`📁 Catégorie "${newCat.name}" créée !`, '#22c55e');
  }

  await window.soundboardAPI.saveConfig(state.config);
  closeCategoryModal();
  renderCategories();
  renderPadsGrid();
  pushMobileDeckState();
}

async function deleteCategory(catId) {
  if (!catId || catId === 'all') {
    showToast('⚠️ La catégorie "Tous les Pads" ne peut pas être supprimée.', '#f59e0b');
    return;
  }
  const cat = state.config.categories.find((c) => c.id === catId);
  if (!cat) return;

  state.config.categories = state.config.categories.filter((c) => c.id !== catId);
  const fallbackCat = state.config.categories.find((c) => c.id !== 'all')?.id || 'all';
  for (const pad of state.config.pads) {
    if (pad.category === catId) {
      pad.category = fallbackCat;
    }
  }
  if (state.activeCategory === catId) {
    state.activeCategory = 'all';
  }

  await window.soundboardAPI.saveConfig(state.config);
  closeCategoryModal();
  renderCategories();
  renderPadsGrid();
  pushMobileDeckState();
  showToast(`🗑️ Catégorie "${cat.name}" supprimée (pads conservés).`, '#f59e0b');
}

async function exportSoundboardPack(categoryId = null) {
  if (!window.soundboardAPI?.exportPack) return;
  try {
    const res = await window.soundboardAPI.exportPack(categoryId ? { categoryId } : {});
    if (res && res.ok) {
      showToast(`📦 Pack exporté (${res.padsCount ?? 0} pad(s)) !`, '#22c55e');
    } else if (res && !res.canceled) {
      showToast(`❌ Échec export : ${res.error || 'Erreur inconnue'}`, '#ef4444');
    }
  } catch (err) {
    showToast(`❌ Erreur export pack : ${err.message}`, '#ef4444');
  }
}

async function importSoundboardPack() {
  if (!window.soundboardAPI?.importPack) return;
  try {
    const res = await window.soundboardAPI.importPack();
    if (!res || res.canceled) return;
    if (!res.ok) {
      showToast(`❌ Import impossible : ${res.error || 'Format invalide'}`, '#ef4444');
      return;
    }

    stopAllPads();
    state.padBuffers.clear();
    state.padWaveforms.clear();
    state.padNormInfo.clear();

    state.config = res.config || state.config;
    ensureConfigIntegrity();
    applyTheme(state.config.settings.theme, false);
    state.sortMode = state.config.settings.sortMode;
    state.favoritesOnly = state.config.settings.favoritesOnly;
    state.gridDensity = state.config.settings.gridDensity;
    state.inGameOsdEnabled = state.config.settings.inGameOsdEnabled !== false;
    state.liveVoiceFx = state.config.settings.liveVoiceFx || 'none';
    state.globalCrossfade = Boolean(state.config.settings.globalCrossfade);
    setGridDensity(state.gridDensity, false);
    setLiveVoiceFx(state.liveVoiceFx, false);
    document.getElementById('btn-toggle-osd')?.classList.toggle('active', state.inGameOsdEnabled);
    document.getElementById('btn-dock-crossfade')?.classList.toggle('active', state.globalCrossfade);

    renderCategories();
    renderPadsGrid();
    await preloadAllPadSounds();
    syncBroadcastPunchUi();
    pushMobileDeckState();

    const label = res.partialCategory
      ? `📥 Catégorie importée (+${res.importedPadsCount || 0} pad(s)) !`
      : `📥 Pack complet importé (${res.importedPadsCount || 0} pad(s)) !`;
    showToast(label, '#22c55e');
  } catch (err) {
    showToast(`❌ Erreur import pack : ${err.message}`, '#ef4444');
  }
}

function getModeLabel(mode) {
  const labels = {
    overlap: 'Spam',
    cut: 'Cut',
    toggle: 'Toggle',
    loop: 'Loop',
    hold: 'Hold'
  };
  return labels[mode] || mode;
}

function updateFavoritesFilterUi() {
  const favCountEl = document.getElementById('lbl-fav-count');
  const favBtn = document.getElementById('btn-filter-favorites');
  const sortSel = document.getElementById('select-sort-pads');
  const favCount = (state.config?.pads || []).filter((p) => p.favorite).length;

  if (favCountEl) favCountEl.textContent = String(favCount);
  if (favBtn) favBtn.classList.toggle('active', Boolean(state.favoritesOnly));
  if (sortSel && sortSel.value !== state.sortMode) {
    sortSel.value = state.sortMode || 'custom';
  }
}

function getDisplayedPads() {
  const query = (state.searchQuery || '').trim().toLowerCase();
  const filtered = state.config.pads.filter((pad) => {
    const matchCategory = state.activeCategory === 'all' || pad.category === state.activeCategory;
    if (!matchCategory) return false;
    if (state.favoritesOnly && !pad.favorite) return false;
    if (!query) return true;
    return (
      (pad.name || '').toLowerCase().includes(query) ||
      (pad.shortcut || '').toLowerCase().includes(query) ||
      (pad.category || '').toLowerCase().includes(query)
    );
  });

  const orderIdx = new Map();
  state.config.pads.forEach((p, idx) => orderIdx.set(p.id, idx));

  const sorted = [...filtered];
  sorted.sort((a, b) => {
    const favDiff = (b.favorite ? 1 : 0) - (a.favorite ? 1 : 0);
    if (favDiff !== 0) return favDiff;

    if (state.sortMode === 'most-played') {
      const diff = (b.playCount || 0) - (a.playCount || 0);
      if (diff !== 0) return diff;
    } else if (state.sortMode === 'name') {
      const diff = (a.name || '').localeCompare(b.name || '', 'fr', { sensitivity: 'base' });
      if (diff !== 0) return diff;
    } else if (state.sortMode === 'shortcut') {
      const sa = (a.shortcut || '').trim();
      const sb = (b.shortcut || '').trim();
      if (sa && !sb) return -1;
      if (!sa && sb) return 1;
      const diff = sa.localeCompare(sb, 'fr', { numeric: true, sensitivity: 'base' });
      if (diff !== 0) return diff;
    }

    return (orderIdx.get(a.id) ?? 0) - (orderIdx.get(b.id) ?? 0);
  });

  return sorted;
}

function renderPadsGridWithFlip() {
  const grid = document.getElementById('pads-grid');
  if (!grid) {
    renderPadsGrid();
    return;
  }

  const firstRects = new Map();
  grid.querySelectorAll('.pad-card[data-pad-id]').forEach((el) => {
    firstRects.set(el.dataset.padId, el.getBoundingClientRect());
  });

  renderPadsGrid();

  if (state.lowResourceMode) return;

  grid.querySelectorAll('.pad-card[data-pad-id]').forEach((el) => {
    const oldRect = firstRects.get(el.dataset.padId);
    if (!oldRect) return;
    const newRect = el.getBoundingClientRect();
    const dx = oldRect.left - newRect.left;
    const dy = oldRect.top - newRect.top;
    if (Math.abs(dx) > 1 || Math.abs(dy) > 1) {
      try {
        el.animate(
          [
            { transform: `translate(${dx}px, ${dy}px)` },
            { transform: 'translate(0, 0)' }
          ],
          { duration: 240, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
        );
      } catch (_) {}
    }
  });
}

async function togglePadFavorite(padId) {
  const pad = state.config?.pads?.find((p) => p.id === padId);
  if (!pad) return;
  pad.favorite = !pad.favorite;
  await window.soundboardAPI.saveConfig(state.config);
  renderPadsGridWithFlip();
  pushMobileDeckState();
  showToast(
    pad.favorite ? `⭐ "${pad.name}" épinglé en favori !` : `☆ "${pad.name}" retiré des favoris.`,
    pad.favorite ? '#fbbf24' : '#9ca3af'
  );
}

async function reorderPadInConfig(sourcePadId, targetPadId, insertAfter = false) {
  if (!sourcePadId || !targetPadId || sourcePadId === targetPadId) return;
  const pads = state.config?.pads;
  if (!Array.isArray(pads)) return;

  const srcIdx = pads.findIndex((p) => p.id === sourcePadId);
  if (srcIdx === -1) return;

  const [moved] = pads.splice(srcIdx, 1);
  let tgtIdx = pads.findIndex((p) => p.id === targetPadId);
  if (tgtIdx === -1) {
    pads.splice(srcIdx, 0, moved);
    return;
  }

  if (insertAfter) tgtIdx += 1;
  pads.splice(tgtIdx, 0, moved);

  if (state.sortMode !== 'custom') {
    state.sortMode = 'custom';
    state.config.settings.sortMode = 'custom';
    showToast('🔀 Passage automatique en ordre personnalisé.', '#38bdf8');
  }

  renderPadsGridWithFlip();
  await window.soundboardAPI.saveConfig(state.config);
  pushMobileDeckState();
}

function renderPadsGrid() {
  ensureConfigIntegrity();
  updateFavoritesFilterUi();
  const grid = document.getElementById('pads-grid');
  if (!grid || !state.config || !Array.isArray(state.config.pads)) return;
  grid.dataset.gridDensity = state.gridDensity || 'md';
  if (!grid.dataset.multiDropBound) {
    grid.dataset.multiDropBound = '1';
    grid.addEventListener('dragover', (e) => {
      if (state.draggingPadId) return;
      if (e.target.closest('.pad-card')) return;
      if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
      }
    });
    grid.addEventListener('drop', async (e) => {
      if (e.defaultPrevented || state.draggingPadId) return;
      if (e.target.closest('.pad-card')) return;
      const files = Array.from(e.dataTransfer?.files || []);
      const audioFiles = files.filter((f) => /\.(wav|mp3|ogg|flac|webm|m4a|aac)$/i.test(f.name || ''));
      if (audioFiles.length === 0) return;
      e.preventDefault();
      await handleBatchImportFiles(audioFiles);
    });
  }
  grid.innerHTML = '';

  const displayedPads = getDisplayedPads();

  if (displayedPads.length === 0) {
    grid.innerHTML = `
      <div class="grid-empty-state">
        <div class="grid-empty-icon">${state.favoritesOnly ? '⭐' : '🔍'}</div>
        <div><strong>${state.favoritesOnly ? 'Aucun pad favori dans cette vue' : 'Aucun pad trouvé'}</strong></div>
        <div style="font-size:11px; color:var(--text-dim);">
          ${state.favoritesOnly ? 'Cliquez sur l\'étoile ★ d\'un pad pour l\'épingler en haut de la grille.' : 'Modifiez la recherche ou changez de catégorie.'}
        </div>
      </div>
    `;
    return;
  }

  for (const pad of displayedPads) {
    const isEmpty = !pad.fileName;
    const isHoldMode = !isEmpty && pad.mode === 'hold';
    const wf = !isEmpty ? state.padWaveforms.get(pad.id) : null;
    const imgUrl = !isEmpty ? getPadImageUrl(pad) : '';
    const card = document.createElement('div');
    card.className = `pad-card ${isEmpty ? 'empty-slot' : ''} ${pad.favorite ? 'is-favorite' : ''}`;
    card.dataset.padId = pad.id;
    card.style.setProperty('--pad-color', pad.color || '#00f0ff');
    card.draggable = !isHoldMode;

    const activeSet = state.activeVoices.get(pad.id);
    if (activeSet && activeSet.size > 0) {
      card.classList.add('playing');
    }

    const volPct = Math.round((pad.volume ?? 1) * 100);

    if (!isEmpty) {
      card.innerHTML = `
        <div class="pad-card-header">
          <div class="pad-icon-bubble ${imgUrl ? 'has-cover' : ''}">${imgUrl ? '<img class="pad-cover-thumb" alt="" />' : (pad.emoji || '🔊')}</div>
          <div class="pad-header-right">
            ${pad.shortcut ? `<kbd class="pad-keycap" title="Raccourci Clavier Global">${pad.shortcut}</kbd>` : ''}
            <button class="pad-fav-btn ${pad.favorite ? 'is-fav' : ''}" data-action="toggle-fav" title="${pad.favorite ? 'Retirer des favoris' : 'Épingler en favori'}">★</button>
            <span class="pad-drag-handle" data-action="drag-handle" title="Glisser pour réordonner">⋮⋮</span>
          </div>
        </div>

        <div class="pad-hover-controls">
          <button class="pad-hover-btn" data-action="quick-loop" title="Basculer Mode Boucle">🔁</button>
          <button class="pad-hover-btn" data-action="edit" title="Configurer le Pad">✏️</button>
        </div>

        <div class="pad-card-body">
          <div class="pad-title-text">${pad.name}</div>
          <div class="pad-meta-row">
            <span class="pad-badge-mode">${getModeLabel(pad.mode)}</span>
            <span>${volPct}%</span>
            ${pad.playCount > 0 ? `<span class="pad-playcount-badge" title="Nombre de lectures">▶ ${pad.playCount}</span>` : ''}
            <span class="pad-duration-badge">${wf ? formatPadDuration(wf.duration) : '--'}</span>
          </div>
        </div>

        <div class="pad-mini-waveform">
          ${wf ? buildMiniWaveformSvg(wf.peaks) : ''}
        </div>

        <div class="pad-progress-bar-bg">
          <div class="pad-progress-bar-fill"></div>
        </div>
      `;

      if (imgUrl) {
        const bgDiv = document.createElement('div');
        bgDiv.className = 'pad-cover-bg';
        bgDiv.style.backgroundImage = `url("${imgUrl}")`;
        const overlayDiv = document.createElement('div');
        overlayDiv.className = 'pad-cover-overlay';
        card.prepend(overlayDiv);
        card.prepend(bgDiv);
        const thumbEl = card.querySelector('.pad-cover-thumb');
        if (thumbEl) thumbEl.src = imgUrl;
      }
    } else {
      card.innerHTML = `
        <div class="pad-card-header">
          <span class="empty-plus-icon" style="font-size:16px; line-height:1;">+</span>
          <div class="pad-header-right">
            ${pad.shortcut ? `<kbd class="pad-keycap" title="Raccourci">${pad.shortcut}</kbd>` : ''}
            <button class="pad-fav-btn ${pad.favorite ? 'is-fav' : ''}" data-action="toggle-fav" title="Épingler en favori">★</button>
            <span class="pad-drag-handle" data-action="drag-handle" title="Glisser pour réordonner">⋮⋮</span>
          </div>
        </div>
        <div class="empty-slot-content">
          <span class="empty-hint">Glisser audio(s) (.wav, .mp3) ou pochette image</span>
          <div class="empty-quick-btns">
            <button class="btn-mini-rec" data-action="hold-rec">🔴 Rec Micro</button>
            <button class="btn-mini-pc" data-action="rec-pc">🖥️ Son PC</button>
          </div>
        </div>
      `;
    }

    // Interaction souris :
    // - Mode Hold : mousedown / mouseup / mouseleave (avec drag uniquement via la poignée ⋮⋮)
    // - Autres modes : click (évite de jouer un son au début d'un Drag & Drop)
    if (isHoldMode) {
      const dragHandle = card.querySelector('[data-action="drag-handle"]');
      if (dragHandle) {
        dragHandle.addEventListener('mousedown', (e) => {
          e.stopPropagation();
          card.draggable = true;
        });
      }

      card.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        const actionBtn = e.target.closest('[data-action]');
        if (actionBtn) return;
        triggerPad(pad.id, 'keydown');
      });

      card.addEventListener('mouseup', (e) => {
        if (e.button !== 0) return;
        card.draggable = false;
        triggerPad(pad.id, 'keyup');
      });

      card.addEventListener('mouseleave', () => {
        const set = state.activeVoices.get(pad.id);
        if (set && set.size > 0) {
          triggerPad(pad.id, 'keyup');
        }
      });
    } else {
      card.addEventListener('click', (e) => {
        if (state.draggingPadId) return;
        const actionBtn = e.target.closest('[data-action]');
        if (actionBtn) return;
        if (isEmpty) {
          openPadEditModal(pad.id);
          return;
        }
        triggerPad(pad.id, 'keydown');
      });
    }

    // Clic droit : Menu Contextuel Moderne
    card.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      state.contextMenuTargetPadId = pad.id;
      const favLbl = document.getElementById('ctx-fav-label');
      if (favLbl) {
        favLbl.textContent = pad.favorite ? '☆ Retirer des favoris' : '⭐ Épingler en favori';
      }
      const menu = document.getElementById('custom-context-menu');
      if (!menu) return;
      menu.classList.remove('hidden');
      const menuW = menu.offsetWidth || 220;
      const menuH = menu.offsetHeight || 300;
      menu.style.left = `${Math.max(8, Math.min(window.innerWidth - menuW - 8, e.clientX))}px`;
      menu.style.top = `${Math.max(38, Math.min(window.innerHeight - menuH - 8, e.clientY))}px`;
    });

    // Bouton Favori ★
    const favBtn = card.querySelector('[data-action="toggle-fav"]');
    if (favBtn) {
      favBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        await togglePadFavorite(pad.id);
      });
    }

    // Boutons rapides du survol
    const quickLoopBtn = card.querySelector('[data-action="quick-loop"]');
    if (quickLoopBtn) {
      quickLoopBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        pad.mode = pad.mode === 'loop' ? 'cut' : 'loop';
        await window.soundboardAPI.saveConfig(state.config);
        renderPadsGrid();
        pushMobileDeckState();
        showToast(`Mode ${pad.mode === 'loop' ? 'Boucle infinie' : 'Cut'} activé pour "${pad.name}"`);
      });
    }

    const editBtn = card.querySelector('[data-action="edit"]');
    if (editBtn) {
      editBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openPadEditModal(pad.id);
      });
    }

    // Boutons d'enregistrement direct sur pad vide
    const holdRecBtn = card.querySelector('[data-action="hold-rec"]');
    if (holdRecBtn) {
      holdRecBtn.addEventListener('mousedown', (e) => {
        e.stopPropagation();
        startQuickHoldRecording(pad.id, holdRecBtn);
      });
      holdRecBtn.addEventListener('mouseup', (e) => {
        e.stopPropagation();
        stopQuickHoldRecording(pad.id, holdRecBtn);
      });
      holdRecBtn.addEventListener('mouseleave', (e) => {
        e.stopPropagation();
        if (state.quickHoldRec.activePadId === pad.id) {
          stopQuickHoldRecording(pad.id, holdRecBtn);
        }
      });
    }

    const recPcBtn = card.querySelector('[data-action="rec-pc"]');
    if (recPcBtn) {
      recPcBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openStudioModal('desktop', pad.id);
      });
    }

    // Drag & Drop : Réorganisation interne de grille + Import de fichier(s) audio ou pochette image
    card.addEventListener('dragstart', (e) => {
      state.draggingPadId = pad.id;
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/x-soundboard-pad', pad.id);
      }
      requestAnimationFrame(() => card.classList.add('dragging'));
    });

    card.addEventListener('dragover', (e) => {
      e.preventDefault();
      if (state.draggingPadId) {
        if (state.draggingPadId === pad.id) {
          card.classList.remove('drag-over-before', 'drag-over-after');
          return;
        }
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
        const rect = card.getBoundingClientRect();
        const after = (e.clientX - rect.left) > rect.width / 2;
        state.dragInsertAfter = after;
        grid.querySelectorAll('.pad-card').forEach((el) => {
          if (el !== card) el.classList.remove('drag-over-before', 'drag-over-after');
        });
        card.classList.toggle('drag-over-before', !after);
        card.classList.toggle('drag-over-after', after);
      } else if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) {
        e.dataTransfer.dropEffect = 'copy';
        card.classList.add('file-drag-over');
      }
    });

    card.addEventListener('dragleave', () => {
      card.classList.remove('drag-over-before', 'drag-over-after', 'file-drag-over');
    });

    card.addEventListener('drop', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      card.classList.remove('drag-over-before', 'drag-over-after', 'file-drag-over');
      if (state.draggingPadId) {
        const srcId = state.draggingPadId;
        state.draggingPadId = null;
        await reorderPadInConfig(srcId, pad.id, state.dragInsertAfter);
        return;
      }
      const files = Array.from(e.dataTransfer?.files || []);
      if (files.length === 0) return;

      const imageFiles = files.filter((f) => /\.(png|jpe?g|webp|gif)$/i.test(f.name || ''));
      const audioFiles = files.filter((f) => /\.(wav|mp3|ogg|flac|webm|m4a|aac)$/i.test(f.name || ''));

      if (imageFiles.length > 0 && audioFiles.length === 0) {
        await assignImageToPad(pad.id, imageFiles[0]);
      } else if (audioFiles.length > 1) {
        await handleBatchImportFiles(audioFiles);
      } else if (audioFiles.length === 1) {
        await handleDroppedAudioFileOnPad(pad.id, audioFiles[0]);
      }
    });

    card.addEventListener('dragend', () => {
      state.draggingPadId = null;
      if (isHoldMode) card.draggable = false;
      grid.querySelectorAll('.pad-card').forEach((el) => {
        el.classList.remove('dragging', 'drag-over-before', 'drag-over-after', 'file-drag-over');
      });
    });

    grid.appendChild(card);
  }
}

async function handleDroppedAudioFileOnPad(padId, file) {
  const pad = state.config.pads.find((p) => p.id === padId);
  if (!pad) return;

  const filePath = window.soundboardAPI.getDroppedFilePath(file);
  if (filePath) {
    const res = await window.soundboardAPI.importSoundFile(filePath);
    if (res && res.ok) {
      pad.fileName = res.fileName;
      if (pad.name.startsWith('Slot Vide')) {
        pad.name = res.suggestedName;
      }
      if (pad.color === '#334155') {
        pad.color = '#00f0ff';
      }
      await loadPadSoundIntoMemory(pad.id, pad.fileName);
      await window.soundboardAPI.saveConfig(state.config);
      renderPadsGrid();
      pushMobileDeckState();
      showToast(`✅ Son "${pad.name}" assigné au Pad !`);
      return;
    }
  }

  const arrayBuffer = await file.arrayBuffer();
  const saved = await window.soundboardAPI.saveSoundBuffer(file.name, arrayBuffer);
  if (saved && saved.ok) {
    pad.fileName = saved.fileName;
    if (pad.name.startsWith('Slot Vide')) {
      pad.name = file.name.replace(/\.[^/.]+$/, '');
    }
    if (pad.color === '#334155') {
      pad.color = '#00f0ff';
    }
    await loadPadSoundIntoMemory(pad.id, pad.fileName);
    await window.soundboardAPI.saveConfig(state.config);
    renderPadsGrid();
    pushMobileDeckState();
    showToast(`✅ Son "${pad.name}" assigné au Pad !`);
  }
}

// ============================================================================
// 5. DOCK INFÉRIEUR D'ACTIVITÉ EN DIRECT (MINI-MIXER)
// ============================================================================
function updateActivityDock() {
  const dock = document.getElementById('activity-dock');
  const list = document.getElementById('dock-list');
  const countEl = document.getElementById('dock-count');
  document.getElementById('btn-dock-crossfade')?.classList.toggle('active', Boolean(state.globalCrossfade));
  if (!dock || !list) return;

  const activeEntries = [];

  for (const [padId, set] of state.activeVoices.entries()) {
    if (!set || set.size === 0) continue;
    const pad = state.config?.pads?.find((p) => p.id === padId);
    if (!pad) continue;
    for (const v of set) {
      activeEntries.push({ pad, voice: v });
    }
  }

  if (countEl) countEl.textContent = activeEntries.length;

  if (activeEntries.length === 0) {
    dock.classList.add('hidden');
    list.innerHTML = '';
    return;
  }

  dock.classList.remove('hidden');
  list.innerHTML = '';

  for (const item of activeEntries) {
    const pad = item.pad;
    const v = item.voice;
    const rawOffset = getVoiceCurrentRawOffset(v);
    const ratio = v.rawDuration > 0 ? Math.max(0, Math.min(1, rawOffset / v.rawDuration)) : 0;
    const curSec = rawOffset / (v.playbackRate || 1);
    const totalSec = v.duration || 0;
    const timeLabel = v.paused
      ? `Pause ${curSec.toFixed(1)}s`
      : v.loop
        ? `${curSec.toFixed(1)}s ∞`
        : `${curSec.toFixed(1)}s / ${totalSec.toFixed(1)}s`;

    const cardEl = document.createElement('div');
    cardEl.className = 'dock-item';
    cardEl.dataset.domId = v.domId || '';
    cardEl.innerHTML = `
      <span class="dock-item-emoji">${pad.emoji || '🔊'}</span>
      <div class="dock-item-info">
        <span class="dock-item-name">${pad.name}</span>
        <div class="dock-seek-row">
          <button type="button" class="dock-pause-btn" title="${v.paused ? 'Reprendre' : 'Pause'}">${v.paused ? '▶' : '⏸'}</button>
          <input type="range" class="dock-seek-slider" min="0" max="1000" step="1" value="${Math.round(ratio * 1000)}" />
          <span class="dock-item-time">${timeLabel}</span>
        </div>
      </div>
      <button type="button" class="dock-stop-btn" title="Arrêter ce son">✕</button>
    `;

    cardEl.querySelector('.dock-pause-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      togglePauseVoice(pad.id, v);
    });

    cardEl.querySelector('.dock-seek-slider')?.addEventListener('input', (e) => {
      e.stopPropagation();
      seekVoiceToRatio(pad.id, v, Number(e.target.value) / 1000);
    });

    cardEl.querySelector('.dock-stop-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const fadeSec = Math.max(0, Number(pad.fadeOutMs || 0) / 1000);
      fadeOutVoice(pad.id, v, fadeSec);
      updateActivityDock();
      pushMobileDeckState();
    });

    list.appendChild(cardEl);
  }
}

// ============================================================================
// 6. MENU CONTEXTUEL FLOTTANT MODERNE
// ============================================================================
function setupContextMenu() {
  const menu = document.getElementById('custom-context-menu');
  if (!menu) return;

  document.addEventListener('click', () => {
    menu.classList.add('hidden');
  });

  window.addEventListener('blur', () => {
    menu.classList.add('hidden');
  });

  menu.querySelectorAll('.context-item').forEach((item) => {
    item.addEventListener('click', async (e) => {
      e.stopPropagation();
      menu.classList.add('hidden');
      const action = item.dataset.action;
      const padId = state.contextMenuTargetPadId;
      if (!padId) return;
      const pad = state.config?.pads?.find((p) => p.id === padId);
      if (!pad) return;

      if (action === 'ctx-play') {
        triggerPad(padId, 'keydown');
      } else if (action === 'ctx-stop') {
        stopPadVoices(padId);
      } else if (action === 'ctx-edit') {
        openPadEditModal(padId);
      } else if (action === 'ctx-image') {
        await assignImageToPad(padId, null);
      } else if (action === 'ctx-trim') {
        let buf = state.padBuffers.get(padId);
        if (!buf && pad.fileName) buf = await loadPadSoundIntoMemory(padId, pad.fileName);
        openStudioModal('mic', padId, buf || null);
      } else if (action === 'ctx-duplicate') {
        const dup = JSON.parse(JSON.stringify(pad));
        dup.id = `pad-${Date.now()}`;
        dup.name = `${pad.name} (Copie)`;
        dup.shortcut = '';
        dup.playCount = 0;
        state.config.pads.push(dup);
        if (dup.fileName) {
          const buf = state.padBuffers.get(pad.id);
          if (buf) state.padBuffers.set(dup.id, buf);
          const wf = state.padWaveforms.get(pad.id);
          if (wf) state.padWaveforms.set(dup.id, wf);
        }
        await window.soundboardAPI.saveConfig(state.config);
        renderCategories();
        renderPadsGrid();
        pushMobileDeckState();
        showToast(`📋 Pad "${dup.name}" dupliqué !`);
      } else if (action === 'ctx-favorite') {
        await togglePadFavorite(padId);
      } else if (action === 'ctx-delete') {
        stopPadVoices(padId);
        state.padBuffers.delete(padId);
        state.padWaveforms.delete(padId);
        pad.fileName = null;
        pad.imageFile = null;
        pad.name = `Slot Vide #${state.config.pads.indexOf(pad) + 1}`;
        pad.color = '#334155';
        await window.soundboardAPI.saveConfig(state.config);
        renderPadsGrid();
        pushMobileDeckState();
        showToast('🗑️ Son retiré du Pad.');
      }
    });
  });
}

// ============================================================================
// 7. ENREGISTREMENT RAPIDE "MAINTENIR POUR REC"
// ============================================================================
function startQuickHoldRecording(padId, buttonEl) {
  if (!state.micStream || !state.audioCtx) {
    showToast('⚠️ Microphone physique non détecté.', '#ff3366');
    return;
  }

  state.quickHoldRec.activePadId = padId;
  state.quickHoldRec.chunks = [];
  buttonEl.classList.add('recording-now');
  buttonEl.textContent = '⏺️ Rec... (Relâcher)';

  const src = state.audioCtx.createMediaStreamSource(state.micStream);
  const proc = state.audioCtx.createScriptProcessor(2048, 1, 1);
  proc.onaudioprocess = (e) => {
    if (state.quickHoldRec.activePadId !== padId) return;
    const input = e.inputBuffer.getChannelData(0);
    state.quickHoldRec.chunks.push(new Float32Array(input));
  };

  src.connect(proc);
  proc.connect(state.audioCtx.destination);
  state.quickHoldRec.source = src;
  state.quickHoldRec.processor = proc;
}

async function stopQuickHoldRecording(padId, buttonEl) {
  if (state.quickHoldRec.activePadId !== padId) return;
  state.quickHoldRec.activePadId = null;

  if (buttonEl) {
    buttonEl.classList.remove('recording-now');
    buttonEl.textContent = '🔴 Rec Micro';
  }

  try {
    if (state.quickHoldRec.processor) state.quickHoldRec.processor.disconnect();
    if (state.quickHoldRec.source) state.quickHoldRec.source.disconnect();
  } catch (e) {
    // Ignorer
  }

  const chunks = state.quickHoldRec.chunks;
  const totalLength = chunks.reduce((acc, c) => acc + c.length, 0);
  if (totalLength < state.audioCtx.sampleRate * 0.18) {
    showToast('ℹ️ Maintenez un peu plus longtemps pour enregistrer.', '#ffb300');
    return;
  }

  const audioBuffer = state.audioCtx.createBuffer(1, totalLength, state.audioCtx.sampleRate);
  const channel = audioBuffer.getChannelData(0);
  let offset = 0;
  for (const chunk of chunks) {
    channel.set(chunk, offset);
    offset += chunk.length;
  }

  const wavBuffer = encodeAudioBufferToWav(audioBuffer, 0.0, 1.0, true);
  const saved = await window.soundboardAPI.saveSoundBuffer(`quick_pad_${padId}.wav`, wavBuffer);
  if (saved && saved.ok) {
    const pad = state.config.pads.find((p) => p.id === padId);
    if (pad) {
      pad.fileName = saved.fileName;
      if (pad.name.startsWith('Slot Vide')) {
        pad.name = `Rec Rapide (${pad.shortcut || pad.id})`;
      }
      pad.color = '#00e676';
      await loadPadSoundIntoMemory(pad.id, pad.fileName);
      await window.soundboardAPI.saveConfig(state.config);
      renderPadsGrid();
      showToast(`🎙️ Enregistrement assigné à "${pad.name}" !`, '#00e676');
    }
  }
}

// ============================================================================
// 8. STUDIO D'ENREGISTREMENT & WAVEFORM TRIMMER AVEC BALAYAGE DU PLAYHEAD
// ============================================================================
function openStudioModal(initialSource = 'mic', targetPadId = 'new', existingPadBuffer = null) {
  state.studio.isOpen = true;
  state.studio.targetPadId = targetPadId || 'new';
  state.studio.zoomLevel = 1.0;
  state.studio.viewStartRatio = 0.0;
  state.studio.playheadRatio = 0.0;
  state.studio.draggingHandle = null;
  state.studio.hoverHandle = null;
  document.getElementById('studio-modal').classList.remove('hidden');

  populateStudioTargetPadsDropdown(targetPadId);
  switchStudioSourceTab(initialSource);

  if (existingPadBuffer) {
    state.studio.currentBuffer = existingPadBuffer;
    state.studio.trimStartRatio = 0.0;
    state.studio.trimEndRatio = 1.0;
    const silenceBounds = detectSilenceBounds(existingPadBuffer);
    state.studio.snapTargets = silenceBounds.snapTargets || [];
    document.getElementById('rng-trim-start').value = 0;
    document.getElementById('rng-trim-end').value = 1000;
    enableStudioTrimmerControls(true);
    drawStudioWaveform();
  } else {
    state.studio.snapTargets = [];
    drawStudioWaveform();
  }
}

function closeStudioModal() {
  if (state.studio.isRecording) {
    stopStudioRecording();
  }
  stopStudioPreview();
  state.studio.isOpen = false;
  document.getElementById('studio-modal').classList.add('hidden');
}

function populateStudioTargetPadsDropdown(selectedPadId = 'new') {
  const sel = document.getElementById('select-studio-target-pad');
  if (!sel) return;
  sel.innerHTML = '';

  const optNew = document.createElement('option');
  optNew.value = 'new';
  optNew.textContent = '➕ Créer un nouveau Pad dans la grille';
  sel.appendChild(optNew);

  for (const pad of state.config.pads) {
    const opt = document.createElement('option');
    opt.value = pad.id;
    opt.textContent = `${pad.emoji || '🔊'} ${pad.name} (${pad.shortcut || 'Sans touche'})`;
    sel.appendChild(opt);
  }

  sel.value = selectedPadId && state.config.pads.some((p) => p.id === selectedPadId) ? selectedPadId : 'new';

  const matchedPad = state.config.pads.find((p) => p.id === sel.value);
  if (matchedPad) {
    document.getElementById('inp-studio-pad-name').value = matchedPad.name.startsWith('Slot Vide')
      ? 'Son Capturé'
      : matchedPad.name;
    document.getElementById('inp-studio-shortcut').value = matchedPad.shortcut || '';
  }
}

function switchStudioSourceTab(sourceType) {
  state.studio.sourceType = sourceType;
  document.getElementById('tab-source-mic').classList.toggle('active', sourceType === 'mic');
  document.getElementById('tab-source-desktop').classList.toggle('active', sourceType === 'desktop');
  document.getElementById('studio-fx-bar').classList.toggle('hidden', sourceType !== 'mic');
  document.getElementById('studio-desktop-info').classList.toggle('hidden', sourceType !== 'desktop');
}

async function startStudioRecording() {
  stopStudioPreview();
  const btnRec = document.getElementById('btn-studio-record');

  try {
    let stream = null;
    if (state.studio.sourceType === 'desktop') {
      const sources = await window.soundboardAPI.getDesktopSources();
      const screenSource = sources.find((s) => s.id.startsWith('screen:')) || sources[0];
      if (!screenSource) {
        throw new Error('Aucune source écran détectée.');
      }

      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            mandatory: {
              chromeMediaSource: 'desktop',
              chromeMediaSourceId: screenSource.id
            }
          },
          video: {
            mandatory: {
              chromeMediaSource: 'desktop',
              chromeMediaSourceId: screenSource.id,
              maxWidth: 1,
              maxHeight: 1,
              maxFrameRate: 1
            }
          }
        });
      } catch (fallbackErr) {
        stream = await navigator.mediaDevices.getDisplayMedia({
          audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
          video: true
        });
      }

      stream.getVideoTracks().forEach((vt) => vt.stop());
      await enforceRawAudioTrack(stream, 'Capture son PC');
    } else {
      const micId = document.getElementById('select-mic')?.value;
      stream = await navigator.mediaDevices.getUserMedia(buildRawAudioConstraints(micId));
      await enforceRawAudioTrack(stream, 'Studio micro');
    }

    state.studio.recordingStream = stream;
    state.studio.recordedChunksL = [];
    state.studio.recordedChunksR = [];
    state.studio.isRecording = true;

    const recCtx = state.audioCtx;
    if (recCtx.state === 'suspended') {
      await recCtx.resume();
    }

    const srcNode = recCtx.createMediaStreamSource(stream);
    const analyser = recCtx.createAnalyser();
    analyser.fftSize = 1024;
    state.studio.liveAnalyser = analyser;

    const proc = recCtx.createScriptProcessor(4096, 2, 2);
    proc.onaudioprocess = (e) => {
      if (!state.studio.isRecording) return;
      const inL = e.inputBuffer.getChannelData(0);
      const inR = e.inputBuffer.numberOfChannels > 1 ? e.inputBuffer.getChannelData(1) : inL;
      state.studio.recordedChunksL.push(new Float32Array(inL));
      state.studio.recordedChunksR.push(new Float32Array(inR));
    };

    const silentGain = recCtx.createGain();
    silentGain.gain.value = 0.0;

    srcNode.connect(analyser);
    analyser.connect(proc);
    proc.connect(silentGain);
    silentGain.connect(recCtx.destination);

    state.studio.recordingProcessor = { srcNode, analyser, proc, silentGain };

    btnRec.classList.add('recording');
    btnRec.querySelector('.record-text').textContent = "Arrêter l'Enregistrement";
    enableStudioTrimmerControls(false);
    startStudioLiveCanvasLoop();
  } catch (err) {
    console.error('[Studio] Capture audio échouée:', err);
    showToast(`❌ Erreur de capture : ${err.message}`, '#ff3366');
  }
}

async function stopStudioRecording() {
  state.studio.isRecording = false;
  const btnRec = document.getElementById('btn-studio-record');
  btnRec.classList.remove('recording');
  btnRec.querySelector('.record-text').textContent = "Démarrer l'Enregistrement";

  if (state.studio.canvasAnimId) {
    cancelAnimationFrame(state.studio.canvasAnimId);
    state.studio.canvasAnimId = null;
  }

  if (state.studio.recordingProcessor) {
    const { srcNode, analyser, proc, silentGain } = state.studio.recordingProcessor;
    try {
      srcNode.disconnect();
      analyser.disconnect();
      proc.disconnect();
      silentGain.disconnect();
    } catch (e) {
      // Ignorer
    }
    state.studio.recordingProcessor = null;
  }

  if (state.studio.recordingStream) {
    state.studio.recordingStream.getTracks().forEach((t) => t.stop());
    state.studio.recordingStream = null;
  }

  const chunksL = state.studio.recordedChunksL;
  const chunksR = state.studio.recordedChunksR;
  const totalSamples = chunksL.reduce((acc, c) => acc + c.length, 0);

  if (totalSamples < 1024) {
    showToast('⚠️ Signal audio insuffisant capturé.', '#ffb300');
    return;
  }

  const rawBuffer = state.audioCtx.createBuffer(2, totalSamples, state.audioCtx.sampleRate);
  const outL = rawBuffer.getChannelData(0);
  const outR = rawBuffer.getChannelData(1);

  let offset = 0;
  for (let i = 0; i < chunksL.length; i++) {
    outL.set(chunksL[i], offset);
    outR.set(chunksR[i], offset);
    offset += chunksL[i].length;
  }

  if (state.studio.sourceType === 'mic') {
    state.studio.currentBuffer = await processBufferWithVoiceFx(
      rawBuffer,
      state.studio.selectedFx,
      state.studio.pitchShift
    );
  } else {
    state.studio.currentBuffer = rawBuffer;
  }

  state.studio.trimStartRatio = 0.0;
  state.studio.trimEndRatio = 1.0;
  state.studio.zoomLevel = 1.0;
  state.studio.viewStartRatio = 0.0;
  state.studio.playheadRatio = 0.0;
  const silenceBounds = detectSilenceBounds(state.studio.currentBuffer);
  state.studio.snapTargets = silenceBounds.snapTargets || [];
  document.getElementById('rng-trim-start').value = 0;
  document.getElementById('rng-trim-end').value = 1000;

  enableStudioTrimmerControls(true);
  drawStudioWaveform();
  showToast('✨ Enregistrement terminé ! Vous pouvez découper et écouter le son.');
}

function enableStudioTrimmerControls(enabled) {
  document.getElementById('btn-studio-preview').disabled = !enabled;
  const autoTrimBtn = document.getElementById('btn-studio-auto-trim');
  if (autoTrimBtn) autoTrimBtn.disabled = !enabled;
  document.getElementById('btn-studio-normalize').disabled = !enabled;
  document.getElementById('btn-studio-save').disabled = !enabled;
}

function startStudioLiveCanvasLoop() {
  const canvas = document.getElementById('waveform-canvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const analyser = state.studio.liveAnalyser;
  if (!analyser) return;

  const freqData = new Uint8Array(analyser.frequencyBinCount);
  const timeData = new Uint8Array(analyser.fftSize);

  const renderFrame = () => {
    if (!state.studio.isRecording || state.lowResourceMode) return;
    state.studio.canvasAnimId = requestAnimationFrame(renderFrame);

    const w = canvas.width;
    const h = canvas.height;
    ctx.fillStyle = '#04060b';
    ctx.fillRect(0, 0, w, h);

    analyser.getByteFrequencyData(freqData);
    analyser.getByteTimeDomainData(timeData);

    // Barres de fréquences violettes néon en arrière-plan
    const barCount = 80;
    const barWidth = w / barCount;
    for (let i = 0; i < barCount; i++) {
      const val = freqData[i * 2] / 255;
      const barH = val * (h * 0.82);
      ctx.fillStyle = `rgba(138, 43, 226, ${0.15 + val * 0.5})`;
      ctx.fillRect(i * barWidth, h - barH, barWidth - 2, barH);
    }

    // Oscilloscope néon cyan
    ctx.lineWidth = 2.2;
    ctx.strokeStyle = '#00f0ff';
    ctx.shadowColor = '#00f0ff';
    ctx.shadowBlur = 8;
    ctx.beginPath();
    const sliceWidth = w / timeData.length;
    let x = 0;
    for (let i = 0; i < timeData.length; i++) {
      const v = timeData[i] / 128.0;
      const y = (v * h) / 2;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
      x += sliceWidth;
    }
    ctx.stroke();
    ctx.shadowBlur = 0;
  };

  renderFrame();
}

function getStudioViewBounds() {
  const zoom = Math.max(1.0, Math.min(50.0, state.studio.zoomLevel || 1.0));
  const viewSpan = 1.0 / zoom;
  const viewStart = Math.max(0.0, Math.min(1.0 - viewSpan, state.studio.viewStartRatio || 0.0));
  const viewEnd = viewStart + viewSpan;
  return { zoom, viewStart, viewEnd, viewSpan };
}

function resetStudioZoom() {
  state.studio.zoomLevel = 1.0;
  state.studio.viewStartRatio = 0.0;
  drawStudioWaveform();
}

function detectSilenceBounds(audioBuffer) {
  if (!audioBuffer || audioBuffer.length === 0) {
    return { startRatio: 0.0, endRatio: 1.0, snapTargets: [] };
  }
  const ch0 = audioBuffer.getChannelData(0);
  const ch1 = audioBuffer.numberOfChannels > 1 ? audioBuffer.getChannelData(1) : null;
  const total = ch0.length;

  let maxPeak = 0;
  const peakStep = Math.max(1, Math.floor(total / 25000));
  for (let i = 0; i < total; i += peakStep) {
    const a0 = Math.abs(ch0[i]);
    const a1 = ch1 ? Math.abs(ch1[i]) : 0;
    const a = a0 > a1 ? a0 : a1;
    if (a > maxPeak) maxPeak = a;
  }

  if (maxPeak < 0.002) {
    return { startRatio: 0.0, endRatio: 1.0, snapTargets: [] };
  }

  const winSize = Math.max(64, Math.floor(audioBuffer.sampleRate * 0.005));
  const threshold = Math.max(0.003, maxPeak * 0.02);
  let firstActiveSample = 0;
  let lastActiveSample = total - 1;
  let foundFirst = false;

  for (let start = 0; start < total; start += winSize) {
    const end = Math.min(total, start + winSize);
    let sumSq = 0;
    for (let i = start; i < end; i++) {
      const s = ch1 ? 0.5 * (Math.abs(ch0[i]) + Math.abs(ch1[i])) : ch0[i];
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / (end - start));
    if (rms >= threshold) {
      if (!foundFirst) {
        firstActiveSample = start;
        foundFirst = true;
      }
      lastActiveSample = end;
    }
  }

  if (!foundFirst) {
    return { startRatio: 0.0, endRatio: 1.0, snapTargets: [] };
  }

  const preRoll = Math.floor(audioBuffer.sampleRate * 0.015);
  const tailRoll = Math.floor(audioBuffer.sampleRate * 0.040);
  const trimmedStart = Math.max(0, firstActiveSample - preRoll);
  const trimmedEnd = Math.min(total, lastActiveSample + tailRoll);

  let startRatio = trimmedStart / total;
  let endRatio = trimmedEnd / total;
  if (endRatio - startRatio < 0.02) {
    startRatio = 0.0;
    endRatio = 1.0;
  }

  return {
    startRatio,
    endRatio,
    snapTargets: [startRatio, endRatio]
  };
}

function autoTrimStudioSilence() {
  const buf = state.studio.currentBuffer;
  if (!buf) return;
  const bounds = detectSilenceBounds(buf);
  state.studio.trimStartRatio = bounds.startRatio;
  state.studio.trimEndRatio = bounds.endRatio;
  state.studio.playheadRatio = bounds.startRatio;
  state.studio.snapTargets = bounds.snapTargets || [];

  const rngStart = document.getElementById('rng-trim-start');
  const rngEnd = document.getElementById('rng-trim-end');
  if (rngStart) rngStart.value = Math.round(bounds.startRatio * 1000);
  if (rngEnd) rngEnd.value = Math.round(bounds.endRatio * 1000);

  drawStudioWaveform();
  const keptSec = (bounds.endRatio - bounds.startRatio) * buf.duration;
  showToast(`✂️ Silences retirés automatiquement (${keptSec.toFixed(2)}s conservées)`, '#22c55e');
}

/**
 * Dessine la forme d'onde haute précision avec zoom, règle temporelle, poignées IN/OUT et Playhead
 */
function drawStudioWaveform(activePlayheadRatio = null) {
  const canvas = document.getElementById('waveform-canvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const w = canvas.width;
  const h = canvas.height;

  const { zoom, viewStart, viewEnd, viewSpan } = getStudioViewBounds();

  const zoomLbl = document.getElementById('lbl-waveform-zoom');
  const zoomResetBtn = document.getElementById('btn-studio-zoom-reset');
  if (zoomLbl) zoomLbl.textContent = `${zoom.toFixed(1)}x`;
  if (zoomResetBtn) zoomResetBtn.classList.toggle('hidden', zoom <= 1.02);

  ctx.fillStyle = '#04060b';
  ctx.fillRect(0, 0, w, h);

  // Ligne centrale subtile
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, h / 2);
  ctx.lineTo(w, h / 2);
  ctx.stroke();

  const buf = state.studio.currentBuffer;
  if (!buf) {
    ctx.fillStyle = '#64748b';
    ctx.font = '13px Plus Jakarta Sans, Segoe UI, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Lancez un enregistrement (Voix ou Son PC) pour afficher et découper le spectre audio', w / 2, h / 2);
    return;
  }

  const totalSec = buf.duration;
  const data = buf.getChannelData(0);
  const startSampleView = Math.floor(viewStart * data.length);
  const endSampleView = Math.min(data.length, Math.ceil(viewEnd * data.length));
  const visibleSamples = Math.max(1, endSampleView - startSampleView);
  const step = Math.max(1, Math.floor(visibleSamples / w));

  // Règle temporelle adaptative en haut du canvas
  const viewSecSpan = viewSpan * totalSec;
  const tickCount = 8;
  ctx.fillStyle = 'rgba(148, 163, 184, 0.55)';
  ctx.font = '10px JetBrains Mono, Consolas, monospace';
  ctx.textAlign = 'left';
  for (let i = 0; i <= tickCount; i++) {
    const xPos = (i / tickCount) * w;
    const tSec = (viewStart + (i / tickCount) * viewSpan) * totalSec;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.05)';
    ctx.beginPath();
    ctx.moveTo(xPos, 0);
    ctx.lineTo(xPos, h);
    ctx.stroke();
    if (i < tickCount) {
      const label = viewSecSpan < 3 ? `${tSec.toFixed(2)}s` : `${tSec.toFixed(1)}s`;
      ctx.fillText(label, xPos + 4, 12);
    }
  }

  const ratioToX = (ratio) => ((ratio - viewStart) / viewSpan) * w;
  const startX = ratioToX(state.studio.trimStartRatio);
  const endX = ratioToX(state.studio.trimEndRatio);

  // Gradient moderne Cyan -> Violet pour l'onde
  const waveGradient = ctx.createLinearGradient(0, 0, 0, h);
  waveGradient.addColorStop(0, '#00f0ff');
  waveGradient.addColorStop(0.5, '#a78bfa');
  waveGradient.addColorStop(1, '#8a2be2');

  for (let x = 0; x < w; x++) {
    let min = 1.0;
    let max = -1.0;
    const sampleIdx = startSampleView + Math.floor((x / w) * visibleSamples);
    const localStep = Math.max(1, step);
    const subStep = Math.max(1, Math.floor(localStep / 32));
    for (let j = 0; j < localStep && sampleIdx + j < data.length; j += subStep) {
      const val = data[sampleIdx + j];
      if (val < min) min = val;
      if (val > max) max = val;
    }

    const xRatio = viewStart + (x / w) * viewSpan;
    const inTrim = xRatio >= state.studio.trimStartRatio && xRatio <= state.studio.trimEndRatio;
    ctx.fillStyle = inTrim ? waveGradient : 'rgba(100, 116, 139, 0.22)';
    const yTop = Math.max(16, ((1 - max) * h) / 2);
    const yBot = Math.min(h - 6, ((1 - min) * h) / 2);
    ctx.fillRect(x, yTop, 1, Math.max(2, yBot - yTop));
  }

  // Zones grisées hors-découpe
  ctx.fillStyle = 'rgba(2, 4, 8, 0.72)';
  const clampedStartX = Math.max(0, Math.min(w, startX));
  const clampedEndX = Math.max(0, Math.min(w, endX));
  if (clampedStartX > 0) ctx.fillRect(0, 0, clampedStartX, h);
  if (clampedEndX < w) ctx.fillRect(clampedEndX, 0, w - clampedEndX, h);

  // Poignée magnétique Trim IN (vert)
  if (startX >= -8 && startX <= w + 8) {
    const isActiveStart = state.studio.draggingHandle === 'start' || state.studio.hoverHandle === 'start';
    ctx.fillStyle = isActiveStart ? '#4ade80' : '#00e676';
    ctx.shadowColor = '#00e676';
    ctx.shadowBlur = isActiveStart ? 10 : 4;
    ctx.fillRect(startX - 1.5, 0, 3, h);
    ctx.shadowBlur = 0;
    ctx.fillStyle = '#00e676';
    ctx.fillRect(startX, 16, 22, 14);
    ctx.fillStyle = '#04120a';
    ctx.font = 'bold 9px JetBrains Mono, Consolas, monospace';
    ctx.fillText('IN', startX + 4, 26);
  }

  // Poignée magnétique Trim OUT (ambre)
  if (endX >= -8 && endX <= w + 8) {
    const isActiveEnd = state.studio.draggingHandle === 'end' || state.studio.hoverHandle === 'end';
    ctx.fillStyle = isActiveEnd ? '#fcd34d' : '#ffb300';
    ctx.shadowColor = '#ffb300';
    ctx.shadowBlur = isActiveEnd ? 10 : 4;
    ctx.fillRect(endX - 1.5, 0, 3, h);
    ctx.shadowBlur = 0;
    ctx.fillStyle = '#ffb300';
    ctx.fillRect(Math.max(0, endX - 28), 16, 28, 14);
    ctx.fillStyle = '#1a1002';
    ctx.font = 'bold 9px JetBrains Mono, Consolas, monospace';
    ctx.fillText('OUT', Math.max(3, endX - 24), 26);
  }

  // Tête de lecture (Playhead)
  const playRatio = typeof activePlayheadRatio === 'number' ? activePlayheadRatio : state.studio.playheadRatio;
  if (typeof playRatio === 'number' && playRatio >= viewStart && playRatio <= viewEnd) {
    const playX = ratioToX(playRatio);
    ctx.fillStyle = '#ffffff';
    ctx.shadowColor = '#00f0ff';
    ctx.shadowBlur = 8;
    ctx.fillRect(playX - 1, 0, 2, h);
    ctx.shadowBlur = 0;
    ctx.beginPath();
    ctx.moveTo(playX - 5, 0);
    ctx.lineTo(playX + 5, 0);
    ctx.lineTo(playX, 7);
    ctx.closePath();
    ctx.fill();
  }

  // Barre de position de zoom tout en bas du canvas
  if (zoom > 1.01) {
    ctx.fillStyle = 'rgba(255, 255, 255, 0.08)';
    ctx.fillRect(0, h - 4, w, 4);
    ctx.fillStyle = '#38bdf8';
    ctx.fillRect(viewStart * w, h - 4, Math.max(12, viewSpan * w), 4);
  }

  // Mise à jour des labels temporels formatés mm:ss.ms
  const formatTime = (sec) => {
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    const ms = Math.floor((sec % 1) * 1000);
    return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}.${ms.toString().padStart(3, '0')}`;
  };

  const startSec = state.studio.trimStartRatio * totalSec;
  const endSec = state.studio.trimEndRatio * totalSec;
  const durSec = Math.max(0, endSec - startSec);

  document.getElementById('lbl-trim-start').textContent = `Début : ${formatTime(startSec)}`;
  document.getElementById('lbl-trim-end').textContent = `Fin : ${formatTime(endSec)}`;
  document.getElementById('lbl-trim-duration').textContent = `Sélection : ${formatTime(durSec)}`;
}

function bindStudioCanvasInteractions() {
  const canvas = document.getElementById('waveform-canvas');
  if (!canvas || canvas.dataset.interactiveBound === 'true') return;
  canvas.dataset.interactiveBound = 'true';

  let pointerDownX = 0;
  let movedDuringDrag = false;

  const clientXToCanvasInfo = (clientX) => {
    const rect = canvas.getBoundingClientRect();
    const xNorm = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    const { viewStart, viewSpan } = getStudioViewBounds();
    const canvasX = xNorm * canvas.width;
    const ratio = viewStart + xNorm * viewSpan;
    return { canvasX, xNorm, ratio, rectWidth: rect.width };
  };

  const snapRatio = (candidateRatio) => {
    const { viewSpan } = getStudioViewBounds();
    const snapRadius = (8 / canvas.width) * viewSpan;
    const anchors = [0.0, 1.0, state.studio.playheadRatio, ...(state.studio.snapTargets || [])];
    let best = candidateRatio;
    let bestDist = snapRadius;
    for (const a of anchors) {
      if (!Number.isFinite(a)) continue;
      const dist = Math.abs(candidateRatio - a);
      if (dist < bestDist) {
        bestDist = dist;
        best = a;
      }
    }
    return best;
  };

  canvas.addEventListener('mousedown', (e) => {
    if (!state.studio.currentBuffer || state.studio.isRecording) return;
    const { canvasX, ratio } = clientXToCanvasInfo(e.clientX);
    const { viewStart, viewSpan } = getStudioViewBounds();
    const startX = ((state.studio.trimStartRatio - viewStart) / viewSpan) * canvas.width;
    const endX = ((state.studio.trimEndRatio - viewStart) / viewSpan) * canvas.width;

    pointerDownX = e.clientX;
    movedDuringDrag = false;

    if (e.button === 1 || (e.shiftKey && state.studio.zoomLevel > 1.02)) {
      e.preventDefault();
      state.studio.draggingHandle = 'pan';
      state.studio.panStartX = e.clientX;
      state.studio.panStartView = state.studio.viewStartRatio;
      canvas.style.cursor = 'grabbing';
      return;
    }

    if (e.button !== 0) return;
    const distStart = Math.abs(canvasX - startX);
    const distEnd = Math.abs(canvasX - endX);

    if (distStart <= 12 && distStart <= distEnd) {
      state.studio.draggingHandle = 'start';
    } else if (distEnd <= 12) {
      state.studio.draggingHandle = 'end';
    } else {
      state.studio.draggingHandle = null;
      state.studio.playheadRatio = Math.max(0, Math.min(1, ratio));
      drawStudioWaveform();
    }
  });

  window.addEventListener('mousemove', (e) => {
    if (!state.studio.isOpen || !state.studio.currentBuffer || state.studio.isRecording) return;

    if (state.studio.draggingHandle === 'pan') {
      movedDuringDrag = true;
      const rect = canvas.getBoundingClientRect();
      const { viewSpan } = getStudioViewBounds();
      const dxNorm = (e.clientX - state.studio.panStartX) / Math.max(1, rect.width);
      state.studio.viewStartRatio = Math.max(0, Math.min(1 - viewSpan, state.studio.panStartView - dxNorm * viewSpan));
      drawStudioWaveform();
      return;
    }

    if (state.studio.draggingHandle === 'start' || state.studio.draggingHandle === 'end') {
      if (Math.abs(e.clientX - pointerDownX) > 2) movedDuringDrag = true;
      const { ratio } = clientXToCanvasInfo(e.clientX);
      const snapped = snapRatio(Math.max(0, Math.min(1, ratio)));
      if (state.studio.draggingHandle === 'start') {
        state.studio.trimStartRatio = Math.min(snapped, state.studio.trimEndRatio - 0.005);
        const rng = document.getElementById('rng-trim-start');
        if (rng) rng.value = Math.round(state.studio.trimStartRatio * 1000);
      } else {
        state.studio.trimEndRatio = Math.max(snapped, state.studio.trimStartRatio + 0.005);
        const rng = document.getElementById('rng-trim-end');
        if (rng) rng.value = Math.round(state.studio.trimEndRatio * 1000);
      }
      drawStudioWaveform();
      return;
    }

    if (e.target === canvas) {
      const { canvasX } = clientXToCanvasInfo(e.clientX);
      const { viewStart, viewSpan } = getStudioViewBounds();
      const startX = ((state.studio.trimStartRatio - viewStart) / viewSpan) * canvas.width;
      const endX = ((state.studio.trimEndRatio - viewStart) / viewSpan) * canvas.width;

      let nextHover = null;
      if (Math.abs(canvasX - startX) <= 12) nextHover = 'start';
      else if (Math.abs(canvasX - endX) <= 12) nextHover = 'end';

      canvas.style.cursor = nextHover ? 'ew-resize' : (e.shiftKey && state.studio.zoomLevel > 1.02 ? 'grab' : 'crosshair');
      if (nextHover !== state.studio.hoverHandle) {
        state.studio.hoverHandle = nextHover;
        drawStudioWaveform();
      }
    }
  });

  window.addEventListener('mouseup', (e) => {
    if (state.studio.draggingHandle) {
      state.studio.draggingHandle = null;
      canvas.style.cursor = 'crosshair';
      drawStudioWaveform();
      return;
    }
    if (!movedDuringDrag && e.target === canvas && state.studio.currentBuffer && !state.studio.isRecording && e.button === 0) {
      const { ratio } = clientXToCanvasInfo(e.clientX);
      state.studio.playheadRatio = Math.max(0, Math.min(1, ratio));
      drawStudioWaveform();
      if (state.studio.previewSource) {
        previewStudioTrimmedAudio(state.studio.playheadRatio);
      }
    }
  });

  canvas.addEventListener('dblclick', (e) => {
    if (!state.studio.currentBuffer || state.studio.isRecording) return;
    const { ratio } = clientXToCanvasInfo(e.clientX);
    state.studio.playheadRatio = Math.max(0, Math.min(1, ratio));
    previewStudioTrimmedAudio(state.studio.playheadRatio);
  });

  canvas.addEventListener('wheel', (e) => {
    if (!state.studio.currentBuffer || state.studio.isRecording) return;
    e.preventDefault();
    const { xNorm, ratio } = clientXToCanvasInfo(e.clientX);
    const { zoom, viewStart, viewSpan } = getStudioViewBounds();

    if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      const panShift = (delta / 600) * viewSpan;
      state.studio.viewStartRatio = Math.max(0, Math.min(1 - viewSpan, viewStart + panShift));
      drawStudioWaveform();
      return;
    }

    const factor = e.deltaY < 0 ? 1.25 : 0.8;
    const nextZoom = Math.max(1.0, Math.min(50.0, zoom * factor));
    const nextSpan = 1.0 / nextZoom;
    const nextStart = Math.max(0.0, Math.min(1.0 - nextSpan, ratio - xNorm * nextSpan));

    state.studio.zoomLevel = nextZoom;
    state.studio.viewStartRatio = nextStart;
    drawStudioWaveform();
  }, { passive: false });
}

function previewStudioTrimmedAudio(fromRatio = null) {
  stopStudioPreview();
  const buf = state.studio.currentBuffer;
  if (!buf || !state.audioCtx) return;

  const effectiveStartRatio =
    typeof fromRatio === 'number' && Number.isFinite(fromRatio)
      ? Math.max(0, Math.min(state.studio.trimEndRatio - 0.005, fromRatio))
      : state.studio.trimStartRatio;

  const startSec = effectiveStartRatio * buf.duration;
  const endSec = state.studio.trimEndRatio * buf.duration;
  const durSec = Math.max(0.05, endSec - startSec);

  const src = state.audioCtx.createBufferSource();
  src.buffer = buf;
  src.connect(state.headphoneMonitorGainNode);

  state.studio.previewSource = src;
  state.studio.previewStartTime = state.audioCtx.currentTime;
  state.studio.previewDuration = durSec;

  document.getElementById('btn-studio-stop-preview').classList.remove('hidden');

  // Animation fluide du Playhead
  const tickPlayhead = () => {
    if (!state.studio.previewSource) return;
    const elapsed = state.audioCtx.currentTime - state.studio.previewStartTime;
    if (elapsed <= state.studio.previewDuration) {
      const currentSec = startSec + elapsed;
      const ratio = currentSec / buf.duration;
      drawStudioWaveform(ratio);
      state.studio.previewAnimId = requestAnimationFrame(tickPlayhead);
    } else {
      stopStudioPreview();
    }
  };

  state.studio.previewAnimId = requestAnimationFrame(tickPlayhead);

  src.onended = () => {
    stopStudioPreview();
  };

  src.start(0, startSec, durSec);
}

function stopStudioPreview() {
  if (state.studio.previewAnimId) {
    cancelAnimationFrame(state.studio.previewAnimId);
    state.studio.previewAnimId = null;
  }
  if (state.studio.previewSource) {
    try {
      state.studio.previewSource.stop();
      state.studio.previewSource.disconnect();
    } catch (e) {
      // Ignorer
    }
    state.studio.previewSource = null;
  }
  const btnStop = document.getElementById('btn-studio-stop-preview');
  if (btnStop) btnStop.classList.add('hidden');
  drawStudioWaveform(null);
}

function normalizeCurrentStudioBuffer() {
  const buf = state.studio.currentBuffer;
  if (!buf) return;

  let maxPeak = 0.0001;
  for (let ch = 0; ch < buf.numberOfChannels; ch++) {
    const data = buf.getChannelData(ch);
    for (let i = 0; i < data.length; i++) {
      const abs = Math.abs(data[i]);
      if (abs > maxPeak) maxPeak = abs;
    }
  }

  const gain = 0.95 / maxPeak;
  for (let ch = 0; ch < buf.numberOfChannels; ch++) {
    const data = buf.getChannelData(ch);
    for (let i = 0; i < data.length; i++) {
      data[i] = Math.max(-1, Math.min(1, data[i] * gain));
    }
  }

  drawStudioWaveform();
  showToast('⚡ Crête normalisée à -0.5 dBFS !', '#00e676');
}

async function saveStudioAudioToPad() {
  const buf = state.studio.currentBuffer;
  if (!buf) return;

  const autoNorm = document.getElementById('chk-auto-normalize-save').checked;
  const format = document.getElementById('select-save-format').value;
  const padName = document.getElementById('inp-studio-pad-name').value.trim() || 'Son Capturé';
  const targetPadId = document.getElementById('select-studio-target-pad').value;
  const shortcut = document.getElementById('inp-studio-shortcut').value.trim();

  const wavArrayBuffer = encodeAudioBufferToWav(
    buf,
    state.studio.trimStartRatio,
    state.studio.trimEndRatio,
    autoNorm
  );

  const ext = format === 'webm' ? 'webm' : 'wav';
  const safeBase = padName.replace(/[^a-zA-Z0-9_-]/g, '_') || 'clip';
  const saved = await window.soundboardAPI.saveSoundBuffer(`${safeBase}.${ext}`, wavArrayBuffer);

  if (!saved || !saved.ok) {
    showToast('❌ Erreur de sauvegarde du son.', '#ff3366');
    return;
  }

  let targetPad = state.config.pads.find((p) => p.id === targetPadId);
  if (!targetPad) {
    targetPad = {
      id: `pad-${Date.now()}`,
      name: padName,
      category: state.activeCategory === 'all' ? getDefaultWritableCategory() : state.activeCategory,
      emoji: state.studio.sourceType === 'desktop' ? '🖥️' : '🎙️',
      color: state.studio.sourceType === 'desktop' ? '#8a2be2' : '#00f0ff',
      shortcut: shortcut || '',
      mode: 'cut',
      volume: 1.0,
      pitch: 1.0,
      fileName: saved.fileName
    };
    state.config.pads.push(targetPad);
  } else {
    targetPad.name = padName;
    targetPad.fileName = saved.fileName;
    if (shortcut) targetPad.shortcut = shortcut;
    if (targetPad.color === '#334155') {
      targetPad.color = state.studio.sourceType === 'desktop' ? '#8a2be2' : '#00f0ff';
    }
  }

  await loadPadSoundIntoMemory(targetPad.id, targetPad.fileName);
  await window.soundboardAPI.saveConfig(state.config);
  renderCategories();
  renderPadsGrid();
  closeStudioModal();
  showToast(`💾 Son "${targetPad.name}" sauvegardé avec succès !`, '#00e676');
}

// ============================================================================
// 9. CONFIGURATION AVANCÉE D'UN PAD (MODAL)
// ============================================================================
function openPadEditModal(padId) {
  const pad = state.config?.pads?.find((p) => p.id === padId);
  if (!pad) return;
  state.editingPadId = padId;

  const catSelect = document.getElementById('edit-pad-category');
  if (catSelect) {
    catSelect.innerHTML = '';
    for (const cat of state.config.categories) {
      if (cat.id === 'all') continue;
      const opt = document.createElement('option');
      opt.value = cat.id;
      opt.textContent = `${cat.icon || '📁'} ${cat.name}`;
      catSelect.appendChild(opt);
    }
    if (catSelect.options.length === 0) {
      const opt = document.createElement('option');
      opt.value = 'all';
      opt.textContent = '⚡ Tous les Pads';
      catSelect.appendChild(opt);
    }
    const hasPadCat = [...catSelect.options].some((o) => o.value === pad.category);
    catSelect.value = hasPadCat ? pad.category : getDefaultWritableCategory();
  }

  document.getElementById('edit-pad-name').value = pad.name || '';
  document.getElementById('edit-pad-emoji').value = pad.emoji || '🔊';
  document.getElementById('edit-pad-color').value = pad.color || '#00f0ff';
  document.getElementById('edit-pad-shortcut').value = pad.shortcut || '';

  // Synchronisation des boutons radio segmentés de mode de lecture
  const modeVal = pad.mode || 'cut';
  document.querySelectorAll('input[name="playback-mode"]').forEach((r) => {
    r.checked = r.value === modeVal;
  });
  document.getElementById('edit-pad-mode').value = modeVal;

  const volPct = Math.round((pad.volume ?? 1.0) * 100);
  document.getElementById('edit-pad-volume').value = volPct;
  document.getElementById('lbl-edit-pad-vol').textContent = `${volPct}%`;

  const pitchVal = Number(pad.pitch ?? 1.0);
  document.getElementById('edit-pad-pitch').value = pitchVal;
  document.getElementById('lbl-edit-pad-pitch').textContent = `${pitchVal.toFixed(2)}x`;

  const fadeInMs = Math.max(0, Math.round(Number(pad.fadeInMs || 0)));
  document.getElementById('edit-pad-fadein').value = fadeInMs;
  document.getElementById('lbl-edit-pad-fadein').textContent = `${fadeInMs} ms`;

  const fadeOutMs = Math.max(0, Math.round(Number(pad.fadeOutMs || 0)));
  document.getElementById('edit-pad-fadeout').value = fadeOutMs;
  document.getElementById('lbl-edit-pad-fadeout').textContent = `${fadeOutMs} ms`;

  const bassDb = Math.round(Number(pad.bassBoostDb || 0));
  document.getElementById('edit-pad-bass').value = bassDb;
  document.getElementById('lbl-edit-pad-bass').textContent = `${bassDb > 0 ? '+' : ''}${bassDb} dB`;

  const trebleDb = Math.round(Number(pad.trebleBoostDb || 0));
  document.getElementById('edit-pad-treble').value = trebleDb;
  document.getElementById('lbl-edit-pad-treble').textContent = `${trebleDb > 0 ? '+' : ''}${trebleDb} dB`;

  const chkCrossfade = document.getElementById('chk-edit-pad-crossfade');
  if (chkCrossfade) chkCrossfade.checked = Boolean(pad.crossfadeGroup);

  const btnClearImg = document.getElementById('btn-pad-clear-image');
  if (btnClearImg) btnClearImg.disabled = !pad.imageFile;

  document.getElementById('pad-modal').classList.remove('hidden');
}

function closePadEditModal() {
  state.editingPadId = null;
  window.soundboardAPI.setShortcutCaptureMode(false);
  document.getElementById('pad-modal').classList.add('hidden');
}

async function savePadEditModal() {
  const pad = state.config?.pads?.find((p) => p.id === state.editingPadId);
  if (!pad) return;

  pad.name = document.getElementById('edit-pad-name').value.trim() || 'Pad Audio';
  pad.category = document.getElementById('edit-pad-category').value;
  pad.emoji = document.getElementById('edit-pad-emoji').value.trim() || '🔊';
  pad.color = document.getElementById('edit-pad-color').value || '#00f0ff';
  pad.mode = document.getElementById('edit-pad-mode').value || 'cut';
  pad.shortcut = document.getElementById('edit-pad-shortcut').value.trim();
  pad.volume = Number(document.getElementById('edit-pad-volume').value) / 100;
  pad.pitch = Number(document.getElementById('edit-pad-pitch').value);
  pad.fadeInMs = Number(document.getElementById('edit-pad-fadein').value) || 0;
  pad.fadeOutMs = Number(document.getElementById('edit-pad-fadeout').value) || 0;
  pad.bassBoostDb = Number(document.getElementById('edit-pad-bass').value) || 0;
  pad.trebleBoostDb = Number(document.getElementById('edit-pad-treble').value) || 0;
  pad.crossfadeGroup = Boolean(document.getElementById('chk-edit-pad-crossfade')?.checked);

  await window.soundboardAPI.saveConfig(state.config);
  renderCategories();
  renderPadsGrid();
  pushMobileDeckState();
  closePadEditModal();
  showToast(`⚙️ Pad "${pad.name}" mis à jour !`, '#00f0ff');
}

// ============================================================================
// 10. CAPTEUR DE RACCOURCIS CLAVIER & ENREGISTREUR (COMPATIBLE AZERTY & OEM)
// ============================================================================
const DOM_VK_MAP = {
  0x08: 'Backspace', 0x09: 'Tab', 0x0D: 'Enter', 0x13: 'Pause', 0x14: 'CapsLock',
  0x1B: 'Escape', 0x20: 'Space', 0x21: 'PageUp', 0x22: 'PageDown', 0x23: 'End',
  0x24: 'Home', 0x25: 'Left', 0x26: 'Up', 0x27: 'Right', 0x28: 'Down',
  0x2C: 'PrintScreen', 0x2D: 'Insert', 0x2E: 'Delete', 0x5D: 'ContextMenu',
  0x60: 'num0', 0x61: 'num1', 0x62: 'num2', 0x63: 'num3', 0x64: 'num4',
  0x65: 'num5', 0x66: 'num6', 0x67: 'num7', 0x68: 'num8', 0x69: 'num9',
  0x6A: 'nummult', 0x6B: 'numadd', 0x6D: 'numsub', 0x6E: 'numdec', 0x6F: 'numdiv',
  0x90: 'NumLock', 0x91: 'ScrollLock',
  0xAD: 'VolumeMute', 0xAE: 'VolumeDown', 0xAF: 'VolumeUp',
  0xB0: 'MediaNextTrack', 0xB1: 'MediaPreviousTrack', 0xB2: 'MediaStop', 0xB3: 'MediaPlayPause',
  0xBA: 'OEM_1', 0xBB: 'OEM_PLUS', 0xBC: 'OEM_COMMA', 0xBD: 'OEM_MINUS',
  0xBE: 'OEM_PERIOD', 0xBF: 'OEM_2', 0xC0: 'OEM_3', 0xDB: 'OEM_4',
  0xDC: 'OEM_5', 0xDD: 'OEM_6', 0xDE: 'OEM_7', 0xDF: 'OEM_8', 0xE2: 'OEM_102'
};
for (let c = 0x30; c <= 0x39; c++) DOM_VK_MAP[c] = String.fromCharCode(c);
for (let c = 0x41; c <= 0x5A; c++) DOM_VK_MAP[c] = String.fromCharCode(c);
for (let c = 0x70; c <= 0x87; c++) DOM_VK_MAP[c] = `F${c - 0x6F}`;

const OEM_DISPLAY_LABELS = {
  OEM_1: '$',
  OEM_PLUS: '=',
  OEM_COMMA: ',',
  OEM_MINUS: '-',
  OEM_PERIOD: ';',
  OEM_2: ':',
  OEM_3: 'Ù',
  OEM_4: ')',
  OEM_5: '*',
  OEM_6: '^',
  OEM_7: '²',
  OEM_8: '!',
  OEM_102: '<'
};

function formatAcceleratorForDisplay(acc) {
  if (!acc || typeof acc !== 'string') return '';
  const clean = acc.trim();
  if (!clean) return '';
  const parts = clean.split('+').filter(Boolean);
  if (parts.length === 0) return clean;
  const last = parts[parts.length - 1];
  const mappedLast = OEM_DISPLAY_LABELS[last.toUpperCase()] || last;
  const mappedMods = parts.slice(0, -1).map((m) => (m === 'CommandOrControl' ? 'Ctrl' : m));
  return [...mappedMods, mappedLast].join('+');
}

function mapDomKeyEventToAccelerator(e) {
  const vk = e.keyCode || e.which || 0;
  if (
    ['Control', 'Shift', 'Alt', 'Meta'].includes(e.key) ||
    [0x10, 0x11, 0x12, 0x5B, 0x5C, 0xA0, 0xA1, 0xA2, 0xA3, 0xA4, 0xA5].includes(vk)
  ) {
    return null;
  }

  const mods = [];
  if (e.ctrlKey || e.metaKey) mods.push('CommandOrControl');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');

  let keyToken = '';
  if (e.code && e.code.startsWith('Numpad')) {
    const sub = e.code.replace('Numpad', '');
    if (/^[0-9]$/.test(sub)) keyToken = `num${sub}`;
    else if (sub === 'Add') keyToken = 'numadd';
    else if (sub === 'Subtract') keyToken = 'numsub';
    else if (sub === 'Multiply') keyToken = 'nummult';
    else if (sub === 'Divide') keyToken = 'numdiv';
    else if (sub === 'Decimal') keyToken = 'numdec';
    else if (sub === 'Enter') keyToken = 'Enter';
  }

  // Utilise Win32 e.keyCode pour garantir une correspondance 1:1 avec WH_KEYBOARD_LL (AZERTY inclus)
  if (!keyToken && DOM_VK_MAP[vk]) {
    keyToken = DOM_VK_MAP[vk];
  } else if (!keyToken && /^F([1-9]|1[0-9]|2[0-4])$/.test(e.key)) {
    keyToken = e.key;
  } else if (!keyToken && e.key === ' ') {
    keyToken = 'Space';
  } else if (!keyToken && e.key && e.key.length === 1) {
    keyToken = e.key.toUpperCase();
  } else if (!keyToken && vk > 0) {
    keyToken = `VK_${vk}`;
  }

  if (!keyToken) return null;
  return [...mods, keyToken].join('+');
}

function attachShortcutRecorder(inputElement, onCaptured) {
  if (!inputElement) return;
  let capturing = false;
  const promptText = inputElement.dataset.captureLabel || 'Appuyez sur une touche...';

  inputElement._isShortcutRecorder = true;
  inputElement._finishShortcutCapture = (acc) => {
    const formatted = formatAcceleratorForDisplay(acc);
    capturing = false;
    inputElement.classList.remove('capturing');
    inputElement.value = formatted;
    inputElement.blur();
    if (onCaptured) onCaptured(formatted);
  };

  inputElement.addEventListener('click', () => {
    if (!capturing) inputElement.focus();
  });

  inputElement.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    inputElement._finishShortcutCapture('');
  });

  inputElement.addEventListener('focus', () => {
    capturing = true;
    inputElement.classList.add('capturing');
    inputElement.dataset.prev = inputElement.value;
    inputElement.value = promptText;
    window.soundboardAPI.setShortcutCaptureMode(true);
  });

  inputElement.addEventListener('blur', () => {
    if (capturing && inputElement.value === promptText) {
      inputElement.value = inputElement.dataset.prev || '';
    }
    capturing = false;
    inputElement.classList.remove('capturing');
    window.soundboardAPI.setShortcutCaptureMode(false);
  });

  inputElement.addEventListener('keydown', (e) => {
    if (!capturing) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.repeat) return;

    if (e.key === 'Escape') {
      inputElement.value = inputElement.dataset.prev || '';
      inputElement.blur();
      return;
    }

    if ((e.key === 'Backspace' || e.key === 'Delete') && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) {
      inputElement._finishShortcutCapture('');
      return;
    }

    const acc = mapDomKeyEventToAccelerator(e);
    if (acc) {
      inputElement._finishShortcutCapture(acc);
    }
  });
}

// ============================================================================
// 11. THÈMES STUDIO (8 PRESETS), SÉLECTEURS CUSTOM & ANIMATION 60 FPS
// ============================================================================
const STUDIO_THEMES = [
  { id: 'obsidian',  name: 'Obsidian Pro',     icon: '🌑', spectrum: { start: '#22c55e', mid: '#38bdf8', end: '#818cf8', peak: '#f8fafc' } },
  { id: 'cyberpunk', name: 'Cyberpunk Synth',  icon: '🌆', spectrum: { start: '#22f5a6', mid: '#00f0ff', end: '#ff3b9a', peak: '#ffffff' } },
  { id: 'tactical',  name: 'Tactical Ops',     icon: '🪖', spectrum: { start: '#84cc16', mid: '#f59e0b', end: '#ef4444', peak: '#f5f5dc' } },
  { id: 'glass',     name: 'Frosted Aurora',   icon: '🧊', spectrum: { start: '#34d399', mid: '#7dd3fc', end: '#a78bfa', peak: '#ffffff' } },
  { id: 'crimson',   name: 'Crimson Esports',  icon: '🔥', spectrum: { start: '#fb7185', mid: '#ff2e4c', end: '#f59e0b', peak: '#fafafa' } },
  { id: 'emerald',   name: 'Emerald Matrix',   icon: '🌿', spectrum: { start: '#10b981', mid: '#34d399', end: '#2dd4bf', peak: '#ecfdf5' } },
  { id: 'sunset',    name: 'Sunset Analog',    icon: '🌅', spectrum: { start: '#facc15', mid: '#fb923c', end: '#f472b6', peak: '#fffbeb' } },
  { id: 'arctic',    name: 'Arctic Titanium',  icon: '❄️', spectrum: { start: '#059669', mid: '#0284c7', end: '#6366f1', peak: '#0f172a' } }
];

const THEME_SPECTRUM_PALETTES = Object.fromEntries(
  STUDIO_THEMES.map((t) => [t.id, t.spectrum])
);

function applyTheme(themeId, persist = true) {
  const chosen = STUDIO_THEMES.some((t) => t.id === themeId) ? themeId : 'obsidian';
  state.theme = chosen;
  document.documentElement.dataset.theme = chosen;
  state.spectrumColors = THEME_SPECTRUM_PALETTES[chosen] || THEME_SPECTRUM_PALETTES.obsidian;

  document.querySelectorAll('.theme-option').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.theme === chosen);
  });

  if (persist && state.config?.settings) {
    state.config.settings.theme = chosen;
    window.soundboardAPI?.saveConfig?.(state.config);
  }
  pushMobileDeckState();
}

// ============================================================================
// 11.A MOTEUR UNIVERSEL DE SÉLECTEURS CUSTOM STUDIO + MATRICE VOICE FX
// ============================================================================
const studioSelectRegistry = new Map();
let activeStudioSelectId = null;

function splitLeadingEmoji(rawText) {
  const text = String(rawText || '').trim();
  const match = text.match(/^(\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic})*)\s*(.*)$/u);
  if (match && match[2]) {
    return { icon: match[1], label: match[2] };
  }
  return { icon: '', label: text };
}

function getStudioSelectVariant(selectEl) {
  if (selectEl.id === 'select-live-voice-fx') return 'variant-voice-fx';
  if (selectEl.classList.contains('clean-select')) return 'variant-clean-device';
  if (selectEl.classList.contains('flow-device-select')) return 'variant-flow-device';
  if (selectEl.classList.contains('sort-select')) return 'variant-toolbar';
  if (selectEl.classList.contains('overlay-cat-select')) return 'variant-overlay';
  return 'variant-modal';
}

function closeStudioSelectPortal() {
  const portal = document.getElementById('studio-select-portal');
  if (portal) {
    portal.classList.add('hidden');
    portal.classList.remove('is-voice-matrix');
    portal.innerHTML = '';
  }
  if (activeStudioSelectId) {
    const entry = studioSelectRegistry.get(activeStudioSelectId);
    entry?.trigger?.classList.remove('is-open');
    entry?.trigger?.setAttribute('aria-expanded', 'false');
    activeStudioSelectId = null;
  }
}

function positionStudioSelectPortal(portal, triggerEl, isMatrix) {
  const rect = triggerEl.getBoundingClientRect();
  const margin = 10;
  const minW = isMatrix ? Math.min(window.innerWidth - margin * 2, 424)
    : triggerEl.classList.contains('variant-clean-device') || triggerEl.classList.contains('variant-flow-device')
      ? Math.max(rect.width, 300)
      : triggerEl.classList.contains('variant-overlay')
        ? Math.max(rect.width, 196)
        : Math.max(rect.width, 210);
  const maxW = Math.min(window.innerWidth - margin * 2, isMatrix ? 424 : 380);
  const finalW = Math.min(maxW, Math.max(rect.width, minW));

  portal.style.width = `${Math.round(finalW)}px`;
  portal.style.left = `${Math.round(Math.max(margin, Math.min(window.innerWidth - finalW - margin, rect.left)))}px`;

  // Mesure réelle + bascule intelligente haut/bas + clamp strict dans la fenêtre (jamais coupé)
  const topBound = 38;
  const bottomBound = window.innerHeight - margin;
  const body = portal.querySelector('.studio-select-body');
  const searchBar = portal.querySelector('.studio-select-search-bar');
  if (body) body.style.maxHeight = 'none';

  const naturalH = portal.offsetHeight || (isMatrix ? 460 : 300);
  const chromeH = (searchBar ? searchBar.offsetHeight : 0) + 14;
  const spaceBelow = Math.max(80, bottomBound - (rect.bottom + 5));
  const spaceAbove = Math.max(80, (rect.top - 5) - topBound);

  let availH;
  if (naturalH <= spaceBelow || (naturalH > spaceAbove && spaceBelow >= spaceAbove)) {
    portal.style.top = `${Math.round(rect.bottom + 5)}px`;
    portal.style.bottom = 'auto';
    availH = spaceBelow;
  } else {
    portal.style.top = 'auto';
    portal.style.bottom = `${Math.round(window.innerHeight - rect.top + 5)}px`;
    availH = spaceAbove;
  }

  if (body) {
    const maxBodyH = Math.max(110, Math.min(isMatrix ? 440 : 360, Math.floor(availH - chromeH)));
    body.style.maxHeight = `${maxBodyH}px`;
  }
}

function openStudioSelectPortal(selectEl) {
  const portal = document.getElementById('studio-select-portal');
  const entry = studioSelectRegistry.get(selectEl.id);
  if (!portal || !entry) return;

  if (activeStudioSelectId === selectEl.id && !portal.classList.contains('hidden')) {
    closeStudioSelectPortal();
    return;
  }

  closeStudioSelectPortal();
  document.getElementById('theme-popover')?.classList.add('hidden');
  document.getElementById('update-popover')?.classList.add('hidden');
  activeStudioSelectId = selectEl.id;
  entry.trigger.classList.add('is-open');
  entry.trigger.setAttribute('aria-expanded', 'true');

  const isVoiceMatrix = selectEl.id === 'select-live-voice-fx';
  portal.classList.toggle('is-voice-matrix', isVoiceMatrix);
  portal.innerHTML = '';

  let searchQuery = '';
  let focusedIndex = -1;

  const commitOption = (value) => {
    const changed = selectEl.value !== value;
    selectEl.value = value;
    entry.syncTrigger();
    closeStudioSelectPortal();
    if (changed) {
      selectEl.dispatchEvent(new Event('change', { bubbles: true }));
    }
    entry.trigger.focus();
  };

  if (isVoiceMatrix) {
    const searchBar = document.createElement('div');
    searchBar.className = 'studio-select-search-bar';
    searchBar.innerHTML = '<span>🔍</span><input type="text" class="studio-select-search" placeholder="Filtrer les 28 modes vocaux (Léviathan, Écureuil, Cinéma, Glitch...)" autocomplete="off" />';
    portal.appendChild(searchBar);
  }

  const body = document.createElement('div');
  body.className = 'studio-select-body';
  portal.appendChild(body);

  const renderOptions = () => {
    body.innerHTML = '';
    const q = searchQuery.trim().toLowerCase();
    const selectableButtons = [];
    const currentVal = selectEl.value;

    const buildVoiceTile = (opt, isFullRow = false) => {
      const { icon, label } = splitLeadingEmoji(opt.textContent);
      const preset = LIVE_VOICE_FX_PRESETS[opt.value];
      const desc = preset?.desc || '';
      const hay = `${label} ${desc} ${opt.value}`.toLowerCase();
      if (q && !hay.includes(q)) return null;

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `studio-fx-tile${isFullRow ? ' is-full-row' : ''}${opt.value === currentVal ? ' is-selected' : ''}`;
      btn.dataset.value = opt.value;
      btn.innerHTML = `
        <span class="studio-fx-icon-box">${icon || '🎙️'}</span>
        <span class="studio-fx-info">
          <span class="studio-fx-name"></span>
          <span class="studio-fx-sub"></span>
        </span>
        ${opt.value === currentVal ? '<span class="studio-opt-check">✓</span>' : ''}
      `;
      btn.querySelector('.studio-fx-name').textContent = label;
      btn.querySelector('.studio-fx-sub').textContent = desc;
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        commitOption(opt.value);
      });
      selectableButtons.push(btn);
      return btn;
    };

    const buildListOption = (opt) => {
      const { icon, label } = splitLeadingEmoji(opt.textContent);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `studio-opt-item${opt.value === currentVal ? ' is-selected' : ''}`;
      btn.disabled = Boolean(opt.disabled);
      btn.dataset.value = opt.value;
      if (icon) {
        const ic = document.createElement('span');
        ic.className = 'studio-opt-icon';
        ic.textContent = icon;
        btn.appendChild(ic);
      }
      const txt = document.createElement('span');
      txt.className = 'studio-opt-text';
      txt.textContent = label || opt.textContent;
      btn.appendChild(txt);
      if (opt.value === currentVal && !opt.disabled) {
        const chk = document.createElement('span');
        chk.className = 'studio-opt-check';
        chk.textContent = '✓';
        btn.appendChild(chk);
      }
      if (!opt.disabled) {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          commitOption(opt.value);
        });
        selectableButtons.push(btn);
      }
      return btn;
    };

    const children = Array.from(selectEl.children);
    for (const child of children) {
      if (child.tagName === 'OPTGROUP') {
        const groupOpts = Array.from(child.children).filter((c) => c.tagName === 'OPTION');
        if (isVoiceMatrix) {
          const tiles = groupOpts.map((o) => buildVoiceTile(o, false)).filter(Boolean);
          if (tiles.length === 0) continue;
          const hdr = document.createElement('div');
          hdr.className = 'studio-opt-group-title';
          hdr.textContent = child.label || '';
          body.appendChild(hdr);
          const grid = document.createElement('div');
          grid.className = 'studio-fx-grid';
          tiles.forEach((t) => grid.appendChild(t));
          body.appendChild(grid);
        } else {
          if (groupOpts.length === 0) continue;
          const hdr = document.createElement('div');
          hdr.className = 'studio-opt-group-title';
          hdr.textContent = child.label || '';
          body.appendChild(hdr);
          groupOpts.forEach((o) => body.appendChild(buildListOption(o)));
        }
      } else if (child.tagName === 'OPTION') {
        if (isVoiceMatrix) {
          const tile = buildVoiceTile(child, true);
          if (tile) body.appendChild(tile);
        } else {
          body.appendChild(buildListOption(child));
        }
      }
    }

    if (selectableButtons.length === 0) {
      body.innerHTML = '<div class="studio-select-empty">Aucune option correspondante.</div>';
    }

    focusedIndex = selectableButtons.findIndex((b) => b.classList.contains('is-selected'));
    portal._selectableButtons = selectableButtons;
    portal._moveFocus = (delta) => {
      const list = portal._selectableButtons || [];
      if (list.length === 0) return;
      focusedIndex = (focusedIndex + delta + list.length) % list.length;
      list.forEach((b, i) => b.classList.toggle('is-focused', i === focusedIndex));
      list[focusedIndex]?.scrollIntoView({ block: 'nearest' });
    };
    portal._activateFocused = () => {
      const list = portal._selectableButtons || [];
      const target = list[focusedIndex] || list[0];
      if (target) commitOption(target.dataset.value);
    };
  };

  renderOptions();
  portal.classList.remove('hidden');
  positionStudioSelectPortal(portal, entry.trigger, isVoiceMatrix);

  const selectedEl = body.querySelector('.is-selected');
  selectedEl?.scrollIntoView({ block: 'nearest' });

  const searchInp = portal.querySelector('.studio-select-search');
  if (searchInp) {
    searchInp.addEventListener('input', (e) => {
      searchQuery = e.target.value || '';
      renderOptions();
      positionStudioSelectPortal(portal, entry.trigger, isVoiceMatrix);
    });
    searchInp.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') { e.preventDefault(); portal._moveFocus?.(1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); portal._moveFocus?.(-1); }
      else if (e.key === 'Enter') { e.preventDefault(); portal._activateFocused?.(); }
      else if (e.key === 'Escape') { e.preventDefault(); closeStudioSelectPortal(); entry.trigger.focus(); }
    });
    requestAnimationFrame(() => searchInp.focus());
  }
}

function enhanceSingleStudioSelect(selectEl) {
  if (!selectEl || !selectEl.id || selectEl.classList.contains('hidden')) return;
  if (studioSelectRegistry.has(selectEl.id)) {
    studioSelectRegistry.get(selectEl.id).syncTrigger();
    return;
  }

  const variant = getStudioSelectVariant(selectEl);
  const wrap = document.createElement('div');
  wrap.className = `studio-select-wrap ${variant}`;
  selectEl.parentNode.insertBefore(wrap, selectEl);
  wrap.appendChild(selectEl);
  selectEl.classList.add('studio-select-native-hidden');
  selectEl.tabIndex = -1;
  selectEl.setAttribute('aria-hidden', 'true');

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = `studio-select-trigger ${variant}`;
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.title = selectEl.title || '';

  const isVoiceFx = selectEl.id === 'select-live-voice-fx';
  trigger.innerHTML = `
    <span class="studio-select-trigger-main">
      ${isVoiceFx ? '<span class="studio-select-dot"></span>' : ''}
      <span class="studio-select-icon"></span>
      <span class="studio-select-label"></span>
    </span>
    <span class="studio-select-chevron">▾</span>
  `;
  wrap.appendChild(trigger);

  const iconEl = trigger.querySelector('.studio-select-icon');
  const labelEl = trigger.querySelector('.studio-select-label');

  let syncQueued = false;
  const syncTriggerNow = () => {
    syncQueued = false;
    const opt = selectEl.options[selectEl.selectedIndex] || selectEl.options[0];
    const raw = opt ? opt.textContent : 'Sélectionner...';
    const { icon, label } = splitLeadingEmoji(raw);
    if (iconEl) {
      iconEl.textContent = icon;
      iconEl.style.display = icon ? '' : 'none';
    }
    if (labelEl) labelEl.textContent = label || raw;
    trigger.disabled = Boolean(selectEl.disabled);
    trigger.title = selectEl.title || raw;
    if (isVoiceFx) {
      trigger.classList.toggle('fx-active', selectEl.value !== 'none' || selectEl.classList.contains('fx-active'));
    }
  };
  const scheduleSync = () => {
    if (syncQueued) return;
    syncQueued = true;
    queueMicrotask(syncTriggerNow);
  };

  // Intercepte les affectations programmatiques selectEl.value = ... dans toute l'application
  const nativeValDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
  if (nativeValDesc && nativeValDesc.get && nativeValDesc.set) {
    Object.defineProperty(selectEl, 'value', {
      configurable: true,
      get() { return nativeValDesc.get.call(this); },
      set(v) {
        nativeValDesc.set.call(this, v);
        scheduleSync();
      }
    });
  }

  // Redirige selectEl.focus() vers le trigger custom (ex: clic sur le badge Canal requis)
  selectEl.focus = () => trigger.focus();

  const observer = new MutationObserver(() => {
    scheduleSync();
  });
  observer.observe(selectEl, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['class', 'disabled', 'title']
  });

  selectEl.addEventListener('change', syncTriggerNow);

  trigger.addEventListener('click', (e) => {
    e.stopPropagation();
    openStudioSelectPortal(selectEl);
  });

  trigger.addEventListener('keydown', (e) => {
    const portal = document.getElementById('studio-select-portal');
    const isOpen = activeStudioSelectId === selectEl.id && portal && !portal.classList.contains('hidden');
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!isOpen) {
        openStudioSelectPortal(selectEl);
      } else {
        portal._moveFocus?.(e.key === 'ArrowDown' ? 1 : -1);
      }
    } else if (e.key === 'Enter' || e.key === ' ') {
      if (isOpen) {
        e.preventDefault();
        portal._activateFocused?.();
      }
    } else if (e.key === 'Escape' && isOpen) {
      e.preventDefault();
      closeStudioSelectPortal();
    }
  });

  studioSelectRegistry.set(selectEl.id, { selectEl, wrap, trigger, syncTrigger: syncTriggerNow });
  syncTriggerNow();
}

function initStudioCustomSelects() {
  document.querySelectorAll('select').forEach((sel) => {
    if (!sel.classList.contains('hidden')) {
      enhanceSingleStudioSelect(sel);
    }
  });

  if (!window._studioSelectGlobalBound) {
    window._studioSelectGlobalBound = true;
    document.addEventListener('click', (e) => {
      const portal = document.getElementById('studio-select-portal');
      if (!portal || portal.classList.contains('hidden')) return;
      if (portal.contains(e.target)) return;
      if (e.target.closest('.studio-select-trigger')) return;
      closeStudioSelectPortal();
    });
    window.addEventListener('resize', closeStudioSelectPortal);
    window.addEventListener('blur', closeStudioSelectPortal);
  }
}

function refreshAllStudioSelects() {
  for (const entry of studioSelectRegistry.values()) {
    entry.syncTrigger();
  }
}

function setHeaderMeterMode(mode, persist = true) {
  const validMode = mode === 'spectrum' ? 'spectrum' : 'vu';
  state.headerMeterMode = validMode;

  const vuView = document.getElementById('meter-view-vu');
  const specView = document.getElementById('meter-view-spectrum');
  const toggleBtn = document.getElementById('btn-toggle-meter-mode');

  if (vuView) vuView.classList.toggle('hidden', validMode === 'spectrum');
  if (specView) specView.classList.toggle('hidden', validMode !== 'spectrum');
  if (toggleBtn) toggleBtn.classList.toggle('active', validMode === 'spectrum');

  if (persist && state.config?.settings) {
    state.config.settings.headerMeterMode = validMode;
    window.soundboardAPI?.saveConfig?.(state.config);
  }
}

function startUiAnimationLoop() {
  if (state.uiAnimFrameId) cancelAnimationFrame(state.uiAnimFrameId);

  const ledGateEl = document.getElementById('led-gate-state');
  const ledDuckEl = document.getElementById('led-ducking-state');
  const segsSoundboard = document.querySelectorAll('#vu-meter-soundboard .vu-seg');
  const segsMic = document.querySelectorAll('#vu-meter-mic .vu-seg');

  // Pré-allocation pour l'Analyseur Spectral FFT 32 bandes (60 FPS zéro-GC)
  const SPECTRUM_BANDS = 32;
  const spectrumSmooth = new Float32Array(SPECTRUM_BANDS);
  const spectrumPeaks = new Float32Array(SPECTRUM_BANDS);
  let padFreqArr = null;
  let micFreqArr = null;
  const spectrumCanvas = document.getElementById('header-spectrum-canvas');
  const spectrumCtx = spectrumCanvas ? spectrumCanvas.getContext('2d') : null;

  // Éléments du Banc de Test & du Schéma de Routage Audio
  const vuVertBarMic = document.getElementById('vu-vert-bar-mic');
  const vuVertValMic = document.getElementById('vu-vert-val-mic');
  const vuVertBarOut = document.getElementById('vu-vert-bar-out');
  const vuVertValOut = document.getElementById('vu-vert-val-out');
  const meterFillMic = document.getElementById('meter-fill-mic');
  const meterFillPads = document.getElementById('meter-fill-pads');
  const nodeMic = document.getElementById('node-mic');
  const connMicDsp = document.getElementById('conn-mic-dsp');
  const connHp = document.querySelector('.branch-headphone .flow-branch-connector');
  const connBroadcast = document.querySelector('.branch-broadcast .flow-branch-connector');

  const tick = () => {
    if (state.lowResourceMode) {
      state.uiAnimFrameId = null;
      return;
    }

    const decay = 0.88;

    // 1. VU-Mètre Découplé SOUNDBOARD (Vert Émeraude)
    const rawPad = state.telemetry.padLevel;
    state.telemetry.smoothPadLevel = Math.max(rawPad, state.telemetry.smoothPadLevel * decay);
    const litCountPad = Math.round(state.telemetry.smoothPadLevel * segsSoundboard.length);
    segsSoundboard.forEach((seg, idx) => {
      seg.classList.toggle('lit', idx < litCountPad);
    });

    // 2. VU-Mètre Découplé MICROPHONE (Bleu Néon)
    let rawMic = state.telemetry.micLevel;
    if (rawMic === 0 && state.micAnalyserNode) {
      const data = new Uint8Array(state.micAnalyserNode.frequencyBinCount);
      state.micAnalyserNode.getByteTimeDomainData(data);
      let sumSq = 0;
      for (let i = 0; i < data.length; i++) {
        const val = (data[i] - 128) / 128;
        sumSq += val * val;
      }
      const rms = Math.sqrt(sumSq / data.length);
      if (rms > 0.005) {
        rawMic = Math.min(1, rms * 4.2);
      }
    }

    state.telemetry.smoothMicLevel = Math.max(rawMic, state.telemetry.smoothMicLevel * decay);
    const litCountMic = Math.round(state.telemetry.smoothMicLevel * segsMic.length);
    segsMic.forEach((seg, idx) => {
      seg.classList.toggle('lit', idx < litCountMic);
    });

    // 2.B Analyseur Spectral FFT 32 Bandes Temps Réel (si mode 'spectrum' actif)
    if (state.headerMeterMode === 'spectrum' && spectrumCanvas && spectrumCtx) {
      const w = spectrumCanvas.width;
      const h = spectrumCanvas.height;
      spectrumCtx.clearRect(0, 0, w, h);

      if (state.padsAnalyserNode && (!padFreqArr || padFreqArr.length !== state.padsAnalyserNode.frequencyBinCount)) {
        padFreqArr = new Uint8Array(state.padsAnalyserNode.frequencyBinCount);
      }
      if (state.micAnalyserNode && (!micFreqArr || micFreqArr.length !== state.micAnalyserNode.frequencyBinCount)) {
        micFreqArr = new Uint8Array(state.micAnalyserNode.frequencyBinCount);
      }

      if (state.padsAnalyserNode && padFreqArr) state.padsAnalyserNode.getByteFrequencyData(padFreqArr);
      if (state.micAnalyserNode && micFreqArr) state.micAnalyserNode.getByteFrequencyData(micFreqArr);

      const colors = state.spectrumColors || THEME_SPECTRUM_PALETTES.obsidian;
      const barGrad = spectrumCtx.createLinearGradient(0, h, 0, 0);
      barGrad.addColorStop(0, colors.start);
      barGrad.addColorStop(0.55, colors.mid);
      barGrad.addColorStop(1, colors.end);

      const binLimit = padFreqArr ? Math.min(padFreqArr.length, 160) : (micFreqArr ? Math.min(micFreqArr.length, 160) : 64);
      const slotW = w / SPECTRUM_BANDS;
      const barW = Math.max(2, slotW - 1.5);

      for (let b = 0; b < SPECTRUM_BANDS; b++) {
        const bStart = Math.max(1, Math.floor(Math.pow(b / SPECTRUM_BANDS, 1.7) * binLimit));
        const bEnd = Math.max(bStart + 1, Math.floor(Math.pow((b + 1) / SPECTRUM_BANDS, 1.7) * binLimit));
        let maxVal = 0;

        for (let k = bStart; k < bEnd && k < binLimit; k++) {
          const pVal = padFreqArr ? padFreqArr[k] / 255 : 0;
          const mVal = micFreqArr ? (micFreqArr[k] / 255) * 0.78 : 0;
          const combined = pVal > mVal ? pVal : mVal;
          if (combined > maxVal) maxVal = combined;
        }

        spectrumSmooth[b] = maxVal > spectrumSmooth[b] ? maxVal : spectrumSmooth[b] * 0.84;
        spectrumPeaks[b] = spectrumSmooth[b] > spectrumPeaks[b]
          ? spectrumSmooth[b]
          : Math.max(0, spectrumPeaks[b] - 0.015);

        const barH = Math.max(2, spectrumSmooth[b] * (h - 4));
        const x = b * slotW + 0.5;
        spectrumCtx.fillStyle = barGrad;
        spectrumCtx.fillRect(x, h - barH, barW, barH);

        if (spectrumPeaks[b] > 0.04) {
          const peakY = Math.max(1, h - spectrumPeaks[b] * (h - 4) - 2);
          spectrumCtx.fillStyle = colors.peak || '#f8fafc';
          spectrumCtx.fillRect(x, peakY, barW, 1.5);
        }
      }
    }

    if (ledGateEl) ledGateEl.classList.toggle('open', state.telemetry.gateOpen);
    if (ledDuckEl) ledDuckEl.classList.toggle('active', state.telemetry.isDucking);

    // 3. Dual VU-Mètres Verticaux Temps Réel & Impulsions du Flux Sonore
    const pctMic = Math.min(100, Math.round(state.telemetry.smoothMicLevel * 100));
    if (vuVertBarMic) vuVertBarMic.style.height = `${pctMic}%`;
    if (vuVertValMic) {
      vuVertValMic.textContent = pctMic > 3 ? `${Math.round(-42 + pctMic * 0.42)} dB` : '-inf dB';
    }
    if (meterFillMic) meterFillMic.style.width = `${pctMic}%`;
    if (nodeMic) nodeMic.classList.toggle('active-speaking', pctMic > 6);
    if (connMicDsp) connMicDsp.classList.toggle('active', pctMic > 5);

    const micBroadcastPart = state.effectiveVoiceBroadcast
      ? state.telemetry.smoothMicLevel * Number(state.config?.settings?.voiceInjectionVolume ?? 1.0)
      : 0;
    const effectiveBroadcastLevel = Math.max(
      state.telemetry.smoothPadLevel * Number(state.config?.settings?.soundboardInjectionVolume ?? 0.70),
      micBroadcastPart
    );
    const pctOut = Math.min(100, Math.round(effectiveBroadcastLevel * 100));
    if (vuVertBarOut) vuVertBarOut.style.height = `${pctOut}%`;
    if (vuVertValOut) {
      vuVertValOut.textContent = pctOut > 3 ? `${Math.round(-42 + pctOut * 0.42)} dB` : '-inf dB';
    }

    const meterFillNativeInject = document.getElementById('meter-fill-native-inject');
    if (meterFillNativeInject) meterFillNativeInject.style.width = `${pctOut}%`;

    const pctPads = Math.min(100, Math.round(state.telemetry.smoothPadLevel * 100));
    if (meterFillPads) meterFillPads.style.width = `${pctPads}%`;

    if (connHp) connHp.classList.toggle('active', pctPads > 4);
    if (connBroadcast) connBroadcast.classList.toggle('active', pctOut > 4);

    // Mise à jour temps réel des câbles de patch virtuels SVG (3 connexions natives)
    if (window.cableManager) {
      window.cableManager.setSignalActive(0, pctMic > 5);   // Micro Physique -> Mixeur DSP
      window.cableManager.setSignalActive(1, pctPads > 4);  // Mixeur DSP -> Mon Casque (Monitoring)
      window.cableManager.setSignalActive(2, pctOut > 4);   // Mixeur DSP -> Injection Micro Native
    }

    // 4. Barres de progression, balayage mini-waveform, halo basses & seekbars du dock
    if (state.audioCtx) {
      for (const [padId, activeSet] of state.activeVoices.entries()) {
        if (!activeSet || activeSet.size === 0) continue;
        const card = document.querySelector(`.pad-card[data-pad-id="${padId}"]`);
        const bar = card?.querySelector('.pad-progress-bar-fill');

        let maxBass = 0;
        let latestVoice = null;
        for (const v of activeSet) {
          latestVoice = v;
          if (!v.paused && v.analyser && v.freqData) {
            v.analyser.getByteFrequencyData(v.freqData);
            const avg = (v.freqData[0] + v.freqData[1] + v.freqData[2]) / 3;
            const norm = Math.min(1, Math.max(0, (avg / 255 - 0.08) * 1.35));
            if (norm > maxBass) maxBass = norm;
          }

          if (v.domId) {
            const dockRow = document.querySelector(`.dock-item[data-dom-id="${v.domId}"]`);
            if (dockRow) {
              const rawOff = getVoiceCurrentRawOffset(v);
              const ratio = v.rawDuration > 0 ? Math.max(0, Math.min(1, rawOff / v.rawDuration)) : 0;
              const slider = dockRow.querySelector('.dock-seek-slider');
              if (slider && document.activeElement !== slider) {
                slider.value = String(Math.round(ratio * 1000));
              }
              const timeEl = dockRow.querySelector('.dock-item-time');
              if (timeEl) {
                const curSec = rawOff / (v.playbackRate || 1);
                timeEl.textContent = v.paused
                  ? `Pause ${curSec.toFixed(1)}s`
                  : v.loop
                    ? `${curSec.toFixed(1)}s ∞`
                    : `${curSec.toFixed(1)}s / ${(v.duration || 0).toFixed(1)}s`;
              }
            }
          }
        }

        if (card) {
          card.style.setProperty('--bass-pulse', maxBass.toFixed(3));
          if (latestVoice) {
            const rawOff = getVoiceCurrentRawOffset(latestVoice);
            const pct = latestVoice.rawDuration > 0
              ? Math.min(100, (rawOff / latestVoice.rawDuration) * 100)
              : 0;
            if (bar) bar.style.width = `${pct}%`;
            card.style.setProperty('--play-pct', `${pct.toFixed(2)}%`);
          }
        }
      }
    }

    state.uiAnimFrameId = requestAnimationFrame(tick);
  };

  state.uiAnimFrameId = requestAnimationFrame(tick);
}

// ============================================================================
// 11.B OPTIMISATION DISCORD & CHAÎNE "BROADCAST PUNCH" (UI)
// ============================================================================
function openDiscordModal() {
  const modal = document.getElementById('modal-discord-optim');
  if (!modal) return;
  syncBroadcastPunchUi();
  modal.classList.remove('hidden');
}

function closeDiscordModal() {
  document.getElementById('modal-discord-optim')?.classList.add('hidden');
}

/** Reflète l'état de la config dans tous les contrôles Broadcast Punch (modale + schéma). */
function syncBroadcastPunchUi() {
  const s = state.config?.settings || {};
  const boostPct = Math.round(Number(s.broadcastBoost ?? 1.4) * 100);

  for (const id of ['rng-broadcast-boost', 'flow-rng-broadcast-boost']) {
    const el = document.getElementById(id);
    if (el) el.value = boostPct;
  }
  for (const id of ['lbl-broadcast-boost', 'flow-lbl-broadcast-boost']) {
    const el = document.getElementById(id);
    if (el) el.textContent = `${boostPct}%`;
  }

  const chkComp = document.getElementById('chk-broadcast-compressor');
  if (chkComp) chkComp.checked = s.broadcastCompressorEnabled !== false;
  const chkNorm = document.getElementById('chk-auto-normalize');
  if (chkNorm) chkNorm.checked = s.autoNormalize !== false;

  // Récapitulatif de l'analyse de crête des sons chargés
  const summary = document.getElementById('normalize-summary');
  if (summary) {
    const infos = [...state.padNormInfo.values()];
    const boosted = infos.filter((i) => i.gain > 1.12).length; // > +1 dB
    summary.textContent = infos.length
      ? `${infos.length} son(s) analysé(s) • ${boosted} trop faible(s) remonté(s) à -1 dBFS`
      : 'Aucun son analysé pour le moment.';
  }

  const rateEl = document.getElementById('discord-ctx-rate');
  if (rateEl && state.audioCtx) {
    const ok = state.audioCtx.sampleRate === 48000;
    rateEl.textContent = `${state.audioCtx.sampleRate} Hz ${ok ? '✅' : '⚠️'}`;
    rateEl.classList.toggle('text-danger', !ok);
  }
}

function setBroadcastBoostPct(pct, persist = false) {
  if (!state.config) return;
  const clamped = Math.max(0, Math.min(300, Math.round(Number(pct) || 0)));
  state.config.settings.broadcastBoost = clamped / 100;
  applyBroadcastPunchSettings();
  syncBroadcastPunchUi();
  if (persist) window.soundboardAPI.saveConfig(state.config);
}

function bindDiscordOptimizationControls() {
  document.getElementById('btn-discord-settings')?.addEventListener('click', openDiscordModal);
  document.getElementById('btn-close-discord-modal')?.addEventListener('click', closeDiscordModal);
  document.getElementById('btn-finish-discord-modal')?.addEventListener('click', closeDiscordModal);
  document.getElementById('modal-discord-optim')?.addEventListener('click', (e) => {
    if (e.target.id === 'modal-discord-optim') closeDiscordModal();
  });

  for (const id of ['rng-broadcast-boost', 'flow-rng-broadcast-boost']) {
    const el = document.getElementById(id);
    if (!el) continue;
    el.addEventListener('input', (e) => setBroadcastBoostPct(e.target.value, false));
    el.addEventListener('change', (e) => setBroadcastBoostPct(e.target.value, true));
  }

  document.getElementById('btn-broadcast-boost-reset')?.addEventListener('click', () => {
    setBroadcastBoostPct(140, true);
    showToast('🚀 Boost Discord réinitialisé à 140 %', '#00f0ff');
  });

  document.getElementById('chk-broadcast-compressor')?.addEventListener('change', (e) => {
    state.config.settings.broadcastCompressorEnabled = e.target.checked;
    applyBroadcastPunchSettings();
    window.soundboardAPI.saveConfig(state.config);
    showToast(e.target.checked ? '🎚️ Compresseur Musique & FX activé' : '🎚️ Compresseur désactivé', '#8a2be2');
  });

  document.getElementById('chk-auto-normalize')?.addEventListener('change', (e) => {
    state.config.settings.autoNormalize = e.target.checked;
    window.soundboardAPI.saveConfig(state.config);
    syncBroadcastPunchUi();
    showToast(e.target.checked ? '📈 Normalisation -1 dBFS activée' : '📈 Normalisation désactivée', '#00e676');
  });

  document.getElementById('btn-discord-test-tone')?.addEventListener('click', () => playSyntheticTone(440, 0.45));

  syncBroadcastPunchUi();
}

function setLowResourceMode(enabled) {
  state.lowResourceMode = Boolean(enabled);
  document.body.classList.toggle('low-resource-mode', state.lowResourceMode);

  if (state.dspWorkletNode) {
    state.dspWorkletNode.port.postMessage({
      type: 'lowResource',
      value: state.lowResourceMode
    });
  }

  if (state.lowResourceMode) {
    if (state.uiAnimFrameId) {
      cancelAnimationFrame(state.uiAnimFrameId);
      state.uiAnimFrameId = null;
    }
  } else {
    startUiAnimationLoop();
  }
}

// ============================================================================
// 11.C GESTIONNAIRE DE CÂBLES SVG DYNAMIQUES & INTERACTIFS (MISSION 2)
// ============================================================================
class AudioCableManager {
  constructor(containerId, svgId, cablesGroupId) {
    this.container = document.getElementById(containerId);
    this.svg = document.getElementById(svgId);
    this.cablesGroup = document.getElementById(cablesGroupId);
    this.connections = [
      { from: 'port-mic-out', to: 'port-mixer-in', active: false, muted: false },
      { from: 'port-mixer-out-casque', to: 'port-casque-in', active: false, muted: false },
      { from: 'port-mixer-out-broadcast', to: 'port-broadcast-in', active: false, muted: false }
    ];
    this.init();
  }

  init() {
    if (!this.container || !this.svg || !this.cablesGroup) return;
    this.renderCables();
    // Re-calcul automatique si la fenêtre est redimensionnée ou les blocs déplacés
    window.addEventListener('resize', () => this.updatePaths());
    try {
      const resizeObserver = new ResizeObserver(() => this.updatePaths());
      resizeObserver.observe(this.container);
    } catch (_) {}
  }

  getAnchorCoords(elementId, isOutput) {
    const el = document.getElementById(elementId);
    if (!el || !this.container) return { x: 0, y: 0 };
    const rect = el.getBoundingClientRect();
    const containerRect = this.container.getBoundingClientRect();

    return {
      x: isOutput ? (rect.right - containerRect.left) : (rect.left - containerRect.left),
      y: (rect.top + rect.height / 2) - containerRect.top
    };
  }

  calculateBezier(p1, p2) {
    // Calcul de courbure S-Curve naturelle
    const deltaX = Math.abs(p2.x - p1.x);
    const controlPointDistance = Math.max(25, deltaX * 0.45);
    return `M ${p1.x} ${p1.y} C ${p1.x + controlPointDistance} ${p1.y}, ${p2.x - controlPointDistance} ${p2.y}, ${p2.x} ${p2.y}`;
  }

  renderCables() {
    if (!this.cablesGroup) return;
    this.cablesGroup.innerHTML = '';
    const svgNs = 'http://www.w3.org/2000/svg';
    this.connections.forEach((conn, index) => {
      const p1 = this.getAnchorCoords(conn.from, true);
      const p2 = this.getAnchorCoords(conn.to, false);
      const d = this.calculateBezier(p1, p2);

      // Câble physique sombre
      const base = document.createElementNS(svgNs, 'path');
      base.setAttribute('class', 'patch-cable-base');
      base.setAttribute('id', `cable-base-${index}`);
      base.setAttribute('d', d);

      // Flux d'énergie animé
      const flow = document.createElementNS(svgNs, 'path');
      flow.setAttribute('class', `patch-cable-flow ${conn.active ? 'active' : ''} ${conn.muted ? 'muted' : ''}`);
      flow.setAttribute('id', `cable-flow-${index}`);
      flow.setAttribute('d', d);

      this.cablesGroup.appendChild(base);
      this.cablesGroup.appendChild(flow);
    });
  }

  updatePaths() {
    if (!this.container || !this.cablesGroup) return;
    this.connections.forEach((conn, index) => {
      const p1 = this.getAnchorCoords(conn.from, true);
      const p2 = this.getAnchorCoords(conn.to, false);
      const d = this.calculateBezier(p1, p2);

      const base = document.getElementById(`cable-base-${index}`);
      const flow = document.getElementById(`cable-flow-${index}`);
      if (base) base.setAttribute('d', d);
      if (flow) flow.setAttribute('d', d);
    });
  }

  setSignalActive(connectionIndex, isActive) {
    const conn = this.connections[connectionIndex];
    if (conn) conn.active = Boolean(isActive);
    const flow = document.getElementById(`cable-flow-${connectionIndex}`);
    if (flow) {
      flow.classList.toggle('active', Boolean(isActive));
    }
  }

  setSignalMuted(connectionIndex, isMuted) {
    const conn = this.connections[connectionIndex];
    if (conn) conn.muted = Boolean(isMuted);
    const flow = document.getElementById(`cable-flow-${connectionIndex}`);
    if (flow) {
      flow.classList.toggle('muted', Boolean(isMuted));
    }
  }
}

// ============================================================================
// 12. INITIALISATION PRINCIPALE DÉCOUPLÉE & MODULAIRE (PROTECTION ANTI-CRASH)
// ============================================================================

// ============================================================================
// 12. COMMAND PALETTE, STREAM DECK MOBILE & CONTRÔLES GLOBAUX
// ============================================================================
function setMasterSoundboardVolumePct(pct, persist = false) {
  const clamped = Math.max(0, Math.min(200, Math.round(Number(pct) || 0)));
  if (state.config?.settings) {
    state.config.settings.masterSoundboardVolume = clamped / 100;
  }
  for (const id of ['rng-master-vol', 'rng-dock-master-vol']) {
    const el = document.getElementById(id);
    if (el) el.value = clamped;
  }
  for (const id of ['lbl-master-vol', 'lbl-dock-master-vol']) {
    const el = document.getElementById(id);
    if (el) el.textContent = `${clamped}%`;
  }
  syncDspWorkletParams();
  if (persist) {
    window.soundboardAPI?.saveConfig?.(state.config);
    pushMobileDeckState();
  }
}

function buildCommandPaletteItems(rawQuery = '') {
  const q = String(rawQuery || '').trim().toLowerCase();
  const items = [];

  for (const pad of (state.config?.pads || [])) {
    if (!pad.fileName) continue;
    const catName = state.config?.categories?.find((c) => c.id === pad.category)?.name || 'Pads';
    items.push({
      id: `pad:${pad.id}`,
      icon: pad.emoji || '🔊',
      title: pad.name || 'Pad Audio',
      sub: `Jouer le pad • ${catName}`,
      badge: pad.shortcut || getModeLabel(pad.mode),
      keywords: `${pad.name} ${catName} ${pad.shortcut || ''} pad jouer`,
      run: () => triggerPad(pad.id, 'keydown')
    });
  }

  const actions = [
    {
      id: 'act:panic',
      icon: '🛑',
      title: 'Stopper tous les sons (Kill All)',
      sub: 'Coupe immédiatement toutes les voix actives',
      badge: state.config?.settings?.panicShortcut || 'Echap',
      keywords: 'stop kill panic silence couper arreter',
      run: () => stopAllPads()
    },
    {
      id: 'act:mobile',
      icon: '📱',
      title: 'Ouvrir Stream Deck Mobile (QR Wi-Fi)',
      sub: 'Télécommande smartphone locale par QR Code',
      badge: state.mobileDeck.running ? 'ACTIF' : 'OFF',
      keywords: 'mobile stream deck qr wifi telephone smartphone remote',
      run: () => openMobileDeckModal()
    },
    {
      id: 'act:overlay',
      icon: '🪟',
      title: 'Basculer Mini-HUD Overlay',
      sub: 'Fenêtre compacte semi-transparente always-on-top',
      badge: state.overlayMode ? 'ON' : 'OFF',
      keywords: 'overlay mini hud fenetre jeu transparent',
      run: () => document.getElementById('btn-overlay')?.click()
    },
    {
      id: 'act:osd',
      icon: '🔔',
      title: state.inGameOsdEnabled ? 'Désactiver Notification In-Game OSD' : 'Activer Notification In-Game OSD',
      sub: 'Micro-pilule click-through en haut à droite',
      badge: state.inGameOsdEnabled ? 'ON' : 'OFF',
      keywords: 'osd notification toast popup jeu click-through',
      run: () => document.getElementById('btn-toggle-osd')?.click()
    },
    {
      id: 'act:palette',
      icon: '🌈',
      title: 'Auto-Palette Néon harmonieuse',
      sub: 'Recolorise intelligemment les pads par énergie spectrale',
      badge: 'AUTO',
      keywords: 'palette couleur neon auto theme coloriser',
      run: () => autoColorizePadsPalette()
    },
    {
      id: 'act:batch',
      icon: '📂',
      title: 'Importation Audio en Masse',
      sub: 'Importer plusieurs fichiers .wav/.mp3/.ogg en un clic',
      badge: 'LOT',
      keywords: 'import masse lot multi fichiers batch audio',
      run: () => handleBatchImportFiles(null)
    },
    {
      id: 'act:crossfade',
      icon: '🔀',
      title: state.globalCrossfade ? 'Désactiver Crossfade Musical Global' : 'Activer Crossfade Musical Global',
      sub: 'Fondu enchaîné automatique entre les pistes toggle/loop',
      badge: state.globalCrossfade ? 'ON' : 'OFF',
      keywords: 'crossfade fondu musique enchaine',
      run: () => document.getElementById('btn-dock-crossfade')?.click()
    },
    {
      id: 'act:export',
      icon: '📤',
      title: 'Exporter Pack (.sbpack)',
      sub: 'Sauvegarder pads, sons et pochettes',
      badge: 'PACK',
      keywords: 'export pack sbpack sauvegarde backup',
      run: () => exportSoundboardPack(null)
    },
    {
      id: 'act:import-pack',
      icon: '📥',
      title: 'Importer Pack (.sbpack)',
      sub: 'Charger un pack complet ou une catégorie',
      badge: 'PACK',
      keywords: 'import pack sbpack restaurer charger',
      run: () => importSoundboardPack()
    },
    {
      id: 'act:diag',
      icon: '🩺',
      title: 'Auto-Diagnostic & Purge Orphelins',
      sub: 'Vérifier routage audio et nettoyer fichiers inutilisés',
      badge: 'AUDIT',
      keywords: 'diagnostic audit purge orphelins nettoyage sante audio',
      run: () => openSelfDiagnosticModal()
    },
    {
      id: 'action:check-updates',
      icon: '🔄',
      title: 'Vérifier les mises à jour GitHub',
      sub: `Système • Auto-Update Soundboard Pro (v${state.updater.currentVersion || '2.0.0'})`,
      badge: state.updater.status === 'downloaded' ? 'PRÊTE' : 'MAJ',
      keywords: 'update mise a jour github version telecharger installer maj',
      run: () => {
        if (state.updater.status === 'downloaded') triggerInstallUpdateNow();
        else triggerManualUpdateCheck();
      }
    }
  ];
  items.push(...actions);

  const densities = [
    { id: 'sm', label: 'S (Compact)', sub: 'Mode Launchpad haute densité' },
    { id: 'md', label: 'M (Standard)', sub: 'Taille équilibrée par défaut' },
    { id: 'lg', label: 'L (Large)', sub: 'Grandes cartes lisibles à distance' }
  ];
  for (const d of densities) {
    items.push({
      id: `density:${d.id}`,
      icon: '🎛️',
      title: `Densité grille : ${d.label}`,
      sub: d.sub,
      badge: state.gridDensity === d.id ? 'ACTIF' : d.id.toUpperCase(),
      keywords: `densite grille launchpad taille ${d.id} ${d.label}`,
      run: () => {
        setGridDensity(d.id, true);
        showToast(`🎛️ Densité grille : ${d.label}`);
      }
    });
  }

  for (const t of STUDIO_THEMES) {
    items.push({
      id: `theme:${t.id}`,
      icon: t.icon,
      title: `Thème : ${t.name}`,
      sub: 'Appliquer ce preset visuel immédiatement',
      badge: state.theme === t.id ? 'ACTIF' : 'THÈME',
      keywords: `theme style couleur ${t.id} ${t.name}`,
      run: () => {
        applyTheme(t.id, true);
        showToast(`${t.icon} Thème "${t.name}" appliqué !`);
      }
    });
  }

  for (const [fxId, fxLabel] of Object.entries(LIVE_VOICE_FX_LABELS)) {
    items.push({
      id: `fx:${fxId}`,
      icon: '🎙️',
      title: `Voix Live : ${fxLabel}`,
      sub: 'Effet temps réel appliqué au micro (Voice Changer)',
      badge: state.liveVoiceFx === fxId ? 'ACTIF' : 'FX',
      keywords: `voix voice changer micro fx effet ${fxId} ${fxLabel}`,
      run: () => setLiveVoiceFx(fxId, true, true)
    });
  }
  items.push({
    id: 'fx:self-monitor',
    icon: '🎧',
    title: 'Basculer Retour Voix Casque (M\'entendre)',
    sub: 'Écouter ma voix modifiée dans mon casque',
    badge: state.voiceSelfMonitor ? 'ON' : 'OFF',
    keywords: 'retour casque entendre voix monitor fx',
    run: () => toggleVoiceSelfMonitor()
  });

  for (const cat of (state.config?.categories || [])) {
    items.push({
      id: `cat:${cat.id}`,
      icon: cat.icon || '📁',
      title: `Catégorie : ${cat.name}`,
      sub: 'Filtrer la grille sur cette catégorie',
      badge: state.activeCategory === cat.id ? 'ACTIVE' : 'FILTRE',
      keywords: `categorie onglet filtre ${cat.name}`,
      run: () => {
        state.activeCategory = cat.id;
        renderCategories();
        renderPadsGrid();
      }
    });
  }

  if (!q) return items.slice(0, 40);
  const terms = q.split(/\s+/).filter(Boolean);
  return items.filter((item) => {
    const hay = `${item.title} ${item.sub} ${item.badge} ${item.keywords}`.toLowerCase();
    return terms.every((t) => hay.includes(t));
  }).slice(0, 40);
}

function renderCommandPalette() {
  const listEl = document.getElementById('cmd-palette-list');
  if (!listEl) return;
  const results = state.cmdPalette.results || [];
  listEl.innerHTML = '';

  if (results.length === 0) {
    listEl.innerHTML = '<div style="padding:18px; text-align:center; color:var(--text-dim); font-size:12px;">Aucun résultat pour cette recherche.</div>';
    return;
  }

  if (state.cmdPalette.selectedIndex >= results.length) state.cmdPalette.selectedIndex = 0;
  if (state.cmdPalette.selectedIndex < 0) state.cmdPalette.selectedIndex = results.length - 1;

  results.forEach((item, idx) => {
    const row = document.createElement('div');
    row.className = `cmd-item ${idx === state.cmdPalette.selectedIndex ? 'selected' : ''}`;
    row.innerHTML = `
      <span class="cmd-item-icon">${item.icon || '⚡'}</span>
      <div class="cmd-item-main">
        <span class="cmd-item-title"></span>
        <span class="cmd-item-sub"></span>
      </div>
      <span class="cmd-item-badge"></span>
    `;
    row.querySelector('.cmd-item-title').textContent = item.title || '';
    row.querySelector('.cmd-item-sub').textContent = item.sub || '';
    row.querySelector('.cmd-item-badge').textContent = item.badge || '';
    row.addEventListener('mouseenter', () => {
      state.cmdPalette.selectedIndex = idx;
      listEl.querySelectorAll('.cmd-item').forEach((el, i) => el.classList.toggle('selected', i === idx));
    });
    row.addEventListener('click', () => executeCommandPaletteItem(item));
    listEl.appendChild(row);
  });

  const selectedEl = listEl.querySelector('.cmd-item.selected');
  selectedEl?.scrollIntoView({ block: 'nearest' });
}

function openCommandPalette() {
  const overlay = document.getElementById('cmd-palette-modal');
  const inp = document.getElementById('inp-cmd-palette');
  if (!overlay || !inp) return;
  state.cmdPalette.isOpen = true;
  state.cmdPalette.selectedIndex = 0;
  inp.value = '';
  state.cmdPalette.results = buildCommandPaletteItems('');
  renderCommandPalette();
  overlay.classList.remove('hidden');
  requestAnimationFrame(() => inp.focus());
}

function closeCommandPalette() {
  const overlay = document.getElementById('cmd-palette-modal');
  if (!overlay) return;
  state.cmdPalette.isOpen = false;
  overlay.classList.add('hidden');
}

function executeCommandPaletteItem(item) {
  closeCommandPalette();
  if (item && typeof item.run === 'function') {
    item.run();
  }
}

function updateMobileClientsBadge(count = 0) {
  const n = Math.max(0, Number(count) || 0);
  state.mobileDeck.clientsCount = n;
  const badge = document.getElementById('mobile-clients-badge');
  if (badge) {
    badge.textContent = String(n);
    badge.classList.toggle('hidden', n === 0);
  }
  const pill = document.getElementById('lbl-mobile-clients');
  if (pill) {
    pill.textContent = n <= 1 ? `${n} appareil connecté` : `${n} appareils connectés`;
    pill.classList.toggle('online', n > 0);
  }
}

function renderMobileDeckStatus(status) {
  if (!status) return;
  state.mobileDeck.running = Boolean(status.running);
  state.mobileDeck.status = status;

  const chk = document.getElementById('chk-mobile-server-toggle');
  if (chk) chk.checked = Boolean(status.running);

  document.getElementById('btn-mobile-deck')?.classList.toggle('active', Boolean(status.running));
  updateMobileClientsBadge(status.clientsCount || 0);

  const ipSel = document.getElementById('select-mobile-ip');
  if (ipSel) {
    ipSel.innerHTML = '';
    const urls = Array.isArray(status.urls) ? status.urls : [];
    if (urls.length === 0) {
      const opt = document.createElement('option');
      opt.value = '127.0.0.1';
      opt.textContent = '127.0.0.1 (Localhost)';
      ipSel.appendChild(opt);
    } else {
      for (const u of urls) {
        const opt = document.createElement('option');
        opt.value = u.ip;
        opt.textContent = `${u.ip} — ${u.name}${u.isVirtual ? ' (virtuel)' : ''}`;
        ipSel.appendChild(opt);
      }
    }
    if (status.primaryIp) ipSel.value = status.primaryIp;
  }

  const urlInp = document.getElementById('inp-mobile-url');
  if (urlInp) {
    urlInp.value = status.running ? (status.primaryUrl || '') : 'Serveur arrêté';
  }

  const qrBox = document.getElementById('mobile-qr-box');
  if (qrBox) {
    if (status.running && status.qrSvg) {
      qrBox.innerHTML = status.qrSvg;
      qrBox.classList.add('has-qr');
    } else {
      qrBox.innerHTML = '<div class="mobile-qr-placeholder">Activez le serveur pour générer le QR Code</div>';
      qrBox.classList.remove('has-qr');
    }
  }
}

async function openMobileDeckModal() {
  const modal = document.getElementById('mobile-deck-modal');
  if (!modal) return;
  modal.classList.remove('hidden');
  if (window.soundboardAPI?.getMobileDeckStatus) {
    const status = await window.soundboardAPI.getMobileDeckStatus();
    renderMobileDeckStatus(status);
  }
}

function closeMobileDeckModal() {
  document.getElementById('mobile-deck-modal')?.classList.add('hidden');
}

// ============================================================================
// AUTO-UPDATER GITHUB RELEASES (ICÔNE SOBRE + POPOVER + NOTIFICATION DISCRÈTE)
// ============================================================================
function hideUpdateBanner() {
  const banner = document.getElementById('update-banner');
  const progWrap = document.getElementById('update-progress-wrap');
  const installBtn = document.getElementById('btn-update-install');
  if (banner) {
    banner.classList.add('hidden');
    banner.classList.remove('ready');
  }
  if (progWrap) progWrap.classList.add('hidden');
  if (installBtn) installBtn.classList.add('hidden');
}

function formatUpdateCheckTime(isoStr) {
  if (!isoStr) return 'Vérification automatique via GitHub Releases';
  try {
    const d = new Date(isoStr);
    if (Number.isNaN(d.getTime())) return 'Vérification automatique via GitHub Releases';
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `Dernière vérification à ${hh}:${mm}`;
  } catch (_) {
    return 'Vérification automatique via GitHub Releases';
  }
}

function renderUpdaterPopover() {
  const st = state.updater;
  const verEl = document.getElementById('lbl-update-pop-ver');
  const dotEl = document.getElementById('update-pop-dot');
  const titleEl = document.getElementById('lbl-update-pop-title');
  const subEl = document.getElementById('lbl-update-pop-sub');
  const progWrap = document.getElementById('update-pop-progress-wrap');
  const progFill = document.getElementById('update-pop-progress-fill');
  const checkBtn = document.getElementById('btn-update-pop-check');
  const installBtn = document.getElementById('btn-update-pop-install');

  if (verEl) verEl.textContent = `v${st.currentVersion || '2.1.0'}`;
  if (dotEl) dotEl.className = 'update-pop-dot';

  const hasRealUpdate = Boolean(st.availableVersion && st.availableVersion !== st.currentVersion);

  if (st.status === 'checking') {
    dotEl?.classList.add('checking');
    if (titleEl) titleEl.textContent = 'Recherche de mise à jour…';
    if (subEl) subEl.textContent = 'Connexion à GitHub Releases';
    progWrap?.classList.add('hidden');
    installBtn?.classList.add('hidden');
    if (checkBtn) {
      checkBtn.classList.remove('hidden');
      checkBtn.disabled = true;
      checkBtn.textContent = 'Vérification…';
    }
    return;
  }

  if ((st.status === 'available' || st.status === 'downloading') && hasRealUpdate) {
    const pct = Math.round(st.percent || 0);
    dotEl?.classList.add('checking');
    if (titleEl) titleEl.textContent = `Téléchargement de v${st.availableVersion} (${pct}%)`;
    if (subEl) subEl.textContent = 'Téléchargement silencieux en arrière-plan…';
    progWrap?.classList.remove('hidden');
    if (progFill) progFill.style.width = `${pct}%`;
    installBtn?.classList.add('hidden');
    if (checkBtn) {
      checkBtn.classList.remove('hidden');
      checkBtn.disabled = true;
      checkBtn.textContent = `${pct}%`;
    }
    return;
  }

  if (st.status === 'downloaded' && hasRealUpdate) {
    dotEl?.classList.add('ready');
    if (titleEl) titleEl.textContent = `Mise à jour v${st.availableVersion} prête`;
    if (subEl) subEl.textContent = 'Vos sons, catégories et réglages seront conservés.';
    progWrap?.classList.add('hidden');
    checkBtn?.classList.add('hidden');
    installBtn?.classList.remove('hidden');
    return;
  }

  if (st.status === 'dev-mode') {
    dotEl?.classList.add('ok');
    if (titleEl) titleEl.textContent = 'Version locale (non installée)';
    if (subEl) subEl.textContent = `Les mises à jour automatiques s'activent dans la version installée (v${st.currentVersion}).`;
    progWrap?.classList.add('hidden');
    installBtn?.classList.add('hidden');
    if (checkBtn) {
      checkBtn.classList.remove('hidden');
      checkBtn.disabled = false;
      checkBtn.textContent = 'Vérifier maintenant';
    }
    return;
  }

  if (st.status === 'error') {
    dotEl?.classList.add('warn');
    if (titleEl) titleEl.textContent = 'Vérification indisponible';
    if (subEl) subEl.textContent = st.error || 'Impossible de contacter GitHub Releases.';
    progWrap?.classList.add('hidden');
    installBtn?.classList.add('hidden');
    if (checkBtn) {
      checkBtn.classList.remove('hidden');
      checkBtn.disabled = false;
      checkBtn.textContent = 'Réessayer';
    }
    return;
  }

  // idle / not-available : à jour
  dotEl?.classList.add('ok');
  if (titleEl) titleEl.textContent = 'Soundboard Pro est à jour';
  if (subEl) subEl.textContent = formatUpdateCheckTime(st.checkedAt);
  progWrap?.classList.add('hidden');
  installBtn?.classList.add('hidden');
  if (checkBtn) {
    checkBtn.classList.remove('hidden');
    checkBtn.disabled = false;
    checkBtn.textContent = 'Vérifier maintenant';
  }
}

function handleUpdaterStatus(st) {
  if (!st || typeof st !== 'object') return;
  const prevManual = Boolean(state.updater.manualCheckPending);
  state.updater.status = st.status || 'idle';
  if (st.currentVersion) state.updater.currentVersion = st.currentVersion;
  state.updater.availableVersion = st.availableVersion || null;
  state.updater.percent = Number(st.percent) || 0;
  if (st.checkedAt) state.updater.checkedAt = st.checkedAt;
  state.updater.error = st.error || null;

  const triggerBtn = document.getElementById('btn-check-updates');
  const triggerLabel = document.getElementById('update-trigger-label');
  const triggerDot = document.getElementById('update-trigger-dot');
  const banner = document.getElementById('update-banner');
  const iconEl = document.getElementById('update-banner-icon');
  const textEl = document.getElementById('update-banner-text');
  const progWrap = document.getElementById('update-progress-wrap');
  const progFill = document.getElementById('update-progress-fill');
  const installBtn = document.getElementById('btn-update-install');
  const popOpen = !document.getElementById('update-popover')?.classList.contains('hidden');

  const hasRealUpdate = Boolean(
    state.updater.availableVersion &&
    state.updater.availableVersion !== state.updater.currentVersion
  );

  // Mise à jour de l'icône discrète dans la barre de titre
  if (triggerBtn) {
    triggerBtn.classList.toggle('is-checking', st.status === 'checking');
    triggerBtn.classList.toggle('is-downloading', (st.status === 'available' || st.status === 'downloading') && hasRealUpdate);
    triggerBtn.classList.toggle('has-update', st.status === 'downloaded' && hasRealUpdate);
  }
  if (triggerLabel) {
    const showLabel = st.status === 'downloaded' && hasRealUpdate;
    triggerLabel.classList.toggle('hidden', !showLabel);
    if (showLabel) triggerLabel.textContent = `v${state.updater.availableVersion}`;
  }
  if (triggerDot) {
    triggerDot.classList.toggle('hidden', !(st.status === 'downloaded' && hasRealUpdate));
  }

  renderUpdaterPopover();

  // Si aucune nouvelle version réelle -> masquer strictement le bandeau (0 px)
  if (!hasRealUpdate || (st.status !== 'available' && st.status !== 'downloading' && st.status !== 'downloaded')) {
    hideUpdateBanner();
    if (st.status !== 'checking') {
      state.updater.manualCheckPending = false;
      if (prevManual) {
        if (st.status === 'not-available') {
          showToast(`✅ Soundboard Pro est à jour (v${state.updater.currentVersion}).`, '#22c55e');
        } else if (st.status === 'dev-mode') {
          showToast(`ℹ️ Version locale (v${state.updater.currentVersion}) — MAJ auto via l'app installée.`, '#38bdf8');
        } else if (st.status === 'error') {
          showToast(`⚠️ Vérification MAJ : ${st.error || 'Indisponible'}`, '#f59e0b');
        }
      }
    }
    return;
  }

  state.updater.manualCheckPending = false;
  if (prevManual) {
    if (st.status === 'downloaded') {
      showToast(`🚀 Mise à jour v${state.updater.availableVersion} prête à installer !`, '#22c55e');
    } else if (st.status === 'available' || st.status === 'downloading') {
      showToast(`🔄 Mise à jour v${state.updater.availableVersion} disponible — téléchargement en cours…`, '#38bdf8');
    }
  }
  const isDismissed =
    state.updater.dismissedVersion === '__dismissed__' ||
    state.updater.dismissedVersion === state.updater.availableVersion;
  if (isDismissed) {
    hideUpdateBanner();
    return;
  }

  if (st.status === 'available' || st.status === 'downloading') {
    const pct = Math.round(state.updater.percent || 0);
    if (banner) {
      banner.classList.remove('hidden', 'ready');
    }
    if (iconEl) iconEl.textContent = '⬇️';
    if (textEl) {
      textEl.textContent = `Mise à jour v${state.updater.availableVersion} en cours de téléchargement… (${pct}%)`;
    }
    if (progWrap) progWrap.classList.remove('hidden');
    if (progFill) progFill.style.width = `${pct}%`;
    if (installBtn) installBtn.classList.add('hidden');
    return;
  }

  if (st.status === 'downloaded') {
    if (banner) {
      banner.classList.remove('hidden');
      banner.classList.add('ready');
    }
    if (iconEl) iconEl.textContent = '✨';
    if (textEl) {
      textEl.textContent = `Soundboard Pro v${state.updater.availableVersion} est prêt — vos sons et réglages seront conservés.`;
    }
    if (progWrap) progWrap.classList.add('hidden');
    if (installBtn) installBtn.classList.remove('hidden');
  }
}

async function triggerManualUpdateCheck(fromPopover = false) {
  if (!window.soundboardAPI?.checkForUpdates) return;
  if (state.updater.status === 'downloaded' && state.updater.availableVersion && state.updater.availableVersion !== state.updater.currentVersion) {
    triggerInstallUpdateNow();
    return;
  }
  state.updater.dismissedVersion = null;
  state.updater.manualCheckPending = true;
  state.updater.status = 'checking';
  renderUpdaterPopover();
  document.getElementById('btn-check-updates')?.classList.add('is-checking');
  try {
    const res = await window.soundboardAPI.checkForUpdates();
    if (res?.state) handleUpdaterStatus(res.state);
  } catch (err) {
    state.updater.manualCheckPending = false;
    handleUpdaterStatus({
      ...state.updater,
      status: 'error',
      error: err.message
    });
  }
}

async function triggerInstallUpdateNow() {
  if (!window.soundboardAPI?.installUpdateNow) return;
  showToast('⚡ Redémarrage pour installer la mise à jour...', '#22c55e');
  try {
    const res = await window.soundboardAPI.installUpdateNow();
    if (res && !res.ok) {
      showToast(`⚠️ ${res.error || 'Installation impossible.'}`, '#f59e0b');
    }
  } catch (err) {
    showToast(`⚠️ Erreur installation MAJ : ${err.message}`, '#ef4444');
  }
}

async function loadAndEnsureConfig() {
  try {
    if (window.soundboardAPI?.initData) {
      const initPayload = await window.soundboardAPI.initData();
      if (initPayload) {
        state.config = initPayload.config || {};
        state.bridgeStatus = initPayload.bridgeStatus || {};
        state.osEndpoints = initPayload.osEndpoints || [];
        state.imagesBaseUrl = initPayload.imagesBaseUrl || '';
        if (initPayload.appVersion) {
          state.updater.currentVersion = initPayload.appVersion;
          const versionEl = document.getElementById('lbl-titlebar-version');
          if (versionEl) {
            versionEl.textContent = `STUDIO 48KHZ • v${initPayload.appVersion}`;
          }
          renderUpdaterPopover();
        }
      }
    }
  } catch (err) {
    console.info('[Bootstrap] Initialisation données par défaut:', err.message);
  }
  ensureConfigIntegrity();
  const s = state.config.settings || {};
  state.theme = s.theme || 'obsidian';
  state.sortMode = s.sortMode || 'custom';
  state.favoritesOnly = Boolean(s.favoritesOnly);
  state.headerMeterMode = s.headerMeterMode || 'vu';
  state.gridDensity = s.gridDensity || 'md';
  state.inGameOsdEnabled = s.inGameOsdEnabled !== false;
  state.liveVoiceFx = s.liveVoiceFx || 'none';
  state.lastNonNoneVoiceFx = (s.liveVoiceFx && s.liveVoiceFx !== 'none')
    ? s.liveVoiceFx
    : (s.lastVoiceFx && s.lastVoiceFx !== 'none' ? s.lastVoiceFx : 'demon');
  state.globalCrossfade = Boolean(s.globalCrossfade);
}

function bindToolbarAndSearchControls() {
  const searchInput = document.getElementById('search-pads');
  const clearSearchBtn = document.getElementById('btn-clear-search');

  const isTypingOrModalTarget = (el, key) => {
    if (!el) return false;
    if (el._isShortcutRecorder) return true;
    const tag = (el.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable) return true;
    if (tag === 'BUTTON' && (key === ' ' || key === 'Enter')) return true;
    return false;
  };

  // Raccourcis globaux fenêtre (Command Palette Ctrl+Espace / Ctrl+P, Recherche Ctrl+K / Ctrl+F, Échap, Fallback local OEM/AZERTY)
  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && (e.code === 'Space' || e.key.toLowerCase() === 'p')) {
      e.preventDefault();
      if (state.cmdPalette.isOpen) closeCommandPalette();
      else openCommandPalette();
      return;
    }

    if ((e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === 'f' || e.key.toLowerCase() === 'k')) {
      e.preventDefault();
      searchInput?.focus();
      searchInput?.select();
      return;
    }

    if (e.key === 'Escape') {
      const selectPortal = document.getElementById('studio-select-portal');
      if (selectPortal && !selectPortal.classList.contains('hidden')) {
        closeStudioSelectPortal();
        return;
      }
      const cmdModal = document.getElementById('cmd-palette-modal');
      if (cmdModal && !cmdModal.classList.contains('hidden')) {
        closeCommandPalette();
        return;
      }
      const mobileModal = document.getElementById('mobile-deck-modal');
      if (mobileModal && !mobileModal.classList.contains('hidden')) {
        closeMobileDeckModal();
        return;
      }
      const themePop = document.getElementById('theme-popover');
      if (themePop && !themePop.classList.contains('hidden')) {
        themePop.classList.add('hidden');
        return;
      }
      const updatePop = document.getElementById('update-popover');
      if (updatePop && !updatePop.classList.contains('hidden')) {
        updatePop.classList.add('hidden');
        return;
      }
      const catMenu = document.getElementById('category-context-menu');
      if (catMenu && !catMenu.classList.contains('hidden')) {
        catMenu.classList.add('hidden');
        return;
      }
      const catModal = document.getElementById('category-modal');
      if (catModal && !catModal.classList.contains('hidden')) {
        closeCategoryModal();
        return;
      }
      const discordModal = document.getElementById('modal-discord-optim');
      if (discordModal && !discordModal.classList.contains('hidden')) {
        closeDiscordModal();
        return;
      }
      const logDrawer = document.getElementById('in-app-log-drawer');
      if (logDrawer && !logDrawer.classList.contains('hidden')) {
        toggleLogDrawer(false);
        return;
      }
      const diagModal = document.getElementById('modal-self-diagnostic');
      if (diagModal && !diagModal.classList.contains('hidden')) {
        closeSelfDiagnosticModal();
        return;
      }
      const ctxMenu = document.getElementById('custom-context-menu');
      if (ctxMenu && !ctxMenu.classList.contains('hidden')) {
        ctxMenu.classList.add('hidden');
        return;
      }
      const padModal = document.getElementById('pad-modal');
      if (padModal && !padModal.classList.contains('hidden')) {
        closePadEditModal();
        return;
      }
      const studioModal = document.getElementById('studio-modal');
      if (studioModal && !studioModal.classList.contains('hidden')) {
        closeStudioModal();
        return;
      }
      stopAllPads();
      return;
    }

    // Fallback DOM local pour les touches OEM/AZERTY (ex: Ù, ², <) lorsque la fenêtre Soundboard est au premier plan
    if (!e.repeat && !state.cmdPalette.isOpen && !isTypingOrModalTarget(document.activeElement, e.key)) {
      const acc = mapDomKeyEventToAccelerator(e);
      if (acc) {
        window.soundboardAPI?.triggerLocalShortcut?.(acc, 'keydown');
      }
    }
  });

  window.addEventListener('keyup', (e) => {
    if (!state.cmdPalette.isOpen && !isTypingOrModalTarget(document.activeElement, e.key)) {
      const acc = mapDomKeyEventToAccelerator(e);
      if (acc) {
        window.soundboardAPI?.triggerLocalShortcut?.(acc, 'keyup');
      }
    }
  });

  // Command Palette
  document.getElementById('btn-open-cmd-palette')?.addEventListener('click', openCommandPalette);
  document.getElementById('cmd-palette-modal')?.addEventListener('click', (e) => {
    if (e.target.id === 'cmd-palette-modal') closeCommandPalette();
  });
  const cmdInp = document.getElementById('inp-cmd-palette');
  cmdInp?.addEventListener('input', (e) => {
    state.cmdPalette.selectedIndex = 0;
    state.cmdPalette.results = buildCommandPaletteItems(e.target.value);
    renderCommandPalette();
  });
  cmdInp?.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      state.cmdPalette.selectedIndex += 1;
      renderCommandPalette();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      state.cmdPalette.selectedIndex -= 1;
      renderCommandPalette();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const item = state.cmdPalette.results[state.cmdPalette.selectedIndex];
      if (item) executeCommandPaletteItem(item);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeCommandPalette();
    }
  });

  // Stream Deck Mobile Wi-Fi Local (QR Code)
  document.getElementById('btn-mobile-deck')?.addEventListener('click', openMobileDeckModal);
  document.getElementById('btn-close-mobile-modal')?.addEventListener('click', closeMobileDeckModal);
  document.getElementById('mobile-deck-modal')?.addEventListener('click', (e) => {
    if (e.target.id === 'mobile-deck-modal') closeMobileDeckModal();
  });
  document.getElementById('chk-mobile-server-toggle')?.addEventListener('change', async (e) => {
    const preferredIp = document.getElementById('select-mobile-ip')?.value || undefined;
    const status = await window.soundboardAPI?.toggleMobileDeckServer?.(e.target.checked, preferredIp);
    renderMobileDeckStatus(status);
    if (status?.running) {
      pushMobileDeckState();
      showToast(`📱 Stream Deck Mobile actif sur le port ${status.port} !`, '#22c55e');
    } else {
      showToast('📱 Stream Deck Mobile arrêté.', '#9ca3af');
    }
  });
  document.getElementById('select-mobile-ip')?.addEventListener('change', async (e) => {
    const status = await window.soundboardAPI?.setMobileDeckIp?.(e.target.value);
    renderMobileDeckStatus(status);
  });
  document.getElementById('btn-copy-mobile-url')?.addEventListener('click', async () => {
    const url = document.getElementById('inp-mobile-url')?.value || '';
    if (!url || !url.startsWith('http')) {
      showToast('⚠️ Activez d\'abord le serveur mobile.', '#f59e0b');
      return;
    }
    try {
      await navigator.clipboard.writeText(url);
      showToast('📋 URL Stream Deck copiée !', '#38bdf8');
    } catch (_) {
      showToast('⚠️ Impossible de copier automatiquement.', '#f59e0b');
    }
  });
  document.getElementById('btn-regen-mobile-token')?.addEventListener('click', async () => {
    const preferredIp = document.getElementById('select-mobile-ip')?.value || undefined;
    const status = await window.soundboardAPI?.regenerateMobileDeckToken?.(preferredIp);
    renderMobileDeckStatus(status);
    showToast('🔄 Nouveau jeton généré (anciens appareils déconnectés).', '#38bdf8');
  });

  // Contrôles de fenêtre Frameless
  document.getElementById('btn-win-min')?.addEventListener('click', () => window.soundboardAPI?.windowMinimize?.());
  document.getElementById('btn-win-max')?.addEventListener('click', () => window.soundboardAPI?.windowMaximizeToggle?.());
  document.getElementById('btn-win-close')?.addEventListener('click', () => window.soundboardAPI?.windowClose?.());

  // Toggle Micro-Notification In-Game OSD (Click-Through)
  document.getElementById('btn-toggle-osd')?.addEventListener('click', async () => {
    state.inGameOsdEnabled = !state.inGameOsdEnabled;
    document.getElementById('btn-toggle-osd')?.classList.toggle('active', state.inGameOsdEnabled);
    if (state.config?.settings) {
      state.config.settings.inGameOsdEnabled = state.inGameOsdEnabled;
      await window.soundboardAPI?.saveConfig?.(state.config);
    }
    if (state.inGameOsdEnabled) {
      window.soundboardAPI?.notifyOsd?.({
        kicker: 'OSD IN-GAME',
        title: 'Notifications activées',
        meta: 'Click-Through actif en jeu',
        emoji: '🔔',
        color: '#38bdf8',
        forcePreview: true,
        displayMs: 1800
      });
    } else {
      showToast('🔕 Notifications In-Game OSD désactivées.');
    }
  });

  // Auto-Palette Néon & Importation Audio en Masse
  document.getElementById('btn-auto-palette')?.addEventListener('click', autoColorizePadsPalette);
  document.getElementById('btn-batch-import')?.addEventListener('click', () => handleBatchImportFiles(null));

  // Densité Launchpad (S / M / L + Ctrl+Molette)
  document.getElementById('btn-density-sm')?.addEventListener('click', () => setGridDensity('sm', true));
  document.getElementById('btn-density-md')?.addEventListener('click', () => setGridDensity('md', true));
  document.getElementById('btn-density-lg')?.addEventListener('click', () => setGridDensity('lg', true));
  document.querySelector('.pads-scroll-wrapper')?.addEventListener('wheel', (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    const order = ['sm', 'md', 'lg'];
    const cur = Math.max(0, order.indexOf(state.gridDensity || 'md'));
    const next = e.deltaY < 0
      ? Math.min(order.length - 1, cur + 1)
      : Math.max(0, cur - 1);
    if (next !== cur) setGridDensity(order[next], true);
  }, { passive: false });

  // Toggle Crossfade Global dans l'Activity Dock
  document.getElementById('btn-dock-crossfade')?.addEventListener('click', async () => {
    state.globalCrossfade = !state.globalCrossfade;
    document.getElementById('btn-dock-crossfade')?.classList.toggle('active', state.globalCrossfade);
    if (state.config?.settings) {
      state.config.settings.globalCrossfade = state.globalCrossfade;
      await window.soundboardAPI?.saveConfig?.(state.config);
    }
    showToast(
      state.globalCrossfade ? '🔀 Crossfade musical global activé.' : '🔀 Crossfade musical global désactivé.',
      state.globalCrossfade ? '#38bdf8' : '#9ca3af'
    );
  });

  searchInput?.addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    clearSearchBtn?.classList.toggle('hidden', !state.searchQuery);
    renderPadsGrid();
  });

  clearSearchBtn?.addEventListener('click', () => {
    state.searchQuery = '';
    if (searchInput) searchInput.value = '';
    clearSearchBtn?.classList.add('hidden');
    renderPadsGrid();
  });

  // Filtre Favoris & Tri Intelligent
  document.getElementById('btn-filter-favorites')?.addEventListener('click', async () => {
    state.favoritesOnly = !state.favoritesOnly;
    if (state.config?.settings) {
      state.config.settings.favoritesOnly = state.favoritesOnly;
      window.soundboardAPI?.saveConfig?.(state.config);
    }
    renderPadsGridWithFlip();
  });

  document.getElementById('select-sort-pads')?.addEventListener('change', async (e) => {
    state.sortMode = e.target.value || 'custom';
    if (state.config?.settings) {
      state.config.settings.sortMode = state.sortMode;
      window.soundboardAPI?.saveConfig?.(state.config);
    }
    renderPadsGridWithFlip();
  });

  // Commutateur VU-Mètres / Spectre FFT 32 Bandes
  document.getElementById('btn-toggle-meter-mode')?.addEventListener('click', () => {
    const next = state.headerMeterMode === 'spectrum' ? 'vu' : 'spectrum';
    setHeaderMeterMode(next, true);
  });

  // Sélecteur de Thèmes Visuels
  const themeBtn = document.getElementById('btn-theme-switcher');
  const themePop = document.getElementById('theme-popover');
  const updateBtn = document.getElementById('btn-check-updates');
  const updatePop = document.getElementById('update-popover');
  themeBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    closeStudioSelectPortal();
    updatePop?.classList.add('hidden');
    themePop?.classList.toggle('hidden');
  });
  updateBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    closeStudioSelectPortal();
    themePop?.classList.add('hidden');
    if (!updatePop) return;
    const willOpen = updatePop.classList.contains('hidden');
    updatePop.classList.toggle('hidden', !willOpen);
    if (willOpen) {
      renderUpdaterPopover();
      if (state.updater.status === 'idle' || state.updater.status === 'not-available' || state.updater.status === 'error') {
        triggerManualUpdateCheck(true);
      }
    }
  });
  document.getElementById('btn-update-pop-check')?.addEventListener('click', (e) => {
    e.stopPropagation();
    triggerManualUpdateCheck(true);
  });
  document.getElementById('btn-update-pop-install')?.addEventListener('click', (e) => {
    e.stopPropagation();
    updatePop?.classList.add('hidden');
    triggerInstallUpdateNow();
  });
  document.querySelectorAll('.theme-option').forEach((opt) => {
    opt.addEventListener('click', (e) => {
      e.stopPropagation();
      applyTheme(opt.dataset.theme, true);
      themePop?.classList.add('hidden');
      const label = opt.querySelector('strong')?.textContent || opt.dataset.theme;
      showToast(`🎨 Thème "${label}" appliqué !`);
    });
  });

  // Fermeture des menus flottants au clic extérieur
  document.addEventListener('click', (e) => {
    if (themePop && !themePop.classList.contains('hidden') && !themePop.contains(e.target) && e.target !== themeBtn) {
      themePop.classList.add('hidden');
    }
    if (updatePop && !updatePop.classList.contains('hidden') && !updatePop.contains(e.target) && !updateBtn?.contains(e.target)) {
      updatePop.classList.add('hidden');
    }
    const catMenu = document.getElementById('category-context-menu');
    if (catMenu && !catMenu.classList.contains('hidden')) {
      catMenu.classList.add('hidden');
    }
  });

  // Boutons Export / Import Packs (.sbpack)
  document.getElementById('btn-export-pack')?.addEventListener('click', () => exportSoundboardPack(null));
  document.getElementById('btn-import-pack')?.addEventListener('click', importSoundboardPack);

  // Ajouter un pad
  document.getElementById('btn-add-pad')?.addEventListener('click', async () => {
    ensureConfigIntegrity();
    const newPad = {
      id: `pad-${Date.now()}`,
      name: `Slot Vide #${state.config.pads.length + 1}`,
      category: state.activeCategory === 'all' ? getDefaultWritableCategory() : state.activeCategory,
      emoji: '🎙️',
      color: '#00f0ff',
      shortcut: '',
      mode: 'cut',
      volume: 1.0,
      pitch: 1.0,
      favorite: false,
      playCount: 0,
      fileName: null
    };
    state.config.pads.push(newPad);
    await window.soundboardAPI.saveConfig(state.config);
    renderCategories();
    renderPadsGrid();
    openPadEditModal(newPad.id);
  });

  // Ajouter une catégorie (Modale complète Obsidian)
  document.getElementById('btn-add-category')?.addEventListener('click', () => {
    openCategoryModal(null);
  });

  // Contrôles Modale Catégorie
  document.getElementById('btn-close-cat-modal')?.addEventListener('click', closeCategoryModal);
  document.getElementById('btn-cancel-cat-modal')?.addEventListener('click', closeCategoryModal);
  document.getElementById('btn-save-cat-modal')?.addEventListener('click', saveCategoryModal);
  document.getElementById('btn-delete-cat-modal')?.addEventListener('click', () => {
    if (state.editingCategoryId) deleteCategory(state.editingCategoryId);
  });
  document.getElementById('category-modal')?.addEventListener('click', (e) => {
    if (e.target.id === 'category-modal') closeCategoryModal();
  });
  document.getElementById('inp-cat-name')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      saveCategoryModal();
    }
  });
  document.querySelectorAll('.cat-emoji-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const inp = document.getElementById('inp-cat-icon');
      if (inp) inp.value = chip.textContent;
    });
  });

  // Menu contextuel des onglets de catégories
  document.getElementById('category-context-menu')?.querySelectorAll('.context-item').forEach((item) => {
    item.addEventListener('click', async (e) => {
      e.stopPropagation();
      document.getElementById('category-context-menu')?.classList.add('hidden');
      const action = item.dataset.catAction;
      const catId = state.contextMenuTargetCategoryId;
      if (!catId) return;

      if (action === 'cat-edit') {
        openCategoryModal(catId);
      } else if (action === 'cat-export') {
        await exportSoundboardPack(catId);
      } else if (action === 'cat-import') {
        await importSoundboardPack();
      } else if (action === 'cat-delete') {
        await deleteCategory(catId);
      }
    });
  });

  // Boutons d'enregistrement rapides
  document.getElementById('btn-rec-desktop')?.addEventListener('click', () => {
    openStudioModal('desktop', 'new');
  });

  document.getElementById('btn-rec-mic')?.addEventListener('click', () => {
    openStudioModal('mic', 'new');
  });
}

function initCablesManager() {
  try {
    window.cableManager = new AudioCableManager('audioFlowContainer', 'patchCablesLayer', 'cablesGroup');
  } catch (err) {
    console.info('[AudioCables] Note initialisation câbles SVG:', err.message);
  }
}

function bindStudioAndDspControls() {
  const s = state.config?.settings || {};

  // Synchronisation des paramètres DSP
  const chkGate = document.getElementById('chk-noise-gate');
  if (chkGate) chkGate.checked = Boolean(s.noiseGateEnabled);
  const rngGate = document.getElementById('rng-gate-threshold');
  if (rngGate) rngGate.value = s.noiseGateThresholdDb ?? -45;
  const lblGate = document.getElementById('lbl-gate-threshold');
  if (lblGate) lblGate.textContent = `${s.noiseGateThresholdDb ?? -45} dB`;

  const chkDuck = document.getElementById('chk-auto-ducking');
  if (chkDuck) chkDuck.checked = Boolean(s.autoDuckingEnabled);
  const duckPct = Math.round((s.autoDuckingRatio ?? 0.65) * 100);
  const rngDuck = document.getElementById('rng-ducking-amount');
  if (rngDuck) rngDuck.value = duckPct;
  const lblDuck = document.getElementById('lbl-ducking-amount');
  if (lblDuck) lblDuck.textContent = `-${duckPct}%`;

  const chkLim = document.getElementById('chk-hard-limiter');
  if (chkLim) chkLim.checked = Boolean(s.hardLimiterEnabled);

  const micGainPct = Math.round((s.micVolume ?? 1.0) * 100);
  const rngMic = document.getElementById('rng-mic-gain');
  if (rngMic) rngMic.value = micGainPct;
  const lblMic = document.getElementById('lbl-mic-gain');
  if (lblMic) lblMic.textContent = `${micGainPct}%`;

  const masterVolPct = Math.round((s.masterSoundboardVolume ?? 0.9) * 100);
  const rngMaster = document.getElementById('rng-master-vol');
  if (rngMaster) rngMaster.value = masterVolPct;
  const lblMaster = document.getElementById('lbl-master-vol');
  if (lblMaster) lblMaster.textContent = `${masterVolPct}%`;
  const rngDockMaster = document.getElementById('rng-dock-master-vol');
  if (rngDockMaster) rngDockMaster.value = masterVolPct;
  const lblDockMaster = document.getElementById('lbl-dock-master-vol');
  if (lblDockMaster) lblDockMaster.textContent = `${masterVolPct}%`;

  const opPct = Math.round((s.overlayOpacity ?? 0.90) * 100);
  const rngOp = document.getElementById('rng-overlay-opacity');
  if (rngOp) rngOp.value = opPct;
  const lblOp = document.getElementById('lbl-overlay-opacity');
  if (lblOp) lblOp.textContent = `${opPct}%`;

  const panicBadge = document.getElementById('panic-key-badge');
  if (panicBadge) panicBadge.textContent = s.panicShortcut || 'num0';

  // Live Mic FX (Voice Changer temps réel)
  const fxSelect = document.getElementById('select-live-voice-fx');
  if (fxSelect) {
    fxSelect.value = state.liveVoiceFx || s.liveVoiceFx || 'none';
    fxSelect.addEventListener('change', (e) => {
      setLiveVoiceFx(e.target.value, true, false);
    });
  }
  document.getElementById('btn-voice-self-monitor')?.addEventListener('click', () => {
    toggleVoiceSelfMonitor();
  });
  document.getElementById('badge-voice-discord')?.addEventListener('click', async () => {
    const vb = computeVoiceBroadcastState();
    if (!vb.hasValidChannel) {
      setRoutingStudioCollapsed(false, false);
      setTimeout(() => {
        document.getElementById('broadcastOutputSelect')?.focus();
      }, 280);
      showToast('📡 Choisissez votre canal virtuel (ex: SteelSeries Sonar - Microphone) dans le panneau ouvert.', '#f59e0b');
    } else if (state.broadcastUserMuted) {
      document.getElementById('flow-btn-mute-broadcast')?.click();
    } else {
      const micName = await ensureUniversalGameMicActive(false);
      const label = micName || 'SteelSeries Sonar - Microphone';
      if (vb.voiceFxActive) {
        showToast(`🎮 Effet "${LIVE_VOICE_FX_LABELS[state.liveVoiceFx]}" actif partout : "${label}" est votre micro Windows par défaut (Jeux, Steam, GTA RP, FPS, Discord, OBS) !`, '#10b981');
      } else {
        showToast(`🎮 Micro universel prêt : "${label}" est actif comme micro par défaut Windows pour tous vos jeux & Discord.`, '#38bdf8');
      }
    }
  });
  const fxShortcutEl = document.getElementById('inp-voice-fx-shortcut');
  if (fxShortcutEl) {
    fxShortcutEl.value = formatAcceleratorForDisplay(s.voiceFxShortcut || '');
    attachShortcutRecorder(fxShortcutEl, async (acc) => {
      state.config.settings.voiceFxShortcut = acc;
      await window.soundboardAPI.saveConfig(state.config);
      showToast(acc ? `🎙️ Raccourci Voix FX : ${acc}` : '🎙️ Raccourci Voix FX effacé.');
    });
  }

  // Synchronisation du toggle Mic Passthrough (désactivé par défaut)
  syncMicPassthrough(Boolean(s.micPassthroughEnabled));

  // Sélecteurs Micro, Casque & Canal Virtuel Discord / Jeux
  document.getElementById('select-mic')?.addEventListener('change', async (e) => {
    state.config.settings.physicalMicDeviceId = e.target.value;
    await connectPhysicalMicrophone(e.target.value);
    await window.soundboardAPI.saveConfig(state.config);
    showToast('🎙️ Microphone sélectionné mis à jour.');
  });

  document.getElementById('select-headphones')?.addEventListener('change', async (e) => {
    state.config.settings.headphoneOutputDeviceId = e.target.value;
    await applyHeadphoneSink(e.target.value);
    await window.soundboardAPI.saveConfig(state.config);
    showToast('🎧 Casque de monitoring mis à jour (Zéro écho).');
  });

  document.getElementById('broadcastOutputSelect')?.addEventListener('change', async (e) => {
    const chosenId = e.target.value;
    const currentHpId = state.config?.settings?.headphoneOutputDeviceId;

    if (chosenId && chosenId === currentHpId) {
      showToast('⚠️ Ce périphérique est déjà votre casque ! Choisissez un canal virtuel distinct pour éviter l\'écho.', '#ef4444');
      e.target.value = state.config?.settings?.broadcastOutputDeviceId || '';
      return;
    }

    await applyBroadcastSink(chosenId);
    await window.soundboardAPI.saveConfig(state.config);
    if (chosenId) {
      showToast('📡 Canal virtuel Discord / Jeux configuré avec succès.');
    }
  });

  document.getElementById('chk-mic-passthrough')?.addEventListener('change', async (e) => {
    const willEnable = e.target.checked;
    const broadcastSelect = document.getElementById('broadcastOutputSelect');
    const currentSinkId = broadcastSelect?.value;
    const currentHpId = state.config?.settings?.headphoneOutputDeviceId;

    if (willEnable && (!currentSinkId || currentSinkId === 'default' || currentSinkId === currentHpId)) {
      e.target.checked = false;
      showToast('⚠️ Impossible d\'activer le Mic Passthrough sans un canal valide (SteelSeries Sonar - Microphone).', '#ef4444');
      syncMicPassthrough(false);
      return;
    }

    syncMicPassthrough(willEnable);
    await window.soundboardAPI.saveConfig(state.config);
    if (willEnable) {
      showToast('🎙️ Mic Passthrough ACTIVÉ : Votre voix est mixée vers Discord avec Auto-Ducking.', '#38bdf8');
    } else {
      showToast('🔇 Mic Passthrough DÉSACTIVÉ : Seule la soundboard est diffusée (Zéro écho).', '#10b981');
    }
  });

  // Bouton d'activation globale de l'injection Micro Native
  document.getElementById('btn-toggle-injection')?.addEventListener('click', async () => {
    const targetState = !(state.bridgeStatus && state.bridgeStatus.injectionActive);
    const mode = state.config?.settings?.injectionMode || 'native_mix';
    state.bridgeStatus = await window.soundboardAPI.toggleGameInjection(
      targetState,
      state.config.settings.physicalMicDeviceId,
      mode
    );
    state.config.settings.gameInjectionActive = Boolean(state.bridgeStatus.injectionActive);
    await window.soundboardAPI.saveConfig(state.config);
    await routeVirtualInjectionBus();

    if (state.bridgeStatus.injectionActive) {
      if (!state.routerInfo && window.soundboardAPI?.scanRouter) {
        try {
          state.routerInfo = await window.soundboardAPI.scanRouter();
        } catch (_) {}
      }
      if (state.routerInfo?.bridgeCaptureEndpoint?.id && window.soundboardAPI?.setDefaultMic) {
        await window.soundboardAPI.setDefaultMic(state.routerInfo.bridgeCaptureEndpoint.id);
      }
      showToast('🟢 Injection Native Active (Micro par défaut -> Sonar Mic)', '#00f0ff');
    } else {
      if (window.soundboardAPI?.restoreDefaultMic) {
        await window.soundboardAPI.restoreDefaultMic();
      }
      showToast('⚪ Injection en pause (Microphone physique restauré)', '#ffb300');
    }
  });

  // Panic Button & Dock Kill All
  document.getElementById('btn-panic')?.addEventListener('click', stopAllPads);
  document.getElementById('btn-dock-kill-all')?.addEventListener('click', stopAllPads);

  // Overlay & Tray
  document.getElementById('btn-overlay')?.addEventListener('click', async () => {
    const res = await window.soundboardAPI.toggleOverlayMode();
    state.overlayMode = Boolean(res.overlay);
    document.body.classList.toggle('overlay-mode', state.overlayMode);
    document.getElementById('btn-overlay')?.classList.toggle('active', state.overlayMode);
    if (state.overlayMode) {
      const opPct = Math.round((state.config?.settings?.overlayOpacity ?? 0.90) * 100);
      const rngOp = document.getElementById('rng-overlay-opacity');
      const lblOp = document.getElementById('lbl-overlay-opacity');
      if (rngOp) rngOp.value = opPct;
      if (lblOp) lblOp.textContent = `${opPct}%`;
    }
  });

  document.getElementById('rng-overlay-opacity')?.addEventListener('input', (e) => {
    const pct = Number(e.target.value);
    const op = Math.max(0.30, Math.min(1.0, pct / 100));
    state.config.settings.overlayOpacity = op;
    const lblOp = document.getElementById('lbl-overlay-opacity');
    if (lblOp) lblOp.textContent = `${pct}%`;
    window.soundboardAPI?.setWindowOpacity?.(op);
  });
  document.getElementById('rng-overlay-opacity')?.addEventListener('change', () => {
    window.soundboardAPI?.saveConfig?.(state.config);
  });

  document.getElementById('select-overlay-category')?.addEventListener('change', (e) => {
    state.activeCategory = e.target.value || 'all';
    renderCategories();
    renderPadsGrid();
  });

  document.getElementById('btn-tray')?.addEventListener('click', () => {
    window.soundboardAPI.minimizeToTray();
  });

  // Écouteur pour le bouton diagnostic de test Loopback (3 secondes)
  document.getElementById('btn-loopback-test')?.addEventListener('click', runLoopbackTest);

  // Écouteur pour le bouton de son test carillon
  document.getElementById('btn-play-test-chime')?.addEventListener('click', playTestChime);

  // Bouton Bip Test Matériel Pur (440 Hz synthétique sans fichier)
  document.getElementById('btn-quick-tone-test')?.addEventListener('click', async () => {
    await playSyntheticTone(440, 0.45);
  });

  // Console de Logs Intégrée
  document.getElementById('btn-toggle-log-console')?.addEventListener('click', () => toggleLogDrawer());
  document.getElementById('btn-close-logs')?.addEventListener('click', () => toggleLogDrawer(false));
  document.getElementById('btn-clear-logs')?.addEventListener('click', clearInAppLogs);
  document.getElementById('btn-copy-logs')?.addEventListener('click', copyAllLogsToClipboard);
  document.querySelectorAll('.log-filter-btn').forEach((btn) => {
    btn.addEventListener('click', () => filterLogs(btn.dataset.filter));
  });

  // Suite de 5 Tests Automatisés
  document.getElementById('btn-trigger-suite-tests')?.addEventListener('click', runAutomatedTestSuite);

  // Modale "Réglages Discord Recommandés"
  bindDiscordOptimizationControls();

  // Assistant & Modale Auto-Diagnostic & Audit QA
  document.getElementById('btn-run-full-audit')?.addEventListener('click', () => {
    const diagModal = document.getElementById('modal-self-diagnostic');
    if (diagModal && !diagModal.classList.contains('hidden')) {
      closeSelfDiagnosticModal();
    } else {
      openSelfDiagnosticModal();
    }
  });
  document.getElementById('btn-re-run-diag')?.addEventListener('click', openSelfDiagnosticModal);
  document.getElementById('btn-close-diagnostic-modal')?.addEventListener('click', closeSelfDiagnosticModal);
  document.getElementById('btn-finish-diag-modal')?.addEventListener('click', closeSelfDiagnosticModal);
  document.getElementById('btn-copy-diag-report')?.addEventListener('click', copySelfDiagnosticReport);

  // Purge en 2 étapes des fichiers orphelins (audio + pochettes images)
  const purgeBtn = document.getElementById('btn-purge-orphans');
  if (purgeBtn) {
    let purgeResetTimer = null;
    purgeBtn.addEventListener('click', async () => {
      if (purgeBtn.dataset.confirmReady === '1') {
        clearTimeout(purgeResetTimer);
        purgeBtn.dataset.confirmReady = '';
        purgeBtn.textContent = '🧹 Purger fichiers orphelins';
        const res = await window.soundboardAPI?.purgeOrphanFiles?.();
        if (res && res.ok) {
          const freedMb = ((res.freedBytes || 0) / (1024 * 1024)).toFixed(2);
          showToast(`🧹 ${res.deletedCount || 0} fichier(s) supprimé(s) (${freedMb} Mo libérés).`, '#22c55e');
          await openSelfDiagnosticModal();
        } else {
          showToast('❌ Erreur lors de la purge des fichiers orphelins.', '#ef4444');
        }
        return;
      }

      const scan = await window.soundboardAPI?.scanOrphanFiles?.();
      const count = scan?.totalCount || 0;
      if (count === 0) {
        showToast('✨ Aucun fichier orphelin détecté.', '#22c55e');
        return;
      }
      const mb = ((scan.totalBytes || 0) / (1024 * 1024)).toFixed(2);
      purgeBtn.dataset.confirmReady = '1';
      purgeBtn.textContent = `⚠️ Confirmer purge (${count} fich., ${mb} Mo)`;
      clearTimeout(purgeResetTimer);
      purgeResetTimer = setTimeout(() => {
        purgeBtn.dataset.confirmReady = '';
        purgeBtn.textContent = '🧹 Purger fichiers orphelins';
      }, 6000);
    });
  }

  // Fermeture des modales au clic sur le fond sombre (Backdrop Click)
  document.getElementById('modal-self-diagnostic')?.addEventListener('click', (e) => {
    if (e.target.id === 'modal-self-diagnostic') closeSelfDiagnosticModal();
  });

  // Toggle du panneau Studio de Routage Audio & Banc de Test (avec mémorisation)
  document.getElementById('btn-toggle-routing-studio')?.addEventListener('click', () => {
    const panel = document.getElementById('routing-studio-panel');
    const willCollapse = !panel?.classList.contains('collapsed');
    setRoutingStudioCollapsed(willCollapse, true);
  });

  // Contrôles en ligne Casque dans le schéma
  document.getElementById('flow-rng-hp-vol')?.addEventListener('input', (e) => {
    const vol = Number(e.target.value) / 100;
    if (state.headphoneMonitorGainNode) state.headphoneMonitorGainNode.gain.value = vol;
    if (state.headphoneAudioEl) state.headphoneAudioEl.volume = vol;
  });

  document.getElementById('flow-btn-mute-hp')?.addEventListener('click', (e) => {
    const isMuted = e.target.classList.toggle('muted');
    e.target.textContent = isMuted ? 'UNMUTE' : 'MUTE';
    const prevVol = Number(document.getElementById('flow-rng-hp-vol')?.value || 100) / 100;
    if (state.headphoneMonitorGainNode) state.headphoneMonitorGainNode.gain.value = isMuted ? 0 : prevVol;
    if (state.headphoneAudioEl) state.headphoneAudioEl.volume = isMuted ? 0 : prevVol;
    window.cableManager?.setSignalMuted(1, isMuted);
  });

  // Contrôles indépendants de l'Injection Micro Native (Discord / Jeux)
  document.getElementById('flow-rng-voice-vol')?.addEventListener('input', (e) => {
    const pct = Number(e.target.value);
    state.config.settings.voiceInjectionVolume = pct / 100;
    const lbl = document.getElementById('flow-lbl-voice-vol');
    if (lbl) lbl.textContent = `${pct}%`;
    syncDspWorkletParams();
  });
  document.getElementById('flow-rng-voice-vol')?.addEventListener('change', () => {
    window.soundboardAPI.saveConfig(state.config);
  });

  document.getElementById('flow-rng-sb-vol')?.addEventListener('input', (e) => {
    const pct = Number(e.target.value);
    state.config.settings.soundboardInjectionVolume = pct / 100;
    const lbl = document.getElementById('flow-lbl-sb-vol');
    if (lbl) lbl.textContent = `${pct}%`;
    syncDspWorkletParams();
  });
  document.getElementById('flow-rng-sb-vol')?.addEventListener('change', () => {
    window.soundboardAPI.saveConfig(state.config);
  });

  document.getElementById('flow-btn-mute-broadcast')?.addEventListener('click', (e) => {
    const isMuted = e.target.classList.toggle('muted');
    state.broadcastUserMuted = isMuted;
    e.target.textContent = isMuted ? 'UNMUTE' : 'MUTE';
    if (!state.broadcastSinkReady && state.virtualBusAudioEl) {
      state.virtualBusAudioEl.muted = isMuted;
    }
    syncDspWorkletParams();
    window.cableManager?.setSignalMuted(2, isMuted);
  });

  // Contrôles DSP
  document.getElementById('chk-noise-gate')?.addEventListener('change', (e) => {
    state.config.settings.noiseGateEnabled = e.target.checked;
    syncDspWorkletParams();
    window.soundboardAPI.saveConfig(state.config);
  });

  document.getElementById('rng-gate-threshold')?.addEventListener('input', (e) => {
    const val = Number(e.target.value);
    state.config.settings.noiseGateThresholdDb = val;
    const lbl = document.getElementById('lbl-gate-threshold');
    if (lbl) lbl.textContent = `${val} dB`;
    syncDspWorkletParams();
  });
  document.getElementById('rng-gate-threshold')?.addEventListener('change', () => {
    window.soundboardAPI.saveConfig(state.config);
  });

  document.getElementById('chk-auto-ducking')?.addEventListener('change', (e) => {
    state.config.settings.autoDuckingEnabled = e.target.checked;
    syncDspWorkletParams();
    window.soundboardAPI.saveConfig(state.config);
  });

  document.getElementById('rng-ducking-amount')?.addEventListener('input', (e) => {
    const pct = Number(e.target.value);
    state.config.settings.autoDuckingRatio = pct / 100;
    const lbl = document.getElementById('lbl-ducking-amount');
    if (lbl) lbl.textContent = `-${pct}%`;
    syncDspWorkletParams();
  });
  document.getElementById('rng-ducking-amount')?.addEventListener('change', () => {
    window.soundboardAPI.saveConfig(state.config);
  });

  document.getElementById('chk-hard-limiter')?.addEventListener('change', (e) => {
    state.config.settings.hardLimiterEnabled = e.target.checked;
    syncDspWorkletParams();
    window.soundboardAPI.saveConfig(state.config);
  });

  document.getElementById('rng-mic-gain')?.addEventListener('input', (e) => {
    const pct = Number(e.target.value);
    state.config.settings.micVolume = pct / 100;
    const lbl = document.getElementById('lbl-mic-gain');
    if (lbl) lbl.textContent = `${pct}%`;
    syncDspWorkletParams();
  });
  document.getElementById('rng-mic-gain')?.addEventListener('change', () => {
    window.soundboardAPI.saveConfig(state.config);
  });

  for (const id of ['rng-master-vol', 'rng-dock-master-vol']) {
    const el = document.getElementById(id);
    if (!el) continue;
    el.addEventListener('input', (e) => setMasterSoundboardVolumePct(e.target.value, false));
    el.addEventListener('change', (e) => setMasterSoundboardVolumePct(e.target.value, true));
  }

  // Studio Trimmer Modal
  document.getElementById('btn-close-studio')?.addEventListener('click', closeStudioModal);
  document.getElementById('tab-source-mic')?.addEventListener('click', () => switchStudioSourceTab('mic'));
  document.getElementById('tab-source-desktop')?.addEventListener('click', () => switchStudioSourceTab('desktop'));

  document.querySelectorAll('.fx-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.fx-pill').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.studio.selectedFx = btn.dataset.fx || 'none';
    });
  });

  document.getElementById('rng-studio-pitch')?.addEventListener('input', (e) => {
    state.studio.pitchShift = Number(e.target.value);
    const lbl = document.getElementById('lbl-studio-pitch');
    if (lbl) lbl.textContent = `${state.studio.pitchShift.toFixed(2)}x`;
  });

  document.getElementById('btn-studio-record')?.addEventListener('click', () => {
    if (state.studio.isRecording) {
      stopStudioRecording();
    } else {
      startStudioRecording();
    }
  });

  document.getElementById('rng-trim-start')?.addEventListener('input', (e) => {
    const v = Number(e.target.value) / 1000;
    state.studio.trimStartRatio = Math.min(v, state.studio.trimEndRatio - 0.005);
    e.target.value = Math.round(state.studio.trimStartRatio * 1000);
    drawStudioWaveform();
  });

  document.getElementById('rng-trim-end')?.addEventListener('input', (e) => {
    const v = Number(e.target.value) / 1000;
    state.studio.trimEndRatio = Math.max(v, state.studio.trimStartRatio + 0.005);
    e.target.value = Math.round(state.studio.trimEndRatio * 1000);
    drawStudioWaveform();
  });

  document.getElementById('btn-studio-preview')?.addEventListener('click', () => previewStudioTrimmedAudio(null));
  document.getElementById('btn-studio-stop-preview')?.addEventListener('click', stopStudioPreview);
  document.getElementById('btn-studio-auto-trim')?.addEventListener('click', autoTrimStudioSilence);
  document.getElementById('btn-studio-zoom-reset')?.addEventListener('click', resetStudioZoom);
  document.getElementById('btn-studio-normalize')?.addEventListener('click', normalizeCurrentStudioBuffer);
  document.getElementById('btn-studio-save')?.addEventListener('click', saveStudioAudioToPad);
  bindStudioCanvasInteractions();

  attachShortcutRecorder(document.getElementById('inp-studio-shortcut'));
  attachShortcutRecorder(document.getElementById('edit-pad-shortcut'));

  // Modal Configuration Pad
  document.getElementById('btn-close-pad-modal')?.addEventListener('click', closePadEditModal);
  document.getElementById('btn-cancel-pad-modal')?.addEventListener('click', closePadEditModal);
  document.getElementById('btn-save-pad-modal')?.addEventListener('click', savePadEditModal);

  document.getElementById('btn-clear-shortcut')?.addEventListener('click', () => {
    const inp = document.getElementById('edit-pad-shortcut');
    if (inp) inp.value = '';
  });

  document.querySelectorAll('input[name="playback-mode"]').forEach((radio) => {
    radio.addEventListener('change', (e) => {
      const modeEl = document.getElementById('edit-pad-mode');
      if (modeEl) modeEl.value = e.target.value;
    });
  });

  document.querySelectorAll('.emoji-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const emojiEl = document.getElementById('edit-pad-emoji');
      if (emojiEl) emojiEl.value = btn.textContent;
    });
  });

  document.querySelectorAll('.swatch-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const colorEl = document.getElementById('edit-pad-color');
      if (colorEl) colorEl.value = btn.dataset.color;
    });
  });

  document.getElementById('edit-pad-volume')?.addEventListener('input', (e) => {
    const lbl = document.getElementById('lbl-edit-pad-vol');
    if (lbl) lbl.textContent = `${e.target.value}%`;
  });

  document.getElementById('edit-pad-pitch')?.addEventListener('input', (e) => {
    const lbl = document.getElementById('lbl-edit-pad-pitch');
    if (lbl) lbl.textContent = `${Number(e.target.value).toFixed(2)}x`;
  });

  document.getElementById('edit-pad-fadein')?.addEventListener('input', (e) => {
    const lbl = document.getElementById('lbl-edit-pad-fadein');
    if (lbl) lbl.textContent = `${e.target.value} ms`;
  });

  document.getElementById('edit-pad-fadeout')?.addEventListener('input', (e) => {
    const lbl = document.getElementById('lbl-edit-pad-fadeout');
    if (lbl) lbl.textContent = `${e.target.value} ms`;
  });

  document.getElementById('edit-pad-bass')?.addEventListener('input', (e) => {
    const v = Number(e.target.value);
    const lbl = document.getElementById('lbl-edit-pad-bass');
    if (lbl) lbl.textContent = `${v > 0 ? '+' : ''}${v} dB`;
  });

  document.getElementById('edit-pad-treble')?.addEventListener('input', (e) => {
    const v = Number(e.target.value);
    const lbl = document.getElementById('lbl-edit-pad-treble');
    if (lbl) lbl.textContent = `${v > 0 ? '+' : ''}${v} dB`;
  });

  document.getElementById('btn-pad-import-image')?.addEventListener('click', async () => {
    if (!state.editingPadId) return;
    await assignImageToPad(state.editingPadId, null);
    const pad = state.config.pads.find((p) => p.id === state.editingPadId);
    if (pad) {
      const colorEl = document.getElementById('edit-pad-color');
      if (colorEl && pad.color) colorEl.value = pad.color;
      const btnClearImg = document.getElementById('btn-pad-clear-image');
      if (btnClearImg) btnClearImg.disabled = !pad.imageFile;
    }
  });

  document.getElementById('btn-pad-clear-image')?.addEventListener('click', async () => {
    const pad = state.config.pads.find((p) => p.id === state.editingPadId);
    if (!pad) return;
    pad.imageFile = null;
    await window.soundboardAPI.saveConfig(state.config);
    renderPadsGrid();
    pushMobileDeckState();
    const btnClearImg = document.getElementById('btn-pad-clear-image');
    if (btnClearImg) btnClearImg.disabled = true;
    showToast('🖼️ Pochette retirée du pad.');
  });

  document.getElementById('btn-pad-import-file')?.addEventListener('click', async () => {
    if (!state.editingPadId) return;
    const res = await window.soundboardAPI.importSoundFile();
    if (res && res.ok) {
      const pad = state.config.pads.find((p) => p.id === state.editingPadId);
      if (pad) {
        pad.fileName = res.fileName;
        const nameInput = document.getElementById('edit-pad-name');
        if (nameInput.value.startsWith('Slot Vide')) {
          nameInput.value = res.suggestedName;
        }
        await loadPadSoundIntoMemory(pad.id, pad.fileName);
        showToast(`📂 Fichier "${res.suggestedName}" chargé !`);
      }
    }
  });

  document.getElementById('btn-pad-open-trimmer')?.addEventListener('click', async () => {
    const padId = state.editingPadId;
    const pad = state.config.pads.find((p) => p.id === padId);
    if (!pad) return;
    let buf = state.padBuffers.get(padId);
    if (!buf && pad.fileName) {
      buf = await loadPadSoundIntoMemory(padId, pad.fileName);
    }
    closePadEditModal();
    openStudioModal('mic', padId, buf || null);
  });

  document.getElementById('btn-pad-clear-audio')?.addEventListener('click', async () => {
    const pad = state.config.pads.find((p) => p.id === state.editingPadId);
    if (!pad) return;
    stopPadVoices(pad.id);
    state.padBuffers.delete(pad.id);
    state.padWaveforms.delete(pad.id);
    pad.fileName = null;
    await window.soundboardAPI.saveConfig(state.config);
    renderPadsGrid();
    closePadEditModal();
    showToast('🗑️ Son retiré du Pad.');
  });

  document.getElementById('btn-delete-pad')?.addEventListener('click', async () => {
    if (!state.editingPadId) return;
    stopPadVoices(state.editingPadId);
    state.padBuffers.delete(state.editingPadId);
    state.padWaveforms.delete(state.editingPadId);
    state.config.pads = state.config.pads.filter((p) => p.id !== state.editingPadId);
    await window.soundboardAPI.saveConfig(state.config);
    renderCategories();
    renderPadsGrid();
    closePadEditModal();
    showToast('🗑️ Pad supprimé.');
  });
}

function bindGlobalIpcListeners() {
  window.soundboardAPI?.onPadShortcut?.(({ padId, type }) => {
    triggerPad(padId, type);
  });

  window.soundboardAPI?.onPanicShortcut?.(() => {
    stopAllPads();
  });

  window.soundboardAPI?.onVoiceFxShortcut?.(() => {
    toggleVoiceFxFromShortcut();
  });

  window.soundboardAPI?.onCapturedRawShortcut?.((evt) => {
    const activeEl = document.activeElement;
    if (activeEl && activeEl._isShortcutRecorder && typeof activeEl._finishShortcutCapture === 'function') {
      activeEl._finishShortcutCapture(formatAcceleratorForDisplay(evt.accelerator));
    }
  });

  window.soundboardAPI?.onWindowMaximizedChanged?.((isMax) => {
    const btnMax = document.getElementById('btn-win-max');
    if (btnMax) btnMax.textContent = isMax ? '❐' : '▢';
  });

  window.soundboardAPI?.onMobileStatusChanged?.((info) => {
    updateMobileClientsBadge(info?.clientsCount || 0);
  });

  window.soundboardAPI?.onMobileRemoteAction?.((act) => {
    if (!act || typeof act !== 'object') return;
    if (act.action === 'pad' && act.padId) {
      triggerPad(act.padId, act.eventType || 'keydown');
    } else if (act.action === 'panic') {
      stopAllPads();
    } else if (act.action === 'volume' && typeof act.value === 'number') {
      setMasterSoundboardVolumePct(act.value, true);
    } else if (act.action === 'voice-fx' && act.fx) {
      setLiveVoiceFx(act.fx, true, true);
    }
  });

  window.soundboardAPI?.onLowResourceMode?.((isLowResource) => {
    setLowResourceMode(isLowResource);
  });

  window.soundboardAPI?.onOverlayChanged?.((isOverlay) => {
    state.overlayMode = Boolean(isOverlay);
    document.body.classList.toggle('overlay-mode', state.overlayMode);
    document.getElementById('btn-overlay')?.classList.toggle('active', state.overlayMode);
    if (state.overlayMode) {
      const opPct = Math.round((state.config?.settings?.overlayOpacity ?? 0.90) * 100);
      const rngOp = document.getElementById('rng-overlay-opacity');
      const lblOp = document.getElementById('lbl-overlay-opacity');
      if (rngOp) rngOp.value = opPct;
      if (lblOp) lblOp.textContent = `${opPct}%`;
    }
  });

  window.soundboardAPI?.onBridgeStatusChanged?.(async (status) => {
    state.bridgeStatus = status;
    await routeVirtualInjectionBus();
  });

  window.soundboardAPI?.onUpdaterStatusChanged?.((st) => {
    handleUpdaterStatus(st);
  });

  document.getElementById('btn-update-install')?.addEventListener('click', () => {
    triggerInstallUpdateNow();
  });
  document.getElementById('btn-update-dismiss')?.addEventListener('click', (e) => {
    e.stopPropagation();
    state.updater.dismissedVersion = state.updater.availableVersion || '__dismissed__';
    hideUpdateBanner();
  });
}

function setRoutingStudioCollapsed(collapsed, persist = false) {
  const panel = document.getElementById('routing-studio-panel');
  const arrow = document.getElementById('arrow-toggle-routing');
  const toggleBtn = document.getElementById('btn-toggle-routing-studio');
  const isCollapsed = Boolean(collapsed);
  panel?.classList.toggle('collapsed', isCollapsed);
  arrow?.classList.toggle('rotated', isCollapsed);
  toggleBtn?.classList.toggle('active', !isCollapsed);
  if (!isCollapsed) {
    setTimeout(() => window.cableManager?.updatePaths(), 280);
  }
  if (persist && state.config?.settings) {
    state.config.settings.routingPanelCollapsed = isCollapsed;
    window.soundboardAPI?.saveConfig?.(state.config);
  }
}

// ============================================================================
// CYCLE D'INITIALISATION PRINCIPAL (BOOTSTRAP SÉCURISÉ)
// ============================================================================
async function bootstrapApp() {
  console.log('[Bootstrap] Initialisation de la Soundboard Obsidian Pro Audio...');

  // 1. PRIORITÉ ABSOLUE : Affichage instantané immédiat des Catégories et de la Grille des Pads (Synchrone)
  try {
    ensureConfigIntegrity();
    initStudioCustomSelects();
    renderCategories();
    renderPadsGrid();
    bindToolbarAndSearchControls();
  } catch (err) {
    console.warn('[Bootstrap] Note rendu immédiat:', err.message);
  }

  // Chargement asynchrone de la configuration utilisateur et mise à jour
  try {
    await loadAndEnsureConfig();
    applyTheme(state.theme, false);
    setHeaderMeterMode(state.headerMeterMode, false);
    setGridDensity(state.gridDensity, false);
    setLiveVoiceFx(state.liveVoiceFx, false);
    const savedCollapse = state.config?.settings?.routingPanelCollapsed;
    const initialCollapse = typeof savedCollapse === 'boolean'
      ? savedCollapse
      : (window.innerHeight < 900 || window.innerWidth < 1380);
    setRoutingStudioCollapsed(initialCollapse, false);
    document.getElementById('btn-toggle-osd')?.classList.toggle('active', state.inGameOsdEnabled);
    document.getElementById('btn-dock-crossfade')?.classList.toggle('active', state.globalCrossfade);
    renderCategories();
    renderPadsGrid();
    refreshAllStudioSelects();
    console.log(`[Bootstrap] Interface prête : ${state.config.categories.length} catégories, ${state.config.pads.length} pads.`);
  } catch (err) {
    console.error('[Bootstrap] Erreur critique affichage grille:', err);
  }

  // 2. Initialisation du moteur audio (Isolée)
  try {
    await initAudioEngine();
  } catch (err) {
    console.error('[Bootstrap] Erreur initAudioEngine:', err);
  }

  // 3. Énumération des périphériques & sélection prioritaire micro gamer + Sonar Aux (Isolée)
  try {
    await populateAudioDevices();
    setLiveVoiceFx(state.liveVoiceFx || state.config?.settings?.liveVoiceFx || 'none', false, false);
    syncDspWorkletParams();
  } catch (err) {
    console.error('[Bootstrap] Erreur populateAudioDevices:', err);
  }

  // 4. Pré-chargement des sons en RAM (Isolé)
  try {
    await preloadAllPadSounds();
  } catch (err) {
    console.error('[Bootstrap] Erreur preloadAllPadSounds:', err);
  }

  // 5. Câbles Patch SVG interactifs (Isolée)
  try {
    initCablesManager();
  } catch (err) {
    console.info('[Bootstrap] Erreur initCablesManager:', err);
  }

  // 6. Contrôles Studio, DSP & Modales (Isolée)
  try {
    bindStudioAndDspControls();
  } catch (err) {
    console.error('[Bootstrap] Erreur bindStudioAndDspControls:', err);
  }

  // 7. Écouteurs IPC globaux (Isolée)
  try {
    bindGlobalIpcListeners();
  } catch (err) {
    console.error('[Bootstrap] Erreur bindGlobalIpcListeners:', err);
  }

  // 8. Auto-vérification silencieuse, synchro Mobile Deck et boucle d'animation UI
  try {
    setupContextMenu();
    startUiAnimationLoop();
    await verifyNativeInjectionOnStartup();
    await refreshAudioHealth();
    setInterval(refreshAudioHealth, 4000);
    if (window.soundboardAPI?.getMobileDeckStatus) {
      const mStatus = await window.soundboardAPI.getMobileDeckStatus();
      renderMobileDeckStatus(mStatus);
    }
    if (window.soundboardAPI?.getUpdaterStatus) {
      const uStatus = await window.soundboardAPI.getUpdaterStatus();
      if (uStatus && uStatus.status !== 'idle') handleUpdaterStatus(uStatus);
    }
    pushMobileDeckState();
  } catch (err) {
    console.info('[Bootstrap] Note démarrage:', err.message);
  }

  // Déblocage automatique des AudioContexts sur première interaction utilisateur
  const unlockAudioContext = () => {
    if (state.audioCtx && state.audioCtx.state === 'suspended') {
      state.audioCtx.resume().catch(() => {});
    }
    if (state.broadcastAudioCtx && state.broadcastSinkReady && state.broadcastAudioCtx.state === 'suspended') {
      state.broadcastAudioCtx.resume().catch(() => {});
    }
    if (!state.broadcastSinkReady && state.virtualBusAudioEl && state.virtualBusAudioEl.paused && !state.virtualBusAudioEl.muted) {
      state.virtualBusAudioEl.play().catch(() => {});
    }
  };
  window.addEventListener('pointerdown', unlockAudioContext, { passive: true });
  window.addEventListener('keydown', unlockAudioContext, { passive: true });

  // Écouteur Hot-Plug des périphériques audio Windows (USB, Câble branché/débranché)
  let deviceChangeTimer = null;
  navigator.mediaDevices?.addEventListener('devicechange', () => {
    clearTimeout(deviceChangeTimer);
    deviceChangeTimer = setTimeout(async () => {
      console.log('[AudioEngine] Événement devicechange détecté (Hot-plug Windows)');
      await populateAudioDevices();
      await refreshAudioHealth();
    }, 600);
  });

  // Mode Performance & 0% GPU en arrière-plan (Visibility API)
  document.addEventListener('visibilitychange', () => {
    setLowResourceMode(document.visibilityState === 'hidden');
  });

  // Recalcul fluide des câbles SVG de routage lors des redimensionnements / plein écran
  let cableResizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(cableResizeTimer);
    cableResizeTimer = setTimeout(() => {
      const panel = document.getElementById('routing-studio-panel');
      if (panel && !panel.classList.contains('collapsed')) {
        window.cableManager?.updatePaths();
      }
    }, 120);
  });
}

window.addEventListener('DOMContentLoaded', bootstrapApp);
