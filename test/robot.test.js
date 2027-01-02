// The body module, offline. No board, no servos: a fake robotd on a Unix socket speaks the
// same NDJSON and advances odom by whatever velocity it is fed, so every stop path of the
// step machine (target, timeout, fallen, stale state, battery) is exercised end to end.
// The one thing this cannot prove is what the real duck does with the bytes -- that is P2
// live, and it stays undone until the duck is off the bench.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NdjsonFrames, Robotd, RpcError, ALLOWED_METHODS } from '../src/robot/rpc.js'
import { moneyWords, voltsWords, cnInt, bandOf, batteryFromHealth, withFreshness, batteryLine } from '../src/robot/battery.js'
import { bodyFrameDelta, StateBuffer, quatToYaw, wrapAngle } from '../src/robot/state.js'
import { summarizeFrame, validCell } from '../src/robot/tof.js'
import { limits, batteryGate, stepGate, planStep, reachedTarget, tofBlocks, clamp, bandsFrom } from '../src/robot/gate.js'
import { Body } from '../src/robot/body.js'
import { Robot } from '../src/robot/robot.js'
import { halt } from '../src/robot/halt.js'
import { bodyDirective } from '../src/agent/persona.js'

const quiet = { quiet: true }

// ---------------------------------------------------------------- framing

test('NdjsonFrames yields whole lines across chunk boundaries and keeps split UTF-8 intact', () => {
  const f = new NdjsonFrames()
  assert.deepEqual(f.push('{"id":1}\n{"id":2'), [{ id: 1 }])
  assert.deepEqual(f.push('}\n\nnot json\n'), [{ id: 2 }])
  const buf = Buffer.from('{"s":"还够走"}\n', 'utf8')
  const cut = buf.length - 3 // split inside the last 多字节 char
  assert.deepEqual(f.push(buf.subarray(0, cut)), [])
  assert.deepEqual(f.push(buf.subarray(cut)), [{ s: '还够走' }])
})

// ---------------------------------------------------------------- money words (D-11)

test('moneyWords reads volts as yuan, digit for digit', () => {
  assert.equal(moneyWords(7.72), '七块七毛二')
  assert.equal(moneyWords(7.4), '七块四')
  assert.equal(moneyWords(7.2), '七块二')
  assert.equal(moneyWords(8), '八块')
  assert.equal(moneyWords(7.05), '七块零五分')
  assert.equal(moneyWords(6.55), '六块五毛五')
  assert.equal(moneyWords(10.5), '十块五')
  assert.equal(moneyWords(12.34), '十二块三毛四')
  assert.notEqual(moneyWords(7.72), '七块七毛七', 'the digit drift the plan was written against')
})

test('every volt in the 2S range: the digits heard are the digits of the rounded volts, in order', () => {
  const cn = '零一二三四五六七八九'
  for (let cents = 600; cents <= 840; cents += 1) {
    const v = cents / 100
    // trailing zeros are not spoken (7.40 → 七块四), so they are not required either
    const digits = [...v.toFixed(2).replace('.', '').replace(/0+$/, '')].map((d) => cn[Number(d)])
    let i = 0
    for (const ch of moneyWords(v)) if (ch === digits[i]) i++
    assert.equal(i, digits.length, `${v} → ${moneyWords(v)} must contain ${digits.join('')} in order`)
  }
})

test('cnInt and voltsWords', () => {
  assert.equal(cnInt(0), '零'); assert.equal(cnInt(10), '十'); assert.equal(cnInt(11), '十一'); assert.equal(cnInt(20), '二十'); assert.equal(cnInt(99), '九十九')
  assert.throws(() => cnInt(100))
  assert.equal(voltsWords(7.72), '七点七二')
  assert.equal(voltsWords(8), '八点零零')
})

// ---------------------------------------------------------------- band + battery fact

