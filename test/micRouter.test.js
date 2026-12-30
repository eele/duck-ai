import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { planSwitch, MicRouter } from '../src/listen/micRouter.js'
import { SOURCE_COMMANDS, pcmLevel } from '../src/listen/asr.js'

const BT_NODE = 'bluez_input.A0_9D_22_62_0D_DD.0'
const ONBOARD_NODE = 'alsa_input.platform-aic3104_analog.stereo-fallback'

/** s16le mono PCM at a given sine amplitude: amplitude 6000 ≈ rms 4200. */
function tone(amplitude, seconds = 1.6) {
  const n = Math.round(16000 * seconds)
  const b = Buffer.alloc(n * 2)
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(amplitude * Math.sin(i / 7)), i * 2)
  return b
}

/**
 * Mostly silence with rare spikes: what the deaf-but-connected headset actually looked like
 * (rms 150, peak 2728, voiced 0.19%). A sine cannot express it -- a sine at that peak has a
 * high rms and would be judged alive.
 */
function sparse({ peak = 2728, voicedPct = 0.19, seconds = 1.6 } = {}) {
  const n = Math.round(16000 * seconds)
  const b = Buffer.alloc(n * 2)
  const every = Math.max(2, Math.round(100 / voicedPct))
  for (let i = 0; i < n; i += every) b.writeInt16LE(peak, i * 2)
  return b
}

function fakeChild(buf) {
  const c = new EventEmitter()
  c.stdout = new EventEmitter()
  c.stderr = new EventEmitter()
  c.killed = 0
  c.kill = () => {
    c.killed++
    c.emit('close', 0)
  }
  if (buf) setImmediate(() => c.stdout.emit('data', buf))
  return c
}

/**
 * A board whose headset node appears and disappears on command, with every capture stream
 * answering whatever amplitude the test asked for. The point of the whole file is that the
 * router must read the numbers, so the numbers are the thing under test.
 */
function fakeBoard({ bt: btPresent = true, btAmplitude = 6000, btBuf = null, onboardAmplitude = 6000 } = {}) {
  const state = { bt: btPresent, streams: [], execs: [] }
  return {
    state,
    async exec(cmd) {
      state.execs.push(cmd)
      if (cmd === SOURCE_COMMANDS.bt) return state.bt ? { code: 0, text: BT_NODE + '\n' } : { code: 1, text: '' }
      return { code: 0, text: ONBOARD_NODE + '\n' }
    },
    stream(cmd) {
      const probeBt = cmd.includes(BT_NODE)
      const child = fakeChild(probeBt ? btBuf || tone(btAmplitude) : tone(onboardAmplitude))
      state.streams.push({ cmd, child })
      return child
    },
  }
}

function fakeCapture(src, kind = 'bt') {
  return {
    src,
    kind,
    stops: 0,
    starts: 0,
    async stop() {
      this.stops++
    },
    start() {
      this.starts++
    },
  }
}

function fakeKeepalive() {
  return {
    starts: 0,
    stops: 0,
    async start() {
      this.starts++
      return { ok: true, detail: '保活已起' }
    },
    async stop() {
      this.stops++
      return { ok: true }
    },
  }
}

function collector() {
  const events = []
  return {
    events,
    log: {
      info: (ev, f) => events.push(['info', ev, f]),
      warn: (ev, f) => events.push(['warn', ev, f]),
      error: (ev, f) => events.push(['error', ev, f]),
      debug: () => {},
      req: () => {},
      res: () => {},
    },
  }
}

const probeOf = (amplitude, seconds = 1.6) => pcmLevel(tone(amplitude, seconds))
const loud = { samples: 25600, seconds: 1.6, rms: 4243, peak: 6000, voicedPct: 66 }
const deaf = { samples: 25600, seconds: 1.6, rms: 150, peak: 2728, voicedPct: 0.19 }

