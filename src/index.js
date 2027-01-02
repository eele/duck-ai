#!/usr/bin/env node
/**
 * duck-ai command line.
 *
 * Every state-changing subcommand prints the full effective config before it acts
 * (requirement F13/F14 rule: the first console block is the config dump with the
 * password masked), because there is no logfile to inspect afterwards and the
 * service is never auto-started (decision D7) -- the operator must be able to see
 * what they just launched.
 *
 * Subcommands that are not implemented yet exit with a code and say so instead of
 * pretending: an early exit is honest, a stub that returns success is not.
 */
import { pathToFileURL } from 'node:url'
import { loadConfig, redacted, CONFIG_SOURCES } from './config.js'
import { Logger } from './log.js'
import { Board } from './transport/pool.js'
import { Camera } from './camera/capture.js'
import { Robot } from './robot/robot.js'
import { batteryLine } from './robot/battery.js'
import { runDoctor } from './health/doctor.js'
import { LlmClient, SYSTEM_PROMPT } from './llm/client.js'
import { detectMic, gateOnboardMic, ensureOnboardUnmuted } from './audio/mic.js'
import { makeSpeaker } from './speak/player.js'
import { makeBtCues } from './speak/cues.js'
import { DuckBrain } from './agent/brain.js'
import { isStopWord } from './agent/persona.js'
import { VoiceLoop } from './listen/loop.js'
import { Capture, Keepalive, resolveSource, SOURCE_COMMANDS, probeSource } from './listen/audioSource.js'
import { MicRouter } from './listen/micRouter.js'
import { InputNodeWatcher } from './listen/nodeEvents.js'
import { ensureHeadset, findBtEnsureScript, planBtEnsure, wantsHeadset } from './audio/headset.js'
import { makeAsr } from './listen/factory.js'
import { findVadWorker, defaultModelDir, vadModelPresent } from './listen/vadWorker.js'
import { replayWav } from './listen/replay.js'
import { parseListenTokens } from './listen/args.js'
import { startDeafWait } from './listen/deafWait.js'

/** Silence is a stream event: it is what tells the VAD a sentence has finished. */
async function replaySilence(worker, seconds) {
  const frame = Buffer.alloc(1920, 0)
  const frames = Math.round((seconds * 16000 * 2) / frame.length)
  for (let i = 0; i < frames; i++) {
    worker.feed(frame)
    await new Promise((r) => setTimeout(r, 60))
  }
}

const HELP = `duck-ai -- the talking duck's brain

  duck-ai doctor            eight read-only checks (board, mic, SCO, sink, LLM, workers, servo, camera)
  duck-ai say "<text>"      speak one line through the queue (warm-up 3-6s, see B17)
  duck-ai chat "<text>"     ask the brain and speak the answer as it streams (M1)
  duck-ai look [question]   grab a frame and describe it (needs a camera backend)
  duck-ai ask "<text>"      one question to the LLM, printed to console, no voice
  duck-ai status            effective config + mic + mux summary
  duck-ai start [耳机] [轮数]  the full voice loop; 耳机 = airpods|onboard|auto (默认 auto)
                            airpods 且耳机未连接时会主动 bluetoothctl connect + 切 msbc
  duck-ai listen [秒] [耳机] [轮数] [--wav f.wav]  一次听窗；--wav 为回放识别
  duck-ai metrics|trace     ring buffer dump of this process (console only, F14)
  duck-ai reset             clear dialogue context of a running service (control port)

Environment overrides config.json; see .env.example.
`

/**
 * `start [耳机] [轮数]` in terms of `listen [秒] [耳机] [轮数]`.
 *
 * A function rather than three inline lines because the prologue that reshapes the
 * command line runs before anything else in main(), and a typo there is a TDZ
 * ReferenceError that kills every command -- which is exactly how `start` shipped in
 * M2: the README said it worked, and nothing had ever dispatched it.
 *
 * The tokens are order-independent now (see listen/args.js): reading them purely by
 * position meant `start airpods 1` was parsed as input="1" / turns=NaN, which dropped the
 * strict headset plan and quietly listened on the board mic. Output is emitted in listen's
 * canonical [window, input, turns] order, so listen's own parse of it changes nothing.
 */
export function startAsListen(argv, defaultInput) {
  // The command name comes back with the arguments on purpose. Returning only the
  // arguments is a design where the caller has to remember a second half of the
  // rewrite; forget it and `start` falls through to `cli.unknown`, which is how this
  // command shipped twice -- once as a TDZ ReferenceError, once as an unknown command.
  const p = parseListenTokens(argv.slice(1), {
    firstNumber: 'turns',
    defaults: { windowSec: -1, input: String(defaultInput ?? 'auto'), turns: 0 },
  })
  return { cmd: 'listen', args: [String(p.windowSec), p.input, String(p.turns)] }
}

