/**
 * The persistent voice loop (M2).
 *
 * Everything that decides *what happens when a sentence is heard* lives here rather
 * than in the CLI, for one reason: the same decisions have to be exercised by the
 * 20-turn latency regression, and a harness that reimplements them measures a
 * fictional program. The only difference between a live conversation and a regression
 * run is where the bytes come from.
 *
 * Half-duplex is structural, not tuned: the microphone gate is the speaker's own
 * busy state. There is no threshold to get wrong and no window to re-tune when the
 * volume changes.
 */
import { isStopWord, matchStopWordIn, normStop, STOP_WORDS } from '../agent/persona.js'

/** Percentile over an unsorted list, nearest-rank. With 20 samples this is honest; with 3 it is theatre. */
export function percentile(values, p) {
  const xs = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b)
  if (!xs.length) return -1
  const idx = Math.min(xs.length - 1, Math.max(0, Math.ceil((p / 100) * xs.length) - 1))
  return xs[idx]
}

/**
 * What to do with a recognised sentence. Split out because "did the duck hear itself
 * and answer itself" is the one failure mode of a voice loop that a log line will not
 * always reveal -- so the decision is a pure function that can be pinned.
 */
/** Nothing a microphone can produce that is not a word. */
const CONTENT_FREE = /^[\s.,;:!?、。！？；：~～·…—\-()\[\]{}"'`\u3000*#_]+$/

/** True when there is no word in it -- one '.' from a click is not a sentence. */
export function hasContent(text) {
  const t = String(text ?? '').trim()
  if (!t) return false
  return !CONTENT_FREE.test(t)
}

export function turnDecision(text, aliases = []) {
  const t = String(text ?? '').trim()
  if (!t) return { kind: 'ignore', reason: 'empty' }
  // A half-recognised fragment ("." / "嗯") still fires a turn, and the duck then
  // spends eight seconds of its life and several of yours replying to a click. The
  // recogniser mis-hears about one character in ten, so fragments arrive constantly.
  if (!hasContent(t)) return { kind: 'ignore', reason: 'content_free' }
  if (isStopWord(t, aliases)) return { kind: 'stop', text: t }
  return { kind: 'answer', text: t }
}

/**
 * How much of `text` is a verbatim replay of something in `spoken`.
 *
 * The longest common substring, as a fraction of `text` -- not a bag of shared characters.
 * A person repeating one word of the duck's sentence is normal conversation; a person
 * reproducing three quarters of it clause-for-clause is not a person, it is the microphone
 * hearing the speaker. Contiguity is what separates the two.
 *
 * @param {string} text the recognised utterance
 * @param {string[]} spoken what the duck said recently
 * @returns {number} 0..1
 */
export function echoCoverage(text, spoken = []) {
  const t = String(text ?? '')
  if (t.length < 4) return 0
  const hay = (Array.isArray(spoken) ? spoken : [spoken]).map((s) => String(s ?? '')).join(' ')
  if (!hay) return 0
  // Longest common substring, DP over rows of t. Utterances here are a sentence long, so
  // the O(n*m) table is a few thousand cells; it is not a substring search library because
  // a library would be the thing that silently starts matching on punctuation.
  const n = t.length
  const m = hay.length
  let prev = new Uint16Array(m + 1)
  let cur = new Uint16Array(m + 1)
  let best = 0
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      cur[j] = t[i - 1] === hay[j - 1] ? prev[j - 1] + 1 : 0
      if (cur[j] > best) best = cur[j]
    }
    const tmp = prev
    prev = cur
    cur = tmp
    cur.fill(0)
  }
  return best / n
}

