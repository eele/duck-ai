/**
 * The recogniser, from config.
 *
 * There is one backend. `makeAsr` used to choose between a local two-engine pipeline (a
 * python child process holding 1.4 GB of models) and the HTTP service, and the loop was
 * written so it did not have to know which one it got. That generality cost two things: a
 * second full implementation of recognition, and a per-backend capability flag
 * (`asr.partials`) whose only consumer decided whether barge-in could work. Both are gone.
 *
 * What remains is the part that was never backend-specific: the VAD worker that tells the
 * HTTP service where a sentence began and ended. It stays a separate process because the
 * service is stateless per request -- nobody on the other side of that call knows anything
 * about time.
 */
import { HttpAsr } from './asrHttp.js'
import { VadWorker, findVadWorker } from './vadWorker.js'

/**
 * @param {{cfg: object, log?: object, onFinal?: Function, vad?: object, fetchFn?: Function}} opts
 * @returns {HttpAsr}
 */
export function makeAsr({ cfg, log, onFinal, vad, fetchFn } = {}) {
  const v = cfg.values ?? cfg
  const vadWorkerPath = vad?.worker ?? findVadWorker().worker
  if (!vadWorkerPath) throw new Error('vad.worker.mjs was not found next to src/listen/; the HTTP service cannot be told where a sentence ends')
  const vadWorker = vad?.feed ? vad : new VadWorker({
    worker: vadWorkerPath,
    node: String(v['asr.node'] || process.execPath),
    modelDir: v['asr.modelDir'],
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
