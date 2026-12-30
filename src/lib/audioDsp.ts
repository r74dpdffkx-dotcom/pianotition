/**
 * Pure TypeScript real-time piano spectral analyzer (no DOM dependencies, runs in browser & Node tests).
 *
 * Uses an 8192-point Radix-2 FFT with Hann windowing to resolve semitones down to A1 (~55 Hz)
 * and extracts:
 *  - pitchAct[88]: harmonic salience energy for MIDI 21..108 (A0..C8), octave-ghost suppressed
 *  - onsetAct[88]: positive spectral flux per piano key (robust to sustain pedal resonance!)
 *  - chroma[12]:   L2-normalized pitch-class vector (robust to small iPhone speakers/mics)
 *  - rms / onsetFlux / noiseFloor: adaptive silence gate
 */

import type { PianoTuningProfile } from '../types/score';
import { getKeyFreqHz, TOLERANCE_MULTIPLIERS } from './pianoTuning';

export const FFT_SIZE = 8192;
export const NUM_KEYS = 88;
export const MIDI_MIN = 21; // A0
export const MIDI_MAX = 108; // C8

const NOTE_NAMES_FR = ['Do', 'Do♯', 'Ré', 'Mi♭', 'Mi', 'Fa', 'Fa♯', 'Sol', 'La♭', 'La', 'Si♭', 'Si'];

export function midiToNameFr(midi: number): string {
  const pc = ((midi % 12) + 12) % 12;
  const oct = Math.floor(midi / 12) - 1;
  return `${NOTE_NAMES_FR[pc]}${oct}`;
}

