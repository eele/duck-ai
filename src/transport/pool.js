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
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { childEnv } from './childEnv.js'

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
    // One mapping for every process this program starts -- see childEnv.js for why a mapping
    // has to exist at all (`.env` lands in an object; scripts read the environment).
    this.env = childEnv(values)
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

  /** Can a Unix socket at `path` accept a connection right now? */
  static async accepts(path, timeoutMs = 400) {
    const net = await import('node:net')
    return new Promise((resolve) => {
      const s = net.connect(path)
      const done = (ok) => { s.destroy(); resolve(ok) }
      const to = setTimeout(() => done(false), timeoutMs)
      s.once('connect', () => { clearTimeout(to); done(true) })
      s.once('error', () => { clearTimeout(to); done(false) })
    })
  }

  /**
   * Forward a Unix socket on the board to one on this machine: the robotd RPC channel.
   *
   * With a multiplexed master the forward is requested through it (`ssh -O forward`), which
   * leaves no process behind and is revoked with `-O cancel`. This is the only correct way
   * to share a master: a forward requested by a multiplexed `ssh -N -L` client belongs to the
   * master, the client exits 0 at once, and the listener outlives it -- measured 2027-01-02,
   * when a second run removed the socket file, asked for the same forward, and got a path
   * nothing could connect to. Without a master (mux off) it is a foreground `ssh -L` child
   * whose death ends the forward.
   *
   * Like stream() it takes no slot and the caller owns the lifetime.
   *
   * @param {string} remoteSocket absolute path on the board
   * @param {string} localSocket  absolute path here; its directory must exist
   * @returns {Promise<{path: string, ms: number, via: 'master'|'process', close(): Promise<void>}>}
   */
  async tunnel(remoteSocket, localSocket, { timeoutMs = 12_000 } = {}) {
    const ctl = await this.controlMaster()
    const t0 = Date.now()
    const logUp = (via, ms) => this.log?.info?.('board.tunnel_up', { localSocket, ms, via, mux: ctl.text.trim() })
    if (this.cfg['transport.mux'] !== false) {
      // Revoke a forward a previous run may have left in this master, then request ours.
      await this._sshO('unfwd', localSocket, remoteSocket)
      try { fs.unlinkSync(localSocket) } catch {} /* a previous run may have cleaned it */
      const fwd = await this._sshO('fwd', localSocket, remoteSocket)
      if (fwd.code === 0) {
        const ok = await this._waitAccepts(localSocket, timeoutMs)
        if (!ok) throw new Error(`tunnel: master accepted -O forward but ${localSocket} never accepted a connection (${fwd.err.trim().slice(0, 200)})`)
        const ms = Date.now() - t0
        logUp('master', ms)
        return {
          path: localSocket, ms, via: 'master',
          close: async () => {
            await this._sshO('unfwd', localSocket, remoteSocket)
            try { fs.unlinkSync(localSocket) } catch {}
            this.log?.info?.('board.tunnel_closed', { localSocket, via: 'master' })
          },
        }
      }
      this.log?.warn?.('board.tunnel_master_forward_failed', { code: fwd.code, err: fwd.err.trim().slice(0, 160), fallback: 'process' })
    }
    const child = spawn('bash', [SSH_SH, 'tun', localSocket, remoteSocket], { stdio: ['ignore', 'ignore', 'pipe'], env: this.env })
    let stderr = ''
    child.stderr.on('data', (d) => { stderr += d.toString() })
    let exited = null
    const exit = new Promise((res) => child.once('exit', (code, sig) => { exited = { code, sig }; res(exited) }))
    this.log?.req?.('board.tunnel_start', { remoteSocket, localSocket })
    const ok = await this._waitAccepts(localSocket, timeoutMs, () => exited)
    if (!ok) {
      child.kill('SIGKILL')
      throw new Error(`tunnel: ${localSocket} never accepted a connection in ${Date.now() - t0} ms`
        + ` (ssh exit ${exited ? `${exited.code}/${exited.sig}` : 'none'}; ${stderr.trim().slice(0, 200)})`)
    }
    const ms = Date.now() - t0
    logUp('process', ms)
    return {
      path: localSocket, ms, via: 'process',
      close: async () => {
        child.kill('SIGTERM')
        const r = await Promise.race([exit, new Promise((r2) => setTimeout(() => r2(null), 1500))])
        if (!r) { child.kill('SIGKILL'); await exit }
        try { fs.unlinkSync(localSocket) } catch {}
        this.log?.info?.('board.tunnel_closed', { localSocket, via: 'process' })
      },
    }
  }

  /** Run `ssh.sh fwd|unfwd` against the master and report its exit code. */
  async _sshO(op, localSocket, remoteSocket) {
    const r = await new Promise((res) => {
      const c = spawn('bash', [SSH_SH, op, localSocket, remoteSocket], { stdio: ['ignore', 'pipe', 'pipe'], env: this.env })
      let out = '', err = ''
      c.stdout.on('data', (d) => { out += d.toString() })
      c.stderr.on('data', (d) => { err += d.toString() })
      c.once('exit', (code) => res({ code, out, err }))
    })
    return r
  }

  /** Poll until the local socket accepts or `stop()` says the forwarder is gone. */
  async _waitAccepts(localSocket, timeoutMs, stop) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (stop?.()) return false
      if (await Board.accepts(localSocket, 300)) return true
      await new Promise((r) => setTimeout(r, 50))
    }
    return false
  }

  async localProbe() {
    const r = await this.run('probe', [], { label: 'probe' })
    return r.stdout.toString().trim()
  }
}
