/**
 * The one place that decides how the duck makes sound.
 *
 * Modes (config `tts.mode`, see src/config.js for the measured reasons behind each):
 *   donald     run_donald.sh end to end. Reference path, slowest: four cold SSH
 *              round trips per sentence.
 *   board      synthesise locally, then push + verify + play over the pool's single
 *              multiplexed connection.
 *   synth-only synthesise, stay silent.
 *   none       touch nothing on the board.
 *
 * Before this file, mode was read in two places and one of them was missing the key
 * entirely, which is how "none" ended up driving the real speaker. Keep the switch
 * here and let the players only play.
 */
import { findScript, makeHostPlayer } from './hostTts.js'
import { makeBoardPlayer } from './boardPlayer.js'
import { makeTtsDaemon } from './ttsDaemon.js'
import { Speaker } from './speaker.js'

export function makePlayer(cfg, deps = {}) {
  const { values } = cfg
  // The CLI passes the logger with its dependencies, not inside cfg; reading only cfg
  // made every tts.* event silently vanish, which turned "why is the first sentence
  // slow" into guesswork. Accept either.
  const log = deps.log ?? cfg.log
  const mode = String(values['tts.mode'] || 'donald').toLowerCase()
  if (!['donald', 'board', 'synth-only', 'none'].includes(mode)) {
    log?.warn?.('tts.mode_unknown', { mode, using: 'donald' })
  }
  if (mode === 'board') {
    if (!deps.board) {
      // Degrade visibly rather than silently: the board path is the fast one, but a
      // missing pool means no fast path, and a duck that says nothing looks broken.
      log?.warn?.('tts.board_player_unavailable', { fallback: 'donald', why: 'no transport pool passed in' })
      return makeHostPlayer(cfg, deps)
    }
    const script = findScript(values['transport.pkgDir'])
    if (!script.script) {
      log?.error?.('tts.script_missing', { looked: script.dir, hint: 'set DUCK_PKG_DIR to the duck package root' })
      return makeHostPlayer(cfg, deps)
    }
    // Only the board path times synthesis on its own, so only it can use the resident
    // worker. `daemon: null` is a deliberate opt-out (tests, harness); `undefined` means
    // "build one from config".
    const daemon = deps.daemon === undefined ? makeTtsDaemon({ ...cfg, log }) : deps.daemon
    log?.debug?.('tts.player', { mode, kind: 'board', script: script.script, resident: !!daemon })
    return makeBoardPlayer({ values, log, board: deps.board, script: script.script, daemon })
  }
  return makeHostPlayer(cfg, deps)
}

/**
 * Build a speaker from effective config. It lives next to the mode dispatcher because
 * that is where the knowledge of "what does speaking on this setup mean" sits -- and
 * because a CLI-local copy left every other entry point (the latency harness, the
 * voice loop) free to build a speaker slightly differently, which is how a benchmark
 * ends up measuring a program that is not the product.
 */
export function makeSpeaker(cfg, board, log) {
  const player = makePlayer(cfg, { board, log })
  const speaker = new Speaker({ player, log, guardS: Number(cfg.values['audio.guardS']) })
  // Shutdown hangs off the object that plays, because whoever holds the speaker should
  // not also have to hold the player to stop a python worker -- a leaked worker outlives
  // the program with the models still in RAM.
  speaker.close = async () => {
    try {
      await player.close?.()
    } catch (e) {
      log?.warn?.('tts.close_failed', { err: String(e?.message ?? e) })
    }
  }
  speaker.daemonStatus = () => player.daemonStatus?.() ?? null
  return speaker
}
