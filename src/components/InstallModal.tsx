import { Download, PlusSquare, Share, Smartphone, X } from 'lucide-react';

interface Props {
  canPromptInstall: boolean;
  onTriggerInstall: () => void;
  onClose: () => void;
}

export default function InstallModal({ canPromptInstall, onTriggerInstall, onClose }: Props) {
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
      <div className="glass-dock flex max-h-full w-full max-w-md flex-col overflow-hidden rounded-3xl">
        <div className="flex shrink-0 items-center justify-between border-b border-white/10 px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-full bg-[#4F6EF7]/20 text-[#93ADFF]">
              <Smartphone className="h-4 w-4" />
            </div>
            <h2 className="text-base font-semibold text-white">Installer sur votre iPhone</h2>
          </div>
          <button
            onClick={onClose}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-white/5 text-slate-300 hover:bg-white/10"
            aria-label="Fermer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto p-5 text-sm text-slate-300">
          {canPromptInstall ? (
            <button
              onClick={onTriggerInstall}
              className="cobalt-pill flex w-full items-center justify-center gap-2 rounded-2xl py-3 text-sm font-semibold"
            >
              <Download className="h-4 w-4" />
              Installer l’application maintenant
            </button>
          ) : null}

          <div className="space-y-3 rounded-2xl border border-white/10 bg-[#0A0E19] p-4">
            <div className="text-xs font-semibold uppercase tracking-wider text-slate-400">
              Sur iPhone / iPad (Safari)
            </div>
            <div className="flex items-start gap-3">
              <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[#4F6EF7]/20 text-xs font-bold text-[#93ADFF]">
                1
              </div>
              <p className="text-xs leading-relaxed">
                Touchez le bouton <Share className="mx-0.5 inline h-3.5 w-3.5 text-[#7C9BFF]" />{' '}
                <strong className="text-white">Partager</strong> en bas de Safari.
              </p>
            </div>
            <div className="flex items-start gap-3">
              <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[#4F6EF7]/20 text-xs font-bold text-[#93ADFF]">
                2
              </div>
              <p className="text-xs leading-relaxed">
                Choisissez <PlusSquare className="mx-0.5 inline h-3.5 w-3.5 text-[#7C9BFF]" />{' '}
                <strong className="text-white">Sur l’écran d’accueil</strong> puis <strong className="text-white">Ajouter</strong>.
              </p>
            </div>
            <div className="flex items-start gap-3">
              <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[#4F6EF7]/20 text-xs font-bold text-[#93ADFF]">
                3
              </div>
              <p className="text-xs leading-relaxed">
                Lancez <strong className="text-white">Pianotition</strong> depuis votre écran d’accueil, tournez l’iPhone{' '}
                <strong className="text-white">à l’horizontale</strong> et activez le micro pour le défilement automatique A4 !
              </p>
            </div>
          </div>

          <p className="text-xs leading-relaxed text-slate-400">
            Protection iPhone intégrée : une marge haute dédiée préserve automatiquement les commandes et la partition de la barre floutée de ~6 mm affichée par iOS ainsi que de la Dynamic Island (ajustable dans le calibrage A4).
          </p>
          <p className="text-xs text-slate-400">
            Astuce : une fois installée, les partitions consultées et le catalogue fonctionnent même sans connexion Internet.
          </p>
        </div>
      </div>
    </div>
  );
}
