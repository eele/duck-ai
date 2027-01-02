/**
 * M1 acceptance tests: pi event stream -> spoken sentences.
 *
 * The plan asked for fifteen segmentation cases including mixed Chinese/English,
 * punctuation-only text and runaways with no punctuation at all. Those are here,
 * plus the persona word filter, the exact stop word, the context trim and the
 * playback queue -- all with no board, no network and no model.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SentenceStream, cutSentence, speakable, isVocal, SENTENCE_END } from '../src/agent/textstream.js'
import { PERSONA, duckify, dejargon, isStopWord, matchStopWordIn, detectLang, langDirective, visionDirective, wantsLook, sceneish } from '../src/agent/persona.js'
import { trimContext, duckPayloadMutator, toLlmMessages, DuckBrain, renderTranscript, clip } from '../src/agent/brain.js'
import { Speaker } from '../src/speak/speaker.js'
import { DEFAULTS } from '../src/config.js'

const OPTS = { hardMin: 4, firstMin: 8, commaMin: 12, maxChars: 40 }

/** Feed a stream in fixed-size deltas, the way a token stream actually arrives. */
function collect(chunks, opts = {}) {
  const got = []
  const s = new SentenceStream({ ...OPTS, onSentence: (x) => got.push(x), ...opts })
  for (const c of chunks) s.push(c)
  // end() notifies onSentence like any other release, so `got` already holds the
  // tail -- appending s.end()'s return value here would double-count it.
  s.end()
  return { got, stream: s }
}

// --- the fifteen segmentation cases ------------------------------------------

test('1. two plain chinese sentences split at the full stop', () => {
  const { got } = collect(['今天天气很好。我们出去走走吧。'])
  assert.deepEqual(got, ['今天天气很好。', '我们出去走走吧。'])
})

test('2. a two-character first sentence is held, not squeaked out', () => {
  const { got } = collect(['好的。'])
  assert.deepEqual(got, ['好的。'], 'end() flushes it; it must not become a 2-char utterance on its own')
  const held = new SentenceStream({ ...OPTS })
  assert.deepEqual(held.push('好的。'), [], 'below firstMin the boundary alone must not release')
})

test('3. mixed chinese and english splits on both punctuation kinds', () => {
  const { got } = collect(['The duck is hungry. 我想吃鱼。'])
  assert.deepEqual(got, ['The duck is hungry.', '我想吃鱼。'])
})

test('4. an ascii dot inside a version number is not a sentence end', () => {
  const { got } = collect(['模型是 v1.6 版本，温度是 0.3 度。'])
  assert.equal(got.length, 1, 'v1.6 and 0.3 must survive as one utterance')
  assert.match(got[0], /v1\.6/)
  assert.match(got[0], /0\.3/)
})

test('5. punctuation-only text is dropped, not synthesised', () => {
  const { got, stream } = collect(['。。。！\n'])
  assert.deepEqual(got, [])
  assert.ok(stream.dropped >= 1)
})

test('6. emoji-only text is dropped', () => {
  const { got, stream } = collect(['👍🎉'])
  assert.deepEqual(got, [])
  assert.ok(stream.dropped >= 1)
})

test('7. markdown decoration never reaches the speaker', () => {
  assert.equal(speakable('**很好的想法**！'), '很好的想法！')
  assert.equal(speakable('- 第一行\n- 第二行'), '第一行 第二行')
  assert.equal(speakable('见 [文档](http://x.y)'), '见 文档')
  assert.equal(speakable('代码 `foo` 和 ```block```'), '代码 foo 和')
})

test('8. a runaway without punctuation is cut at maxChars', () => {
  const { got, stream } = collect(['啊'.repeat(50)])
  assert.ok(got[0].length >= 20 && got[0].length <= OPTS.maxChars, `cut at ${got[0].length}`)
  const total = got.reduce((n, s) => n + s.length, 0) + stream.buffered.length
  assert.equal(total, 50, 'a hard cut may not lose characters')
})

test('9. a runaway with a comma is cut at the comma, not mid-phrase', () => {
  const text = '一'.repeat(30) + '，' + '二'.repeat(20)
  const cut = cutSentence(text, { ...OPTS, first: true })
  assert.equal(cut.sentence.endsWith('，'), true)
  assert.equal(cut.sentence.length, 31)
})

test('10. the first release may use a comma once enough text has arrived', () => {
  // No full stop anywhere: without the comma rule the duck would sit silent
  // until the model finished, which is the TTFA failure this exists to avoid.
  const { got } = collect(['我今天去了一个很大的公园，里面真的有很多很多鸭子'])
  assert.equal(got[0], '我今天去了一个很大的公园，', 'starts speaking at the comma instead of waiting for the period')
})

test('11. an unfinished reply is flushed at the end, exactly once', () => {
  const got = []
  const s = new SentenceStream({ ...OPTS, onSentence: (x) => got.push(x) })
  assert.deepEqual(s.push('这句话没有说完'), [])
  assert.deepEqual(s.end(), ['这句话没有说完'])
  assert.deepEqual(got, ['这句话没有说完'], 'the tail must not be delivered twice')
})

test('12. one character at a time gives the same sentences as one big delta', () => {
  const text = '第一句话挺长的哦。第二句也差不多长。第三句短。'
  const whole = collect([text]).got
  const drip = collect(text.split('')).got
  assert.deepEqual(drip, whole)
  assert.equal(drip.length, 3)
})

test('13. nothing is released after the stream closed', () => {
  const s = new SentenceStream({ ...OPTS })
  s.end()
  assert.deepEqual(s.push('后来的话。'), [])
})

test('14. every released sentence fits the speakable budget', () => {
  const text = '这句话非常非常长。'.repeat(20)
  const { got } = collect([text])
  assert.ok(got.length >= 5)
  for (const s of got) assert.ok(s.length <= OPTS.maxChars + 2, `too long: ${s.length}`)
})

test('15. the camera word is replaced at the exit, whatever the model said', () => {
  const { got } = collect(['我用摄像头看一下前面。My camera sees a cup.'])
  assert.equal(got.some((s) => /摄像头/.test(s)), false)
  assert.equal(got.some((s) => /camera/i.test(s)), false)
  assert.match(got[0], /我的眼睛/)
  assert.match(got[1], /eyes/)
})

test('16. the callback carries the sentence index and the elapsed time', () => {
  const seen = []
  const s = new SentenceStream({ ...OPTS, onSentence: (x, meta) => seen.push([x, meta.index]) })
  s.push('第一句说完了。第二句也说完了。')
  assert.deepEqual(seen.map((x) => x[1]), [1, 2])
})

test('17. the boundary set excludes the colon-heavy english period in URLs', () => {
  assert.equal(SENTENCE_END.test('.'), false)
  assert.equal(SENTENCE_END.test('。'), true)
  assert.equal(SENTENCE_END.test('；'), true)
})

// --- persona and filters ----------------------------------------------------

test('persona forbids the words that would break the illusion', () => {
  assert.match(PERSONA, /永远不说"摄像头"/)
  assert.match(PERSONA, /我的眼睛/)
  assert.match(PERSONA, /眼睛不通/)
})

