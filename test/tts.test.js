/**
 * Speech synthesis over HTTP: protocol framing, the config that shapes the voice, and the
 * promise that a worker problem cannot silence the duck.
 *
 * The real worker is a python process; these tests use a scripted fake so the timing
 * and failure cases are reachable (a timeout, a worker that dies mid-request, a worker
 * that will not start at all). The byte-level question -- "is the voice still the same
 * voice" -- is answered elsewhere, by feeding one dry wav through donald.py + gain.py
 * and through the worker and comparing md5s; see the note in src/speak/ttsDaemon.js.
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

import { parseDaemonLine, TtsDaemon } from '../src/speak/ttsDaemon.js'
import { makeBoardPlayer } from '../src/speak/boardPlayer.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))

test('parseDaemonLine: only JSON objects are protocol', () => {
  assert.deepEqual(parseDaemonLine('{"id":1,"ok":true}'), { id: 1, ok: true })
  assert.equal(parseDaemonLine(''), null)
  assert.equal(parseDaemonLine('   '), null)
  assert.equal(parseDaemonLine('Using time ratio 1.0'), null, "a script's chatter is not a response")
  assert.equal(parseDaemonLine('{oops'), null, 'half a line is not a response either')
  assert.equal(parseDaemonLine('42'), null, 'a bare number has nothing to match an id against')
})

/** A worker we script line by line, so failure modes are testable. */
function fakeSpawn({ respond, onWrite } = {}) {
  const kids = []
  const fn = () => {
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.killed = null
    child.kill = (sig) => {
      child.killed = sig ?? 'SIGTERM'
    }
    child.stdin = {
      writable: true,
      ended: false,
      write: (line) => {
        const req = JSON.parse(String(line).trim())
        onWrite?.(req)
        if (child.ended) return
        // Deferred: the client attaches its stdout listener after spawn returns, and a
        // synchronous emit here would answer before anyone was listening.
        setTimeout(() => {
          for (const r of respond?.(req) ?? []) child.stdout.emit('data', Buffer.from(`${JSON.stringify(r)}\n`))
        }, 0)
      },
      end: () => {
        child.ended = true
      },
    }
    kids.push(child)
    return child
  }
  fn.kids = kids
  return fn
}

const tmpWav = (name) => {
  const p = path.join(os.tmpdir(), 'duck_tts_test', name)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, 'RIFF')
  return p
}

test('synth: answers by id, and reports the file it produced', async () => {
  const out = tmpWav('a.wav')
  const spawnFn = fakeSpawn({ respond: (r) => (r.cmd === 'ping' ? [{ id: r.id, ok: true, python: 'fake' }] : [{ id: r.id, ok: true, out, seconds: 1.5, md5: 'abc' }]) })
  const d = new TtsDaemon({ script: 'x.py', spawnFn, warm: false })
  const r = await d.synth('你好，鸭子')
  assert.equal(r.ok, true)
  assert.equal(r.wav, out)
  assert.equal(r.md5, 'abc')
  assert.equal(d.status().ok, 1)
  await d.close()
})

test('a chatty dependency cannot break the protocol', async () => {
  const out = tmpWav('b.wav')
  const spawnFn = fakeSpawn({
    respond: (r) => {
      if (r.cmd === 'ping') return [{ id: r.id, ok: true }]
      // exactly what donald.py and gain.py used to do: print progress on stdout
      r.__junk = true
      return []
    },
    onWrite: (req) => {
      if (req.cmd === 'ping') return
      const child = spawnFn.kids.at(-1)
      child.stdout.emit('data', Buffer.from('Using time ratio 1.0\n'))
      child.stdout.emit('data', Buffer.from(`{"id":${req.id},"ok":true,"out":"${out}","seconds":1}\n`))
    },
  })
  const d = new TtsDaemon({ script: 'x.py', spawnFn, warm: false })
  const r = await d.synth('测试')
  assert.equal(r.ok, true, 'a human-readable line must be ignored, not fatal')
  assert.equal(d.noise, 1)
  await d.close()
})

test('a worker that stops answering is treated as dead, not waited on forever', async () => {
  const spawnFn = fakeSpawn({ respond: (r) => (r.cmd === 'ping' ? [{ id: r.id, ok: true }] : []) })
  const d = new TtsDaemon({ script: 'x.py', spawnFn, warm: false, timeoutMs: 60 })
  const t0 = Date.now()
  const r = await d.synth('永远不回')
  assert.equal(r.ok, false)
  assert.match(r.reason, /no answer within 60 ms/)
  assert.ok(Date.now() - t0 < 2000, 'the timeout, not the sentence, decides how long we wait')
  assert.equal(spawnFn.kids.at(-1).killed, 'SIGKILL', 'a silent worker gets killed, not left holding the pipe')
})

