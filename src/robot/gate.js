/**
 * Safety gates as pure functions (MOTION-EYES-PLAN §5): nothing here talks to the board, so
 * every rule is unit-tested without a duck. The order of checks is fixed and is the order
 * the body step machine runs them.
 *
 * These numbers are OUR safety budget, not the board's capability (plan §A.4), and most
 * defaults are starting points (§A.7) waiting for a discharge curve and a deadman timing.
 */
import { DEFAULT_BANDS } from './battery.js'

/** Soft defaults; every one is clamped to the hard range on the right. */
export const LIMITS = {
  maxDurationMs: { def: 4000, min: 500, max: 4500 },
  maxDistance: { def: 0.30, min: 0.05, max: 0.35 },
  maxTurnRad: { def: 1.0, min: 0.1, max: 1.2 },
}

/** Speeds the duck has actually walked at (BOARD-MOTION-API §4): forward 0.15, back 0.12
 *  (deliberately slower: feedback is worse in reverse), turn 0.6, side 0.25 (dead below 0.15). */
export const SPEEDS = { fwd: 0.15, back: 0.12, turn: 0.6, side: 0.25 }

export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))

/** Resolve the configured limits, clamped to their hard ranges. */
export function limits(cfg) {
  const out = {}
  for (const [k, r] of Object.entries(LIMITS)) {
    const v = Number(cfg[`motion.${k}`])
    out[k] = clamp(Number.isFinite(v) ? v : r.def, r.min, r.max)
  }
  return out
}

/**
 * Battery gate: percent AND volts, and TWO consecutive samples must both pass (§5.1).
 * A failing sample blocks immediately -- fail-safe is not symmetric: one bad reading stops,
 * one good reading does not resume.
 * @param {{volts: number, percent: number|null}[]} samples oldest first; the last two are used
 * @param {{minPct: number, minVolts: number}} th
 * @returns {{ok: boolean, code: string|null, volts?: number, percent?: number|null}}
 */
export function batteryGate(samples, { minPct = 25, minVolts = 6.8 } = {}) {
  const last = samples.slice(-2)
  if (last.length < 2) return { ok: false, code: 'need-two-samples' }
  const pass = (s) => Number.isFinite(s?.volts) && s.volts >= minVolts && (s.percent == null || s.percent >= minPct)
  if (!last.every(pass)) {
    const s = last.find((x) => !pass(x)) ?? last[1]
    return { ok: false, code: Number(s?.volts) < minVolts ? 'battery-volts' : 'battery-percent', volts: s?.volts, percent: s?.percent ?? null }
  }
  return { ok: true, code: null, volts: last[1].volts, percent: last[1].percent ?? null }
}

/**
 * Everything else that must hold before and during a step.
 * @param {{state: any|null, stateAgeMs: number, maxStateAgeMs?: number, fallen: boolean, usedM: number, budgetM: number, intentM: number, cooldownLeftMs?: number}} o
 * @returns {{ok: boolean, code: string|null, detail?: any}}
 */
export function stepGate({ state, stateAgeMs, maxStateAgeMs = 1000, fallen, usedM, budgetM, intentM, cooldownLeftMs = 0 }) {
  if (fallen) return { ok: false, code: 'fallen' }
  if (!state || stateAgeMs > maxStateAgeMs) return { ok: false, code: 'state-stale', detail: { stateAgeMs } }
  if (state?.safety?.limp === true) return { ok: false, code: 'limp' }
  if (state?.safety?.picked_up === true) return { ok: false, code: 'picked-up' }
  if (cooldownLeftMs > 0) return { ok: false, code: 'cooldown', detail: { cooldownLeftMs } }
  if (usedM + intentM > budgetM) return { ok: false, code: 'budget', detail: { usedM, budgetM, intentM } }
  return { ok: true, code: null }
}