test('the plan itself, decided with no board in the room', () => {
  const bt = { src: BT_NODE, kind: 'bt' }
  const ob = { src: ONBOARD_NODE, kind: 'onboard' }
  assert.equal(planSwitch({ current: bt, resolved: bt, probe: loud, ref: loud }).reason, 'same')
  assert.equal(planSwitch({ current: ob, resolved: { src: '', kind: '' }, probe: null, ref: loud }).reason, 'no_source_at_all')

  // Leaving a headset is never gated: nothing is being proposed, something was lost.
  const gone = planSwitch({ current: bt, resolved: ob, probe: null, ref: null })
  assert.equal(gone.action, 'switch')
  assert.equal(gone.reason, 'headset_gone')
  assert.equal(gone.probeRequired, false)

  // Arriving at a headset always is.
  assert.equal(planSwitch({ current: ob, resolved: bt, probe: null, ref: loud }).reason, 'no_audio')
  const zero = { samples: 25600, rms: 12, peak: 30, voicedPct: 0 }
  assert.equal(planSwitch({ current: ob, resolved: bt, probe: zero, ref: loud }).reason, 'digital_zero')

  // Measured 2026-12-29: the connected-but-undeafened headset (rms 150, voiced 0.19%) next to
  // the board mic (rms 1307, voiced 24.8%). This is the comparison that catches it.
  const refused = planSwitch({
    current: ob,
    resolved: bt,
    probe: { ...deaf },
    ref: { samples: 25600, rms: 1307, peak: 15975, voicedPct: 24.8 },
  })
  assert.equal(refused.action, 'refuse')
  assert.equal(refused.reason, 'deader_than_current')

  // A worn headset in a quiet room is quiet on both sides of the comparison, and must pass.
  const quietRoom = planSwitch({
    current: ob,
    resolved: bt,
    probe: { samples: 25600, rms: 900, peak: 5200, voicedPct: 3 },
    ref: { samples: 25600, rms: 1307, peak: 15975, voicedPct: 24.8 },
  })
  assert.equal(quietRoom.action, 'switch', 'a headset that is merely quieter than a hissy board mic still gets used')

  // With nothing to compare against, only the hard floors apply.
  assert.equal(planSwitch({ current: ob, resolved: bt, probe: { ...loud }, ref: null }).reason, 'probe_passed_no_reference')
  void probeOf
})

test('a headset that shows up mid-session gets measured, then used', async () => {
  const board = fakeBoard({ bt: true, btAmplitude: 6000, onboardAmplitude: 6000 })
  const { log, events } = collector()
  const cap = fakeCapture(ONBOARD_NODE, 'onboard')
  const keep = fakeKeepalive()
  const seen = []
  const router = new MicRouter({
    board,
    mode: 'auto',
    log,
    capture: cap,
    current: { src: ONBOARD_NODE, kind: 'onboard' },
    keepalive: null,
    makeKeepalive: () => keep,
    intervalMs: 60000,
    probeSecs: 0.4,
    utteranceOpen: () => false,
    onEvent: (e) => seen.push(e),
  })
  // What the board mic has been hearing, so the candidate has something to be compared to.
  router.tap(tone(6000))

  const d = await router.refresh('test')
  assert.equal(d.action, 'switch')
  assert.equal(cap.src, BT_NODE, 'the capture moved to the headset node')
  assert.equal(cap.stops, 1)
  assert.equal(cap.starts, 1, 'and restarted, otherwise the new node is only in a variable')
  assert.equal(keep.starts, 1, 'the SCO keepalive came up with the route, not at startup only')
  assert.equal(seen.length, 1)
  assert.equal(seen[0].kind, 'switch')
  assert.equal(seen[0].decision.kind, 'bt')

  const sw = events.find(([, ev]) => ev === 'mic.switch')
  assert.ok(sw, 'the switch is a log line, not just an internal state change')
  assert.equal(sw[2].to, BT_NODE)
  assert.equal(sw[2].kind, 'bt')
  assert.equal(sw[2].keepalive, 'on')
  assert.equal(router.current.kind, 'bt')
  await router.stop()
})

test('a headset that exists but hears nothing is refused, out loud', async () => {
  // The real numbers: rms 150 / peak 2728 / voiced 0.19% against a board mic at
  // rms 1307 / voiced 24.8%. Peak alone passes (2728 > 400); only the comparison refuses it.
  const board = fakeBoard({ bt: true, btBuf: sparse() })
  const { log, events } = collector()
  const cap = fakeCapture(ONBOARD_NODE, 'onboard')
  const keep = fakeKeepalive()
  const seen = []
  const router = new MicRouter({
    board,
    mode: 'auto',
    log,
    capture: cap,
    current: { src: ONBOARD_NODE, kind: 'onboard' },
    keepalive: null,
    makeKeepalive: () => keep,
    intervalMs: 60000,
    probeSecs: 0.4,
    onEvent: (e) => seen.push(e),
  })
  // What the board mic has been hearing: amplitude 1900 gives rms≈1350 / voiced≈22%, the
  // same shape as the measured board mic (rms 1307 / voiced 24.8%).
  router.tap(tone(1900))

  const d = await router.refresh('test')
  assert.equal(d.action, 'refuse')
  assert.equal(cap.src, ONBOARD_NODE, 'still listening on the microphone that works')
  assert.equal(cap.stops, 0)
  assert.equal(seen[0].kind, 'refuse')
  const warn = events.find(([, ev]) => ev === 'mic.switch.refuse')
  assert.ok(warn, 'a refusal is a warn, because the user asked for it to be visible')
  assert.equal(warn[2].why, 'deader_than_current', 'not digital_zero: the peak clears the hard floor, so only the comparison refuses it')
  assert.ok(warn[2].probe_rms < warn[2].ref_rms, 'the numbers that made the call are in the line')
  // Measured before the judgement, so the keepalive has to be up first -- an unmaintained
  // SCO link measures as silence and would be refused for the wrong reason.
  assert.equal(keep.starts, 1)
  assert.equal(board.state.streams.length, 1, 'exactly one measurement')

  // And the same deaf candidate is not re-probed every poll tick.
  const before = board.state.streams.length
  const again = await router.refresh('test')
  assert.equal(again.reason, 'in_refusal_cooldown')
  assert.equal(board.state.streams.length, before)
  await router.stop()
})

