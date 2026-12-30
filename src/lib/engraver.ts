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
  type RestTuple,
  type ScoreEvent,
  type ScoreEventNoteRef,
  type ScoreMeasure,
} from '../types/score';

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
      measureAccState.set(key, explicitAcc);
      return explicitAcc;
    }
    return null;
  }
  if (actualAlter !== activeAlter) {
    measureAccState.set(key, actualAlter);
    return actualAlter;
  }
  return null;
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
  flags: number;
  stemDir: 1 | -1; // -1 = up, +1 = down
  isChordLeader: boolean;
  chordGroupId: number;
  eventIdx: number;
}

export interface RenderedRest {
  staff: 1 | 2;
  voice: number;
  tick: number;
  durTick: number;
  x: number;
}

export interface RenderedMeasure {
  idx: number;
  n: number;
  x: number;
  width: number;
  key: number;
  time: [number, number];
  clefs: [ClefCode, ClefCode];
  showKey: boolean;
  showTime: boolean;
  notes: RenderedNote[];
  rests: RenderedRest[];
  dynamics: [number, string][];
}

export interface BeamGroup {
  staff: 1 | 2;
  voice: number;
  stemDir: 1 | -1;
  measureIdx: number;
  noteIndices: number[]; // indices in RenderedMeasure.notes
  beamCount: number; // 1 = 8th, 2 = 16th, 3 = 32nd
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
 * Compute full geometric layout for a PianoScore at a given staffSpacePx (A4 1:1 scaling).
 * Pure function — runs cleanly in Node tests without a browser canvas!
 */
export function computeScoreLayout(score: PianoScore, staffSpacePx: number): ScoreLayout {
  const sp = Math.max(3.5, staffSpacePx);
  const div = score.divisions || 48;
  const grandStaffGapSpaces = 5.4; // classic spacious piano grand-staff gap (~9.5 mm on A4)

  const initialKey = score.measures[0]?.key ?? 0;
  const initialAccCount = Math.abs(initialKey);
  const stickyHeaderWidthPx = sp * (7.2 + initialAccCount * 0.92 + 2.4);

  let curX = sp * 1.4;
  let curKey = initialKey;
  let curTime: [number, number] = score.measures[0]?.time || [4, 4];
  let curClefs: [ClefCode, ClefCode] = score.measures[0]?.clefs || ['G2', 'F4'];
  let curBpm = score.tempoBpm || 96;
  let absTick = 0;
  let absSec = 0;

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
    const leftPadSp = 1.5 + (showKey ? Math.abs(curKey) * 0.85 + 0.8 : 0) + (showTime ? 2.4 : 0);

    // Collect all unique tick positions in this measure (notes + rests)
    const tickSet = new Set<number>();
    for (const n of m.notes) tickSet.add(Math.max(0, Math.min(mLenTicks, n[2])));
    for (const r of m.rests) tickSet.add(Math.max(0, Math.min(mLenTicks, r[2])));
    if (tickSet.size === 0) tickSet.add(0);
    const sortedTicks = Array.from(tickSet).sort((a, b) => a - b);

    // Nonlinear proportional spacing (d^0.58)
    const tickToLocalX = new Map<number, number>();
    let lx = leftPadSp * sp;
    for (let ti = 0; ti < sortedTicks.length; ti++) {
      const tk = sortedTicks[ti];
      tickToLocalX.set(tk, lx);
      const nextTk = ti + 1 < sortedTicks.length ? sortedTicks[ti + 1] : mLenTicks;
      const dt = Math.max(div / 8, nextTk - tk);
      const quarterFrac = dt / div;
      const spaceSp = Math.max(1.55, Math.min(6.4, 2.55 * Math.pow(quarterFrac, 0.58)));
      lx += spaceSp * sp;
    }

    const mWidth = Math.max(sp * 8.5, lx + sp * 1.3);
    const mX = curX;
    curX += mWidth;

    const measureAccState = new Map<string, number>();
    const rNotes: RenderedNote[] = [];
    const noteGroups = new Map<string, number[]>(); // staff:voice:tick -> indices in rNotes

    // Group non-grace attack ticks for ScoreEvent building
    const onsetTickMap = new Map<number, { nIdx: number; note: NoteTuple }[]>();

    for (let ni = 0; ni < m.notes.length; ni++) {
      const nt = m.notes[ni];
      const [staff, voice, startTick, durTick, midi, step, oct, , flags] = nt;
      const clampedTick = Math.max(0, Math.min(mLenTicks, startTick));
      const clef = staff === 1 ? curClefs[0] : curClefs[1];
      const sPos = diatonicStepToStaffPos(step, oct, clef);
      const accToDraw = inferAccidentalToDraw(nt, measureAccState, curKey);
      const noteX = mX + (tickToLocalX.get(clampedTick) ?? leftPadSp * sp);

      const gKey = `${staff}:${voice}:${clampedTick}`;
      const gIdx = noteGroups.get(gKey)?.length ?? 0;
      const idxInMeasure = rNotes.length;

      const rNote: RenderedNote = {
        measureIdx: mi,
        noteIdx: ni,
        staff,
        voice,
        tick: clampedTick,
        durTick,
        midi,
        x: noteX,
        headOffsetX: 0,
        staffPos: sPos,
        accToDraw,
        accOffsetX: 0,
        flags,
        stemDir: sPos <= 2 ? 1 : -1,
        isChordLeader: gIdx === 0,
        chordGroupId: 0,
        eventIdx: -1,
      };
      rNotes.push(rNote);

      const arr = noteGroups.get(gKey);
      if (arr) arr.push(idxInMeasure);
      else noteGroups.set(gKey, [idxInMeasure]);

      if (!(flags & FLAG_GRACE)) {
        const list = onsetTickMap.get(clampedTick);
        if (list) list.push({ nIdx: idxInMeasure, note: nt });
        else onsetTickMap.set(clampedTick, [{ nIdx: idxInMeasure, note: nt }]);
      }
    }

    // Resolve chord stem directions, seconds offsets, and accidental column offsets
    let nextGid = 1;
    for (const [, indices] of noteGroups) {
      const gid = nextGid++;
      // Sort top-to-bottom (ascending staffPos)
      indices.sort((a, b) => rNotes[a].staffPos - rNotes[b].staffPos);
      // Determine chord stem direction: multi-voice forces v1 up, v2 down
      const v = rNotes[indices[0]].voice;
      let stemDir: 1 | -1;
      if (v === 1 && indices.some((idx) => noteGroups.has(`${rNotes[idx].staff}:2:${rNotes[idx].tick}`))) {
        stemDir = -1;
      } else if (v === 2) {
        stemDir = 1;
      } else {
        const minP = rNotes[indices[0]].staffPos;
        const maxP = rNotes[indices[indices.length - 1]].staffPos;
        const distTop = Math.abs(minP - 2);
        const distBot = Math.abs(maxP - 2);
        stemDir = distTop >= distBot ? 1 : -1;
      }
      // Offset noteheads forming a 2nd (distance 0.5 staff space)
      let prevPos = -999;
      let prevOff = 0;
      for (const idx of indices) {
        const rn = rNotes[idx];
        rn.stemDir = stemDir;
        rn.chordGroupId = gid;
        if (Math.abs(rn.staffPos - prevPos) <= 0.55 && prevOff === 0) {
          rn.headOffsetX = stemDir === -1 ? sp * 1.12 : -sp * 1.12;
          prevOff = rn.headOffsetX;
        } else {
          prevOff = 0;
        }
        prevPos = rn.staffPos;
      }

      // Stagger accidentals to avoid overlap
      let accCol = 0;
      for (const idx of indices) {
        const rn = rNotes[idx];
        if (rn.accToDraw !== null) {
          rn.accOffsetX = -sp * (1.28 + accCol * 0.96);
          accCol = (accCol + 1) % 3;
        }
      }
    }

    // Build beam groups per staff+voice within each beat
    const beatTicks = curTime[1] === 8 && curTime[0] % 3 === 0 ? div * 1.5 : div;
    const mBeams: BeamGroup[] = [];
    const byStaffVoiceBeat = new Map<string, number[]>();
    const leaderIndices = new Set<number>();
    for (const [, indices] of noteGroups) {
      if (indices.length > 0) leaderIndices.add(indices[0]);
    }
    for (let i = 0; i < rNotes.length; i++) {
      const rn = rNotes[i];
      if (!leaderIndices.has(i)) continue;
      if (rn.flags & FLAG_GRACE) continue;
      if (rn.durTick >= div) continue; // only 8ths or shorter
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
      // Shared stem direction for beam group
      const avgPos = idxs.reduce((s, k) => s + rNotes[k].staffPos, 0) / idxs.length;
      const sd: 1 | -1 = first.voice === 2 ? 1 : avgPos <= 2 ? 1 : -1;
      // Propagate stemDir to whole chords in this beam group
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

    // Build rests
    const rRests: RenderedRest[] = [];
    for (const r of m.rests) {
      const clampedT = Math.max(0, Math.min(mLenTicks, r[2]));
      rRests.push({
        staff: r[0],
        voice: r[1],
        tick: clampedT,
        durTick: r[3],
        x: mX + (tickToLocalX.get(clampedT) ?? leftPadSp * sp),
      });
    }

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
          x: mX + (tickToLocalX.get(tk) ?? leftPadSp * sp),
          attackPitches: Array.from(atkAll),
          attackRh: Array.from(atkRh),
          attackLh: Array.from(atkLh),
          sustainPitches: Array.from(susAll),
          sustainRh: Array.from(susRh),
          sustainLh: Array.from(susLh),
          noteRefs: refs,
        });
      }
      absSec += evDurTicks * secPerTick;
    }

    absTick += mLenTicks;

    renderedMeasures.push({
      idx: mi,
      n: m.n,
      x: mX,
      width: mWidth,
      key: curKey,
      time: [curTime[0], curTime[1]],
      clefs: [curClefs[0], curClefs[1]],
      showKey,
      showTime,
      notes: rNotes,
      rests: rRests,
      dynamics: m.dynamics || [],
    });
  }

  // Smooth expectedSec on last event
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
  topSafePx?: number;
  bottomSafePx?: number;
  leftSafePx?: number;
  rightSafePx?: number;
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
      inkDim: '#737685',
      inkPlayed: '#94A3B8',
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
  color: string
) {
  ctx.strokeStyle = color;
  ctx.lineWidth = Math.max(1, sp * 0.14);
  const hw = sp * 0.88;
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
    // F clef anchor is on 4th line from bottom = 2nd line from top (y = staffTopY + 1 * sp)
    ctx.fillText(SMUFL.fClef, x, staffTopY + sp * 1.0);
  } else {
    // G clef anchor is on G4 line = 4th line from top (y = staffTopY + 3 * sp)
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
    cur += sp * 0.92;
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
  pal: ReturnType<typeof getPalette>,
  currentEventIdx: number,
  matchedSet: Set<number>,
  div: number,
  isFirstMeasureInSystem: boolean
) {
  const x0 = m.x + offsetX;
  const x1 = x0 + m.width;

  // Measure number
  ctx.save();
  ctx.font = `500 ${Math.max(10, sp * 1.48)}px "Inter", system-ui, sans-serif`;
  ctx.fillStyle = pal.measureNum;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillText(String(m.n), x0 + sp * 0.35, trebleTopY - sp * 1.35);
  ctx.restore();

  // Mid-score key or time change
  ctx.font = `${sp * 4}px "Bravura", serif`;
  let attrX = x0 + sp * 0.65;
  if (m.showKey && !isFirstMeasureInSystem) {
    drawKeySig(ctx, attrX, trebleTopY, sp, m.key, m.clefs[0], pal.ink);
    attrX = drawKeySig(ctx, attrX, bassTopY, sp, m.key, m.clefs[1], pal.ink);
    attrX += sp * 0.55;
  }
  if (m.showTime && !isFirstMeasureInSystem) {
    drawTimeSig(ctx, attrX + sp * 0.9, trebleTopY, sp, m.time[0], m.time[1], pal.ink);
    drawTimeSig(ctx, attrX + sp * 0.9, bassTopY, sp, m.time[0], m.time[1], pal.ink);
  }

  // Track which note indices belong to a beam group
  const beamedIdx = new Set<number>();
  for (const bg of beams) {
    for (const ni of bg.noteIndices) beamedIdx.add(ni);
  }

  // Group notes by chordGroupId so stems span full chord
  const chordBounds = new Map<number, { minPos: number; maxPos: number; x: number; staff: 1 | 2; stemDir: 1 | -1; durTick: number; flags: number }>();
  for (const rn of m.notes) {
    const existing = chordBounds.get(rn.chordGroupId);
    if (!existing) {
      chordBounds.set(rn.chordGroupId, {
        minPos: rn.staffPos,
        maxPos: rn.staffPos,
        x: rn.x + offsetX,
        staff: rn.staff,
        stemDir: rn.stemDir,
        durTick: rn.durTick,
        flags: rn.flags,
      });
    } else {
      existing.minPos = Math.min(existing.minPos, rn.staffPos);
      existing.maxPos = Math.max(existing.maxPos, rn.staffPos);
    }
  }

  // 1. Draw ledger lines & noteheads & accidentals & dots
  ctx.font = `${sp * 4}px "Bravura", serif`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';

  for (let ni = 0; ni < m.notes.length; ni++) {
    const rn = m.notes[ni];
    const staffTop = rn.staff === 1 ? trebleTopY : bassTopY;
    const ny = staffTop + rn.staffPos * sp;
    const nx = rn.x + offsetX + rn.headOffsetX;
    const isGrace = Boolean(rn.flags & FLAG_GRACE);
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

    // Augmentation dots
    if (rn.flags & (FLAG_DOTTED | FLAG_DOUBLE_DOTTED)) {
      const dotPos = Math.round(rn.staffPos * 2) % 2 === 0 ? rn.staffPos - 0.5 : rn.staffPos;
      const dy = staffTop + dotPos * sp;
      ctx.fillText(SMUFL.augDot, nx + sp * 1.48, dy);
      if (rn.flags & FLAG_DOUBLE_DOTTED) {
        ctx.fillText(SMUFL.augDot, nx + sp * 2.02, dy);
      }
    }

    // Articulations
    if (rn.flags & FLAG_STACCATO) {
      const artY = staffTop + (rn.stemDir === -1 ? rn.staffPos + 1.0 : rn.staffPos - 1.0) * sp;
      ctx.fillText(rn.stemDir === -1 ? SMUFL.staccatoBelow : SMUFL.staccatoAbove, nx + sp * 0.25, artY);
    }
    if (rn.flags & FLAG_ACCENT) {
      const artY = staffTop + (rn.stemDir === -1 ? rn.staffPos + 1.45 : rn.staffPos - 1.45) * sp;
      ctx.fillText(rn.stemDir === -1 ? SMUFL.accentBelow : SMUFL.accentAbove, nx, artY);
    }
    if (rn.flags & FLAG_TENUTO) {
      const artY = staffTop + (rn.stemDir === -1 ? rn.staffPos + 1.1 : rn.staffPos - 1.1) * sp;
      ctx.fillText(rn.stemDir === -1 ? SMUFL.tenutoBelow : SMUFL.tenutoAbove, nx, artY);
    }
    if (rn.flags & FLAG_FERMATA) {
      const artY = staffTop + Math.min(-0.8, rn.staffPos - 1.8) * sp;
      ctx.fillText(SMUFL.fermataAbove, nx, artY);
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

  // 2. Draw non-beamed stems and flags
  const stemLw = Math.max(1.0, sp * 0.12);
  const headW = sp * 1.12;
  const beamedChordIds = new Set<number>();
  for (const bg of beams) {
    for (const ni of bg.noteIndices) {
      beamedChordIds.add(m.notes[ni].chordGroupId);
    }
  }

  for (const [gid, cb] of chordBounds) {
    if (cb.durTick >= div * 3.5) continue; // whole note has no stem
    if (beamedChordIds.has(gid)) continue;
    const isGrace = Boolean(cb.flags & FLAG_GRACE);
    const staffTop = cb.staff === 1 ? trebleTopY : bassTopY;
    const up = cb.stemDir === -1;
    const sx = up ? cb.x + headW * (isGrace ? 0.68 : 1.0) : cb.x + 0.04 * sp;
    const stemLen = sp * (isGrace ? 2.4 : 3.35);
    const yStart = staffTop + (up ? cb.maxPos : cb.minPos) * sp;
    const yEnd = staffTop + (up ? cb.minPos * sp - stemLen : cb.maxPos * sp + stemLen);
    // Find event state of chord leader
    const leader = m.notes.find((n) => n.chordGroupId === gid);
    let color = pal.ink;
    if (leader && leader.eventIdx >= 0) {
      if (leader.eventIdx === currentEventIdx) color = pal.activeNote;
      else if (leader.eventIdx < currentEventIdx) color = pal.inkPlayed;
    }

    ctx.strokeStyle = color;
    ctx.lineWidth = stemLw * (isGrace ? 0.78 : 1.0);
    ctx.beginPath();
    ctx.moveTo(sx, yStart);
    ctx.lineTo(sx, yEnd);
    ctx.stroke();

    // Flag if shorter than quarter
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

  // 3. Draw beamed groups with clean sloped beams
  for (const bg of beams) {
    const up = bg.stemDir === -1;
    const staffTop = bg.staff === 1 ? trebleTopY : bassTopY;
    const pts = bg.noteIndices.map((ni) => {
      const rn = m.notes[ni];
      const cb = chordBounds.get(rn.chordGroupId)!;
      const sx = up ? cb.x + headW : cb.x + 0.04 * sp;
      const baseY = staffTop + (up ? cb.minPos : cb.maxPos) * sp;
      const anchorY = staffTop + (up ? cb.maxPos : cb.minPos) * sp;
      return { sx, baseY, anchorY, durTick: rn.durTick, eventIdx: rn.eventIdx };
    });
    const first = pts[0];
    const last = pts[pts.length - 1];
    const rawSlope = (last.baseY - first.baseY) / Math.max(sp * 2, last.sx - first.sx);
    const slope = Math.max(-0.24, Math.min(0.24, rawSlope));
    const stemLen = sp * 3.35;
    let y0 = first.baseY + (up ? -stemLen : stemLen);
    // Ensure beam clears every inner notehead by >= 2.2 spaces
    for (const p of pts) {
      const lineY = y0 + slope * (p.sx - first.sx);
      if (up && lineY > p.baseY - sp * 2.2) y0 -= lineY - (p.baseY - sp * 2.2);
      if (!up && lineY < p.baseY + sp * 2.2) y0 += p.baseY + sp * 2.2 - lineY;
    }

    const played = pts.every((p) => p.eventIdx >= 0 && p.eventIdx < currentEventIdx);
    const bColor = played ? pal.inkPlayed : pal.ink;

    // Draw stems
    ctx.strokeStyle = bColor;
    ctx.lineWidth = stemLw;
    ctx.beginPath();
    for (const p of pts) {
      const tipY = y0 + slope * (p.sx - first.sx);
      ctx.moveTo(p.sx, p.anchorY);
      ctx.lineTo(p.sx, tipY);
    }
    ctx.stroke();

    // Draw beam polygon(s)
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
  }

  // 4. Draw rests
  ctx.fillStyle = pal.inkDim;
  ctx.font = `${sp * 4}px "Bravura", serif`;
  for (const r of m.rests) {
    const staffTop = r.staff === 1 ? trebleTopY : bassTopY;
    let rg: string = SMUFL.restQuarter;
    let yPos = 2.0;
    if (r.durTick >= div * 3.5) {
      rg = SMUFL.restWhole;
      yPos = 1.0;
    } else if (r.durTick >= div * 1.75) {
      rg = SMUFL.restHalf;
      yPos = 2.0;
    } else if (r.durTick >= div * 0.75) {
      rg = SMUFL.restQuarter;
      yPos = 2.0;
    } else if (r.durTick >= div * 0.37) {
      rg = SMUFL.rest8;
      yPos = 2.0;
    } else if (r.durTick >= div * 0.18) {
      rg = SMUFL.rest16;
      yPos = 2.0;
    } else {
      rg = SMUFL.rest32;
      yPos = 2.0;
    }
    ctx.fillText(rg, r.x + offsetX, staffTop + yPos * sp);
  }

  // 5. Draw dynamics between staves
  if (m.dynamics.length > 0) {
    const dynY = trebleTopY + sp * (4 + grandStaffGapSpacesApprox(sp) * 0.55);
    ctx.save();
    ctx.fillStyle = pal.text;
    ctx.font = `italic 700 ${Math.max(12, sp * 1.95)}px Georgia, serif`;
    ctx.textAlign = 'center';
    for (const [tk, mk] of m.dynamics) {
      const dx = x0 + sp * 2.2 + (tk / Math.max(1, div * 4)) * (m.width - sp * 3.0);
      ctx.fillText(mk, dx, dynY);
    }
    ctx.restore();
  }

  // 6. Barline at right edge of measure
  ctx.strokeStyle = pal.barline;
  ctx.lineWidth = Math.max(1.0, sp * 0.14);
  ctx.beginPath();
  ctx.moveTo(x1, trebleTopY);
  ctx.lineTo(x1, bassTopY + sp * 4);
  ctx.stroke();
}

function grandStaffGapSpacesApprox(_sp: number): number {
  return 5.4;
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
  const { width, height, scrollX, anchorRatio, currentEventIdx, isFollowing } = opts;
  const sp = layout.staffSpacePx;
  const matchedSet = new Set(opts.matchedPitches);

  ctx.save();
  ctx.fillStyle = pal.bg;
  ctx.fillRect(0, 0, width, height);

  if (opts.viewMode === 'page') {
    renderPageMode(ctx, score, layout, opts, pal, matchedSet);
    ctx.restore();
    return;
  }

  // Center the grand staff vertically inside the unobstructed [topSafePx, height - bottomSafePx] band
  const totalGrandH = layout.totalHeightSpaces * sp;
  const topSafe = opts.topSafePx ?? 58;
  const bottomSafe = opts.bottomSafePx ?? 122;
  const leftSafe = Math.max(0, opts.leftSafePx ?? 0);
  const freeBandH = Math.max(totalGrandH, height - topSafe - bottomSafe);
  const trebleTopY = Math.max(topSafe + 4, topSafe + (freeBandH - totalGrandH) * 0.46);
  const bassTopY = trebleTopY + (4 + layout.grandStaffGapSpaces) * sp;
  const anchorScreenX = getEffectiveAnchorX(width, anchorRatio, layout, leftSafe);
  const headerW = layout.stickyHeaderWidthPx;
  const headerRightX = leftSafe + headerW;
  const worldOffsetX = anchorScreenX - scrollX;

  // Soft vertical playhead glow column at anchorScreenX
  const glowHalfW = sp * 2.1;
  const grad = ctx.createLinearGradient(anchorScreenX - glowHalfW, 0, anchorScreenX + glowHalfW, 0);
  grad.addColorStop(0, 'rgba(79,110,247,0)');
  grad.addColorStop(0.5, pal.cursorGlow);
  grad.addColorStop(1, 'rgba(79,110,247,0)');
  ctx.fillStyle = grad;
  ctx.fillRect(anchorScreenX - glowHalfW, trebleTopY - sp * 3.2, glowHalfW * 2, totalGrandH + sp * 6.4);

  // Continuous staff lines across the entire viewport width
  drawStaffLines(ctx, leftSafe, width, trebleTopY, sp, pal.staffLine);
  drawStaffLines(ctx, leftSafe, width, bassTopY, sp, pal.staffLine);

  // Draw visible measures (virtualized culling!)
  const minWorldX = -worldOffsetX - sp * 6;
  const maxWorldX = width - worldOffsetX + sp * 6;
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
      pal,
      currentEventIdx,
      matchedSet,
      div,
      false
    );
  }

  // Final double barline at end of piece
  if (layout.measures.length > 0) {
    const last = layout.measures[layout.measures.length - 1];
    const ex = last.x + last.width + worldOffsetX;
    if (ex > headerRightX && ex < width + 20) {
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

  // Sticky left grand-staff header (shifted past Dynamic Island via leftSafe)
  ctx.save();
  ctx.fillStyle = pal.headerBg;
  ctx.fillRect(0, 0, headerRightX, height);
  // Subtle fade separator right of sticky header
  const fade = ctx.createLinearGradient(headerRightX, 0, headerRightX + sp * 1.2, 0);
  fade.addColorStop(0, pal.headerBg);
  fade.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = fade;
  ctx.fillRect(headerRightX, 0, sp * 1.2, height);

  ctx.strokeStyle = pal.headerBorder;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(headerRightX, trebleTopY - sp * 1.2);
  ctx.lineTo(headerRightX, bassTopY + sp * 5.2);
  ctx.stroke();

  // Redraw clean staff lines inside header
  drawStaffLines(ctx, leftSafe + sp * 1.85, headerRightX, trebleTopY, sp, pal.staffLine);
  drawStaffLines(ctx, leftSafe + sp * 1.85, headerRightX, bassTopY, sp, pal.staffLine);

  // Left connecting vertical barline
  ctx.strokeStyle = pal.barline;
  ctx.lineWidth = Math.max(1.4, sp * 0.18);
  ctx.beginPath();
  ctx.moveTo(leftSafe + sp * 1.85, trebleTopY);
  ctx.lineTo(leftSafe + sp * 1.85, bassTopY + sp * 4);
  ctx.stroke();

  // Grand staff piano brace (SMuFL E000 scaled to grand staff height)
  ctx.save();
  const grandH = bassTopY + sp * 4 - trebleTopY;
  ctx.font = `${grandH}px "Bravura", serif`;
  ctx.fillStyle = pal.ink;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillText(SMUFL.brace, leftSafe + sp * 0.55, bassTopY + sp * 4);
  ctx.restore();

  // Find active key/time/clef at current scroll position
  const visibleM =
    layout.measures.find((m) => m.x + m.width >= scrollX - sp * 4) || layout.measures[0];
  const actKey = visibleM ? visibleM.key : 0;
  const actTime = visibleM ? visibleM.time : ([4, 4] as [number, number]);
  const actClefs = visibleM ? visibleM.clefs : (['G2', 'F4'] as [ClefCode, ClefCode]);

  ctx.font = `${sp * 4}px "Bravura", serif`;
  drawClef(ctx, leftSafe + sp * 2.35, trebleTopY, sp, actClefs[0], pal.ink);
  drawClef(ctx, leftSafe + sp * 2.35, bassTopY, sp, actClefs[1], pal.ink);
  const afterKeyX = drawKeySig(ctx, leftSafe + sp * 5.5, trebleTopY, sp, actKey, actClefs[0], pal.ink);
  drawKeySig(ctx, leftSafe + sp * 5.5, bassTopY, sp, actKey, actClefs[1], pal.ink);
  if (afterKeyX + sp * 1.2 < headerRightX) {
    drawTimeSig(ctx, afterKeyX + sp * 1.25, trebleTopY, sp, actTime[0], actTime[1], pal.ink);
    drawTimeSig(ctx, afterKeyX + sp * 1.25, bassTopY, sp, actTime[0], actTime[1], pal.ink);
  }
  ctx.restore();

  ctx.restore();
}

function renderPageMode(
  ctx: CanvasRenderingContext2D,
  score: PianoScore,
  layout: ScoreLayout,
  opts: RenderOptions,
  pal: ReturnType<typeof getPalette>,
  matchedSet: Set<number>
): void {
  const { width, height, currentEventIdx } = opts;
  const sp = layout.staffSpacePx;
  const div = score.divisions || 48;
  const topSafe = opts.topSafePx ?? 58;
  const bottomSafe = opts.bottomSafePx ?? 100;
  const leftSafe = Math.max(0, opts.leftSafePx ?? 0);
  const rightSafe = Math.max(0, opts.rightSafePx ?? 0);
  const marginX = Math.max(14, Math.min(44, width * 0.035));
  const startX = leftSafe + marginX;
  const usableW = Math.max(200, width - leftSafe - rightSafe - marginX * 2);
  const headerW = layout.stickyHeaderWidthPx;
  const systemSpacing = (layout.totalHeightSpaces + 7.0) * sp;

  // Group measures into systems fitting usableW
  const systems: { measures: RenderedMeasure[]; startIdx: number }[] = [];
  let curSys: RenderedMeasure[] = [];
  let curW = headerW;
  let startIdx = 0;
  for (let i = 0; i < layout.measures.length; i++) {
    const m = layout.measures[i];
    if (curSys.length > 0 && curW + m.width > usableW) {
      systems.push({ measures: curSys, startIdx });
      curSys = [m];
      curW = headerW + m.width;
      startIdx = i;
    } else {
      curSys.push(m);
      curW += m.width;
    }
  }
  if (curSys.length > 0) systems.push({ measures: curSys, startIdx });

  // Find active system containing currentEventIdx
  const curEv = layout.events[currentEventIdx];
  const activeMIdx = curEv ? curEv.measureIdx : 0;
  const activeSysIdx = Math.max(
    0,
    systems.findIndex((s) => s.measures.some((m) => m.idx === activeMIdx))
  );
  const availH = Math.max(layout.totalHeightSpaces * sp, height - topSafe - bottomSafe);
  const visibleSystemsCount = Math.max(1, Math.floor(availH / systemSpacing));
  const firstSys = Math.max(0, Math.min(Math.max(0, systems.length - visibleSystemsCount), activeSysIdx));

  for (let si = firstSys; si < Math.min(systems.length, firstSys + visibleSystemsCount + 1); si++) {
    const sys = systems[si];
    const row = si - firstSys;
    const trebleTopY = topSafe + 16 + row * systemSpacing;
    const bassTopY = trebleTopY + (4 + layout.grandStaffGapSpaces) * sp;
    if (trebleTopY > height - bottomSafe + sp) break;

    const firstM = sys.measures[0];
    const sysEndX = startX + usableW;
    drawStaffLines(ctx, startX + sp * 1.4, sysEndX, trebleTopY, sp, pal.staffLine);
    drawStaffLines(ctx, startX + sp * 1.4, sysEndX, bassTopY, sp, pal.staffLine);

    // Brace + clefs + key
    ctx.save();
    ctx.font = `${bassTopY + sp * 4 - trebleTopY}px "Bravura", serif`;
    ctx.fillStyle = pal.ink;
    ctx.fillText(SMUFL.brace, startX + sp * 0.15, bassTopY + sp * 4);
    ctx.restore();

    ctx.font = `${sp * 4}px "Bravura", serif`;
    drawClef(ctx, startX + sp * 1.85, trebleTopY, sp, firstM.clefs[0], pal.ink);
    drawClef(ctx, startX + sp * 1.85, bassTopY, sp, firstM.clefs[1], pal.ink);
    drawKeySig(ctx, startX + sp * 4.8, trebleTopY, sp, firstM.key, firstM.clefs[0], pal.ink);
    drawKeySig(ctx, startX + sp * 4.8, bassTopY, sp, firstM.key, firstM.clefs[1], pal.ink);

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
        pal,
        currentEventIdx,
        matchedSet,
        div,
        j === 0
      );
      mx += m.width;
    }
  }
}
