import type { FollowMode, HandMode, ScoreEvent } from '../types/score';
import { MIDI_MAX, MIDI_MIN, NUM_KEYS, type DspFrame } from './audioDsp';

export interface FollowerSnapshot {
  eventIdx: number;
  measureIdx: number;
  measureNum: number;
  confidence: number;
  tempoFactor: number;
  effectiveBpm: number;
  isListeningActive: boolean;
  isLocked: boolean;
  didRelocalize: boolean;
  matchedPitches: number[];
  expectedPitches: number[];
  progress: number;
}

interface CompiledEvent {
  idx: number;
  measureIdx: number;
  tickInMeasure: number;
  attackKeys: number[]; // indices 0..87
  sustainKeys: number[]; // indices 0..87
  attackMask: Uint8Array;
  sustainMask: Uint8Array;
  chroma: Float32Array; // length 12, L2-normalized
  attackChroma: Float32Array; // length 12, L2-normalized
  expectedSec: number;
  minDurSec: number;
}

const LOG_EPS = -18;

function logSumExp(arr: Float64Array, start: number, end: number): number {
  let mx = -Infinity;
  for (let i = start; i <= end; i++) {
    if (arr[i] > mx) mx = arr[i];
  }
  if (mx <= -1e9) return -1e9;
  let s = 0;
  for (let i = start; i <= end; i++) {
    if (arr[i] > mx - 35) s += Math.exp(arr[i] - mx);
  }
  return mx + Math.log(Math.max(1e-18, s));
}

/**
 * Causal Sliding-Window Bayesian HMM Piano Score Follower.
 *
 * Key design properties for real-world iPhone + acoustic piano reliability:
 *  - Sustain-pedal decay model: remembers recently played pitches with exponential decay (~1.5 s)
 *    so ringing strings under the pedal never penalize moving forward.
 *  - Positive onset flux weighting: new hammer strikes dominate state transitions.
 *  - Strict silence gate: freezes state transitions completely when player pauses.
 *  - Missed-note & missed-measure resilience: scans ahead into the next 1–2 measures in BOTH
 *    flow and wait modes so the cursor never deadlocks on a quiet/unheard measure.
 *  - Adaptive tempo tracker (0.35x .. 2.5x nominal BPM) + local hysteresis against cursor jitter.
 */
export class ScoreFollower {
  private events: ScoreEvent[] = [];
  private compiled: CompiledEvent[] = [];
  private measureStartIdx = new Map<number, number>();
  private nominalBpm = 96;
  private handMode: HandMode = 'both';
  private followMode: FollowMode = 'flow';

  private logBelief: Float64Array = new Float64Array(0);
  private nextLogBelief: Float64Array = new Float64Array(0);
  private pedalMemory: Float32Array = new Float32Array(NUM_KEYS);
  private currIdx = 0;
  private frameDt = 0.025;
  private timeInCurr = 0;
  private tempoFactor = 1.0;
  private refractorySec = 0;
  private lastConfidence = 0;
  private recentMatchedPitches: number[] = [];
  private prevRms = 0;
  private stuckAttacks = 0;
  private silenceSec = 0;
  private resumeBoostSec = 0;
  private aheadCandIdx = -1;
  private aheadCandHits = 0;
  private lastAheadAttackTs = 0;
  private elapsedSec = 0;

  load(events: ScoreEvent[], nominalBpm: number, handMode: HandMode = 'both', followMode: FollowMode = 'flow'): void {
    this.events = events;
    this.nominalBpm = Math.max(30, Math.min(240, nominalBpm || 96));
    this.handMode = handMode;
    this.followMode = followMode;
    this.compileEvents();
    this.reset(0);
  }

  setOptions(handMode: HandMode, followMode: FollowMode): void {
    const recompile = handMode !== this.handMode;
    this.handMode = handMode;
    this.followMode = followMode;
    if (recompile && this.events.length > 0) {
      this.compileEvents();
    }
  }