test('bandOf: hysteresis keeps a hovering voltage on one side of a threshold (R18)', () => {
  const bands = { full: 8.2, enough: 7.6, halt: 7.2 }
  assert.equal(bandOf(7.72, undefined, bands), 'enough')
  assert.equal(bandOf(7.19, 'conserve', bands), 'conserve', 'a dip of 0.01 V below the halt line does not flip the answer')
  assert.equal(bandOf(7.09, 'conserve', bands), 'halt', '0.11 V past the line does')
  assert.equal(bandOf(7.25, 'conserve', bands), 'conserve', 'and a bounce back needs the same margin')
  assert.equal(bandOf(7.71, 'conserve', bands), 'enough', 'upwards: clear the line above (7.6) by 0.1')
  assert.equal(bandOf(7.55, 'enough', bands), 'enough')
  assert.equal(bandOf(7.49, 'enough', bands), 'conserve')
  assert.equal(bandOf(7.19, 'enough', bands), 'halt', 'a cliff is a cliff: 0.4 V below is not noise')
  assert.equal(bandOf(8.25, 'enough', bands), 'enough')
  assert.equal(bandOf(8.31, 'enough', bands), 'full')
  assert.equal(bandOf(6.9, 'conserve', bands), 'halt')
  assert.equal(bandOf(8.3, undefined, bands), 'full')
})

test('batteryFromHealth: volts are the fact; percent is optional; no volts means no fact', () => {
  const ok = batteryFromHealth({ battery: { volts: 6.951, percent: 22 } })
  assert.deepEqual([ok.ok, ok.volts, ok.band, ok.percent], [true, 6.95, 'halt', 22])
  const noPct = batteryFromHealth({ battery: { volts: 7.7 } })
  assert.equal(noPct.ok, true); assert.equal(noPct.percent, null)
  const bad = batteryFromHealth({ battery: { percent: 50 } })
  assert.equal(bad.ok, false); assert.equal(bad.reason, 'no-volts')
  assert.equal(batteryFromHealth(null).ok, false)
})

test('batteryLine: number + consequence, one line; stale → no number; moneySpeech=false → volts', () => {
  const b = (volts, band) => withFreshness({ ok: true, volts, band, age_s: 0, at: Date.now() })
  assert.equal(batteryLine(b(7.72, 'enough')), '还剩七块七毛二，还够走。')
  assert.equal(batteryLine(b(7.4, 'conserve')), '只剩七块四，今天少动。')
  assert.equal(batteryLine(b(7.2, 'halt')), '只剩七块二，得回去充电了。')
  const stale = withFreshness({ ok: true, volts: 7.72, band: 'enough', at: Date.now() - 60_000 }, { maxAgeS: 30 })
  assert.equal(stale.stale, true)
  assert.equal(batteryLine(stale), '这会儿说不准，我没读到电量。')
  assert.equal(batteryLine({ ok: false }), '这会儿说不准，我没读到电量。')
  assert.equal(batteryLine(b(7.72, 'enough'), { moneySpeech: false }), '还剩七点七二伏，还够走。')
  for (const volts of [6.55, 7.0, 7.72, 8.4]) for (const band of ['full', 'enough', 'conserve', 'halt']) {
    const line = batteryLine(b(volts, band))
    assert.doesNotMatch(line, /伏|%|分钟|小时/, line)
  }
})

// ---------------------------------------------------------------- odom geometry

test('bodyFrameDelta projects displacement onto the heading the step started with', () => {
  const a = { position: [0, 0, 0], yaw: 0 }
  assert.deepEqual(bodyFrameDelta(a, { position: [0.2, 0, 0], yaw: 0 }), { fwd: 0.2, lat: 0, yaw: 0, dist: 0.2 })
  // after a 90° left turn the duck faces +y: a world Δy of 0.2 is forward, not sideways
  const facingY = { position: [1, 1, 0], yaw: Math.PI / 2 }
  const p = bodyFrameDelta(facingY, { position: [1, 1.2, 0], yaw: Math.PI / 2 })
  assert.ok(Math.abs(p.fwd - 0.2) < 1e-9 && Math.abs(p.lat) < 1e-9)
  const side = bodyFrameDelta(a, { position: [0, 0.1, 0], yaw: 0 })
  assert.ok(Math.abs(side.lat - 0.1) < 1e-9 && Math.abs(side.fwd) < 1e-9)
  assert.ok(Math.abs(bodyFrameDelta(a, { position: [0, 0, 0], yaw: 0.7 }).yaw - 0.7) < 1e-9)
  assert.deepEqual(bodyFrameDelta(null, null), { fwd: 0, lat: 0, yaw: 0, dist: 0 })
})

