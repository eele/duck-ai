/**
 * Replay a recording through the listening path.
 *
 * Why this exists: proving that a heard sentence reaches the LLM and comes back out
 * of the speaker normally requires a person talking into an earbud at the right
 * moment, and a VAD that decides when the sentence ended. That is not a test, it is
 * a lottery. Replaying a known-good recording exercises everything except the
 * microphone itself, in real time, every run, with the same code.
 *
 * Pacing matters. asr_live.py's VAD advances on audio, not on wall clock, so feeding
 * a whole file at once means the trailing silence arrives before the speech is
 * finished being judged and no utterance ever closes. Feed it at recording speed.
 */
import fs from 'node:fs'

/** Minimal RIFF reader: only PCM s16le, which is all the duck's own tools produce. */
export function readWav(path) {
  const buf = fs.readFileSync(path)
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('not a RIFF/WAVE file: ' + path)
  }
  let off = 12
  let fmt = null
  let dataOff = -1
  let dataSize = 0
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4)
    const size = buf.readUInt32LE(off + 4)
    if (id === 'fmt ') fmt = { format: buf.readUInt16LE(off + 8), channels: buf.readUInt16LE(off + 10), rate: buf.readUInt32LE(off + 12) }
    if (id === 'data') {
      dataOff = off + 8
      dataSize = size
    }
    off += 8 + size + (size % 2)
  }
  if (!fmt || dataOff < 0) throw new Error('no fmt/data chunk: ' + path)
  if (fmt.format !== 1) throw new Error(`only PCM s16 supported, got format=${fmt.format} in ${path}`)
  return { pcm: buf.subarray(dataOff, dataOff + Math.min(dataSize, buf.length - dataOff)), ...fmt }
}

/**
 * Feed a wav into an AsrWorker at recording speed.
 * @param {{feed:(b:Buffer)=>boolean}} worker
 * @param {string} path
 * @param {{chunkBytes?: number, realtime?: boolean, sleep?: (ms:number)=>Promise<void>}} opts
 */
export async function replayWav(worker, path, { chunkBytes = 1920, realtime = true, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const { pcm, rate, channels } = readWav(path)
  if (channels !== 1) throw new Error(`the ASR worker wants mono, ${path} has ${channels} channels`)
  // 16 kHz is what both engines are configured for; anything else needs resampling,
  // which this does not do, so say so instead of quietly recognising nonsense.
  if (rate !== 16000) throw new Error(`only 16000 Hz supported, ${path} is ${rate} Hz`)
  const perChunkMs = (chunkBytes / 2 / rate) * 1000
  let sent = 0
  for (let i = 0; i < pcm.length; i += chunkBytes) {
    const chunk = pcm.subarray(i, i + chunkBytes)
    worker.feed(chunk)
    sent += chunk.length
    if (realtime) await sleep(perChunkMs)
  }
  return { bytes: sent, seconds: sent / 2 / rate }
}
