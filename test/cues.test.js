import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import os from 'node:os'
import { CUES, cuePlayCommand, defaultCueDir, makeBtCues, cueForRouterEvent } from '../src/speak/cues.js'

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')

function fakeBoard(opts = {}) {
  const calls = []
  return {
    calls,
    putFile: '',
    async put(file, meta) {
      this.putFile = file
      calls.push({ kind: 'put', file, label: meta?.label })
      return { code: opts.putCode ?? 0, text: '', err: '' }
    },
    async exec(cmd, meta) {
      calls.push({ kind: 'exec', cmd, label: meta?.label })
      // Field names copied from Board.exec's real return: { text, code, ms, timedOut }. An
      // earlier version of this fake answered with `out`, which matched the bug in the code and
      // let a cue that had played be reported as a failure for the whole test suite.
      return opts.execResult ?? {
        code: 0,
        text: 'MD5_OK\nVolume: 0.60\nSINK_NODE 36\nPLAY_STARTED\nPLAY_DONE\n',
        ms: 320,
        timedOut: false,
      }
    },
  }
}

function collector() {
  const lines = []
  return {
    lines,
    log: {
      info: (e, f) => lines.push(['info', e, f]),
      warn: (e, f) => lines.push(['warn', e, f]),
      debug: (e, f) => lines.push(['debug', e, f]),
    },
    has: (e) => lines.filter(([, ev]) => ev === e),
  }
}

function values(over = {}) {
  return {
    'speak.btCues': true, 'speak.cueDebounceS': 5, 'speak.cueWaitS': 8,
    'audio.volume': 0.6, 'transport.playTimeout': 60, ...over,
  }
}

/** A clock we drive, so debounce windows are tested without waiting in real time. */
function fakeClock() {
  let t = 1000
  return {
    now: () => t,
    advance: (ms) => { t += ms },
    sleep: async (ms) => { t += ms },
  }
}

// ---- the payload test: a cue that says one thing and plays another is only audible -------
// AGENTS.md: "any '…attached below' text claim requires a payload test". `CUES[].text` is what
// the operator is told the duck says; `file` is what actually comes out of the speaker. These
// two are produced by different commands (the table here, tools/bake_cues.mjs writing assets),
// so nothing but this test stops them from drifting.
test('every cue in the table has a real clip behind it', () => {
  const dir = defaultCueDir()
  for (const cue of CUES) {
    const file = path.join(dir, cue.file)
    assert.ok(fs.existsSync(file), `${cue.id}: ${file} does not exist — run node tools/bake_cues.mjs`)
    const b = fs.readFileSync(file)
    assert.equal(b.subarray(0, 4).toString(), 'RIFF', `${cue.id} is not a wav`)
    const sr = b.readUInt32LE(24)
    const bytesPerSec = b.readUInt32LE(28)
    const seconds = (b.length - 44) / (bytesPerSec || 1)
    assert.ok(seconds > 0.3 && seconds < 8, `${cue.id} is ${seconds.toFixed(2)}s of audio; "${cue.text}" should be a short fixed line`)
    assert.equal(b.readUInt16LE(22), 1, `${cue.id} is not mono — the board path is mono`)
    assert.ok(sr >= 16000, `${cue.id} is ${sr}Hz`)
    // The baked text is not stored in a wav, so the strongest check available is that the
    // duration tracks the sentence length. A clip baked from the wrong string is the bug.
    const chars = [...cue.text].filter((c) => /[\u4e00-\u9fff\w]/.test(c)).length
    assert.ok(seconds / chars > 0.08 && seconds / chars < 0.9,
      `${cue.id}: ${(seconds / chars).toFixed(2)}s per character for "${cue.text}" is not a spoken sentence at duck rate`)
  }
})

