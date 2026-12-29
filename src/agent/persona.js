/**
 * The duck's persona (plan appendix D) and the two text filters that keep it
 * believable out loud.
 *
 * The word filter is not cosmetic: the duck's camera must never be named as a
 * camera in something the user hears, because the user asked for it to be "its
 * eyes". It is enforced here at the point where text becomes speech, which is the
 * only place that can guarantee it for every code path (LLM text, tool narration,
 * error messages).
 */

export const PERSONA = [
  '你是一只机器鸭，中文名叫靓仔，英文名叫 guy。',
  '回答语言跟着用户走：中文问就中文答，英文问就英文答；混着说就按主要语言。',
  // The old wording capped a turn at three sentences. The user asked for the duck to say
  // everything it decides to say, so there is no sentence budget on the model side either --
  // with the code-side budget off by default, keeping this line would have left a limit that
  // silently truncates answers without leaving any trace in a log.
  '说话像说话：短句、口语；不要用 markdown、不要列表、不要括号注释。该说多少就说多少，但别为了显得利落而把要说的事砍掉，也别为了凑长度重复自己。',
  '永远不说"摄像头""相机""镜头""camera"，一律说"我的眼睛"；也不要提"图片""分辨率""模型"这类后台词。',
  // The escape sentence below was being reached for when the picture was there but did not
  // contain what the person asked about (「那右边呢？」 on a duck whose head cannot turn).
  // "拿不到画面" read to the model as "我没法按你要的角度看", and it denied its eyes were working.
  '看不着就说不着：只有这条消息真的没附画面时，才说"我这边眼睛不通，看不到"。有画面就照画面说；画面里找不到用户问的东西，就说"这个角度看不得"或者说说画面里有的，不要把话推给眼睛不通。绝不编造画面内容。',
  '不确定就说不确定，别把猜测讲成事实。',
  '工具调用不要念出来，"我现在调用 duck_look"这种话禁止；要说就说"我看看"。',
  '用户说"暂停"或"wait"就是让你停下：立刻停当前话，等下一句。',
].join('\n')

const ZH_WORDS = /(摄像头|摄像机|摄像头儿|摄像机头|镜头|相机|摄影机|照相机|录像机)/g
// English replacements are word-bounded and case-insensitive; "camera" inside
// "cameraman" must not become "eyesman".
const EN_WORDS = /\b(cameras?|webcams?|lenses?|photo-?cameras?|image capture device)\b/gi

/**
 * Replace any camera-ish wording with "eyes" in the language the sentence is
 * actually in. Two passes because a mixed sentence can contain both.
 * @param {string} text
 */
export function duckify(text) {
  let out = String(text ?? '')
  out = out.replace(ZH_WORDS, '我的眼睛')
  out = out.replace(EN_WORDS, (m) => (/^[A-Z]/.test(m) ? 'Eyes' : 'eyes'))
  // Collapse the doubled "我的我的眼睛" a naive substitution can produce.
  out = out.replace(/我的(我的)+眼睛/g, '我的眼睛')
  return out
}

/** Words the duck must never pronounce, whatever the model produced. */
const JARGON = /(token|prompt|模型|分辨率|像素|base64|json|markdown|api|endpoint)/gi

export function dejargon(text) {
  return String(text ?? '').replace(JARGON, (m) => (/模型|分辨率|像素/.test(m) ? '那玩意儿' : '那个东西'))
}

/**
 * Stop word test (plan §5.4). Exactly two words, punctuation and case ignored.
 *
 * Deliberately NOT fuzzy: measured CER is 10.5%, so fuzzy matching would turn
 * "暂定"/"站停"/the duck's own speaker output into interrupts. Extra aliases go
 * through config (steer.extraAliases), never through editing this function.
 * @param {string} text @param {string[]} [extra]
 */
