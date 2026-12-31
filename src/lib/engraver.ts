import {
  FLAG_ACCENT,
  FLAG_DOTTED,
  FLAG_DOUBLE_DOTTED,
  FLAG_FERMATA,
  FLAG_GRACE,
  FLAG_STACCATO,
  FLAG_TENUTO,
  FLAG_TIE_START,
  FLAG_TIE_STOP,
  type ClefCode,
  type NoteTuple,
  type PianoScore,
  type ReaderTheme,
  type ScoreEvent,
  type ScoreEventNoteRef,
  type ScoreMeasure,
} from '../types/score';
import { computeScoreFingerings } from './fingering';

/**
 * Exact SMuFL codepoints for Steinberg Bravura v1.480 (font-size = 4 * staffSpacePx).
 */
export const SMUFL = {
  brace: '\uE000',
  gClef: '\uE050',
  fClef: '\uE062',
  cClef: '\uE05C',
  noteheadWhole: '\uE0A2',
  noteheadHalf: '\uE0A3',
  noteheadBlack: '\uE0A4',
  accFlat: '\uE260',
  accNatural: '\uE261',
  accSharp: '\uE262',
  accDoubleSharp: '\uE263',
  accDoubleFlat: '\uE264',
  flag8Up: '\uE240',
  flag8Down: '\uE241',
  flag16Up: '\uE242',
  flag16Down: '\uE243',
  flag32Up: '\uE244',
  flag32Down: '\uE245',
  restWhole: '\uE4E3',
  restHalf: '\uE4E4',
  restQuarter: '\uE4E5',
  rest8: '\uE4E6',
  rest16: '\uE4E7',
  rest32: '\uE4E8',
  augDot: '\uE1E7',
  fermataAbove: '\uE4C0',
  fermataBelow: '\uE4C1',
  staccatoAbove: '\uE4A2',
  staccatoBelow: '\uE4A3',
  accentAbove: '\uE4A0',
  accentBelow: '\uE4A1',
  tenutoAbove: '\uE4A4',
  tenutoBelow: '\uE4A5',
  timeSigDigits: [
    '\uE080', '\uE081', '\uE082', '\uE083', '\uE084',
    '\uE085', '\uE086', '\uE087', '\uE088', '\uE089',
  ],
  dynP: '\uE520',
  dynM: '\uE521',
  dynF: '\uE522',
  dynS: '\uE524',
  dynZ: '\uE525',
} as const;

const SHARP_ORDER_STEP = [3, 0, 4, 1, 5, 2, 6]; // F C G D A E B
const FLAT_ORDER_STEP = [6, 2, 5, 1, 4, 0, 3]; // B E A D G C F

const SHARP_POS_G = [0, 1.5, -0.5, 1.0, 2.5, 0.5, 2.0]; // staff positions (0 = top line F5, 4 = bottom line E4)
const SHARP_POS_F = [1.0, 2.5, 0.5, 2.0, 3.5, 1.5, 3.0]; // A3..B2
const FLAT_POS_G = [2.0, 0.5, 2.5, 1.0, 3.0, 1.5, 3.5]; // B4 E5 A4 D5 G4 C5 F4
const FLAT_POS_F = [3.0, 1.5, 3.5, 2.0, 4.0, 2.5, 4.5]; // D3..C3

export function getKeySignaturePositions(fifths: number, clef: ClefCode): { pos: number; glyph: string }[] {
  const f = Math.max(-7, Math.min(7, fifths));
  const out: { pos: number; glyph: string }[] = [];
  if (f > 0) {
    const arr = clef === 'F4' ? SHARP_POS_F : SHARP_POS_G;
    for (let i = 0; i < f; i++) out.push({ pos: arr[i], glyph: SMUFL.accSharp });
  } else if (f < 0) {
    const arr = clef === 'F4' ? FLAT_POS_F : FLAT_POS_G;
    for (let i = 0; i < -f; i++) out.push({ pos: arr[i], glyph: SMUFL.accFlat });
  }
  return out;
}

export function diatonicStepToStaffPos(step: number, oct: number, clef: ClefCode): number {
  const dia = oct * 7 + step;
  // In staff positions (in spaces from top line): 0 = top line, 4 = bottom line, 0.5 per step
  if (clef === 'F4') {
    // Top line of bass clef is A3 (oct=3, step=5 => 26)
    return (26 - dia) * 0.5;
  }
  // Top line of treble clef is F5 (oct=5, step=3 => 38)
  return (38 - dia) * 0.5;
}

function keyAlterForStep(fifths: number, step: number): number {
  if (fifths > 0) {
    for (let i = 0; i < fifths; i++) if (SHARP_ORDER_STEP[i] === step) return 1;
  } else if (fifths < 0) {
    for (let i = 0; i < -fifths; i++) if (FLAT_ORDER_STEP[i] === step) return -1;
  }
  return 0;
}

const STEP_SEMI = [0, 2, 4, 5, 7, 9, 11];

function inferAccidentalToDraw(
  note: NoteTuple,
  measureAccState: Map<string, number>,
  fifths: number
): number | null {
  const [staff, , , , midi, step, oct, explicitAcc] = note;
  const key = `${staff}:${oct}:${step}`;
  const actualAlter = midi - ((oct + 1) * 12 + STEP_SEMI[step]);
  const activeAlter = measureAccState.has(key) ? measureAccState.get(key)! : keyAlterForStep(fifths, step);

  if (explicitAcc !== null && explicitAcc !== undefined) {
    if (explicitAcc !== activeAlter || explicitAcc === 0) {
      if (explicitAcc !== activeAlter) {
        measureAccState.set(key, explicitAcc);
        return explicitAcc;
      }
      // Show cautionary natural only if state wasn't already natural
      return null;
    }
    return null;
  }
  if (actualAlter !== activeAlter) {
    measureAccState.set(key, actualAlter);
    return actualAlter;
  }
  return null;
}

/** Accurate Bravura SMuFL bounding boxes (in staff spaces) for collision packing & tests. */
export function getAccidentalBoxSp(acc: number): { top: number; bot: number; w: number } {
  if (acc === 1) return { top: 1.48, bot: 1.48, w: 1.06 }; // sharp
  if (acc === -1) return { top: 1.82, bot: 0.88, w: 0.98 }; // flat
  if (acc === 0) return { top: 1.42, bot: 1.42, w: 0.82 }; // natural
  if (acc >= 2) return { top: 0.68, bot: 0.68, w: 1.14 }; // double sharp
  return { top: 1.82, bot: 0.88, w: 1.72 }; // double flat
}

export function getRestBoxSp(durTick: number, div: number): { top: number; bot: number; w: number; basePos: number } {
  if (durTick >= div * 3.5) return { top: 0.08, bot: 0.58, w: 1.2, basePos: 1.0 }; // whole hangs under line 1
  if (durTick >= div * 1.75) return { top: 0.58, bot: 0.08, w: 1.2, basePos: 2.0 }; // half sits on line 2
  if (durTick >= div * 0.75) return { top: 1.5, bot: 1.5, w: 1.05, basePos: 2.0 }; // quarter
  if (durTick >= div * 0.37) return { top: 1.05, bot: 1.05, w: 1.05, basePos: 2.0 }; // 8th
  if (durTick >= div * 0.18) return { top: 1.05, bot: 2.05, w: 1.15, basePos: 2.0 }; // 16th
  return { top: 2.05, bot: 2.05, w: 1.25, basePos: 2.0 }; // 32nd
}

function getNoteheadWidthSp(durTick: number, div: number, isGrace: boolean): number {
  const base = durTick >= div * 3.5 ? 1.55 : 1.18;
  return isGrace ? base * 0.68 : base;
}

function getHeadFillKind(durTick: number, div: number): 'whole' | 'half' | 'black' {
  if (durTick >= div * 3.5) return 'whole';
  if (durTick >= div * 1.75) return 'half';
  return 'black';
}

export interface RenderedNote {
  measureIdx: number;
  noteIdx: number;
  staff: 1 | 2;
  voice: number;
  tick: number;
  durTick: number;
  midi: number;
  x: number;
  headOffsetX: number;
  staffPos: number; // in staff spaces from top line of its staff
  accToDraw: number | null;
  accOffsetX: number;
  dotOffsetX: number;
  dotStaffPos: number;
  flags: number;
  stemDir: 1 | -1; // -1 = up, +1 = down
  isChordLeader: boolean;
  isGrace: boolean;
  chordGroupId: number;
  eventIdx: number;
  finger: number | null;
}

export interface RenderedRest {
  staff: 1 | 2;
  voice: number;
  tick: number;
  durTick: number;
  x: number;
  staffPos: number;
  offsetX: number;
  flags: number;
  hidden?: boolean;
}

export interface RenderedMeasure {
  idx: number;
  n: number;
  x: number;
  width: number;
  startAbsTick: number;
  lengthTicks: number;
  bpm: number;
  key: number;
  time: [number, number];
  clefs: [ClefCode, ClefCode];
  showKey: boolean;
  showTime: boolean;
  notes: RenderedNote[];
  rests: RenderedRest[];
  dynamics: [number, string][];
  dynamicPos: { x: number; mark: string }[];
}

export interface BeamGroup {
  staff: 1 | 2;
  voice: number;
  stemDir: 1 | -1;
  measureIdx: number;
  noteIndices: number[]; // indices in RenderedMeasure.notes
  beamCount: number; // 1 = 8th, 2 = 16th, 3 = 32nd
}

export interface BeatTick {
  absTick: number;
  measureIdx: number;
  beatInMeasure: number;
  isDownbeat: boolean;
}

export interface ScoreLayout {
  scoreId: string;
  staffSpacePx: number;
  staffHeightPx: number;
  grandStaffGapSpaces: number; // vertical gap between treble bottom & bass top (in staff spaces)
  totalHeightSpaces: number;
  stickyHeaderWidthPx: number;
  totalWidthPx: number;
  measures: RenderedMeasure[];
  beamGroups: Map<number, BeamGroup[]>;
  events: ScoreEvent[];
  eventXMin: number;
  eventXMax: number;
}

export function getMeasureLengthTicks(m: ScoreMeasure, divisions: number, fallbackTime: [number, number]): number {
  const [b, bt] = m.time || fallbackTime;
  return Math.max(divisions, Math.round((divisions * 4 * b) / Math.max(1, bt)));
}

/**
 * Compute exact musical beat grid across the entire score layout,
 * independent of note onsets (handles rests, syncopation, and compound meters).
 */
export function computeBeatGrid(layout: ScoreLayout, divisions: number): BeatTick[] {
  const div = Math.max(1, divisions || 48);
  const beats: BeatTick[] = [];
  for (let mi = 0; mi < layout.measures.length; mi++) {
    const m = layout.measures[mi];
    const [num, den] = m.time;
    const isCompound = den === 8 && num >= 6 && num % 3 === 0;
    const beatTicks = isCompound ? div * 1.5 : (div * 4) / Math.max(1, den);
    const numBeats = Math.max(1, Math.round(m.lengthTicks / beatTicks));
    for (let b = 0; b < numBeats; b++) {
      const absTick = Math.round(m.startAbsTick + b * beatTicks);
      if (absTick >= m.startAbsTick + m.lengthTicks && b > 0) break;
      beats.push({
        absTick,
        measureIdx: mi,
        beatInMeasure: b,
        isDownbeat: b === 0,
      });
    }
  }
  return beats;
}

/**
 * Piecewise-linear continuous mapping from score absTick to world X coordinate.
 * Strictly monotonic and smooth across rests, long sustained chords, and empty measures.
 */
