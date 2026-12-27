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

    // Tampon d'extraction PCM 48000 Hz basse latence vers Named Pipe / Shared Memory RingBuffer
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

    // Coefficients Attack / Release à 48kHz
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

      // Suivi d'enveloppe du microphone (VAD pour Auto-Ducking et Noise Gate)
      if (absMic > this.micEnvelope) {
        this.micEnvelope += envAttack * (absMic - this.micEnvelope);
      } else {
        this.micEnvelope += envRelease * (absMic - this.micEnvelope);
      }

      // Noise Gate
      const gateOpen = !this.gateEnabled || (this.micEnvelope >= this.gateThreshold);
      const targetGateGain = gateOpen ? 1.0 : 0.0;
      if (targetGateGain > this.currentGateGain) {
        this.currentGateGain += gateAttack * (targetGateGain - this.currentGateGain);
      } else {
        this.currentGateGain += gateRelease * (targetGateGain - this.currentGateGain);
      }

      // Détecteur Auto-Ducking : atténue la Soundboard dès que la voix est détectée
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

      // Plafond Brickwall -1.0 dBFS
      if (mixedL > ceiling) mixedL = ceiling;
      else if (mixedL < -ceiling) mixedL = -ceiling;
      if (mixedR > ceiling) mixedR = ceiling;
      else if (mixedR < -ceiling) mixedR = -ceiling;

      mixOut[0][i] = mixedL;
      if (numOutChannels > 1) {
        mixOut[1][i] = mixedR;
      }

      // Extraction PCM 48kHz Int16 pour le pont mémoire partagée / Named Pipe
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

/**
 * Studio Vocal Conditioner & Adaptive Speech AGC (Pre-FX)
 * - Filtre passe-haut 80 Hz (anti-plosives, ronflette 50/60 Hz, DC)
 * - Expander doux sur le plancher de bruit (n'amplifie jamais le souffle ambiant)
 * - Auto-Leveler RMS adaptatif : remonte la voix faible (+14 dB) et maîtrise les cris (-13 dB)
 *   pour que chaque effet (Pitch, Distortion, Bitcrush, Radio, Reverb) s'applique à niveau constant.
 */
class StudioVoiceLevelerProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.bypass = true;
    this.gateEnabled = true;
    this.gateThreshold = 0.0056; // -45 dB
    this.targetRms = 0.145;      // ~ -16.8 dBFS RMS studio cible (marge propre pour les consonnes)

    // État filtre passe-haut 80 Hz par canal
    this.hpPrevInL = 0.0;
    this.hpPrevOutL = 0.0;
    this.hpPrevInR = 0.0;
    this.hpPrevOutR = 0.0;

    // Suivi d'enveloppe & AGC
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
    const noiseFloor = this.gateEnabled
      ? Math.max(0.0022, this.gateThreshold * 0.65)
      : 0.0028;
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

      if (absM > this.fastEnv) {
        this.fastEnv += 0.015 * (absM - this.fastEnv);
      } else {
        this.fastEnv += 0.00048 * (absM - this.fastEnv);
      }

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

/**
 * Broadcast-Grade WSOLA Phase-Locked 2-Tap Flat-Top Cubic Pitch Shifter
 * - Fenêtre à plateau plat (50% du temps une seule voix pure = zéro comb-filtering, zéro écho de consonnes)
 * - Verrouillage de phase par corrélation croisée (WSOLA) lors des transitions = voix fluide et 100% intelligible
 * - Interpolation cubique Hermite + Anti-Aliasing sur les voix très aiguës + Harmonie 2/3 voix + Bitcrusher propre.
 */
class LivePitchShiftProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.bufferSize = 8192;
    this.mask = this.bufferSize - 1;
    this.grainSize = 960; // ~20 ms (fondu rapide 5 ms, consonnes ultra-nettes)
    this.ringL = new Float32Array(this.bufferSize);
    this.ringR = new Float32Array(this.bufferSize);
    this.ringM = new Float32Array(this.bufferSize);
    this.writeIdx = 0;

    // 3 voix indépendantes (principale + 2 harmonies), chacune avec 2 taps WSOLA synchronisés
    this.voices = [
      this.createVoiceState(),
      this.createVoiceState(),
      this.createVoiceState()
    ];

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

  createVoiceState() {
    return { phaseA: 0.0, phaseB: 0.5, offA: 0, offB: 0 };
  }

  updateAdaptiveGrainSize() {
    // Fenêtres courtes orientées intelligibilité vocale (24 ms graves / 20 ms médium / 18 ms aigus)
    if (this.pitchRatio < 0.72) {
      this.grainSize = 1152;
    } else if (this.pitchRatio > 1.35) {
      this.grainSize = 864;
    } else {
      this.grainSize = 960;
    }
  }

  // Fenêtre à plateau plat : w(p) + w((p + 0.5) % 1) === 1.0 exactement,
  // et sur [0.25..0.50] un seul tap joue à 100% (zéro filtre en peigne).
  flatTopWindow(p) {
    if (p < 0.25) {
      return 0.5 - 0.5 * Math.cos(12.566370614359172 * p);
    }
    if (p < 0.50) return 1.0;
    if (p < 0.75) {
      return 0.5 + 0.5 * Math.cos(12.566370614359172 * (p - 0.50));
    }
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

  // Recherche WSOLA du décalage en phase avec le tap actif (élimine 95% du warble / phasage)
  findPhaseLockedOffset(refDelay, baseStartDelay) {
    const ringM = this.ringM;
    const mask = this.mask;
    const wIdx = this.writeIdx;
    const refBase = (wIdx - Math.round(refDelay)) & mask;
    let bestLag = 0;
    let bestScore = -1e18;

    // Recherche sur ~7 ms (320 échantillons, pas de 4 -> 80 candidats x 12 points = ultra-léger)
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
      if (score > bestScore) {
        bestScore = score;
        bestLag = lag;
      }
    }
    return bestLag;
  }

  processVoice(voice, ratio, dryL, dryR) {
    const diff = 1.0 - ratio;
    if (Math.abs(diff) < 0.008) {
      return { l: dryL, r: dryR };
    }

    const gs = this.grainSize;
    const isPitchDown = ratio < 1.0;
    const step = Math.abs(diff) / gs;
    const minDelay = 96.0;

    const dA = isPitchDown
      ? (minDelay + voice.phaseA * gs + voice.offA)
      : (minDelay + (1.0 - voice.phaseA) * gs + voice.offA);
    const dB = isPitchDown
      ? (minDelay + voice.phaseB * gs + voice.offB)
      : (minDelay + (1.0 - voice.phaseB) * gs + voice.offB);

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
    if (voice.phaseA >= 1.0) {
      voice.phaseA -= 1.0;
      voice.offA = this.findPhaseLockedOffset(dB, baseStartDelay);
    }
    if (voice.phaseB >= 1.0) {
      voice.phaseB -= 1.0;
      voice.offB = this.findPhaseLockedOffset(dA, baseStartDelay);
    }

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
    const needPitch =
      Math.abs(this.pitchRatio - 1.0) >= 0.008 ||
      this.dualMix > 0.001 ||
      this.triMix > 0.001 ||
      this.vibratoDepth > 0.0005;
    const needCrush = this.downsample > 1 || this.bitDepth > 0;
    const qStep = this.bitDepth > 0 ? Math.pow(2, this.bitDepth - 1) : 0;
    const sr = typeof sampleRate === 'number' && sampleRate > 0 ? sampleRate : 48000;
    const vibInc = this.vibratoHz > 0 ? (6.283185307179586 * this.vibratoHz) / sr : 0;

    const maxPitchUp = Math.max(
      this.pitchRatio,
      this.dualMix > 0.001 ? this.dualPitchRatio : 1.0,
      this.triMix > 0.001 ? this.triPitchRatio : 1.0
    );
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
