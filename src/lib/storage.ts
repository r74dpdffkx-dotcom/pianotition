import type {
  FollowMode,
  HandMode,
  IosTopBarMode,
  PianoScore,
  PianoTuningPoint,
  PianoTuningProfile,
  ReaderTheme,
  TuningTolerance,
  UserFavoriteRecord,
  UserPreferences,
  ViewMode,
} from '../types/score';
import { detectDeviceProfile } from './a4Calibration';

const DB_NAME = 'pianotition_db';
const DB_VERSION = 1;
const STORE_USER_SCORES = 'user_scores';
const STORE_FAVORITES = 'user_favorites';
const STORE_PREFS = 'user_preferences';
const PREFS_KEY = 'default';
const LS_PREFS_KEY = 'pianotition_prefs_v1';

const VALID_THEMES: ReaderTheme[] = ['night', 'ivory'];
const VALID_VIEWS: ViewMode[] = ['ribbon', 'page'];
const VALID_FOLLOW: FollowMode[] = ['flow', 'wait'];
const VALID_HANDS: HandMode[] = ['both', 'rh', 'lh'];
const VALID_TOP_BAR: IosTopBarMode[] = ['auto', 'always', 'off'];
const VALID_TOLERANCES: TuningTolerance[] = ['standard', 'soft', 'wide'];

function clampNum(val: unknown, min: number, max: number, fallback: number): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function getDefaultPianoTuning(): PianoTuningProfile {
  return {
    enabled: false,
    a4Hz: 440,
    globalCents: 0,
    tolerance: 'standard',
    points: [],
    calibratedAt: null,
  };
}

function sanitizePianoTuning(raw: unknown, fallback: PianoTuningProfile): PianoTuningProfile {
  if (!raw || typeof raw !== 'object') return fallback;
  const obj = raw as Record<string, unknown>;
  const a4Hz = clampNum(obj.a4Hz, 410, 472, fallback.a4Hz);
  const globalCents = Math.round(1200 * Math.log2(a4Hz / 440) * 10) / 10;
  const tolerance = VALID_TOLERANCES.includes(obj.tolerance as TuningTolerance)
    ? (obj.tolerance as TuningTolerance)
    : fallback.tolerance;
  const points: PianoTuningPoint[] = [];
  if (Array.isArray(obj.points)) {
    for (const item of obj.points.slice(0, 16)) {
      if (!item || typeof item !== 'object') continue;
      const p = item as Record<string, unknown>;
      const midi = Math.round(clampNum(p.midi, 21, 108, -1));
      const cents = clampNum(p.cents, -120, 120, NaN);
      const freqHz = clampNum(p.freqHz, 20, 5000, NaN);
      if (midi >= 21 && midi <= 108 && Number.isFinite(cents) && Number.isFinite(freqHz)) {
        points.push({ midi, cents: Math.round(cents * 10) / 10, freqHz: Math.round(freqHz * 100) / 100 });
      }
    }
    points.sort((a, b) => a.midi - b.midi);
  }
  const calibratedAt =
    typeof obj.calibratedAt === 'number' && Number.isFinite(obj.calibratedAt) ? obj.calibratedAt : null;
  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : fallback.enabled,
    a4Hz: Math.round(a4Hz * 100) / 100,
    globalCents,
    tolerance,
    points,
    calibratedAt,
  };
}

function sanitizePreferences(raw: unknown, fallback: UserPreferences): UserPreferences {
  if (!raw || typeof raw !== 'object') return fallback;
  const obj = raw as Record<string, unknown>;
  return {
    pxPerMm: clampNum(obj.pxPerMm, 2.5, 12, fallback.pxPerMm),
    isCalibrated: typeof obj.isCalibrated === 'boolean' ? obj.isCalibrated : fallback.isCalibrated,
    deviceProfileId:
      typeof obj.deviceProfileId === 'string' && obj.deviceProfileId.length <= 48
        ? obj.deviceProfileId
        : fallback.deviceProfileId,
    zoomFactor: clampNum(obj.zoomFactor, 0.65, 1.65, fallback.zoomFactor),
    theme: VALID_THEMES.includes(obj.theme as ReaderTheme) ? (obj.theme as ReaderTheme) : fallback.theme,
    viewMode: VALID_VIEWS.includes(obj.viewMode as ViewMode) ? (obj.viewMode as ViewMode) : fallback.viewMode,
    lookAheadAnchor: clampNum(obj.lookAheadAnchor, 0.16, 0.38, fallback.lookAheadAnchor),
    micSensitivity: clampNum(obj.micSensitivity, 0.4, 2.0, fallback.micSensitivity),
    followMode: VALID_FOLLOW.includes(obj.followMode as FollowMode)
      ? (obj.followMode as FollowMode)
      : fallback.followMode,
    handMode: VALID_HANDS.includes(obj.handMode as HandMode) ? (obj.handMode as HandMode) : fallback.handMode,
    showMiniKeyboard:
      typeof obj.showMiniKeyboard === 'boolean' ? obj.showMiniKeyboard : fallback.showMiniKeyboard,
    showDetectedNotes:
      typeof obj.showDetectedNotes === 'boolean' ? obj.showDetectedNotes : fallback.showDetectedNotes,
    showFingerings:
      typeof obj.showFingerings === 'boolean' ? obj.showFingerings : fallback.showFingerings,
    metronomeEnabled:
      typeof obj.metronomeEnabled === 'boolean' ? obj.metronomeEnabled : fallback.metronomeEnabled,
    iosTopBarMode: VALID_TOP_BAR.includes(obj.iosTopBarMode as IosTopBarMode)
      ? (obj.iosTopBarMode as IosTopBarMode)
      : fallback.iosTopBarMode,
    pianoTuning: sanitizePianoTuning(obj.pianoTuning, fallback.pianoTuning),
  };
}

