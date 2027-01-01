/**
 * Silero VAD as a worker process, without any recogniser.
 *
 * The HTTP ASR backend has no notion of "the sentence ended" -- it answers one request
 * with one transcript and is not told anything about time. Something local still has to
 * decide when to send, and the thing that decides it well in this room (fan at +1.5 dB
 * over the voice floor) is the same Silero model the local pipeline uses. This worker
 * loads only that: ~2 MB of model, no 1.4 GB engine pair.
 *
 * It is a clock, not a filter. It never sees a modified signal and never hands audio to
 * anybody: it reports `t0`/`t1` in seconds *of what it was fed*, and the caller slices
 * its own raw capture buffer by those numbers.
 *
 * The child is src/listen/vad.worker.mjs, a node program. It used to be
 * the archive's asr/scripts/vad_worker.py; the port was verified by feeding both the same
 * 55 s board-mic capture (human_take_1455.wav) and comparing the reported segments --
 * three each, same t0/t1/dur/samples. The python file stays in the archive as the
 * oracle for that comparison, not as something this program runs.
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))

/**
 * Where `vad/silero_vad.onnx` lives: DUCK_ASR_DIR (the name the pipeline has always used) if
 * set, otherwise this repository's own `models/`.
 *
 * The candidate list used to include a search of sibling checkouts, which is how "the model is
 * somewhere near the code" turned into a coupling between two repositories: duck-ai could not
 * be moved, renamed or shipped without a second directory appearing next to it. One default
 * inside the repo plus one explicit override is enough for both a fresh clone and the machine
 * that already has a models tree.
 *
 * @returns {string} directory that should contain `vad/silero_vad.onnx`
 */
export function defaultModelDir() {
  if (String(process.env.DUCK_ASR_DIR ?? '').trim()) return String(process.env.DUCK_ASR_DIR).trim()
  return path.resolve(HERE, '..', '..', 'models')
}

/** True when `dir/vad/silero_vad.onnx` is a readable file. */
export function vadModelPresent(dir) {
  try {
    return fs.statSync(path.join(String(dir), 'vad', 'silero_vad.onnx')).isFile()
  } catch {
    return false
  }
}

/**
 * The worker script. It is part of this repo, so unlike the python helpers there is no
 * search order to get wrong: the answer is next to this file. DUCK_VAD_WORKER exists for
 * running against a copy in another checkout, which is the only case where guessing a
 * path was ever useful.
 * @returns {{worker: string|null, dir: string}}
 */
export function findVadWorker(pkgDir) { // eslint-disable-line no-unused-vars
  const candidate = process.env.DUCK_VAD_WORKER || path.join(HERE, 'vad.worker.mjs')
  try {
    if (fs.statSync(candidate).isFile()) return { worker: candidate, dir: path.dirname(candidate) }
  } catch { /* not there; the caller reports it */ }
  return { worker: null, dir: path.dirname(candidate) }
}

export function parseVadLine(line) {
  const trimmed = String(line ?? '').trim()
  if (!trimmed) return { ev: 'other', raw: '' }
  if (!trimmed.startsWith('{')) return { ev: 'other', raw: trimmed }
  try {
    const j = JSON.parse(trimmed)
    return { ...j, raw: trimmed }
  } catch {
    // onnxruntime prints progress to stdout on some builds. A line that is not JSON is
    // noise, not a protocol violation -- but it must not be *silent* noise, because
    // "ready" is how we know the worker is alive at all.
    return { ev: 'other', raw: trimmed }
  }
}