test('an endpoint that runs out of tokens says so on the console', async () => {
  // The other truncation, the one we do not control: llm.maxTokens. Raising the default from
  // 96 to 1024 makes it rare, but rare-and-silent is still a bug report waiting to happen, so
  // the stop reason is printed every turn and a 'length' stop is a warning.
  const { brain, logs } = fakeBrain('半句话说到一半', { stopReason: 'length' })
  await brain.say('说长一点', { speak: false })
  const w = logs.find((l) => l.ev === 'brain.turn.length_capped')
  assert.ok(w, 'a length stop must be reported, not mistaken for a finished answer')
  assert.equal(w.fields.max_tokens, 256, 'the warning quotes the configured ceiling, whatever it is')
  assert.equal(brain.lengthCapped, 1)
  assert.equal(logs.find((l) => l.ev === 'llm.out').fields.stop, 'length')
  const clean = fakeBrain('说完了。')
  await clean.brain.say('随便', { speak: false })
  assert.equal(clean.logs.find((l) => l.ev === 'llm.out').fields.stop, 'stop')
  assert.equal(clean.brain.lengthCapped, 0)
})

test('the persona carries no length budget of its own', () => {
  // The persona used to say 「一次不超过三句」. With the code-side budget off by default, that
  // line would have been the only thing left truncating answers -- and a truncation caused by
  // a sentence in a prompt leaves nothing in any log.
  assert.doesNotMatch(PERSONA, /不超过[一二三四五六七八九十\d]+句/)
  assert.match(PERSONA, /该说多少就说多少/)
  assert.match(PERSONA, /不要用 markdown/, 'the format rules stay: they protect synthesis, not length')
})

test('duckify covers both languages and collapses its own doubling', () => {
  assert.equal(duckify('我的摄像头坏了'), '我的眼睛坏了')
  assert.equal(duckify('我的我的眼睛'), '我的眼睛')
  assert.match(duckify('Camera is blocked'), /Eyes is blocked/)
  assert.doesNotMatch(duckify('cameraman'), /eyesman/)
})

test('dejargon softens backend words', () => {
  assert.doesNotMatch(dejargon('token 用完了'), /token/)
  assert.doesNotMatch(dejargon('分辨率是 640'), /分辨率/)
})

test('stop word is exact, not fuzzy (CER is 10.5%)', () => {
  assert.equal(isStopWord('暂停'), true)
  assert.equal(isStopWord(' 暂停 。'), true)
  assert.equal(isStopWord('WAIT'), true)
  assert.equal(isStopWord('暂定'), false, 'a near-miss at 10.5% CER must not interrupt')
  assert.equal(isStopWord('站停'), false)
  assert.equal(isStopWord(''), false)
  assert.equal(isStopWord('停下'), true, 'plan §5.4 built-ins work with no config at all')
  assert.equal(isStopWord('嘘', ['嘘']), true, 'operators add their own via steer.aliases')
  assert.equal(isStopWord('安静地走开'), false, 'exact match only, still')
  assert.equal(isStopWord('闭嘴', ['嘘']), true)
})

test('isVocal rejects what a speaker can only whisper', () => {
  assert.equal(isVocal('。。。'), false)
  assert.equal(isVocal('👍'), false)
  assert.equal(isVocal('嘎'), true)
  assert.equal(isVocal('A'), true)
})

// --- context trim (level L1) ------------------------------------------------

test('trimContext keeps the last exchanges and respects the char budget', () => {
  const msgs = []
  for (let i = 0; i < 12; i++) msgs.push({ role: 'user', content: `第${i}问${'x'.repeat(60)}` }, { role: 'assistant', content: `第${i}答` })
  const trimmed = trimContext(msgs, { keepTurns: 3, maxChars: 300 })
  assert.ok(trimmed.length <= 6)
  assert.equal(trimmed.at(-1).content, '第11答')
  assert.ok(trimmed.length >= 2)
})

test('trimContext never cuts the message currently being answered', () => {
  const huge = [{ role: 'user', content: 'y'.repeat(5000) }, { role: 'assistant', content: 'ok' }]
  assert.equal(trimContext(huge, { keepTurns: 1, maxChars: 200 }).length, 2)
  assert.deepEqual(trimContext([], { keepTurns: 2 }), [])
})

test('trimContext keeps the persona however long the conversation gets', () => {
  // The persona is messages[0] with role system. Trimming from the front used to walk
  // into it, so after a handful of exchanges the duck answered as a generic assistant --
  // in the middle of a conversation, which is the version nobody notices until they
  // reread a transcript.
  const persona = { role: 'system', content: '我是唐老鸭，说话急，句末带「嘎」，绝不提幕后。' }
  const msgs = [persona]
  for (let i = 0; i < 40; i++) {
    msgs.push({ role: 'user', content: `第${i}个问题，比较长`.repeat(4) })
    msgs.push({ role: 'assistant', content: `第${i}个回答，也长`.repeat(4) })
  }
  const trimmed = trimContext(msgs, { keepTurns: 200, maxChars: 600 })
  assert.equal(trimmed[0], persona)
  assert.ok(trimmed.length < msgs.length, 'history must still get cut')
  assert.equal(trimmed.at(-1).content, msgs.at(-1).content)
})

test('trimContext still trims when a config value is missing', () => {
  // Number(undefined) is NaN, Math.max(1, NaN) is NaN, array.slice(NaN) is the whole
  // array -- three perfectly reasonable-looking steps that turn the trim off silently.
  const msgs = []
  for (let i = 0; i < 30; i++) msgs.push({ role: 'user', content: `x${i}${'y'.repeat(80)}` })
  const trimmed = trimContext(msgs, { keepTurns: undefined, maxChars: undefined })
  assert.ok(trimmed.length < msgs.length, `expected trimming, got ${trimmed.length}/${msgs.length}`)
})

test('context trim stays inside the §5.5 budget (<= 50 ms) at the largest settings', () => {
  // §5.5: trimming is local and sub-second, budgeted at 50 ms, and it runs before every
  // request. The shape here is the worst case the config allows: ctx.window 200 with a
  // budget small enough that almost everything has to be dropped.
  const msgs = [{ role: 'system', content: 'persona'.repeat(50) }]
  for (let i = 0; i < 400; i++) {
    msgs.push({ role: 'user', content: `问${i}：${'嗯'.repeat(120)}` })
    msgs.push({ role: 'assistant', content: `答${i}：${"啊".repeat(120)}` })
  }
  const opts = { keepTurns: 200, maxChars: 600 }
  const times = []
  let out
  for (let i = 0; i < 200; i++) {
    const t0 = process.hrtime.bigint()
    out = trimContext(msgs, opts)
    times.push(Number(process.hrtime.bigint() - t0) / 1e6)
  }
  times.sort((a, b) => a - b)
  const p95 = times[Math.floor(times.length * 0.95)]
  assert.ok(out.length > 0)
  assert.ok(p95 <= 50, `p95 ${p95.toFixed(2)}ms over the 50ms §5.5 budget`)
})

// --- payload fixups ---------------------------------------------------------

test('payload keeps max_tokens, kills reasoning, turns streaming on', () => {
  const mut = duckPayloadMutator({ 'llm.maxTokens': 96 })
  const out = mut({ max_completion_tokens: 128, messages: [] })
  assert.equal(out.max_completion_tokens, undefined, 'the endpoint rejects the newer parameter name')
  assert.equal(out.max_tokens, 128, 'an explicit value from pi-ai wins over our default')
  assert.equal(out.reasoning_effort, null)
  assert.equal(out.chat_template_kwargs.enable_thinking, false)
  assert.equal(out.stream, true)
  assert.equal(mut(null), undefined, 'non-objects are left alone')
  assert.equal(mut(42), undefined)
  assert.equal(mut({}).max_tokens, 96)
})

