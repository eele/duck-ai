/**
 * Argument parsing for the two listening commands.
 *
 * Both took their meaning from position alone: `listen <秒> <输入> <轮数>`, and `start`
 * rewrote itself into that shape. That is unwalkable. `start airpods 1` -- the order the
 * words beg to be typed in -- was read as input="1", turns=NaN, so the strict headset plan
 * silently became "whatever auto means", the run fell back to the board microphone, and the
 * console printed a mic line that looked like a normal startup. `listen airpods` was the
 * same trap: the word landed in the seconds slot and the input came from config.
 *
 * So a token that is a known microphone name is the microphone wherever it appears, and a
 * number fills the numeric slots in order. The documented orders still work.
 */

/** Words that name a microphone. Anything else that is not a number is reported, not guessed at. */
export const SOURCE_WORDS = new Set([
  'airpods', 'bt', 'headset', 'bluez', 'onboard', 'builtin', 'mic', 'aic3104', 'auto',
])

const isNumber = (t) => /^-?\d+(\.\d+)?$/.test(String(t).trim())

/**
 * @param {string[]} tokens arguments after the command word
 * @param {{defaults?: {windowSec?: number, input?: string, turns?: number},
 *          firstNumber?: 'window' | 'turns'}} [opts]
 *          `start` has no listening window, so its first number is the turn budget;
 *          `listen`'s first number is the window in seconds, as documented.
 * @returns {{windowSec: number, input: string, turns: number, warnings: string[]}}
 */
export function parseListenTokens(tokens, opts = {}) {
  const defaults = opts.defaults || {}
  const firstNumber = opts.firstNumber === 'turns' ? 'turns' : 'window'
  const list = (tokens || []).map((t) => String(t).trim()).filter(Boolean)

  const inputIdx = list.findIndex((t) => SOURCE_WORDS.has(t.toLowerCase()))
  const input = inputIdx >= 0 ? list[inputIdx].toLowerCase() : String(defaults.input ?? 'auto')

  const nums = list.filter(isNumber).map(Number)
  const unknown = list.filter((t) => !isNumber(t) && !SOURCE_WORDS.has(t.toLowerCase()))

  let windowSec = Number(defaults.windowSec ?? -1)
  let turns = Number(defaults.turns ?? 0)
  const warnings = []
  if (firstNumber === 'turns') {
    if (nums.length > 0) turns = nums[0]
    if (nums.length > 1) warnings.push(`多余数字 ${nums.slice(1).join(' ')} 被忽略（start 没有听窗口）`)
  } else {
    if (nums.length > 0) windowSec = nums[0]
    if (nums.length > 1) turns = nums[1]
    if (nums.length > 2) warnings.push(`多余数字 ${nums.slice(2).join(' ')} 被忽略`)
  }

  // A typo'd mic name is the failure worth shouting about: it would otherwise be dropped and
  // the run would quietly listen with the wrong microphone.
  for (const u of unknown) warnings.push(`无法识别的参数 "${u}"（麦克风名可选 ${[...SOURCE_WORDS].join('/')}）`)

  // A non-finite turn budget disables the limit by accident: every comparison against NaN is
  // false, so `start airpods 一` would never stop. Fail closed to the documented default.
  if (!Number.isFinite(turns)) turns = 0
  if (!Number.isFinite(windowSec)) windowSec = -1

  return { windowSec, input, turns, warnings }
}
