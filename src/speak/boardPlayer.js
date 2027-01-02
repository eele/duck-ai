/**
 * Board player: synthesise here, then push and play over the multiplexed pool.
 *
 * This exists because of a measurement, not a hunch. The same sentence through
 * run_donald.sh costs 8.1 s to first audio and breaks down as:
 *
 *   synthesis            0.81 s   (two consecutive cold processes: 0.81 / 0.84 s)
 *   duckssh 'echo SSH_OK' ~1.0 s   (fresh auth, no reuse)
 *   scp push              ~1.0 s
 *   md5 read-back         ~1.0 s
 *   volume + play         ~1.0 s + the clip's own duration
 *
 * So the cold-start myth (B17) was wrong: the speech service is not the bottleneck, four
 * un-multiplexed SSH round trips are. The pool already keeps one ControlMaster
 * alive (2108 ms cold, 46 ms warm), which collapses three of those.
 *
 * Synthesis has one backend now: the resident node worker (tts.resident). It used to be two
 * -- the worker, and `run_donald.sh` shelling out to python as a per-sentence fallback. The
 * shell path is gone because the thing it was falling back to no longer exists: the Donald
 * chain is node code in this repo (src/speak/dsp.js, gain.js), so a fallback would have been
 * a second *copy* of the voice rather than a second route to it, and two copies of a voice
 * definition is how you get a duck that sounds different depending on which helper happened
 * to be alive. A failed synthesis is therefore reported as a failure (D12: there is no local
 * synthesis behind this), never papered over.
 *
 * The playback command is built by `playCommand`, one round trip that verifies
 * the transfer before making any sound (a truncated /tmp file must never play)
 * and announces itself before the blocking player starts, so the caller can time
 * first audio instead of last audio.
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

/** md5 of the bytes we are about to push -- the board must agree on them. */
function md5File(p) {
  try {
    return createHash('md5').update(fs.readFileSync(p)).digest('hex')
  } catch {
    return ''
  }
}

/**
 * The remote command for one utterance: verify, then play.
 * Written as a pure function so the ordering is testable without a board.
 * @param {string} base filename already in the board's /tmp
 * @param {{vol: number|string, md5?: string}} opts
 */
export function playCommand(base, { vol, md5 }) {
  const v = String(vol)
  const lines = [
    'export XDG_RUNTIME_DIR=/run/user/1000',
    // The transfer gate. md5 was computed host-side from the same bytes we pushed;
    // a mismatch means a partial file, and partial audio is worse than silence.
    md5 ? `h=$(md5sum "/tmp/${base}" | cut -c1-32); [ "$h" = "${md5}" ] || { echo "MD5_MISMATCH $h"; exit 4; }; echo MD5_OK` : 'echo MD5_SKIPPED',
    // Sink number is looked up every time on purpose: the node id changes when
    // Bluetooth comes and goes, and a cached id plays into a dead sink.
    "N=$(wpctl status | grep -oE '[0-9]+\\. Built-in Audio Stereo' | grep -oE '^[0-9]+' | head -1)",
    '[ -n "$N" ] || { echo SINK_NOT_FOUND; exit 3; }',
    `wpctl set-volume "$N" ${v} > /dev/null && wpctl get-volume "$N"`,
    // Announce before blocking: the caller measures first audio off this line.
    'echo PLAY_STARTED',
    `pw-play "/tmp/${base}" && echo PLAY_DONE`,
  ]
  return lines.join('\n')
}

/**
 * The voice recipe lives in one place: `dspRequestFor` in ttsDaemon.js, which is what the
 * worker is configured with. It used to be mirrored here as `dspArgsFor` for the shell path,
 * with a test walking the flags -- the mirror is exactly what that test existed to police, and
 * deleting the second copy is a better answer than testing that two copies agree.
 */