export class VoiceLoop {
  /**
   * @param {{
   *   asr: object, speaker: object, brain: object, log?: object,
   *   aliases?: string[], maxTurns?: number, onTurn?: (t: object) => void,
   *   barge?: boolean, bargeCooldownMs?: number, now?: () => number,
   *   echoWindowMs?: number, echoThreshold?: number
   * }} opts
   */
  constructor({
    asr,
    speaker,
    brain,
    log,
    aliases = [],
    maxTurns = 0,
    onTurn,
    barge = true,
    bargeCooldownMs = 1500,
    echoWindowMs = 8000,
    echoThreshold = 0.75,
    now = () => Date.now(),
  } = {}) {
    if (!asr || !speaker || !brain) throw new Error('VoiceLoop needs asr, speaker and brain')
    this.asr = asr
    this.speaker = speaker
    this.brain = brain
    this.log = log
    this.aliases = aliases
    this.maxTurns = maxTurns
    this.onTurn = onTurn
    this.now = now
    this.turns = []
    this.interrupted = 0
    this.barges = 0
    this.gated = 0
    this.errors = 0
    this.open = false
    this.barge = Boolean(barge)
    this.bargeCooldownMs = Math.max(0, Number(bargeCooldownMs) || 0)
    this.echoWindowMs = Math.max(0, Number(echoWindowMs) ?? 8000)
    this.echoThreshold = Math.min(1, Math.max(0.2, Number(echoThreshold) ?? 0.75))
    /** What the duck said, with the time it said it, for the echo guard below. */
    this._spoken = []
    /**
     * Barge-in is only worth its cost if something can *act* on what is heard while the duck
     * talks. That something is partial results, and a one-shot HTTP recogniser has none -- so
     * with the gate left open we paid the whole price (the duck's own answer, played into the
     * very earphones whose microphone is recording, transcribed back at us) and bought nothing.
     * Measured symptom, from the second exchange on: the duck answers its own previous answer,
     * which to the person reads as "it keeps answering the first question".
     */
    this.canBarge = this.barge && asr.partials !== false
    if (this.barge && !this.canBarge) {
      log?.warn?.('loop.barge.disabled', {
        backend: asr.backend ?? '?',
        why: '识别后端不出 partial，打断无法生效；改为鸭子说话时关麦，否则鸭子会听见自己',
        hint: '想要打断：asr.backend=local',
      })
    }
    this._bargeUntil = 0
    /** Cumulative text of the partial currently being heard, to take its delta. */
    this._heard = ''
    /** Set when a final arrives; read when that turn's first audio arrives. */
    this._pending = null
    // §5.4: with barge-in on, the microphone stays open while the duck talks. Half-duplex
    // is then enforced where it belongs -- in what is *allowed to act on* what was heard
    // (see handleFinal's gate and handlePartial) -- not by cutting the audio, because a
    // cut microphone cannot hear "暂停" either.
    asr.gateOpen = () => this.canBarge || !speaker.busy()
    asr.onFinal = (p) => this.handleFinal(p)
    asr.onPartial = (p) => this.handlePartial(p)
  }

