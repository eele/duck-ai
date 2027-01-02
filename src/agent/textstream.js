/**
 * Streaming text -> spoken sentences.
 *
 * The LLM streams tokens; a speaker needs whole sentences. Releasing one sentence
 * as soon as it is complete is what makes time-to-first-audio equal to *first
 * sentence* + synth rather than whole-reply + synth (plan §1 and F13), so this is
 * latency-critical code, not cosmetics.
 *
 * Boundaries follow plan §5.3, with one refinement that the rule does not state
 * and measurement forced: a full stop is only useful if what precedes it is worth
 * synthesising at all. `好的。` is 3 characters and one full synthesis request, so
 * there are two thresholds -- a hard boundary may release at `hardMin` (4) chars,
 * while a comma releases only at `firstMin` (8) chars and only once `commaMin`
 * (12) chars have arrived. Cutting on any boundary at any length makes the duck
 * chatter in fragments; waiting only for full stops makes it silent on long
 * unpunctuated answers. Neither is what we want.
 */
import { duckify, dejargon } from './persona.js'

const HARD = '。！？；：…'
const HARD_LATIN = './!?'
const SOFT = ',，'
export const SENTENCE_END = /[。！？；：!?;\n]/
const TRAILING_NOISE = /["'”’）)\]】]$/

/** An ASCII dot is a sentence end only when a close/space follows it. */
function isHardAt(buf, i) {
  const ch = buf[i]
  if (HARD.includes(ch)) return true
  if (!HARD_LATIN.includes(ch)) return false
  // v1.6 and 0.3 must not split a sentence in half.
  if (/[0-9A-Za-z]/.test(buf[i - 1] ?? '') && /[0-9A-Za-z]/.test(buf[i + 1] ?? '')) return false
  return i === buf.length - 1 || /[)\]'"”’\s]/.test(buf[i + 1] ?? ' ')
}

/** First hard boundary whose prefix is at least `minLen` characters long. */
function firstHard(buf, minLen = 2) {
  for (let i = 0; i < buf.length; i++) {
    if (isHardAt(buf, i) && sentenceLen(buf.slice(0, i + 1)) >= minLen) return i
  }
  return -1
}

/** Last soft boundary (comma) at or before `limit`. */
function lastSoft(buf, limit) {
  const hi = Math.min(limit, buf.length - 1)
  for (let i = hi; i >= 0; i--) if (SOFT.includes(buf[i])) return i
  return -1
}

/** Characters that will actually be heard -- spaces cost nothing to speak. */
function sentenceLen(s) {
  let n = 0
  for (const ch of s) if (!/\s/.test(ch)) n++
  return n
}

export { sentenceLen }

/**
 * Cut one speakable sentence off the front of `buf`, if one is ready.
 * @param {string} buf
 * @param {{firstMin?:number, commaMin?:number, hardMin?:number, maxChars?:number, first?:boolean}} [opts]
 * @returns {{sentence: string, rest: string, visible: number}}
 */
export function cutSentence(buf, opts = {}) {
  const firstMin = Number(opts.firstMin ?? 8)
  const commaMin = Number(opts.commaMin ?? 12)
  const hardMin = Number(opts.hardMin ?? 4)
  const maxChars = Number(opts.maxChars ?? 40)
  const visible = sentenceLen(buf)
  if (!buf || visible === 0) return { sentence: '', rest: buf ?? '', visible }
  // Too short to be worth a synthesis call yet.
  if (visible < hardMin) return { sentence: '', rest: buf, visible }

  const hard = firstHard(buf)
  const hardLen = hard >= 0 ? sentenceLen(buf.slice(0, hard + 1)) : -1
  let end = -1

  if (hard >= 0 && hardLen >= hardMin && hardLen <= maxChars) {
    end = hard
  } else if (hard >= 0 && hardLen > maxChars) {
    // The next full stop is too far away: soften the breath at a comma instead of
    // emitting one 40+ character block (measured 4.3s of audio for those).
    const soft = lastSoft(buf, maxChars)
    end = soft >= 0 && sentenceLen(buf.slice(0, soft + 1)) >= firstMin ? soft : maxChars - 1
  } else if (visible >= commaMin) {
    // No usable full stop: the comma rule carries the first release.
    const soft = lastSoft(buf, maxChars)
    if (soft >= 0 && sentenceLen(buf.slice(0, soft + 1)) >= firstMin) end = soft
    else if (visible > maxChars) end = maxChars - 1
  } else if (visible > maxChars) {
    // Runaway: no punctuation at all. Never let one utterance grow unbounded.
    const soft = lastSoft(buf, maxChars)
    end = soft >= firstMin ? soft : maxChars - 1
  }

  if (end < 0) return { sentence: '', rest: buf, visible }
  let sentence = buf.slice(0, end + 1)
  const rest = buf.slice(end + 1)
  // A lone newline between paragraphs would otherwise be echoed into the buffer.
  return { sentence, rest, visible }
}

