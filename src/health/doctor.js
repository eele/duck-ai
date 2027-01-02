/**
 * `duck-ai doctor` -- fifteen read-only checks, in the order the plan fixed them.
 *
 * Nothing here writes to the board. In this build the server has no automated
 * restart (decision D7: the operator starts it by hand), so doctor is also the
 * single place to answer "is the venv / the model / the board still there after
 * a sandbox restart". That makes it more important than a usual health check,
 * which is why it is console-only and prints why each item failed.
 *
 * Rows 14-15 are the body (src/robot/): the robotd tunnel and one ToF frame. Both are
 * read-only and need no servo power. The header used to say "eight" while README said
 * "thirteen" and the code pushed thirteen: the count is now one number in all three places.
 */
import path from 'node:path'
import fs from 'node:fs'
import crypto from 'node:crypto'
import { detectMic } from '../audio/mic.js'
import { findBtEnsureScript } from '../audio/headset.js'
import { findScript } from '../transport/scripts.js'
import { findVadWorker, defaultModelDir, vadModelPresent } from '../listen/vadWorker.js'
import { rubberbandVersion } from '../speak/dsp.js'
import { findWorker, dspRequestFor } from '../speak/ttsDaemon.js'
import { cueIds, defaultCueDir, readCueManifest } from '../speak/cues.js'
import { ARROW } from '../log.js'

const OK = 'ok'
const WARN = 'warn'
const FAIL = 'fail'

/**
 * @param {import('../transport/pool.js').Board} board
 * @param {import('../camera/capture.js').Camera} camera
 * @param {{values: Record<string, any>}} cfg
 * @param {import('../log.js').Logger} log
 * @param {import('../robot/robot.js').Robot} [robot]  when given, the body rows run too
 */
