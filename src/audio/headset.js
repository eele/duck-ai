/**
 * Making the headset microphone exist, not just noticing that it does not.
 *
 * `start airpods` used to probe for a `bluez_input` node, find nothing, and exit 4 with
 * "耳机没连". That is technically accurate and useless: the fix is one command, the duck
 * cannot run it itself, and a person reading that message has to go find the shell script
 * that does. This module runs the script that already carries the hard-won sequence.
 *
 * Why a script and not JS: `asr/scripts/bt_ensure.sh` encodes things that were each paid
 * for in a broken evening -- connecting without re-pairing (bt_connect.sh would `remove`
 * the device and clear the link key), switching the card profile to
 * `headset-head-unit-msbc` because a connected headset often lands on a2dp-sink and never
 * grows an input node at all, retries spaced for the phone to release the link, and a
 * three-way diagnosis when it still fails. Reimplementing that here would give us two
 * definitions of "get the headset back", which is how the shell version stops being true.
 *
 * The script prints instructions meant to be acted on *while it runs* ("put the headphones
 * on, disconnect them from your phone"), so its output is streamed rather than captured
 * and logged at the end.
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { findScript } from '../transport/scripts.js'
import { childEnv } from '../transport/childEnv.js'

/**
 * Locate bt_ensure.sh. `pkgDir` stays in the signature because callers pass it, and is
 * deliberately ignored: the script lives in this repository's scripts/ now, so a
 * caller-supplied root is a second opinion nobody asked for. An explicit override still wins --
 * an operator testing a modified copy has to be able to point at it.
 */
export function findBtEnsureScript(pkgDir, override = '') { // eslint-disable-line no-unused-vars
  if (override && existsSync(override)) return { script: override, dir: path.dirname(override), tried: [override] }
  const found = findScript('bt_ensure.sh')
  return { ...found, override: override || '' }
}

/**
 * Should this run try to connect a headset at all, and with how much patience?
 *
 * Pure on purpose: the question "will `start` sit here for a minute reconnecting Bluetooth"
 * is answered by this function and by nothing else, so it needs to be checkable without a
 * board. Explicit headset input gets the script's full retry budget; `auto` gets one round,
 * because `auto` also means "and if it is not there, use the board mic" and should not buy
 * a minute of waiting first.
 *
 * @param {string} input 'airpods' | 'onboard' | 'auto' | ...
 * @param {Record<string, unknown>} values config values
 * @returns {null | {rounds: number, each: number, strict: boolean}}
 */
/**
 * Which argument words mean "this input is not a headset, do not go looking for one".
 * Exported because the console has to explain *why* no connect was attempted, and a second
 * copy of this list in src/index.js is how an alias gets honoured in one file and ignored in
 * the other (`start builtin` reporting "startup connect is disabled" while it never wanted a
 * headset would send the operator to the wrong switch).
 */
export const ONBOARD_INPUTS = ['onboard', 'builtin', 'mic', 'aic3104']

/** @param {string} input */
export function wantsHeadset(input) {
  const mode = String(input ?? 'auto').toLowerCase()
  return mode !== 'auto' && !ONBOARD_INPUTS.includes(mode)
}

export function planBtEnsure(input, values) {
  if (values['listen.btEnsure'] === false) return null
  const mode = String(input ?? 'auto').toLowerCase()
  if (ONBOARD_INPUTS.includes(mode)) return null
  const strict = wantsHeadset(mode)
  // Empty or nonsense falls back to the mode's own numbers; see the config comment for what
  // happens when a flat schema default shadows that fallback.
  const positive = (raw, fallback) => {
    const n = Number(raw)
    return Number.isFinite(n) && n > 0 ? n : fallback
  }
  const rounds = positive(values['listen.btRounds'], strict ? 3 : 1)
  const each = positive(values['listen.btEach'], strict ? 12 : 8)
  return { rounds: Math.max(1, rounds), each: Math.max(3, each), strict }
}