const BULLET = /^[ \t]*[-+*]\s+/gm
const CODE_BLOCK = /```[\s\S]*?```/g
const CODE_INLINE = /`{1,3}([^`\n]+)`{1,3}/g
const LINK = /\[([^\]]*)\]\((?:[^)\s]*)\)/g
const EMPHASIS_STAR = /\*\*([^*\n]+)\*\*/g
const EMPHASIS_UNDER = /__([^_\n]+)__/g
const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/gu

/**
 * Strip what a speaker cannot say: markdown, bullets, links, inline code, emoji.
 * @param {string} s
 */
export function speakable(s) {
  if (typeof s !== 'string') return ''
  const t = s
    .replace(CODE_BLOCK, '')
    .replace(CODE_INLINE, '$1')
    .replace(LINK, '$1')
    .replace(BULLET, '')
    .replace(EMPHASIS_STAR, '$1')
    .replace(EMPHASIS_UNDER, '$1')
    .replace(EMOJI, '')
    .replace(TRAILING_NOISE, '')
    .replace(/\s+/g, ' ')
    .trim()
  // Nothing left that a voice could speak: drop rather than synthesise silence.
  const voic = t.replace(/[\s]/g, '').replace(/[。！？；：，、.,;:!?~—-]/g, '')
  return voic.length ? t : ''
}

/** True when the string contains at least one speakable character. */
export function isVocal(s) {
  if (typeof s !== 'string') return false
  return speakable(s).length > 0
}

/**
 * Feed deltas in, get whole sentences out.
 * `onSentence(sentence, meta)` is called as soon as a sentence is complete;
 * `meta` carries the index, the raw length and the ms since the stream started.
 */
export class SentenceStream {
  constructor({ onSentence, transform = duckify, firstMin, commaMin, hardMin, maxChars, log } = {}) {
    this.onSentence = onSentence
    this.transform = transform
    this.opts = { firstMin, commaMin, hardMin, maxChars }
    this.log = log
    this.buf = ''
    this.emitted = 0
    this.dropped = 0
    this.t0 = Date.now()
    this.closed = false
  }

  get buffered() {
    return this.buf
  }

  /**
   * @param {string} delta raw text from the model
   * @returns {string[]} sentences released by this call
   */
  push(delta) {
    if (this.closed || !delta) return []
    this.buf += delta
    const out = []
    for (;;) {
      const { sentence, rest } = cutSentence(this.buf, { ...this.opts, first: this.emitted === 0 })
      if (!sentence) break
      this.buf = rest
      const text = speakable(this.transform(sentence))
      if (!text) {
        this.dropped++
        this.log?.debug?.('speak.sentence_dropped', { why: 'not_vocal', chars: sentence.length })
        continue
      }
      this.emitted++
      out.push(text)
      this.log?.info?.('speak.sentence', { index: this.emitted, chars: text.length, at_ms: Date.now() - this.t0 })
      this.onSentence?.(text, { index: this.emitted, raw: sentence.length, atMs: Date.now() - this.t0 })
    }
    return out
  }

  /** Drop whatever is buffered without emitting it. Used when the text so far turns out to
   * be a preamble the model wrote before a tool call (brain.js: quietBefore tools): the
   * half-sentence in the buffer must not merge into the answer that comes after. */
  discard() {
    const n = this.buf.length
    this.buf = ''
    return n
  }

  /** Flush the remainder (the reply ended without a trailing boundary). */
  end() {
    if (this.closed) return []
    this.closed = true
    const tail = this.buf
    this.buf = ''
    const text = speakable(this.transform(tail))
    if (!text) {
      if (tail.trim()) {
        this.dropped++
        this.log?.debug?.('speak.tail_dropped', { why: 'not_vocal', chars: tail.length })
      }
      return []
    }
    this.emitted++
    this.log?.info?.('speak.sentence', { index: this.emitted, chars: text.length, at_ms: Date.now() - this.t0, tail: true })
    this.onSentence?.(text, { index: this.emitted, raw: tail.length, atMs: Date.now() - this.t0, tail: true })
    return [text]
  }
}