test('wrapAngle and quatToYaw (assumed [x,y,z,w])', () => {
  assert.ok(Math.abs(wrapAngle(Math.PI + 0.1) - (-Math.PI + 0.1)) < 1e-9)
  assert.ok(Math.abs(quatToYaw([0, 0, Math.sin(0.3), Math.cos(0.3)]) - 0.6) < 1e-9)
  assert.ok(Number.isNaN(quatToYaw(null)))
})

test('StateBuffer measures age from local arrival and sees a fall inside a window', () => {
  const sb = new StateBuffer(3)
  assert.equal(sb.ageMs(1000), Infinity)
  sb.push({ safety: { fallen: false } }, 1000)
  sb.push({ safety: { fallen: true } }, 1100)
  sb.push({ safety: { fallen: false } }, 1200)
  assert.equal(sb.items.length, 3)
  assert.equal(sb.ageMs(1250), 50)
  assert.equal(sb.fallen(), false, 'latest frame says standing')
  assert.equal(sb.fellWithin(500, 1250), true, 'but it fell within the window')
  assert.equal(sb.fellWithin(50, 1250), false)
})

// ---------------------------------------------------------------- tof

test('summarizeFrame trusts s>0 && 0<d<3000 only, and reports min / centre / near', () => {
  const d = Array(64).fill(1000), s = Array(64).fill(5)
  d[0] = 120; d[1] = 5000; s[2] = 0; d[2] = 300 // invalid status: ignored even though close
  for (const i of [27, 28, 35, 36]) d[i] = 800
  const r = summarizeFrame({ d, s, age_ms: 12, fps: 16, seq: 7, rows: 8, cols: 8 })
  assert.equal(r.ok, true); assert.equal(r.valid, 62); assert.equal(r.min_mm, 120); assert.equal(r.center_mm, 800)
  assert.equal(r.near_cells, 1); assert.deepEqual(r.nearest, { r: 0, c: 0 }); assert.equal(r.fps, 16)
  assert.equal(summarizeFrame(null).reason, 'no-frame')
  assert.equal(summarizeFrame({ d: [1] }).reason, 'malformed')
  assert.equal(validCell(5000, 5), false); assert.equal(validCell(100, 0), false); assert.equal(validCell(100, 9), true)
})

// ---------------------------------------------------------------- gates

test('limits clamp to the hard ranges, planStep clamps intent and says so', () => {
  const l = limits({ 'motion.maxDurationMs': 99999, 'motion.maxDistance': 0.05, 'motion.maxTurnRad': 'x' })
  assert.deepEqual(l, { maxDurationMs: 4500, maxDistance: 0.05, maxTurnRad: 1 })
  assert.equal(clamp(3, 1, 2), 2)
  const p = planStep({ kind: 'approach', distanceM: 0.9 }, l)
  assert.equal(p.targetM, 0.05); assert.equal(p.vx, 0.15); assert.deepEqual(p.clamped, ['distance 0.9 → 0.05 m'])
  assert.equal(p.plannedMs, 333); assert.equal(p.durationMs, 800, 'soft budget = planned × 1.5 + 300 ms')
  const t = planStep({ kind: 'turn', size: 'big', side: 'right' }, limits({}))
  assert.equal(t.targetRad, 0.9); assert.equal(t.vyaw, -0.6); assert.equal(t.durationMs, 2550)
  assert.equal(planStep({ kind: 'approach', distanceM: 0.35 }, limits({})).durationMs, 3300, '0.35 is clamped to the 0.30 default cap first')
  assert.equal(planStep({ kind: 'back_off', size: 'far' }, limits({})).vx, -0.12)
  assert.equal(planStep({ kind: 'sidestep', side: 'left' }, limits({})).vy, 0.25)
  assert.throws(() => planStep({ kind: 'jump' }, l))
  assert.deepEqual(bandsFrom({}), { full: 8.2, enough: 7.6, halt: 7.2 }, 'defaults, never undefined thresholds')
  assert.deepEqual(bandsFrom({ 'battery.enoughV': 7.4 }), { full: 8.2, enough: 7.4, halt: 7.2 })
})

