import express from 'express';
import compression from 'compression';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1';

const PUBLIC_DIR = path.join(__dirname, 'public');
const DIST_DIR = path.join(__dirname, 'dist');
const DATA_DIR = path.join(PUBLIC_DIR, 'data');
const PACKS_DIR = path.join(DATA_DIR, 'packs');
const IDX_PATH = path.join(DATA_DIR, 'scores.idx.json');
const CATALOG_GZ_PATH = path.join(DATA_DIR, 'catalog.json.gz');

const VALID_SCORE_ID = /^[a-z0-9][a-z0-9_-]{0,127}$/i;

const CSP_HEADER = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "media-src 'self' blob:",
  "worker-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join('; ');

let scoreIndex = Object.create(null);
let scoresCount = 0;
let shardHandles = new Map();
let catalogGzBuffer = null;
let catalogJsonBuffer = null;

async function initDataStore() {
  if (fs.existsSync(IDX_PATH)) {
    const rawIdx = JSON.parse(await fsp.readFile(IDX_PATH, 'utf8'));
    if (rawIdx && rawIdx.version === 2 && rawIdx.entries && typeof rawIdx.entries === 'object') {
      const safe = Object.create(null);
      for (const [key, val] of Object.entries(rawIdx.entries)) {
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
          safe[key] = val;
        }
      }
      scoreIndex = safe;
      scoresCount = Object.keys(scoreIndex).length;
    }
  }
  if (fs.existsSync(CATALOG_GZ_PATH)) {
    catalogGzBuffer = await fsp.readFile(CATALOG_GZ_PATH);
  }
}

async function getShardHandle(shardIdx) {
  let handle = shardHandles.get(shardIdx);
  if (handle) return handle;
  const shardPath = path.join(PACKS_DIR, `p${String(shardIdx).padStart(2, '0')}.pack`);
  handle = await fsp.open(shardPath, 'r');
  shardHandles.set(shardIdx, handle);
  return handle;
}

const app = express();
app.disable('x-powered-by');

app.use((req, res, next) => {
  res.setHeader('Content-Security-Policy', CSP_HEADER);
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'microphone=(self), midi=(self), camera=(), geolocation=()');
  if (req.secure || req.headers['x-forwarded-proto'] === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

app.use(
  compression({
    filter: (req, res) => {
      if (
        req.path === '/api/catalog' ||
        req.path.startsWith('/api/scores/') ||
        req.path.endsWith('.gz') ||
        req.path.endsWith('.pack')
      ) {
        return false;
      }
      return compression.filter(req, res);
    },
  })
);

app.get('/api/health', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ok: true, scoresCount });
});

app.get('/api/catalog', (req, res) => {
  if (!catalogGzBuffer) {
    res.status(503).json({ error: 'Catalogue indisponible' });
    return;
  }
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.setHeader('Vary', 'Accept-Encoding');
  const accept = String(req.headers['accept-encoding'] || '');
  if (accept.includes('gzip')) {
    res.setHeader('Content-Encoding', 'gzip');
    res.send(catalogGzBuffer);
  } else {
    if (!catalogJsonBuffer) {
      catalogJsonBuffer = zlib.gunzipSync(catalogGzBuffer);
    }
    res.send(catalogJsonBuffer);
  }
});

app.get('/api/scores/:id', async (req, res) => {
  const id = String(req.params.id || '');
  if (!VALID_SCORE_ID.test(id)) {
    res.status(400).json({ error: 'Identifiant de partition invalide' });
    return;
  }
  const entry = scoreIndex[id];
  if (!entry) {
    res.status(404).json({ error: 'Partition introuvable' });
    return;
  }
  const [shardIdx, offset, length] = entry;
  try {
    const handle = await getShardHandle(shardIdx);
    const buf = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buf, 0, length, offset);
    if (bytesRead !== length) {
      res.status(500).json({ error: 'Lecture incomplète de la partition' });
      return;
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('Vary', 'Accept-Encoding');
    const accept = String(req.headers['accept-encoding'] || '');
    if (accept.includes('gzip')) {
      res.setHeader('Content-Encoding', 'gzip');
      res.send(buf);
    } else {
      res.send(zlib.gunzipSync(buf));
    }
  } catch (err) {
    console.error('Error reading score', id, err);
    res.status(500).json({ error: 'Erreur interne' });
  }
});

app.use(
  '/fonts',
  express.static(path.join(PUBLIC_DIR, 'fonts'), {
    maxAge: '365d',
    immutable: true,
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('.woff2')) {
        res.setHeader('Content-Type', 'font/woff2');
      }
    },
  })
);

app.use(
  express.static(PUBLIC_DIR, {
    maxAge: '7d',
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('sw.js') || filePath.endsWith('.webmanifest')) {
        res.setHeader('Cache-Control', 'no-cache');
      } else if (filePath.endsWith('.pack')) {
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      } else if (filePath.endsWith('catalog.json.gz')) {
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Cache-Control', 'public, max-age=3600');
      } else if (filePath.endsWith('scores.idx.json')) {
        res.setHeader('Cache-Control', 'public, max-age=3600');
      }
    },
  })
);

if (fs.existsSync(DIST_DIR)) {
  app.use(
    express.static(DIST_DIR, {
      maxAge: '1h',
      setHeaders: (res, filePath) => {
        if (filePath.includes(`${path.sep}assets${path.sep}`)) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        } else if (filePath.endsWith('.html')) {
          res.setHeader('Cache-Control', 'no-cache');
        }
      },
    })
  );
  app.get('/{*splat}', (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(DIST_DIR, 'index.html'));
  });
} else {
  app.get('/', (_req, res) => {
    res.type('text/plain').send('Pianotition build manquant. Exécutez bun run build.');
  });
}

// Generic error handler — never leak stack traces
app.use((err, _req, res, _next) => {
  console.error('Unhandled server error:', err?.message || err);
  if (!res.headersSent) {
    res.status(500).json({ error: 'Erreur interne' });
  }
});

await initDataStore();
const server = app.listen(PORT, HOST, () => {
  console.log(`Pianotition server ready (${scoresCount} scores) at http://localhost:${PORT}`);
});

async function shutdown() {
  server.close();
  for (const handle of shardHandles.values()) {
    try {
      await handle.close();
    } catch {
      // ignore
    }
  }
  shardHandles.clear();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