export class VadWorker {
  /**
   * @param {{worker?: string, node?: string, modelDir?: string, log?: object, onSeg?: (s: {t0:number,t1:number}) => void,
   *   threshold?: number, minSilence?: number, minSpeech?: number, maxSpeech?: number, frameMs?: number}} opts
   */
  constructor({ worker, node = process.execPath, modelDir, log, onSeg, threshold, minSilence, minSpeech, maxSpeech, frameMs } = {}) {
    if (!worker) throw new Error('VadWorker needs vad.worker.mjs (it ships in src/listen/; DUCK_VAD_WORKER overrides the path)')
    this.worker = worker
    this.node = node
    this.log = log
    this.onSeg = onSeg
    this.args = [worker]
    // The worker has a default for this, and passing it anyway is the point: the caller is
    // the one that knows which package root it resolved the scripts out of, and a worker
    // that guessed for itself can load a second copy of the model from a different install.
    if (modelDir) this.args.push('--model-dir', String(modelDir))
    if (threshold != null) this.args.push('--threshold', String(threshold))
    if (minSilence != null) this.args.push('--min-silence', String(minSilence))
    if (minSpeech != null) this.args.push('--min-speech', String(minSpeech))
    if (maxSpeech != null) this.args.push('--max-speech', String(maxSpeech))
    if (frameMs != null) this.args.push('--frame-ms', String(frameMs))
    this.child = null
    this.carry = ''
    this.ready = false
    this.segs = 0
    this.lastErr = ''
  }

  start() {
    if (this.child) return this
    const t0 = Date.now()
    this.child = spawn(this.node, this.args, { stdio: ['pipe', 'pipe', 'pipe'], env: process.env })
    this.log?.req?.('vad.spawn', { worker: this.worker, node: this.node, args: this.args.slice(1).join(' ') })
    // Segments are handled in arrival order through a promise chain (same reason as
    // AsrWorker: data events do not wait for each other, and out-of-order slicing of a
    // raw buffer is a race that shows up as one sentence spliced into another).
    let tail = Promise.resolve()
    this.child.stdout.on('data', (b) => {
      const text = this.carry + b.toString('utf8')
      const parts = text.split(/[\r\n]/)
      this.carry = parts.pop() ?? ''
      tail = tail.then(async () => {
        for (const line of parts.filter((x) => x.trim())) await this._line(line)
      })
    })
    this.child.stderr.on('data', (b) => {
      this.lastErr = (this.lastErr + b.toString()).slice(-500)
    })
    this.child.on('close', (code) => {
      this.log?.res?.('vad.worker', { exit: code ?? -1, ms: Date.now() - t0, segs: this.segs })
      this.child = null
      this.ready = false
      if (code !== 0 && this.lastErr) this.log?.warn?.('vad.worker_stderr', { tail: this.lastErr.slice(-240) })
    })
    this.child.on('error', (e) => this.log?.error?.('vad.spawn_failed', { err: String(e?.message ?? e) }))
    return this
  }

  async _line(line) {
    const p = parseVadLine(line)
    if (p.ev === 'ready') {
      this.ready = true
      this.log?.res?.('vad.ready', { model: p.model, min_silence: p.min_silence, threshold: p.threshold })
    } else if (p.ev === 'seg') {
      this.segs++
      this.log?.debug?.('vad.seg', { t0: p.t0, t1: p.t1, dur: p.dur, why: p.why })
      try {
        await this.onSeg?.(p)
      } catch (e) {
        // Same rule as asr.final_handler: an error the caller swallows is a lost turn
        // that looks clean in the log.
        this.log?.error?.('vad.seg_handler', { err: String(e?.stack ?? e).slice(0, 300), t0: p.t0 })
      }
    } else if (p.ev === 'fatal') {
      this.log?.error?.('vad.fatal', { why: p.why })
    } else if (p.raw) {
      this.log?.debug?.('vad.line', { line: p.raw.slice(0, 140) })
    }
  }

  /** @param {Buffer} chunk raw PCM16LE 16k mono, exactly as captured */
  feed(chunk) {
    if (!this.child?.stdin?.writable) return false
    return this.child.stdin.write(chunk)
  }

  stop() {
    if (!this.child) return
    try {
      this.child.stdin.end()
    } catch { /* already gone */ }
    const c = this.child
    setTimeout(() => {
      try { c.kill('SIGTERM') } catch { /* gone */ }
    }, 500).unref?.()
  }

  stats() {
    return { ready: this.ready, segs: this.segs, alive: !!this.child }
  }
}
