/**
 * The one place that decides how the duck makes sound.
 *
 * Modes (config `tts.mode`, see src/config.js for the measured reasons behind each):
 *   board      synthesise through the resident worker, then push + verify + play over the
 *              pool's single multiplexed connection. The default.
 *   synth-only synthesise, stay silent. For latency runs and quiet rooms.
 *   none       touch nothing on the board, report success instantly. To measure the model
 *              and the splitter without a speaker in the loop.
 *
 * `donald` -- the mode that shelled out to run_donald.sh, which shelled out to python -- is
 * gone, and an existing .env that still says so is mapped to `board` with a warning rather
 * than silently ignored: a config key that stops existing is how a person spends an evening
 * wondering why the duck stopped talking after an update.
 *
 * Before this file, mode was read in two places and one of them was missing the key
 * entirely, which is how "none" ended up driving the real speaker. Keep the switch
 * here and let the players only play.
 */
import { makeBoardPlayer } from './boardPlayer.js'
import { makeTtsDaemon } from './ttsDaemon.js'
import { Speaker } from './speaker.js'

/** A player that never touches anything, and says why on every sentence. */
function mutePlayer(reason, log, event = 'tts.muted') {
  log?.error?.(event, { reason })
  return {
    kind: 'muted',
    async play(text) {
      log?.warn?.('tts.play_refused', { reason, chars: String(text ?? '').length })
      return { ok: false, ms: 0, reason }
    },
    async abort() {
      return { killed: false, reason }
    },
  }
}

export function makePlayer(cfg, deps = {}) {
  const { values } = cfg
  // The CLI passes the logger with its dependencies, not inside cfg; reading only cfg
  // made every tts.* event silently vanish, which turned "why is the first sentence
  // slow" into guesswork. Accept either.
  const log = deps.log ?? cfg.log
  let mode = String(values['tts.mode'] || 'board').toLowerCase()
  if (mode === 'donald') {
    log?.warn?.('tts.mode_removed', {
      mode,
      using: 'board',
      why: 'run_donald.sh drove the python chain; the voice is node now and the board path reuses the connection',
    })
    mode = 'board'
  }
  if (!['board', 'synth-only', 'none'].includes(mode)) {
    log?.warn?.('tts.mode_unknown', { mode, using: 'board' })
    mode = 'board'
  }

  if (mode === 'none') {
    // Silence, to measure the model and the splitter without the speaker in the loop. It
    // reports success in zero time and says why: a stand-in that claimed to have spoken
    // would be worse than no player at all.
    log?.warn?.('tts.disabled', { mode, note: 'nothing will be heard on the board' })
    return {
      kind: 'none',
      async play() {
        return { ok: true, ms: 0, reason: 'tts_disabled' }
      },
      async abort() {
        return { killed: false, reason: 'tts_disabled' }
      },
    }
  }

  // `daemon: null` is a deliberate opt-out (tests, harness) and must be honoured as one;
  // `undefined` means "build one from config". There is exactly one synthesis path now, so
  // an opt-out here leaves the duck with no way to make audio -- which the players report
  // rather than route around.
  const daemon = deps.daemon === undefined ? makeTtsDaemon({ ...cfg, log }) : deps.daemon

  if (mode === 'synth-only') {
    if (!daemon) return mutePlayer('synth-only needs the resident worker (tts.resident=false?)', log, 'tts.synth_only_unavailable')
    const t0 = () => Date.now()
    return {
      kind: 'synth-only',
      daemon,
      async play(text, hooks = {}) {
        const start = t0()
        const d = await daemon.synth(text)
        if (!d.ok) return { ok: false, ms: Date.now() - start, reason: d.reason || 'synthesis failed' }
        hooks.onStart?.({ basis: 'synth_only', wav: d.wav, seconds: d.seconds })
        // ms is the synthesis cost, which is the only cost this mode has. It is also the
        // number the latency harnesses are here to measure, so it must not be a constant.
        return { ok: true, ms: d.ms, wav: d.wav, seconds: d.seconds, reason: '' }
      },
      async abort() {
        return { killed: false, reason: 'synth-only has nothing playing' }
      },
      close: () => daemon.close?.(),
      daemonStatus: () => daemon.status?.() ?? null,
    }
  }

  if (!deps.board) {
    // The board path is the only fast path there is now, and there is no shell fallback to
    // degrade to. Saying so once, loudly, beats a duck that murmurs nothing every sentence.
    return mutePlayer('tts.mode=board needs a transport pool', log, 'tts.board_player_unavailable')
  }
  if (!daemon) return mutePlayer('no synthesis worker (tts.resident=false?)', log, 'tts.synth_source_missing')
  log?.debug?.('tts.player', { mode, kind: 'board', resident: true })
  return makeBoardPlayer({ values, log, board: deps.board, daemon })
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
  // not also have to hold the player to stop a resident worker -- a leaked worker outlives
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
