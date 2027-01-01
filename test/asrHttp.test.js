/**
 * The HTTP recogniser backend.
 *
 * What is under test here is not "does fetch get called" -- it is the two things that
 * decide whether a turn is answered with the right words: does the audio that leaves
 * contain the *whole* utterance (margins and merging), and does the audio that leaves
 * still look like the audio that arrived (raw bytes, no processing, correct header).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { pcmToWav, planWindows, RawRing, HttpAsr } from '../src/listen/asrHttp.js'
import { parseVadLine } from '../src/listen/vadWorker.js'

const SR = 16000

/** A fake VAD: the caller decides when a sentence ended, so timing is exact in tests. */
function fakeVad() {
  return {
    onSeg: null,
    ready: true,
    child: { stdin: {} },
    started: 0,
    fed: 0,
    start() { this.started++ },
    stop() {},
    feed(chunk) { this.fed += chunk.length; return true },
    stats() { return { ready: this.ready, segs: 0, alive: true } },
    mark(t0, t1) { return this.onSeg?.({ t0, t1, dur: t1 - t0, why: 'vad' }) },
  }
}

function silenceS(seconds) {
  return Buffer.alloc(Math.round(seconds * SR) * 2)
}

test('pcmToWav writes the header the service requires', () => {
  const pcm = Buffer.alloc(3200, 0x3c)
  const wav = pcmToWav(pcm, SR)
  assert.equal(wav.length, 44 + 3200)
  assert.equal(wav.subarray(0, 4).toString(), 'RIFF')
  assert.equal(wav.subarray(8, 12).toString(), 'WAVE')
  assert.equal(wav.readUInt16LE(20), 1, 'PCM format')
  assert.equal(wav.readUInt32LE(24), SR, 'sample rate the service trusts over its own guess')
  assert.equal(wav.readUInt32LE(28), SR * 2, 'byte rate')
  assert.equal(wav.readUInt16LE(34), 16)
  assert.equal(wav.subarray(36, 40).toString(), 'data')
  assert.equal(wav.readUInt32LE(40), 3200)
  assert.equal(wav.subarray(44, 46).toString('hex'), '3c3c', 'payload starts at 44')
})

test('planWindows pads the VAD edges instead of trusting them', () => {
  // Measured on the reference corpus: the VAD reported 6.27-8.93 for speech that ran
  // 5.67-9.53. A window cut at the VAD's own numbers loses the first and last syllable.
  const [w] = planWindows([{ t0: 6.27, t1: 8.93 }], { prerollMs: 500, tailMs: 500, mergeMs: 700, maxSeconds: 20 })
  assert.equal(w.start.toFixed(2), '5.77')
  assert.equal(w.end.toFixed(2), '9.43')
})

test('planWindows keeps one spoken sentence in one request', () => {
  // The corpus's digit string is one utterance the VAD splits four times, with gaps an
  // ear would call a breath. Four requests would mean four half answers.
  const marks = [
    { t0: 13.4, t1: 14.5 }, { t0: 14.9, t1: 15.7 }, { t0: 16.2, t1: 17.3 }, { t0: 17.6, t1: 18.9 },
  ].map((m) => planWindows([m], { prerollMs: 500, tailMs: 500, mergeMs: 700, maxSeconds: 20 })[0])
  const merged = planWindows(marks.map((m) => ({ t0: m.start + 0.5, t1: m.end - 0.5 })), { prerollMs: 500, tailMs: 500, mergeMs: 700, maxSeconds: 20 })
  assert.equal(merged.length, 1, 'the four marks are one window')
  assert.equal(merged[0].marks, 4)
  assert.equal(merged[0].start.toFixed(2), '12.90')
  assert.equal(merged[0].end.toFixed(2), '19.40')
})

test('planWindows keeps two separate sentences apart', () => {
  const ws = planWindows([{ t0: 1.0, t1: 2.0 }, { t0: 9.0, t1: 10.0 }], { prerollMs: 500, tailMs: 500, mergeMs: 700 })
  assert.equal(ws.length, 2)
  assert.equal(ws[1].start.toFixed(2), '8.50')
})

test('planWindows caps a runaway mark and records what it cut', () => {
  const [w] = planWindows([{ t0: 0, t1: 40 }], { prerollMs: 500, tailMs: 500, maxSeconds: 20 })
  assert.equal(w.end, 20, 'the window is 20 s of audio, not 20 s after some other start')
  assert.equal(w.clipped, true)
  assert.equal(w.full, 40.5)
})