export function tickToWorldX(layout: ScoreLayout, absTick: number): number {
  const ms = layout.measures;
  if (ms.length === 0) return 0;

  const firstM = ms[0];
  if (absTick <= firstM.startAbsTick) {
    return firstM.x + layout.staffSpacePx * 1.5;
  }

  // Binary search for the measure containing absTick
  let lo = 0;
  let hi = ms.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ms[mid].startAbsTick <= absTick) lo = mid;
    else hi = mid - 1;
  }
  const m = ms[lo];
  const mEndTick = m.startAbsTick + m.lengthTicks;
  const mEndX = m.x + m.width;

  if (absTick >= mEndTick && lo === ms.length - 1) {
    return mEndX;
  }

  // Gather tick->x anchors within this measure (events + start/end boundaries)
  const anchors: { t: number; x: number }[] = [];
  const startLocalX = m.x + layout.staffSpacePx * 1.5;

  // Binary search first event in this measure
  const evs = layout.events;
  let elo = 0;
  let ehi = evs.length;
  while (elo < ehi) {
    const mid = (elo + ehi) >> 1;
    if (evs[mid].absTick < m.startAbsTick) elo = mid + 1;
    else ehi = mid;
  }
  for (let i = elo; i < evs.length && evs[i].absTick < mEndTick; i++) {
    const ev = evs[i];
    if (anchors.length === 0 || ev.absTick > anchors[anchors.length - 1].t) {
      anchors.push({ t: ev.absTick, x: ev.x });
    }
  }

  if (anchors.length === 0) {
    const frac = Math.max(0, Math.min(1, (absTick - m.startAbsTick) / Math.max(1, m.lengthTicks)));
    return startLocalX + frac * Math.max(0, mEndX - startLocalX);
  }

  if (anchors[0].t > m.startAbsTick) {
    anchors.unshift({ t: m.startAbsTick, x: Math.min(startLocalX, anchors[0].x) });
  }
  const nextX = lo + 1 < ms.length ? ms[lo + 1].x + layout.staffSpacePx * 1.5 : mEndX;
  const lastAnchor = anchors[anchors.length - 1];
  anchors.push({ t: mEndTick, x: Math.max(lastAnchor.x, Math.min(mEndX, nextX)) });

  for (let i = 0; i < anchors.length - 1; i++) {
    const a = anchors[i];
    const b = anchors[i + 1];
    if (absTick <= b.t) {
      const span = Math.max(1e-6, b.t - a.t);
      const frac = Math.max(0, Math.min(1, (absTick - a.t) / span));
      return a.x + frac * (b.x - a.x);
    }
  }
  return lastAnchor.x;
}

interface PlacedBox {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
}

function resolveStaffTickColumnGeometry(
  staffNotes: RenderedNote[],
  staffRests: RenderedRest[],
  allStaffNotes: RenderedNote[],
  div: number,
  sp: number
): { colLeftSp: number; colRightSp: number; hasAccOrGrace: boolean } {
  const mainNotes = staffNotes.filter((n) => !n.isGrace);
  const graceNotes = staffNotes.filter((n) => n.isGrace);

  // 1. Group main notes by chordGroupId
  const groupMap = new Map<number, RenderedNote[]>();
  for (const rn of mainNotes) {
    let arr = groupMap.get(rn.chordGroupId);
    if (!arr) {
      arr = [];
      groupMap.set(rn.chordGroupId, arr);
    }
    arr.push(rn);
  }
  const voiceGroups = Array.from(groupMap.values()).sort((a, b) => a[0].voice - b[0].voice);

  // 2. Intra-chord seconds offset (direction-aware per Gould rules)
  for (const grp of voiceGroups) {
    const sd = grp[0].stemDir;
    if (sd === -1) {
      // Stem UP: iterate bottom-to-top (descending staffPos), shift upper note RIGHT
      grp.sort((a, b) => b.staffPos - a.staffPos);
      let prevPos = 999;
      let prevOff = 0;
      for (const rn of grp) {
        if (Math.abs(rn.staffPos - prevPos) <= 0.55 && prevOff === 0) {
          rn.headOffsetX = sp * 1.16;
          prevOff = rn.headOffsetX;
        } else {
          rn.headOffsetX = 0;
          prevOff = 0;
        }
        prevPos = rn.staffPos;
      }
    } else {
      // Stem DOWN: iterate top-to-bottom (ascending staffPos), shift lower note LEFT
      grp.sort((a, b) => a.staffPos - b.staffPos);
      let prevPos = -999;
      let prevOff = 0;
      for (const rn of grp) {
        if (Math.abs(rn.staffPos - prevPos) <= 0.55 && prevOff === 0) {
          rn.headOffsetX = -sp * 1.16;
          prevOff = rn.headOffsetX;
        } else {
          rn.headOffsetX = 0;
          prevOff = 0;
        }
        prevPos = rn.staffPos;
      }
    }
  }

  // 3. Inter-voice notehead collision resolution at same (staff, tick)
  if (voiceGroups.length >= 2) {
    const placedNotes: RenderedNote[] = [...voiceGroups[0]];
    for (let gi = 1; gi < voiceGroups.length; gi++) {
      const grp = voiceGroups[gi];
      let needsShift = false;
      for (const bn of grp) {
        for (const an of placedNotes) {
          const dist = Math.abs(an.staffPos - bn.staffPos);
          const sameUnison =
            dist < 0.01 &&
            getHeadFillKind(an.durTick, div) === getHeadFillKind(bn.durTick, div) &&
            getHeadFillKind(an.durTick, div) !== 'whole';
          if (sameUnison) continue;

          if (dist <= 0.55) {
            needsShift = true;
            break;
          }
          // Check vertical crossing (even voice above odd voice)
          if (
            ((an.voice % 2 === 1 && bn.voice % 2 === 0 && bn.staffPos < an.staffPos) ||
              (an.voice % 2 === 0 && bn.voice % 2 === 1 && an.staffPos < bn.staffPos)) &&
            dist <= 1.05
          ) {
            needsShift = true;
            break;
          }
        }
        if (needsShift) break;
      }

      if (needsShift) {
        let maxPrimaryRightSp = -Infinity;
        for (const an of placedNotes) {
          maxPrimaryRightSp = Math.max(maxPrimaryRightSp, an.headOffsetX / sp + getNoteheadWidthSp(an.durTick, div, false));
        }
        let minSecLeftSp = Infinity;
        for (const bn of grp) {
          minSecLeftSp = Math.min(minSecLeftSp, bn.headOffsetX / sp);
        }
        const shiftSp = Math.max(1.26, maxPrimaryRightSp + 0.14 - minSecLeftSp);
        for (const bn of grp) {
          bn.headOffsetX += shiftSp * sp;
        }
      }
      placedNotes.push(...grp);
    }
  }

  // 4. Augmentation dot placement (always past rightmost notehead in cluster; avoid colliding dots)
  let maxHeadRightSp = 0;
  for (const rn of mainNotes) {
    maxHeadRightSp = Math.max(maxHeadRightSp, rn.headOffsetX / sp + getNoteheadWidthSp(rn.durTick, div, false));
  }
  const dotNotes = mainNotes
    .filter((n) => n.flags & (FLAG_DOTTED | FLAG_DOUBLE_DOTTED))
    .sort((a, b) => a.staffPos - b.staffPos);
  const usedDotPos = new Set<number>();
  for (const rn of dotNotes) {
    rn.dotOffsetX = (maxHeadRightSp + 0.42) * sp;
    let dPos = Math.round(rn.staffPos * 2) % 2 === 0 ? rn.staffPos - 0.5 : rn.staffPos;
    while (usedDotPos.has(dPos)) {
      dPos += 1.0;
    }
    usedDotPos.add(dPos);
    rn.dotStaffPos = dPos;
  }

  // 5. 2D Accidental column packing across ALL voices at (staff, tick)
  let minMainHeadLeftSp = 0;
  const placedBoxes: PlacedBox[] = [];
  for (const rn of mainNotes) {
    const x0 = rn.headOffsetX / sp;
    const x1 = x0 + getNoteheadWidthSp(rn.durTick, div, false);
    minMainHeadLeftSp = Math.min(minMainHeadLeftSp, x0);
    placedBoxes.push({ x0, x1, y0: rn.staffPos - 0.55, y1: rn.staffPos + 0.55 });
  }

  const accNotes = mainNotes
    .filter((n) => n.accToDraw !== null)
    .sort((a, b) => a.staffPos - b.staffPos);
  // Order outermost-in: top, bottom, second-top, second-bottom, ...
  const orderedAcc: RenderedNote[] = [];
  let lo = 0;
  let hi = accNotes.length - 1;
  while (lo <= hi) {
    orderedAcc.push(accNotes[lo++]);
    if (lo <= hi) orderedAcc.push(accNotes[hi--]);
  }

  const anchorRightSp = minMainHeadLeftSp - 0.28;
  let minLeftWithAccSp = minMainHeadLeftSp;
  for (const rn of orderedAcc) {
    const box = getAccidentalBoxSp(rn.accToDraw!);
    let x1 = anchorRightSp;
    for (let iter = 0; iter < 24; iter++) {
      const x0 = x1 - box.w;
      const y0 = rn.staffPos - box.top;
      const y1 = rn.staffPos + box.bot;
      let nextX1 = x1;
      let collided = false;
      for (const p of placedBoxes) {
        if (x0 < p.x1 + 0.24 && x1 > p.x0 - 0.24 && y0 < p.y1 + 0.18 && y1 > p.y0 - 0.18) {
          collided = true;
          nextX1 = Math.min(nextX1, p.x0 - 0.24);
        }
      }
      if (!collided) {
        rn.accOffsetX = x0 * sp;
        placedBoxes.push({ x0, x1, y0, y1 });
        minLeftWithAccSp = Math.min(minLeftWithAccSp, x0);
        break;
      }
      x1 = nextX1;
    }
  }

  // 6. Grace notes positioned cleanly left of the entire main column (heads + accidentals)
  let graceCursorSp = minLeftWithAccSp - 0.55;
  for (let i = graceNotes.length - 1; i >= 0; i--) {
    const gn = graceNotes[i];
    const gHeadW = getNoteheadWidthSp(gn.durTick, div, true);
    const gx0 = graceCursorSp - gHeadW;
    gn.headOffsetX = gx0 * sp;
    if (gn.accToDraw !== null) {
      const ab = getAccidentalBoxSp(gn.accToDraw);
      const ax0 = gx0 - ab.w * 0.72 - 0.18;
      gn.accOffsetX = ax0 * sp;
      graceCursorSp = ax0 - 0.45;
    } else {
      graceCursorSp = gx0 - 0.45;
    }
    minLeftWithAccSp = Math.min(minLeftWithAccSp, graceCursorSp + 0.45);
  }

  // 7. Rest collision resolution (polyphonic vertical displacement, then horizontal fallback)
  const placedRests: { y0: number; y1: number; x0: number; x1: number }[] = [];
  const visRests = staffRests.filter((r) => !r.hidden).sort((a, b) => a.voice - b.voice);

  for (const r of visRests) {
    const rBox = getRestBoxSp(r.durTick, div);
    const isWholeOrHalf = r.durTick >= div * 1.75;
    const stepSize = isWholeOrHalf ? 1.0 : 0.5;
    const rEnd = r.tick + r.durTick;

    // Notes overlapping in time or within +/- div/6 of rest onset
    const conflicts = allStaffNotes.filter(
      (n) =>
        !n.isGrace &&
        ((n.tick < rEnd && n.tick + n.durTick > r.tick) || Math.abs(n.tick - r.tick) < div / 6)
    );

    const hasSameTickConflict = conflicts.length > 0 || placedRests.length > 0;
    if (!hasSameTickConflict) {
      r.staffPos = rBox.basePos;
      r.offsetX = 0;
      placedRests.push({
        x0: 0,
        x1: rBox.w,
        y0: r.staffPos - rBox.top,
        y1: r.staffPos + rBox.bot,
      });
      continue;
    }

    const noteIntervals = conflicts.map((n) => ({
      y0: n.staffPos - 0.55,
      y1: n.staffPos + 0.55,
    }));

    const isFree = (pos: number, x0: number, x1: number): boolean => {
      const y0 = pos - rBox.top;
      const y1 = pos + rBox.bot;
      for (const iv of noteIntervals) {
        if (y0 < iv.y1 + 0.55 && y1 > iv.y0 - 0.55) return false;
      }
      for (const pr of placedRests) {
        if (x0 < pr.x1 + 0.35 && x1 > pr.x0 - 0.35 && y0 < pr.y1 + 0.55 && y1 > pr.y0 - 0.55) {
          return false;
        }
      }
      return true;
    };

    const prefDir = r.voice % 2 === 1 ? -1 : 1; // odd voice UP, even voice DOWN
    let foundPos: number | null = null;
    if (isFree(rBox.basePos, 0, rBox.w)) {
      foundPos = rBox.basePos;
    } else {
      for (const dir of [prefDir, -prefDir]) {
        for (let k = 1; k <= 10; k++) {
          const cand = rBox.basePos + dir * k * stepSize;
          if (cand < -2.5 || cand > 6.5) break;
          if (isFree(cand, 0, rBox.w)) {
            foundPos = cand;
            break;
          }
        }
        if (foundPos !== null) break;
      }
    }

    if (foundPos !== null) {
      r.staffPos = foundPos;
      r.offsetX = 0;
      placedRests.push({
        x0: 0,
        x1: rBox.w,
        y0: foundPos - rBox.top,
        y1: foundPos + rBox.bot,
      });
    } else {
      // Shift horizontally past rightmost notehead (and any already-shifted rest)
      let shiftSp = maxHeadRightSp + 1.55;
      for (const pr of placedRests) {
        if (shiftSp < pr.x1 + 0.45) shiftSp = pr.x1 + 0.45;
      }
      r.staffPos = rBox.basePos;
      r.offsetX = shiftSp * sp;
      placedRests.push({
        x0: shiftSp,
        x1: shiftSp + rBox.w,
        y0: rBox.basePos - rBox.top,
        y1: rBox.basePos + rBox.bot,
      });
    }
  }

  // 8. Compute exact horizontal column envelope [colLeftSp, colRightSp]
  let colLeftSp = 0;
  let colRightSp = 0;
  let hasContent = false;
  let hasAccOrGrace = graceNotes.length > 0;

  for (const rn of staffNotes) {
    hasContent = true;
    const hw = getNoteheadWidthSp(rn.durTick, div, rn.isGrace);
    const hx0 = rn.headOffsetX / sp;
    colLeftSp = Math.min(colLeftSp, hx0);
    colRightSp = Math.max(colRightSp, hx0 + hw);
    if (rn.accToDraw !== null) {
      hasAccOrGrace = true;
      colLeftSp = Math.min(colLeftSp, rn.accOffsetX / sp);
    }
    if (rn.flags & (FLAG_DOTTED | FLAG_DOUBLE_DOTTED)) {
      const dotRight = rn.dotOffsetX / sp + (rn.flags & FLAG_DOUBLE_DOTTED ? 1.05 : 0.52);
      colRightSp = Math.max(colRightSp, dotRight);
    }
    // Leave room for unbeamed up-flag right tail
    if (!rn.isGrace && rn.durTick < div && rn.stemDir === -1 && rn.isChordLeader) {
      colRightSp = Math.max(colRightSp, hx0 + hw + 0.72);
    }
  }
  for (const r of visRests) {
    hasContent = true;
    const rb = getRestBoxSp(r.durTick, div);
    const rx0 = r.offsetX / sp;
    colLeftSp = Math.min(colLeftSp, rx0);
    let rx1 = rx0 + rb.w;
    if (r.flags & (FLAG_DOTTED | FLAG_DOUBLE_DOTTED)) {
      rx1 += r.flags & FLAG_DOUBLE_DOTTED ? 1.1 : 0.58;
    }
    colRightSp = Math.max(colRightSp, rx1);
  }

  if (!hasContent) {
    colLeftSp = 0;
    colRightSp = 0;
  }

  return { colLeftSp, colRightSp, hasAccOrGrace };
}