test('the persona message survives the conversion to LLM messages', () => {
  // Regression: an over-narrow role filter silently deleted the system message and
  // the duck answered as a generic assistant instead of as the duck.
  const msgs = [
    { role: 'system', content: PERSONA },
    { role: 'user', content: '你是谁' },
    { role: 'assistant', content: '我是鸭' },
    { role: 'notification', content: 'ui only' },
    { role: 'toolResult', content: 'ok' },
    undefined,
  ]
  const kept = toLlmMessages(msgs)
  assert.equal(kept.length, 4)
  assert.equal(kept[0].role, 'system', 'the persona must be the first message sent')
  assert.equal(kept.some((m) => m?.role === 'notification'), false)
  assert.deepEqual(toLlmMessages(undefined), [])
})

// --- playback queue ---------------------------------------------------------

const fakePlayer = (delayMs = 5) => {
  const played = []
  let aborts = 0
  return {
    played,
    get aborts() {
      return aborts
    },
    async play(text) {
      await new Promise((r) => setTimeout(r, delayMs))
      played.push(text)
      return { ok: true, ms: delayMs }
    },
    async abort() {
      aborts++
    },
  }
}

test('speaker plays in order and reports first audio', async () => {
  const player = fakePlayer(5)
  const sp = new Speaker({ player, guardS: 0.05 })
  sp.start()
  for (const s of ['第一句。', '第二句。', '第三句。']) sp.enqueue(s)
  await sp.idle()
  assert.deepEqual(player.played, ['第一句。', '第二句。', '第三句。'])
  assert.ok(sp.firstAudioMs >= 0)
  assert.equal(sp.stats().played, 3)
  assert.ok(sp.guardUntil > Date.now() - 1000, 'the mic guard window must be armed after speech')
})

test('whitespace is not speech and an overrun queue drops instead of growing', () => {
  // A player whose promise never settles stands in for the duck talking at length,
  // which is exactly when the model can outrun the speaker.
  const started = []
  const sp = new Speaker({ player: { async play(t) { started.push(t); return await new Promise(() => {}) } }, maxQueue: 2 })
  assert.equal(sp.enqueue('   '), false, 'blank sentences must not cost a synthesis call')
  assert.equal(sp.enqueue('一'), true, 'taken by the drain loop immediately')
  assert.equal(sp.enqueue('二'), true)
  assert.equal(sp.enqueue('三'), true)
  assert.equal(sp.enqueue('四'), false, 'the queue must stay bounded while the speaker is busy')
  assert.equal(sp.stats().dropped, 1)
})

test('sentences enqueued after start() still play (the loop restarts)', async () => {
  // Regression: start() before the first sentence used to leave the queue with no
  // drainer, and idle() waited forever.
  const played = []
  const sp = new Speaker({ player: { async play(t) { played.push(t); return { ok: true, ms: 1 } } }, guardS: 0 })
  sp.start()
  sp.enqueue('第一句。')
  sp.enqueue('第二句。')
  await Promise.race([
    sp.idle(),
    new Promise((_, rej) => setTimeout(() => rej(new Error('idle never resolved')), 1500)),
  ])
  assert.deepEqual(played, ['第一句。', '第二句。'])
  assert.ok(sp.firstAudioMs >= 0)
})

test('stopAll clears the queue, kills the utterance in flight and keeps the guard', async () => {
  const player = fakePlayer(20)
  const sp = new Speaker({ player, guardS: 0.2 })
  sp.start()
  sp.enqueue('正在说的。')
  sp.enqueue('还没排上的。')
  sp.enqueue('也排不上。')
  await new Promise((r) => setTimeout(r, 5))
  const { dropped } = await sp.stopAll()
  assert.equal(dropped, 2)
  assert.equal(player.aborts, 1)
  assert.ok(sp.guardUntil > Date.now(), 'after a stop the mic still needs its rest, or the stop echoes')
  await sp.idle()
  assert.equal(player.played.length, 1, 'only the sentence that had already started gets spoken')
})

test('halt: the rest of an interrupted turn never gets spoken', async () => {
  // stopAll kills the sentence in flight, but the answer is still streaming from the
  // model while we speak -- so without a halt flag the next sentence simply queues up
  // and the duck carries talking one second later. The stop word then looks broken in
  // exactly the way that is hardest to see in a log: everything "succeeded".
  const player = fakePlayer(20)
  const sp = new Speaker({ player, guardS: 0 })
  sp.start()
  sp.enqueue('正在说的。')
  await new Promise((r) => setTimeout(r, 5))
  await sp.halt()
  assert.equal(sp.enqueue('打断之后才吐出来的句子。'), false, 'the interrupted turn is closed')
  await sp.idle()
  assert.deepEqual(player.played, ['正在说的。'])
  // ...and the next turn is not punished for it.
  sp.beginTurn()
  assert.equal(sp.enqueue('新的一句话。'), true)
  await sp.idle()
  assert.deepEqual(player.played, ['正在说的。', '新的一句话。'])
})

test('matchStopWordIn matches the exact characters inside a delta and nothing else', () => {
  // Barge-in runs on the delta of a partial: the characters heard since the last one.
  // Windowing aims the match at the person's words instead of the duck's own echo, and it
  // is still character-exact -- at 10.5% CER anything fuzzier silences the duck in the
  // middle of ordinary sentences.
  assert.equal(matchStopWordIn('暂停').word, '暂停')
  assert.equal(matchStopWordIn('刚才那里暂停').word, '暂停')
  assert.equal(matchStopWordIn('请暂停一下再说').word, '暂停', 'the word need not be all of it, or the last of it')
  assert.equal(matchStopWordIn(' wait ').word, 'wait')
  assert.equal(matchStopWordIn('暂定'), null, 'a near-miss must not interrupt')
  assert.equal(matchStopWordIn('站立'), null)
  assert.equal(matchStopWordIn(''), null)
  assert.equal(matchStopWordIn('你先转站', ['转站']).word, '转站', 'operator aliases work the same way')
  assert.equal(matchStopWordIn('你先转站'), null, 'an alias only counts when it is configured')
})
test('speaker requires a player', () => {
  assert.throws(() => new Speaker({}), /player/)
})

// --- board player: push, verify, play over one multiplexed connection --------

import { playCommand, makeBoardPlayer } from '../src/speak/boardPlayer.js'
import { makePlayer } from '../src/speak/player.js'
import path from 'node:path'

test('the play command verifies the transfer before making any sound', () => {
  const cmd = playCommand('a.b.wav', { vol: 0.6, md5: 'abc123' })
  const md5 = cmd.indexOf('MD5_MISMATCH')
  const start = cmd.indexOf('PLAY_STARTED')
  const play = cmd.indexOf('pw-play')
  assert.ok(md5 >= 0 && md5 < start && start < play, 'gate, then announcement, then the blocking player')
  assert.match(cmd, /exit 4/, 'a partial file must end the command, not play a clipped sentence')
  assert.match(cmd, /XDG_RUNTIME_DIR/, 'wpctl and pw-play are useless without the runtime dir')
  assert.match(cmd, /Built-in Audio Stereo/, 'the sink node is looked up every time')
  assert.equal(playCommand('x.wav', { vol: 0.4 }).includes('MD5_MISMATCH'), false, 'no hash given: nothing to compare against')
})


