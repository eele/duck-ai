#!/usr/bin/env node
/**
 * Silero VAD as a standalone worker: PCM16LE/16k/mono in on stdin, one JSON object per
 * line out. No recogniser is loaded -- this is the ~2 MB VAD model, not the 1.4 GB
 * streaming+SenseVoice pair.
 *
 *   {"ev":"ready","model":"...","sr":16000,"frame_ms":100}
 *   {"ev":"seg","t0":5.07,"t1":9.63,"dur":4.56,"samples":72960,"why":"vad"}
 *   {"ev":"seg","t0":...,"why":"flush"}      # leftovers flushed at EOF
 *   {"ev":"exit","frames":412,"bytes":131840,"segs":10}
 *
 * This is the node port of duck-archive/asr/scripts/vad_worker.py and speaks its
 * protocol byte for byte, including the field names (`t0`, `min_silence`, not
 * `minSilence`) -- the reader of those names is src/listen/vadWorker.js, which was
 * written against the python worker and has no reason to change.
 *
 * Why this exists separately: when the recogniser is a remote HTTP API, the local
 * process still has to answer "when did the sentence ended", and the only thing that
 * answers that well here is the same Silero VAD the local pipeline uses. It is a
 * *timer*, not a filter: the caller slices its own raw capture buffer by t0/t1, so what
 * goes over the network is the bytes the microphone actually produced. No gain, no
 * denoise, no resample, no trimming beyond the boundaries reported here.
 *
 * Boundaries are the VAD's own, with nothing added: preroll and tail padding are the
 * caller's business, because only the caller holds the raw audio and knows how much is
 * still in its buffer.
 */
import { once } from 'node:events'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { pkgRoots } from '../transport/pkgroots.js'

const SR = 16000
void fileURLToPath // the import is kept only so this file can locate its own package root if a future default needs it

/**
 * Model root. Same rule as every other finder in this repo: go through pkgRoots(), which
 * is the single place that knows where the package scripts and models live (they moved
 * under duck-archive/ once, and a hand-rolled ".." fallback is how a module ends up with a
 * slightly different answer than its neighbours). ~/asr/models stays as a candidate because
 * that is where a manual install put it and the python worker looked there too.
 */
function defaultModelRoot() {
  if (process.env.DUCK_ASR_DIR) return process.env.DUCK_ASR_DIR
  const candidates = [
    path.join(os.homedir(), 'asr', 'models'),
    ...pkgRoots().map((r) => path.join(r, 'asr', 'models')),
  ]
  for (const p of candidates) {
    try {
      if (fs.statSync(path.join(p, 'vad', 'silero_vad.onnx')).isFile()) return p
    } catch { /* not here */ }
  }
  return candidates[0]
}

function parseArgs(argv) {
  const a = {
    modelDir: defaultModelRoot(),
    threshold: 0.20,
    minSilence: 0.35,
    minSpeech: 0.25,
    maxSpeech: 15.0,
    threads: 1,
    frameMs: 100.0,
  }
  const num = (name, v) => {
    const n = Number(v)
    if (!Number.isFinite(n)) throw new Error(`${name}: not a number: ${JSON.stringify(v)}`)
    return n
  }
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]
    const val = () => {
      const v = argv[++i]
      if (v === undefined) throw new Error(`${k} needs a value`)
      return v
    }
    switch (k) {
      case '--model-dir': a.modelDir = val(); break
      case '--threshold': a.threshold = num(k, val()); break
      case '--min-silence': a.minSilence = num(k, val()); break
      case '--min-speech': a.minSpeech = num(k, val()); break
      case '--max-speech': a.maxSpeech = num(k, val()); break
      case '--threads': a.threads = num(k, val()); break
      case '--frame-ms': a.frameMs = num(k, val()); break
      // Dropped without complaint: a caller that carries the same flags it passes to the
      // python worker (asr.js does, for the shared tuning arguments) must not die here.
      case '--threads-per-engine': case '--engine': case '--tag': case '--model-tag':
        val(); break
      default:
        if (k.startsWith('-')) throw new Error(`vad worker: unknown argument ${k}`)
    }
  }
  return a
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n')
}

const round3 = (x) => Math.round(x * 1000) / 1000

