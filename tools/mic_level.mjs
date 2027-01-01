#!/usr/bin/env node
/**
 * Is the microphone actually alive? Not "did pw-record exit 0" -- alive means real
 * waveform energy. A codec whose input mux registers drifted back to 0xFF records
 * perfect silence, and every layer above it (pw-record, SSH, VAD, the logs) reports
 * success. That failure mode has already cost hours once, so the amplitude check is
 * a first-class tool rather than something reconstructed each time it is needed.
 *
 *   node tools/mic_level.mjs [seconds] [--save /tmp/x.pcm] [--input auto|bt|onboard]
 *   node tools/mic_level.mjs --selftest [--asr]
 *
 * --selftest answers the question the amplitude numbers alone cannot: a quiet room is
 * quiet on a healthy microphone too, so a low rms proves nothing. It puts a known signal
 * in the room -- the duck's own voice, out of the board's speaker, at a known distance --
 * and asks whether the chosen microphone moves. That is the difference between 「耳机没戴」
 * and 「你声音太小」, and nothing in the log can tell them apart by itself.
 *
 * --asr additionally hands the selftest audio to the recogniser, so one run covers
 * microphone → SSH → VAD → recogniser, which is the chain 「听不到」 travels along.
 */
import fs from 'node:fs'
import { spawn } from 'node:child_process'
import { loadConfig } from '../src/config.js'
import { Logger } from '../src/log.js'
import { Board } from '../src/transport/pool.js'
import { resolveSource, recordCommand, pcmLevel, Keepalive } from '../src/listen/audioSource.js'
import { pcmToWav } from '../src/listen/asrHttp.js'

const argv = process.argv.slice(2)
const flag = (name) => argv.indexOf(name)
const optVal = (name, d) => (flag(name) > -1 ? argv[flag(name) + 1] : d)
const secs = Math.max(1, Number(argv.find((a) => /^\d+$/.test(a)) ?? 5))
const savePath = optVal('--save', '')
const selftest = flag('--selftest') > -1
const withAsr = flag('--asr') > -1
const TEST_SENTENCE = '测试测试，一二三四是数字，五六七八九十。'

const cfg = loadConfig()
const log = new Logger({ level: process.env.DUCK_LOG_LEVEL ?? 'warn' })
const board = new Board({ values: cfg.values, log })

const mode = optVal('--input', String(cfg.values['listen.input'] ?? 'auto'))
const found = await resolveSource(board, mode, log)
if (!found.src) {
  console.error(`没有可用的麦（--input ${mode}），试过：${JSON.stringify(found.tried)}`)
  process.exit(4)
}

// A headset microphone measured without the keepalive is measured dead: the SCO link
// delivers digital silence a couple of seconds after it comes up unless something is
// playing into it. Measuring that and calling it "the microphone is broken" is exactly the
// wrong conclusion, so the tool starts the same keepalive `start` would.
let keep = null
if (found.kind === 'bt') {
  keep = new Keepalive({
    board,
    local: String(cfg.values['asr.keepaliveScript'] || '') || undefined,
    remote: String(cfg.values['asr.keepalivePath']),
    log,
  })
  const k = await keep.start()
  if (!k.ok) console.error(`保活没起来：${JSON.stringify(k)} —— 耳机麦可能只送数字零，测出来的数字别当真`)
}

/** Capture for `s` seconds from the resolved node and measure what arrived. */
async function capture(s) {
  const cmd = recordCommand(found.src)
  const child = board.stream(cmd, { label: 'mic-level' })
  const chunks = []
  child.stdout.on('data', (b) => chunks.push(b))
  child.stderr.on('data', () => {})
  await new Promise((r) => setTimeout(r, s * 1000))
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
  return { buf, level: pcmLevel(buf) }
}

const line = (tag, l) =>
  `${tag} dur=${l.seconds.toFixed(2)}s rms=${l.rms.toFixed(1)} peak=${l.peak} 有声=${l.voicedPct.toFixed(2)}%`

console.error(`麦：${found.kind} ${found.src}`)
console.error(`自测前请先戴上耳机并靠近；下面这句话会从鸭子自己的喇叭放出来：${TEST_SENTENCE}`)