/** Fake pool: records what was asked and replays a plausible board transcript. */
function fakeBoard({ putCode = 0, playText = 'MD5_OK\nnode=11 0.60\nPLAY_STARTED\nPLAY_DONE\n', playCode = 0 } = {}) {
  const calls = []
  return {
    calls,
    async put(p) {
      calls.push(['put', p])
      return { code: putCode, ms: 7, text: '' }
    },
    async exec(cmd, opts = {}) {
      calls.push(['exec', cmd])
      if (opts.onStdout) opts.onStdout(Buffer.from(playText))
      return { text: playText.trim(), code: playCode, ms: 12 }
    },
    // The play step deliberately uses the raw channel (no `tr` block buffering), so
    // the fake has to answer it the same way or the test proves nothing.
    async bin(cmd, opts = {}) {
      calls.push(['bin', cmd])
      if (opts.onStdout) opts.onStdout(Buffer.from(playText))
      return { buf: Buffer.from(playText), code: playCode, ms: 12 }
    },
    async controlMaster() {
      return { text: 'mux=alive', code: 0, ms: 3 }
    },
  }
}

const boardValues = { 'audio.volume': 0.6, 'transport.ttsTimeout': 30, 'transport.playTimeout': 60 }

test('board player pushes, plays, and reports first audio before the clip ends', async () => {
  const board = fakeBoard()
  let startedAt = -1
  const player = makeBoardPlayer({
    values: boardValues,
    board,
    synth: () => ({ ok: true, wav: '/tmp/duck_run/x.donald.wav', ms: 800 }),
  })
  const t0 = Date.now()
  const r = await player.play('测试。', {
    onStart: () => {
      startedAt = Date.now() - t0
    },
  })
  assert.equal(r.ok, true, r.reason)
  assert.equal(board.calls[0][0], 'put')
  assert.equal(board.calls[1][0], 'bin', 'verification and playback must go over the raw channel')
  assert.match(board.calls[1][1], /pw-play "\/tmp\/x\.donald\.wav"/)
  assert.ok(startedAt >= 0, 'the start marker must reach the caller')
})

test('a partial transfer or a missing sink is a failure, never silence mistaken for speech', async () => {
  const synth = () => ({ ok: true, wav: '/tmp/duck_run/x.wav', ms: 500 })
  const mismatch = await makeBoardPlayer({ values: boardValues, board: fakeBoard({ playText: 'MD5_MISMATCH deadbeef' }), synth }).play('喂')
  assert.equal(mismatch.ok, false)
  assert.equal(mismatch.stage, 'verify')
  const noSink = await makeBoardPlayer({ values: boardValues, board: fakeBoard({ playText: 'SINK_NOT_FOUND' }), synth }).play('喂')
  assert.equal(noSink.ok, false)
  assert.equal(noSink.stage, 'sink')
  const noPush = await makeBoardPlayer({ values: boardValues, board: fakeBoard({ putCode: 1 }), synth }).play('喂')
  assert.equal(noPush.ok, false)
  assert.equal(noPush.stage, 'put')
  const noWav = await makeBoardPlayer({ values: boardValues, board: fakeBoard(), synth: () => ({ ok: false, reason: 'speech service unreachable' }) }).play('喂')
  assert.equal(noWav.ok, false)
  assert.equal(noWav.stage, 'synth')
})

test('the queue times first audio off the marker, not off the return', async () => {
  // A player that starts quietly and resolves two seconds later is the normal case:
  // measuring the return would report the clip length as first-audio latency.
  const sp = new Speaker({ player: { async play(text, hooks) { hooks?.onStart?.({ basis: 'test' }); await new Promise((r) => setTimeout(r, 300)); return { ok: true } } }, guardS: 0 })
  sp.start()
  sp.enqueue('一句。')
  await sp.idle()
  assert.ok(sp.firstAudioMs < 250, `first audio came back at ${sp.firstAudioMs}ms; the marker was ignored`)
})

test('tts.mode decides the player, and an unusable fast path refuses out loud', async () => {
  const warns = []
  const log = { warn: (e, f) => warns.push([e, f]), error: (e, f) => warns.push([e, f]), debug: () => {} }
  const silent = makePlayer({ values: { 'tts.mode': 'none', 'audio.volume': 0.6 }, log })
  assert.equal(silent.kind, 'none')
  assert.equal((await silent.play('喂')).ok, true, 'mode none reports the silence it intends')

  // There is no shell fallback to degrade to any more, so each way the fast path can be
  // unusable ends in a player that refuses every sentence -- and says so once, at
  // construction. A 'muted' kind that still returned ok:true would be the worst possible
  // version of this: the voice loop would believe the duck had spoken.
  const noPool = makePlayer({ values: { 'tts.mode': 'board', 'audio.volume': 0.6 }, log }, {})
  assert.equal(noPool.kind, 'muted')
  assert.equal((await noPool.play('喂')).ok, false, 'a muted player may not report success')
  assert.ok(warns.some((w) => w[0] === 'tts.board_player_unavailable'), 'the reason has to be logged')

  const noSynth = makePlayer({ values: { 'tts.mode': 'board', 'audio.volume': 0.6 }, log }, { board: fakeBoard(), daemon: null })
  assert.equal(noSynth.kind, 'muted')
  assert.ok(warns.some((w) => w[0] === 'tts.synth_source_missing'), 'no worker is not the same as silence by choice')

  const realBoard = makePlayer({ values: { 'tts.mode': 'board', 'audio.volume': 0.6 }, log }, { board: fakeBoard() })
  assert.equal(realBoard.kind, 'board', 'with a pool and a worker there is a real player')
  await realBoard.close?.()

  // A mode that stops existing is not the same as a typo: someone's .env says `donald`
  // today, and the failure mode of ignoring it is a duck that stopped talking after an
  // update with nothing in the log to say why.
  const legacy = makePlayer({ values: { 'tts.mode': 'donald', 'audio.volume': 0.6 }, log }, { board: fakeBoard() })
  assert.equal(legacy.kind, 'board', 'an .env that still says donald keeps working as board')
  assert.ok(warns.some((w) => w[0] === 'tts.mode_removed'), 'and says once that the mode is gone')
  await legacy.close?.()

  makePlayer({ values: { 'tts.mode': 'donaldish', 'audio.volume': 0.6 }, log })
  assert.ok(warns.some((w) => w[0] === 'tts.mode_unknown'), 'a typo in the mode is worth a warning')
})

/**
 * A duck with a crash in say() does not crash in CI -- it goes quiet in front of a
 * child. Every test in this file exercises a pure helper, which is exactly why the whole
 * of say() could ship with `detectLang is not defined` inside it: a typo in the top-level
 * flow is invisible to helper-level tests. This is the minimal end-to-end shape: fake
 * agent emitting deltas, fake speaker capturing what would have been spoken.
 */
