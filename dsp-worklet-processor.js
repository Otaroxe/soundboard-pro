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
 * Granular Dual-Tap Hanning Window Pitch Shifter + Dual Harmony + Vibrato + Bitcrusher
 * Latence ~15ms, zéro clic, utilisé par le Voice Changer Live (17 modes vocaux).
 */
class LivePitchShiftProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.bufferSize = 4096;
    this.mask = this.bufferSize - 1;
    this.grainSize = 1440; // ~30 ms à 48 kHz
    this.ringL = new Float32Array(this.bufferSize);
    this.ringR = new Float32Array(this.bufferSize);
    this.writeIdx = 0;
    this.phase = 0;
    this.phaseB = 0;
    this.vibPhase = 0;
    this.bypass = true;
    this.pitchRatio = 1.0;
    this.dualPitchRatio = 1.0;
    this.dualMix = 0.0;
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
        this.pitchRatio = Math.max(0.5, Math.min(2.0, d.pitchRatio));
        this.dualMix = 0.0;
        this.vibratoHz = 0.0;
        this.vibratoDepth = 0.0;
        this.bitDepth = 0;
        this.downsample = 1;
      } else if (d.type === 'fxParams') {
        this.bypass = Boolean(d.bypass);
        this.pitchRatio = Math.max(0.5, Math.min(2.0, Number(d.pitchRatio ?? 1.0)));
        this.dualPitchRatio = Math.max(0.5, Math.min(2.0, Number(d.dualPitchRatio ?? 1.0)));
        this.dualMix = Math.max(0.0, Math.min(0.65, Number(d.dualMix ?? 0.0)));
        this.vibratoHz = Math.max(0.0, Math.min(15.0, Number(d.vibratoHz ?? 0.0)));
        this.vibratoDepth = Math.max(0.0, Math.min(0.12, Number(d.vibratoDepth ?? 0.0)));
        this.bitDepth = d.bitDepth ? Math.max(3, Math.min(12, Math.round(Number(d.bitDepth)))) : 0;
        this.downsample = d.downsample ? Math.max(1, Math.min(16, Math.round(Number(d.downsample)))) : 1;
      }
    };
  }

  readInterp(ring, pos) {
    const wrapped = ((pos % this.bufferSize) + this.bufferSize) % this.bufferSize;
    const idx0 = wrapped | 0;
    const idx1 = (idx0 + 1) & this.mask;
    const frac = wrapped - idx0;
    return ring[idx0] + (ring[idx1] - ring[idx0]) * frac;
  }

  sampleGrain(phase) {
    let p1 = phase;
    let p2 = phase + 0.5;
    if (p2 >= 1.0) p2 -= 1.0;
    const d1 = p1 * this.grainSize + 64;
    const d2 = p2 * this.grainSize + 64;
    const w1 = 0.5 - 0.5 * Math.cos(2.0 * Math.PI * p1);
    const w2 = 0.5 - 0.5 * Math.cos(2.0 * Math.PI * p2);
    return {
      l: this.readInterp(this.ringL, this.writeIdx - d1) * w1
       + this.readInterp(this.ringL, this.writeIdx - d2) * w2,
      r: this.readInterp(this.ringR, this.writeIdx - d1) * w1
       + this.readInterp(this.ringR, this.writeIdx - d2) * w2
    };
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
    const needPitch = Math.abs(this.pitchRatio - 1.0) >= 0.008 || this.dualMix > 0.001 || this.vibratoDepth > 0.0005;
    const needCrush = this.downsample > 1 || this.bitDepth > 0;
    const qStep = this.bitDepth > 0 ? Math.pow(2, this.bitDepth - 1) : 0;
    const sr = typeof sampleRate === 'number' && sampleRate > 0 ? sampleRate : 48000;
    const vibInc = this.vibratoHz > 0 ? (2.0 * Math.PI * this.vibratoHz) / sr : 0;
    const phaseBInc = (1.0 - this.dualPitchRatio) / this.grainSize;

    for (let i = 0; i < frames; i++) {
      let sL = inL[i];
      let sR = inR[i];

      if (needPitch) {
        this.ringL[this.writeIdx] = sL;
        this.ringR[this.writeIdx] = sR;

        let effPitch = this.pitchRatio;
        if (vibInc > 0 && this.vibratoDepth > 0.0005) {
          effPitch = Math.max(0.5, Math.min(2.0, this.pitchRatio * (1.0 + Math.sin(this.vibPhase) * this.vibratoDepth)));
          this.vibPhase += vibInc;
          if (this.vibPhase >= 6.283185307) this.vibPhase -= 6.283185307;
        }

        const primary = this.sampleGrain(this.phase);
        if (this.dualMix > 0.001) {
          const secondary = this.sampleGrain(this.phaseB);
          const dryW = 1.0 - this.dualMix * 0.45;
          sL = primary.l * dryW + secondary.l * this.dualMix;
          sR = primary.r * dryW + secondary.r * this.dualMix;
          this.phaseB += phaseBInc;
          if (this.phaseB >= 1.0) this.phaseB -= 1.0;
          else if (this.phaseB < 0.0) this.phaseB += 1.0;
        } else {
          sL = primary.l;
          sR = primary.r;
        }

        this.writeIdx = (this.writeIdx + 1) & this.mask;
        this.phase += (1.0 - effPitch) / this.grainSize;
        if (this.phase >= 1.0) this.phase -= 1.0;
        else if (this.phase < 0.0) this.phase += 1.0;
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
