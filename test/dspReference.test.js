/**
 * The Python oracle.
 *
 * The voice chain is a port: donald.py -> dsp.js, gain.py -> gain.js, and every claim about
 * "the duck still sounds like the duck" rests on that. Prose in a comment cannot be re-run, so
 * this file re-runs the archived Python on a fixed synthetic input and compares numbers.
 *
 * Two kinds of assertion, deliberately different in strength:
 *
 * - **gain is byte-identical**. It is integer arithmetic with one multiply, and we match
 *   numpy's `np.rint` half-to-even rounding and its truncating `astype(int16)`, so anything
 *   other than zero differing samples is a bug. (Measured: 0 differing samples at peak 0.95
 *   *and* at peak 0.60.)
 * - **the DSP path is bounded, not equal**. numpy decodes to float32 (`astype(np.float32)`)
 *   and transforms in single precision; this port works in float64. The residual is measured,
 *   not guessed, and it depends on the signal: on a real speech clip 0.28% of samples differ,
 *   none by more than 28 LSB (relative RMS error 0.006%, correlation 0.999999998); on a gated
 *   near-tonal tone the worst sample moves 645 LSB because a 190 Hz 4th-order high-pass over a
 *   170 Hz tone is mostly cancellation, which is why the assertion below is on relative RMS
 *   (0.006% and 0.267%) rather than on a worst-sample bound.
 *
 * The rubberband stage is *excluded* on purpose. It is an FFT phase vocoder, chaotic to a
 * one-LSB change in its input, so its output is not comparable across implementations
 * (measured: 47% of samples differ, max 312 LSB, correlation 0.9999977) even though both
 * sides are individually bit-reproducible run to run. That is also why "did the voice change?"
 * has to be answered with duration/peak/RMS/correlation and not with a checksum against an
 * old file -- see ops-log 06-corrections.
 *
 * Skips cleanly when python3 or numpy is missing: this is a reference check, not a runtime
 * dependency. Nothing in the product imports python.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { donald } from '../src/speak/dsp.js'
import { applyGain } from '../src/speak/gain.js'
import { readWav, writeWav, floatToInt16, peakOf } from '../src/audio/wav.js'
import { dspOracle } from './fixtures/oracle.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))

// Python is an ORACLE here, never a runtime dependency: these tests ask "does the node port
// still produce donald.py's numbers". The oracle's location is asked for by name (DUCK_ARCHIVE
// / DUCK_DSP_ORACLE) instead of found by probing parent directories, and when it is absent the
// tests skip with the reason printed -- which is a real cost, so it is stated rather than hidden.
const ORACLE = dspOracle()
function pythonScript(name) {
  return ORACLE.root ? path.join(ORACLE.root, 'speak', 'scripts', name) : ''
}

/** Deterministic input both sides can rebuild exactly: two tones plus a gated burst. */
function makeInput(dir) {
  const sr = 22050
  const n = Math.round(sr * 0.8)
  const x = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    const t = i / sr
    const gate = t > 0.15 && t < 0.62 ? 1 : 0.02
    x[i] = gate * (0.5 * Math.sin(2 * Math.PI * 170 * t) + 0.25 * Math.sin(2 * Math.PI * 880 * t) + 0.1 * Math.sin(2 * Math.PI * 3100 * t))
  }
  const p = path.join(dir, 'in.wav')
  writeWav(p, floatToInt16(x), sr)
  return p
}

const stats = (p) => {
  const w = readWav(p)
  let sum = 0
  for (const v of w.pcm) sum += v * v
  return { pcm: w.pcm, length: w.pcm.length, seconds: w.seconds, peak: peakOf(w.samples), rms: Math.sqrt(sum / Math.max(1, w.pcm.length)) }
}

function compare(a, b) {
  const A = readWav(a).pcm
  const B = readWav(b).pcm
  const n = Math.min(A.length, B.length)
  let differing = 0
  let maxLsb = 0
  let sa = 0
  let sb = 0
  let sab = 0
  for (let i = 0; i < n; i++) {
    const d = Math.abs(A[i] - B[i])
    if (d) differing += 1
    if (d > maxLsb) maxLsb = d
    sa += A[i] * A[i]
    sb += B[i] * B[i]
    sab += A[i] * B[i]
  }
  return { differing, maxLsb, length: A.length, lengthEq: A.length === B.length, corr: sab / (Math.sqrt(sa * sb) || 1) }
}

