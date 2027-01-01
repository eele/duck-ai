import test from 'node:test'
import assert from 'node:assert/strict'
import { startDeafWait } from '../src/listen/deafWait.js'

// The wait is the part of a session that has no timeout, so it must never be silent. These
// tests drive a clock rather than real time: "waited ten minutes" costs microseconds, and the
// assertions are about what a person watching the console would have seen.
//
// `sleep` advances the fake clock AND yields a macrotask, because a sleep that resolves
// immediately turns the wait loop into a busy microtask loop that starves every timer in the
// process -- which would hang the test runner instead of testing anything.
function harness(over = {}) {
  let t = 0
  const lines = []
  const logs = []
  const cap = over.cap ?? { child: null }
  const deps = {
    cap,
    now: () => t,
    sleep: async (ms) => {
      t += ms
      await new Promise((r) => setImmediate(r))
      if (over.arriveAt !== undefined && t >= over.arriveAt && !cap.child) cap.child = { pid: 99 }
    },
    write: (s) => lines.push(s),
    log: { info: (e, f) => logs.push([e, f]), warn: (e, f) => logs.push([e, f]) },
    cfg: { values: { 'listen.waitBeatS': over.beatS ?? 1, ...over.values } },
    lastNodes: () => over.nodes ?? [],
    router: over.router,
    gate: 'gate' in over ? over.gate : { name: 'alsa_input.aic3104' },
    want: 'airpods',
    waitS: 'waitS' in over ? over.waitS : -1,
  }
  return { deps, cap, lines, logs, w: startDeafWait(deps) }
}

const beatsOf = (h) => h.logs.filter(([e]) => e === 'mic.wait_beat')

test('the default wait does not end by itself', async () => {
  // Two minutes of fake clock with nothing arriving but the source at the end: the only thing
  // that stops this loop is a capture stream. There is no timeout inside the program to blame.
  const h = harness({ waitS: -1, beatS: 1, arriveAt: 125_000 })
  assert.equal(h.w.infinite, true)
  h.w.announce()
  const waited = await h.w.run()
  assert.equal(waited, 125_000, 'it waited the whole two minutes and then noticed the earbuds')
  assert.equal(h.w.timedOut(), false, '"timed out" is not something an unbounded wait can claim')
  assert.ok(beatsOf(h).length >= 100, `it proved it was alive the whole time: ${beatsOf(h).length} beats`)
  assert.equal(h.cap.child.pid, 99)
})

test('a positive budget still fails honestly, and says it timed out', async () => {
  const h = harness({ waitS: 3, beatS: 1 })
  const waited = await h.w.run()
  assert.equal(h.w.timedOut(), true)
  assert.ok(waited >= 3000, `waited ${waited}ms, expected the whole 3 s budget`)
  assert.equal(h.cap.child, null, 'and it never opened a stream while it waited')
})

test('the wait names which of the two waits this is', async () => {
  // (a) No headset node at all: the operator's move is to put the earbuds on.
  const a = harness({ waitS: 2, beatS: 1, nodes: ['alsa_input.platform-sound-aic3104.stereo-fallback'] })
  const s1 = a.w.state()
  assert.equal(s1.state, 'no_headset_node')
  assert.match(s1.hint, /戴上耳机/)
  await a.w.run()
  assert.ok(beatsOf(a).length >= 2, `2 heartbeats in a 2 s budget at 1 s, got ${beatsOf(a).length}`)
  assert.equal(beatsOf(a)[0][1].state, 'no_headset_node')
  assert.equal(beatsOf(a)[0][1].bounded, true, 'the log says which mode ran, so a bounded wait is visible')

  // (b) A node exists, the router measured it and said no. The operator's move is the profile.
  // This is the case the first version collapsed into (a) and then exited on.
  const b = harness({
    waitS: 2,
    beatS: 1,
    nodes: ['bluez_input.02-11-22-33-44-55.headset-head-unit', 'alsa_input.platform-sound-aic3104.stereo-fallback'],
    router: { lastRefusal: () => ({ kind: 'refuse', reason: 'digital_zero' }) },
  })
  const s2 = b.w.state()
  assert.equal(s2.state, 'node_present_unusable', 'the interesting case must not look like the boring one')
  assert.match(s2.hint, /a2dp-sink/, 'and it carries the instruction that fixes it')
  await b.w.run()
  assert.equal(beatsOf(b)[0][1].state, 'node_present_unusable')
  assert.equal(beatsOf(b)[0][1].reason, 'refuse:digital_zero', "the router's own reason travels to the console")
  assert.ok(b.lines.join('').includes('digital_zero'), 'in the human line too, not only the machine line')
  assert.ok(beatsOf(b).every(([, f]) => f.onboard_gate === 'muted by this session'))
})

test('a node that is present but not yet measured says so, instead of inventing a cause', async () => {
  const h = harness({
    waitS: 1, beatS: 1,
    nodes: ['bluez_input.02-11-22-33-44-55.headset-head-unit'],
    router: { lastRefusal: () => null },
  })
  const s = h.w.state()
  assert.equal(s.state, 'node_present_unusable')
  assert.match(s.reason, /还没给出原因/, 'a probe window that is still open is not a diagnosis')
})

test('one instruction, not five copies of it', async () => {
  const h = harness({ waitS: 6, beatS: 1 })
  h.w.announce()
  await h.w.run()
  const after = h.lines.slice(1).join('') // everything after the announcement
  const hints = (after.match(/戴上耳机/g) || []).length
  assert.equal(hints, 1, `${hints} copies of the same instruction read as ${hints} different problems`)
  assert.ok(beatsOf(h).length >= 4, `but the proof of life still repeats: ${beatsOf(h).length} beats`)
})

test('the wait owns up to the microphone it muted', async () => {
  const gated = harness({ waitS: 2, beatS: 1 })
  await gated.w.run()
  assert.equal(beatsOf(gated)[0][1].onboard_gate, 'muted by this session')

  const ungated = harness({ waitS: 2, beatS: 1, gate: null })
  await ungated.w.run()
  assert.equal(beatsOf(ungated)[0][1].onboard_gate, 'not gated',
    'a session must not claim to have muted something it never touched')
})