async function main(argv) {
  let cmd = argv[0] ?? 'help'
  const cfg = loadConfig({ quiet: cmd === 'help' || cmd === 'metrics' || cmd === 'trace' })
  let args = argv.slice(1)
  // `start` is the same machine as `listen` with no window: one conversation until a
  // turn budget is used up or someone hits Ctrl-C. Keeping it as a flag on listen
  // rather than a second command means one code path -- two copies of a voice loop is
  // how you end up with a persistent path that never got the half-duplex fix.
  if (cmd === 'start') {
    ;({ cmd, args } = startAsListen(argv, cfg.values['listen.input']))
  }
  const log = new Logger({ level: cfg.values['log.level'] })
  const board = new Board({ values: cfg.values, log })
  const camera = new Camera({ values: cfg.values, log }, board)
  // The body. Lazy: nothing opens until a body tool runs, so a chat that never touches the
  // body pays no tunnel. Read-only with motion off (D-10); see src/robot/.
  const robot = new Robot({ values: cfg.values, log, board })
  const llm = new LlmClient({ values: cfg.values, log })
  // The duck's voice, and the spoken cues. Built here - before the command switch - so that
  // the input watcher (built inside `start`) can hand the "board came back" event straight to
  // the cue that answers it; construction is lazy and starts nothing. Only the `start` paths
  // ever use them; the other commands close the mux without touching either.
  const speaker = makeSpeaker(cfg, board, log)
  // Spoken cues for the ears. Fed from the SAME branches that print the human line, so the
  // sentence the console shows and the sound the room hears are one fact with two
  // renderings -- they cannot drift into disagreeing with each other.
  const cues = makeBtCues({ board, log, values: cfg.values, speaker })

  switch (cmd) {
    case 'help':
    case '-h':
    case '--help':
      process.stdout.write(HELP)
      return 0

    case 'look': {
      // The camera path on its own, because "the camera works" and "the duck describes
      // what it sees" are two claims and only the second one is the feature. Ask the
      // question a person would ask; the auto-look gate in the brain takes the frame.
      const question = args.join(' ').trim() || '你现在看到了什么？'
      // Grabbed here rather than left to the brain's keyword gate: this command *is* the
      // look, so it must not depend on the phrasing matching, nor on vision.auto.
      // An explicit 看看 is an explicit request for the present moment: no cached frame.
      const shot = await camera.grab({ force: true }).catch((e) => ({ ok: false, reason: String(e?.message ?? e) }))
      await warmMux(board, log)
      // makeSpeaker's signature is (cfg, board, log). This line used to read
      // makeSpeaker(cfg, log, board, { noMux: true }): javascript accepts any order, so the
      // player was handed the logger as its board and the board as its logger. Playback then
      // threw inside a logger that has no .warn(), which is why the command printed the whole
      // answer, exited 0, and never made a sound. `{ noMux: true }` was read by nothing either
      // -- an option nobody consumes is a claim about behaviour, and it went with the fix.
      const speaker = makeSpeaker(cfg, board, log)
      const brain = new DuckBrain({ values: cfg.values, log, speaker, camera, robot })
      const before = brain.turns
      const said = await brain.say(question, shot?.ok && shot.image ? { image: shot.image } : {})
      if (brain.visionState !== 'seen') {
        log.warn('look.no_frame', { state: brain.visionState, reason: shot?.reason, question })
        process.stdout.write(`(没拍到画面:${brain.visionState || 'not asked'};下面是没有画面时的回答)\n`)
      }
      // say() returns a report object, not the text; lastText is the assembled answer.
      // Speaking is already handled inside say() (the injected speaker), so there is no
      // second play call here -- a second one would say the sentence twice.
      process.stdout.write(`${brain.lastText || '(空)'}\n`)
      // brain.say() resolves when the text has been streamed, not when the room is quiet: the
      // sentences it produced are still sitting in the speaker's queue. Without this wait the
      // process exits between "the answer is on screen" and "the board started playing", which
      // is precisely what "the log shows the reasoning but the duck never spoke" means.
      await speaker.idle()
      const st = speaker.stats()
      log.info('cli.look.done', { played: st.played, dropped: st.dropped, first_audio_ms: st.first_audio_ms, tts: speaker.daemonStatus?.() })
      await speaker.close?.()
      await robot.close().catch(() => {})
      if (before !== brain.turns - 1) return 1
      // 5 = the turn happened and nothing was heard. Exit 0 would tell a script that the duck
      // said it out loud, which is the one thing this command is for.
      return st.played > 0 ? 0 : 5
    }

    case 'doctor': {
      const r = await runDoctor(board, camera, cfg, log, robot)
      log.info('doctor.summary', { ok: r.ok, fail: r.fails, warn: r.warns })
      return r.ok ? 0 : 1
    }
    case 'sense': {
      // Read-only body check, for the bench: tunnel + subscribe + health + one ToF frame.
      // Moves nothing, needs no servo power. The one command to run after `git pull` on a
      // duck that is switched off below the neck.
      const t0 = Date.now()
      const s = await robot.sense().catch((e) => { log.error?.('sense.failed', { error: String(e?.message ?? e) }); process.stdout.write(`没读到：${String(e?.message ?? e)}\n`); return null })
      if (!s) { await robot.close().catch(() => {}); return 3 }
      const ms = Date.now() - t0
      const st = robot.rpc?.stats ?? {}
      const out = {
        ms,
        tunnel_ms: robot.link?.ms ?? null,
        battery: s.battery,
        battery_said: s.battery?.ok ? batteryLine(s.battery) : null,
        fallen: s.fallen, limp: s.limp, picked_up: s.picked_up,
        state_age_ms: s.state_age_ms, push_states: st.states ?? null,
        odom: s.odom, head: s.head, mode: s.mode, limited_by: s.limited_by,
        tof: s.tof,
        motion: robot.motionEnabled ? 'enabled' : 'off',
      }
      process.stdout.write(JSON.stringify(out, null, 2) + '\n')
      log.info('cli.sense', { ms, volts: s.battery?.volts, band: s.battery?.band, tof_center_mm: s.tof?.center_mm, fallen: s.fallen })
      await robot.close()
      return s.battery?.ok && s.tof?.ok ? 0 : 4
    }
    case 'battery': {
      // Just the sentence the duck would say (D-11), and the fact behind it for the log.
      const b = await robot.battery().catch((e) => ({ ok: false, reason: String(e?.message ?? e) }))
      process.stdout.write(b.ok ? `${batteryLine(b)}\n` : `没读到：${b.reason ?? 'no reading'}\n`)
      log.info('cli.battery', b)
      await robot.close()
      return b.ok ? 0 : 3
    }

    case 'status': {
      log.dumpConfig(redacted(cfg), CONFIG_SOURCES.size)
      const mic = await detectMic(board)
      log.info('status.mic', { mic: mic.mic, bluez: mic.bluez || '-', onboard: mic.onboard || '-', note: mic.note })
      // Only the scalar lines are interesting; the opts line contains '=' inside
      // quoted ssh options and would turn into a broken object.
      const probe = await board.localProbe()
      const pick = (k) => new RegExp(`^${k}=(.*)$`, 'm').exec(probe)?.[1] ?? ''
      log.info('status.mux', { host: pick('host'), mux: pick('mux') })
      return 0
    }

    case 'ask': {
      const text = args.join(' ')
      if (!text) { log.error('cli.usage', { hint: 'duck-ai ask "<text>"' }); return 2 }
      log.dumpConfig(redacted(cfg), CONFIG_SOURCES.size)
      const r = await llm.chat([
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: text },
      ])
      process.stdout.write(`${r.text}\n`)
      log.info('cli.ask.done', { ms: r.ms })
      return 0
    }

    case 'say': {
      const text = args.join(' ')
      if (!text) { log.error('cli.usage', { hint: 'duck-ai say "<text>"' }); return 2 }
      log.dumpConfig(redacted(cfg), CONFIG_SOURCES.size)
      // One-shot speech through the same queue the voice loop uses, so what the
      // operator tests here is the thing that runs in service (minus the model).
      await warmMux(board, log)
      const speaker = makeSpeaker(cfg, board, log)
      speaker.start()
      speaker.enqueue(text)
      await speaker.idle()
      const stats = speaker.stats()
      // The resident worker's tally belongs in the same line: "it answered" and "it produced
      // no audio for five sentences" should not look the same. This is where the `failed`
      // count is visible to an operator (there is no shell path any more -- see ttsDaemon.js).
      log.info('cli.say.done', { ...stats, tts: speaker.daemonStatus?.() })
      await speaker.close?.()
      return stats.played > 0 ? 0 : 5
    }

    case 'chat': {
      const text = args.join(' ')
      if (!text) { log.error('cli.usage', { hint: 'duck-ai chat "<text>"' }); return 2 }
      log.dumpConfig(redacted(cfg), CONFIG_SOURCES.size)
      await warmMux(board, log)
      const speaker = makeSpeaker(cfg, board, log)
      const brain = new DuckBrain({ values: cfg.values, log, speaker, camera, robot })
      const r = await brain.say(text)
      process.stdout.write(`${r.text}\n`)
      // Same reason as `look`: the tail of a multi-sentence answer is still in the queue at this
      // point, and an un-awaited queue is audio the operator never hears.
      await speaker.idle()
      const st = speaker.stats()
      log.info('cli.chat.done', { sentences: r.sentences.length, ms: r.ms, ...st, ...brain.stats() })
      await speaker.close?.()
      return r.sentences.length ? (st.played > 0 ? 0 : 5) : 6
    }

    case 'listen': {
      // One listening window: capture N seconds, recognise, answer out loud. It is
      // M2's loop reduced to one turn, which is the honest way to bring both
      // directions up without hiding a self-hearing bug inside a long session.
      const wavIdx = args.indexOf('--wav')
      const wav = wavIdx > -1 ? String(args[wavIdx + 1] ?? '') : ''
      // --wav and its filename are not positional arguments; leaving them in the list would
      // have the parser report the recording path as an unrecognised microphone name.
      const positional = wavIdx > -1 ? args.filter((_, i) => i !== wavIdx && i !== wavIdx + 1) : args
      const listenArgs = parseListenTokens(positional, {
        firstNumber: 'window',
        defaults: {
          windowSec: Number(cfg.values['listen.seconds']),
          input: String(cfg.values['listen.input']),
          turns: 0,
        },
      })
      const secs = Number(listenArgs.windowSec)
      // The one thing that has to exist on disk for listening to work. Recognition itself is
      // an HTTP call -- its absence shows up as a request error and is reported there -- but
      // "when did this sentence end" is answered locally, because the service is never told
      // anything about time, and that answer needs the VAD worker and its model.
      const found = findVadWorker()
      if (!found.worker) {
        log.error('asr.missing', { need: 'vad.worker.mjs', tried: found.dir, hint: 'vad.worker.mjs belongs in src/listen/ (DUCK_VAD_WORKER points at another copy)' })
        return 4
      }
      if (!vadModelPresent(cfg.values['asr.modelDir'] || defaultModelDir())) {
        log.error('vad.model.missing', {
          need: 'vad/silero_vad.onnx',
          looked_in: String(cfg.values['asr.modelDir'] || defaultModelDir()),
          hint: 'put the Silero VAD model in models/ (see models/README.md) or set DUCK_ASR_DIR; without it nobody decides when a sentence ends, so the duck cannot hear',
        })
        return 4
      }
      log.dumpConfig(redacted(cfg), CONFIG_SOURCES.size)
      await warmMux(board, log)
      // Replay mode: the recognised half comes from a recording, everything after it
      // (LLM, sentence release, speech, board playback, mic gating) is the live path.
      // This is how the answer half gets tested without a person and a VAD agreeing.
      if (wav) {
        const speaker = makeSpeaker(cfg, board, log)
        const brain = new DuckBrain({ values: cfg.values, log, speaker, camera, robot })
        const asr = makeAsr({ cfg, log })
        const loop = new VoiceLoop({
          asr,
          speaker,
          brain,
          log,
          aliases: cfg.values['steer.aliases'],
          echoWindowMs: cfg.values['echo.windowMs'],
          echoThreshold: cfg.values['echo.threshold'],
          onTurn: (t) => {
            if (t.kind === 'answer') process.stdout.write(`\n👂 ${t.text}  → 首声 ${t.ttfaMs}ms\n`)
          },
        })
        let heard = ''
        const orig = loop.handleFinal.bind(loop)
        loop.handleFinal = async (p) => {
          const r = await orig(p)
          if (r?.text) heard = r.text
          return r
        }
        asr.start()
        process.stdout.write(`🔁 回放 ${wav} → 识别 → 回答\n`)
        const fed = await replayWav(asr, wav)
        // Trailing silence in the stream is what closes an utterance: the VAD advances
        // on audio, so an idle pipeline never decides the sentence has ended.
        await replaySilence(asr, 1.2)
        // The HTTP backend has a request on the wire where the local one has already
        // printed its line; stopping without this barrier drops the last sentence and the
        // run looks like it ended normally.
        const settled = await asr.settle?.({ timeoutMs: 25000 }) ?? { settled: true }
        if (!settled.settled) log.warn('asr.settle', settled)
        await speaker.idle()
        await new Promise((r) => setTimeout(r, 1500))
        await asr.stop()
        log.info('listen.replay_done', { fed_s: fed.seconds, heard_chars: heard.length, tts: speaker.daemonStatus?.(), ...asr.stats() })
        await speaker.close?.()
        return heard ? 0 : 6
      }

      const want = String(listenArgs.input)
      if (listenArgs.warnings.length) {
        for (const w of listenArgs.warnings) log.warn('cli.args', { warning: w })
        process.stdout.write(`⚠ 参数读法：${listenArgs.warnings.join('；')}\n   用法：listen [秒] [airpods|onboard|auto] [轮数] / start [airpods|onboard] [轮数]\n`)
      }
      log.info('cli.args', { window_sec: listenArgs.windowSec, input: listenArgs.input, turns: listenArgs.turns })
      // A headset that is merely switched off or held by the phone is not a condition to
      // exit on, it is a condition we can act on. Only probe-and-give-up was ever wired
      // here, so `start airpods` printed 耳机没连 and quit while bt_ensure.sh -- which
      // reconnects without clearing the link key and switches the profile that actually
      // grows the input node -- sat in the package unused.
      const btPlan = planBtEnsure(want, cfg.values)
      if (!btPlan && wantsHeadset(want) && cfg.values['listen.btEnsure'] === false) {
        // The difference between "we did not try" and "we tried and it lied" has to be visible
        // *before* the run fails, not only in the exit message: with the startup connect off,
        // the only way the headset shows up mid-session is the mic router noticing a node that
        // something else had to connect.
        log.warn('bt.ensure.disabled', {
          want,
          hint: '启动阶段不会去连耳机（默认）。戴上/打开手机上的耳机，mic router 会在输入节点出现时切过去；'
            + '要让 duck 自己在启动阶段 connect（耳机醒着但被手机抢着链路时只有这个有用）→ DUCK_BT_ENSURE=1',
        })
      }
      let btAttempt = null
      if (btPlan) {
        const probe = await board.exec(SOURCE_COMMANDS.bt, { timeout: 15, label: 'mic.probe' })
        if (!String(probe.text || '').trim()) {
          process.stdout.write('🎧 耳机麦不在板上，开始强制连接（这期间请戴上耳机 / 在手机上断开它）\n')
          btAttempt = await ensureHeadset({
            script: findBtEnsureScript(
              '',
              String(cfg.values['listen.btScript'] || ''),
            ).script,
            rounds: btPlan.rounds,
            each: btPlan.each,
            values: cfg.values,
            log,
            onLine: (l) => process.stdout.write(`   ${l}\n`),
          })
          if (!btAttempt.ok && btPlan.strict) {
            // The script's own diagnosis (phone holding the link / asleep / pairing gone)
            // is the only actionable part of it, so it goes to the console, not just the log.
            log.error('bt.ensure.failed', { code: btAttempt.code, note: btAttempt.note })
            process.stdout.write(`${btAttempt.out}\n想要板载麦：node src/index.js start onboard\n`)
            await speaker.close?.()
            return 7
          }
          if (!btAttempt.ok) log.warn('bt.ensure.failed', { code: btAttempt.code, note: btAttempt.note, hint: 'auto 模式继续用板载麦' })
        }
      }
      // `start airpods` is an instruction about the channel, not a preference for it, and
      // that has to be known before the microphone is chosen: it is what makes "no headset
      // node" a reason to WAIT rather than a reason to fall back.
      const exclusive = want === 'airpods'
      const foundSrc = await resolveSource(board, want, log)
      // Start deaf and wait, instead of exiting at the startup probe, when all of these hold:
      // the person asked for the headset only, the router exists to notice it, and somebody
      // set a budget. An incoming connection needs no help from us (earbuds page their last
      // device when they go in), so waiting is not the same thing as paging for a link.
      // -1 (the default) means wait forever; 0 means fail fast. NOT `|| 0`, which would
      // turn the shipped default into the fast failure, and NOT `> 0` in the condition,
      // which would turn it into 'never wait' as well.
      const waitS = cfg.values['listen.waitSourceS']
      const waitSource = !foundSrc.src && exclusive && wantsHeadset(want)
        && waitS !== 0 && !!cfg.values['listen.inputWatch']
      if (!foundSrc.src && !waitSource) {
        // The hint has to distinguish "we never tried" from "we tried and it lied" -- the
        // script exits 0 when bluetoothctl accepted the link, which is not the same as the
        // input node existing (a headset that stays on a2dp-sink connects and grows nothing).
        log.error('mic.no_source', {
          want,
          tried: foundSrc.tried,
          bt_ensure: btAttempt ? { ok: btAttempt.ok, code: btAttempt.code, note: btAttempt.note } : 'not attempted',
          hint: btAttempt?.ok
            ? '连接脚本报成功但没长出输入节点：八成是 profile 停在 a2dp-sink，在板上跑 pactl set-card-profile bluez_card.<MAC 下划线> headset-head-unit-msbc'
            : btAttempt
              ? '耳机没连/没戴，或板上 aic3104 输入节点不存在'
              // Two different "we never tried": the switch is off, or this input never wants a
              // headset. Naming the wrong one sends the operator to look in the wrong place.
              : cfg.values['listen.btEnsure'] === false
                ? `没有尝试连接：启动阶段自动连接默认关闭。戴上耳机等 mic router 切换，或 DUCK_BT_ENSURE=1 让启动阶段自己去 connect（want=${want}）`
                : `没有尝试连接：want=${want} 不需要耳机麦`, // unreachable for headset inputs, kept so no branch prints a lie
          // A waiting session only works if something is watching; saying "wait for the
          // router" with the router switched off is a hint that cannot be followed.
          input_watch: !!cfg.values['listen.inputWatch'],
          wait_source_s: waitSource ? waitS : 0,
        })
        return 4
      }
      const src = foundSrc.src
      // A headset microphone is unusable without the downlink keepalive: the SCO
      // link reports itself up and then delivers digital zero. See Keepalive.
      const keep =
        foundSrc.kind === 'bt' && cfg.values['listen.keepalive']
          ? new Keepalive({
              board,
              local: String(cfg.values['asr.keepaliveScript'] || '') || undefined,
              remote: String(cfg.values['asr.keepalivePath']),
              log,
            })
          : null
      if (keep) {
        const k = await keep.start()
        if (!k.ok) {
          log.error('keepalive.failed', { ...k, hint: '没有保活，耳机麦只会送数字零；要么修保活，要么 --input onboard' })
          return 5
        }
      }
      // Measure the microphone we just chose, before the first question depends on it. Two
      // numbers on one line is the difference between a 30-second answer and another evening:
      // a deaf headset source looks exactly like a connected one everywhere else in the log.
      // No verdict here -- two seconds of a quiet room is quiet on a healthy mic too; the
      // verdict needs a known signal, which is `tools/mic_level.mjs --selftest`.
      // Nothing to measure while waiting: `pw-record --target ''` fails, and exiting 6 over
      // an empty source name would accuse the board of not capturing on a session that is
      // doing exactly what it was told to do.
      const probe = src
        ? await probeSource(board, src, { secs: 2, log })
        : { ok: true, bytes: 0, samples: 0, rms: 0, peak: 0, voicedPct: 0 }
      const micName = foundSrc.kind === 'bt' ? '耳机麦' : '板载麦'
      if (!probe.ok) {
        log.error('mic.probe', {
          src,
          bytes: probe.bytes,
          hint: '2 秒内一个样本都没收到：pw-record 起不来 / 节点被占 / SSH 断。这不是“安静”，是没采到',
        })
        process.stdout.write(`🎤 ${micName} 采集完全没起来（bytes=0）——不是安静，是没采到。试 node src/index.js start onboard\n`)
        await keep?.stop?.().catch(() => {})
        return 6
      }
      if (src) process.stdout.write(
        `🎤 ${micName} ${src}\n` +
          `   2s 底噪：rms=${probe.rms.toFixed(0)} peak=${probe.peak} 有声=${probe.voicedPct.toFixed(1)}%` +
          (foundSrc.kind === 'bt' ? '   ← 想确认它真在听：node tools/mic_level.mjs --selftest；耳机没戴就 start onboard\n' : '\n'),
      )
      // The onboard mic gets muted on the board as well as de-routed, so nothing else can hear
      // through it while the session believes it is listening through the earbuds. Anything
      // that is NOT exclusive takes a mute off first -- a session killed by SIGKILL never
      // reaches its cleanup, and a board left muted at the source is a nasty thing to discover
      // three sessions later.
      let gate = null
      if (exclusive) {
        if (cfg.values['listen.exclusiveGate']) gate = await gateOnboardMic(board, { log })
      } else {
        await ensureOnboardUnmuted(board, { log })
      }
      const releaseGate = async () => {
        if (!gate) return
        const g = gate
        gate = null
        await g.release().catch(() => {})
      }

      const brain = new DuckBrain({ values: cfg.values, log, speaker, camera, robot })
      const asr = makeAsr({ cfg, log })
      const loop = new VoiceLoop({
        asr,
        speaker,
        brain,
        log,
        aliases: cfg.values['steer.aliases'],
        maxTurns: Number(listenArgs.turns),
        echoWindowMs: cfg.values['echo.windowMs'],
        echoThreshold: cfg.values['echo.threshold'],
        onTurn: (t) => {
          if (t.kind === 'stop') process.stdout.write(`🤫 闭嘴了（${t.text}）\n`)
          else if (t.kind === 'answer') process.stdout.write(`\n👂 ${t.text}  → 首声 ${t.ttfaMs}ms\n`)
        },
      })
      // The headset connects and leaves on its own, so the choice made above is only correct
      // until it does. The router re-runs the same plan on a timer, measures a candidate
      // before trusting it, and owns the SCO keepalive for as long as a headset mic is the
      // one listening -- the keepalive is part of the route, not a startup ceremony.
      let router = null
      let watcher = null
      // "What is online right now" is asked of the watcher, never remembered from an event: the
      // event payload is { added, removed, known } and only fires on a change, so the old
      // `lastNodes = p` was both the wrong shape (it crashed the session) and the wrong question
      // (a session that saw no change would claim zero inputs online while the built-in mic ran).
      const liveInputs = () => (watcher ? watcher.names() : [])
      const currentKindRef = { v: foundSrc.kind }
      const cap = new Capture({
        board,
        src,
        log,
        latencyMs: Number(cfg.values['asr.latencyMs']),
        onData: (b) => {
          router?.tap(b)
          asr.feed(b)
        },
      })
      if (cfg.values['listen.inputWatch']) {
        // PipeWire pushes node changes; polling is only how long the reaction takes in the
        // worst case. The event stream decides WHEN the router looks -- it does not get to
        // decide whether a candidate is trusted (that is still a measurement), and it is not
        // allowed to be the only way anything gets noticed: if the child dies, the poll goes
        // back to the fast interval.
        // The node list is remembered for one reason: when a wait expires, "nothing appeared"
        // is only evidence if we can also say what WAS online while we waited.
        watcher = new InputNodeWatcher({
          board,
          log,
          // The duck woke up: the board rebooted under us and its input list has come back.
          // The fixed 娃哦，刚睡醒 is said HERE. Not when the server starts - a server starting is
          // not a duck waking - and three placements got that wrong before this one (after the
          // deaf wait, after the startup connect, at server start).
          onRebooted: (r) => {
            log.info('board.rebooted', { restarts: r.restarts, reboots: r.reboots })
            void cues.wake()?.catch?.(() => {})
          },
          onNodes: (p) => {
            router?.onNodes(p)
          },
        })
        const ev = await watcher.start()
        watcher.onClosed = () => router?.onEventsClosed()
        router = new MicRouter({
          board,
          mode: want,
          log,
          capture: cap,
          current: foundSrc,
          keepalive: keep,
          makeKeepalive: () =>
            new Keepalive({
              board,
              local: String(cfg.values['asr.keepaliveScript'] || '') || undefined,
              remote: String(cfg.values['asr.keepalivePath']),
              log,
            }),
          intervalMs: Number(cfg.values['listen.inputPollS']) * 1000,
          watchdogMs: Number(cfg.values['listen.eventPollS']) * 1000,
          eventsLive: !!(watcher && watcher.child),
          exclusive,
          probeSecs: Number(cfg.values['listen.switchProbeS']),
          // The uplink of a freshly-started SCO opens 1-3 s late; probe before that and a working
          // headset reads as digital zero. A live run lost 2 minutes to two such probes.
          warmSettleMs: Number(cfg.values['listen.warmSettleMs']),
          deafPeak: Number(cfg.values['listen.deafPeak']),
          deaderRatio: Number(cfg.values['listen.deaderRatio']),
          refuseCooldownMs: Number(cfg.values['listen.refuseCooldownS']) * 1000,
          deafStreak: Number(cfg.values['listen.deafStreak']),
          utteranceOpen: () => loop.open,
          onEvent: (ev) => {
            const { kind, decision, probe, ref, keepalive, to, current, exclusive } = ev
            const nm = (k) => (k === 'bt' ? '耳机麦' : '板载麦')
            // Captured before any branch rewrites it: "we left a headset" is a fact about the
            // moment before this event, and by the time the cue has been awaited the ref holds
            // the new kind.
            const prevKind = currentKindRef.v
            // One place decides whether a recorded prompt is said, and it is a pure function so the
            // judgement can be argued with in a test instead of by listening. See
            // cueForRouterEvent for why a refused headset still says 连上了 and why 一次探针开始
            // (arrived) / 说完再切 (defer) stay silent.
            // One call, one judgement, inside cues.js: the same function decides both this line's
            // words and the duck's sound, and it owns the per-episode gate (a refusal repeats, a
            // commit edge does not). See cueForRouterEvent for the table.
            void cues?.onRouterEvent({ ...ev, prevKind })?.catch?.(() => {})
            const nums = probe && probe.samples
              ? `（rms=${probe.rms.toFixed(0)} peak=${probe.peak} 有声=${probe.voicedPct.toFixed(1)}%` +
                (ref && ref.samples ? `，现在的${nm(currentKindRef.v)}：rms=${ref.rms.toFixed(0)} 有声=${ref.voicedPct.toFixed(1)}%` : '') +
                '）'
              : ''
            if (kind === 'switch' && decision.kind === 'bt') {
              process.stdout.write(`🎧 耳机麦连上了 → 已切到耳机收音 ${keepalive?.ok ? '（保活已起）' : '（保活没起，耳机麦可能只送数字零！）'}\n   ${decision.to}\n`)
              currentKindRef.v = 'bt'
            } else if (kind === 'switch') {
              process.stdout.write(`🔇 耳机不在了 → 已切回${nm(decision.kind)}收音\n   ${decision.to}\n`)
              currentKindRef.v = decision.kind
            } else if (kind === 'refuse') {
              const why = {
                no_audio: '2 秒里一个样本都没收到',
                digital_zero: '只有数字零',
                deader_than_current: '比现在这只麦哑得多，八成没戴在耳朵上',
              }[decision.reason] || decision.reason
              process.stdout.write(`🎧 看到耳机麦 ${decision.to}\n   但没切过去：${why}${nums}。戴上耳机再说，或 node src/index.js start airpods\n`)
            } else if (kind === 'arrived') {
              process.stdout.write(`🎧 看到耳机麦了，正在量它听不听得见（2 秒）：${to}\n`)
            } else if (kind === 'defer') {
              process.stdout.write(`🎧 耳机麦连上了 —— 但这句还在说，等说完再切收音：${to}\n`)
            } else if (kind === 'deaf') {
              const t = current?.kind === 'bt' ? '耳机麦' : '板载麦'
              if (exclusive) {
                process.stdout.write(`🔇 耳机麦在送数字零 —— 独占模式不换麦。查两件事：耳机是否戴好，以及是否被手机抢走了链路\n` +
                  `   （节点还在不在：${current?.node_present ?? '未知'}；SCO 保活：${current?.keepalive ?? '未知'}）\n`)
              } else {
                process.stdout.write(`🔇 ${t}在送数字零 —— 连着，但什么都没听见。正在换计划里的另一只麦。\n` +
                  `   如果这只就是你要用的，查它的收音通道：node tools/mic_level.mjs\n`)
              }
            } else if (kind === 'gone') {
              // Distinct from 数字零 on purpose: one accuses the microphone, the other says it is
              // not in the room. Telling the user to check whether the earbuds are worn, when the
              // node was removed from PipeWire 40 seconds ago, sends them looking at the wrong thing.
              process.stdout.write(`🔇 ${current?.kind === 'bt' ? '耳机麦' : '板载麦'}的节点已经从 PipeWire 上消失了（不是聋，是不在了）\n` +
                `   还在线上的是 ${current?.src ?? ''}；` +
                `${exclusive ? '你要求只走耳机，所以保持这条路由，耳机回来会自动接上' : '正在按计划书换另一只麦'}\n`)
            } else if (kind === 'exclusive_conflict') {
              process.stdout.write(`🔇 耳机麦不在了 —— 你要求只走耳机，所以没切回板载麦（现在是听不到的状态）。\n` +
                `   耳机回来会自动接着用；要用板载麦请 node src/index.js start onboard\n`)
            } else if (kind === 'released') {
              // The counterpart of trusting the link: the headset was used on the strength of
              // its SCO/HFP link, and then carried nothing for the whole repair ladder. Say what
              // happened in the terms the person can act on - the link was fine, the sound was
              // not - and that the next word or re-appearance tries again.
              process.stdout.write(`🔇 耳机链路在、但一直没收到声 —— 放弃这次切换，等下次节点出现或你开口时再量。\n` +
                `   查两件事：两只是否塞实（AirPods 入耳检测不过时麦是静音的），手机是否握着它\n`)
            }
          },
        })
        router.start()
      }
      let heard = ''
      const origFinal = loop.handleFinal.bind(loop)
      loop.handleFinal = async (p) => {
        const r = await origFinal(p)
        if (r?.text) heard = r.text
        return r
      }
      // Ctrl-C is the path a user actually takes, and everything on it has to run: the
      // exclusive-mode mute in particular, or the board stays deaf after the session that set
      // it is gone. Which means the handler itself must not be able to die halfway -- and it
      // used to: several of these stop() methods are synchronous, and `.catch` on undefined
      // threw a TypeError that killed cleanup on the very first line (observed live
      // 2026-12-29: SIGINT printed the crash instead of shutting down). Every step is now a
      // thunk settled through the same defensive wrapper, so one throwing method cannot strand
      // the ones behind it.
      process.on('SIGINT', () => {
        const settle = (f) => {
          try { return Promise.resolve(f()).catch(() => {}) } catch { return Promise.resolve() }
        }
        Promise.all([
          settle(() => cap.stop()),
          settle(() => asr.stop()),
          settle(() => watcher?.stop()),
          settle(() => (router ? router.stop() : keep?.stop())),
          settle(() => releaseGate()),
          settle(() => speaker.close?.()),
          settle(() => robot.close()),
        ]).finally(() => process.exit(130))
      })
      asr.start()
      // The router opens the first stream when it commits a headset, so a session that is
      // waiting for one must not open a stream against an empty source name.
      if (!waitSource) cap.start()
      let waitedMs = 0
      if (waitSource) {
        const wait = startDeafWait({ cfg, log, cap, router, gate, lastNodes: liveInputs, want, waitS })
        wait.announce()
        waitedMs = await wait.run()
        if (wait.timedOut()) {
          // Only reachable with a positive listen.waitSourceS. Same exit code as the old fast
          // failure, but the report carries the waiting: how long, and which input nodes were
          // actually online while we waited.
          log.error('mic.no_source', {
            want, waited_ms: waitedMs, live_inputs: liveInputs().length,
            nodes: liveInputs().slice(0, 4), state: wait.state().state,
            hint: `等了 ${Math.round(waitS)}s 没等到耳机麦。要么它真的没连上这块板（DUCK_BT_ENSURE=1 让启动阶段自己去 connect），`
              + `要么连上了但 profile 停在 a2dp-sink（pactl set-card-profile bluez_card.<MAC 下划线> headset-head-unit-msbc）`
          })
          process.stdout.write(`⏳ 等了 ${Math.round(waitS)}s，耳机麦没出现（在线输入节点 ${liveInputs().length} 个）。这次不猜了。\n`)
          await cap.stop()
          await asr.stop()
          await (router ? router.stop() : keep?.stop())
          if (watcher) await watcher.stop().catch(() => {})
          await releaseGate()
          await speaker.close?.()
          await robot.close().catch(() => {})
          return 4
        }
        // The waiting window is not listening time: the seconds the earbuds took to show up
        // must not come out of `--seconds`, or `listen 60` means "60 s minus whoever was slow".
        log.info('mic.source_arrived', { waited_ms: waitedMs, src: cap.src, kind: router?.current?.kind })
      }
      // After a wait, `foundSrc` describes the microphone that was missing; the reader wants
      // the one that is running now.
      const nowSrc = cap.src || src
      const nowKind = router?.current?.kind || foundSrc.kind
      // Say the headset's arrival out loud, once, from the one place both arrival paths meet:
      // the deaf wait's own commit, and the startup connect's - neither is a router event, and
      // `arrived` is deliberately silent (a starting probe is not yet a fact), so the first
      // connect of a `start airpods` session had no row in the cue table at all. Two live runs:
      // 断开 audible, 连上了 never, until a `recaptured` from taking the buds off and on.
      // The per-episode gate in cues.js keeps it to one sentence if a `switch` follows.
      if (nowKind === 'bt' && nowSrc) {
        void cues?.onRouterEvent({ kind: 'committed', current: { src: nowSrc, kind: nowKind } })?.catch?.(() => {})
      }
      process.stdout.write(
        `🎙  ${nowKind}:${nowSrc} — 听着（${secs}s），${nowKind === 'bt' ? '戴上耳机' : '对着鸭子'}说话` +
          (router
            ? watcher && watcher.child
              ? `；换麦靠 PipeWire 事件即时响应（${cfg.values['listen.eventPollS']}s 一次守护轮询），换麦会打印出来\n`
              : `；每 ${cfg.values['listen.inputPollS']}s 重选一次麦，换麦会打印出来\n`
            : '\n'),
      )
      // secs < 0: keep listening until the turn budget is spent (or Ctrl-C).
      const deadline = secs > 0 ? Date.now() + secs * 1000 : Infinity
      while (Date.now() < deadline) {
        if (loop.exhausted()) {
          log.info('listen.turns_exhausted', { turns: loop.turns.length })
          break
        }
        await new Promise((r) => setTimeout(r, 200))
      }
      await cap.stop()
      await speaker.idle() // let a spoken answer finish before the worker goes away
      await asr.stop()
      await (router ? router.stop() : keep?.stop())
      if (watcher) await watcher.stop().catch(() => {})
      await releaseGate()
      log.info('listen.done', { heard_chars: heard.length, tts: speaker.daemonStatus?.(), ...asr.stats() })
      await speaker.close?.()
      await robot.close().catch(() => {})
      if (!heard) {
        process.stdout.write('没听到可用的话。看上面 capture.* 与 asr.* 事件：bytes_dropped 非零说明鸭子自己说话占住了窗口；bytes_in 为 0 说明采集没起来。\n')
      }
      return 0
    }

    case 'metrics':
      for (const e of log.events().filter((x) => x.kind === 'latency')) process.stdout.write(JSON.stringify(e) + '\n')
      return 0

    case 'trace':
      for (const e of log.events()) process.stdout.write(JSON.stringify(e) + '\n')
      return 0

    case 'reset':
      process.stdout.write('control port arrives with the service in M2; nothing to reset yet\n')
      return 3

    default:
      process.stderr.write(HELP)
      log.error('cli.unknown', { cmd })
      return 2
  }
}