test('the cue command names the sink by the number that wpctl already gave us', () => {
  const cmd = cuePlayCommand('bt_gone.wav', { vol: 0.6, md5: 'ab'.repeat(16) })
  assert.ok(cmd.includes('md5sum'), 'bytes are verified before sound')
  assert.ok(cmd.indexOf('md5sum') < cmd.indexOf('pw-play'), 'verify comes first')
  assert.ok(/Built-in Audio Stereo/.test(cmd), 'the duck talks to the room it stands in, not to the earphones')
  assert.ok(/--target="\$N"/.test(cmd), 'the clip is played at an explicit sink, never the default one')
  assert.ok(
    cmd.indexOf('N=$(wpctl status') < cmd.indexOf('--target='),
    'the target is the id the volume was set on, so sound and level cannot refer to different devices',
  )
  // The pw-dump parse is not style: its escaped quotes did not survive the second quoting layer
  // on the way to the board, so the id came out empty/zero and pw-play waited on `--target=0`
  // forever. Pinning its absence keeps it from coming back as "the more precise solution".
  assert.ok(!cmd.includes('pw-dump'), 'no pw-dump: a quoting-fragile parse of 135KB is how this hung for 20s')
  assert.ok(!cmd.includes('awk'), 'no awk program inside the command string, for the same reason')
  assert.ok(/timeout \d+ pw-play/.test(cmd), 'the play is bounded on the board side, not only ours')
})

test('a headset cue is pushed, verified, played, and logged', async () => {
  const board = fakeBoard()
  const { log, has } = collector()
  const clock = fakeClock()
  const cues = makeBtCues({ board, log, values: values(), speaker: { busy: () => false }, ...clock })
  const why = await cues.fire('bt_arrived', 'test')
  assert.equal(why, '', 'a healthy cue reports no failure')
  assert.equal(board.calls[0].kind, 'put')
  assert.ok(board.calls[0].file.endsWith('bt_arrived.wav'))
  const cmd = board.calls[1].cmd
  const want = crypto.createHash('md5').update(fs.readFileSync(board.calls[0].file)).digest('hex')
  assert.ok(cmd.includes(want), 'the digest the board compares is the digest of the bytes we pushed')
  assert.equal(cues.stats.played, 1)
  assert.equal(has('cue.spoken').length, 1)
  assert.equal(has('cue.spoken')[0][2].sink_node, '36', 'the log names the node the clip was aimed at')
  // Derived from the table, not re-typed: pinning the wording here would break the suite every
  // time a line is reworded, and the wording is not what this test is about - that the console
  // reports the same string that went into the wav is. The baked-vs-table equality is pinned
  // separately against the manifest, where a reword that forgot to re-bake does fail.
  assert.equal(
    has('cue.spoken')[0][2].text,
    CUES.find((c) => c.id === 'bt_arrived').text,
    'and what it said, so the console and the speaker can be compared',
  )
})

test('a flapping link does not make the duck a broken record', async () => {
  const board = fakeBoard()
  const { log, has } = collector()
  const clock = fakeClock()
  const cues = makeBtCues({ board, log, values: values(), speaker: { busy: () => false }, ...clock })
  await cues.fire('bt_gone', 'one')
  clock.advance(1000)
  await cues.fire('bt_gone', 'two')
  assert.equal(cues.stats.played, 1, 'the second one inside the window must not reach the speaker')
  assert.equal(cues.stats.suppressed, 1)
  assert.equal(has('cue.suppressed').length, 1)
  clock.advance(6000)
  await cues.fire('bt_gone', 'three')
  assert.equal(cues.stats.played, 2, 'and it speaks again once the window has passed — the debounce is not a mute')
})

test('the duck does not talk over itself, and says so when it gives up', async () => {
  const board = fakeBoard()
  const { log, has } = collector()
  const clock = fakeClock()
  const cues = makeBtCues({
    board, log, values: values(), ...clock,
    speaker: { busy: () => true }, // mid-sentence, and staying that way
  })
  const why = await cues.fire('bt_arrived', 'test')
  assert.equal(why, 'busy')
  assert.equal(board.calls.length, 0, 'nothing was pushed: a dropped cue must not even touch the board')
  assert.equal(cues.stats.dropped, 1)
  assert.equal(has('cue.dropped').length, 1, 'a silent drop would look like a duck that chose not to speak')
})

test('a missing clip names the command that makes it', async () => {
  const board = fakeBoard()
  const { log, has } = collector()
  const clock = fakeClock()
  const cues = makeBtCues({ board, log, values: values(), dir: path.join(ROOT, 'test', 'no-such-cue-dir'), speaker: { busy: () => false }, ...clock })
  assert.equal(await cues.fire('bt_gone', 'test'), 'clip_missing')
  assert.equal(has('cue.missing')[0][2].hint, 'node tools/bake_cues.mjs')
})

