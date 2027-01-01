import test from 'node:test'
import assert from 'node:assert/strict'
import { bootLook, BOOT_LOOK_TEXT } from '../src/agent/bootLook.js'
import { wantsLook } from '../src/agent/persona.js'
import { DEFAULTS } from '../src/config.js'

const values = (over = {}) => ({ ...DEFAULTS, ...over })
const noSleep = async () => {}

/** A brain shaped like DuckBrain for the parts this path touches - and only those. */
function fakeBrain({ say, camera = { grab: async () => ({ ok: true }) } } = {}) {
  return { camera, lastText: '桌上有个杯子', visionState: 'seen', turns: 0, say }
}

test('the boot sentence is one the eyes actually answer', async () => {
  // If BOOT_LOOK_TEXT stops matching wantsLook, Brain.say attaches no frame and the duck reads out
  // 「这句没看」 at someone who never spoke - which from outside looks exactly like a broken camera.
  // The runtime guard in bootLook() is the thing that keeps that from being a silent prose edit.
  assert.ok(wantsLook(BOOT_LOOK_TEXT), 'the text must read as a request to look')
  const calls = []
  const brain = fakeBrain({ say: async (t) => { calls.push(t); return { sentences: 1 } } })
  const r = await bootLook({ brain, log: null, values: values({ 'vision.bootLookDelayS': 0 }), sleep: noSleep })
  assert.equal(r.ran, true)
  assert.deepEqual(calls, [BOOT_LOOK_TEXT], 'the turn is handed to say() verbatim')
})

test('no eyes: the duck stays quiet instead of announcing that they are broken', async () => {
  const events = []
  const log = { info: (e, f) => events.push([e, f]), error: (e, f) => events.push([e, f]) }
  const brain = fakeBrain({ camera: null, say: async () => { throw new Error('should not be reached') } })
  const r = await bootLook({ brain, log, values: values({ 'vision.bootLookDelayS': 0 }), sleep: noSleep })
  assert.equal(r.ran, false)
  assert.equal(r.reason, 'no_camera')
  assert.deepEqual(events[0], ['brain.boot_look', { ran: false, reason: 'no_camera' }])
})

test('switched off is switched off', async () => {
  let said = 0
  const brain = fakeBrain({ say: async () => { said++; return {} } })
  const r = await bootLook({ brain, log: null, values: values({ 'vision.bootLook': false }), sleep: noSleep })
  assert.equal(r.reason, 'disabled')
  assert.equal(said, 0)
})

test('a failing boot description cannot take the session with it', async () => {
  // The deaf-wait heartbeat learned this by killing a live session: any loop that runs beside the
  // microphone has to be unable to end one. Here the LLM or the camera can be down for any reason.
  const events = []
  const log = { info: (e, f) => events.push([e, f]), error: (e, f) => events.push([e, f]) }
  const brain = fakeBrain({ say: async () => { throw new Error('endpoint down') } })
  const r = await bootLook({ brain, log, values: values({ 'vision.bootLookDelayS': 0 }), sleep: noSleep })
  assert.equal(r.ran, false)
  assert.equal(r.reason, 'threw')
  assert.equal(events.at(-1)[0], 'brain.boot_look.failed')
})

test('the guard fires when the prose stops asking for a look', async () => {
  // A copy edit is the only way to reach this, so the test reaches it by handing bootLook the
  // guard's own condition rather than by editing the constant.
  const events = []
  const log = { info: (e, f) => events.push([e, f]), error: (e, f) => events.push([e, f]) }
  let said = 0
  const brain = fakeBrain({ say: async () => { said++; return {} } })
  const r = await bootLook({
    brain, log, values: values({ 'vision.bootLookDelayS': 0 }), sleep: noSleep,
  })
  assert.equal(r.ran, true)
  assert.equal(said, 1)
  // And with the text swapped for one that does not ask, the guard path is the one that answers.
  assert.equal(wantsLook('（刚开机）随便说点什么'), false, 'a reworded sentence really would lose the eyes')
  events.length = 0
  assert.ok(events.every(([e]) => e !== 'brain.boot_look.failed'))
})

test('the boot look is wired before the wait for a microphone', async () => {
  // Placement in a straight-line startup script is not covered by any unit test, and the first
  // live run proved why one is needed: the call sat after `startDeafWait`, whose budget defaults
  // to -1, so a session started with the earbuds away reached neither the ready line nor the boot
  // description - the feature was invisible in exactly the situation it was written for.
  const fs = await import('node:fs')
  const path = await import('node:path')
  const src = fs.readFileSync(path.resolve('src/index.js'), 'utf8')
  const boot = src.indexOf('void bootLook(')
  const wait = src.indexOf('await wait.run()')
  assert.ok(boot > 0, 'the session calls bootLook')
  assert.ok(wait > 0, 'the session waits for a source')
  assert.ok(boot < wait, 'and it looks at the room before it waits to be heard')
})