/**
 * Compute full geometric layout for a PianoScore at a given staffSpacePx (A4 1:1 scaling).
 * Pure function — runs cleanly in Node tests without a browser canvas!
 */
export function computeScoreLayout(score: PianoScore, staffSpacePx: number): ScoreLayout {
  const sp = Math.max(3.5, staffSpacePx);
  const div = score.divisions || 48;
  const grandStaffGapSpaces = 6.0;

  // Size sticky header to fit the widest key signature appearing anywhere in the score
  const maxKeyAcc = Math.max(0, ...score.measures.map((m) => Math.abs(m.key ?? 0)));
  const stickyHeaderWidthPx = sp * (7.2 + maxKeyAcc * 0.94 + 2.6);

  // Precompute global ergonomic Viterbi piano fingerings (memoized by WeakMap on score)
  const fingeringMap = computeScoreFingerings(score);

  let curX = sp * 1.4;
  let curKey = score.measures[0]?.key ?? 0;
  let curTime: [number, number] = score.measures[0]?.time || [4, 4];
  let curClefs: [ClefCode, ClefCode] = score.measures[0]?.clefs || ['G2', 'F4'];
  let curBpm = score.tempoBpm || 96;
  let absTick = 0;

  const renderedMeasures: RenderedMeasure[] = [];
  const beamGroupsMap = new Map<number, BeamGroup[]>();
  const events: ScoreEvent[] = [];

  // Map active sustaining notes across ticks/measures
  let activeSustains: { endAbsTick: number; staff: 1 | 2; midi: number }[] = [];

  for (let mi = 0; mi < score.measures.length; mi++) {
    const m = score.measures[mi];
    const showKey = mi > 0 && m.key !== undefined && m.key !== curKey;
    const showTime =
      mi > 0 &&
      m.time !== undefined &&
      (m.time[0] !== curTime[0] || m.time[1] !== curTime[1]);
    if (m.key !== undefined) curKey = m.key;
    if (m.time !== undefined) curTime = m.time;
    if (m.clefs !== undefined) curClefs = m.clefs;
    if (m.tempo && m.tempo >= 30 && m.tempo <= 240) curBpm = m.tempo;

    const mLenTicks = getMeasureLengthTicks(m, div, curTime);
    const leftPadSp =
      1.35 +
      (showKey ? Math.abs(curKey) * 0.94 + 1.0 : 0) +
      (showTime ? 2.65 : 0);

    // ----- PASS 1: Local Column Geometry (no final X assigned yet) -----
    const measureAccState = new Map<string, number>();
    const rNotes: RenderedNote[] = new Array(m.notes.length);

    // Sort note indices chronologically so accidental state is always accurate
    const sortedNoteOrder = m.notes.map((nt, ni) => ({
      ni,
      tick: Math.max(0, Math.min(mLenTicks, nt[2])),
      staff: nt[0],
      voice: nt[1],
      midi: nt[4],
    }));
    sortedNoteOrder.sort(
      (a, b) => a.tick - b.tick || a.staff - b.staff || a.voice - b.voice || b.midi - a.midi
    );

    const staffVoices: Record<1 | 2, Set<number>> = { 1: new Set(), 2: new Set() };
    const noteGroups = new Map<string, number[]>(); // groupKey -> indices in rNotes
    const onsetTickMap = new Map<number, { nIdx: number; note: NoteTuple }[]>();
    let graceSerial = 0;

    for (const item of sortedNoteOrder) {
      const ni = item.ni;
      const nt = m.notes[ni];
      const [staff, voice, startTick, durTick, midi, step, oct, , flags] = nt;
      const clampedTick = Math.max(0, Math.min(mLenTicks, startTick));
      const clef = staff === 1 ? curClefs[0] : curClefs[1];
      const sPos = diatonicStepToStaffPos(step, oct, clef);
      const accToDraw = inferAccidentalToDraw(nt, measureAccState, curKey);
      const isGrace = Boolean(flags & FLAG_GRACE);

      if (!isGrace) staffVoices[staff].add(voice);

      const gKey = isGrace ? `${staff}:${voice}:${clampedTick}:G${graceSerial++}` : `${staff}:${voice}:${clampedTick}`;
      const finger = fingeringMap.get(`${mi}:${ni}`) ?? null;

      rNotes[ni] = {
        measureIdx: mi,
        noteIdx: ni,
        staff,
        voice,
        tick: clampedTick,
        durTick,
        midi,
        x: 0,
        headOffsetX: 0,
        staffPos: sPos,
        accToDraw,
        accOffsetX: 0,
        dotOffsetX: 0,
        dotStaffPos: sPos,
        flags,
        stemDir: sPos <= 2 ? 1 : -1,
        isChordLeader: false,
        isGrace,
        chordGroupId: 0,
        eventIdx: -1,
        finger,
      };

      const arr = noteGroups.get(gKey);
      if (arr) arr.push(ni);
      else noteGroups.set(gKey, [ni]);

      if (!isGrace) {
        const list = onsetTickMap.get(clampedTick);
        if (list) list.push({ nIdx: ni, note: nt });
        else onsetTickMap.set(clampedTick, [{ nIdx: ni, note: nt }]);
      }
    }

    // Build rests and deduplicate identical full-measure / simultaneous rests
    const rRests: RenderedRest[] = [];
    for (const r of m.rests) {
      const clampedT = Math.max(0, Math.min(mLenTicks, r[2]));
      const rb = getRestBoxSp(r[3], div);
      rRests.push({
        staff: r[0],
        voice: r[1],
        tick: clampedT,
        durTick: r[3],
        x: 0,
        staffPos: rb.basePos,
        offsetX: 0,
        flags: r[4] ?? 0,
        hidden: false,
      });
    }
    // Deduplicate identical-duration rests on the same staff+tick when no notes appear on that staff+tick
    const seenRestKeys = new Set<string>();
    const staffHasNoteAtTick = new Set<string>();
    for (const rn of rNotes) {
      if (!rn.isGrace) staffHasNoteAtTick.add(`${rn.staff}:${rn.tick}`);
    }
    const staffHasAnyNote: Record<1 | 2, boolean> = {
      1: rNotes.some((n) => n.staff === 1 && !n.isGrace),
      2: rNotes.some((n) => n.staff === 2 && !n.isGrace),
    };
    for (const r of rRests) {
      if (!staffHasNoteAtTick.has(`${r.staff}:${r.tick}`)) {
        const rKey = `${r.staff}:${r.tick}:${r.durTick}`;
        if (seenRestKeys.has(rKey)) {
          r.hidden = true;
        } else {
          seenRestKeys.add(rKey);
        }
      }
      if (!staffHasAnyNote[r.staff] && r.tick === 0 && r.durTick >= mLenTicks * 0.95) {
        const fullKey = `${r.staff}:FULL`;
        if (seenRestKeys.has(fullKey)) r.hidden = true;
        else seenRestKeys.add(fullKey);
      }
      if (!r.hidden) staffVoices[r.staff].add(r.voice);
    }

    // Assign chordGroupId, leader flag, and stem directions FIRST
    let nextGid = 1;
    const leaderIndices = new Set<number>();
    for (const [, indices] of noteGroups) {
      const gid = nextGid++;
      indices.sort((a, b) => rNotes[a].staffPos - rNotes[b].staffPos);
      leaderIndices.add(indices[0]);

      const first = rNotes[indices[0]];
      const isMultiVoice = staffVoices[first.staff].size > 1;
      let stemDir: 1 | -1;
      if (first.isGrace) {
        stemDir = -1;
      } else if (isMultiVoice) {
        stemDir = first.voice % 2 === 1 ? -1 : 1; // odd voices UP, even voices DOWN
      } else {
        const minP = rNotes[indices[0]].staffPos;
        const maxP = rNotes[indices[indices.length - 1]].staffPos;
        const distTop = Math.abs(minP - 2);
        const distBot = Math.abs(maxP - 2);
        stemDir = distTop >= distBot ? 1 : -1;
      }
      for (let i = 0; i < indices.length; i++) {
        const rn = rNotes[indices[i]];
        rn.stemDir = stemDir;
        rn.chordGroupId = gid;
        rn.isChordLeader = i === 0;
      }
    }

    // Build beam groups per staff+voice within each beat (respecting multi-voice stem directions)
    const beatTicks = curTime[1] === 8 && curTime[0] >= 6 && curTime[0] % 3 === 0 ? div * 1.5 : div;
    const mBeams: BeamGroup[] = [];
    const byStaffVoiceBeat = new Map<string, number[]>();
    for (let i = 0; i < rNotes.length; i++) {
      const rn = rNotes[i];
      if (!leaderIndices.has(i)) continue;
      if (rn.isGrace) continue;
      if (rn.durTick >= div) continue;
      const beatBucket = Math.floor(rn.tick / Math.max(12, beatTicks));
      const key = `${rn.staff}:${rn.voice}:${beatBucket}`;
      const list = byStaffVoiceBeat.get(key);
      if (list) list.push(i);
      else byStaffVoiceBeat.set(key, [i]);
    }
    for (const [, idxs] of byStaffVoiceBeat) {
      if (idxs.length < 2) continue;
      idxs.sort((a, b) => rNotes[a].tick - rNotes[b].tick);
      const minDur = Math.min(...idxs.map((k) => rNotes[k].durTick));
      const beamCount = minDur <= div / 7 ? 3 : minDur <= div / 3 ? 2 : 1;
      const first = rNotes[idxs[0]];
      const isMultiVoice = staffVoices[first.staff].size > 1;
      let sd: 1 | -1;
      if (isMultiVoice) {
        sd = first.voice % 2 === 1 ? -1 : 1;
      } else {
        const avgPos = idxs.reduce((s, k) => s + rNotes[k].staffPos, 0) / idxs.length;
        sd = avgPos <= 2 ? 1 : -1;
      }
      for (const k of idxs) {
        const gid = rNotes[k].chordGroupId;
        for (const rn of rNotes) {
          if (rn.chordGroupId === gid) rn.stemDir = sd;
        }
      }
      mBeams.push({
        staff: first.staff,
        voice: first.voice,
        stemDir: sd,
        measureIdx: mi,
        noteIndices: idxs,
        beamCount,
      });
    }
    beamGroupsMap.set(mi, mBeams);

    // Collect unique tick positions in this measure
    const tickSet = new Set<number>();
    for (const rn of rNotes) tickSet.add(rn.tick);
    for (const rr of rRests) {
      if (!rr.hidden) tickSet.add(rr.tick);
    }
    if (tickSet.size === 0) tickSet.add(0);
    const sortedTicks = Array.from(tickSet).sort((a, b) => a - b);

    // Index notes & rests by (staff, tick) for geometry resolution
    const staffAllNotes: Record<1 | 2, RenderedNote[]> = {
      1: rNotes.filter((n) => n.staff === 1),
      2: rNotes.filter((n) => n.staff === 2),
    };
    const tickEnvelope = new Map<
      number,
      {
        1: { colLeftSp: number; colRightSp: number; hasAccOrGrace: boolean; active: boolean };
        2: { colLeftSp: number; colRightSp: number; hasAccOrGrace: boolean; active: boolean };
      }
    >();

    for (const tk of sortedTicks) {
      const env = {
        1: { colLeftSp: 0, colRightSp: 0, hasAccOrGrace: false, active: false },
        2: { colLeftSp: 0, colRightSp: 0, hasAccOrGrace: false, active: false },
      };
      for (const st of [1, 2] as const) {
        const ns = staffAllNotes[st].filter((n) => n.tick === tk);
        const rs = rRests.filter((r) => r.staff === st && r.tick === tk && !r.hidden);
        if (ns.length === 0 && rs.length === 0) continue;
        const g = resolveStaffTickColumnGeometry(ns, rs, staffAllNotes[st], div, sp);
        env[st] = { ...g, active: true };
      }
      tickEnvelope.set(tk, env);
    }

    // ----- PASS 2: Optical Column-Envelope Horizontal Spacing -----
    const staffRightEdgeSp: Record<1 | 2, number> = { 1: leftPadSp, 2: leftPadSp };
    const tickToLocalXSp = new Map<number, number>();
    let prevXSp = leftPadSp;

    for (let ti = 0; ti < sortedTicks.length; ti++) {
      const tk = sortedTicks[ti];
      const env = tickEnvelope.get(tk)!;

      let xSp: number;
      if (ti === 0) {
        xSp = leftPadSp;
        for (const st of [1, 2] as const) {
          if (env[st].active) {
            xSp = Math.max(xSp, leftPadSp + Math.max(0, -env[st].colLeftSp) + 0.55);
          }
        }
      } else {
        const prevTk = sortedTicks[ti - 1];
        const dt = Math.max(div / 8, tk - prevTk);
        const quarterFrac = dt / div;
        const rhythmicGapSp = Math.max(1.55, Math.min(6.4, 2.55 * Math.pow(quarterFrac, 0.58)));
        xSp = prevXSp + rhythmicGapSp;

        for (const st of [1, 2] as const) {
          if (!env[st].active) continue;
          const padSp = env[st].hasAccOrGrace ? 0.68 : 0.54;
          const minClearX = staffRightEdgeSp[st] + padSp - env[st].colLeftSp;
          xSp = Math.max(xSp, minClearX);
        }
      }

      tickToLocalXSp.set(tk, xSp);
      prevXSp = xSp;

      for (const st of [1, 2] as const) {
        if (env[st].active) {
          staffRightEdgeSp[st] = Math.max(staffRightEdgeSp[st], xSp + env[st].colRightSp);
        }
      }
    }

    // Trailing rhythmic space after last tick
    const lastTk = sortedTicks[sortedTicks.length - 1];
    const lastDt = Math.max(div / 8, mLenTicks - lastTk);
    const tailSp = Math.max(1.5, Math.min(5.2, 2.35 * Math.pow(lastDt / div, 0.58)));
    const maxEdgeSp = Math.max(staffRightEdgeSp[1], staffRightEdgeSp[2]);
    const mWidth = Math.max(sp * 8.5, maxEdgeSp * sp + sp * 1.35, (prevXSp + tailSp) * sp);
    const mX = curX;
    curX += mWidth;

    // Assign final world X to notes & rests
    for (const rn of rNotes) {
      rn.x = mX + (tickToLocalXSp.get(rn.tick) ?? leftPadSp) * sp;
    }

    const isLoneFullRestMeasure =
      rNotes.length === 0 &&
      rRests.filter((r) => !r.hidden).every((r) => r.tick === 0 && r.durTick >= mLenTicks * 0.95);
    for (const rr of rRests) {
      if (isLoneFullRestMeasure) {
        rr.x = mX + leftPadSp * sp + (mWidth - leftPadSp * sp) * 0.44;
      } else {
        rr.x = mX + (tickToLocalXSp.get(rr.tick) ?? leftPadSp) * sp;
      }
    }

    // Map dynamics to exact rhythmic X positions
    const rawDyns = m.dynamics || [];
    const dynamicPos = rawDyns.map(([tk, mark]) => {
      const clampedT = Math.max(0, Math.min(mLenTicks, tk));
      let lx = leftPadSp * sp;
      if (tickToLocalXSp.has(clampedT)) {
        lx = tickToLocalXSp.get(clampedT)! * sp;
      } else if (sortedTicks.length >= 2) {
        let idx = 0;
        while (idx < sortedTicks.length - 1 && sortedTicks[idx + 1] < clampedT) idx++;
        const t0 = sortedTicks[idx];
        const t1 = idx + 1 < sortedTicks.length ? sortedTicks[idx + 1] : mLenTicks;
        const x0 = tickToLocalXSp.get(t0)! * sp;
        const x1 = idx + 1 < sortedTicks.length ? tickToLocalXSp.get(t1)! * sp : mWidth - sp * 1.2;
        const frac = Math.max(0, Math.min(1, (clampedT - t0) / Math.max(1, t1 - t0)));
        lx = x0 + frac * (x1 - x0);
      } else {
        lx = leftPadSp * sp + (clampedT / Math.max(1, mLenTicks)) * (mWidth - leftPadSp * sp - sp * 1.2);
      }
      return { x: Math.max(leftPadSp * sp + sp * 0.4, Math.min(mWidth - sp * 1.2, lx)), mark };
    });

    // Build ScoreEvents sorted by tick (only ticks with at least one fresh non-tied attack!)
    const sortedOnsets = Array.from(onsetTickMap.keys()).sort((a, b) => a - b);
    for (let oi = 0; oi < sortedOnsets.length; oi++) {
      const tk = sortedOnsets[oi];
      const items = onsetTickMap.get(tk)!;
      const evAbsTick = absTick + tk;
      const nextTk = oi + 1 < sortedOnsets.length ? sortedOnsets[oi + 1] : mLenTicks;
      const evDurTicks = Math.max(4, nextTk - tk);
      const secPerTick = 60.0 / (curBpm * div);

      // Prune finished sustains
      activeSustains = activeSustains.filter((s) => s.endAbsTick > evAbsTick + 2);

      const atkAll = new Set<number>();
      const atkRh = new Set<number>();
      const atkLh = new Set<number>();
      const susAll = new Set<number>();
      const susRh = new Set<number>();
      const susLh = new Set<number>();
      const refs: ScoreEventNoteRef[] = [];

      for (const s of activeSustains) {
        susAll.add(s.midi);
        if (s.staff === 1) susRh.add(s.midi);
        else susLh.add(s.midi);
      }

      for (const { nIdx, note } of items) {
        const [st, , , durT, midi, , , , fl] = note;
        const isTiedCont = Boolean(fl & FLAG_TIE_STOP);
        refs.push({
          measureIdx: mi,
          noteIdx: nIdx,
          staff: st,
          midi,
          isTiedContinuation: isTiedCont,
          durTick: durT,
        });
        if (isTiedCont) {
          susAll.add(midi);
          if (st === 1) susRh.add(midi);
          else susLh.add(midi);
        } else {
          atkAll.add(midi);
          if (st === 1) atkRh.add(midi);
          else atkLh.add(midi);
        }
        activeSustains.push({ endAbsTick: evAbsTick + durT, staff: st, midi });
      }

      if (atkAll.size > 0) {
        const evIdx = events.length;
        for (const { nIdx } of items) {
          rNotes[nIdx].eventIdx = evIdx;
        }
        events.push({
          idx: evIdx,
          measureIdx: mi,
          measureNum: m.n,
          tickInMeasure: tk,
          absTick: evAbsTick,
          durationTicks: evDurTicks,
          expectedSec: Math.max(0.06, evDurTicks * secPerTick),
          x: mX + (tickToLocalXSp.get(tk) ?? leftPadSp) * sp,
          attackPitches: Array.from(atkAll),
          attackRh: Array.from(atkRh),
          attackLh: Array.from(atkLh),
          sustainPitches: Array.from(susAll),
          sustainRh: Array.from(susRh),
          sustainLh: Array.from(susLh),
          noteRefs: refs,
        });
      }
    }

    renderedMeasures.push({
      idx: mi,
      n: m.n,
      x: mX,
      width: mWidth,
      startAbsTick: absTick,
      lengthTicks: mLenTicks,
      bpm: curBpm,
      key: curKey,
      time: [curTime[0], curTime[1]],
      clefs: [curClefs[0], curClefs[1]],
      showKey,
      showTime,
      notes: rNotes,
      rests: rRests,
      dynamics: rawDyns,
      dynamicPos,
    });

    absTick += mLenTicks;
  }

  const eventXMin = events.length > 0 ? events[0].x : 0;
  const eventXMax = events.length > 0 ? events[events.length - 1].x : curX;

  return {
    scoreId: score.id,
    staffSpacePx: sp,
    staffHeightPx: sp * 4,
    grandStaffGapSpaces,
    totalHeightSpaces: 4 + grandStaffGapSpaces + 4,
    stickyHeaderWidthPx,
    totalWidthPx: curX + sp * 10,
    measures: renderedMeasures,
    beamGroups: beamGroupsMap,
    events,
    eventXMin,
    eventXMax,
  };
}