export function getDefaultPreferences(): UserPreferences {
  const profile = detectDeviceProfile();
  return {
    pxPerMm: profile.cssPxPerMm,
    isCalibrated: false,
    deviceProfileId: profile.id,
    zoomFactor: 1.0,
    theme: 'night',
    viewMode: 'ribbon',
    lookAheadAnchor: 0.24, // 76% look-ahead visible ahead of cursor
    micSensitivity: 1.0,
    followMode: 'flow',
    handMode: 'both',
    showMiniKeyboard: false,
    showDetectedNotes: true,
    showFingerings: true,
    metronomeEnabled: false,
    iosTopBarMode: 'auto',
    pianoTuning: getDefaultPianoTuning(),
  };
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      dbPromise = null;
      reject(new Error('IndexedDB indisponible'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_USER_SCORES)) {
        db.createObjectStore(STORE_USER_SCORES, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_FAVORITES)) {
        db.createObjectStore(STORE_FAVORITES, { keyPath: 'scoreId' });
      }
      if (!db.objectStoreNames.contains(STORE_PREFS)) {
        db.createObjectStore(STORE_PREFS);
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
    req.onblocked = () => {
      dbPromise = null;
      reject(new Error('Base locale bloquée'));
    };
  });
  return dbPromise;
}

function readLocalPrefsFallback(fallback: UserPreferences): UserPreferences {
  try {
    if (typeof localStorage === 'undefined') return fallback;
    const raw = localStorage.getItem(LS_PREFS_KEY);
    if (!raw) return fallback;
    return sanitizePreferences(JSON.parse(raw), fallback);
  } catch {
    return fallback;
  }
}

function writeLocalPrefsFallback(prefs: UserPreferences): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(LS_PREFS_KEY, JSON.stringify(prefs));
    }
  } catch {
    // Ignore private-browsing quota limits
  }
}

export async function loadPreferences(): Promise<UserPreferences> {
  const fallback = getDefaultPreferences();
  try {
    const db = await openDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(STORE_PREFS, 'readonly');
      const req = tx.objectStore(STORE_PREFS).get(PREFS_KEY);
      req.onsuccess = () => {
        if (req.result && typeof req.result === 'object') {
          resolve(sanitizePreferences(req.result, fallback));
        } else {
          resolve(readLocalPrefsFallback(fallback));
        }
      };
      req.onerror = () => resolve(readLocalPrefsFallback(fallback));
    });
  } catch {
    return readLocalPrefsFallback(fallback);
  }
}

export async function savePreferences(prefs: UserPreferences): Promise<void> {
  const clean = sanitizePreferences(prefs, getDefaultPreferences());
  writeLocalPrefsFallback(clean);
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_PREFS, 'readwrite');
      tx.objectStore(STORE_PREFS).put(clean, PREFS_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // LocalStorage fallback already written
  }
}

export async function loadAllUserScores(): Promise<PianoScore[]> {
  try {
    const db = await openDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(STORE_USER_SCORES, 'readonly');
      const req = tx.objectStore(STORE_USER_SCORES).getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
  }
}

export async function saveUserScore(score: PianoScore): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_USER_SCORES, 'readwrite');
    tx.objectStore(STORE_USER_SCORES).put({ ...score, isUserImport: true });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function getUserScore(id: string): Promise<PianoScore | null> {
  try {
    const db = await openDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(STORE_USER_SCORES, 'readonly');
      const req = tx.objectStore(STORE_USER_SCORES).get(id);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function deleteUserScore(id: string): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_USER_SCORES, 'readwrite');
    tx.objectStore(STORE_USER_SCORES).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function loadAllFavorites(): Promise<Record<string, UserFavoriteRecord>> {
  try {
    const db = await openDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(STORE_FAVORITES, 'readonly');
      const req = tx.objectStore(STORE_FAVORITES).getAll();
      req.onsuccess = () => {
        const map: Record<string, UserFavoriteRecord> = Object.create(null);
        if (Array.isArray(req.result)) {
          for (const rec of req.result as UserFavoriteRecord[]) {
            if (rec && typeof rec.scoreId === 'string') {
              map[rec.scoreId] = rec;
            }
          }
        }
        resolve(map);
      };
      req.onerror = () => resolve(Object.create(null));
    });
  } catch {
    return Object.create(null);
  }
}

export async function saveFavorite(rec: UserFavoriteRecord): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_FAVORITES, 'readwrite');
      tx.objectStore(STORE_FAVORITES).put(rec);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Non-fatal
  }
}