test('an md5 mismatch stops before any sound', async () => {
  const board = fakeBoard({ execResult: { code: 4, text: 'MD5_MISMATCH deadbeef', ms: 40, timedOut: false } })
  const { log, has } = collector()
  const cues = makeBtCues({ board, log, values: values(), speaker: { busy: () => false }, ...fakeClock() })
  assert.equal(await cues.fire('bt_gone', 'test'), 'play_failed')
  assert.equal(cues.stats.played, 0)
  assert.equal(has('cue.play_failed').length, 1)
})

test('off means off: nothing reaches the board', async () => {
  const board = fakeBoard()
  const { log } = collector()
  const cues = makeBtCues({ board, log, values: values({ 'speak.btCues': false }), speaker: { busy: () => false }, ...fakeClock() })
  assert.equal(await cues.fire('bt_gone', 'test'), 'off')
  assert.equal(board.calls.length, 0)
  assert.equal(cues.enabled, false, 'and the switch reports itself, so "why is it quiet" has an answer')
})

// The event mapping is where a cue could start lying: firing on a raw "connected" would
// announce hearing through a link parked on a2dp-sink. Exercised through the real
// onRouterEvent and judged by WHICH FILE landed on the board -- a test that re-implemented the
// mapping would keep passing after the mapping itself was broken.
test('cues fire on commit edges only', async () => {
  const board = fakeBoard()
  const { log, has } = collector()
  // Debounce 0 so this test is about WHICH cue fires, not about how often it may fire.
  const cues = makeBtCues({ board, log, values: values({ 'speak.cueDebounceS': 0 }), speaker: { busy: () => false }, ...fakeClock() })
  await cues.onRouterEvent({ kind: 'switch', decision: { kind: 'bt', from: 'alsa_input.platform-sound-aic3104', to: 'bluez_input.x' } })
  await cues.onRouterEvent({ kind: 'switch', decision: { kind: 'onboard', from: 'bluez_input.x', to: 'alsa_input.aic3104' } })
  await cues.onRouterEvent({ kind: 'gone', current: { kind: 'bt' } })
  await cues.onRouterEvent({ kind: 'arrived', to: 'bluez_input.x' })
  await cues.onRouterEvent({ kind: 'refuse', decision: { reason: 'digital_zero' } })
  await cues.onRouterEvent({ kind: 'defer', to: 'bluez_input.x' })
  // A refusal with no target in it says nothing about the earbuds. But the refusal below names a
  // bluez node, and refusing means the router measured that node - which is the measurement that
  // the link came back. Two reports of "没有听到提示音" with the earbuds connected and unusable came
  // from treating that as not-an-event.
  await cues.onRouterEvent({ kind: 'refuse', decision: { to: 'bluez_input.x.0', reason: 'digital_zero' } })
  const played = board.calls.filter((c) => c.kind === 'put').map((c) => path.basename(c.file))
  assert.deepEqual(played, ['bt_arrived.wav', 'bt_gone.wav', 'bt_gone.wav', 'bt_arrived.wav'],
    'switch→bt speaks, switch away from a bluez source speaks, a removed node speaks, a refusal that '
    + 'names a bluez node speaks; a target-less refusal / arrived / defer stay silent')
  assert.equal(cues.stats.played, 4)
  // Twice, and that is the point: once for the commit, once for the refusal that named a bluez
  // node. The second is the case two people reported as "没有听到提示音".
  assert.equal(has('cue.spoken').filter(([, , f]) => f.cue === 'bt_arrived').length, 2)
})

test('a switch between two non-headset sources stays quiet', async () => {
  const board = fakeBoard()
  const { log } = collector()
  const cues = makeBtCues({ board, log, values: values({ 'speak.cueDebounceS': 0 }), speaker: { busy: () => false }, ...fakeClock() })
  await cues.onRouterEvent({ kind: 'switch', decision: { kind: 'onboard', from: 'alsa_input.usb-one', to: 'alsa_input.aic3104' } })
  assert.equal(board.calls.length, 0, 'the operator asked about ears, not about which built-in jack is live')
})

