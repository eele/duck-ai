import { startAsListen } from '../src/index.js'
import { parseListenTokens } from '../src/listen/args.js'
/**
 * Unit tests that need no board, no network and no models.
 * Run: npm test   (node --test)
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import zlib from 'node:zlib'
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseDotenv, loadConfig, redacted, DEFAULTS, SECRET_RE } from '../src/config.js'
import { Logger, sanitize } from '../src/log.js'
import { uyvyToRgb, resizeRgb, rgbToPng } from '../src/camera/codec.js'
import { Camera } from '../src/camera/capture.js'
import { detectMic, useMic } from '../src/audio/mic.js'
import { LlmClient } from '../src/llm/client.js'

const quiet = { quiet: true }

test('dotenv parser handles comments, quotes, export, inline values', () => {
  const got = parseDotenv([
    '# comment',
    '',
    'export board.host=1.2.3.4',
    "llm.key='rotme'",
    'audio.volume = 0.42   # trailing comment',
    'DUCK_AI="quoted value"',
  ].join('\n'))
  assert.equal(got['board.host'], '1.2.3.4')
  assert.equal(got['llm.key'], 'rotme')
  assert.equal(got['audio.volume'], '0.42   # trailing comment')
  assert.equal(got.DUCK_AI, 'quoted value')
})

test('env overrides beat config.json and record their source', () => {
  const cfg = loadConfig({ file: { 'audio.volume': 0.5 }, env: { DUCKVOL: '0.6' }, ...quiet })
  assert.equal(cfg.values['audio.volume'], 0.6)
  assert.equal(cfg.sources['audio.volume'], 'env:DUCKVOL')
})

test('tail-point floor is enforced: 0.2s is rejected upward to 0.35s', () => {
  const cfg = loadConfig({ env: { DUCK_ASR_MIN_SILENCE: '0.2' }, ...quiet })
  assert.equal(cfg.values['asr.minSilence'], 0.35, '0.35s is the physical floor, below it VAD cuts words')
})

test('log.file can only be off (F14)', () => {
  const cfg = loadConfig({ env: { DUCK_LOG_FILE: '/var/log/duck.log' }, ...quiet })
  assert.equal(cfg.values['log.file'], 'off')
})

test('camera.backend whitelist', () => {
  assert.equal(loadConfig({ env: { DUCK_CAMERA_BACKEND: 'grab' }, ...quiet }).values['camera.backend'], 'grab')
  const bad = loadConfig({ env: { DUCK_CAMERA_BACKEND: 'magic' }, ...quiet })
  assert.equal(bad.values['camera.backend'], 'off')
  assert.ok(bad.problems.some((p) => p.includes('camera.backend')))
})

test('servo default stays disabled and volume default is 0.60', () => {
  assert.equal(DEFAULTS['servo.enabled'].def, false, 'servo stays off until the battery swap is confirmed (D10)')
  assert.equal(DEFAULTS['audio.volume'].def, 0.6, '0.60 is the measured self-echo-safe level (D9)')
})

test('secrets are masked and never present in the dump', () => {
  const cfg = loadConfig({ env: { DUCK_SSH_PASSWORD: 'hunter2', DUCK_LLM_KEY: 'sk-abcdef' }, ...quiet })
  const dump = JSON.stringify(redacted(cfg))
  assert.equal(dump.includes('hunter2'), false)
  assert.equal(dump.includes('sk-abcdef'), false)
  assert.ok(dump.includes('***'), 'masked marker present')
  assert.ok(SECRET_RE.test('board.sshPassword'))
})

test('sanitizer masks keys, long blobs and truncates strings', () => {
  const out = sanitize({
    apiKey: 'sk-supersecret-value',
    image_b64: 'A'.repeat(500),
    note: 'x'.repeat(400),
    nested: { authorization: 'Bearer abc' },
  })
  assert.equal(JSON.stringify(out).includes('sk-supersecret-value'), false)
  assert.match(out.image_b64, /blob:\d+$/)
  assert.ok(out.note.endsWith('...+256'))
  assert.equal(JSON.stringify(out.nested).includes('Bearer abc'), false)
})

test('ring buffer is bounded and marks land in the ring for latency accounting', () => {
  const log = new Logger({ level: 'trace', style: 'never', write: () => {} })
  for (let i = 0; i < 1000; i++) log.log('trace', 'ev', { i })
  assert.equal(log.events().length, 400, 'ring must stay bounded (F14: the console is the only sink)')
  log.mark('turn.tts_first', { ms: 12 })
  assert.ok(log.events().some((e) => e.event === 'turn.tts_first'))
  assert.ok(log.events().every((e) => e.ts), 'every event carries a timestamp')
  assert.match(log.waterfall([{ name: 'asr_final', t0: 0, t1: 120, ms: 120 }]), /asr_final.*120ms/)
  assert.equal(log.waterfall([{ name: 'skip', t0: 0 }]), '', 'stages without a duration are not printed')
})

test('uyvy decodes to the expected rgb values', () => {
  // One 2x1 frame is one 4-byte group: U Y0 V Y1.
  const raw = Buffer.from([128, 128, 128, 235])
  const rgb = uyvyToRgb(raw, 2, 1)
  assert.equal(rgb.length, 6)
  const grey = (298 * (128 - 16) + 128) >> 8
  assert.deepEqual([...rgb.slice(0, 3)], [grey, grey, grey], 'neutral chroma maps to grey')
  assert.ok(rgb[3] >= 250 && rgb[4] >= 250 && rgb[5] >= 250, 'bright luma saturates to white')
})

test('resize crops by zoom then caps the long edge', () => {
  const rgb = Buffer.alloc(8 * 4 * 3, 7)
  const small = resizeRgb(rgb, 8, 4, { cropZoom: 2, maxEdge: 640 })
  assert.equal(small.width, 4)
  assert.equal(small.height, 2)
  const capped = resizeRgb(Buffer.alloc(200 * 100 * 3, 9), 200, 100, { maxEdge: 100 })
  assert.equal(Math.max(capped.width, capped.height), 100, 'long edge capped')
  assert.equal(capped.width / capped.height, 2, 'aspect ratio preserved')
  const floored = resizeRgb(rgb, 8, 4, { maxEdge: 4 })
  assert.deepEqual([floored.width, floored.height], [8, 4], 'never upscales: a small frame stays as it is')
})

test('png encoder produces a readable header with the right size', () => {
  const { rgb, width, height } = resizeRgb(Buffer.alloc(4 * 4 * 3, 200), 4, 4, {})
  const png = rgbToPng(zlib, rgb, width, height)
  assert.deepEqual([...png.slice(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  assert.equal(png.readUInt32BE(16), width)
  assert.equal(png.readUInt32BE(20), height)
  assert.ok(png.includes(Buffer.from('IEND', 'ascii')))
})

// --- camera backends -------------------------------------------------------
const stubCfg = (backend, over = {}) => ({ values: valuesOf({ 'camera.backend': backend, ...over }), log: undefined })

test('camera backend off says so instead of inventing a frame', async () => {
  const cam = new Camera(stubCfg('off'), null)
  const r = await cam.grab({})
  assert.equal(r.ok, false)
  assert.match(r.reason, /switched off explicitly/i, 'off is a deliberate act now, and the sentence says so')
  assert.match(r.reason, /DUCK_CAMERA_BACKEND=off/, 'and names the switch that did it')
})

test('the eyes are on unless someone takes them away', () => {
  // The old default failed the wrong way: a session started without the variable was blind,
  // every look answered 「我看不到」, and the evidence was one log line -- so the dangerous
  // configuration was the quiet one. An absent variable now means a duck that can see.
  assert.equal(loadConfig({ env: {}, ...quiet }).values['camera.backend'], 'grab')
  assert.equal(new Camera(stubCfg(String(loadConfig({ env: {}, ...quiet }).values['camera.backend'])), null).backend,
    'grab', 'and the camera agrees with what the config says an unset variable means')
  // Two ways to still get `off`, both legitimate: an operator asking for it, and an invalid
  // value, which falls back with a reported problem because that is a typo, not a default.
  assert.equal(loadConfig({ env: { DUCK_CAMERA_BACKEND: 'off' }, ...quiet }).values['camera.backend'], 'off')
  assert.equal(new Camera(stubCfg('off'), null).backend, 'off')
})

test('camera backend webrtc reports what the media plane reported', async () => {
  // The consumer is injected: constructing a real one opens a websocket to the board,
  // and a unit test that depends on the duck being powered on is not a unit test.
  const cam = new Camera(stubCfg('webrtc'), null, {
    eyes: { snapshot: async () => ({ ok: false, reason: 'no media track (DTLS never came up)', stats: { rtp: 0 } }), close: async () => {} },
  })
  const r = await cam.grab({})
  assert.equal(r.ok, false)
  assert.equal(r.backend, 'webrtc')
  assert.match(r.reason, /no media track/, 'the specific reason must survive to the caller')
})

test('camera backend webrtc turns a frame into an image payload', async () => {
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(3000, 7), Buffer.from([0xff, 0xd9])])
  const cam = new Camera(stubCfg('webrtc', { 'camera.rotate': 0 }), null, {
    eyes: { snapshot: async () => ({ ok: true, jpeg, frames: 12, decoded: 12 }), close: async () => {} },
  })
  const r = await cam.grab({})
  assert.equal(r.ok, true)
  assert.equal(r.image.mimeType, 'image/jpeg')
  assert.equal(Buffer.from(r.image.data, 'base64').compare(jpeg), 0, 'base64 round trip must be exact')
  assert.equal(r.image.rotated, 0, 'rotate=0 means leave the sensor orientation alone')
  const fresh = await cam.grab({})
  assert.notEqual(fresh.cached, true, 'a second look opens a second session; reuse is opt-in')
  const cached = await cam.grab({ allowStale: true })
  assert.equal(cached.cached, true, 'and allowStale is how you ask for it')
})

test('a frame is rotated when asked, and says so when it cannot be', async () => {
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(3000, 7), Buffer.from([0xff, 0xd9])])
  const cam = new Camera(stubCfg('webrtc', { 'camera.rotate': 90, 'camera.ffmpeg': '/nonexistent/ffmpeg', 'camera.python': false }), null, {
    eyes: { snapshot: async () => ({ ok: true, jpeg, frames: 12, decoded: 12 }), close: async () => {} },
  })
  const r = await cam.grab({})
  assert.equal(r.ok, true, 'a missing rotator must not cost the frame')
  assert.equal(r.image.rotated, 0, 'and the payload states the geometry it actually has')
})

const fakeGrabBoard = ({ calls = [], jpeg = null } = {}) => ({
  calls,
  exec: async (cmd, o) => {
    // Keep the head and the tail, not the first 240 chars: the staged script travels as
    // one long base64 argument, so a head-only slice cuts off the redirect being checked.
    const c = String(cmd)
    calls.push({ cmd: c.length <= 200 ? c : `${c.slice(0, 60)} … ${c.slice(-120)}`, label: o?.label })
    if (o?.label === 'camera.push') return { text: '3000', code: 0, ms: 1 }
    if (o?.label === 'camera.cleanup') return { text: '', code: 0, ms: 1 }
    return { text: jpeg ? 'SNAP_OK /tmp/duck_snap.jpg 3000 640x360' : 'SNAP_FAIL rc=1 size=0 gst error', code: jpeg ? 0 : 1, ms: 1 }
  },
  bin: async () => (jpeg ? { buf: jpeg, code: 0, ms: 1 } : { buf: Buffer.alloc(0), code: 1, ms: 1 }),
})

test('camera backend grab stages the board script and never touches mediad twice', async () => {
  const board = fakeGrabBoard()
  const cam = new Camera(stubCfg('grab'), board)
  const r = await cam.grab({})
  assert.equal(r.ok, false)
  assert.match(r.reason, /SNAP_FAIL/, 'the board’s own failure line reaches the caller')
  const push = board.calls.find((c) => c.label === 'camera.push')
  assert.ok(push, 'the script is pushed by content, since a board-only copy drifts silently')
  assert.match(push.cmd, /base64 -d > \/tmp\/board_grab\.sh/)
  assert.match(board.calls.find((c) => c.label === 'camera.grab').cmd, /sudo (-S|-n)/, 'root is needed to stop a vendor service')
})

test('the sudo password comes from config, never from this repository', async () => {
  const PASS = 'a-password-that-is-not-in-the-repo'
  const board = fakeGrabBoard()
  const cam = new Camera(stubCfg('grab', { 'board.sudoPassword': PASS }), board)
  await cam.grab({})
  const cmd = board.calls.find((c) => c.label === 'camera.grab').cmd
  assert.match(cmd, /sudo -S/, 'with a password it must be typed, not skipped')
  assert.ok(!cmd.includes(PASS), 'the password must never appear in the command, the log, or the repo')
  const b64 = cmd.match(/echo (\S+) \| base64 -d/)[1]
  assert.equal(Buffer.from(b64, 'base64').toString('utf8').trim(), PASS, 'base64 only, to survive quoting')
})

test('no password at all fails as sudo -n and names the two places to set it', async () => {
  const board = fakeGrabBoard()
  const cam = new Camera(stubCfg('grab', { 'board.sudoPassword': '', 'board.askpass': '' }), board)
  const r = await cam.grab({})
  assert.equal(r.ok, false)
  assert.match(board.calls.find((c) => c.label === 'camera.grab').cmd, /sudo -n/, 'batch mode: fail loudly instead of typing nothing')
  assert.match(r.reason, /DUCK_SUDO_PASSWORD/, 'the fix has to be in the error, not in a doc nobody opens')
})

test('askpass is read from a file outside the repo, not exec-bit trusted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'duckask-'))
  const prog = join(dir, 'askpass.sh')
  writeFileSync(prog, '#!/bin/sh\necho from-askpass\n', { mode: 0o600 })
  const board = fakeGrabBoard()
  const cam = new Camera(stubCfg('grab', { 'board.sudoPassword': '', 'board.askpass': prog }), board)
  await cam.grab({})
  const cmd = board.calls.find((c) => c.label === 'camera.grab').cmd
  assert.match(cmd, /base64 -d \| sudo -S/, 'the askpass program supplies the password')
  assert.equal(Buffer.from(cmd.match(/echo (\S+) \| base64/)[1], 'base64').toString('utf8').trim(), 'from-askpass')
})

test('a look always re-enters the board; frame reuse is something you have to ask for', async () => {
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(4000, 9), Buffer.from([0xff, 0xd9])])
  const board = fakeGrabBoard({ jpeg })
  const cam = new Camera(stubCfg('grab', { 'camera.rotate': 0 }), board)
  const first = await cam.grab({})
  assert.equal(first.ok, true)
  assert.equal(first.image.bytes, jpeg.length)
  // The rule this pins down: 「看看」 is a claim about right now, so the six-second cache is no
  // longer on the default path. Reusing a frame is now an explicit request.
  const second = await cam.grab({})
  assert.notEqual(second.cached, true, 'the second look is a new picture, not the first one')
  let grabCalls = board.calls.filter((c) => c.label === 'camera.grab').length
  assert.equal(grabCalls, 2, 'and it really did go back to the board')
  const third = await cam.grab({ allowStale: true })
  assert.equal(third.cached, true, 'allowStale is how you ask for reuse (latency harnesses do)')
  grabCalls = board.calls.filter((c) => c.label === 'camera.grab').length
  assert.equal(grabCalls, 2, 'and the reuse does not restart mediad again')
})

// --- mic selection ---------------------------------------------------------
const micBoard = (table) => ({
  exec: async (cmd) => ({ text: cmd.includes('bluez_input') ? (table.bluez ?? '') : (table.onboard ?? ''), code: 0, ms: 1 }),
})

test('headset mic wins over the onboard mic', async () => {
  const r = await detectMic(micBoard({ bluez: 'bluez_input.A0_9D_22_62_0D_DD.analog-stereo', onboard: 'alsa_analog-stereo' }))
  assert.equal(r.mic, 'airpods')
})

test('onboard mic is the fallback, absence is reported as none', async () => {
  assert.equal((await detectMic(micBoard({ onboard: 'alsa_analog-stereo' }))).mic, 'onboard')
  assert.equal((await detectMic(micBoard({}))).mic, 'none')
})

test('useMic refuses to set a default for a source that is not there', async () => {
  const r = await useMic(micBoard({}), 'airpods')
  assert.equal(r.ok, false)
  assert.match(r.note, /not found/)
})

// --- llm request shape ----------------------------------------------------
const valuesOf = (over = {}) => ({
  ...Object.fromEntries(Object.entries(DEFAULTS).map(([k, s]) => [k, s.def])),
  ...over,
})

test('chat body uses max_tokens and turns reasoning off explicitly', async () => {
  let seen = null
  const real = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    seen = { url, body: JSON.parse(init.body), headers: init.headers }
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '嘎' }, finish_reason: 'stop' }], usage: { total_tokens: 7 } }) }
  }
  try {
    const llm = new LlmClient({ values: valuesOf({ 'llm.reasoning': 'none' }) })
    const r = await llm.chat([{ role: 'user', content: 'hi' }], { images: ['AAAA'] })
    assert.equal(r.text, '嘎')
    // Read from the schema rather than written as a literal: this number is a product
    // decision (96 truncated ordinary answers), and a test that repeats an old default is a
    // test that fails the moment somebody fixes it.
    assert.equal(seen.body.max_tokens, DEFAULTS['llm.maxTokens'].def)
    assert.equal(seen.body.max_completion_tokens, undefined, 'endpoint rejects the newer parameter name')
    assert.equal(seen.body.reasoning_effort, null)
    assert.equal(seen.body.stream, false)
    assert.equal(seen.body.messages[0].content[1].image_url.url.startsWith('data:image/png;base64,'), true)
    assert.match(seen.headers.authorization, /^Bearer /)
  } finally {
    globalThis.fetch = real
  }
})

test('http errors surface the status and the detail', async () => {
  const real = globalThis.fetch
  globalThis.fetch = async () => ({ ok: false, status: 503, text: async () => 'engine busy' })
  try {
    const llm = new LlmClient({ values: valuesOf() })
    await assert.rejects(() => llm.chat([{ role: 'user', content: 'x' }]), /HTTP 503.*engine busy/)
  } finally {
    globalThis.fetch = real
  }
})

test('.env.example only names settings that actually exist', () => {
  // This file had DUCK_CTX_KEEP_TURNS / DUCK_STOP_MODE / DUCK_CTX_SOFT_LIMIT in it for a
  // long time. None of those keys exist: the real ones are ctx.window / steer.mode /
  // ctx.chars. A template nobody can use is worse than no template -- the reader believes
  // they have configured something.
  const text = readFileSync(new URL('../.env.example', import.meta.url), 'utf8')
  const envNames = new Set(Object.values(DEFAULTS).map((d) => d.env).filter(Boolean))
  const named = new Set()
  const stale = []
  for (const line of text.split(/\r?\n/)) {
    // The template lines are commented out (`#DUCK_FOO=bar`) so `cp .env.example .env`
    // does not immediately override the code defaults with stale copies of them. The
    // first version of this file had no '=' at all, and a regex requiring '=' silently
    // matched zero lines -- a test that inspects nothing passes forever.
    // No DUCK_ prefix filter: the schema itself is the namespace, and one real setting
    // (DUCKVOL) does not start with DUCK_. Filtering by prefix made a valid name look
    // missing from a file that listed it.
    const m = line.match(/^\s*#\s*([A-Z][A-Z0-9_]{2,})\s*=/)
    if (!m) continue
    named.add(m[1])
    if (!envNames.has(m[1])) stale.push(m[1])
  }
  assert.deepEqual(stale, [], `.env.example documents settings that do not exist: ${stale.join(', ')}`)
  assert.ok(named.size >= Object.keys(DEFAULTS).length - 2, 'the template must cover the schema, not a subset of it')
  const missing = [...envNames].filter((n) => !named.has(n))
  assert.deepEqual(missing, [], `.env.example is missing settings that exist: ${missing.join(', ')}`)
})

test('the settings schema has no duplicate key and no invented kind', () => {
  // Two things that both happened while editing this file, and neither is visible at
  // runtime: a key written twice in the object literal silently keeps the *last* one (so the
  // first definition's env name and default are dead code that reads like live code), and a
  // `kind` that coerce() does not know falls through its default branch and hands back a
  // *string* for what every caller treats as a number.
  const src = readFileSync(new URL('../src/config.js', import.meta.url), 'utf8')
  const body = src.slice(src.indexOf('export const DEFAULTS'))
  const keys = [...body.matchAll(/^\s{2}'([^']+)':\s*\{/gm)].map((m) => m[1])
  const dupes = keys.filter((k, i) => keys.indexOf(k) !== i)
  assert.deepEqual([...new Set(dupes)], [], `settings defined twice in DEFAULTS: ${[...new Set(dupes)].join(', ')}`)
  assert.ok(keys.length >= 40, 'the extraction found the schema: ' + keys.length)
  const known = new Set(['int', 'float', 'list', 'bool', 'secret', undefined])
  const bad = Object.entries(DEFAULTS).filter(([, s]) => !known.has(s.kind)).map(([k, s]) => `${k} kind=${s.kind}`)
  assert.deepEqual(bad, [], `unknown coerce() kinds (they silently return strings): ${bad.join(', ')}`)
  const envs = Object.entries(DEFAULTS).map(([, s]) => s.env).filter(Boolean)
  const envDupes = envs.filter((e, i) => envs.indexOf(e) !== i)
  assert.deepEqual([...new Set(envDupes)], [], `two settings share one env var: ${[...new Set(envDupes)].join(', ')}`)
})

test('start maps onto listen without inventing a second voice loop', () => {
  // start [轮数] [输入] -> listen [秒=-1] [输入] [轮数]. The order swap is the whole
  // reason this is a tested function: the day it was inline, `args` was read before it
  // was declared and every command died on a TDZ ReferenceError before printing usage.
  const mapped = startAsListen(['start'], 'auto')
  assert.equal(mapped.cmd, 'listen', 'the command must travel with the arguments')
  assert.deepEqual(mapped.args, ['-1', 'auto', '0'])
  assert.deepEqual(startAsListen(['start', '5'], 'auto').args, ['-1', 'auto', '5'], 'a bare number after start is the turn budget')
  assert.deepEqual(startAsListen(['start', '5', 'airpods'], 'auto').args, ['-1', 'airpods', '5'])
  assert.deepEqual(startAsListen(['start', '0', 'onboard'], 'auto').args, ['-1', 'onboard', '0'], '0 turns means no budget, not "stop now"')
  // The order the words beg to be typed in. Positional-only parsing read this as
  // input="1", turns=NaN: the strict headset plan vanished, the board mic took over, and the
  // console looked like a normal startup.
  assert.deepEqual(startAsListen(['start', 'airpods'], 'auto').args, ['-1', 'airpods', '0'])
  assert.deepEqual(startAsListen(['start', 'airpods', '1'], 'auto').args, ['-1', 'airpods', '1'])
  assert.deepEqual(startAsListen(['start', 'onboard', '2'], 'auto').args, ['-1', 'onboard', '2'])
  // A turn budget that is not a number must not disable the limit by accident.
  assert.deepEqual(startAsListen(['start', 'airpods', '一'], 'auto').args, ['-1', 'airpods', '0'])
})

test('listen arguments bind the microphone wherever it appears', async () => {
  const d = { windowSec: 8, input: 'auto', turns: 0 }
  assert.deepEqual(parseListenTokens(['5', 'airpods', '3'], { defaults: d }), {
    windowSec: 5, input: 'airpods', turns: 3, warnings: [],
  })
  // `listen airpods` used to mean "input from config" because the word sat in the seconds slot.
  assert.equal(parseListenTokens(['airpods'], { defaults: d }).input, 'airpods')
  assert.equal(parseListenTokens(['airpods'], { defaults: d }).windowSec, 8, 'window falls back to config')
  assert.equal(parseListenTokens([], { defaults: d }).input, 'auto')
  assert.equal(parseListenTokens(['-1', 'onboard'], { defaults: d }).windowSec, -1)
  // A typo has to be said out loud: silently listening on the wrong microphone is how a
  // "the duck ignores me" report gets filed.
  const typo = parseListenTokens(['airpod'], { defaults: d })
  assert.equal(typo.warnings.length, 1, JSON.stringify(typo.warnings))
  assert.equal(typo.input, 'auto', 'an unrecognised word is not guessed at')
  // start has no listening window, so a second number is noise rather than a window.
  const extra = parseListenTokens(['airpods', '2', '7'], { defaults: d, firstNumber: 'turns' })
  assert.equal(extra.turns, 2)
  assert.equal(extra.warnings.length, 1)
})

test('the CLI hands makeSpeaker its real board and waits for the audio it queued', () => {
  // makeSpeaker(cfg, board, log) is a positional signature in a language that checks nothing.
  // When `look` passed (cfg, log, board) the player got the logger as its board and the board
  // as its logger: playback threw into an object with no .warn(), so the command printed the
  // whole answer, exited 0, and made no sound -- the silence was the only symptom available.
  const src = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8')
  // The comment that explains this bug quotes the broken call, so the scanner reads the code
  // with comment lines removed. (Yes, the first version of this test failed on its own prose.)
  const code = src.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n')
  for (const m of code.matchAll(/makeSpeaker\(([^)]*)\)/g)) {
    const args = m[1].split(',').map((s) => s.trim())
    assert.equal(args.length, 3, `makeSpeaker(${m[1]}) takes exactly (cfg, board, log)`)
    assert.equal(args[1], 'board', `makeSpeaker(${m[1]}): the board must be the second argument`)
    assert.equal(args[2], 'log', `makeSpeaker(${m[1]}): the logger must be the third -- a swapped logger cannot report its own failure`)
  }

  // The other half of the same bug: brain.say() resolves when the text is streamed, and the
  // sentences are still queued. A one-shot command that exits there never plays them.
  const caseBody = (name) => {
    const start = src.indexOf(`case '${name}'`)
    assert.ok(start > 0, `case '${name}' exists`)
    const next = src.indexOf('case \'', start + 6)
    return src.slice(start, next > 0 ? next : src.length).split('\n').filter((l) => !l.trim().startsWith('//')).join('\n')
  }
  for (const name of ['say', 'chat', 'look']) {
    const body = caseBody(name)
    assert.match(body, /await speaker\.idle\(\)/, `'${name}' must wait for the queue it filled`)
    assert.match(body, /speaker\.close\?\.\(\)/, `'${name}' must retire the resident worker instead of leaking it`)
  }
})