test('when the headset walks off, the duck falls back without waiting for a measurement', async () => {
  const board = fakeBoard({ bt: false })
  const { log, events } = collector()
  const cap = fakeCapture(BT_NODE, 'bt')
  const keep = fakeKeepalive()
  const seen = []
  const router = new MicRouter({
    board,
    mode: 'auto',
    log,
    capture: cap,
    current: { src: BT_NODE, kind: 'bt' },
    keepalive: keep,
    makeKeepalive: () => keep,
    intervalMs: 60000,
    probeSecs: 0.4,
    onEvent: (e) => seen.push(e),
  })
  const d = await router.refresh('test')
  assert.equal(d.action, 'switch')
  assert.equal(d.reason, 'headset_gone')
  assert.equal(cap.src, ONBOARD_NODE)
  assert.equal(board.state.streams.length, 0, 'falling back is not gated on a probe')
  assert.equal(keep.stops, 1, 'the keepalive is stopped with the route that needed it')
  assert.equal(router.keepalive, null)
  assert.equal(seen[0].kind, 'switch')
  assert.equal(events.find(([, ev]) => ev === 'mic.switch')[2].keepalive, 'off')
  await router.stop()
})

test('a switch waits for the end of a sentence that is still being heard', async () => {
  const board = fakeBoard({ bt: true, btAmplitude: 6000 })
  const { log, events } = collector()
  const cap = fakeCapture(ONBOARD_NODE, 'onboard')
  let open = true
  const router = new MicRouter({
    board,
    mode: 'auto',
    log,
    capture: cap,
    current: { src: ONBOARD_NODE, kind: 'onboard' },
    makeKeepalive: () => fakeKeepalive(),
    intervalMs: 60000,
    probeSecs: 0.4,
    utteranceOpen: () => open,
  })
  router.tap(tone(6000))
  const d = await router.refresh('test')
  assert.equal(d.reason, 'deferred_utterance')
  assert.equal(cap.src, ONBOARD_NODE, 'the microphone does not change under a live utterance')
  assert.ok(events.some(([, ev]) => ev === 'mic.switch.defer'))
  open = false
  const d2 = await router.refresh('test')
  assert.equal(d2.action, 'switch', 'and it happens on the next tick once the person stops talking')
  await router.stop()
})

test('the reference level resets on a switch, and taps are a window not a history', async () => {
  const board = fakeBoard({ bt: true, btAmplitude: 6000 })
  const { log } = collector()
  const cap = fakeCapture(ONBOARD_NODE, 'onboard')
  const router = new MicRouter({
    board,
    mode: 'auto',
    log,
    capture: cap,
    current: { src: ONBOARD_NODE, kind: 'onboard' },
    makeKeepalive: () => fakeKeepalive(),
    intervalMs: 60000,
    probeSecs: 0.4,
  })
  router.tap(tone(9000, 0.5))
  router.tap(tone(9000, 0.5))
  router.tap(tone(9000, 0.5))
  router.tap(tone(9000, 0.5))
  router.tap(tone(9000, 0.5))
  router.tap(tone(9000, 0.5))
  router.tap(tone(9000, 0.5))
  router.tap(tone(9000, 0.5))
  const w = router.refLevel()
  assert.ok(w.seconds <= 2.3, `the reference covers the window, not the session (${w.seconds}s)`)
  await router.refresh('test')
  assert.equal(router.refLevel().samples, 0, 'audio from the old microphone must not judge the new one')
  await router.stop()
})
