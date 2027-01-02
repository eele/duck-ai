// The body tools as the model sees them: what exists, what is absent, and what each call
// hands back. Motion is OFF in every shape here except where a test says otherwise -- the
// default build is a duck on a bench, and the tool list is the safety mechanism (D-4).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DuckBrain, makeLookTool } from '../src/agent/brain.js'
import { bodyDirective, HEAD_POSE } from '../src/agent/persona.js'
import { makeMotionTools, senseText } from '../src/agent/tools.js'
import { moneyWords } from '../src/robot/battery.js'

const VALUES = { 'vision.enabled': true, 'vision.tool': true }
const rec = () => () => {}
const LOG = { info: rec(), warn: rec(), debug: rec(), error: rec(), req: rec(), res: rec(), log: rec() }

function speaker() {
  return { start() {}, stop() {}, setInterrupt() {}, enqueue() {}, finishTurn() {}, idle: async () => {}, beginTurn() {}, halt: async () => [], busy: () => false, activeSentence: () => '', stopAll: async () => [], stats: () => ({}) }
}
function agent() {
  return { subscribe() {}, steer() {}, abort() {}, prompt: async () => {} }
}
/** A Robot stand-in: same surface as src/robot/robot.js, with counters for what got called. */
function fakeRobot({ motion = false, volts = 7.72 } = {}) {
  const calls = { halt: 0, head: 0, steps: [] }
  const robot = {
    motionEnabled: motion,
    connected: motion,
    motion: motion ? { step: async (i) => { calls.steps.push(i); return { ok: true, stopped_by: 'target', moved_m: 0.2, yaw_rad: 0, fwd_m: 0.2, lat_m: 0, ms: 1200, plan: { targetM: 0.2, targetRad: 0 } } } } : null,
    sense: async () => ({ battery: { ok: true, volts, band: 'enough', age_s: 0 }, fallen: false, limp: false, picked_up: false, state_age_ms: 40, odom: { position: [0, 0, 0], yaw: 0 }, head: { pitch: 0, yaw: 0 }, tof: { ok: true, center_mm: 650, min_mm: 400, near_cells: 0 }, mode: 'held', limited_by: ['deadman'] }),
    battery: async () => ({ ok: true, volts, band: 'enough', age_s: 0, source: 'robot.health' }),
    tof: async () => ({ ok: true }),
    headTurn: async () => { calls.head++; return { ok: true } },
    halt: async () => { calls.halt++; return { halted: true } },
    bodyHint: () => ({ hasBody: true, canMove: motion, fallen: false, battery: motion ? null : `还剩${moneyWords(volts)}，还够走。`, roomMm: 650, headTurns: motion }),
    close: async () => {},
  }
  return { robot, calls }
}

function brain(values, robot) {
  return new DuckBrain({ values: { ...VALUES, ...values }, log: LOG, speaker: speaker(), camera: {}, agent: agent(), robot })
}

const names = (b) => b.tools.map((t) => t.name)

test('no robot: the tool list is the eye tool alone, and no body note is written into the context', async () => {
  const b = brain({}, null)
  assert.deepEqual(names(b), ['duck_look'])
  assert.equal(b.headTurns, false)
  const ctx = await b.transformContext([{ role: 'user', content: '你好' }])
  assert.ok(!ctx.some((m) => m.role === 'system' && /Battery as of|You have a body/.test(m.content)))
})

test('robot with motion off (the default build): sense and battery exist, motion tools do not, duck_look has no `where` (D-4, D-10)', () => {
  const { robot } = fakeRobot({ motion: false })
  const b = brain({}, robot)
  assert.deepEqual(names(b), ['duck_look', 'duck_sense', 'duck_battery'])
  assert.equal(b.headTurns, false)
  const look = b.tools[0]
  assert.deepEqual(Object.keys(look.parameters.properties), [], 'no `where` in the schema when the head is not drivable')
  assert.deepEqual(look.prepareArguments({ where: 'left' }), {}, 'and a stray `where` from the model is dropped')
  assert.ok(!/cannot turn/.test(look.description))
  assert.equal(b.tools.find((t) => t.name === 'duck_sense').parameters.required.length, 0)
  assert.deepEqual(makeMotionTools(robot, {}), [])
})

