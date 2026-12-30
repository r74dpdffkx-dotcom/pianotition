import { gunzipSync } from 'fflate';
import type { CatalogResponse, PianoScore } from '../types/score';

const VALID_SCORE_ID = /^[a-z0-9][a-z0-9_-]{0,127}$/i;
const MAX_CACHED_SHARDS = 16;

interface ShardIndexV2 {
  version: number;
  shards: number;
  entries: Record<string, [shardIdx: number, offset: number, length: number]>;
}

let indexPromise: Promise<ShardIndexV2> | null = null;
const shardCache = new Map<number, Uint8Array>();

function resolveAssetUrl(relPath: string): string {
  return new URL(relPath, document.baseURI).toString();
}

function isGzipBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

function decodeMaybeGzipJson<T>(bytes: Uint8Array): T {
  const plain = isGzipBytes(bytes) ? gunzipSync(bytes) : bytes;
  const text = new TextDecoder('utf-8').decode(plain);
  return JSON.parse(text) as T;
}

async function fetchIndex(): Promise<ShardIndexV2> {
  if (indexPromise) return indexPromise;
  indexPromise = (async () => {
    const resp = await fetch(resolveAssetUrl('./data/scores.idx.json'));
    if (!resp.ok) {
      throw new Error('Index du catalogue indisponible.');
    }
    const raw = (await resp.json()) as Partial<ShardIndexV2>;
    if (raw?.version !== 2 || !raw.entries || typeof raw.entries !== 'object') {
      throw new Error('Format d’index invalide.');
    }
    const safeEntries = Object.create(null) as ShardIndexV2['entries'];
    for (const [key, val] of Object.entries(raw.entries)) {
      if (
        VALID_SCORE_ID.test(key) &&
        Array.isArray(val) &&
        val.length === 3 &&
        Number.isInteger(val[0]) &&
        Number.isInteger(val[1]) &&
        Number.isInteger(val[2]) &&
        val[0] >= 0 &&
        val[1] >= 0 &&
        val[2] > 0
      ) {
        safeEntries[key] = [val[0], val[1], val[2]];
      }
    }
    return {
      version: 2,
      shards: Number(raw.shards) || 64,
      entries: safeEntries,
    };
  })().catch((err) => {
    indexPromise = null;
    throw err;
  });
  return indexPromise;
}

async function fetchShard(shardIdx: number): Promise<Uint8Array> {
  const cached = shardCache.get(shardIdx);
  if (cached) {
    // Refresh LRU order
    shardCache.delete(shardIdx);
    shardCache.set(shardIdx, cached);
    return cached;
  }
  const shardName = `p${String(shardIdx).padStart(2, '0')}.pack`;
  const resp = await fetch(resolveAssetUrl(`./data/packs/${shardName}`));
  if (!resp.ok) {
    throw new Error('Impossible de télécharger ce lot de partitions.');
  }
  const bytes = new Uint8Array(await resp.arrayBuffer());
  shardCache.set(shardIdx, bytes);
  if (shardCache.size > MAX_CACHED_SHARDS) {
    const oldestKey = shardCache.keys().next().value;
    if (oldestKey !== undefined) shardCache.delete(oldestKey);
  }
  return bytes;
}

export async function fetchCatalog(): Promise<CatalogResponse> {
  const resp = await fetch(resolveAssetUrl('./data/catalog.json.gz'));
  if (!resp.ok) {
    throw new Error('Erreur réseau lors du chargement du catalogue.');
  }
  const bytes = new Uint8Array(await resp.arrayBuffer());
  const data = decodeMaybeGzipJson<CatalogResponse>(bytes);
  if (!data || !Array.isArray(data.scores)) {
    throw new Error('Catalogue invalide ou corrompu.');
  }
  return data;
}

export async function fetchScoreById(id: string): Promise<PianoScore> {
  if (!VALID_SCORE_ID.test(id)) {
    throw new Error('Identifiant de partition invalide.');
  }
  const index = await fetchIndex();
  const loc = index.entries[id];
  if (!loc) {
    throw new Error('Partition introuvable dans la bibliothèque.');
  }
  const [shardIdx, offset, length] = loc;
  const shard = await fetchShard(shardIdx);
  if (offset + length > shard.byteLength) {
    throw new Error('Données de partition incomplètes.');
  }
  const blob = shard.subarray(offset, offset + length);
  const sc = decodeMaybeGzipJson<PianoScore>(blob);
  if (!sc || !Array.isArray(sc.measures) || sc.measures.length === 0) {
    throw new Error('Partition invalide.');
  }
  return sc;
}
