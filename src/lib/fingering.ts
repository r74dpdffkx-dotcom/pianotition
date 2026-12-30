import { FLAG_GRACE, FLAG_TIE_STOP, type NoteTuple, type PianoScore } from '../types/score';

/**
 * Physical keyboard geometry in white-key widths.
 * Pitch classes: C=0, C#=1, D=2, D#=3, E=4, F=5, F#=6, G=7, G#=8, A=9, A#=10, B=11.
 */
const KEY_X_OFFSET = [0, 0.6, 1, 1.45, 2, 3, 3.55, 4, 4.5, 5, 5.45, 6] as const;
const BLACK_PCS = new Uint8Array([0, 1, 0, 1, 0, 0, 1, 0, 1, 0, 1, 0]);

export function isBlackKey(midi: number): boolean {
  const pc = ((midi % 12) + 12) % 12;
  return BLACK_PCS[pc] === 1;
}

export function keyPhysicalX(midi: number): number {
  const pc = ((midi % 12) + 12) % 12;
  const oct = Math.floor(midi / 12);
  return oct * 7 + KEY_X_OFFSET[pc];
}

/**
 * Signed horizontal distance from note m1 to note m2 in the hand's anatomical frame:
 *   positive  = moving from thumb side toward pinky side
 *   negative  = moving from pinky side toward thumb side
 * Mirror-symmetric between RH (staff 1) and LH (staff 2).
 */
function signedHandDx(staff: 1 | 2, m1: number, m2: number): number {
  const raw = keyPhysicalX(m2) - keyPhysicalX(m1);
  return staff === 1 ? raw : -raw;
}

interface SpanLimits {
  minPrac: number;
  minComf: number;
  opt: number;
  maxComf: number;
  maxPrac: number;
}

/**
 * Parncutt / Balliauw biomechanical finger-pair span limits (in white-key widths)
 * indexed by `${f1}_${f2}` for f1 < f2 (1 = thumb .. 5 = pinky).
 * Negative min values represent comfortable/possible thumb-under crossing spans.
 */
const SPAN_TABLE: Record<string, SpanLimits> = {
  '1_2': { minPrac: -3.2, minComf: 0.45, opt: 1.5, maxComf: 3.1, maxPrac: 4.5 },
  '1_3': { minPrac: -2.8, minComf: 0.9, opt: 2.35, maxComf: 4.2, maxPrac: 5.7 },
  '1_4': { minPrac: -2.2, minComf: 1.5, opt: 3.5, maxComf: 5.8, maxPrac: 7.3 },
  '1_5': { minPrac: -0.6, minComf: 2.8, opt: 4.6, maxComf: 7.8, maxPrac: 9.2 },
  '2_3': { minPrac: 0.3, minComf: 0.55, opt: 1.15, maxComf: 2.15, maxPrac: 3.1 },
  '2_4': { minPrac: 0.7, minComf: 1.2, opt: 2.1, maxComf: 3.4, maxPrac: 4.6 },
  '2_5': { minPrac: 1.4, minComf: 2.0, opt: 3.4, maxComf: 4.8, maxPrac: 6.2 },
  '3_4': { minPrac: 0.25, minComf: 0.55, opt: 1.0, maxComf: 1.8, maxPrac: 2.7 },
  '3_5': { minPrac: 0.85, minComf: 1.25, opt: 2.1, maxComf: 3.25, maxPrac: 4.5 },
  '4_5': { minPrac: 0.25, minComf: 0.55, opt: 1.0, maxComf: 1.95, maxPrac: 2.9 },
};

function getPairSpan(fLo: number, fHi: number): SpanLimits {
  return SPAN_TABLE[`${fLo}_${fHi}`] || SPAN_TABLE['1_5'];
}

/**
 * Evaluate ergonomic span penalty between finger fA at position xA and finger fB at xB,
 * where fA < fB and dist = signedHandDx from fA to fB.
 */
