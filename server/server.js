// «Живая ёлка» — сервер без внешних зависимостей (нужен только Node.js 18+).
//
// Запуск:
//   node server/server.js                  (по умолчанию: гости заходят через Cloudflare)
//   node server/server.js --mode=offline   (локальная сеть в зале, без интернета)
//
// Постоянный адрес берётся из tunnel.json ({ url, token }) в корне или в release-files/.
// Без него создаётся временная ссылка trycloudflare.com.
//
// Настройки (переменные окружения или --ключ=значение):
//   PORT        порт, по умолчанию 3001 (3000 занят другой игрой)
//   PUBLIC_URL  готовый https-адрес, если сервер стоит на хостинге (туннель не запускается)
//   LAN_IP      принудительно указать IP ноутбука в локальной сети (offline)
//   WIFI_SSID   имя Wi-Fi в зале — на экране появится второй QR «подключиться к Wi-Fi» (offline)
//   WIFI_PASS   пароль этого Wi-Fi
//   ADMIN_PIN   PIN для страницы /admin, по умолчанию 2026
//   MAX_ITEMS   сколько кругляшков на ёлке, по умолчанию 30
//   NO_OPEN     не открывать браузер при запуске
//   DATA_DIR    где хранить кружки (по умолчанию папка data/; на Render — постоянный диск)
//   KEEP_AWAKE  будильник для хостинга: раз в 10 минут заходить на свой адрес (на Render включён сам; 0 — выключить)
//   HOST_KEY    ключ ссылки ведущего (иначе создаётся сам и хранится в data/host-key.txt)

'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { qrSvg } = require('./qr-svg');

// ---------- настройки ----------
const args = Object.fromEntries(
  process.argv.slice(2)
    .filter(a => a.startsWith('--'))
    .map(a => { const [k, ...v] = a.slice(2).split('='); return [k.toUpperCase().replace(/-/g, '_'), v.join('=') || 'true']; })
);
const cfg = (k, d) => args[k] ?? process.env[k] ?? d;

const MODE = String(cfg('MODE', 'online')).toLowerCase() === 'offline' ? 'offline' : 'online';
const PORT = Number(cfg('PORT', 3001));
const HTTPS_PORT = Number(cfg('HTTPS_PORT', 3443));
const MAX_ITEMS = Math.max(1, Math.min(120, Number(cfg('MAX_ITEMS', 30))));
const ADMIN_PIN = String(cfg('ADMIN_PIN', '2026'));
const WIFI_SSID = cfg('WIFI_SSID', '');
const WIFI_PASS = cfg('WIFI_PASS', '');
const ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.resolve(String(cfg('DATA_DIR', path.join(ROOT, 'data'))));
const MEDIA_DIR = path.join(DATA_DIR, 'media');
const ITEMS_FILE = path.join(DATA_DIR, 'items.json');
const CERT_DIR = path.join(ROOT, 'certs');
const SCENE_FILE = path.join(DATA_DIR, 'scene.json');
// Фон: файл public/bg.jpg (или .png/.webp), иначе BG_URL, иначе ёлка рисуется кодом
const PHOTO_TREE = { cx: 754, top: 80, bottom: 1030, half: 420, pow: 0.9 }; // форма ёлки на public/bg.jpg
const PHOTO_SHIFT_Y = Number(cfg('BG_SHIFT', 0)); // сдвиг картинки вниз, если над верхушкой нет места для звезды
function sceneBg() {
  if (String(cfg('BG', '')).toLowerCase() === 'none') return null;
  for (const f of ['bg.jpg', 'bg.jpeg', 'bg.png', 'bg.webp']) if (fs.existsSync(path.join(PUBLIC_DIR, f))) return '/' + f;
  return cfg('BG_URL', '') || null;
}
function readScene() {
  const bg = sceneBg();
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(SCENE_FILE, 'utf8')); } catch {}
  return { bg, shiftY: PHOTO_SHIFT_Y, tree: saved.bg === bg && saved.tree ? saved.tree : PHOTO_TREE };
}

fs.mkdirSync(MEDIA_DIR, { recursive: true });