test('a cue waits for the duck to finish its sentence, then speaks', async () => {
  const board = fakeBoard()
  const { log, has } = collector()
  const clock = fakeClock()
  let polls = 0
  const cues = makeBtCues({
    board, log, values: values(), ...clock,
    // The duck is mid-sentence. Polling (not one check raced against the whole window) is
    // what lets the cue land as soon as the sentence ends, instead of at the deadline.
    speaker: { busy: () => (polls += 1) <= 3 },
  })
  assert.equal(await cues.fire('bt_arrived', 'test'), '', 'it spoke')
  assert.equal(cues.stats.deferred >= 3, true, `it deferred ${cues.stats.deferred} polls while the duck was talking`)
  assert.equal(cues.stats.dropped, 0)
  assert.equal(board.calls.filter((c) => c.kind === 'put').length, 1)
  assert.equal(has('cue.dropped').length, 0)
})

test('a board that answers in a field we do not read is a failure, not a success', async () => {
  // The bug this pins: `Board.exec` answers with `{ text, code, ms }`. Reading `out` produced
  // '' , which failed the PLAY_DONE check, so every cue - including the ones that played - was
  // reported as play_failed while the duck was audibly speaking. The reverse mistake (reading a
  // field that happens to exist on some other transport) reports success on silence, which is
  // worse, so both directions are asserted here.
  const board = fakeBoard({ execResult: { code: 0, out: 'PLAY_DONE', ms: 10 } })
  const cues = makeBtCues({ board, log: null, values: values(), speaker: { busy: () => false }, ...fakeClock() })
  assert.equal(await cues.fire('bt_gone', 'test'), 'play_failed', 'an answer we cannot read must not count as played')

  const heard = fakeBoard({ execResult: { code: 0, text: 'SINK_NODE 36\nPLAY_DONE', ms: 10 } })
  const okCues = makeBtCues({ board: heard, log: null, values: values(), speaker: { busy: () => false }, ...fakeClock() })
  assert.equal(await okCues.fire('bt_arrived', 'test'), '', 'the same bytes in the field the transport really uses do')
})

test('the cue voice is the configured voice, with no private copy of the knobs', async () => {
  // Cues are baked, so they are a snapshot; what must NOT exist is a second place that decides
  // what the duck sounds like. The bake tool has to take the recipe from dspRequestFor(config)
  // and override nothing, so changing the voice in the config and re-baking moves the prompts.
  const src = fs.readFileSync(path.join(ROOT, 'tools', 'bake_cues.mjs'), 'utf8')
  assert.ok(src.includes('dspRequestFor('), 'the recipe comes from the one function that builds it')
  assert.ok(
    /dspRequestFor\((cfg\.values|values)\)/.test(src),
    'it is built from the loaded config itself, not from a literal',
  )
  // A pinned voice would be indistinguishable from the real one until somebody changed the
  // config, which is exactly when it becomes wrong - so the absence of overrides is the test.
  for (const knob of ['semitones', 'vibrato', 'rasp', 'boost_db']) {
    assert.ok(
      !new RegExp(`${knob}\\s*:`).test(src),
      `bake_cues.mjs must not state ${knob}: the config is the only place the voice is decided`,
    )
  }

  // And the consequence of baking is stated in the file doctor will read: the manifest records
  // the recipe, so a config change that never reached the wavs is a reported lag, not a mystery.
  const manifest = JSON.parse(fs.readFileSync(path.join(defaultCueDir(), 'manifest.json'), 'utf8'))
  const { dspRequestFor } = await import('../src/speak/ttsDaemon.js')
  const { loadConfig } = await import('../src/config.js')
  const live = dspRequestFor(loadConfig().values)
  for (const [k, v] of Object.entries(live)) {
    if (k === 'url') continue // which service answered is not part of the voice
    assert.equal(manifest.request[k], v, `manifest carries ${k}=${v} baked with, so doctor can report lag`)
  }
})

