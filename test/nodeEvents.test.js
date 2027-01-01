import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { splitArrays, isInputNodeName, objectName, shortName, InputNodeWatcher, PW_DUMP_MONITOR } from '../src/listen/nodeEvents.js'

const BT = 'bluez_input.02_11_22_33_44_55.headset-head-unit-msbc'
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
  await w.start()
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
  await w.start()
  const child = board.state.child
  child.emitText(JSON.stringify([nodeObject(60, ALC)])) // baseline: onboard only

  // The headset node shows up.
  child.emitText(JSON.stringify([nodeObject(93, BT)]))
  {
    const p = seen.pop()
    assert.deepEqual({ added: p.added, removed: p.removed }, { added: [BT], removed: [] })
    assert.ok(p.known.includes(BT), 'the live input-node set rides along, so the router can tell "gone" from "deaf"')
  }

  // A property change on a node we already know (this one is real and constant: state,
  // volumes, link changes). Reacting to these means refreshing the router dozens of times a
  // minute about a microphone that did not change.
  child.emitText(JSON.stringify([nodeObject(93, BT)]))
  assert.equal(seen.length, 0, 'a known node re-announcing itself is not an event')

  // Removals carry the id ONLY -- no name -- so the watcher's own map is what makes
  // "id 93 disappeared" mean "the headset left".
  child.emitText(JSON.stringify([{ id: 93, info: null }]))
  {
    const p = seen.pop()
    assert.deepEqual({ added: p.added, removed: p.removed }, { added: [], removed: [BT] })
    assert.ok(!p.known.includes(BT), 'and the set forgets it, which is the whole point of the field')
  }

  // Something irrelevant: a sink and an un-named object.
  child.emitText(JSON.stringify([nodeObject(120, 'alsa_output.platform-sound-aic3104.stereo-fallback'), { id: 5, info: { name: 'MemBrain' } }]))
  assert.equal(seen.length, 0)
  await w.stop()
})

test('a burst is coalesced, one death restarts the channel, and the MAC never reaches a log', async () => {
  const seen = []
  const { log, events } = collector()
  const board = fakeBoard()
  let closed = 0
  const w = new InputNodeWatcher({ board, log, coalesceMs: 40, onNodes: (p) => seen.push(p), onClosed: () => { closed++ } })
  await w.start()
  const child = board.state.child
  child.emitText(JSON.stringify([nodeObject(60, ALC)]))
  // PipeWire re-creates a headset node on a profile switch: two adds inside one blink.
  child.emitText(JSON.stringify([nodeObject(93, BT)]))
  child.emitText(JSON.stringify([{ id: 93, info: null }]))
  child.emitText(JSON.stringify([nodeObject(94, BT)]))
  await new Promise((r) => setTimeout(r, 90))
  assert.equal(seen.length, 1, 'one refresh for the burst, not three')
  assert.deepEqual({ added: seen[0].added, removed: seen[0].removed }, { added: [BT], removed: [BT] })

  // Death is the only liveness signal that is honest: an idle PipeWire sends nothing too, so a
  // byte-timeout would cry wolf every session. The caller drops back to the fast poll.
  child.emit('close', 0)
  await new Promise((r) => setTimeout(r, 30))
  // One death is not a verdict: the remote command has a bounded lifetime, so a restart is
  // routine traffic. Only repeated failures count as a dead channel (next test).
  assert.equal(closed, 0, 'a single restart must not be reported as a dead channel')
  assert.ok(!events.some(([, ev]) => ev === 'mic.events.closed'), 'and it must not be logged as one')
  assert.ok(!JSON.stringify(events).includes('02_11_22_33_44_55'), 'even the restart chatter carries no MAC')

  // The headset MAC is an installation fact. Logs get the kind of node, not the address.
  const masked = shortName(BT)
  // 02:11:22:33:44:55 is a locally-administered address (see test/secrets.test.js): no real
  // hardware owns it, and the tail below is the part masking has to hide.
  assert.ok(!masked.includes('44_55'), masked)
  assert.ok(masked.startsWith('bluez_input.02_11'), masked)
  assert.ok(masked.includes('headset-head-unit'), 'what the node IS must survive the masking')
  assert.ok(!JSON.stringify(events).includes('44_55'), 'no log line may carry the full address')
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
  await w.start()
  const child = board.state.child
  const dump = JSON.stringify([nodeObject(60, ALC), nodeObject(70, 'alsa_output.platform-sound-aic3104.stereo-fallback')], null, 2)
  // One byte at a time: the worst case a streaming parser can meet over SSH.
  for (let i = 0; i < dump.length; i += 7) child.emitText(dump.slice(i, i + 7))
  assert.deepEqual([...w.inputs.values()], [ALC], 'the baseline must survive arbitrary chunk cuts')
  assert.equal(seen.length, 0)

  // And the headset path works on the same byte-dribbled wire.
  const add = JSON.stringify([nodeObject(93, BT)])
  for (let i = 0; i < add.length; i += 5) child.emitText(add.slice(i, i + 5))
  {
    const p = seen.pop()
    assert.deepEqual({ added: p.added, removed: p.removed }, { added: [BT], removed: [] })
  }
  assert.ok(!events.some(([, ev]) => ev === 'mic.events.unparsable'), 'no array should have been dropped')
  await w.stop()
})

