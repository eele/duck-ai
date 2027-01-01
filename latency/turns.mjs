#!/usr/bin/env node
/**
 * Turn-count regression: N recorded utterances through the real loop, printing the
 * latency the plan actually has targets for.
 *
 * Inputs are recordings the duck captured in earlier sessions (asr/samples/auto, one
 * file per VAD-trimmed utterance, recognised text in the filename). Using stored
 * audio is not cheating: the thing under test is hear->think->speak latency, and the
 * microphone's own behaviour is covered by the live `duck-ai listen` runs. It also
 * makes the measurement repeatable -- a person's timing varies, a file's does not.
 *
 * One recogniser serves every turn. With the HTTP backend that is two things rather than
 * one process: the VAD worker (which decides where a sentence ends) and the service behind
 * it. Spawning the VAD worker per turn would report process startup and model load as
 * thinking time, which is the same trap the old local engine had.
 *
 * Two numbers per turn, because they answer different questions:
 *   ttfa_final  sentence handed to us -> first sound (engine-internal definition)
 *   ttfa_eos    end of the spoken audio -> first sound (what a person experiences;
 *               includes the VAD's trailing-silence wait, which is real latency)
 *
 *   node latency/turns.mjs [turns] [--report <dir>]
 */
import fs from 'node:fs'
import path from 'node:path'
import { loadConfig } from '../src/config.js'
import { Logger } from '../src/log.js'
import { Board } from '../src/transport/pool.js'
import { makeSpeaker } from '../src/speak/player.js'
import { DuckBrain } from '../src/agent/brain.js'
import { makeAsr } from '../src/listen/factory.js'
import { findVadWorker, vadModelPresent, defaultModelDir } from '../src/listen/vadWorker.js'
import { replayWav, readWav } from '../src/listen/replay.js'
import { VoiceLoop, percentile } from '../src/listen/loop.js'

const WANT = Number(process.argv[2] ?? 20)
const reportIdx = process.argv.indexOf('--report')
const reportDir = reportIdx > -1 ? process.argv[reportIdx + 1] : path.join(process.cwd(), 'latency', 'reports')

// Candidate utterances: the auto-saved VAD cuts. Their filenames carry what the engine
// heard, which is enough to eyeball a run without a separate transcript.
function candidates() {
  // Point this at a directory of short 16k mono utterances. The VAD-trimmed corpus this
  // harness was built on lives in the project archive (asr/samples/auto, one file per
  // utterance with the recognised text in the filename); set DUCK_TURNS_DIR to wherever you
  // keep such recordings. Nothing is downloaded with the repository, so an empty default is
  // reported as a missing directory rather than measured as zero turns.
  const dir = process.env.DUCK_TURNS_DIR ?? path.resolve(process.cwd(), 'test', 'fixtures', 'audio')
  if (!fs.existsSync(dir)) throw new Error('no sample directory: ' + dir + ' -- set DUCK_TURNS_DIR to a folder of short 16k mono wavs')
  const out = []
  for (const name of fs.readdirSync(dir).sort()) {
    if (!name.endsWith('.wav')) continue
    const file = path.join(dir, name)
    const m = /vadpad_(.+)\.wav$/.exec(name)
    const text = m ? m[1] : ''
    if (text.length < 2) continue
    let info
    try {
      info = readWav(file)
    } catch {
      continue // only 16k mono PCM is valid input here
    }
    const seconds = info.pcm.length / 2 / info.rate
    if (seconds < 1.0 || seconds > 6.0) continue
    out.push({ file, text, seconds })
  }
  // Cycle the corpus up to the requested turn count. For a latency benchmark the
  // sentence is not the unit of interest -- the pipeline is -- and repeating audio is
  // honest as long as it is said out loud. For recogniser *quality* this corpus is
  // worthless: it was recorded through the clipping built-in mic, and today's engine
  // reads 「今天天气怎么样嗯」 as 「给你一起发」 on it, which the offline path confirms
  // (see the plan's measurements). Quality numbers need a re-record through a headset.
  const cycled = []
  while (out.length && cycled.length < WANT) {
    for (const x of out) {
      cycled.push({ ...x, file: x.file, text: x.text })
      if (cycled.length >= WANT) break
    }
  }
  return { dir, list: cycled, unique: out.length }
}

