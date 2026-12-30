import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { splitArrays, isInputNodeName, objectName, shortName, InputNodeWatcher, PW_DUMP_MONITOR } from '../src/listen/nodeEvents.js'

const BT = 'bluez_input.A0_9D_22_62_0D_DD.headset-head-unit-msbc'
const ALC = 'alsa_input.platform-sound-aic3104.stereo-fallback'

function collector() {
  const events = []
  const log = {
    info: (ev, f) => events.push(['info', ev, f]),
    warn: (ev, f) => events.push(['warn', ev, f]),
    error: (ev, f) => events.push(['error', ev, f]),
    debug: () => {},
    req: () => {},
  }
  return { log, events }
}

/** The dump shape PipeWire actually emits (verified against the board, 2026-12-29). */
function nodeObject(id, name) {
  return { id, type: 'PipeWire:Interface:Node', info: { props: { 'node.name': name, 'media.class': 'Audio/Source' } } }
}

class FakeChild extends EventEmitter {
  constructor() {
    super()
    this.stdout = new PassThrough()
    this.stderr = new PassThrough()
    this.killed = null
  }
  kill(sig) { this.killed = sig; return true }
  emitText(s) { this.stdout.write(s) }
}

function fakeBoard(children = []) {
  const state = { cmds: [] }
  return {
    state,
    stream(cmd) {
      state.cmds.push(cmd)
      const c = children.shift() || new FakeChild()
      state.child = c
      return c
    },
  }
}

test('the stream is arrays, not lines, and arrays may split across chunks', async () => {
  // pw-dump -m prints pretty-printed JSON arrays back to back. An implementation that reads
  // lines gets a pile of syntax errors, and one that splits on "]" gets broken by nested
  // arrays -- so the parser counts brackets and is resumable. This test splits one array in
  // the middle of a string value to prove it.
  const arr = JSON.stringify([nodeObject(60, ALC)], null, 2)
  const cut = arr.indexOf('platform') + 3
  const got = [...splitArrays([arr.slice(0, cut), arr.slice(cut)])]
  assert.equal(got.length, 1)
  assert.equal(objectName(got[0][0]), ALC)

  // A quote inside a string must not be read as "string ended", or the depth count goes wrong
  // and every later array is corrupted.
  const tricky = JSON.stringify([{ id: 1, info: { props: { 'node.name': 'weird"name' } } }])
  const t = [...splitArrays([tricky.slice(0, 20), tricky.slice(20)])]
  assert.equal(t.length, 1)
  assert.equal(objectName(t[0][0]), 'weird"name')

  assert.equal(isInputNodeName(ALC), true)
  assert.equal(isInputNodeName(BT), true)
  assert.equal(isInputNodeName('alsa_output.platform-sound-aic3104.stereo-fallback'), false)
  assert.equal(isInputNodeName(''), false)
})

test('the first array is a baseline, not a storm of "microphones appeared"', async () => {
  const seen = []
  const { log, events } = collector()
  const board = fakeBoard()
  const w = new InputNodeWatcher({ board, log, coalesceMs: 0, onNodes: (p) => seen.push(p) })
  w.start()
  const child = board.state.child
  child.emitText(JSON.stringify([nodeObject(60, ALC), nodeObject(61, 'alsa_output.platform-sound-aic3104.stereo-fallback')]))
  assert.deepEqual(seen, [], 'seeding the map must not report the mics that were already there')
  assert.ok(events.some(([, ev]) => ev === 'mic.events.baseline'))
  assert.ok(String(board.state.cmds[0]).includes('pw-dump -m'))
  await w.stop()
})