function spanCost(fLo: number, fHi: number, dist: number, isChord: boolean): number {
  const s = getPairSpan(fLo, fHi);
  const wScale = isChord ? 1.0 : 0.72;
  if (dist >= s.minComf && dist <= s.maxComf) {
    // Gentle pull toward optimal span
    const dOpt = dist - s.opt;
    const range = Math.max(0.6, dOpt >= 0 ? s.maxComf - s.opt : s.opt - s.minComf);
    return wScale * 0.35 * (dOpt / range) * (dOpt / range);
  }
  if (dist > s.maxComf) {
    const over = dist - s.maxComf;
    if (dist <= s.maxPrac) {
      return wScale * (0.9 + 2.4 * over * over);
    }
    const overPrac = dist - s.maxPrac;
    return wScale * (5.2 + 5.5 * overPrac + 2.0 * overPrac * overPrac);
  }
  // dist < s.minComf (too cramped or inverted)
  const under = s.minComf - dist;
  if (dist >= s.minPrac) {
    return wScale * (0.8 + 1.8 * under * under);
  }
  const underPrac = s.minPrac - dist;
  return wScale * (5.5 + 5.0 * underPrac + 2.0 * underPrac * underPrac);
}

// Precomputed strictly-increasing finger combinations for chord sizes 1..5
const FINGER_COMBOS: number[][][] = [[], [], [], [], [], []];
(function buildCombos() {
  const dfs = (start: number, targetLen: number, cur: number[]) => {
    if (cur.length === targetLen) {
      FINGER_COMBOS[targetLen].push(cur.slice());
      return;
    }
    for (let f = start; f <= 5 - (targetLen - cur.length - 1); f++) {
      cur.push(f);
      dfs(f + 1, targetLen, cur);
      cur.pop();
    }
  };
  for (let k = 1; k <= 5; k++) dfs(1, k, []);
})();

interface HandNote {
  measureIdx: number;
  noteIdx: number;
  absTick: number;
  endAbsTick: number;
  durTick: number;
  midi: number;
  flags: number;
  explicitFinger: number | null;
}

interface Slice {
  absTick: number;
  notes: HandNote[]; // sorted in anatomical finger order (asc MIDI for RH, desc MIDI for LH)
  maxEndTick: number;
}

interface ActiveHold {
  midi: number;
  finger: number;
  endAbsTick: number;
}

function measureLengthTicks(
  time: [number, number],
  divisions: number
): number {
  const [b, bt] = time;
  return Math.max(divisions, Math.round((divisions * 4 * b) / Math.max(1, bt)));
}

/**
 * Generate candidate finger assignments for a single slice.
 * For >5 simultaneous notes in one hand, distributes 1..5 monotonically across sorted notes.
 */
function generateCandidates(slice: Slice): number[][] {
  const k = slice.notes.length;
  if (k === 0) return [];

  let base: number[][];
  if (k <= 5) {
    base = FINGER_COMBOS[k];
  } else {
    // Spread 1..5 evenly over k notes (e.g., dense 6+ note chord)
    const assigned: number[] = [];
    for (let i = 0; i < k; i++) {
      if (i === 0) assigned.push(1);
      else if (i === k - 1) assigned.push(5);
      else assigned.push(1 + Math.round((i * 4) / (k - 1)));
    }
    base = [assigned];
  }

  // Respect explicit MusicXML fingerings when valid and consistent
  const hasExplicit = slice.notes.some((n) => n.explicitFinger !== null);
  if (!hasExplicit) return base;

  const filtered = base.filter((cand) =>
    slice.notes.every((n, i) => n.explicitFinger === null || cand[i] === n.explicitFinger)
  );
  if (filtered.length > 0) return filtered;

  // If explicit annotations conflict with strictly increasing constraint, construct exact forced vector
  const forced = base[0].map((f, i) => slice.notes[i].explicitFinger ?? f);
  return [forced];
}

/**
 * Static ergonomic cost of playing a slice with a candidate finger assignment.
 */