const cfg = loadConfig({ quiet: true })
const log = new Logger({ level: process.env.DUCK_LOG_LEVEL ?? 'warn' })
const board = new Board({ values: cfg.values, log })

// The two things this harness genuinely needs locally: the VAD worker (in the repo) and its
// model (2 MB, in models/). Recognition itself is an HTTP call, so if `asr.api.url` is unset
// the run below reports failed requests, which is a truthful result and not this script's bug.
if (!findVadWorker().worker || !vadModelPresent(cfg.values['asr.modelDir'] || defaultModelDir())) {
  console.error('need src/listen/vad.worker.mjs and vad/silero_vad.onnx in models/ (set DUCK_ASR_DIR elsewhere)')
  process.exit(4)
}
const picks = candidates()
if (!picks.list.length) {
  console.error('no usable 16k mono utterances in ' + picks.dir)
  process.exit(4)
}
console.log(`samples: ${picks.list.length} runs from ${picks.unique} recordings in ${picks.dir}`)

const speaker = makeSpeaker(cfg, board, log)
const brain = new DuckBrain({ values: cfg.values, log, speaker })
const asr = makeAsr({ cfg, log })
const loop = new VoiceLoop({ asr, speaker, brain, log, aliases: cfg.values['steer.aliases'] })
asr.start()

const rows = []
let skipped = 0
for (const pick of picks.list) {
  if (loop.turns.length >= WANT) break
  // Half-duplex in the harness too: feeding the next question while the duck is still
  // answering would only exercise the gate, and the gate counts the bytes as dropped.
  await speaker.idle()
  const before = loop.turns.length
  const feedEnd = Date.now()
  await replayWav(asr, pick.file)
  await replaySilence(asr, 1.2)
  const waited = await waitFor(() => loop.turns.length > before, 20000)
  if (!waited) {
    skipped++
    console.log(`  --  ${pick.text}  (无识别结果，跳过)`)
    continue
  }
  const turn = loop.turns[loop.turns.length - 1]
  // heardAt must come after we stopped feeding this utterance. If it does not, the
  // final belongs to an earlier turn and the derived number is meaningless -- earlier
  // runs produced -49 s for exactly that reason, which a silent average would have
  // happily reported as a great latency.
  const overlap = turn.heardAt < feedEnd
  const eos = overlap ? -1 : turn.heardAt - feedEnd + turn.ttfaMs
  rows.push({
    file: path.basename(pick.file),
    asked: pick.text,
    heard: turn.text,
    ttfa_final: turn.ttfaMs,
    ttfa_eos: eos,
    overlap,
    gen_ms: turn.genMs,
    first_delta_ms: turn.firstDeltaMs,
    first_sentence_ms: turn.firstSentenceMs,
    sentences: turn.sentences,
    audio_s: turn.audioS,
  })
  console.log(
    `  #${String(rows.length).padStart(2)}  tts_final=${String(turn.ttfaMs).padStart(5)}ms  eos=${String(eos).padStart(5)}ms  ` +
      `gen=${String(turn.genMs).padStart(5)}ms  首字=${String(turn.firstDeltaMs).padStart(5)}ms  ` +
      `首句=${String(turn.firstSentenceMs).padStart(5)}ms  sentences=${String(turn.sentences).padStart(2)}${overlap ? '  (轮次重叠,eos 作废)' : ''}  “${turn.text}”`,
  )
}

await speaker.idle()
await asr.stop()

