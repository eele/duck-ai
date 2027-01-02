import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { rfft, irfft } from '../audio/fft.js'
import { readWav, writeWav, floatToInt16, peakOf } from '../audio/wav.js'

/**
 * The Donald Duck voice -- a port of speak/scripts/donald.py, stage for stage.
 *
 *   silence squeeze (optional) -> rubberband pitch shift -> formant shaping
 *   -> vibrato -> rasp -> normalize + soft clip + fades
 *
 * The recipe itself is not a judgement made here. Every default in DSP_DEFAULTS was
 * measured with speak/scripts/tts_clarity.py (synthesis -> ASR -> CER against known text),
 * and the rejected alternatives are in the archive's speak/README (documentation only: this
 * program reads nothing from there at runtime). vibrato
 * is a moving formant and rasp is added noise, so both buy "duck-like" with intelligibility;
 * that trade belongs to a human with a measurement, which is why every parameter stays a
 * parameter.
 *
 * Three things the port had to be careful about, all of them numpy-shaped:
 *
 * - **`rfft` on a non-power-of-two length.** See audio/fft.js. Padding would change the
 *   filter grid, and the grid is the voice.
 * - **`.astype(np.int16)` truncates**, it does not round. writeWav reproduces truncation,
 *   because a systematic ±1 LSB difference over a whole utterance is audible in a voice
 *   whose rasp stage is already at the 1% level.
 * - **`np.convolve(env, ones/L, 'same')`** is a centered moving average with the window's
 *   extra sample falling on the right. Reproduced by index arithmetic, not by an approximate
 *   smoothing filter.
 *
 * One thing is deliberately *not* reproduced: the rasp noise sequence. numpy draws it from
 * PCG64 seeded with 7; JS cannot reproduce that stream, so this uses its own seeded PRNG
 * (also 7). The rasp mix is 0.012, so the difference is a different noise realization at
 * -38 dB, not a different voice. The numeric test therefore compares the DSP chain with
 * rasp off, and checks rasp separately on statistics.
 */
export class DspError extends Error {}

/** rubberband's `-3` (R3/fine) engine: pitch up without preserving formants. */
export const DSP_DEFAULTS = Object.freeze({
  semitones: 7.0,
  timing: 1.0,
  vibrato: 20.0,
  rasp: 0.012,
  boost_db: 5.0,
  hpf: 190.0,
  boost_f: 2500.0,
  peak: 0.95,
  keep_gaps: true,
  no_rubberband: false,
  rubberband: 'rubberband',
})

const DSP_KEYS = new Set(Object.keys(DSP_DEFAULTS))

/**
 * Merge caller options over the defaults, accepting either spelling, and **refuse anything
 * that is not a real knob**.
 *
 * The bug this prevents is silent: `{ noRubberband: true }` against a reader looking for
 * `no_rubberband` is a no-op, so the pipeline pitches the voice up when asked not to, and
 * every downstream numeric comparison against Python then shows 98.86% of samples differing
 * by up to full scale. Nothing in the code is "wrong", the file just sounds wrong and, in a
 * live session, sounds wrong in the direction of "the voice preset broke". A misspelled knob
 * is a typo you want to hear about in the stack trace, not one you want to hear about from
 * the duck.
 *
 * `boost_f`/`boostF` both arriving with different values is also an error rather than last-
 * one-wins, because that is how a config layer and a caller disagree without noticing.
 */
export function dspOptions(opts = {}, defaults = DSP_DEFAULTS) {
  const out = { ...defaults }
  const given = new Map()
  for (const [key, value] of Object.entries(opts ?? {})) {
    const snake = key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)
    if (!DSP_KEYS.has(snake)) {
      throw new DspError(`未知的 DSP 参数 ${JSON.stringify(key)}；可用：${[...DSP_KEYS].sort().join(', ')}`)
    }
    if (given.has(snake)) throw new DspError(`DSP 参数 ${snake} 被重复指定（${[...given.get(snake), key].join(' 和 ')}）`)
    given.set(snake, [key])
    out[snake] = value
  }
  return out
}

