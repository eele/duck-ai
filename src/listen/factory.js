/**
 * Which recogniser answers a turn, chosen by config.
 *
 * Both backends expose the same surface -- start/feed/ready/stats/stop and onFinal --
 * so `VoiceLoop` and the replay path do not know which one they are talking to. The
 * differences that cannot be hidden (no partial results from an HTTP one-shot endpoint)
 * are logged at startup instead of leaking into the loop as special cases.
 */
import { AsrWorker, findAsrScript } from './asr.js'
import { HttpAsr } from './asrHttp.js'
import { VadWorker, findVadScript } from './vadWorker.js'

/**
 * @param {{cfg: object, log?: object, onFinal?: Function, pkgDir?: string, vad?: object,
 *   fetchFn?: Function}} opts
 * @returns {AsrWorker|HttpAsr}
 */
export function makeAsr({ cfg, log, onFinal, pkgDir, vad, fetchFn } = {}) {
  const v = cfg.values ?? cfg
  const dir = pkgDir ?? v['transport.pkgDir'] ?? ''
  const backend = String(v['asr.backend'] ?? 'local')
  if (backend !== 'http') {
    const script = findAsrScript(dir).script
    return new AsrWorker({
      script,
      python: v['asr.python'],
      lang: v['asr.lang'],
      chunkMs: v['asr.chunkMs'],
      frameMs: v['asr.frameMs'],
      latencyMs: v['asr.latencyMs'],
      minSilence: v['asr.minSilence'],
      maxSpeech: v['asr.maxSpeech'],
      refine: v['asr.refine'],
      extraArgs: v['asr.extraArgs'],
      log,
      onFinal,
    })
  }
  const vadScript = vad?.script ?? findVadScript(dir).script
  if (!vadScript) throw new Error(`asr.backend=http but vad_worker.py was not found (set DUCK_PKG_DIR); the HTTP service cannot be told where a sentence ends`)
  const vadWorker = vad?.feed ? vad : new VadWorker({
    script: vadScript,
    python: v['asr.python'],
    log,
    threshold: v['vad.threshold'],
    minSilence: v['asr.minSilence'],
    minSpeech: v['vad.minSpeech'],
    maxSpeech: v['asr.maxSpeech'],
    frameMs: v['vad.frameMs'],
  })
  return new HttpAsr({
    vad: vadWorker,
    url: v['asr.api.url'],
    language: v['asr.api.language'],
    log,
    onFinal,
    prerollMs: v['asr.api.prerollMs'],
    tailMs: v['asr.api.tailMs'],
    mergeMs: v['asr.api.mergeMs'],
    maxSeconds: v['asr.api.maxSeconds'],
    keepSeconds: v['asr.api.keepSeconds'],
    timeoutMs: v['asr.api.timeoutMs'],
    fetchFn,
  })
}