  private compileEvents(): void {
    this.measureStartIdx = new Map<number, number>();
    this.compiled = this.events.map((ev, idx) => {
      if (!this.measureStartIdx.has(ev.measureIdx)) {
        this.measureStartIdx.set(ev.measureIdx, idx);
      }
      const atkP =
        this.handMode === 'rh'
          ? ev.attackRh.length ? ev.attackRh : ev.attackPitches
          : this.handMode === 'lh'
          ? ev.attackLh.length ? ev.attackLh : ev.attackPitches
          : ev.attackPitches;
      const susP =
        this.handMode === 'rh'
          ? ev.sustainRh
          : this.handMode === 'lh'
          ? ev.sustainLh
          : ev.sustainPitches;

      const attackMask = new Uint8Array(NUM_KEYS);
      const sustainMask = new Uint8Array(NUM_KEYS);
      const attackKeys: number[] = [];
      const sustainKeys: number[] = [];
      const chroma = new Float32Array(12);
      const attackChroma = new Float32Array(12);

      for (const m of atkP) {
        if (m < MIDI_MIN || m > MIDI_MAX) continue;
        const k = m - MIDI_MIN;
        if (!attackMask[k]) {
          attackMask[k] = 1;
          attackKeys.push(k);
          attackChroma[m % 12] += 1.0;
          chroma[m % 12] += 1.0;
        }
      }
      for (const m of susP) {
        if (m < MIDI_MIN || m > MIDI_MAX) continue;
        const k = m - MIDI_MIN;
        if (!attackMask[k] && !sustainMask[k]) {
          sustainMask[k] = 1;
          sustainKeys.push(k);
          chroma[m % 12] += 0.45;
        }
      }

      let cn = 0;
      for (let c = 0; c < 12; c++) cn += chroma[c] * chroma[c];
      cn = Math.sqrt(cn);
      if (cn > 1e-6) for (let c = 0; c < 12; c++) chroma[c] /= cn;

      let acn = 0;
      for (let c = 0; c < 12; c++) acn += attackChroma[c] * attackChroma[c];
      acn = Math.sqrt(acn);
      if (acn > 1e-6) for (let c = 0; c < 12; c++) attackChroma[c] /= acn;

      const rawDur = Math.max(0.065, ev.expectedSec || 0.25);
      return {
        idx,
        measureIdx: ev.measureIdx,
        tickInMeasure: ev.tickInMeasure,
        attackKeys,
        sustainKeys,
        attackMask,
        sustainMask,
        chroma,
        attackChroma,
        expectedSec: rawDur,
        minDurSec: Math.max(0.045, Math.min(0.18, rawDur * 0.34)),
      };
    });

    const N = this.compiled.length;
    this.logBelief = new Float64Array(N);
    this.nextLogBelief = new Float64Array(N);
  }

  private clearRecoveryState(): void {
    this.stuckAttacks = 0;
    this.aheadCandIdx = -1;
    this.aheadCandHits = 0;
    this.lastAheadAttackTs = 0;
  }

  reset(startEventIdx = 0): void {
    const N = this.compiled.length;
    this.currIdx = Math.max(0, Math.min(Math.max(0, N - 1), startEventIdx));
    this.timeInCurr = 0;
    this.tempoFactor = 1.0;
    this.refractorySec = 0;
    this.lastConfidence = 0;
    this.prevRms = 0;
    this.silenceSec = 0;
    this.resumeBoostSec = 0;
    this.elapsedSec = 0;
    this.clearRecoveryState();
    this.pedalMemory.fill(0);
    this.recentMatchedPitches = [];
    if (N > 0) {
      this.logBelief.fill(LOG_EPS);
      this.logBelief[this.currIdx] = 0;
      if (this.currIdx + 1 < N) this.logBelief[this.currIdx + 1] = -2.2;
    }
  }

  jumpTo(eventIdx: number): void {
    const N = this.compiled.length;
    if (N === 0) return;
    const clamped = Math.max(0, Math.min(N - 1, eventIdx));
    this.currIdx = clamped;
    this.timeInCurr = 0;
    this.refractorySec = 0;
    this.clearRecoveryState();
    this.logBelief.fill(LOG_EPS);
    this.logBelief[clamped] = 0;
    if (clamped + 1 < N) this.logBelief[clamped + 1] = -1.8;
  }

  getCurrentIndex(): number {
    return this.currIdx;
  }