async function main() {
  let a
  try {
    a = parseArgs(process.argv.slice(2))
  } catch (e) {
    emit({ ev: 'fatal', why: String(e?.message ?? e) })
    return 2
  }

  const model = path.join(a.modelDir, 'vad', 'silero_vad.onnx')
  if (!fs.existsSync(model)) {
    emit({ ev: 'fatal', why: `no vad model at ${model}` })
    return 2
  }

  let so
  try {
    // `.default` and not a named import: sherpa-onnx-node is CJS, and node's named-export
    // sniffing on it only ever surfaces OnlineRecognizer. A named `import { Vad }` reads
    // perfectly plausible and arrives undefined.
    so = (await import('sherpa-onnx-node')).default
  } catch (e) {
    emit({ ev: 'fatal', why: `sherpa-onnx-node: ${String(e?.message ?? e)}` })
    return 2
  }

  let vad
  try {
    vad = new so.Vad({
      sampleRate: SR,
      numThreads: a.threads,
      provider: 'cpu',
      sileroVad: {
        model,
        threshold: a.threshold,
        minSilenceDuration: a.minSilence,
        minSpeechDuration: a.minSpeech,
        maxSpeechDuration: a.maxSpeech,
        // Passed explicitly instead of inherited: python's VadModelConfig defaults
        // window_size to 512, and if the node binding ever defaults differently the two
        // workers would cut sentences at different places with nothing in either log.
        windowSize: 512,
      },
    }, 60)
  } catch (e) {
    emit({ ev: 'fatal', why: `vad init: ${String(e?.message ?? e)}` })
    return 2
  }

  const frame = Math.max(160, Math.floor(a.frameMs * SR / 1000))
  emit({
    ev: 'ready', model, sr: SR, frame_ms: a.frameMs,
    threshold: a.threshold, min_silence: a.minSilence,
  })

  let pos = 0 // samples fed since the stream started
  let frames = 0
  let nseg = 0
  let lastSegs = 0
  let lastBeat = Date.now()
  let carry = Buffer.alloc(0)

  function drain(why = 'vad') {
    // front/pop, never a snapshot: the detector keeps its own queue and taking a copy
    // here is how a segment gets reported twice.
    while (!vad.isEmpty()) {
      const seg = vad.front()
      const samples = seg.samples
      const n = samples?.length ?? 0
      const s0 = Number(seg.start)
      const t0 = s0 / SR
      const t1 = (s0 + n) / SR
      emit({ ev: 'seg', t0: round3(t0), t1: round3(t1), dur: round3(t1 - t0), samples: n, why })
      nseg++
      vad.pop()
    }
  }

  function feedFrame(buf) {
    // <i2 -> float32 in [-1, 1): the same scale the python worker used, and the same one
    // the capture path produces. 32768, not 32767: the VAD was trained on /32768 audio.
    const x = new Float32Array(buf.length >> 1)
    for (let i = 0; i < x.length; i++) x[i] = buf.readInt16LE(i * 2) / 32768
    vad.acceptWaveform(x)
    pos += x.length
    frames++
    drain()
    // The python worker sent a heartbeat every 50 frames when nothing had been reported
    // for 60 s. The reason was a silent pipe with no way to tell "quiet room" from "the
    // detector died"; the parent's watchdog needs the same distinction here.
    if (frames % 50 === 0 && nseg === lastSegs && Date.now() - lastBeat > 60_000) {
      emit({ ev: 'beat', frames, pos_s: round3(pos / SR), segs: nseg })
      lastBeat = Date.now()
    }
    lastSegs = nseg
  }

  process.stdin.on('data', (b) => {
    // The recorder writes 20 ms bursts and this worker wants `frame` samples, so frames
    // are assembled, not assumed. Feeding whatever a 'data' event happened to carry
    // changes where the VAD looks and therefore where it cuts.
    carry = carry.length ? Buffer.concat([carry, b]) : b
    let off = 0
    while (carry.length - off >= frame * 2) {
      feedFrame(carry.subarray(off, off + frame * 2))
      off += frame * 2
    }
    carry = off ? carry.subarray(off) : carry
  })

  const done = once(process.stdin, 'end')
  process.stdin.on('error', (e) => emit({ ev: 'fatal', why: `stdin: ${String(e?.message ?? e)}` }))
  process.stdin.resume()
  await done

  // A lone trailing byte is the half-frame a killed recorder leaves behind. Dropping the
  // byte keeps the sample clock honest; feeding an odd-length buffer would abort the
  // whole worker over one sample.
  if (carry.length) {
    const even = carry.length - (carry.length % 2)
    if (even >= 2) feedFrame(carry.subarray(0, even))
  }

  vad.flush()
  drain('flush')
  emit({ ev: 'exit', frames, bytes: pos * 2, segs: nseg })
  return 0
}

main().then((code) => {
  // stdout on a pipe is asynchronous: exiting through the normal event loop can drop the
  // last line, and the last line is the one the parent waits for.
  process.stdout.write('', () => process.exit(code ?? 0))
}).catch((e) => {
  emit({ ev: 'fatal', why: String(e?.stack ?? e) })
  process.exit(1)
})