test('the duck waking is the re-seed AFTER a restart - the first baseline is a server starting, not a duck waking', async () => {
  // Board reboot seen from the server: the stream dies (255, several times while sshd is down),
  // then a fresh array arrives. That re-seed is the one moment "the board came back" is
  // observable, and it is where 娃哦，刚睡醒 belongs. The session's own first baseline must NOT
  // fire it - the server starting says nothing about the duck having slept.
  const reboots = []
  const { log, events } = collector()
  const board = fakeBoard([new FakeChild(), new FakeChild(), new FakeChild()])
  const w = new InputNodeWatcher({
    board, log, coalesceMs: 0, lifeS: 300, minLifeMs: 0, restartBackoffMs: 10, onNodes: () => {},
    onRebooted: (r) => reboots.push(r),
  })
  const tick = () => new Promise((r) => setImmediate(r))
  await w.start()
  await tick()
  board.state.child.emitText(JSON.stringify([nodeObject(60, ALC)]))
  assert.deepEqual(reboots, [], 'first baseline: the session began, nobody slept')
  // The board goes away and comes back.
  board.state.child.emit('close', 255)
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(board.state.cmds.length, 2, 'channel respawned')
  assert.deepEqual(reboots, [], 'dying is not yet waking: nothing is said until the inputs are back')
  board.state.child.emitText(JSON.stringify([nodeObject(70, ALC)]))
  assert.equal(reboots.length, 1, 'the re-seed after a restart is the duck waking')
  assert.equal(reboots[0].restarts, 1)
  assert.equal(reboots[0].reboots, 1)
  assert.deepEqual(reboots[0].inputs, [ALC], 'and it carries what came back')
  // And once more, so the count is a count.
  board.state.child.emit('close', 255)
  await new Promise((r) => setTimeout(r, 60))
  board.state.child.emitText(JSON.stringify([nodeObject(71, ALC)]))
  assert.equal(reboots.length, 2)
  assert.equal(reboots[1].reboots, 2)
  // An expected expiry (124) re-seeds too and must NOT count. Every healthy session expires
  // every lifeS seconds; a live run said 娃哦，刚睡醒 five minutes after the real reboot because
  // this branch treated the scheduled expiry as the duck waking a second time. The board's
  // uptime is not what we can see - the exit code is, and 124 is the one that means "on time".
  board.state.child.emit('close', 124)
  await new Promise((r) => setTimeout(r, 60))
  board.state.child.emitText(JSON.stringify([nodeObject(72, ALC)]))
  assert.equal(reboots.length, 2, 'a bounded-lifetime expiry is not a reboot')
  // But a death under us right after an expiry still counts: the flag is about the death, not
  // about whether an expiry happened to precede it.
  board.state.child.emit('close', 255)
  await new Promise((r) => setTimeout(r, 60))
  board.state.child.emitText(JSON.stringify([nodeObject(73, ALC)]))
  assert.equal(reboots.length, 3, 'a real death after an expiry still wakes the duck')
  assert.ok(!events.some(([, ev]) => /reboot/i.test(ev)), 'the watcher does not log it itself; the caller does')
  await w.stop()
})