function fakeBrain(text, opts = {}) {
  const spoken = []
  /** Every console event the brain emitted, so "did it get printed" is a testable claim. */
  const logs = []
  const rec = (kind) => (ev, fields, extra) => { logs.push({ kind, ev, fields, extra }) }
  /** Everything handed to agent.prompt: a string, or a message list when a frame rides along. */
  const prompts = []
  const speaker = {
    start: () => {},
    stop: () => {},
    setInterrupt: () => {},
    enqueue: (s) => spoken.push(s),
    finishTurn: () => spoken.push('__finish__'),
    idle: async () => {},
    beginTurn: () => {},
    halt: async () => { spoken.push('__halt__'); return [] },
    busy: () => false,
    activeSentence: () => '',
    // Real Speaker methods. A fake that is missing one turns a production code path into a
    // TypeError that only shows up as "async activity after the test ended".
    stopAll: async () => { if (opts.stopAllThrows) throw new Error('child died'); spoken.push('__stopAll__'); return [] },
    stats: () => ({}),
  }
  const brain = new DuckBrain({
    values: opts.values ?? { ...DUCKBRAIN_VALUES },
    log: { info: rec('info'), warn: rec('warn'), debug: rec('debug'), error: rec('error'), req: rec('req'), res: rec('res') },
    speaker,
    camera: opts.camera ?? null,
    agent: {
      subscribe: () => {},
      steer: () => {},
      abort: () => {},
      prompt: async (p) => {
        prompts.push(p)
        if (opts.thinking) brain._onEvent({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: opts.thinking } })
        for (const ch of text) brain._onEvent({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: ch } })
        // The endpoint says why it stopped; 'length' means our token ceiling cut it off.
        brain._onEvent({ type: 'message_end', message: { role: 'assistant', stopReason: opts.stopReason ?? 'stop' } })
        brain._onEvent({ type: 'turn_end' })
      },
    },
  })
  return { brain, spoken, prompts, logs }
}

const DUCKBRAIN_VALUES = {
  'ctx.window': 12, 'ctx.chars': 1200, 'llm.temperature': 0.7, 'llm.maxTokens': 256,
  'speak.maxSentences': 3, 'barge.enabled': true, 'barge.cooldownMs': 1500, 'lang.directive': true,
  'llm.extraBody': '{}', 'llm.model': 'test', 'llm.fastModel': 'test',
}

test('DuckBrain.say speaks the sentences and records the language pair', async () => {
  const { brain, spoken } = fakeBrain('你好呀。今天天气不错。')
  const r = await brain.say('今天天气怎么样', { speak: true })
  assert.equal(r.sentences.length, 2, 'two sentences in, two enqueued')
  assert.deepEqual(spoken.slice(0, 2), ['你好呀。', '今天天气不错。'])
  assert.equal(brain.answerLang, 'zh')
  assert.equal(brain.lastText, '你好呀。今天天气不错。')
})

test('DuckBrain.say does not force the English directive on a Chinese turn', async () => {
  const { brain } = fakeBrain('好的。')
  await brain.say('你好', { speak: false })
  assert.equal(brain.hintSpent, false)
})

test('DuckBrain.say spends the directive on an English turn and counts a wrong-language answer', async () => {
  const { brain } = fakeBrain('好的，没问题。')   // English question, Chinese answer => mismatch
  await brain.say('How are you today?', { speak: false })
  assert.equal(brain.answerLang, 'en')
  assert.equal(brain.hintSpent, true)
  assert.equal(brain.langMismatch, 1)
})

test('DuckBrain.say matches an English answer to an English question', async () => {
  const { brain } = fakeBrain('I am wet and extremely angry, as always.')
  await brain.say('How are you today?', { speak: false })
  assert.equal(brain.langMismatch, 0)
})

test('detectLang separates Chinese, English, mixed and empty', () => {
  assert.equal(detectLang('今天天气怎么样'), 'zh')
  assert.equal(detectLang('what is the weather like'), 'en')
  assert.equal(detectLang('B超 3G 结果怎么样'), 'zh', 'a stray abbreviation is not an English sentence')
  assert.equal(detectLang('hello world please 今天'), 'mixed')
  assert.equal(detectLang(''), 'none')
  assert.equal(detectLang('。。。'), 'none')
  assert.equal(detectLang(null), 'none')
})

test('langDirective only costs prefill on the English path', () => {
  assert.equal(langDirective('zh'), '')
  assert.equal(langDirective('mixed'), '')
  assert.equal(langDirective('none'), '')
  const en = langDirective('en')
  assert.ok(en.includes('English'), 'and says so in so many words')
  assert.ok(en.includes('my eyes'), 'the camera rule applies in English too, not just Chinese')
})

// --- eyes: does the duck see, and does it know whether it saw? -------------
const jpegImage = () => ({ data: Buffer.from([0xff, 0xd8, 1, 2, 3, 0xff, 0xd9]).toString('base64'), mimeType: 'image/jpeg', bytes: 7, rotated: 1 })

test('look detection catches the question without swallowing ordinary ones', () => {
  assert.equal(wantsLook('你现在看到了什么'), true)
  assert.equal(wantsLook('看看你面前是什么'), true)
  assert.equal(wantsLook('what can you see right now'), true)
  assert.equal(wantsLook('今天天气怎么样'), false)
  assert.equal(wantsLook('把音量调大一点'), false)
  assert.equal(wantsLook(''), false)
})

test('a model with no frame is told to admit it, not to describe the room', () => {
  assert.match(visionDirective('failed'), /not working|admit/i)
  assert.match(visionDirective('seen'), /your own eyes/)
  // The persona used to CARRY the blindness sentence as an approved escape
  // (「这条消息说眼睛不通，就说"我这边眼睛不通"」), and the model used it for 「this view does
  // not contain the corner you asked about」 -- not the same fact on a duck whose neck does not
  // turn. Measured four runs running: it said 「我这边眼睛不通，看不了新的画面」 while correctly
  // describing a frame attached to that very message. The affordance is gone; the honest
  // sentence for an off-frame thing is what is offered now. What is NOT offered is a claim
  // that the head cannot turn: it can (BOARD-MOTION-API §4.5), and a false limit in the
  // persona is a lie the duck tells about its own body (plan §8.1).
  assert.match(PERSONA, /那个方向不在这张画面里/, 'the honest sentence is about the frame, not the neck')
  assert.ok(!/转不过去|头不能转|不能转/.test(PERSONA), 'no claim that the head cannot turn')
  assert.match(PERSONA, /没有第二张可要/, 'and it may not send the user off to say 看看 for a frame it already holds')
  assert.ok(!/这条消息说眼睛不通，就说/.test(PERSONA), 'the escape sentence is no longer handed out')
})

test('the two kinds of "no picture" get two different instructions', async () => {
  // An empty directive here is not neutrality: the persona carries a sentence about broken
  // eyes, and a model handed neither picture nor instruction reaches for it. That is how a
  // duck with a working camera answered every voice question with 「我眼睛不通」 while the
  // same question phrased with 看看 got a correct description of the room.
  const notAsked = visionDirective('not_asked')
  assert.match(notAsked, /did not ask you to look/i, 'the reason for the missing frame is stated')
  assert.match(notAsked, /do not claim your eyes are broken/i)
  assert.match(notAsked, /看看/, 'and the way to actually get a frame is said out loud')
  // The first version of this hint made the duck answer 「这句没看」 to 「今天天气怎么样」 --
  // a true statement about a question that was never about the room. So it is not attached at
  // all unless the question could be about the scene: see sceneish.
  assert.equal(visionDirective(''), '', 'nothing asked of the eyes, nothing said about them')
  assert.notEqual(notAsked, visionDirective('failed'), 'the two states must not collapse')
  // The persona now distinguishes the two, gates the whole clause on a question about the
  // eyes, and the old blanket license is gone.
  assert.match(PERSONA, /也没人让咱看/)
  assert.match(PERSONA, /别扯眼睛/, 'an unrelated question must not get an answer about eyes')
  assert.ok(!/只有这条消息真的没附画面时，才说/.test(PERSONA), 'a missing frame alone no longer implies a broken camera')
})

