import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AudioWaveform,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Hand,
  ListMusic,
  Mic,
  MicOff,
  Moon,
  Pin,
  Play,
  Ruler,
  SlidersHorizontal,
  Square,
  Sun,
  Volume2,
  X,
} from 'lucide-react';
import { A4_STAFF_HEIGHT_MM, getStaffSpacePx } from '../lib/a4Calibration';
import { midiToNameFr } from '../lib/audioDsp';
import { PianoAudioEngine } from '../lib/audioEngine';
import {
  computeRibbonFraming,
  computeScoreLayout,
  findNearestEventAtX,
  renderScoreCanvas,
} from '../lib/engraver';
import type {
  CatalogEntry,
  FollowMode,
  HandMode,
  PianoScore,
  UserPreferences,
  WorkGroupInfo,
} from '../types/score';

interface Props {
  score: PianoScore;
  entry: CatalogEntry;
  workGroup: WorkGroupInfo | null;
  allEntriesMap: Map<string, CatalogEntry>;
  prefs: UserPreferences;
  isPinned: boolean;
  onTogglePin: () => void;
  onUpdatePrefs: (next: Partial<UserPreferences>) => void;
  onBack: () => void;
  onSwitchScoreId: (id: string) => void;
  onOpenCalibration: () => void;
  onOpenTuning: () => void;
  onProgressUpdate: (measureNum: number) => void;
}