test('a headset appearing and leaving is reported by NAME, and volume moves are not', async () => {
  const seen = []
  const { log } = collector()
  const board = fakeBoard()
  const w = new InputNodeWatcher({ board, log, coalesceMs: 0, onNodes: (p) => seen.push(p) })
  w.start()
  const child = board.state.child
  child.emitText(JSON.stringify([nodeObject(60, ALC)])) // baseline: onboard only

  // The headset node shows up.
  child.emitText(JSON.stringify([nodeObject(93, BT)]))
  assert.deepEqual(seen.pop(), { added: [BT], removed: [] })

  // A property change on a node we already know (this one is real and constant: state,
  // volumes, link changes). Reacting to these means refreshing the router dozens of times a
  // minute about a microphone that did not change.
  child.emitText(JSON.stringify([nodeObject(93, BT)]))
  assert.equal(seen.length, 0, 'a known node re-announcing itself is not an event')

  // Removals carry the id ONLY -- no name -- so the watcher's own map is what makes
  // "id 93 disappeared" mean "the headset left".
  child.emitText(JSON.stringify([{ id: 93, info: null }]))
  assert.deepEqual(seen.pop(), { added: [], removed: [BT] })

  // Something irrelevant: a sink and an un-named object.
  child.emitText(JSON.stringify([nodeObject(120, 'alsa_output.platform-sound-aic3104.stereo-fallback'), { id: 5, info: { name: 'MemBrain' } }]))
  assert.equal(seen.length, 0)
  await w.stop()
})

test('a burst is coalesced, a dead stream reports itself, and the MAC never reaches a log', async () => {
  const seen = []
  const { log, events } = collector()
  const board = fakeBoard()
  const w = new InputNodeWatcher({ board, log, coalesceMs: 40, onNodes: (p) => seen.push(p) })
  w.start()
  const child = board.state.child
  child.emitText(JSON.stringify([nodeObject(60, ALC)]))
  // PipeWire re-creates a headset node on a profile switch: two adds inside one blink.
  child.emitText(JSON.stringify([nodeObject(93, BT)]))
  child.emitText(JSON.stringify([{ id: 93, info: null }]))
  child.emitText(JSON.stringify([nodeObject(94, BT)]))
  await new Promise((r) => setTimeout(r, 90))
  assert.equal(seen.length, 1, 'one refresh for the burst, not three')
  assert.deepEqual(seen[0], { added: [BT], removed: [BT] })

  // Death is the only liveness signal that is honest: an idle PipeWire sends nothing too, so a
  // byte-timeout would cry wolf every session. The caller drops back to the fast poll.
  child.emit('close', 0)
  assert.ok(events.some(([, ev]) => ev === 'mic.events.closed'))

  // The headset MAC is an installation fact. Logs get the kind of node, not the address.
  const masked = shortName(BT)
  assert.ok(!masked.includes('62_0D_DD'), masked)
  assert.ok(masked.startsWith('bluez_input.A0_9D'), masked)
  assert.ok(masked.includes('headset-head-unit'), 'what the node IS must survive the masking')
  assert.ok(!JSON.stringify(events).includes('62_0D_DD'), 'no log line may carry the full address')
  assert.ok(PW_DUMP_MONITOR.includes('XDG_RUNTIME_DIR'), 'a plain SSH session has no pipe socket without it')
})

test('the watcher survives the way SSH actually delivers bytes: mid-object chunk boundaries', async () => {
  // The parser was right and the watcher was still wrong: it built a fresh parser per chunk,
  // so the opening dump -- the largest array on the wire, and the only one that lists the
  // microphones -- was thrown away whenever it spanned two chunks. On a real board that
  // looked like a machine with no input devices.
  const seen = []
  const { log, events } = collector()
  const board = fakeBoard()
  const w = new InputNodeWatcher({ board, log, coalesceMs: 0, onNodes: (p) => seen.push(p) })
  w.start()
  const child = board.state.child
  const dump = JSON.stringify([nodeObject(60, ALC), nodeObject(70, 'alsa_output.platform-sound-aic3104.stereo-fallback')], null, 2)
  // One byte at a time: the worst case a streaming parser can meet over SSH.
  for (let i = 0; i < dump.length; i += 7) child.emitText(dump.slice(i, i + 7))
  assert.deepEqual([...w.inputs.values()], [ALC], 'the baseline must survive arbitrary chunk cuts')
  assert.equal(seen.length, 0)

  // And the headset path works on the same byte-dribbled wire.
  const add = JSON.stringify([nodeObject(93, BT)])
  for (let i = 0; i < add.length; i += 5) child.emitText(add.slice(i, i + 5))
  assert.deepEqual(seen.pop(), { added: [BT], removed: [] })
  assert.ok(!events.some(([, ev]) => ev === 'mic.events.unparsable'), 'no array should have been dropped')
  await w.stop()
})