test('RawRing slices by the clock the VAD counts on', () => {
  const ring = new RawRing(SR, 5)
  ring.push(silenceS(1))
  ring.push(Buffer.concat([Buffer.alloc(64, 7), silenceS(2)]))
  const cut = ring.slice(1.0, 1.02)
  assert.equal(cut.pcm.length, 640, 'exactly the requested 20 ms')
  assert.equal(cut.pcm.subarray(0, 4).toString('hex'), '07070707', 'starts at the byte the clock says')
})

test('RawRing survives wrapping and refuses windows older than itself', () => {
  const ring = new RawRing(SR, 2)
  for (let i = 0; i < 5; i++) ring.push(silenceS(1))
  assert.equal(ring.fedSamples, 5 * SR, 'the clock keeps counting even though the bytes did not fit')
  assert.ok(ring.dropped > 0, 'what fell out of the ring is counted, not silently overwritten')
  const old = ring.slice(0.5, 1.5)
  assert.equal(old.pcm, null)
  assert.match(old.reason, /older than the ring/)
  const fresh = ring.slice(4.0, 4.5)
  assert.equal(fresh.pcm.length, 0.5 * SR * 2)
})

test('RawRing never returns a slice of the wrong sentence as if it were the right one', () => {
  const ring = new RawRing(SR, 1)
  ring.push(silenceS(3))
  // 2 s of ask on a 1 s ring: the honest answer is "no", the dangerous answer is bytes.
  assert.equal(ring.slice(0.2, 2.2).pcm, null)
})

test('parseVadLine separates protocol from library noise', () => {
  assert.equal(parseVadLine('{"ev":"ready","model":"silero"}').ev, 'ready')
  assert.equal(parseVadLine('{"ev":"seg","t0":1.5,"t1":2.2,"dur":0.7}').t1, 2.2)
  // onnxruntime and sherpa print progress to stdout on some builds; a line that is not
  // JSON is noise to log, never a segment.
  assert.equal(parseVadLine('Progress: 100%').ev, 'other')
  assert.equal(parseVadLine('').ev, 'other')
  assert.equal(parseVadLine('{"ev":"seg"').ev, 'other', 'truncated JSON is noise, not a half-segment')
})

/** Collect finals and the bodies that went out, with the network replaced. */
function harness({ marks = [], responses = [], backendDown = false } = {}) {
  const vad = fakeVad()
  const posts = []
  let n = 0
  const finals = []
  const asr = new HttpAsr({
    vad,
    url: 'http://asr.test:8080/transcribe',
    language: 'auto',
    onFinal: (p) => finals.push(p),
    sendDebounceMs: 50,
    prerollMs: 500,
    tailMs: 500,
    mergeMs: 700,
    fetchFn: async (url, init) => {
      const fields = {}
      let bytes = Buffer.alloc(0)
      for (const [name, value] of init.body) {
        if (name === 'file') bytes = Buffer.from(await value.arrayBuffer())
        else fields[name] = value
      }
      posts.push({ url, bytes, fields })
      if (backendDown) return { ok: false, status: 503, text: async () => '{"detail":"unavailable"}' }
      const text = responses[n++] ?? '你好'
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          ok: true,
          results: [{ text, duration_s: bytes.length / 2 / SR }],
          timing: { rtf: 0.3, infer_s: 0.3 },
        }),
      }
    },
  })
  asr.start()
  return { asr, vad, posts, finals }
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms))

test('a VAD boundary becomes one raw, padded, wav-headed request', async () => {
  const { asr, vad, posts, finals } = harness({ responses: ['打开窗户'] })
  asr.feed(silenceS(2))
  await vad.mark(0.8, 1.6)
  asr.feed(silenceS(2))
  await wait(400)
  assert.equal(posts.length, 1)
  assert.equal(posts[0].fields.language, 'auto')
  const wav = posts[0].bytes
  assert.equal(wav.subarray(0, 4).toString(), 'RIFF', 'headerless PCM is a 400 from this service')
  assert.equal(wav.readUInt32LE(24), SR)
  // 0.8-0.5 .. 1.6+0.5 = 1.8 s of audio, and the bytes are the silence the capture
  // produced -- not a resampled, filtered or gained version of it.
  assert.equal(((wav.length - 44) / 2 / SR).toFixed(2), '1.80', 'preroll and tail are in the payload, not just the bookkeeping')
  assert.equal(finals.length, 1)
  assert.equal(finals[0].text, '打开窗户')
  assert.equal(finals[0].why, 'http')
  assert.equal(finals[0].startS, 0.3, 'the window that was sent, so a wrong answer is traceable to a slice')
  assert.equal(asr.stats().requests, 1)
})

