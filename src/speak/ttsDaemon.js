/**
 * Client for the resident synthesis worker (`speak/scripts/tts_daemon.py`).
 *
 * Measured on this setup, one sentence of 2.3 s audio:
 *
 *   run_donald.sh --no-play (three fresh python processes)   1063 ms
 *   this worker, warm                                          160-230 ms
 *
 * Most of that difference is loading the same models again for every sentence.
 *
 * The voice is *not* redefined here. The worker calls donald.py's and gain.py's own
 * `main()`; feeding the same dry wav through both paths gave byte-identical output
 * (md5 `abdab48f0a13…` on the probe sentence). Piper's own output jitters in its last
 * bits between runs - the shell path does it too - so byte equality is only a valid
 * test for the DSP stage, and that is exactly what it was used for here. Anyone
 * tempted to compare end-to-end md5s across processes should read that sentence again
 * before concluding the voice changed.
 *
 * Failure model, because a synthesis worker must never be able to silence the duck:
 * a request that gets no answer, an answer that says `ok: false`, or a worker that
 * won't come up at all all end in `ok: false` to the caller, which then reports the
 * sentence as a failure -- there is nothing behind it to fall back to (decision D12),
 * which is why the tally below is called `failed` and not `fallback`. After `maxStarts`
 * failed starts the resident path switches itself off with one log line, rather than
 * paying a doomed spawn in front of every sentence for the rest of the evening.
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/**
 * Locate the resident worker. Defaults to the one shipped next to this module, which is the
 * normal case; `explicit` exists for a test or an A/B run pointing at a copy elsewhere.
 */
export function findWorker(explicit = '') {
  const p = String(explicit || '')
  if (p) return fs.existsSync(p) ? { worker: p, dir: path.dirname(p) } : { worker: '', dir: path.dirname(p) }
  const here = path.dirname(new URL(import.meta.url).pathname)
  const w = path.join(here, 'tts.worker.mjs')
  return fs.existsSync(w) ? { worker: w, dir: here } : { worker: '', dir: here }
}

/**
 * One line of the protocol, or null. A line that is not JSON is not an error to throw
 * on: a worker process also prints -- the node worker writes its backend-probe note to
 * stderr, and any dependency can slip something onto stdout. The answer to a stray line
 * is to ignore it, not to kill the sentence the user is waiting for.
 */
export function parseDaemonLine(line) {
  const t = String(line ?? '').trim()
  if (!t || (!t.startsWith('{') && !t.startsWith('['))) return null
  try {
    const j = JSON.parse(t)
    return j && typeof j === 'object' ? j : null
  } catch {
    return null
  }
}

export class TtsDaemon {
  constructor({
    worker,
    node = process.execPath,
    url = '',
    log,
    workDir,
    timeoutMs = 25000,
    maxStarts = 3,
    warm = true,
    request = {},
    spawnFn = spawn,
  } = {}) {
    const found = worker ? { worker } : findWorker()
    if (!found.worker) throw new Error('TtsDaemon needs tts.worker.mjs next to ttsDaemon.js')
    this.worker = found.worker
    this.node = node
    /** Lets the worker's own start-up health probe reach the service before any request. */
    this.url = url
    this.log = log
    this.timeoutMs = timeoutMs
    this.maxStarts = maxStarts
    this.warm = warm
    /** Passed through to every request: semitones, timing, peak, rasp. */
    this.request = request
    this.spawnFn = spawnFn
    this.workDir = workDir || path.join(os.tmpdir(), 'duck_tts')
    this.child = null
    this.ready = false
    this.disabled = false
    this.dead = false
    this.carry = ''
    this.noise = 0
    this._noiseSample = ''
    this._pending = new Map()
    this._id = 0
    this._starts = 0
    this._failedStarts = 0
    // `failed`, not `fallback`. The field was called `fallback` when a refused sentence
    // really did fall through to run_donald.sh; that path is deleted (boardPlayer.js header,
    // decision D12), so the old name described a route that no longer exists and pulled the
    // person reading the log straight at it -- `fallback:5` reads as "five sentences took the
    // slow route" when it means "five sentences produced no audio at all". Renamed, not
    // aliased: an alias keeps the lie on the wire. test/tts.test.js asserts the old key is
    // gone, because a field that means "failed" must not get to look like a remedy.
    this.statsInfo = { requests: 0, ok: 0, failed: 0, ms: 0, seconds: 0 }
  }

