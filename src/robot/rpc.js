/**
 * robotd speak: NDJSON JSON-RPC 2.0 over a Unix socket.
 *
 * What the board does, measured (P0, 2027-01-06, through the ssh -L tunnel):
 *   - `robot.health` round trip 5-9 ms (first call after connect ~180 ms).
 *   - `robot.subscribe {hz:20}` is accepted WITHOUT `robot.enable` and needs no servo
 *     power: state pushes arrive at 13.7-16.7 Hz, dt median 60 ms, worst seen 147 ms. The
 *     requested 20 Hz is not honoured, so nothing downstream may count frames -- every
 *     decision here is time-based.
 *   - `robot.state` as a METHOD returns -32601: state only ever arrives as a notification.
 *   - `robot.move` is a notification too (no id, no reply, fed at 10 Hz).
 *
 * This file is the only place a JSON-RPC line is formed or parsed. The method whitelist
 * (§5.7 of MOTION-EYES-PLAN) lives here as well, so no caller can reach `robot.relax`,
 * `robot.reboot` or `system.*` through some parameter path.
 */
import net from 'node:net'

/** Methods this process may ever send. Everything else is refused before it leaves. */
export const ALLOWED_METHODS = new Set([
  'robot.health', 'robot.subscribe', 'robot.enable', 'robot.move', 'robot.stop', 'robot.head',
])

export class RpcError extends Error {
  /**
   * @param {string} message
   * @param {{code?: number|string, data?: any, rpc?: boolean}} [extra]  `rpc` true = the board refused it
   */
  constructor(message, extra = {}) {
    super(message)
    this.name = 'RpcError'
    this.code = extra.code
    this.data = extra.data
    this.rpc = extra.rpc === true
  }
}

/** Accumulates bytes and yields whole NDJSON lines as objects. Pure, so it is unit-tested. */
export class NdjsonFrames {
  constructor() { this.buf = Buffer.alloc(0) }

  /** @param {Buffer|string} chunk */
  push(chunk) {
    this.buf = Buffer.concat([this.buf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)])
    const out = []
    let i
    while ((i = this.buf.indexOf(0x0a)) >= 0) {
      const line = this.buf.subarray(0, i)
      this.buf = this.buf.subarray(i + 1)
      // Decode only complete lines: a multi-byte character split across two reads would
      // otherwise be replaced by U+FFFD and the line would fail to parse.
      const s = line.toString('utf8').trim()
      if (!s) continue
      try { out.push(JSON.parse(s)) } catch { /* not JSON: dropped; robotd emits none */ }
    }
    return out
  }
}

export class Robotd {
  /**
   * @param {import('node:net').Socket} socket
   * @param {{log?: import('../log.js').Logger, now?: () => number}} [opts]
   */
  constructor(socket, { log, now = Date.now } = {}) {
    this.s = socket
    this.log = log
    this.now = now
    this.frames = new NdjsonFrames()
    this.nextId = 0
    /** @type {Map<number, {resolve: Function, reject: Function, timer: any, method: string}>} */
    this.pending = new Map()
    /** @type {Function[]} */
    this.stateListeners = []
    this.closed = false
    this.closeReason = null
    this.stats = { sent: 0, received: 0, states: 0, lastStateAt: 0, errors: 0 }
    socket.on('data', (d) => this._feed(d))
    socket.on('error', (e) => this._shutdown(`socket error: ${e.message}`))
    socket.on('close', () => this._shutdown('socket closed'))
  }

  /**
   * Connect and subscribe in one go: every reader (odom, head pose, safety) is a reader of
   * this one push stream, so the subscription belongs to the connection, not to a caller.
   * @param {{path: string, log?: any, hz?: number, connectTimeoutMs?: number, subscribeTimeoutMs?: number, now?: () => number}} o
   */
  static async connect({ path, log, hz = 20, connectTimeoutMs = 3000, subscribeTimeoutMs = 3000, now }) {
    const socket = await new Promise((resolve, reject) => {
      const s = net.connect(path)
      const to = setTimeout(() => { s.destroy(); reject(new RpcError(`connect timeout: ${path}`, { code: 'connect-timeout' })) }, connectTimeoutMs)
      s.once('connect', () => { clearTimeout(to); resolve(s) })
      s.once('error', (e) => { clearTimeout(to); reject(new RpcError(`connect failed: ${path}: ${e.message}`, { code: 'connect-failed' })) })
    })
    const c = new Robotd(socket, { log, now })
    try {
      await c.call('robot.subscribe', { hz }, subscribeTimeoutMs)
    } catch (e) {
      c.close()
      throw e
    }
    return c
  }

  _feed(d) {
    let msgs
    try { msgs = this.frames.push(d) } catch (e) { this.log?.warn?.('robotd.parse_error', { error: e.message }); return }
    for (const m of msgs) {
      this.stats.received++
      if (m.id != null && this.pending.has(m.id)) {
        const p = this.pending.get(m.id)
        this.pending.delete(m.id)
        clearTimeout(p.timer)
        if (m.error) {
          this.stats.errors++
          p.reject(new RpcError(m.error?.message || 'rpc error', { code: m.error?.code, data: m.error?.data, rpc: true }))
        } else p.resolve(m.result)
      } else if (m.method === 'robot.state') {
        this.stats.states++
        this.stats.lastStateAt = this.now()
        for (const fn of this.stateListeners) {
          try { fn(m.params, this.stats.lastStateAt) } catch (e) { this.log?.warn?.('robotd.listener_error', { error: e.message }) }
        }
      } else if (m.method) {
        this.log?.debug?.('robotd.notification', { method: m.method })
      }
    }
  }

  _shutdown(reason) {
    if (this.closed) return
    this.closed = true
    this.closeReason = reason
    for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new RpcError(`${p.method}: ${reason}`, { code: 'closed' })) }
    this.pending.clear()
  }

  /** Request expecting a reply. Refuses anything outside the whitelist. */
  call(method, params = {}, timeoutMs = 3000) {
    if (!ALLOWED_METHODS.has(method)) return Promise.reject(new RpcError(`refused to send ${method}: not in the robot method whitelist`, { code: 'client-refused' }))
    if (this.closed) return Promise.reject(new RpcError(`${method}: ${this.closeReason}`, { code: 'closed' }))
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new RpcError(`${method}: no reply in ${timeoutMs} ms`, { code: 'timeout' }))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer, method })
      this._write({ jsonrpc: '2.0', id, method, params })
    })
  }

  /** One-way message (robot.move). Same whitelist; no reply will come. */
  notify(method, params = {}) {
    if (!ALLOWED_METHODS.has(method)) throw new RpcError(`refused to send ${method}: not in the robot method whitelist`, { code: 'client-refused' })
    if (this.closed) throw new RpcError(`${method}: ${this.closeReason}`, { code: 'closed' })
    this._write({ jsonrpc: '2.0', method, params })
  }

  _write(m) {
    this.s.write(JSON.stringify(m) + '\n')
    this.stats.sent++
  }

  /** @param {(state: any, at: number) => void} fn */
  onState(fn) { this.stateListeners.push(fn); return () => { this.stateListeners = this.stateListeners.filter((f) => f !== fn) } }

  get healthy() { return !this.closed && this.s.writable }

  close() {
    if (this.closed) return
    this._shutdown('closed by caller')
    try { this.s.destroy() } catch {}
  }
}
