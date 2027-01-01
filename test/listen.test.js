/**
 * Listening protocol tests. No models, no board, no microphone: what is verified
 * here is the wire protocol between the board capture, asr_live.py and the loop --
 * the part that breaks silently when either side changes its output format.
 */
import assert from 'node:assert/strict'
import { parseAsrLine, splitAsrChunks, recordCommand, findAsrScript, pcmLevel, probeSource } from '../src/listen/asr.js'
import { isStopWord } from '../src/agent/persona.js'

// asr_live.py's real shapes, copied from its output, not invented.
const final = '[FINAL vad_end     ] (1.83s / 精修 214ms) 今天天气怎么样'
const p = parseAsrLine(final)
assert.equal(p.kind, 'final')
assert.equal(p.text, '今天天气怎么样')
assert.equal(p.audioS, 1.83)
assert.equal(p.refineMs, 214)
assert.equal(p.why, 'vad_end')

// the shape the board actually emits, with a span prefix in front of the timing
// paren. Left in place it becomes part of the sentence and the duck reads a
// timestamp back at you -- text length is the only clue, so pin it here.
const spanned = parseAsrLine('[FINAL vad_end      ] t=3.56~6.17 (2.61s / 精修 34ms) 请再说两次。')
assert.equal(spanned.kind, 'final')
assert.equal(spanned.text, '请再说两次。')
assert.equal(spanned.startS, 3.56)
assert.equal(spanned.endS, 6.17)
assert.equal(spanned.audioS, 2.61)

// timeout path has no refine stage, so the paren reads differently
const t = parseAsrLine('[FINAL timeout      ] (0.62s / 无精修) 你好')
assert.equal(t.kind, 'final')
assert.equal(t.text, '你好')
assert.equal(t.refineMs, -1)

// partials are rewritten in place with \r and no newline
const part = parseAsrLine('\r[partial    1.2s] 今天天')
assert.equal(part.kind, 'partial')
assert.equal(part.text, '今天天')
assert.equal(part.atS, 1.2)

// the end-of-run summary is neither a final nor noise
const sum = parseAsrLine('[TEXT] 今天天气怎么样 || 你好')
assert.equal(sum.kind, 'summary')
assert.equal(sum.text, '今天天气怎么样 || 你好')

// stderr/log chatter must not be mistaken for speech
for (const junk of ['Loading model...', '', '   ', 'some python warning']) {
  assert.equal(parseAsrLine(junk).kind, 'other', junk)
}

// a chunk boundary in the middle of a line must not split a FINAL in two
const line = Buffer.from('[FINAL vad_end] (1.00s / 无精修) 你好鸭\n', 'utf8')
const a = splitAsrChunks(line.subarray(0, 12))
const b = splitAsrChunks(line.subarray(12), a.carry)
assert.deepEqual(a.lines, [])
assert.deepEqual(b.lines, ['[FINAL vad_end] (1.00s / 无精修) 你好鸭'])
assert.equal(parseAsrLine(b.lines[0]).text, '你好鸭')

// several partials glued together by \r all survive
const multi = splitAsrChunks(Buffer.from('\r[partial    0.3s] 你\r[partial    0.6s] 你好\r', 'utf8'))
assert.deepEqual(multi.lines.map((l) => parseAsrLine(l).text), ['你', '你好'])

// capture command: the node name is quoted (it contains dots), the format is what
// asr_live.py expects, and the node is addressed by name, never by id
const cmd = recordCommand('alsa_input.platform-soc_sound-analog-card.es8326-hifI.avss-0-stereo-mic', { latencyMs: 120 })
assert.match(cmd, /^pw-record --target 'alsa_input\./)
assert.match(cmd, /--rate 16000 --channels 1 --format s16/)
assert.match(cmd, /--latency 120ms/)
assert.match(cmd, /-q 8 -$/)

// the ASR script is found relative to the package root
const found = findAsrScript('/c/Users/ele/Tea/home/duck/duck-archive')
assert.match(found.script, /asr[\\/]scripts[\\/]asr_live\.py$/)

// stop word: exact only. A near-miss must not shut the duck up mid-conversation --
// with a measured CER of 10.5%, fuzzy matching is how you lose a sentence.
assert.equal(isStopWord('闭嘴'), true)
assert.equal(isStopWord('闭嘴！'), true)
assert.equal(isStopWord('闭麦'), true)
assert.equal(isStopWord('别说了'), true)
assert.equal(isStopWord('关闭摄像头'), false)
assert.equal(isStopWord('我没说闭嘴'), false)
assert.equal(isStopWord('闭'), false)

// "Is the microphone alive" has to be answerable without a board, because every layer above
// the waveform reports success while the waveform is silence.
{
  const tone = Buffer.alloc(16000 * 2)
  for (let i = 0; i < 16000; i++) tone.writeInt16LE(Math.round(6000 * Math.sin(i / 6)), i * 2)
  const l = pcmLevel(tone)
  assert.equal(l.seconds, 1)
  assert.ok(l.peak > 5000 && l.peak <= 6000, 'peak tracks the tone amplitude')
  assert.ok(l.rms > 3500 && l.rms < 4500, 'rms of a sine is amplitude/sqrt2')
  assert.ok(l.voicedPct > 50, 'a tone is not silence')
  assert.equal(pcmLevel(Buffer.alloc(0)).samples, 0, 'zero bytes is not "rms 0", it is no measurement')
  assert.equal(pcmLevel(Buffer.alloc(16000 * 2)).peak, 0, 'digital zero is what a deaf SCO link looks like')

  // probeSource must return the numbers even if the remote capture never closes: killing the
  // local ssh is not a promise that pw-record noticed, and the audio is already in hand.
  const { EventEmitter } = await import('node:events')
  const mkChild = () => {
    const c = new EventEmitter()
    c.stdout = new EventEmitter()
    c.stderr = new EventEmitter()
    c.kill = () => {}
    return c
  }
  const child = mkChild()
  const p = probeSource({ stream: () => child }, 'alsa_input.test', { secs: 1 })
  child.stdout.emit('data', tone)
  const got = await p
  assert.equal(got.ok, true)
  assert.equal(got.bytes, tone.length)
  assert.ok(got.rms > 3500)

  const dead = mkChild()
  const q = probeSource({ stream: () => dead }, 'alsa_input.test', { secs: 1 })
  dead.stdout.emit('data', Buffer.alloc(32000))
  const g2 = await q
  assert.equal(g2.ok, true, 'a silent capture did deliver samples: the numbers are the diagnosis')
  assert.equal(g2.peak, 0, 'and they say silence out loud')
}

console.log('listen ok')

