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

export class VoiceLoop {
  /**
   * @param {{
   *   asr: object, speaker: object, brain: object, log?: object,
   *   aliases?: string[], maxTurns?: number, onTurn?: (t: object) => void,
   *   barge?: boolean, bargeCooldownMs?: number, now?: () => number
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
    this._bargeUntil = 0
    /** Cumulative text of the partial currently being heard, to take its delta. */
    this._heard = ''
    /** Set when a final arrives; read when that turn's first audio arrives. */
    this._pending = null
    // §5.4: with barge-in on, the microphone stays open while the duck talks. Half-duplex
    // is then enforced where it belongs -- in what is *allowed to act on* what was heard
    // (see handleFinal's gate and handlePartial) -- not by cutting the audio, because a
    // cut microphone cannot hear "暂停" either.
    asr.gateOpen = () => this.barge || !speaker.busy()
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
    if (!this.barge || !this.speaker.busy()) {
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
      this.log?.debug?.('loop.ignore', { reason: decision.reason })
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
    this.log?.info?.('loop.turn', {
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