  alive() {
    return !!this.child && this.ready && !this.disabled
  }

  /** @returns {Promise<{ok: boolean, ms: number, reason: string}>} */
  async start() {
    if (this.disabled) return { ok: false, ms: 0, reason: 'resident tts switched off for this session' }
    if (this.child && this.ready) return { ok: true, ms: 0, reason: '' }
    if (this._starts >= this.maxStarts) {
      this.disabled = true
      this.log?.warn?.('tts.daemon_gone', { starts: this._starts, why: 'giving up on the resident worker, using the shell path' })
      return { ok: false, ms: 0, reason: 'too many failed starts' }
    }
    if (this.child) return this._readyPromise ?? { ok: false, ms: 0, reason: 'start already in flight' }

    fs.mkdirSync(this.workDir, { recursive: true })
    const t0 = Date.now()
    this._starts += 1
    // A pipe is block-buffered on either side; the node worker writes replies with
    // process.stdout.write, which is already line-flushed to a pipe, but the protocol
    // stays read-line-wise because a JSON object split across two reads is normal.
    this.child = this.spawnFn(this.node, [this.worker], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...(this.url ? { DUCK_TTS_URL: this.url } : {}) },
    })
    let errTail = ''
    this.child.stderr?.on('data', (c) => {
      errTail = (errTail + c.toString()).slice(-1200)
      this._errTail = errTail
    })
    this.child.stdout?.on('data', (chunk) => this._onStdout(chunk))
    this.child.on('error', (e) => this._onDead(`spawn failed: ${e?.message ?? e}`))
    this.child.on('close', (code) => this._onDead(`worker exited ${code}`, errTail))

    this._readyPromise = this._awaitReady(t0)
    const r = await this._readyPromise
    this._readyPromise = null
    return r
  }

  async _awaitReady(t0) {
    const ready = await this._request({ cmd: 'ping' }, { timeoutMs: Math.min(15000, this.timeoutMs), event: true })
    if (!ready.ok) return { ok: false, ms: Date.now() - t0, reason: ready.reason || 'no ready line from the worker' }
    this.ready = true
    this._failedStarts = 0
    this.log?.debug?.('tts.daemon_ready', { node: ready.node ?? '', model: ready.model ?? '', ms: Date.now() - t0 })
    // Pay the model load here, off the critical path. The first sentence of a
    // conversation is exactly the one a person is waiting for; a warm-up cost that
    // happens while the program is still printing its banner is free.
    if (this.warm) await this.synth('嗯', { out: path.join(this.workDir, 'warm.wav'), warm: true })
    return { ok: true, ms: Date.now() - t0, reason: '' }
  }

  /**
   * @param {string} text
   * @param {{out?: string, lang?: string}} [opts]
   * @returns {Promise<{ok: boolean, wav: string, ms: number, seconds: number, md5: string, reason: string}>}
   */
  async synth(text, opts = {}) {
    if (!text || !String(text).trim()) return { ok: false, wav: '', ms: 0, seconds: 0, md5: '', reason: 'empty text' }
    const out = opts.out || path.join(this.workDir, `s${Date.now().toString(36)}_${(this._id += 1)}.wav`)
    const up = await this.start()
    if (!up.ok) return { ok: false, wav: '', ms: up.ms, seconds: 0, md5: '', reason: up.reason }
    const t0 = Date.now()
    const req = { id: (this._id += 1), text: String(text), out, ...this.request, ...(opts.lang ? { lang: opts.lang } : {}) }
    delete req.warm
    const r = await this._request(req)
    const ms = Date.now() - t0
    this.statsInfo.requests += 1
    this.statsInfo.ms += ms
    if (!r.ok) {
      this.statsInfo.failed += 1
      // The worker's own words, not my paraphrase: "refused the request" told me
      // nothing while the daemon had already written the reason into `err`.
      return { ok: false, wav: '', ms, seconds: 0, md5: '', reason: r.err || r.reason || 'worker refused the request' }
    }
    if (!r.out || !fs.existsSync(r.out)) {
      this.statsInfo.failed += 1
      return { ok: false, wav: '', ms, seconds: 0, md5: '', reason: 'worker reported ok but the file is missing' }
    }
    this.statsInfo.ok += 1
    this.statsInfo.seconds += r.seconds ?? 0
    if (!opts.warm) {
      this.log?.debug?.('tts.daemon_synth', {
        ms, audio: r.seconds, msInner: r.ms, voices: r.loaded, segments: r.segments ?? [],
      })
    }
    // `segments` is the per-request voice routing (which voice read which piece). F5 is a
    // promise about audio, and a wrong route produces valid audio, so the only way to know
    // is to be told.
    return {
      ok: true, wav: r.out, ms, seconds: r.seconds ?? 0, md5: r.md5 ?? '', reason: '', segments: r.segments ?? [],
    }
  }

  _request(obj, { timeoutMs = this.timeoutMs, event = false } = {}) {
    return new Promise((resolve) => {
      if (!this.child?.stdin?.writable) return resolve({ ok: false, reason: 'worker not running' })
      // The id has to travel *inside* the request. The worker answers with whatever id
      // it was given, so an id that only exists on this side of the pipe matches
      // nothing and every request would wait for its timeout -- which is exactly what
      // the first version of this did, and no test caught it until one asserted on the
      // answer rather than on "something came back".
      const payload = obj.id == null ? { ...obj, id: (this._id += 1) } : obj
      const id = payload.id
      const timer = setTimeout(() => {
        if (this._pending.delete(id)) {
          // A worker that stops answering is worse than a slow one: it would hold every
          // sentence forever. Kill it and treat it as dead, so the next sentence takes
          // the shell path instead of queueing behind a corpse.
          this.log?.warn?.('tts.daemon_timeout', { id, timeoutMs, err: (this._errTail ?? '').slice(-160) })
          this._kill('SIGKILL')
          this._onDead(`no answer within ${timeoutMs} ms`)
          resolve({ ok: false, reason: `no answer within ${timeoutMs} ms` })
        }
      }, timeoutMs)
      this._pending.set(id, { resolve, timer, event })
      try {
        this.child.stdin.write(`${JSON.stringify(payload)}\n`)
      } catch (e) {
        clearTimeout(timer)
        this._pending.delete(id)
        resolve({ ok: false, reason: `stdin write failed: ${e?.message ?? e}` })
      }
    })
  }

  _onStdout(chunk) {
    this.carry += chunk.toString('utf8')
    // A partial line stays in `carry`: the protocol is line-based, and a JSON object
    // split across two reads is normal, not corruption.
    let nl = this.carry.indexOf('\n')
    while (nl >= 0) {
      const line = this.carry.slice(0, nl)
      this.carry = this.carry.slice(nl + 1)
      nl = this.carry.indexOf('\n')
      const j = parseDaemonLine(line)
      if (!j) {
        if (line.trim()) {
          this.noise += 1
          this._noiseSample = line.slice(0, 160)
        }
        continue
      }
      if (j.event === 'ready') {
        this._settle(j.ok === undefined ? { ok: true, ...j } : { ok: true, ...j })
        continue
      }
      this._settle({ ok: j.ok === true, ...j })
    }
    if (this.carry.length > 65536) this.carry = ''
  }

  _settle(payload) {
    const p = this._pending.get(payload.id)
    if (!p) return
    this._pending.delete(payload.id)
    clearTimeout(p.timer)
    p.resolve(payload)
  }

  _onDead(reason, errTail = '') {
    const wasReady = this.ready
    this.child = null
    this.ready = false
    for (const [, p] of this._pending) {
      clearTimeout(p.timer)
      p.resolve({ ok: false, reason })
    }
    this._pending.clear()
    if (this.disabled) return
    if (!wasReady) {
      this._failedStarts += 1
      if (this._failedStarts >= this.maxStarts) {
        this.disabled = true
        this.log?.warn?.('tts.daemon_disabled', { starts: this._starts, reason, err: (errTail || this._errTail || '').slice(-200) })
      }
    } else {
      // It worked and then it stopped. One log line, and the next request restarts it.
      this.log?.warn?.('tts.daemon_exit', { reason, err: (errTail || this._errTail || '').slice(-200) })
    }
  }

  _kill(sig = 'SIGTERM') {
    try {
      this.child?.kill(sig)
    } catch {
      /* already gone */
    }
  }

  async close() {
    this.disabled = true
    if (!this.child) return
    try {
      this.child.stdin?.end()
    } catch {
      /* ignore */
    }
    const gone = await new Promise((resolve) => {
      const t = setTimeout(() => resolve(false), 1500)
      this.child?.on('close', () => {
        clearTimeout(t)
        resolve(true)
      })
    })
    if (!gone) this._kill('SIGKILL')
    this.child = null
    this.ready = false
  }

  status() {
    return {
      alive: this.alive(),
      disabled: this.disabled,
      starts: this._starts,
      noise: this.noise,
      noiseSample: this._noiseSample,
      ...this.statsInfo,
    }
  }
}

