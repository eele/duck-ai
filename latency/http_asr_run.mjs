#!/usr/bin/env node
/**
 * Drive the HTTP recogniser backend over a recording, end to end.
 *
 *   node latency/http_asr_run.mjs samples/airpods/air_test.wav [--truth f.json] [--realtime]
 *
 * Nothing here is a mock: the real VAD worker (Silero, src/listen/vad.worker.mjs), the real capture buffer, the
 * real window planner, the real service. Which is the point -- the unit tests prove the
 * margins are in the payload, and only this proves a whole recording comes back as the
 * sentences that were spoken, with the ends attached.
 *
 * --realtime feeds at 1× so the latency numbers mean something; without it the file goes
 * in as fast as the VAD reads it, which answers "is the text right" in seconds instead of
 * minutes.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { loadConfig } from '../src/config.js'
import { Logger } from '../src/log.js'
import { makeAsr } from '../src/listen/factory.js'

const cfg = loadConfig({})
const log = new Logger({ level: process.env.DUCK_LOG_LEVEL ?? 'info' })
const argv = process.argv.slice(2)
const wav = argv.find((a) => !a.startsWith('-'))
if (!wav) {
  console.error('usage: http_asr_run.mjs <16k-mono-16bit.wav> [--truth truth.json] [--realtime]')
  process.exit(2)
}
const truthPath = argv.includes('--truth') ? argv[argv.indexOf('--truth') + 1] : ''
const realtime = argv.includes('--realtime')

// A WAV input is read from offset 44 on the assumption of a canonical 44-byte header --
// the same assumption the service makes on the way out. A file with an extension chunk
// would silently shift every sample, so the fmt sample rate is checked rather than assumed.
const raw = readFileSync(resolve(wav))
if (raw.subarray(0, 4).toString() !== 'RIFF' || raw.subarray(36, 40).toString() !== 'data') {
  console.error('not a canonical 44-byte-header WAV (the reader would misalign every sample)')
  process.exit(2)
}
const sr = raw.readUInt32LE(24)
if (sr !== 16000) {
  console.error(`sample rate is ${sr}, the pipeline speaks 16000`)
  process.exit(2)
}
let pcm = raw.subarray(44)
// --limit keeps only the first N seconds. The reference recording is 150 s and its truth
// file covers 62 s of it, so a comparison run that walks the whole file spends 60 % of its
// wall time on audio nobody annotated.
if (argv.includes('--limit')) {
  const n = Number(argv[argv.indexOf('--limit') + 1])
  pcm = pcm.subarray(0, Math.round(n * 16000) * 2)
  console.log(`limited to the first ${n}s`)
}

const asr = makeAsr({ cfg, log })
asr.start()
await asr.ready(40000)

const finals = []
asr.onFinal = (p) => {
  finals.push(p)
  console.log(`  FINAL ${String(p.startS).padStart(6)}-${String(p.endS).padEnd(6)} ${String(p.audioS).padStart(5)}s  ${p.text}`)
}

const CHUNK = 3200 // 100 ms
const fast = argv.includes('--fast')
const fileS = pcm.length / 2 / 16000
if (fast) {
  // An instant feed does not merely run faster, it changes what is being measured: every
  // VAD mark arrives before any send deadline expires, so windows are planned from all of
  // them at once and a small mergeMs looks like a big one. It answers "how would these
  // marks group if nothing ever shipped early" and nothing about the running system.
  console.log(`FAST MODE: unpaced. Window grouping here is optimistic (all ${'marks'} arrive`
    + ' before any deadline). Latency and fragment counts from this mode are not real.')
}
if (!fast && fileS > 90) console.log(`feeding ${fileS.toFixed(0)}s at 1x: ${Math.round(fileS)}s of wall time`)
const t0 = Date.now()
for (let off = 0; off < pcm.length; off += CHUNK) {
  asr.feed(pcm.subarray(off, off + CHUNK))
  if (!fast) await new Promise((r) => setTimeout(r, 100))
}
// Let the last window's debounce expire rather than cutting the run short of it.
await new Promise((r) => setTimeout(r, 2500))
asr.stop()

const secs = (pcm.length / 2 / 16000).toFixed(1)
console.log(`\naudio ${secs}s  finals ${finals.length}  wall ${((Date.now() - t0) / 1000).toFixed(1)}s`)
console.log(JSON.stringify(asr.stats(), null, 1))

if (truthPath) {
  const truth = JSON.parse(readFileSync(resolve(truthPath), 'utf8'))
  const segs = truth.segments ?? truth
  const last = Math.max(...segs.map((s) => Number(s.t1))) + 1.5
  const inside = finals.filter((f) => f.startS < last)
  const outside = finals.filter((f) => f.startS >= last)
  console.log(`\nrecognition (annotated span 0-${last.toFixed(1)}s: ${inside.length} finals; `
    + `${outside.length} more after it, which the truth file does not cover and the CER below ignores)`
    + `\n  the reference recording contains a second take of the same sentences: scoring all of`
    + `  them against a 10-segment truth would score a transcription twice.`)
  const norm = (x) => String(x ?? '').replace(/[\s,,。.!!??~~、:;:;""''()()（）\n]/g, '').toLowerCase()
  const cer = (a, b) => {
    // Levenshtein over characters, the same metric asr/scripts/qwen_asr_api.py reports.
    const w = norm(b), v = norm(a)
    let prev = Array.from({ length: w.length + 1 }, (_, i) => i)
    for (let i = 1; i <= v.length; i++) {
      const row = [i]
      for (let j = 1; j <= w.length; j++) {
        row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (v[i - 1] === w[j - 1] ? 0 : 1))
      }
      prev = row
    }
    return { d: prev[w.length], n: w.length, pct: w.length ? (100 * prev[w.length]) / w.length : 0 }
  }
  console.log(`\ntruth (${segs.length} segments):`)
  for (const sg of segs) console.log(`  ${String(sg.t0).padStart(6)}-${String(sg.t1).padEnd(6)} ${sg.text}`)
  console.log('\nrecognition:')
  for (const f of inside) console.log(`  ${String(f.startS).padStart(6)}-${String(f.endS).padEnd(6)} ${f.text}`)
  // Segment-level CER: one truth line against the recognition whose window overlaps it,
  // because a whole-file number is what made the whole-file run look like 18 %.
  let allD = 0, allN = 0
  console.log('\nper segment:')
  for (const sg of segs) {
    const hit = inside.filter((f) => f.startS < Number(sg.t1) && f.endS > Number(sg.t0))
    const got = hit.map((f) => f.text).join('')
    const c = cer(sg.text, got)
    allD += c.d; allN += c.n
    console.log(`  ${c.pct.toFixed(1).padStart(5)}% (${c.d}/${c.n})  ${sg.text}\n          -> ${got || '(nothing)'}`)
  }
  const joined = inside.map((f) => f.text).join('')
  const c = cer(segs.map((s) => s.text).join(''), joined)
  console.log(`\nCER segment-sum ${((100 * allD) / allN).toFixed(1)}%  |  concatenation ${c.pct.toFixed(1)}% (${c.d}/${c.n})`)
  console.log(`  truth : ${segs.map((s) => s.text).join('')}`)
  console.log(`  heard : ${joined}`)
}