function fmtSec(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

export default function ScoreReaderView({
  score,
  entry,
  workGroup,
  allEntriesMap,
  prefs,
  isPinned,
  onTogglePin,
  onUpdatePrefs,
  onBack,
  onSwitchScoreId,
  onOpenCalibration,
  onOpenTuning,
  onProgressUpdate,
}: Props) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const safeProbeRef = useRef<HTMLDivElement | null>(null);
  const headerRef = useRef<HTMLElement | null>(null);
  const topBannerRef = useRef<HTMLDivElement | null>(null);
  const dockRef = useRef<HTMLDivElement | null>(null);
  const miniKbRef = useRef<HTMLDivElement | null>(null);
  const overlaySafeRef = useRef({ top: 56, bottom: 120 });
  const smoothRibbonExtRef = useRef({ top: 3.4, bot: 2.8, initialized: false });
  const lastFramingRef = useRef({ fitScale: 1, anchorScreenX: 160 });
  const engineRef = useRef<PianoAudioEngine | null>(null);

  const [canvasSize, setCanvasSize] = useState({ width: 844, height: 320 });
  const [safeInsets, setSafeInsets] = useState({ top: 0, bottom: 0, left: 0, right: 0 });
  const [fontLoaded, setFontLoaded] = useState(false);
  const [currEventIdx, setCurrEventIdx] = useState(0);
  const [matchedPitches, setMatchedPitches] = useState<number[]>([]);
  const [topPitches, setTopPitches] = useState<number[]>([]);
  const [rmsLevel, setRmsLevel] = useState(0);
  const [confidence, setConfidence] = useState(0);
  const [effectiveBpm, setEffectiveBpm] = useState(score.tempoBpm || 96);
  const [tempoBpm, setTempoBpm] = useState(score.tempoBpm || 96);
  const [isMicActive, setIsMicActive] = useState(false);
  const [isDemoActive, setIsDemoActive] = useState(false);
  const [isSynthPlaying, setIsSynthPlaying] = useState(false);
  const [micError, setMicError] = useState('');
  const [wakeLockActive, setWakeLockActive] = useState(false);
  const [showMovements, setShowMovements] = useState(false);
  const [showMixer, setShowMixer] = useState(false);
  const [showTempo, setShowTempo] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [metroArmed, setMetroArmed] = useState(false);

  const wakeLockRef = useRef<WakeLockSentinel | null>(null);
  const scrollXRef = useRef(0);
  const scrollVelRef = useRef(0);
  const targetScrollXRef = useRef(0);
  const isDraggingRef = useRef(false);
  const dragStartXRef = useRef(0);
  const dragStartScrollRef = useRef(0);
  const dragMovedRef = useRef(false);
  const lastUiUpdateTsRef = useRef(0);
  const lastEvIdxRef = useRef(-1);
  const stateRef = useRef({
    currEventIdx: 0,
    matchedPitches: [] as number[],
    isFollowing: false,
    isSynthPlaying: false,
    confidence: 0,
    prefs,
    safeInsets: { top: 0, bottom: 0, left: 0, right: 0 },
    controlsVisible: true,
  });

  // Dispose WebAudio context cleanly when leaving the reader view
  useEffect(() => {
    return () => {
      engineRef.current?.dispose();
      engineRef.current = null;
    };
  }, []);

  // Load Bravura font explicitly before first canvas pass
  useEffect(() => {
    let alive = true;
    if (document.fonts && document.fonts.load) {
      document.fonts
        .load('40px "Bravura"')
        .then(() => {
          if (alive) setFontLoaded(true);
        })
        .catch(() => {
          if (alive) setFontLoaded(true);
        });
    } else {
      setFontLoaded(true);
    }
    return () => {
      alive = false;
    };
  }, []);

  // Measure live CSS safe-area insets (including the ~6 mm / 42 px iOS standalone top bar)
  useEffect(() => {
    const measureSafe = () => {
      const probe = safeProbeRef.current;
      if (!probe) return;
      const cs = getComputedStyle(probe);
      setSafeInsets({
        top: Math.max(0, Math.round(parseFloat(cs.paddingTop) || 0)),
        bottom: Math.max(0, Math.round(parseFloat(cs.paddingBottom) || 0)),
        left: Math.max(0, Math.round(parseFloat(cs.paddingLeft) || 0)),
        right: Math.max(0, Math.round(parseFloat(cs.paddingRight) || 0)),
      });
    };
    const raf = requestAnimationFrame(measureSafe);
    window.addEventListener('resize', measureSafe);
    window.addEventListener('orientationchange', measureSafe);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', measureSafe);
      window.removeEventListener('orientationchange', measureSafe);
    };
  }, [prefs.iosTopBarMode]);

  // Measure container size accurately (tracks orientation change on iPhone!)
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      setCanvasSize({
        width: Math.max(200, Math.floor(rect.width)),
        height: Math.max(160, Math.floor(rect.height)),
      });
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    window.addEventListener('orientationchange', update);
    return () => {
      ro.disconnect();
      window.removeEventListener('orientationchange', update);
    };
  }, []);

  // Measure live DOM bounding boxes of all floating overlays (header, listening pill, bottom dock, mini keyboard)
  useEffect(() => {
    const measureOverlays = () => {
      const container = containerRef.current;
      if (!container) return;
      const cRect = container.getBoundingClientRect();
      if (cRect.height <= 0) return;

      let topPx = safeInsets.top + 8;
      for (const el of [headerRef.current, topBannerRef.current]) {
        if (!el) continue;
        const r = el.getBoundingClientRect();
        if (r.height > 0) {
          topPx = Math.max(topPx, Math.ceil(r.bottom - cRect.top) + 10);
        }
      }

      let bottomPx = safeInsets.bottom + 8;
      for (const el of [dockRef.current, miniKbRef.current]) {
        if (!el) continue;
        const r = el.getBoundingClientRect();
        if (r.height > 0) {
          bottomPx = Math.max(bottomPx, Math.ceil(cRect.bottom - r.top) + 10);
        }
      }

      const maxCombined = Math.max(0, cRect.height - 90);
      if (topPx + bottomPx > maxCombined) {
        const excess = topPx + bottomPx - maxCombined;
        const total = Math.max(1, topPx + bottomPx);
        topPx = Math.max(0, Math.floor(topPx - (excess * topPx) / total));
        bottomPx = Math.max(0, Math.floor(bottomPx - (excess * bottomPx) / total));
      }

      overlaySafeRef.current = { top: topPx, bottom: bottomPx };
    };

    measureOverlays();
    const raf = requestAnimationFrame(measureOverlays);
    const ro = new ResizeObserver(measureOverlays);
    for (const el of [
      containerRef.current,
      headerRef.current,
      topBannerRef.current,
      dockRef.current,
      miniKbRef.current,
    ]) {
      if (el) ro.observe(el);
    }
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [
    controlsVisible,
    isMicActive,
    isDemoActive,
    micError,
    prefs.showMiniKeyboard,
    prefs.viewMode,
    canvasSize,
    safeInsets,
    workGroup,
  ]);

  // Reset smoothed vertical ribbon extents whenever score or scale/fingering toggles change
  useEffect(() => {
    smoothRibbonExtRef.current.initialized = false;
  }, [score.id, prefs.showFingerings, prefs.zoomFactor]);

  // Screen Wake Lock management (signature green pill "Écran actif"!)
  const requestWakeLock = async () => {
    try {
      if ('wakeLock' in navigator && navigator.wakeLock) {
        const s = await navigator.wakeLock.request('screen');
        wakeLockRef.current = s;
        setWakeLockActive(true);
        s.addEventListener('release', () => {
          setWakeLockActive(false);
        });
      } else {
        setWakeLockActive(false);
      }
    } catch {
      setWakeLockActive(false);
    }
  };

  const toggleWakeLock = () => {
    if (wakeLockRef.current) {
      void wakeLockRef.current.release();
      wakeLockRef.current = null;
      setWakeLockActive(false);
    } else {
      void requestWakeLock();
    }
  };

  useEffect(() => {
    void requestWakeLock();
    const onVis = () => {
      if (document.visibilityState === 'visible' && !wakeLockRef.current) {
        void requestWakeLock();
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      if (wakeLockRef.current) {
        void wakeLockRef.current.release().catch(() => {});
        wakeLockRef.current = null;
      }
    };
  }, []);

  // Compute A4 physical layout
  const staffSpacePx = useMemo(
    () => getStaffSpacePx(prefs.pxPerMm, prefs.zoomFactor),
    [prefs.pxPerMm, prefs.zoomFactor]
  );

  const layout = useMemo(() => computeScoreLayout(score, staffSpacePx), [score, staffSpacePx]);

  // Reset cursor when score changes
  useEffect(() => {
    setCurrEventIdx(0);
    setMatchedPitches([]);
    setTopPitches([]);
    setConfidence(0);
    setTempoBpm(score.tempoBpm || 96);
    setEffectiveBpm(score.tempoBpm || 96);
    setIsMicActive(false);
    setIsDemoActive(false);
    setIsSynthPlaying(false);
    setMetroArmed(false);
    setMicError('');
    lastEvIdxRef.current = 0;
    const initX = layout.events[0]?.x ?? 0;
    scrollXRef.current = initX;
    targetScrollXRef.current = initX;
    scrollVelRef.current = 0;
  }, [score.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Initialize audio engine & rebind on score/layout changes
  useEffect(() => {
    if (!engineRef.current) {
      engineRef.current = new PianoAudioEngine();
    }
    const eng = engineRef.current;
    eng.configure({
      events: layout.events,
      bpm: tempoBpm,
      handMode: prefs.handMode,
      followMode: prefs.followMode,
      sensitivity: prefs.micSensitivity,
      metronomeEnabled: prefs.metronomeEnabled,
      onUpdate: (u) => {
        const s = u.snapshot;
        const now = performance.now();
        const evChanged = s.eventIdx !== lastEvIdxRef.current;
        const stateChanged =
          u.isMicActive !== stateRef.current.isFollowing ||
          u.isSynthPlaying !== stateRef.current.isSynthPlaying;

        if (evChanged || stateChanged || now - lastUiUpdateTsRef.current >= 66) {
          lastUiUpdateTsRef.current = now;
          setRmsLevel(Math.min(1, u.rms * 7.5));
          setTopPitches(u.topPitches);
          setConfidence(s.confidence);
          setEffectiveBpm(s.effectiveBpm);
          setIsMicActive(u.isMicActive);
          setIsDemoActive(u.isDemoActive);
          setIsSynthPlaying(u.isSynthPlaying);
          if (evChanged || !u.isSynthPlaying) {
            lastEvIdxRef.current = s.eventIdx;
            setCurrEventIdx(s.eventIdx);
            setMatchedPitches(s.matchedPitches);
            onProgressUpdate(s.measureNum);
          }
        }

        if (!isDraggingRef.current && !u.isSynthPlaying && layout.events[s.eventIdx]) {
          targetScrollXRef.current = layout.events[s.eventIdx].x;
        }
      },
    });
    eng.setTuningProfile(prefs.pianoTuning);
    return () => {
      eng.stopAll();
    };
  }, [layout]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    engineRef.current?.setTuningProfile(prefs.pianoTuning);
  }, [prefs.pianoTuning]);

  useEffect(() => {
    engineRef.current?.updateLiveOptions(
      prefs.handMode,
      prefs.followMode,
      prefs.micSensitivity,
      prefs.metronomeEnabled
    );
  }, [prefs.handMode, prefs.followMode, prefs.micSensitivity, prefs.metronomeEnabled]);

  // Live tempo updates during playback & standalone metronome
  useEffect(() => {
    engineRef.current?.setTempoBpm(tempoBpm);
  }, [tempoBpm]);

  // Standalone metronome (active only when user armed it and NOT in synth/demo playback)
  const activeTimeSig: [number, number] = useMemo(() => {
    const ev = layout.events[currEventIdx];
    const m = ev ? layout.measures[ev.measureIdx] : layout.measures[0];
    return m?.time || [4, 4];
  }, [layout, currEventIdx]);

  useEffect(() => {
    const shouldRun = metroArmed && prefs.metronomeEnabled && !isSynthPlaying && !isDemoActive;
    engineRef.current?.setStandaloneMetronome(shouldRun, tempoBpm, activeTimeSig);
  }, [metroArmed, prefs.metronomeEnabled, isSynthPlaying, isDemoActive, tempoBpm, activeTimeSig]);

  useEffect(() => {
    stateRef.current = {
      currEventIdx,
      matchedPitches,
      isFollowing: isMicActive || isDemoActive || isSynthPlaying,
      isSynthPlaying,
      confidence,
      prefs,
      safeInsets,
      controlsVisible,
    };
  }, [currEventIdx, matchedPitches, isMicActive, isDemoActive, isSynthPlaying, confidence, prefs, safeInsets, controlsVisible]);

  // Hardware-clock 60 fps canvas loop (continuous tickToWorldX for synth playback; critically damped spring otherwise)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let rafId = 0;
    let lastTs = performance.now();

    const frame = (ts: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (ts - lastTs) / 1000));
      lastTs = ts;

      const st = stateRef.current;
      let renderEvIdx = st.currEventIdx;
      let renderMatched = st.matchedPitches;

      if (!isDraggingRef.current) {
        if (st.isSynthPlaying && engineRef.current) {
          const cur = engineRef.current.getPlaybackCursor(layout);
          if (cur.active) {
            const diff = cur.scrollX - scrollXRef.current;
            if (Math.abs(diff) > 36) {
              scrollXRef.current += diff * Math.min(1, dt * 18);
            } else {
              scrollXRef.current = cur.scrollX;
            }
            targetScrollXRef.current = cur.scrollX;
            scrollVelRef.current = 0;
            renderEvIdx = cur.eventIdx;
            renderMatched = cur.activePitches;

            if (cur.eventIdx !== lastEvIdxRef.current) {
              lastEvIdxRef.current = cur.eventIdx;
              setCurrEventIdx(cur.eventIdx);
              setMatchedPitches(cur.activePitches);
              onProgressUpdate(cur.measureNum);
            }
          }
        } else {
          // Critically damped spring (omega = 7.5) for ultra-smooth mic/scrub gliding
          const omega = 7.5;
          const disp = scrollXRef.current - targetScrollXRef.current;
          const acc = -omega * omega * disp - 2 * omega * scrollVelRef.current;
          scrollVelRef.current += acc * dt;
          scrollXRef.current += scrollVelRef.current * dt;
          if (Math.abs(disp) < 0.25 && Math.abs(scrollVelRef.current) < 0.5) {
            scrollXRef.current = targetScrollXRef.current;
            scrollVelRef.current = 0;
          }
        }
      }

      const dpr = Math.min(3, window.devicePixelRatio || 1);
      const targetW = Math.round(canvasSize.width * dpr);
      const targetH = Math.round(canvasSize.height * dpr);
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const baseOpts = {
        theme: st.prefs.theme,
        scrollX: scrollXRef.current,
        width: canvasSize.width,
        height: canvasSize.height,
        anchorRatio: st.prefs.lookAheadAnchor,
        currentEventIdx: renderEvIdx,
        matchedPitches: renderMatched,
        isFollowing: st.isFollowing,
        confidence: st.confidence,
        viewMode: st.prefs.viewMode,
        showFingerings: st.prefs.showFingerings,
        topSafePx: overlaySafeRef.current.top,
        bottomSafePx: overlaySafeRef.current.bottom,
        leftSafePx: st.safeInsets.left,
        rightSafePx: st.safeInsets.right,
      };

      if (st.prefs.viewMode === 'ribbon') {
        const f0 = computeRibbonFraming(layout, baseOpts);
        const sm = smoothRibbonExtRef.current;
        if (!sm.initialized) {
          sm.top = f0.rawTopExtSp;
          sm.bot = f0.rawBotExtSp;
          sm.initialized = true;
        } else {
          // Rise immediately when taller notes/fingerings enter view (zero occlusion); ease smoothly back down
          sm.top =
            f0.rawTopExtSp >= sm.top
              ? f0.rawTopExtSp
              : sm.top + (f0.rawTopExtSp - sm.top) * Math.min(1, dt * 6);
          sm.bot =
            f0.rawBotExtSp >= sm.bot
              ? f0.rawBotExtSp
              : sm.bot + (f0.rawBotExtSp - sm.bot) * Math.min(1, dt * 6);
        }
        const finalOpts = { ...baseOpts, smoothTopExtSp: sm.top, smoothBotExtSp: sm.bot };
        const fFinal = computeRibbonFraming(layout, finalOpts);
        lastFramingRef.current = {
          fitScale: fFinal.fitScale,
          anchorScreenX: fFinal.anchorScreenX,
        };
        renderScoreCanvas(ctx, score, layout, finalOpts);
      } else {
        lastFramingRef.current = { fitScale: 1, anchorScreenX: 0 };
        renderScoreCanvas(ctx, score, layout, baseOpts);
      }

      rafId = requestAnimationFrame(frame);
    };

    rafId = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(rafId);
  }, [score, layout, canvasSize, fontLoaded]); // eslint-disable-line react-hooks/exhaustive-deps

  // Pointer scrubbing + tap-to-jump
  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    isDraggingRef.current = true;
    dragMovedRef.current = false;
    dragStartXRef.current = e.clientX;
    dragStartScrollRef.current = scrollXRef.current;
    scrollVelRef.current = 0;
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!isDraggingRef.current) return;
    const rawDx = e.clientX - dragStartXRef.current;
    if (Math.abs(rawDx) > 6) dragMovedRef.current = true;
    const scale = Math.max(0.55, lastFramingRef.current.fitScale);
    const dx = rawDx / scale;
    const nextX = Math.max(
      layout.eventXMin - 40,
      Math.min(layout.eventXMax + 120, dragStartScrollRef.current - dx)
    );
    scrollXRef.current = nextX;
    targetScrollXRef.current = nextX;
  };

  const onPointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!isDraggingRef.current) return;
    isDraggingRef.current = false;
    if (!dragMovedRef.current) {
      // Tap jumps to nearest note/event or toggles controls if tapping center empty space
      const rect = e.currentTarget.getBoundingClientRect();
      const scale = Math.max(0.55, lastFramingRef.current.fitScale);
      const localVirtX = (e.clientX - rect.left) / scale;
      const worldX = localVirtX - lastFramingRef.current.anchorScreenX + scrollXRef.current;
      const nearest = findNearestEventAtX(layout, worldX);
      if (Math.abs((layout.events[nearest]?.x ?? 0) - worldX) < 70) {
        lastEvIdxRef.current = nearest;
        setCurrEventIdx(nearest);
        targetScrollXRef.current = layout.events[nearest].x;
        if (isSynthPlaying || isDemoActive) {
          engineRef.current?.seekPlayback(nearest, layout);
        } else {
          engineRef.current?.jumpTo(nearest);
        }
      } else {
        setControlsVisible((v) => !v);
      }
    } else {
      // Update event cursor to match scrubbed position
      const nearest = findNearestEventAtX(layout, scrollXRef.current);
      lastEvIdxRef.current = nearest;
      setCurrEventIdx(nearest);
      if (isSynthPlaying || isDemoActive) {
        engineRef.current?.seekPlayback(nearest, layout);
      } else {
        engineRef.current?.jumpTo(nearest);
      }
    }
  };

  // Actions
  const handleToggleMic = async () => {
    setMicError('');
    if (isMicActive) {
      engineRef.current?.stopAll();
      setIsMicActive(false);
      setMetroArmed(false);
      return;
    }
    const res = await engineRef.current?.startMicrophone();
    if (res?.ok) {
      setIsMicActive(true);
      setIsDemoActive(false);
      setIsSynthPlaying(false);
      if (prefs.metronomeEnabled) setMetroArmed(true);
    } else {
      setMicError(res?.error || 'Impossible d’activer le microphone.');
    }
  };

  const handleToggleDemo = () => {
    setMicError('');
    if (isDemoActive) {
      engineRef.current?.stopAll();
      setIsDemoActive(false);
      setMetroArmed(false);
      return;
    }
    setShowMixer(false);
    setMetroArmed(false);
    engineRef.current?.startPlayback(currEventIdx, score, layout, tempoBpm, true);
    setIsDemoActive(true);
    setIsMicActive(false);
    setIsSynthPlaying(false);
  };

  const handleToggleSynth = () => {
    setMicError('');
    if (isSynthPlaying) {
      engineRef.current?.stopAll();
      setIsSynthPlaying(false);
      setMetroArmed(false);
      return;
    }
    setShowMixer(false);
    setMetroArmed(false);
    engineRef.current?.startPlayback(currEventIdx, score, layout, tempoBpm, false);
    setIsSynthPlaying(true);
    setIsDemoActive(false);
    setIsMicActive(false);
  };

  const handleStop = () => {
    engineRef.current?.stopAll();
    setIsMicActive(false);
    setIsDemoActive(false);
    setIsSynthPlaying(false);
    setMetroArmed(false);
    lastEvIdxRef.current = 0;
    setCurrEventIdx(0);
    setMatchedPitches([]);
    const startX = layout.events[0]?.x ?? 0;
    targetScrollXRef.current = startX;
    engineRef.current?.jumpTo(0);
  };

  // Movement navigation sorted naturally by catalogNum / movementNum / title (matches IMG_7128.png!)
  const movementIds = useMemo(() => {
    const ids = [...(workGroup?.movementIds || [])];
    ids.sort((a, b) => {
      const ea = allEntriesMap.get(a);
      const eb = allEntriesMap.get(b);
      const ca = (ea?.catalogNum || '').match(/(\d+)([a-z]?)/i);
      const cb = (eb?.catalogNum || '').match(/(\d+)([a-z]?)/i);
      if (ca && cb) {
        const na = Number(ca[1]);
        const nb = Number(cb[1]);
        if (na !== nb) return na - nb;
        const sa = (ca[2] || '').toLowerCase();
        const sb = (cb[2] || '').toLowerCase();
        if (sa !== sb) return sa.localeCompare(sb);
      }
      if ((ea?.movementNum ?? 999) !== (eb?.movementNum ?? 999)) {
        return (ea?.movementNum ?? 999) - (eb?.movementNum ?? 999);
      }
      const ta = ea?.title || a;
      const tb = eb?.title || b;
      const aIsPrelude = /pr[eé]lud/i.test(ta);
      const bIsPrelude = /pr[eé]lud/i.test(tb);
      const aIsFugue = /fug/i.test(ta);
      const bIsFugue = /fug/i.test(tb);
      if (aIsPrelude && bIsFugue) return -1;
      if (bIsPrelude && aIsFugue) return 1;
      return ta.localeCompare(tb, 'fr', { numeric: true });
    });
    return ids;
  }, [workGroup, allEntriesMap]);
  const formatMovementLabel = (mid: string): string => {
    const ent = allEntriesMap.get(mid);
    const raw = ent?.movementTitle || ent?.title || mid;
    const cleaned = raw.includes('—') ? raw.split('—').slice(1).join('—').trim() : raw;
    return ent?.catalogNum && !cleaned.includes(ent.catalogNum) ? `${ent.catalogNum} · ${cleaned}` : cleaned;
  };
  const currMovIdx = movementIds.indexOf(score.id);
  const prevMovId = currMovIdx > 0 ? movementIds[currMovIdx - 1] : null;
  const nextMovId = currMovIdx >= 0 && currMovIdx < movementIds.length - 1 ? movementIds[currMovIdx + 1] : null;

  const currEv = layout.events[currEventIdx];
  const currMeasureNum = currEv ? currEv.measureNum : score.measures[0]?.n ?? 1;
  const totalMeasures = score.measures.length;
  const progressPct = layout.events.length > 1 ? (currEventIdx / (layout.events.length - 1)) * 100 : 0;
  const totalSec = entry.durationSec || score.durationSec || 120;
  const lookAheadPct = Math.round((1 - prefs.lookAheadAnchor) * 100);
  const effectiveMm = (A4_STAFF_HEIGHT_MM * prefs.zoomFactor).toFixed(1).replace('.', ',');

  const handLabels: Record<HandMode, string> = {
    both: 'Mains ensemble',
    rh: 'Main droite',
    lh: 'Main gauche',
  };

  const isListening = isMicActive || isDemoActive;
  const isIvory = prefs.theme === 'ivory';
  const isCompactLandscape = canvasSize.height <= 480 && canvasSize.width > canvasSize.height;
  const isNarrowPortrait = canvasSize.width < canvasSize.height && canvasSize.width < 520;

  return (
    <div
      className={`relative flex h-dvh w-full flex-col overflow-hidden select-none ${
        isIvory ? 'bg-[#FAF8F2] text-slate-900' : 'bg-[#0B0F1A] text-white'
      }`}
    >
      {/* Hidden probe to read exact live safe-area + iOS 6 mm top-bar pixels */}
      <div
        ref={safeProbeRef}
        aria-hidden="true"
        className="pointer-events-none fixed left-0 top-0 h-0 w-0 opacity-0"
        style={{
          paddingTop: 'var(--app-safe-top)',
          paddingBottom: 'var(--safe-bottom)',
          paddingLeft: 'var(--safe-left)',
          paddingRight: 'var(--safe-right)',
        }}
      />

      {/* Clean theme-matched backing under the ~6 mm iOS translucent top bar so nothing blurs underneath */}
      <div
        aria-hidden="true"
        className={`pointer-events-none fixed left-0 right-0 top-0 z-[35] ${
          isIvory ? 'bg-[#FAF8F2]' : 'bg-[#0B0F1A]'
        }`}
        style={{ height: 'var(--app-safe-top)' }}
      />

      {/* Top floating pill bar inspired by IMG_7128.png */}
      {controlsVisible && (
        <header
          ref={headerRef}
          className="pointer-events-none absolute left-0 right-0 top-0 z-30 flex items-center justify-between gap-1.5 px-2 py-2 sm:gap-2 sm:px-3"
          style={{
            paddingTop: 'calc(var(--app-safe-top) + 6px)',
            paddingLeft: 'calc(var(--safe-left) + 8px)',
            paddingRight: 'calc(var(--safe-right) + 8px)',
          }}
        >
          <div className="pointer-events-auto flex min-w-0 items-center gap-1 sm:gap-1.5">
            <button
              onClick={() => {
                engineRef.current?.stopAll();
                onBack();
              }}
              className="glass-pill flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 py-1.5 text-xs font-semibold text-[#A5BCFF] transition hover:bg-white/15 sm:px-3"
            >
              <ChevronLeft className="h-4 w-4" />
              <span className="hidden sm:inline">Catalogue</span>
            </button>

            <button
              onClick={onTogglePin}
              className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition ${
                isPinned
                  ? 'border border-amber-400/45 bg-amber-500/20 text-amber-300 hover:bg-amber-500/30'
                  : 'glass-pill text-slate-300 hover:bg-white/15 hover:text-amber-200'
              }`}
              title={isPinned ? 'Désépingler cette partition' : 'Épingler cette partition'}
              aria-label={isPinned ? 'Désépingler cette partition' : 'Épingler cette partition'}
              aria-pressed={isPinned}
            >
              <Pin className="h-3.5 w-3.5" fill={isPinned ? 'currentColor' : 'none'} />
            </button>

            {workGroup && movementIds.length >= 2 && (
              <div className="relative flex items-center gap-1">
                <button
                  onClick={() => {
                    setShowMovements((v) => !v);
                    setShowMixer(false);
                    setShowTempo(false);
                  }}
                  className="glass-pill flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-1.5 text-xs font-medium text-white transition hover:bg-white/15 sm:gap-1.5 sm:px-3"
                >
                  <ListMusic className="h-3.5 w-3.5 text-[#93ADFF]" />
                  <span className="hidden md:inline">Mouvements</span>
                  <span>({movementIds.length})</span>
                  <ChevronDown className="h-3 w-3" />
                </button>
                <button
                  disabled={!prevMovId}
                  onClick={() => prevMovId && onSwitchScoreId(prevMovId)}
                  className="glass-pill hidden items-center gap-0.5 whitespace-nowrap rounded-full px-2.5 py-1.5 text-[11px] font-medium text-slate-200 disabled:opacity-35 lg:flex"
                >
                  <ChevronLeft className="h-3 w-3" /> Précédent
                </button>
                <button
                  disabled={!nextMovId}
                  onClick={() => nextMovId && onSwitchScoreId(nextMovId)}
                  className="glass-pill hidden items-center gap-0.5 whitespace-nowrap rounded-full px-2.5 py-1.5 text-[11px] font-medium text-slate-200 disabled:opacity-35 lg:flex"
                >
                  Suivant <ChevronRight className="h-3 w-3" />
                </button>
              </div>
            )}

            {(!isCompactLandscape || !isListening || micError) && (
              <div className="hidden min-w-0 flex-col pl-1 md:flex">
                <div className="truncate text-xs font-semibold">{score.title}</div>
                <div className={`truncate text-[10px] ${isIvory ? 'text-slate-600' : 'text-slate-400'}`}>
                  {score.composer} · {score.pianoYears} · {lookAheadPct}% d’avance
                </div>
              </div>
            )}
          </div>

          {/* Inline compact listening pill during compact landscape so we never stack a second top row over notes */}
          {isCompactLandscape && isListening && !micError && (
            <div className="glass-pill flex shrink-0 items-center gap-2 whitespace-nowrap rounded-full px-2.5 py-1 text-[10px] text-slate-200">
              <span className="relative flex h-2 w-2">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
                <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-400" />
              </span>
              <span className="font-medium text-emerald-300">
                {isDemoActive ? 'Démo' : 'Écoute'}
              </span>
              <div className="h-1.5 w-10 overflow-hidden rounded-full bg-white/10">
                <div
                  className="h-full rounded-full bg-emerald-400 transition-all duration-75"
                  style={{ width: `${Math.round(rmsLevel * 100)}%` }}
                />
              </div>
              {prefs.showDetectedNotes && topPitches.length > 0 && (
                <span className="hidden font-mono text-[10px] text-[#A5BCFF] lg:inline">
                  {topPitches.slice(0, 3).map(midiToNameFr).join(' · ')}
                </span>
              )}
              <span className="text-[10px] text-slate-400">{Math.round(confidence * 100)}%</span>
            </div>
          )}

          <div className="pointer-events-auto flex shrink-0 items-center gap-1 sm:gap-1.5">
            <button
              onClick={() => onUpdatePrefs({ showFingerings: !prefs.showFingerings })}
              className={`flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-1.5 text-[11px] font-medium transition sm:px-2.5 ${
                prefs.showFingerings ? 'cobalt-pill' : 'glass-pill text-slate-300 hover:bg-white/15'
              }`}
              title={prefs.showFingerings ? 'Masquer les doigtés' : 'Afficher les doigtés'}
              aria-pressed={prefs.showFingerings}
            >
              <Hand className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Doigtés</span>
            </button>

            <button
              onClick={onOpenCalibration}
              className="glass-pill flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-1.5 text-[11px] font-medium text-slate-200 transition hover:bg-white/15 sm:px-2.5"
              title="Calibrage taille réelle A4"
            >
              <Ruler className="h-3.5 w-3.5 text-[#93ADFF]" />
              <span>A4 · {effectiveMm} mm</span>
            </button>

            <button
              onClick={() => onUpdatePrefs({ theme: isIvory ? 'night' : 'ivory' })}
              className="glass-pill flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-slate-200 transition hover:bg-white/15"
              title="Basculer thème Nuit / Papier Ivoire"
              aria-label="Changer le thème"
            >
              {isIvory ? <Moon className="h-3.5 w-3.5" /> : <Sun className="h-3.5 w-3.5" />}
            </button>

            <button
              onClick={toggleWakeLock}
              className={`flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-1.5 text-xs font-semibold transition sm:gap-1.5 sm:px-3 ${
                wakeLockActive ? 'emerald-pill' : 'glass-pill text-slate-300'
              }`}
              title="Maintenir l'écran allumé"
            >
              <Sun className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">{wakeLockActive ? 'Écran actif' : 'Veille auto'}</span>
            </button>
          </div>
        </header>
      )}

      {/* Movements dropdown drawer */}
      {showMovements && workGroup && (
        <div
          className="glass-dock fixed left-3 z-40 w-[min(90vw,360px)] overflow-y-auto rounded-2xl p-2"
          style={{
            top: isCompactLandscape ? 'calc(var(--app-safe-top) + 46px)' : 'calc(var(--app-safe-top) + 52px)',
            maxHeight: isCompactLandscape
              ? 'calc(100dvh - var(--app-safe-top) - var(--safe-bottom) - 114px)'
              : 'min(60dvh, calc(100dvh - var(--app-safe-top) - var(--safe-bottom) - 172px))',
            marginLeft: 'var(--safe-left)',
          }}
        >
          <div className="mb-1.5 flex items-center justify-between px-2 py-1">
            <span className="truncate text-xs font-semibold text-white">{workGroup.title}</span>
            <button onClick={() => setShowMovements(false)} className="shrink-0 pl-2 text-slate-400 hover:text-white">
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          {movementIds.map((mid, idx) => {
            const active = mid === score.id;
            return (
              <button
                key={mid}
                onClick={() => {
                  setShowMovements(false);
                  if (!active) onSwitchScoreId(mid);
                }}
                className={`flex w-full items-center justify-between rounded-xl px-2.5 py-1.5 text-left text-xs transition ${
                  active ? 'bg-[#4F6EF7] text-white' : 'text-slate-200 hover:bg-white/10'
                }`}
              >
                <span className="truncate">
                  {idx + 1}. {formatMovementLabel(mid)}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {/* Compact live acoustic indicator strip (only separate row when error, portrait, or header hidden) */}
      {(micError || (isListening && (!isCompactLandscape || !controlsVisible))) && (
        <div
          ref={topBannerRef}
          className="pointer-events-none absolute left-1/2 z-20 -translate-x-1/2"
          style={{
            top: controlsVisible
              ? 'calc(var(--app-safe-top) + 50px)'
              : 'calc(var(--app-safe-top) + 8px)',
          }}
        >
          {micError ? (
            <div className="pointer-events-auto flex items-center gap-2 rounded-full border border-rose-500/40 bg-rose-950/90 px-4 py-1.5 text-xs text-rose-200 shadow-lg">
              <span>{micError}</span>
              <button onClick={() => setMicError('')}>
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ) : (
            <div className="glass-pill flex items-center gap-2 whitespace-nowrap rounded-full px-3.5 py-1 text-[11px] text-slate-200 sm:gap-2.5">
              <span className="relative flex h-2 w-2 shrink-0">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
                <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-400" />
              </span>
              <span className="font-medium text-emerald-300">
                {isDemoActive ? 'Démo écoute en direct' : 'Écoute active'}
              </span>
              {/* Live VU bar */}
              <div className="h-1.5 w-12 overflow-hidden rounded-full bg-white/10">
                <div
                  className="h-full rounded-full bg-emerald-400 transition-all duration-75"
                  style={{ width: `${Math.round(rmsLevel * 100)}%` }}
                />
              </div>
              {prefs.showDetectedNotes && topPitches.length > 0 && (
                <span className="hidden font-mono text-[10px] text-[#A5BCFF] sm:inline">
                  {topPitches.slice(0, 3).map(midiToNameFr).join(' · ')}
                </span>
              )}
              <span className="text-[10px] text-slate-400">{Math.round(confidence * 100)}%</span>
            </div>
          )}
        </div>
      )}

      {/* Main full-bleed A4 Retina Canvas2D viewport */}
      <div
        ref={containerRef}
        className="relative flex-1 touch-none overflow-hidden"
      >
        <canvas
          ref={canvasRef}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          className="block h-full w-full cursor-grab active:cursor-grabbing"
        />
      </div>

      {/* Optional compact live mini keyboard */}
      {prefs.showMiniKeyboard && (() => {
        const fingerByMidi = new Map<number, number>();
        if (prefs.showFingerings && currEv) {
          for (const ref of currEv.noteRefs) {
            if (ref.isTiedContinuation) continue;
            if (prefs.handMode === 'rh' && ref.staff !== 1) continue;
            if (prefs.handMode === 'lh' && ref.staff !== 2) continue;
            const rn = layout.measures[ref.measureIdx]?.notes[ref.noteIdx];
            if (rn?.finger !== null && rn?.finger !== undefined) {
              fingerByMidi.set(ref.midi, rn.finger);
            }
          }
        }
        return (
          <div
            ref={miniKbRef}
            className="pointer-events-none absolute left-1/2 z-20 flex h-10 max-w-[96vw] -translate-x-1/2 items-stretch gap-px overflow-hidden rounded-lg border border-white/15 bg-black/70 p-1 backdrop-blur-md"
            style={{
              bottom: !controlsVisible
                ? 'calc(var(--safe-bottom) + 8px)'
                : isCompactLandscape
                ? 'calc(var(--safe-bottom) + 56px)'
                : 'calc(var(--safe-bottom) + 124px)',
            }}
          >
            {Array.from({ length: 36 }).map((_, idx) => {
              const midi = 48 + idx;
              const pc = midi % 12;
              const isBlack = [1, 3, 6, 8, 10].includes(pc);
              const expected = currEv?.attackPitches.includes(midi);
              const matched = matchedPitches.includes(midi);
              const finger = expected || matched ? fingerByMidi.get(midi) : undefined;
              return (
                <div
                  key={midi}
                  className={`flex items-end justify-center rounded-sm pb-0.5 transition-colors ${
                    isBlack ? 'h-5 w-2 -mx-1 z-10' : 'h-full w-3'
                  } ${
                    matched
                      ? 'bg-emerald-400 text-slate-950'
                      : expected
                      ? 'bg-[#5B7CFF] text-white'
                      : isBlack
                      ? 'bg-slate-900 text-white'
                      : 'bg-slate-100 text-slate-900'
                  }`}
                >
                  {finger !== undefined && (
                    <span className="font-serif text-[8px] font-bold leading-none">{finger}</span>
                  )}
                </div>
              );
            })}
          </div>
        );
      })()}

      {/* Mixer / Follow settings popover */}
      {showMixer && (
        <div
          className={`glass-dock fixed left-1/2 z-40 w-[min(94vw,430px)] -translate-x-1/2 overflow-y-auto rounded-3xl text-xs ${
            isCompactLandscape ? 'space-y-2 p-3' : 'space-y-3 p-4'
          }`}
          style={{
            bottom: isCompactLandscape
              ? 'calc(var(--safe-bottom) + 64px)'
              : 'calc(var(--safe-bottom) + 120px)',
            maxHeight: isCompactLandscape
              ? 'calc(100dvh - var(--app-safe-top) - var(--safe-bottom) - 116px)'
              : 'calc(100dvh - var(--app-safe-top) - var(--safe-bottom) - 178px)',
          }}
        >
          <div className="flex items-center justify-between">
            <span className="font-semibold text-white">Réglages d’écoute et d’affichage</span>
            <button onClick={() => setShowMixer(false)} className="text-slate-400 hover:text-white">
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <button
              onClick={handleToggleDemo}
              className={`flex items-center justify-center gap-1.5 rounded-xl py-2.5 font-semibold transition ${
                isDemoActive ? 'emerald-pill' : 'cobalt-pill'
              }`}
            >
              {isDemoActive ? <Square className="h-3.5 w-3.5" /> : <Mic className="h-3.5 w-3.5" />}
              <span>{isDemoActive ? 'Arrêter la démo' : 'Démo d’écoute'}</span>
            </button>
            <button
              onClick={handleToggleSynth}
              className={`flex items-center justify-center gap-1.5 rounded-xl border py-2.5 font-medium transition ${
                isSynthPlaying
                  ? 'border-sky-400 bg-sky-500/20 text-sky-200'
                  : 'border-white/15 bg-white/5 text-white hover:bg-white/10'
              }`}
            >
              {isSynthPlaying ? <Square className="h-3.5 w-3.5" /> : <Volume2 className="h-3.5 w-3.5" />}
              <span>{isSynthPlaying ? 'Stop synthé' : 'Écouter au synthé'}</span>
            </button>
          </div>

          <div className="grid grid-cols-3 gap-1.5">
            {(['both', 'rh', 'lh'] as HandMode[]).map((hm) => (
              <button
                key={hm}
                onClick={() => onUpdatePrefs({ handMode: hm })}
                className={`rounded-xl py-1.5 font-medium transition ${
                  prefs.handMode === hm ? 'bg-[#4F6EF7] text-white' : 'bg-white/5 text-slate-300'
                }`}
              >
                {handLabels[hm]}
              </button>
            ))}
          </div>

          <div className="grid grid-cols-2 gap-1.5">
            {([
              ['flow', 'Fluide (sans blocage)'],
              ['wait', 'Attente de la note'],
            ] as [FollowMode, string][]).map(([fm, label]) => (
              <button
                key={fm}
                onClick={() => onUpdatePrefs({ followMode: fm })}
                className={`rounded-xl py-1.5 font-medium transition ${
                  prefs.followMode === fm ? 'bg-[#4F6EF7] text-white' : 'bg-white/5 text-slate-300'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div>
            <div className="mb-1 flex justify-between text-[11px] text-slate-400">
              <span>Notes d’avance visibles</span>
              <span className="text-white">{lookAheadPct} % de l’écran</span>
            </div>
            <input
              type="range"
              min={0.16}
              max={0.38}
              step={0.01}
              value={prefs.lookAheadAnchor}
              onChange={(e) => onUpdatePrefs({ lookAheadAnchor: Number(e.target.value) })}
              className="w-full accent-[#4F6EF7]"
            />
          </div>

          <div>
            <div className="mb-1 flex justify-between text-[11px] text-slate-400">
              <span>Sensibilité du microphone</span>
              <span className="text-white">{Math.round(prefs.micSensitivity * 100)} %</span>
            </div>
            <input
              type="range"
              min={0.5}
              max={1.8}
              step={0.05}
              value={prefs.micSensitivity}
              onChange={(e) => onUpdatePrefs({ micSensitivity: Number(e.target.value) })}
              className="w-full accent-[#4F6EF7]"
            />
          </div>

          <div className="flex flex-wrap gap-2 pt-1">
            <button
              onClick={() =>
                onUpdatePrefs({ viewMode: prefs.viewMode === 'ribbon' ? 'page' : 'ribbon' })
              }
              className="rounded-full bg-white/8 px-3 py-1 text-[11px] text-slate-200 hover:bg-white/15"
            >
              Vue : {prefs.viewMode === 'ribbon' ? 'Ruban continu' : 'Page A4'}
            </button>
            <button
              onClick={() => onUpdatePrefs({ showMiniKeyboard: !prefs.showMiniKeyboard })}
              className="rounded-full bg-white/8 px-3 py-1 text-[11px] text-slate-200 hover:bg-white/15"
            >
              Clavier : {prefs.showMiniKeyboard ? 'Oui' : 'Non'}
            </button>
            <button
              onClick={() => onUpdatePrefs({ showDetectedNotes: !prefs.showDetectedNotes })}
              className="rounded-full bg-white/8 px-3 py-1 text-[11px] text-slate-200 hover:bg-white/15"
            >
              Notes détectées : {prefs.showDetectedNotes ? 'Oui' : 'Non'}
            </button>
            <button
              onClick={() => onUpdatePrefs({ showFingerings: !prefs.showFingerings })}
              className="rounded-full bg-white/8 px-3 py-1 text-[11px] text-slate-200 hover:bg-white/15"
            >
              Doigtés : {prefs.showFingerings ? 'Oui' : 'Non'}
            </button>
            <button
              onClick={() => {
                engineRef.current?.stopAll();
                setIsMicActive(false);
                setIsDemoActive(false);
                setIsSynthPlaying(false);
                setMetroArmed(false);
                setShowMixer(false);
                onOpenTuning();
              }}
              className={`flex items-center gap-1 rounded-full px-3 py-1 text-[11px] font-medium transition ${
                prefs.pianoTuning.enabled
                  ? 'border border-amber-400/40 bg-amber-500/20 text-amber-200 hover:bg-amber-500/30'
                  : 'bg-white/8 text-slate-200 hover:bg-white/15'
              }`}
            >
              <AudioWaveform className="h-3 w-3" />
              <span>
                {prefs.pianoTuning.enabled
                  ? `Accord : ${Math.round(prefs.pianoTuning.a4Hz)} Hz`
                  : 'Accordage piano'}
              </span>
            </button>
          </div>
        </div>
      )}

      {/* Tempo & metronome popover */}
      {showTempo && (
        <div
          className="glass-dock fixed right-4 z-40 w-64 space-y-3 overflow-y-auto rounded-3xl p-4 text-xs"
          style={{
            bottom: isCompactLandscape
              ? 'calc(var(--safe-bottom) + 64px)'
              : 'calc(var(--safe-bottom) + 120px)',
            maxHeight: 'calc(100dvh - var(--app-safe-top) - var(--safe-bottom) - 116px)',
            marginRight: 'var(--safe-right)',
          }}
        >
          <div className="flex items-center justify-between">
            <span className="font-semibold text-white">Tempo de référence</span>
            <button onClick={() => setShowTempo(false)} className="text-slate-400 hover:text-white">
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="flex items-center justify-between gap-2">
            <button
              onClick={() => setTempoBpm((b) => Math.max(36, b - 4))}
              className="flex h-8 w-8 items-center justify-center rounded-full bg-white/10 text-base font-bold text-white"
            >
              −
            </button>
            <div className="text-center">
              <div className="text-lg font-bold text-white">{tempoBpm} BPM</div>
              {isListening && (
                <div className="text-[10px] text-emerald-300">Joué : ~{effectiveBpm} BPM</div>
              )}
            </div>
            <button
              onClick={() => setTempoBpm((b) => Math.min(220, b + 4))}
              className="flex h-8 w-8 items-center justify-center rounded-full bg-white/10 text-base font-bold text-white"
            >
              +
            </button>
          </div>
          <button
            onClick={() => {
              const next = !prefs.metronomeEnabled;
              onUpdatePrefs({ metronomeEnabled: next });
              setMetroArmed(next);
            }}
            className={`w-full rounded-xl py-2 font-medium transition ${
              prefs.metronomeEnabled ? 'bg-[#4F6EF7] text-white' : 'bg-white/8 text-slate-300'
            }`}
          >
            Métronome : {prefs.metronomeEnabled ? 'Activé' : 'Désactivé'}
          </button>
        </div>
      )}

      {/* Subtle non-blocking rotate hint on narrow portrait mobile */}
      {isNarrowPortrait && !isListening && !micError && controlsVisible && (
        <div
          ref={topBannerRef}
          className="pointer-events-none absolute left-1/2 z-20 -translate-x-1/2"
          style={{ top: 'calc(var(--app-safe-top) + 54px)' }}
        >
          <div className="glass-pill whitespace-nowrap rounded-full px-3.5 py-1 text-[11px] font-medium text-[#A5BCFF]">
            ↻ Tournez en paysage (A4 optimal)
          </div>
        </div>
      )}

      {/* Signature floating frosted bottom dock matching IMG_7128.png (single-row in compact iPhone landscape!) */}
      {controlsVisible && (
        <div
          className="pointer-events-none absolute bottom-0 left-0 right-0 z-30 flex justify-center px-3"
          style={{
            paddingBottom: isCompactLandscape
              ? 'calc(var(--safe-bottom) + 4px)'
              : 'calc(var(--safe-bottom) + 8px)',
            paddingLeft: 'calc(var(--safe-left) + 12px)',
            paddingRight: 'calc(var(--safe-right) + 12px)',
          }}
        >
          {isCompactLandscape ? (
            <div
              ref={dockRef}
              className="glass-dock pointer-events-auto flex w-full max-w-4xl items-center gap-2.5 rounded-full px-2.5 py-1"
            >
              <button
                onClick={() => void handleToggleMic()}
                className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition active:scale-95 ${
                  isMicActive ? 'emerald-pill' : isDemoActive ? 'bg-emerald-500 text-white' : 'cobalt-pill'
                }`}
                title={isMicActive ? 'Couper le micro' : 'Écouter au micro (défilement automatique)'}
                aria-label={isMicActive ? 'Couper le micro' : 'Activer l’écoute au micro'}
              >
                {isMicActive ? (
                  <MicOff className="h-4 w-4" />
                ) : isDemoActive ? (
                  <Play className="h-4 w-4 fill-current" />
                ) : (
                  <Mic className="h-4 w-4" />
                )}
              </button>

              <div className="min-w-0 flex-1">
                <div className="mb-0.5 flex items-center justify-between text-[11px] font-medium text-slate-200">
                  <span>
                    Mes. {currMeasureNum} / {totalMeasures}
                  </span>
                  <span className="font-mono text-[10px] text-slate-400">
                    {fmtSec(totalSec)}
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={Math.max(1, layout.events.length - 1)}
                  value={currEventIdx}
                  onChange={(e) => {
                    const idx = Number(e.target.value);
                    lastEvIdxRef.current = idx;
                    setCurrEventIdx(idx);
                    if (layout.events[idx]) {
                      targetScrollXRef.current = layout.events[idx].x;
                    }
                    if (isSynthPlaying || isDemoActive) {
                      engineRef.current?.seekPlayback(idx, layout);
                    } else {
                      engineRef.current?.jumpTo(idx);
                    }
                  }}
                  style={{
                    background: `linear-gradient(to right, #5B7CFF ${progressPct}%, rgba(255,255,255,0.14) ${progressPct}%)`,
                  }}
                  className="h-1.5 w-full appearance-none rounded-full outline-none accent-white"
                  aria-label="Position dans la partition"
                />
              </div>

              <button
                onClick={() => {
                  setShowMixer((v) => !v);
                  setShowTempo(false);
                  setShowMovements(false);
                }}
                className="flex shrink-0 items-center justify-center gap-1.5 rounded-full border border-white/12 bg-white/[0.06] px-3 py-1.5 text-[11px] font-semibold text-white transition hover:bg-white/12"
              >
                <SlidersHorizontal className="h-3.5 w-3.5 text-[#A5BCFF]" />
                <span>{handLabels[prefs.handMode]}</span>
              </button>

              <button
                onClick={() => {
                  setShowTempo((v) => !v);
                  setShowMixer(false);
                  setShowMovements(false);
                }}
                className="flex shrink-0 items-center justify-center rounded-full border border-white/12 bg-white/[0.06] px-3 py-1.5 text-[11px] font-semibold text-white transition hover:bg-white/12"
              >
                {isListening ? effectiveBpm : tempoBpm} BPM
              </button>

              <button
                onClick={handleStop}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-white/15 bg-white/[0.07] text-slate-200 transition hover:bg-white/15"
                title="Arrêter et revenir au début"
                aria-label="Arrêter"
              >
                <Square className="h-3 w-3 fill-current" />
              </button>
            </div>
          ) : (
            <div
              ref={dockRef}
              className="glass-dock pointer-events-auto flex w-full max-w-xl flex-col gap-2 rounded-[26px] px-3.5 py-2.5"
            >
              {/* Row 1: Play/Mic circle + Progress bar */}
              <div className="flex items-center gap-3">
                <button
                  onClick={() => void handleToggleMic()}
                  className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-full transition active:scale-95 ${
                    isMicActive ? 'emerald-pill' : isDemoActive ? 'bg-emerald-500 text-white' : 'cobalt-pill'
                  }`}
                  title={isMicActive ? 'Couper le micro' : 'Écouter au micro (défilement automatique)'}
                  aria-label={isMicActive ? 'Couper le micro' : 'Activer l’écoute au micro'}
                >
                  {isMicActive ? (
                    <MicOff className="h-5 w-5" />
                  ) : isDemoActive ? (
                    <Play className="h-5 w-5 fill-current" />
                  ) : (
                    <Mic className="h-5 w-5" />
                  )}
                </button>

                <div className="min-w-0 flex-1">
                  <div className="mb-1 flex items-center justify-between text-xs font-medium text-slate-200">
                    <span>
                      Mes. {currMeasureNum} / {totalMeasures}
                    </span>
                    <span className="font-mono text-[11px] text-slate-400">
                      {fmtSec(totalSec)}
                    </span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={Math.max(1, layout.events.length - 1)}
                    value={currEventIdx}
                    onChange={(e) => {
                      const idx = Number(e.target.value);
                      lastEvIdxRef.current = idx;
                      setCurrEventIdx(idx);
                      if (layout.events[idx]) {
                        targetScrollXRef.current = layout.events[idx].x;
                      }
                      if (isSynthPlaying || isDemoActive) {
                        engineRef.current?.seekPlayback(idx, layout);
                      } else {
                        engineRef.current?.jumpTo(idx);
                      }
                    }}
                    style={{
                      background: `linear-gradient(to right, #5B7CFF ${progressPct}%, rgba(255,255,255,0.14) ${progressPct}%)`,
                    }}
                    className="h-1.5 w-full appearance-none rounded-full outline-none accent-white"
                    aria-label="Position dans la partition"
                  />
                </div>
              </div>

              {/* Row 2: Hand/Mixer pill + BPM pill + Stop button (exact IMG_7128.png rhythm) */}
              <div className="flex items-center gap-2">
                <button
                  onClick={() => {
                    setShowMixer((v) => !v);
                    setShowTempo(false);
                    setShowMovements(false);
                  }}
                  className="flex flex-1 items-center justify-center gap-2 rounded-full border border-white/12 bg-white/[0.06] py-2 text-xs font-semibold text-white transition hover:bg-white/12"
                >
                  <SlidersHorizontal className="h-3.5 w-3.5 text-[#A5BCFF]" />
                  <span className="truncate">{handLabels[prefs.handMode]}</span>
                </button>

                <button
                  onClick={() => {
                    setShowTempo((v) => !v);
                    setShowMixer(false);
                    setShowMovements(false);
                  }}
                  className="flex flex-1 items-center justify-center gap-1.5 rounded-full border border-white/12 bg-white/[0.06] py-2 text-xs font-semibold text-white transition hover:bg-white/12"
                >
                  <span>{isListening ? effectiveBpm : tempoBpm} BPM</span>
                </button>

                <button
                  onClick={handleStop}
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-white/15 bg-white/[0.07] text-slate-200 transition hover:bg-white/15"
                  title="Arrêter et revenir au début"
                  aria-label="Arrêter"
                >
                  <Square className="h-3.5 w-3.5 fill-current" />
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