function sliceStaticCost(
  staff: 1 | 2,
  slice: Slice,
  cand: number[]
): number {
  const k = slice.notes.length;
  let cost = 0;

  if (k === 1) {
    const f = cand[0];
    // Very slight preference away from weak 4th/5th on isolated notes
    if (f === 4) cost += 0.18;
    else if (f === 5) cost += 0.11;
    else if (f === 1 && isBlackKey(slice.notes[0].midi)) cost += 0.65;
    else if (f === 5 && isBlackKey(slice.notes[0].midi)) cost += 0.25;
    return cost;
  }

  const totalSpan = Math.abs(signedHandDx(staff, slice.notes[0].midi, slice.notes[k - 1].midi));
  const isWideChord = totalSpan >= 5.5;

  // Check black-key thumb / pinky placement
  for (let i = 0; i < k; i++) {
    const f = cand[i];
    const blk = isBlackKey(slice.notes[i].midi);
    if (blk && f === 1) {
      cost += isWideChord ? 0.35 : 2.1;
    } else if (blk && f === 5) {
      cost += isWideChord ? 0.2 : 1.05;
    }
    if (f === 4) cost += 0.08;
  }

  // Pairwise span cost across the chord
  for (let i = 0; i < k; i++) {
    for (let j = i + 1; j < k; j++) {
      const f1 = cand[i];
      const f2 = cand[j];
      if (f1 === f2) {
        // Playing two different pitches with one finger is penalized unless very close (e.g., thumbing a 2nd in >5-note chord)
        const d = Math.abs(signedHandDx(staff, slice.notes[i].midi, slice.notes[j].midi));
        cost += d <= 1.25 && k > 5 ? 0.8 : 9.0;
        continue;
      }
      const fLo = Math.min(f1, f2);
      const fHi = Math.max(f1, f2);
      const dist =
        f1 < f2
          ? signedHandDx(staff, slice.notes[i].midi, slice.notes[j].midi)
          : signedHandDx(staff, slice.notes[j].midi, slice.notes[i].midi);
      cost += spanCost(fLo, fHi, dist, true);
    }
  }

  // Classic root-position triad / octave preference: gently prefer 1-3-5 over 1-2-4 when comfortable
  if (k === 3 && cand[0] === 1 && cand[2] === 5 && totalSpan <= 5.2) {
    const lowerGap = signedHandDx(staff, slice.notes[0].midi, slice.notes[1].midi);
    const upperGap = signedHandDx(staff, slice.notes[1].midi, slice.notes[2].midi);
    if (cand[1] === 3 && Math.abs(lowerGap - upperGap) <= 1.5) cost -= 0.25;
    else if (cand[1] === 2 && upperGap >= lowerGap + 0.8) cost -= 0.22;
  }
  if (k === 2 && totalSpan >= 6.0 && cand[0] === 1 && cand[1] === 5) {
    const bothBlack = isBlackKey(slice.notes[0].midi) && isBlackKey(slice.notes[1].midi);
    if (!bothBlack) cost -= 0.25;
  }

  return cost;
}

/**
 * Single-note transition cost from (m1, f1) to (m2, f2),
 * capturing thumb-under, finger-over, black-key avoidance, and stretch mechanics.
 */
