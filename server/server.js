'use strict';
// Servidor de Gymtastic: archivos estáticos + API REST sobre SQLite (node:sqlite, sin dependencias).
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const AUTH_USER = process.env.AUTH_USER || '';
const AUTH_PASSWORD = process.env.AUTH_PASSWORD || '';
const MAX_BODY = 1024 * 1024;

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'gymtastic.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  CREATE TABLE IF NOT EXISTS sessions (
    week INTEGER NOT NULL,
    day INTEGER NOT NULL,
    data TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (week, day)
  );
  -- Historial append-only: cada guardado queda registrado, aunque se sobrescriba la sesión.
  CREATE TABLE IF NOT EXISTS sessions_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    week INTEGER NOT NULL,
    day INTEGER NOT NULL,
    data TEXT NOT NULL,
    client_updated_at INTEGER NOT NULL,
    received_at INTEGER NOT NULL
  );
`);

const q = {
  all: db.prepare('SELECT week, day, data, updated_at FROM sessions ORDER BY week, day'),
  get: db.prepare('SELECT updated_at FROM sessions WHERE week = ? AND day = ?'),
  upsert: db.prepare(`INSERT INTO sessions (week, day, data, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(week, day) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`),
  log: db.prepare('INSERT INTO sessions_log (week, day, data, client_updated_at, received_at) VALUES (?, ?, ?, ?, ?)'),
  clear: db.prepare('DELETE FROM sessions'),
  allLog: db.prepare('SELECT id, week, day, data, client_updated_at, received_at FROM sessions_log ORDER BY id'),
};

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2', '.ico': 'image/x-icon',
};

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function authorized(req) {
  if (!AUTH_PASSWORD) return true;
  const header = req.headers.authorization || '';
  if (!header.startsWith('Basic ')) return false;
  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
  const i = decoded.indexOf(':');
  if (i < 0) return false;
  const userOk = safeEqual(decoded.slice(0, i), AUTH_USER);
  const passOk = safeEqual(decoded.slice(i + 1), AUTH_PASSWORD);
  return userOk && passOk;
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('Payload too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { reject(Object.assign(new Error('Invalid JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

const inRange = (n) => Number.isInteger(n) && n >= 1 && n <= 4;

async function handleApi(req, res, url) {
  if (url.pathname === '/api/sessions' && req.method === 'GET') {
    const rows = q.all.all().map((r) => ({ week: r.week, day: r.day, data: JSON.parse(r.data), updatedAt: r.updated_at }));
    return sendJson(res, 200, rows);
  }
  if (url.pathname === '/api/sessions' && req.method === 'DELETE') {
    q.clear.run();
    return sendJson(res, 200, { ok: true });
  }
  if (url.pathname === '/api/export' && req.method === 'GET') {
    const log = q.allLog.all().map((r) => ({ ...r, data: JSON.parse(r.data) }));
    return sendJson(res, 200, { exportedAt: Date.now(), sessions: q.all.all().map((r) => ({ week: r.week, day: r.day, data: JSON.parse(r.data), updatedAt: r.updated_at })), log });
  }
  const m = url.pathname.match(/^\/api\/sessions\/(\d+)\/(\d+)$/);
  if (m && req.method === 'PUT') {
    const week = Number(m[1]);
    const day = Number(m[2]);
    if (!inRange(week) || !inRange(day)) return sendJson(res, 400, { error: 'week/day fuera de rango' });
    const body = await readBody(req);
    const updatedAt = Number(body.updatedAt);
    if (!body.data || typeof body.data !== 'object' || Array.isArray(body.data) || !Number.isFinite(updatedAt)) {
      return sendJson(res, 400, { error: 'Cuerpo inválido' });
    }
    const json = JSON.stringify(body.data);
    q.log.run(week, day, json, Math.trunc(updatedAt), Date.now());
    const existing = q.get.get(week, day);
    if (existing && existing.updated_at >= updatedAt) {
      return sendJson(res, 200, { applied: false, updatedAt: existing.updated_at });
    }
    q.upsert.run(week, day, json, Math.trunc(updatedAt));
    return sendJson(res, 200, { applied: true, updatedAt: Math.trunc(updatedAt) });
  }
  return sendJson(res, 404, { error: 'No encontrado' });
}

function serveStatic(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
  let rel;
  try { rel = decodeURIComponent(url.pathname); } catch { res.writeHead(400); return res.end(); }
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end(); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('No encontrado'); }
    const ext = path.extname(file).toLowerCase();
    const noCache = ext === '.html' || path.basename(file) === 'sw.js';
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': noCache ? 'no-cache' : 'public, max-age=86400',
      'X-Content-Type-Options': 'nosniff',
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/health') return sendJson(res, 200, { ok: true });
    if (!authorized(req)) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Gymtastic", charset="UTF-8"', 'Content-Type': 'text/plain' });
      return res.end('Autenticación requerida');
    }
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    return serveStatic(req, res, url);
  } catch (err) {
    const status = err.status || 500;
    if (status === 500) console.error(err);
    if (!res.headersSent) sendJson(res, status, { error: status === 500 ? 'Error interno' : err.message });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Gymtastic escuchando en :${PORT} (datos en ${DATA_DIR}, auth ${AUTH_PASSWORD ? 'activa' : 'desactivada'})`);
});

function shutdown() {
  server.close(() => { try { db.close(); } catch {} process.exit(0); });
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
