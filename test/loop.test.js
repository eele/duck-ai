/**
 * Voice loop decisions, tested without a board, a model or a microphone.
 *
 * The point of these is not coverage theatre. Each one pins a failure that a running
 * duck would exhibit as something confusing -- answering itself, never answering, or
 * reporting a latency it did not actually achieve.
 */
import assert from 'node:assert/strict'
import { VoiceLoop, turnDecision, percentile } from '../src/listen/loop.js'

class FakeAsr {
  constructor() {
    this.gateOpen = () => true
    this.onFinal = null
    this.bytes = 0
    this.dropped = 0
  }
  feed(b) {
    if (!this.gateOpen()) {
      this.dropped += b.length
      return false
    }
    this.bytes += b.length
    return true
  }
  stats() {
    return { bytes_in: this.bytes, bytes_dropped: this.dropped }
  }
}

class FakeSpeaker {
  constructor({ busy = false, firstAudioMs = 300 } = {}) {
    this._busy = busy
    this.firstAudioMs = firstAudioMs
    this.onFirstAudio = null
    this.spoken = []
  }
  busy() {
    return this._busy
  }
  async play(text) {
    this.spoken.push(text)
    this.onFirstAudio?.({ ms: this.firstAudioMs, basis: 'test' })
  }
}

class FakeBrain {
  constructor({ throws = false, delayMs = 0, speaker = null } = {}) {
    this.asks = []
    this.interrupts = 0
    this.throws = throws
    this.delayMs = delayMs
    // The brain answers by speaking, so a fake brain that only returns a string
    // cannot exercise first-audio timing at all -- which is the number we care about.
    this.speaker = speaker
  }
  async say(text) {
    this.asks.push(text)
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs))
    if (this.throws) throw new Error('llm exploded')
    await this.speaker?.play?.(text)
    return { text, sentences: [text], ms: this.delayMs }
  }
  async interrupt() {
    this.interrupts++
  }
}

// clock we control, so the measured latency is the number we claim
let clock = 1000
const now = () => clock

function harness(opts = {}) {
  const asr = new FakeAsr()
  const speaker = new FakeSpeaker(opts.speaker ?? {})
  const brain = new FakeBrain({ ...(opts.brain ?? {}), speaker })
  const loop = new VoiceLoop({ asr, speaker, brain, aliases: opts.aliases ?? [], maxTurns: opts.maxTurns ?? 0, now })
  return { asr, speaker, brain, loop }
}

// half-duplex: the gate is the speaker's own busy state, so while it talks the mic
// feeds are refused -- and refused loudly, not silently
{
  const { asr, loop, speaker } = harness()
  speaker._busy = false
  assert.equal(asr.gateOpen(), true)
  assert.equal(asr.feed(Buffer.alloc(1920)), true)
  speaker._busy = true
  assert.equal(asr.gateOpen(), false)
  assert.equal(asr.feed(Buffer.alloc(1920)), false)
  assert.equal(asr.stats().bytes_dropped, 1920, 'drops are counted, not hidden')
  assert.ok(loop, 'loop constructed')
}

// stop word interrupts and does not answer
{
  const { loop, brain, speaker } = harness()
  const turn = await loop.handleFinal({ text: '闭嘴' })
  assert.equal(turn.kind, 'stop')
  assert.equal(brain.interrupts, 1)
  assert.equal(brain.asks.length, 0, 'a stop word must never reach the LLM')
  assert.equal(speaker.spoken.length, 0)
  assert.equal(loop.stats().stops, 1)
}

// operator aliases work the same way
{
  const { loop, brain } = harness({ aliases: ['嘘'] })
  await loop.handleFinal({ text: '嘘' })
  assert.equal(brain.asks.length, 0)
  assert.equal(loop.stats().stops, 1)
}

// empty recognition is ignored rather than asked about
{
  const { loop, brain } = harness()
  const turn = await loop.handleFinal({ text: '   ' })
  assert.equal(turn.kind, 'ignore')
  assert.equal(brain.asks.length, 0)
  assert.equal(loop.turns.length, 0)
}

// answer turn: TTFA is measured from when the sentence was heard, not from the
// speaker's own turn start -- the difference is exactly the LLM plus synthesis time
{
  clock = 5000
  const { loop, speaker } = harness()
  const originalPlay = speaker.play.bind(speaker)
  speaker.play = async (text) => {
    clock += 400 // thinking + synthesis happens before any sound
    await originalPlay(text) // the hook fires here
    clock += 600 // the rest of the utterance plays out
  }
  const turn = await loop.handleFinal({ text: '今天天气怎么样', audioS: 2.1 })
  assert.equal(turn.kind, 'answer')
  assert.equal(turn.sentences, 1)
  assert.ok(turn.ttfaMs >= 400, `ttfa should include the thinking delay, got ${turn.ttfaMs}`)
  assert.ok(turn.ttfaMs < 1100, `ttfa must stop at first audio, not the end, got ${turn.ttfaMs}`)
}

// an exception inside the turn is counted, never swallowed
{
  const { loop, brain } = harness({ brain: { throws: true } })
  const turn = await loop.handleFinal({ text: '讲个笑话' })
  assert.equal(turn.kind, 'answer')
  assert.equal(turn.sentences, 0)
  assert.equal(loop.stats().errors, 1, 'a dead turn has to show up in the numbers')
  assert.equal(brain.asks.length, 1)
}

// turn budget
{
  const { loop } = harness({ maxTurns: 2 })
  assert.equal(loop.exhausted(), false)
  await loop.handleFinal({ text: '一' })
  await loop.handleFinal({ text: '二' })
  assert.equal(loop.exhausted(), true)
}

// percentile: nearest rank, and it refuses to invent numbers from nothing
assert.equal(percentile([100, 200, 300], 50), 200)
assert.equal(percentile([100], 95), 100)
assert.equal(percentile([], 50), -1)
assert.equal(percentile([100, -1, 300], 50), 100, 'unmeasured turns are skipped, not averaged in as zero')

// decision function is total: no input throws, nothing answers an empty string
for (const junk of ['', null, undefined, '  ', '\n']) {
  assert.equal(turnDecision(junk).kind, 'ignore')
}

console.log('loop ok')

// A click, a breath, or one mis-heard character must not cost a conversation turn.
// The recogniser mis-hears about one in ten characters, so fragments are routine, and
// each one answered is eight seconds of duck for nothing.
{
  const { loop, brain } = harness()
  for (const frag of ['.', '。', '！', '??', '~~~', '  ', '——']) {
    const turn = await loop.handleFinal({ text: frag })
    assert.equal(turn?.kind ?? 'ignore', 'ignore', `fragment ${JSON.stringify(frag)} must not be answered`)
  }
  assert.equal(brain.asks.length, 0, 'content-free recognitions never reach the LLM')
  assert.equal(loop.turns.length, 0)
}
assert.equal(turnDecision('嗯').kind, 'answer', 'a single real character is still speech')
assert.equal(turnDecision('闭嘴').kind, 'stop')