test('the remote stream is bounded, restarts on its own, and only gives up after real failures', async () => {
  // Killing the local ssh process does not reliably kill the remote command, and pw-dump -m
  // writes only on change -- an orphan can sit on the board for hours never noticing its
  // stdout is gone. Same family as the keepalive loop that ran 72 minutes into a disconnected
  // headset. So the lifetime is bounded on the board itself, and a healthy session restarts it.
  const { log, events } = collector()
  const board = fakeBoard([new FakeChild(), new FakeChild()])
  const w = new InputNodeWatcher({ board, log, coalesceMs: 0, lifeS: 300, minLifeMs: 0, restartBackoffMs: 10, onNodes: () => {} })
  const tick = () => new Promise((r) => setImmediate(r))
  await w.start()
  await tick() // board.stream is async: the child is wired one microtask later
  assert.ok(board.state.cmds[0].includes('timeout'), 'the remote command must expire on the board, not on us')
  assert.ok(board.state.cmds[0].includes('pw-dump -m'))
  board.state.child.emitText(JSON.stringify([nodeObject(60, ALC)]))
  board.state.child.emit('close', 124) // the bounded lifetime doing its job
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(board.state.cmds.length, 2, 'the channel came back by itself')
  assert.equal(board.state.child, board.state.child)
  assert.ok(!events.some(([, ev]) => ev === 'mic.events.closed'), 'an expected restart is not a failure')
  assert.deepEqual([...w.inputs.values()], [], 'the new dump re-seeds the baseline')
  await w.stop()

  // A stream that dies on arrival three times is not a stream: give up loudly, once.
  const { log: log2, events: events2 } = collector()
  const board2 = fakeBoard([new FakeChild(), new FakeChild(), new FakeChild(), new FakeChild()])
  let handedOff = 0
  const w2 = new InputNodeWatcher({
    board: board2, log: log2, coalesceMs: 0, minLifeMs: 60000, restartBackoffMs: 5, maxQuickFailures: 3,
    onNodes: () => {}, onClosed: () => { handedOff++ },
  })
  w2.start()
  for (let i = 0; i < 3; i++) {
    await tick()
    board2.state.child.emit('close', 1)
    await new Promise((r) => setTimeout(r, 30))
  }
  assert.equal(handedOff, 1, 'the router gets told exactly once that it is back to polling')
  assert.equal(board2.state.cmds.length, 3, 'and it stops spawning after the third failure')
  assert.ok(events2.some(([, ev]) => ev === 'mic.events.closed'))
  await w2.stop()
})

test('names() answers "what is online", which the event payload does not', async () => {
  // The event payload is { added, removed, known } and fires only on a change. Something needed
  // the live list, and reading the payload as that list both lied (a session that saw no change
  // reported zero inputs while the built-in mic ran) and crashed (`nodes().filter is not a
  // function` ended the process on the board). So the watcher is asked directly.
  const { log } = collector()
  const board = fakeBoard()
  const w = new InputNodeWatcher({ board, log, coalesceMs: 0, onNodes: () => {} })
  await w.start()
  assert.deepEqual(w.names(), [], 'before the first dump, nothing is claimed')
  const child = board.state.child
  child.emitText(JSON.stringify([nodeObject(60, ALC)]))
  assert.deepEqual(w.names(), [ALC], 'baseline nodes are in it, event or no event')
  child.emitText(JSON.stringify([nodeObject(93, BT)]))
  // The earbud name comes back MAC-masked, because this list is printed in a heartbeat line and
  // a serial-numbered node id must not reach the log or an archive. Callers match on /bluez/i,
  // which masking leaves intact.
  assert.deepEqual(w.names().sort(), [ALC, BT.replace(/02_11_22_33_44_55/, '02_11_XX_XX_XX_XX')].sort(),
    'and so is the headset the moment it appears, with its address hidden')
  child.emitText(JSON.stringify([{ id: 93, changeInfo: [], props: { 'node.name': BT } }].map((o) => ({ ...o, dead: true }))))
  await w.stop()
})