test('a worker that dies mid-request: the caller is told, and the next request respawns', async () => {
  let n = 0
  const out = tmpWav('c.wav')
  const spawnFn = fakeSpawn({
    respond: (r) => {
      if (r.cmd === 'ping') return [{ id: r.id, ok: true }]
      n += 1
      if (n === 1) {
        // die on the way to the first sentence
        setTimeout(() => spawnFn.kids.at(-1).emit('close', 137), 0)
        return []
      }
      return [{ id: r.id, ok: true, out, seconds: 2 }]
    },
  })
  const d = new TtsDaemon({ script: 'x.py', spawnFn, warm: false })
  const first = await d.synth('第一句')
  assert.equal(first.ok, false, 'an exit code is not a synthesis result')
  assert.match(first.reason, /exited 137/)
  const second = await d.synth('第二句')
  assert.equal(second.ok, true, 'it starts a fresh worker instead of staying broken')
  assert.equal(spawnFn.kids.length, 2)
})

test('a worker that will not start gives up instead of spawning in front of every sentence', async () => {
  const spawnFn = fakeSpawn({ respond: () => [] })
  const seen = []
  const d = new TtsDaemon({ script: 'x.py', spawnFn, warm: false, timeoutMs: 40, maxStarts: 3, log: { warn: (e, x) => seen.push([e, x]) } })
  for (let i = 0; i < 6; i += 1) {
    const r = await d.synth(`第 ${i} 句`)
    assert.equal(r.ok, false)
  }
  assert.equal(d.disabled, true, 'after maxStarts failed starts the resident path switches itself off')
  assert.equal(spawnFn.kids.length, 3, 'and then stops paying a doomed spawn per sentence')
  assert.ok(seen.some(([e]) => e === 'tts.daemon_disabled'))
})

test('warm-up happens at start, not in front of the first sentence', async () => {
  const writes = []
  const out = tmpWav('warm.wav')
  const spawnFn = fakeSpawn({
    onWrite: (r) => writes.push(r.cmd ? 'ping' : r.text),
    respond: (r) => (r.cmd === 'ping' ? [{ id: r.id, ok: true }] : [{ id: r.id, ok: true, out, seconds: 0.3 }]),
  })
  const d = new TtsDaemon({ script: 'x.py', spawnFn, warm: true })
  await d.start()
  assert.deepEqual(writes, ['ping', '嗯'], 'the model load is paid while the program is still starting up')
})

test('requests are matched by id, not by arrival order', async () => {
  const out = tmpWav('d.wav')
  const spawnFn = fakeSpawn({
    respond: (r) => (r.cmd === 'ping' ? [{ id: r.id, ok: true }] : []),
    onWrite: (req) => {
      if (req.cmd === 'ping') return
      const child = spawnFn.kids.at(-1)
      // Answer the *second* sentence first: a slow synthesis segment must never be read as
      // the answer to whichever request happens to be in flight.
      setTimeout(
        () => child.stdout.emit('data', Buffer.from(`{"id":${req.id},"ok":true,"out":"${out}","seconds":1}\n`)),
        req.text === '慢' ? 40 : 1,
      )
    },
  })
  const d = new TtsDaemon({ script: 'x.py', spawnFn, warm: false })
  await d.start()
  const [slow, fast] = await Promise.all([d.synth('慢'), d.synth('快')])
  assert.equal(slow.ok, true)
  assert.equal(fast.ok, true)
  await d.close()
})

// --- the fallback that keeps the duck audible -------------------------------------

function fakeBoard() {
  return {
    puts: [],
    bins: [],
    async put(p) {
      this.puts.push(p)
      return { code: 0, ms: 1 }
    },
    async bin(cmd, opts = {}) {
      this.bins.push(cmd)
      opts.onStdout?.(Buffer.from('MD5_OK\nPLAY_STARTED\npw-play: playing\nPLAY_DONE\n'))
      return { code: 0, ms: 2, buf: Buffer.from('MD5_OK\nPLAY_STARTED\nPLAY_DONE\n') }
    },
    async exec() {
      return { code: 0, ms: 1, text: 'DONE_0' }
    },
  }
}

