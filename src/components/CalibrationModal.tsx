import { useMemo, useState } from 'react';
import { Check, CreditCard, RotateCcw, Ruler, Smartphone, X } from 'lucide-react';
import {
  A4_STAFF_HEIGHT_MM,
  CREDIT_CARD_HEIGHT_MM,
  CREDIT_CARD_WIDTH_MM,
  DEVICE_PROFILES,
  detectDeviceProfile,
  getStaffHeightPx,
  getVisibleWidthMm,
} from '../lib/a4Calibration';
import type { IosTopBarMode, UserPreferences } from '../types/score';

interface Props {
  prefs: UserPreferences;
  onSave: (next: Partial<UserPreferences>) => void;
  onClose: () => void;
}

const TOP_BAR_OPTIONS: { id: IosTopBarMode; label: string; desc: string }[] = [
  { id: 'auto', label: 'Auto (iOS installé)', desc: 'Actif automatiquement en appli iPhone' },
  { id: 'always', label: 'Toujours (6 mm)', desc: 'Force la marge de protection (42 px)' },
  { id: 'off', label: 'Désactivée', desc: 'Plein écran sans marge haute' },
];

export default function CalibrationModal({ prefs, onSave, onClose }: Props) {
  const [pxPerMm, setPxPerMm] = useState(prefs.pxPerMm);
  const [profileId, setProfileId] = useState(prefs.deviceProfileId);
  const [zoom, setZoom] = useState(prefs.zoomFactor);
  const [iosTopBarMode, setIosTopBarMode] = useState<IosTopBarMode>(prefs.iosTopBarMode || 'auto');

  const cardWidthPx = useMemo(() => pxPerMm * CREDIT_CARD_WIDTH_MM, [pxPerMm]);
  const cardHeightPx = useMemo(() => pxPerMm * CREDIT_CARD_HEIGHT_MM, [pxPerMm]);
  const staffHeightPx = useMemo(() => getStaffHeightPx(pxPerMm, zoom), [pxPerMm, zoom]);
  const visibleMm = useMemo(
    () => getVisibleWidthMm(typeof window !== 'undefined' ? window.innerWidth : 844, pxPerMm),
    [pxPerMm]
  );

  const applyProfile = (id: string) => {
    const p = DEVICE_PROFILES.find((x) => x.id === id);
    if (!p) return;
    setProfileId(p.id);
    setPxPerMm(p.cssPxPerMm);
  };

  const resetAuto = () => {
    const det = detectDeviceProfile();
    setProfileId(det.id);
    setPxPerMm(det.cssPxPerMm);
    setZoom(1.0);
    setIosTopBarMode('auto');
  };

  const handleConfirm = () => {
    onSave({
      pxPerMm,
      deviceProfileId: profileId,
      zoomFactor: zoom,
      iosTopBarMode,
      isCalibrated: true,
    });
    onClose();
  };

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
        <div className="flex shrink-0 items-center justify-between border-b border-white/10 px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-full bg-[#4F6EF7]/20 text-[#93ADFF]">
              <Ruler className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-base font-semibold text-white">Calibrage physique A4 (1:1)</h2>
              <p className="text-xs text-slate-400">
                Portée imprimée standard = {A4_STAFF_HEIGHT_MM.toFixed(1).replace('.', ',')} mm (1,75 mm par interligne)
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-white/5 text-slate-300 transition hover:bg-white/10"
            aria-label="Fermer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4">
          {/* Device profile quick selector */}
          <div>
            <label className="mb-2 block text-xs font-medium uppercase tracking-wider text-slate-400">
              Profil d’écran détecté
            </label>
            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
              {DEVICE_PROFILES.map((p) => {
                const active = p.id === profileId;
                return (
                  <button
                    key={p.id}
                    onClick={() => applyProfile(p.id)}
                    className={`rounded-xl border px-3 py-2 text-left text-xs transition ${
                      active
                        ? 'border-[#5B7CFF] bg-[#4F6EF7]/20 text-white'
                        : 'border-white/10 bg-white/[0.03] text-slate-300 hover:bg-white/[0.06]'
                    }`}
                  >
                    <div className="font-medium">{p.label}</div>
                    <div className="mt-0.5 text-[11px] text-slate-400">{p.cssPxPerMm.toFixed(2)} px/mm</div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* iPhone 6 mm translucent top bar protection */}
          <div className="rounded-2xl border border-white/10 bg-[#0A0E19] p-4">
            <div className="mb-2.5 flex items-center gap-2 text-xs font-medium text-white">
              <Smartphone className="h-4 w-4 text-[#7C9BFF]" />
              <span>Marge barre haute iPhone (6 mm)</span>
            </div>
            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-3">
              {TOP_BAR_OPTIONS.map((opt) => {
                const active = iosTopBarMode === opt.id;
                return (
                  <button
                    key={opt.id}
                    onClick={() => setIosTopBarMode(opt.id)}
                    className={`rounded-xl border px-3 py-2 text-left text-xs transition ${
                      active
                        ? 'border-[#5B7CFF] bg-[#4F6EF7]/20 text-white'
                        : 'border-white/10 bg-white/[0.03] text-slate-300 hover:bg-white/[0.06]'
                    }`}
                  >
                    <div className="font-medium">{opt.label}</div>
                    <div className="mt-0.5 text-[10px] text-slate-400">{opt.desc}</div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Credit card calibration visual */}
          <div className="rounded-2xl border border-white/10 bg-[#0A0E19] p-4">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs text-slate-300">
                <CreditCard className="h-4 w-4 text-[#7C9BFF]" />
                <span>Posez une carte bancaire (85,6 × 54,0 mm) sur le rectangle</span>
              </div>
              <span className="rounded-full bg-white/5 px-2.5 py-0.5 text-[11px] font-medium text-emerald-300">
                {pxPerMm.toFixed(2)} px/mm · ~{Math.round(visibleMm)} mm visibles
              </span>
            </div>

            <div className="overflow-x-auto py-2">
              <div
                style={{
                  width: `${Math.min(720, Math.max(180, cardWidthPx))}px`,
                  height: `${Math.min(340, Math.max(110, cardHeightPx * 0.55))}px`,
                }}
                className="relative mx-auto flex flex-col items-center justify-center rounded-xl border-2 border-dashed border-[#5B7CFF]/80 bg-[#4F6EF7]/10 transition-all"
              >
                <div className="text-xs font-semibold text-[#A5BCFF]">85,6 mm</div>
                <div className="mt-0.5 text-[10px] text-slate-400">Largeur carte bancaire standard</div>
                <div className="mt-2 h-0.5 w-full bg-[#5B7CFF]/40" />
              </div>
            </div>

            <div className="mt-3">
              <div className="mb-1 flex justify-between text-xs text-slate-400">
                <span>Ajuster la largeur réelle</span>
                <span className="font-mono text-white">{(pxPerMm * 4).toFixed(2)} px / 4 mm</span>
              </div>
              <input
                type="range"
                min={3.0}
                max={8.5}
                step={0.01}
                value={pxPerMm}
                onChange={(e) => {
                  setPxPerMm(Number(e.target.value));
                  setProfileId('custom');
                }}
                className="w-full accent-[#4F6EF7]"
              />
            </div>

            {/* Live ruler 0..10 cm with exact width matching ticks */}
            <div className="mt-4 overflow-x-auto px-3">
              <div
                className="relative h-8 border-t border-white/30"
                style={{ width: `${100 * pxPerMm}px` }}
              >
                {Array.from({ length: 11 }).map((_, cm) => (
                  <div
                    key={cm}
                    className="absolute top-0 flex flex-col items-center"
                    style={{ left: `${cm * 10 * pxPerMm}px` }}
                  >
                    <div className="h-3 w-px bg-white/70" />
                    <span className="mt-0.5 -translate-x-1/2 text-[9px] text-slate-400">{cm}</span>
                  </div>
                ))}
                {Array.from({ length: 20 }).map((_, i) => (
                  <div
                    key={i}
                    className="absolute top-0 h-1.5 w-px bg-white/30"
                    style={{ left: `${(i * 5 + 2.5) * pxPerMm}px` }}
                  />
                ))}
              </div>
            </div>
          </div>

          {/* Sample A4 staff preview */}
          <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-white/10 bg-[#0A0E19] px-4 py-3">
            <div>
              <div className="text-xs font-medium text-white">Portée témoin (5 lignes)</div>
              <div className="text-[11px] text-slate-400">
                Hauteur affichée : {(A4_STAFF_HEIGHT_MM * zoom).toFixed(1).replace('.', ',')} mm ({staffHeightPx.toFixed(1)} px)
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <span className="text-[11px] text-slate-400">Zoom confort :</span>
                {[0.85, 1.0, 1.15, 1.3].map((z) => (
                  <button
                    key={z}
                    onClick={() => setZoom(z)}
                    className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium transition ${
                      Math.abs(zoom - z) < 0.02
                        ? 'bg-[#4F6EF7] text-white'
                        : 'bg-white/5 text-slate-300 hover:bg-white/10'
                    }`}
                  >
                    {Math.round(z * 100)} %
                  </button>
                ))}
              </div>
            </div>
            <div className="relative flex h-16 w-40 items-center justify-center rounded-lg bg-[#11182B]">
              <div className="relative w-32" style={{ height: `${staffHeightPx}px` }}>
                {[0, 1, 2, 3, 4].map((line) => (
                  <div
                    key={line}
                    className="absolute left-0 right-0 bg-slate-200/80"
                    style={{ top: `${(line / 4) * 100}%`, height: '1px' }}
                  />
                ))}
                <span
                  className="bravura-glyph absolute left-1 text-white"
                  style={{
                    fontSize: `${staffHeightPx}px`,
                    lineHeight: 0,
                    top: `${(3 / 4) * 100}%`,
                  }}
                >
                  &#xE050;
                </span>
                <span
                  className="bravura-glyph absolute left-14 text-[#60A5FA]"
                  style={{
                    fontSize: `${staffHeightPx}px`,
                    lineHeight: 0,
                    top: `${(2 / 4) * 100}%`,
                  }}
                >
                  &#xE0A4;
                </span>
                <span
                  className="bravura-glyph absolute left-22 text-white"
                  style={{
                    fontSize: `${staffHeightPx}px`,
                    lineHeight: 0,
                    top: `${(1 / 4) * 100}%`,
                  }}
                >
                  &#xE0A3;
                </span>
              </div>
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center justify-between gap-3 border-t border-white/10 px-5 py-3.5">
          <button
            onClick={resetAuto}
            className="flex items-center gap-1.5 rounded-full bg-white/5 px-3.5 py-2 text-xs font-medium text-slate-300 transition hover:bg-white/10"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            Réinitialiser auto
          </button>
          <button
            onClick={handleConfirm}
            className="cobalt-pill flex items-center gap-1.5 rounded-full px-5 py-2 text-sm font-semibold transition hover:brightness-110"
          >
            <Check className="h-4 w-4" />
            Valider l’échelle A4
          </button>
        </div>
      </div>
    </div>
  );
}
