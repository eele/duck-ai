#!/usr/bin/env node
/**
 * §5.4 budget check: how long from "the person finished saying 暂停" to the moment the
 * loop could act on it.
 *
 * It is the *partial* stream that has to carry this, not the final: a final waits for
 * `refine_pad` (0.6 s of extra audio) plus the refiner, which blows the 0.6 s budget
 * before the word is even framed. So this measures the partial path and says which
 * component each millisecond belongs to:
 *
 *   framing  = audio position of the first matching partial - end of speech in the file
 *              (the engine needed this much more audio to have heard the word)
 *   lag      = wall-clock lateness of the worker at that position (real-time factor)
 *   detect   = framing + lag  <- what a person experiences as "I said it and it took"
 *
 * NOT included, because they are not this script's to measure: the board player abort
 * (an SSH round trip, ~50-100 ms on a warm mux, measured separately) and the ~0 ms of
 * the JS dispatch itself. Those are added in the report line, labelled by source.
 *
 * Corpus: synthesised by the duck's own worker, so the text is known and the levels are
 * clean. That covers framing/lag/false-positives. It does not cover a person saying it
 * with an accent, in a noisy room, over the duck's own speaker -- say so when quoting.
 *
 * Usage: node latency/barge.mjs [dir-with-wavs]
 */
import fs from 'node:fs'
import path from 'node:path'
import { AsrWorker, findAsrScript } from '../src/listen/asr.js'
import { readWav, replayWav } from '../src/listen/replay.js'
import { VoiceLoop } from '../src/listen/loop.js'
import { isStopWord } from '../src/agent/persona.js'
import { loadConfig } from '../src/config.js'

const QUIET = { debug() {}, info() {}, warn() {}, error() {}, req() {}, res() {} }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Where the last non-silent 20 ms window is -- i.e. when the person stopped talking. */
function speechEnd(pcm) {
  const win = 320 // 20 ms at 16k
  const n = Math.floor(pcm.length / 2) // samples, not bytes -- mixing the two reads off the end
  let last = -1
  for (let i = 0; i + win <= n; i += win) {
    let acc = 0
    for (let k = 0; k < win; k++) {
      const v = pcm.readInt16LE((i + k) * 2) / 32768
      acc += v * v
    }
    if (Math.sqrt(acc / win) > 0.01) last = (i + win) / 16000
  }
  return last
}

async function measure(worker, file, aliases) {
  // One warm worker for the whole corpus, with a long silent gap between files.
  // A worker per file looked cleaner and is not: it measures a cold model on every row,
  // which is not the pipeline anyone uses mid-conversation. The cross-file carry-over is
  // fixed where it belongs -- the gap has to be longer than min_silence + refine_pad, and
  // the read window has to stay open until the final lands.
  const { pcm } = readWav(file)
  const end = speechEnd(pcm)
  let fed = 0
  const feed = worker.feed.bind(worker)
  worker.feed = (b) => {
    fed += b.length
    return feed(b)
  }
  const t0 = performance.now()
  const tStart = performance.now()
  const fedStart = fed // audio positions below are file-relative, not worker-relative
  const fired = { wallMs: -1, atS: -1, word: null }
  // The scenario is "the duck is talking", and the measurement is taken at the real
  // production decision point -- VoiceLoop's barge handler -- rather than at a copy of
  // its matching rule. A harness that reimplements the rule measures a fictional program.
  const speaker = { busy: () => true, current: null }
  const brain = {
    async interrupt(word) {
      if (fired.wallMs < 0) {
        fired.wallMs = performance.now() - t0
        fired.atS = (fed - fedStart) / 2 / 16000
        fired.word = word
      }
      return { stopWord: true, dropped: 0, halted: true }
    },
  }
  new VoiceLoop({ asr: worker, speaker, brain, aliases, barge: true, bargeCooldownMs: 1500 })
  if (process.env.DUCK_BARGE_TRACE) {
    const prev = worker.onPartial
    worker.onPartial = (p) => {
      console.error(`  · partial ${((fed - fedStart) / 2 / 16000).toFixed(2)}s 「${p?.text ?? ''}」`)
      return prev?.(p)
    }
  }
  const first = { finalText: null, finalAtS: -1, finalWallMs: -1 }
  let lastPartial = ''
  worker.onFinal = (p) => {
    if (first.finalText === null) {
      first.finalText = p?.text ?? ''
      first.finalAtS = (fed - fedStart) / 2 / 16000
      // Wall clock relative to the start of this file's audio: when a person could act on it.
      // The audio position says nothing about that -- it is the worker's own bookkeeping.
      first.finalWallMs = performance.now() - tStart
    }
  }
  const prevOnPartial = worker.onPartial
  worker.onPartial = (p) => {
    lastPartial = p?.text ?? ''
    return prevOnPartial?.(p)
  }
  await replayWav(worker, file, { chunkBytes: 3200 }) // 100 ms per chunk
  // Silence after the utterance, at real-time pace. Without it the VAD never closes a
  // segment, the streaming engine carries one partial across every file in the corpus,
  // and each file "hears" the previous one -- which reads as a hit on the wrong file at
  // a negative latency, not as the bug it is.
  const step = Buffer.alloc(3200)
  for (let i = 0; i < 35; i++) {
    worker.feed(step)
    await sleep(100)
  }
  // The final lands ~1 s after the audio (VAD 0.35 s + refine_pad 0.6 s + refine), and it
  // is read asynchronously: stop too early and the final for THIS file is drained during
  // the NEXT file's window, which shows up as every transcript lagging one file behind --
  // a wrong-looking corpus, not a wrong pipeline.
  await sleep(2500)
  worker.feed = feed
  // The person stopped talking at `end` seconds of audio, which in a live session is
  // wall-clock t0 + end. Anything the decision happens after that is latency they feel.
  const detect = fired.wallMs < 0 ? -1 : Math.round(fired.wallMs - (tStart - t0) - end * 1000)
  // Two tiers, because the measurement said so: the partial path is fast but only fires
  // when the streaming engine has heard enough context to form the word (an isolated
  // two-syllable "暂停" never forms -- it decodes as 「看」), and the final path is
  // reliable but pays VAD close + refine_pad. Report both, pick neither silently.
  const finalDetect = first.finalWallMs < 0 ? -1 : Math.round(first.finalWallMs - end * 1000)
  return {
    file: path.basename(file),
    speechEndS: Number(end.toFixed(2)),
    matched: fired.word,
    finalIsStopWord: first.finalText === null ? null : isStopWord(first.finalText, aliases),
    finalDetectMs: finalDetect,
    framingMs: fired.atS < 0 ? -1 : Math.round((fired.atS - end) * 1000),
    lagMs: detect < 0 || fired.atS < 0 ? -1 : detect - Math.round((fired.atS - end) * 1000),
    detectMs: detect,
    heard: fired.wallMs < 0 ? lastPartial : undefined,
    finalText: first.finalText,
    finalAtS: first.finalAtS,
  }
}