const finals = rows.map((r) => r.ttfa_final).filter((x) => x >= 0)
const eoss = rows.map((r) => r.ttfa_eos).filter((x) => x >= 0)
// The first turn carries the LLM's cold cost (measured 12 s of generation against
// 2.5-3.8 s afterwards). Averaging it in hides where the time goes; hiding it in the
// headline number is worse. So: verdict on everything as the plan specifies, and the
// split printed next to it.
const cold = rows.slice(0, 1)
const warm = rows.slice(1)
const warmFinal = warm.map((r) => r.ttfa_final).filter((x) => x >= 0)
const stat = {
  turns: rows.length,
  cold: { ttfa_final: cold.length ? cold[0].ttfa_final : -1, gen_ms: cold.length ? cold[0].gen_ms : -1 },
  warm_ttfa_final_p50: percentile(warmFinal, 50),
  warm_ttfa_final_p95: percentile(warmFinal, 95),
  warm_ttfa_final_max: warmFinal.length ? Math.max(...warmFinal) : -1,
  skipped,
  errors: loop.stats().errors,
  ttfa_final_p50: percentile(finals, 50),
  ttfa_final_p95: percentile(finals, 95),
  ttfa_final_max: finals.length ? Math.max(...finals) : -1,
  ttfa_eos_p50: percentile(eoss, 50),
  ttfa_eos_p95: percentile(eoss, 95),
  ttfa_eos_max: eoss.length ? Math.max(...eoss) : -1,
  // The tail question in one line: is the 10 s turn the model's first token, or our
  // sentence splitter waiting for punctuation? Same units as ttfa, counted from the
  // moment brain.say was handed the text.
  first_delta_p50: percentile(rows.map((r) => r.first_delta_ms).filter((x) => x >= 0), 50),
  first_delta_p95: percentile(rows.map((r) => r.first_delta_ms).filter((x) => x >= 0), 95),
  first_sentence_p50: percentile(rows.map((r) => r.first_sentence_ms).filter((x) => x >= 0), 50),
  first_sentence_p95: percentile(rows.map((r) => r.first_sentence_ms).filter((x) => x >= 0), 95),
  gen_p50: percentile(rows.map((r) => r.gen_ms), 50),
  targets: { p50_ms: 1600, p95_ms: 2600 },
  tts_mode: String(cfg.values['tts.mode']),
  rows,
}
fs.mkdirSync(reportDir, { recursive: true })
const out = path.join(reportDir, `turns-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
fs.writeFileSync(out, JSON.stringify(stat, null, 2))

console.log('')
console.log(
  `TTFA(final)  P50=${stat.ttfa_final_p50}ms  P95=${stat.ttfa_final_p95}ms  max=${stat.ttfa_final_max}ms  (n=${finals.length})`,
)
console.log(`TTFA(eos)    P50=${stat.ttfa_eos_p50}ms  P95=${stat.ttfa_eos_p95}ms  max=${stat.ttfa_eos_max}ms  (n=${eoss.length})`)
console.log(`报告: ${out}`)
const ok = stat.turns > 0 && stat.ttfa_final_p50 <= 1600 && stat.ttfa_final_p95 <= 2600 && loop.stats().errors === 0
console.log(
  `稳态(去首轮): P50=${stat.warm_ttfa_final_p50}ms  P95=${stat.warm_ttfa_final_p95}ms  max=${stat.warm_ttfa_final_max}ms  (n=${warmFinal.length})   首轮: ttfa=${stat.cold.ttfa_final}ms gen=${stat.cold.gen_ms}ms`,
)
console.log(ok ? '判定: 通过（P50<=1600ms, P95<=2600ms, 无死轮）' : '判定: 未达标（看上面数字与 JSON 报告）')
process.exit(ok ? 0 : 1)

function waitFor(pred, ms) {
  const t0 = Date.now()
  return new Promise((resolve) => {
    const tick = () => {
      if (pred()) return resolve(true)
      if (Date.now() - t0 > ms) return resolve(false)
      setTimeout(tick, 100)
    }
    tick()
  })
}

/** Silence closes an utterance: the VAD advances on audio, never on wall clock. */
async function replaySilence(worker, seconds) {
  const frame = Buffer.alloc(1920, 0)
  const frames = Math.round((seconds * 16000 * 2) / frame.length)
  for (let i = 0; i < frames; i++) {
    worker.feed(frame)
    await new Promise((r) => setTimeout(r, 60))
  }
}