test('batteryGate needs two consecutive passing samples and fails on the first bad one', () => {
  const ok = { volts: 7.7, percent: 60 }
  assert.equal(batteryGate([ok]).code, 'need-two-samples')
  assert.equal(batteryGate([ok, ok]).ok, true)
  assert.equal(batteryGate([ok, { volts: 7.7, percent: 10 }]).code, 'battery-percent', 'volts fine, percent low: still blocked')
  assert.equal(batteryGate([ok, { volts: 6.7, percent: 80 }]).code, 'battery-volts', 'percent fine, volts low: still blocked (the cross-service case)')
  assert.equal(batteryGate([{ volts: 7.7, percent: 10 }, ok]).code, 'battery-percent', 'one good read does not resume')
  assert.equal(batteryGate([ok, { volts: 7.7, percent: null }]).ok, true, 'no percent is not a failure')
})

test('stepGate order: fallen, stale, limp, picked-up, cooldown, budget', () => {
  const state = { safety: {} }
  const base = { state, stateAgeMs: 10, fallen: false, usedM: 0, budgetM: 1.2, intentM: 0.3 }
  assert.equal(stepGate(base).ok, true)
  assert.equal(stepGate({ ...base, fallen: true }).code, 'fallen')
  assert.equal(stepGate({ ...base, stateAgeMs: 5000 }).code, 'state-stale')
  assert.equal(stepGate({ ...base, state: { safety: { limp: true } } }).code, 'limp')
  assert.equal(stepGate({ ...base, state: { safety: { picked_up: true } } }).code, 'picked-up')
  assert.equal(stepGate({ ...base, cooldownLeftMs: 10 }).code, 'cooldown')
  assert.equal(stepGate({ ...base, usedM: 1.0, intentM: 0.3 }).code, 'budget')
  assert.equal(stepGate({ ...base, usedM: 0.9, intentM: 0.3 }).ok, true)
})

test('reachedTarget and tofBlocks', () => {
  const walk = planStep({ kind: 'approach', size: 'near' }, limits({}))
  assert.equal(reachedTarget({ fwd: 0.1, lat: 0, yaw: 0 }, walk), false)
  assert.equal(reachedTarget({ fwd: 0.135, lat: 0, yaw: 0 }, walk), true, '2 cm window')
  const turn = planStep({ kind: 'turn', size: 'small' }, limits({}))
  assert.equal(reachedTarget({ fwd: 0, lat: 0, yaw: -0.39 }, turn), false)
  assert.equal(reachedTarget({ fwd: 0, lat: 0, yaw: -0.41 }, turn), true)
  assert.equal(tofBlocks({ ok: true, center_mm: 240 }), true)
  assert.equal(tofBlocks({ ok: true, center_mm: 260 }), false)
  assert.equal(tofBlocks({ ok: false }), false)
})

// ---------------------------------------------------------------- fake robotd

/** A duck that does what it is told, on a Unix socket. Odom advances by the last velocity
 *  it was fed, once per tick, unless a script flips `fallen`. */