function noteTransitionCost(
  staff: 1 | 2,
  m1: number,
  f1: number,
  m2: number,
  f2: number,
  dtTicks: number,
  div: number,
  isConnected: boolean
): number {
  const dx = signedHandDx(staff, m1, m2);
  const absDx = Math.abs(dx);
  const blk1 = isBlackKey(m1);
  const blk2 = isBlackKey(m2);

  // Same pitch repetition
  if (m1 === m2) {
    if (f1 === f2) {
      if (dtTicks <= div * 0.52) return 0.9; // encourage finger rotation on fast repeats
      return 0.0;
    }
    // Different finger on slow repeated note is slightly awkward, okay on fast repeats
    return dtTicks <= div * 0.52 ? 0.35 : 0.75;
  }

  // Same finger jumping to a different pitch
  if (f1 === f2) {
    if (!isConnected) return 0.55;
    // Allow glissando-like chromatic slide 2->2 black->white rarely, otherwise strongly penalize
    if (blk1 && !blk2 && absDx <= 0.7) return 3.2;
    return 6.5 + 0.85 * absDx;
  }

  // Natural anatomical order: (dx > 0 && f2 > f1) OR (dx < 0 && f2 < f1)
  const isNatural = (dx > 0 && f2 > f1) || (dx < 0 && f2 < f1);
  if (isNatural) {
    const fLo = Math.min(f1, f2);
    const fHi = Math.max(f1, f2);
    const dist = Math.abs(dx);
    let cost = spanCost(fLo, fHi, dist, false);
    // Avoid thumb on black key right next to a white key (classic scale rule)
    if (f2 === 1 && blk2 && !blk1 && absDx <= 2.2) cost += 6.2;
    if (f1 === 1 && blk1 && !blk2 && absDx <= 2.2) cost += 5.0;
    return cost;
  }

  // Crossing motion: thumb-under (dx > 0 && f2 === 1) or finger-over (dx < 0 && f1 === 1)
  const isThumbUnder = dx > 0 && f2 === 1;
  const isFingerOver = dx < 0 && f1 === 1;
  if (isThumbUnder || isFingerOver) {
    const otherF = isThumbUnder ? f1 : f2;
    let crossCost: number;
    if (otherF === 3) crossCost = 1.35;
    else if (otherF === 4) crossCost = 1.75;
    else if (otherF === 2) crossCost = 2.05;
    else crossCost = 7.8; // 5 <-> 1 crossing

    // Distance penalty for wide crossings (allow stepwise & arpeggio up to ~3.6 white keys)
    if (absDx > 3.8) {
      const over = absDx - 3.8;
      crossCost += 1.9 * over + 0.9 * over * over;
    } else if (absDx > 2.2 && otherF === 3) {
      // Smooth 3-1 arpeggio crossing (e.g., G4 -> C5)
      crossCost += (absDx - 2.2) * 0.28;
    } else if (absDx > 2.2 && otherF === 2) {
      crossCost += (absDx - 2.2) * 0.45;
    }

    // Crucial piano rule: NEVER pass thumb under onto a black key from a white key;
    // passing thumb under FROM a black key TO a white key (or 2/3/4 over 1 onto black) is ideal!
    if (isThumbUnder) {
      if (blk2 && !blk1) crossCost += 9.0;
      else if (blk1 && !blk2) crossCost -= 0.42;
      else if (!blk1 && !blk2 && Math.abs(m2 - m1) === 1) crossCost -= 0.22; // natural E-F / B-C gap
    } else {
      // Finger over thumb
      if (blk1 && !blk2) crossCost += 8.6;
      else if (!blk1 && blk2) crossCost -= 0.35;
      else if (!blk1 && !blk2 && Math.abs(m2 - m1) === 1) crossCost -= 0.22; // natural F-E / C-B gap
    }

    return Math.max(0.45, crossCost);
  }

  // Non-thumb finger crossing (e.g., 2 <-> 3, 3 <-> 4, 4 <-> 5 inverted)
  const lowF = Math.min(f1, f2);
  const highF = Math.max(f1, f2);
  if (lowF === 3 && highF === 4 && blk1 && !blk2 && absDx <= 1.2) {
    return 4.6;
  }
  if (lowF === 4 && highF === 5 && blk1 && !blk2 && absDx <= 1.2) {
    return 4.8;
  }
  return 9.5 + 0.65 * absDx;
}

/**
 * Full transition cost between consecutive slices (prev -> curr), including:
 *   - Phrase/rest relaxation
 *   - Tied-note finger locking
 *   - Active polyphonic sustain finger-reuse avoidance & reach checks
 *   - 2-step hand-frame memory for Alberti bass & arpeggios
 *   - Weak-finger alternation penalty (3-4-3, 4-5-4)
 */
