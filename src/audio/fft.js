/**
 * Arbitrary-length DFT, because numpy's `rfft` is not a luxury here.
 *
 * donald.py shapes the voice in the frequency domain over the *whole* signal:
 * `np.fft.rfft(x)` with x = one sentence at 22050 Hz, so n is something like 110250 --
 * not a power of two, not even close. A radix-2-only port would have to zero-pad the
 * signal (changing the result: the filter grid is defined on n bins of the real length) or
 * throw. numpy gets away with it because it uses Bluestein's chirp-z transform for
 * lengths with large prime factors; this file does the same thing, so the bin grid
 * `f = k*sr/n` in dsp.js means what it means in python.
 *
 * What is *not* preserved is bit-level equality: numpy works in float32 for the signal and
 * its own float64 internally, this works in float64 throughout. The port was validated by
 * comparing outputs numerically against the python stage (test/dsp.test.js), not by
 * assuming two FFT implementations agree in the last bits -- they never do, and a voice
 * difference that shows up as "why does the duck sound different today" is exactly the kind
 * of bug that a byte-comparison test would have caught late and a tolerance test catches now.
 */

/** Iterative radix-2 Cooley-Tukey, in place. `inverse` conjugates the twiddle. */
function fftRadix2(re, im, inverse) {
  const n = re.length
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1
    for (; j & bit; bit >>= 1) j ^= bit
    j ^= bit
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t
      t = im[i]; im[i] = im[j]; im[j] = t
    }
  }
  const sgn = inverse ? 1 : -1
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1
    for (let i = 0; i < n; i += len) {
      for (let k = 0; k < half; k++) {
        const ang = (sgn * Math.PI * k) / half
        const wr = Math.cos(ang)
        const wi = Math.sin(ang)
        const ar = re[i + k]
        const ai = im[i + k]
        const br = re[i + k + half]
        const bi = im[i + k + half]
        const dr = br * wr - bi * wi
        const di = br * wi + bi * wr
        re[i + k] = ar + dr
        im[i + k] = ai + di
        re[i + k + half] = ar - dr
        im[i + k + half] = ai - di
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) {
      re[i] /= n
      im[i] /= n
    }
  }
}

const isPow2 = (n) => n > 0 && (n & (n - 1)) === 0
const nextPow2 = (n) => {
  let m = 1
  while (m < n) m <<= 1
  return m
}

/**
 * Forward DFT of any length n (X[k] = sum x[j] e^{-2*pi*i*j*k/n}).
 * Bluestein: X[k] = c[k] * IFFT_m( FFT_m(x*c) * FFT_m(b) )[k], c[k] = e^{-i*pi*k^2/n},
 * m a power of two >= 2n-1.
 */
function bluestein(re, im) {
  const n = re.length
  const m = nextPow2(2 * n - 1)
  const c = new Float64Array(n)
  const ci = new Float64Array(n)
  for (let k = 0; k < n; k++) {
    // k*k grows; reduce the angle modulo 2*pi in a numerically careful way.
    const ang = (-Math.PI * ((k * k) % (2 * n))) / n
    c[k] = Math.cos(ang)
    ci[k] = Math.sin(ang)
  }
  const ar = new Float64Array(m)
  const ai = new Float64Array(m)
  for (let k = 0; k < n; k++) {
    ar[k] = re[k] * c[k] - im[k] * ci[k]
    ai[k] = re[k] * ci[k] + im[k] * c[k]
  }
  const br = new Float64Array(m)
  const bi = new Float64Array(m)
  for (let k = 0; k < n; k++) {
    br[k] = c[k]
    bi[k] = -ci[k]
    if (k > 0) {
      br[m - k] = c[k]
      bi[m - k] = -ci[k]
    }
  }
  fftRadix2(ar, ai, false)
  fftRadix2(br, bi, false)
  for (let k = 0; k < m; k++) {
    const r = ar[k] * br[k] - ai[k] * bi[k]
    const i = ar[k] * bi[k] + ai[k] * br[k]
    ar[k] = r
    ai[k] = i
  }
  fftRadix2(ar, ai, true)
  const outR = new Float64Array(n)
  const outI = new Float64Array(n)
  for (let k = 0; k < n; k++) {
    outR[k] = ar[k] * c[k] - ai[k] * ci[k]
    outI[k] = ar[k] * ci[k] + ai[k] * c[k]
  }
  return { re: outR, im: outI }
}

/** Forward complex DFT, any length. */
export function dft(re, im) {
  const n = re.length
  if (n === 0) return { re: new Float64Array(0), im: new Float64Array(0) }
  if (isPow2(n)) {
    const r = Float64Array.from(re)
    const i = Float64Array.from(im)
    fftRadix2(r, i, false)
    return { re: r, im: i }
  }
  return bluestein(re, im)
}

/** Real-input FFT: the first floor(n/2)+1 bins of the complex DFT of a real signal. */
export function rfft(x) {
  const n = x.length
  const im = new Float64Array(n)
  const { re, im: fi } = dft(Float64Array.from(x), im)
  const bins = (n >> 1) + 1
  return { re: re.subarray(0, bins), im: fi.subarray(0, bins), n }
}

/**
 * Inverse of rfft: rebuild the Hermitian spectrum of length n, then invert.
 * Mirrors numpy's `irfft(X, n)`, including the even-n Nyquist bin, which must stay real
 * or the reconstructed signal picks up an imaginary part that silently aliases into the
 * last few samples.
 */
export function irfft(spec, n) {
  const bins = spec.re.length
  const fr = new Float64Array(n)
  const fi = new Float64Array(n)
  for (let k = 0; k < bins && k < n; k++) {
    fr[k] = spec.re[k]
    fi[k] = spec.im[k]
  }
  // Nyquist bin of an even-length real FFT is real; drop its imaginary part like numpy does.
  if (n % 2 === 0 && bins === n / 2 + 1) fi[n / 2] = 0
  for (let k = 1; k < bins - (n % 2 === 0 ? 1 : 0); k++) {
    fr[n - k] = spec.re[k]
    fi[n - k] = -spec.im[k]
  }
  // idft(X) = conj(dft(conj(X)))/n -- one forward primitive serves both directions.
  // The real part of the result is the answer: conj() flips the imaginary sign, so
  // conj(dft(conj(X))).re === dft(conj(X)).re. Taking the imaginary component here instead
  // was my error, and it is worth writing down because it is the kind that passes a
  // "does it run" check and fails every sample: it returned a signal that looked like the
  // input with a 0.8 amplitude error, not noise.
  for (let k = 0; k < n; k++) fi[k] = -fi[k]
  const { re } = dft(fr, fi)
  const out = new Float64Array(n)
  for (let k = 0; k < n; k++) out[k] = re[k] / n
  return out
}