  /**
   * Compute emission log-likelihood for candidate event `c` given the current audio frame
   * and ringing sustain-pedal memory.
   */
  private emissionScore(c: CompiledEvent, frame: DspFrame, isStay: boolean): number {
    const pitchAct = frame.pitchAct;
    const onsetAct = frame.onsetAct;
    const chroma = frame.chroma;

    const nAtk = c.attackKeys.length;
    if (nAtk === 0) {
      return -0.2;
    }

    // 1. Chroma cosine similarity (very robust to octaves and phone mic low-cut)
    let chDot = 0;
    let chAtkDot = 0;
    for (let p = 0; p < 12; p++) {
      chDot += chroma[p] * c.chroma[p];
      chAtkDot += chroma[p] * c.attackChroma[p];
    }

    // 2. Pitch activation recall (attack keys present in current spectrum)
    let atkRecall = 0;
    let atkOnset = 0;
    let bestKeyAct = 0;
    for (let i = 0; i < nAtk; i++) {
      const k = c.attackKeys[i];
      const pa = pitchAct[k];
      const oa = onsetAct[k];
      // Allow slight octave tolerance for very low bass (A0..C2) captured on small mics
      const octPa = k < 15 && k + 12 < NUM_KEYS ? Math.max(pa, pitchAct[k + 12] * 0.72) : pa;
      atkRecall += octPa;
      atkOnset += oa;
      if (octPa > bestKeyAct) bestKeyAct = octPa;
    }
    atkRecall /= nAtk;
    atkOnset /= nAtk;

    // 3. Unexplained energy penalty (ignore pitches explained by attack, sustain, OR pedal decay!)
    let unexpected = 0;
    let totalAct = 0;
    for (let k = 0; k < NUM_KEYS; k++) {
      const pa = pitchAct[k];
      if (pa < 0.22) continue;
      totalAct += pa;
      const explained =
        c.attackMask[k] ||
        c.sustainMask[k] ||
        this.pedalMemory[k] > 0.2 ||
        (k >= 12 && (c.attackMask[k - 12] || c.sustainMask[k - 12])) || // harmonic 2
        (k >= 19 && (c.attackMask[k - 19] || c.sustainMask[k - 19])); // harmonic 3
      if (!explained) {
        unexpected += pa;
      }
    }
    const precision = totalAct > 1e-4 ? Math.max(0, 1.0 - unexpected / totalAct) : 0.5;

    // Onset helps strongly when transitioning into a new event; sustain helps when staying
    const onsetWeight = isStay ? 0.45 : 2.15;
    const score =
      3.1 * atkRecall +
      onsetWeight * atkOnset +
      2.3 * chAtkDot +
      1.1 * chDot +
      1.55 * precision +
      0.55 * bestKeyAct;

    return score;
  }

  /** Detect whether current frame contains all expected attack notes for wait-mode */
  private countMatchedPitches(c: CompiledEvent, frame: DspFrame): number[] {
    const matched: number[] = [];
    for (let i = 0; i < c.attackKeys.length; i++) {
      const k = c.attackKeys[i];
      const pa = frame.pitchAct[k];
      const octPa = k < 15 && k + 12 < NUM_KEYS ? Math.max(pa, frame.pitchAct[k + 12] * 0.72) : pa;
      if (octPa >= 0.34) matched.push(k + MIDI_MIN);
    }
    return matched;
  }

  private getNextMeasureStart(currIdx: number, offset = 1): number {
    const N = this.compiled.length;
    if (currIdx >= N) return -1;
    const targetM = this.compiled[currIdx].measureIdx + offset;
    const hit = this.measureStartIdx.get(targetM);
    if (hit !== undefined && hit > currIdx) return hit;
    for (let i = currIdx + 1; i < N; i++) {
      if (this.compiled[i].measureIdx >= targetM) return i;
    }
    return -1;
  }

  private getAheadScanEnd(currIdx: number, maxSpan = 36): number {
    const N = this.compiled.length;
    if (currIdx >= N - 1) return N - 1;
    const endCap = Math.min(N - 1, currIdx + maxSpan);
    const m3 = this.getNextMeasureStart(currIdx, 3);
    if (m3 > currIdx) return Math.min(endCap, Math.max(currIdx + 12, m3 - 1));
    return endCap;
  }