function transitionCost(
  staff: 1 | 2,
  prev: Slice,
  prevCand: number[],
  curr: Slice,
  currCand: number[],
  activeHolds: ActiveHold[],
  prevPrevNote: { midi: number; finger: number; endAbsTick: number } | null,
  div: number
): number {
  const dtTicks = Math.max(1, curr.absTick - prev.absTick);
  const gapTicks = curr.absTick - prev.maxEndTick;
  const isConnected = gapTicks < div * 0.25;

  // Relaxation factor across rests / phrase breaks
  let relax = 1.0;
  if (gapTicks >= div * 2.0) relax = 0.05;
  else if (gapTicks >= div * 0.5) relax = 0.25;

  let cost = 0;

  // 1. Tied continuations must strongly keep the exact same finger as the preceding note of same pitch
  const prevPitchFinger = new Map<number, number>();
  for (let i = 0; i < prev.notes.length; i++) {
    prevPitchFinger.set(prev.notes[i].midi, prevCand[i]);
  }
  const heldPitchFinger = new Map<number, number>();
  for (const h of activeHolds) {
    heldPitchFinger.set(h.midi, h.finger);
  }

  for (let j = 0; j < curr.notes.length; j++) {
    const cn = curr.notes[j];
    if (cn.flags & FLAG_TIE_STOP) {
      const targetF = heldPitchFinger.get(cn.midi) ?? prevPitchFinger.get(cn.midi);
      if (targetF !== undefined && currCand[j] !== targetF) {
        cost += 12.0;
      }
    }
  }

  // 2. Active polyphonic holds: avoid reusing a held finger on a different pitch, check comfortable reach
  if (activeHolds.length > 0) {
    for (let j = 0; j < curr.notes.length; j++) {
      const cn = curr.notes[j];
      const cf = currCand[j];
      for (const h of activeHolds) {
        if (h.midi === cn.midi) {
          if (cn.flags & FLAG_TIE_STOP) continue;
          // Re-articulating same pitch usually reuses or substitutes cleanly
          continue;
        }
        if (h.finger === cf) {
          cost += 10.0;
        } else {
          const fLo = Math.min(h.finger, cf);
          const fHi = Math.max(h.finger, cf);
          const dist =
            h.finger < cf
              ? signedHandDx(staff, h.midi, cn.midi)
              : signedHandDx(staff, cn.midi, h.midi);
          cost += 0.55 * spanCost(fLo, fHi, dist, false);
        }
      }
    }
  }

  // 3. Core slice-to-slice motion cost
  if (prev.notes.length === 1 && curr.notes.length === 1) {
    const m1 = prev.notes[0].midi;
    const f1 = prevCand[0];
    const m2 = curr.notes[0].midi;
    const f2 = currCand[0];
    const isTie = Boolean(curr.notes[0].flags & FLAG_TIE_STOP) && m1 === m2;
    if (!isTie) {
      cost += relax * noteTransitionCost(staff, m1, f1, m2, f2, dtTicks, div, isConnected);

      // 2-step hand-frame memory (helps Alberti bass 5-1-3-1, arpeggios 1-2-3-5, and avoids 3-4-3 / 4-5-4)
      if (prevPrevNote && isConnected && curr.absTick - prevPrevNote.endAbsTick < div * 1.5) {
        const m0 = prevPrevNote.midi;
        const f0 = prevPrevNote.finger;
        // Weak-finger trill/alternation penalty (3-4-3 or 4-5-4)
        if (m0 !== m1 && f0 === f2) {
          if ((f0 === 3 && f1 === 4) || (f0 === 4 && f1 === 3) || (f0 === 4 && f1 === 5) || (f0 === 5 && f1 === 4)) {
            cost += relax * 1.1;
          }
        }
        // If no crossing happened across t-2 -> t-1 -> t, check frame span between t-2 and t
        if (m0 !== m2 && f0 !== f2) {
          const dx01 = signedHandDx(staff, m0, m1);
          const dx12 = signedHandDx(staff, m1, m2);
          const sameDir = (dx01 > 0 && dx12 > 0) || (dx01 < 0 && dx12 < 0);
          const noCross =
            sameDir &&
            ((dx01 > 0 && f1 > f0 && f2 > f1) || (dx01 < 0 && f1 < f0 && f2 < f1));
          const isAlberti = !sameDir && m0 !== m2 && ((f0 < f1 && f2 < f1 && f0 < f2) || (f0 > f1 && f2 > f1 && f0 > f2));
          if (noCross || isAlberti) {
            const fLo = Math.min(f0, f2);
            const fHi = Math.max(f0, f2);
            const dist =
              f0 < f2
                ? signedHandDx(staff, m0, m2)
                : signedHandDx(staff, m2, m0);
            cost += relax * 0.42 * spanCost(fLo, fHi, dist, false);
          }
        } else if (m0 === m2 && f0 !== f2 && gapTicks < div * 0.5) {
          // Returning to the same pitch right away (e.g., G3 in Alberti C-G-E-G): prefer consistent finger
          cost += relax * 0.85;
        }
      }
    }
  } else if (prev.notes.length === curr.notes.length && prev.notes.every((n, i) => n.midi === curr.notes[i].midi)) {
    // Identical repeated chord: strongly prefer keeping the same fingering
    let mismatch = 0;
    for (let i = 0; i < prevCand.length; i++) {
      if (prevCand[i] !== currCand[i]) mismatch++;
    }
    cost += mismatch * 1.4;
  } else {
    // Chord-to-note, note-to-chord, or chord-to-chord: evaluate outer anchors & matching notes
    const prevLoIdx = 0;
    const prevHiIdx = prev.notes.length - 1;
    const currLoIdx = 0;
    const currHiIdx = curr.notes.length - 1;

    const cLo = noteTransitionCost(
      staff,
      prev.notes[prevLoIdx].midi,
      prevCand[prevLoIdx],
      curr.notes[currLoIdx].midi,
      currCand[currLoIdx],
      dtTicks,
      div,
      isConnected
    );
    const cHi = noteTransitionCost(
      staff,
      prev.notes[prevHiIdx].midi,
      prevCand[prevHiIdx],
      curr.notes[currHiIdx].midi,
      currCand[currHiIdx],
      dtTicks,
      div,
      isConnected
    );
    // Use softer multiplier for chord repositioning
    cost += relax * 0.45 * (cLo + cHi);

    // Common pitch preservation bonus/penalty
    for (let j = 0; j < curr.notes.length; j++) {
      const pf = prevPitchFinger.get(curr.notes[j].midi);
      if (pf !== undefined && pf !== currCand[j] && !(curr.notes[j].flags & FLAG_TIE_STOP)) {
        cost += relax * 0.45;
      }
    }
  }

  return cost;
}