/** RMS of (a - b) over RMS of a. The signal-independent way to ask "same audio?". */
function relRmsError(a, b) {
  const A = readWav(a).pcm
  const B = readWav(b).pcm
  let se = 0
  let sa = 0
  for (let i = 0; i < Math.min(A.length, B.length); i++) {
    const d = (A[i] - B[i]) / 32768
    se += d * d
    sa += (A[i] / 32768) ** 2
  }
  return Math.sqrt(se) / (Math.sqrt(sa) || 1)
}

const py = pythonScript('donald.py')
const have =
  py &&
  spawnSync('python3', ['-c', 'import numpy'], { encoding: 'utf8' }).status === 0 ? true : false
const skip = have
  ? false
  : `needs python3 + numpy as the numeric oracle (looked for speak/scripts in: ${ORACLE.missing || 'no oracle root'}) -- duck-ai itself runs neither`

test('the gain stage is byte-identical to gain.py', { skip }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duck-ref-gain-'))
  try {
    const input = makeInput(dir)
    for (const peak of [0.95, 0.6]) {
      const ref = path.join(dir, `ref-${peak}.wav`)
      const r = spawnSync('python3', [pythonScript('gain.py'), input, ref, '--peak', String(peak)], { encoding: 'utf8' })
      assert.equal(r.status, 0, r.stderr)
      const mine = path.join(dir, `node-${peak}.wav`)
      applyGain(input, mine, { peak })
      const a = fs.readFileSync(ref)
      const b = fs.readFileSync(mine)
      assert.ok(a.equals(b), `peak=${peak}: ${compare(ref, mine).differing} samples differ, files should be byte-identical`)
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('the vocoder-free voice path stays within float32-vs-float64 of donald.py', { skip }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duck-ref-dsp-'))
  try {
    const input = makeInput(dir)
    const ref = path.join(dir, 'ref.wav')
    const r = spawnSync(
      'python3',
      [py, input, '-o', ref, '--semitones', '7', '--vibrato', '20', '--rasp', '0', '--keep-gaps', '--no-rubberband'],
      { encoding: 'utf8' },
    )
    assert.equal(r.status, 0, r.stderr)
    const mine = path.join(dir, 'node.wav')
    donald(input, mine, { no_rubberband: true, rasp: 0, keep_gaps: true })

    const R = stats(ref)
    const N = stats(mine)
    // Stage-presence assertions first: a missing stage shows up here as a length or level
    // change, which is a much more specific accusation than "the samples differ".
    assert.equal(N.length, R.length, 'sample count changed')
    assert.ok(Math.abs(N.peak - R.peak) < 0.01, `peak ${N.peak} vs ${R.peak}`)
    assert.ok(Math.abs(N.rms - R.rms) / R.rms < 0.02, `rms ${N.rms} vs ${R.rms}`)

    const c = compare(ref, mine)
    // Asserted as a *relative* RMS error, not a worst-sample bound. A max-LSB threshold turned
    // out to be content-dependent: this same correct port measures 28 LSB on a real speech
    // clip and 645 LSB on a gated near-tonal tone, because a 4th-order high-pass at 190 Hz
    // over a 170 Hz tone is mostly cancellation, and near-cancelling sums amplify precision.
    // A threshold high enough to pass both is high enough to be meaningless. Relative RMS
    // error measured 0.006% (speech) and 0.267% (this tone), so 2% is seven times the worst
    // honest case and still far below what dropping or mis-tuning a stage produces.
    const rel = relRmsError(ref, mine)
    t.diagnostic(
      `max_lsb=${c.maxLsb} differing=${c.differing}/${c.length} corr=${c.corr.toFixed(9)} rel_rms_err=${(rel * 100).toFixed(3)}%`,
    )
    assert.ok(c.lengthEq, 'length differs')
    assert.ok(c.corr > 0.999, `correlation ${c.corr}`)
    assert.ok(rel < 0.02, `relative rms error ${(rel * 100).toFixed(3)}%`)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