test('motion on: the four step tools appear, take intent only, and never velocity', () => {
  const { robot } = fakeRobot({ motion: true })
  const b = brain({}, robot)
  assert.deepEqual(names(b), ['duck_look', 'duck_sense', 'duck_battery', 'duck_approach', 'duck_back_off', 'duck_turn', 'duck_sidestep'])
  const approach = b.tools.find((t) => t.name === 'duck_approach')
  assert.deepEqual(Object.keys(approach.parameters.properties), ['how_far'])
  assert.ok(!/vx|vyaw|velocity/i.test(approach.description))
  assert.deepEqual(approach.prepareArguments({ how_far: 'moon' }), { how_far: 'near' })
  const turn = b.tools.find((t) => t.name === 'duck_turn')
  assert.deepEqual(turn.prepareArguments({}), { direction: 'left', size: 'small' })
  // motion.tool=false removes the step tools even with motion on
  assert.deepEqual(names(brain({ 'motion.tool': false }, robot)), ['duck_look', 'duck_sense', 'duck_battery'])
})

test('duck_battery hands the model the sentence, formed from volts, not volts (D-11)', async () => {
  const { robot } = fakeRobot({ volts: 7.72 })
  const b = brain({}, robot)
  const r = await b.tools.find((t) => t.name === 'duck_battery').execute('x', {})
  assert.equal(r.content[0].text, '说：还剩七块七毛二，还够走。')
  assert.equal(r.details.volts, 7.72)
  assert.equal(r.details.speech, '还剩七块七毛二，还够走。')
  assert.ok(!/伏|%/.test(r.content[0].text))
  // stale reading → the sentence without a number, and the model is told to repeat only that
  robot.battery = async () => ({ ok: false, volts: null, band: 'unknown' })
  const r2 = await b.tools.find((t) => t.name === 'duck_battery').execute('x', {})
  assert.equal(r2.content[0].text, '说：这会儿说不准，我没读到电量。')
})

test('duck_sense text carries the money line and the room, never volts', async () => {
  const { robot } = fakeRobot({ volts: 7.72 })
  const b = brain({}, robot)
  const r = await b.tools.find((t) => t.name === 'duck_sense').execute('x', {})
  assert.match(r.content[0].text, /电量：还剩七块七毛二，还够走。/)
  assert.match(r.content[0].text, /前方 ToF：中心 650 mm/)
  assert.ok(!/伏/.test(r.content[0].text), 'volts stay in details')
  assert.equal(r.details.battery.volts, 7.72)
})

test('a step tool returns numbers the model can quote, and a gated step says why in words', async () => {
  const { robot, calls } = fakeRobot({ motion: true })
  const b = brain({}, robot)
  const r = await b.tools.find((t) => t.name === 'duck_approach').execute('x', { how_far: 'far' })
  assert.match(r.content[0].text, /往前走了 0\.2 m/)
  assert.deepEqual(calls.steps, [{ kind: 'approach', size: 'far' }])
  robot.motion.step = async () => ({ ok: false, stopped_by: 'battery-volts', volts: 6.7, moved_m: 0, yaw_rad: 0, ms: 5 })
  const g = await b.tools.find((t) => t.name === 'duck_approach').execute('x', {})
  assert.match(g.content[0].text, /电量过闸门线以下，今天少动/)
  assert.ok(!/6\.7|伏/.test(g.content[0].text))
})