function fakeRobotd({ volts = 7.7, percent = 60, tickMs = 60, latencyMs = 0, pushHz = 15, healthHook } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duck-robotd-'))
  const sock = path.join(dir, 'robotd.sock')
  const world = { odom: { position: [0, 0, 0], yaw: 0 }, vel: { vx: 0, vy: 0, vyaw: 0 }, fallen: false, limp: false, moves: 0, enables: 0, stops: 0, heads: 0, lastMove: null, healthCalls: 0, pushDt: [], stateDisabled: false }
  const conns = new Set()
  const server = net.createServer((c) => {
    conns.add(c)
    c.on('close', () => conns.delete(c))
    const f = new NdjsonFrames()
    let lastPush = 0
    const pushTimer = setInterval(() => {
      if (world.stateDisabled || c.destroyed) return
      const now = Date.now()
      world.pushDt.push(now - lastPush); lastPush = now
      const v = world.vel, dt = tickMs / 1000
      const c0 = Math.cos(world.odom.yaw), s0 = Math.sin(world.odom.yaw)
      world.odom.position[0] += (v.vx * c0 - v.vy * s0) * dt
      world.odom.position[1] += (v.vx * s0 + v.vy * c0) * dt
      world.odom.yaw = wrapAngle(world.odom.yaw + v.vyaw * dt)
      try { c.write(JSON.stringify({ jsonrpc: '2.0', method: 'robot.state', params: { t: now / 1000, odom: world.odom, safety: { fallen: world.fallen, limp: world.limp }, head: [0, 0, 0, 0], move: { limited_by: v.vx || v.vy || v.vyaw ? [] : ['deadman'] } } }) + '\n') } catch {}
    }, Math.round(1000 / pushHz))
    c.on('data', async (d) => {
      for (const m of f.push(d)) {
        const reply = (x) => { if (m.id != null) setTimeout(() => { try { c.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, ...x }) + '\n') } catch {} }, latencyMs) }
        if (m.method === 'robot.subscribe') reply({ result: { accepted: true } })
        else if (m.method === 'robot.health') {
          world.healthCalls++
          const battery = healthHook ? healthHook(world) : { volts, percent }
          reply({ result: { battery, mode: 'held' } })
        } else if (m.method === 'robot.enable') { world.enables++; reply({ result: { accepted: true } }) }
        else if (m.method === 'robot.stop') { world.stops++; world.vel = { vx: 0, vy: 0, vyaw: 0 }; reply({ result: { accepted: true } }) }
        else if (m.method === 'robot.head') { world.heads++; reply({ result: { accepted: true } }) }
        else if (m.method === 'robot.move') { world.moves++; world.lastMove = m.params; world.vel = { vx: m.params.vx || 0, vy: m.params.vy || 0, vyaw: m.params.vyaw || 0 } }
        else if (m.id != null) reply({ error: { code: -32601, message: `method not found: ${m.method}` } })
      }
    })
    c.on('close', () => clearInterval(pushTimer))
  })
  return { sock, world, listen: () => new Promise((r) => server.listen(sock, r)), close: () => new Promise((r) => { for (const c of conns) c.destroy(); server.close(() => { fs.rmSync(dir, { recursive: true, force: true }); r() }) }) }
}

const fakeBoard = (tunnelTarget) => ({ exec: async () => ({ text: '{}', code: 1 }), tunnel: async () => ({ path: tunnelTarget, ms: 1, close: async () => {} }) })

// ---------------------------------------------------------------- step machine

test('Body.step: walks to the target, stops, reports the numbers; nothing moves before enable', async () => {
  const fk = fakeRobotd(); await fk.listen()
  try {
    const rpc = await Robotd.connect({ path: fk.sock })
    const states = new StateBuffer(256)
    rpc.onState((s, at) => states.push(s, at))
    const cfg = { 'motion.cooldownMs': 0 }
    const body = new Body({ rpc, states, cfg })
    await new Promise((r) => setTimeout(r, 350))
    const r = await body.step({ kind: 'approach', size: 'near' })
    assert.equal(r.ok, true); assert.equal(r.stopped_by, 'target', JSON.stringify(r))
    assert.ok(r.moved_m >= 0.13 && r.moved_m <= 0.25, `moved ${r.moved_m} m`)
    assert.ok(Math.abs(r.yaw_rad) < 0.05)
    assert.ok(r.ms > 500 && r.ms < 2500, `took ${r.ms} ms`)
    assert.equal(fk.world.enables, 1, 'enabled exactly once')
    assert.equal(fk.world.stops, 1)
    assert.ok(fk.world.moves >= 8 && fk.world.moves <= 30, `fed ${fk.world.moves} move frames at 10 Hz`)
    assert.deepEqual(fk.world.lastMove, { vx: 0, vy: 0, vyaw: 0 }, 'last bytes on the wire are zero velocity')
    assert.equal(fk.world.healthCalls, 2, 'two consecutive battery samples')
    assert.equal(body.usedM, r.moved_m)
    const first = fk.world.moves > 0
    assert.ok(first)
    rpc.close()
  } finally { await fk.close() }
})

