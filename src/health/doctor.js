/**
 * `duck-ai doctor` -- eight read-only checks, in the order the plan fixed them.
 *
 * Nothing here writes to the board. In this build the server has no automated
 * restart (decision D7: the operator starts it by hand), so doctor is also the
 * single place to answer "is the venv / the model / the board still there after
 * a sandbox restart". That makes it more important than a usual health check,
 * which is why it is console-only and prints why each item failed.
 */
import path from 'node:path'
import { detectMic } from '../audio/mic.js'
import { findBtEnsureScript } from '../audio/headset.js'
import { findAsrHelper, findAsrScript } from '../listen/asr.js'
import { findVadScript } from '../listen/vadWorker.js'
import { rubberbandVersion } from '../speak/dsp.js'
import { findWorker } from '../speak/ttsDaemon.js'
import { ARROW } from '../log.js'

const OK = 'ok'
const WARN = 'warn'
const FAIL = 'fail'

/**
 * @param {import('../transport/pool.js').Board} board
 * @param {import('../camera/capture.js').Camera} camera
 * @param {{values: Record<string, any>}} cfg
 * @param {import('../log.js').Logger} log
 */
export async function runDoctor(board, camera, cfg, log) {
  const results = []
  const v = cfg.values
  const push = (name, status, note, extra = {}) => {
    results.push({ name, status, note, ...extra })
    log.log(status === OK ? 'info' : status === WARN ? 'warn' : 'error', `doctor.${name}`, { status, note, ...extra })
  }

  // 1. board reachability
  const t0 = Date.now()
  const probe = await board.exec('echo __DUCK_OK__', { label: 'doctor.probe', timeoutMs: 10_000 })
  const reachable = probe.text.includes('__DUCK_OK__')
  push('board.ssh', reachable ? OK : FAIL, reachable ? `round trip ${probe.ms}ms` : probe.text.slice(0, 80) || 'ssh failed')
  if (!reachable) {
    push('board.mic', WARN, 'skipped: board unreachable')
    push('audio.keepalive', WARN, 'skipped')
    push('audio.sink', WARN, 'skipped')
    push('llm.endpoint', WARN, 'skipped')
    push('workers', WARN, 'skipped')
    push('servo.state', WARN, 'skipped')
    push('camera.path', WARN, 'skipped')
    return summarize(results)
  }

  // mux warm-up happens as a side effect of the check above; report the config.
  push('transport.mux', v['transport.mux'] ? OK : WARN, `mux=${v['transport.mux'] ? 'on' : 'off'} ttl=${v['transport.cmTtl']}s`)

  // 2. microphone: headset first, onboard fallback (F4)
  const mic = await detectMic(board)
  push(
    'board.mic',
    mic.mic === 'airpods' ? OK : mic.mic === 'onboard' ? WARN : FAIL,
    mic.note,
    { mic: mic.mic, bluez: mic.bluez || '-', onboard: mic.onboard || '-' },
  )

  // Whether `start airpods` can pull the headset back itself when the probe comes up empty.
  // A missing script is not fatal -- an already-connected headset still works -- but then a
  // dropped link means opening a shell and finding the script by hand, and learning that at
  // the moment you need it is exactly what doctor is for.
  const bt = findBtEnsureScript(v['transport.pkgDir'], String(v['listen.btScript'] || ''))
  push(
    'mic.bt_ensure',
    v['listen.btEnsure'] === false ? WARN : bt.script ? OK : WARN,
    v['listen.btEnsure'] === false
      ? '自动重连已关闭（listen.btEnsure=false）'
      : bt.script || `未找到 bt_ensure.sh${bt.override ? `（指定路径 ${bt.override} 不存在）` : ''}`,
    bt.script || v['listen.btEnsure'] === false
      ? undefined
      : { hint: '耳机掉线时 start 不会自动重连：设 DUCK_PKG_DIR（或 DUCK_BT_ENSURE_SCRIPT 直指脚本）' },
  )

  // 3. SCO keepalive: without it the headset upstream goes silent after 2-3s.
  // The bracket trick stops pgrep from matching the remote `bash -c` command line
  // that contains this very pattern -- without it this check always said "running"
  // even with nothing running, which is the worst possible kind of pass.
  const ka = await board.exec(
    "pgrep -af '[b]t_keepalive' | head -2; test -f /tmp/duck_bt_keep.pid && echo PIDFILE_PRESENT",
    { label: 'doctor.keepalive' },
  )
  const kaOn = /bt_keepalive|PIDFILE_PRESENT/.test(ka.text)
  // "not running" and "cannot be started" are different problems: the first is fixed by
  // `start airpods` (which pushes the script and starts it), the second needs a package path.
  const kaLocal = kaOn ? { script: 'x' } : findAsrHelper(String(v['asr.keepalivePath'] || '/tmp/bt_keepalive.sh').split('/').pop(), v['transport.pkgDir'])
  push(
    'audio.keepalive',
    kaOn ? OK : kaLocal.script ? WARN : FAIL,
    kaOn
      ? 'running'
      : kaLocal.script
        ? `未运行，但板上也没有脚本且包里有副本 -> start 会自动推送并启动（${kaLocal.script}）`
        : 'not running and bt_keepalive.sh is not in the package (headset mic will deliver zeros)',
    kaOn || kaLocal.script ? undefined : { hint: '设 DUCK_PKG_DIR 或 DUCK_KEEPALIVE_SCRIPT' },
  )

  // 4. playback sink: the node id changes across wireplumber restarts, so we read
  //    it instead of hard-coding it (B12: it was 36 this boot).
  const RTD = 'export XDG_RUNTIME_DIR=/run/user/1000; '
  // The default sink is marked with '*' in wpctl's Sinks block. Its id changes
  // after every wireplumber restart (36 on this boot), which is exactly why the
  // playback path reads it instead of hard-coding it (finding B12).
  const sink = await board.exec(
    RTD + `wpctl status 2>&1 | awk '/Sinks:/{f=1;next} /Sink endpoints:/{f=0} f' | head -4`,
    { label: 'doctor.sink' },
  )
  const sinkId = /\*\s+(\d+)/.exec(sink.text.replace(/\r/g, ''))?.[1] ?? ''
  push('audio.sink', sinkId ? OK : FAIL, `default_sink_node=${sinkId || 'none'} :: ${sink.text.replace(/\s+/g, ' ').trim().slice(0, 90)}`)

  // 5. LLM endpoint
  let llm = { status: WARN, note: '' }
  try {
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), 4000)
    const res = await fetch(String(v['llm.base']).replace(/\/$/, '') + '/models', { signal: ctl.signal })
    clearTimeout(timer)
    llm = res.ok
      ? { status: OK, note: `HTTP ${res.status}` }
      : { status: WARN, note: `HTTP ${res.status}` }
  } catch (e) {
    llm = { status: FAIL, note: `unreachable: ${e.name}` }
  }
  push('llm.endpoint', llm.status, `${llm.note} model=${v['llm.model']} reasoning=${v['llm.reasoning']}`)

  // 6. resident workers. The two resident helpers are files in the checkout, not services
  // to poll: what an operator can act on is whether they are there and whether the
  // config will use them. A hardcoded WARN that outlives the milestone it describes
  // trains everyone to ignore the line -- this one said "not built yet (M1/M2)" long
  // after both workers were built and running.
  const pkgDir = v['transport.pkgDir'] || process.env.DUCK_PKG_DIR || ''
  let asrPath = null
  let ttsPath = null
  try { asrPath = findAsrScript(pkgDir).script } catch { /* missing */ }
  try { ttsPath = findWorker(String(v['tts.worker'] || '')).worker } catch { /* missing */ }
  push(
    'workers',
    asrPath && ttsPath ? OK : WARN,
    `asr=${asrPath ? path.basename(asrPath) : 'missing'} tts=${ttsPath ? path.basename(ttsPath) : 'missing'} `
    + `resident_tts=${v['tts.resident']} pkgDir=${pkgDir || 'unset (set DUCK_PKG_DIR)'}`,
  )

  // 6a. the pitch shifter. Since the voice moved in-process, every sentence calls the
  // rubberband binary; there is no synthesis fallback (D12), so a missing binary means a mute
  // duck and the first symptom would be silence mid-conversation rather than a diagnosis.
  const rb = rubberbandVersion(String(v['tts.rubberband'] || 'rubberband'))
  push(
    'dsp.rubberband',
    rb ? OK : FAIL,
    rb ? `${rb.path} ${rb.version.slice(0, 40)}` : 'rubberband 不可执行：唐老鸭变声会整句失败（没有本地合成兜底）',
  )

  // 6b. which recogniser answers, and whether it is reachable. The default backend is
  // a network service, so the failure an operator actually hits is "the duck stopped
  // answering" with nothing in the board's log. One GET on /health says which side died.
  const vadName = (() => {
    try { return findVadScript(pkgDir).script ? path.basename(findVadScript(pkgDir).script) : 'missing' } catch { return 'missing' }
  })()
  if (v['asr.backend'] === 'http') {
    let note = 'unreachable'
    let status = FAIL
    try {
      const ctl = new AbortController()
      const timer = setTimeout(() => ctl.abort(), 4000)
      const res = await fetch(String(v['asr.api.url']).replace(/\/transcribe.*$/, '') + '/health', { signal: ctl.signal })
      clearTimeout(timer)
      const j = res.ok ? JSON.parse(await res.text()) : {}
      status = j?.model_loaded ? OK : WARN
      note = `model_loaded=${j?.model_loaded ?? '?'} devices=${JSON.stringify(j?.cuda_devices ?? [])} language=${v['asr.api.language']}`
    } catch (e) {
      note = `probe failed: ${String(e?.message ?? e).slice(0, 70)}`
    }
    push('asr.backend', status, `http ${v['asr.api.url']} :: ${note} :: vad=${vadName} margin=${v['asr.api.prerollMs']}/${v['asr.api.tailMs']}ms barge_in=off(partial 停词需 asr.backend=local)`)
  } else {
    push('asr.backend', OK, `local (asr_live.py 双引擎) :: vad=${vadName}`)
  }

  // 6c. speech backend. There is deliberately no local engine behind this one, so an
  // unreachable service is not a degraded voice, it is a mute duck: FAIL, not WARN.
  // Probing /health (not /tts) because a health check costs nothing and a synthesis probe
  // would speak a sentence into nobody's ears.
  if (v['tts.mode'] === 'board') {
    const ctl = AbortSignal.timeout(Math.round(Number(v['tts.httpTimeout'] ?? 10) * 1000))
    let status = FAIL
    let note = ''
    try {
      const res = await fetch(String(v['tts.url']).replace(/\/$/, '') + '/health', { signal: ctl })
      const j = await res.json().catch(() => ({}))
      status = res.ok && Number(j.sample_rate) > 0 ? OK : FAIL
      note = `${j.model_file || j.model_dir || '?'} ${j.sample_rate}Hz ${j.provider || '?'} `
        + `max_chars=${j.max_chars ?? '?'} threads=${j.threads ?? '?'}`
      if (!res.ok || !j.sample_rate) note = `异常响应 ${res.status}: ${JSON.stringify(j).slice(0, 80)}`
    } catch (e) {
      note = `不可达 (${e.name === 'TimeoutError' ? '超时' : e.message}) -- 没有本地兑底，句子会全部失败`
    }
    push(
      'speak.backend',
      status,
      `http ${v['tts.url']} :: ${note} :: 唐老鸭本地 DSP semitones=${v['tts.semitones']} `
      + `vibrato=${v['tts.vibrato']} rasp=${v['tts.rasp']} boost=${v['tts.boostDb']}dB`,
    )
  }

  // 7. servo state, reported only. Servo stays unpowered until the user says the
  //    battery swap happened (decision D10).
  const servo = await board.exec('robotctl system info 2>&1 | head -3', { label: 'doctor.servo' })
  push(
    'servo.state',
    v['servo.enabled'] ? WARN : OK,
    `servo.enabled=${v['servo.enabled'] ? '1 (movements allowed!)' : '0'} :: ${servo.text.replace(/\s+/g, ' ').slice(0, 90)}`,
  )

  // 8. camera path. A failure here is not fatal: the duck reports honestly that
  //    its eyes are not connected instead of inventing a description.
  const cam = await camera.health()
  push('camera.path', cam.ok ? OK : WARN, `${cam.backend}: ${cam.summary}`, cam.fields ?? {})

  return summarize(results)
}

function summarize(results) {
  const fails = results.filter((r) => r.status === FAIL)
  const warns = results.filter((r) => r.status === WARN)
  return { results, ok: fails.length === 0, fails: fails.length, warns: warns.length }
}