test('head turns need BOTH motion and camera.head.turns: only then does duck_look grow `where`', () => {
  const on = fakeRobot({ motion: true }).robot
  assert.deepEqual(Object.keys(brain({}, on).tools[0].parameters.properties), [])
  const ht = brain({ 'camera.head.turns': true }, on)
  assert.equal(ht.headTurns, true)
  assert.deepEqual(Object.keys(ht.tools[0].parameters.properties), ['where'])
  assert.match(ht.tools[0].description, /`where` left\/right/)
  assert.deepEqual(ht.tools[0].prepareArguments({ where: 'sideways' }), { where: 'front' })
  // motion off + head.turns on → still no `where` (a servo is a servo)
  assert.deepEqual(Object.keys(brain({ 'camera.head.turns': true }, fakeRobot().robot).tools[0].parameters.properties), [])
  assert.deepEqual(HEAD_POSE.left, { yaw: 0.6, pitch: 0, roll: 0, neck: 0, text: '往左' })
})

test('a stop word stops the body before the voice when motion is on, and opens nothing when it is off', async () => {
  const off = fakeRobot({ motion: false })
  const bOff = brain({}, off.robot)
  const r1 = await bOff.interrupt('停')
  assert.deepEqual(r1.body, { halted: false, why: 'motion-disabled' })
  assert.equal(off.calls.halt, 0, 'no halt() call reaches the robot when motion is off: no tunnel for a stop word')
  const on = fakeRobot({ motion: true })
  const bOn = brain({}, on.robot)
  const order = []
  on.robot.halt = async () => { order.push('body'); return { halted: true } }
  bOn.speaker.halt = async () => { order.push('voice'); return [] }
  const r2 = await bOn.interrupt('停')
  assert.deepEqual(order, ['body', 'voice'])
  assert.equal(r2.body.halted, true)
  // motion on but not connected → nothing sent, nothing thrown
  const nc = fakeRobot({ motion: true })
  nc.robot.connected = false
  const r3 = await brain({}, nc.robot).interrupt('停')
  assert.deepEqual(r3.body, { halted: false, why: 'not-connected' })
  assert.equal(nc.calls.halt, 0)
})

test('the body note: fallen forbids motion; off promises nothing; on states the step limits; battery rides along as money', async () => {
  assert.equal(bodyDirective({ hasBody: false }), '')
  assert.match(bodyDirective({ hasBody: true, fallen: true }), /Do not call any motion tool/)
  const off = bodyDirective({ hasBody: true, canMove: false, battery: '还剩七块七毛二，还够走。', roomMm: 650, headTurns: false })
  assert.match(off, /walking is switched off/)
  assert.match(off, /Battery as of the last read: 「还剩七块七毛二，还够走。」/)
  assert.match(off, /clear for about 0\.7 m/)
  assert.match(off, /straight ahead/)
  const on = bodyDirective({ hasBody: true, canMove: true, battery: null, roomMm: 200, headTurns: true })
  assert.match(on, /at most 30 cm/)
  assert.match(on, /\(under 30 cm\): do not walk forward/)
  assert.match(on, /`where`/)
  // in the context: present with a robot, absent without
  const withRobot = brain({}, fakeRobot().robot)
  const ctx = await withRobot.transformContext([{ role: 'user', content: '你好' }])
  const note = ctx.find((m) => m.role === 'system' && /You have a body/.test(m.content))
  assert.ok(note, 'body note is in the context when a robot is wired')
})

test('senseText with no ToF and a fallen duck still reads as a sentence', () => {
  const s = senseText({ fallen: true, battery: { ok: false }, tof: { ok: false, reason: 'curl exit 7' }, state_age_ms: 12 })
  assert.match(s, /已摔倒/)
  assert.match(s, /电量：没读到/)
  assert.match(s, /前方 ToF：没读到/)
})

// ---------------------------------------------------------------- preamble before a tool call

/** A speaker that models the real queue: q[0] is playing, the rest wait; dropQueued() keeps
 *  q[0]; advance() is the player finishing a sentence. */
