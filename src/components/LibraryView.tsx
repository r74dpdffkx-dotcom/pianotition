import { useMemo, useState } from 'react';
import {
  AudioWaveform,
  BookOpen,
  ChevronRight,
  Clock,
  Download,
  Filter,
  Heart,
  Music2,
  Pin,
  Ruler,
  Search,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  DIFFICULTY_LABELS,
  PIANO_YEARS_ORDER,
  type CatalogEntry,
  type CatalogResponse,
  type PianoTuningProfile,
  type PianoYearsLabel,
  type UserFavoriteRecord,
} from '../types/score';

interface Props {
  catalog: CatalogResponse | null;
  loading: boolean;
  userScores: CatalogEntry[];
  favorites: Record<string, UserFavoriteRecord>;
  pxPerMm: number;
  isCalibrated: boolean;
  pianoTuning: PianoTuningProfile;
  onOpenScore: (entry: CatalogEntry) => void;
  onToggleFavorite: (scoreId: string) => void;
  onTogglePin: (scoreId: string) => void;
  onDeleteUserScore: (scoreId: string) => void;
  onOpenImport: () => void;
  onOpenCalibration: () => void;
  onOpenTuning: () => void;
  onOpenInstall: () => void;
}

type LibraryTab =
  | 'all'
  | 'pinned'
  | 'composers'
  | 'years'
  | 'difficulty'
  | 'eras'
  | 'forms'
  | 'favorites'
  | 'imports';

type SortKey = 'composer' | 'title' | 'difficulty_asc' | 'difficulty_desc' | 'duration_asc' | 'duration_desc';

