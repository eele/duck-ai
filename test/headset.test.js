/**
 * Forcing the headset connection at startup.
 *
 * `start airpods` used to probe for a bluez_input node and quit when there wasn't one.
 * These tests pin the three things that had to change: the decision of *when* to attempt a
 * connect (which is the only place a minute of Bluetooth waiting can sneak into a startup
 * path), the fact that the script's guidance reaches the console *while* it runs, and that
 * a missing/failing script degrades into a message instead of an exception.
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureHeadset, findBtEnsureScript, planBtEnsure } from '../src/audio/headset.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const FAKE = path.join(HERE, 'fixtures', 'fake_bt_ensure.sh')

// ---- when do we attempt a connect at all -----------------------------------------------
{
  // Explicit headset input: the person asked for the AirPods, so spending the retry budget
  // reconnecting them is what they want.
  const strict = planBtEnsure('airpods', {})
  assert.equal(strict.strict, true)
  assert.ok(strict.rounds >= 2, 'explicit headset input should get more than one attempt')

  // auto means "headset if it is there, board mic otherwise", so it must stay quick.
  const auto = planBtEnsure('auto', {})
  assert.equal(auto.strict, false)
  assert.equal(auto.rounds, 1)

  // Never block a board-mic run on Bluetooth.
  assert.equal(planBtEnsure('onboard', {}), null)
  assert.equal(planBtEnsure('aic3104', {}), null)
  assert.equal(planBtEnsure('airpods', { 'listen.btEnsure': false }), null)

  // The budget is configurable, and a nonsense value must not produce a zero-length wait.
  assert.deepEqual(
    { rounds: planBtEnsure('airpods', { 'listen.btRounds': 5, 'listen.btEach': 20 }).rounds,
      each: planBtEnsure('airpods', { 'listen.btRounds': 5, 'listen.btEach': 20 }).each },
    { rounds: 5, each: 20 },
  )
  assert.ok(planBtEnsure('airpods', { 'listen.btRounds': 0 }).rounds >= 1)
}

// ---- script discovery ------------------------------------------------------------------
{
  const found = findBtEnsureScript(process.env.DUCK_PKG_DIR || '/c/Users/ele/Tea/home/duck')
  assert.ok(found.script.endsWith('bt_ensure.sh'), 'the package script must be locatable: ' + found.script)
  const miss = findBtEnsureScript('/nonexistent', '/nonexistent/bt_ensure.sh')
  assert.equal(miss.script, '')
  assert.equal(miss.override, '/nonexistent/bt_ensure.sh', 'a bad override has to be reportable')
}

// ---- running it ------------------------------------------------------------------------
{
  const lines = []
  const r = await ensureHeadset({ script: FAKE, rounds: 3, each: 12, env: { FAKE_BT_EXIT: '0' }, onLine: (l) => lines.push(l) })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.match(r.out, /bluez_input/)
  assert.match(lines[0], /rounds=3 each=12/, 'the script must be passed the retry budget')
  assert.ok(lines.length >= 4, `progress lines stream as they arrive, got ${lines.length}`)
}

{
  // The failure path is the one an operator reads: the script's own diagnosis has to be in
  // the note, not only in a log line nobody looks at.
  const r = await ensureHeadset({ script: FAKE, rounds: 1, each: 3, env: { FAKE_BT_EXIT: '2' } })
  assert.equal(r.ok, false)
  assert.equal(r.code, 2)
  assert.match(r.note, /仍然没有输入节点|被手机占住/, 'note should carry the diagnosis, got: ' + r.note)
}

{
  // A missing script must not throw: `auto` has a board mic to fall back to.
  const r = await ensureHeadset({ script: '' })
  assert.equal(r.ok, false)
  assert.match(r.note, /bt_ensure\.sh/)
}

{
  // A hung script must not hang startup forever.
  const started = Date.now()
  const r = await ensureHeadset({ script: FAKE, rounds: 1, each: 3, timeoutSec: 1, env: { FAKE_BT_SLOW: '1', FAKE_BT_EXIT: '0' } })
  assert.equal(r.ok, false)
  assert.match(r.note, /超时/)
  assert.ok(Date.now() - started < 8000, 'the timeout actually fired')
}

console.log('headset ok')
