import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AudioWaveform,
  Check,
  Mic,
  MicOff,
  RotateCcw,
  Sparkles,
  X,
} from 'lucide-react';
import { midiToNameFr } from '../lib/audioDsp';
import {
  a4HzFromCents,
  buildA4OnlyProfile,
  buildProfileFromPoints,
  CALIBRATION_ANCHORS,
  centsBetween,
  getKeyCentsOffset,
  PitchEstimator,
  recommendTolerance,
  StabilityTracker,
  TUNING_FFT_SIZE,
  type PitchEstimate,
} from '../lib/pianoTuning';
import type {
  PianoTuningPoint,
  PianoTuningProfile,
  TuningTolerance,
} from '../types/score';

interface Props {
  tuning: PianoTuningProfile;
  onSave: (next: PianoTuningProfile) => void;
  onClose: () => void;
}

type CalibMode = 'guided' | 'quick' | 'manual';

const TOLERANCE_OPTIONS: { id: TuningTolerance; label: string; desc: string }[] = [
  { id: 'standard', label: 'Standard', desc: 'Accord récent (±5 ¢)' },
  { id: 'soft', label: 'Souple', desc: 'Légers écarts / battements' },
  { id: 'wide', label: 'Large', desc: 'Piano ancien / très désaccordé' },
];

const A4_PRESETS = [432, 435, 438, 440, 442, 444];

function fmtHz(hz: number): string {
  return `${hz.toFixed(1).replace('.', ',')} Hz`;
}

function fmtCents(c: number): string {
  const r = Math.round(c);
  if (r === 0) return '0 ¢';
  return `${r > 0 ? '+' : '−'}${Math.abs(r)} ¢`;
}