// Ссылка ведущего: https://адрес/?key=… открывает экран ёлки на любом компьютере.
// Браузер запоминает ключ в cookie, гости по тому же адресу видят только страницу записи.
const HOST_KEY = (() => {
  if (cfg('HOST_KEY', '')) return String(cfg('HOST_KEY', ''));
  const f = path.join(DATA_DIR, 'host-key.txt');
  try { const k = fs.readFileSync(f, 'utf8').trim(); if (k.length >= 16) return k; } catch {}
  const k = crypto.randomBytes(18).toString('base64url');
  fs.writeFileSync(f, k + '\n', { mode: 0o600 });
  return k;
})();
const sameKey = k => { const a = Buffer.from(String(k || '')), b = Buffer.from(HOST_KEY); return a.length === b.length && crypto.timingSafeEqual(a, b); };
function cookie(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return '';
}
const hasHostKey = req => sameKey(cookie(req, 'elka_host'));

// ---------- состояние ----------
let items = [];
try { items = JSON.parse(fs.readFileSync(ITEMS_FILE, 'utf8')); } catch { items = []; }
items = items.filter(it => fs.existsSync(path.join(MEDIA_DIR, it.id + '.jpg')));
// мест стало меньше, чем в прошлый раз: кругляшки с лишних мест пересаживаем на свободные
for (const it of items.filter(x => x.slot >= MAX_ITEMS)) {
  const used = new Set(items.map(x => x.slot));
  it.slot = Array.from({ length: MAX_ITEMS }, (_, i) => i).find(i => !used.has(i)) ?? it.slot;
}
items = items.filter(it => it.slot < MAX_ITEMS);