test('audio is sliced from the raw capture, byte for byte', async () => {
  const { asr, vad, posts } = harness()
  // A marker at a known sample offset: if anything between capture and POST touched the
  // bytes -- a resample, a gain, a denoise, a filter -- the marker moves or vanishes.
  const body = Buffer.alloc(30 * SR * 2)
  for (let i = 0; i < 20; i++) body.writeUInt16LE(9000, (24 * SR + i) * 2)
  asr.feed(body)
  await vad.mark(24.0, 24.5)
  await wait(400)
  const wav = posts[0].bytes
  assert.equal(wav.readUInt32LE(24), SR)
  const markerIdx = Math.round(24 * SR - (24.0 - 0.5) * SR)
  assert.ok(markerIdx > 0)
  assert.equal(wav.readUInt16LE(44 + markerIdx * 2), 9000, 'the sample that was captured is the sample that was sent')
})

test('one breathless sentence is one request, not two half answers', async () => {
  const { asr, vad, posts } = harness({ responses: ['四十四'] })
  asr.feed(silenceS(20))
  await vad.mark(1.0, 2.0)
  asr.feed(silenceS(1))
  await vad.mark(2.4, 3.4) // 0.4 s gap: a breath
  asr.feed(silenceS(2))
  await wait(400)
  assert.equal(posts.length, 1, 'the two marks merged')
  const secs = (posts[0].bytes.length - 44) / 2 / SR
  assert.equal(secs.toFixed(2), '3.40', '0.5s .. 3.9s')
})

test('nothing is sent while the sentence may still continue', async () => {
  // The debounce only means anything for a window that reaches the current clock: a
  // window that ended 8 s ago has nothing left to grow into and should ship at once.
  const vad = fakeVad()
  const posts = []
  const asr = new HttpAsr({
    vad, url: 'x', prerollMs: 500, tailMs: 500, mergeMs: 700,
    fetchFn: async (_u, init) => {
      let bytes = Buffer.alloc(0)
      for (const [n, v] of init.body) if (n === 'file') bytes = Buffer.from(await v.arrayBuffer())
      posts.push(bytes)
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, results: [{ text: '好', duration_s: (bytes.length - 44) / 2 / SR }], timing: {} }) }
    },
  })
  asr.start()
  asr.feed(silenceS(3))
  await vad.mark(1.5, 2.6) // window ends at 3.1, the clock is at 3.0
  await wait(120)
  assert.equal(posts.length, 0, 'the debounce holds the window open')
  asr.feed(silenceS(0.6))
  await wait(1200)
  assert.equal(posts.length, 1)
  assert.equal(((posts[0].length - 44) / 2 / SR).toFixed(2), '2.10', '1.0s .. 3.1s')
})

test('the half-duplex gate drops the duck hearing itself, and says how much', async () => {
  const { asr, vad } = harness()
  asr.feed(silenceS(1))
  asr.gateOpen = () => false
  asr.feed(silenceS(2))
  asr.gateOpen = () => true
  asr.feed(silenceS(1))
  assert.equal(asr.stats().bytes_dropped_while_speaking, 2 * SR * 2)
  assert.equal(asr.stats().bytes_in, 2 * SR * 2, 'only the open-gate bytes counted in')
  assert.equal(vad.fed, 2 * SR * 2, 'the VAD never sees the duck either, so its clock matches ours')
})

test('a failed request is a logged failure, not a silent missing turn', async () => {
  const { asr, vad, posts, finals } = harness({ backendDown: true })
  asr.feed(silenceS(6))
  await vad.mark(2.0, 3.0)
  asr.feed(silenceS(2))
  await wait(400)
  assert.equal(posts.length, 1)
  assert.equal(finals.length, 0)
  assert.equal(asr.stats().failures, 1)
  assert.match(asr.stats().last_err, /503/)
})

test('the request dies on a timeout instead of hanging the turn', async () => {
  const vad = fakeVad()
  let aborted = false
  const asr = new HttpAsr({
    vad, url: 'http://asr.test/transcribe', sendDebounceMs: 20, timeoutMs: 120,
    fetchFn: (url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')) })
    }),
  })
  asr.start()
  asr.feed(silenceS(5))
  await vad.mark(1.0, 2.0)
  await wait(600)
  assert.equal(aborted, true, 'a service that stops answering cannot strand a turn')
  assert.equal(asr.stats().failures, 1)
})

