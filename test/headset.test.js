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
import { ensureHeadset, findBtEnsureScript, planBtEnsure, btBudgetMs, wantsHeadset } from '../src/audio/headset.js'
import { DEFAULTS } from '../src/config.js'
import { Keepalive } from '../src/listen/audioSource.js'
import { findScript } from '../src/transport/scripts.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const FAKE = path.join(HERE, 'fixtures', 'fake_bt_ensure.sh')

// ---- how long the connect sequence is allowed to take -----------------------------------
{
  // Measured on the real board, 2026-12-31: one round with each=12 against an AirPods that is
  // not answering took ~46 s. The formula in use until then allowed 15 s per round, so the run
  // was killed at 135 s -- and what got cut was the last round plus the script's ranked advice
  // ("a phone is holding it / it fell asleep / the pairing is gone"), the only part a person can
  // act on. A timeout that fires before the diagnosis is worse than no timeout at all.
  const measuredRoundMs = 46_000
  const budget = btBudgetMs(3, 12)
  assert.ok(budget >= 3 * measuredRoundMs, `budget ${budget}ms must cover 3 measured rounds (${3 * measuredRoundMs}ms)`)
  assert.ok(btBudgetMs(1, 8) < btBudgetMs(3, 12), 'more retries, more budget')
  // ...and it must stay bounded: someone is standing in front of the duck waiting to be heard.
  assert.ok(budget <= 5 * 60_000, `budget ${budget}ms is too long to leave someone standing there`)
}

// ---- when do we attempt a connect at all -----------------------------------------------
// Every case here reads the *real* defaults, not `{}`. A plan function called with an empty
// values object is "configured however the test author guessed", which is how a default that
// flipped in src/config.js would keep these green while the shipped program did something else.
const VALUES = Object.fromEntries(Object.entries(DEFAULTS).map(([k, d]) => [k, d.def]))
const ON = { 'listen.btEnsure': true }
{
  // Startup connect is off in the shipped configuration: a session must not spend two minutes
  // paging an earbud that is in someone's pocket, and the event-driven mic router covers the
  // case that matters (it switches the moment the input node exists).
  assert.equal(DEFAULTS['listen.btEnsure'].def, false, 'startup connect must be opt-in')
  assert.equal(planBtEnsure('airpods', VALUES), null, 'with the shipped defaults, `start airpods` must not page the headset')
  assert.equal(planBtEnsure('auto', VALUES), null)

  // Turned on, an explicit headset input gets the full budget ...
  const strict = planBtEnsure('airpods', { ...VALUES, ...ON })
  assert.equal(strict.strict, true)
  assert.ok(strict.rounds >= 2, 'explicit headset input should get more than one attempt')

  // ... while auto stays quick, because auto also means "fall back to the board mic".
  const auto = planBtEnsure('auto', { ...VALUES, ...ON })
  assert.equal(auto.strict, false)
  assert.equal(auto.rounds, 1)

  // Never block a board-mic run on Bluetooth, under any setting of the switch.
  for (const word of ['onboard', 'aic3104', 'builtin', 'mic']) {
    assert.equal(planBtEnsure(word, { ...VALUES, ...ON }), null, `${word} must never go near Bluetooth`)
    // ... and the console must not tell a board-mic operator that the headset switch is off,
    // because that is the wrong lever for what they asked for.
    assert.equal(wantsHeadset(word), false, `${word} is not a headset request`)
  }
  assert.equal(wantsHeadset('auto'), false, 'auto is not a headset request either: it wants whichever mic answers')
  assert.equal(wantsHeadset('airpods'), true)
  assert.equal(planBtEnsure('airpods', { ...VALUES, 'listen.btEnsure': false }), null)

  // The budget is configurable, and a nonsense value must not produce a zero-length wait.
  assert.deepEqual(
    { rounds: planBtEnsure('airpods', { ...VALUES, ...ON, 'listen.btRounds': 5, 'listen.btEach': 20 }).rounds,
      each: planBtEnsure('airpods', { ...VALUES, ...ON, 'listen.btRounds': 5, 'listen.btEach': 20 }).each },
    { rounds: 5, each: 20 },
  )
  assert.ok(planBtEnsure('airpods', { ...VALUES, ...ON, 'listen.btRounds': 0 }).rounds >= 1)
}

