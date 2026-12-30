/**
 * Canonical compact score representation shared by corpus builder, engraver, DSP follower, and client importer.
 *
 * Note tuple layout:
 *   [staff, voice, startTick, durTick, midi, step, oct, acc, flags, finger?]
 *   - staff: 1 (treble / RH) | 2 (bass / LH)
 *   - voice: 1..4
 *   - startTick: ticks from start of measure (divisions = 48 per quarter note)
 *   - durTick: duration in ticks (> 0)
 *   - midi: 21..108 (A0..C8)
 *   - step: 0..6 (C, D, E, F, G, A, B)
 *   - oct: scientific octave (C4 = middle C = MIDI 60)
 *   - acc: explicit accidental (-2..2) or null
 *   - flags bitmask:
 *       1   = tieStart
 *       2   = tieStop
 *       4   = grace
 *       8   = staccato
 *       16  = accent
 *       32  = tenuto
 *       64  = fermata
 *       128 = dotted
 *       256 = doubleDotted
 *   - finger (optional): explicit MusicXML fingering (1..5) or null
 */
export type NoteTuple = [
  staff: 1 | 2,
  voice: number,
  startTick: number,
  durTick: number,
  midi: number,
  step: number,
  oct: number,
  acc: number | null,
  flags: number,
  finger?: number | null,
];

/** Rest tuple: [staff, voice, startTick, durTick, flags?] */
export type RestTuple = [staff: 1 | 2, voice: number, startTick: number, durTick: number, flags?: number];

/** Dynamic marking: [startTick, markingString] */
export type DynamicTuple = [startTick: number, mark: string];

export type ClefCode = 'G2' | 'F4' | 'C3' | 'C4' | 'G2va' | 'G2vb' | 'F4vb';

export interface ScoreMeasure {
  n: number;
  key?: number;
  time?: [beats: number, beatType: number];
  clefs?: [ClefCode, ClefCode];
  notes: NoteTuple[];
  rests: RestTuple[];
  dynamics?: DynamicTuple[];
  tempo?: number;
  barline?: 'regular' | 'double' | 'final' | 'repeat-start' | 'repeat-end' | 'repeat-both';
}

export interface PianoScore {
  id: string;
  title: string;
  composer: string;
  workGroup?: string;
  workTitle?: string;
  movementNum?: number;
  movementTitle?: string;
  catalogNum?: string;
  era: string;
  form: string;
  difficulty: number;
  pianoYears: PianoYearsLabel;
  tempoBpm: number;
  divisions: number;
  keyLabel?: string;
  timeLabel?: string;
  durationSec?: number;
  source?: string;
  license?: string;
  measures: ScoreMeasure[];
  isUserImport?: boolean;
}

export type PianoYearsLabel =
  | '1re année'
  | '2e année'
  | '3e année'
  | '4e année'
  | '5–6 ans'
  | '7–8 ans'
  | '9+ ans';

export interface CatalogEntry {
  id: string;
  title: string;
  composer: string;
  workGroup?: string;
  workTitle?: string;
  movementNum?: number;
  movementTitle?: string;
  catalogNum?: string;
  era: string;
  form: string;
  difficulty: number;
  pianoYears: PianoYearsLabel;
  keyLabel: string;
  timeLabel: string;
  tempoBpm: number;
  measures: number;
  noteCount: number;
  durationSec: number;
  source: string;
  search?: string;
  isUserImport?: boolean;
}

export interface WorkGroupInfo {
  id: string;
  title: string;
  composer: string;
  catalogNum?: string;
  era: string;
  movementIds: string[];
}

export interface CatalogResponse {
  version: number;
  generatedAt: string;
  total: number;
  composers: { name: string; count: number; era: string }[];
  eras: { name: string; count: number }[];
  forms: { name: string; count: number }[];
  years: { name: PianoYearsLabel; count: number }[];
  workGroups: Record<string, WorkGroupInfo>;
  scores: CatalogEntry[];
}

export interface ScoreEventNoteRef {
  measureIdx: number;
  noteIdx: number;
  staff: 1 | 2;
  midi: number;
  isTiedContinuation: boolean;
  durTick?: number;
}

export interface ScoreEvent {
  idx: number;
  measureIdx: number;
  measureNum: number;
  tickInMeasure: number;
  absTick: number;
  durationTicks: number;
  expectedSec: number;
  x: number;
  attackPitches: number[];
  attackRh: number[];
  attackLh: number[];
  sustainPitches: number[];
  sustainRh: number[];
  sustainLh: number[];
  noteRefs: ScoreEventNoteRef[];
}

export type HandMode = 'both' | 'rh' | 'lh';
export type FollowMode = 'flow' | 'wait';
export type ReaderTheme = 'night' | 'ivory';
export type ViewMode = 'ribbon' | 'page';
export type IosTopBarMode = 'auto' | 'always' | 'off';

export type TuningTolerance = 'standard' | 'soft' | 'wide';

export interface PianoTuningPoint {
  midi: number;
  cents: number; // deviation in cents vs equal temperament A4=440
  freqHz: number;
}

export interface PianoTuningProfile {
  enabled: boolean;
  a4Hz: number; // 410..472 (default 440)
  globalCents: number; // 1200 * log2(a4Hz / 440)
  tolerance: TuningTolerance;
  points: PianoTuningPoint[];
  calibratedAt: number | null;
}

export interface UserFavoriteRecord {
  scoreId: string;
  isFavorite: boolean;
  isPinned?: boolean;
  pinnedAt?: number | null;
  lastMeasure: number;
  customBpm: number | null;
  practiceCount: number;
  updatedAt: number;
}

export interface UserPreferences {
  pxPerMm: number;
  isCalibrated: boolean;
  deviceProfileId: string;
  zoomFactor: number;
  theme: ReaderTheme;
  viewMode: ViewMode;
  lookAheadAnchor: number; // 0.16..0.38 (fraction from left edge; 0.24 => 76% ahead)
  micSensitivity: number; // 0.4..1.8
  followMode: FollowMode;
  handMode: HandMode;
  showMiniKeyboard: boolean;
  showDetectedNotes: boolean;
  showFingerings: boolean;
  metronomeEnabled: boolean;
  iosTopBarMode: IosTopBarMode;
  pianoTuning: PianoTuningProfile;
}

export const FLAG_TIE_START = 1;
export const FLAG_TIE_STOP = 2;
export const FLAG_GRACE = 4;
export const FLAG_STACCATO = 8;
export const FLAG_ACCENT = 16;
export const FLAG_TENUTO = 32;
export const FLAG_FERMATA = 64;
export const FLAG_DOTTED = 128;
export const FLAG_DOUBLE_DOTTED = 256;

export const PIANO_YEARS_ORDER: PianoYearsLabel[] = [
  '1re année',
  '2e année',
  '3e année',
  '4e année',
  '5–6 ans',
  '7–8 ans',
  '9+ ans',
];

export const DIFFICULTY_LABELS: Record<number, string> = {
  1: 'Initiation',
  2: 'Débutant',
  3: 'Élémentaire',
  4: 'Intermédiaire I',
  5: 'Intermédiaire II',
  6: 'Avancé I',
  7: 'Avancé II',
  8: 'Supérieur',
  9: 'Virtuose',
};