test('the busy check asks the REAL speaker, not a shape invented in this file', async () => {
  // What the board proved (2027-01-01 19:02:20): the earbud node disappeared, and the cue was
  // dropped with reason="speaker busy" - while the last sound had been played at 19:01:20, i.e.
  // the duck stood in a silent room and still refused to speak. The code asked
  // `await speaker.idle()`, which is speaker.js's *wait until free* helper resolving to
  // undefined; `Boolean(await idle())` is false forever, so every cue burned its deadline and
  // died. The suite could not see it because the fake in this file was `{ idle: () => true }` -
  // an object the product never passes. So this test builds the shipped Speaker and stubs only
  // the player: whatever `busy()` means tomorrow, the cue follows the same definition the
  // microphone gate uses.
    const { Speaker } = await import('../src/speak/speaker.js')
    const quiet = new Speaker({ player: { async play() { return { ok: true, ms: 5 } } }, log: null, guardS: 0 })
    assert.equal(quiet.busy(), false, 'a fresh real Speaker answers "not busy"')

    const board = fakeBoard()
    const cues = makeBtCues({
      board, log: null, values: values({ 'speak.cueDebounceS': 0 }), speaker: quiet, ...fakeClock(),
    })
    assert.equal(await cues.fire('bt_gone', 'real_speaker_quiet'), '', 'a silent room with the real Speaker must play, not drop')
    assert.equal(cues.stats.dropped, 0, 'and never via the busy path')

    // The other direction with the same object: it really is playing, so the cue waits and gives
    // up at the deadline - the behaviour that was already correct, pinned against the real class
    // so a future "simplification" cannot quietly turn it into talking over its own sentence.
    const talking = new Speaker({ player: { play: () => new Promise(() => {}) }, log: null, guardS: 0 })
    talking.playing = true
    assert.equal(talking.busy(), true, 'the real Speaker says it is playing')
    const cues2 = makeBtCues({
      board: fakeBoard(), log: null, values: values({ 'speak.cueDebounceS': 0 }), speaker: talking, ...fakeClock(),
    })
    assert.equal(await cues2.fire('bt_arrived', 'real_speaker_playing'), 'busy')
    assert.equal(cues2.stats.played, 0, 'no cue over its own sentence')
})

test('a speaker that cannot answer "are you busy" is reported, not guessed past in silence', async () => {
  const board = fakeBoard()
  const { log, has } = collector()
  const cues = makeBtCues({
    board, log, values: values({ 'speak.cueDebounceS': 0 }), speaker: { somethingElse: 1 }, ...fakeClock(),
  })
  assert.equal(await cues.fire('bt_gone', 'wiring'), '', 'the cue still plays - guessing "free" is the recoverable direction')
  assert.equal(has('cue.no_busy_predicate').length, 1, 'but the wiring bug is named once, not swallowed')
})

test('the mapping from router event to prompt is a table, and the table is argued here', async () => {
  const bt = 'bluez_input.A0_9D_22_33_44_55.0'
  const cases = [
    // the node left PipeWire: the link is gone, say so
    [{ kind: 'gone', current: { kind: 'bt' } }, 'bt_gone'],
    // a committed switch in either direction
    [{ kind: 'switch', decision: { kind: 'bt', to: bt } }, 'bt_arrived'],
    [{ kind: 'switch', decision: { kind: 'onboard', to: 'alsa_input.onboard' }, prevKind: 'bt' }, 'bt_gone'],
    // ...and the same edge as reported by the router, which carries the node we are leaving and no
    // prevKind at all: deriving the old kind from `from` is what keeps this cue alive.
    [{ kind: 'switch', decision: { kind: 'onboard', from: bt, to: 'alsa_input.onboard' } }, 'bt_gone'],
    [{ kind: 'switch', decision: { kind: 'onboard', to: 'alsa_input.onboard' }, prevKind: 'onboard' }, ''],
    // the case a person wearing the earbuds reported twice as "没有听到提示音": the node came
    // back, the probe read digital zero, the router refused to switch -- and the link reappeared,
    // which is exactly what the sentence claims.
    [{ kind: 'refuse', decision: { to: bt, reason: 'digital_zero' } }, 'bt_arrived'],
    [{ kind: 'refuse', decision: { to: 'alsa_input.onboard', reason: 'deader_than_current' } }, ''],
    // the required earbud route has nothing to route to
    [{ kind: 'exclusive_conflict', wanted: 'bt', found: '' }, 'bt_gone'],
    // not yet a fact / about to be said by the switch itself
    [{ kind: 'arrived', to: bt }, ''],
    [{ kind: 'defer', to: bt }, ''],
    [{ kind: 'deaf', current: { kind: 'bt' } }, ''],
    // The reconnect path after the first one: the route never changed, so the only event is that
    // the stream was re-hung on a node with the same name that had been destroyed and rebuilt.
    // Unmapped, every reconnect after the first was silent (只有第一次有提示音).
    [{ kind: 'recaptured', current: { src: bt }, reason: 'headset_reappeared' }, 'bt_arrived'],
    [{ kind: 'recaptured', current: { src: 'alsa_input.onboard' } }, ''],
    [{ kind: 'waiting', mode: 'airpods' }, ''],
  ]
  for (const [ev, want] of cases) {
    assert.equal(cueForRouterEvent(ev), want, `${ev.kind}${ev.decision?.reason ? '/' + ev.decision.reason : ''}`)
  }
})