/**
 * Speech pipeline for one-shot commands: host TTS player behind the sentence
 * queue. Kept in one place because the guard window and the stop semantics must be
 * identical whether a human typed the text or the model produced it.
 */
/**
 * Bring up the shared SSH connection before a conversation turn.
 * Measured: an un-shared command costs 0.96-1.01 s each, the same command over the
 * master costs 0.05 s, and establishing the master takes 0.82 s once. Warming it
 * here keeps the first sentence from paying for it.
 */
async function warmMux(board, log) {
  try {
    const r = await board.controlMaster()
    log?.info?.('transport.mux', { state: (r.text ?? '').split('\n').pop() ?? '', ms: r.ms })
    return r
  } catch (e) {
    log?.warn?.('transport.mux.failed', { err: String(e?.message ?? e) })
    return { text: '', code: -1, ms: -1 }
  }
}

// Run only when this file *is* the program. Without the guard, importing anything from
// here (a test of the command-line reshaping, for instance) executes the CLI and then
// process.exit()s the test runner mid-run: 23 tests disappeared with no failure line,
// which is the worst shape a lost test can take.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      // F14: a crash must not be silent, and it must not write a logfile either.
      process.stderr.write(`duck-ai fatal: ${err?.stack ?? err}\n`)
      process.exit(1)
    },
  )
}