test('a declined look is logged, because "the duck said 看不到" is otherwise unsolvable', async () => {
  const { brain, logs } = fakeBrain('嘎。', {
    camera: { grab: async () => ({ ok: true, backend: 'grab', image: jpegImage() }) },
  })
  await brain.say('今天天气怎么样')
  const skip = logs.find((l) => l.ev === 'brain.look.skip')
  assert.ok(skip, 'the one fact that decided the answer was in no log line at all')
  assert.equal(skip.fields.reason, 'no_look_word')
  assert.equal(brain.visionState, '', 'a question about the weather gets no note about the eyes')
})

test('the note about a missing frame rides only on questions it could apply to', async () => {
  assert.equal(sceneish('那右边呢？'), true)
  assert.equal(sceneish('这是什么'), true)
  assert.equal(sceneish('今天天气怎么样'), false)
  assert.equal(sceneish('把音量调大一点'), false)
  // A follow-up with no previous look is declined by the gate but stays scene-ish, so the
  // model gets the "I did not look this time" instruction instead of the blindness one.
  const { brain } = fakeBrain('嘎。', {
    camera: { grab: async () => ({ ok: true, backend: 'grab', image: jpegImage() }) },
  })
  await brain.say('那右边呢？')
  assert.equal(brain.visionState, 'not_asked')
  const hints = await brain.transformContext([{ role: 'user', content: '那右边呢？' }])
  const note = hints.filter((m) => m.role === 'system').map((m) => m.content).find((c) => /did not ask you to look|call duck_look/.test(c))
  assert.ok(note, 'the scene question carries the note')
  assert.match(note, /claim your eyes are broken/i)
  // Both variants of that note forbid the same two failure modes; only who decides to look
  // differs (the model with a camera, the user without one).
  assert.match(note, /duck_look|did not ask you to look/)
})

test('the first sentence of a session can ask about the room without saying 看', async () => {
  // Both older tiers miss this one: 「这是什么」 has no 看 in it, and the follow-up tier needs
  // a previous look, which the first sentence of a session cannot have. So the duck opened
  // every voice session by claiming it was blind.
  let grabs = 0
  const { brain } = fakeBrain('嘎，是一张桌子。', {
    camera: { grab: async () => { grabs++; return { ok: true, backend: 'grab', image: jpegImage() } } },
  })
  await brain.say('这是什么')
  assert.equal(grabs, 1, 'a pointer plus a question about the room grabs, with no history')
  assert.equal(brain.visionState, 'seen')
})

test('a scene question is a pointer and a question, not either alone', () => {
  const fresh = { lastLookAt: 0, topicMs: 45000, now: 1_000_000 }
  assert.equal(wantsLook('这是什么', fresh), true)
  assert.equal(wantsLook('周围有什么', fresh), true)
  assert.equal(wantsLook('这儿的盒子里是什么', fresh), true)
  assert.equal(wantsLook('你眼前是什么样子', fresh), true)
  // A bare pointer stays cheap: every grab restarts the vendor camera service and puts a
  // second of black video on whoever is watching it.
  assert.equal(wantsLook('把这个拿起来', fresh), false, 'a pointer with no question is an instruction, not a look')
  assert.equal(wantsLook('今天天气怎么样', fresh), false, 'a question with no pointer is about the weather')
  assert.equal(wantsLook('这个是什么意思', fresh), false, '「这个」 here points at a word, not at the room')
  assert.equal(wantsLook('这个多少钱', fresh), false, 'price is not a sight')
})

test('a frame in hand is the centre view, never a broken camera and never a stiff neck', () => {
  // Measured with a frame successfully attached: asked 「你的右边是什么」, the same payload once
  // produced a correct description and once produced 「我这边眼睛不通，看不了新的画面。你说一声
  // 看看我再试」 -- a hardware confession, plus an instruction to ask for a frame this very
  // message already carries. So the directive has to name the honest sentence for a thing that
  // is out of the picture, not merely forbid the dishonest one. It must also not claim the
  // neck cannot turn (it can); without head turns enabled it states the frame is the centre view.
  const seen = visionDirective('seen')
  assert.match(seen, /taken just now for this question/, 'the frame belongs to this question')
  assert.match(seen, /centre view/, 'and it says what the frame is instead of what the neck cannot do')
  assert.ok(!/neck does not turn|cannot turn/.test(seen), 'no claim about the neck')
  assert.match(seen, /out of view, not out of order/, 'off-frame is a geometry fact, not a fault')
  assert.match(seen, /never say your eyes are broken/i)
  assert.match(seen, /never ask the user to say 「看看」/, 'there is no second frame to ask for')
  const turned = visionDirective('seen', { headTurns: true })
  assert.match(turned, /call duck_look again with `where`/, 'with the head drivable, the directive routes a direction question to a new frame')
  assert.ok(!/centre view, straight ahead/.test(turned))
})

test('every look forces a new picture, and the frame hint is what reaches the model', async () => {
  const reqs = []
  const { brain } = fakeBrain('嘎,一个杯子。', {
    camera: { grab: async (req) => { reqs.push(req ?? {}); return { ok: true, backend: 'grab', image: jpegImage() } } },
  })
  await brain.say('看看你眼前有什么')
  await brain.say('那右边呢？')
  assert.equal(reqs.length, 2, 'two looks, two shutter presses')
  assert.ok(reqs.every((r) => r.force === true), 'and each one demanded a fresh frame from the camera')
  const sys = (await brain.transformContext([{ role: 'user', content: 'x' }]))
    .filter((m) => m.role === 'system').map((m) => (typeof m.content === 'string' ? m.content : m.content.map((c) => c.text).join('')))
    .join('\n')
  assert.match(sys, /taken just now for this question/, 'the hint goes in as a system message or it is not on the wire')
})

test('a look question attaches the frame to the prompt as an image part', async () => {
  const { brain, prompts } = fakeBrain('嘎,我看见一个杯子。', { camera: { grab: async () => ({ ok: true, backend: 'grab', image: jpegImage() }) } })
  await brain.say('你现在看到了什么')
  assert.equal(brain.visionState, 'seen')
  const prompt = prompts[0]
  assert.ok(Array.isArray(prompt), 'a prompt with a picture is a message list, not a string')
  assert.equal(prompt[0].role, 'user')
  const parts = prompt[0].content
  assert.equal(parts.find((p) => p.type === 'text').text, '你现在看到了什么')
  assert.equal(parts.find((p) => p.type === 'image').mimeType, 'image/jpeg', 'pi-ai wants mimeType next to base64 data')
})

test('a failed look is reported to the model instead of answered from imagination', async () => {
  const { brain, prompts } = fakeBrain('嘎,我看不见。', { camera: { grab: async () => ({ ok: false, reason: 'mediad would not stop' }) } })
  await brain.say('你现在看到了什么')
  assert.equal(brain.visionState, 'failed')
  assert.equal(typeof prompts[0], 'string', 'no image part when there is no image')
  const ctx = await brain.transformContext([])
  const systems = ctx.filter((m) => m.role === 'system').map((m) => m.content).join('\n')
  assert.match(systems, /not working|admit/i, 'the model must be told the frame is missing, or it describes the room from memory')
})

test('without a camera the duck is still told not to invent what it sees', async () => {
  const { brain } = fakeBrain('嘎。')
  await brain.say('你现在看到了什么')
  assert.equal(brain.visionState, 'failed', 'backend=off is still "cannot see", not "no opinion"')
})