let pcm = null
let speaking = null
if (selftest) {
  const base = await capture(2)
  console.error(line('底噪  ', base.level))
  // Capture across the whole utterance, duck talking at the far end.
  const child = board.stream(recordCommand(found.src), { label: 'mic-level-speak' })
  const chunks = []
  child.stdout.on('data', (b) => chunks.push(b))
  child.stderr.on('data', () => {})
  await new Promise((r) => setTimeout(r, 800))
  const say = spawn(process.execPath, ['src/index.js', 'say', TEST_SENTENCE], { stdio: 'inherit' })
  await new Promise((r) => setTimeout(r, 8000))
  child.kill('SIGTERM')
  say.kill('SIGKILL')
  await Promise.race([
    new Promise((r) => child.on('close', r)),
    new Promise((r) => setTimeout(r, 2000)),
  ])
  pcm = Buffer.concat(chunks)
  speaking = pcmLevel(pcm)
  console.error(line('说话中', speaking))
  const gain = base.level.rms > 0 ? speaking.rms / base.level.rms : Infinity
  const alive = speaking.peak > 3000 && (gain >= 2.5 || speaking.voicedPct >= 8)
  console.log(
    alive
      ? `结论：这只麦听得见（说话时 rms 是底噪的 ${gain.toFixed(1)} 倍，有声 ${speaking.voicedPct.toFixed(1)}%）`
      : `结论：这只麦听不见（说话时 rms 只有底噪的 ${gain.toFixed(1)} 倍，peak=${speaking.peak}）\n` +
          `  耳机：确认戴在耳朵上（入耳检测会直接静音）、离鸭子上方 1m 内，再试 --input onboard 对比\n` +
          `  板载：见过 aic3104 输入 mux 寄存器回 0xFF（录的是纯零），那是板上寄存器问题，不是这台工具的问题`,
  )
  console.log(
    '参照（2026-12-29 同一房间实测）：板载麦 + 鸭子自己说话 rms≈7814 有声≈46%；' +
      '耳机放桌上（没戴）rms≈150 有声≈0.19%。',
  )
  if (withAsr && pcm.length) {
    const fd = new FormData()
    fd.append('file', new Blob([pcmToWav(pcm)], { type: 'audio/wav' }), 'selftest.wav')
    fd.append('language', String(cfg.values['asr.lang'] ?? 'zh'))
    try {
      const t0 = Date.now()
      const res = await fetch(String(cfg.values['asr.api.url']), { method: 'POST', body: fd, signal: AbortSignal.timeout(60000) })
      const body = await res.text()
      const text = String(JSON.parse(body)?.results?.[0]?.text ?? '').slice(0, 80)
      console.log(`识别（http=${res.status} ${Date.now() - t0}ms）：${text || '（空）'}`)
      console.log(
        text && text.includes('测试')
          ? '整条链是通的：麦 → SSH → 识别。那“听不到”就是别的问题（音量、距离、VAD 尾长）。'
          : '识别没拿到这句话：麦有能量但内容不对，看距离/音量/回声。',
      )
    } catch (e) {
      console.log(`识别失败：${String(e?.message ?? e).slice(0, 120)}`)
    }
  }
} else {
  const one = await capture(secs)
  console.log(`bytes=${one.buf.length} ${line('', one.level)}  ${savePath ? '已存 ' + savePath : ''}`)
  if (savePath) fs.writeFileSync(savePath, one.buf)
  const l = one.level
  console.log(
    l.samples === 0
      ? '结论：一个样本都没收到 —— pw-record 起不来 / 节点名错 / SSH 断（不是“安静”）'
      : l.peak < 400
        ? '结论：peak 低于 400，这条链基本是数字零。查 codec 输入路由 / 耳机是否入耳 / 保活'
        : l.voicedPct < 1
          ? '结论：有底噪但没有声音活动。对着这只麦说句话，或者直接 --selftest 让鸭子自己说'
          : '结论：音频正常',
  )
}
await keep?.stop?.().catch(() => {})