test('empty text is counted as an empty, not thrown away as an error', async () => {
  const { asr, vad, finals } = harness({ responses: [''] })
  asr.feed(silenceS(5))
  await vad.mark(2.0, 3.0)
  asr.feed(silenceS(2))
  await wait(400)
  assert.equal(finals.length, 0)
  assert.equal(asr.stats().empties, 1)
  assert.equal(asr.stats().failures, 0)
})

test('a sample rate the service did not read is reported, not believed', async () => {
  const vad = fakeVad()
  const finals = []
  const asr = new HttpAsr({
    vad, url: 'x', sendDebounceMs: 20, onFinal: (p) => finals.push(p),
    fetchFn: async (_u, init) => {
      let bytes = Buffer.alloc(0)
      for (const [name, value] of init.body) if (name === 'file') bytes = Buffer.from(await value.arrayBuffer())
      const actualS = (bytes.length - 44) / 2 / SR
      // 8 kHz service: it heard the audio twice as long as we sent it.
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, results: [{ text: '幻觉句', duration_s: actualS * 2 }], timing: {} }) }
    },
  })
  const warnings = []
  asr.log = { warn: (ev, f) => warnings.push([ev, f]) }
  asr.start()
  asr.feed(silenceS(5))
  await vad.mark(2.0, 3.0)
  await wait(400)
  assert.equal(warnings.filter((w) => w[0] === 'asr.http.duration_mismatch').length, 1)
  assert.equal(finals.length, 1, 'the transcript still arrives -- the mismatch is a warning, not a veto')
})

test('the HTTP backend has no partials and says so at startup', async () => {
  const { asr } = harness()
  assert.equal(typeof asr.onFinal, 'function')
  const infos = []
  const vad = fakeVad()
  const a2 = new HttpAsr({ vad, url: 'x', log: { info: (ev, f) => infos.push([ev, f]) } })
  a2.start()
  const line = infos.find((i) => i[0] === 'asr.http')
  // The flag is what loop.js gates the microphone on; it being true would mean the duck hears
  // its own answer and acts on it. (Barge-in itself was removed, so nothing reads it to decide
  // whether an interruption is possible any more.)
  assert.equal(line[1].partials, false)
  assert.equal(line[1].barge_in, undefined, 'the startup line must not advertise a mode that no longer exists')
})

test('a window that fell out of the ring is an error, never a stale sentence', async () => {
  const vad = fakeVad()
  const errors = []
  const posts = []
  const asr = new HttpAsr({
    vad, url: 'x', sendDebounceMs: 50, keepSeconds: 2, prerollMs: 500, tailMs: 500,
    log: { error: (ev, f) => errors.push([ev, f]), info() {}, debug() {}, res() {}, warn() {} },
    fetchFn: async () => { posts.push(1); return { ok: true, status: 200, text: async () => '{"ok":true,"results":[{"text":"x","duration_s":1}],"timing":{}}' } },
  })
  asr.start()
  asr.feed(silenceS(30))
  await vad.mark(1.0, 2.0) // that audio is 28 s gone
  await wait(400)
  assert.equal(posts.length, 0, 'nothing was sent')
  assert.equal(asr.stats().failures, 1)
  assert.match(errors.find((e) => e[0] === 'asr.http.slice')[1].reason, /older than the ring/)
})

test('a sentence still ships when the microphone stops feeding', async () => {
  // The regression this guards: the send deadline used to be measured on the audio clock.
  // pw-record stopping (or the half-duplex gate shutting while the duck speaks) stops
  // that clock, and the pending window waited for audio that was never coming -- a turn
  // that never shipped, with nothing in the log but silence.
  const vad = fakeVad()
  const posts = []
  const asr = new HttpAsr({
    vad, url: 'x', prerollMs: 500, tailMs: 500, mergeMs: 700,
    fetchFn: async (_u, init) => {
      let bytes = Buffer.alloc(0)
      for (const [n, v] of init.body) if (n === 'file') bytes = Buffer.from(await v.arrayBuffer())
      posts.push(bytes)
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, results: [{ text: '好', duration_s: (bytes.length - 44) / 2 / SR }], timing: {} }) }
    },
  })
  const warns = []
  asr.log = { warn: (ev, f) => warns.push([ev, f]), info() {}, debug() {}, res() {}, error() {} }
  asr.start()
  asr.feed(silenceS(3))
  await vad.mark(1.5, 2.7) // the tail margin wants 3.2 s of audio; the capture ends at 3.0
  await wait(1400)
  assert.equal(posts.length, 1, 'the request went out even though the clock stopped')
  const shortage = warns.find((w) => w[0] === 'asr.http.short_tail')
  assert.ok(shortage, 'and the missing tail was reported, not swallowed')
  assert.ok(shortage[1].ms_short >= 100, `the deficit is measured (${shortage?.[1].ms_short} ms)`)
})

