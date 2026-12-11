// Генерация QR-кода в SVG. Кодировщик — QRCode for JavaScript (c) Kazuhiko Arase, MIT (папка qr/).
// style: 'plain'  — классические квадраты, тёмное на белом
//        'festive' — круглые точки и скруглённые «глазки», тёмно-синий на светло-золотом (под дизайн ёлки)
'use strict';
const QRCode = require('./qr');
const QRErrorCorrectLevel = require('./qr/QRErrorCorrectLevel');

function qrSvg(text, { quiet = 2, style = 'plain', dark = '#0b1a2e', light = '#ffffff', dot = 0.46, eyeRx = 0 } = {}) {
  // кодировщик работает с байтами: переводим UTF-8 в «байтовую» строку (нужно для кириллицы в имени Wi-Fi)
  const bytes = Buffer.from(String(text), 'utf8').toString('latin1');
  const festive = style === 'festive';
  const qr = new QRCode(-1, festive ? QRErrorCorrectLevel.Q : QRErrorCorrectLevel.M);
  qr.addData(bytes);
  qr.make();
  const n = qr.getModuleCount();
  const size = n + quiet * 2;

  if (!festive) {
    let d = '';
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + quiet} ${r + quiet}h1v1h-1z`;
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges">` +
      `<rect width="${size}" height="${size}" fill="${light}"/><path d="${d}" fill="${dark}"/></svg>`;
  }

  // «глазки» в трёх углах рисуем отдельно скруглёнными квадратами
  const inFinder = (r, c) => (r < 7 && c < 7) || (r < 7 && c >= n - 7) || (r >= n - 7 && c < 7);
  let dots = '';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (inFinder(r, c) || !qr.isDark(r, c)) continue;
      dots += `<circle cx="${c + quiet + 0.5}" cy="${r + quiet + 0.5}" r="${dot}"/>`;
    }
  }
  const eye = (r, c) => {
    const x = c + quiet, y = r + quiet;
    return `<rect x="${x + 0.5}" y="${y + 0.5}" width="6" height="6" rx="${eyeRx}" fill="none" stroke="${dark}" stroke-width="1"/>` +
      `<rect x="${x + 2}" y="${y + 2}" width="3" height="3" rx="${eyeRx * 0.55}" fill="${dark}"/>`;
  };
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}">` +
    `<rect width="${size}" height="${size}" rx="${quiet * 0.9}" fill="${light}"/>` +
    `<g fill="${dark}">${dots}</g>${eye(0, 0)}${eye(0, n - 7)}${eye(n - 7, 0)}</svg>`;
}

module.exports = { qrSvg };
