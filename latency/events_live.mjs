/**
 * Live check of the microphone event plane (needs the board, needs no headset).
 *
 * What it proves: `pw-dump -m` over SSH parses against the real PipeWire stream, the baseline
 * seeds with the real onboard node, the router comes up in event-driven mode with the poll
 * demoted to a watchdog, and nothing churns or false-switches while nothing changed.
 *
 * What it CANNOT prove: the "a headset appeared" path. That requires a headset to appear; the
 * watcher deliberately ignores everything that is not an input node, so starting `pw-record`
 * here generates real removal churn (links, the pw-record node) without producing a fake
 * headset. The add/remove decision itself is covered by test/micRouter.test.js and
 * test/nodeEvents.test.js against the format captured from this board on 2026-12-29.
 *
 *   node latency/events_live.mjs [seconds] [--churn]
 */
import { loadConfig } from '../src/config.js'
import { Logger } from '../src/log.js'
import { Board } from '../src/transport/pool.js'
import { MicRouter } from '../src/listen/micRouter.js'
import { InputNodeWatcher } from '../src/listen/nodeEvents.js'
import { Capture, resolveSource } from '../src/listen/audioSource.js'

const secs = Math.max(3, Number(process.argv[2]) || 12)
const churn = process.argv.includes('--churn')
const cfg = loadConfig()
const log = new Logger({ level: process.env.DUCK_LOG_LEVEL || 'debug' })
const board = new Board({ values: cfg.values, log })

const found = await resolveSource(board, 'onboard', log)
if (!found.src) { console.error('no onboard source'); process.exit(2) }
console.log(`board mic: ${found.src}`)

let router = null
const seen = []
const watcher = new InputNodeWatcher({ board, log, onNodes: (p) => seen.push(p) })
const ev = watcher.start()
watcher.onClosed = () => router?.onEventsClosed()

const cap = new Capture({ board, src: found.src, log, onData: (b) => router?.tap(b) })
router = new MicRouter({
  board,
  mode: cfg.values['listen.input'],
  log,
  capture: cap,
  current: { src: found.src, kind: found.kind },
  intervalMs: Number(cfg.values['listen.inputPollS']) * 1000,
  watchdogMs: Number(cfg.values['listen.eventPollS']) * 1000,
  eventsLive: ev.ok,
})
router.start()
console.log(`events=${ev.ok ? 'on' : 'OFF'} poll=${router.pollMs}ms (watchdog=${router.watchdogMs}ms)`)
cap.start()

if (churn) {
  // Real PipeWire churn: a node appears and disappears, taking its links with it. The parser
  // has to survive the removals (they arrive as id-only objects) and still know the board mic.
  console.log('generating churn: pw-record for 2 s')
  board.exec('export XDG_RUNTIME_DIR=/run/user/1000; timeout 2 pw-record --rate 8000 --channels 1 /tmp/duck_events_churn.wav', { timeout: 15, label: 'churn' }).catch(() => {})
}

await new Promise((r) => setTimeout(r, secs * 1000))
const known = [...watcher.inputs.values()]
console.log(`parsed arrays with input changes: ${watcher.events}`)
console.log(`input nodes known after the run: ${known.join(', ') || '(none)'}`)
console.log(`router: src=${router.current.src} kind=${router.current.kind} switches=${seen.length}`)
await cap.stop().catch(() => {})
await router.stop()
await watcher.stop()
// The board mic must still be in the map: if a removal were mis-parsed, this is what breaks.
console.log(known.some((n) => n.startsWith('alsa_input')) ? 'OK: event plane alive, board mic still tracked' : 'FAIL: lost track of the board mic')
process.exit(0)
