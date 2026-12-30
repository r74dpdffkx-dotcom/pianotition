import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import CalibrationModal from './components/CalibrationModal';
import ImportModal from './components/ImportModal';
import InstallModal from './components/InstallModal';
import LibraryView from './components/LibraryView';
import PianoTuningModal from './components/PianoTuningModal';
import ScoreReaderView from './components/ScoreReaderView';
import { applyIosTopBarClass } from './lib/iosPwa';
import { fetchCatalog, fetchScoreById } from './lib/scoreRepository';
import {
  deleteUserScore,
  getDefaultPreferences,
  getUserScore,
  loadAllFavorites,
  loadAllUserScores,
  loadPreferences,
  saveFavorite,
  savePreferences,
  saveUserScore,
} from './lib/storage';
import type {
  CatalogEntry,
  CatalogResponse,
  PianoScore,
  UserFavoriteRecord,
  UserPreferences,
} from './types/score';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
}

function scoreToCatalogEntry(sc: PianoScore): CatalogEntry {
  const noteCount = sc.measures.reduce((sum, m) => sum + m.notes.length, 0);
  return {
    id: sc.id,
    title: sc.title,
    composer: sc.composer,
    catalogNum: sc.catalogNum || '',
    era: sc.era,
    form: sc.form,
    difficulty: sc.difficulty,
    pianoYears: sc.pianoYears,
    keyLabel: sc.keyLabel || 'do majeur',
    timeLabel: sc.timeLabel || '4/4',
    tempoBpm: sc.tempoBpm || 96,
    measures: sc.measures.length,
    noteCount,
    durationSec: sc.durationSec || 60,
    source: sc.source || 'Import local',
    isUserImport: true,
  };
}