/** mulberry32: small, deterministic, and only used for the rasp noise bed. */
function prng(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Gaussian by polar Box-Muller, with the spare value cached like the classic algorithm. */
function gaussian(n, seed = 7) {
  const u = prng(seed)
  const out = new Float64Array(n)
  let spare = null
  for (let i = 0; i < n; i++) {
    if (spare !== null) {
      out[i] = spare
      spare = null
      continue
    }
    let s = 2
    let x1 = 0
    let x2 = 0
    while (s >= 1 || s === 0) {
      x1 = u() * 2 - 1
      x2 = u() * 2 - 1
      s = x1 * x1 + x2 * x2
    }
    const m = Math.sqrt((-2 * Math.log(s)) / s)
    out[i] = x1 * m
    spare = x2 * m
  }
  return out
}

/**
 * 抢拍: squeeze pauses longer than min_gap down to keep seconds.
 *
 * The envelope is a per-window maximum (`np.maximum.reduceat`), and the last window may be
 * short -- both matter, because the tail of the utterance is where a short final window
 * decides whether the last breath gets squeezed.
 */
export function squeezeGaps(x, sr, { thresh = 0.02, keep = 0.12, minGap = 0.22 } = {}) {
  const win = Math.max(1, Math.trunc(0.01 * sr))
  const windows = Math.max(0, Math.floor((x.length - win) / win) + 1)
  const env = new Float64Array(windows)
  for (let i = 0; i < windows; i++) {
    const from = i * win
    const to = Math.min(from + win, x.length)
    let m = 0
    for (let k = from; k < to; k++) {
      const a = Math.abs(x[k])
      if (a > m) m = a
    }
    env[i] = m
  }
  const parts = []
  const keepSamples = Math.trunc(keep * sr)
  let i = 0
  while (i < windows) {
    if (env[i] < thresh) {
      let j = i
      while (j < windows && env[j] < thresh) j++
      const gap = ((j - i) * win) / sr
      if (gap >= minGap && i > 0 && j < windows) {
        parts.push(x.subarray(i * win, Math.min(i * win + keepSamples, x.length)))
      } else {
        parts.push(x.subarray(i * win, Math.min(j * win, x.length)))
      }
      i = j
    } else {
      let k = i
      while (k < windows && env[k] >= thresh) k++
      parts.push(x.subarray(i * win, Math.min(k * win, x.length)))
      i = k
    }
  }
  const total = parts.reduce((s, p) => s + p.length, 0)
  const out = new Float64Array(total)
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

/**
 * Is the pitch shifter installed at all? Every sentence goes through it, so a missing binary
 * is not a degraded voice but a mute duck -- there is no local synthesis fallback (D12) -- and
 * the operator should find that out from `doctor`, not from silence in the middle of a
 * conversation. Returns null when it cannot be run.
 */
export function rubberbandVersion(binary = 'rubberband') {
  const r = spawnSync(binary, ['--version'], { encoding: 'utf-8' })
  if (r.error || r.status !== 0) return null
  const version = ((r.stdout || r.stderr || '').split('\n')[0] || '').trim()
  const where = spawnSync('sh', ['-c', `command -v ${binary}`], { encoding: 'utf-8' })
  return { path: (where.stdout || '').trim() || binary, version }
}

/**
 * Rubber Band, as an external binary (it is a C++ program, never was python, and it stays
 * the reference-quality pitch shifter here). `-F` is deliberately absent: no formant
 * preservation is the Donald timbre, and adding it turns the duck into a high-pitched human.
 *
 * The python version hardcoded /tmp/rb_in.wav, so two overlapping runs overwrote each
 * other's input and one of them got the other's voice. Temp dirs per call, here.
 */
export function rubberband(x, sr, semitones, timing, { binary = 'rubberband' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duck-rb-'))
  const inp = path.join(dir, 'in.wav')
  const outp = path.join(dir, 'out.wav')
  try {
    writeNormalizedWav(inp, x, sr)
    const r = spawnSync(binary, ['-q', '-3', '-p', semitones.toFixed(2), '-T', (1 / timing).toFixed(4), inp, outp], { encoding: 'utf-8' })
    if (r.error || r.status !== 0) {
      // Which binary is in the message on purpose. The failure an operator actually hits is
      // ENOENT, and ENOENT has two causes with different fixes: the package is not installed,
      // or `tts.rubberband` points somewhere that does not exist. Both reach the caller as one
      // Chinese sentence from a worker process, and the only thing that tells them apart is the
      // name that failed to spawn -- so it is printed here, at the place that knows it, instead
      // of being reconstructed from config one layer up (measured 2027-01-02: reading the
      // reason "rubberband 失败(ENOENT)" forced a detour through dspRequestFor to find out
      // which program had been asked for).
      const how = r.error ? `error=${r.error.code ?? r.error.name}` : `exit=${r.status}`
      throw new DspError(`rubberband 失败(binary=${binary}; ${how}): ${(r.stderr || r.error?.message || '').slice(0, 200)}`)
    }
    const y = readWav(outp)
    if (y.sampleRate !== sr) throw new DspError(`采样率变了 ${sr}->${y.sampleRate}`)
    return y.samples
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * Formant shaping: cut the chest, lift 2.5 kHz for the nasal/metallic edge.
 *
 * hpf is a 4th-order high-pass in the frequency domain and the boost is a gaussian on the
 * *log* frequency axis, which is why the center stays musically placed when the service
 * changes sample rate.
 */
export function shape(x, sr, { hpf = 190, boostF = 2500, boostDb = 5 } = {}) {
  const n = x.length
  const spec = rfft(x)
  const gainR = new Float64Array(spec.re.length)
  const gainI = new Float64Array(spec.im.length)
  const lin = Math.pow(10, boostDb / 20) - 1
  for (let k = 0; k < spec.re.length; k++) {
    const f = Math.max((k * sr) / n, 1e-6)
    const hi = 1 / (1 + Math.pow(hpf / f, 4))
    const bump = 1 + lin * Math.exp(-Math.pow(Math.log(f / boostF), 2) / (2 * 0.5 * 0.5))
    gainR[k] = spec.re[k] * hi * bump
    gainI[k] = spec.im[k] * hi * bump
  }
  const y = irfft({ re: gainR, im: gainI }, n)
  const scale = (peakOf(y) || 1) === 0 ? 1 : peakOf(y)
  const target = peakOf(x) || 1
  const out = new Float64Array(n)
  for (let i = 0; i < n; i++) out[i] = (y[i] / scale) * target
  return out
}

/** Time-warped vibrato (no STFT): a sinusoidal delay wobble of depth_cents at 6.2 Hz. */
export function vibrato(x, sr, depthCents = 45, rate = 6.2) {
  const n = x.length
  const out = new Float64Array(n)
  const amp = depthCents / 1200 / (2 * Math.PI * rate)
  const maxT = (n - 1) / sr
  for (let i = 0; i < n; i++) {
    const t = i / sr
    const warp = amp * Math.sin(2 * Math.PI * rate * t)
    const tt = Math.min(Math.max(t + warp, 0), maxT)
    const pos = tt * sr
    const i0 = Math.floor(pos)
    const frac = pos - i0
    const a = x[i0] ?? 0
    const b = x[Math.min(i0 + 1, n - 1)] ?? 0
    out[i] = a + (b - a) * frac
  }
  return out
}

/** Rasp: band-passed noise gated by the signal's own envelope. */
export function rasp(x, sr, mix = 0.02, seed = 7) {
  const n = x.length
  let noise = gaussian(n, seed)
  const spec = rfft(noise)
  for (let k = 0; k < spec.re.length; k++) {
    const f = Math.max((k * sr) / n, 1e-6)
    const w = Math.exp(-Math.pow(Math.log(f / 1800), 2) / (2 * 0.8 * 0.8))
    spec.re[k] *= w
    spec.im[k] *= w
  }
  noise = irfft(spec, n)
  const npeak = peakOf(noise) || 1
  let env = new Float64Array(n)
  for (let i = 0; i < n; i++) env[i] = Math.abs(x[i])
  const L = Math.max(1, Math.trunc(0.02 * sr))
  // np.convolve(..., 'same') with a length-L window: output index i sums input
  // i-floor((L-1)/2) .. i+ceil((L-1)/2), with out-of-range terms dropped (not reflected).
  const left = Math.floor((L - 1) / 2)
  const right = L - 1 - left
  const pre = new Float64Array(n + 1)
  for (let i = 0; i < n; i++) pre[i + 1] = pre[i] + env[i]
  const smoothed = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - left)
    const b = Math.min(n - 1, i + right)
    smoothed[i] = (pre[b + 1] - pre[a]) / L
  }
  const epeak = peakOf(smoothed) || 1
  const scale = peakOf(x) || 1
  const out = new Float64Array(n)
  for (let i = 0; i < n; i++) out[i] = x[i] + (noise[i] / npeak) * (smoothed[i] / epeak) * scale * mix
  return out
}

/**
 * The one writer, ported from donald.py:write_wav -- normalize to -1.5 dBFS, tanh soft-clip,
 * 20 ms fades, then truncate to int16.
 *
 * It is a *single* function used by both the final file and the temporary file handed to
 * rubberband, exactly as the Python had a single `write_wav`. My first port had two variants
 * and the intermediate one silently dropped the fades, so rubberband was fed a signal that
 * ramped differently at both ends than the baseline's did -- and since a phase vocoder is a
 * global transform, that boundary difference propagated through the whole file
 * (`max_lsb_diff=312`, 62174 samples, on a 5.98 s clip). Two writers that "should" agree is
 * the bug; one writer is the fix.
 */
export function writeNormalizedWav(pathName, x, sr) {
  const peak = peakOf(x) || 1
  const g = Math.pow(10, -1.5 / 20) / peak
  const t115 = Math.tanh(1.15)
  const y = new Float64Array(x.length)
  for (let i = 0; i < x.length; i++) y[i] = Math.tanh(x[i] * g * 1.15) / t115
  // numpy's linspace(0, 1, n) is i/(n-1), not i/n. One sample in ~440, which nobody can hear
  // -- but this file is compared numerically against the python stage, and an unexplained
  // 0.2% ramp at both ends is a difference you would have to re-derive every time.
  const n = Math.trunc(0.02 * sr)
  const d = Math.max(1, n - 1)
  // Two separate passes, in the python order (fade in over all n, then fade out), because on
  // a clip shorter than 40 ms the two ranges overlap and the order is then observable.
  for (let i = 0; i < n && i < y.length; i++) y[i] *= i / d
  for (let i = 0; i < n && i < y.length; i++) y[y.length - 1 - i] *= (n - 1 - i) / d
  return writeWav(pathName, floatToInt16(y), sr)
}

/** The normalize+soft-clip step on its own, for callers that want the numbers. */
export function normalizeForWrite(x) {
  const peak = peakOf(x) || 1
  const g = Math.pow(10, -1.5 / 20) / peak
  const t115 = Math.tanh(1.15)
  const y = new Float64Array(x.length)
  for (let i = 0; i < x.length; i++) y[i] = Math.tanh(x[i] * g * 1.15) / t115
  return y
}

/** The whole donald.py main(), as a function. Writes the finished WAV, returns what it did. */
export function donald(inPath, outPath, opts = {}) {
  const o = dspOptions(opts)
  const w = readWav(inPath)
  let x = w.samples
  const sr = w.sampleRate
  const log = [`输入 ${(x.length / sr).toFixed(2)}s ${sr}Hz`]
  if (!o.keep_gaps) {
    x = squeezeGaps(x, sr)
    log.push(`抢拍后 ${(x.length / sr).toFixed(2)}s`)
  }
  if (!o.no_rubberband) {
    x = rubberband(x, sr, o.semitones, o.timing, { binary: o.rubberband })
    log.push(`rubberband +${o.semitones}st formant=off timing=${o.timing} -> ${(x.length / sr).toFixed(2)}s`)
  }
  x = shape(x, sr, { hpf: o.hpf, boostF: o.boost_f, boostDb: o.boost_db })
  log.push(`塑形 hpf=${o.hpf}Hz boost=${o.boost_db}dB@${o.boost_f}Hz`)
  if (o.vibrato > 0) {
    x = vibrato(x, sr, o.vibrato)
    log.push(`颤音 ${o.vibrato}cents@6.2Hz`)
  }
  if (o.rasp > 0) {
    x = rasp(x, sr, o.rasp)
    log.push(`沙哑 ${(o.rasp * 100).toFixed(1)}%`)
  }
  // The same writer the rubberband temp file used -- see writeNormalizedWav.
  writeNormalizedWav(outPath, x, sr)
  const back = readWav(outPath)
  log.push(`成品 ${(back.pcm.length / back.sampleRate).toFixed(2)}s`)
  return { seconds: back.pcm.length / back.sampleRate, log }
}
