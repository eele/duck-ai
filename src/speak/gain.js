import fs from 'node:fs'
import path from 'node:path'
import { readWav, writeWav, peakOf, rintEven, WavError } from '../audio/wav.js'

/**
 * The gain stage, with its self-check -- a port of gain.py, including the self-check,
 * which is the reason this file exists in two languages.
 *
 * Two details are the entire content of this module:
 *
 * 1. The multiplication happens on the **int16 scale**, before quantization, and clipping
 *    happens after. The first version of this stage worked on the already-divided float
 *    domain and rounded, which flattened the whole utterance into 0 and ±1 while printing a
 *    peak that "looked normal". gain.py's author wrote the read-back assertions because of
 *    that incident, not for style: a file that is wrong in this specific way still has the
 *   right duration, a plausible peak in the float domain, and no error to report.
 * 2. The assertions are checked against the file **re-opened from disk**, not against the
 *    array we intended to write. Same reason.
 *
 * So this port re-reads the file it just wrote and asserts: peak hit, sample count and
 * sample rate unchanged, and sample-level correlation with the source == 1 (proof that only
 * a gain was applied -- nothing else crept in). A failure throws; the caller treats it as a
 * failed sentence, not as a warning.
 */
export class GainError extends Error {}

function corrcoef(a, b) {
  const n = a.length
  let sa = 0
  let sb = 0
  for (let i = 0; i < n; i++) {
    sa += a[i]
    sb += b[i]
  }
  const ma = sa / n
  const mb = sb / n
  let num = 0
  let va = 0
  let vb = 0
  for (let i = 0; i < n; i++) {
    const da = a[i] - ma
    const db = b[i] - mb
    num += da * db
    va += da * da
    vb += db * db
  }
  if (!va || !vb) return NaN
  return num / Math.sqrt(va * vb)
}

function rms(x) {
  let s = 0
  for (let i = 0; i < x.length; i++) s += x[i] * x[i]
  return Math.sqrt(s / x.length)
}

/**
 * @param {string} srcPath 16-bit mono WAV
 * @param {string} dstPath
 * @param {{peak?: number}} opts target peak in (0,1]
 * @returns {{seconds:number, peakIn:number, peakOut:number, gain:number, corr:number, rmsIn:number, rmsOut:number}}
 */
export function applyGain(srcPath, dstPath, { peak = 0.95 } = {}) {
  if (!(peak > 0 && peak <= 1)) throw new GainError('--peak 必须在 (0,1]')
  const src = readWav(srcPath)
  if (src.pcm.length === 0) throw new GainError('空音频')

  // int16 scale, exactly like gain.py: read as integers, gain them, round, then clamp.
  const srcInt = Float64Array.from(src.pcm)
  const peakIn = peakOf(srcInt) / 32768
  const gain = peak / peakIn
  const out = new Int16Array(srcInt.length)
  for (let i = 0; i < srcInt.length; i++) {
    // np.rint, not Math.round: numpy rounds half to *even* (-1.5 -> -2, Math.round gives
    // -1). Exact ties are rare with float gains, but this is the one function whose output
    // we compare byte-wise against the Python baseline, so it must round the same way.
    const v = rintEven(srcInt[i] * gain)
    out[i] = v > 32767 ? 32767 : v < -32768 ? -32768 : v
  }
  writeWav(dstPath, out, src.sampleRate)

  // ---- read back from disk and assert ----
  const back = readWav(dstPath)
  const backInt = Float64Array.from(back.pcm)
  const peakOut = peakOf(backInt) / 32768
  const rmsIn = rms(src.samples)
  const rmsOut = rms(back.samples)
  const corr = corrcoef(srcInt, backInt)
  const fails = []
  if (Math.abs(peakOut - peak) > 0.0005) fails.push(`peak 未命中目标 ${peak}（实际 ${peakOut.toFixed(4)}）`)
  if (back.pcm.length !== src.pcm.length || back.sampleRate !== src.sampleRate) fails.push('时长/采样率变了')
  if (!(Math.abs(corr - 1) <= 1e-6)) fails.push(`相关系数 ${corr} != 1 —— 不只是增益，处理串味了`)
  if (fails.length) throw new GainError(`自检失败: ${fails.join('; ')}`)
  return { seconds: back.pcm.length / back.sampleRate, peakIn, peakOut, gain, corr, rmsIn, rmsOut, src: path.basename(srcPath), dst: path.basename(dstPath) }
}

/** Read-only helper used by the A/B tooling: does this file look like sane PCM16 mono? */
export function inspect(pathName) {
  const w = readWav(pathName)
  return {
    sampleRate: w.sampleRate,
    frames: w.pcm.length,
    seconds: w.seconds,
    peak: peakOf(Float64Array.from(w.pcm)) / 32768,
    rms: rms(w.samples),
  }
}

export { WavError }