function recordingSpeaker() {
  const sp = speaker()
  sp.q = []
  sp.done = []
  sp.enqueue = (s) => { sp.q.push(s) }
  sp.dropQueued = (reason) => { const n = Math.max(0, sp.q.length - 1); sp.q = sp.q.slice(0, 1); sp.dropped = (sp.dropped ?? 0) + n; return n }
  sp.advance = () => { if (sp.q.length) sp.done.push(sp.q.shift()) }
  sp.halt = async () => { sp.q = []; return [] }
  Object.defineProperty(sp, 'playing', { get: () => sp.q[0] ?? null })
  return sp
}
const drain = (sp) => { while (sp.q.length) sp.advance() }
const td = (delta, content) => ({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta }, message: { role: 'assistant', content } })
const tcs = (name, content, contentIndex = 1) => ({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_start', contentIndex }, message: { role: 'assistant', content } })
const mend = (content) => ({ type: 'message_end', message: { role: 'assistant', content, stopReason: 'toolUse' } })
/** Drive brain.say() with a scripted event stream, the way agent.test.js does. */
async function drive(brain, script, text = '你还剩多少钱') {
  brain.agent.prompt = async () => { for (const ev of script) brain._onEvent(ev) }
  return brain.say(text)
}

test('quietBefore is a property of the read-only tools only', () => {
  const { robot } = fakeRobot({ motion: true })
  const b = brain({}, robot)
  const q = Object.fromEntries(b.tools.map((t) => [t.name, t.quietBefore === true]))
  assert.deepEqual(q, { duck_look: false, duck_sense: true, duck_battery: true, duck_approach: false, duck_back_off: false, duck_turn: false, duck_sidestep: false })
  assert.match(b.tools.find((t) => t.name === 'duck_battery').description, /say nothing before the call/)
})

test('text streamed before duck_battery is not spoken; the sentence in flight is left to finish and logged', async () => {
  const { robot } = fakeRobot()
  const b = brain({}, robot)
  const sp = recordingSpeaker()
  b.speaker = sp
  const warns = []
  b.log = { ...LOG, warn: (ev, d) => warns.push([ev, d]), info: rec(), debug: rec(), error: rec(), req: rec(), res: rec(), log: rec() }
  const pre = [{ type: 'text', text: '我瞅一眼电量。再等等' }]
  await drive(b, [
    td('我瞅一眼电量。', [{ type: 'text', text: '我瞅一眼电量。' }]),   // complete sentence: starts playing
    td('再等等', pre),                                                     // buffered half-sentence
    tcs('duck_battery', [...pre, { type: 'toolCall', id: 'c1', name: 'duck_battery', arguments: {} }]),
    td('，马上。', [...pre, { type: 'toolCall', id: 'c1', name: 'duck_battery', arguments: {} }]), // same message after the call: muted
    mend([...pre, { type: 'toolCall', id: 'c1', name: 'duck_battery', arguments: {} }]),
    td('还剩七块七毛二，还够走。', [{ type: 'text', text: '还剩七块七毛二，还够走。' }]),          // the answer message: spoken
    { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '还剩七块七毛二，还够走。' }], stopReason: 'stop' } },
  ])
  assert.deepEqual(sp.q, ['我瞅一眼电量。', '还剩七块七毛二，还够走。'], 'in flight: the preamble sentence; queued: the answer and nothing else')
  assert.ok(!sp.q.some((s) => /再等等|马上/.test(s)), 'the buffered half-sentence did not merge into the answer')
  drain(sp)
  assert.deepEqual(sp.done, ['我瞅一眼电量。', '还剩七块七毛二，还够走。'])
  assert.equal(b.preamblesDropped, 1)
  const w = warns.find(([ev]) => ev === 'brain.preamble_dropped')
  assert.ok(w, 'the drop is logged')
  assert.deepEqual([w[1].tool, w[1].playing, w[1].buffered > 0], ['duck_battery', true, true])
  assert.equal(b._mutePreamble, false, 'unmuted once the answer message began')
})

