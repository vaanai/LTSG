#!/usr/bin/env node
// A fake HQ box for working on the desk without the real server.
// Plain Node, no dependencies. Serves the API contract in docs/API.md on
// 127.0.0.1:7420 with realistic in-memory data, a live SSE stream, and the
// built desk (desk/dist) with an SPA fallback.
//
//   node dev/mock-server.mjs              # dev mode: no login needed
//   MOCK_TOKEN=secret node dev/mock-server.mjs   # login required, token "secret"
//   PORT=7421 node dev/mock-server.mjs
//   MOCK_EMPTY=1 node dev/mock-server.mjs      # first run: no projects, only pull teammates on
//   MOCK_NEWS_TICKS=0 node dev/mock-server.mjs # no made-up news (notable events / alarms) for toasts
import { createServer } from 'node:http';
import { readFileSync, existsSync, statSync, createReadStream } from 'node:fs';
import { join, extname, resolve, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMockBox } from './mock-box.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DIST = resolve(HERE, '..', 'dist');
const PORT = Number(process.env.PORT ?? 7420);

let settings;
try {
  settings = JSON.parse(readFileSync(resolve(HERE, '..', '..', 'config', 'hq.settings.example.json'), 'utf8'));
} catch {
  settings = undefined; // the box falls back to a bare owner
}

// The data and behaviour live in mock-box.mjs (the demo build runs the same box in the browser).
const box = createMockBox({
  settings,
  token: process.env.MOCK_TOKEN || null,
  tickMs: process.env.MOCK_TICK_MS ?? 4000,
  empty: process.env.MOCK_EMPTY === '1',
  newsTicks: process.env.MOCK_NEWS_TICKS ?? 9,
});
const TOKEN = process.env.MOCK_TOKEN || null;

// ---------------------------------------------------------------- http

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolveBody, reject) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 1e6) reject(Object.assign(new Error('too big'), { status: 413 })); });
    req.on('end', () => {
      if (!data) return resolveBody({});
      try { resolveBody(JSON.parse(data)); } catch { reject(Object.assign(new Error('bad JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

function stream(req, res, url) {
  if (!box.authed(req.headers)) return send(res, 401, { error: 'sign in first' });
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 3000\n\n');
  const after = Number(req.headers['last-event-id'] ?? url.searchParams.get('after_id') ?? NaN);
  const off = box.subscribe(after, ev => res.write(`id: ${ev.id}\nevent: hq\ndata: ${JSON.stringify(ev)}\n\n`));
  const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
  req.on('close', () => { clearInterval(ping); off(); });
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.map': 'application/json', '.png': 'image/png' };

function serveStatic(req, res, path) {
  const index = join(DIST, 'index.html');
  if (!existsSync(index)) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<p>Mock HQ box is running. Build the desk (npm run build) or use the Vite dev server on :5173.</p>');
    return;
  }
  let rel;
  try { rel = decodeURIComponent(path); } catch { return send(res, 400, { error: 'bad path' }); }
  const full = resolve(DIST, '.' + rel);
  if (full !== DIST && !full.startsWith(DIST + sep)) return send(res, 403, { error: 'forbidden' });
  let file = full;
  let st = existsSync(file) ? statSync(file) : null;
  if (!st?.isFile()) {
    if (extname(rel)) return send(res, 404, { error: 'not found' });
    file = index;
  }
  res.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream' });
  createReadStream(file).pipe(res);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const path = url.pathname;
  if (!path.startsWith('/api/') && path !== '/health') return serveStatic(req, res, path);
  if (req.method === 'GET' && path === '/api/stream') return stream(req, res, url);
  let body = {};
  try {
    if (['POST', 'PATCH'].includes(req.method)) body = await readBody(req);
  } catch (err) {
    return send(res, err.status ?? 400, { error: err.message });
  }
  const out = await box.handle({ method: req.method, path, query: url.searchParams, body, headers: req.headers });
  if (out.cookie) res.setHeader('Set-Cookie', out.cookie);
  if (out.text !== undefined) {
    res.writeHead(out.status, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end(out.text);
  }
  send(res, out.status, out.json);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`mock HQ box on http://127.0.0.1:${PORT}${TOKEN ? ' (login token required)' : ' (dev mode, no login)'}`);
});