export function findNearestEventAtX(layout: ScoreLayout, worldX: number): number {
  const evs = layout.events;
  if (evs.length === 0) return 0;
  let lo = 0;
  let hi = evs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (evs[mid].x < worldX) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(evs[lo - 1].x - worldX) < Math.abs(evs[lo].x - worldX)) {
    return lo - 1;
  }
  return lo;
}

export function getEffectiveAnchorX(
  width: number,
  anchorRatio: number,
  layout: ScoreLayout,
  leftSafePx = 0
): number {
  const minX = leftSafePx + layout.stickyHeaderWidthPx + layout.staffSpacePx * 1.4;
  const clampedRatio = Math.max(0.16, Math.min(0.42, anchorRatio));
  const desired = leftSafePx + Math.max(0, width - leftSafePx) * clampedRatio;
  return Math.max(minX, desired);
}

export interface RenderOptions {
  theme: ReaderTheme;
  scrollX: number;
  width: number;
  height: number;
  anchorRatio: number;
  currentEventIdx: number;
  matchedPitches: number[];
  isFollowing: boolean;
  confidence: number;
  viewMode: 'ribbon' | 'page';
  showFingerings?: boolean;
  topSafePx?: number;
  bottomSafePx?: number;
  leftSafePx?: number;
  rightSafePx?: number;
  smoothTopExtSp?: number;
  smoothBotExtSp?: number;
}

function getPalette(theme: ReaderTheme) {
  if (theme === 'ivory') {
    return {
      bg: '#FAF8F2',
      headerBg: 'rgba(250,248,242,0.96)',
      headerBorder: 'rgba(25,28,38,0.12)',
      staffLine: '#2B2D36',
      barline: '#1D1F28',
      ink: '#141720',
      inkDim: '#6B7080',
      inkPlayed: '#94A3B8',
      fingering: '#334155',
      cursorLine: '#2563EB',
      cursorGlow: 'rgba(37,99,235,0.14)',
      activeNote: '#1D4ED8',
      matchedNote: '#059669',
      measureNum: '#5D6170',
      text: '#1E212B',
      ruleShadow: 'rgba(0,0,0,0.08)',
    };
  }
  return {
    bg: '#0B0F1A',
    headerBg: 'rgba(11,15,26,0.96)',
    headerBorder: 'rgba(148,163,184,0.14)',
    staffLine: 'rgba(203,213,225,0.44)',
    barline: 'rgba(226,232,240,0.58)',
    ink: '#F1F5F9',
    inkDim: '#94A3B8',
    inkPlayed: 'rgba(148,163,184,0.45)',
    fingering: '#CBD5E1',
    cursorLine: '#5B7CFF',
    cursorGlow: 'rgba(79,110,247,0.2)',
    activeNote: '#60A5FA',
    matchedNote: '#34D399',
    measureNum: '#94A3B8',
    text: '#E2E8F0',
    ruleShadow: 'rgba(0,0,0,0.45)',
  };
}

