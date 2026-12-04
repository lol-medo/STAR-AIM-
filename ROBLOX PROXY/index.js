// StarAim AI proxy — Express 5 + CJS.
// Works both locally (`node index.js`) and on Vercel (serverless function).

const express = require('express');
const path = require('path');
const fs = require('fs');

// ─── tiny .env loader (replaces dotenv) — no-op if .env doesn't exist ──────
(function loadDotEnv() {
  try {
    const p = path.join(__dirname, '.env');
    if (!fs.existsSync(p)) return;
    for (const raw of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq < 0) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!(key in process.env)) process.env[key] = val;
    }
  } catch (_) { /* ignore — Vercel passes env vars directly via process.env */ }
})();

// ─── fetch: prefer global (Node 18+), fall back to node-fetch 3 ───────────
const _fetch = (typeof globalThis.fetch === 'function')
  ? globalThis.fetch.bind(globalThis)
  : ((...args) => import('node-fetch').then(({ default: f }) => f(...args)));

function doFetch(url, opts) { return _fetch(url, opts); }

// ─── config ───────────────────────────────────────────────────────────────
const PORT = Number(process.env.PORT || 3000);
const CLIENT_TOKEN = process.env.CLIENT_TOKEN || '';
const UPSTREAM_TIMEOUT_MS = 30_000;

const PROVIDERS = {
  gemini: {
    url: (model) => `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    headers: (key) => ({ 'x-goog-api-key': key }),
    key: () => process.env.GEMINI_KEY,
    keepModelInBody: false,
  },
  openrouter: {
    url: () => 'https://openrouter.ai/api/v1/chat/completions',
    headers: (key) => ({ Authorization: `Bearer ${key}` }),
    key: () => process.env.OPENROUTER_KEY,
    keepModelInBody: true,
  },
  anthropic: {
    url: () => 'https://api.anthropic.com/v1/messages',
    headers: (key) => ({ 'x-api-key': key, 'anthropic-version': '2023-06-01' }),
    key: () => process.env.ANTHROPIC_KEY,
    keepModelInBody: true,
  },
  openai: {
    url: () => 'https://api.openai.com/v1/chat/completions',
    headers: (key) => ({ Authorization: `Bearer ${key}` }),
    key: () => process.env.OPENAI_KEY,
    keepModelInBody: true,
  },
};

// ─── app ──────────────────────────────────────────────────────────────────
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

// CORS (replaces cors dep)
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,x-client-token');
  res.setHeader('Access-Control-Max-Age', '600');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.use(express.json({ limit: '256kb' }));

// Per-token in-memory rate limiter (replaces express-rate-limit)
const buckets = new Map();
const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 30;
function rateLimit(req, res, next) {
  const key = req.header('x-client-token') || '__anon__';
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || now >= b.resetAt) { b = { count: 0, resetAt: now + WINDOW_MS }; buckets.set(key, b); }
  b.count++;
  if (b.count > MAX_PER_WINDOW) {
    res.setHeader('Retry-After', Math.ceil((b.resetAt - now) / 1000));
    return res.status(429).json({ error: 'rate_limited' });
  }
  next();
}

function auth(req, res, next) {
  if (!CLIENT_TOKEN) return res.status(500).json({ error: 'server_missing_CLIENT_TOKEN' });
  if (req.header('x-client-token') !== CLIENT_TOKEN) return res.status(401).json({ error: 'unauthorized' });
  next();
}

// ─── routes ───────────────────────────────────────────────────────────────
app.get('/health', (req, res) => res.json({ ok: true, ts: Date.now() }));

app.post('/v1/:provider', rateLimit, auth, async (req, res) => {
  const name = req.params.provider;
  const cfg = PROVIDERS[name];
  if (!cfg) return res.status(404).json({ error: 'unknown_provider' });

  const apiKey = cfg.key();
  if (!apiKey) return res.status(500).json({ error: `missing_${name}_key` });

  const body = req.body || {};
  const model = body.model;
  if (!model) return res.status(400).json({ error: 'missing_model' });

  let upstreamBody;
  if (cfg.keepModelInBody) {
    upstreamBody = body;
  } else {
    upstreamBody = { ...body };
    delete upstreamBody.model;
  }

  const ac = new AbortController();
  const timeout = setTimeout(() => ac.abort(), UPSTREAM_TIMEOUT_MS);

  try {
    const upstream = await doFetch(cfg.url(model), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...cfg.headers(apiKey) },
      body: JSON.stringify(upstreamBody),
      signal: ac.signal,
    });
    const text = await upstream.text();
    res.status(upstream.status).type('application/json').send(text);
  } catch (err) {
    const msg = (err && err.name === 'AbortError') ? 'upstream_timeout' : String(err && err.message || err);
    res.status(502).json({ error: msg });
  } finally {
    clearTimeout(timeout);
  }
});

// 404 catch-all (Express 5: no `app.get('*')`, use app.use)
app.use((req, res) => res.status(404).json({ error: 'not_found' }));

// Error handler — Express 5 auto-forwards rejected async route promises here
app.use((err, req, res, next) => {
  const msg = String((err && err.message) || err);
  res.status((err && err.status) || 500).json({ error: msg });
});

// ─── Vercel entrypoint ────────────────────────────────────────────────────
// Export the Express app. Vercel's @vercel/node builder detects this and
// invokes it as a serverless function on every request.
module.exports = app;

// Local dev only: `node index.js` still starts a real listener.
// `require.main === module` is true ONLY when this file is run directly —
// on Vercel (and when required as a module) it is false, so listen() is skipped.
if (require.main === module) {
  app.listen(PORT, () => {
    const ready = Object.keys(PROVIDERS).filter(n => PROVIDERS[n].key());
    console.log(`[proxy] listening on :${PORT}`);
    console.log(`[proxy] providers configured: ${ready.length ? ready.join(', ') : '(none — add keys to .env)'}`);
    if (!CLIENT_TOKEN) console.warn('[proxy] ⚠ CLIENT_TOKEN is empty — set it in .env before exposing publicly');
  });
}