// ---- script discovery ------------------------------------------------------------------
{
  // One place to look: this repository's scripts/. The discovery rule used to be a list of
  // candidate roots (an env var, the cwd, the package parent, a sibling checkout), whose
  // failure mode was finding the WRONG copy and working fine until it was deleted.
  const found = findBtEnsureScript()
  assert.ok(found.script.endsWith('bt_ensure.sh'), 'the shipped script must be locatable: ' + found.script)
  assert.ok(/duck-ai[\\/]scripts[\\/]bt_ensure\.sh$/.test(found.script.replace(/\\/g, '/')), 'it must come from this repo: ' + found.script)
  const miss = findBtEnsureScript('', '/nonexistent/bt_ensure.sh')
  assert.equal(miss.override, '/nonexistent/bt_ensure.sh', 'a bad override has to be reportable')
  assert.ok(!String(miss.script).startsWith('/nonexistent'), 'a non-existent override must fall back to the shipped one')
  assert.ok(miss.script.endsWith('bt_ensure.sh'), JSON.stringify(miss))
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

// ---- the keepalive has to be findable too ----------------------------------------------
// Same class of defect as the headset connect: the SCO keepalive is what stops a headset
// microphone from delivering digital zero, and the push path was gated on `asr.keepaliveScript`,
// whose default is empty -- so the shipped script could never be used unless the operator
// knew an undocumented variable existed. The symptom an operator actually saw was
// "not on board and asr.keepaliveScript is unset", i.e. a config complaint about a file
// that was in the package the whole time.
function fakeBoard({ onBoard = false, startExit = 0, startText = 'keepalive started pid=1' } = {}) {
  const calls = []
  return {
    calls,
    async exec(cmd, o = {}) {
      calls.push({ label: o.label, cmd })
      if (o.label === 'keepalive.check') return { text: onBoard ? 'YES' : 'NO', code: 0 }
      if (o.label === 'keepalive.locate') return { text: '/tmp/bt_keepalive.sh', code: 0 }
      if (o.label === 'keepalive.start') return { text: startText, code: startExit }
      return { text: '', code: 0 }
    },
    async put(p) {
      calls.push({ put: p })
      return { code: 0 }
    },
  }
}

{
  const board = fakeBoard()
  const ka = new Keepalive({ board })
  const r = await ka.start()
  const put = board.calls.find((c) => c.put)
  assert.ok(put, 'an empty asr.keepaliveScript must not block the push: ' + JSON.stringify(r))
  assert.match(put.put, /scripts[\\/]bt_keepalive\.sh$/)
  assert.equal(r.ok, true, JSON.stringify(r))
}

{
  // Still a real failure when the script genuinely is not in the package -- but it has to
  // name the file and the places it looked, not a config key.
  const board = fakeBoard()
  const ka = new Keepalive({ board, remote: '/tmp/nope_keepalive.sh', pkgDir: '/nonexistent-package-root' })
  const r = await ka.start()
  assert.equal(r.ok, false)
  assert.match(r.why, /nope_keepalive\.sh/)
  // The failure must name where it looked and what to set. The old assertion demanded two or
  // more candidate roots, which was only true because the search spanned other checkouts; with
  // one place to look, demanding a long list would push the code back toward searching.
  assert.ok(r.tried?.length >= 1, 'the failure should show where it looked: ' + JSON.stringify(r))
  assert.ok(r.tried.every((t) => typeof t === 'string' && t.length > 0), JSON.stringify(r.tried))
  assert.match(r.why, /asr\.keepaliveScript|DUCK_KEEPALIVE_SCRIPT/, 'and say what to set instead')
}

{
  // Both shell helpers ship in this repository's scripts/ now; the failure mode this guards is
  // a silent empty path, which on the board means the Bluetooth helper never ran.
  assert.match(findScript('bt_ensure.sh').script, /scripts[\\/]bt_ensure\.sh$/)
  assert.match(findScript('bt_keepalive.sh').script, /scripts[\\/]bt_keepalive\.sh$/)
  assert.match(findScript('duckssh.sh').script, /src[\\/]transport[\\/]duckssh\.sh$/)
  assert.equal(findScript('definitely_not_shipped.sh').script, '')
}

console.log('headset ok')