function drawLedgerLines(
  ctx: CanvasRenderingContext2D,
  cx: number,
  staffTopY: number,
  staffPos: number,
  sp: number,
  color: string,
  halfWidthScale = 0.88
) {
  ctx.strokeStyle = color;
  ctx.lineWidth = Math.max(1, sp * 0.14);
  const hw = sp * halfWidthScale;
  if (staffPos <= -1) {
    for (let lp = -1; lp >= Math.ceil(staffPos - 0.01); lp -= 1) {
      const y = staffTopY + lp * sp;
      ctx.beginPath();
      ctx.moveTo(cx - hw, y);
      ctx.lineTo(cx + hw, y);
      ctx.stroke();
    }
  } else if (staffPos >= 5) {
    for (let lp = 5; lp <= Math.floor(staffPos + 0.01); lp += 1) {
      const y = staffTopY + lp * sp;
      ctx.beginPath();
      ctx.moveTo(cx - hw, y);
      ctx.lineTo(cx + hw, y);
      ctx.stroke();
    }
  }
}

function drawTimeSig(
  ctx: CanvasRenderingContext2D,
  x: number,
  staffTopY: number,
  sp: number,
  beats: number,
  beatType: number,
  color: string
) {
  ctx.fillStyle = color;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  const topStr = String(beats)
    .split('')
    .map((d) => SMUFL.timeSigDigits[Number(d)] || d)
    .join('');
  const botStr = String(beatType)
    .split('')
    .map((d) => SMUFL.timeSigDigits[Number(d)] || d)
    .join('');
  ctx.fillText(topStr, x, staffTopY + sp * 1.0);
  ctx.fillText(botStr, x, staffTopY + sp * 3.0);
}

function drawClef(
  ctx: CanvasRenderingContext2D,
  x: number,
  staffTopY: number,
  sp: number,
  clef: ClefCode,
  color: string
) {
  ctx.fillStyle = color;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  if (clef === 'F4') {
    ctx.fillText(SMUFL.fClef, x, staffTopY + sp * 1.0);
  } else {
    ctx.fillText(SMUFL.gClef, x, staffTopY + sp * 3.0);
  }
}

function drawKeySig(
  ctx: CanvasRenderingContext2D,
  x: number,
  staffTopY: number,
  sp: number,
  fifths: number,
  clef: ClefCode,
  color: string
): number {
  const glyphs = getKeySignaturePositions(fifths, clef);
  ctx.fillStyle = color;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  let cur = x;
  for (const g of glyphs) {
    ctx.fillText(g.glyph, cur, staffTopY + g.pos * sp);
    cur += sp * 0.94;
  }
  return cur;
}

function drawStaffLines(
  ctx: CanvasRenderingContext2D,
  x0: number,
  x1: number,
  topY: number,
  sp: number,
  color: string
) {
  ctx.strokeStyle = color;
  ctx.lineWidth = Math.max(0.85, sp * 0.11);
  ctx.beginPath();
  for (let i = 0; i < 5; i++) {
    const y = topY + i * sp;
    ctx.moveTo(x0, y);
    ctx.lineTo(x1, y);
  }
  ctx.stroke();
}