export function midiToFreq(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/** Piano string inharmonicity coefficient B(m) */
function pianoInharmonicity(midi: number): number {
  return 0.00008 + 0.000018 * Math.pow(2, (midi - 60) / 18);
}

export interface DspFrame {
  pitchAct: Float32Array; // length 88
  onsetAct: Float32Array; // length 88
  chroma: Float32Array; // length 12, L2-normalized
  rms: number;
  onsetFlux: number;
  isActive: boolean;
  noiseFloor: number;
  topPitches: number[]; // top detected MIDI pitches
}

const DEFAULT_TUNING: PianoTuningProfile = {
  enabled: false,
  a4Hz: 440,
  globalCents: 0,
  tolerance: 'standard',
  points: [],
  calibratedAt: null,
};

export class AudioDsp {
  readonly sampleRate: number;
  readonly fftSize: number;
  private readonly halfN: number;
  private readonly window: Float32Array;
  private readonly re: Float32Array;
  private readonly im: Float32Array;
  private readonly mag: Float32Array;
  private readonly bitRev: Uint32Array;
  private readonly twRe: Float32Array;
  private readonly twIm: Float32Array;
  private readonly prevPitchAct: Float32Array;
  private readonly prevPitchLog: Float32Array;
  private binWeights: { bins: Uint16Array; weights: Float32Array; harm: number }[][];
  private tuningProfile: PianoTuningProfile = DEFAULT_TUNING;
  private noiseFloor = 0.004;
  private initialized = false;
  private sensitivity = 1.0;

  constructor(sampleRate = 44100, fftSize = FFT_SIZE, tuningProfile?: PianoTuningProfile | null) {
    this.sampleRate = sampleRate;
    this.fftSize = fftSize;
    this.halfN = fftSize >> 1;
    this.window = new Float32Array(fftSize);
    this.re = new Float32Array(fftSize);
    this.im = new Float32Array(fftSize);
    this.mag = new Float32Array(this.halfN);
    this.prevPitchAct = new Float32Array(NUM_KEYS);
    this.prevPitchLog = new Float32Array(NUM_KEYS);

    // Hann window normalized by coherent gain
    let winSum = 0;
    for (let i = 0; i < fftSize; i++) {
      const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (fftSize - 1)));
      this.window[i] = w;
      winSum += w;
    }
    const scale = 2.0 / winSum;
    for (let i = 0; i < fftSize; i++) this.window[i] *= scale;

    // Bit-reversal table
    const bits = Math.round(Math.log2(fftSize));
    this.bitRev = new Uint32Array(fftSize);
    for (let i = 0; i < fftSize; i++) {
      let x = i;
      let r = 0;
      for (let b = 0; b < bits; b++) {
        r = (r << 1) | (x & 1);
        x >>= 1;
      }
      this.bitRev[i] = r;
    }

    // Twiddle factors
    this.twRe = new Float32Array(this.halfN);
    this.twIm = new Float32Array(this.halfN);
    for (let i = 0; i < this.halfN; i++) {
      const angle = (-2 * Math.PI * i) / fftSize;
      this.twRe[i] = Math.cos(angle);
      this.twIm[i] = Math.sin(angle);
    }

    this.tuningProfile = tuningProfile ? { ...tuningProfile } : DEFAULT_TUNING;
    this.binWeights = new Array(NUM_KEYS);
    this.rebuildBinWeights();
  }

  private rebuildBinWeights(): void {
    const df = this.sampleRate / this.fftSize;
    const tolMul = this.tuningProfile.enabled
      ? TOLERANCE_MULTIPLIERS[this.tuningProfile.tolerance] ?? 1.0
      : 1.0;

    for (let k = 0; k < NUM_KEYS; k++) {
      const midi = MIDI_MIN + k;
      const f0 = getKeyFreqHz(midi, this.tuningProfile);
      const B = pianoInharmonicity(midi);
      const harms: { bins: Uint16Array; weights: Float32Array; harm: number }[] = [];
      const maxH = midi < 48 ? 5 : midi < 72 ? 4 : midi < 90 ? 3 : 2;
      for (let h = 1; h <= maxH; h++) {
        const fh = h * f0 * Math.sqrt(1 + B * h * h);
        if (fh >= this.sampleRate * 0.45) break;
        const center = fh / df;
        const baseSigma = Math.max(0.85, Math.min(2.6, 0.012 * center + 0.72));
        // Cap widened sigma so adjacent semitones never smear into each other
        const semiBins = center * 0.059463; // 2^(1/12) - 1
        const maxSigma = midi < 48 ? Math.max(0.95, 0.025 * center + 0.55) : Math.max(1.05, Math.min(4.2, semiBins * 0.42));
        const sigmaBins = Math.min(maxSigma, baseSigma * tolMul);
        const b0 = Math.max(1, Math.floor(center - 2.6 * sigmaBins));
        const b1 = Math.min(this.halfN - 1, Math.ceil(center + 2.6 * sigmaBins));
        const len = b1 - b0 + 1;
        const bins = new Uint16Array(len);
        const weights = new Float32Array(len);
        let ws = 0;
        for (let b = b0; b <= b1; b++) {
          const d = (b - center) / sigmaBins;
          const wt = Math.exp(-0.5 * d * d);
          bins[b - b0] = b;
          weights[b - b0] = wt;
          ws += wt;
        }
        // Give low bass notes stronger partial 2/3 weight (iPhone mic bass roll-off resilience)
        const hGain = midi < 42 && h === 2 ? 0.85 : midi < 42 && h === 3 ? 0.65 : Math.pow(0.68, h - 1);
        for (let j = 0; j < len; j++) weights[j] = (weights[j] / Math.max(1e-6, ws)) * hGain;
        harms.push({ bins, weights, harm: h });
      }
      this.binWeights[k] = harms;
    }
  }

  setTuningProfile(profile?: PianoTuningProfile | null): void {
    this.tuningProfile = profile ? { ...profile, points: [...profile.points] } : DEFAULT_TUNING;
    this.rebuildBinWeights();
  }

  getTuningProfile(): PianoTuningProfile {
    return this.tuningProfile;
  }

  setSensitivity(s: number): void {
    this.sensitivity = Math.max(0.4, Math.min(2.0, s));
  }

  reset(): void {
    this.prevPitchAct.fill(0);
    this.prevPitchLog.fill(0);
    this.noiseFloor = 0.004;
    this.initialized = false;
  }

  private computeFft(): void {
    const N = this.fftSize;
    const re = this.re;
    const im = this.im;
    const br = this.bitRev;
    for (let i = 0; i < N; i++) {
      const j = br[i];
      if (j > i) {
        const tr = re[i];
        re[i] = re[j];
        re[j] = tr;
        const ti = im[i];
        im[i] = im[j];
        im[j] = ti;
      }
    }
    const twRe = this.twRe;
    const twIm = this.twIm;
    for (let size = 2; size <= N; size <<= 1) {
      const half = size >> 1;
      const step = N / size;
      for (let start = 0; start < N; start += size) {
        for (let k = 0; k < half; k++) {
          const twIdx = k * step;
          const wr = twRe[twIdx];
          const wi = twIm[twIdx];
          const oddIdx = start + k + half;
          const or = re[oddIdx];
          const oi = im[oddIdx];
          const tr = wr * or - wi * oi;
          const ti = wr * oi + wi * or;
          const evenIdx = start + k;
          re[oddIdx] = re[evenIdx] - tr;
          im[oddIdx] = im[evenIdx] - ti;
          re[evenIdx] += tr;
          im[evenIdx] += ti;
        }
      }
    }
    const mag = this.mag;
    for (let i = 0; i < this.halfN; i++) {
      mag[i] = Math.hypot(re[i], im[i]);
    }
  }

  analyze(samples: Float32Array): DspFrame {
    const N = this.fftSize;
    const re = this.re;
    const im = this.im;
    const win = this.window;
    let sumSq = 0;
    const len = Math.min(samples.length, N);
    for (let i = 0; i < len; i++) {
      const v = samples[i];
      sumSq += v * v;
      re[i] = v * win[i];
      im[i] = 0;
    }
    for (let i = len; i < N; i++) {
      re[i] = 0;
      im[i] = 0;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, len));

    // Adaptive noise floor (ignore near-zero startup frames; clamp within realistic mic range)
    if (!this.initialized) {
      if (rms >= 1e-4) {
        this.noiseFloor = Math.max(0.0025, Math.min(0.025, rms * 0.85));
        this.initialized = true;
      }
    } else if (rms < this.noiseFloor) {
      this.noiseFloor = Math.max(0.0025, this.noiseFloor * 0.90 + rms * 0.10);
    } else if (rms < this.noiseFloor * 2.5) {
      this.noiseFloor = Math.min(0.025, this.noiseFloor * 0.996 + rms * 0.004);
    }

    const activeThresh = Math.max(0.010 / this.sensitivity, this.noiseFloor * (3.2 / this.sensitivity));
    const isActive = rms > activeThresh;

    const pitchAct = new Float32Array(NUM_KEYS);
    const onsetAct = new Float32Array(NUM_KEYS);
    const chroma = new Float32Array(12);

    if (!isActive) {
      // Decay previous log energy gradually during silence so the next attack pops cleanly
      for (let k = 0; k < NUM_KEYS; k++) {
        this.prevPitchAct[k] *= 0.65;
        this.prevPitchLog[k] *= 0.72;
      }
      return {
        pitchAct,
        onsetAct,
        chroma,
        rms,
        onsetFlux: 0,
        isActive: false,
        noiseFloor: this.noiseFloor,
        topPitches: [],
      };
    }

    this.computeFft();
    const mag = this.mag;

    // 1. Raw harmonic salience using geometric-like fundamental+partial fusion
    const rawEnergy = new Float32Array(NUM_KEYS);
    const f0Energy = new Float32Array(NUM_KEYS);
    for (let k = 0; k < NUM_KEYS; k++) {
      const harms = this.binWeights[k];
      let sum = 0;
      let maxH = 0;
      let f0 = 0;
      for (let h = 0; h < harms.length; h++) {
        const { bins, weights, harm } = harms[h];
        let e = 0;
        for (let j = 0; j < bins.length; j++) e += mag[bins[j]] * weights[j];
        if (harm === 1) f0 = e;
        sum += e;
        if (e > maxH) maxH = e;
      }
      // Require some presence in fundamental (or 2nd partial for very low bass < C2)
      const midi = MIDI_MIN + k;
      const support = midi < 36 ? Math.max(f0, sum * 0.45) : Math.sqrt(Math.max(0, f0 * sum));
      rawEnergy[k] = support;
      f0Energy[k] = f0;
      void maxH;
    }

    // 2. Mild harmonic/octave suppression to reduce overtone false positives
    const suppressed = new Float32Array(NUM_KEYS);
    let peakVal = 1e-6;
    for (let k = 0; k < NUM_KEYS; k++) {
      let val = rawEnergy[k];
      // Subtract small fraction of lower octave & fifth below (only if lower key is much stronger)
      if (k >= 12 && rawEnergy[k - 12] > f0Energy[k] * 1.1) {
        val = Math.max(0, val - 0.34 * rawEnergy[k - 12]);
      }
      if (k >= 19 && rawEnergy[k - 19] > f0Energy[k] * 1.35) {
        val = Math.max(0, val - 0.22 * rawEnergy[k - 19]);
      }
      if (k >= 24 && rawEnergy[k - 24] > f0Energy[k] * 1.5) {
        val = Math.max(0, val - 0.14 * rawEnergy[k - 24]);
      }
      suppressed[k] = val;
      if (val > peakVal) peakVal = val;
    }

    // Normalize pitchAct by frame peak for gain invariance, while keeping onsetAct STRICTLY un-normalized!
    const invPeak = 1.0 / Math.max(peakVal, 0.004);
    let flux = 0;
    const gamma = 6.0;
    const scored: { midi: number; v: number }[] = [];
    for (let k = 0; k < NUM_KEYS; k++) {
      const rawVal = suppressed[k];
      const norm = Math.min(1.0, rawVal * invPeak);
      // Compress dynamic range so soft inner voices survive loud bass chords
      const comp = Math.log1p(gamma * rawVal * 16) / Math.log1p(gamma * peakVal * 16);
      pitchAct[k] = Math.max(0, 0.55 * norm + 0.45 * comp);

      // TRUE positive onset flux on UN-NORMALIZED energy: decaying tails & scaled noise NEVER spike!
      const rawLog = Math.log1p(180 * Math.max(0, rawVal - this.noiseFloor * 0.6));
      const diff = rawLog - this.prevPitchLog[k];
      if (diff > 0.22) {
        const o = Math.min(1.0, (diff - 0.12) * 0.65);
        onsetAct[k] = o;
        flux += o;
      }
      // Fast attack tracking + slow decay memory so subtle ripples/beating never re-trigger an onset
      this.prevPitchLog[k] =
        rawLog > this.prevPitchLog[k]
          ? rawLog
          : this.prevPitchLog[k] * 0.88 + rawLog * 0.12;
      this.prevPitchAct[k] = pitchAct[k];

      const pc = (MIDI_MIN + k) % 12;
      chroma[pc] += pitchAct[k] * pitchAct[k];
      if (pitchAct[k] > 0.34) {
        scored.push({ midi: MIDI_MIN + k, v: pitchAct[k] });
      }
    }

    // L2 normalize chroma
    let chNorm = 0;
    for (let c = 0; c < 12; c++) {
      chroma[c] = Math.sqrt(chroma[c]);
      chNorm += chroma[c] * chroma[c];
    }
    chNorm = Math.sqrt(chNorm);
    if (chNorm > 1e-6) {
      for (let c = 0; c < 12; c++) chroma[c] /= chNorm;
    }

    scored.sort((a, b) => b.v - a.v);
    const topPitches = scored.slice(0, 6).map((s) => s.midi);

    return {
      pitchAct,
      onsetAct,
      chroma,
      rms,
      onsetFlux: flux,
      isActive: true,
      noiseFloor: this.noiseFloor,
      topPitches,
    };
  }
}