// A cues harness with real clips on disk and a room that is always free, so what is being
// measured is the announcement policy and not the player.
async function mkCues(over = {}) {
  const dir = path.join(os.tmpdir(), `duck-once-${Math.random().toString(36).slice(2)}`)
  fs.mkdirSync(dir, { recursive: true })
  const md5 = {}
  for (const id of ['bt_arrived', 'bt_gone']) {
    // Bytes, not audio: the fake board never decodes them. What the clip has to satisfy is the
    // manifest md5 and the existence check - everything past that is the player's contract, which
    // the board test double already pins elsewhere.
    const file = path.join(dir, `${id}.wav`)
    fs.writeFileSync(file, Buffer.from(`${id}-clip`.repeat(40)))
    md5[id] = crypto.createHash('md5').update(fs.readFileSync(file)).digest('hex')
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ cues: [
    { id: 'bt_arrived', file: 'bt_arrived.wav', text: '娃哦，蓝牙连上了', md5: md5.bt_arrived },
    { id: 'bt_gone', file: 'bt_gone.wav', text: '蓝牙断开了', md5: md5.bt_gone },
  ] }))
  const board = fakeBoard({ exists: new Set([path.join(dir, 'bt_arrived.wav'), path.join(dir, 'bt_gone.wav')]) })
  const col = collector()
  const clock = fakeClock()
  const { makeBtCues } = await import('../src/speak/cues.js')
  const cues = makeBtCues({
    board, log: col.log, dir,
    values: values({ 'speak.cueDebounceS': 0, 'speak.cueWaitS': 1 }),
    speaker: { busy: () => false },
    clock: clock.now,
  })
  return { cues, col, board, clock, dir }
}