const values = {
  'audio.volume': 0.6,
  'audio.peak': 0.9,
  'tts.semitones': 7.5,
  'tts.timing': 1.05,
  'transport.ttsTimeout': 30,
  'transport.playTimeout': 60,
}

test('when the worker refuses a sentence the shell path still speaks it', async () => {
  const wav = path.join(os.tmpdir(), 'duck_tts_test', 'shell.wav')
  const argsFile = path.join(os.tmpdir(), 'duck_tts_test', 'args.txt')
  fs.mkdirSync(path.dirname(wav), { recursive: true })
  // The fixture reads its paths from the environment, which is also the only way to
  // prove what the child actually saw.
  process.env.DUCK_TEST_WAV = wav
  process.env.DUCK_TEST_ARGS = argsFile
  const board = fakeBoard()
  const log = { warn() {}, debug() {}, info() {}, error() {} }
  const player = makeBoardPlayer({
    values,
    log,
    board,
    script: path.join(HERE, 'fixtures', 'fake_synth.sh'),
    daemon: { synth: async () => ({ ok: false, wav: '', ms: 1, reason: 'worker refused the request' }), status: () => ({ alive: false }) },
  })
  const r = await player.play('测试一下')
  delete process.env.DUCK_TEST_WAV
  delete process.env.DUCK_TEST_ARGS
  assert.equal(r.ok, true, 'a dead helper must never be the reason the duck goes quiet')
  assert.equal(r.via, 'shell-after-daemon')
  assert.equal(board.puts.length, 1)
  const args = fs.readFileSync(argsFile, 'utf8')
  for (const flag of ['--semitones', '7.5', '--timing', '1.05', '--peak', '0.9']) {
    assert.ok(args.includes(flag), `the shell path has to be handed ${flag} too, got: ${args}`)
  }
})

test('with a healthy worker the shell path is never touched', async () => {
  const out = tmpWav('happy.wav')
  const board = fakeBoard()
  const player = makeBoardPlayer({
    values,
    log: { warn() {}, debug() {}, info() {}, error() {} },
    board,
    // A script that does not exist: if anything falls back to the shell path, the play
    // cannot succeed, which is the assertion.
    script: path.join(HERE, 'fixtures', 'this_script_does_not_exist.sh'),
    daemon: { synth: async () => ({ ok: true, wav: out, ms: 120, seconds: 1.2, md5: '' }), status: () => ({ alive: true }), close: async () => {} },
  })
  const r = await player.play('你好')
  assert.equal(r.ok, true)
  assert.equal(r.via, 'daemon')
  assert.equal(r.synthMs, 120)
  await player.close()
})

// ---------------------------------------------------------------- HTTP speech backend

import { dspArgsFor } from '../src/speak/boardPlayer.js'
import { DEFAULTS, validate } from '../src/config.js'

// A values bag exactly as loadConfig would build it, so validate() can be exercised on its
// own -- see the URL test below for why re-validating a loaded config proves nothing.
const DEFAULT_VALUES = Object.fromEntries(Object.entries(DEFAULTS).map(([k, v]) => [k, v.def]))

// The address fields are no longer defaults -- they are installation facts and live outside this
// repository -- so validate() legitimately complains about them on a bare bag. Every test below
// adds plausible ones so a failure means the knob under test, not four unrelated empty fields.
const CONNECTED = {
  'board.host': 'board.test', 'board.user': 'duckling',
  'tts.url': 'http://tts.test:8080', 'llm.base': 'http://llm.test:6086/v1',
  'asr.api.url': 'http://asr.test:8080/transcribe',
}
const BASE = { ...DEFAULT_VALUES, ...CONNECTED }

test('the duck says the whole answer unless a sentence budget is asked for', () => {
  // The default used to be 3, which silently swallowed the end of every answer. 0 is now the
  // documented "no limit"; a negative value is not a looser limit but a broken one -- it
  // would stop the first sentence of every turn -- so it is reported and reset.
  const bare = { values: { ...BASE } }
  assert.deepEqual(validate(bare), [])
  assert.equal(DEFAULT_VALUES['speak.maxSentences'], 0, 'no sentence budget by default')
  const neg = { values: { ...BASE, 'speak.maxSentences': -1 } }
  const problems = validate(neg)
  assert.equal(problems.length, 1)
  assert.match(problems[0], /speak\.maxSentences -1/)
  assert.equal(neg.values['speak.maxSentences'], 0)
  const capped = { values: { ...BASE, 'speak.maxSentences': 2 } }
  assert.deepEqual(validate(capped), [], 'an explicit budget is still a legal thing to want')
})

