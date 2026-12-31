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

interface RecoveryChain {
  lastIdx: number;
  hits: number;
  lastTs: number;
  avgEm: number;
  dir: 'fwd' | 'back';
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
 *  - Missed-note, missed-measure & mistake-backtrack resilience: multi-chain sequential forward
 *    confirmation prevents spurious single-chord skips, while immediate/sequential backward recovery
 *    returns cleanly when the player corrects a mistake or restarts a measure.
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
  private prevOnsetFlux = 0;
  private silenceSec = 0;
  private resumeBoostSec = 0;
  private recoveryChains: RecoveryChain[] = [];
  private recentMismatchCount = 0;
  private lastMismatchTs = -10;
  private lastMoveTs = -10;
  private lastMoveFromIdx = -1;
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
    this.recoveryChains = [];
    this.recentMismatchCount = 0;
    this.lastMismatchTs = -10;
  }

  reset(startEventIdx = 0): void {
    const N = this.compiled.length;
    this.currIdx = Math.max(0, Math.min(Math.max(0, N - 1), startEventIdx));
    this.timeInCurr = 0;
    this.tempoFactor = 1.0;
    this.refractorySec = 0;
    this.lastConfidence = 0;
    this.prevRms = 0;
    this.prevOnsetFlux = 0;
    this.silenceSec = 0;
    this.resumeBoostSec = 0;
    this.lastMoveTs = -10;
    this.lastMoveFromIdx = -1;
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
    this.lastMoveFromIdx = this.currIdx;
    this.lastMoveTs = this.elapsedSec;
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

  private getMeasureStartForEvent(idx: number, measureOffset = 0): number {
    const N = this.compiled.length;
    if (N === 0 || idx < 0 || idx >= N) return -1;
    const targetM = this.compiled[idx].measureIdx + measureOffset;
    if (targetM < 0) return -1;
    const hit = this.measureStartIdx.get(targetM);
    if (hit !== undefined) return hit;
    for (let i = 0; i < N; i++) {
      if (this.compiled[i].measureIdx >= targetM) return i;
    }
    return -1;
  }

  private getBackScanStart(currIdx: number, maxSpan = 32): number {
    if (currIdx <= 0) return 0;
    const spanCap = Math.max(0, currIdx - maxSpan);
    const currM = this.compiled[currIdx].measureIdx;
    const targetM = Math.max(0, currM - 2);
    const mStart = this.measureStartIdx.get(targetM);
    if (mStart !== undefined && mStart < currIdx) {
      return Math.max(spanCap, mStart);
    }
    return spanCap;
  }

  private samePitchSet(a: CompiledEvent, b: CompiledEvent): boolean {
    if (a.attackKeys.length !== b.attackKeys.length) return false;
    for (let i = 0; i < a.attackKeys.length; i++) {
      if (!b.attackMask[a.attackKeys[i]]) return false;
    }
    return true;
  }

  private tryRecovery(
    frame: DspFrame,
    currEm: number,
    next1Em: number,
    next2Em: number,
    scaledExpDur: number,
    hasAnyOnset: boolean,
    rmsRising: boolean,
    maxRecoveryOnset: number,
    maxOnsetForEvent: (c: CompiledEvent) => number,
    isWaitMode: boolean
  ): { jumped: boolean; matchedIdx: number; ratio: number } {
    const N = this.compiled.length;

    // Expire stale recovery chains and mismatch history
    this.recoveryChains = this.recoveryChains.filter((ch) => this.elapsedSec - ch.lastTs <= 2.4);
    if (this.elapsedSec - this.lastMismatchTs > 2.8) {
      this.recentMismatchCount = 0;
    }

    // Ringing sustain tail of current note must not mask a strong fresh backtrack/mistake strike
    const currOnset = maxOnsetForEvent(this.compiled[this.currIdx]);
    const currIsRingingTail = currOnset < 0.08 && frame.onsetFlux >= 0.40;
    const effCurrEm = currIsRingingTail ? Math.min(currEm, 2.8) : currEm;

    // Snapshot BEFORE updating mismatch counter so a single stray wrong chord never triggers instant backtrack on itself
    const hadPriorMismatch = this.recentMismatchCount >= 1;
    if (
      (hasAnyOnset || rmsRising) &&
      effCurrEm < 3.0 &&
      next1Em < 3.2 &&
      this.elapsedSec - this.lastMismatchTs >= 0.16
    ) {
      this.recentMismatchCount = Math.min(8, this.recentMismatchCount + 1);
      this.lastMismatchTs = this.elapsedSec;
    }

    const nextM1 = this.getNextMeasureStart(this.currIdx, 1);
    const currMStart = this.getMeasureStartForEvent(this.currIdx, 0);
    const prevMStart = this.getMeasureStartForEvent(this.currIdx, -1);
    const backMaxIdx = isWaitMode ? this.currIdx - 2 : this.currIdx - 1;
    const fwdScanEnd = this.getAheadScanEnd(this.currIdx, 36);

    // Phase 2 FIRST: Extend existing sequential chains ('fwd' and 'back') — already-seeded 2-note chains
    // MUST confirm before a 1-note spectral neighbor inside immSet can hijack them!
    if (
      effCurrEm < 3.6 &&
      (isWaitMode || next1Em < 4.2) &&
      (hasAnyOnset || rmsRising || maxRecoveryOnset >= 0.16)
    ) {
      for (const ch of this.recoveryChains) {
        let bestStepJ = -1;
        let bestStepEm = -Infinity;
        for (let step = 1; step <= 2; step++) {
          const j = ch.lastIdx + step;
          if (ch.dir === 'fwd') {
            if (j <= this.currIdx || j > fwdScanEnd) continue;
          } else {
            if (j < 0 || j > backMaxIdx) continue;
          }
          const cj = this.compiled[j];
          if (cj.attackKeys.length === 0) continue;

          // Prevent double-counting two 25 ms frames of the same single hammer strike
          const sameP = this.samePitchSet(this.compiled[ch.lastIdx], cj);
          const expStep = this.compiled[ch.lastIdx].expectedSec / this.tempoFactor;
          const minGap = sameP
            ? Math.max(0.11, Math.min(0.28, expStep * 0.45))
            : Math.max(0.065, Math.min(0.20, expStep * 0.30));
          if (this.elapsedSec - ch.lastTs < minGap) continue;
          if (
            sameP &&
            !(
              frame.onsetFlux > this.prevOnsetFlux * 1.12 ||
              rmsRising ||
              maxOnsetForEvent(cj) >= 0.32
            )
          ) {
            continue;
          }

          const on = maxOnsetForEvent(cj);
          if (on < 0.15) continue;
          const mr = this.matchRatio(cj, frame);
          if (mr < 0.72) continue;
          const em = this.emissionScore(cj, frame, false);
          if (em < 4.0 || em <= Math.max(effCurrEm + 1.0, currEm + 0.6)) continue;
          if (ch.dir === 'fwd' && !isWaitMode && j > this.currIdx + 1 && em <= next1Em + 0.55) {
            continue;
          }
          if (ch.dir === 'back' && em <= next1Em + 0.8) {
            continue;
          }

          if (em > bestStepEm) {
            bestStepEm = em;
            bestStepJ = j;
          }
        }

        if (bestStepJ >= 0) {
          ch.lastIdx = bestStepJ;
          ch.hits++;
          ch.lastTs = this.elapsedSec;
          ch.avgEm = (ch.avgEm * (ch.hits - 1) + bestStepEm) / ch.hits;
        }
      }

      // Check confirmed chains (hits >= 2)
      let bestChain: RecoveryChain | null = null;
      let bestChainScore = -Infinity;
      for (const ch of this.recoveryChains) {
        if (ch.hits < 2) continue;
        if (ch.dir === 'fwd' && ch.lastIdx - this.currIdx > 3 && ch.avgEm < 4.3) continue;
        const score =
          ch.avgEm -
          0.015 * Math.abs(ch.lastIdx - this.currIdx) +
          (ch.dir === 'back' && (this.resumeBoostSec > 0 || hadPriorMismatch) ? 0.35 : 0);
        if (score > bestChainScore) {
          bestChainScore = score;
          bestChain = ch;
        }
      }

      if (bestChain) {
        const matchedIdx = bestChain.lastIdx;
        const mr = this.matchRatio(this.compiled[matchedIdx], frame);
        if (bestChain.dir === 'fwd') {
          for (let step = this.currIdx; step <= matchedIdx; step++) {
            this.rememberPlayedPitches(this.compiled[step]);
          }
        } else {
          for (let k = 0; k < NUM_KEYS; k++) this.pedalMemory[k] *= 0.45;
          this.rememberPlayedPitches(this.compiled[matchedIdx]);
        }
        const target = isWaitMode ? Math.min(N - 1, matchedIdx + 1) : matchedIdx;
        this.jumpTo(target);
        this.refractorySec = 0.12;
        this.resumeBoostSec = 0;
        return { jumped: true, matchedIdx, ratio: mr };
      }
    }

    // Phase 1: Immediate 1-note backtrack (returning to an earlier note after a mistake, brief pause, or in Wait mode)
    if (
      this.currIdx > 0 &&
      backMaxIdx >= 0 &&
      effCurrEm < 2.9 &&
      next1Em < 3.1 &&
      next2Em < 3.4 &&
      (this.resumeBoostSec > 0 || hadPriorMismatch || isWaitMode) &&
      (this.timeInCurr >= 0.16 || this.resumeBoostSec > 0 || isWaitMode) &&
      (hasAnyOnset || rmsRising || maxRecoveryOnset >= 0.22)
    ) {
      const immSet = new Set<number>();
      for (let j = Math.max(0, this.currIdx - 6); j <= backMaxIdx; j++) {
        immSet.add(j);
      }
      if (currMStart >= 0 && currMStart <= backMaxIdx) immSet.add(currMStart);
      if (prevMStart >= 0 && prevMStart <= backMaxIdx && this.currIdx - prevMStart <= 32) {
        immSet.add(prevMStart);
      }

      let bestImmIdx = -1;
      let bestImmRanked = -Infinity;
      let bestImmEm = -Infinity;
      let bestImmRatio = 0;

      for (const j of immSet) {
        const cj = this.compiled[j];
        if (cj.attackKeys.length === 0) continue;
        const on = maxOnsetForEvent(cj);
        // Prevent sustain-bounce back to the note we literally just finished
        if (
          j === this.lastMoveFromIdx &&
          this.elapsedSec - this.lastMoveTs < 0.24 &&
          this.resumeBoostSec <= 0 &&
          on < 0.34
        ) {
          continue;
        }
        if (on < 0.24) continue;
        const mr = this.matchRatio(cj, frame);
        if (mr < 0.85) continue;
        const em = this.emissionScore(cj, frame, false);
        if (em < 5.0 || em <= Math.max(effCurrEm + 1.8, currEm + 0.6) || em <= next1Em + 1.6) continue;

        // Without a pause, require stronger evidence when jumping back >1 event during continuous playing
        if (
          !isWaitMode &&
          this.resumeBoostSec <= 0 &&
          this.currIdx - j > 1 &&
          this.recentMismatchCount < 2 &&
          !(j === currMStart && em >= 5.6 && mr >= 0.95 && on >= 0.30) &&
          !(em >= 6.4 && mr >= 0.95 && on >= 0.34)
        ) {
          continue;
        }

        // Guard against forward ambiguity (wide enough to catch lagged fluent passages like Mozart)
        let fwdAmbiguous = false;
        const fwdLimit = Math.min(N - 1, this.currIdx + 8);
        for (let f = this.currIdx + 1; f <= fwdLimit; f++) {
          if (this.emissionScore(this.compiled[f], frame, false) >= em - 0.8) {
            fwdAmbiguous = true;
            break;
          }
        }
        if (fwdAmbiguous) continue;

        const ranked =
          em -
          0.03 * (this.currIdx - j) +
          (j === currMStart ? 0.30 : j === prevMStart ? 0.18 : 0);
        if (ranked > bestImmRanked) {
          bestImmRanked = ranked;
          bestImmIdx = j;
          bestImmEm = em;
          bestImmRatio = mr;
        }
      }

      if (bestImmIdx >= 0) {
        // If a stronger earlier event outside immSet matches much better, skip immediate jump and let Phase 3 seed it
        let strongerEarlierExists = false;
        const backStart = this.getBackScanStart(this.currIdx, 32);
        for (let k = backStart; k <= backMaxIdx; k++) {
          if (immSet.has(k)) continue;
          const ck = this.compiled[k];
          if (ck.attackKeys.length === 0) continue;
          if (this.emissionScore(ck, frame, false) >= bestImmEm + 0.8) {
            strongerEarlierExists = true;
            break;
          }
        }

        if (!strongerEarlierExists) {
          for (let k = 0; k < NUM_KEYS; k++) this.pedalMemory[k] *= 0.45;
          this.rememberPlayedPitches(this.compiled[bestImmIdx]);
          const target = isWaitMode ? Math.min(N - 1, bestImmIdx + 1) : bestImmIdx;
          this.jumpTo(target);
          this.refractorySec = 0.14;
          this.resumeBoostSec = 0;
          return { jumped: true, matchedIdx: bestImmIdx, ratio: bestImmRatio };
        }
      }
    }

    // Phase 3: Seed new 'fwd' and 'back' chains (no single-frame forward teleports except final event N-1)
    if (
      effCurrEm < 3.5 &&
      (isWaitMode || next1Em < 4.0) &&
      (hasAnyOnset || rmsRising || maxRecoveryOnset >= 0.18)
    ) {
      const fwdSeeds: { idx: number; em: number; rank: number }[] = [];
      for (let j = this.currIdx + 1; j <= fwdScanEnd; j++) {
        const cj = this.compiled[j];
        if (cj.attackKeys.length === 0) continue;
        const on = maxOnsetForEvent(cj);
        if (on < 0.16) continue;
        const mr = this.matchRatio(cj, frame);
        if (mr < 0.72) continue;
        const em = this.emissionScore(cj, frame, false);
        if (em < 4.1 || em <= Math.max(effCurrEm + 1.15, currEm + 0.6)) continue;
        if (!isWaitMode && j > this.currIdx + 1 && em <= next1Em + 0.55) continue;

        // End-of-piece single-event fallback ONLY on very last event N-1
        if (
          j === N - 1 &&
          em >= 5.2 &&
          mr >= 0.95 &&
          on >= 0.28 &&
          effCurrEm < 2.8 &&
          (this.resumeBoostSec > 0 || this.timeInCurr >= scaledExpDur * 1.2)
        ) {
          for (let step = this.currIdx; step <= N - 1; step++) {
            this.rememberPlayedPitches(this.compiled[step]);
          }
          this.jumpTo(N - 1);
          this.refractorySec = 0.12;
          this.resumeBoostSec = 0;
          return { jumped: true, matchedIdx: N - 1, ratio: mr };
        }

        const rank = em - 0.015 * (j - this.currIdx) + (j === nextM1 ? 0.12 : 0);
        fwdSeeds.push({ idx: j, em, rank });
      }
      fwdSeeds.sort((a, b) => b.rank - a.rank);
      for (const s of fwdSeeds.slice(0, 4)) {
        if (!this.recoveryChains.some((ch) => ch.dir === 'fwd' && ch.lastIdx === s.idx)) {
          this.recoveryChains.push({
            lastIdx: s.idx,
            hits: 1,
            lastTs: this.elapsedSec,
            avgEm: s.em,
            dir: 'fwd',
          });
        }
      }

      if (backMaxIdx >= 0) {
        const backStart = this.getBackScanStart(this.currIdx, 32);
        const backSeeds: { idx: number; em: number; rank: number }[] = [];
        for (let j = backStart; j <= backMaxIdx; j++) {
          const cj = this.compiled[j];
          if (cj.attackKeys.length === 0) continue;
          const on = maxOnsetForEvent(cj);
          if (on < 0.18) continue;
          const mr = this.matchRatio(cj, frame);
          if (mr < 0.75) continue;
          const em = this.emissionScore(cj, frame, false);
          if (em < 4.2 || em <= Math.max(effCurrEm + 1.2, currEm + 0.6) || em <= next1Em + 0.9) continue;
          const rank =
            em -
            0.015 * (this.currIdx - j) +
            (j === currMStart ? 0.25 : j === prevMStart ? 0.15 : 0);
          backSeeds.push({ idx: j, em, rank });
        }
        backSeeds.sort((a, b) => b.rank - a.rank);
        for (const s of backSeeds.slice(0, 4)) {
          if (!this.recoveryChains.some((ch) => ch.dir === 'back' && ch.lastIdx === s.idx)) {
            this.recoveryChains.push({
              lastIdx: s.idx,
              hits: 1,
              lastTs: this.elapsedSec,
              avgEm: s.em,
              dir: 'back',
            });
          }
        }
      }

      const sortChains = (arr: RecoveryChain[]) =>
        arr
          .sort((a, b) => b.hits - a.hits || b.avgEm - a.avgEm || b.lastTs - a.lastTs)
          .slice(0, 6);
      const fwdChains = sortChains(this.recoveryChains.filter((c) => c.dir === 'fwd'));
      const backChains = sortChains(this.recoveryChains.filter((c) => c.dir === 'back'));
      this.recoveryChains = [...fwdChains, ...backChains];
    }

    return { jumped: false, matchedIdx: -1, ratio: 0 };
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
      this.prevOnsetFlux = frame.onsetFlux;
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

    // Returning from silence (e.g., quiet/missed measure or breath at barline): boost recovery briefly
    if (this.silenceSec >= 0.14) {
      this.resumeBoostSec = 0.85;
      this.recoveryChains = [];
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
    const currMStart = this.getMeasureStartForEvent(this.currIdx, 0);

    // Check onset ahead (+1..+3, start of next measure) AND behind (-1, -2, current measure start)
    // so soft attacks forward or backward wake the follower without breaking pauseDrift === 0
    let maxRecoveryOnset = 0;
    for (let k = 1; k <= 3 && this.currIdx + k < N; k++) {
      const mo = maxOnsetForEvent(this.compiled[this.currIdx + k]);
      if (mo > maxRecoveryOnset) maxRecoveryOnset = mo;
    }
    if (nextM1 > this.currIdx + 3) {
      for (let k = 0; k < 2 && nextM1 + k < N; k++) {
        const mo = maxOnsetForEvent(this.compiled[nextM1 + k]);
        if (mo > maxRecoveryOnset) maxRecoveryOnset = mo;
      }
    }
    for (let k = 1; k <= 2 && this.currIdx - k >= 0; k++) {
      const mo = maxOnsetForEvent(this.compiled[this.currIdx - k]);
      if (mo > maxRecoveryOnset) maxRecoveryOnset = mo;
    }
    if (currMStart >= 0 && currMStart < this.currIdx) {
      const mo = maxOnsetForEvent(this.compiled[currMStart]);
      if (mo > maxRecoveryOnset) maxRecoveryOnset = mo;
    }

    // Wait mode: stay put until expected note(s) sound — OR recover forward/backward cleanly via tryRecovery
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
          this.lastMoveFromIdx = this.currIdx;
          this.lastMoveTs = this.elapsedSec;
          this.currIdx = nextIdx;
          this.timeInCurr = 0;
          this.refractorySec = 0.08;
          this.clearRecoveryState();
        }
      } else {
        this.lastConfidence = 0.35;
        if (
          this.refractorySec <= 0 &&
          (hasAnyOnset || rmsRising || maxRecoveryOnset >= 0.16 || this.timeInCurr >= 0.25)
        ) {
          const currEmW = this.emissionScore(cWait, frame, true);
          const next1EmW =
            this.currIdx + 1 < N ? this.emissionScore(this.compiled[this.currIdx + 1], frame, false) : -99;
          const next2EmW =
            this.currIdx + 2 < N ? this.emissionScore(this.compiled[this.currIdx + 2], frame, false) : -99;
          const scaledExpDurW = Math.max(0.08, cWait.expectedSec / this.tempoFactor);
          const rec = this.tryRecovery(
            frame,
            currEmW,
            next1EmW,
            next2EmW,
            scaledExpDurW,
            hasAnyOnset,
            rmsRising,
            maxRecoveryOnset,
            maxOnsetForEvent,
            true
          );
          if (rec.jumped) {
            this.recentMatchedPitches = this.countMatchedPitches(this.compiled[rec.matchedIdx], frame);
            this.lastConfidence = rec.ratio;
            didRelocalize = true;
          }
        }
      }

      this.prevRms = frame.rms;
      this.prevOnsetFlux = frame.onsetFlux;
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

    // Freeze state propagation during smooth decaying sustain-pedal tails (no new hammer attack & RMS not rising!)
    const isDecayingTail = !hasAnyOnset && !rmsRising && maxRecoveryOnset < 0.14 && frame.rms <= this.prevRms * 1.02;
    this.prevRms = frame.rms;
    if (isDecayingTail) {
      this.prevOnsetFlux = frame.onsetFlux;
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
        // After a mistake or pause, don't let a weak partial forward match (e.g. shared bass note) swallow an unambiguous backtrack
        let interceptedBack = false;
        if (
          delta > 0 &&
          (delta >= 2 || bestEm < 6.0) &&
          (this.resumeBoostSec > 0 || this.recentMismatchCount >= 1 || (delta >= 2 && bestEm < 5.5)) &&
          this.currIdx > 0
        ) {
          const strictOnly = this.resumeBoostSec <= 0 && this.recentMismatchCount < 1;
          const prevMStart = this.getMeasureStartForEvent(this.currIdx, -1);
          const backCands = new Set<number>();
          for (let bj = Math.max(0, this.currIdx - 6); bj < this.currIdx; bj++) backCands.add(bj);
          if (currMStart >= 0 && currMStart < this.currIdx) backCands.add(currMStart);
          if (prevMStart >= 0 && prevMStart < this.currIdx && this.currIdx - prevMStart <= 32) backCands.add(prevMStart);

          let bestBIdx = -1;
          let bestBScore = -Infinity;
          for (const bj of backCands) {
            const cb = this.compiled[bj];
            if (cb.attackKeys.length === 0) continue;
            const bOn = maxOnsetForEvent(cb);
            if (bOn < (strictOnly ? 0.35 : 0.28)) continue;
            if (
              bj === this.lastMoveFromIdx &&
              this.elapsedSec - this.lastMoveTs < 0.24 &&
              this.resumeBoostSec <= 0 &&
              bOn < 0.34
            ) {
              continue;
            }
            const bMr = this.matchRatio(cb, frame);
            if (bMr < 0.95) continue;
            const bEm = this.emissionScore(cb, frame, false);
            const minBEm = strictOnly ? 6.5 : 5.6;
            const minOverBest = strictOnly ? 1.8 : 1.4;
            if (bEm < minBEm || bEm <= bestEm + minOverBest || bEm <= currEm + 1.8) continue;
            const ranked = bEm + (bj === currMStart ? 0.30 : bj === prevMStart ? 0.18 : 0) - 0.03 * (this.currIdx - bj);
            if (ranked > bestBScore) {
              bestBScore = ranked;
              bestBIdx = bj;
            }
          }

          if (bestBIdx >= 0) {
            for (let k = 0; k < NUM_KEYS; k++) this.pedalMemory[k] *= 0.45;
            this.rememberPlayedPitches(this.compiled[bestBIdx]);
            this.jumpTo(bestBIdx);
            this.refractorySec = 0.14;
            this.resumeBoostSec = 0;
            didRelocalize = true;
            interceptedBack = true;
          }
        }

        if (!interceptedBack) {
          if (delta === 1 && this.timeInCurr > 0.08 && this.timeInCurr < currComp.expectedSec * 3.0) {
            const obsRatio = currComp.expectedSec / this.timeInCurr;
            const clampedRatio = Math.max(0.45, Math.min(2.2, obsRatio));
            this.tempoFactor = this.tempoFactor * 0.86 + clampedRatio * 0.14;
          }
          for (let step = this.currIdx; step <= Math.min(bestJ, N - 1); step++) {
            this.rememberPlayedPitches(this.compiled[step]);
          }
          const newComp = this.compiled[bestJ];
          this.lastMoveFromIdx = this.currIdx;
          this.lastMoveTs = this.elapsedSec;
          this.currIdx = bestJ;
          this.timeInCurr = 0;
          this.clearRecoveryState();
          this.refractorySec = Math.max(0.095, Math.min(0.24, (newComp.expectedSec / this.tempoFactor) * 0.45));
          this.logBelief.fill(LOG_EPS);
          this.logBelief[bestJ] = 0;
          if (bestJ + 1 < N) this.logBelief[bestJ + 1] = -1.6;
        }
      }
    }

    // Missed-measure & mistake-backtrack recovery (shared sequential multi-chain matcher)
    if (
      this.currIdx === prevIdx &&
      this.refractorySec <= 0 &&
      (hasAnyOnset || rmsRising || maxRecoveryOnset >= 0.16)
    ) {
      const rec = this.tryRecovery(
        frame,
        currEm,
        next1Em,
        next2Em,
        scaledExpDur,
        hasAnyOnset,
        rmsRising,
        maxRecoveryOnset,
        maxOnsetForEvent,
        false
      );
      if (rec.jumped) {
        didRelocalize = true;
      } else if (currEm >= 4.2 && this.lastConfidence > 0.60) {
        // Only clear recovery when currIdx is genuinely matching well
        this.clearRecoveryState();
      }
    } else if (this.currIdx !== prevIdx || (this.lastConfidence > 0.60 && currEm >= 4.2)) {
      this.clearRecoveryState();
    }

    // Decay sustain-pedal memory (~1.45 s time constant)
    const decay = Math.exp(-this.frameDt / 1.45);
    for (let k = 0; k < NUM_KEYS; k++) this.pedalMemory[k] *= decay;

    this.prevOnsetFlux = frame.onsetFlux;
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
