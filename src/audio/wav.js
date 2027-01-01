import fs from 'node:fs'

/**
 * PCM16 mono WAV in and out -- the format every stage of this pipeline speaks.
 *
 * This replaced `import wave` in three python scripts. Two of its rules are load-bearing
 * beyond "parse a RIFF file":
 *
 * - Mono and 16-bit are *refused*, not converted. The Donald DSP and the board player are
 *   both mono/16k-ish by assumption, and a silent channel-drop or 8-bit reinterpretation
 *   arrives as garbage audio that still has a plausible duration.
 * - Sample rate is carried, never assumed. The synthesis service returns 22050 Hz and the
 *   board is rate-agnostic; a port that hardcoded 16000 would play everything at the wrong
 *   speed while every file stayed "valid".
 *
 * Float samples are the -1..1 scale (`int16 / 32768`), which is what donald.py worked on.
 * gain.py works on the int16 scale instead, and that difference is the whole reason it has
 * a read-back self-check -- see gain.js.
 */
export class WavError extends Error {}

/** Parse a RIFF/WAVE buffer. Returns {sampleRate, pcm: Int16Array, samples: Float64Array}. */
export function parseWav(buf, where = '<buffer>') {
  if (buf.length < 12 || buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WAVE') {
    throw new WavError(`${where}: 不是 RIFF/WAVE（${buf.length} 字节）`)
  }
  let fmt = null
  let data = null
  for (let p = 12; p + 8 <= buf.length;) {
    const id = buf.toString('latin1', p, p + 4)
    const size = buf.readUInt32LE(p + 4)
    const start = p + 8
    const end = Math.min(start + size, buf.length)
    if (id === 'fmt ') fmt = { audioFormat: buf.readUInt16LE(start), channels: buf.readUInt16LE(start + 2), sampleRate: buf.readUInt32LE(start + 4), bits: buf.readUInt16LE(start + 14) }
    else if (id === 'data') data = buf.subarray(start, end)
    // Chunks are word-aligned; a odd size means the next header is one byte off.
    p = start + size + (size % 2)
  }
  if (!fmt || !data) throw new WavError(`${where}: 缺 fmt/data 块`)
  if (fmt.audioFormat !== 1) throw new WavError(`${where}: 只支持 PCM，实际格式 ${fmt.audioFormat}`)
  if (fmt.channels !== 1) throw new WavError(`${where}: 需要单声道，实际 ${fmt.channels}ch`)
  if (fmt.bits !== 16) throw new WavError(`${where}: 需要 16bit，实际 ${fmt.bits}bit`)
  const n = Math.floor(data.length / 2)
  const pcm = new Int16Array(n)
  const samples = new Float64Array(n)
  for (let i = 0; i < n; i++) {
    const v = data.readInt16LE(i * 2)
    pcm[i] = v
    samples[i] = v / 32768
  }
  return { sampleRate: fmt.sampleRate, pcm, samples, seconds: n / fmt.sampleRate }
}

export function readWav(path) {
  try {
    return parseWav(fs.readFileSync(path), String(path))
  } catch (e) {
    if (e.code === 'ENOENT') throw new WavError(`${path}: 文件不存在`)
    throw e
  }
}

/** Serialize PCM16 mono. `pcm` is Int16Array; anything else is a caller bug, not a hint. */
export function encodeWav(pcm, sampleRate) {
  const buf = Buffer.alloc(44 + pcm.length * 2)
  buf.write('RIFF', 0, 'latin1')
  buf.writeUInt32LE(36 + pcm.length * 2, 4)
  buf.write('WAVE', 8, 'latin1')
  buf.write('fmt ', 12, 'latin1')
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20) // PCM
  buf.writeUInt16LE(1, 22) // mono
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36, 'latin1')
  buf.writeUInt32LE(pcm.length * 2, 40)
  for (let i = 0; i < pcm.length; i++) buf.writeInt16LE(pcm[i], 44 + i * 2)
  return buf
}

export function writeWav(path, pcm, sampleRate) {
  fs.writeFileSync(path, encodeWav(pcm, sampleRate))
  return pcm.length / sampleRate
}

/** Float (-1..1) -> Int16 with the same truncation numpy's `.astype(np.int16)` did. */
export function floatToInt16(x) {
  const out = new Int16Array(x.length)
  for (let i = 0; i < x.length; i++) {
    const v = Math.trunc(x[i] * 32767)
    // The lower clamp is -32767, not -32768, because that is what donald.py's
    // `np.clip(x * 32767, -32767, 32767)` does. Asymmetric, but the file we compare against
    // was written that way.
    out[i] = v > 32767 ? 32767 : v < -32767 ? -32767 : v
  }
  return out
}

/** numpy's `np.rint`: round half to *even*, so 0.5 -> 0, 1.5 -> 2, -1.5 -> -2. */
export function rintEven(x) {
  const f = Math.floor(x)
  const d = x - f
  if (d > 0.5) return f + 1
  if (d < 0.5) return f
  return f % 2 === 0 ? f : f + 1
}

export function peakOf(x) {
  let m = 0
  for (let i = 0; i < x.length; i++) {
    const a = Math.abs(x[i])
    if (a > m) m = a
  }
  return m
}
