import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { CUES, cuePlayCommand, defaultCueDir, makeBtCues } from '../src/speak/cues.js'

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
  const played = board.calls.filter((c) => c.kind === 'put').map((c) => path.basename(c.file))
  assert.deepEqual(played, ['bt_arrived.wav', 'bt_gone.wav', 'bt_gone.wav'],
    'switch→bt speaks, switch away from a bluez source speaks, a removed node speaks; arrived/refuse/defer are silent')
  assert.equal(cues.stats.played, 3)
  assert.equal(has('cue.spoken').filter(([, , f]) => f.cue === 'bt_arrived').length, 1)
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