function norm(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function fmtDuration(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

const FEATURED_COMPOSERS = [
  'Johann Sebastian Bach',
  'Wolfgang Amadeus Mozart',
  'Ludwig van Beethoven',
  'Frédéric Chopin',
  'Claude Debussy',
  'Domenico Scarlatti',
  'Joseph Haydn',
  'Franz Liszt',
  'Franz Schubert',
  'Robert Schumann',
  'Edvard Grieg',
  'Erik Satie',
  'Scott Joplin',
  'Sergueï Rachmaninov',
  'Alexandre Scriabine',
  'Johannes Brahms',
];

const YEAR_COLORS: Record<PianoYearsLabel, string> = {
  '1re année': 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
  '2e année': 'bg-teal-500/15 text-teal-300 border-teal-500/30',
  '3e année': 'bg-sky-500/15 text-sky-300 border-sky-500/30',
  '4e année': 'bg-blue-500/15 text-blue-300 border-blue-500/30',
  '5–6 ans': 'bg-indigo-500/15 text-indigo-300 border-indigo-500/30',
  '7–8 ans': 'bg-violet-500/15 text-violet-300 border-violet-500/30',
  '9+ ans': 'bg-rose-500/15 text-rose-300 border-rose-500/30',
};

const PAGE_SIZE = 60;

export default function LibraryView({
  catalog,
  loading,
  userScores,
  favorites,
  pxPerMm,
  isCalibrated,
  pianoTuning,
  onOpenScore,
  onToggleFavorite,
  onTogglePin,
  onDeleteUserScore,
  onOpenImport,
  onOpenCalibration,
  onOpenTuning,
  onOpenInstall,
}: Props) {
  const [tab, setTab] = useState<LibraryTab>('all');
  const [query, setQuery] = useState('');
  const [selectedComposer, setSelectedComposer] = useState<string>('');
  const [selectedYear, setSelectedYear] = useState<string>('');
  const [selectedDiff, setSelectedDiff] = useState<number | null>(null);
  const [selectedEra, setSelectedEra] = useState<string>('');
  const [selectedForm, setSelectedForm] = useState<string>('');
  const [maxDuration, setMaxDuration] = useState<number | null>(null);
  const [sortBy, setSortBy] = useState<SortKey>('composer');
  const [showFilters, setShowFilters] = useState(false);
  const [page, setPage] = useState(1);

  const allScores = useMemo(() => {
    const base = catalog?.scores || [];
    const combined = [...userScores, ...base];
    return combined.map((s) => ({
      ...s,
      search:
        s.search ||
        norm(`${s.title} ${s.composer} ${s.catalogNum || ''} ${s.era} ${s.form} ${s.keyLabel} ${s.pianoYears} ${s.workTitle || ''}`),
    }));
  }, [catalog, userScores]);

  const composerMap = useMemo(() => {
    const m = new Map<string, { name: string; count: number; era: string }>();
    for (const s of allScores) {
      if (s.isUserImport) continue;
      const ex = m.get(s.composer);
      if (ex) ex.count++;
      else m.set(s.composer, { name: s.composer, count: 1, era: s.era });
    }
    return Array.from(m.values()).sort((a, b) => b.count - a.count);
  }, [allScores]);

  const featuredCards = useMemo(() => {
    const lookup = new Map(composerMap.map((c) => [c.name, c]));
    return FEATURED_COMPOSERS.map((name) => lookup.get(name)).filter(
      (x): x is { name: string; count: number; era: string } => Boolean(x)
    );
  }, [composerMap]);

  const filtered = useMemo(() => {
    const q = norm(query.trim());
    const tokens = q ? q.split(/\s+/) : [];
    const list = allScores.filter((s) => {
      if (tab === 'favorites' && !favorites[s.id]?.isFavorite) return false;
      if (tab === 'pinned' && !favorites[s.id]?.isPinned) return false;
      if (tab === 'imports' && !s.isUserImport) return false;
      if (selectedComposer && s.composer !== selectedComposer) return false;
      if (selectedYear && s.pianoYears !== selectedYear) return false;
      if (selectedDiff !== null && s.difficulty !== selectedDiff) return false;
      if (selectedEra && s.era !== selectedEra) return false;
      if (selectedForm && s.form !== selectedForm) return false;
      if (maxDuration !== null && s.durationSec > maxDuration) return false;
      if (tokens.length > 0) {
        const hay = s.search || '';
        for (const tk of tokens) {
          if (!hay.includes(tk)) return false;
        }
      }
      return true;
    });

    list.sort((a, b) => {
      if (tab === 'pinned') {
        const pa = favorites[a.id]?.pinnedAt ?? 0;
        const pb = favorites[b.id]?.pinnedAt ?? 0;
        if (pa !== pb) return pb - pa;
      }
      switch (sortBy) {
        case 'title':
          return a.title.localeCompare(b.title, 'fr');
        case 'difficulty_asc':
          return a.difficulty - b.difficulty || a.composer.localeCompare(b.composer, 'fr');
        case 'difficulty_desc':
          return b.difficulty - a.difficulty || a.composer.localeCompare(b.composer, 'fr');
        case 'duration_asc':
          return a.durationSec - b.durationSec;
        case 'duration_desc':
          return b.durationSec - a.durationSec;
        case 'composer':
        default:
          return a.composer.localeCompare(b.composer, 'fr') || a.title.localeCompare(b.title, 'fr');
      }
    });
    return list;
  }, [allScores, tab, query, selectedComposer, selectedYear, selectedDiff, selectedEra, selectedForm, maxDuration, sortBy, favorites]);

  const activeFiltersCount =
    (selectedComposer ? 1 : 0) +
    (selectedYear ? 1 : 0) +
    (selectedDiff !== null ? 1 : 0) +
    (selectedEra ? 1 : 0) +
    (selectedForm ? 1 : 0) +
    (maxDuration !== null ? 1 : 0);

  const resetFilters = () => {
    setSelectedComposer('');
    setSelectedYear('');
    setSelectedDiff(null);
    setSelectedEra('');
    setSelectedForm('');
    setMaxDuration(null);
    setQuery('');
    setPage(1);
  };

  const visibleSlice = filtered.slice(0, page * PAGE_SIZE);
  const favCount = useMemo(
    () => Object.values(favorites).filter((f) => f.isFavorite).length,
    [favorites]
  );
  const pinnedScores = useMemo(() => {
    const list = allScores.filter((s) => Boolean(favorites[s.id]?.isPinned));
    list.sort((a, b) => (favorites[b.id]?.pinnedAt ?? 0) - (favorites[a.id]?.pinnedAt ?? 0));
    return list;
  }, [allScores, favorites]);
  const pinCount = pinnedScores.length;

  // Quick-launch iconic starter works
  const starterPicks = useMemo(() => {
    if (!allScores.length) return [];
    const pickRules = [
      (s: CatalogEntry) => /bwv\s*846/i.test(s.catalogNum || '') && /prel/i.test(norm(s.title)),
      (s: CatalogEntry) => /mozart/i.test(s.composer) && /545/i.test(`${s.title} ${s.catalogNum}`),
      (s: CatalogEntry) => /beethoven/i.test(s.composer) && /elise|27.*2/i.test(norm(`${s.title} ${s.catalogNum}`)),
      (s: CatalogEntry) => /satie/i.test(s.composer) && /gymnop/i.test(norm(s.title)),
      (s: CatalogEntry) => /chopin/i.test(s.composer) && /op\.?\s*28/i.test(`${s.title} ${s.catalogNum}`),
      (s: CatalogEntry) => /debussy/i.test(s.composer) && /clair de lune|arabesque/i.test(norm(s.title)),
    ];
    const picked: CatalogEntry[] = [];
    const used = new Set<string>();
    for (const rule of pickRules) {
      const hit = allScores.find((s) => !used.has(s.id) && rule(s));
      if (hit) {
        used.add(hit.id);
        picked.push(hit);
      }
    }
    return picked;
  }, [allScores]);

  return (
    <div
      className="min-h-dvh w-full bg-[#090C15] pb-16 text-[#EEF2FF]"
      style={{
        paddingBottom: 'calc(var(--safe-bottom) + 64px)',
      }}
    >
      {/* Top sticky header protected below iPhone 6 mm blurred bar */}
      <header
        className="sticky top-0 z-30 border-b border-white/10 bg-[#090C15]/95 backdrop-blur-xl"
        style={{
          paddingTop: 'var(--app-safe-top)',
          paddingLeft: 'var(--safe-left)',
          paddingRight: 'var(--safe-right)',
        }}
      >
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-gradient-to-br from-[#5271FF] to-[#2F47BA] shadow-lg shadow-[#4F6EF7]/25">
              <Music2 className="h-5 w-5 text-white" />
            </div>
            <div>
              <h1 className="text-lg font-bold tracking-tight text-white">Pianotition</h1>
              <p className="text-[11px] text-slate-400">
                {loading
                  ? 'Chargement de la bibliothèque…'
                  : `${allScores.length.toLocaleString('fr-FR')} partitions · ${composerMap.length} compositeurs · Échelle A4`}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={onOpenTuning}
              className={`flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition ${
                pianoTuning.enabled
                  ? 'border border-amber-400/40 bg-amber-500/20 text-amber-200 hover:bg-amber-500/30'
                  : 'glass-pill text-slate-200 hover:bg-white/10'
              }`}
              title="Calibrer l'accordage du piano"
            >
              <AudioWaveform className="h-3.5 w-3.5" />
              <span>
                {pianoTuning.enabled ? `${Math.round(pianoTuning.a4Hz)} Hz` : 'Accord'}
              </span>
            </button>
            <button
              onClick={onOpenCalibration}
              className={`flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition ${
                isCalibrated ? 'emerald-pill' : 'glass-pill text-slate-200 hover:bg-white/10'
              }`}
            >
              <Ruler className="h-3.5 w-3.5" />
              <span>A4 · 7,0 mm</span>
            </button>
            <button
              onClick={onOpenInstall}
              className="glass-pill flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:bg-white/10"
            >
              <Download className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Installer</span>
            </button>
            <button
              onClick={onOpenImport}
              className="cobalt-pill flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-semibold transition hover:brightness-110"
            >
              <Upload className="h-3.5 w-3.5" />
              <span>Importer</span>
            </button>
          </div>
        </div>

        {/* Search bar + tabs */}
        <div className="mx-auto max-w-7xl space-y-2.5 px-4 pb-3 sm:px-6">
          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setPage(1);
                }}
                placeholder="Rechercher Bach, Mozart, Beethoven, Clair de lune, BWV 846, Op. 28…"
                className="w-full rounded-2xl border border-white/12 bg-[#121728] py-2.5 pl-10 pr-9 text-sm text-white placeholder-slate-500 outline-none transition focus:border-[#5B7CFF]"
              />
              {query && (
                <button
                  onClick={() => setQuery('')}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-full p-1 text-slate-400 hover:text-white"
                  aria-label="Effacer"
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>
            <button
              onClick={() => setShowFilters((v) => !v)}
              className={`glass-pill flex items-center gap-1.5 rounded-2xl px-3.5 py-2.5 text-xs font-medium transition ${
                showFilters || activeFiltersCount > 0 ? 'border-[#5B7CFF] text-[#A5BCFF]' : 'text-slate-300'
              }`}
            >
              <Filter className="h-4 w-4" />
              <span className="hidden sm:inline">Filtres</span>
              {activeFiltersCount > 0 && (
                <span className="rounded-full bg-[#4F6EF7] px-1.5 py-0.2 text-[10px] font-bold text-white">
                  {activeFiltersCount}
                </span>
              )}
            </button>
          </div>

          <div className="no-scrollbar flex items-center gap-1.5 overflow-x-auto pb-0.5">
            {(
              [
                ['all', 'Toutes les œuvres'],
                ['pinned', `Épinglées (${pinCount})`],
                ['composers', 'Par compositeur'],
                ['years', 'Par années de piano'],
                ['difficulty', 'Par difficulté'],
                ['eras', 'Par époque'],
                ['forms', 'Par forme'],
                ['favorites', `Favoris (${favCount})`],
                ['imports', `Mes partitions (${userScores.length})`],
              ] as [LibraryTab, string][]
            ).map(([k, label]) => (
              <button
                key={k}
                onClick={() => {
                  setTab(k);
                  setPage(1);
                }}
                className={`shrink-0 rounded-full px-3.5 py-1.5 text-xs font-medium transition ${
                  tab === k
                    ? 'bg-[#4F6EF7] text-white shadow-md shadow-[#4F6EF7]/30'
                    : 'bg-white/[0.05] text-slate-300 hover:bg-white/10'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </header>

      <main
        className="mx-auto max-w-7xl space-y-6 px-4 pt-5 sm:px-6"
        style={{
          paddingLeft: 'calc(var(--safe-left) + 16px)',
          paddingRight: 'calc(var(--safe-right) + 16px)',
        }}
      >
        {/* Optional expanded multi-facet filter panel */}
        {showFilters && (
          <section className="glass-dock rounded-3xl p-4">
            <div className="mb-3 flex items-center justify-between">
              <div className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                Filtres avancés
              </div>
              {activeFiltersCount > 0 && (
                <button
                  onClick={resetFilters}
                  className="text-xs font-medium text-[#93ADFF] hover:underline"
                >
                  Tout réinitialiser
                </button>
              )}
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div>
                <label className="mb-1 block text-[11px] text-slate-400">Compositeur</label>
                <select
                  value={selectedComposer}
                  onChange={(e) => {
                    setSelectedComposer(e.target.value);
                    setPage(1);
                  }}
                  className="w-full rounded-xl border border-white/12 bg-[#0A0E19] px-3 py-2 text-xs text-white"
                >
                  <option value="">Tous les compositeurs</option>
                  {composerMap.map((c) => (
                    <option key={c.name} value={c.name}>
                      {c.name} ({c.count})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-slate-400">Années de piano</label>
                <select
                  value={selectedYear}
                  onChange={(e) => {
                    setSelectedYear(e.target.value);
                    setPage(1);
                  }}
                  className="w-full rounded-xl border border-white/12 bg-[#0A0E19] px-3 py-2 text-xs text-white"
                >
                  <option value="">Tous les niveaux</option>
                  {PIANO_YEARS_ORDER.map((y) => (
                    <option key={y} value={y}>
                      {y}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-slate-400">Époque</label>
                <select
                  value={selectedEra}
                  onChange={(e) => {
                    setSelectedEra(e.target.value);
                    setPage(1);
                  }}
                  className="w-full rounded-xl border border-white/12 bg-[#0A0E19] px-3 py-2 text-xs text-white"
                >
                  <option value="">Toutes les époques</option>
                  {(catalog?.eras || []).map((er) => (
                    <option key={er.name} value={er.name}>
                      {er.name} ({er.count})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-slate-400">Forme musicale</label>
                <select
                  value={selectedForm}
                  onChange={(e) => {
                    setSelectedForm(e.target.value);
                    setPage(1);
                  }}
                  className="w-full rounded-xl border border-white/12 bg-[#0A0E19] px-3 py-2 text-xs text-white"
                >
                  <option value="">Toutes les formes</option>
                  {(catalog?.forms || []).map((fm) => (
                    <option key={fm.name} value={fm.name}>
                      {fm.name} ({fm.count})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-slate-400">Difficulté (1 à 9)</label>
                <select
                  value={selectedDiff ?? ''}
                  onChange={(e) => {
                    setSelectedDiff(e.target.value ? Number(e.target.value) : null);
                    setPage(1);
                  }}
                  className="w-full rounded-xl border border-white/12 bg-[#0A0E19] px-3 py-2 text-xs text-white"
                >
                  <option value="">Toutes difficultés</option>
                  {[1, 2, 3, 4, 5, 6, 7, 8, 9].map((d) => (
                    <option key={d} value={d}>
                      Niveau {d} — {DIFFICULTY_LABELS[d]}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-slate-400">Durée maximale</label>
                <select
                  value={maxDuration ?? ''}
                  onChange={(e) => {
                    setMaxDuration(e.target.value ? Number(e.target.value) : null);
                    setPage(1);
                  }}
                  className="w-full rounded-xl border border-white/12 bg-[#0A0E19] px-3 py-2 text-xs text-white"
                >
                  <option value="">Peu importe</option>
                  <option value="120">Moins de 2 min</option>
                  <option value="240">Moins de 4 min</option>
                  <option value="420">Moins de 7 min</option>
                  <option value="600">Moins de 10 min</option>
                </select>
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-slate-400">Trier par</label>
                <select
                  value={sortBy}
                  onChange={(e) => setSortBy(e.target.value as SortKey)}
                  className="w-full rounded-xl border border-white/12 bg-[#0A0E19] px-3 py-2 text-xs text-white"
                >
                  <option value="composer">Compositeur (A → Z)</option>
                  <option value="title">Titre (A → Z)</option>
                  <option value="difficulty_asc">Difficulté croissante</option>
                  <option value="difficulty_desc">Difficulté décroissante</option>
                  <option value="duration_asc">Durée croissante</option>
                  <option value="duration_desc">Durée décroissante</option>
                </select>
              </div>
            </div>
          </section>
        )}

        {/* Featured quick-browse shelf when on All tab without search */}
        {tab === 'all' && !query && activeFiltersCount === 0 && !loading && (
          <>
            {pinnedScores.length > 0 && (
              <section>
                <div className="mb-2.5 flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Pin className="h-4 w-4 text-amber-300" fill="currentColor" />
                    <h2 className="text-sm font-semibold text-white">
                      Partitions épinglées ({pinCount})
                    </h2>
                  </div>
                  {pinCount > 4 && (
                    <button
                      onClick={() => setTab('pinned')}
                      className="text-xs font-medium text-amber-300 hover:underline"
                    >
                      Tout voir
                    </button>
                  )}
                </div>
                <div className="no-scrollbar flex gap-2.5 overflow-x-auto pb-1">
                  {pinnedScores.map((s) => {
                    const lastM = favorites[s.id]?.lastMeasure ?? 0;
                    return (
                      <div
                        key={s.id}
                        className="group relative flex w-64 shrink-0 flex-col justify-between rounded-2xl border border-amber-400/30 bg-amber-500/[0.06] p-3.5 text-left transition hover:border-amber-300/60 hover:bg-amber-500/[0.11]"
                      >
                        <button
                          onClick={() => onOpenScore(s)}
                          className="w-full text-left"
                        >
                          <div className="flex items-center justify-between gap-2 pr-7">
                            <span className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${YEAR_COLORS[s.pianoYears]}`}>
                              {s.pianoYears}
                            </span>
                            {lastM > 1 ? (
                              <span className="rounded-full bg-amber-400/15 px-2 py-0.5 text-[10px] font-medium text-amber-200">
                                Mes. {lastM}
                              </span>
                            ) : (
                              <span className="text-[11px] text-slate-400">Niv. {s.difficulty}/9</span>
                            )}
                          </div>
                          <div className="mt-2 line-clamp-2 text-sm font-semibold text-white group-hover:text-amber-100">
                            {s.title}
                          </div>
                          <div className="mt-0.5 truncate text-xs text-slate-400">{s.composer}</div>
                          <div className="mt-3 flex items-center justify-between text-[11px] text-slate-400">
                            <span>{s.keyLabel} · {fmtDuration(s.durationSec)}</span>
                            <ChevronRight className="h-3.5 w-3.5 text-amber-300" />
                          </div>
                        </button>
                        <button
                          onClick={() => onTogglePin(s.id)}
                          className="absolute right-2.5 top-2.5 rounded-full bg-black/30 p-1.5 text-amber-300 transition hover:bg-black/50 hover:text-amber-100"
                          title="Désépingler"
                          aria-label="Désépingler cette partition"
                        >
                          <Pin className="h-3.5 w-3.5" fill="currentColor" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            <section>
              <div className="mb-2.5 flex items-center gap-2">
                <Sparkles className="h-4 w-4 text-[#7C9BFF]" />
                <h2 className="text-sm font-semibold text-white">Incontournables pour démarrer</h2>
              </div>
              <div className="no-scrollbar flex gap-2.5 overflow-x-auto pb-1">
                {starterPicks.map((s) => {
                  const isPin = Boolean(favorites[s.id]?.isPinned);
                  return (
                    <div
                      key={s.id}
                      className={`glass-pill group relative flex w-64 shrink-0 flex-col justify-between rounded-2xl p-3.5 text-left transition hover:border-[#5B7CFF]/60 hover:bg-[#1A223B] ${
                        isPin ? 'border-amber-400/35' : ''
                      }`}
                    >
                      <button onClick={() => onOpenScore(s)} className="w-full text-left">
                        <div className="flex items-center justify-between gap-2 pr-7">
                          <span className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${YEAR_COLORS[s.pianoYears]}`}>
                            {s.pianoYears}
                          </span>
                          <span className="text-[11px] text-slate-400">Niv. {s.difficulty}/9</span>
                        </div>
                        <div className="mt-2 line-clamp-2 text-sm font-semibold text-white group-hover:text-[#A5BCFF]">
                          {s.title}
                        </div>
                        <div className="mt-0.5 text-xs text-slate-400">{s.composer}</div>
                        <div className="mt-3 flex items-center justify-between text-[11px] text-slate-400">
                          <span>{s.keyLabel} · {fmtDuration(s.durationSec)}</span>
                          <ChevronRight className="h-3.5 w-3.5 text-[#7C9BFF]" />
                        </div>
                      </button>
                      <button
                        onClick={() => onTogglePin(s.id)}
                        className={`absolute right-2.5 top-2.5 rounded-full p-1.5 transition ${
                          isPin ? 'text-amber-300' : 'text-slate-500 hover:bg-white/10 hover:text-amber-200'
                        }`}
                        title={isPin ? 'Désépingler' : 'Épingler'}
                        aria-label={isPin ? 'Désépingler cette partition' : 'Épingler cette partition'}
                      >
                        <Pin className="h-3.5 w-3.5" fill={isPin ? 'currentColor' : 'none'} />
                      </button>
                    </div>
                  );
                })}
              </div>
            </section>

            <section>
              <div className="mb-2.5 flex items-center justify-between">
                <h2 className="text-sm font-semibold text-white">Grands Maîtres & Intégrales</h2>
                <button
                  onClick={() => setTab('composers')}
                  className="text-xs font-medium text-[#93ADFF] hover:underline"
                >
                  Voir les {composerMap.length} compositeurs
                </button>
              </div>
              <div className="no-scrollbar flex gap-2 overflow-x-auto pb-1">
                {featuredCards.map((c) => (
                  <button
                    key={c.name}
                    onClick={() => {
                      setSelectedComposer(c.name);
                      setPage(1);
                    }}
                    className="glass-pill shrink-0 rounded-2xl px-4 py-2.5 text-left transition hover:border-[#5B7CFF]/60 hover:bg-[#1B2440]"
                  >
                    <div className="text-xs font-semibold text-white">{c.name}</div>
                    <div className="mt-0.5 text-[11px] text-slate-400">
                      {c.count} partition{c.count > 1 ? 's' : ''} · {c.era}
                    </div>
                  </button>
                ))}
              </div>
            </section>
          </>
        )}

        {/* Facet browser grids on specialized tabs */}
        {tab === 'composers' && !selectedComposer && (
          <section className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
            {composerMap.map((c) => (
              <button
                key={c.name}
                onClick={() => {
                  setSelectedComposer(c.name);
                  setTab('all');
                  setPage(1);
                }}
                className="glass-pill flex items-center justify-between rounded-2xl px-4 py-3 text-left transition hover:border-[#5B7CFF]/60"
              >
                <div>
                  <div className="text-sm font-semibold text-white">{c.name}</div>
                  <div className="text-xs text-slate-400">{c.era}</div>
                </div>
                <span className="rounded-full bg-[#4F6EF7]/20 px-2.5 py-1 text-xs font-semibold text-[#A5BCFF]">
                  {c.count}
                </span>
              </button>
            ))}
          </section>
        )}

        {tab === 'years' && !selectedYear && (
          <section className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-7">
            {PIANO_YEARS_ORDER.map((y) => {
              const cnt = allScores.filter((s) => s.pianoYears === y).length;
              return (
                <button
                  key={y}
                  onClick={() => {
                    setSelectedYear(y);
                    setTab('all');
                    setPage(1);
                  }}
                  className={`rounded-2xl border p-4 text-left transition hover:brightness-115 ${YEAR_COLORS[y]}`}
                >
                  <div className="text-sm font-bold">{y}</div>
                  <div className="mt-1 text-xs opacity-85">{cnt} partitions</div>
                </button>
              );
            })}
          </section>
        )}

        {tab === 'difficulty' && selectedDiff === null && (
          <section className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            {[1, 2, 3, 4, 5, 6, 7, 8, 9].map((d) => {
              const cnt = allScores.filter((s) => s.difficulty === d).length;
              return (
                <button
                  key={d}
                  onClick={() => {
                    setSelectedDiff(d);
                    setTab('all');
                    setPage(1);
                  }}
                  className="glass-pill flex items-center justify-between rounded-2xl px-4 py-3.5 text-left transition hover:border-[#5B7CFF]/60"
                >
                  <div>
                    <div className="text-sm font-semibold text-white">
                      Niveau {d} · {DIFFICULTY_LABELS[d]}
                    </div>
                    <div className="mt-1 flex gap-0.5">
                      {Array.from({ length: 9 }).map((_, i) => (
                        <div
                          key={i}
                          className={`h-1.5 w-3 rounded-full ${i < d ? 'bg-[#5B7CFF]' : 'bg-white/10'}`}
                        />
                      ))}
                    </div>
                  </div>
                  <span className="text-xs font-semibold text-[#A5BCFF]">{cnt}</span>
                </button>
              );
            })}
          </section>
        )}

        {tab === 'eras' && !selectedEra && (
          <section className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-4">
            {(catalog?.eras || []).map((er) => (
              <button
                key={er.name}
                onClick={() => {
                  setSelectedEra(er.name);
                  setTab('all');
                  setPage(1);
                }}
                className="glass-pill flex items-center justify-between rounded-2xl px-4 py-3.5 text-left transition hover:border-[#5B7CFF]/60"
              >
                <span className="text-sm font-semibold text-white">{er.name}</span>
                <span className="text-xs font-semibold text-[#A5BCFF]">{er.count}</span>
              </button>
            ))}
          </section>
        )}

        {tab === 'forms' && !selectedForm && (
          <section className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-4">
            {(catalog?.forms || []).map((fm) => (
              <button
                key={fm.name}
                onClick={() => {
                  setSelectedForm(fm.name);
                  setTab('all');
                  setPage(1);
                }}
                className="glass-pill flex items-center justify-between rounded-2xl px-4 py-3 text-left transition hover:border-[#5B7CFF]/60"
              >
                <span className="text-sm font-medium text-white">{fm.name}</span>
                <span className="text-xs font-semibold text-[#A5BCFF]">{fm.count}</span>
              </button>
            ))}
          </section>
        )}

        {/* Active filter chips */}
        {activeFiltersCount > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            {selectedComposer && (
              <button
                onClick={() => setSelectedComposer('')}
                className="flex items-center gap-1 rounded-full bg-[#4F6EF7]/25 px-3 py-1 text-xs text-[#C7D7FF]"
              >
                {selectedComposer} <X className="h-3 w-3" />
              </button>
            )}
            {selectedYear && (
              <button
                onClick={() => setSelectedYear('')}
                className="flex items-center gap-1 rounded-full bg-[#4F6EF7]/25 px-3 py-1 text-xs text-[#C7D7FF]"
              >
                {selectedYear} <X className="h-3 w-3" />
              </button>
            )}
            {selectedDiff !== null && (
              <button
                onClick={() => setSelectedDiff(null)}
                className="flex items-center gap-1 rounded-full bg-[#4F6EF7]/25 px-3 py-1 text-xs text-[#C7D7FF]"
              >
                Niveau {selectedDiff} <X className="h-3 w-3" />
              </button>
            )}
            {selectedEra && (
              <button
                onClick={() => setSelectedEra('')}
                className="flex items-center gap-1 rounded-full bg-[#4F6EF7]/25 px-3 py-1 text-xs text-[#C7D7FF]"
              >
                {selectedEra} <X className="h-3 w-3" />
              </button>
            )}
            {selectedForm && (
              <button
                onClick={() => setSelectedForm('')}
                className="flex items-center gap-1 rounded-full bg-[#4F6EF7]/25 px-3 py-1 text-xs text-[#C7D7FF]"
              >
                {selectedForm} <X className="h-3 w-3" />
              </button>
            )}
            <button
              onClick={resetFilters}
              className="text-xs text-slate-400 hover:text-white"
            >
              Effacer tout
            </button>
          </div>
        )}

        {/* Score cards list */}
        {(tab === 'all' || tab === 'pinned' || tab === 'favorites' || tab === 'imports') && (
          <section>
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs text-slate-400">
                <BookOpen className="h-3.5 w-3.5" />
                <span>
                  {filtered.length.toLocaleString('fr-FR')} résultat{filtered.length > 1 ? 's' : ''}
                  {` · Calibrage ${pxPerMm.toFixed(2)} px/mm`}
                  {pianoTuning.enabled ? ` · Accord ${Math.round(pianoTuning.a4Hz)} Hz` : ''}
                </span>
              </div>
              <select
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as SortKey)}
                className="rounded-full border border-white/12 bg-[#121728] px-3 py-1 text-[11px] text-slate-300"
              >
                <option value="composer">Tri : Compositeur</option>
                <option value="title">Tri : Titre</option>
                <option value="difficulty_asc">Tri : Plus facile d’abord</option>
                <option value="difficulty_desc">Tri : Plus difficile d’abord</option>
                <option value="duration_asc">Tri : Plus court</option>
                <option value="duration_desc">Tri : Plus long</option>
              </select>
            </div>

            {loading ? (
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
                {Array.from({ length: 9 }).map((_, i) => (
                  <div key={i} className="h-24 animate-pulse rounded-2xl bg-white/[0.04]" />
                ))}
              </div>
            ) : visibleSlice.length === 0 ? (
              <div className="glass-pill rounded-3xl px-6 py-12 text-center">
                {tab === 'pinned' ? (
                  <Pin className="mx-auto mb-3 h-10 w-10 text-slate-500" />
                ) : (
                  <Music2 className="mx-auto mb-3 h-10 w-10 text-slate-500" />
                )}
                <div className="text-sm font-medium text-white">
                  {tab === 'pinned'
                    ? 'Aucune partition épinglée pour le moment'
                    : 'Aucune partition ne correspond à ces critères'}
                </div>
                <p className="mt-1 text-xs text-slate-400">
                  {tab === 'pinned'
                    ? 'Touchez l’épingle sur une carte ou dans le lecteur pour la retrouver ici instantanément.'
                    : tab === 'imports'
                    ? 'Importez vos propres fichiers MusicXML, MXL, MIDI ou Kern.'
                    : 'Essayez de modifier votre recherche ou de réinitialiser les filtres.'}
                </p>
                {tab === 'imports' ? (
                  <button
                    onClick={onOpenImport}
                    className="cobalt-pill mt-4 rounded-full px-5 py-2 text-xs font-semibold"
                  >
                    Importer une partition
                  </button>
                ) : tab === 'pinned' ? (
                  <button
                    onClick={() => setTab('all')}
                    className="cobalt-pill mt-4 rounded-full px-5 py-2 text-xs font-semibold"
                  >
                    Parcourir le catalogue
                  </button>
                ) : (
                  <button
                    onClick={resetFilters}
                    className="glass-pill mt-4 rounded-full px-4 py-2 text-xs font-medium text-white"
                  >
                    Réinitialiser les filtres
                  </button>
                )}
              </div>
            ) : (
              <>
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
                  {visibleSlice.map((s) => {
                    const isFav = Boolean(favorites[s.id]?.isFavorite);
                    const isPin = Boolean(favorites[s.id]?.isPinned);
                    return (
                      <div
                        key={s.id}
                        className={`glass-pill group flex flex-col justify-between rounded-2xl p-3.5 transition hover:border-[#5B7CFF]/55 hover:bg-[#19213A] ${
                          isPin ? 'border-amber-400/35 bg-amber-500/[0.04]' : ''
                        }`}
                      >
                        <button onClick={() => onOpenScore(s)} className="w-full text-left">
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-sm font-semibold text-white group-hover:text-[#A5BCFF]">
                                {s.title}
                              </div>
                              <div className="mt-0.5 truncate text-xs text-slate-400">
                                {s.composer}
                                {s.catalogNum ? ` · ${s.catalogNum}` : ''}
                              </div>
                            </div>
                          </div>
                          <div className="mt-2.5 flex flex-wrap items-center gap-1.5 text-[10px]">
                            <span className={`rounded-full border px-2 py-0.5 font-medium ${YEAR_COLORS[s.pianoYears]}`}>
                              {s.pianoYears}
                            </span>
                            <span className="rounded-full bg-white/[0.06] px-2 py-0.5 text-slate-300">
                              Niv. {s.difficulty}/9
                            </span>
                            <span className="rounded-full bg-white/[0.06] px-2 py-0.5 text-slate-300">
                              {s.keyLabel}
                            </span>
                            <span className="rounded-full bg-white/[0.06] px-2 py-0.5 text-slate-400">
                              {s.form}
                            </span>
                          </div>
                        </button>

                        <div className="mt-2.5 flex items-center justify-between border-t border-white/[0.06] pt-2 text-[11px] text-slate-400">
                          <span className="flex items-center gap-2">
                            <span className="flex items-center gap-1">
                              <Clock className="h-3 w-3" /> {fmtDuration(s.durationSec)}
                            </span>
                            <span>{s.measures} mes.</span>
                          </span>
                          <div className="flex items-center gap-1">
                            {s.isUserImport && (
                              <button
                                onClick={() => onDeleteUserScore(s.id)}
                                className="rounded-full p-1 text-slate-500 hover:bg-rose-500/15 hover:text-rose-300"
                                aria-label="Supprimer cette partition"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            )}
                            <button
                              onClick={() => onTogglePin(s.id)}
                              className={`rounded-full p-1 transition ${
                                isPin ? 'text-amber-300' : 'text-slate-500 hover:text-amber-200'
                              }`}
                              title={isPin ? 'Désépingler' : 'Épingler'}
                              aria-label={isPin ? 'Désépingler cette partition' : 'Épingler cette partition'}
                            >
                              <Pin className="h-3.5 w-3.5" fill={isPin ? 'currentColor' : 'none'} />
                            </button>
                            <button
                              onClick={() => onToggleFavorite(s.id)}
                              className={`rounded-full p-1 transition ${
                                isFav ? 'text-rose-400' : 'text-slate-500 hover:text-rose-300'
                              }`}
                              aria-label={isFav ? 'Retirer des favoris' : 'Ajouter aux favoris'}
                            >
                              <Heart className="h-3.5 w-3.5" fill={isFav ? 'currentColor' : 'none'} />
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>

                {visibleSlice.length < filtered.length && (
                  <div className="mt-6 flex justify-center">
                    <button
                      onClick={() => setPage((p) => p + 1)}
                      className="glass-pill rounded-full px-6 py-2.5 text-xs font-semibold text-white transition hover:bg-white/15"
                    >
                      Afficher plus ({(filtered.length - visibleSlice.length).toLocaleString('fr-FR')} restantes)
                    </button>
                  </div>
                )}
              </>
            )}
          </section>
        )}
      </main>
    </div>
  );
}