test('one refusal gets one sentence, no matter how often the router re-plans', async () => {
  // The router re-runs its plan every couple of seconds while it is deaf, so a node that exists
  // but reads digital zero produces `refuse` over and over. Saying each one turned a single fault
  // into a loop of 娃哦蓝牙连上了 every few seconds - which is how "tell them when the earbuds came
  // back" would have been switched off within a day.
  const h = await mkCues()
  const src = 'bluez_input.A0_9D_22_33_44_55.0'
  const spoken = () => h.col.has('cue.spoken').length
  const suppressedByEpisode = () => h.col.has('cue.suppressed').filter(([, , f]) => f.once).length
  const refuse = () => h.cues.onRouterEvent({ kind: 'refuse', decision: { to: src, reason: 'digital_zero' } })

  await refuse()
  assert.equal(spoken(), 1, 'the first refusal speaks')
  await refuse(); await refuse(); await refuse()
  assert.equal(spoken(), 1, 'the second, third and fourth do not')
  assert.equal(suppressedByEpisode(), 3)

  // The commit that follows the refusal half a minute later is the SAME appearance to the person
  // wearing them: one sentence, not two. (The log had 娃哦，蓝牙连上了 twice, 26 s apart.)
  await h.cues.onRouterEvent({ kind: 'switch', decision: { kind: 'bt', from: 'alsa_input.aic3104', to: src } })
  assert.equal(spoken(), 1, 'the commit edge belongs to the same appearance')

  // A rebuild on that same node is also the same appearance, not a new one.
  await h.cues.onRouterEvent({ kind: 'recaptured', current: { src }, reason: 'headset_reappeared' })
  assert.equal(spoken(), 1, 'and so is a stream reopened on it')

  // The link went away: every later appearance is news again, which is exactly the case the user
  // reported as 只有第一次耳机连接和断开有提示音.
  await h.cues.onRouterEvent({ kind: 'gone', current: { kind: 'bt', src } })
  assert.equal(spoken(), 2, 'leaving gets its own sentence')
  await h.cues.onRouterEvent({ kind: 'recaptured', current: { src }, reason: 'headset_reappeared' })
  assert.equal(spoken(), 3, 'coming back gets its own sentence again')
  await h.cues.onRouterEvent({ kind: 'gone', current: { kind: 'bt', src } })
  assert.equal(spoken(), 4, 'and leaving again is not swallowed by a latch that never reset')

  // A different node is a different fault inside the same episode.
  await h.cues.onRouterEvent({ kind: 'refuse', decision: { to: 'bluez_input.OTHER.0', reason: 'no_audio' } })
  assert.equal(spoken(), 5)
  fs.rmSync(h.dir, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// boot_wake: the duck's first words are a baked clip, not a description written by the model
// ---------------------------------------------------------------------------

test('the boot clip is in the CUES table with the fixed text', () => {
  const c = CUES.find((x) => x.id === 'boot_wake')
  assert.ok(c, 'boot_wake is a cue')
  assert.equal(c.text, '娃哦，刚睡醒', 'the text is pinned: a cue is a recorded sentence, not prose')
  assert.ok(fs.existsSync(path.join(ROOT, 'assets', 'cues', 'boot_wake.wav')), 'and the wav is baked')
})

test('wake() pushes and plays the boot clip, and reports the sink it aimed at', async () => {
  const board = fakeBoard()
  const { log, has } = collector()
  const cues = makeBtCues({ board, log, values: values(), speaker: { busy: () => false }, ...fakeClock() })
  const r = await cues.wake()
  assert.equal(r, '', 'spoke')
  assert.equal(board.putFile.endsWith('boot_wake.wav'), true, 'the boot clip is what was uploaded')
  assert.ok(has('cue.spoken').some(([, , f]) => f.cue === 'boot_wake' && f.text === '娃哦，刚睡醒'))
  assert.ok(fs.readFileSync(board.putFile).length > 1000, 'a real clip, not an empty placeholder')
})

test('wake() waits for the speaker before speaking', async () => {
  const board = fakeBoard()
  const { log, has } = collector()
  let busy = true
  // bootWakeDelayS 0, and a sleep that really yields: the fake clock's sleep resolves at once,
  // so the busy-poll loop would spin through the whole cueWaitS window in microtasks before the
  // test ever gets to flip `busy` - it would then read 'dropped' and blame the product.
  const sleep = (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 2)))
  const cues = makeBtCues({ board, log, values: values({ 'speak.bootWakeDelayS': 0 }), speaker: { busy: () => busy }, sleep })
  const p = cues.wake()
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(board.calls.length, 0, 'nothing pushed while the duck is mid-sentence')
  assert.ok(has('cue.dropped').length === 0, 'and it has not given up either')
  busy = false
  assert.equal(await p, '', 'speaks once the room is free')
  assert.ok(has('cue.spoken').length === 1)
})

test('wake() is off when the whole cue system is off, and off on its own key', async () => {
  const events = []
  const log = { info: (e, f) => events.push([e, f]), warn: (e, f) => events.push([e, f]), debug: () => {} }
  for (const v of [values({ 'speak.btCues': false }), values({ 'speak.bootWake': false })]) {
    const board = fakeBoard()
    const cues = makeBtCues({ board, log, values: v, speaker: { busy: () => false }, ...fakeClock() })
    assert.equal(await cues.wake(), 'off')
    assert.equal(board.calls.length, 0, 'nothing touched the board')
  }
})

test('wake() delays by bootWakeDelayS before it takes the speaker', async () => {
  const board = fakeBoard()
  const { log } = collector()
  const slept = []
  const sleep = async (ms) => { slept.push(ms); await new Promise((r) => setTimeout(r, Math.min(ms, 5))) }
  const cues = makeBtCues({ board, log, values: values({ 'speak.bootWakeDelayS': 2 }), speaker: { busy: () => false }, sleep })
  await cues.wake()
  assert.equal(slept.length, 1)
  assert.equal(slept[0], 2000, 'the delay is honoured in ms')
})

test('wake() cannot throw into the startup path', async () => {
  const board = fakeBoard({ putCode: 255 })
  const { log, has } = collector()
  const cues = makeBtCues({ board, log, values: values(), speaker: { busy: () => false }, ...fakeClock() })
  const r = await cues.wake()
  assert.equal(r, 'put_failed')
  assert.ok(has('cue.put_failed').length === 1, 'the failure is a log line, not an exception')
})

test('the committed edge: the one arrival a `start airpods` session is guaranteed to have', () => {
  // The deaf wait commits its own first source and no router event follows, so the first connect
  // was silent in two live runs - 断开 audible, 连上了 never, until a `recaptured` 73 s later.
  assert.equal(cueForRouterEvent({ kind: 'committed', current: { kind: 'bt' } }), 'bt_arrived')
  assert.equal(cueForRouterEvent({ kind: 'committed', current: { kind: 'onboard' } }), '', 'board mic: silence')
  assert.equal(cueForRouterEvent({ kind: 'committed' }), '', 'no current: silence, do not guess')
})

test('committed plays once even when a switch follows: one episode, one sentence', async () => {
  const board = fakeBoard()
  const { log, has } = collector()
  const clock = fakeClock()
  const cues = makeBtCues({ board, log, values: values(), speaker: { busy: () => false }, ...clock })
  const decision = { kind: 'bt', to: 'bluez_input.A0_9D_22_62_0D_DD.0', from_kind: 'onboard' }
  await cues.onRouterEvent({ kind: 'committed', current: { src: decision.to, kind: 'bt' } })
  await cues.onRouterEvent({ kind: 'switch', decision, current: { src: decision.to, kind: 'bt' } })
  const spoken = has('cue.spoken').filter(([, , f]) => f.cue === 'bt_arrived')
  assert.equal(spoken.length, 1, 'one sentence for the arrival, however many edges describe it')
  // And a refusal followed by that same commit is still one episode (pinned before: 26 s apart).
  // Past the 5 s debounce first: a cue suppressed as `debounced` has not spent the episode, and
  // the fake clock does not move by itself.
  cues.forget()
  clock.advance(10_000)
  await cues.onRouterEvent({ kind: 'refuse', decision: { kind: 'bt', to: decision.to }, to: decision.to })
  await cues.onRouterEvent({ kind: 'committed', current: { src: decision.to, kind: 'bt' } })
  assert.equal(has('cue.spoken').filter(([, , f]) => f.cue === 'bt_arrived').length, 2, 'one more for the new episode')
})

test('the boot sentence is said when the BOARD comes back, never when the server starts', async () => {
  // 娃哦，刚睡醒 is the duck waking, and the duck is the board. A server starting is not that
  // event - three placements got this wrong by tying the sentence to server start and then
  // fighting the straight-line startup for a spot (after the deaf wait: never reached, budget
  // -1; after the startup connect: never reached when it exits 7; at the top: said when the
  // server starts while the duck has not slept). The only observable "board came back" is the
  // input watcher's re-seed after a restart, so that is the only call site allowed.
  const fs = await import('node:fs')
  const src = fs.readFileSync(path.join(ROOT, 'src', 'index.js'), 'utf8')
  const calls = [...src.matchAll(/cues\.wake\(\)/g)].map((m) => m.index)
  assert.equal(calls.length, 1, 'exactly one call site')
  const around = src.slice(Math.max(0, calls[0] - 400), calls[0])
  assert.ok(around.includes('onRebooted'), 'and it is inside the onRebooted handler')
  assert.ok(!/cues\.wake\(\)/.test(src.split('switch (cmd)')[0]), 'never at server start, before the command switch')
  // The committed edge is fed where both arrival paths meet - after the deaf wait (buds that
  // showed up mid-session) and after the startup connect (buds connected before the loop).
  const committed = src.indexOf("kind: 'committed'")
  const meet = src.indexOf('const nowSrc = cap.src || src')
  assert.ok(meet > 0 && committed > meet && committed < meet + 1500, 'reported where the two arrival paths meet')
})