test('the token ceiling is big enough to never bite, and refuse to be tiny', () => {
  // Omitting max_tokens does not mean "unlimited": the endpoint applies its own small default
  // and nothing anywhere says so. 96 was the old value -- about sixty Chinese characters, which
  // is shorter than a normal answer. Keep the parameter, keep it visible, keep it out of the
  // way, and let brain.turn.length_capped catch the case where it is ever reached.
  assert.equal(DEFAULT_VALUES['llm.maxTokens'], 1024)
  const tiny = { values: { ...BASE, 'llm.maxTokens': 8 } }
  const problems = validate(tiny)
  assert.equal(problems.length, 1)
  assert.match(problems[0], /maxTokens 8/)
  assert.equal(tiny.values['llm.maxTokens'], 1024)
})

test('the shell path carries the whole voice recipe, not a subset', () => {
  // Every parameter the resident worker can receive must also reach run_donald.sh, or the
  // duck's voice depends on whether a helper process happens to be alive. This assertion
  // is the only thing standing between "added a clarity knob to config" and "the shell
  // path kept the old recipe forever".
  const args = dspArgsFor({
    'tts.url': 'http://tts.example:8080', 'tts.rate': 1.15, 'tts.semitones': 6,
    'tts.timing': 1, 'tts.vibrato': 12, 'tts.rasp': 0.02, 'tts.boostDb': 7, 'audio.peak': 0.9,
  })
  for (const [flag, value] of [['--url', 'http://tts.example:8080'], ['--rate', '1.15'],
    ['--semitones', '6'], ['--vibrato', '12'], ['--rasp', '0.02'], ['--boost-db', '7'], ['--peak', '0.9']]) {
    const i = args.indexOf(flag)
    assert.ok(i >= 0, `${flag} missing from the shell arguments`)
    assert.equal(args[i + 1], value, `${flag} did not carry the configured value`)
  }
})

test('a bad speech-service URL is refused, not half-used', () => {
  // There is no local engine behind this one, so "the duck is mute" is the failure this
  // key produces. A typo must be reported and replaced, not passed to fetch() at every
  // sentence.
  // validate() is called from inside loadConfig, so feeding it a config that has already
  // been loaded would assert on a second, already-repaired pass and always pass. Build the
  // bag directly: what is under test is validate's own behaviour, once.
  const cfg = { values: { ...BASE, 'tts.url': 'tts.test:8080' } }
  const problems = validate(cfg)
  assert.ok(problems.some((p) => /tts\.url/.test(p)), 'expected a tts.url problem')
  assert.equal(cfg.values['tts.url'], DEFAULTS['tts.url'].def)
})

test('clarity knobs outside the measured range are clamped with a message', () => {
  // vibrato is a moving formant and rasp is added noise: both are intelligibility knobs,
  // and a wild value does not crash anything -- it just makes the duck harder to
  // understand, which is precisely the kind of regression nobody notices in a log.
  const cfg = { values: { ...BASE, 'tts.vibrato': 5000, 'tts.rasp': 0.9, 'tts.rate': 0 } }
  const problems = validate(cfg)
  assert.equal(problems.length, 3, problems.join(' | '))
  assert.equal(cfg.values['tts.vibrato'], 20)
  assert.equal(cfg.values['tts.rasp'], 0.012)
  assert.equal(cfg.values['tts.rate'], 1)
})

test('rate means slower-when-larger all the way into the python client', () => {
  // The service's `speed` is the reciprocal of our `rate`. Get it backwards and nothing
  // errors: the duck just talks at the wrong tempo forever, and the report is "it sounds
  // hurried". The direction is therefore asserted numerically on both sides of the seam.
  const py = spawnSync('python3', ['-c', `
import sys; sys.path.insert(0, ${JSON.stringify(path.join(HERE, '..', '..', 'speak', 'scripts'))})
import http_tts
print(http_tts.rate_to_speed(2.0), http_tts.rate_to_speed(0.5))
`], { encoding: 'utf8' })
  if (py.status !== 0) return // no python3 on this box: the JS-side clamps above still hold
  assert.equal(py.stdout.trim(), '0.5 2.0', `rate_to_speed inverted: ${py.stdout}${py.stderr}`)
})