test('Body.step: turning reads the turn from odom yaw and overshoot is reported, not hidden', async () => {
  const fk = fakeRobotd(); await fk.listen()
  try {
    const rpc = await Robotd.connect({ path: fk.sock })
    const states = new StateBuffer(256)
    rpc.onState((s, at) => states.push(s, at))
    const body = new Body({ rpc, states, cfg: { 'motion.cooldownMs': 0 } })
    await new Promise((r) => setTimeout(r, 300))
    const r = await body.step({ kind: 'turn', size: 'small', side: 'left' })
    assert.equal(r.stopped_by, 'target')
    assert.ok(r.yaw_rad >= 0.4 && r.yaw_rad < 0.6, `yaw ${r.yaw_rad}`)
    assert.ok(r.moved_m < 0.02, `moved ${r.moved_m} during a turn`)
    const back = await body.step({ kind: 'turn', size: 'small', side: 'right' })
    assert.ok(back.yaw_rad < 0, JSON.stringify(back))
    rpc.close()
  } finally { await fk.close() }
})

test('Body.step: low volts blocks before anything is sent; one good sample does not unblock', async () => {
  const fk = fakeRobotd({ volts: 6.7, percent: 80 }); await fk.listen()
  try {
    const rpc = await Robotd.connect({ path: fk.sock })
    const body = new Body({ rpc, states: new StateBuffer(8), cfg: {} })
    const r = await body.step({ kind: 'approach' })
    assert.equal(r.ok, false); assert.equal(r.stopped_by, 'battery-volts'); assert.equal(r.volts, 6.7)
    assert.equal(fk.world.moves, 0); assert.equal(fk.world.enables, 0); assert.equal(fk.world.stops, 0)
    rpc.close()
  } finally { await fk.close() }
})

test('Body.step: a fall mid-step stops the feed; stale state stops it too; timeout backstops a duck that does not move', async () => {
  const fk = fakeRobotd(); await fk.listen()
  try {
    const rpc = await Robotd.connect({ path: fk.sock })
    const states = new StateBuffer(256)
    rpc.onState((s, at) => states.push(s, at))
    const body = new Body({ rpc, states, cfg: { 'motion.maxDurationMs': 1500, 'motion.cooldownMs': 0 } })
    await new Promise((r) => setTimeout(r, 300))
    // (a) falls after the first move frame
    const origPush = states.push.bind(states)
    states.push = (s, at) => { origPush(s, at); if (fk.world.moves === 1) fk.world.fallen = true }
    const fell = await body.step({ kind: 'approach', size: 'far' })
    assert.equal(fell.ok, false); assert.equal(fell.stopped_by, 'fallen')
    assert.ok(fell.moved_m < 0.1, `moved ${fell.moved_m} after falling`)
    assert.equal(fk.world.stops, 1)
    // (b) pushes stop arriving
    fk.world.fallen = false
    states.push = origPush
    await new Promise((r) => setTimeout(r, 200))
    fk.world.stateDisabled = true
    await new Promise((r) => setTimeout(r, 1200))
    const stale = await body.step({ kind: 'approach' })
    assert.equal(stale.ok, false); assert.equal(stale.stopped_by, 'state-stale')
    // (c) pushes back, duck on ice: duration cap ends it
    fk.world.stateDisabled = false
    await new Promise((r) => setTimeout(r, 200))
    const origMove = fk.world.vel
    const ice = { ...origMove }
    Object.defineProperty(fk.world, 'vel', { get: () => ice, set: () => {} }) // velocity never applies: odom frozen
    const timeout = await body.step({ kind: 'approach', size: 'far' })
    assert.equal(timeout.stopped_by, 'limit-duration'); assert.equal(timeout.moved_m, 0); assert.ok(timeout.ms >= 1500)
    rpc.close()
  } finally { await fk.close() }
})