  private matchRatio(c: CompiledEvent, frame: DspFrame): number {
    if (c.attackKeys.length === 0) return 0;
    let hits = 0;
    for (let i = 0; i < c.attackKeys.length; i++) {
      const k = c.attackKeys[i];
      const pa = frame.pitchAct[k];
      const octPa = k < 15 && k + 12 < NUM_KEYS ? Math.max(pa, frame.pitchAct[k + 12] * 0.72) : pa;
      if (octPa >= 0.34) hits++;
    }
    return hits / c.attackKeys.length;
  }

  /**
   * Process one DSP frame (hop = dtSec, typically 0.025 s).
   */
  update(frame: DspFrame, dtSec = 0.025): FollowerSnapshot {
    this.frameDt = Math.max(0.008, Math.min(0.1, dtSec));
    this.elapsedSec += this.frameDt;
    const N = this.compiled.length;
    if (N === 0) {
      return {
        eventIdx: 0,
        measureIdx: 0,
        measureNum: 1,
        confidence: 0,
        tempoFactor: 1,
        effectiveBpm: this.nominalBpm,
        isListeningActive: false,
        isLocked: false,
        didRelocalize: false,
        matchedPitches: [],
        expectedPitches: [],
        progress: 0,
      };
    }

    // Strict silence gate: zero drift & clean belief re-anchoring when player pauses or stops
    if (!frame.isActive) {
      const pDecay = Math.exp(-this.frameDt / 1.1);
      for (let k = 0; k < NUM_KEYS; k++) this.pedalMemory[k] *= pDecay;
      this.refractorySec = Math.max(0, this.refractorySec - this.frameDt);
      this.silenceSec += this.frameDt;
      this.resumeBoostSec = 0;
      this.prevRms = frame.rms;
      this.logBelief.fill(LOG_EPS);
      this.logBelief[this.currIdx] = 0;
      if (this.currIdx + 1 < N) this.logBelief[this.currIdx + 1] = -1.6;
      const ev = this.events[this.currIdx];
      return {
        eventIdx: this.currIdx,
        measureIdx: ev.measureIdx,
        measureNum: ev.measureNum,
        confidence: this.lastConfidence * 0.9,
        tempoFactor: this.tempoFactor,
        effectiveBpm: Math.round(this.nominalBpm * this.tempoFactor),
        isListeningActive: false,
        isLocked: this.lastConfidence > 0.35,
        didRelocalize: false,
        matchedPitches: [],
        expectedPitches: ev.attackPitches,
        progress: N > 1 ? this.currIdx / (N - 1) : 1,
      };
    }

    // Returning from silence (e.g., quiet/missed measure or breath at barline): boost next-measure capture briefly
    if (this.silenceSec >= 0.14) {
      this.resumeBoostSec = 0.85;
      this.aheadCandIdx = -1;
      this.aheadCandHits = 0;
    } else if (this.resumeBoostSec > 0) {
      this.resumeBoostSec = Math.max(0, this.resumeBoostSec - this.frameDt);
    }
    this.silenceSec = 0;

    this.timeInCurr += this.frameDt;
    this.refractorySec = Math.max(0, this.refractorySec - this.frameDt);

    // Helper: max per-key onset strength on a candidate event
    const maxOnsetForEvent = (c: CompiledEvent): number => {
      let mx = 0;
      for (let i = 0; i < c.attackKeys.length; i++) {
        const v = frame.onsetAct[c.attackKeys[i]];
        if (v > mx) mx = v;
      }
      return mx;
    };

    const strongOnset = frame.onsetFlux > 0.32;
    const hasAnyOnset = frame.onsetFlux > 0.14;
    const rmsRising = frame.rms > this.prevRms * 1.08;
    const nextM1 = this.getNextMeasureStart(this.currIdx, 1);

    // Wait mode: stay put until expected note(s) sound — OR advance cleanly if player moved to the next note/measure
    if (this.followMode === 'wait' && this.currIdx < N) {
      const cWait = this.compiled[this.currIdx];
      const matched = this.countMatchedPitches(cWait, frame);
      const need = Math.min(cWait.attackKeys.length, Math.max(1, Math.ceil(cWait.attackKeys.length * 0.7)));
      let didRelocalize = false;

      if (matched.length >= need) {
        const nextIdx = Math.min(N - 1, this.currIdx + 1);
        this.recentMatchedPitches = matched;
        this.lastConfidence = matched.length / Math.max(1, cWait.attackKeys.length);
        if (nextIdx !== this.currIdx && this.refractorySec <= 0) {
          this.rememberPlayedPitches(cWait);
          this.currIdx = nextIdx;
          this.timeInCurr = 0;
          this.refractorySec = 0.08;
          this.clearRecoveryState();
        }
      } else {
        this.lastConfidence = 0.35;
        // Look ahead to next note(s) and next 1–2 measures so Wait mode never deadlocks on a missed measure
        if (this.refractorySec <= 0 && (hasAnyOnset || rmsRising || this.timeInCurr >= 0.25)) {
          const scanEnd = this.getAheadScanEnd(this.currIdx, 36);
          const currEm = this.emissionScore(cWait, frame, true);
          let bestIdx = -1;
          let bestScore = -Infinity;
          let bestRatio = 0;
          let bestOnset = 0;

          for (let j = this.currIdx + 1; j <= scanEnd; j++) {
            const cj = this.compiled[j];
            if (cj.attackKeys.length === 0) continue;
            const mr = this.matchRatio(cj, frame);
            if (mr < 0.75) continue;
            const on = maxOnsetForEvent(cj);
            const em = this.emissionScore(cj, frame, false);
            const isNextMeasStart = j === nextM1;
            const ranked = em + (isNextMeasStart ? 0.35 : 0);
            if (ranked > bestScore) {
              bestScore = ranked;
              bestIdx = j;
              bestRatio = mr;
              bestOnset = on;
            }
          }

          if (bestIdx > this.currIdx && bestScore >= 4.0 && bestScore > currEm + 1.0 && bestOnset >= 0.14) {
            const isSequential =
              this.aheadCandIdx >= 0 &&
              bestIdx >= this.aheadCandIdx &&
              bestIdx <= this.aheadCandIdx + 2;
            if (isSequential) {
              this.aheadCandHits++;
            } else {
              this.aheadCandHits = 1;
            }
            this.aheadCandIdx = bestIdx;
            const instant = bestRatio >= 0.99 && bestOnset >= 0.30 && bestScore >= 5.0 && currEm < 3.0;
            if (instant || this.aheadCandHits >= 2) {
              for (let step = this.currIdx; step <= bestIdx; step++) {
                this.rememberPlayedPitches(this.compiled[step]);
              }
              const targetNext = Math.min(N - 1, bestIdx + 1);
              this.recentMatchedPitches = this.countMatchedPitches(this.compiled[bestIdx], frame);
              this.lastConfidence = bestRatio;
              this.jumpTo(targetNext);
              this.refractorySec = 0.14;
              didRelocalize = true;
            }
          }
        }
      }

      this.prevRms = frame.rms;
      const evW = this.events[this.currIdx];
      return {
        eventIdx: this.currIdx,
        measureIdx: evW.measureIdx,
        measureNum: evW.measureNum,
        confidence: this.lastConfidence,
        tempoFactor: this.tempoFactor,
        effectiveBpm: Math.round(this.nominalBpm * this.tempoFactor),
        isListeningActive: true,
        isLocked: true,
        didRelocalize,
        matchedPitches: this.recentMatchedPitches,
        expectedPitches: evW.attackPitches,
        progress: N > 1 ? this.currIdx / (N - 1) : 1,
      };
    }

    // Check onset ahead in tight window (+1..+3) AND start of the next measure (so soft next-measure attacks break out!)
    let maxNextOnset = 0;
    for (let k = 1; k <= 3 && this.currIdx + k < N; k++) {
      const mo = maxOnsetForEvent(this.compiled[this.currIdx + k]);
      if (mo > maxNextOnset) maxNextOnset = mo;
    }
    if (nextM1 > this.currIdx + 3) {
      for (let k = 0; k < 2 && nextM1 + k < N; k++) {
        const mo = maxOnsetForEvent(this.compiled[nextM1 + k]);
        if (mo > maxNextOnset) maxNextOnset = mo;
      }
    }

    // Freeze state propagation during smooth decaying sustain-pedal tails (no new hammer attack & RMS not rising!)
    const isDecayingTail = !hasAnyOnset && !rmsRising && maxNextOnset < 0.14 && frame.rms <= this.prevRms * 1.02;
    this.prevRms = frame.rms;
    if (isDecayingTail) {
      const decay = Math.exp(-this.frameDt / 1.45);
      for (let k = 0; k < NUM_KEYS; k++) this.pedalMemory[k] *= decay;
      const evT = this.events[this.currIdx];
      return {
        eventIdx: this.currIdx,
        measureIdx: evT.measureIdx,
        measureNum: evT.measureNum,
        confidence: this.lastConfidence,
        tempoFactor: this.tempoFactor,
        effectiveBpm: Math.round(this.nominalBpm * this.tempoFactor),
        isListeningActive: true,
        isLocked: this.lastConfidence > 0.32,
        didRelocalize: false,
        matchedPitches: this.countMatchedPitches(this.compiled[this.currIdx], frame),
        expectedPitches: evT.attackPitches,
        progress: N > 1 ? this.currIdx / (N - 1) : 1,
      };
    }

    // Tight causal sliding HMM window [-1, +3] — prevents hidden drift & +7 teleportation during normal playing!
    const winBack = 1;
    const winFwd = 3;
    const jStart = Math.max(0, this.currIdx - winBack);
    const jEnd = Math.min(N - 1, this.currIdx + winFwd);

    this.nextLogBelief.fill(LOG_EPS);
    const currComp = this.compiled[this.currIdx];
    const scaledExpDur = Math.max(0.08, currComp.expectedSec / this.tempoFactor);

    // Precompute emissions once per candidate in window
    const emissions = new Float64Array(jEnd - jStart + 1);
    for (let j = jStart; j <= jEnd; j++) {
      emissions[j - jStart] = this.emissionScore(this.compiled[j], frame, j === this.currIdx);
    }

    const currEm = emissions[this.currIdx - jStart];
    const next1Em = this.currIdx + 1 <= jEnd ? emissions[this.currIdx + 1 - jStart] : -99;
    const next2Em = this.currIdx + 2 <= jEnd ? emissions[this.currIdx + 2 - jStart] : -99;

    // Forward HMM update inside tight window
    for (let j = jStart; j <= jEnd; j++) {
      const em = emissions[j - jStart];
      const candComp = this.compiled[j];
      const candOnset = maxOnsetForEvent(candComp);

      let bestPrev = -1e9;
      for (let i = jStart; i <= jEnd; i++) {
        const delta = j - i;
        let logTrans = -9.5;
        if (delta === 0) {
          const ratio = this.timeInCurr / scaledExpDur;
          logTrans = ratio < 0.80 ? -0.05 : hasAnyOnset || rmsRising ? -0.38 : -0.12;
        } else if (delta === 1) {
          const ci = this.compiled[i];
          const durExp = Math.max(0.08, ci.expectedSec / this.tempoFactor);
          const tooSoon = i === this.currIdx && this.timeInCurr < ci.minDurSec / Math.max(0.75, this.tempoFactor);
          const onsetBonus = candOnset > 0.16 ? 1.2 : strongOnset || rmsRising ? 0.65 : 0;
          const dueBonus = i === this.currIdx && this.timeInCurr >= durExp * 0.65 && (hasAnyOnset || rmsRising || candOnset > 0.10) ? 0.55 : 0;
          logTrans = -1.55 + (tooSoon ? -3.0 : 0) + onsetBonus + dueBonus;
        } else if (delta === 2) {
          // Missed-note recovery (i -> i+2): allow promptly after expected duration elapsed with clear attack
          const okTime = i !== this.currIdx || this.timeInCurr >= scaledExpDur * 0.72;
          const okOnset = strongOnset || rmsRising || candOnset > 0.14;
          const beatsNext1 = i !== this.currIdx || em > next1Em + (this.timeInCurr >= scaledExpDur * 1.15 ? 0.1 : 0.40);
          logTrans = okTime && okOnset && beatsNext1 ? -2.65 : -7.5;
        } else if (delta === 3) {
          // Larger skip (i -> i+3): guard against jumping repeated arpeggio cycles
          const okTime = i !== this.currIdx || this.timeInCurr >= scaledExpDur * 1.35;
          const beatsPrev = i !== this.currIdx || (em > next1Em + 0.55 && em > next2Em + 0.30);
          logTrans = okTime && (strongOnset || rmsRising) && beatsPrev ? -3.6 : -8.8;
        } else if (delta === -1) {
          logTrans = hasAnyOnset && em > currEm + 1.4 && em > next1Em + 0.9 ? -4.8 : -7.8;
        }

        const cand = this.logBelief[i] + logTrans;
        if (cand > bestPrev) bestPrev = cand;
      }
      this.nextLogBelief[j] = bestPrev + em;
    }

    // Normalize log beliefs across tight window
    const norm = logSumExp(this.nextLogBelief, jStart, jEnd);
    let bestJ = this.currIdx;
    let bestVal = -Infinity;
    for (let j = jStart; j <= jEnd; j++) {
      this.logBelief[j] = Math.max(LOG_EPS, this.nextLogBelief[j] - norm);
      if (this.logBelief[j] > bestVal) {
        bestVal = this.logBelief[j];
        bestJ = j;
      }
    }

    const postProb = Math.exp(Math.max(-20, bestVal));
    const bestEm = emissions[bestJ - jStart];
    const absConf = Math.max(0, Math.min(1, (bestEm - 1.6) / 5.4));
    this.lastConfidence = 0.55 * absConf + 0.45 * Math.min(1, postProb);

    let didRelocalize = false;
    const prevIdx = this.currIdx;

    // Advance with hysteresis & proportional refractory period; re-anchor belief immediately on every move!
    if (bestJ !== this.currIdx && this.refractorySec <= 0) {
      const delta = bestJ - this.currIdx;
      const currPost = Math.exp(Math.max(-20, this.logBelief[this.currIdx]));
      const candOnset = maxOnsetForEvent(this.compiled[bestJ]);
      const allowStepSize = delta <= 2 || this.timeInCurr > scaledExpDur * 1.35;
      const allowAdvance =
        delta < 0
          ? hasAnyOnset && postProb > currPost + 0.40 && bestEm > currEm + 1.4
          : allowStepSize &&
            (hasAnyOnset || rmsRising || candOnset > 0.14 || (bestEm > currEm + 1.4 && frame.rms > 0.025)) &&
            postProb > currPost + (delta === 1 ? 0.08 : 0.18) &&
            absConf > 0.22;

      if (allowAdvance) {
        if (delta === 1 && this.timeInCurr > 0.08 && this.timeInCurr < currComp.expectedSec * 3.0) {
          const obsRatio = currComp.expectedSec / this.timeInCurr;
          const clampedRatio = Math.max(0.45, Math.min(2.2, obsRatio));
          this.tempoFactor = this.tempoFactor * 0.86 + clampedRatio * 0.14;
        }
        for (let step = this.currIdx; step <= Math.min(bestJ, N - 1); step++) {
          this.rememberPlayedPitches(this.compiled[step]);
        }
        const newComp = this.compiled[bestJ];
        this.currIdx = bestJ;
        this.timeInCurr = 0;
        this.clearRecoveryState();
        this.refractorySec = Math.max(0.095, Math.min(0.24, (newComp.expectedSec / this.tempoFactor) * 0.45));
        this.logBelief.fill(LOG_EPS);
        this.logBelief[bestJ] = 0;
        if (bestJ + 1 < N) this.logBelief[bestJ + 1] = -1.6;
      }
    }

    // Missed-measure / multi-error recovery:
    // Scans ahead up to 2 full measures (capped at +36 events) whenever the tight HMM window did not advance
    // and there is real active acoustic attack energy — works even on soft playing (no hard rms > 0.025 gate!).
    if (
      this.currIdx === prevIdx &&
      this.refractorySec <= 0 &&
      (hasAnyOnset || rmsRising || maxNextOnset >= 0.18)
    ) {
      const scanStart = Math.min(N - 1, this.currIdx + 1);
      const scanEnd = this.getAheadScanEnd(this.currIdx, 36);
      if (scanEnd > this.currIdx) {
        let bestAhead = -1;
        let bestAheadScore = -Infinity;
        let bestAheadEm = -Infinity;
        let bestAheadOnset = 0;
        let bestAheadRatio = 0;

        for (let j = scanStart; j <= scanEnd; j++) {
          const cj = this.compiled[j];
          if (cj.attackKeys.length === 0) continue;
          const on = maxOnsetForEvent(cj);
          if (on < 0.16 && !hasAnyOnset) continue;
          const em = this.emissionScore(cj, frame, false);
          if (em < 3.8) continue;
          const isNextMeasStart = j === nextM1;
          const ranked = em + (isNextMeasStart ? 0.25 : 0);
          if (ranked > bestAheadScore) {
            bestAheadScore = ranked;
            bestAhead = j;
            bestAheadEm = em;
            bestAheadOnset = on;
            bestAheadRatio = this.matchRatio(cj, frame);
          }
        }

        const isNextMeasZone = nextM1 > 0 && bestAhead >= nextM1;
        const margin =
          this.resumeBoostSec > 0 || this.stuckAttacks >= 1 || (isNextMeasZone && currEm < 3.6)
            ? 1.05
            : 1.65;

        if (bestAhead > this.currIdx && bestAheadEm > currEm + margin && bestAheadOnset >= 0.16) {
          // Track consecutive matching or sequentially advancing hits (e.g., m+1 beat 1 -> m+1 beat 2)
          const sameOrNextStep =
            this.aheadCandIdx >= 0 &&
            this.elapsedSec - this.lastAheadAttackTs <= 2.2 &&
            bestAhead >= this.aheadCandIdx &&
            bestAhead <= this.aheadCandIdx + 2;

          if (sameOrNextStep && this.elapsedSec - this.lastAheadAttackTs >= 0.05) {
            this.aheadCandHits++;
            this.lastAheadAttackTs = this.elapsedSec;
            this.aheadCandIdx = bestAhead;
          } else if (!sameOrNextStep) {
            this.aheadCandHits = 1;
            this.lastAheadAttackTs = this.elapsedSec;
            this.aheadCandIdx = bestAhead;
          }

          if (currEm < 3.6 || bestAheadEm > currEm + 1.8) {
            this.stuckAttacks++;
          }

          // Instant jump when a clear, unambiguous attack lands on the next measure right after silence/missed measure
          const instantNextMeasure =
            bestAheadEm >= 4.9 &&
            bestAheadOnset >= 0.28 &&
            bestAheadRatio >= 0.75 &&
            currEm < 3.2 &&
            (isNextMeasZone || this.resumeBoostSec > 0 || this.timeInCurr >= scaledExpDur * 0.85);

          if (instantNextMeasure || this.aheadCandHits >= 2 || (this.stuckAttacks >= 2 && bestAheadEm > currEm + 1.05)) {
            for (let step = this.currIdx; step <= bestAhead; step++) {
              this.rememberPlayedPitches(this.compiled[step]);
            }
            this.jumpTo(bestAhead);
            this.refractorySec = 0.12;
            this.resumeBoostSec = 0;
            didRelocalize = true;
          }
        } else if (currEm >= 4.0 && this.lastConfidence > 0.55) {
          // Only clear recovery when currIdx is genuinely matching well
          this.clearRecoveryState();
        }
      }
    } else if (this.currIdx !== prevIdx || (this.lastConfidence > 0.62 && currEm >= 4.2)) {
      this.clearRecoveryState();
    }

    // Decay sustain-pedal memory (~1.45 s time constant)
    const decay = Math.exp(-this.frameDt / 1.45);
    for (let k = 0; k < NUM_KEYS; k++) this.pedalMemory[k] *= decay;

    const ev = this.events[this.currIdx];
    const matched = this.countMatchedPitches(this.compiled[this.currIdx], frame);
    if (matched.length > 0) this.recentMatchedPitches = matched;

    return {
      eventIdx: this.currIdx,
      measureIdx: ev.measureIdx,
      measureNum: ev.measureNum,
      confidence: this.lastConfidence,
      tempoFactor: this.tempoFactor,
      effectiveBpm: Math.round(this.nominalBpm * this.tempoFactor),
      isListeningActive: true,
      isLocked: this.lastConfidence > 0.32,
      didRelocalize,
      matchedPitches: matched,
      expectedPitches: ev.attackPitches,
      progress: N > 1 ? this.currIdx / (N - 1) : 1,
    };
  }

  private rememberPlayedPitches(c: CompiledEvent): void {
    for (let i = 0; i < c.attackKeys.length; i++) {
      this.pedalMemory[c.attackKeys[i]] = 1.0;
    }
    for (let i = 0; i < c.sustainKeys.length; i++) {
      this.pedalMemory[c.sustainKeys[i]] = Math.max(this.pedalMemory[c.sustainKeys[i]], 0.7);
    }
  }
}
