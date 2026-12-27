#!/usr/bin/env node
/**
 * Is the microphone actually alive? Not "did pw-record exit 0" -- alive means real
 * waveform energy. A codec whose input mux registers drifted back to 0xFF records
 * perfect silence, and every layer above it (pw-record, SSH, VAD, the logs) reports
 * success. That failure mode has already cost hours once, so the amplitude check is
 * a first-class tool rather than something reconstructed each time it is needed.
 *
 *   node tools/mic_level.mjs [seconds] [--save /tmp/x.pcm]
 */
import fs from 'node:fs'
import { loadConfig, redacted, CONFIG_SOURCES } from '../src/config.js'
import { Logger } from '../src/log.js'
import { Board } from '../src/transport/pool.js'
import { SOURCE_QUERY, recordCommand } from '../src/listen/asr.js'

const secs = Number(process.argv[2] ?? 5)
const saveAt = process.argv.indexOf('--save')
const savePath = saveAt > -1 ? process.argv[saveAt + 1] : ''

const cfg = loadConfig()
const log = new Logger({ level: process.env.DUCK_LOG_LEVEL ?? 'warn' })
const board = new Board({ values: cfg.values, log })

const probe = await board.exec(SOURCE_QUERY, { timeout: 15, label: 'mic-source' })
const src = String(probe.text || '').trim().split('\n')[0].trim()
if (!src) {
  console.error('no aic3104 input node:', JSON.stringify(probe).slice(0, 200))
  process.exit(4)
}
const cmd = recordCommand(src)
console.error(`capturing ${secs}s from ${src}`)
const child = board.stream(cmd, { label: 'mic-level' })
const chunks = []
child.stdout.on('data', (b) => chunks.push(b))
child.stderr.on('data', () => {})
await new Promise((r) => setTimeout(r, secs * 1000))
// Measure from what already arrived, then tear down. Awaiting the child's close
// unconditionally is how this tool used to hang: killing the local ssh does not
// guarantee the remote pw-record notices, and the numbers we came for are already
// in hand.
child.kill('SIGTERM')
await Promise.race([
  new Promise((r) => child.on('close', r)),
  new Promise((r) => setTimeout(r, 2000)),
])

const buf = Buffer.concat(chunks)
const n = Math.floor(buf.length / 2)
if (!n) {
  console.log('bytes=0 — 采集完全没起来（pw-record 起不来 / 节点名错 / SSH 断了）')
  process.exit(1)
}
let sum = 0
let peak = 0
let loud = 0
for (let i = 0; i < n; i++) {
  const v = buf.readInt16LE(i * 2)
  const a = Math.abs(v)
  sum += v * v
  if (a > peak) peak = a
  if (a > 1500) loud++
}
const rms = Math.sqrt(sum / n)
if (savePath) fs.writeFileSync(savePath, buf)
console.log(
  `bytes=${buf.length} dur=${(n / 16000).toFixed(2)}s rms=${rms.toFixed(1)} peak=${peak}` +
    ` 有声=${((100 * loud) / n).toFixed(2)}%  ${savePath ? '已存 ' + savePath : ''}`,
)
console.log(
  peak < 200
    ? '结论：静音。查麦克风通道寄存器 reg17/reg18 是否 0xF0（0xFF = 输入mux断开），以及 mic_route 服务'
    : peak < 3000
      ? '结论：有信号但很轻，考虑提高 ADC 增益或靠近说话'
      : '结论：音频正常',
)