export default function App() {
  const [catalog, setCatalog] = useState<CatalogResponse | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(true);
  const [userScores, setUserScores] = useState<PianoScore[]>([]);
  const [favorites, setFavorites] = useState<Record<string, UserFavoriteRecord>>(() => Object.create(null));
  const [prefs, setPrefs] = useState<UserPreferences>(() => getDefaultPreferences());

  const [activeScore, setActiveScore] = useState<PianoScore | null>(null);
  const [activeEntry, setActiveEntry] = useState<CatalogEntry | null>(null);
  const [scoreLoading, setScoreLoading] = useState(false);
  const [errorToast, setErrorToast] = useState('');

  const [showImport, setShowImport] = useState(false);
  const [showCalibration, setShowCalibration] = useState(false);
  const [showTuning, setShowTuning] = useState(false);
  const [showInstall, setShowInstall] = useState(false);
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const scoreReqIdRef = useRef(0);

  useEffect(() => {
    const onPrompt = (e: Event) => {
      e.preventDefault();
      setDeferredPrompt(e as BeforeInstallPromptEvent);
    };
    window.addEventListener('beforeinstallprompt', onPrompt);
    return () => window.removeEventListener('beforeinstallprompt', onPrompt);
  }, []);

  // Sync iOS 6 mm blurred top-bar protection mode
  useEffect(() => {
    applyIosTopBarClass(prefs.iosTopBarMode);
  }, [prefs.iosTopBarMode]);

  // Sync Safari / PWA status-bar theme-color & root background with active view/theme
  useEffect(() => {
    const isIvoryReader = Boolean(activeScore && prefs.theme === 'ivory');
    const bg = isIvoryReader ? '#FAF8F2' : '#090C15';
    document.documentElement.style.backgroundColor = bg;
    document.body.style.backgroundColor = bg;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', bg);
  }, [activeScore, prefs.theme]);

  useEffect(() => {
    let alive = true;
    (async () => {
      const [loadedPrefs, loadedFavs, loadedUserScores] = await Promise.all([
        loadPreferences(),
        loadAllFavorites(),
        loadAllUserScores(),
      ]);
      if (!alive) return;
      setPrefs(loadedPrefs);
      setFavorites(loadedFavs);
      setUserScores(loadedUserScores);

      try {
        const data = await fetchCatalog();
        if (alive) setCatalog(data);
      } catch (err) {
        if (alive) setErrorToast(err instanceof Error ? err.message : 'Catalogue inaccessible');
      } finally {
        if (alive) setCatalogLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const userEntries = useMemo(() => userScores.map(scoreToCatalogEntry), [userScores]);

  const allEntriesMap = useMemo(() => {
    const m = new Map<string, CatalogEntry>();
    for (const e of catalog?.scores || []) m.set(e.id, e);
    for (const e of userEntries) m.set(e.id, e);
    return m;
  }, [catalog, userEntries]);

  const updatePrefs = useCallback((patch: Partial<UserPreferences>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      void savePreferences(next);
      return next;
    });
  }, []);

  const openScoreByEntry = useCallback(async (entry: CatalogEntry) => {
    const reqId = ++scoreReqIdRef.current;
    setScoreLoading(true);
    setErrorToast('');
    try {
      const sc = entry.isUserImport
        ? await getUserScore(entry.id)
        : await fetchScoreById(entry.id);
      if (reqId !== scoreReqIdRef.current) return;
      if (!sc) throw new Error('Partition introuvable.');
      setActiveEntry(entry);
      setActiveScore(sc);
    } catch (err) {
      if (reqId !== scoreReqIdRef.current) return;
      setErrorToast(err instanceof Error ? err.message : 'Erreur de chargement');
    } finally {
      if (reqId === scoreReqIdRef.current) {
        setScoreLoading(false);
      }
    }
  }, []);

  const openScoreById = useCallback(
    (id: string) => {
      const ent = allEntriesMap.get(id);
      if (ent) void openScoreByEntry(ent);
    },
    [allEntriesMap, openScoreByEntry]
  );

  const toggleFavorite = useCallback((scoreId: string) => {
    setFavorites((prev) => {
      const ex = Object.prototype.hasOwnProperty.call(prev, scoreId) ? prev[scoreId] : undefined;
      const nextRec: UserFavoriteRecord = {
        scoreId,
        isFavorite: !(ex?.isFavorite ?? false),
        isPinned: ex?.isPinned ?? false,
        pinnedAt: ex?.pinnedAt ?? null,
        lastMeasure: ex?.lastMeasure ?? 1,
        customBpm: ex?.customBpm ?? null,
        practiceCount: ex?.practiceCount ?? 0,
        updatedAt: Date.now(),
      };
      void saveFavorite(nextRec);
      return { ...prev, [scoreId]: nextRec };
    });
  }, []);

  const togglePin = useCallback((scoreId: string) => {
    setFavorites((prev) => {
      const ex = Object.prototype.hasOwnProperty.call(prev, scoreId) ? prev[scoreId] : undefined;
      const nextPinned = !(ex?.isPinned ?? false);
      const nextRec: UserFavoriteRecord = {
        scoreId,
        isFavorite: ex?.isFavorite ?? false,
        isPinned: nextPinned,
        pinnedAt: nextPinned ? Date.now() : null,
        lastMeasure: ex?.lastMeasure ?? 1,
        customBpm: ex?.customBpm ?? null,
        practiceCount: ex?.practiceCount ?? 0,
        updatedAt: Date.now(),
      };
      void saveFavorite(nextRec);
      return { ...prev, [scoreId]: nextRec };
    });
  }, []);

  const handleProgressUpdate = useCallback(
    (measureNum: number) => {
      if (!activeScore) return;
      setFavorites((prev) => {
        const ex = Object.prototype.hasOwnProperty.call(prev, activeScore.id)
          ? prev[activeScore.id]
          : undefined;
        if (ex && ex.lastMeasure === measureNum) return prev;
        const nextRec: UserFavoriteRecord = {
          scoreId: activeScore.id,
          isFavorite: ex?.isFavorite ?? false,
          isPinned: ex?.isPinned ?? false,
          pinnedAt: ex?.pinnedAt ?? null,
          lastMeasure: measureNum,
          customBpm: ex?.customBpm ?? null,
          practiceCount: (ex?.practiceCount ?? 0) + (ex ? 0 : 1),
          updatedAt: Date.now(),
        };
        void saveFavorite(nextRec);
        return { ...prev, [activeScore.id]: nextRec };
      });
    },
    [activeScore]
  );

  const handleImportScore = useCallback(async (sc: PianoScore, openImmediately: boolean) => {
    await saveUserScore(sc);
    setUserScores((prev) => [sc, ...prev]);
    if (openImmediately) {
      scoreReqIdRef.current++;
      setActiveEntry(scoreToCatalogEntry(sc));
      setActiveScore(sc);
    }
  }, []);

  const handleDeleteUserScore = useCallback(async (id: string) => {
    await deleteUserScore(id);
    setUserScores((prev) => prev.filter((s) => s.id !== id));
  }, []);

  const handleTriggerInstall = async () => {
    if (!deferredPrompt) return;
    await deferredPrompt.prompt();
    setDeferredPrompt(null);
    setShowInstall(false);
  };

  const activeWorkGroup = useMemo(() => {
    if (!activeEntry?.workGroup || !catalog?.workGroups) return null;
    return Object.prototype.hasOwnProperty.call(catalog.workGroups, activeEntry.workGroup)
      ? catalog.workGroups[activeEntry.workGroup]
      : null;
  }, [activeEntry, catalog]);

  const activeIsPinned = Boolean(
    activeScore && Object.prototype.hasOwnProperty.call(favorites, activeScore.id)
      ? favorites[activeScore.id]?.isPinned
      : false
  );

  return (
    <>
      {activeScore && activeEntry ? (
        <ScoreReaderView
          score={activeScore}
          entry={activeEntry}
          workGroup={activeWorkGroup}
          allEntriesMap={allEntriesMap}
          prefs={prefs}
          isPinned={activeIsPinned}
          onTogglePin={() => togglePin(activeScore.id)}
          onUpdatePrefs={updatePrefs}
          onBack={() => {
            scoreReqIdRef.current++;
            setActiveScore(null);
            setActiveEntry(null);
          }}
          onSwitchScoreId={openScoreById}
          onOpenCalibration={() => setShowCalibration(true)}
          onOpenTuning={() => setShowTuning(true)}
          onProgressUpdate={handleProgressUpdate}
        />
      ) : (
        <LibraryView
          catalog={catalog}
          loading={catalogLoading}
          userScores={userEntries}
          favorites={favorites}
          pxPerMm={prefs.pxPerMm}
          isCalibrated={prefs.isCalibrated}
          pianoTuning={prefs.pianoTuning}
          onOpenScore={(ent) => void openScoreByEntry(ent)}
          onToggleFavorite={toggleFavorite}
          onTogglePin={togglePin}
          onDeleteUserScore={(id) => void handleDeleteUserScore(id)}
          onOpenImport={() => setShowImport(true)}
          onOpenCalibration={() => setShowCalibration(true)}
          onOpenTuning={() => setShowTuning(true)}
          onOpenInstall={() => setShowInstall(true)}
        />
      )}

      {scoreLoading && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 backdrop-blur-sm">
          <div className="glass-pill rounded-full px-5 py-2.5 text-xs font-medium text-white">
            Ouverture de la partition…
          </div>
        </div>
      )}

      {errorToast && (
        <button
          onClick={() => setErrorToast('')}
          className="fixed bottom-4 left-1/2 z-50 -translate-x-1/2 rounded-full border border-rose-500/40 bg-rose-950/95 px-4 py-2 text-xs text-rose-100 shadow-xl"
          style={{ marginBottom: 'var(--safe-bottom)' }}
        >
          {errorToast}
        </button>
      )}

      {showCalibration && (
        <CalibrationModal
          prefs={prefs}
          onSave={updatePrefs}
          onClose={() => setShowCalibration(false)}
        />
      )}

      {showTuning && (
        <PianoTuningModal
          tuning={prefs.pianoTuning}
          onSave={(nextTuning) => updatePrefs({ pianoTuning: nextTuning })}
          onClose={() => setShowTuning(false)}
        />
      )}

      {showImport && (
        <ImportModal
          onImport={handleImportScore}
          onClose={() => setShowImport(false)}
        />
      )}

      {showInstall && (
        <InstallModal
          canPromptInstall={Boolean(deferredPrompt)}
          onTriggerInstall={() => void handleTriggerInstall()}
          onClose={() => setShowInstall(false)}
        />
      )}
    </>
  );
}