test('a second preamble sentence that is only queued is dropped outright', async () => {
  const { robot } = fakeRobot()
  const b = brain({}, robot)
  const sp = recordingSpeaker()
  b.speaker = sp
  b.log = { ...LOG, warn: rec() }
  const pre = [{ type: 'text', text: '我瞅一眼电量。马上就好。' }]
  await drive(b, [
    td('我瞅一眼电量。马上就好。', pre),
    tcs('duck_sense', [...pre, { type: 'toolCall', id: 'c2', name: 'duck_sense', arguments: {} }]),
    mend([...pre, { type: 'toolCall', id: 'c2', name: 'duck_sense', arguments: {} }]),
    td('前面空着。', [{ type: 'text', text: '前面空着。' }]),
    { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '前面空着。' }], stopReason: 'stop' } },
  ])
  assert.deepEqual(sp.q, ['我瞅一眼电量。', '前面空着。'], 'first sentence was already playing; the queued second one is gone')
  drain(sp)
  assert.deepEqual(sp.done, ['我瞅一眼电量。', '前面空着。'])
  assert.equal(b.preamblesDropped, 1)
})

test('duck_look keeps its 「我看一下」: only quietBefore tools mute', async () => {
  const { robot } = fakeRobot()
  const b = brain({}, robot)
  const sp = recordingSpeaker()
  b.speaker = sp
  b.log = { ...LOG, warn: rec() }
  const pre = [{ type: 'text', text: '我看一下啊。' }, { type: 'toolCall', id: 'c3', name: 'duck_look', arguments: {} }]
  await drive(b, [
    td('我看一下啊。', [{ type: 'text', text: '我看一下啊。' }]),
    tcs('duck_look', pre),
    mend(pre),
    td('桌上有三个杯子。', [{ type: 'text', text: '桌上有三个杯子。' }]),
    { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '桌上有三个杯子。' }], stopReason: 'stop' } },
  ])
  assert.deepEqual(sp.q, ['我看一下啊。', '桌上有三个杯子。'])
  drain(sp)
  assert.deepEqual(sp.done, ['我看一下啊。', '桌上有三个杯子。'])
  assert.equal(b.preamblesDropped, 0)
  assert.equal(b._mutePreamble, false)
})

test('a new turn starts unmuted even if the last one ended mid-preamble', async () => {
  const { robot } = fakeRobot()
  const b = brain({}, robot)
  const sp = recordingSpeaker()
  b.speaker = sp
  b.log = { ...LOG, warn: rec() }
  const pre = [{ type: 'text', text: '等等。' }, { type: 'toolCall', id: 'c4', name: 'duck_battery', arguments: {} }]
  await drive(b, [td('等等。', [{ type: 'text', text: '等等。' }]), tcs('duck_battery', pre), mend(pre)])
  assert.equal(b._mutePreamble, true, 'turn ended while muted')
  await drive(b, [td('你好呀。', [{ type: 'text', text: '你好呀。' }]), { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '你好呀。' }], stopReason: 'stop' } }], '你好')
  drain(sp)
  assert.equal(sp.done.at(-1), '你好呀。', 'the next turn speaks normally')
})

test('nothing said before the call: the backstay stays quiet and counts nothing', async () => {
  const { robot } = fakeRobot()
  const b = brain({}, robot)
  const sp = recordingSpeaker()
  b.speaker = sp
  const warns = []
  b.log = { ...LOG, warn: (ev, d) => warns.push([ev, d]), debug: rec() }
  const tc = [{ type: 'toolCall', id: 'c5', name: 'duck_battery', arguments: {} }]
  await drive(b, [tcs('duck_battery', tc, 0), mend(tc), td('只剩七块二，得加钱了。', [{ type: 'text', text: '只剩七块二，得加钱了。' }]), { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '只剩七块二，得加钱了。' }], stopReason: 'stop' } }])
  drain(sp)
  assert.deepEqual(sp.done, ['只剩七块二，得加钱了。'])
  assert.equal(b.preamblesDropped, 0)
  assert.ok(!warns.some(([ev]) => ev === 'brain.preamble_dropped'), 'no warn when there was nothing to drop')
})