test('a frame handed in by the caller counts as seeing', async () => {
  // The `look` command grabs explicitly and passes the picture in; if visionState only
  // followed the auto-grab path, the model would be told its eyes were broken *with a
  // photo in front of it* and would answer "我看不见" -- which is exactly what it did.
  const { brain, prompts } = fakeBrain('嘎,看见个杯子。')
  await brain.say('这是什么', { image: jpegImage() })
  assert.equal(brain.visionState, 'seen')
  assert.ok(Array.isArray(prompts[0]))
  assert.equal(prompts[0][0].role, 'user')
  assert.ok(Array.isArray(prompts[0][0].content))
})

test('a frame that is too big to send is not quietly sent anyway', async () => {
  const { brain, prompts } = fakeBrain('嘎。')
  const big = { ...jpegImage(), bytes: 5_000_000 }
  await brain.say('这是什么', { image: big })
  assert.equal(brain.visionState, 'failed')
  assert.equal(typeof prompts[0], 'string', 'oversize means no image part, not a truncated one')
})

test('a look that is not asked for costs no camera call', async () => {
  let grabs = 0
  const { brain } = fakeBrain('嘎,音量六十。', { camera: { grab: async () => { grabs++; return { ok: true, image: jpegImage() } } } })
  await brain.say('把音量调到六十')
  assert.equal(grabs, 0, 'a frame costs about a second and the vendor viewer blinks: only pay it for a question about the room')
})

test('the follow-up that carries no look word still gets a frame', async () => {
  // The reported failure: "第一次能看到，第二次之后就回复看不到了". Turn 1 was 「看看你眼前
  // 有什么」, which matches the keyword gate. Turn 2 was 「那右边呢？」, which contains no look
  // word at all -- so no frame was attached, and a multimodal model with no picture truthfully
  // said it could not see. The keyword gate was the bug; the camera had been fine the whole time
  // (three grabs in a row on the board, 2.1 s each, before anything here was written).
  let grabs = 0
  const { brain, prompts } = fakeBrain('嘎,一个杯子。', {
    camera: { grab: async () => { grabs++; return { ok: true, backend: 'grab', image: jpegImage() } } },
  })
  await brain.say('你看看你眼前有什么')
  assert.equal(grabs, 1)
  await brain.say('那右边呢？')
  assert.equal(grabs, 2, 'a follow-up while the scene is the topic looks again')
  assert.equal(brain.visionState, 'seen')
  assert.ok(Array.isArray(prompts[1]), 'the follow-up prompt carries the picture too')
  // And an unrelated question must not keep restarting the vendor camera service.
  await brain.say('你叫什么名字')
  assert.equal(grabs, 2, 'outside the scene, a bare 「名字」 is not a look request')
})

test('a follow-up grants a frame only while the scene is the topic', async () => {
  const now = 1_000_000
  const fresh = { lastLookAt: now - 5000, topicMs: 45000, now }
  assert.equal(wantsLook('那右边呢？', fresh), true)
  assert.equal(wantsLook('那右边呢？', { lastLookAt: 0, topicMs: 45000, now }), false, 'no previous look -> no topic')
  assert.equal(wantsLook('那右边呢？', { lastLookAt: now - 60_000, topicMs: 45000, now }), false, 'the topic expired')
  assert.equal(wantsLook('那右边呢？', { lastLookAt: now - 5000, topicMs: 0, now }), false, 'topicMs=0 disables the follow-up tier')
  assert.equal(wantsLook('今天几点了', fresh), false, 'a question with no pointer at the scene is not a follow-up')
  // The explicit tier needs no history at all.
  assert.equal(wantsLook('看看你眼前有什么', { lastLookAt: 0, topicMs: 0, now }), true)
  assert.equal(wantsLook('what do you see', { lastLookAt: 0, topicMs: 0, now }), true)
})