// на Render адрес сервиса приходит сам (RENDER_EXTERNAL_URL)
let publicUrl = String(cfg('PUBLIC_URL', '') || process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');
let tunnelStatus = publicUrl ? 'ready' : 'none';
const USE_TUNNEL = MODE === 'online' && !publicUrl;
// Постоянный туннель Cloudflare. Токен — секрет: не печатаем его и не передаём в аргументах.
const NAMED = USE_TUNNEL ? readTunnelFile() : null;
function readTunnelFile() {
  for (const f of [path.join(ROOT, 'tunnel.json'), path.join(ROOT, 'release-files', 'tunnel.json')]) {
    if (!fs.existsSync(f)) continue;
    try {
      const c = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (c.url && c.token) return { url: String(c.url).replace(/\/+$/, ''), token: c.token };
    } catch {}
    console.error(`  ⚠️  Файл ${f} испорчен — постоянный адрес не подключится.`);
  }
  return null;
}
// по этой метке проверяем, что адрес ведёт именно на этот ноутбук
const INSTANCE = crypto.randomBytes(6).toString('hex');
let httpsEnabled = false;

function saveItems() {
  // через временный файл, чтобы список не испортился при сбое посреди записи
  try {
    fs.writeFileSync(ITEMS_FILE + '.tmp', JSON.stringify(items, null, 1));
    fs.renameSync(ITEMS_FILE + '.tmp', ITEMS_FILE);
  } catch (e) { console.error('  Не удалось сохранить список кругляшков:', e.message); }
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
  if (MODE === 'online') return publicUrl;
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
  '.jpg': 'image/jpeg', '.json': 'application/json', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.mp4': 'video/mp4',
};

function send(res, code, body, type = 'application/json; charset=utf-8', extra = {}) {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', ...extra });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

// видео отдаём частями (Range): без этого Safari не играет, а перемотка не работает
function serveVideo(req, res, file, type = 'video/mp4', cache = 'no-cache') {
  const size = fs.statSync(file).size;
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  let start = 0, end = size - 1;
  if (m && (m[1] || m[2])) {
    if (m[1]) { start = +m[1]; if (m[2]) end = Math.min(end, +m[2]); }
    else start = Math.max(0, size - +m[2]);
    if (start > end) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
  }
  res.writeHead(m ? 206 : 200, {
    'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': cache, 'Content-Length': end - start + 1,
    ...(m ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
  });
  const s = fs.createReadStream(file, { start, end });
  s.on('error', () => res.destroy());
  res.on('close', () => s.destroy());
  s.pipe(res);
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

// Снаружи (через туннель или хостинг) гостю доступны только страница записи и отправка кругляшка.
// Экран, админка и видео гостей открываются лишь на самом ноутбуке.
function isGuest(req) {
  if (MODE !== 'online' || hasHostKey(req)) return false;
  const host = String(req.headers.host || '').replace(/:\d+$/, '');
  return !!req.headers['cf-connecting-ip'] || !['localhost', '127.0.0.1'].includes(host);
}

// Не чаще раза в 6 секунд с одного телефона. По IP лимит мягкий: у всех гостей на Wi-Fi зала
// (и у многих на мобильном интернете) IP общий.
const DEVICE_PAUSE = 6000, IP_PER_MINUTE = 60;
const lastUpload = new Map();   // телефон -> время
const ipUploads = new Map();    // IP -> времена за последнюю минуту
setInterval(() => {
  const now = Date.now();
  for (const [k, t] of lastUpload) if (now - t > DEVICE_PAUSE) lastUpload.delete(k);
  for (const [k, l] of ipUploads) if (now - l[l.length - 1] > 60000) ipUploads.delete(k);
}, 60000).unref();
function clientIp(req) {
  return (req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').toString().split(',')[0].trim();
}

// ---------- обработчики ----------
// Одним запросом приходят картинка-анимация для ёлки (первые секунды) и само видео со звуком.
const MAX_VIDEO = 45 * 1024 * 1024;
const VIDEO_TYPES = { mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm' };
function videoExt(buf) {
  if (buf.length > 12 && buf.readUInt32BE(0) === 0x1a45dfa3) return 'webm';
  if (buf.length > 12 && buf.toString('latin1', 4, 8) === 'ftyp') return buf.toString('latin1', 8, 12) === 'qt  ' ? 'mov' : 'mp4';
  return null;
}
function removeMedia(it) {
  fs.unlink(path.join(MEDIA_DIR, it.id + '.jpg'), () => {});
  if (it.video) fs.unlink(path.join(MEDIA_DIR, it.id + '.' + it.video), () => {});
}

// Видео пишем сразу в файл, а не в память: на хостинге её мало (512 МБ),
// а десятки гостей могут отправлять одновременно.
const TMP_DIR = path.join(DATA_DIR, 'tmp');
fs.rmSync(TMP_DIR, { recursive: true, force: true });
fs.mkdirSync(TMP_DIR, { recursive: true });
function saveBody(req, file, limit) {
  return new Promise((resolve, reject) => {
    let size = 0, done = false;
    const out = fs.createWriteStream(file);
    const fail = err => { if (done) return; done = true; out.destroy(); fs.unlink(file, () => {}); reject(err); };
    req.on('data', c => {
      size += c.length;
      if (size > limit) { fail(Object.assign(new Error('too large'), { code: 413 })); req.destroy(); }
    });
    req.on('error', fail);
    req.on('aborted', () => fail(new Error('aborted')));
    out.on('error', fail);
    out.on('finish', () => { if (!done) { done = true; resolve(size); } });
    req.pipe(out);
  });
}
function readPart(file, start, length) {
  const fd = fs.openSync(file, 'r');
  try { const b = Buffer.alloc(length); const n = fs.readSync(fd, b, 0, length, start); return b.subarray(0, n); }
  finally { fs.closeSync(fd); }
}
function copyPart(src, dst, start) {
  return new Promise((resolve, reject) => {
    const r = fs.createReadStream(src, { start }), w = fs.createWriteStream(dst);
    r.on('error', reject); w.on('error', reject); w.on('finish', resolve);
    r.pipe(w);
  });
}

async function handleUpload(req, res) {
  const ip = clientIp(req);
  const now = Date.now();
  const recent = (ipUploads.get(ip) || []).filter(t => now - t < 60000);
  if (recent.length >= IP_PER_MINUTE) return send(res, 429, { error: 'Сейчас очень много желающих — попробуйте через минуту' });

  const body = Object.fromEntries(new URL(req.url, 'http://x').searchParams);
  const device = /^[a-z0-9-]{8,64}$/i.test(body.device || '') ? ip + '|' + body.device : ip;
  if (now - (lastUpload.get(device) || 0) < DEVICE_PAUSE) return send(res, 429, { error: 'Подождите пару секунд и попробуйте снова' });

  const cols = Number(body.cols), rows = Number(body.rows), frames = Number(body.frames), fps = Number(body.fps), size = Number(body.size);
  const spriteLen = body.sprite === undefined ? null : Number(body.sprite);
  if (!(cols >= 1 && cols <= 12) || !(rows >= 1 && rows <= 12) || !(frames >= 1 && frames <= cols * rows) || !(fps > 0 && fps <= 30) || !(size >= 64 && size <= 400)
      || !(spriteLen === null || (Number.isInteger(spriteLen) && spriteLen > 2 && spriteLen <= 4 * 1024 * 1024))) {
    req.resume();
    return send(res, 400, { error: 'Неверный формат кругляшка' });
  }

  const tmp = path.join(TMP_DIR, crypto.randomBytes(8).toString('hex'));
  let total;
  try { total = await saveBody(req, tmp, MAX_VIDEO + 4 * 1024 * 1024); }
  catch (e) { return send(res, e.code === 413 ? 413 : 400, { error: e.code === 413 ? 'Видео слишком большое — сними покороче' : 'Не удалось получить видео, попробуй ещё раз' }); }

  try {
    const sLen = spriteLen === null ? total : spriteLen;
    if (sLen > total) return send(res, 400, { error: 'Неверный формат кругляшка' });
    const jpg = readPart(tmp, 0, sLen);
    if (jpg[0] !== 0xff || jpg[1] !== 0xd8) return send(res, 400, { error: 'Неверный формат кругляшка' });
    const video = total > sLen ? videoExt(readPart(tmp, sLen, 16)) : null;
    if (total > sLen && !video) return send(res, 400, { error: 'Этот формат видео не подходит. Попробуй снять ещё раз' });

    lastUpload.set(device, Date.now());
    ipUploads.set(ip, [...recent, Date.now()]);
    const id = crypto.randomBytes(6).toString('hex');
    fs.writeFileSync(path.join(MEDIA_DIR, id + '.jpg'), jpg);
    if (video) await copyPart(tmp, path.join(MEDIA_DIR, id + '.' + video), sLen);

    const { slot, replaced } = pickSlot();
    if (replaced) {
      items = items.filter(it => it.id !== replaced.id);
      removeMedia(replaced);
    }
    const item = { id, slot, cols, rows, frames, fps, size, createdAt: Date.now(), ...(video ? { video, mirror: body.mirror === '1' } : {}) };
    items.push(item);
    saveItems();
    broadcast('add', { item, replacedId: replaced ? replaced.id : null });
    send(res, 200, { ok: true, slot, total: items.length });
  } finally { fs.unlink(tmp, () => {}); }
}

// Сам ноутбук ёлки (не телефоны гостей и не другие компьютеры в сети)
function isLaptop(req) {
  const ra = req.socket.remoteAddress || '', host = String(req.headers.host || '').replace(/:\d+$/, '');
  return /^(::1|127\.|::ffff:127\.)/.test(ra) && !req.headers['cf-connecting-ip'] && ['localhost', '127.0.0.1'].includes(host);
}
function clearTree() {
  for (const it of items) removeMedia(it);
  items = [];
  saveItems();
  broadcast('clear', {});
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
    removeMedia(it);
    saveItems();
    broadcast('remove', { id: it.id });
    return send(res, 200, { ok: true });
  }
  if (action === 'clear') {
    clearTree();
    return send(res, 200, { ok: true });
  }
  send(res, 404, { error: 'not found' });
}

async function handler(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (p === '/healthz') return send(res, 200, { ok: true }, undefined, { 'X-Elka': INSTANCE });
    // вход ведущего по ссылке с ключом: запоминаем в cookie и убираем ключ из адресной строки
    // «+» в адресе браузер превращает в пробел — ключи от Render часто содержат «+»
    if (req.method === 'GET' && url.searchParams.has('key') && sameKey(url.searchParams.get('key').replace(/ /g, '+'))) {
      const secure = req.headers['cf-connecting-ip'] || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
      res.writeHead(302, { Location: p, 'Cache-Control': 'no-store', 'Set-Cookie': `elka_host=${encodeURIComponent(HOST_KEY)}; Path=/; Max-Age=${60 * 60 * 24 * 60}; HttpOnly; SameSite=Lax${secure}` });
      return res.end();
    }
    if (isGuest(req)) {
      if (req.method === 'GET' && (p === '/' || p === '/p' || p === '/p/')) return serveFile(res, path.join(PUBLIC_DIR, 'phone.html'));
      if (req.method === 'POST' && p === '/api/upload') return await handleUpload(req, res);
      return send(res, 404, { error: 'not found' });
    }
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
      const mv = /^\/media\/([a-f0-9]{12})\.(mp4|mov|webm)$/.exec(p);
      if (mv && fs.existsSync(path.join(MEDIA_DIR, p.slice(7)))) return serveVideo(req, res, path.join(MEDIA_DIR, p.slice(7)), VIDEO_TYPES[mv[2]], 'public, max-age=31536000, immutable');
      // прочая статика из public/
      const file = path.normalize(path.join(PUBLIC_DIR, decodeURIComponent(p)));
      if (file.startsWith(PUBLIC_DIR + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) return file.endsWith('.mp4') ? serveVideo(req, res, file) : serveFile(res, file);
      return send(res, 404, { error: 'not found' });
    }
    if (req.method === 'POST') {
      if (p === '/api/upload') return await handleUpload(req, res);
      // «Новая игра» в меню экрана: без PIN, но только с самого ноутбука
      if (p === '/api/reset') {
        if (!isLaptop(req) && !hasHostKey(req)) return send(res, 403, { error: 'Только для ведущего' });
        clearTree();
        return send(res, 200, { ok: true });
      }
      if (p === '/api/scene') {
        // менять раскладку можно только с самого ноутбука, не с телефонов гостей
        const ra = req.socket.remoteAddress || '';
        if ((!/^(::1|127\.|::ffff:127\.)/.test(ra) || req.headers['cf-connecting-ip']) && !hasHostKey(req)) return send(res, 403, { error: 'Только для ведущего' });
        let body;
        try { body = JSON.parse((await readBody(req, 5000)).toString('utf8')); } catch { return send(res, 400, { error: 'bad json' }); }
        const t = body.tree || {};
        const tree = { cx: +t.cx, top: +t.top, bottom: +t.bottom, half: +t.half, pow: +t.pow || 1 };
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
const sleep = ms => new Promise(r => setTimeout(r, ms));

function setTunnel(status, url) {
  if (status === tunnelStatus && url === publicUrl) return;
  tunnelStatus = status; publicUrl = url;
  broadcast('config', publicConfig());
}

function findCloudflared() {
  const exe = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
  for (const f of [cfg('CLOUDFLARED', ''), path.join(ROOT, 'bin', exe), path.join(ROOT, exe)]) if (f && fs.existsSync(f)) return f;
  return spawnSync(exe, ['--version'], { stdio: 'ignore', windowsHide: true }).status === 0 ? exe : null;
}

// Проверяем адрес без DNS: идём прямо на IP Cloudflare с нужным именем (SNI). Иначе DNS роутера
// может надолго запомнить «такого адреса нет», и эту ошибку получат телефоны.
const CF_EDGE_IPS = ['104.16.230.132', '104.16.231.132'];
function checkVia(ip, hostname) {
  return new Promise(resolve => {
    const req = https.get({
      host: hostname, path: '/healthz', timeout: 8000, agent: false,
      lookup: (_h, opts, cb) => (opts && opts.all ? cb(null, [{ address: ip, family: 4 }]) : cb(null, ip, 4)),
    }, res => {
      res.resume();
      const id = res.headers['x-elka'];
      resolve(res.statusCode === 200 && id ? (id === INSTANCE ? 'ok' : 'other') : false);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => resolve(false));
  });
}

let warnedAt = 0;
async function isReachable(url) {
  const { hostname } = new URL(url);
  for (const ip of CF_EDGE_IPS) {
    const r = await checkVia(ip, hostname);
    if (r === 'other' && Date.now() - warnedAt > 60000) {
      warnedAt = Date.now();
      console.error('\n  !!! Эта же ёлка запущена ещё на одном компьютере — кругляшки будут попадать то туда, то сюда.');
      console.error('  !!! Закройте её на втором компьютере.\n');
    }
    if (r) return true;
  }
  return false;
}

let tunnelProc = null;
async function openTunnel(bin) {
  const cfArgs = ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${PORT}`, ...(NAMED ? ['run'] : [])];
  // токен — через окружение, чтобы его не было видно в списке процессов
  const env = NAMED ? { ...process.env, TUNNEL_TOKEN: NAMED.token } : process.env;
  const proc = tunnelProc = spawn(bin, cfArgs, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env });
  const t = { proc, exited: false, url: NAMED ? NAMED.url : '' };
  let log = '';
  const onData = d => {   // вывод обязательно вычитываем, иначе cloudflared зависнет
    log = (log + d).slice(-4000);
    if (!t.url) t.url = (/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i.exec(log) || [''])[0];
  };
  proc.stdout.on('data', onData); proc.stderr.on('data', onData);
  proc.on('error', () => { t.exited = true; });
  proc.on('exit', () => { t.exited = true; });
  // временный адрес Cloudflare включает не сразу, иногда через минуту-полторы
  const deadline = Date.now() + (NAMED ? 60000 : 180000);
  while (!t.exited && Date.now() < deadline) {
    await sleep(1000);
    if (t.url && await isReachable(t.url)) return t;
  }
  proc.kill();
  const why = log.split('\n').filter(l => / ERR /.test(l)).slice(-2).join('\n  ');
  throw new Error((t.exited ? 'cloudflared завершился' : 'адрес не отвечает') + (why ? '\n  ' + why : ''));
}

// Держим адрес живым: проверяем каждые 15 секунд, после трёх неудач подряд перезапускаем cloudflared.
async function superviseTunnel() {
  const bin = findCloudflared();
  if (!bin) {
    setTunnel('missing', '');
    console.error('\n  ⚠️  Не найден cloudflared — гости не смогут зайти.');
    console.error('     Mac: brew install cloudflared · Windows: winget install --id Cloudflare.cloudflared');
    console.error('     Установите и запустите ёлку снова.\n');
    return;
  }
  for (let first = true; ; first = false) {
    setTunnel('starting', '');
    console.log(first ? `  Подключаю адрес ${NAMED ? NAMED.url : '(временный)'}…` : '\n  Связь с Cloudflare пропала — переподключаюсь…');
    let t;
    try { t = await openTunnel(bin); }
    catch (e) { console.error('  Не получилось:', e.message, '\n  Пробую ещё раз через 5 секунд'); await sleep(5000); continue; }
    setTunnel('ready', t.url);
    console.log(`\n  🌐 ЁЛКА ГОТОВА. Гости заходят сюда: ${t.url}\n     Ссылка ведущего (экран ёлки на любом компьютере, гостям не давать):\n     ${t.url}/?key=${HOST_KEY}\n     Не закрывайте это окно и крышку ноутбука.\n`);
    for (let fails = 0; !t.exited && fails < 3;) {
      for (let i = 0; i < 15 && !t.exited; i++) await sleep(1000);
      if (!t.exited) fails = await isReachable(t.url) ? 0 : fails + 1;
    }
    t.proc.kill();
  }
}

// ---------- ноутбук не засыпает, пока работает ёлка ----------
function keepAwake() {
  let p;
  if (process.platform === 'darwin') {
    p = spawn('caffeinate', ['-dis', '-w', String(process.pid)], { stdio: 'ignore' });
  } else if (process.platform === 'win32') {
    const ps = 'Add-Type -Namespace W -Name P -MemberDefinition \'[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);\';' +
      ' while ($true) { [W.P]::SetThreadExecutionState([uint32]2147483651) | Out-Null; Start-Sleep 30;' +
      ` if (-not (Get-Process -Id ${process.pid} -ErrorAction SilentlyContinue)) { break } }`;
    p = spawn('powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')], { stdio: 'ignore', windowsHide: true });
  } else return;
  p.on('error', () => {});
  process.on('exit', () => p.kill());
}

function openBrowser() {
  if (cfg('NO_OPEN', '')) return;
  const url = `http://localhost:${PORT}/`;
  const [cmd, a] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : [process.platform === 'darwin' ? 'open' : 'xdg-open', [url]];
  spawn(cmd, a, { stdio: 'ignore', windowsHide: true }).on('error', () => {});
}

// ---------- будильник для хостинга ----------
// Бесплатный Render усыпляет сервис, если 15 минут нет входящих запросов. Сервер сам заходит
// на свой публичный адрес — запрос идёт через интернет и для Render выглядит как посетитель.
function startKeepAwake() {
  const on = String(cfg('KEEP_AWAKE', process.env.RENDER_EXTERNAL_URL ? '1' : '0'));
  if (on === '0' || !publicUrl || USE_TUNNEL) return;
  const every = Math.max(60000, Number(cfg('KEEP_AWAKE_MS', 10 * 60 * 1000)));
  let fails = 0;
  const ping = async () => {
    try {
      const r = await fetch(publicUrl + '/healthz', { cache: 'no-store', headers: { 'User-Agent': 'elka-keep-awake' }, signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      if (fails) console.log('  Будильник: адрес снова отвечает');
      fails = 0;
    } catch (e) { if (++fails <= 3) console.error('  Будильник: адрес не ответил —', e.message); }
  };
  setTimeout(ping, 30000);
  setInterval(ping, every).unref();
  console.log(`  Будильник включён: раз в ${Math.round(every / 60000)} мин захожу на ${publicUrl}/healthz, чтобы сервис не засыпал`);
}

// ---------- старт ----------
process.on('exit', () => { if (tunnelProc) tunnelProc.kill(); });
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => process.exit(0));

const server = http.createServer(handler);
server.on('error', async e => {
  if (e.code !== 'EADDRINUSE') { console.error('  Сервер не запустился:', e.message); process.exit(1); }
  const ours = await fetch(`http://127.0.0.1:${PORT}/healthz`).then(r => r.headers.has('x-elka')).catch(() => false);
  if (ours) { console.log('\n  Ёлка уже запущена в другом окне — открываю её.\n'); openBrowser(); }
  else console.error(`\n  Порт ${PORT} занят другой программой. Закройте её и запустите ёлку снова.\n`);
  setTimeout(() => process.exit(1), 1000);
});
// с туннелем слушаем только сам ноутбук: снаружи зайти можно лишь через Cloudflare
server.listen(PORT, USE_TUNNEL ? '127.0.0.1' : '0.0.0.0', () => {
  // случайная ошибка посреди праздника не должна гасить ёлку
  process.on('uncaughtException', e => console.error('  [ошибка, ёлка продолжает работать]', e));
  process.on('unhandledRejection', e => console.error('  [ошибка, ёлка продолжает работать]', e));
  const keyFile = path.join(CERT_DIR, 'key.pem'), certFile = path.join(CERT_DIR, 'cert.pem');
  if (MODE === 'offline' && fs.existsSync(keyFile) && fs.existsSync(certFile)) {
    try {
      https.createServer({ key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) }, handler).listen(HTTPS_PORT, '0.0.0.0');
      httpsEnabled = true;
    } catch (e) { console.log('  Не удалось включить HTTPS:', e.message); }
  }
  keepAwake();
  console.log('\n  🎄 Живая ёлка запущена — режим: ' + (MODE === 'online' ? 'С ИНТЕРНЕТОМ' : 'БЕЗ ИНТЕРНЕТА'));
  console.log(`  Экран для проектора:  http://localhost:${PORT}/   (F — полный экран)`);
  console.log(`  Админка:              http://localhost:${PORT}/admin   PIN: ${ADMIN_PIN}`);
  if (MODE === 'offline') {
    console.log(`  Ссылка для гостей:    ${phoneUrl()}`);
    console.log('  Телефоны должны быть в той же Wi-Fi сети, что и этот компьютер.');
  }
  console.log(`  Кругляшков на ёлке:   ${items.length} из ${MAX_ITEMS}\n`);
  openBrowser();
  if (USE_TUNNEL) superviseTunnel();
  else if (MODE === 'online') console.log(`  🌐 Гости заходят сюда: ${publicUrl}\n  Ссылка ведущего (гостям не давать): ${publicUrl}/?key=${HOST_KEY}\n`);
  startKeepAwake();
});