export async function runDoctor(board, camera, cfg, log, robot) {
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
    if (robot) { push('robotd.tunnel', WARN, 'skipped: board unreachable'); push('tof.frame', WARN, 'skipped: board unreachable') }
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
  const bt = findBtEnsureScript('', String(v['listen.btScript'] || ''))
  push(
    'mic.bt_ensure',
    v['listen.btEnsure'] === false ? WARN : bt.script ? OK : WARN,
    v['listen.btEnsure'] === false
      // Not "off is broken": say what is off and what still works, because the operator who
      // never enabled it must not read this row as a regression. The router still switches on
      // its own; nothing here will ever *connect* an earbud that is switched off.
      ? '启动阶段不自动连接（listen.btEnsure=false，默认）：耳机出现时 mic router 会自动切过去，但没有任何东西会去 connect 一只关着的耳机；要启动就连 → DUCK_BT_ENSURE=1'
      : bt.script || `未找到 bt_ensure.sh${bt.override ? `（指定路径 ${bt.override} 不存在）` : ''}`,
    bt.script || v['listen.btEnsure'] === false
      ? undefined
      : { hint: 'start will not reconnect a dropped headset: bt_ensure.sh is missing from scripts/ (or point listen.btScript / DUCK_BT_ENSURE_SCRIPT at a copy)' },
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
  const kaLocal = kaOn ? { script: 'x' } : findScript(String(v['asr.keepalivePath'] || '/tmp/bt_keepalive.sh').split('/').pop())
  push(
    'audio.keepalive',
    kaOn ? OK : kaLocal.script ? WARN : FAIL,
    kaOn
      ? 'running'
      : kaLocal.script
        ? `未运行，但板上也没有脚本且包里有副本 -> start 会自动推送并启动（${kaLocal.script}）`
        : 'not running and bt_keepalive.sh is not in scripts/ (the headset mic will deliver zeros)',
    kaOn || kaLocal.script ? undefined : { hint: 'bt_keepalive.sh belongs in scripts/ (or set asr.keepaliveScript / DUCK_KEEPALIVE_SCRIPT)' },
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

  // 4b. The two Bluetooth prompts: local files only, no service touched.
  //
  // They are checked here because they fail in the one moment nobody is watching: the headset
  // link dropping during a conversation, when the duck either says nothing or repeats a line
  // recorded under a voice the duck no longer has. Neither is a runtime error, so nothing else
  // would ever mention it.
  //
  // The voice lag is reported and not fixed. A baked clip is a snapshot of the config at bake
  // time, so after a voice change the prompts keep the old voice until somebody re-bakes; and a
  // health check that synthesised to repair it would make `doctor` depend on the very service it
  // exists to test.
  const cueDir = defaultCueDir()
  const cueManifest = await readCueManifest(cueDir)
  const baked = cueManifest?.cues || {}
  const missing = []
  const stale = []
  for (const id of cueIds()) {
    const file = path.join(cueDir, `${id}.wav`)
    if (!fs.existsSync(file)) {
      missing.push(id)
      continue
    }
    const want = baked[id]?.md5 || ''
    const have = crypto.createHash('md5').update(fs.readFileSync(file)).digest('hex')
    if (want && want !== have) stale.push(`${id}(md5≠manifest)`)
  }
  const live = dspRequestFor(v)
  const drift = []
  if (cueManifest?.request) {
    for (const [k, val] of Object.entries(live)) {
      if (k === 'url') continue // which service answers is not part of the voice
      if (cueManifest.request[k] !== val) drift.push(`${k}=${cueManifest.request[k]}→${val}`)
    }
  }
  const cuesOn = v['speak.btCues'] !== false && v['speak.btCues'] !== 'false'
  push(
    'speak.bt_cues',
    !cuesOn
      ? WARN
      : missing.length || stale.length
        ? FAIL
        : drift.length
          ? WARN
          : OK,
    !cuesOn
      ? '提示音已关闭（speak.btCues=false）：蓝牙断开/连上不会出声，事件本身仍会报在控制台'
      : !cueManifest
        ? `缺 assets/cues/manifest.json：文件在，但无法确认音色、时长与文本是否对应 → node tools/bake_cues.mjs`
        : missing.length
          ? `缺提示音 ${missing.join(', ')} → node tools/bake_cues.mjs`
          : stale.length
            ? `磁盘上的 wav 与 manifest 不一致 ${stale.join(', ')}（手改过文件？重烤以对齐）`
            : drift.length
              ? `音色已改但提示音未重烤：${drift.join(' ')}（现用 ${cueIds().map((i) => baked[i]?.dur).join('/')}s 的旧声）→ node tools/bake_cues.mjs`
              : `${cueIds().length} 条已烤：${cueIds().map((i) => `${baked[i]?.file}=${baked[i]?.dur}s`).join(' ')}，音色跟随配置`,
    { enabled: cuesOn, dir: cueDir },
  )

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
  // Both resident helpers are node files inside this repo: synthesis (the voice) and VAD (when
  // a sentence ended). There is no recogniser worker to report any more -- recognition is an
  // HTTP call, and its health is the `asr.api` line, not a file on disk.
  let vadPath = null
  let ttsPath = null
  try { vadPath = findVadWorker().worker } catch { /* missing */ }
  try { ttsPath = findWorker(String(v['tts.worker'] || '')).worker } catch { /* missing */ }
  push(
    'workers',
    vadPath && ttsPath ? OK : WARN,
    `vad=${vadPath ? path.basename(vadPath) : 'missing'} tts=${ttsPath ? path.basename(ttsPath) : 'missing'} `
    + `resident_tts=${v['tts.resident']} asr=${v['asr.api.url'] ? 'http' : 'NO URL'}`,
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
  // The VAD is not decoration for this row: a healthy service and no sentence detector is a
  // duck that hears a continuous hum and answers nothing, and the service's own /health cannot
  // know that. So the model's presence is folded into this row's status, and the directory it
  // was looked for in is printed -- "missing" without a path is the kind of warning that gets
  // read as a mystery instead of fixed.
  const vadFound = findVadWorker()
  const vadDir = String(v['asr.modelDir'] || defaultModelDir())
  const vadModelOk = vadModelPresent(vadDir)
  const vadName = `${vadFound.worker ? path.basename(vadFound.worker) : 'worker-missing'}${
    vadModelOk ? '' : ` vad-model-MISSING under ${vadDir}`}`
  {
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
    // Either half dead means the duck cannot hear, so either half makes this row fail.
    if (!vadFound.worker || !vadModelOk) status = FAIL
    push('asr.http', status, `${v['asr.api.url']} :: ${note} :: vad=${vadName} margin=${v['asr.api.prerollMs']}/${v['asr.api.tailMs']}ms`)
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

  // 14. robotd channel: the ssh -L tunnel to /run/robotd.sock, a subscribe, one health.
  //     Read-only; works with motion off. Motion being on is reported, not judged: the
  //     operator turned it on.
  // 15. one ToF frame through the board's tofd. Also read-only; its absence is a WARN (the
  //     duck can still walk and talk, it just cannot feel the room).
  if (robot) {
    const t0b = Date.now()
    const sense = await robot.sense().then((s) => ({ ok: true, s })).catch((e) => ({ ok: false, e: String(e?.message ?? e) }))
    if (sense.ok) {
      const b = sense.s.battery
      push('robotd.tunnel', OK, `tunnel ${robot.link?.ms ?? '?'}ms, sense ${Date.now() - t0b}ms, ${robot.rpc?.stats.states ?? '?'} state pushes, battery ${b?.ok ? `${b.volts}V` : 'unreadable'}, motion=${robot.motionEnabled ? 'ON' : 'off'}`)
    } else {
      push('robotd.tunnel', FAIL, sense.e.slice(0, 120))
    }
    const tof = sense.ok ? sense.s.tof : null
    push('tof.frame', tof?.ok ? OK : WARN, tof?.ok ? `8x8 centre ${tof.center_mm}mm min ${tof.min_mm}mm, ${tof.valid}/64 valid, ${tof.fps ?? '?'} fps` : `no frame: ${tof?.reason ?? 'not read'}`)
    await robot.close().catch(() => {})
  }

  return summarize(results)
}

function summarize(results) {
  const fails = results.filter((r) => r.status === FAIL)
  const warns = results.filter((r) => r.status === WARN)
  return { results, ok: fails.length === 0, fails: fails.length, warns: warns.length }
}
