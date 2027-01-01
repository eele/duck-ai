/**
 * Voice loop decisions, tested without a board, a model or a microphone.
 *
 * The point of these is not coverage theatre. Each one pins a failure that a running
 * duck would exhibit as something confusing -- answering itself, never answering, or
 * reporting a latency it did not actually achieve.
 */
import assert from 'node:assert/strict'
import { VoiceLoop, turnDecision, percentile, echoCoverage } from '../src/listen/loop.js'

class FakeAsr {
  constructor({ partials = false } = {}) {
    // What a one-shot HTTP recogniser offers: finals only. `partials` stays a constructor
    // option because one harness test asserts the loop never reads the flag any more.
    this.partials = partials
    this.gateOpen = () => true
    this.onFinal = null
    this.onPartial = null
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
    this.current = null
    this.halts = 0
  }
  async halt() {
    this.halts++
    this._busy = false
    return { dropped: 0, halted: true }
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
  async interrupt(text) {
    this.interrupts++
    this.lastInterrupt = text
    await this.speaker?.halt?.()
  }
}

// clock we control, so the measured latency is the number we claim
let clock = 1000
const now = () => clock

function harness(opts = {}) {
  const asr = new FakeAsr({ partials: opts.partials ?? true })
  const speaker = new FakeSpeaker(opts.speaker ?? {})
  const brain = new FakeBrain({ ...(opts.brain ?? {}), speaker })
  const loop = new VoiceLoop({
    asr,
    speaker,
    brain,
    aliases: opts.aliases ?? [],
    maxTurns: opts.maxTurns ?? 0,
    now,
  })
  return { asr, speaker, brain, loop }
}

// half-duplex: the gate is the speaker's own busy state, so while it talks the mic
// feeds are refused -- and refused loudly, not silently
{
  const { asr, loop, speaker } = harness({ barge: false })
  speaker._busy = false
  assert.equal(asr.gateOpen(), true)
  assert.equal(asr.feed(Buffer.alloc(1920)), true)
  speaker._busy = true
  assert.equal(asr.gateOpen(), false)
  assert.equal(asr.feed(Buffer.alloc(1920)), false)
  assert.equal(asr.stats().bytes_dropped, 1920, 'drops are counted, not hidden')
  assert.ok(loop, 'loop constructed')
}

// Half-duplex, unconditionally: while the duck talks the capture gate is shut and the bytes
// dropped are counted. Barge-in used to keep that gate open so a spoken "暂停" could cut the
// duck off mid-sentence, and the tests here asserted the gate stayed open -- but acting on what
// is heard during playback requires partial recognition results, the HTTP service has none, and
// what the open gate actually produced in the field was the duck's own answer, played into the
// earphones whose microphone was recording, transcribed back and answered again. See loop.js.
{
  const { asr, loop, speaker, brain } = harness()
  speaker._busy = true
  assert.equal(asr.gateOpen(), false, 'the duck speaking closes the capture gate')
  assert.equal(asr.feed(Buffer.alloc(1920)), false)
  assert.equal(asr.stats().bytes_dropped, 1920, 'a refused feed is counted, not hidden')
  // A final that arrives anyway (a segment that ended a moment before) is still gated: a
  // question shouted over an answer is not answered.
  const turn = await loop.handleFinal({ text: '今天天气怎么样' })
  assert.equal(turn.kind, 'gated')
  assert.equal(brain.asks.length, 0, 'a question shouted over an answer is not answered')
  assert.equal(loop.stats().gated, 1)
}

// The echo that arrives *after* the duck stopped: the request went out while it was still
// talking, so the busy-gate cannot see the answer. Without this guard the loop answers its
// own sentence, from the second exchange onward.
{
  const asr = new FakeAsr()
  const speaker = new FakeSpeaker({})
  const asks = []
  const duckLines = []
  // A brain that actually answers with something other than the question, because the echo we
  // are testing for is the duck's own sentence coming back through the microphone.
  const brain = {
    async say(t) {
      asks.push(t)
      const a = `好的，我把${t}办好了，这样你应该听得比较清楚了哦`
      duckLines.push(a)
      await speaker.play(a)
      return { text: a, sentences: [a], ms: 0 }
    },
    async interrupt() {},
  }
  const loop = new VoiceLoop({ asr, speaker, brain, now, echoWindowMs: 8000, echoThreshold: 0.75 })
  clock += 1000
  await loop.handleFinal({ text: '音量调到六十' })
  assert.equal(asks.length, 1)
  // The duck's own words, coming back from the microphone a moment after it stopped.
  clock += 1500
  const echoed = await loop.handleFinal({ text: duckLines[0] })
  assert.equal(echoed.reason, 'echo', 'a replay of the duck\'s own answer is not a question: ' + JSON.stringify(echoed))
  assert.equal(asks.length, 1, 'the echo must not start a turn')
  // A person who reuses two characters of the duck's sentence is still a person.
  clock += 1500
  await loop.handleFinal({ text: '六十改成八十吧' })
  assert.equal(asks.length, 2, 'a partial-word overlap is not an echo')
}

// A stop word is short on purpose, and the guard must not eat it: "停" is 1 character, so the
// minimum length for an echo judgement is above it.
{
  assert.equal(echoCoverage('暂停', ['好的，我暂停了，还有什么要说的']), 0, 'short texts are never judged')
  const answer = '好的，我把音量调到六十了，这样你应该听得比较清楚'
  assert.ok(echoCoverage(answer, [answer]) >= 0.99)
  assert.ok(echoCoverage(answer.slice(0, 12), [answer]) > 0.75)
  assert.ok(echoCoverage('今天天气怎么样', [answer]) < 0.2, 'an unrelated question scores near zero')
  assert.ok(echoCoverage('六十改成八十吧', [answer]) < 0.75, 'reusing one number is not replaying the sentence')
  assert.equal(echoCoverage('任何句子', []), 0, 'nothing spoken -> nothing echoed')
}

// The partial path is gone, and the point of this block is that nothing pretends otherwise.
// Barge-in used to be tested here: one outburst = one interrupt, "请暂停一下" barges, a
// lookalike of the duck's own sentence does not, cooldown expiry lets a second one through.
// All of it required a recogniser that emits partial results, which the HTTP service does not
// have -- so the code was measuring a path that could only run on the local pipeline, and the
// local pipeline is gone. What replaces the tests is the absence itself, asserted: a loop with
// no way to be interrupted mid-sentence must not report barges it did not have.
{
  const { loop, asr } = harness()
  assert.equal(loop.handlePartial, undefined, 'there is no partial entry point left to feed')
  assert.equal('canBarge' in loop, false, 'no half-enabled barge flag to misread')
  assert.equal('barges' in loop.stats(), false, 'stats must not report an event that cannot occur')
  assert.equal(asr.onPartial, null, 'the loop subscribes to finals only')
}

// Half-duplex is the loop's own doing, not the backend's: the gate is the speaker's busy state.
// The consequence is stated in loop.js -- you cannot interrupt the duck while it is talking, you
// can while it is thinking -- and this is where that trade is pinned.
{
  const { loop, asr, speaker } = harness()
  speaker._busy = true
  assert.equal(asr.gateOpen(), false, 'the duck talking closes the gate')
  assert.equal(asr.feed(Buffer.alloc(1920)), false)
  speaker._busy = false
  assert.equal(asr.gateOpen(), true, 'quiet again -> listening again')
  assert.equal(loop.stats().barges === undefined, true)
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

// what the duck thought it heard, in the log. `chars: 6` cannot distinguish a deaf
// microphone from a recogniser hearing a noise from the model answering the wrong thing,
// and those three look identical from the outside.
{
  const infos = []
  const log = { info: (ev, f) => infos.push([ev, f]), warn() {}, debug() {}, error() {} }
  const asr = new FakeAsr()
  const speaker = new FakeSpeaker()
  const brain = new FakeBrain({ speaker })
  const loop = new VoiceLoop({ asr, speaker, brain, log, barge: false, now })
  await loop.handleFinal({ text: '。', audioS: 1.4 })
  const ign = infos.find(([ev]) => ev === 'loop.ignore')
  assert.ok(ign, 'a discarded recognition leaves a line at info level, not debug')
  assert.equal(ign[1].reason, 'content_free')
  assert.equal(ign[1].heard, '。', 'what came out of the recogniser, even when it was thrown away')
  assert.equal(ign[1].audio_s, 1.4)

  await loop.handleFinal({ text: '今天几点了', audioS: 1.1 })
  const turnLine = infos.find(([ev]) => ev === 'loop.turn')
  assert.equal(turnLine[1].text, '今天几点了', 'an answered turn carries the text it answered')
}