/**
 * Intent → one step (D-1: tools take intent, never velocity). Returns the speeds, the target
 * and the planned duration; clamps are reported, not hidden (D-3).
 * @param {{kind: 'approach'|'back_off'|'turn'|'sidestep', size?: 'near'|'far'|'small'|'big', side?: 'left'|'right', distanceM?: number, yawRad?: number}} intent
 * @param {ReturnType<limits>} lim
 */
export function planStep(intent, lim) {
  const distances = { near: 0.15, far: 0.30 }
  const turns = { small: 0.4, big: 0.9 }
  let vx = 0, vy = 0, vyaw = 0, targetM = 0, targetRad = 0, speed = 0
  const clamped = []
  switch (intent.kind) {
    case 'approach': case 'back_off': {
      targetM = clamp(intent.distanceM ?? distances[intent.size ?? 'near'], 0, lim.maxDistance)
      if (intent.distanceM != null && targetM < intent.distanceM) clamped.push(`distance ${intent.distanceM} → ${targetM} m`)
      speed = SPEEDS[intent.kind === 'approach' ? 'fwd' : 'back']
      vx = intent.kind === 'approach' ? speed : -speed
      break
    }
    case 'turn': {
      targetRad = clamp(intent.yawRad ?? turns[intent.size ?? 'small'], 0, lim.maxTurnRad)
      if (intent.yawRad != null && targetRad < intent.yawRad) clamped.push(`turn ${intent.yawRad} → ${targetRad} rad`)
      const dir = intent.side === 'right' ? -1 : 1
      vyaw = dir * SPEEDS.turn
      break
    }
    case 'sidestep': {
      targetM = clamp(intent.distanceM ?? distances[intent.size ?? 'near'], 0, lim.maxDistance)
      vy = (intent.side === 'right' ? -1 : 1) * SPEEDS.side
      break
    }
    default: throw new Error(`planStep: unknown intent ${intent.kind}`)
  }
  // Soft time budget. distance/speed is exactly how long the move *should* take, which
  // leaves no room for the 10 Hz feed gaps or the ~60 ms odom push latency, and the first
  // offline run stopped on "timeout" one centimetre short of every target. The hard cap
  // (maxDurationMs) is the backstop; this is the budget the closed loop gets to confirm in.
  const plannedMs = targetM > 0 ? (targetM / speed) * 1000 : (targetRad / SPEEDS.turn) * 1000
  const durationMs = clamp(Math.round(plannedMs * 1.5 + 300), 200, lim.maxDurationMs)
  return { kind: intent.kind, vx, vy, vyaw, speed, targetM, targetRad, durationMs, plannedMs: Math.round(plannedMs), clamped }
}

/**
 * Has the odom progress reached the plan's target? Turns overshoot by ~0.1 rad in practice
 * (target 0.70 → +0.81 / −0.733, §4.3), so the target is the stop condition and the overshoot
 * is what gets reported; walking stops within a 2 cm window of the target.
 */
export function reachedTarget(prog, plan) {
  if (plan.targetRad > 0) return Math.abs(prog.yaw) >= plan.targetRad
  if (plan.targetM > 0) return Math.abs(plan.kind === 'sidestep' ? prog.lat : prog.fwd) >= plan.targetM - 0.02
  return false
}

/** ToF stop margin (§5.3 / §7.3): closer than this in front → stop before the target. */
export function tofBlocks(summary, { stopMarginMm = 250 } = {}) {
  return summary?.ok === true && summary.center_mm != null && summary.center_mm < stopMarginMm
}

/** Battery bands from config, falling back to the defaults when unset. Config names the
 *  thresholds `battery.fullV/enoughV/haltV`; the defaults table names them without the V. */
export function bandsFrom(cfg) {
  const pick = (k) => { const v = Number(cfg[`battery.${k}V`]); return Number.isFinite(v) && v > 0 ? v : DEFAULT_BANDS[k] }
  return { full: pick('full'), enough: pick('enough'), halt: pick('halt') }
}
