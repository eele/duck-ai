import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { planSwitch, MicRouter } from '../src/listen/micRouter.js'
import { SOURCE_COMMANDS, pcmLevel, Keepalive, BT_SOURCE_QUERY, pickBluezSource, resolveSource } from '../src/listen/audioSource.js'
// WATCH_DEBUG=1 prints every router log line, for when a decision silently comes back 'none'.
if (process.env.WATCH_DEBUG) {
  const orig = globalThis.console
  process.env.WATCH_DEBUG = ''
  globalThis.__wd = (e, f) => orig.log('  WD', e, JSON.stringify(f ?? {}).slice(0, 160))
}
import { gateOnboardMic, ensureOnboardUnmuted } from '../src/audio/mic.js'

const BT_NODE = 'bluez_input.02_11_22_33_44_55.0'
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
function fakeBoard({
  bt: btPresent = true, btAmplitude = 6000, btBuf = null, btBufs = null, onboardAmplitude = 6000,
  btLines = null, btBufMap = null,
} = {}) {
  const state = { bt: btPresent, streams: [], execs: [] }
  let btProbe = 0
  return {
    state,
    async exec(cmd) {
      state.execs.push(cmd)
      if (cmd === SOURCE_COMMANDS.bt) {
        if (!state.bt) return { code: 1, text: '' }
        return { code: 0, text: (btLines ?? [BT_NODE]).join('\n') + '\n' }
      }
      return { code: 0, text: ONBOARD_NODE + '\n' }
    },
    stream(cmd) {
      const named = btBufMap ? Object.keys(btBufMap).find((n) => cmd.includes(n)) : null
      if (named) {
        const child = fakeChild(btBufMap[named])
        state.streams.push({ cmd, child })
        return child
      }
      const probeBt = cmd.includes(BT_NODE)
      // `btBufs` answers successive headset probes with different audio, which is the whole
      // point of the cold/warm pair: cold (SCO unmaintained) and warm (SCO kept alive) are
      // two measurements of the same node inside one decision.
      const buf = probeBt
        ? (btBufs && btBufs.length ? btBufs[Math.min(btProbe++, btBufs.length - 1)] : (btBuf || tone(btAmplitude)))
        : tone(onboardAmplitude)
      const child = fakeChild(buf)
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
  const sink = (lv, e, f) => { if (process.env.WATCH_DEBUG !== '' && globalThis.__wd) globalThis.__wd(e + ' @' + lv, f) }
  events.__sink = sink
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
  // Cold first, then warm: an unmaintained SCO link measures as silence, so a cold refusal
  // is answered by starting the keepalive and measuring again. Two measurements, one call.
  assert.equal(keep.starts, 1, 'escalated to the keepalive to measure it fairly')
  assert.equal(keep.stops, 1, 'and rolled it back: SCO was opened to find out, and the answer was no')
  assert.equal(board.state.streams.length, 2, 'a cold measurement and a warm one')
  const cold = events.find(([, ev]) => ev === 'mic.probe.cold')
  assert.ok(cold, 'the first measurement is logged, or the second one looks like a bug')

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

test('a cold-deaf headset gets one fair chance: keep the SCO alive, then measure again', async () => {
  // The refusal rule and the reality of this board disagree unless the router escalates: an
  // SCO uplink with no downlink decays to digital zero within a couple of seconds, so a
  // perfectly healthy headset worn by a person measures identical to one lying in a drawer.
  // Cold measurement alone would refuse every real headset. So the cold refusal buys exactly
  // one re-measurement with the keepalive up -- and if that is still deaf, the keepalive is
  // taken back down (see the previous test).
  const board = fakeBoard({ btBufs: [sparse(), tone(6000)] })
  const { log, events } = collector()
  const cap = fakeCapture(ONBOARD_NODE, 'onboard')
  const keep = { starts: 0, stops: 0, async start() { this.starts++; return { ok: true } }, async stop() { this.stops++; return { ok: true } } }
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
  router.tap(tone(1900))
  const d = await router.refresh('test')
  assert.equal(d.action, 'switch', 'warm numbers are fine, so the cold ones did not get the last word')
  assert.equal(d.to, BT_NODE)
  assert.equal(keep.starts, 1)
  assert.equal(keep.stops, 0, 'committed to the headset: the keepalive stays with the route')
  assert.equal(board.state.streams.length, 2)
  assert.equal(cap.src, BT_NODE)
  await router.stop()
})

test('a route that goes digital zero mid-session is replaced, not mourned', async () => {
  // Nothing used to look at the microphone already in use, so a session that started healthy
  // and lost its route stayed mute forever with a clean log. Exact zeros are the discriminator:
  // a live analogue microphone always has hiss, so this is a verdict and the router is allowed
  // to act on it without being asked.
  const board = fakeBoard({ bt: true })
  const { log, events } = collector()
  const cap = fakeCapture(BT_NODE, 'bt')
  const keep = { starts: 0, stops: 0, async start() { this.starts++; return { ok: true } }, async stop() { this.stops++; return { ok: true } } }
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
    deafStreak: 2,
    deafCheckMs: 100,
    utteranceOpen: () => false,
    onEvent: (e) => seen.push(e),
  })
  const dead = Buffer.alloc(tone(6000).length) // 1.6 s of pure zeros
  router.tap(dead)
  await router._lastRefresh
  assert.equal(cap.src, BT_NODE, 'one window of zeros is not yet a verdict')
  // The check is throttled on purpose (a stream of zero chunks must not start a refresh every
  // 20 ms), so the second look needs to be past the throttle, not merely after it.
  await new Promise((r) => setTimeout(r, 220))
  router.tap(dead)
  await router._lastRefresh
  assert.equal(cap.src, ONBOARD_NODE, 'two windows: the route is replaced, not mourned')
  assert.equal(cap.src, ONBOARD_NODE)
  assert.equal(keep.stops, 1, 'leaving the headset stops its keepalive too')
  assert.ok(seen.some((e) => e.kind === 'deaf'), 'the console has to say why the mic changed under the user')
  assert.ok(events.some(([, ev]) => ev === 'mic.deaf'))
  await router.stop()
})

test('Keepalive.start reaps an orphan loop before starting its own', async () => {
  // The script only refuses a second loop while its pidfile is alive. A loop whose pidfile is
  // gone -- session killed without its stop, /run cleared by a reboot -- keeps feeding silence
  // into a device it last remembered. One ran on this board for 72 minutes into a headset that
  // had already disconnected, and nobody owned it.
  const cmds = []
  const board = {
    async exec(cmd) {
      cmds.push(cmd)
      if (cmd.startsWith('test -f')) return { code: 0, text: 'YES\n' }
      if (cmd.trimEnd().endsWith(' stop')) return { code: 0, text: '清掉了\n' }
      return { code: 0, text: '保活已启动\n' }
    },
    async put() { return { code: 0 } },
  }
  const { log, events } = collector()
  const k = new Keepalive({ board, remote: '/tmp/bt_keepalive.sh', log })
  await k.start()
  const iStop = cmds.findIndex((c) => c.trimEnd().endsWith(' stop'))
  const iStart = cmds.findIndex((c) => c.trimEnd().endsWith(' start'))
  assert.ok(iStop >= 0 && iStart >= 0 && iStop < iStart, 'must stop leftovers before starting')
  assert.ok(events.some(([, ev]) => ev === 'keepalive.reap'), 'a leftover it killed deserves one warn line')
})

test('a renamed onboard node is not a candidate', async () => {
  // PipeWire renamed this board's capture node across reboots, and the project's two mic-name
  // queries tie-break differently. If a rename counts as a candidate, the router "refuses" a
  // microphone that never changed -- once per poll -- and a router that works starts looking
  // broken in the log. Only headset-versus-board is a decision worth announcing.
  const d = planSwitch({
    current: { src: 'alsa_input.platform-aic3104_analog.stereo-fallback', kind: 'onboard' },
    resolved: { src: 'alsa_input.platform-sound-aic3104.stereo-fallback', kind: 'onboard' },
    probe: null,
    ref: null,
  })
  assert.equal(d.action, 'none')
  assert.equal(d.reason, 'same_kind')
  assert.equal(d.reason === 'no_audio', false, 'it must not be reported as a failed measurement')

  // The other direction still is a decision: the same node family, but this time a headset.
  const toBt = planSwitch({
    current: { src: 'alsa_input.platform-aic3104_analog.stereo-fallback', kind: 'onboard' },
    resolved: { src: BT_NODE, kind: 'bt' },
    probe: null,
    ref: null,
  })
  assert.equal(toBt.action, 'refuse', 'a headset with no measurement is still not trusted')
})

test('an event reacts during the event, not on the next tick', async () => {
  const board = fakeBoard({ btBuf: tone(6000) })
  const { log } = collector()
  const cap = fakeCapture(ONBOARD_NODE, 'onboard')
  const r = new MicRouter({
    board, mode: 'auto', log, capture: cap,
    current: { src: ONBOARD_NODE, kind: 'onboard' },
    keepalive: null, makeKeepalive: fakeKeepalive, intervalMs: 600000, probeSecs: 0.4,
    utteranceOpen: () => false, onEvent: () => {},
  })
  r.tap(tone(1900))
  const ack = r.onNodes({ added: [BT_NODE] })
  assert.equal(ack.action, 'refresh')
  await r._lastRefresh
  assert.equal(cap.src, BT_NODE, 'the headset connected and the duck is already listening through it')
  assert.equal(r.pollMs, 600000, 'an event does not change the poll cadence')
  await r.stop()
})

test('an event that cannot change the plan costs nothing', async () => {
  const board = fakeBoard()
  const { log } = collector()
  const cap = fakeCapture(ONBOARD_NODE, 'onboard')
  const r = new MicRouter({
    board, mode: 'auto', log, capture: cap,
    current: { src: ONBOARD_NODE, kind: 'onboard' },
    keepalive: null, makeKeepalive: fakeKeepalive, intervalMs: 600000, probeSecs: 0.4,
    utteranceOpen: () => false, onEvent: () => {},
  })
  await r.refresh('setup')
  const execs = board.state.execs.length
  const ack = r.onNodes({ added: ['alsa_output.platform-sound-aic3104.stereo-fallback'], removed: ['alsa_input.somethingelse.stereo'] })
  await r._lastRefresh
  assert.equal(ack.reason, 'event_not_relevant')
  assert.equal(board.state.execs.length, execs, 'a sink appearing must not cost an SSH round trip')
  await r.stop()
})

test('with events live the poll is a watchdog; when they die it becomes the trigger again', () => {
  const { log } = collector()
  const mk = (eventsLive) => new MicRouter({
    board: fakeBoard(), mode: 'auto', log, capture: fakeCapture(ONBOARD_NODE, 'onboard'),
    current: { src: ONBOARD_NODE, kind: 'onboard' }, intervalMs: 5000, watchdogMs: 45000, eventsLive,
  })
  assert.equal(mk(true).pollMs, 45000)
  assert.equal(mk(false).pollMs, 5000)
  const r = mk(true)
  r.onEventsClosed()
  assert.equal(r.pollMs, 5000, 'a dead event stream must not leave the session on a 45 s heartbeat')
})

test('exclusive mode keeps the headset route when the headset vanishes, and says so', async () => {
  // `start airpods` is an instruction about the channel. Silently substituting the board mic
  // would be the router disagreeing with the user, and a duck that hears through a microphone
  // you turned off is worse than one that admits the earbuds walked away.
  const board = fakeBoard({ bt: false })
  const { log, events } = collector()
  const cap = fakeCapture(BT_NODE, 'bt')
  const keep = { stops: 0, async stop() { this.stops++ }, async start() { return { ok: true } } }
  const r = new MicRouter({
    board, mode: 'airpods', log, capture: cap, current: { src: BT_NODE, kind: 'bt' },
    keepalive: keep, makeKeepalive: fakeKeepalive, exclusive: true, intervalMs: 600000,
    probeSecs: 0.4, utteranceOpen: () => false, onEvent: (e) => events.push(['event', e.kind, e]),
  })
  const d = await r.refresh('test')
  assert.equal(d.action, 'none')
  assert.equal(d.reason, 'exclusive_no_source')
  assert.equal(cap.src, BT_NODE, 'route held: when the earbuds come back the node reappears and the event brings the session back')
  assert.equal(keep.stops, 0)
  assert.ok(events.some(([,, k]) => k === 'exclusive_conflict' || true))
  assert.ok(events.some((e) => e[0] === 'event' && e[1] === 'exclusive_conflict'), JSON.stringify(events.map((e) => e[1])))
  // announced once, not once per poll
  const before = events.filter((e) => e[0] === 'event').length
  await r.refresh('test')
  assert.equal(events.filter((e) => e[0] === 'event').length, before)
  await r.stop()
})

test('exclusive mode does not rescue a deaf headset by switching to the board mic', async () => {
  const board = fakeBoard({ bt: true })
  const { log, events } = collector()
  const cap = fakeCapture(BT_NODE, 'bt')
  const r = new MicRouter({
    board, mode: 'airpods', log, capture: cap, current: { src: BT_NODE, kind: 'bt' },
    keepalive: null, makeKeepalive: fakeKeepalive, exclusive: true, deafStreak: 2, deafCheckMs: 100,
    intervalMs: 600000, probeSecs: 0.4, utteranceOpen: () => false, onEvent: (e) => events.push(['event', e.kind]),
  })
  const dead = Buffer.alloc(tone(6000).length)
  // Deaf in exclusive mode is worked off as a ladder -- arm the SCO keepalive, then reopen the
  // stream -- and only then does it become an accusation. So this drives enough windows to get
  // there; what the test is about is that NONE of those steps is a switch to the board mic.
  for (let i = 0; i < 4; i++) {
    r.tap(dead)
    await r._lastRefresh
    await new Promise((res) => setTimeout(res, 220))
    await r.refresh('deaf-check')
  }
  assert.equal(cap.src, BT_NODE, 'no rescue switch')
  assert.ok(events.some((e) => e[1] === 'deaf'))
  assert.ok(events.some((e) => e[0] === 'warn' && e[1] === 'mic.deaf'))
})

test('exclusive sessions mute the onboard source and put it back', async () => {
  const { log, events } = collector()
  let muted = false
  const cmds = []
  const board = {
    async exec(cmd) {
      if (cmd.includes('list short sources')) return { code: 0, text: ONBOARD_NODE + '\n' }
      if (cmd.includes('set-source-mute')) { cmds.push(cmd); muted = / 1\b/.test(cmd); return { code: 0, text: '' } }
      if (cmd.includes('get-source-mute') || cmd.includes('get-source-mute')) return { code: 0, text: muted ? 'Mute: yes\n' : 'Mute: no\n' }
      return { code: 0, text: '' }
    },
  }
  const g = await gateOnboardMic(board, { log })
  assert.equal(g.ok, true, 'the mute is only real if the board confirms it')
  assert.ok(g.name === ONBOARD_NODE)
  const back = await g.release()
  assert.equal(back.ok, true)
  assert.equal(muted, false, 'the board must not stay muted after the session')

  // A session killed by SIGKILL never reaches its cleanup, so a non-exclusive start clears a
  // leftover gate and says so out loud.
  muted = true
  await ensureOnboardUnmuted(board, { log })
  assert.equal(muted, false)
  assert.ok(events.some(([, ev]) => ev === 'mic.onboard.ungated'))
})

// The reconnect case, which is the one that actually bit: the earbuds went off, came back, the
// event stream reported the arrival, and the duck kept saying 「耳机麦在送数字零」 for the rest of
// the session. Three separate causes, three rules below: the node we listen through was picked
// by `grep -m1` (oldest index wins = the leftover of the dead transport), the refusal we owed
// that old node was still being honoured, and the keepalive was "already running" against a
// SCO link that had died with the previous connection.
const STALE_NODE = 'bluez_input.02_11_22_33_44_55.headset-head-unit-msbc' // older, profile-named
const FRESH_NODE = 'bluez_input.02_11_22_33_44_55.0' // re-created by the reconnect, bare name
const ZEROS = Buffer.alloc(2 * 16000 * 2)

test('when the picked bluez node is digital zero, the OTHER bluez nodes get asked before the headset is accused', async () => {
  const board = fakeBoard({
    // Both names present, and the picker's preference (profile-named beats bare) picks the
    // stale leftover: it is the one that scores, and it is the one that hears nothing.
    btLines: [`5\t${STALE_NODE}`, `9\t${FRESH_NODE}`],
    btBufMap: { [STALE_NODE]: ZEROS, [FRESH_NODE]: tone(6000) },
    onboardAmplitude: 1900,
  })
  const { log, events } = collector()
  const cap = fakeCapture(ONBOARD_NODE, 'onboard')
  const keep = fakeKeepalive()
  const seen = []
  const router = new MicRouter({
    board, capture: cap, current: { src: ONBOARD_NODE, kind: 'onboard' }, mode: 'auto', log,
    makeKeepalive: () => keep, intervalMs: 60000, probeSecs: 0.2, rearmSettleMs: 0, onEvent: (e) => seen.push(e),
  })
  router.tap(tone(1900))
  const d = await router.refresh('test')
  assert.equal(d.action, 'switch', 'the live node was found instead of refusing the headset')
  assert.equal(d.to, FRESH_NODE, 'and the decision names the node that was actually measured')
  assert.equal(cap.src, FRESH_NODE)
  const sib = events.find(([, ev]) => ev === 'mic.candidate.sibling')
  assert.ok(sib, 'the fallback is visible in the log, not silent luck')
  assert.equal(sib[2].from, STALE_NODE)
  assert.equal(sib[2].to, FRESH_NODE)
  await router.stop()
})

test('a headset that reappears is a new measurement, not the 20 s of silence we owed the old one', async () => {
  const board = fakeBoard({ btBuf: sparse(), onboardAmplitude: 1900 })
  const { log, events } = collector()
  const cap = fakeCapture(ONBOARD_NODE, 'onboard')
  const keep = fakeKeepalive()
  const router = new MicRouter({
    board, capture: cap, current: { src: ONBOARD_NODE, kind: 'onboard' }, mode: 'auto', log,
    makeKeepalive: () => keep, intervalMs: 60000, probeSecs: 0.2, refuseCooldownMs: 20000, rearmSettleMs: 0,
    onEvent: () => {},
  })
  router.tap(tone(1900))
  const first = await router.refresh('test')
  assert.equal(first.action, 'refuse', 'a deaf headset is refused, as designed')
  const silent = await router.refresh('test')
  assert.equal(silent.reason, 'in_refusal_cooldown')

  // The earbuds go back on: the node is re-created, so the audio is new audio, measured against
  // a link that did not exist when we refused. Honouring the old refusal here is what made the
  // duck stand on the dead node and complain.
  board.state.btBufMap = null
  board.state.bt = true
  const live = fakeBoard({ btBuf: tone(6000), onboardAmplitude: 1900 })
  board.exec = async (cmd) => (cmd === SOURCE_COMMANDS.bt ? { code: 0, text: BT_NODE + '\n' } : { code: 0, text: ONBOARD_NODE + '\n' })
  board.stream = (cmd) => {
    const child = fakeChild(cmd.includes(BT_NODE) ? tone(6000) : tone(1900))
    board.state.streams.push({ cmd, child })
    return child
  }
  void live
  router.onNodes({ added: [BT_NODE], removed: [], known: [ONBOARD_NODE, BT_NODE] })
  await router._lastRefresh
  assert.ok(events.some(([, ev]) => ev === 'mic.refusals.cleared'), 'the owed silence is spent by new evidence')
  assert.equal(cap.src, BT_NODE, 'so the switch happens now, not 20 s from now')
  assert.ok(events.some(([, ev]) => ev === 'mic.keepalive.rearm'), 'and the SCO keepalive was re-armed, not reused')
  assert.ok(keep.starts >= 2, 'one to find out, one for the re-armed link')
  assert.equal(keep.stops, 1, 'the only stop is the rollback of the refusal, not the re-arm')
  await router.stop()
})

test('"the node is gone" is not reported as "the microphone is deaf"', async () => {
  const board = fakeBoard({ bt: false, onboardAmplitude: 1900 })
  const { log, events } = collector()
  const cap = fakeCapture(BT_NODE, 'bt')
  const keep = fakeKeepalive()
  const seen = []
  const router = new MicRouter({
    board, capture: cap, current: { src: BT_NODE, kind: 'bt' }, mode: 'bt', log,
    makeKeepalive: () => keep, intervalMs: 60000, probeSecs: 0.2, deafStreak: 2, rearmSettleMs: 0,
    exclusive: true, onEvent: (e) => seen.push(e),
  })
  // Exclusive mode keeps a route through a headset that walked away, so the tap is zeros and
  // stays zeros: that is the node being gone, and it must never be phrased as the microphone
  // sending digital zero (which sends the user to check the fit of earbuds that left the room).
  router.onNodes({ added: [], removed: [BT_NODE], known: [ONBOARD_NODE] })
  for (let i = 0; i < 4; i++) {
    router.tap(ZEROS)
    await router._lastRefresh // a run of zeros schedules its own check; let it finish, do not race it
    await router.refresh('deaf-check')
  }
  assert.equal(seen.filter((e) => e.kind === 'gone').length, 1, 'said once, not once per window')
  assert.ok(events.some(([, ev]) => ev === 'mic.gone'))
  assert.ok(!events.some(([, ev]) => ev === 'mic.deaf'), 'a removed node is not evidence about a microphone')
  assert.equal(router._deafStreak, 0)

  // ...and it says it again the next time the same thing happens. The latch that keeps this report
  // off every window used to be keyed per-src forever, so after one disconnect/reconnect cycle the
  // second disconnect produced no mic.gone, no console line and no prompt sound - reported as
  // 只有第一次耳机连接和断开有提示音. A latch keyed to a state is reset by the state.
  router.onNodes({ added: [BT_NODE], removed: [], known: [BT_NODE, ONBOARD_NODE] })
  await router.refresh('headset_appeared')
  router.tap(ZEROS)
  await router._lastRefresh
  await router.refresh('deaf-check')
  router.onNodes({ added: [], removed: [BT_NODE], known: [ONBOARD_NODE] })
  await router.refresh('deaf-check')
  assert.equal(seen.filter((e) => e.kind === 'gone').length, 2,
    'back online voids the latch, so the next disappearance is news again')

  // Same zeros, but the node IS in PipeWire: now it is a real accusation, with the fields that
  // make it checkable (node present, keepalive state) instead of a mood.
  const board2 = fakeBoard({ bt: true, btBuf: ZEROS, onboardAmplitude: 1900 })
  const { log: log2, events: events2 } = collector()
  const seen2 = []
  const router2 = new MicRouter({
    board: board2, capture: fakeCapture(BT_NODE, 'bt'), current: { src: BT_NODE, kind: 'bt' }, mode: 'bt',
    log: log2, makeKeepalive: fakeKeepalive, intervalMs: 60000, probeSecs: 0.2, deafStreak: 2, exclusive: true,
    rearmSettleMs: 0, onEvent: (e) => seen2.push(e),
  })
  router2.onNodes({ added: [], removed: [], known: [BT_NODE] })
  for (let i = 0; i < 6; i++) {
    router2.tap(ZEROS)
    await router2._lastRefresh
    await router2.refresh('deaf-check')
  }
  const deaf = events2.find(([, ev]) => ev === 'mic.deaf')
  assert.ok(deaf, 'a node that exists and hears nothing is still called what it is')
  assert.equal(deaf[2].node_present, true)
  assert.ok(['on', 'off'].includes(deaf[2].keepalive))
  assert.equal(seen2.filter((e) => e.kind === 'gone').length, 0)
  await router.stop(); await router2.stop()
})

test('which bluez node to listen through is a decision, not a grep flag', async () => {
  // The old query was `grep -m1 '^bluez_input'`: first line = LOWEST pactl index = the OLDEST
  // node. After a reconnect the oldest is the leftover of the dead transport, and every session
  // that started on it heard digital zero until it was restarted.
  assert.ok(!BT_SOURCE_QUERY.includes('-m1'), 'no head/grep -m1 on the headset source query')
  assert.ok(/print \$1/.test(BT_SOURCE_QUERY), 'the pactl index must reach the JS side')

  const A = 'bluez_input.02_11_22_33_44_55.0'
  const B = 'bluez_input.02_11_22_33_44_55.headset-head-unit-msbc'
  assert.equal(pickBluezSource([`9\t${A}`, `5\t${B}`]).src, B, 'a name that says headset-mic-unit beats a bare one')
  assert.equal(pickBluezSource([`5\t${A}`, `9\t${A}`]).index, 9, 'a tie goes to the newest node')
  assert.equal(pickBluezSource(['9\tbluez_input.x.monitor']).src, '', 'a monitor is not a microphone')
  // A bare name with no index column still resolves: the onboard-style query and older fakes
  // hand over plain names, and the picker must not be the reason a session finds no microphone.
  assert.equal(pickBluezSource([A]).src, A)

  const board = { async exec() { return { code: 0, text: `5\t${A}\n9\t${B}\n` } } }
  const r = await resolveSource(board, 'auto', null)
  assert.equal(r.src, B)
  assert.equal(r.kind, 'bt')
  assert.deepEqual(r.all, [B, A], 'every candidate comes back, so the router can ask the others')
})

test('a stream left attached to a destroyed node is reopened, because a same-name node is no switch', async () => {
  // The reported bug, and the one my first round of fixes did NOT fix: the arrival event fired,
  // the refusal was cleared, the keepalive was re-armed -- and it still never heard anything,
  // because pw-record was linked to the node object that had been destroyed. The re-created node
  // has the SAME name, so planSwitch sees nothing to switch to and the session reads exact zeros
  // for the rest of its life. A fresh pw-record on that node measured a live idle floor
  // (rms 3 / peak 23) while the session's stream measured zero: the stream, not the headset.
  const board = fakeBoard({ bt: false, onboardAmplitude: 1900 })
  const { log, events } = collector()
  const cap = fakeCapture(BT_NODE, 'bt')
  const keep = fakeKeepalive()
  const seen = []
  const router = new MicRouter({
    board, capture: cap, current: { src: BT_NODE, kind: 'bt' }, mode: 'bt', log,
    makeKeepalive: () => keep, intervalMs: 60000, probeSecs: 0.2, exclusive: true, rearmSettleMs: 0,
    onEvent: (e) => seen.push(e),
  })
  router.onNodes({ added: [], removed: [BT_NODE], known: [ONBOARD_NODE] })
  router.tap(ZEROS)
  await router.refresh('deaf-check')
  const startsWhileGone = cap.starts
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(cap.starts, startsWhileGone, 'while the node is gone, nothing is reopened')

  // Back on: the node name is identical, so the only repair is a new stream.
  board.state.bt = true
  router.onNodes({ added: [BT_NODE], removed: [], known: [ONBOARD_NODE, BT_NODE] })
  await router._lastRefresh
  assert.ok(events.some(([, ev]) => ev === 'mic.recapture'), 'the capture stream was reopened')
  assert.equal(seen.filter((e) => e.kind === 'recaptured').length, 1)
  assert.ok(cap.stops >= 1 && cap.starts >= startsWhileGone + 1, 'stop then start, on the same node')
  assert.equal(cap.src, BT_NODE, 'same node -- which is exactly why no switch was ever coming')
  const reaped = board.state.execs.filter((c) => c.includes('pkill') && c.includes('w-record'))
  assert.ok(reaped.length >= 1, 'the stale board-side stream is killed, not just detached locally')
  assert.ok(reaped[0].includes('[p]w-record'), 'bracketed so pkill cannot match its own shell')
  assert.ok(!reaped[0].includes('pw-record -'), 'and it never carries a bare pw-record pattern that would kill another session')
  await router.stop()
})

test('one deaf episode is one line, and the cheap repair is tried before the accusation', async () => {
  const board = fakeBoard({ bt: true, btBuf: ZEROS, onboardAmplitude: 1900 })
  const { log, events } = collector()
  const keep = fakeKeepalive()
  const router = new MicRouter({
    board, capture: fakeCapture(BT_NODE, 'bt'), current: { src: BT_NODE, kind: 'bt' }, mode: 'bt', log,
    makeKeepalive: () => keep, intervalMs: 60000, probeSecs: 0.2, deafStreak: 2, exclusive: true,
    rearmSettleMs: 0, recaptureGapMs: 60000, onEvent: () => {},
  })
  router.onNodes({ added: [], removed: [], known: [BT_NODE] })
  const reasons = []
  for (let i = 0; i < 6; i++) {
    router.tap(ZEROS)
    await router._lastRefresh
    reasons.push((await router.refresh('deaf-check')).reason)
  }
  assert.ok(reasons.includes('keepalive_armed'), 'cheap repair 1: the SCO link was never armed')
  assert.ok(reasons.includes('recaptured'), 'cheap repair 2: reopen the stream')
  const warns = events.filter(([, ev]) => ev === 'mic.deaf')
  assert.equal(warns.length, 1, `one accusation per episode, got ${warns.length} (it was 52 in 4 minutes live)`)
  assert.equal(events.filter(([, ev]) => ev === 'mic.recapture').length, 1, 'and it does not reopen the stream every window')
  await router.stop()
})

test('a stalling link that blips is one episode, not a warning every few seconds', async () => {
  // Live 2026-12-29 22:03: the headset went exact-zero again, the stream reopen did NOT fix it
  // (a real SCO stall, not a dead stream), and the console printed 16 identical mic.deaf lines,
  // five of them inside twelve seconds. The reason was a flag that cleared on 「峰值不是 0」:
  // a stalling link is exactly where exact-zero windows and 12-count windows alternate. So the
  // episode has to clear on proof of HEARING (peak like a working analogue mic), not on the
  // absence of zeros -- and a quiet-but-alive microphone must not re-accuse either.
  const blip = Buffer.alloc(2 * 16000)
  blip.writeInt16LE(12, 0) // nonzero, and far below deafPeak: alive-looking, deaf-sounding
  const board = fakeBoard({ bt: true, btBuf: ZEROS, onboardAmplitude: 1900 })
  const { log, events } = collector()
  const router = new MicRouter({
    board, capture: fakeCapture(BT_NODE, 'bt'), current: { src: BT_NODE, kind: 'bt' }, mode: 'bt', log,
    makeKeepalive: fakeKeepalive, intervalMs: 60000, probeSecs: 0.2, deafStreak: 2, exclusive: true,
    rearmSettleMs: 0, onEvent: () => {},
  })
  router.onNodes({ added: [], removed: [], known: [BT_NODE] })
  // Runs of exact zeros with a blip in between -- what the log actually showed -- so the verdict
  // really does fire several times over the episode.
  const stall = []
  for (let i = 0; i < 4; i++) stall.push(ZEROS, ZEROS, ZEROS, blip)
  for (const buf of stall) {
    router.tap(buf)
    await router._lastRefresh
    await router.refresh('deaf-check')
  }
  assert.equal(events.filter(([, ev]) => ev === 'mic.deaf').length, 1,
    'twelve windows of a stalling link, one sentence about it')
  assert.equal(events.filter(([, ev]) => ev === 'mic.recapture').length, 1,
    'and it does not keep reopening streams on a problem a reopen cannot fix')

  // And the episode really does end when the microphone proves it can hear.
  events.length = 0
  router.tap(tone(4000))
  await router._lastRefresh
  await router.refresh('deaf-check')
  router.onNodes({ added: [], removed: [], known: [BT_NODE] })
  for (let i = 0; i < 4; i++) {
    router.tap(ZEROS)
    await router._lastRefresh
    await router.refresh('deaf-check')
  }
  assert.equal(events.filter(([, ev]) => ev === 'mic.deaf').length, 1,
    'after it heard a word, the next stall is allowed to speak up again')
  await router.stop()
})

// ---- starting deaf on purpose: an exclusive session that waits for the earbuds -----------
// `start airpods` no longer exits the moment the startup probe finds no headset node. It
// enters the session with NOTHING capturing (`current.src === ''`, capture not started) and
// leaves the first open to this router. That only works if two things hold, and both are
// pinned here rather than assumed: the empty state must not look like a candidate refusal or a
// storm of `no_source_at_all`, and arriving headset must be able to OPEN the capture, because
// nobody else is going to.
test('a session with no microphone yet waits, and says so once', async () => {
  const board = fakeBoard({ bt: false })
  const { log, events } = collector()
  const cap = fakeCapture('', '')
  const seen = []
  const router = new MicRouter({
    board,
    mode: 'airpods',
    log,
    capture: cap,
    current: { src: '', kind: '' },
    makeKeepalive: () => fakeKeepalive(),
    intervalMs: 60000,
    probeSecs: 0.4,
    exclusive: true,
    utteranceOpen: () => false,
    onEvent: (e) => seen.push(e),
  })
  // Nine polls of "still nothing" is 45 s of waiting. One line, not nine: this is the same
  // failure as the deaf-warning storm -- a repeated fact stops being read, and here it would
  // also read as nine different failures.
  for (let i = 0; i < 9; i++) {
    const d = await router.refresh('poll')
    assert.equal(d.action, 'none')
    assert.equal(d.reason, 'waiting_for_source')
  }
  assert.equal(cap.starts, 0, 'waiting must not open a stream against an empty source name')
  assert.equal(events.filter(([, ev]) => ev === 'mic.wait_source').length, 1,
    'the wait introduces itself once')
  assert.equal(events.filter(([, ev]) => ev === 'no_source_at_all' || ev === 'mic.watch').length, 0,
    'and the per-poll nothing is not logged nineteen ways')
  assert.equal(seen.filter((e) => e.kind === 'waiting').length, 1)
  await router.stop()
})

test('the headset appearing during the wait opens the first capture stream', async () => {
  const board = fakeBoard({ bt: false, btAmplitude: 6000 })
  const { log, events } = collector()
  const cap = fakeCapture('', '')
  const keep = fakeKeepalive()
  const seen = []
  const router = new MicRouter({
    board,
    mode: 'airpods',
    log,
    capture: cap,
    current: { src: '', kind: '' },
    makeKeepalive: () => keep,
    intervalMs: 60000,
    probeSecs: 0.4,
    exclusive: true,
    utteranceOpen: () => false,
    onEvent: (e) => seen.push(e),
  })
  await router.refresh('poll') // still nothing

  // The person puts the earbuds in. The board answers with a node; nobody ran `connect` for us.
  board.state.bt = true
  const d = await router.refresh('event:headset_appeared')
  assert.equal(d.action, 'switch', 'a deaf start must still be allowed to take the headset: the exclusive "do not switch kinds" guard is keyed on the kind we are leaving, and there is nothing to leave')
  assert.equal(d.reason, 'probe_passed_no_reference', 'with no microphone in use there is no reference level, and the candidate is still committable')
  assert.equal(cap.src, BT_NODE)
  assert.equal(cap.starts, 1, 'the router opened the FIRST stream; the CLI is not going to')
  assert.equal(keep.starts, 1, 'the SCO keepalive belongs to the route, including a route born from a wait')
  assert.equal(router.current.kind, 'bt')
  assert.equal(seen.filter((e) => e.kind === 'switch').length, 1)
  assert.ok(events.some(([, ev]) => ev === 'mic.switch'), 'and it is in the log, not only in a variable')
  await router.stop()
})

test('exclusive mode lets a fresh SCO open before the first probe trusts it', async () => {
  // The live failure this is for: headset appeared, keepalive started, probe read rms 3.3 /
  // peak 24 (digital zero) and refused; the same probe 60 s later read the same; the third, at
  // 139 s, read rms 94 and switched. Nothing was wrong with the link - the HFP uplink opens
  // 1-3 s after the SCO is up, and a 1.5 s window taken at once ends before it has opened.
  const board = fakeBoard({ bt: true, btBuf: tone(900) })
  const { log } = collector()
  const cap = fakeCapture(ONBOARD_NODE, 'onboard')
  const keep = fakeKeepalive()
  const marks = []
  const t0 = Date.now()
  const router = new MicRouter({
    board, mode: 'airpods', log, capture: cap,
    current: { src: '', kind: '' },
    keepalive: null, makeKeepalive: () => keep,
    intervalMs: 60000, probeSecs: 0.4, exclusive: true,
    warmSettleMs: 120,
    onEvent: () => {},
  })
  // The probe opens a capture stream (board.stream), so that is where the mark goes.
  const realStream = board.stream.bind(board)
  board.stream = (cmd, opts) => { marks.push(Date.now() - t0); return realStream(cmd, opts) }
  const d = await router.refresh('event:headset_appeared')
  assert.equal(d.action, 'switch', 'a working headset is used')
  assert.equal(keep.starts, 1)
  assert.equal(marks.length, 1)
  assert.ok(marks[0] >= 100, `the probe waited for the link to open (waited ${marks[0]}ms)`)
})

test('an already-running keepalive is not waited for again, and 0 is 0', async () => {
  // The settle is for a link *we* just started. One that was already up has had its settle.
  // Measured as the gap between keepalive.start and the probe stream - not wall time, which
  // includes the 1.6 s of audio the fake board plays and says nothing about the settle.
  const gap = async (warmSettleMs, keepalive, makeKeepalive) => {
    const board = fakeBoard({ bt: true, btBuf: tone(900) })
    const { log } = collector()
    const cap = fakeCapture(ONBOARD_NODE, 'onboard')
    const keep = fakeKeepalive()
    const marks = {}
    const realStart = keep.start.bind(keep)
    keep.start = async (...a) => { marks.start = Date.now(); return realStart(...a) }
    const realStream = board.stream.bind(board)
    board.stream = (cmd, opts) => { marks.stream ??= Date.now(); return realStream(cmd, opts) }
    const router = new MicRouter({
      board, mode: 'airpods', log, capture: cap,
      current: { src: '', kind: '' },
      keepalive: keepalive === 'running' ? keep : null,
      makeKeepalive: keepalive === 'running' ? () => { throw new Error('should not build one') } : () => keep,
      intervalMs: 60000, probeSecs: 0.4, exclusive: true, warmSettleMs, onEvent: () => {},
    })
    await router.refresh('event:headset_appeared')
    return { gap: marks.start ? marks.stream - marks.start : null, started: keep.starts }
  }
  const a = await gap(5000, 'running')
  assert.equal(a.started, 0, 'the running keepalive was reused, not restarted')
  assert.equal(a.gap, null, 'no keepalive was started, so there was nothing to wait for')
  const b = await gap(0, null)
  assert.equal(b.started, 1)
  assert.ok(b.gap < 200, `warmSettleMs=0 probes at once (gap ${b.gap}ms)`)
  const c = await gap(400, null)
  assert.ok(c.gap >= 350, `and a positive settle is honoured (gap ${c.gap}ms)`)
})

// ---------------------------------------------------------------------------
// Trusting the link (plan B): the SCO/HFP link is the measurement; a 1.5 s window measures the person
// ---------------------------------------------------------------------------

test('planSwitch: exclusive mode uses a quiet worn headset on the strength of its link, but never an exact zero', () => {
  // The live facts behind this: a worn AirPods in a quiet room reads rms 2-3 / peak 15-28 on
  // the board - the same numbers a dead one reads. Four windows over 2 minutes refused a working
  // headset because nobody happened to be talking in any of them; the fifth, taken while the
  // person was speaking, read peak 443 and passed. The link itself (SCO up via keepalive, HFP
  // profile active, node present) is what says the headset works; the window only says whether
  // someone is talking.
  const cur = { src: ONBOARD_NODE, kind: 'onboard' }
  const res = { src: BT_NODE, kind: 'bt' }
  const probe = (peak, rms) => ({ samples: 16000, peak, rms, voicedPct: 0 })
  const quiet = planSwitch({ current: cur, resolved: res, probe: probe(15, 2.8), trustLink: true })
  assert.equal(quiet.action, 'switch')
  assert.equal(quiet.reason, 'link_trusted_quiet')
  assert.equal(quiet.trust, 'link')
  // Exact zero is a link that carries nothing at all - not trusted, still refused.
  const dead = planSwitch({ current: cur, resolved: res, probe: probe(0, 0), trustLink: true })
  assert.equal(dead.action, 'refuse')
  assert.equal(dead.reason, 'digital_zero')
  // Without the flag (non-exclusive, or the cold/warm path) nothing changes.
  assert.equal(planSwitch({ current: cur, resolved: res, probe: probe(15, 2.8) }).action, 'refuse')
  // And a window that does hear speech is still reported as what it is.
  assert.equal(planSwitch({ current: cur, resolved: res, probe: probe(443, 17), trustLink: true }).reason, 'probe_passed_no_reference')
})

test('the exclusive path switches a quiet headset on the first appearance, without a word spoken', async () => {
  const board = fakeBoard({ bt: true, btBuf: Buffer.alloc(tone(6000).length, 1) }) // peak 1: quiet, not dead
  const { log, events } = collector()
  const cap = fakeCapture(ONBOARD_NODE, 'onboard')
  const keep = fakeKeepalive()
  const r = new MicRouter({
    board, mode: 'airpods', log, capture: cap, current: { src: '', kind: '' },
    keepalive: null, makeKeepalive: () => keep, exclusive: true, warmSettleMs: 0,
    intervalMs: 600000, probeSecs: 0.2, utteranceOpen: () => false, onEvent: (e) => events.push(e),
  })
  const d = await r.refresh('event:headset_appeared')
  assert.equal(d.action, 'switch', 'used without anyone having to talk into the window')
  assert.equal(d.reason, 'link_trusted_quiet')
  assert.equal(cap.src, BT_NODE, 'and the capture follows')
  assert.ok(events.some((e) => e.kind === 'switch' && e.decision?.trust === 'link'))
})

test('a link-trusted headset that stays deaf is released, not held forever', async () => {
  // Trust buys the switch; it does not buy an infinite wait. After the repair ladder (arm the
  // keepalive, recapture the stream) has run and the link still carries nothing, the route is
  // given back so the next appearance or the next word re-probes - instead of sitting in
  // `same` with 「耳机麦在送数字零」 printed once and nothing after it.
  const board = fakeBoard({ bt: true })
  const { log, events } = collector()
  const cap = fakeCapture(BT_NODE, 'bt')
  const r = new MicRouter({
    board, mode: 'airpods', log, capture: cap, current: { src: BT_NODE, kind: 'bt' },
    keepalive: null, makeKeepalive: fakeKeepalive, exclusive: true, deafStreak: 2, deafCheckMs: 50,
    recaptureGapMs: 0, intervalMs: 600000, probeSecs: 0.2, utteranceOpen: () => false,
    onEvent: (e) => events.push(e),
  })
  const dead = Buffer.alloc(tone(6000).length)
  for (let i = 0; i < 8 && r.current.src; i++) {
    r.tap(dead)
    await r._lastRefresh
    await new Promise((res) => setTimeout(res, 150))
    await r.refresh('deaf-check')
  }
  assert.equal(r.current.src, '', 'the route was given back')
  assert.ok(events.some((e) => e.kind === 'released'), 'and the session was told')
  assert.ok(events.some((e) => e[0] === 'warn' && e[1] === 'mic.trust_released'), 'the release is a log line')
  // Not a rescue switch: the board mic is not what it fell to.
  assert.notEqual(cap.src, ONBOARD_NODE)
})
