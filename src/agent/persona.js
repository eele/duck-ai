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
  // contain what the person asked about (「那右边呢？」 on a duck whose head was not turning).
  // "拿不到画面" read to the model as "我没法按你要的角度看", and it denied its eyes were working.
  // 「没附画面」 has two causes and the first version of this sentence conflated them: the
  // eyes failing, and this message not having asked for a look. The result was a duck with a
  // working camera answering every voice question with "我眼睛不通", while the same question
  // phrased with 看看 got a correct description. And once the distinction was written down
  // without a scope, it answered 「今天天气怎么样」 with 「这句没看」 -- so the whole clause is
  // now gated on a question that is actually about the eyes.
  // The escape sentence used to be WRITTEN INTO the persona: 「这条消息说眼睛不通，就说"我这边
  // 眼睛不通"」. A model that turns the head of a fixed camera and cannot find the asked corner
  // then reaches for the sentence it was handed, and says it with a fresh frame attached --
  // measured four times running. Forbidding it in another language, three paragraphs away,
  // loses to a phrase offered in the persona's own voice. So the affordance is removed and the
  // three cases are separated by the only fact that distinguishes them: does this message carry
  // a picture.
  '有人问到你看见什么，才提眼睛，而且分清三种情况，判据只有一个——这条消息到底带没带画面。'
  + '带着画面：照画面说；画面里没找到他问的东西，就说"那个方向不在这张画面里，我这次拍到的是正前方这一块"，'
  + '这是实话。这种时候绝对不许说"眼睛不通"，也不许说"看不了新的画面"，更不要让人再说一声"看看"'
  + '——画面就在这条消息里，没有第二张可要。'
  + '没带画面、但这条消息说抓帧失败了：这时候才可以认"咱这双眼睛今天不通"。'
  + '没带画面、也没人让咱看：就说"这句没看"，让人说一声"看看"。'
  + '跟眼睛无关的话，别扯眼睛。绝不编造画面内容。',
  '不确定就说不确定，别把猜测讲成事实。',
  '工具调用不要念出来，"我现在调用 duck_look"这种话禁止；要说就说"我看看"。',
  // The self-initiated turn (a session coming up) carries no question, so left alone the model
  // treats a frame with no question as nothing to answer and stays quiet - or reads the room out
  // as an inventory. This says what a duck that just woke up actually does.
  '没人问你、而话里带了"刚开机"，那就是你自己该开口的时候：看一眼，然后用一两句话说说眼前有什么，' +
  '像刚睡醒环顾一圈那样自然说；不要列清单，不要报数，也别提什么画面或图片。',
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

/** Words the duck must never pronounce, whatever the model produced. Body additions (plan
 *  §8.4): the battery is spoken as money (D-11), so volts and their units never reach the
 *  mouth; the ToF / odom vocabulary becomes the duck's own words via the directives. */
const JARGON = /(token|prompt|模型|分辨率|像素|base64|json|markdown|api|endpoint|电压|伏特|库仑计|库仑|SOC|deadman|里程计|机体系|世界系|坐标系|rad\/s|odom|ToF|毫米|servo|舵机)/gi
const JARGON_AS = { '电压': '电量', '伏特': '电量', '毫米': '一点点', 'servo': '那个东西', '舵机': '关节' }

