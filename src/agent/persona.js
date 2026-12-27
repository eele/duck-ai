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
