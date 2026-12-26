'use strict';

/**
 * test-runner.js - Suite de Tests & Diagnostic Automatisé
 * Exécute 5 vérifications séquentielles pour prouver le bon fonctionnement du moteur audio.
 */
class AudioTestSuiteRunner {
  constructor(audioContextGetter) {
    this.getAudioContext = audioContextGetter;
    this.results = [];
  }

  // Générateur procédural d'un mini-buffer WAV PCM 16-bit 48kHz valide en mémoire RAM
  createTestWavArrayBuffer() {
    const sampleRate = 48000;
    const duration = 0.08; // 80 ms
    const numSamples = Math.floor(sampleRate * duration);
    const buffer = new ArrayBuffer(44 + numSamples * 2);
    const view = new DataView(buffer);

    const writeStr = (offset, str) => {
      for (let i = 0; i < str.length; i++) {
        view.setUint8(offset + i, str.charCodeAt(i));
      }
    };

    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + numSamples * 2, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, 1, true); // Mono
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, 'data');
    view.setUint32(40, numSamples * 2, true);

    for (let i = 0; i < numSamples; i++) {
      const t = i / sampleRate;
      const s = Math.sin(2 * Math.PI * 440 * t) * 0.5;
      const intVal = s < 0 ? s * 0x8000 : s * 0x7FFF;
      view.setInt16(44 + i * 2, Math.round(intVal), true);
    }

    return buffer;
  }

  // Test 1: État de l'AudioContext
  async test1AudioContext() {
    console.log('[TestRunner] Exécution Test 1 : État de l\'AudioContext...');
    const ctx = this.getAudioContext();
    if (!ctx) {
      return {
        id: 1,
        title: "Test 1 : État de l'AudioContext",
        status: "ERROR",
        message: "AudioContext non instancié ou inaccessible."
      };
    }

    if (ctx.state === 'suspended') {
      try {
        await ctx.resume();
      } catch (err) {
        return {
          id: 1,
          title: "Test 1 : État de l'AudioContext",
          status: "ERROR",
          message: `Échec de la reprise AudioContext.resume() : ${err.message}`
        };
      }
    }

    if (ctx.state === 'running') {
      return {
        id: 1,
        title: "Test 1 : État de l'AudioContext",
        status: "SUCCESS",
        message: `AudioContext actif et débloqué ('${ctx.state}', horloge: ${ctx.sampleRate} Hz, latence: interactive).`
      };
    } else {
      return {
        id: 1,
        title: "Test 1 : État de l'AudioContext",
        status: "WARN",
        message: `AudioContext en état '${ctx.state}' (attente d'interaction utilisateur Chromium).`
      };
    }
  }

  // Test 2: Énumération Matérielle
  async test2DeviceEnumeration() {
    console.log('[TestRunner] Exécution Test 2 : Énumération Matérielle...');
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
        return {
          id: 2,
          title: "Test 2 : Énumération Matérielle",
          status: "ERROR",
          message: "API navigator.mediaDevices.enumerateDevices non supportée."
        };
      }

      const devices = await navigator.mediaDevices.enumerateDevices();
      const outputs = devices.filter(d => d.kind === 'audiooutput');
      const inputs = devices.filter(d => d.kind === 'audioinput');

      if (outputs.length > 0) {
        const labels = outputs.map(o => o.label || `Device ${o.deviceId.slice(0, 6)}`).slice(0, 3).join(', ');
        return {
          id: 2,
          title: "Test 2 : Énumération Matérielle",
          status: "SUCCESS",
          message: `${outputs.length} sortie(s) détectée(s), ${inputs.length} entrée(s). Sorties actives: ${labels}`
        };
      } else {
        return {
          id: 2,
          title: "Test 2 : Énumération Matérielle",
          status: "ERROR",
          message: "Aucune sortie audio (haut-parleur / casque) détectée sur le système."
        };
      }
    } catch (err) {
      return {
        id: 2,
        title: "Test 2 : Énumération Matérielle",
        status: "ERROR",
        message: `Erreur lors de l'énumération matérielle : ${err.message}`
      };
    }
  }

  // Test 3: Émission du Signal Synthétique (Mesure AnalyserNode)
  async test3SyntheticSignal() {
    console.log('[TestRunner] Exécution Test 3 : Émission du Signal Synthétique...');
    const ctx = this.getAudioContext();
    if (!ctx || ctx.state !== 'running') {
      return {
        id: 3,
        title: "Test 3 : Émission du Signal Synthétique",
        status: "ERROR",
        message: "Impossible d'émettre le signal : AudioContext non démarré."
      };
    }

    try {
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;

      osc.frequency.setValueAtTime(440, now);
      gain.gain.setValueAtTime(0.4, now);

      osc.connect(gain);
      gain.connect(analyser);

      // Connecter à un gain muet pour que le graphe Web Audio traite les buffers sans forcer le son dans les oreilles
      const silentSink = ctx.createGain();
      silentSink.gain.value = 0.0001;
      analyser.connect(silentSink);
      silentSink.connect(ctx.destination);

      osc.start(now);

      // Laisser le moteur traiter les échantillons
      await new Promise(r => setTimeout(r, 70));

      const dataArray = new Uint8Array(analyser.frequencyBinCount);
      analyser.getByteTimeDomainData(dataArray);

      let maxDeviation = 0;
      for (let i = 0; i < dataArray.length; i++) {
        const dev = Math.abs(dataArray[i] - 128);
        if (dev > maxDeviation) maxDeviation = dev;
      }

      osc.stop(now + 0.15);
      setTimeout(() => {
        try {
          osc.disconnect();
          gain.disconnect();
          analyser.disconnect();
          silentSink.disconnect();
        } catch (_) {}
      }, 200);

      if (maxDeviation > 12) {
        return {
          id: 3,
          title: "Test 3 : Émission du Signal Synthétique",
          status: "SUCCESS",
          message: `DSP fonctionnel : Bip 440 Hz généré et capté dans le graphe Web Audio (Amplitude crête: ${maxDeviation}/128).`
        };
      } else {
        return {
          id: 3,
          title: "Test 3 : Émission du Signal Synthétique",
          status: "WARN",
          message: "L'oscillateur a produit un signal faible ou nul dans le graphe Web Audio."
        };
      }
    } catch (err) {
      return {
        id: 3,
        title: "Test 3 : Émission du Signal Synthétique",
        status: "ERROR",
        message: `Erreur d'émission du signal DSP : ${err.message}`
      };
    }
  }

  // Test 4: Décodage Audio Mémoire (Validation decodeAudioData sans CORS)
  async test4MemoryAudioDecoding() {
    console.log('[TestRunner] Exécution Test 4 : Décodage Audio Mémoire...');
    const ctx = this.getAudioContext();
    if (!ctx) {
      return {
        id: 4,
        title: "Test 4 : Décodage Audio Mémoire",
        status: "ERROR",
        message: "AudioContext indisponible."
      };
    }

    try {
      const rawWavBuffer = this.createTestWavArrayBuffer();
      const decodedBuffer = await ctx.decodeAudioData(rawWavBuffer);

      if (decodedBuffer && decodedBuffer.length > 0 && decodedBuffer.duration > 0) {
        return {
          id: 4,
          title: "Test 4 : Décodage Audio Mémoire",
          status: "SUCCESS",
          message: `Décodage mémoire ArrayBuffer réussi sans erreur CORS (${decodedBuffer.duration.toFixed(3)}s, ${decodedBuffer.numberOfChannels} ch, ${decodedBuffer.sampleRate} Hz).`
        };
      } else {
        return {
          id: 4,
          title: "Test 4 : Décodage Audio Mémoire",
          status: "ERROR",
          message: "Le buffer décodé est vide."
        };
      }
    } catch (err) {
      return {
        id: 4,
        title: "Test 4 : Décodage Audio Mémoire",
        status: "ERROR",
        message: `Échec du décodage audio mémoire (decodeAudioData) : ${err.message}`
      };
    }
  }

  // Test 5: Enregistrement des Raccourcis Globaux via IPC
  async test5GlobalShortcuts() {
    console.log('[TestRunner] Exécution Test 5 : Enregistrement des Raccourcis Globaux...');
    try {
      if (!window.soundboardAPI || !window.soundboardAPI.testShortcutRegister) {
        return {
          id: 5,
          title: "Test 5 : Enregistrement des Raccourcis Globaux",
          status: "WARN",
          message: "API IPC shortcut:test-register non disponible."
        };
      }

      const res = await window.soundboardAPI.testShortcutRegister('Alt+Shift+T');
      if (res && res.ok) {
        return {
          id: 5,
          title: "Test 5 : Enregistrement des Raccourcis Globaux",
          status: "SUCCESS",
          message: `Thread globalShortcut réactif : Raccourci test ${res.accelerator} enregistré et libéré proprement.`
        };
      } else {
        return {
          id: 5,
          title: "Test 5 : Enregistrement des Raccourcis Globaux",
          status: "WARN",
          message: `Raccourci test refusé ou occupé par Windows : ${res?.error || 'Inconnu'}`
        };
      }
    } catch (err) {
      return {
        id: 5,
        title: "Test 5 : Enregistrement des Raccourcis Globaux",
        status: "ERROR",
        message: `Erreur IPC globalShortcut : ${err.message}`
      };
    }
  }

  // Exécute la suite complète séquentiellement avec callback de progression
  async runAll(onProgress = () => {}) {
    this.results = [];

    const t1 = await this.test1AudioContext();
    this.results.push(t1);
    onProgress(t1, 1, 5);

    const t2 = await this.test2DeviceEnumeration();
    this.results.push(t2);
    onProgress(t2, 2, 5);

    const t3 = await this.test3SyntheticSignal();
    this.results.push(t3);
    onProgress(t3, 3, 5);

    const t4 = await this.test4MemoryAudioDecoding();
    this.results.push(t4);
    onProgress(t4, 4, 5);

    const t5 = await this.test5GlobalShortcuts();
    this.results.push(t5);
    onProgress(t5, 5, 5);

    const hasError = this.results.some(r => r.status === 'ERROR');
    const hasWarn = this.results.some(r => r.status === 'WARN');
    const overall = hasError ? 'ERROR' : (hasWarn ? 'WARN' : 'SUCCESS');

    console.log(`[TestRunner] Suite de tests terminée. Résultat global: ${overall}`);
    return {
      overall,
      results: this.results,
      timestamp: new Date().toISOString()
    };
  }
}

if (typeof window !== 'undefined') {
  window.AudioTestSuiteRunner = AudioTestSuiteRunner;
}
if (typeof module !== 'undefined' && module.exports) {
  module.exports = AudioTestSuiteRunner;
}
