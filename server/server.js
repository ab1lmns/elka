// «Живая ёлка» — сервер без внешних зависимостей (нужен только Node.js 18+).
//
// Запуск:
//   node server/server.js --mode=offline   (локальная сеть в зале, без интернета)
//   node server/server.js --mode=online    (через интернет, ссылка из Cloudflare Tunnel или PUBLIC_URL)
//
// Настройки (переменные окружения или --ключ=значение):
//   PORT        порт, по умолчанию 3000
//   PUBLIC_URL  готовый https-адрес (для online без cloudflared, например сервер на хостинге)
//   LAN_IP      принудительно указать IP ноутбука в локальной сети (offline)
//   WIFI_SSID   имя Wi-Fi в зале — на экране появится второй QR «подключиться к Wi-Fi» (offline)
//   WIFI_PASS   пароль этого Wi-Fi
//   ADMIN_PIN   PIN для страницы /admin, по умолчанию 2026
//   MAX_ITEMS   сколько кругляшков на ёлке, по умолчанию 30

'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { qrSvg } = require('./qr-svg');

// ---------- настройки ----------
const args = Object.fromEntries(
  process.argv.slice(2)
    .filter(a => a.startsWith('--'))
    .map(a => { const [k, ...v] = a.slice(2).split('='); return [k.toUpperCase().replace(/-/g, '_'), v.join('=') || 'true']; })
);
const cfg = (k, d) => args[k] ?? process.env[k] ?? d;

const MODE = String(cfg('MODE', 'offline')).toLowerCase() === 'online' ? 'online' : 'offline';
const PORT = Number(cfg('PORT', 3000));
const HTTPS_PORT = Number(cfg('HTTPS_PORT', 3443));
const MAX_ITEMS = Math.max(1, Math.min(120, Number(cfg('MAX_ITEMS', 30))));
const ADMIN_PIN = String(cfg('ADMIN_PIN', '2026'));
const WIFI_SSID = cfg('WIFI_SSID', '');
const WIFI_PASS = cfg('WIFI_PASS', '');
const ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.join(ROOT, 'data');
const MEDIA_DIR = path.join(DATA_DIR, 'media');
const ITEMS_FILE = path.join(DATA_DIR, 'items.json');
const CERT_DIR = path.join(ROOT, 'certs');
const SCENE_FILE = path.join(DATA_DIR, 'scene.json');
// Фон: файл public/bg.jpg (или .png/.webp), иначе BG_URL, иначе картинка из Higgsfield
const DEFAULT_BG_URL = 'https://d8j0ntlcm91z4.cloudfront.net/user_3NBflvWQR4POMktstdlwmsDSyur/hf_20261210_124306_96056f91-815f-4af0-9d2b-49bde6de6d95.png';
const PHOTO_TREE = { cx: 754, top: 107, bottom: 960, half: 255 };
const PHOTO_SHIFT_Y = Number(cfg('BG_SHIFT', 80)); // сдвиг фото вниз — место для звезды над верхушкой
function sceneBg() {
  if (String(cfg('BG', '')).toLowerCase() === 'none') return null;
  for (const f of ['bg.jpg', 'bg.jpeg', 'bg.png', 'bg.webp']) if (fs.existsSync(path.join(PUBLIC_DIR, f))) return '/' + f;
  return cfg('BG_URL', DEFAULT_BG_URL);
}
function readScene() {
  const bg = sceneBg();
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(SCENE_FILE, 'utf8')); } catch {}
  return { bg, shiftY: PHOTO_SHIFT_Y, tree: saved.bg === bg && saved.tree ? saved.tree : PHOTO_TREE };
}

fs.mkdirSync(MEDIA_DIR, { recursive: true });

// ---------- состояние ----------
let items = [];
try { items = JSON.parse(fs.readFileSync(ITEMS_FILE, 'utf8')); } catch { items = []; }
items = items.filter(it => it.slot < MAX_ITEMS && fs.existsSync(path.join(MEDIA_DIR, it.id + '.jpg')));

let publicUrl = cfg('PUBLIC_URL', '').replace(/\/+$/, '');
let tunnelStatus = publicUrl ? 'ready' : 'none';
let httpsEnabled = false;