/**
 * Solve optimal piano fingering for one hand across the full score via Viterbi DP.
 */
function solveHand(staff: 1 | 2, notes: HandNote[], div: number, out: Map<string, number>): void {
  if (notes.length === 0) return;

  // Separate main notes from grace notes
  const mainNotes: HandNote[] = [];
  const graceNotes: HandNote[] = [];
  for (const n of notes) {
    if (n.flags & FLAG_GRACE) graceNotes.push(n);
    else mainNotes.push(n);
  }

  // Group main notes by absTick into slices
  const sliceMap = new Map<number, HandNote[]>();
  for (const n of mainNotes) {
    let arr = sliceMap.get(n.absTick);
    if (!arr) {
      arr = [];
      sliceMap.set(n.absTick, arr);
    }
    // Deduplicate unison simultaneous notes of identical MIDI in the same hand only for DP state?
    // Keep all notes in slice so every noteIdx gets mapped; sort later.
    arr.push(n);
  }

  const ticks = Array.from(sliceMap.keys()).sort((a, b) => a - b);
  const slices: Slice[] = ticks.map((tk) => {
    const arr = sliceMap.get(tk)!;
    // RH: ascending MIDI (thumb on bottom, pinky on top)
    // LH: descending MIDI (thumb on top, pinky on bottom)
    arr.sort((a, b) => (staff === 1 ? a.midi - b.midi : b.midi - a.midi));
    const maxEndTick = arr.reduce((mx, n) => Math.max(mx, n.endAbsTick), tk);
    return { absTick: tk, notes: arr, maxEndTick };
  });

  if (slices.length > 0) {
    // Viterbi DP arrays
    const allCands: number[][][] = new Array(slices.length);
    const dp: Float64Array[] = new Array(slices.length);
    const back: Int32Array[] = new Array(slices.length);
    // Approximate 2-step memory per state for single-note slices
    const prevSingleHist: ({ midi: number; finger: number; endAbsTick: number } | null)[][] = new Array(slices.length);

    // Track recent slices that could still be sustaining
    for (let t = 0; t < slices.length; t++) {
      const slice = slices[t];
      const cands = generateCandidates(slice);
      allCands[t] = cands;
      const scores = new Float64Array(cands.length);
      const ptrs = new Int32Array(cands.length);
      const hists: ({ midi: number; finger: number; endAbsTick: number } | null)[] = new Array(cands.length).fill(null);

      // Compute static cost once per candidate
      const statics = cands.map((c) => sliceStaticCost(staff, slice, c));

      if (t === 0) {
        for (let ci = 0; ci < cands.length; ci++) {
          scores[ci] = statics[ci];
          ptrs[ci] = -1;
        }
      } else {
        const prevSlice = slices[t - 1];
        const prevCands = allCands[t - 1];
        const prevDp = dp[t - 1];
        const prevHists = prevSingleHist[t - 1];

        // Collect currently sustaining notes from slices < t-1? Using t-1's chosen notes + bounded lookback
        // Check if any note from slice t-1..t-4 is still active at slice.absTick
        const holdSources: { sliceIdx: number; noteIdx: number; midi: number; endAbsTick: number }[] = [];
        for (let backIdx = t - 1; backIdx >= Math.max(0, t - 6); backIdx--) {
          const bs = slices[backIdx];
          for (let ni = 0; ni < bs.notes.length; ni++) {
            const bn = bs.notes[ni];
            if (bn.endAbsTick > slice.absTick + 2) {
              holdSources.push({ sliceIdx: backIdx, noteIdx: ni, midi: bn.midi, endAbsTick: bn.endAbsTick });
            }
          }
        }
        // Only treat holds from prevSlice directly inside DP inner loop (exact) + older holds via heuristic
        // Trace back best path lightly only for older holds (>= 2 slices ago)
        const olderHolds: ActiveHold[] = [];
        const hasOlderHolds = holdSources.some((hs) => hs.sliceIdx < t - 1);
        if (hasOlderHolds) {
          // Find current best state at t-1 to reconstruct fingers of older sustained notes
          let bestPrevIdx = 0;
          let bestPrevVal = Infinity;
          for (let pi = 0; pi < prevDp.length; pi++) {
            if (prevDp[pi] < bestPrevVal) {
              bestPrevVal = prevDp[pi];
              bestPrevIdx = pi;
            }
          }
          const traced = new Map<number, number[]>();
          let curBack = bestPrevIdx;
          for (let step = t - 1; step >= Math.max(0, t - 6) && curBack >= 0; step--) {
            traced.set(step, allCands[step][curBack]);
            curBack = back[step][curBack];
          }
          for (const hs of holdSources) {
            if (hs.sliceIdx < t - 1) {
              const fVec = traced.get(hs.sliceIdx);
              if (fVec && fVec[hs.noteIdx] !== undefined) {
                olderHolds.push({ midi: hs.midi, finger: fVec[hs.noteIdx], endAbsTick: hs.endAbsTick });
              }
            }
          }
        }

        const prevHasLiveHolds = holdSources.some((hs) => hs.sliceIdx === t - 1);

        for (let ci = 0; ci < cands.length; ci++) {
          const cand = cands[ci];
          let bestScore = Infinity;
          let bestPi = 0;
          for (let pi = 0; pi < prevCands.length; pi++) {
            const prevCand = prevCands[pi];
            let holds: ActiveHold[];
            if (prevHasLiveHolds) {
              holds = olderHolds.slice();
              for (let ni = 0; ni < prevSlice.notes.length; ni++) {
                const bn = prevSlice.notes[ni];
                if (bn.endAbsTick > slice.absTick + 2) {
                  holds.push({ midi: bn.midi, finger: prevCand[ni], endAbsTick: bn.endAbsTick });
                }
              }
            } else {
              holds = olderHolds;
            }

            const prevPrev = prevSlice.notes.length === 1 ? prevHists[pi] : null;
            const tr = transitionCost(staff, prevSlice, prevCand, slice, cand, holds, prevPrev, div);
            const total = prevDp[pi] + tr + statics[ci];
            if (total < bestScore) {
              bestScore = total;
              bestPi = pi;
            }
          }
          scores[ci] = bestScore;
          ptrs[ci] = bestPi;
          if (prevSlice.notes.length === 1) {
            hists[ci] = {
              midi: prevSlice.notes[0].midi,
              finger: prevCands[bestPi][0],
              endAbsTick: prevSlice.notes[0].endAbsTick,
            };
          }
        }
      }

      dp[t] = scores;
      back[t] = ptrs;
      prevSingleHist[t] = hists;
    }

    // Backtrack optimal path
    const lastT = slices.length - 1;
    let bestState = 0;
    let bestVal = Infinity;
    for (let ci = 0; ci < dp[lastT].length; ci++) {
      if (dp[lastT][ci] < bestVal) {
        bestVal = dp[lastT][ci];
        bestState = ci;
      }
    }

    for (let t = lastT; t >= 0; t--) {
      const slice = slices[t];
      const chosen = allCands[t][bestState];
      for (let i = 0; i < slice.notes.length; i++) {
        const n = slice.notes[i];
        out.set(`${n.measureIdx}:${n.noteIdx}`, chosen[i]);
      }
      bestState = back[t][bestState];
    }
  }

  // Post-pass for grace notes: pick an adjacent ergonomic finger relative to the following main note
  for (const gn of graceNotes) {
    if (gn.explicitFinger !== null) {
      out.set(`${gn.measureIdx}:${gn.noteIdx}`, gn.explicitFinger);
      continue;
    }
    // Find nearest following main note slice
    const targetSlice = slices.find((s) => s.absTick >= gn.absTick);
    if (!targetSlice || targetSlice.notes.length === 0) {
      out.set(`${gn.measureIdx}:${gn.noteIdx}`, 2);
      continue;
    }
    const targetNote = targetSlice.notes[0];
    const targetF = out.get(`${targetNote.measureIdx}:${targetNote.noteIdx}`) ?? 3;
    const dx = signedHandDx(staff, targetNote.midi, gn.midi);
    const blk = isBlackKey(gn.midi);
    let gf: number;
    if (dx > 0) {
      // Grace note is toward pinky side relative to main note
      gf = Math.min(5, targetF + 1);
      if (gf === targetF) gf = Math.max(1, targetF - 1);
    } else {
      // Grace note is toward thumb side relative to main note
      gf = Math.max(1, targetF - 1);
      if (gf === 1 && blk && targetF >= 3) gf = 2;
      if (gf === targetF) gf = Math.min(5, targetF + 1);
    }
    out.set(`${gn.measureIdx}:${gn.noteIdx}`, gf);
  }
}

