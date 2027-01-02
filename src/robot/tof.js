/**
 * ToF: the 8x8 depth matrix on the duck's head, from the board's tofd service.
 *
 * Measured (P0, 2027-01-06): `GET 127.0.0.1:6091/frame` → `{ok, connected, age_ms, rows: 8,
 * cols: 8, hz: 15, fps: 16, seq, at_us, d: [64], s: [64]}`, about 16 fps; `/health` →
 * `{sock: "/run/tofd/tof.sock"}`. `6092/frame`, `6091/api/tof8x8` and `6095/jpg` are 404 --
 * do not retry them. The depth is NOT in the robot.state push: `state.frames.tof` is only
 * the sensor pose (pos + quat), so this is the one reading that still costs an ssh exec
 * (~55-65 ms on a reused connection). It is a read-only fetch and needs no servo power.
 *
 * The sensor is mounted on the head and faces forward: it proves forward motion, never
 * side-slip (its reading changes with head pitch even when the body is still). The body-frame
 * odom projection is the side-slip judge; this is the "what is in front of me" judge.
 */

/** Cells with this status or distance range are trusted (BOARD-MOTION-API §5.1). */
export function validCell(d, s) { return s > 0 && d > 0 && d < 3000 }

/**
 * Summarise one frame.
 * @param {any} frame parsed /frame body
 * @param {{nearMm?: number, now?: number}} [o]  `nearMm`: cells closer than this count as near
 */
export function summarizeFrame(frame, { nearMm = 200, now = Date.now() } = {}) {
  const d = frame?.d, s = frame?.s
  if (!Array.isArray(d) || !Array.isArray(s) || d.length !== s.length || d.length === 0) {
    return { ok: false, reason: frame ? 'malformed' : 'no-frame', at: now }
  }
  const cols = Number(frame.cols) || 8
  const rows = Number(frame.rows) || Math.round(d.length / cols)
  let min = Infinity, valid = 0, near = 0, minIdx = -1
  const center = []
  const r0 = Math.floor(rows / 2) - 1, c0 = Math.floor(cols / 2) - 1
  for (let i = 0; i < d.length; i++) {
    if (!validCell(d[i], s[i])) continue
    valid++
    if (d[i] < min) { min = d[i]; minIdx = i }
    if (d[i] < nearMm) near++
    const r = Math.floor(i / cols), c = i % cols
    if (r >= r0 && r <= r0 + 1 && c >= c0 && c <= c0 + 1) center.push(d[i])
  }
  const centerMean = center.length ? Math.round(center.reduce((a, b) => a + b, 0) / center.length) : null
  return {
    ok: valid > 0,
    at: now,
    age_ms: Number.isFinite(frame.age_ms) ? frame.age_ms : null,
    fps: Number.isFinite(frame.fps) ? frame.fps : null,
    seq: frame.seq ?? null,
    connected: frame.connected !== false,
    rows, cols, valid, total: d.length,
    min_mm: valid ? min : null,
    nearest: minIdx >= 0 ? { r: Math.floor(minIdx / cols), c: minIdx % cols } : null,
    center_mm: centerMean,
    near_cells: near,
  }
}

/**
 * Fetch one frame through the board. Read-only.
 * @param {{board: {exec(cmd: string, opts?: any): Promise<{text: string, code: number, ms: number}>}, port?: number, timeoutMs?: number, now?: () => number}} o
 */
export async function readTof({ board, port = 6091, timeoutMs = 4000, now = Date.now }) {
  const r = await board.exec(`curl -s -m 2 http://127.0.0.1:${port}/frame`, { timeoutMs })
  if (r.code !== 0) return { ok: false, reason: `curl exit ${r.code}`, ms: r.ms, at: now() }
  let frame
  try { frame = JSON.parse(r.text) } catch { return { ok: false, reason: 'not-json', ms: r.ms, at: now() } }
  return { ...summarizeFrame(frame, { now: now() }), ms: r.ms }
}