test('a window that grows after being sent asks only about the new audio', async () => {
  // Found on the reference corpus, where consecutive sentences are 0.3 s apart: the tail
  // margin of sentence 1 reaches into sentence 2, so sentence 2's mark merges into a
  // window that has already been answered. The plan then says "0.3-12.5" after "0.3-9.4"
  // was sent -- and sending it whole hands the recogniser sentence 1 again, so the duck
  // answers with it twice. Four sentences produced eight finals this way, every one of
  // them a longer copy of the previous.
  const vad = fakeVad()
  const posts = []
  const finals = []
  const asr = new HttpAsr({
    vad, url: 'x', prerollMs: 500, tailMs: 500, mergeMs: 700, sendDebounceMs: 100,
    onFinal: (p) => finals.push(p),
    fetchFn: async (_u, init) => {
      let bytes = Buffer.alloc(0)
      for (const [n, v] of init.body) if (n === 'file') bytes = Buffer.from(await v.arrayBuffer())
      posts.push({ s: 1.0 - 0.5, e: posts.length ? NaN : NaN, secs: (bytes.length - 44) / 2 / SR })
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, results: [{ text: `句${posts.length}`, duration_s: (bytes.length - 44) / 2 / SR }], timing: {} }) }
    },
  })
  asr.start()
  asr.feed(silenceS(6))
  await vad.mark(1.0, 2.0)
  await wait(300)
  assert.equal(posts.length, 1, 'sentence 1 sent')
  asr.feed(silenceS(6))
  await vad.mark(2.2, 5.0) // 0.2 s later: merges into the window already answered
  await wait(400)
  assert.equal(posts.length, 2, 'the extension is a second, shorter request')
  assert.equal(posts[0].secs.toFixed(2), '2.00', 'first request: 0.5..2.5')
  assert.equal(posts[1].secs.toFixed(2), '3.00', 'second request: 2.5..5.5, not 0.5..5.5')
  assert.deepEqual(finals.map((f) => f.text), ['句1', '句2'], 'no transcript is delivered twice')
  assert.equal(asr.stats().overlap_skipped_s, 2.0, 'the audio it did not resend is accounted for')
})

test('settle waits for the last sentence instead of dropping it', async () => {
  // The local backend prints its final before the worker would ever be stopped; the HTTP
  // one still has the audio on the wire when the run wants to exit. Without a barrier the
  // last turn of every replay disappears and the log ends with a happy summary.
  const vad = fakeVad()
  const posts = []
  const finals = []
  let release
  const asr = new HttpAsr({
    vad, url: 'x', prerollMs: 500, tailMs: 500, mergeMs: 700, sendDebounceMs: 60,
    onFinal: (p) => finals.push(p),
    fetchFn: async (_u, init) => {
      let bytes = Buffer.alloc(0)
      for (const [n, v] of init.body) if (n === 'file') bytes = Buffer.from(await v.arrayBuffer())
      posts.push((bytes.length - 44) / 2 / SR)
      await new Promise((r) => { release = r })
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, results: [{ text: '末句', duration_s: 1 }], timing: {} }) }
    },
  })
  asr.start()
  asr.feed(silenceS(4))
  await vad.mark(1.0, 2.0)
  asr.feed(silenceS(2))
  const done = asr.settle({ timeoutMs: 4000 })
  await wait(200)
  release?.()
  const r = await done
  assert.equal(r.settled, true, JSON.stringify(r))
  assert.deepEqual(finals.map((f) => f.text), ['末句'], 'the last sentence arrived before the caller was allowed to stop')
})

test('settle reports the turn it could not finish, rather than pretending', async () => {
  const vad = fakeVad()
  const asr = new HttpAsr({
    vad, url: 'x', sendDebounceMs: 60,
    fetchFn: () => new Promise(() => {}), // a service that never answers
  })
  asr.start()
  asr.feed(silenceS(4))
  await vad.mark(1.0, 2.0)
  const r = await asr.settle({ timeoutMs: 400 })
  assert.equal(r.settled, false)
  assert.equal(r.inflight, 1, 'it says which half is stuck: queued or on the wire')
})
