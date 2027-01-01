// The VAD worker is the thing that decides when a sentence has ended, so a port of it is
// only finished when it cuts sentences in the same places. This runs the real worker as a
// real child process over a real board-mic capture and compares against the segments the
// python worker (duck-archive/asr/scripts/vad_worker.py) reported for the same bytes.
//
// Those numbers were recorded once from the python worker:
//   printf the PCM out of human_take_1455.wav | vad_worker.py --model-dir .../asr/models
//   {"ev":"seg","t0":2.558,"t1":5.442,"dur":2.884,"samples":46144,"why":"vad"}
//   {"ev":"seg","t0":15.55,"t1":17.442,"dur":1.892,"samples":30272,"why":"vad"}
//   {"ev":"seg","t0":30.462,"t1":31.842,"dur":1.38,"samples":22080,"why":"vad"}
//   {"ev":"exit","frames":550,"bytes":1760000,"segs":3}
// They are the oracle, not the expectation of this file's own code: a port that agreed with
// itself and disagreed with these would be the failure this test exists to catch.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { VadWorker, findVadWorker, parseVadLine, defaultModelDir } from '../src/listen/vadWorker.js'
import { readWav } from '../src/audio/wav.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))

function firstExisting(list) {
  for (const p of list) {
    try { if (fs.statSync(p).isFile()) return p } catch { /* not here */ }
  }
  return null
}

// Both files this test needs are inside the repository: the 2.3 MB model is the one the
// product loads at runtime, and the recording is a 1.7 MB test fixture. They used to live in
// the archive, which meant the one test that pins "the duck knows where a sentence ends" was
// skipped on any machine without a second checkout -- a capability test that quietly reports
// nothing is worse than a failing one.
//
// The expected segments below are NOT produced here. They are the numbers the python worker
// reported for these bytes, recorded before the node port existed; the test's whole purpose is
// that the port agrees with an answer it could not have influenced.
const SAMPLE = firstExisting([
  process.env.DUCK_VAD_SAMPLE,
  path.join(HERE, 'fixtures', 'audio', 'human_take_1455.wav'),
].filter(Boolean))
const MODEL = firstExisting([
  path.join(defaultModelDir(), 'vad', 'silero_vad.onnx'),
  ...(process.env.DUCK_ASR_DIR ? [path.join(process.env.DUCK_ASR_DIR, 'vad', 'silero_vad.onnx')] : []),
].filter(Boolean))

const ORACLE = [
  { t0: 2.558, t1: 5.442, dur: 2.884, samples: 46144 },
  { t0: 15.55, t1: 17.442, dur: 1.892, samples: 30272 },
  { t0: 30.462, t1: 31.842, dur: 1.38, samples: 22080 },
]

/** PCM16LE frames of a wav, without a wav library: the samples are all 16k/mono/16-bit. */
function pcmOf(wavPath) {
  try {
    const w = readWav(wavPath)
    // Mono/16-bit is asserted inside readWav; the rate check is the one this test adds, because
    // a 48 kHz fixture would make the VAD report segments 3x too short and still "work".
    if (w.sampleRate !== 16000) throw new Error(`unexpected rate ${w.sampleRate}Hz`)
    return Buffer.from(w.pcm.buffer, w.pcm.byteOffset, w.pcm.byteLength)
  } catch {
    return null
  }
}

test('parseVadLine reads the python protocol and shrugs at onnxruntime noise', () => {
  const seg = parseVadLine('{"ev":"seg","t0":1.5,"t1":2.5,"dur":1.0,"samples":16000,"why":"vad"}')
  assert.equal(seg.ev, 'seg')
  assert.equal(seg.t0, 1.5)
  assert.equal(parseVadLine('Progress: 42%').ev, 'other', 'a non-JSON stdout line is noise, not a crash')
  assert.equal(parseVadLine('').ev, 'other')
  assert.equal(parseVadLine('{not json').ev, 'other')
})

test('the vad worker is found next to the code that spawns it', () => {
  const found = findVadWorker()
  assert.ok(found.worker, 'src/listen/vad.worker.mjs must be in this repo')
  assert.equal(path.basename(found.worker), 'vad.worker.mjs')
  assert.ok(fs.existsSync(found.worker))
})

test('the node vad worker cuts the same sentences as the python one did', async (t) => {
  if (!SAMPLE || !MODEL) return t.skip(`needs the capture and the model (sample=${SAMPLE ?? 'missing'} model=${MODEL ?? 'missing'})`)
  const pcm = pcmOf(SAMPLE)
  assert.ok(pcm, `the fixture must be readable by the repo's own wav reader: ${SAMPLE}`)

  const segs = []
  const logs = []
  const worker = new VadWorker({
    worker: findVadWorker().worker,
    modelDir: path.dirname(path.dirname(MODEL)),
    // The worker's own defaults are the python worker's defaults (0.20/0.25/15/100ms), and
    // the oracle was recorded with them. Production passes vad.threshold=0.5 and
    // vad.minSpeech=0.1; changing either here would compare two different detectors.
    log: { debug: (e, x) => logs.push([e, x]), req: () => {}, res: () => {}, warn: () => {}, info: () => {}, error: (e, x) => logs.push([e, x]) },
    onSeg: (s) => { segs.push(s) },
  })
  worker.start()
  // Wait for "ready": before it, the model is not loaded, and feeding bytes into a child
  // that is still dlopening onnxruntime is how you get a run that depends on scheduling.
  const ready = await new Promise((resolve, reject) => {
    const t0 = Date.now()
    const iv = setInterval(() => {
      if (worker.ready) { clearInterval(iv); resolve(true) } else if (Date.now() - t0 > 15000) { clearInterval(iv); reject(new Error(`worker never said ready; log=${JSON.stringify(logs.slice(-3))}`)) }
    }, 20)
  })
  assert.ok(ready)

  // Fed in 20 ms writes, which is what the capture pipe actually looks like. One big write
  // would pass a test that the real path could still fail: the worker assembles its own
  // frames, and that assembly is only exercised by arrivals that do not line up.
  const CH = 20 * 32
  for (let off = 0; off < pcm.length; off += CH) {
    worker.feed(pcm.subarray(off, off + CH))
    if (off % (CH * 50) === 0) await new Promise((r) => setImmediate(r))
  }
  worker.stop()
  await new Promise((resolve) => {
    const iv = setInterval(() => {
      if (!worker.stats().alive) { clearInterval(iv); resolve() }
    }, 25)
  })

  assert.equal(segs.length, ORACLE.length, `expected ${ORACLE.length} segments, got ${JSON.stringify(segs)}`)
  ORACLE.forEach((want, i) => {
    const got = segs[i]
    // 10 ms, not 0: the boundary comes from a model whose inference is deterministic but
    // whose scheduling is not, and 10 ms is a tenth of the 100 ms analysis frame.
    assert.ok(Math.abs(got.t0 - want.t0) < 0.01, `segment ${i} start ${got.t0} vs ${want.t0}`)
    assert.ok(Math.abs(got.t1 - want.t1) < 0.01, `segment ${i} end ${got.t1} vs ${want.t1}`)
    assert.equal(got.samples, want.samples, `segment ${i} sample count`)
  })
  assert.equal(worker.stats().segs, ORACLE.length)
  assert.equal(logs.some(([e]) => e === 'vad.fatal'), false, 'the worker reported no fatal')
})