function p95(xs, p) {
  const s = xs.filter((v) => v >= 0).sort((a, b) => a - b)
  if (!s.length) return -1
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]
}

const cfg = loadConfig()
const found = findAsrScript(process.cwd())
if (!found.script) {
  console.error('找不到 asr_live.py -- 用 DUCK_SCRIPTS_DIR 指过去')
  process.exit(2)
}
const dir = process.argv[2] ?? '/tmp/duck_barge'
const filters = process.argv.slice(3).filter((a) => !a.startsWith('-'))
const aliases = (cfg.values['steer.aliases'] ?? []).filter(Boolean)
let files = fs.readdirSync(dir).filter((f) => f.endsWith('.wav')).map((f) => path.join(dir, f))
if (filters.length) files = files.filter((f) => filters.some((x) => path.basename(f).includes(x)))
if (!files.length) {
  console.error(`${dir} 里没有 wav`)
  process.exit(2)
}

const worker = new AsrWorker({
  script: found.script,
  python: String(cfg.values['asr.python']),
  chunkMs: Number(cfg.values['asr.chunkMs']),
  frameMs: Number(cfg.values['asr.frameMs']),
  extraArgs: cfg.values['asr.extraArgs'],
  log: QUIET,
})
worker.gateOpen = () => true // barge mode: capture never closes on us
await worker.start()

// Warm the models once: in a live session the duck has been listening long before anyone
// says anything, and charging a cold load to the first word measures nothing real.
for (let i = 0; i < 30; i++) {
  worker.feed(Buffer.alloc(3200))
  await sleep(100)
}
await sleep(2000)

const rows = []
for (const f of files) rows.push(await measure(worker, f, aliases))
worker.close?.()
await worker.stop?.()

console.log(`§5.4 打断词检测（语料=${dir}，别名=${aliases.length}）`)
for (const r of rows) {
  const verdict = r.detectMs < 0 ? '未命中' : r.detectMs <= 600 ? '达标' : '超预算'
  const tier2 = r.finalDetectMs < 0 ? '无终稿' : `终稿=${r.finalDetectMs}ms${r.finalIsStopWord ? ' 可停' : ' 非命令'}`
  console.log(
    `  ${r.file.padEnd(30)} 语音末=${r.speechEndS.toFixed(2)}s 词=${r.matched ?? '-'} ` +
      `partial=${r.detectMs}ms ${verdict.padEnd(4)} ${tier2.padEnd(22)} ` +
      `(partial「${r.heard ?? ''}」 终稿「${r.finalText ?? ''}」)`,
  )
}
const det = rows.filter((r) => r.matched).map((r) => r.detectMs)
const t2 = rows.filter((r) => r.finalIsStopWord).map((r) => r.finalDetectMs)
console.log(
  `  小结: partial 快档命中 ${det.length}/${rows.length} p50=${p95(det, 50)}ms；` +
    `终稿档可停 ${t2.length}/${rows.length} p50=${p95(t2, 50)}ms；预算 600ms`,
)
console.log('  口径: 合成语音 + 真实 VoiceLoop 判定点；未含板上停播（一次 SSH 往返，暖 mux ~50-100ms，另测）。')
console.log('  不覆盖: 真人语速、口音、房间噪声、鸭子自身外放回声。')