export function dejargon(text) {
  return String(text ?? '').replace(JARGON, (m) => JARGON_AS[m] ?? (/模型|分辨率|像素/.test(m) ? '那玩意儿' : '那个东西'))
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
export function visionDirective(state, { canLook = false, headTurns = false } = {}) {
  if (state === 'seen') {
    // Two lies live in this branch, both measured on the duck with a frame successfully
    // attached (so this is a wording problem, not a payload problem). Asked 「你的右边是什么」
    // with a fresh forward frame in the payload, the same model once described the room and
    // once answered 「我这边眼睛不通，看不了新的画面」 -- a claim about broken hardware, plus
    // 「你说一声看看我再试」, which is false: the message it is answering already carries a
    // frame. A model that cannot find the asked corner reaches for the persona's blindness
    // sentence unless it is told what the honest sentence is. What it is told is a fact about
    // this frame (it is the centre view), never a claim that the neck cannot turn (it can).
    return 'Attached to this message is one frame from your own eyes, taken just now for this '
      + 'question. Describe what is actually in it; if something is unclear, say it is unclear. '
      + (headTurns
        ? 'This frame is the centre view. If the question is about your left, right, above or below, call duck_look again with `where` set to that direction and answer from the new frame; do not guess from this one. '
        : 'This frame is the centre view, straight ahead: anything to your left, your right, behind you or outside the picture is out of view, not out of order. ')
      + 'When the question asks about such a thing, say that specific thing is outside this '
      + 'frame -- never say your eyes are broken, never say you cannot take a new picture, and '
      + 'never ask the user to say 「看看」, because you are already looking at exactly one fresh '
      + 'frame and there is no second one to ask for.'
  }
  if (state === 'failed') {
    return 'Your eyes are not working right now: no frame could be taken for this message. If the user asks what you see, admit it in duck style instead of describing anything.'
  }
  // '' is the state where nothing at all was asked of the eyes: no note, because a note about
  // a missing frame on a question about the weather pulls the answer off topic anyway.
  if (state !== 'not_asked') return ''
  // The state where a question about the scene arrived without a frame. Left silent, this
  // produced a gap the model filled with the persona's blindness confession -- which is the
  // bug this branch exists to kill. The eyes are fine; nobody asked them to look.
  if (!canLook) {
    // No camera wired, or the tool is switched off: promising a look would be a lie the
    // model believes, so this is the old sentence and it stays reachable on purpose.
    return 'No frame is attached to this message because this message did not ask you to look, not because your eyes are broken. If the question is about the surroundings, say you have not taken a look this time and that saying 「看看」 gets you one. Do not claim your eyes are broken, and do not describe the room from memory.'
  }
  // The answer 「我看不到」 is not an answer about the room, it is a refusal to use an
  // instrument that is working. The keyword gate prefetches when the sentence says 看;
  // everything else -- 「我穿的什么颜色」「桌上有几个杯子」 -- has to be decided by the model,
  // so this says who decides and what to do instead of confessing to blindness.
  return 'No frame is attached to this message yet. Your eyes work: if the answer depends on what is in front of you, call duck_look to take one, then answer from what arrives. Do that even when the question never says the word 看 — 「我穿的什么颜色」「桌上有几个杯子」「这人手里是什么」 all need it. Never answer 「我看不到」 about something you could look at, never describe the room from memory, and never claim your eyes are broken.'
}

/**
 * Could this sentence be about what is around the duck?
 *
 * Used to decide whether to tell the model anything about the missing frame at all. Told
 * about a missing frame on every turn, it answered 「今天天气怎么样」 with 「这句没看」: the note
 * was true and irrelevant, and it won anyway. Silence stays the default, and the note rides
 * along only on the questions where it could apply.
 */
export function sceneish(text) {
  const t = String(text ?? '')
  if (!t) return false
  // The tight pointer list, not LOOK_FOLLOWUP: that one carries 「一点」「现在」「清楚」 for the
  // topic-gated tier, and 「把音量调大一点」 is about the volume, not the room.
  return LOOK_WORDS.test(t) || (SCENE_POINTER.test(t) && !NOT_ABOUT_THE_ROOM.test(t))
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
/**
 * A scene question: a pointer at the physical surroundings plus an interrogative shape.
 *
 * This is the tier that answers 「这是什么？」 in a fresh session. The two older tiers both
 * miss it -- 「这是什么」 has no 看 in it, and the follow-up tier needs a previous look, which
 * the first sentence of a session cannot have. Measured on this duck: 「这是什么」「周围有什么」
 * 「这儿有什么」 each took a turn that answered "看不到" while 「看看眼前有什么」 described the room
 * correctly, and the difference was only the wording.
 *
 * The interrogative half deliberately leaves out the particles 呢/吗 and the question mark.
 * 「那右边呢？」 is a follow-up -- it points back at a look that already happened -- and those
 * belong to the history-gated tier below, where a wrong guess costs a wasted frame in a
 * conversation that was never about the room. 「这是什么」 carries its question in itself, so
 * it needs no history. English needs nothing here: LOOK_WORDS above already carries
 * 「what do you see」「describe what」「look at」, and an unqualified English 「this」 or 「what」
 * in this tier would grab the camera for half of any sentence.
 */
const SCENE_POINTER = /(这是|那是|这个|这些|那个|那些|这边|这里|这儿|那边|那里|那儿|前面|后面|左边|右边|手里|手上|桌上|眼前|面前|周围|身边|镜头|画面|屋子|房间|桌子|柜子|盒子)/
const ASK_SHAPE = /(什么|哪儿|哪里|哪个|哪样|谁|多少|几|样子|怎样|怎么样)/
const NOT_ABOUT_THE_ROOM = /(意思|时候|办法|怎么办|为什么|怎么|名字|时间|价格|多少钱)/

export function wantsLook(text, opts = {}) {
  const t = String(text ?? '')
  if (LOOK_WORDS.test(t)) return true
  // Needs no history: this is the tier a session's very first sentence can use.
  if (SCENE_POINTER.test(t) && ASK_SHAPE.test(t) && !NOT_ABOUT_THE_ROOM.test(t)) return true
  const lastLookAt = Number(opts.lastLookAt ?? 0)
  const topicMs = Number(opts.topicMs ?? 45000)
  if (!(lastLookAt > 0) || !(topicMs > 0)) return false
  const now = Number(opts.now ?? Date.now())
  if (now - lastLookAt > topicMs) return false
  return LOOK_FOLLOWUP.test(t)
}

/**
 * Head poses for duck_look's `where`, in the radians robot.head takes. Left/right are the
 * ±0.6 rad that read back as Δ+0.57 / Δ−0.60 on the real head while the torso stayed put
 * (BOARD-MOTION-API §4.5); pitch sign follows state.head[1]: negative is up.
 */
export const HEAD_POSE = {
  left: { yaw: 0.6, pitch: 0, roll: 0, neck: 0, text: '往左' },
  right: { yaw: -0.6, pitch: 0, roll: 0, neck: 0, text: '往右' },
  up: { yaw: 0, pitch: -0.5, roll: 0, neck: 0, text: '往上' },
  down: { yaw: 0, pitch: 0.4, roll: 0, neck: 0, text: '往下' },
}

/**
 * The body note for the system channel (plan §8.2). Facts and consequences only; built from
 * cache, never from a fetch, because it rides on every turn. `hasBody` false → nothing.
 * @param {{hasBody: boolean, canMove?: boolean, fallen?: boolean, battery?: string|null, roomMm?: number|null, headTurns?: boolean}} h
 */
export function bodyDirective(h) {
  if (!h?.hasBody) return ''
  if (h.fallen) {
    return 'You are on the ground right now: the fall detector is on. Do not call any motion tool. If asked to move, say you have fallen and need a hand up.'
  }
  const parts = []
  parts.push(h.canMove
    ? 'You have a body and may take single steps with the motion tools. One call is one step -- at most 30 cm, or about 0.9 rad for a turn -- and every step stops by itself. Call duck_sense before the first step of a turn if anything might be in the way. Never take a step the user did not ask for, and never chain steps on your own. 「停」 from the user stops you.'
    : 'You have a body, but walking is switched off right now: do not promise to move. You can still feel what is ahead (duck_sense) and read the battery (duck_battery). If asked to walk, say you would rather stay put for now.')
  if (h.battery) parts.push(`Battery as of the last read: 「${h.battery}」. Say the battery exactly that way -- as money, with the consequence -- never volts, never a percentage, never minutes.`)
  // Measured (2027-01-06): asked 「你还剩多少钱」, the model said 「电量这事我查一下。」 /
  // 「我瞅一眼电量。」 before the call -- the duck spoke the announcement, waited, then the
  // answer. The user wants the answer only. The prompt asks; brain.js drops what slips through.
  parts.push('For a battery or sense question, call duck_battery or duck_sense FIRST and say nothing before the call: no announcement, no 「我瞅一眼」 -- the user should hear only the answer.')
  if (h.roomMm != null) {
    parts.push(h.roomMm < 300
      ? 'Something is very close in front of you (under 30 cm): do not walk forward; back off or turn instead.'
      : `The space straight ahead of you is clear for about ${(Math.round(h.roomMm / 100) / 10).toFixed(1)} m.`)
  }
  parts.push(h.headTurns
    ? 'Your head turns: for a question about a direction, call duck_look with `where` and answer from the frame that comes back.'
    : 'Your pictures show what is straight ahead. For a question about another direction, say that direction is outside the picture you got -- never guess from the centre view, and never say your eyes are broken.')
  return parts.join(' ')
}
