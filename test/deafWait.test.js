import test from 'node:test'
import assert from 'node:assert/strict'
import { startDeafWait, refusalHint } from '../src/listen/deafWait.js'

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

  // (b) A node exists, the router measured it and said no. The operator's move depends on WHY.
  // This test used to assert the hint was "a2dp-sink" for every refusal - and a live run with a
  // healthy mSBC link, uplink not yet open, digital_zero, told the user to go set a card profile
  // that was already right. The hint is now a function of the router's reason.
  const b = harness({
    waitS: 2,
    beatS: 1,
    nodes: ['bluez_input.02-11-22-33-44-55.headset-head-unit', 'alsa_input.platform-sound-aic3104.stereo-fallback'],
    router: { lastRefusal: () => ({ kind: 'refuse', reason: 'digital_zero' }) },
  })
  const s2 = b.w.state()
  assert.equal(s2.state, 'node_present_unusable', 'the interesting case must not look like the boring one')
  assert.match(s2.hint, /塞实/, 'digital zero is about wearing')
  assert.doesNotMatch(s2.hint, /a2dp/, 'and not a guess about the profile')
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

test('a heartbeat cannot kill the session, even when it is handed the wrong shape', async () => {
  // Exactly what ended the process on the board at 19:12:15: the watcher's event payload
  // { added, removed, known } was passed where a list of live node names was contracted, and the
  // first beat that touched it threw `nodes(...).filter is not a function` out through run() and
  // took the whole conversation with it. A heartbeat is the worst possible place for that - it
  // fires whether or not anything is happening. Now it reports its own blindness and keeps going.
  const h = harness({ nodes: { added: [], removed: [], known: ['bluez_input.x.0'] } })
  const st = h.w.state()
  assert.equal(st.state, 'node_list_unreadable', 'an unreadable evidence source names itself')
  assert.ok(String(st.hint).includes('接线'), 'and says it is a wiring bug, not a hardware fault')
  assert.ok(String(st.detail[0]).includes('known=1'), 'it even reports how big the payload it got was')

  // And the proof that matters: a beat with that state must not throw. Before, this line killed
  // the session; a session that cannot read its own evidence still gets to keep waiting.
  // Three beats on a fake clock, bounded by waitS so the loop ends: none of them may throw.
  const wait = harness({ nodes: { added: [], removed: [], known: [] }, beatS: 1000, waitS: 2500 })
  await wait.w.run()
  assert.ok(beatsOf(wait).length >= 2, `the beat still printed: ${beatsOf(wait).length}`)
  assert.match(beatsOf(wait)[0][1].state, /node_list_unreadable/)
})

test('the heartbeat distinguishes "no earbud node" from "node here, cannot measure through it"', async () => {
  // The distinction the user needed at 19:12: the node had come back and the probe had read
  // rms=7.4/voiced=0. "等它出现" was a lie by then; the console has to say 出现了但听不见 and give
  // the router's own reason, because the two cases need different hands (put them on / open the
  // lid, versus check the profile and the mic gain).
  const none = harness({ nodes: ['alsa_input.platform-sound-aic3104.stereo-fallback'] })
  assert.equal(none.w.state().state, 'no_headset_node')

  const here = harness({
    nodes: ['bluez_input.A0_9D_22_33_44_55.0', 'alsa_input.platform-sound-aic3104.stereo-fallback'],
    router: { lastRefusal: () => ({ src: 'bluez_input.A0_9D_22_33_44_55.0', reason: 'digital_zero', at: 0 }) },
  })
  const st = here.w.state()
  assert.equal(st.state, 'node_present_unusable', 'a node that exists but cannot be measured is a fault, not a wait')
  assert.match(String(st.reason), /digital_zero/, 'the router reason travels with the state')
  assert.match(String(st.hint), /数字零|profile/)
})

test('the beat line cannot be misread as a contradiction', async () => {
  // `inputs=1 nodes=[]` was printed while the built-in mic was online: the first number counts
  // every input node, the second listed only the earbud ones. Two numbers with names that invite
  // reading them as the same quantity is how a correct log looks like a bug.
  const h = harness({ nodes: ['alsa_input.platform-sound-aic3104.stereo-fallback'], beatS: 1, waitS: 5 })
  await h.w.run()
  const beats = beatsOf(h)
  assert.ok(beats.length >= 1, 'it printed')
  const beat = beats[0][1]
  assert.equal(beat.inputs, 1, 'every input node, including the built-in mic')
  assert.deepEqual(beat.headset_nodes, [], 'under its own name: earbud nodes only')
  assert.equal(beat.nodes, undefined, 'the ambiguous name is gone, not kept as an alias')
})

test('the hint follows the reason the router gave, never a guess', () => {
  // A live run: mSBC link healthy and RUNNING, uplink not open yet, router said digital_zero -
  // and the heartbeat told the user "profile 多半停在 a2dp-sink" and to go set a card profile
  // that was already right. The hint is a function of the refusal, nothing else.
  assert.match(refusalHint({ reason: 'digital_zero' }), /塞实/, 'digital zero is about wearing, and says so')
  assert.doesNotMatch(refusalHint({ reason: 'digital_zero' }), /a2dp|profile/, 'it does not send people to fix a profile')
  assert.match(refusalHint({ reason: 'no_audio' }), /再量/)
  assert.match(refusalHint({ reason: 'deader_than_current' }), /比现在用的麦还安静/)
  assert.match(refusalHint({ reason: 'exclusive_conflict' }), /start onboard/)
  assert.match(refusalHint({ reason: 'something_new' }), /something_new/, 'an unknown reason is named, not hidden')
  assert.match(refusalHint(null), /探针/, 'no refusal yet: say that, do not invent one')
  assert.doesNotMatch(refusalHint(null), /a2dp|profile/)
})
