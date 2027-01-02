/**
 * The body step machine: one intent in, verifiable numbers out, and a stop at the end no
 * matter how it ends. Everything here is written to be driven by a fake rpc in tests; the
 * live board has never run it (duck on a bench, servos off, 2027-01-06).
 *
 * Shape of one step (BOARD-MOTION-API §4, every number measured there):
 *   gate → (robot.enable once) → feed `robot.move` at 10 Hz while watching odom → stop on
 *   target / timeout / stale state / fallen / ToF margin → 4 × zero velocity + robot.stop →
 *   report {moved_m, yaw_rad, ms, stopped_by}.
 *
 * The feed MUST be continuous: robotd drops an intent it has not heard from for its deadman
 * window (seen as `state.move.limited_by: ["deadman"]`). The deadman interval itself has
 * never been measured here (500 ms is the network number), which is why the hard backstop
 * is the duration cap, not the feed.
 */
import { batteryGate, stepGate, planStep, reachedTarget, limits, tofBlocks, bandsFrom } from './gate.js'
import { bodyFrameDelta } from './state.js'
import { batteryFromHealth, withFreshness } from './battery.js'
import { readTof } from './tof.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const FEED_HZ = 10
const ZERO = { vx: 0, vy: 0, vyaw: 0 }

export class Body {
  /**
   * @param {{rpc: import('./rpc.js').Robotd, states: import('./state.js').StateBuffer, cfg: Record<string, any>, log?: any, board?: any, now?: () => number, sleep?: (ms: number) => Promise<void>}} o
   */
  constructor({ rpc, states, cfg, log, board, now = Date.now, sleep: sl = sleep }) {
    this.rpc = rpc
    this.states = states
    this.cfg = cfg
    this.log = log
    this.board = board
    this.now = now
    this._sleep = sl
    this.limits = limits(cfg)
    this.usedM = 0
    this.steps = 0
    this.lastEndAt = -Infinity
    this.enabled = false
    this.busy = false
  }

  // `Number(x) || 800` would turn a configured 0 into 800 (0 is falsy): read, then default
  get cooldownLeftMs() {
    const cd = Number(this.cfg['motion.cooldownMs'])
    return Math.max(0, (Number.isFinite(cd) ? cd : 800) - (this.now() - this.lastEndAt))
  }

  /** Two health reads back to back: the battery gate wants two consecutive samples. */
  async batterySamples() {
    const out = []
    for (let i = 0; i < 2; i++) {
      const h = await this.rpc.call('robot.health', {}, 2000)
      out.push(withFreshness(batteryFromHealth(h, { bands: bandsFrom(this.cfg), hysteresisV: Number(this.cfg['battery.hysteresisV']) || 0.1 }), { now: this.now() }))
      if (i === 0) await this._sleep(120)
    }
    return out
  }

  async _ensureEnabled() {
    if (this.enabled) return
    const r = await this.rpc.call('robot.enable', { on: true }, 2000)
    this.enabled = r?.accepted !== false
    if (!this.enabled) throw Object.assign(new Error(`robot.enable refused: ${r?.reason}`), { code: 'enable-refused' })
  }

  /** 4 × zero velocity then robot.stop. Always called, including on exceptions. */
  async _stop() {
    for (let i = 0; i < 4; i++) {
      try { this.rpc.notify('robot.move', ZERO) } catch {}
      await this._sleep(20)
    }
    try { await this.rpc.call('robot.stop', {}, 2000) } catch (e) { this.log?.warn?.('robot.stop_failed', { error: e.message }) }
  }

