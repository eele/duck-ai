import { parseWav } from '../audio/wav.js'

/**
 * Synthesis over HTTP -- a port of speak/scripts/http_tts.py. One mixed zh/en model
 * behind `tts.url` (an installation fact, so not written here), no voice selection.
 *
 * The one thing here that is a contract and not a preference:
 *
 * **`speed` is the reciprocal of `rate`.** Everything upstream in this project (the
 * `tts.rate` config key, the JS request field, the old piper `length_scale`, `--rate`) means
 * "larger = slower". The service means "larger = faster". Get it backwards and nothing
 * errors: the duck simply talks at the wrong tempo, and the report is "the duck suddenly
 * talks fast" with the model blamed. `rateToSpeed()` is the only place allowed to convert,
 * and test/tts.test.js asserts the *direction* with numbers.
 *
 * `split=0` is also deliberate: the caller owns segmentation. The LLM stream is already cut
 * into sentences and the board plays one file per sentence; letting the service split again
 * inserts its own silence and moves the seam timing that the DSP's keep-gaps step was tuned
 * against.
 *
 * `max_chars` and `sample_rate` come from `/health` rather than being hardcoded: a guessed
 * limit either truncates sentences for no reason or 400s on real ones, and a sample-rate
 * change downstream is a file whose duration is subtly wrong, not an error message.
 */
export const MAX_CHARS_FALLBACK = 2000
const HEALTH_TTL_MS = 300_000

export class TtsError extends Error {}

/** length_scale (>1 slower) -> speed (>1 faster). */
export function rateToSpeed(rate) {
  const r = Number(rate) || 1
  if (!(r > 0)) throw new TtsError(`rate 必须为正数: ${rate}`)
  return Math.round((1 / r) * 1000) / 1000
}

const base = (url) => String(url ?? '').replace(/\/+$/, '')

async function withTimeout(url, init, seconds, what) {
  const ac = new AbortController()
  const t = setTimeout(() => ac.abort(), Math.max(1, seconds) * 1000)
  try {
    return await fetch(url, { ...init, signal: ac.signal })
  } catch (e) {
    const why = e?.name === 'AbortError' ? `超时 ${seconds}s` : `${e?.name ?? 'Error'}: ${e?.message ?? e}`
    throw new TtsError(`${what} ${url}: ${why}`)
  } finally {
    clearTimeout(t)
  }
}

export async function health(url, timeout = 5) {
  const r = await withTimeout(`${base(url)}/health`, { method: 'GET' }, timeout, 'TTS 服务不可达')
  if (!r.ok) throw new TtsError(`TTS 服务 /health 返回 HTTP ${r.status}`)
  let info
  try {
    info = await r.json()
  } catch (e) {
    throw new TtsError(`TTS 服务 /health 不是 JSON: ${e.message}`)
  }
  return { sample_rate: 0, ...info }
}

/**
 * One string -> one WAV file. Returns the audio duration in seconds.
 * @returns {Promise<number>}
 */
export async function synth(text, outPath, { url, rate = 1, speed = null, split = 0, timeout = 8, maxChars = MAX_CHARS_FALLBACK } = {}) {
  const t = String(text ?? '').trim()
  if (!t) throw new TtsError('没有可合成的文本')
  if (t.length > maxChars) {
    // Truncating here would speak a different sentence than the model wrote. Refusing is
    // honest and the caller can split.
    throw new TtsError(`文本 ${t.length} 字超过服务上限 ${maxChars}，请分段`)
  }
  const body = new URLSearchParams({
    text: t,
    speed: (speed ?? rateToSpeed(rate)).toFixed(3),
    split: String(Math.trunc(split)),
    normalize: '0',
    format: 'wav',
  })
  const r = await withTimeout(
    `${base(url)}/tts`,
    { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body },
    timeout,
    `TTS 请求失败 (${t.length} 字)`,
  )
  if (!r.ok) {
    const detail = (await r.text().catch(() => '')).slice(0, 200)
    throw new TtsError(`TTS 服务返回 HTTP ${r.status}: ${detail}`)
  }
  const raw = Buffer.from(await r.arrayBuffer())
  const ctype = r.headers.get('content-type') ?? ''
  if (!raw.subarray(0, 4).equals(Buffer.from('RIFF')) || !ctype.toLowerCase().includes('wav')) {
    throw new TtsError(`TTS 返回的不是 WAV (content-type=${JSON.stringify(ctype)}, ${raw.length} 字节)`)
  }
  if (raw.length <= 44) throw new TtsError(`TTS 返回空音频 (${raw.length} 字节)`)
  let w
  try {
    w = parseWav(raw, 'TTS 响应')
  } catch (e) {
    throw new TtsError(`TTS 返回的 WAV 无法解析: ${e.message}`)
  }
  if (w.pcm.length < 100) throw new TtsError('TTS 返回的 WAV 里没有音频')
  const fs = await import('node:fs')
  fs.writeFileSync(outPath, raw)
  return w.seconds
}

/**
 * The cached backend view the resident worker keeps: /health is re-read at most every five
 * minutes, at start-up and after any failure, so a service that came back is picked up
 * without restarting the worker.
 */
export class Backend {
  constructor(url) {
    this.url = url
    this.maxChars = MAX_CHARS_FALLBACK
    this.sampleRate = 0
    this.model = '?'
    this.provider = '?'
    this.checkedAt = 0
  }

  async ensure({ force = false, timeout = 5 } = {}) {
    if (!force && Date.now() - this.checkedAt < HEALTH_TTL_MS) return this
    const info = await health(this.url, timeout)
    this.maxChars = Number(info.max_chars) || this.maxChars
    this.sampleRate = Number(info.sample_rate) || 0
    this.model = String(info.model_dir ?? '?').split(/[\\/]+/).filter(Boolean).pop() || '?'
    this.provider = info.provider ?? '?'
    this.checkedAt = Date.now()
    return this
  }

  invalidate() {
    this.checkedAt = 0
  }
}