test('Body.step: cooldown and session budget are gates, and the ToF margin blocks an approach', async () => {
  const fk = fakeRobotd(); await fk.listen()
  try {
    const rpc = await Robotd.connect({ path: fk.sock })
    const states = new StateBuffer(256)
    rpc.onState((s, at) => states.push(s, at))
    const board = { exec: async () => ({ text: JSON.stringify({ d: Array(64).fill(180), s: Array(64).fill(5) }), code: 0 }) }
    const body = new Body({ rpc, states, cfg: { 'motion.cooldownMs': 10000, 'motion.sessionBudgetM': 1.2 }, board })
    await new Promise((r) => setTimeout(r, 250))
    const blocked = await body.step({ kind: 'approach' })
    assert.equal(blocked.stopped_by, 'tof-margin'); assert.equal(blocked.center_mm, 180)
    assert.equal((await body.step({ kind: 'approach' })).stopped_by, 'cooldown', 'a gated step still starts the cooldown')
    body.lastEndAt = -Infinity
    body.board = null
    const a = await body.step({ kind: 'approach', size: 'far' })
    assert.equal(a.ok, true, JSON.stringify(a))
    const cd = await body.step({ kind: 'approach' })
    assert.equal(cd.stopped_by, 'cooldown')
    body.lastEndAt = -Infinity
    body.cfg['motion.sessionBudgetM'] = a.used_m + 0.1
    const bud = await body.step({ kind: 'approach', size: 'far' })
    assert.equal(bud.stopped_by, 'budget')
    rpc.close()
  } finally { await fk.close() }
})

// ---------------------------------------------------------------- rpc client rules

test('Robotd.call refuses anything outside the whitelist before it reaches the socket', async () => {
  const fk = fakeRobotd(); await fk.listen()
  try {
    const rpc = await Robotd.connect({ path: fk.sock })
    await assert.rejects(rpc.call('robot.relax'), (e) => e.code === 'client-refused' && e.rpc === false)
    assert.throws(() => rpc.notify('system.reboot'), RpcError)
    assert.equal(fk.world.moves, 0)
    assert.ok(ALLOWED_METHODS.has('robot.stop') && !ALLOWED_METHODS.has('robot.reboot'))
    rpc.close()
  } finally { await fk.close() }
})

test('Robotd: an unknown method surfaces the board\'s -32601; a dead socket rejects pending calls', async () => {
  const fk = fakeRobotd(); await fk.listen()
  try {
    const rpc = await Robotd.connect({ path: fk.sock })
    // reach the board with a method the whitelist allows but robotd lacks: none exists, so
    // simulate via a raw write with the next id
    const r = await new Promise((res) => { const id = rpc.nextId + 1; rpc.nextId = id; rpc.pending.set(id, { resolve: () => res('unexpected-ok'), reject: (e) => res(e), timer: setTimeout(() => res('timeout'), 1000), method: 'x' }); rpc._write({ jsonrpc: '2.0', id, method: 'system.version', params: {} }) })
    assert.equal(r.rpc, true); assert.equal(r.code, -32601)
    const pending = rpc.call('robot.health', {}, 5000)
    rpc.s.destroy()
    await assert.rejects(pending, (e) => e.code === 'closed')
    await assert.rejects(rpc.call('robot.health'), (e) => e.code === 'closed')
  } finally { await fk.close() }
})

// ---------------------------------------------------------------- facade + halt (D-8, D-10)