  /**
   * Run one step.
   * @param {{kind: 'approach'|'back_off'|'turn'|'sidestep', size?: string, side?: 'left'|'right', distanceM?: number, yawRad?: number, reason?: string}} intent
   * @returns {Promise<any>} report; `ok` false when a gate or the board stopped it
   */
  async step(intent) {
    if (this.busy) return { ok: false, stopped_by: 'busy', moved_m: 0, yaw_rad: 0, ms: 0 }
    this.busy = true
    const t0 = this.now()
    try {
      const plan = planStep(intent, this.limits)
      const samples = await this.batterySamples()
      const batt = batteryGate(samples, { minPct: Number(this.cfg['motion.battMinPct']) || 25, minVolts: Number(this.cfg['motion.battMinVolts']) || 6.8 })
      if (!batt.ok) return this._report(t0, plan, null, null, batt.code, { volts: batt.volts, percent: batt.percent })
      const state = this.states.latest?.state ?? null
      const g = stepGate({ state, stateAgeMs: this.states.ageMs(this.now()), fallen: this.states.fellWithin(1500, this.now()), usedM: this.usedM, budgetM: Number(this.cfg['motion.sessionBudgetM']) || 1.2, intentM: plan.targetM, cooldownLeftMs: this.cooldownLeftMs })
      if (!g.ok) return this._report(t0, plan, null, null, g.code, g.detail)
      if (plan.kind === 'approach' && this.board) {
        const tof = await readTof({ board: this.board, port: Number(this.cfg['motion.tofPort']) || 6091, now: this.now })
        if (tofBlocks(tof, { stopMarginMm: Number(this.cfg['motion.stopMarginMm']) || 250 })) return this._report(t0, plan, null, null, 'tof-margin', { center_mm: tof.center_mm })
      }

      await this._ensureEnabled()
      const start = this.states.latest?.state ?? null
      const tStart = this.now()
      let stoppedBy = 'timeout'
      try {
        while (true) {
          const t = this.now()
          const cur = this.states.latest?.state ?? null
          const age = this.states.ageMs(t)
          if (age > 1000) { stoppedBy = 'state-stale'; break }
          if (cur?.safety?.fallen === true) { stoppedBy = 'fallen'; break }
          if (t - tStart >= this.limits.maxDurationMs) { stoppedBy = 'limit-duration'; break }
          const prog = start ? bodyFrameDelta(start.odom, cur?.odom) : null
          if (prog && reachedTarget(prog, plan)) { stoppedBy = 'target'; break }
          if (t - tStart >= plan.durationMs) { stoppedBy = 'timeout'; break }
          this.rpc.notify('robot.move', { vx: plan.vx, vy: plan.vy, vyaw: plan.vyaw })
          await this._sleep(1000 / FEED_HZ)
        }
      } finally {
        await this._stop()
      }
      const end = this.states.latest?.state ?? null
      return this._report(t0, plan, start, end, stoppedBy, { limited_by: end?.move?.limited_by ?? null })
    } finally {
      this.busy = false
      this.lastEndAt = this.now()
    }
  }

  _report(t0, plan, start, end, stoppedBy, extra = {}) {
    const ms = this.now() - t0
    const prog = start && end ? bodyFrameDelta(start.odom, end.odom) : null
    const moved = prog ? Math.round(prog.dist * 1000) / 1000 : 0
    const yaw = prog ? Math.round(prog.yaw * 1000) / 1000 : 0
    if (prog) this.usedM = Math.round((this.usedM + prog.dist) * 1000) / 1000
    this.steps++
    const gated = ['battery-volts', 'battery-percent', 'need-two-samples', 'fallen', 'limp', 'picked-up', 'state-stale', 'cooldown', 'budget', 'tof-margin', 'limit-duration', 'busy'].includes(stoppedBy)
    const r = {
      ok: !gated,
      stopped_by: stoppedBy,
      moved_m: moved,
      yaw_rad: yaw,
      fwd_m: prog ? Math.round(prog.fwd * 1000) / 1000 : 0,
      lat_m: prog ? Math.round(prog.lat * 1000) / 1000 : 0,
      ms,
      plan: { kind: plan.kind, targetM: plan.targetM, targetRad: plan.targetRad, durationMs: plan.durationMs, clamped: plan.clamped },
      used_m: this.usedM,
      ...extra,
    }
    this.log?.info?.('robot.step', r)
    return r
  }
}
