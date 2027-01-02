/**
 * Robot facade: the one object the agent layer is handed. It hides the transport lifecycle
 * (ssh -L tunnel → Unix socket → NDJSON robotd session) behind a few reads and one
 * motion入口 that is absent unless `motion.enabled` is true (D-4).
 *
 * Read-only paths (health, battery, sense, tof) work with `motion.enabled=false` (D-10):
 * they need no `robot.enable` and no servo power, only the subscribe push and `robot.health`,
 * both measured working on a duck with its servos off (2027-01-06).
 */
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { Robotd } from './rpc.js'
import { StateBuffer } from './state.js'
import { Body } from './body.js'
import { batteryFromHealth, withFreshness, batteryLine } from './battery.js'
import { bandsFrom } from './gate.js'
import { readTof } from './tof.js'

/** Default local socket directory: `/run/user/<uid>` when it exists, else the OS tmp.
 *  Never hard-code /tmp: it is world-writable and the stale sockets of earlier sessions
 *  collected there. */
export function defaultSockDir() {
  const d = `/run/user/${process.getuid()}`
  return fs.existsSync(d) ? d : os.tmpdir()
}

export class Robot {
  /**
   * @param {{values: Record<string, any>, log?: import('../log.js').Logger, board: import('../transport/pool.js').Board}} o
   */
  constructor({ values, log, board }) {
    this.cfg = values
    this.log = log
    this.board = board
    this.motionEnabled = values['motion.enabled'] === true
    this.remoteSock = values['motion.sock'] || '/run/robotd.sock'
    this.sockDir = values['motion.sockDir'] || defaultSockDir()
    this.localSock = path.join(this.sockDir, 'duck-ai-robotd.sock')
    this.tofPort = Number(values['motion.tofPort']) || 6091
    this.states = new StateBuffer(128)
    this.link = null
    this.rpc = null
    this._health = null
    this._healthAt = 0
    this._prevBand = undefined
    this._opening = null
    this._body = null
    this.lastTof = null
    this.motion = null // set in _armMotion()
  }

  get connected() { return !!this.rpc && this.rpc.healthy }

  /** Connect lazily; concurrent callers share one attempt. Idempotent once up. */
  async ensure() {
    if (this.connected) return this
    if (this._opening) return this._opening
    this._opening = (async () => {
      const t0 = Date.now()
      this.link = await this.board.tunnel(this.remoteSock, this.localSock)
      try {
        this.rpc = await Robotd.connect({ path: this.link.path, log: this.log, hz: Number(this.cfg['motion.subscribeHz']) || 20 })
      } catch (e) {
        await this.link.close().catch(() => {})
        this.link = null
        throw e
      }
      this.rpc.onState((s, at) => this.states.push(s, at))
      this._connectedAt = Date.now()
      this.log?.info?.('robot.connected', { ms: this._connectedAt - t0, tunnel_ms: this.link.ms, sock: this.localSock, motion: this.motionEnabled })
      this._armMotion()
      return this
    })().finally(() => { this._opening = null })
    return this._opening
  }

  _armMotion() {
    if (!this.motionEnabled || this._body) return
    this._body = new Body({ rpc: this.rpc, states: this.states, cfg: this.cfg, log: this.log, board: this.board })
    this.motion = {
      step: (intent) => this._body.step(intent),
      get usedM() { return this._body.usedM },
      halt: (reason) => this.halt(reason),
    }
  }

  /** `robot.health`, cached for `maxAgeMs`. Fresh reads never come from the cache. */
  async health({ maxAgeMs = 2000 } = {}) {
    await this.ensure()
    const now = Date.now()
    if (this._health && now - this._healthAt <= maxAgeMs) return this._health
    this._health = await this.rpc.call('robot.health', {}, 3000)
    this._healthAt = now
    return this._health
  }

  /** Volts + band + freshness + source. Never percent as the fact, never a duration. */
  async battery({ maxAgeS = Number(this.cfg['battery.maxAgeS']) || 30 } = {}) {
    const h = await this.health({ maxAgeMs: maxAgeS * 1000 })
    const b = batteryFromHealth(h, { bands: bandsFrom(this.cfg), hysteresisV: Number(this.cfg['battery.hysteresisV']) || 0.1, prevBand: this._prevBand })
    this._prevBand = b.band
    return withFreshness(b, { maxAgeS })
  }

  /** Resolve (or time out) once at least one state push has arrived: the first frame
   *  comes ~60 ms after subscribe, and a sense() that beats it would report age ∞. */
  async waitForState(maxMs = 600) {
    const until = Date.now() + maxMs
    while (!this.states.latest && Date.now() < until) await new Promise((r) => setTimeout(r, 25))
    return this.states.latest
  }