export function makeBoardPlayer({ values, log, board, synth: synthOverride, daemon }) {
  if (!board) throw new Error('board player needs a board (transport pool)')
  // The seam exists for tests and for the resident worker: the push / verify / play
  // choreography below is the part worth testing, and it must not depend on reaching a
  // speech service.
  const synth = synthOverride ?? null
  if (!synth && !daemon) {
    throw new Error('board player needs a synthesis source: pass a daemon (makeTtsDaemon) or a synth function')
  }
  const vol = Number(values['audio.volume'])
  const playTimeout = Math.round(Number(values['transport.playTimeout'] ?? 60) * 1000)
  // Which pitch shifter this player asked the worker to use, and whether that came from
  // config or from dsp.js's default. Kept next to the failure log below because the two
  // answers can disagree, and the disagreement is the diagnosis: dsp.js now names the binary
  // that actually failed to spawn, and "the name that failed" is either `rubberband` (=> the
  // package is not installed) or a path (=> `tts.rubberband` points at nothing). Measured
  // 2027-01-02: with neither side printing a name, the ENOENT sentence cost a detour through
  // dspRequestFor to work out which program had been asked for.
  const rbConfigured = !!String(values['tts.rubberband'] || '')
  const rbBinary = rbConfigured ? String(values['tts.rubberband']) : 'rubberband'

  /**
   * One sentence of audio, from the worker. A refusal is returned as a failure: the
   * per-sentence fallback used to be the shell path, and there isn't one any more (see the
   * header). Falling back to nothing and saying so is the honest version.
   */
  const synthesize = async (text) => {
    if (synth) return { ...(await synth(text)), via: 'injected' }
    const d = await daemon.synth(text)
    if (d.ok) return { ok: true, wav: d.wav, ms: d.ms, seconds: d.seconds, via: 'daemon', reason: '' }
    log?.warn?.('tts.synth_failed', {
      reason: d.reason,
      binary: rbBinary,
      binary_from: rbConfigured ? 'config:tts.rubberband' : 'default',
      status: daemon.status?.(),
    })
    return { ok: false, wav: '', ms: d.ms, via: 'daemon', reason: d.reason || 'worker refused the request' }
  }

  return {
    kind: 'board',
    /**
     * @param {string} text
     * @param {{onStart?: (info: {basis: string}) => void}} [hooks]
     */
    async play(text, hooks = {}) {
      const t0 = Date.now()
      const s = await synthesize(text)
      if (!s.ok) return { ok: false, ms: Date.now() - t0, stage: 'synth', reason: s.reason, via: s.via }

      const base = path.basename(s.wav)
      const md5 = md5File(s.wav)
      const put = await board.put(s.wav, { label: 'tts.put' })
      if (put.code !== 0) {
        return { ok: false, ms: Date.now() - t0, stage: 'put', reason: `push exit ${put.code}` }
      }
      const putMs = put.ms

      // One round trip does the verification and the playback. It goes through the
      // raw channel on purpose: the text helper pipes ssh through `tr`, which is
      // block-buffered when stdout is not a terminal, so PLAY_STARTED arrived in the
      // final flush -- 1 ms before the whole command returned, measuring the clip's
      // length instead of the moment the duck opened its beak. Raw bytes stream.
      let sawStart = false
      const r = await board.bin(playCommand(base, { vol, md5 }), {
        timeoutMs: playTimeout,
        label: 'tts.play',
        onStdout: (chunk) => {
          if (sawStart) return
          if (/PLAY_STARTED|PLAY_DONE/.test(chunk.toString())) {
            sawStart = true
            hooks.onStart?.({ basis: 'board_marker' })
          }
        },
      })
      const text0 = r.buf ? r.buf.toString('utf8') : ''
      if (/MD5_MISMATCH/.test(text0)) {
        return { ok: false, ms: Date.now() - t0, stage: 'verify', reason: 'board md5 mismatch, refused to play' }
      }
      if (/SINK_NOT_FOUND/.test(text0)) {
        return { ok: false, ms: Date.now() - t0, stage: 'sink', reason: 'no Built-in Audio Stereo sink on the board' }
      }
      const ok = r.code === 0 && /PLAY_DONE/.test(text0)
      if (ok) hooks.onStart?.({ basis: 'play_returned' })
      if (!ok) log?.warn?.('tts.play_failed', { exit: r.code, ms: Date.now() - t0, out: text0.slice(-200) })
      return { ok, ms: Date.now() - t0, via: s.via ?? 'shell', synthMs: s.ms, putMs, playMs: r.ms, reason: ok ? '' : text0.slice(-160) }
    },

    /** Stop the current utterance: kill pw-play on the board and trust nothing. */
    async abort() {
      try {
        // The bracket keeps pkill from matching the very shell that runs it: the
        // remote command line contains the pattern, so a plain -f match kills the
        // session that is answering us and ssh reports 255. Seen in the 20-turn run.
        const r = await board.exec('pkill -f "[p]w-play /tmp/" ; echo DONE_$?', { timeout: 10, label: 'tts.abort' })
        const code = /DONE_(\d+)/.exec(r.text ?? '')
        const killed = code && (code[1] === '0' || code[1] === '1') && r.code === 0
        log?.info?.('tts.abort', { exit: r.code, pkill: code ? code[1] : 'n/a', ms: r.ms })
        // pkill exits 1 when nothing matched: silence is a legitimate answer, an ssh
        // failure is not, and the two must not look the same in the log.
        return {
          killed: code?.[1] === '0',
          reason: r.code === 0 ? (code?.[1] === '0' ? 'pw-play killed' : 'nothing playing') : `ssh exit=${r.code}`,
        }
      } catch (e) {
        return { killed: false, reason: String(e?.message ?? e) }
      }
    },

    /** Release the resident worker. Safe to call twice; never blocks a shutdown. */
    async close() {
      await daemon?.close?.()
    },

    /** What the resident worker did: requests served, sentences that produced no audio, noise lines. */
    daemonStatus() {
      return daemon ? (daemon.status?.() ?? { alive: false }) : null
    },
  }
}
