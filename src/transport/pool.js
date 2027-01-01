/**
 * Board command pool.
 *
 * Everything board-facing goes through here so that three policies are enforced
 * in one place instead of at each call site:
 *   1. at most `maxConcurrent` commands in flight (2) -- the AIC8800 SDIO WiFi
 *      driver is the prime suspect for failure F1, we do not stress it;
 *   2. a hard per-command timeout, so a dead board fails in ~5s instead of 30s;
 *   3. binary payloads only ever travel through the `bin` subcommand (duckbin),
 *      never through the text path that strips \r and merges stderr.
 */
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const SSH_SH = path.join(HERE, 'ssh.sh')

export class Board {
  /**
   * @param {{values: Record<string, any>, log?: import('../log.js').Logger}} cfg
   */
  constructor({ values, log }) {
    this.cfg = values
    this.log = log
    this.maxConcurrent = 2
    this.active = 0
    this.queue = []
    this.env = {
      ...process.env,
      DUCK_HOST: String(values['board.host']),
      DUCK_USER: String(values['board.user']),
      DUCK_SSH_PORT: String(values['board.port']),
      DUCK_SSH_MUX: values['transport.mux'] ? '1' : '0',
      DUCK_CM_TTL: String(values['transport.cmTtl']),
      DUCKVOL: String(values['audio.volume']),
    }
    if (values['board.askpass']) this.env.DUCK_ASKPASS = String(values['board.askpass'])
    // The bundled askpass helper prints this variable instead of containing a password, which
    // is the only reason the helper can live in a git repository. Set here rather than left to
    // the ambient environment because a child of a test runner or a cron job inherits whatever
    // happens to be exported, and "ssh asked for a password" is a miserable thing to debug.
    if (values['board.sudoPassword']) this.env.DUCK_SUDO_PASSWORD = String(values['board.sudoPassword'])
  }

  _wait(slot) {
    if (this.active < this.maxConcurrent) {
      this.active++
      return Promise.resolve()
    }
    return new Promise((resolve) => this.queue.push(() => { this.active++; resolve() }))
      .then(() => slot)
  }

  _release() {
    this.active--
    const next = this.queue.shift()
    if (next) next()
  }

  /**
   * @param {'exec'|'bin'|'put'|'get'|'ctl'|'probe'} sub
   * @param {string[]} args
   * @param {{timeoutMs?: number, label?: string}} [opts]
   * @returns {Promise<{stdout: Buffer, code: number|null, ms: number, timedOut: boolean}>}
   */
  async run(sub, args = [], opts = {}) {
    await this._wait()
    const timeoutMs = opts.timeoutMs ?? Math.round(Number(this.cfg['transport.cmdTimeout']) * 1000)
    const t0 = Date.now()
    const label = opts.label ?? sub
    return new Promise((resolve) => {
      const child = spawn('bash', [SSH_SH, sub, ...args], { env: this.env })
      const chunks = []
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        child.kill('SIGKILL')
      }, timeoutMs)
      child.stdout.on('data', (c) => chunks.push(c))
      // Optional incremental view, used by the board player to notice the moment
      // playback starts (the full stdout only arrives when the command returns,
      // which for a spoken sentence is seconds after the duck actually opened its
      // beak). Buffering is untouched; this is an extra tap, never a replacement.
      if (typeof opts.onStdout === 'function') child.stdout.on('data', opts.onStdout)
      child.stderr.on('data', (c) => {
        // stderr is diagnostics only; forward verbatim to the console, never to a file.
        if (this.log) this.log.workerLine('ssh', c.toString())
      })
      child.on('error', (e) => {
        clearTimeout(timer)
        this._release()
        resolve({ stdout: Buffer.from(String(e.message)), code: -1, ms: Date.now() - t0, timedOut: false })
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        this._release()
        const stdout = Buffer.concat(chunks)
        if (this.log) {
          const f = { cmd: label, ms: Date.now() - t0, exit: code, bytes: stdout.length }
          if (timedOut) f.timedOut = true
          this.log.log(code === 0 ? 'debug' : 'warn', 'ssh.exec', f)
        }
        resolve({ stdout, code: timedOut ? 124 : code, ms: Date.now() - t0, timedOut })
      })
    })
  }

  /** Text command; returns trimmed stdout. */
  async exec(cmd, opts = {}) {
    const r = await this.run('exec', [cmd], opts)
    return { text: r.stdout.toString().trim(), code: r.code, ms: r.ms, timedOut: r.timedOut }
  }

  /** Binary command; returns a Buffer untouched. */
  async bin(cmd, opts = {}) {
    const r = await this.run('bin', [cmd], opts)
    return { buf: r.stdout, code: r.code, ms: r.ms, timedOut: r.timedOut }
  }

  async put(localPath, opts = {}) {
    const r = await this.run('put', [localPath], { timeoutMs: 30_000, ...opts })
    return { code: r.code, ms: r.ms, text: r.stdout.toString() }
  }

  async get(name, localPath, opts = {}) {
    const r = await this.run('get', [name, localPath], { timeoutMs: 30_000, ...opts })
    return { code: r.code, ms: r.ms }
  }

  async controlMaster(opts = {}) {
    const r = await this.run('ctl', [], { timeoutMs: 20_000, label: 'ctl', ...opts })
    return { text: r.stdout.toString().trim(), code: r.code, ms: r.ms }
  }

  /**
   * Start a long-lived raw command and hand back the child; the caller owns its
   * lifetime and must kill it. Used for the microphone stream, open for a whole
   * conversation.
   *
   * It deliberately does NOT take one of the two slots: a capture lasting minutes
   * would starve every other command behind a semaphore sized for millisecond
   * requests, and it is one connection rather than a burst, which is what the
   * WiFi-driver caution (F1) is actually about. Written down so nobody later
   * "fixes" it into a queue that stalls the duck mid-sentence.
   */
  stream(cmd, { label = 'stream' } = {}) {
    const child = spawn('bash', [SSH_SH, 'bin', cmd], { stdio: ['ignore', 'pipe', 'pipe'], env: this.env })
    this.log?.req?.('board.stream_start', { label })
    return child
  }

  async localProbe() {
    const r = await this.run('probe', [], { label: 'probe' })
    return r.stdout.toString().trim()
  }
}