/**
 * The voice recipe, from config, as the worker receives it.
 *
 * One function instead of an inline literal because the invariant it carries has bitten
 * twice: every knob that exists in config must reach the synthesis path, or the duck's voice
 * quietly depends on which code path happened to run the sentence. The old shell path had
 * `dspArgsFor` for the same reason and a test that walked the flags; that test now walks this
 * object, so "added a clarity knob to config" cannot land as "only one caller sends it".
 *
 * `url` is sent per request as well as in the worker's environment on purpose: the env is
 * what the start-up health probe uses, the field is what lets one running worker be pointed
 * at a different service, and the log line then says which service answered.
 */
export function dspRequestFor(values) {
  return {
    url: String(values['tts.url'] ?? ''),
    rate: Number(values['tts.rate'] ?? 1),
    semitones: Number(values['tts.semitones'] ?? 7),
    timing: Number(values['tts.timing'] ?? 1),
    vibrato: Number(values['tts.vibrato'] ?? 20),
    rasp: Number(values['tts.rasp'] ?? 0.012),
    boost_db: Number(values['tts.boostDb'] ?? 5),
    peak: Number(values['audio.peak'] ?? 0.95),
    // Only present when configured: the worker's own default is the bare binary name, and
    // sending an empty string would put '' in front of rubberband as the program to run.
    ...(String(values['tts.rubberband'] || '') ? { rubberband: String(values['tts.rubberband']) } : {}),
  }
}