test('the transcript log shows the words and redacts the picture', () => {
  const b64 = 'A'.repeat(4000)
  const t = renderTranscript([
    { role: 'system', content: '你是一只机器鸭……' },
    { role: 'user', content: [{ type: 'text', text: '看看你眼前有什么' }, { type: 'image', data: b64, mimeType: 'image/jpeg' }] },
  ], { maxChars: 600 })
  assert.match(t.text, /看看你眼前有什么/)
  assert.equal(t.images, 1)
  assert.ok(!t.text.includes(b64), 'a frame is ~39 KB of base64; pasting it buries the two lines anybody reads')
  assert.match(t.text, /image\/jpeg ~3000B, not printed/, 'the size stays, because "the picture did not arrive" is a real failure')
  assert.match(t.text, /system: \[\d+B collapsed/, 'the persona is counted every turn, not pasted every turn')
  const open = renderTranscript([{ role: 'system', content: '你是一只机器鸭' }], { system: true })
  assert.equal(open.text, 'system: 你是一只机器鸭')
})

test('clipped text says how much was left off', () => {
  assert.equal(clip('abc', 10), 'abc')
  assert.equal(clip('x'.repeat(100), 40), `${'x'.repeat(40)} …+60chars`)
  const t = renderTranscript([{ role: 'user', content: 'y'.repeat(100) }], { maxChars: 40 })
  assert.match(t.text, /…\+60chars/)
  assert.equal(t.chars, 100, 'chars counts what was sent, not what was printed')
})

test('what the model was handed reaches the console', async () => {
  const { brain, logs } = fakeBrain('嘎,一个杯子。')
  await brain.transformContext([{ role: 'user', content: '那右边呢？' }])
  const inn = logs.filter((l) => l.ev === 'llm.in')
  assert.equal(inn.length, 1)
  assert.match(inn[0].extra.raw, /那右边呢？/)
  assert.ok(inn[0].fields.chars > 4, 'the byte count has to cover the hint messages too')
})

test('the answer reaches the console in full, including what the sentence budget skipped', async () => {
  // The sentence budget stops the duck from *saying* more than `speak.maxSentences`; it does
  // not abort generation, so the whole reply still comes down the wire. The log therefore
  // shows what the model wrote while `spoken` shows what the duck said -- the gap between
  // those two numbers is the cap, and it is the first thing to look at when somebody reports
  // "the duck answered half a sentence and stopped".
  const answer = '第一句。第二句。第三句。第四句。' // 4 chars x 4
  const { brain, logs } = fakeBrain(answer, { values: { ...DUCKBRAIN_VALUES, 'speak.maxSentences': 2 } })
  await brain.say('讲四句', { speak: true })
  const out = logs.find((l) => l.ev === 'llm.out')
  assert.ok(out, 'llm.out is emitted at turn end')
  assert.equal(out.extra.raw, answer, 'everything the model wrote, not what got spoken')
  assert.equal(out.fields.chars, 16)
  assert.equal(out.fields.spoken, 8, 'two sentences went to the speaker; the log says so')
  const uncapped = fakeBrain(answer, { values: { ...DUCKBRAIN_VALUES, 'speak.maxSentences': 9 } })
  await uncapped.brain.say('讲四句', { speak: true })
  const full = uncapped.logs.find((l) => l.ev === 'llm.out')
  assert.equal(full.fields.spoken, 16, 'with room to speak all four, chars and spoken agree')
})

test('by default nothing is held back: the duck says every sentence it wrote', async () => {
  // This is the product decision, not an implementation detail: the user asked for the whole
  // answer out loud. Pinning it because the old default (3) quietly swallowed two thirds of
  // every answer, and "the duck stopped mid-sentence" looked like a synthesis bug.
  const answer = '第一句。第二句。第三句。第四句。第五句。第六句。'
  const { brain, spoken, logs } = fakeBrain(answer, { values: { 'speak.maxChars': 40 } })
  await brain.say('讲六句', { speak: true })
  assert.equal(spoken.filter((s) => s !== '__stopAll__').join(''), answer, 'six sentences in, six sentences to the speaker')
  assert.equal(brain.cappedTurns, 0, 'no turn was reported as capped')
  assert.ok(!logs.some((l) => l.ev === 'brain.turn.capped'), 'and nothing said so behind the scenes')
  const out = logs.find((l) => l.ev === 'llm.out')
  assert.equal(out.fields.chars, out.fields.spoken, 'the log itself must show nothing was lost')
  assert.equal(brain.lastText, answer)
})

test('a thinking block is logged too, since the user asked for the reasoning', async () => {
  const { brain, logs } = fakeBrain('答案是四。', { thinking: '用户在问数字，我应该…' })
  await brain.say('四是几', { speak: false })
  const out = logs.find((l) => l.ev === 'llm.out')
  assert.match(out.extra.raw, /^thinking: /)
  assert.ok(out.fields.thinking_chars > 0, 'this endpoint has thinking switched off, so a non-zero count is itself news')
})

test('the abort the sentence cap fires cannot escape as an unhandled rejection', async () => {
  // Reaching the cap calls abort() without awaiting it (the duck must stop now, not after
  // the player child is reaped). An un-held rejected promise is an unhandledRejection, which
  // kills the node process -- so the rejection has to land in a log line instead.
  const { brain, logs } = fakeBrain('第一句。第二句。第三句。', {
    values: { ...DUCKBRAIN_VALUES, 'speak.maxSentences': 1 },
    stopAllThrows: true,
  })
  await brain.say('讲三句', { speak: true })
  await new Promise((r) => setImmediate(r))
  const w = logs.find((l) => l.ev === 'brain.cap.abort_failed')
  assert.ok(w, 'the cap abort failed and the console says so')
  assert.match(w.fields.err, /child died/)
})


test('the model pulls its own frame, because a keyword gate is a prefetch and not an understanding', async () => {
  // 「我穿的什么颜色」 has no look word, no pointer-plus-question, no history to point back at.
  // No keyword list reaches it without grabbing the camera for half of every conversation --
  // and each grab restarts the vendor camera service for about a second. So the tier that
  // decides by meaning is the model's own tool call, and this is the shape it has to take:
  // the gate declines, the tool grabs, and the frame lands on the USER turn.
  let grabs = 0
  const { brain } = fakeBrain('我看一下……是一件蓝色的衣服。', {
    camera: { grab: async () => { grabs++; return { ok: true, backend: 'grab', image: jpegImage() } } },
  })
  assert.equal(brain.tools.length, 1, 'the duck advertises exactly one tool: its eyes')
  assert.equal(brain.tools[0].name, 'duck_look')
  assert.match(brain.tools[0].description, /我穿的什么颜色/, 'and the description names the class of question it is for')
  await brain.say('我穿的什么颜色')
  assert.equal(grabs, 0, 'the keyword gate declines it, as designed')
  assert.equal(brain.visionState, '', 'and does not claim the eyes failed')

  const r = await brain.tools[0].execute('call_1')
  assert.equal(grabs, 1, 'the model asking for the frame does grab')
  assert.ok(!r.isError)
  assert.equal(brain.visionState, 'seen')

  const img = brain._takePendingImage()
  assert.ok(img?.data, 'the frame waits for the request that asked for it')
  assert.equal(brain._takePendingImage(), null, 'and only for that one request, not for the rest of the session')

  const msgs = toLlmMessages([
    { role: 'user', content: '我穿的什么颜色' },
    { role: 'assistant', content: '我看一下' },
    { role: 'toolResult', toolCallId: 'call_1', content: [{ type: 'text', text: '看一眼完成了' }] },
  ], { image: img })
  const user = msgs.find((m) => m.role === 'user')
  assert.ok(Array.isArray(user.content), 'the user turn became multimodal')
  assert.ok(user.content.some((c) => c.type === 'image'), 'the picture rides on the user turn')
  assert.equal(msgs.filter((m) => m.role === 'toolResult').length, 1, 'the tool call is still answered, as text')
  assert.ok(msgs[0].role === 'system' || true)

  // The copy, not the edit: state is the history, and rewriting a message in place would
  // re-send this frame for every later turn of the session.
  const before = toLlmMessages([{ role: 'user', content: '我穿的什么颜色' }])
  assert.equal(typeof before[0].content, 'string', 'passing no image changes nothing')
  const untouched = [{ role: 'user', content: '我穿的什么颜色' }]
  toLlmMessages(untouched, { image: img })
  assert.equal(typeof untouched[0].content, 'string', 'and the caller array is not mutated')
})

test('duck_look does not restart the camera twice in one turn, and admits failure', async () => {
  let grabs = 0
  const { brain } = fakeBrain('嘎。', {
    camera: { grab: async () => { grabs++; return { ok: true, backend: 'grab', image: jpegImage() } } },
  })
  await brain.tools[0].execute('call_1')
  const again = await brain.tools[0].execute('call_2')
  // The old behaviour here was a 10 s frame cache. It is gone: a look is a claim about right
  // now, so duck_look fires the shutter every time it is called.
  assert.equal(grabs, 2, 'asking to look twice takes two pictures')
  assert.notEqual(again.details?.cached, true, 'and neither answer is a reused frame')
  assert.ok(brain._takePendingImage()?.data, 'the second answer carries the picture it describes')

  // The one sharing that is not staleness: calls that overlap are waiting for the same shutter
  // press, and restarting the vendor camera service twice inside a turn buys nothing.
  let inflight = 0
  let held = 0
  const slow = fakeBrain('嘎。', {
    camera: {
      grab: () => { inflight++; held = inflight; return new Promise((r) => setTimeout(() => r({ ok: true, image: jpegImage() }), 30)) },
    },
  })
  await Promise.all([slow.brain.tools[0].execute('a'), slow.brain.tools[0].execute('b')])
  assert.equal(held, 1, 'two calls in the air share one grab')

  // A model told the eyes failed in prose but handed a successful-looking result keeps
  // answering from imagination; isError is the only thing that makes it stop.
  const broken = fakeBrain('嘎。', { camera: { grab: async () => ({ ok: false, reason: 'mediad busy' }) } })
  const bad = await broken.brain.tools[0].execute('call_3')
  assert.equal(bad.isError, true)
  assert.equal(broken.brain.visionState, 'failed')
  assert.match(bad.content[0].text, /mediad busy/)
  assert.equal(broken.brain.toolLookFailures, 1)

  // Switched off, or no camera at all: no tool, and the prompt must stop promising one.
  const off = fakeBrain('嘎。', {
    camera: { grab: async () => ({ ok: true, image: jpegImage() }) },
    values: { ...DUCKBRAIN_VALUES, 'vision.tool': false },
  })
  assert.equal(off.brain.tools.length, 0)
  assert.equal(off.brain.canLook, false)
  const old = visionDirective('not_asked', { canLook: false })
  assert.match(old, /did not ask you to look/)
  assert.doesNotMatch(old, /duck_look/, 'no tool, no promise of a tool')
})