/**
 * Per-round cost the script pays on top of the `each` wait, in ms.
 *
 * Measured 2026-12-31 with rounds=3 each=12: a round against an unreachable headset took ~46 s,
 * not the 15 s the old formula (`rounds * (each + 3) + 90`) allowed. The gap is not the wait:
 * it is `bluetoothctl --timeout 15 connect` plus about six SSH round trips per round (probe,
 * paired?, connect, profile switch, node list, state), each paying connection and command time.
 * The guard that trips first turns "the buds are asleep, here is what to do" into "连接尝试超时,
 * 已中止" -- and the actionable diagnosis is exactly what the run was for.
 */
export const BT_ROUND_SLACK_MS = 40_000

/**
 * The wall-clock budget for a connect sequence: the retries the person asked for, the per-round
 * overhead above, and a margin, so that a *hung ssh session* is what trips the guard and not a
 * retry that was about to succeed.
 *
 * @param {number} rounds
 * @param {number} each seconds waited per round
 * @returns {number} milliseconds
 */
export function btBudgetMs(rounds, each) {
  return rounds * (each * 1000 + BT_ROUND_SLACK_MS) + 30_000
}

/**
 * Run the connect sequence. Never throws: a missing script, a non-zero exit and a timeout
 * all come back as {ok:false, note}, because the caller has a fallback path (the onboard
 * mic) or a message to show, and neither is an exception.
 *
 * @param {{script: string, rounds?: number, each?: number, log?: any, env?: Record<string,string>,
 *          timeoutSec?: number, onLine?: (line: string) => void}} opts
 */
export async function ensureHeadset(opts) {
  const { script, rounds = 3, each = 12, log, values, env, timeoutSec = 0, onLine } = opts
  if (!script || !existsSync(script)) {
    return { ok: false, code: -1, out: '', note: '找不到 bt_ensure.sh（设 DUCK_BT_ENSURE 或检查包目录）' }
  }
  const budget = timeoutSec > 0 ? timeoutSec * 1000 : btBudgetMs(rounds, each)
  log?.info?.('bt.ensure.begin', { script, rounds, each, budget_ms: budget })
  const out = []
  const started = Date.now()
  return await new Promise((resolve) => {
    const child = spawn('bash', [script, String(rounds), String(each)], {
      // The helper needs the board address, the SSH password helper and the headset MAC, and
      // all three are config values: `.env` fills an object, a spawned script reads the
      // environment, so without this mapping the script legitimately reports "no MAC" while
      // the MAC sits in .env. Hence `values` rather than an env bag at the call site.
      env: env ?? childEnv(values ?? {}),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let timer = null
    const finish = (r) => {
      if (timer) clearTimeout(timer)
      timer = null
      log?.[r.ok ? 'info' : 'warn']?.('bt.ensure', { ...r, ms: Date.now() - started, rounds, each })
      resolve(r)
    }
    const onData = (buf) => {
      const text = String(buf)
      for (const line of text.split('\n')) {
        const s = line.trimEnd()
        if (!s) continue
        out.push(s)
        // The script's guidance is only useful if it arrives while the person can still
        // act on it; buffering it until exit is how you end up telling them to put the
        // headphones on 40 seconds after the retries gave up.
        try { onLine?.(s) } catch { /* a console that threw must not cancel the retry loop */ }
      }
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    // The script has its own timeouts, but a dropped SSH session can leave it reading
    // forever, and "start is stuck" is a worse report than "connect failed".
    timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish({ ok: false, code: -1, out: out.join('\n').slice(-2000), note: `连接尝试超时 ${Math.round(budget / 1000)}s，已中止` })
    }, budget)
    child.on('error', (e) => finish({ ok: false, code: -1, out: out.join('\n').slice(-2000), note: `无法启动 ${script}: ${e.message}` }))
    child.on('close', (code) => {
      const text = out.join('\n')
      finish({
        ok: code === 0,
        code,
        out: text.slice(-2000),
        // 2 is the script's "I tried and here is why" code; its diagnosis is the part the
        // operator needs, so it is lifted into the note instead of buried in out.
        note: code === 0 ? 'headset input node is up'
          : (text.split('\n').filter((l) => l.trim()).slice(-3).join(' / ') || `bt_ensure.sh exit ${code}`),
      })
    })
  })
}
