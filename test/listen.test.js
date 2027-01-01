/**
 * Listening plumbing tests. No board, no microphone: what is verified here is the part that
 * breaks silently when something else changes its output format -- the capture command line,
 * the level measurement, the source resolution.
 *
 * These tests used to open with a block parsing `asr_live.py`'s stdout (`[FINAL vad_end]
 * (1.83s / 精修 214ms) ...`, partials rewritten in place with \r, chunk-boundary splitting).
 * That protocol left the codebase when recognition became an HTTP call, so the parser and its
 * tests are gone together. Keeping tests for a format nothing emits is how a suite starts
 * lying about coverage.
 */
import assert from 'node:assert/strict'
import { recordCommand, pcmLevel, probeSource } from '../src/listen/audioSource.js'
import { isStopWord } from '../src/agent/persona.js'

// capture command: the node name is quoted (it contains dots), the format is what
// asr_live.py expects, and the node is addressed by name, never by id
const cmd = recordCommand('alsa_input.platform-soc_sound-analog-card.es8326-hifI.avss-0-stereo-mic', { latencyMs: 120 })
assert.match(cmd, /^pw-record --target 'alsa_input\./)
assert.match(cmd, /--rate 16000 --channels 1 --format s16/)
assert.match(cmd, /--latency 120ms/)
assert.match(cmd, /-q 8 -$/)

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

