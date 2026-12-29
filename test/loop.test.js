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
  constructor({ partials = true } = {}) {
    // The capability the loop reads to decide whether barge-in can act. A one-shot HTTP
    // backend sets it false, and that has to be visible here or this fake would silently
    // stand in for a backend that cannot exist.
    this.partials = partials
    this.backend = partials ? 'local' : 'http'
    this.gateOpen = () => true
    this.onFinal = null
    this.onPartial = null
    this.bytes = 0
    this.dropped = 0
  }
  partial(text) {
    return this.onPartial?.({ text })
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
    barge: opts.barge ?? true,
    bargeCooldownMs: opts.bargeCooldownMs ?? 1500,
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

// §5.4: with barge-in the microphone stays open during playback, because a closed
// microphone cannot hear "暂停" either. What closes is the *decision*, not the audio.
{
  const { asr, loop, speaker, brain } = harness()
  speaker._busy = true
  assert.equal(asr.gateOpen(), true, 'barge keeps capture open while the duck talks')
  assert.equal(asr.feed(Buffer.alloc(1920)), true)
  const turn = await loop.handleFinal({ text: '今天天气怎么样' })
  assert.equal(turn.kind, 'gated')
  assert.equal(brain.asks.length, 0, 'a question shouted over an answer is not answered')
  assert.equal(loop.stats().gated, 1)
}

// ...but only when a partial can actually act on it. On the one-shot backend the gate stayed
// open for a benefit that does not exist there, and the duck transcribed its own answer out
// of the listener's own earphones and answered it -- which the user saw as "it keeps answering
// the first question".
{
  const warns = []
  const log = { warn: (k, o) => warns.push([k, o]), info() {}, debug() {}, error() {}, req() {}, res() {} }
  const { asr, speaker } = harness({ partials: false })
  const loop2 = new VoiceLoop({ asr, speaker, brain: new FakeBrain({ speaker }), log, barge: true, now })
  speaker._busy = true
  assert.equal(asr.gateOpen(), false, 'no partials -> the mic is gated while the duck speaks')
  assert.equal(asr.feed(Buffer.alloc(1920)), false)
  assert.equal(loop2.canBarge, false)
  assert.deepEqual(warns.map((w) => w[0]), ['loop.barge.disabled'], 'the lost feature is announced, not silently dropped')
  assert.match(warns[0][1].hint, /local/)
  speaker._busy = false
  assert.equal(asr.gateOpen(), true, 'idle again -> listening again')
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

// One outburst is one interrupt: the engine re-emits the partial every frame.
{
  const { loop, brain, speaker } = harness()
  speaker._busy = true
  clock = 5000
  await loop.handlePartial({ text: '谔' })
  await loop.handlePartial({ text: '暂停' })
  await loop.handlePartial({ text: '暂停' })
  await loop.handlePartial({ text: '暂停' })
  assert.equal(brain.interrupts, 1, 'cooldown, not one abort per frame')
  assert.equal(speaker.halts, 1)
  assert.equal(loop.stats().barges, 1)
}

// The word does not have to be all of it, or the last of it: "请暂停一下" interrupts.
// This is why the match runs on the delta of a partial instead of the whole segment.
{
  const { loop, brain, speaker } = harness()
  speaker._busy = true
  clock = 60000
  await loop.handlePartial({ text: '请' })
  await loop.handlePartial({ text: '请暂停' })
  assert.equal(brain.interrupts, 1, 'the sentence need not end on the word')
  await loop.handlePartial({ text: '请暂停一下' })
  assert.equal(brain.interrupts, 1, 'the cooldown still applies')
}

// Character-by-character partials: the streaming engine emits one character per frame,
// so a window that only looked at the new characters would see 「暂」 then 「停」 and match
// neither. Measured on a real worker before it was written down here.
{
  const { loop, brain, speaker } = harness()
  speaker._busy = true
  clock = 70000
  for (const t of ['环', '环境', '环境静', '环境静默', '环境静默以']) await loop.handlePartial({ text: t })
  await loop.handlePartial({ text: '环境静默以暂' })
  await loop.handlePartial({ text: '环境静默以暂停' })
  assert.equal(brain.interrupts, 1, 'a word split across two partials still interrupts')
}

// Partials while idle are ordinary in-flight speech, not interrupts.
{
  const { loop, brain } = harness()
  clock = 9000
  await loop.handlePartial({ text: '暂停' })
  assert.equal(brain.interrupts, 0, 'the word belongs to a normal sentence when nothing is playing')
}

// Echo guard: the whitelist matches the tail of what was heard, so a sentence the duck
// is itself playing that ends with the word must not count as the person saying it.
{
  const { loop, speaker, brain } = harness()
  speaker._busy = true
  speaker.current = '你先等一下，暂停'
  clock = 20000
  await loop.handlePartial({ text: '你先等一下暂停' })
  assert.equal(brain.interrupts, 0, 'the duck silencing itself mid-sentence is the worse failure')
}

// Echo guard is per word: the duck saying 安静 must not make 暂停 unhearable.
{
  const { loop, speaker, brain } = harness()
  speaker._busy = true
  speaker.current = '这里很安静'
  clock = 30000
  await loop.handlePartial({ text: '有人说话暂停' })
  assert.equal(brain.interrupts, 1)
}

// Cooldown expiry: a second, later outburst barges again.
{
  const { loop, brain } = harness({ bargeCooldownMs: 1500 })
  clock = 40000
  const { speaker } = loop
  speaker._busy = true
  await loop.handlePartial({ text: 'wait' })
  speaker._busy = true
  clock = 42000
  await loop.handlePartial({ text: 'wait' })
  assert.equal(brain.interrupts, 2)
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