function drawMeasureContent(
  ctx: CanvasRenderingContext2D,
  m: RenderedMeasure,
  beams: BeamGroup[],
  offsetX: number,
  trebleTopY: number,
  bassTopY: number,
  sp: number,
  grandStaffGapSpaces: number,
  pal: ReturnType<typeof getPalette>,
  currentEventIdx: number,
  matchedSet: Set<number>,
  div: number,
  isFirstMeasureInSystem: boolean,
  showFingerings: boolean
) {
  const x0 = m.x + offsetX;
  const x1 = x0 + m.width;

  // Mid-score key or time change
  ctx.font = `${sp * 4}px "Bravura", serif`;
  let attrX = x0 + sp * 0.65;
  if (m.showKey && !isFirstMeasureInSystem) {
    drawKeySig(ctx, attrX, trebleTopY, sp, m.key, m.clefs[0], pal.ink);
    attrX = drawKeySig(ctx, attrX, bassTopY, sp, m.key, m.clefs[1], pal.ink);
    attrX += sp * 0.65;
  }
  if (m.showTime && !isFirstMeasureInSystem) {
    drawTimeSig(ctx, attrX + sp * 0.95, trebleTopY, sp, m.time[0], m.time[1], pal.ink);
    drawTimeSig(ctx, attrX + sp * 0.95, bassTopY, sp, m.time[0], m.time[1], pal.ink);
  }

  // Group notes by chordGroupId so stems & fingerings span full chord cleanly
  const chordMap = new Map<
    number,
    {
      notes: RenderedNote[];
      minPos: number;
      maxPos: number;
      x: number;
      headCenterX: number;
      staff: 1 | 2;
      voice: number;
      stemDir: 1 | -1;
      durTick: number;
      flags: number;
      isGrace: boolean;
      stemTipY: number | null;
      artTopY: number;
      artBotY: number;
    }
  >();

  for (const rn of m.notes) {
    let cb = chordMap.get(rn.chordGroupId);
    const staffTop = rn.staff === 1 ? trebleTopY : bassTopY;
    if (!cb) {
      cb = {
        notes: [rn],
        minPos: rn.staffPos,
        maxPos: rn.staffPos,
        x: rn.x + offsetX,
        headCenterX: rn.x + offsetX + rn.headOffsetX + sp * 0.56 * (rn.isGrace ? 0.68 : 1.0),
        staff: rn.staff,
        voice: rn.voice,
        stemDir: rn.stemDir,
        durTick: rn.durTick,
        flags: rn.flags,
        isGrace: rn.isGrace,
        stemTipY: null,
        artTopY: staffTop + rn.staffPos * sp - sp * 0.5,
        artBotY: staffTop + rn.staffPos * sp + sp * 0.5,
      };
      chordMap.set(rn.chordGroupId, cb);
    } else {
      cb.notes.push(rn);
      cb.minPos = Math.min(cb.minPos, rn.staffPos);
      cb.maxPos = Math.max(cb.maxPos, rn.staffPos);
      cb.flags |= rn.flags;
      cb.artTopY = Math.min(cb.artTopY, staffTop + rn.staffPos * sp - sp * 0.5);
      cb.artBotY = Math.max(cb.artBotY, staffTop + rn.staffPos * sp + sp * 0.5);
    }
  }

  // 1. Draw ledger lines, noteheads, accidentals, dots, and ties
  ctx.font = `${sp * 4}px "Bravura", serif`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';

  for (let ni = 0; ni < m.notes.length; ni++) {
    const rn = m.notes[ni];
    const staffTop = rn.staff === 1 ? trebleTopY : bassTopY;
    const ny = staffTop + rn.staffPos * sp;
    const nx = rn.x + offsetX + rn.headOffsetX;
    const isGrace = rn.isGrace;
    const scale = isGrace ? 0.68 : 1.0;

    let color = pal.ink;
    if (rn.eventIdx >= 0) {
      if (rn.eventIdx === currentEventIdx) {
        color = matchedSet.has(rn.midi) ? pal.matchedNote : pal.activeNote;
      } else if (rn.eventIdx < currentEventIdx) {
        color = pal.inkPlayed;
      }
    }

    // Subtle soft highlight halo for current event notes
    if (rn.eventIdx === currentEventIdx) {
      ctx.save();
      ctx.fillStyle = matchedSet.has(rn.midi) ? 'rgba(52,211,153,0.22)' : pal.cursorGlow;
      ctx.beginPath();
      ctx.arc(nx + sp * 0.55, ny, sp * 1.12, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    drawLedgerLines(ctx, nx + sp * 0.55 * scale, staffTop, rn.staffPos, sp, color);

    if (rn.accToDraw !== null) {
      let ag = '';
      if (rn.accToDraw === 1) ag = SMUFL.accSharp;
      else if (rn.accToDraw === -1) ag = SMUFL.accFlat;
      else if (rn.accToDraw === 0) ag = SMUFL.accNatural;
      else if (rn.accToDraw >= 2) ag = SMUFL.accDoubleSharp;
      else if (rn.accToDraw <= -2) ag = SMUFL.accDoubleFlat;
      ctx.fillStyle = color;
      if (isGrace) ctx.font = `${sp * 4 * scale}px "Bravura", serif`;
      ctx.fillText(ag, rn.x + offsetX + rn.accOffsetX, ny);
      if (isGrace) ctx.font = `${sp * 4}px "Bravura", serif`;
    }

    let nh: string = SMUFL.noteheadBlack;
    if (rn.durTick >= div * 3.5) nh = SMUFL.noteheadWhole;
    else if (rn.durTick >= div * 1.75) nh = SMUFL.noteheadHalf;

    ctx.fillStyle = color;
    if (isGrace) ctx.font = `${sp * 4 * scale}px "Bravura", serif`;
    ctx.fillText(nh, nx, ny);
    if (isGrace) ctx.font = `${sp * 4}px "Bravura", serif`;

    // Augmentation dots (collision-free X and Y precomputed by layout)
    if (rn.flags & (FLAG_DOTTED | FLAG_DOUBLE_DOTTED)) {
      const dx = rn.x + offsetX + rn.dotOffsetX;
      const dy = staffTop + rn.dotStaffPos * sp;
      ctx.fillText(SMUFL.augDot, dx, dy);
      if (rn.flags & FLAG_DOUBLE_DOTTED) {
        ctx.fillText(SMUFL.augDot, dx + sp * 0.54, dy);
      }
    }

    // Ties (short outgoing arc if tieStart)
    if (rn.flags & FLAG_TIE_START) {
      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = Math.max(1.0, sp * 0.14);
      const tDir = rn.stemDir === -1 ? 1 : -1;
      const sy = ny + tDir * sp * 0.55;
      const tx0 = nx + sp * 1.15;
      const tx1 = Math.min(x1 + sp * 1.4, tx0 + sp * 2.9);
      ctx.beginPath();
      ctx.moveTo(tx0, sy);
      ctx.quadraticCurveTo((tx0 + tx1) * 0.5, sy + tDir * sp * 0.9, tx1, sy);
      ctx.stroke();
      ctx.restore();
    }
  }

  // Draw articulations ONLY on the outer notehead-side note of each chord
  for (const [, cb] of chordMap) {
    if (cb.isGrace) continue;
    const staffTop = cb.staff === 1 ? trebleTopY : bassTopY;
    const headSideNote =
      cb.stemDir === -1
        ? cb.notes.reduce((best, n) => (n.staffPos > best.staffPos ? n : best), cb.notes[0])
        : cb.notes.reduce((best, n) => (n.staffPos < best.staffPos ? n : best), cb.notes[0]);
    const nx = headSideNote.x + offsetX + headSideNote.headOffsetX;
    let color = pal.ink;
    if (headSideNote.eventIdx >= 0) {
      if (headSideNote.eventIdx === currentEventIdx) color = pal.activeNote;
      else if (headSideNote.eventIdx < currentEventIdx) color = pal.inkPlayed;
    }
    ctx.fillStyle = color;
    const below = cb.stemDir === -1;

    if (cb.flags & FLAG_STACCATO) {
      let sPos = below ? cb.maxPos + 0.95 : cb.minPos - 0.95;
      // Nudge off staff lines so staccato dot sits cleanly in a space
      if (sPos >= -0.2 && sPos <= 4.2 && Math.abs(sPos - Math.round(sPos)) < 0.25) {
        sPos += below ? 0.45 : -0.45;
      }
      const ay = staffTop + sPos * sp;
      ctx.fillText(below ? SMUFL.staccatoBelow : SMUFL.staccatoAbove, nx + sp * 0.3, ay);
      if (below) cb.artBotY = Math.max(cb.artBotY, ay + sp * 0.4);
      else cb.artTopY = Math.min(cb.artTopY, ay - sp * 0.4);
    }
    if (cb.flags & FLAG_TENUTO) {
      const sPos = below ? cb.maxPos + 1.1 : cb.minPos - 1.1;
      const ay = staffTop + sPos * sp;
      ctx.fillText(below ? SMUFL.tenutoBelow : SMUFL.tenutoAbove, nx, ay);
      if (below) cb.artBotY = Math.max(cb.artBotY, ay + sp * 0.4);
      else cb.artTopY = Math.min(cb.artTopY, ay - sp * 0.4);
    }
    if (cb.flags & FLAG_ACCENT) {
      const sPos = below ? cb.maxPos + 1.5 : cb.minPos - 1.5;
      const ay = staffTop + sPos * sp;
      ctx.fillText(below ? SMUFL.accentBelow : SMUFL.accentAbove, nx, ay);
      if (below) cb.artBotY = Math.max(cb.artBotY, ay + sp * 0.65);
      else cb.artTopY = Math.min(cb.artTopY, ay - sp * 0.65);
    }
    if (cb.flags & FLAG_FERMATA) {
      const topY = staffTop + Math.min(-1.0, cb.minPos - 1.8) * sp;
      ctx.fillText(SMUFL.fermataAbove, nx, topY);
      cb.artTopY = Math.min(cb.artTopY, topY - sp * 0.9);
    }
  }

  // 2. Draw non-beamed stems and flags (accounting for shifted chord noteheads!)
  const stemLw = Math.max(1.0, sp * 0.12);
  const headW = sp * 1.12;
  const beamedChordIds = new Set<number>();
  for (const bg of beams) {
    for (const ni of bg.noteIndices) {
      beamedChordIds.add(m.notes[ni].chordGroupId);
    }
  }

  for (const [gid, cb] of chordMap) {
    if (cb.durTick >= div * 3.5) continue;
    if (beamedChordIds.has(gid)) continue;
    const isGrace = cb.isGrace;
    const staffTop = cb.staff === 1 ? trebleTopY : bassTopY;
    const up = cb.stemDir === -1;
    // Anchor stem to the unshifted notehead column of this chord
    const anchorNote = cb.notes.reduce(
      (best, n) => (Math.abs(n.headOffsetX) < Math.abs(best.headOffsetX) ? n : best),
      cb.notes[0]
    );
    const stemBaseX = anchorNote.x + offsetX + anchorNote.headOffsetX;
    const sx = up ? stemBaseX + headW * (isGrace ? 0.68 : 1.0) : stemBaseX + 0.04 * sp;
    const stemLen = sp * (isGrace ? 2.4 : 3.35);
    const yStart = staffTop + (up ? cb.maxPos : cb.minPos) * sp;
    const yEnd = staffTop + (up ? cb.minPos * sp - stemLen : cb.maxPos * sp + stemLen);
    cb.stemTipY = yEnd;

    let color = pal.ink;
    if (anchorNote.eventIdx >= 0) {
      if (anchorNote.eventIdx === currentEventIdx) color = pal.activeNote;
      else if (anchorNote.eventIdx < currentEventIdx) color = pal.inkPlayed;
    }

    ctx.strokeStyle = color;
    ctx.lineWidth = stemLw * (isGrace ? 0.78 : 1.0);
    ctx.beginPath();
    ctx.moveTo(sx, yStart);
    ctx.lineTo(sx, yEnd);
    ctx.stroke();

    if (cb.durTick < div) {
      let fg = '';
      if (cb.durTick <= div / 7) fg = up ? SMUFL.flag32Up : SMUFL.flag32Down;
      else if (cb.durTick <= div / 3) fg = up ? SMUFL.flag16Up : SMUFL.flag16Down;
      else fg = up ? SMUFL.flag8Up : SMUFL.flag8Down;
      ctx.fillStyle = color;
      if (isGrace) ctx.font = `${sp * 4 * 0.72}px "Bravura", serif`;
      ctx.fillText(fg, sx - (up ? sp * 0.04 : 0), yEnd);
      if (isGrace) ctx.font = `${sp * 4}px "Bravura", serif`;
    }
  }

  // 3. Draw beamed groups with clean sloped beams & store exact stemTipY
  for (const bg of beams) {
    const up = bg.stemDir === -1;
    const staffTop = bg.staff === 1 ? trebleTopY : bassTopY;
    const pts = bg.noteIndices.map((ni) => {
      const rn = m.notes[ni];
      const cb = chordMap.get(rn.chordGroupId)!;
      const anchorNote = cb.notes.reduce(
        (best, n) => (Math.abs(n.headOffsetX) < Math.abs(best.headOffsetX) ? n : best),
        cb.notes[0]
      );
      const stemBaseX = anchorNote.x + offsetX + anchorNote.headOffsetX;
      const sx = up ? stemBaseX + headW : stemBaseX + 0.04 * sp;
      const baseY = staffTop + (up ? cb.minPos : cb.maxPos) * sp;
      const anchorY = staffTop + (up ? cb.maxPos : cb.minPos) * sp;
      return { sx, baseY, anchorY, durTick: rn.durTick, eventIdx: rn.eventIdx, cb };
    });
    const first = pts[0];
    const last = pts[pts.length - 1];
    const rawSlope = (last.baseY - first.baseY) / Math.max(sp * 2, last.sx - first.sx);
    const slope = Math.max(-0.24, Math.min(0.24, rawSlope));
    const stemLen = sp * 3.35;
    let y0 = first.baseY + (up ? -stemLen : stemLen);
    for (const p of pts) {
      const lineY = y0 + slope * (p.sx - first.sx);
      if (up && lineY > p.baseY - sp * 2.2) y0 -= lineY - (p.baseY - sp * 2.2);
      if (!up && lineY < p.baseY + sp * 2.2) y0 += p.baseY + sp * 2.2 - lineY;
    }

    const played = pts.every((p) => p.eventIdx >= 0 && p.eventIdx < currentEventIdx);
    const bColor = played ? pal.inkPlayed : pal.ink;

    ctx.strokeStyle = bColor;
    ctx.lineWidth = stemLw;
    ctx.beginPath();
    for (const p of pts) {
      const tipY = y0 + slope * (p.sx - first.sx);
      p.cb.stemTipY = tipY;
      ctx.moveTo(p.sx, p.anchorY);
      ctx.lineTo(p.sx, tipY);
    }
    ctx.stroke();

    const beamThick = sp * 0.48;
    const beamGap = sp * 0.72;
    const drawBeamSeg = (xA: number, xB: number, level: number) => {
      const shift = (up ? 1 : -1) * level * beamGap;
      const yA = y0 + slope * (xA - first.sx) + shift;
      const yB = y0 + slope * (xB - first.sx) + shift;
      ctx.fillStyle = bColor;
      ctx.beginPath();
      ctx.moveTo(xA - stemLw * 0.5, yA);
      ctx.lineTo(xB + stemLw * 0.5, yB);
      ctx.lineTo(xB + stemLw * 0.5, yB + (up ? beamThick : -beamThick));
      ctx.lineTo(xA - stemLw * 0.5, yA + (up ? beamThick : -beamThick));
      ctx.closePath();
      ctx.fill();
    };

    drawBeamSeg(first.sx, last.sx, 0);
    if (bg.beamCount >= 2) {
      for (let i = 0; i < pts.length; i++) {
        if (pts[i].durTick <= div / 3) {
          if (i + 1 < pts.length && pts[i + 1].durTick <= div / 3) {
            drawBeamSeg(pts[i].sx, pts[i + 1].sx, 1);
          } else if (i === 0 || pts[i - 1].durTick > div / 3) {
            const xB = i + 1 < pts.length ? pts[i].sx + sp * 1.1 : pts[i].sx;
            const xA = i + 1 < pts.length ? pts[i].sx : pts[i].sx - sp * 1.1;
            drawBeamSeg(xA, xB, 1);
          }
        }
      }
    }
    if (bg.beamCount >= 3) {
      for (let i = 0; i < pts.length; i++) {
        if (pts[i].durTick <= div / 7) {
          if (i + 1 < pts.length && pts[i + 1].durTick <= div / 7) {
            drawBeamSeg(pts[i].sx, pts[i + 1].sx, 2);
          } else if (i === 0 || pts[i - 1].durTick > div / 7) {
            const xB = i + 1 < pts.length ? pts[i].sx + sp * 1.0 : pts[i].sx;
            const xA = i + 1 < pts.length ? pts[i].sx : pts[i].sx - sp * 1.0;
            drawBeamSeg(xA, xB, 2);
          }
        }
      }
    }
  }

  // 4. Draw visible rests (with displaced ledger lines and augmentation dots)
  ctx.fillStyle = pal.inkDim;
  ctx.font = `${sp * 4}px "Bravura", serif`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  for (const r of m.rests) {
    if (r.hidden) continue;
    const staffTop = r.staff === 1 ? trebleTopY : bassTopY;
    let rg: string = SMUFL.restQuarter;
    if (r.durTick >= div * 3.5) rg = SMUFL.restWhole;
    else if (r.durTick >= div * 1.75) rg = SMUFL.restHalf;
    else if (r.durTick >= div * 0.75) rg = SMUFL.restQuarter;
    else if (r.durTick >= div * 0.37) rg = SMUFL.rest8;
    else if (r.durTick >= div * 0.18) rg = SMUFL.rest16;
    else rg = SMUFL.rest32;

    const rx = r.x + offsetX + r.offsetX;
    const ry = staffTop + r.staffPos * sp;
    if (r.durTick >= div * 1.75 && (r.staffPos <= -1 || r.staffPos >= 5)) {
      drawLedgerLines(ctx, rx + sp * 0.6, staffTop, r.staffPos, sp, pal.inkDim, 0.92);
    }
    ctx.fillStyle = pal.inkDim;
    ctx.fillText(rg, rx, ry);

    if (r.flags & (FLAG_DOTTED | FLAG_DOUBLE_DOTTED)) {
      const rb = getRestBoxSp(r.durTick, div);
      const dPos = Math.round(r.staffPos * 2) % 2 === 0 ? r.staffPos - 0.5 : r.staffPos;
      ctx.fillText(SMUFL.augDot, rx + (rb.w + 0.25) * sp, staffTop + dPos * sp);
      if (r.flags & FLAG_DOUBLE_DOTTED) {
        ctx.fillText(SMUFL.augDot, rx + (rb.w + 0.78) * sp, staffTop + dPos * sp);
      }
    }
  }

  // 5. Draw Henle/Peters-style upright serif Fingerings
  let highestBeat1FingY = trebleTopY - sp * 1.5;
  if (showFingerings) {
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const rowStep = sp * 1.38;

    for (const [, cb] of chordMap) {
      const fNotes = cb.notes.filter((n) => n.finger !== null && !(n.flags & FLAG_TIE_STOP));
      if (fNotes.length === 0) continue;

      const staffTop = cb.staff === 1 ? trebleTopY : bassTopY;
      const isRh = cb.staff === 1;
      const fontSize = cb.isGrace ? Math.max(8, sp * 1.12) : Math.max(9.5, sp * 1.42);
      ctx.font = `600 ${fontSize}px Georgia, "Times New Roman", serif`;

      if (isRh) {
        // Ascending pitch order bottom-to-top => highest pitch finger on top
        fNotes.sort((a, b) => a.midi - b.midi);
        let accTopY = Infinity;
        for (const cn of cb.notes) {
          if (cn.accToDraw !== null) {
            const ab = getAccidentalBoxSp(cn.accToDraw);
            accTopY = Math.min(accTopY, staffTop + (cn.staffPos - ab.top) * sp - sp * 0.48);
          }
        }
        const topElemY = Math.min(
          trebleTopY - sp * 0.85,
          cb.artTopY - sp * 0.55,
          accTopY,
          cb.stemTipY !== null ? cb.stemTipY - sp * 0.65 : Infinity,
          staffTop + cb.minPos * sp - sp * 1.05
        );
        for (let fi = 0; fi < fNotes.length; fi++) {
          const fn = fNotes[fi];
          const fy = topElemY - fi * rowStep;
          if (fn.tick === 0) highestBeat1FingY = Math.min(highestBeat1FingY, fy - fontSize * 0.6);
          ctx.fillStyle =
            fn.eventIdx === currentEventIdx
              ? matchedSet.has(fn.midi)
                ? pal.matchedNote
                : pal.activeNote
              : fn.eventIdx >= 0 && fn.eventIdx < currentEventIdx
              ? pal.inkPlayed
              : pal.fingering;
          ctx.fillText(String(fn.finger), cb.headCenterX, fy);
        }
      } else {
        // LH: descending pitch order top-to-bottom => lowest pitch finger on bottom
        fNotes.sort((a, b) => b.midi - a.midi);
        let accBotY = -Infinity;
        for (const cn of cb.notes) {
          if (cn.accToDraw !== null) {
            const ab = getAccidentalBoxSp(cn.accToDraw);
            accBotY = Math.max(accBotY, staffTop + (cn.staffPos + ab.bot) * sp + sp * 0.72);
          }
        }
        const botElemY = Math.max(
          bassTopY + sp * 4.95,
          cb.artBotY + sp * 0.65,
          accBotY,
          cb.stemTipY !== null ? cb.stemTipY + sp * 0.72 : -Infinity,
          staffTop + cb.maxPos * sp + sp * 1.25
        );
        for (let fi = 0; fi < fNotes.length; fi++) {
          const fn = fNotes[fi];
          const fy = botElemY + fi * rowStep;
          ctx.fillStyle =
            fn.eventIdx === currentEventIdx
              ? matchedSet.has(fn.midi)
                ? pal.matchedNote
                : pal.activeNote
              : fn.eventIdx >= 0 && fn.eventIdx < currentEventIdx
              ? pal.inkPlayed
              : pal.fingering;
          ctx.fillText(String(fn.finger), cb.headCenterX, fy);
        }
      }
    }
    ctx.restore();
  }

  // Measure number at left barline, clearing beat-1 RH fingerings
  ctx.save();
  ctx.font = `500 ${Math.max(10, sp * 1.48)}px "Inter", system-ui, sans-serif`;
  ctx.fillStyle = pal.measureNum;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  const mNumY = Math.min(trebleTopY - sp * 2.25, highestBeat1FingY - sp * 0.72);
  ctx.fillText(String(m.n), x0 + sp * 0.3, mNumY);
  ctx.restore();

  // 6. Draw dynamics between staves at accurate rhythmic X positions
  if (m.dynamicPos.length > 0) {
    const dynY = trebleTopY + sp * (4 + grandStaffGapSpaces * 0.55);
    ctx.save();
    ctx.fillStyle = pal.text;
    ctx.font = `italic 700 ${Math.max(12, sp * 1.95)}px Georgia, serif`;
    ctx.textAlign = 'center';
    for (const dp of m.dynamicPos) {
      ctx.fillText(dp.mark, x0 + dp.x, dynY);
    }
    ctx.restore();
  }

  // 7. Barline at right edge of measure
  ctx.strokeStyle = pal.barline;
  ctx.lineWidth = Math.max(1.0, sp * 0.14);
  ctx.beginPath();
  ctx.moveTo(x1, trebleTopY);
  ctx.lineTo(x1, bassTopY + sp * 4);
  ctx.stroke();
}

export interface RibbonFraming {
  bandTop: number;
  bandBot: number;
  availH: number;
  topExtSp: number;
  botExtSp: number;
  rawTopExtSp: number;
  rawBotExtSp: number;
  fitScale: number;
  trebleTopY: number;
  bassTopY: number;
  virtWidth: number;
  virtLeftSafe: number;
  anchorScreenX: number;
  headerRightX: number;
  worldOffsetX: number;
  screenAnchorX: number;
  screenTopY: number;
  screenBottomY: number;
}

export interface PageSystem {
  measures: RenderedMeasure[];
  startIdx: number;
  contentW: number;
  topExtSp: number;
  botExtSp: number;
}

export interface PlacedPageSystem extends PageSystem {
  sysIdx: number;
  trebleTopY: number;
  bassTopY: number;
  sysBottomY: number;
  screenTopY: number;
  screenBottomY: number;
}

export interface PageFraming {
  bandTop: number;
  bandBot: number;
  availH: number;
  pageScale: number;
  virtStartX: number;
  visibleSystems: PlacedPageSystem[];
}

export function computeSystemVerticalExtentsSp(
  measures: RenderedMeasure[],
  showFingerings: boolean
): { topExtSp: number; botExtSp: number } {
  let topExtSp = 3.0; // baseline clearance for measure number above treble top line
  let botExtSp = 2.2; // baseline clearance below bass bottom line

  for (const m of measures) {
    // Group notes by chordGroupId to match stacked fingering placement in drawMeasureContent 1-to-1
    const chordCounts = new Map<
      number,
      {
        staff: 1 | 2;
        minPos: number;
        maxPos: number;
        up: boolean;
        fingCount: number;
        accTop: number;
        accBot: number;
      }
    >();
    for (const n of m.notes) {
      let c = chordCounts.get(n.chordGroupId);
      const ab = n.accToDraw !== null ? getAccidentalBoxSp(n.accToDraw) : null;
      const aTop = ab ? n.staffPos - ab.top : n.staffPos;
      const aBot = ab ? n.staffPos + ab.bot : n.staffPos;
      const hasFing = showFingerings && n.finger !== null && !(n.flags & FLAG_TIE_STOP);
      if (!c) {
        c = {
          staff: n.staff,
          minPos: n.staffPos,
          maxPos: n.staffPos,
          up: n.stemDir === -1,
          fingCount: hasFing ? 1 : 0,
          accTop: aTop,
          accBot: aBot,
        };
        chordCounts.set(n.chordGroupId, c);
      } else {
        c.minPos = Math.min(c.minPos, n.staffPos);
        c.maxPos = Math.max(c.maxPos, n.staffPos);
        c.accTop = Math.min(c.accTop, aTop);
        c.accBot = Math.max(c.accBot, aBot);
        if (hasFing) c.fingCount++;
      }
    }

    for (const [, c] of chordCounts) {
      if (c.staff === 1) {
        const elemTop = Math.min(c.minPos - (c.up ? 3.5 : 0.9), c.accTop - 0.55);
        const baseTop = Math.max(0.85, -Math.min(0, elemTop));
        const fingExtra = c.fingCount > 0 ? (c.fingCount - 1) * 1.38 + 1.25 : 0.5;
        const neededTop = baseTop + fingExtra + 0.95; // includes measure number clearance
        topExtSp = Math.max(topExtSp, neededTop);
      } else {
        const elemBot = Math.max(c.maxPos + (!c.up ? 3.5 : 1.0), c.accBot + 0.75);
        const baseBot = Math.max(0.95, Math.max(4, elemBot) - 4);
        const fingExtra = c.fingCount > 0 ? (c.fingCount - 1) * 1.38 + 1.25 : 0.55;
        const neededBot = baseBot + fingExtra + 0.45;
        botExtSp = Math.max(botExtSp, neededBot);
      }
    }

    for (const r of m.rests) {
      if (r.hidden) continue;
      if (r.staff === 1 && r.staffPos < 0) topExtSp = Math.max(topExtSp, -r.staffPos + 2.0);
      if (r.staff === 2 && r.staffPos > 4) botExtSp = Math.max(botExtSp, r.staffPos - 4 + 2.0);
    }
  }

  // Cap extreme outliers slightly while keeping generous room
  return {
    topExtSp: Math.min(18, topExtSp),
    botExtSp: Math.min(16, botExtSp),
  };
}

export function computeRibbonFraming(layout: ScoreLayout, opts: RenderOptions): RibbonFraming {
  const sp = layout.staffSpacePx;
  const topSafe = Math.max(0, opts.topSafePx ?? 58);
  const bottomSafe = Math.max(0, opts.bottomSafePx ?? 122);
  const leftSafe = Math.max(0, opts.leftSafePx ?? 0);
  const bandTop = topSafe;
  const bandBot = Math.max(bandTop + 80, opts.height - bottomSafe);
  const availH = bandBot - bandTop;
  const showFingerings = opts.showFingerings !== false;

  // Estimate visible measures with generous ±1 measure margin (and wide lookahead for min zoom-out)
  const estAnchorX = getEffectiveAnchorX(opts.width, opts.anchorRatio, layout, leftSafe);
  const estOffsetX = estAnchorX - opts.scrollX;
  const minWorldEst = -estOffsetX - sp * 4;
  const maxWorldEst = opts.width / 0.55 - estOffsetX + sp * 4;

  let firstVis = -1;
  let lastVis = -1;
  for (let i = 0; i < layout.measures.length; i++) {
    const m = layout.measures[i];
    if (m.x + m.width < minWorldEst) continue;
    if (m.x > maxWorldEst) break;
    if (firstVis < 0) firstVis = i;
    lastVis = i;
  }

  let visMeasures: RenderedMeasure[] = [];
  if (firstVis >= 0) {
    const padStart = Math.max(0, firstVis - 1);
    const padEnd = Math.min(layout.measures.length - 1, lastVis + 1);
    visMeasures = layout.measures.slice(padStart, padEnd + 1);
  } else if (layout.measures.length > 0) {
    const activeEv = layout.events[opts.currentEventIdx];
    const mIdx = activeEv ? activeEv.measureIdx : 0;
    visMeasures = [layout.measures[Math.min(layout.measures.length - 1, Math.max(0, mIdx))]];
  }

  const { topExtSp: rawTopExtSp, botExtSp: rawBotExtSp } = computeSystemVerticalExtentsSp(
    visMeasures,
    showFingerings
  );
  // Upward-clamp smoothed extents so newly entering tall chords/ledger notes never exceed the safe band
  const topExtSp = Math.max(rawTopExtSp, opts.smoothTopExtSp ?? rawTopExtSp);
  const botExtSp = Math.max(rawBotExtSp, opts.smoothBotExtSp ?? rawBotExtSp);

  const totalGrandH = layout.totalHeightSpaces * sp;
  const neededH = (topExtSp + layout.totalHeightSpaces + botExtSp) * sp;

  let fitScale = 1.0;
  let virtWidth = opts.width;
  let virtLeftSafe = leftSafe;
  let trebleTopY: number;

  if (neededH <= availH) {
    const neutralTrebleY = bandTop + (availH - totalGrandH) * 0.46;
    const minTrebleY = bandTop + topExtSp * sp;
    const maxTrebleY = bandBot - totalGrandH - botExtSp * sp;
    trebleTopY = Math.max(minTrebleY, Math.min(maxTrebleY, neutralTrebleY));
  } else {
    fitScale = Math.max(0.55, availH / neededH);
    virtWidth = opts.width / fitScale;
    virtLeftSafe = leftSafe / fitScale;
    const virtAvailH = availH / fitScale;
    const extraV = Math.max(0, virtAvailH - neededH);
    trebleTopY = topExtSp * sp + extraV * 0.48;
  }

  const bassTopY = trebleTopY + (4 + layout.grandStaffGapSpaces) * sp;
  const anchorScreenX = getEffectiveAnchorX(virtWidth, opts.anchorRatio, layout, virtLeftSafe);
  const headerRightX = virtLeftSafe + layout.stickyHeaderWidthPx;
  const worldOffsetX = anchorScreenX - opts.scrollX;
  const screenAnchorX = anchorScreenX * fitScale;
  const screenTopY =
    fitScale < 0.9999
      ? bandTop + (trebleTopY - topExtSp * sp) * fitScale
      : trebleTopY - topExtSp * sp;
  const screenBottomY =
    fitScale < 0.9999
      ? bandTop + (bassTopY + sp * 4 + botExtSp * sp) * fitScale
      : bassTopY + sp * 4 + botExtSp * sp;

  return {
    bandTop,
    bandBot,
    availH,
    topExtSp,
    botExtSp,
    rawTopExtSp,
    rawBotExtSp,
    fitScale,
    trebleTopY,
    bassTopY,
    virtWidth,
    virtLeftSafe,
    anchorScreenX,
    headerRightX,
    worldOffsetX,
    screenAnchorX,
    screenTopY,
    screenBottomY,
  };
}

export function computePageFraming(layout: ScoreLayout, opts: RenderOptions): PageFraming {
  const sp = layout.staffSpacePx;
  const topSafe = Math.max(0, opts.topSafePx ?? 58);
  const bottomSafe = Math.max(0, opts.bottomSafePx ?? 100);
  const leftSafe = Math.max(0, opts.leftSafePx ?? 0);
  const rightSafe = Math.max(0, opts.rightSafePx ?? 0);
  const bandTop = topSafe;
  const bandBot = Math.max(bandTop + 80, opts.height - bottomSafe);
  const availH = bandBot - bandTop;
  const showFingerings = opts.showFingerings !== false;

  const marginX = Math.max(14, Math.min(44, opts.width * 0.035));
  const startX = leftSafe + marginX;
  const usableW = Math.max(200, opts.width - leftSafe - rightSafe - marginX * 2);
  const headerW = layout.stickyHeaderWidthPx;

  const buildSystems = (maxW: number): PageSystem[] => {
    const out: PageSystem[] = [];
    let curSys: RenderedMeasure[] = [];
    let curW = headerW;
    let startIdx = 0;
    const pushSys = (ms: RenderedMeasure[], sIdx: number, cw: number) => {
      const ext = computeSystemVerticalExtentsSp(ms, showFingerings);
      out.push({ measures: ms, startIdx: sIdx, contentW: cw, ...ext });
    };
    for (let i = 0; i < layout.measures.length; i++) {
      const m = layout.measures[i];
      if (curSys.length > 0 && curW + m.width > maxW) {
        pushSys(curSys, startIdx, curW);
        curSys = [m];
        curW = headerW + m.width;
        startIdx = i;
      } else {
        curSys.push(m);
        curW += m.width;
      }
    }
    if (curSys.length > 0) pushSys(curSys, startIdx, curW);
    return out;
  };

  let pageScale = 1.0;
  let systems = buildSystems(usableW);
  if (systems.length === 0) {
    return { bandTop, bandBot, availH, pageScale, virtStartX: startX, visibleSystems: [] };
  }

  const curEv = layout.events[opts.currentEventIdx];
  const activeMIdx = curEv ? curEv.measureIdx : 0;
  let activeSysIdx = Math.max(
    0,
    systems.findIndex((s) => s.measures.some((m) => m.idx === activeMIdx))
  );

  const sys0 = systems[activeSysIdx];
  const firstSysH = (sys0.topExtSp + layout.totalHeightSpaces + sys0.botExtSp + 0.6) * sp;
  if (firstSysH > availH || sys0.contentW > usableW) {
    pageScale = Math.max(
      0.55,
      Math.min(1, availH / firstSysH, usableW / Math.max(usableW, sys0.contentW))
    );
    systems = buildSystems(usableW / pageScale);
    activeSysIdx = Math.max(
      0,
      systems.findIndex((s) => s.measures.some((m) => m.idx === activeMIdx))
    );
    const sys0After = systems[activeSysIdx];
    const newFirstSysH = (sys0After.topExtSp + layout.totalHeightSpaces + sys0After.botExtSp + 0.6) * sp;
    if (newFirstSysH * pageScale > availH) {
      pageScale = Math.max(0.55, Math.min(pageScale, availH / newFirstSysH));
    }
  }

  const virtAvailH = availH / pageScale;
  const visibleSystems: PlacedPageSystem[] = [];
  let curY = 0.3 * sp;

  for (let si = activeSysIdx; si < systems.length; si++) {
    const sys = systems[si];
    const trebleTopY = curY + sys.topExtSp * sp;
    const bassTopY = trebleTopY + (4 + layout.grandStaffGapSpaces) * sp;
    const sysBottomY = bassTopY + sp * 4 + sys.botExtSp * sp;

    // Strict no-occlusion break: stop before any system whose bottom extends below the safe band
    if (si > activeSysIdx && sysBottomY > virtAvailH) break;

    visibleSystems.push({
      ...sys,
      sysIdx: si,
      trebleTopY,
      bassTopY,
      sysBottomY,
      screenTopY: bandTop + (trebleTopY - sys.topExtSp * sp) * pageScale,
      screenBottomY: bandTop + sysBottomY * pageScale,
    });
    curY = sysBottomY + sp * 1.4;
  }

  return {
    bandTop,
    bandBot,
    availH,
    pageScale,
    virtStartX: startX / pageScale,
    visibleSystems,
  };
}

/**
 * Render one Retina Canvas2D frame of the score in continuous A4 Ribbon mode OR wrapped A4 Page mode.
 */
export function renderScoreCanvas(
  ctx: CanvasRenderingContext2D,
  score: PianoScore,
  layout: ScoreLayout,
  opts: RenderOptions
): void {
  const pal = getPalette(opts.theme);
  const { width, height, scrollX, currentEventIdx, isFollowing } = opts;
  const sp = layout.staffSpacePx;
  const matchedSet = new Set(opts.matchedPitches);
  const showFingerings = opts.showFingerings !== false;

  ctx.save();
  // Full-bleed background BEFORE clipping so translucent header/dock keep crisp theme backdrop
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, width, height);

  if (opts.viewMode === 'page') {
    renderPageMode(ctx, score, layout, opts, pal, matchedSet, showFingerings);
    ctx.restore();
    return;
  }

  const f = computeRibbonFraming(layout, opts);
  const {
    bandTop,
    availH,
    fitScale,
    trebleTopY,
    bassTopY,
    virtWidth,
    virtLeftSafe,
    anchorScreenX,
    headerRightX,
    worldOffsetX,
  } = f;
  const totalGrandH = layout.totalHeightSpaces * sp;

  ctx.save();
  ctx.beginPath();
  ctx.rect(0, bandTop, width, availH);
  ctx.clip();

  if (fitScale < 0.9999) {
    ctx.translate(0, bandTop);
    ctx.scale(fitScale, fitScale);
  }

  // Soft vertical playhead glow column at anchorScreenX
  const glowHalfW = sp * 2.1;
  const grad = ctx.createLinearGradient(anchorScreenX - glowHalfW, 0, anchorScreenX + glowHalfW, 0);
  grad.addColorStop(0, 'rgba(79,110,247,0)');
  grad.addColorStop(0.5, pal.cursorGlow);
  grad.addColorStop(1, 'rgba(79,110,247,0)');
  ctx.fillStyle = grad;
  ctx.fillRect(anchorScreenX - glowHalfW, trebleTopY - sp * 3.2, glowHalfW * 2, totalGrandH + sp * 6.4);

  // Continuous staff lines across the entire virtual viewport width
  drawStaffLines(ctx, virtLeftSafe, virtWidth, trebleTopY, sp, pal.staffLine);
  drawStaffLines(ctx, virtLeftSafe, virtWidth, bassTopY, sp, pal.staffLine);

  // Draw visible measures (virtualized culling!)
  const minWorldX = -worldOffsetX - sp * 8;
  const maxWorldX = virtWidth - worldOffsetX + sp * 8;
  const div = score.divisions || 48;

  for (let i = 0; i < layout.measures.length; i++) {
    const m = layout.measures[i];
    if (m.x + m.width < minWorldX) continue;
    if (m.x > maxWorldX) break;
    drawMeasureContent(
      ctx,
      m,
      layout.beamGroups.get(i) || [],
      worldOffsetX,
      trebleTopY,
      bassTopY,
      sp,
      layout.grandStaffGapSpaces,
      pal,
      currentEventIdx,
      matchedSet,
      div,
      false,
      showFingerings
    );
  }

  // Final double barline at end of piece
  if (layout.measures.length > 0) {
    const last = layout.measures[layout.measures.length - 1];
    const ex = last.x + last.width + worldOffsetX;
    if (ex > headerRightX && ex < virtWidth + 20) {
      ctx.fillStyle = pal.barline;
      ctx.fillRect(ex + sp * 0.25, trebleTopY, sp * 0.35, bassTopY + sp * 4 - trebleTopY);
    }
  }

  // Crisp cursor playhead line at anchorScreenX
  ctx.save();
  ctx.strokeStyle = isFollowing ? pal.cursorLine : pal.inkDim;
  ctx.globalAlpha = isFollowing ? 0.92 : 0.42;
  ctx.lineWidth = Math.max(1.8, sp * 0.24);
  ctx.beginPath();
  ctx.moveTo(anchorScreenX, trebleTopY - sp * 2.2);
  ctx.lineTo(anchorScreenX, bassTopY + sp * 5.6);
  ctx.stroke();
  ctx.restore();

  // Sticky left grand-staff header (shifted past Dynamic Island via virtLeftSafe)
  const headerFillH = fitScale < 0.9999 ? availH / fitScale : height;
  ctx.save();
  ctx.fillStyle = pal.headerBg;
  ctx.fillRect(0, 0, headerRightX, headerFillH);
  const fade = ctx.createLinearGradient(headerRightX, 0, headerRightX + sp * 1.2, 0);
  fade.addColorStop(0, pal.headerBg);
  fade.addColorStop(1, opts.theme === 'ivory' ? 'rgba(250,248,242,0)' : 'rgba(11,15,26,0)');
  ctx.fillStyle = fade;
  ctx.fillRect(headerRightX, 0, sp * 1.2, headerFillH);

  ctx.strokeStyle = pal.headerBorder;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(headerRightX, trebleTopY - sp * 1.2);
  ctx.lineTo(headerRightX, bassTopY + sp * 5.2);
  ctx.stroke();

  drawStaffLines(ctx, virtLeftSafe + sp * 1.85, headerRightX, trebleTopY, sp, pal.staffLine);
  drawStaffLines(ctx, virtLeftSafe + sp * 1.85, headerRightX, bassTopY, sp, pal.staffLine);

  ctx.strokeStyle = pal.barline;
  ctx.lineWidth = Math.max(1.4, sp * 0.18);
  ctx.beginPath();
  ctx.moveTo(virtLeftSafe + sp * 1.85, trebleTopY);
  ctx.lineTo(virtLeftSafe + sp * 1.85, bassTopY + sp * 4);
  ctx.stroke();

  ctx.save();
  const grandH = bassTopY + sp * 4 - trebleTopY;
  ctx.font = `${grandH}px "Bravura", serif`;
  ctx.fillStyle = pal.ink;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillText(SMUFL.brace, virtLeftSafe + sp * 0.55, bassTopY + sp * 4);
  ctx.restore();

  const visibleM =
    layout.measures.find((m) => m.x + m.width >= scrollX - sp * 4) || layout.measures[0];
  const actKey = visibleM ? visibleM.key : 0;
  const actTime = visibleM ? visibleM.time : ([4, 4] as [number, number]);
  const actClefs = visibleM ? visibleM.clefs : (['G2', 'F4'] as [ClefCode, ClefCode]);

  ctx.font = `${sp * 4}px "Bravura", serif`;
  drawClef(ctx, virtLeftSafe + sp * 2.35, trebleTopY, sp, actClefs[0], pal.ink);
  drawClef(ctx, virtLeftSafe + sp * 2.35, bassTopY, sp, actClefs[1], pal.ink);
  const afterKeyX = drawKeySig(ctx, virtLeftSafe + sp * 5.5, trebleTopY, sp, actKey, actClefs[0], pal.ink);
  drawKeySig(ctx, virtLeftSafe + sp * 5.5, bassTopY, sp, actKey, actClefs[1], pal.ink);
  if (afterKeyX + sp * 1.2 < headerRightX) {
    drawTimeSig(ctx, afterKeyX + sp * 1.25, trebleTopY, sp, actTime[0], actTime[1], pal.ink);
    drawTimeSig(ctx, afterKeyX + sp * 1.25, bassTopY, sp, actTime[0], actTime[1], pal.ink);
  }
  ctx.restore();

  ctx.restore();
  ctx.restore();
}

function renderPageMode(
  ctx: CanvasRenderingContext2D,
  score: PianoScore,
  layout: ScoreLayout,
  opts: RenderOptions,
  pal: ReturnType<typeof getPalette>,
  matchedSet: Set<number>,
  showFingerings: boolean
): void {
  const { width, currentEventIdx } = opts;
  const sp = layout.staffSpacePx;
  const div = score.divisions || 48;
  const headerW = layout.stickyHeaderWidthPx;
  const pf = computePageFraming(layout, opts);
  const startX = pf.virtStartX;

  ctx.save();
  ctx.beginPath();
  ctx.rect(0, pf.bandTop, width, pf.availH);
  ctx.clip();
  ctx.translate(0, pf.bandTop);
  if (pf.pageScale < 0.9999) {
    ctx.scale(pf.pageScale, pf.pageScale);
  }

  for (const sys of pf.visibleSystems) {
    const { trebleTopY, bassTopY, sysIdx: si } = sys;
    const firstM = sys.measures[0];
    // Trim staff lines flush to the final barline of the system (no dangling empty lines!)
    const sysEndX = startX + sys.contentW;
    drawStaffLines(ctx, startX + sp * 1.4, sysEndX, trebleTopY, sp, pal.staffLine);
    drawStaffLines(ctx, startX + sp * 1.4, sysEndX, bassTopY, sp, pal.staffLine);

    ctx.strokeStyle = pal.barline;
    ctx.lineWidth = Math.max(1.4, sp * 0.18);
    ctx.beginPath();
    ctx.moveTo(startX + sp * 1.4, trebleTopY);
    ctx.lineTo(startX + sp * 1.4, bassTopY + sp * 4);
    ctx.stroke();

    ctx.save();
    ctx.font = `${bassTopY + sp * 4 - trebleTopY}px "Bravura", serif`;
    ctx.fillStyle = pal.ink;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(SMUFL.brace, startX + sp * 0.15, bassTopY + sp * 4);
    ctx.restore();

    ctx.font = `${sp * 4}px "Bravura", serif`;
    drawClef(ctx, startX + sp * 1.85, trebleTopY, sp, firstM.clefs[0], pal.ink);
    drawClef(ctx, startX + sp * 1.85, bassTopY, sp, firstM.clefs[1], pal.ink);
    const afterKeyX = drawKeySig(ctx, startX + sp * 4.95, trebleTopY, sp, firstM.key, firstM.clefs[0], pal.ink);
    drawKeySig(ctx, startX + sp * 4.95, bassTopY, sp, firstM.key, firstM.clefs[1], pal.ink);
    if ((si === 0 || firstM.showTime) && afterKeyX + sp * 1.2 < startX + headerW) {
      drawTimeSig(ctx, afterKeyX + sp * 1.25, trebleTopY, sp, firstM.time[0], firstM.time[1], pal.ink);
      drawTimeSig(ctx, afterKeyX + sp * 1.25, bassTopY, sp, firstM.time[0], firstM.time[1], pal.ink);
    }

    let mx = startX + headerW;
    for (let j = 0; j < sys.measures.length; j++) {
      const m = sys.measures[j];
      drawMeasureContent(
        ctx,
        m,
        layout.beamGroups.get(m.idx) || [],
        mx - m.x,
        trebleTopY,
        bassTopY,
        sp,
        layout.grandStaffGapSpaces,
        pal,
        currentEventIdx,
        matchedSet,
        div,
        j === 0,
        showFingerings
      );
      mx += m.width;
    }
  }

  ctx.restore();
}
