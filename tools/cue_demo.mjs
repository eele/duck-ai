// Make the duck say one connection prompt, right now, from a terminal.
//
//   node tools/cue_demo.mjs bt_gone|bt_arrived
//
// This is the human verification step for the cue feature. The unit tests can prove which
// command is built and in which order; only this proves that the bytes reach this particular
// board, that the built-in output is what answers, and that a person standing next to the duck
// hears the line the console claims it said. It goes through makeBtCues, so it exercises the
// real path - upload, digest check, explicit sink, busy-wait - and not a re-implementation.
import { loadConfig } from '../src/config.js'
import { Board } from '../src/transport/pool.js'
import { Logger } from '../src/log.js'
import { makeBtCues, cueIds } from '../src/speak/cues.js'

const id = String(process.argv[2] || '')
if (!cueIds().includes(id)) {
  console.error(`usage: node tools/cue_demo.mjs <${cueIds().join('|')}>`)
  process.exit(2)
}

const cfg = loadConfig()
// A Logger of the same shape the server builds, because the reason a cue did not play is in the
// warn line (`cue.play_failed` carries the board's last words), and a demo that hides the warn
// output is how you end up debugging by guessing.
const log = new Logger({ level: cfg.values['log.level'] })
const board = new Board({ values: cfg.values, log })
const cues = makeBtCues({ board, log, values: cfg.values, speaker: { idle: () => true } })
// A demo that reported success whether or not the clip played would be worse than no demo, so
// the returned reason is the exit code.
const why = await cues.fire(id, 'demo')
console.log(why ? `NOT PLAYED: ${why}` : `played ${id}`)
console.log(`stats: ${JSON.stringify(cues.stats)}`)
process.exit(why ? 1 : 0)