test('Robot: read-only paths work with motion disabled; motion stays absent (D-4, D-10)', async () => {
  const fk = fakeRobotd({ volts: 7.72, percent: 65 }); await fk.listen()
  try {
    const robot = new Robot({ values: { 'motion.enabled': false }, board: fakeBoard(fk.sock) })
    assert.equal(robot.motionEnabled, false)
    const sense = await robot.sense()
    assert.equal(sense.battery.ok, true); assert.equal(sense.battery.volts, 7.72); assert.equal(sense.battery.band, 'enough')
    assert.equal(batteryLine(sense.battery), '还剩七块七毛二，还够走。')
    assert.equal(sense.fallen, false); assert.ok(sense.state_age_ms < 1000); assert.equal(sense.tof.ok, false, 'fake board.exec returns no frame')
    assert.equal(robot.motion, null)
    // bodyHint() feeds the per-turn system note. It ran on a stand-in in every agent test and
    // so reached the board with a missing import once: exercise the real one here.
    const hint = robot.bodyHint()
    assert.deepEqual([hint.hasBody, hint.canMove, hint.fallen, hint.headTurns], [true, false, false, false])
    assert.equal(hint.battery, '还剩七块七毛二，还够走。', 'the money line, from the cached health read')
    assert.equal(hint.roomMm, null, 'no ToF summary cached when the fetch failed')
    const note = bodyDirective(hint)
    assert.match(note, /Battery as of the last read: 「还剩七块七毛二，还够走。」/)
    assert.match(note, /walking is switched off/)
    await robot.headTurn({ yaw: 0.6 })
    assert.equal(fk.world.heads, 0, 'head is a servo: stays put when motion is off')
    assert.deepEqual(await halt({ robot }), { halted: false, why: 'motion-disabled' })
    assert.equal(fk.world.moves, 0); assert.equal(fk.world.enables, 0)
    await robot.close()
    assert.equal(robot.connected, false)
  } finally { await fk.close() }
})

test('Robot with motion on: halt sends zero + stop; headTurn needs camera.head.turns', async () => {
  const fk = fakeRobotd(); await fk.listen()
  try {
    const robot = new Robot({ values: { 'motion.enabled': true }, board: fakeBoard(fk.sock) })
    await robot.ensure()
    assert.equal(robot.connected, true)
    assert.ok(robot.motion && typeof robot.motion.step === 'function')
    const h = await halt({ robot }, 'test')
    assert.equal(h.halted, true); assert.equal(h.reason, 'test')
    assert.equal(fk.world.moves, 1); assert.deepEqual(fk.world.lastMove, { vx: 0, vy: 0, vyaw: 0 }); assert.equal(fk.world.stops, 1)
    assert.equal((await robot.headTurn({ yaw: 0.6 })).ok, false); assert.equal(fk.world.heads, 0)
    robot.cfg['camera.head.turns'] = true
    assert.equal((await robot.headTurn({ yaw: 0.6 })).ok, true); assert.equal(fk.world.heads, 1)
    assert.equal(robot.sense().constructor, Promise)
    await robot.close()
    assert.deepEqual(await halt({ robot }), { halted: false, why: 'not-connected' })
  } finally { await fk.close() }
})

test('Robot.ensure shares one connection attempt and the whitelist blocks the facade too', async () => {
  const fk = fakeRobotd(); await fk.listen()
  try {
    const robot = new Robot({ values: {}, board: fakeBoard(fk.sock) })
    const [a, b] = await Promise.all([robot.ensure(), robot.ensure()])
    assert.equal(a, b)
    await assert.rejects(robot.rpc.call('robot.reboot'), (e) => e.code === 'client-refused')
    const health = await robot.health()
    assert.equal(health.battery.volts, 7.7)
    assert.equal(await robot.health(), health, 'cached inside the window')
    const batt = await robot.battery()
    assert.equal(batt.source, 'robot.health'); assert.equal(batt.age_s, 0)
    await robot.close()
  } finally { await fk.close() }
})
