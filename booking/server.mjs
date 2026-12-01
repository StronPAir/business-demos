import './model.js';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, readFileSync, readdirSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { extname, resolve, sep } from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const model = globalThis.BookingModel;
const sites = new Map();
for (const folder of readdirSync(root, { withFileTypes: true })) {
  if (!folder.isDirectory() || !/^\d{2}-/.test(folder.name)) continue;
  const site = folder.name;
  if (site === '15-nameste') continue;
  const config = readFileSync(resolve(root, site, 'booking-data.js'), 'utf8');
  sites.set(site, JSON.parse(config.slice(config.indexOf('=') + 1).trim().slice(0, -1)));
}
const database = new DatabaseSync(resolve(root, 'booking', 'bookings.sqlite'));
database.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS sites (id TEXT PRIMARY KEY, data TEXT NOT NULL)');
const read = database.prepare('SELECT data FROM sites WHERE id = ?');
const save = database.prepare('INSERT INTO sites VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data');
const sessions = new Map();
const updates = new Map();
const sessionDuration = 12 * 60 * 60 * 1000;
const hideDemo = process.env.BOOKING_PASSWORD && process.env.BOOKING_PASSWORD !== '1234';
const mime = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.ico': 'image/x-icon', '.avif': 'image/avif',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.mp4': 'video/mp4', '.txt': 'text/plain; charset=utf-8'
};

function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function stateFor(site, config) {
  const row = read.get(site);
  if (!row) return model.defaults(config);
  const state = JSON.parse(row.data);
  state.settings = model.consultationSettings(config, state.settings);
  state.services = state.services.filter(model.isService);
  return state;
}

async function body(req, limit) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) throw new Error('Invalid content type');
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('Body too large');
    chunks.push(chunk);
  }
  const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid request body');
  return value;
}

function matchesPassword(value) {
  if (typeof value !== 'string') return false;
  const a = Buffer.from(process.env.BOOKING_PASSWORD || '1234');
  const b = Buffer.from(value);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function api(req, res, url, site, operation) {
  const config = sites.get(site);
  if (!config) return json(res, 404, { message: 'Проект не найден.' });
  if (req.headers.origin && new URL(req.headers.origin).host !== url.host) return json(res, 403, { message: 'Запрос отклонён.' });
  const cookies = req.headers.cookie ?? '';
  const token = cookies.match(/(?:^|;\s*)booking_session=([a-f\d]+)/)?.[1];
  const session = sessions.get(token);
  const loggedIn = session?.site === site && session.expires > Date.now();
  const cookie = (value, maxAge) => `booking_session=${value}; Path=/${site}/api; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${process.env.BOOKING_SECURE_COOKIE === '1' ? '; Secure' : ''}`;

  if (req.method === 'GET') {
    if (operation === 'updates') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
      res.write(': connected\n\n');
      if (!updates.has(site)) updates.set(site, new Set());
      const clients = updates.get(site);
      clients.add(res);
      const heartbeat = setInterval(() => res.write(': keepalive\n\n'), 25_000);
      res.on('close', () => { clearInterval(heartbeat); clients.delete(res); });
      return;
    }
    if (operation === 'public') return json(res, 200, model.publicState(stateFor(site, config)));
    if (operation === 'session') return json(res, 200, { loggedIn, demoLogin: !hideDemo });
    if (operation === 'admin') return loggedIn ? json(res, 200, stateFor(site, config)) : json(res, 401, { message: 'Войдите в админ-панель.' });
  }
  if (req.method !== 'POST') return json(res, 405, { message: 'Метод не поддерживается.' });
  let input;
  try { input = await body(req, operation === 'admin' && loggedIn ? model.photoLimit + 4096 : 32_768); }
  catch { return json(res, 400, { message: 'Некорректный запрос.' }); }

  if (operation === 'login') {
    if (input.username !== 'admin' || !matchesPassword(input.password)) return json(res, 401, { message: 'Неверный логин или пароль.' });
    for (const [key, value] of sessions) if (value.expires <= Date.now()) sessions.delete(key);
    if (loggedIn) sessions.delete(token);
    const key = randomBytes(32).toString('hex');
    sessions.set(key, { site, expires: Date.now() + sessionDuration });
    res.setHeader('Set-Cookie', cookie(key, sessionDuration / 1000));
    return json(res, 200, { ok: true });
  }
  if (operation === 'logout') {
    if (loggedIn) sessions.delete(token);
    res.setHeader('Set-Cookie', cookie('', 0));
    return json(res, 200, { ok: true });
  }
  if (operation !== 'book' && operation !== 'admin') return json(res, 404, { message: 'Действие не найдено.' });
  if (operation === 'admin' && !loggedIn) return json(res, 401, { message: 'Войдите в админ-панель.' });
  const action = operation === 'book' ? 'book' : input.action;
  const data = operation === 'book' ? input : input.data;
  if (!data || typeof data !== 'object') return json(res, 400, { message: 'Некорректные данные.' });

  let state, result;
  database.exec('BEGIN IMMEDIATE');
  try {
    state = stateFor(site, config);
    result = model.apply(state, config, action, data);
    save.run(site, JSON.stringify(state));
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    if (error.bookingError) return json(res, 409, { message: error.message });
    throw error;
  }
  for (const client of updates.get(site) ?? []) client.write('data: changed\n\n');
  if (action === 'book' && result.fresh) {
    model.notifyTelegram(state.telegram, config, result.booking).catch(() => {
      console.error(`[${site}] Не удалось отправить уведомление в Telegram.`);
    });
  }
  return json(res, 200, operation === 'book' ? model.publicState(state) : state);
}

async function handler(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const apiMatch = url.pathname.match(/^\/([\w-]+)\/api\/(public|session|admin|book|login|logout|updates)$/);
  if (apiMatch) return api(req, res, url, apiMatch[1], apiMatch[2]);
  const path = decodeURIComponent(url.pathname);
  const parts = path.split('/').filter(Boolean);
  if ((!sites.has(parts[0]) && parts[0] !== '15-nameste' && parts[0] !== 'booking') ||
      parts.some(part => part.startsWith('.') || part.includes('\\')) ||
      (parts[0] === 'booking' && !['model.js', 'client.js', 'consultation.js', 'photos.js', 'site-ui.js', 'text.js', 'ui.css'].includes(parts.slice(1).join('/')))) {
    return json(res, 404, { message: 'Файл не найден.' });
  }
  if (parts.length === 1 && !url.pathname.endsWith('/')) {
    res.writeHead(302, { Location: `/${parts[0]}/` });
    return res.end();
  }
  const filename = resolve(root, ...parts, ...(parts.length === 1 ? ['index.html'] : []));
  const type = mime[extname(filename)];
  const info = type && filename.startsWith(root.endsWith(sep) ? root : root + sep) && await stat(filename).catch(() => null);
  if (!info || !info.isFile()) return json(res, 404, { message: 'Файл не найден.' });
  if (req.method !== 'HEAD' && req.method !== 'GET') return json(res, 405, { message: 'Метод не поддерживается.' });
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': info.size, 'X-Content-Type-Options': 'nosniff' });
  if (req.method === 'HEAD') return res.end();
  const stream = createReadStream(filename);
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

const port = Number(process.env.BOOKING_PORT || 8787);
const host = process.env.BOOKING_HOST || '127.0.0.1';
createServer((req, res) => {
  handler(req, res).catch(error => {
    console.error(error.message);
    if (res.headersSent) res.destroy();
    else json(res, 500, { message: 'Ошибка сервера. Повторите попытку.' });
  });
}).listen(port, host, () => console.log(`http://${host}:${port}/01-red-and-black/`));