function saveItems() {
  fs.writeFile(ITEMS_FILE, JSON.stringify(items, null, 1), () => {});
}

// Порядок заполнения мест: «вразброс», чтобы ёлка заполнялась равномерно, а не сверху вниз.
function slotOrder(n) {
  let step = Math.round(n * 0.618) || 1;
  const gcd = (a, b) => (b ? gcd(b, a % b) : a);
  while (gcd(step, n) !== 1) step++;
  return Array.from({ length: n }, (_, i) => (i * step) % n);
}
const ORDER = slotOrder(MAX_ITEMS);

function pickSlot() {
  const used = new Set(items.map(it => it.slot));
  for (const s of ORDER) if (!used.has(s)) return { slot: s, replaced: null };
  // всё занято — заменяем самый старый
  const oldest = items.reduce((a, b) => (a.createdAt <= b.createdAt ? a : b));
  return { slot: oldest.slot, replaced: oldest };
}

// ---------- сеть ----------
function lanIp() {
  if (cfg('LAN_IP', '')) return cfg('LAN_IP', '');
  const cands = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      if (/^(vEthernet|docker|br-|veth|vmnet|VirtualBox|utun|tailscale|zt)/i.test(name)) continue;
      let score = 0;
      if (/^192\.168\./.test(a.address)) score = 3;
      else if (/^10\./.test(a.address)) score = 2;
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(a.address)) score = 1;
      if (/wi-?fi|wlan|wireless|en0/i.test(name)) score += 2;
      cands.push({ address: a.address, score });
    }
  }
  cands.sort((a, b) => b.score - a.score);
  return cands[0]?.address || '127.0.0.1';
}

function localBase() {
  return httpsEnabled ? `https://${lanIp()}:${HTTPS_PORT}` : `http://${lanIp()}:${PORT}`;
}

function phoneUrl() {
  if (MODE === 'online' && publicUrl) return publicUrl + '/p';
  return localBase() + '/p';
}

function wifiQrText() {
  if (!WIFI_SSID) return '';
  const esc = s => String(s).replace(/([\\;,":])/g, '\\$1');
  const type = WIFI_PASS ? 'WPA' : 'nopass';
  return `WIFI:T:${type};S:${esc(WIFI_SSID)};${WIFI_PASS ? `P:${esc(WIFI_PASS)};` : ''};`;
}

function publicConfig() {
  return {
    mode: MODE,
    phoneUrl: phoneUrl(),
    tunnel: tunnelStatus,
    wifi: MODE === 'offline' && WIFI_SSID ? { ssid: WIFI_SSID } : null,
    max: MAX_ITEMS,
  };
}

// ---------- SSE на экран ----------
const sseClients = new Set();
function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) res.write(msg);
}
setInterval(() => { for (const res of sseClients) res.write(': ping\n\n'); }, 20000);

// ---------- утилиты HTTP ----------
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.json': 'application/json', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
};

