import { useRef, useState, type DragEvent } from 'react';
import { CheckCircle2, FileMusic, Upload, X } from 'lucide-react';
import { importScoreFile } from '../lib/importScore';
import { DIFFICULTY_LABELS, type PianoScore } from '../types/score';

interface Props {
  onImport: (score: PianoScore, openImmediately: boolean) => Promise<void>;
  onClose: () => void;
}

export default function ImportModal({ onImport, onClose }: Props) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [dragging, setDragging] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [parsed, setParsed] = useState<PianoScore | null>(null);
  const [title, setTitle] = useState('');
  const [composer, setComposer] = useState('');

  const handleFile = async (file: File) => {
    setError('');
    setLoading(true);
    try {
      const score = await importScoreFile(file);
      setParsed(score);
      setTitle(score.title);
      setComposer(score.composer);
    } catch (err) {
      setParsed(null);
      setError(err instanceof Error ? err.message : 'Impossible de lire ce fichier.');
    } finally {
      setLoading(false);
    }
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    const f = e.dataTransfer.files?.[0];
    if (f) void handleFile(f);
  };

  const saveScore = async (openNow: boolean) => {
    if (!parsed) return;
    setLoading(true);
    try {
      await onImport(
        {
          ...parsed,
          title: title.trim() || parsed.title,
          composer: composer.trim() || parsed.composer,
        },
        openNow
      );
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erreur lors de l’enregistrement.');
      setLoading(false);
    }
  };

  const noteTotal = parsed ? parsed.measures.reduce((s, m) => s + m.notes.length, 0) : 0;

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
      <div className="glass-dock relative flex max-h-full w-full max-w-lg flex-col overflow-hidden rounded-3xl">
        <div className="flex shrink-0 items-center justify-between border-b border-white/10 px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-full bg-[#4F6EF7]/20 text-[#93ADFF]">
              <Upload className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-base font-semibold text-white">Importer une partition</h2>
              <p className="text-xs text-slate-400">Formats : .mxl, .musicxml, .xml, .mid, .midi, .krn</p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-white/5 text-slate-300 hover:bg-white/10"
            aria-label="Fermer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto p-5">
          {!parsed ? (
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={onDrop}
              onClick={() => inputRef.current?.click()}
              className={`flex cursor-pointer flex-col items-center justify-center rounded-2xl border-2 border-dashed px-6 py-10 text-center transition ${
                dragging
                  ? 'border-[#5B7CFF] bg-[#4F6EF7]/15'
                  : 'border-white/20 bg-white/[0.02] hover:border-[#5B7CFF]/60 hover:bg-white/[0.04]'
              }`}
            >
              <FileMusic className="mb-3 h-10 w-10 text-[#7C9BFF]" />
              <div className="text-sm font-medium text-white">
                {loading ? 'Analyse de la partition…' : 'Déposez votre fichier ici ou touchez pour choisir'}
              </div>
              <div className="mt-1.5 text-xs text-slate-400">
                La partition sera convertie immédiatement pour l’affichage A4 et le défilement par écoute (max 12 Mo).
              </div>
              <input
                ref={inputRef}
                type="file"
                accept=".mxl,.musicxml,.xml,.mid,.midi,.krn"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = '';
                  if (f) void handleFile(f);
                }}
              />
            </div>
          ) : (
            <div className="space-y-3">
              <div className="flex items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-2.5 text-xs text-emerald-200">
                <CheckCircle2 className="h-4 w-4 shrink-0" />
                <span>
                  {parsed.measures.length} mesures · {noteTotal} notes · {parsed.keyLabel} · Niveau {parsed.difficulty}/9 (
                  {DIFFICULTY_LABELS[parsed.difficulty]}, {parsed.pianoYears})
                </span>
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-400">Titre de l’œuvre</label>
                <input
                  value={title}
                  maxLength={160}
                  onChange={(e) => setTitle(e.target.value)}
                  className="w-full rounded-xl border border-white/15 bg-[#0A0E19] px-3.5 py-2 text-sm text-white outline-none focus:border-[#5B7CFF]"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-400">Compositeur</label>
                <input
                  value={composer}
                  maxLength={120}
                  onChange={(e) => setComposer(e.target.value)}
                  className="w-full rounded-xl border border-white/15 bg-[#0A0E19] px-3.5 py-2 text-sm text-white outline-none focus:border-[#5B7CFF]"
                />
              </div>
              <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
                <button
                  onClick={() => setParsed(null)}
                  className="rounded-full bg-white/5 px-4 py-2 text-xs font-medium text-slate-300 hover:bg-white/10"
                >
                  Changer de fichier
                </button>
                <button
                  onClick={() => void saveScore(false)}
                  disabled={loading}
                  className="glass-pill rounded-full px-4 py-2 text-xs font-medium text-white hover:bg-white/15"
                >
                  Ajouter
                </button>
                <button
                  onClick={() => void saveScore(true)}
                  disabled={loading}
                  className="cobalt-pill rounded-full px-5 py-2 text-xs font-semibold hover:brightness-110"
                >
                  Enregistrer et jouer
                </button>
              </div>
            </div>
          )}

          {error && (
            <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200">
              {error}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
