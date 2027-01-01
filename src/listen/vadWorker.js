/**
 * Silero VAD as a worker process, without any recogniser.
 *
 * The HTTP ASR backend has no notion of "the sentence ended" -- it answers one
 * request with one transcript and is not told anything about time. Something local
 * still has to decide when to send, and the thing that decides it well in this room
 * (fan at +1.5 dB over the voice floor) is the same Silero model asr_live.py uses.
 * This worker loads only that: ~2 MB of model, no 1.4 GB engine pair.
 *
 * It is a clock, not a filter. It never sees a modified signal and never hands audio
 * to anybody: it reports `t0`/`t1` in seconds *of what it was fed*, and the caller
 * slices its own raw capture buffer by those numbers.
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pkgRoots } from '../transport/pkgroots.js'

/**
 * Where vad_worker.py is. Same search order as findAsrScript -- including the
 * ASR_SCRIPTS escape hatch -- because the HTTP backend needs its endpoint detector to
 * resolve the same way the recogniser does: a helper that found the recogniser's folder
 * but not its own would break the moment anyone moved it.
 * @returns {{script: string|null, dir: string}}
 */
export function findVadScript(pkgDir) {
  const dirs = []
  if (process.env.ASR_SCRIPTS) dirs.push(process.env.ASR_SCRIPTS)
  for (const r of pkgRoots(pkgDir)) dirs.push(path.join(r, 'asr', 'scripts'))
  dirs.push(path.join(os.homedir(), 'asr', 'scripts'))
  for (const d of dirs) {
    try {
      const p = path.join(d, 'vad_worker.py')
      if (fs.existsSync(p)) return { script: p, dir: d }
    } catch { /* an unreadable directory is not a verdict */ }
  }
  return { script: null, dir: dirs[0] }
}

/**
 * One stdout line of vad_worker.py.
 * @returns {{ev: string, raw: string} & Record<string, any>}
 */
export function parseVadLine(line) {
  const trimmed = String(line ?? '').trim()
  if (!trimmed) return { ev: 'other', raw: '' }
  if (!trimmed.startsWith('{')) return { ev: 'other', raw: trimmed }
  try {
    const j = JSON.parse(trimmed)
    return { ...j, raw: trimmed }
  } catch {
    // sherpa and onnxruntime print progress to stdout on some builds. A line that is
    // not JSON is noise, not a protocol violation -- but it must not be *silent* noise,
    // because "ready" is how we know the worker is alive at all.
    return { ev: 'other', raw: trimmed }
  }
}

export class VadWorker {
  /**
   * @param {{script: string, python?: string, log?: object, onSeg?: (s: {t0:number,t1:number}) => void,
   *   threshold?: number, minSilence?: number, minSpeech?: number, maxSpeech?: number, frameMs?: number}} opts
   */
  constructor({ script, python = 'python3', log, onSeg, threshold, minSilence, minSpeech, maxSpeech, frameMs } = {}) {
    if (!script) throw new Error('VadWorker needs vad_worker.py (set DUCK_PKG_DIR)')
    this.script = script
    this.python = python
    this.log = log
    this.onSeg = onSeg
    this.args = [script]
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
    this.child = spawn(this.python, this.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      // Without this python block-buffers stdout on a pipe and the segments sit in an
      // 8 KB buffer: the duck would send its request one sentence late.
      env: { ...process.env, PYTHONUNBUFFERED: '1' },
    })
    this.log?.req?.('vad.spawn', { script: this.script, args: this.args.slice(1).join(' ') })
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