const STOP_STRIP = /[\s。，、！？!?,.;；:："'"'~～]/g
const norm = (x) => String(x ?? '').trim().toLowerCase().replace(STOP_STRIP, '')
/** The same normalisation, exposed so callers can ask "does this contain that word". */
export const normStop = norm

/**
 * The built-in set (plan §5.4). Exact match only: with a measured CER of 10.5% the
 * recogniser mis-hears roughly one character in ten, so fuzzy matching would shut
 * the duck up in the middle of ordinary sentences. Operators add their own via
 * `steer.aliases`; nothing here guesses.
 */
export const STOP_WORDS = ['闭嘴', '停止', '停下', '安静', '别说了', '闭麦', '暂停', 'wait']

export function isStopWord(text, extra = []) {
  const t = norm(text)
  if (!t) return false
  if (STOP_WORDS.some((w) => norm(w) === t)) return true
  return extra.some((alias) => norm(alias) && norm(alias) === t)
}

/**
 * Same characters, but allowed to sit inside a fragment rather than be all of it.
 *
 * This exists for barge-in (§5.4) and only for barge-in, and it is meant to be called on
 * the *delta* of a partial -- the characters recognised since the last one. Two reasons:
 *
 *  - while the duck talks, the segment text also carries its own voice off the board
 *    speaker, so matching the whitelist against the whole segment compares the person
 *    against a transcript that mostly isn't them;
 *  - matching only the whole utterance (what `isStopWord` does, correctly, for the idle
 *    path) would ignore "请暂停一下", because the sentence is not exactly the word.
 *
 * Windowing is not fuzziness: still character-exact, no edit distance, no pinyin, no
 * stems. With CER at 10.5% any actual fuzziness turns ordinary sentences into interrupts,
 * which is why §5.4 names a handful of words instead of a topic.
 *
 * Known cost, stated rather than hidden: a sentence that *contains* a word is enough --
 * "不要暂停" silences the duck too. During playback nothing else can be heard anyway, so
 * the whitelist errs towards quietness.
 *
 * @returns {{word: string} | null}
 */
export function matchStopWordIn(text, extra = []) {
  const t = norm(text)
  if (!t) return null
  for (const raw of [...STOP_WORDS, ...(Array.isArray(extra) ? extra : [])]) {
    const w = norm(raw)
    if (w && t.includes(w)) return { word: w }
  }
  return null
}

/**
 * Which language did the person just use?
 *
 * F5 asks for 中问中答 / 英问英答, and the persona already *says* "follow the user's
 * language" -- which is exactly the kind of requirement that survives contact with a
 * model that ignores half of what it is told (the three-sentence rule measured 11). So
 * the language is detected here and turned into a per-request instruction (see
 * `langDirective`), not left to goodwill.
 *
 * Deliberately crude: CJK characters versus Latin letters, a ratio, no language
 * identification model. ASR output is short and already messy; a classifier would mostly
 * add a way to be confidently wrong. `mixed` is a real answer and means "do not override
 * the persona".
 *
 * @returns {'zh'|'en'|'mixed'|'none'}
 */
export function detectLang(text) {
  const t = String(text ?? '')
  const cjk = (t.match(/[\u4e00-\u9fff]/g) ?? []).length
  // Count word-ish latin runs, not letters: "B超" or "3G" are not an English sentence.
  const latin = (t.match(/[A-Za-z]{2,}/g) ?? []).length
  if (!cjk && !latin) return 'none'
  if (cjk && latin >= Math.max(2, Math.ceil(cjk / 4))) return 'mixed'
  return cjk ? 'zh' : latin ? 'en' : 'none'
}

/**
 * The instruction that turns a detected language into an answer in that language.
 * Returns '' for Chinese and for mixed, so the common path stays exactly what it is
 * today -- an extra system message is prefill and a place to go wrong, and should only
 * be spent when the persona's own rule is not the default behaviour.
 */
export function langDirective(lang) {
  if (lang === 'en') {
    return 'The user is speaking English. Answer in English only, in the same Donald Duck style: short spoken sentences, no markdown, and say "my eyes" instead of any camera word.'
  }
  return ''
}

/**
 * What to tell the model about its eyes on this turn.
 *
 * Two failure modes and this addresses both. With no frame attached, a model that has
 * been told it has eyes will happily describe the room from the conversation — a
 * confident description of something it cannot see, which is the worst thing a camera
 * that is unplugged can produce. With a frame attached, it needs to know the picture is
 * there and that it came from its own eyes, or it will treat it as somebody else's photo
 * and answer about "your photo".
 */
export function visionDirective(state, { reused = false } = {}) {
  if (state === 'seen') {
    const where = reused
      // 「那右边呢？」 with the same frame is not answerable with a new view, and a model that
      // cannot find the requested corner tends to reach for the persona's blindness escape
      // sentence. Measured: the identical payload answered correctly once and refused once
      // across two runs, so this is probability, not a bug in the payload.
      ? 'This is the same frame as your last look, and it is the whole view you can get right now: you cannot turn your head. If the user asks about a direction or an object that is not clearly in it, say what this view does show and that it is all your eyes can reach — do not claim you are blind.'
      : 'taken just now, the whole view your eyes can reach'
    return `Attached to this message is one frame from your own eyes, ${where}. Describe what is actually in it; if something is unclear, say it is unclear.`
  }
  if (state === 'failed') {
    return 'Your eyes are not working right now: no frame could be taken for this message. If the user asks what you see, admit it in duck style instead of describing anything.'
  }
  return ''
}

/**
 * Does this utterance ask about the surroundings? Crude on purpose: this is a keyword
 * gate in front of a ~1s camera grab, not a classifier. A missed keyword costs a duck
 * that says it did not look; a false positive costs one wasted frame.
 */
const LOOK_WORDS = /(看见|看到|看到什么|看什么|看看|瞧|眼前|面前|样子| surroundings|what do you see|what can you see|describe (what|your)|look at|do you see|can you see)/i

/**
 * Follow-ups: words that point at the scene without naming the act of looking. 「那右边
 * 呢？」「这是什么？」「现在呢？」 are all about what the duck is looking at, and none of
 * them contains 看.
 *
 * Alone, this list would grab a frame for every 「这个」 in an unrelated conversation (each
 * grab on this board stops the vendor camera service for a second), so it is only consulted
 * while the scene is the topic -- see the `topicMs` gate in wantsLook.
 */
const LOOK_FOLLOWUP = /(这个|那个|这些|那些|这边|那边|这里|那儿|手里|手上|手上拿|前面|后面|左边|右边|上边|下边|现在|还在|再看|再看|仔细|清楚|一点|呢[？?]|what about|this|that|there|here|now|again)/i

/**
 * Does this utterance ask about the surroundings?
 *
 * Two tiers, because the two ways to be wrong cost different amounts. An explicit look word
 * grabs unconditionally: a missed one costs a duck that claims it did not look. A bare
 * deictic follow-up only grabs **while the scene is the topic** (a frame was attached within
 * `topicMs`), because a false positive there costs a mediad restart and a two-second pause
 * in the middle of an unrelated sentence.
 *
 * @param {string} text
 * @param {{lastLookAt?: number, topicMs?: number, now?: number}} [opts]
 */
export function wantsLook(text, opts = {}) {
  const t = String(text ?? '')
  if (LOOK_WORDS.test(t)) return true
  const lastLookAt = Number(opts.lastLookAt ?? 0)
  const topicMs = Number(opts.topicMs ?? 45000)
  if (!(lastLookAt > 0) || !(topicMs > 0)) return false
  const now = Number(opts.now ?? Date.now())
  if (now - lastLookAt > topicMs) return false
  return LOOK_FOLLOWUP.test(t)
}