export default function PianoTuningModal({ tuning, onSave, onClose }: Props) {
  const [mode, setMode] = useState<CalibMode>(tuning.points.length >= 2 ? 'guided' : 'guided');
  const [enabled, setEnabled] = useState<boolean>(tuning.enabled);
  const [a4Hz, setA4Hz] = useState<number>(tuning.a4Hz || 440);
  const [tolerance, setTolerance] = useState<TuningTolerance>(tuning.tolerance || 'standard');
  const [points, setPoints] = useState<PianoTuningPoint[]>(() => [...(tuning.points || [])]);
  const [activeAnchorIdx, setActiveAnchorIdx] = useState<number>(() => {
    const firstMissing = CALIBRATION_ANCHORS.findIndex(
      (a) => !(tuning.points || []).some((p) => p.midi === a.midi)
    );
    return firstMissing >= 0 ? firstMissing : 2; // default La4
  });

  // Live mic state
  const [isMicOn, setIsMicOn] = useState(false);
  const [micError, setMicError] = useState('');
  const [rmsLevel, setRmsLevel] = useState(0);
  const [liveEst, setLiveEst] = useState<PitchEstimate | null>(null);
  const [lockProgress, setLockProgress] = useState(0);
  const [lastCapturedMsg, setLastCapturedMsg] = useState('');
  const [maxSpread, setMaxSpread] = useState(0);

  const audioCtxRef = useRef<AudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const procRef = useRef<ScriptProcessorNode | null>(null);
  const zeroRef = useRef<GainNode | null>(null);
  const estRef = useRef<PitchEstimator | null>(null);
  const stabilityRef = useRef(new StabilityTracker(420, 6, 15));
  const ringRef = useRef(new Float32Array(TUNING_FFT_SIZE));
  const writeRef = useRef(0);
  const hopRef = useRef(0);
  const lastUiRef = useRef(0);
  const modeRef = useRef(mode);
  const activeAnchorRef = useRef(activeAnchorIdx);
  const pointsRef = useRef(points);

  modeRef.current = mode;
  activeAnchorRef.current = activeAnchorIdx;
  pointsRef.current = points;

  const stopMic = useCallback(() => {
    setIsMicOn(false);
    setLockProgress(0);
    setLiveEst(null);
    setRmsLevel(0);
    stabilityRef.current.reset();

    if (procRef.current) {
      try {
        procRef.current.disconnect();
      } catch {
        // ignore
      }
      procRef.current.onaudioprocess = null;
      procRef.current = null;
    }
    if (zeroRef.current) {
      try {
        zeroRef.current.disconnect();
      } catch {
        // ignore
      }
      zeroRef.current = null;
    }
    if (sourceRef.current) {
      try {
        sourceRef.current.disconnect();
      } catch {
        // ignore
      }
      sourceRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => {
        t.onended = null;
        t.stop();
      });
      streamRef.current = null;
    }
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
    estRef.current = null;
  }, []);

  useEffect(() => {
    return () => stopMic();
  }, [stopMic]);

  const commitCapturedPoint = useCallback((midi: number, cents: number, freqHz: number, spread: number) => {
    const cleanPoint: PianoTuningPoint = {
      midi,
      cents: Math.round(cents * 10) / 10,
      freqHz: Math.round(freqHz * 100) / 100,
    };

    if (spread > 0) setMaxSpread((prev) => Math.max(prev, spread));

    if (modeRef.current === 'quick') {
      const refA4 = Math.max(410, Math.min(472, Math.round(a4HzFromCents(cents) * 10) / 10));
      setA4Hz(refA4);
      setPoints([]);
      setEnabled(true);
      setLastCapturedMsg(`La4 mesuré : ${fmtHz(refA4)} (${fmtCents(cents)})`);
      if (spread >= 8) setTolerance('wide');
      else if (spread >= 4.5) setTolerance((prev) => (prev === 'standard' ? 'soft' : prev));
      stabilityRef.current.reset();
      return;
    }

    const nextPts = [
      ...pointsRef.current.filter((p) => p.midi !== midi),
      cleanPoint,
    ].sort((a, b) => a.midi - b.midi);
    setPoints(nextPts);
    setEnabled(true);

    // Update representative A4 readout from curve
    const prof = buildProfileFromPoints(nextPts);
    setA4Hz(prof.a4Hz);
    if (prof.tolerance === 'wide') setTolerance('wide');
    else if (prof.tolerance === 'soft') setTolerance((prev) => (prev === 'standard' ? 'soft' : prev));

    setLastCapturedMsg(`${midiToNameFr(midi)} calibré : ${fmtHz(freqHz)} (${fmtCents(cents)})`);
    stabilityRef.current.reset();

    // Advance automatically to next uncaptured anchor in guided mode
    const nextIdx = CALIBRATION_ANCHORS.findIndex(
      (a, idx) => idx > activeAnchorRef.current && !nextPts.some((p) => p.midi === a.midi)
    );
    const wrapIdx =
      nextIdx >= 0
        ? nextIdx
        : CALIBRATION_ANCHORS.findIndex((a) => !nextPts.some((p) => p.midi === a.midi));
    if (wrapIdx >= 0) {
      setActiveAnchorIdx(wrapIdx);
    }
  }, []);

  const startMic = useCallback(async () => {
    setMicError('');
    setLastCapturedMsg('');
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setMicError('Le microphone n’est pas disponible sur ce navigateur.');
      return;
    }
    try {
      const AC =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new AC();
      audioCtxRef.current = ctx;
      if (ctx.state !== 'running') await ctx.resume().catch(() => {});

      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
          },
        });
      } catch {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      }
      if (ctx.state !== 'running') await ctx.resume().catch(() => {});
      streamRef.current = stream;

      const estimator = new PitchEstimator(ctx.sampleRate, TUNING_FFT_SIZE);
      estRef.current = estimator;
      ringRef.current.fill(0);
      writeRef.current = 0;
      hopRef.current = 0;
      stabilityRef.current.reset();

      const source = ctx.createMediaStreamSource(stream);
      const proc = ctx.createScriptProcessor(1024, 1, 1);
      const zero = ctx.createGain();
      zero.gain.value = 0;

      const hopTarget = Math.max(1024, Math.round(ctx.sampleRate * 0.045));
      const ordered = new Float32Array(TUNING_FFT_SIZE);

      proc.onaudioprocess = (e) => {
        const input = e.inputBuffer.getChannelData(0);
        e.outputBuffer.getChannelData(0).fill(0);

        const ring = ringRef.current;
        let w = writeRef.current;
        for (let i = 0; i < input.length; i++) {
          ring[w] = input[i];
          w = (w + 1) & (TUNING_FFT_SIZE - 1);
        }
        writeRef.current = w;
        hopRef.current += input.length;

        if (hopRef.current < hopTarget || !estRef.current) return;
        hopRef.current = 0;

        const part1 = TUNING_FFT_SIZE - w;
        ordered.set(ring.subarray(w), 0);
        ordered.set(ring.subarray(0, w), part1);

        const curMode = modeRef.current;
        const targetMidi =
          curMode === 'quick'
            ? 69
            : curMode === 'guided'
            ? CALIBRATION_ANCHORS[activeAnchorRef.current]?.midi ?? 69
            : null;

        const est = estRef.current.estimate(ordered, targetMidi);
        const nowMs = performance.now();
        const stab = stabilityRef.current.push(est, nowMs);

        if (stab.locked && targetMidi !== null && (curMode === 'guided' || curMode === 'quick')) {
          const refFreq = 440 * Math.pow(2, (targetMidi - 69) / 12);
          const lockedFreq = refFreq * Math.pow(2, stab.medianCents / 1200);
          commitCapturedPoint(targetMidi, stab.medianCents, lockedFreq, stab.spreadCents);
          return;
        }

        if (nowMs - lastUiRef.current >= 55) {
          lastUiRef.current = nowMs;
          let sumSq = 0;
          for (let i = 0; i < input.length; i++) sumSq += input[i] * input[i];
          setRmsLevel(Math.min(1, Math.sqrt(sumSq / input.length) * 8));
          setLiveEst(est);
          setLockProgress(stab.progress);
        }
      };

      source.connect(proc);
      proc.connect(zero);
      zero.connect(ctx.destination);
      sourceRef.current = source;
      procRef.current = proc;
      zeroRef.current = zero;
      setIsMicOn(true);
    } catch (err) {
      stopMic();
      const msg = err instanceof Error ? err.message : String(err);
      if (/denied|permission/i.test(msg)) {
        setMicError('Autorisez le microphone pour mesurer l’accordage de votre piano.');
      } else {
        setMicError(`Microphone indisponible : ${msg}`);
      }
    }
  }, [commitCapturedPoint, stopMic]);

  const handleManualCapture = () => {
    if (!liveEst) return;
    const targetMidi =
      mode === 'quick' ? 69 : CALIBRATION_ANCHORS[activeAnchorIdx]?.midi ?? liveEst.midi;
    commitCapturedPoint(targetMidi, liveEst.cents, liveEst.freqHz, 0);
  };

  const handleReset = () => {
    setEnabled(false);
    setA4Hz(440);
    setTolerance('standard');
    setPoints([]);
    setMaxSpread(0);
    setActiveAnchorIdx(0);
    setLastCapturedMsg('Réinitialisé au diapason standard (La4 = 440 Hz).');
    stabilityRef.current.reset();
  };

  const handleConfirm = () => {
    stopMic();
    let finalProfile: PianoTuningProfile;
    if (points.length >= 2 || (mode === 'guided' && points.length >= 1)) {
      const built = buildProfileFromPoints(points, tolerance);
      finalProfile = { ...built, enabled };
    } else {
      const built = buildA4OnlyProfile(a4Hz, tolerance);
      finalProfile = { ...built, enabled };
    }
    onSave(finalProfile);
    onClose();
  };

  const previewProfile = useMemo<PianoTuningProfile>(() => {
    if (points.length >= 1) {
      return { ...buildProfileFromPoints(points, tolerance), enabled: true };
    }
    return { ...buildA4OnlyProfile(a4Hz, tolerance), enabled: true };
  }, [points, a4Hz, tolerance]);

  const recommendedTol = useMemo(
    () => recommendTolerance(points, maxSpread),
    [points, maxSpread]
  );

  const globalCents = useMemo(() => centsBetween(a4Hz, 440), [a4Hz]);
  const activeAnchor = CALIBRATION_ANCHORS[activeAnchorIdx] || CALIBRATION_ANCHORS[2];

  // SVG 88-key tuning curve geometry
  const curveSvgPath = useMemo(() => {
    const w = 360;
    const h = 84;
    const midY = h / 2;
    const maxCents = 65;
    const samples: string[] = [];
    for (let midi = 21; midi <= 108; midi += 3) {
      const x = ((midi - 21) / (108 - 21)) * w;
      const c = Math.max(-maxCents, Math.min(maxCents, getKeyCentsOffset(midi, previewProfile)));
      const y = midY - (c / maxCents) * (h * 0.42);
      samples.push(`${midi === 21 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`);
    }
    return samples.join(' ');
  }, [previewProfile]);

  const tolBandHalfH = tolerance === 'wide' ? 22 : tolerance === 'soft' ? 14 : 7;
  const gaugeCents = Math.max(-60, Math.min(60, liveEst ? liveEst.cents : globalCents));
  const gaugePct = ((gaugeCents + 60) / 120) * 100;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-md"
      style={{
        paddingTop: 'calc(var(--app-safe-top) + 10px)',
        paddingBottom: 'calc(var(--safe-bottom) + 10px)',
        paddingLeft: 'calc(var(--safe-left) + 10px)',
        paddingRight: 'calc(var(--safe-right) + 10px)',
      }}
    >
      <div className="glass-dock relative flex max-h-full w-full max-w-2xl flex-col overflow-hidden rounded-3xl">
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-white/10 px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-full bg-amber-500/20 text-amber-300">
              <AudioWaveform className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-base font-semibold text-white">Accordage du piano</h2>
              <p className="text-xs text-slate-400">
                Adapte l’écoute micro aux pianos légèrement désaccordés ou anciens
              </p>
            </div>
          </div>
          <button
            onClick={() => {
              stopMic();
              onClose();
            }}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-white/5 text-slate-300 transition hover:bg-white/10"
            aria-label="Fermer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4 text-xs">
          {/* Enable switch */}
          <div className="flex items-center justify-between rounded-2xl border border-white/10 bg-[#0A0E19] px-4 py-3">
            <div>
              <div className="font-semibold text-white">Correction piano désaccordé</div>
              <div className="text-[11px] text-slate-400">
                {enabled
                  ? `Active · La4 ≈ ${fmtHz(a4Hz)} (${fmtCents(globalCents)})${points.length > 0 ? ` · ${points.length} note${points.length > 1 ? 's' : ''} mesurée${points.length > 1 ? 's' : ''}` : ''}`
                  : 'Désactivée (diapason de concert standard 440 Hz)'}
              </div>
            </div>
            <button
              onClick={() => setEnabled((v) => !v)}
              className={`rounded-full px-3.5 py-1.5 text-[11px] font-semibold transition ${
                enabled ? 'emerald-pill' : 'bg-white/10 text-slate-300 hover:bg-white/15'
              }`}
              aria-pressed={enabled}
            >
              {enabled ? 'Activée' : 'Désactivée'}
            </button>
          </div>

          {/* Calibration mode tabs */}
          <div className="grid grid-cols-3 gap-1.5 rounded-2xl bg-white/[0.04] p-1">
            {(
              [
                ['guided', 'Guidé (5 notes)'],
                ['quick', 'Rapide (La4)'],
                ['manual', 'Manuel (Hz)'],
              ] as [CalibMode, string][]
            ).map(([k, label]) => (
              <button
                key={k}
                onClick={() => {
                  setMode(k);
                  setLastCapturedMsg('');
                  stabilityRef.current.reset();
                  setLockProgress(0);
                  if (k === 'manual' && isMicOn) stopMic();
                }}
                className={`rounded-xl py-2 font-semibold transition ${
                  mode === k ? 'bg-[#4F6EF7] text-white shadow-sm' : 'text-slate-300 hover:bg-white/5'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {/* Guided 5-note anchor strip */}
          {mode === 'guided' && (
            <div className="space-y-2 rounded-2xl border border-white/10 bg-[#0A0E19] p-4">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-white">
                  1. Choisissez et jouez chaque note (sans pédale)
                </span>
                <span className="text-[11px] text-slate-400">
                  {points.length} / {CALIBRATION_ANCHORS.length}
                </span>
              </div>
              <div className="grid grid-cols-5 gap-1.5">
                {CALIBRATION_ANCHORS.map((a, idx) => {
                  const cap = points.find((p) => p.midi === a.midi);
                  const active = idx === activeAnchorIdx;
                  return (
                    <button
                      key={a.midi}
                      onClick={() => {
                        setActiveAnchorIdx(idx);
                        stabilityRef.current.reset();
                        setLockProgress(0);
                      }}
                      className={`flex flex-col items-center rounded-xl border px-1.5 py-2 transition ${
                        active
                          ? 'border-[#5B7CFF] bg-[#4F6EF7]/25 text-white'
                          : cap
                          ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200'
                          : 'border-white/10 bg-white/[0.03] text-slate-300 hover:bg-white/[0.07]'
                      }`}
                    >
                      <span className="flex items-center gap-1 font-bold">
                        {cap && <Check className="h-3 w-3 text-emerald-400" />}
                        {a.label}
                      </span>
                      <span className="mt-0.5 text-[9px] text-slate-400">{a.zone}</span>
                      <span className={`mt-1 font-mono text-[10px] ${cap ? 'text-emerald-300' : 'text-slate-500'}`}>
                        {cap ? fmtCents(cap.cents) : '—'}
                      </span>
                    </button>
                  );
                })}
              </div>
              <p className="text-[11px] text-slate-400">
                Cible actuelle : <strong className="text-white">{activeAnchor.label}</strong> ({activeAnchor.hint}). Tenez la note ~1 seconde.
              </p>
            </div>
          )}

          {/* Live microphone measurement panel (Guided & Quick modes) */}
          {mode !== 'manual' && (
            <div className="space-y-3 rounded-2xl border border-white/10 bg-[#0A0E19] p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <button
                  onClick={() => (isMicOn ? stopMic() : void startMic())}
                  className={`flex items-center gap-2 rounded-full px-4 py-2 font-semibold transition ${
                    isMicOn ? 'emerald-pill' : 'cobalt-pill'
                  }`}
                >
                  {isMicOn ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
                  <span>
                    {isMicOn
                      ? 'Arrêter la mesure'
                      : mode === 'quick'
                      ? 'Mesurer mon La4 au micro'
                      : 'Démarrer le calibrage micro'}
                  </span>
                </button>

                {isMicOn && liveEst && (
                  <button
                    onClick={handleManualCapture}
                    className="rounded-full border border-white/15 bg-white/8 px-3 py-1.5 text-[11px] font-medium text-white transition hover:bg-white/15"
                  >
                    Capturer maintenant
                  </button>
                )}
              </div>

              {micError && (
                <div className="rounded-xl border border-rose-500/40 bg-rose-950/60 px-3 py-2 text-[11px] text-rose-200">
                  {micError}
                </div>
              )}

              {lastCapturedMsg && (
                <div className="flex items-center gap-2 rounded-xl border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-[11px] text-emerald-200">
                  <Check className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                  <span>{lastCapturedMsg}</span>
                </div>
              )}

              {/* Live VU + cents deviation gauge */}
              <div className="space-y-2">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-slate-400">
                    {isMicOn
                      ? liveEst
                        ? `Détecté : ${midiToNameFr(mode === 'quick' ? 69 : activeAnchor.midi)} · ${fmtHz(liveEst.freqHz)}`
                        : 'En attente d’une note soutenue…'
                      : 'Micro inactif'}
                  </span>
                  <span
                    className={`font-mono font-semibold ${
                      liveEst
                        ? Math.abs(liveEst.cents) <= 8
                          ? 'text-emerald-300'
                          : 'text-amber-300'
                        : 'text-slate-400'
                    }`}
                  >
                    {fmtCents(liveEst ? liveEst.cents : globalCents)}
                  </span>
                </div>

                {/* Deviation bar */}
                <div className="relative h-5 overflow-hidden rounded-full bg-white/[0.06]">
                  <div className="absolute inset-y-0 left-1/2 w-px bg-emerald-400/70" />
                  <div className="absolute inset-y-0 left-1/4 w-px bg-white/10" />
                  <div className="absolute inset-y-0 left-3/4 w-px bg-white/10" />
                  <div
                    className={`absolute top-1/2 h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow transition-all duration-75 ${
                      Math.abs(gaugeCents) <= 8 ? 'bg-emerald-400' : 'bg-amber-400'
                    }`}
                    style={{ left: `${gaugePct}%` }}
                  />
                </div>
                <div className="flex justify-between font-mono text-[9px] text-slate-500">
                  <span>−60 ¢ (grave)</span>
                  <span>0 ¢ (440 Hz)</span>
                  <span>+60 ¢ (aigu)</span>
                </div>

                {/* VU & auto-lock progress */}
                {isMicOn && (
                  <div className="grid grid-cols-2 gap-3 pt-1">
                    <div>
                      <div className="mb-1 text-[10px] text-slate-500">Volume micro</div>
                      <div className="h-1.5 overflow-hidden rounded-full bg-white/10">
                        <div
                          className="h-full rounded-full bg-[#5B7CFF] transition-all duration-75"
                          style={{ width: `${Math.round(rmsLevel * 100)}%` }}
                        />
                      </div>
                    </div>
                    <div>
                      <div className="mb-1 text-[10px] text-slate-500">
                        Stabilité ({Math.round(lockProgress * 100)} %)
                      </div>
                      <div className="h-1.5 overflow-hidden rounded-full bg-white/10">
                        <div
                          className="h-full rounded-full bg-emerald-400 transition-all duration-75"
                          style={{ width: `${Math.round(lockProgress * 100)}%` }}
                        />
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Manual A4 slider */}
          {mode === 'manual' && (
            <div className="space-y-3 rounded-2xl border border-white/10 bg-[#0A0E19] p-4">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-white">Diapason La4 (A4)</span>
                <span className="font-mono text-sm font-bold text-[#A5BCFF]">
                  {fmtHz(a4Hz)} · {fmtCents(globalCents)}
                </span>
              </div>
              <input
                type="range"
                min={415}
                max={466}
                step={0.5}
                value={a4Hz}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  setA4Hz(v);
                  setPoints([]);
                  setEnabled(Math.abs(v - 440) >= 0.5 || tolerance !== 'standard');
                }}
                className="w-full accent-[#4F6EF7]"
              />
              <div className="flex flex-wrap gap-1.5">
                {A4_PRESETS.map((hz) => (
                  <button
                    key={hz}
                    onClick={() => {
                      setA4Hz(hz);
                      setPoints([]);
                      setEnabled(hz !== 440 || tolerance !== 'standard');
                    }}
                    className={`rounded-full px-3 py-1 text-[11px] font-medium transition ${
                      Math.abs(a4Hz - hz) < 0.3
                        ? 'bg-[#4F6EF7] text-white'
                        : 'bg-white/[0.06] text-slate-300 hover:bg-white/12'
                    }`}
                  >
                    {hz} Hz{hz === 440 ? ' (std)' : ''}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* 88-key tuning curve visualization */}
          <div className="rounded-2xl border border-white/10 bg-[#0A0E19] p-3.5">
            <div className="mb-1.5 flex items-center justify-between text-[11px]">
              <span className="font-medium text-slate-300">Courbe d’accordage (La0 → Do8)</span>
              <span className="font-mono text-slate-400">
                {points.length >= 2
                  ? `${points.length} zones interpolées`
                  : `Décalage global : ${fmtCents(globalCents)}`}
              </span>
            </div>
            <svg viewBox="0 0 360 84" className="h-20 w-full overflow-visible rounded-lg bg-[#0E1426]">
              {/* Shaded tolerance band */}
              <rect
                x="0"
                y={42 - tolBandHalfH}
                width="360"
                height={tolBandHalfH * 2}
                fill="rgba(79,110,247,0.12)"
              />
              {/* 0 cents reference line */}
              <line x1="0" y1="42" x2="360" y2="42" stroke="rgba(148,163,184,0.3)" strokeDasharray="4 4" />
              {/* Tuning curve */}
              <path d={curveSvgPath} fill="none" stroke="#60A5FA" strokeWidth="2.2" />
              {/* Anchor points */}
              {points.map((p) => {
                const x = ((p.midi - 21) / (108 - 21)) * 360;
                const c = Math.max(-65, Math.min(65, p.cents));
                const y = 42 - (c / 65) * (84 * 0.42);
                return (
                  <g key={p.midi}>
                    <circle cx={x} cy={y} r="4.5" fill="#34D399" stroke="#0E1426" strokeWidth="1.5" />
                  </g>
                );
              })}
            </svg>
            <div className="mt-1 flex justify-between text-[9px] text-slate-500">
              <span>Graves (La0)</span>
              <span>Médium (La4)</span>
              <span>Aigus (Do8)</span>
            </div>
          </div>

          {/* Tolerance selector */}
          <div className="rounded-2xl border border-white/10 bg-[#0A0E19] p-4">
            <div className="mb-2 flex items-center justify-between">
              <span className="font-semibold text-white">Tolérance d’accordage</span>
              {recommendedTol !== 'standard' && (
                <span className="flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-300">
                  <Sparkles className="h-3 w-3" />
                  Recommandée : {TOLERANCE_OPTIONS.find((t) => t.id === recommendedTol)?.label}
                </span>
              )}
            </div>
            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-3">
              {TOLERANCE_OPTIONS.map((opt) => {
                const active = tolerance === opt.id;
                return (
                  <button
                    key={opt.id}
                    onClick={() => {
                      setTolerance(opt.id);
                      if (opt.id !== 'standard') setEnabled(true);
                    }}
                    className={`rounded-xl border px-3 py-2 text-left transition ${
                      active
                        ? 'border-[#5B7CFF] bg-[#4F6EF7]/20 text-white'
                        : 'border-white/10 bg-white/[0.03] text-slate-300 hover:bg-white/[0.06]'
                    }`}
                  >
                    <div className="font-semibold">{opt.label}</div>
                    <div className="mt-0.5 text-[10px] text-slate-400">{opt.desc}</div>
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-t border-white/10 px-5 py-3.5">
          <button
            onClick={handleReset}
            className="flex items-center gap-1.5 rounded-full bg-white/5 px-3.5 py-2 text-xs font-medium text-slate-300 transition hover:bg-white/10"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            Réinitialiser (440 Hz)
          </button>
          <button
            onClick={handleConfirm}
            className="cobalt-pill flex items-center gap-1.5 rounded-full px-5 py-2 text-sm font-semibold transition hover:brightness-110"
          >
            <Check className="h-4 w-4" />
            Appliquer l’accordage
          </button>
        </div>
      </div>
    </div>
  );
}
