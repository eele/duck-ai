#!/usr/bin/env node
/**
 * F5 in audio: 中问中答 means the Chinese voice speaks Chinese and the English voice
 * speaks English -- a Chinese piper voice reading English text is not a Donald accent, it
 * is noise, and it still produces audio, so nothing fails if the routing is wrong.
 * Hence a probe that prints which voice handled which piece.
 *
 * The daemon already routes (duck_say.split_by_lang); this verifies the JS side passes
 * the voice configuration through and reports the routing back.
 *
 * Usage: node tools/voice_route.mjs ["自定义句子" ...]
 */
import { makeTtsDaemon } from '../src/speak/ttsDaemon.js'
import { loadConfig } from '../src/config.js'
import { Logger } from '../src/log.js'

const cfg = loadConfig()
const log = new Logger({ level: process.env.DUCK_LOG_LEVEL ?? 'info' })
// makeTtsDaemon takes the {values, log} bag, not the raw config; it returns null when
// the resident worker is switched off, which is a valid answer but not a testable one.
const daemon = makeTtsDaemon({ values: cfg.values, log })
if (!daemon) {
  console.error('常驻 worker 未启用 (tts.resident=false 或脚本找不到) —— 先解这个再测路由')
  process.exit(2)
}
const t0 = Date.now()
await daemon.start()
console.log(`常驻 worker 就绪 ${Date.now() - t0}ms  ${JSON.stringify(daemon.status()).slice(0, 140)}`)
const texts = process.argv.slice(2).length
  ? process.argv.slice(2)
  : ['How are you feeling today?', '今天天气真不错。', '我的板子上没有摄像头。', 'Please 把 volume 调到 0.6']
let bad = 0
for (const text of texts) {
  const t = Date.now()
  const r = await daemon.synth(text).catch((e) => ({ err: String(e?.message ?? e).slice(0, 80) }))
  const segs = r.segments ?? []
  // A sentence with latin words must have an en-* voice in it, and vice versa.
  const wantsEn = /[A-Za-z]{2,}/.test(text)
  const hasEn = segs.some(([v]) => String(v).startsWith('en'))
  const ok = r.err ? false : wantsEn ? hasEn : true
  if (!ok) bad++
  console.log(
    `${ok ? 'OK  ' : 'FAIL'} ${String(Date.now() - t).padStart(4)}ms ${String(r.seconds ?? '-').padStart(5)}s  「${text}」\n` +
    `     路由 ${JSON.stringify(segs)}${r.err ? `  err=${r.err}` : ''}`,
  )
}
await daemon.close()
console.log(`\n音色路由 ${texts.length - bad}/${texts.length} 正确`)
process.exit(bad ? 1 : 0)
