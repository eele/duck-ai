#!/usr/bin/env node
/**
 * Take one look and save it: the manual entry point for the camera path.
 *
 * This is the smallest thing that proves the duck can see -- signalling, ICE, DTLS,
 * SRTP, depacketization and decode in one run, with the per-step counters printed so a
 * failure says which step failed. It writes a JPEG and nothing else: no board writes, no
 * service restarts, and the vendor viewer keeps working (mediad supports several
 * consumers, and this one hangs up when it is done).
 *
 * Usage:
 *   node tools/look.mjs                       # save to /tmp/duck-look.jpg
 *   node tools/look.mjs --out shots/now.jpg
 *   DUCK_CAMERA_BACKEND=webrtc node tools/look.mjs --ask "what is in front of me?"
 *   node tools/look.mjs --host 192.0.2.77 --frames 20
 */
import { writeFileSync } from 'node:fs'
import { Eyes } from '../src/camera/consume.js'
import { loadConfig } from '../src/config.js'
import { Logger } from '../src/log.js'

const argv = process.argv.slice(2)
const opt = (name, dflt) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 ? argv[i + 1] : dflt
}
const cfg = loadConfig()
const v = cfg.values
const log = new Logger({ level: process.env.DUCK_LOG_LEVEL ?? 'info' })
const host = String(opt('host', v['camera.host'] || v['board.host']))
const out = String(opt('out', '/tmp/duck-look.jpg'))

console.log(`看一眼 ${host}:${v['camera.signalPort']} …`)
const eyes = new Eyes({
  host,
  port: Number(v['camera.signalPort']),
  log,
  ffmpeg: String(v['camera.ffmpeg']) || undefined,
  python: String(v['camera.python']) || false,
  maxEdge: Number(v['camera.maxEdge']),
  quality: Number(v['camera.quality']),
  timeoutMs: Number(v['camera.waitMs']),
  settleFrames: Number(v['camera.settleFrames']),
})
const r = await eyes.snapshot({ decodeTimeoutMs: Number(v['camera.decodeTimeoutMs']) })
if (!r.ok) {
  console.error(`没看到东西：${r.reason}`)
  console.error('分步计数：', JSON.stringify(r.stats))
  console.error('提示：signalling 单独测用 `node tools/doctor.mjs --only camera`；' +
    '若 stats.tracks>0 而 units=0，是 RTP 到了但没凑齐一帧（解码器之前）；' +
    '若 tracks=0，是 ICE/DTLS 没通。')
  process.exit(1)
}
writeFileSync(out, r.jpeg)
console.log(`✓ ${out}  ${r.jpeg.length}B  解码 ${r.decoded} 帧 / 收到 ${r.frames} 帧  ${r.ms}ms`)
console.log('  计数：', JSON.stringify(r.stats))
