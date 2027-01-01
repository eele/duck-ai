#!/usr/bin/env node
/**
 * The resident synthesis worker -- a port of speak/scripts/tts_daemon.py. One JSON object
 * per line in on stdin, one per finished request on stdout.
 *
 * Why it is a separate process at all: one sentence of 2.3 s audio measured 1063 ms through
 * "start a process, import everything, do one thing, exit" and 160-230 ms here. Almost all
 * of that difference is loading the same engine per sentence.
 *
 * Why it is the *same protocol*: the JS client, `doctor` and the latency harnesses read
 * `seconds`/`ms`/`loaded`/`segments`/`md5`. `segments` in particular answers "did this
 * sentence really use the voice we configured", and a renamed field answers nothing -- so
 * the field names are copied, including the piper-era ones that no longer describe a piper.
 *
 * The voice definition lives in src/speak/dsp.js and src/speak/gain.js. This file owns only
 * the protocol, the backend cache, and the workspace: a request may carry `clean` (an
 * existing dry WAV to run through the DSP only), which is the A/B hook -- "did changing the
 * backend change the duck's voice?" can only be answered by pushing the *same* input through
 * both paths and comparing, and re-synthesis cannot answer it because the service samples,
 * so every call differs.
 */
import readline from 'node:readline'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Backend, TtsError, synth } from './ttsClient.js'
import { donald, DSP_DEFAULTS } from './dsp.js'
import { applyGain } from './gain.js'
import { readWav } from '../audio/wav.js'

const protocol = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`)
const note = (msg) => process.stderr.write(`tts worker: ${msg}\n`)

const url = process.env.DUCK_TTS_URL || ''
const backend = new Backend(url)
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ducktts-'))

/**
 * Request fields that belong to the protocol rather than to the voice. The client spreads its
 * configured knobs into every request alongside `id`/`text`/`out`, so the DSP call has to be
 * given a *selection*, not the whole object -- handing it the whole object was caught at the
 * first live sentence by `dspOptions` refusing the key `id`, which is the unknown-key check
 * earning its keep within seconds of being written.
 *
 * `lang` is here because the piper era had a per-request language and the HTTP service does
 * not: one mixed zh/en model. Dropping it quietly is right; erroring on it would break every
 * caller that still passes it.
 */
const PROTOCOL_FIELDS = new Set(['id', 'cmd', 'text', 'clean', 'out', 'url', 'rate', 'lang', 'dsp', 'warm'])

function dspKnobs(req) {
  const opts = {}
  for (const [k, v] of Object.entries(req)) if (!PROTOCOL_FIELDS.has(k)) opts[k] = v
  return opts
}

async function ensureBackend({ force = false } = {}) {
  const info = await backend.ensure({ force })
  note(`backend ${info.url} model=${info.model} ${info.sampleRate}Hz max_chars=${info.maxChars}`)
  return info
}

/** @returns {{seconds:number, segments: Array<[string,string]>, md5:string}} */
async function speak(req) {
  const out = req.out
  if (!out) throw new TtsError('请求里没有 out')
  let segments = []
  let seconds = 0
  const cleanPath = req.clean ? String(req.clean) : ''
  if (cleanPath) {
    const w = readWav(cleanPath)
    seconds = w.seconds
    segments = [['clean', cleanPath.split(/[\\/]+/).pop().replace(/\s+/g, '').slice(0, 12)]]
    if (req.dsp !== false) {
      const tune = path.join(work, `${path.basename(out, '.wav')}.tune.wav`)
      donald(cleanPath, tune, dspKnobs(req))
      applyGain(tune, out, { peak: req.peak ?? DSP_DEFAULTS.peak })
    } else {
      fs.copyFileSync(cleanPath, out)
    }
  } else {
    const text = String(req.text ?? '').trim()
    if (!text) throw new TtsError('没有可合成的内容')
    await ensureBackend()
    segments = [[`http:${backend.model}`, text.replace(/\s+/g, '').slice(0, 12)]]
    const clean = path.join(work, `clean_${req.id ?? 0}.wav`)
    seconds = await synth(text, clean, {
      url: req.url || backend.url,
      rate: Number(req.rate) || 1,
      maxChars: backend.maxChars,
    })
    if (req.dsp !== false) {
      const tune = path.join(work, `${path.basename(out, '.wav')}.tune.wav`)
      donald(clean, tune, dspKnobs(req))
      applyGain(tune, out, { peak: req.peak ?? DSP_DEFAULTS.peak })
    } else {
      fs.renameSync(clean, out)
    }
  }
  const md5 = createHash('md5').update(fs.readFileSync(out)).digest('hex')
  return { seconds, segments, md5 }
}

async function handle(line) {
  const t0 = Date.now()
  let req = {}
  try {
    req = JSON.parse(line)
    if (req.cmd === 'ping') {
      protocol({
        id: req.id ?? null,
        ok: true,
        node: process.version,
        backend: 'http',
        url: backend.url,
        model: backend.model,
        loaded: backend.checkedAt ? 1 : 0,
        max_chars: backend.maxChars,
        dsp: DSP_DEFAULTS,
      })
      return
    }
    const r = await speak(req)
    protocol({
      id: req.id ?? null,
      ok: true,
      seconds: Math.round(r.seconds * 1000) / 1000,
      ms: Date.now() - t0,
      loaded: 1,
      backend: 'http',
      segments: r.segments,
      md5: r.md5,
      out: req.out,
    })
  } catch (e) {
    // A failed request means the service may have gone away; re-probe so the next request
    // sees a recovered backend, and so `err` says what the service actually said.
    if (e instanceof TtsError) backend.invalidate()
    protocol({ id: req?.id ?? null, ok: false, err: String(e?.message ?? e).slice(0, 400), ms: Date.now() - t0 })
  }
}

async function main() {
  process.chdir(work)
  let readyOk = true
  let info = { url, error: '' }
  try {
    info = await ensureBackend({ force: true })
  } catch (e) {
    readyOk = false
    info = { url, error: String(e?.message ?? e).slice(0, 200) }
  }
  // Start anyway on a failed probe: each request reports its own failure, and a worker that
  // refuses to come up because the service was restarting one second too early would leave
  // the duck mute for the rest of the session.
  protocol({
    ok: readyOk,
    event: 'ready',
    node: process.version,
    cwd: process.cwd(),
    backend: 'http',
    url: info.url,
    model: info.model,
    sample_rate: info.sampleRate,
    max_chars: info.maxChars,
    dsp: DSP_DEFAULTS,
    ...(info.error ? { error: info.error } : {}),
  })
  const rl = readline.createInterface({ input: process.stdin, terminal: false })
  // Requests are handled one at a time, in order: the client correlates by id and the whole
  // point of the worker is that nothing races over the temp workspace.
  for await (const line of rl) {
    const t = line.trim()
    if (!t) continue
    await handle(t)
  }
  fs.rmSync(work, { recursive: true, force: true })
}

main().catch((e) => {
  note(`fatal ${e?.stack ?? e}`)
  process.exit(1)
})