  /**
   * Barge-in (plan §5.4): while the duck is talking, partials are matched against the
   * stop-word whitelist and nothing else. The whitelist is the only thing that can act,
   * so the duck hearing its own voice off the board speaker cannot start a turn -- at
   * worst it can silence itself, which is what the echo guard below is for.
   *
   * Partials, not finals: a final waits for `refine_pad` (0.6 s) and the refiner, which
   * puts the §5.4 budget of 0.6 s out of reach before the first character is recognised.
   * @param {{text?: string}} p
   */
  async handlePartial(p) {
    if (!this.canBarge || !this.speaker.busy()) {
      // Idle partials are ordinary in-flight speech: the delta tracker has to restart or
      // the next utterance inherits the previous one's prefix.
      this._heard = ''
      return null
    }
    const text = String(p?.text ?? '')
    if (!text) return null
    // A partial is the whole segment so far and only grows, so the delta is what arrived
    // since the last one: the person's words, not the duck's own voice already in the
    // buffer. Windowing is not fuzziness -- still character-exact, just aimed at the
    // right characters. A text that does not extend the previous one means the segment
    // closed and restarted, so start over rather than match against stale context.
    if (!text.startsWith(this._heard)) this._heard = ''
    const grew = text.length > this._heard.length
    const prevLen = this._heard.length
    // The window is the new characters PLUS the last (longest word - 1) characters of
    // what we already saw, and that extension is the whole trick: the streaming engine
    // emits one character at a time, so a strict delta splits 「暂停」 into 「暂」 then
    // 「停」 and a word-for-word whitelist matches neither -- measured, not theorised.
    // Re-checking a couple of old characters creates no new matches (they were evaluated
    // in the previous window) except exactly the ones straddling the boundary.
    const back = Math.max(...[...STOP_WORDS, ...this.aliases].map((w) => normStop(w).length)) - 1
    this._heard = text
    if (!grew) return null
    const window = text.slice(Math.max(0, prevLen - back))
    // One interrupt per outburst. The engine re-emits the partial every frame, so with no
    // cooldown a single "暂停" would abort six generations and flood the log.
    if (this.now() < this._bargeUntil) return null
    const hit = matchStopWordIn(window, this.aliases)
    if (!hit) return null
    // Echo guard: if the sentence the duck is playing contains that word, what the mic is
    // most likely hearing is the board speaker. Failing quiet is deliberate -- the
    // alternative is a duck that silences itself every time it says the word, which is
    // the worse of the two failures because it cannot finish a sentence.
    const said = normStop(this.speaker.current)
    if (hit.word && said.includes(hit.word)) {
      this.log?.debug?.('loop.barge.echo_ignored', { word: hit.word })
      return null
    }
    this._bargeUntil = this.now() + this.bargeCooldownMs
    this.barges++
    this._heard = ''
    this.log?.info?.('loop.barge', { word: hit.word, partial_chars: text.length, window })
    try {
      await this.brain.interrupt(hit.word, this.aliases)
    } catch (e) {
      this.errors++
      this.log?.error?.('loop.barge.failed', { err: String(e?.message ?? e).slice(0, 200) })
    }
    this.turns.push({ text: hit.word, kind: 'barge', ttfaMs: -1, at: this.now() })
    this.onTurn?.(this.turns.at(-1))
    return this.turns.at(-1)
  }