const fingeringCache = new WeakMap<PianoScore, Map<string, number>>();

/**
 * Compute ergonomic global Viterbi piano fingerings for every note in a PianoScore.
 * Key format: `${measureIdx}:${noteIdx}` -> finger (1..5).
 * Memoized by score object identity via WeakMap for instant recomputations on zoom/resize.
 */
export function computeScoreFingerings(score: PianoScore): Map<string, number> {
  const cached = fingeringCache.get(score);
  if (cached) return cached;

  const div = score.divisions || 48;
  const result = new Map<string, number>();
  const rhNotes: HandNote[] = [];
  const lhNotes: HandNote[] = [];

  let curTime: [number, number] = score.measures[0]?.time || [4, 4];
  let absTickBase = 0;

  for (let mi = 0; mi < score.measures.length; mi++) {
    const m = score.measures[mi];
    if (m.time !== undefined) curTime = m.time;
    const mLen = measureLengthTicks(curTime, div);

    for (let ni = 0; ni < m.notes.length; ni++) {
      const nt: NoteTuple = m.notes[ni];
      const staff: 1 | 2 = nt[0] === 2 ? 2 : 1;
      const startTick = Math.max(0, Math.min(mLen, nt[2]));
      const durTick = Math.max(1, nt[3]);
      const midi = nt[4];
      const flags = nt[8] ?? 0;
      const rawFinger = nt[9];
      const explicitFinger =
        typeof rawFinger === 'number' && Number.isInteger(rawFinger) && rawFinger >= 1 && rawFinger <= 5
          ? rawFinger
          : null;

      const hn: HandNote = {
        measureIdx: mi,
        noteIdx: ni,
        absTick: absTickBase + startTick,
        endAbsTick: absTickBase + startTick + durTick,
        durTick,
        midi,
        flags,
        explicitFinger,
      };
      if (staff === 1) rhNotes.push(hn);
      else lhNotes.push(hn);
    }
    absTickBase += mLen;
  }

  solveHand(1, rhNotes, div, result);
  solveHand(2, lhNotes, div, result);

  fingeringCache.set(score, result);
  return result;
}
