/**
 * Unit tests that need no board, no network and no models.
 * Run: npm test   (node --test)
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import zlib from 'node:zlib'
import { readFileSync } from 'node:fs'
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
const stubCfg = (backend) => ({ values: valuesOf({ 'camera.backend': backend }), log: undefined })

test('camera backend off says so instead of inventing a frame', async () => {
  const cam = new Camera(stubCfg('off'), null)
  const r = await cam.grab({})
  assert.equal(r.ok, false)
  assert.match(r.reason, /backend=off|no capture backend/)
})

test('camera backend webrtc reports the milestone it belongs to', async () => {
  const cam = new Camera(stubCfg('webrtc'), null)
  const r = await cam.grab({})
  assert.equal(r.ok, false)
  assert.match(r.reason, /M4/)
})

test('camera backend grab restarts mediad even on failure and requires root', async () => {
  const calls = []
  const fakeBoard = {
    exec: async (cmd, o) => {
      calls.push({ cmd, label: o?.label })
      return { text: cmd.startsWith('cat ') ? '' : 'GRAB_FAIL', code: 1, ms: 1 }
    },
    bin: async () => ({ buf: Buffer.alloc(0), code: 1, ms: 1 }),
  }
  const cam = new Camera(stubCfg('grab'), fakeBoard)
  const r = await cam.grab({})
  assert.equal(r.ok, false)
  const script = calls[0].cmd
  assert.match(script, /systemctl stop mediad/)
  assert.match(script, /systemctl start mediad/, 'mediad must be restarted on the failure path too')
  assert.match(script, /sudo -S/, 'needs root to stop a system service')
})

test('grab result is decoded, resized and cached for the reuse window', async () => {
  const frame = Buffer.alloc(640 * 360 * 2, 120)
  let boardCalls = 0
  const fakeBoard = {
    exec: async (cmd) => {
      boardCalls++
      return { text: cmd.startsWith('cat ') || cmd.startsWith('echo REDACTED-BOARD-LOGIN | sudo -S -p \'\' bash -c \'rm') ? '' : 'GRAB_OK', code: 0, ms: 1 }
    },
    bin: async () => ({ buf: frame, code: 0, ms: 1 }),
  }
  const cam = new Camera(stubCfg('grab'), fakeBoard)
  const first = await cam.grab({})
  assert.equal(first.ok, true)
  assert.equal(first.width, 640)
  const second = await cam.grab({})
  assert.equal(second.cached, true)
  assert.equal(boardCalls, 2, 'cached frame must not touch the board again')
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
    assert.equal(seen.body.max_tokens, 96)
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