/**
 * Build the worker from effective config, or return null when the resident path is
 * not wanted or not possible. Lives here so the CLI, the latency harness and the voice
 * loop cannot each construct it slightly differently -- that is how a benchmark ends up
 * measuring a program that is not the product.
 */
export function makeTtsDaemon(cfg, { board } = {}) {
  const { values, log } = cfg
  if (values['tts.resident'] === false) {
    log?.debug?.('tts.daemon_off', { why: 'tts.resident=false' })
    return null
  }
  const found = findWorker(String(values['tts.worker'] || ''))
  if (!found.worker) {
    log?.warn?.('tts.daemon_missing', { looked: found.dir, hint: 'tts.worker.mjs is missing from src/speak' })
    return null
  }
  return new TtsDaemon({
    worker: found.worker,
    node: String(values['tts.node'] || process.execPath),
    url: String(values['tts.url'] ?? ''),
    log,
    timeoutMs: Math.round(Number(values['tts.daemonTimeout'] ?? 25) * 1000),
    request: dspRequestFor(values),
    // The board path is the only one that times synthesis separately; the shell path
    // re-synthesises through its own script regardless of what we have warm here.
    warm: String(values['tts.mode'] || '').toLowerCase() === 'board',
    ...(board ? {} : {}),
  })
}