function send(res, code, body, type = 'application/json; charset=utf-8', extra = {}) {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', ...extra });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function serveFile(res, file, cache = 'no-cache') {
  fs.readFile(file, (err, buf) => {
    if (err) return send(res, 404, { error: 'not found' });
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': cache });
    res.end(buf);
  });
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('too large'), { code: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const lastUploadByIp = new Map();
function clientIp(req) {
  return (req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').toString().split(',')[0].trim();
}

// ---------- обработчики ----------
async function handleUpload(req, res) {
  const ip = clientIp(req);
  const now = Date.now();
  if (now - (lastUploadByIp.get(ip) || 0) < 6000) return send(res, 429, { error: 'Подождите пару секунд и попробуйте снова' });

  let body;
  try { body = JSON.parse((await readBody(req, 4 * 1024 * 1024)).toString('utf8')); }
  catch (e) { return send(res, e.code === 413 ? 413 : 400, { error: 'Не удалось прочитать видео' }); }

  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(body.image || '');
  const cols = Number(body.cols), rows = Number(body.rows), frames = Number(body.frames), fps = Number(body.fps), size = Number(body.size);
  if (!m || !(cols >= 1 && cols <= 12) || !(rows >= 1 && rows <= 12) || !(frames >= 1 && frames <= cols * rows) || !(fps > 0 && fps <= 30) || !(size >= 64 && size <= 400)) {
    return send(res, 400, { error: 'Неверный формат кругляшка' });
  }
  const jpg = Buffer.from(m[1], 'base64');
  if (jpg[0] !== 0xff || jpg[1] !== 0xd8) return send(res, 400, { error: 'Неверный формат кругляшка' });

  lastUploadByIp.set(ip, now);
  const id = crypto.randomBytes(6).toString('hex');
  fs.writeFileSync(path.join(MEDIA_DIR, id + '.jpg'), jpg);

  const { slot, replaced } = pickSlot();
  if (replaced) {
    items = items.filter(it => it.id !== replaced.id);
    fs.unlink(path.join(MEDIA_DIR, replaced.id + '.jpg'), () => {});
  }
  const item = { id, slot, cols, rows, frames, fps, size, createdAt: now };
  items.push(item);
  saveItems();
  broadcast('add', { item, replacedId: replaced ? replaced.id : null });
  send(res, 200, { ok: true, slot, total: items.length });
}

async function handleAdmin(req, res, action) {
  let body;
  try { body = JSON.parse((await readBody(req, 10000)).toString('utf8') || '{}'); } catch { body = {}; }
  if (String(body.pin) !== ADMIN_PIN) return send(res, 403, { error: 'Неверный PIN' });
  if (action === 'check') return send(res, 200, { ok: true });
  if (action === 'delete') {
    const it = items.find(x => x.id === body.id);
    if (!it) return send(res, 404, { error: 'Не найдено' });
    items = items.filter(x => x.id !== it.id);
    fs.unlink(path.join(MEDIA_DIR, it.id + '.jpg'), () => {});
    saveItems();
    broadcast('remove', { id: it.id });
    return send(res, 200, { ok: true });
  }
  if (action === 'clear') {
    for (const it of items) fs.unlink(path.join(MEDIA_DIR, it.id + '.jpg'), () => {});
    items = [];
    saveItems();
    broadcast('clear', {});
    return send(res, 200, { ok: true });
  }
  send(res, 404, { error: 'not found' });
}

async function handler(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (req.method === 'GET') {
      if (p === '/' || p === '/screen') return serveFile(res, path.join(PUBLIC_DIR, 'display.html'));
      if (p === '/p' || p === '/p/') return serveFile(res, path.join(PUBLIC_DIR, 'phone.html'));
      if (p === '/admin') return serveFile(res, path.join(PUBLIC_DIR, 'admin.html'));
      if (p === '/api/config') return send(res, 200, publicConfig());
      if (p === '/api/items') return send(res, 200, { items, max: MAX_ITEMS });
      if (p === '/api/scene') return send(res, 200, readScene());
      if (p === '/api/qr.svg') {
        const text = url.searchParams.get('type') === 'wifi' ? wifiQrText() : phoneUrl();
        if (!text) return send(res, 404, { error: 'no data' });
        const festive = url.searchParams.get('style') === 'festive';
        return send(res, 200, qrSvg(text, festive ? { style: 'festive', dark: '#0b1a2e', light: '#f6e7bd', quiet: 3 } : {}), 'image/svg+xml');
      }
      if (p === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
        });
        res.write(`event: config\ndata: ${JSON.stringify(publicConfig())}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }
      const mm = /^\/media\/([a-f0-9]{12})\.jpg$/.exec(p);
      if (mm) return serveFile(res, path.join(MEDIA_DIR, mm[1] + '.jpg'), 'public, max-age=31536000, immutable');
      // прочая статика из public/
      const file = path.normalize(path.join(PUBLIC_DIR, decodeURIComponent(p)));
      if (file.startsWith(PUBLIC_DIR + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) return serveFile(res, file);
      return send(res, 404, { error: 'not found' });
    }
    if (req.method === 'POST') {
      if (p === '/api/upload') return await handleUpload(req, res);
      if (p === '/api/scene') {
        // менять раскладку можно только с самого ноутбука, не с телефонов гостей
        const ra = req.socket.remoteAddress || '';
        if (!/^(::1|127\.|::ffff:127\.)/.test(ra) || req.headers['cf-connecting-ip']) return send(res, 403, { error: 'Только с компьютера ёлки' });
        let body;
        try { body = JSON.parse((await readBody(req, 5000)).toString('utf8')); } catch { return send(res, 400, { error: 'bad json' }); }
        const t = body.tree || {};
        const tree = { cx: +t.cx, top: +t.top, bottom: +t.bottom, half: +t.half };
        if (!Object.values(tree).every(v => Number.isFinite(v) && v > -500 && v < 2500)) return send(res, 400, { error: 'bad tree' });
        fs.writeFileSync(SCENE_FILE, JSON.stringify({ bg: sceneBg(), tree }, null, 1));
        return send(res, 200, { ok: true });
      }
      const am = /^\/api\/admin\/(check|delete|clear)$/.exec(p);
      if (am) return await handleAdmin(req, res, am[1]);
    }
    send(res, 405, { error: 'method not allowed' });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, 500, { error: 'Ошибка сервера' });
  }
}

// ---------- Cloudflare Tunnel (онлайн-режим) ----------
function startTunnel() {
  const bin = cfg('CLOUDFLARED', process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
  let proc;
  try {
    proc = spawn(bin, ['tunnel', '--no-autoupdate', '--url', `http://localhost:${PORT}`], { stdio: ['ignore', 'pipe', 'pipe'] });
  } catch { proc = null; }
  if (!proc) return tunnelMissing();
  tunnelStatus = 'starting';
  proc.on('error', tunnelMissing);
  const onData = buf => {
    const m = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i.exec(buf.toString());
    if (m && !publicUrl) {
      publicUrl = m[0];
      tunnelStatus = 'ready';
      console.log(`\n  🌐 Интернет-адрес готов: ${publicUrl}/p\n`);
      broadcast('config', publicConfig());
    }
  };
  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData);
  proc.on('exit', code => {
    if (tunnelStatus === 'ready') console.log(`  ⚠️  Туннель закрылся (код ${code}). Перезапустите программу.`);
    publicUrl = ''; tunnelStatus = 'none';
    broadcast('config', publicConfig());
  });
  const stop = () => { try { proc.kill(); } catch {} process.exit(0); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
}
function tunnelMissing() {
  tunnelStatus = 'missing';
  console.log('\n  ⚠️  Программа cloudflared не найдена — интернет-адреса нет.');
  console.log('     Установите её (см. README) или задайте PUBLIC_URL. Пока QR ведёт в локальную сеть.\n');
  broadcast('config', publicConfig());
}

// ---------- старт ----------
http.createServer(handler).listen(PORT, '0.0.0.0', () => {
  const keyFile = path.join(CERT_DIR, 'key.pem'), certFile = path.join(CERT_DIR, 'cert.pem');
  if (MODE === 'offline' && fs.existsSync(keyFile) && fs.existsSync(certFile)) {
    try {
      https.createServer({ key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) }, handler).listen(HTTPS_PORT, '0.0.0.0');
      httpsEnabled = true;
    } catch (e) { console.log('  Не удалось включить HTTPS:', e.message); }
  }
  console.log('\n  🎄 Живая ёлка запущена — режим: ' + (MODE === 'online' ? 'С ИНТЕРНЕТОМ' : 'БЕЗ ИНТЕРНЕТА'));
  console.log(`  Экран для проектора:  http://localhost:${PORT}/   (откройте в браузере, F11 — полный экран)`);
  console.log(`  Админка:              http://localhost:${PORT}/admin   PIN: ${ADMIN_PIN}`);
  if (MODE === 'offline') {
    console.log(`  Ссылка для гостей:    ${phoneUrl()}`);
    console.log('  Телефоны должны быть в той же Wi-Fi сети, что и этот компьютер.');
  }
  console.log(`  Кругляшков на ёлке:   ${items.length} из ${MAX_ITEMS}\n`);
  if (MODE === 'online' && !publicUrl) startTunnel();
  else if (MODE === 'online') console.log(`  🌐 Интернет-адрес: ${publicUrl}/p\n`);
}).on('error', e => {
  console.error(e.code === 'EADDRINUSE' ? `\n  Порт ${PORT} занят — закройте другое окно ёлки или запустите с --port=3001\n` : e);
  process.exit(1);
});
