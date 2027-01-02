/**
 * Readers over the robot.state push stream: odom geometry and a small ring buffer.
 *
 * Two measured traps are baked in:
 *
 *  1. World frame vs body frame. `odom.position` is world-frame; after a turn, a step that
 *     was purely forward shows up as a diagonal in dx/dy. The first side-step test read
 *     `hypot(dx, dy)` on a world frame that had rotated and concluded "not supported"
 *     (ops-log/06 #127). Progress is therefore always the projection of the displacement
 *     onto the heading the duck had when the step started; world `hypot` is reported next to
 *     it as the second number, never instead of it.
 *
 *  2. Clocks. `state.t` / `t_ns` come from the board; using them for "how old is this frame"
 *     mixes two clocks with an unknown offset. Age is measured from local arrival time.
 *
 * `state.head` order (BOARD-MOTION-API §4.5, read back from the board): index 1 is
 * head_pitch (negative = up), index 2 is head_yaw (positive = left).
 */
export function wrapAngle(a) {
  let r = a
  while (r > Math.PI) r -= 2 * Math.PI
  while (r < -Math.PI) r += 2 * Math.PI
  return r
}

/**
 * Yaw of a quaternion in [x, y, z, w] order. ASSUMPTION: robotd uses the ROS convention; the
 * only cross-check so far is head_imu Δyaw ≈ commanded ±0.6 rad (BOARD-MOTION-API §4.5),
 * which does not distinguish w-first from w-last. Decision code uses `odom.yaw` and
 * `state.head[2]`; this is for the independent second source only.
 * @param {number[]} q
 */
export function quatToYaw(q) {
  if (!Array.isArray(q) || q.length < 4) return NaN
  const [x, y, z, w] = q
  return Math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z))
}

/**
 * Progress of odom `b` relative to odom `a`, expressed in the body frame of `a`.
 * @param {{position: number[], yaw: number}} a
 * @param {{position: number[], yaw: number}} b
 * @returns {{fwd: number, lat: number, yaw: number, dist: number}}  metres / radians
 */
export function bodyFrameDelta(a, b) {
  if (!a || !b || !Array.isArray(a.position) || !Array.isArray(b.position)) return { fwd: 0, lat: 0, yaw: 0, dist: 0 }
  const dx = b.position[0] - a.position[0]
  const dy = b.position[1] - a.position[1]
  const c = Math.cos(a.yaw), s = Math.sin(a.yaw)
  return { fwd: dx * c + dy * s, lat: -dx * s + dy * c, yaw: wrapAngle(b.yaw - a.yaw), dist: Math.hypot(dx, dy) }
}

/** @param {any} s one robot.state params object */
export function headAngles(s) {
  const h = Array.isArray(s?.head) ? s.head : []
  return { yaw: Number.isFinite(h[2]) ? h[2] : null, pitch: Number.isFinite(h[1]) ? h[1] : null }
}

export class StateBuffer {
  /** @param {number} max entries kept */
  constructor(max = 64) {
    this.max = max
    /** @type {{at: number, state: any}[]} */
    this.items = []
  }

  /** @param {any} state @param {number} [at] local arrival time (ms) */
  push(state, at = Date.now()) {
    this.items.push({ at, state })
    if (this.items.length > this.max) this.items.splice(0, this.items.length - this.max)
  }

  get latest() { return this.items.length ? this.items[this.items.length - 1] : null }

  /** @param {number} [now] */
  ageMs(now = Date.now()) { return this.latest ? now - this.latest.at : Infinity }

  /** @param {number} [now] */
  fresh(maxAgeMs, now = Date.now()) {
    const l = this.latest
    return l && now - l.at <= maxAgeMs ? l.state : null
  }

  fallen() { return this.latest?.state?.safety?.fallen === true }

  /** States that arrived in the window [now - windowMs, now]. */
  since(windowMs, now = Date.now()) {
    const from = now - windowMs
    return this.items.filter((i) => i.at >= from)
  }

  /** Did `safety.fallen` become true anywhere in the window? */
  fellWithin(windowMs, now = Date.now()) { return this.since(windowMs, now).some((i) => i.state?.safety?.fallen === true) }

  clear() { this.items = [] }
}
