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
import { spawn } from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'
import { loadConfig, redacted, CONFIG_SOURCES } from './config.js'
import { Logger } from './log.js'
import { Board } from './transport/pool.js'
import { Camera } from './camera/capture.js'
import { runDoctor } from './health/doctor.js'
import { LlmClient, SYSTEM_PROMPT } from './llm/client.js'
import { detectMic } from './audio/mic.js'

const HELP = `duck-ai -- the talking duck's brain

  duck-ai doctor            eight read-only checks (board, mic, SCO, sink, LLM, workers, servo, camera)
  duck-ai say "<text>"      speak through the existing host TTS path (warm-up 3-6s, see B17)
  duck-ai look [question]   grab a frame and describe it (needs DUCK_CAMERA_BACKEND != off)
  duck-ai ask "<text>"      one question to the LLM, printed to console, no voice
  duck-ai status            effective config + mic + mux summary
  duck-ai start             the full voice loop (milestone M2 -- reports what is missing)
  duck-ai metrics|trace     ring buffer dump of this process (console only, F14)
  duck-ai reset             clear dialogue context of a running service (control port)

Environment overrides config.json; see .env.example.
`

async function main(argv) {
  const cmd = argv[0] ?? 'help'
  const args = argv.slice(1)
  const cfg = loadConfig({ quiet: cmd === 'help' || cmd === 'metrics' || cmd === 'trace' })
  const log = new Logger({ level: cfg.values['log.level'] })
  const board = new Board({ values: cfg.values, log })
  const camera = new Camera({ values: cfg.values, log }, board)
  const llm = new LlmClient({ values: cfg.values, log })

  switch (cmd) {
    case 'help':
    case '-h':
    case '--help':
      process.stdout.write(HELP)
      return 0

    case 'doctor': {
      const r = await runDoctor(board, camera, cfg, log)
      log.info('doctor.summary', { ok: r.ok, fail: r.fails, warn: r.warns })
      return r.ok ? 0 : 1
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
      const rc = await speakViaHostScript(text, cfg, log)
      return rc
    }

    case 'look': {
      const question = args.join(' ') || '你看到了什么？用一两句话说明。'
      log.dumpConfig(redacted(cfg), CONFIG_SOURCES.size)
      const frame = await camera.grab({ question })
      if (!frame.ok) {
        log.warn('camera.unavailable', { reason: frame.reason })
        process.stdout.write(`眼睛没接上：${frame.reason}\n`)
        return 1
      }
      const r = await llm.chat(
        [
          { role: 'system', content: SYSTEM_PROMPT + ' 只描述画面里确实存在的东西。' },
          { role: 'user', content: question },
        ],
        { images: [frame.png.toString('base64')] },
      )
      process.stdout.write(`${r.text}\n`)
      return 0
    }

    case 'start': {
      log.dumpConfig(redacted(cfg), CONFIG_SOURCES.size)
      const r = await runDoctor(board, camera, cfg, log)
      log.error('start.not_ready', {
        missing: 'asr worker (M1) and turn loop (M2)',
        doctor_ok: r.ok,
        hint: 'M0 ships transport/health/CLI only; the voice loop arrives in M1/M2',
      })
      return 3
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
 * M0 playback path: reuse speak/scripts/run_donald.sh instead of a new synth.
 * It measures 3-6s for the first utterance (piper model load + one-time
 * /root/.config dir creation, see B17); a resident worker removes that in M1.
 * The script is pure ASCII and expects to be called with `bash` because files on
 * the C: mount have no executable bit.
 */
function speakViaHostScript(text, cfg, log) {
  const dir = process.env.DUCK_PKG_DIR || path.resolve(process.cwd(), '..')
  const script = path.join(dir, 'speak', 'scripts', 'run_donald.sh')
  if (!fs.existsSync(script)) {
    log.error('tts.script_missing', { script, hint: 'set DUCK_PKG_DIR to the duck package root' })
    return Promise.resolve(4)
  }
  log.req('tts.speak', { chars: text.length, vol: cfg.values['audio.volume'], engine: 'run_donald.sh' })
  return new Promise((resolve) => {
    const t0 = Date.now()
    const child = spawn('bash', [script, '-t', text, '--vol', String(cfg.values['audio.volume'])], {
      stdio: ['ignore', 'inherit', 'inherit'],
      env: process.env,
    })
    child.on('close', (code) => {
      log.res('tts.speak', { ms: Date.now() - t0, exit: code })
      resolve(code ?? 1)
    })
  })
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err) => {
    // F14: a crash must not be silent, and it must not write a logfile either.
    process.stderr.write(`duck-ai fatal: ${err?.stack ?? err}\n`)
    process.exit(1)
  },
)
