// Собирает архив для другого ноутбука: release/zhivaya-elka.zip
// Внутри сайт, сервер, Node.js и cloudflared для Windows и ключ адреса (tunnel.json).
// Из ~/.cloudflared ничего не берётся.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

process.chdir(path.join(path.dirname(fileURLToPath(import.meta.url)), '..'))

const NODE = 'v24.24.0'
const CLOUDFLARED = '2026.12.0'
const CLOUDFLARED_SHA = 'd0e5ea55d46d0d28e5b55029f5a960b08751594634eb75e43652aeeb0082bcba'
const NAME = 'zhivaya-elka'
const OUT = `release/${NAME}`
const CACHE = '.cache'

if (!fs.existsSync('release-files/tunnel.json')) throw new Error('Нет release-files/tunnel.json — без него не будет вашего адреса')

// Скачивает файл один раз и всегда сверяет контрольную сумму
async function download(url, name, sha256) {
  const file = `${CACHE}/${name}`
  if (!sha256) throw new Error(`${name}: неизвестна контрольная сумма`)
  if (!fs.existsSync(file)) {
    console.log('Скачиваю', url)
    const res = await fetch(url)
    if (!res.ok) throw new Error(`${url}: ${res.status}`)
    fs.mkdirSync(CACHE, { recursive: true })
    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()))
  }
  if (crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== sha256) {
    fs.unlinkSync(file)
    throw new Error(`${name}: контрольная сумма не совпала`)
  }
  return file
}

const nodeName = `node-${NODE}-win-x64`
const sums = await (await fetch(`https://nodejs.org/dist/${NODE}/SHASUMS256.txt`)).text()
const nodeSha = sums.split('\n').find((l) => l.endsWith(`  ${nodeName}.zip`))?.split(' ')[0]
const nodeZip = await download(`https://nodejs.org/dist/${NODE}/${nodeName}.zip`, `${nodeName}.zip`, nodeSha)
const cfExe = await download(
  `https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED}/cloudflared-windows-amd64.exe`,
  `cloudflared-${CLOUDFLARED}.exe`,
  CLOUDFLARED_SHA,
)

fs.rmSync('release', { recursive: true, force: true })
fs.mkdirSync(`${OUT}/node`, { recursive: true })
fs.mkdirSync(`${OUT}/bin`, { recursive: true })
for (const d of ['server', 'public']) fs.cpSync(d, `${OUT}/${d}`, { recursive: true, filter: (f) => !f.endsWith('.DS_Store') })
for (const f of ['START-WINDOWS.bat', 'START-MAC.command', 'INSTRUKCIYA.txt', 'PROMPT-DLYA-NEIROSETI.txt', 'tunnel.json']) fs.cpSync(`release-files/${f}`, `${OUT}/${f}`)
execFileSync('unzip', ['-qjo', nodeZip, `${nodeName}/node.exe`, `${nodeName}/LICENSE`, '-d', `${OUT}/node`])
fs.cpSync(cfExe, `${OUT}/bin/cloudflared.exe`)

execFileSync('zip', ['-qr', `${NAME}.zip`, NAME], { cwd: 'release' })
fs.chmodSync(`release/${NAME}.zip`, 0o600)
console.log(`\nГотово: release/${NAME}.zip (${Math.round(fs.statSync(`release/${NAME}.zip`).size / 1e6)} МБ)`)
console.log('Внутри ключ от адреса — не выкладывайте архив в открытый доступ.')