  /**
   * Handle one recognised sentence: stop word, or answer it out loud.
   * @param {{text: string, audioS?: number, refineMs?: number}} p
   */
  async handleFinal(p) {
    const heardAt = this.now()
    // The segment is over: the next partial starts a fresh one.
    this._heard = ''
    const decision = turnDecision(p?.text, this.aliases)
    if (decision.kind === 'ignore') {
      // Info, with the text. This is the line that separates 「the microphone was deaf」 from
      // 「the recogniser heard a noise」 from 「you said something with no content in it」, and at
      // debug with no text it separated nothing: every one of those three leaves the same
      // empty-looking trace, and the duck's behaviour from the outside is identical.
      this.log?.info?.('loop.ignore', {
        reason: decision.reason,
        heard: String(p?.text ?? '').slice(0, 40),
        audio_s: p?.audioS ?? -1,
      })
      return decision
    }
    if (decision.kind === 'stop') {
      this.interrupted++
      this.log?.info?.('loop.stop_word', { text: decision.text, turns: this.turns.length })
      try {
        await this.brain.interrupt(decision.text, this.aliases)
      } catch (e) {
        this.errors++
        this.log?.error?.('loop.interrupt_failed', { err: String(e?.message ?? e) })
      }
      this.turns.push({ text: decision.text, kind: 'stop', ttfaMs: -1, at: heardAt })
      this.onTurn?.(this.turns[this.turns.length - 1])
      return this.turns[this.turns.length - 1]
    }

    // The duck's own voice, arriving late. A request that was sent while the duck was still
    // talking lands after it stopped, so the busy-gate below cannot see it -- and its content
    // is the duck's own answer, which is how a conversation starts replaying itself. Only a
    // near-verbatim replay counts; see echoCoverage.
    const recent = (this._spoken || []).filter((s) => this.now() - s.at <= this.echoWindowMs).map((s) => s.text)
    const coverage = echoCoverage(decision.text, recent)
    if (coverage >= this.echoThreshold) {
      this.gated++
      this.log?.debug?.('loop.echo_ignored', { coverage: +coverage.toFixed(2), chars: decision.text.length, window_ms: this.echoWindowMs })
      return { kind: 'ignore', reason: 'echo', coverage }
    }

    // §5.4: the duck is talking, so this utterance is either the whitelist or noise. A
    // question spoken over an answer is dropped -- the microphone is open to hear "暂停",
    // not to be answered mid-answer.
    if (this.speaker.busy()) {
      this.gated++
      this.log?.debug?.('loop.gated', { chars: decision.text.length, reason: 'speaker_busy' })
      return { kind: 'gated', text: decision.text }
    }

    // First audio of this turn, relative to when the sentence was handed to us. That
    // is the number the user actually waits for: end of speech -> duck starts talking.
    this._pending = { text: decision.text, heardAt }
    let firstAudioMs = -1
    const prev = this.speaker.onFirstAudio
    this.speaker.onFirstAudio = (info) => {
      if (this._pending && firstAudioMs < 0) firstAudioMs = this.now() - this._pending.heardAt
      prev?.(info)
    }
    const t0 = this.now()
    let result = null
    try {
      result = await this.brain.say(decision.text)
    } catch (e) {
      this.errors++
      this.log?.error?.('loop.turn_failed', { err: String(e?.stack ?? e).slice(0, 300), text: decision.text })
    } finally {
      this.speaker.onFirstAudio = prev
    }
    const turn = {
      text: decision.text,
      kind: 'answer',
      heardAt,
      ttfaMs: firstAudioMs,
      sentences: result?.sentences?.length ?? 0,
      // Generation time, not turn time: `ms` includes waiting for the duck to stop
      // speaking, and logging it as gen_ms turned 4 s of audio into "slow model".
      genMs: result?.gen_ms ?? result?.ms ?? -1,
      firstDeltaMs: result?.first_delta_ms ?? -1,
      firstSentenceMs: result?.first_sentence_ms ?? -1,
      turnMs: this.now() - t0,
      audioS: p?.audioS ?? -1,
      refineMs: p?.refineMs ?? -1,
    }
    this.turns.push(turn)
    // Remember what the duck said, so the microphone hearing it can be recognised as such
    // later. Every generated sentence goes in, not just the ones that finished playing: a
    // barge-in mid-answer leaves the tail of the text in the air and still on the speaker.
    for (const s of result?.sentences ?? []) this._spoken.push({ text: String(s), at: this.now() })
    const horizon = this.now() - Math.max(this.echoWindowMs, 30000)
    this._spoken = this._spoken.filter((s) => s.at >= horizon).slice(-80)
    this.log?.info?.('loop.turn', {
      // What was actually heard. `chars` alone made 「the duck answered the wrong question」
      // undiagnosable: 6 characters tells you nothing about whether the microphone, the
      // recogniser or the model is the one that lied.
      text: turn.text.slice(0, 60),
      ttfa_ms: turn.ttfaMs,
      sentences: turn.sentences,
      gen_ms: turn.genMs,
      first_delta_ms: turn.firstDeltaMs,
      first_sentence_ms: turn.firstSentenceMs,
      chars: turn.text.length,
    })
    this.onTurn?.(turn)
    this._pending = null
    return turn
  }

  /** Should the loop stop? (turn budget, or nothing left to do) */
  exhausted() {
    return this.maxTurns > 0 && this.turns.length >= this.maxTurns
  }

  stats() {
    const answers = this.turns.filter((t) => t.kind === 'answer' && t.ttfaMs >= 0)
    const ttfa = answers.map((t) => t.ttfaMs)
    return {
      turns: this.turns.length,
      answers: this.turns.filter((t) => t.kind === 'answer').length,
      stops: this.interrupted,
      barges: this.barges,
      gated: this.gated,
      errors: this.errors,
      ttfa_p50: percentile(ttfa, 50),
      ttfa_p95: percentile(ttfa, 95),
      ttfa_max: ttfa.length ? Math.max(...ttfa) : -1,
      ttfa_min: ttfa.length ? Math.min(...ttfa) : -1,
      measured: ttfa.length,
      asr: this.asr.stats?.() ?? {},
    }
  }
}