  /** One read-only snapshot for `duck_sense`. */
  async sense() {
    await this.ensure()
    const push = this.waitForState()
    const [batt, tof] = await Promise.all([
      this.battery().catch((e) => ({ ok: false, reason: e.message })),
      readTof({ board: this.board, port: this.tofPort }).catch((e) => ({ ok: false, reason: e.message })),
    ])
    await push
    const l = this.states.latest
    const s = l?.state ?? null
    if (tof?.ok) this.lastTof = tof
    return {
      battery: batt,
      state_age_ms: this.states.ageMs(),
      fallen: s?.safety?.fallen === true,
      limp: s?.safety?.limp === true,
      picked_up: s?.safety?.picked_up === true,
      odom: s?.odom ? { position: s.odom.position?.map((v) => Math.round(v * 1000) / 1000), yaw: Math.round((s.odom.yaw ?? 0) * 1000) / 1000 } : null,
      head: Array.isArray(s?.head) ? { pitch: Math.round(s.head[1] * 100) / 100, yaw: Math.round(s.head[2] * 100) / 100 } : null,
      tof,
      mode: s?.mode ?? null,
      limited_by: s?.move?.limited_by ?? null,
      push_hz: this.rpc ? Math.round(this.rpc.stats.states / Math.max(0.001, (Date.now() - (this._connectedAt ?? Date.now())) / 1000) * 10) / 10 : null,
    }
  }

  async tof() {
    await this.ensure()
    const t = await readTof({ board: this.board, port: this.tofPort })
    if (t?.ok) this.lastTof = t
    return t
  }

  /**
   * Facts for the per-turn body note (persona.js bodyDirective), from cache only: the
   * subscribe stream for `fallen`, the last health read for the battery sentence, the last
   * ToF summary for the room. Each is dropped once stale; nothing here opens a socket.
   * @returns {{hasBody: true, canMove: boolean, fallen: boolean, battery: string|null, roomMm: number|null, headTurns: boolean}}
   */
  bodyHint() {
    const s = this.states.latest?.state ?? null
    const now = Date.now()
    const moneySpeech = this.cfg['battery.moneySpeech'] !== false
    let battery = null
    if (this._health && now - this._healthAt < 60_000) {
      const b = withFreshness(batteryFromHealth(this._health, { bands: bandsFrom(this.cfg), hysteresisV: Number(this.cfg['battery.hysteresisV']) || 0.1, prevBand: this._prevBand, now: this._healthAt }), { maxAgeS: 60, now })
      if (b.ok && !b.stale) battery = batteryLine(b, { moneySpeech })
    }
    const roomMm = this.lastTof && now - (this.lastTof.at ?? 0) < 60_000 && this.lastTof.center_mm != null ? this.lastTof.center_mm : null
    return {
      hasBody: true,
      canMove: this.motionEnabled && !!this.motion,
      fallen: s?.safety?.fallen === true,
      battery,
      roomMm,
      headTurns: this.motionEnabled && this.cfg['camera.head.turns'] === true,
    }
  }

  /**
   * Head pose command, returned to zero by the caller's `finally`. Only when both
   * `camera.head.turns` and `motion.enabled` are true; otherwise a no-op that says so.
   * @param {{yaw?: number, pitch?: number, roll?: number, neck?: number}} p  radians
   */
  async headTurn({ yaw = 0, pitch = 0, roll = 0, neck = 0 } = {}) {
    if (!this.motionEnabled || this.cfg['camera.head.turns'] !== true) return { ok: false, why: 'head-turns-disabled' }
    await this.ensure()
    const r = await this.rpc.call('robot.head', { head_yaw: yaw, head_pitch: pitch, head_roll: roll, neck_pitch: neck }, 2000)
    return { ok: r?.accepted !== false, raw: r }
  }

  /** Zero velocity + robot.stop. The only motion the fast loop and stop words may cause. */
  async halt(reason = 'halt') {
    if (!this.connected) return { halted: false, why: 'not-connected' }
    const t0 = Date.now()
    try { this.rpc.notify('robot.move', { vx: 0, vy: 0, vyaw: 0 }) } catch {}
    let stopped = false
    try { await this.rpc.call('robot.stop', {}, 2000); stopped = true } catch (e) { this.log?.warn?.('robot.halt_stop_failed', { error: e.message }) }
    this.log?.warn?.('robot.halt', { reason, ms: Date.now() - t0, stopped })
    return { halted: stopped, reason, ms: Date.now() - t0 }
  }

  async close() {
    this.rpc?.close()
    this.rpc = null
    if (this.link) { await this.link.close().catch(() => {}); this.link = null }
    this.states.clear()
  }
}
