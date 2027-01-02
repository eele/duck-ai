/**
 * Speech synthesis over HTTP: protocol framing, the config that shapes the voice, and the
 * promise that a worker problem cannot silence the duck.
 *
 * The real worker is a second node process; these tests use a scripted fake so the timing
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
import { synth } from '../src/speak/ttsClient.js'
import { dspOptions, donald, rubberband, DSP_DEFAULTS } from '../src/speak/dsp.js'
import { applyGain } from '../src/speak/gain.js'
import { encodeWav, floatToInt16, readWav, writeWav, peakOf } from '../src/audio/wav.js'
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
  const spawnFn = fakeSpawn({ respond: (r) => (r.cmd === 'ping' ? [{ id: r.id, ok: true, node: 'fake' }] : [{ id: r.id, ok: true, out, seconds: 1.5, md5: 'abc' }]) })
  const d = new TtsDaemon({ worker: 'x.mjs', spawnFn, warm: false })
  const r = await d.synth('你好，鸭子')
  assert.equal(r.ok, true)
  assert.equal(r.wav, out)
  assert.equal(r.md5, 'abc')
  assert.equal(d.status().ok, 1)
  await d.close()
})

test('the tally counts a dead sentence as failed, and no longer as a fallback', async () => {
  // `fallback` was the honest name while run_donald.sh existed as a second route to the voice.
  // It doesn't (decision D12), so `fallback:5` on the console read as "five sentences took the
  // slow route" while meaning "five sentences produced no audio at all" -- and it sent the
  // reader looking for a code path that has been deleted. The key is renamed, and this
  // negative assertion is what stops the pretty word from creeping back.
  const spawnFn = fakeSpawn({
    respond: (r) => (r.cmd === 'ping'
      ? [{ id: r.id, ok: true }]
      : [{ id: r.id, ok: false, err: 'rubberband 失败(binary=rubberband; error=ENOENT): spawnSync rubberband ENOENT' }]),
  })
  const d = new TtsDaemon({ worker: 'x.mjs', spawnFn, warm: false })
  await d.start()
  const r = await d.synth('你好，鸭子')
  assert.equal(r.ok, false)
  assert.match(r.reason, /ENOENT/, "the worker's own words, handed on")
  const st = d.status()
  assert.equal(st.requests, 1)
  assert.equal(st.ok, 0)
  assert.equal(st.failed, 1, 'a sentence with no audio behind it is counted as a failure')
  assert.ok(!('fallback' in st), 'the old key described a route that no longer exists')
  assert.equal(st.seconds, 0, 'and it contributes no audio seconds')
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
  const d = new TtsDaemon({ worker: 'x.mjs', spawnFn, warm: false })
  const r = await d.synth('测试')
  assert.equal(r.ok, true, 'a human-readable line must be ignored, not fatal')
  assert.equal(d.noise, 1)
  await d.close()
})

test('a worker that stops answering is treated as dead, not waited on forever', async () => {
  const spawnFn = fakeSpawn({ respond: (r) => (r.cmd === 'ping' ? [{ id: r.id, ok: true }] : []) })
  const d = new TtsDaemon({ worker: 'x.mjs', spawnFn, warm: false, timeoutMs: 60 })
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
  const d = new TtsDaemon({ worker: 'x.mjs', spawnFn, warm: false })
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
  const d = new TtsDaemon({ worker: 'x.mjs', spawnFn, warm: false, timeoutMs: 40, maxStarts: 3, log: { warn: (e, x) => seen.push([e, x]) } })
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
  const d = new TtsDaemon({ worker: 'x.mjs', spawnFn, warm: true })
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
  const d = new TtsDaemon({ worker: 'x.mjs', spawnFn, warm: false })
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

test('a refused synthesis is a failed sentence, never a silently skipped one', async () => {
  // The old contract here was the opposite: the worker refused and the shell path said the
  // sentence anyway, because at the time the shell path was a second, equally real way to
  // make the duck's voice. It isn't any more -- it was python -- so keeping that behaviour
  // would mean keeping a second copy of the voice definition, which is the thing that made
  // "did the voice change?" unanswerable. What must not regress is the *reporting*: a
  // sentence that was not spoken has to arrive as a failure with the worker's own reason,
  // and must not push a file that does not exist.
  const board = fakeBoard()
  const seen = []
  const player = makeBoardPlayer({
    values,
    log: { warn: (e, x) => seen.push([e, x]), debug() {}, info() {}, error() {} },
    board,
    daemon: { synth: async () => ({ ok: false, wav: '', ms: 1, reason: 'TTS 服务不可达' }), status: () => ({ alive: false }) },
  })
  const r = await player.play('测试一下')
  assert.equal(r.ok, false)
  assert.equal(r.stage, 'synth')
  assert.match(r.reason, /TTS 服务不可达/, "the worker's own words, not a paraphrase")
  assert.equal(board.puts.length, 0, 'nothing may be pushed for audio that was never made')
  assert.ok(seen.some(([e]) => e === 'tts.synth_failed'), 'the refusal is logged, not just returned')
})

test('a synth refusal names the pitch shifter on both sides of the answer', async () => {
  // One ENOENT, two different fixes: rubberband-cli is not installed (the program asked for is
  // the bare `rubberband`), or `tts.rubberband` points at a path that does not exist. The log
  // line must carry enough to separate them without opening the code: the worker's own words
  // now contain the program that failed to spawn (see dsp.js), and the player adds what config
  // asked for -- including the case where config asked for nothing.
  const seen = []
  const log = { warn: (e, x) => seen.push([e, x]), debug() {}, info() {}, error() {} }
  const refused = {
    synth: async () => ({
      ok: false, wav: '', ms: 1,
      reason: 'rubberband 失败(binary=/opt/rb/rubberband; error=ENOENT): spawnSync /opt/rb/rubberband ENOENT',
    }),
    status: () => ({ alive: true }),
  }

  await makeBoardPlayer({ values, log, board: fakeBoard(), daemon: refused }).play('测试一下')
  const [, unset] = seen.find(([e]) => e === 'tts.synth_failed')
  assert.equal(unset.binary, 'rubberband')
  assert.equal(unset.binary_from, 'default', 'an empty tts.rubberband has to read as "the default", not as blank')

  seen.length = 0
  await makeBoardPlayer({
    values: { ...values, 'tts.rubberband': '/opt/rb/rubberband' },
    log, board: fakeBoard(), daemon: refused,
  }).play('测试一下')
  const [, set] = seen.find(([e]) => e === 'tts.synth_failed')
  assert.equal(set.binary, '/opt/rb/rubberband')
  assert.equal(set.binary_from, 'config:tts.rubberband')
  assert.match(set.reason, /binary=\/opt\/rb\/rubberband/, "the name the worker actually spawned survives into the log")
})

test('with a healthy worker the sentence is synthesised once and pushed once', async () => {
  const out = tmpWav('happy.wav')
  const board = fakeBoard()
  const player = makeBoardPlayer({
    values,
    log: { warn() {}, debug() {}, info() {}, error() {} },
    board,
    daemon: { synth: async () => ({ ok: true, wav: out, ms: 120, seconds: 1.2, md5: '' }), status: () => ({ alive: true }), close: async () => {} },
  })
  const r = await player.play('你好')
  assert.equal(r.ok, true)
  assert.equal(r.via, 'daemon')
  assert.equal(r.synthMs, 120, "the worker's own timing is what the latency log reports")
  assert.equal(board.puts.length, 1, 'one sentence, one push')
  await player.close()
})

// ---------------------------------------------------------------- HTTP speech backend

import { dspRequestFor } from '../src/speak/ttsDaemon.js'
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

test('the worker is configured with the whole voice recipe, not a subset', () => {
  // Every knob in config has to reach the worker, or "added a clarity knob to config"
  // lands as "one call site still sends the old recipe". This is the same invariant the
  // shell path used to need a flag-walking test for; the second copy is gone, so the check
  // now runs against the object the worker is actually configured with.
  const req = dspRequestFor({
    'tts.url': 'http://tts.example:8080', 'tts.rate': 1.15, 'tts.semitones': 6,
    'tts.timing': 1, 'tts.vibrato': 12, 'tts.rasp': 0.02, 'tts.boostDb': 7, 'audio.peak': 0.9,
  })
  for (const [key, value] of [['url', 'http://tts.example:8080'], ['rate', 1.15],
    ['semitones', 6], ['vibrato', 12], ['rasp', 0.02], ['boost_db', 7], ['peak', 0.9]]) {
    assert.ok(key in req, `${key} missing from the worker request`)
    assert.equal(req[key], value, `${key} did not carry the configured value`)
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

test('rate means slower-when-larger all the way into the wire request', async () => {
  // The service's `speed` is the reciprocal of our `rate`. Get it backwards and nothing
  // errors: the duck just talks at the wrong tempo forever, and the report is "it sounds
  // hurried". Asserted on the *bytes we post*, not on a helper, because "the helper is
  // right" and "the caller passed the right thing to it" are two separate bugs and only one
  // of them has actually happened here.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duck-wire-'))
  const wav = encodeWav(floatToInt16(Float64Array.from({ length: 2000 }, (v, i) => Math.sin(i / 9))), 22050)
  const real = globalThis.fetch
  const posted = []
  globalThis.fetch = async (url, init) => {
    posted.push({ url, body: new URLSearchParams(init.body) })
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'audio/wav' }),
      arrayBuffer: async () => wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.byteLength),
    }
  }
  try {
    await synth('你好', path.join(dir, 'a.wav'), { url: 'http://tts.test:8080', rate: 2 })
    assert.equal(posted[0].body.get('speed'), '0.500')
    await synth('你好', path.join(dir, 'b.wav'), { url: 'http://tts.test:8080', rate: 0.5 })
    assert.equal(posted[1].body.get('speed'), '2.000')
    // The rest of the contract we depend on: *we* segment, not the service, and the audio
    // comes back unscaled so the gain stage stays the only volume knob in the chain.
    assert.equal(posted[0].body.get('split'), '0')
    assert.equal(posted[0].body.get('normalize'), '0')
    assert.equal(posted[0].body.get('format'), 'wav')
    assert.match(posted[0].url, /^http:\/\/tts\.test:8080\/tts$/)
  } finally {
    globalThis.fetch = real
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('a text longer than the service limit is refused, never truncated', async () => {
  // Truncating would speak a different sentence than the model wrote, and the listener
  // cannot tell that a sentence was cut short. Refusing is the only honest option, and the
  // caller can split.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duck-wire-'))
  try {
    await assert.rejects(
      () => synth('字'.repeat(50), path.join(dir, 'a.wav'), { url: 'http://tts.test:8080', maxChars: 20 }),
      /超过服务上限 20/,
    )
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('an HTML error page from a gateway is an error, not four seconds of silence', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duck-wire-'))
  const real = globalThis.fetch
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'text/html' }),
    arrayBuffer: async () => new Uint8Array(Buffer.from('<html>502 from the proxy</html>')).buffer,
  })
  try {
    await assert.rejects(() => synth('你好', path.join(dir, 'a.wav'), { url: 'http://tts.test:8080' }), /不是 WAV/)
  } finally {
    globalThis.fetch = real
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('the DSP knobs reject names they do not have', () => {
  // This is what turns `no_rubberbands: true` from "the voice sounds odd and someone will
  // spend an afternoon on the config" into a stack trace naming the key. Unknown knobs used
  // to fall through silently -- the port's first A/B run diverged 98% from the baseline
  // because a caller wrote `noRubberband` where the reader wanted `no_rubberband`, and the
  // file simply had the pitch shift in it that had been asked to be left out.
  assert.throws(() => dspOptions({ no_rubberbands: true }), /未知的 DSP 参数 "no_rubberbands"/)
  assert.throws(() => dspOptions({ semitone: 7 }), /未知的 DSP 参数 "semitone"/)
  assert.throws(() => dspOptions({ peak_db: 0.9 }), /未知的 DSP 参数 "peak_db"/)
  // Both spellings of a real knob work, and giving both with disagreeing values is an error
  // rather than last-one-wins.
  assert.equal(dspOptions({ boostF: 3000 }).boost_f, 3000)
  assert.equal(dspOptions({ boost_f: 3000 }).boost_f, 3000)
  assert.equal(dspOptions({ noRubberband: true }).no_rubberband, true)
  assert.throws(() => dspOptions({ boost_f: 1, boostF: 2 }), /重复指定/)
  assert.equal(dspOptions({}).rasp, DSP_DEFAULTS.rasp)
})

test('rubberband() names the program it actually tried to run', () => {
  // The whole diagnostic value of this message is the name. "程序没找到" and "你配的路径不存在"
  // arrive as the same error code, and the worker ships the text to a log line verbatim.
  const sr = 22050
  const tone = Float64Array.from({ length: sr }, (v, i) => 0.4 * Math.sin(2 * Math.PI * 180 * i / sr))
  assert.throws(
    () => rubberband(tone, sr, 7, 1, { binary: '/nonexistent/duck-rb-probe' }),
    (e) => /binary=\/nonexistent\/duck-rb-probe/.test(e.message) && /ENOENT/.test(e.message),
    'the failing binary has to be in the message, not reconstructible only from config',
  )
})

test('the render path is bit-reproducible, which is what the A/B evidence rests on', () => {
  // rubberband's phase vocoder is chaotic to a one-LSB change in its input, so our renders
  // will never match the historical Python baselines sample-for-sample (measured: 0.28% of
  // samples differ on the vocoder-free path at <=28 LSB, correlation 0.999999998; the
  // vocoder path diverges further at correlation 0.9999977). What we *can* require, and what
  // makes a regression detectable at all, is that the same input renders to identical bytes.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duck-render-'))
  try {
    const sr = 22050
    const tone = Float64Array.from({ length: sr }, (v, i) => 0.4 * Math.sin(2 * Math.PI * 180 * i / sr))
    const input = path.join(dir, 'in.wav')
    writeWav(input, floatToInt16(tone), sr)
    const a = path.join(dir, 'a.wav')
    const b = path.join(dir, 'b.wav')
    donald(input, a, { no_rubberband: true, rasp: 0 })
    donald(input, b, { no_rubberband: true, rasp: 0 })
    assert.deepEqual(fs.readFileSync(a), fs.readFileSync(b))
    const g1 = path.join(dir, 'g1.wav')
    const g2 = path.join(dir, 'g2.wav')
    applyGain(a, g1, { peak: 0.95 })
    applyGain(a, g2, { peak: 0.95 })
    assert.deepEqual(fs.readFileSync(g1), fs.readFileSync(g2))
    // And the self-check actually did its job: the gained file reads back at the asked-for
    // peak rather than "roughly right".
    const w = readWav(g1)
    assert.ok(Math.abs(peakOf(w.samples) - 0.95) < 0.002, `peak ${peakOf(w.samples)}`)
    assert.equal(w.pcm.length, readWav(input).pcm.length)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
