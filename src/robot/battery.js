/**
 * Battery: volts are the fact, the band is a hysteresis-stabilised reading of it, and money
 * is how the duck says it out loud (MOTION-EYES-PLAN §6.2, decision D-11).
 *
 * Why volts and never percent: `percent` is estimated from the terminal voltage and jumps
 * both ways. The same battery read 15.35 % and 69 % in one day (ops-log/02 §45.2); on
 * 2027-01-06 robotd's health said 4 % while the board's own battery service (port 8094)
 * said 31 % at the same moment, and ten minutes later robotd said 22 % -- volts agreed
 * across all three. So the gate, the band and the log read volts; percent is carried along
 * for the gate's second condition and for nothing else.
 *
 * The money string is OUTPUT-ONLY (D-11, R19). Nothing in this file or anywhere else reads
 * it back; no decision, no log field, no gate. It is formed in exactly one function, and
 * its unit test compares the digits position by position with volts -- because an earlier
 * revision of the plan wrote 7.72 as 「七块七毛七」, which is how a number becomes another
 * number.
 */

/** Band thresholds in volts; a reading below `halt` is the halt band. Defaults are guesses
 *  from the plan's §A.7 (a full discharge curve is still owed). */
export const DEFAULT_BANDS = { full: 8.2, enough: 7.6, halt: 7.2 }

const CN_DIGITS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九']

/** 0..99 in Chinese counting words (no 壹/贰 forms: this is speech, not a cheque). */
export function cnInt(n) {
  if (!Number.isInteger(n) || n < 0 || n > 99) throw new RangeError(`cnInt: ${n}`)
  if (n < 10) return CN_DIGITS[n]
  const tens = Math.floor(n / 10), ones = n % 10
  return (tens > 1 ? CN_DIGITS[tens] : '') + '十' + (ones ? CN_DIGITS[ones] : '')
}

const round2 = (v) => Math.round(v * 100) / 100

/**
 * The one place a voltage becomes money. Reads the volts like yuan: 7.72 → 七块七毛二,
 * 7.40 → 七块四, 7.05 → 七块零五分, 8.00 → 八块. Truncation is by rounding to cents, so the
 * digits the user hears are the digits of the rounded volts and nothing else.
 * @param {number} volts
 */
export function moneyWords(volts) {
  if (!Number.isFinite(volts)) throw new TypeError(`moneyWords: not a number: ${volts}`)
  const cents = Math.round(Math.abs(volts) * 100)
  const yuan = Math.floor(cents / 100)
  const jiao = Math.floor(cents / 10) % 10
  const fen = cents % 10
  let s = `${cnInt(Math.min(yuan, 99))}块`
  if (jiao && fen) s += `${cnInt(jiao)}毛${cnInt(fen)}`
  else if (jiao) s += cnInt(jiao)            // 7.40 → 七块四: 毛 is not said when 分 is zero
  else if (fen) s += `零${cnInt(fen)}分`
  return s
}

/** Volts read the careful way, for `battery.moneySpeech=false`. */
export function voltsWords(volts) {
  const s = round2(Math.abs(volts)).toFixed(2)
  return `${cnInt(Number(s[0]))}点${[...s.slice(2)].map((d) => CN_DIGITS[Number(d)]).join('')}`
}

/**
 * Band with hysteresis (R18): a reading only crosses a threshold when it is more than
 * `hysteresisV` past it, so a voltage hovering at 7.20 V does not flip the duck's answer
 * between "还够走" and "得加钱了" on consecutive questions.
 * @param {number} volts
 * @param {string|undefined} prev previous band (undefined = no history)
 * @param {{full: number, enough: number, halt: number}} bands
 * @param {number} hysteresisV
 * @returns {'full'|'enough'|'conserve'|'halt'}
 */
export function bandOf(volts, prev, bands = DEFAULT_BANDS, hysteresisV = 0.1) {
  const at = (v) => (v >= bands.full ? 'full' : v >= bands.enough ? 'enough' : v >= bands.halt ? 'conserve' : 'halt')
  if (!prev) return at(volts)
  const names = ['halt', 'conserve', 'enough', 'full']
  const rank = { halt: 0, conserve: 1, enough: 2, full: 3 }
  // The line below each band. Leaving a band upwards means clearing the line above it by
  // more than the hysteresis; leaving downwards means falling below the line under it.
  const below = { conserve: bands.halt, enough: bands.enough, full: bands.full }
  const idx = rank[prev] ?? 0
  const upper = below[names[idx + 1]]
  const lower = below[prev]
  if (upper != null && volts >= upper + hysteresisV) return at(volts)
  if (lower != null && volts < lower - hysteresisV) return at(volts)
  return prev
}

/**
 * Battery fact from a `robot.health` result.
 * @param {any} health
 * @param {{bands?: any, hysteresisV?: number, prevBand?: string, now?: number}} [o]
 */
export function batteryFromHealth(health, { bands = DEFAULT_BANDS, hysteresisV = 0.1, prevBand, now = Date.now() } = {}) {
  const b = health?.battery
  const volts = Number(b?.volts)
  const percent = Number.isFinite(Number(b?.percent)) ? Number(b.percent) : null
  if (!Number.isFinite(volts) || volts <= 0) {
    return { ok: false, volts: null, percent, band: 'unknown', age_s: null, source: 'robot.health', reason: 'no-volts' }
  }
  const band = bandOf(volts, prevBand, bands, hysteresisV)
  return { ok: true, volts: round2(volts), percent, band, age_s: 0, source: 'robot.health', at: now }
}

/** Mark a reading stale once it is older than `maxAgeS`; a stale reading yields no number. */
export function withFreshness(batt, { maxAgeS = 30, now = Date.now() } = {}) {
  if (!batt?.ok) return batt
  const age_s = Math.round((now - (batt.at ?? now)) / 1000)
  return { ...batt, age_s, stale: age_s > maxAgeS }
}

const BAND_LINES = {
  full: '还剩{m}，还够走。',
  enough: '还剩{m}，还够走。',
  conserve: '只剩{m}，今天少动。',
  // The duck's battery IS money (D-11), so the lowest band is said the way a wallet would
  // say it: not "go charge" but "得加钱了". User's wording, 2027-01-06.
  halt: '只剩{m}，得加钱了。',
}

/**
 * What the duck says (§6.2, D-11): the number and the consequence, in one line. Stale or
 * missing reading → no number at all. Never percent, never a duration.
 * @param {any} batt  from withFreshness()
 * @param {{moneySpeech?: boolean}} [o]
 */
export function batteryLine(batt, { moneySpeech = true } = {}) {
  if (!batt?.ok || batt.stale) return '这会儿说不准，我没读到电量。'
  const m = moneySpeech ? moneyWords(batt.volts) : `${voltsWords(batt.volts)}伏`
  return (BAND_LINES[batt.band] ?? BAND_LINES.enough).replace('{m}', m)
}
