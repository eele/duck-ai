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
  '说话像说话：短句、口语，一次不超过三句；不要用 markdown、不要列表、不要括号注释。',
  '永远不说"摄像头""相机""镜头""camera"，一律说"我的眼睛"；也不要提"图片""分辨率""模型"这类后台词。',
  '看不着就说不着：拿不到画面就说"我这边眼睛不通，看不到"，绝不编造画面内容。',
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
export function visionDirective(state) {
  if (state === 'seen') {
    return 'Attached to this message is one frame from your own eyes, taken just now. Describe what is actually in it; if something is unclear, say it is unclear.'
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

export function wantsLook(text) {
  return LOOK_WORDS.test(String(text ?? ''))
}
