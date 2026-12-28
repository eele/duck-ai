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
 * Synthesis has two backends, and both are the duck's real voice. The resident worker
 * (tts.resident, default) keeps the Donald DSP chain and its numpy warm-up loaded;
 * synthesis is one HTTP round trip per sentence, so the worker no longer holds a model: 1063 ms ->
 * 160-230 ms per sentence, with the DSP stage verified byte-identical against
 * donald.py + gain.py on the same input. `run_donald.sh` is the fallback and is still
 * what runs when the worker is unavailable. What must not happen is the voice depending
 * on which of the two is live, so the semitones/timing/peak come from config and are
 * passed to both paths.
 *
 * The playback command is built by `playCommand`, one round trip that verifies
 * the transfer before making any sound (a truncated /tmp file must never play)
 * and announces itself before the blocking player starts, so the caller can time
 * first audio instead of last audio.
 */
import { spawn } from 'node:child_process'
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

/** Parse run_donald.sh's --no-play output into the wav it produced. */
export function parseSynthOutput(stdout) {
  const m = /--no-play：文件在 (\S+\.wav)/.exec(stdout ?? '')
  if (m) return { ok: true, wav: m[1] }
  const done = /本地成品:\s*\n\s*\d+ bytes\s+(\S+\.wav)/.exec(stdout ?? '')
  if (done) return { ok: true, wav: done[1] }
  return { ok: false, wav: '', reason: stdout ? stdout.slice(-200) : 'no output from the synth script' }
}

/**
 * The CLI arguments that define the voice, derived from config.
 *
 * Extracted from makeBoardPlayer because an inline array is invisible to tests: the last
 * time a voice parameter was added, the shell path silently kept using the old recipe and
 * nobody noticed until somebody listened. "Does the shell path carry the whole recipe" is
 * a one-line assertion, but only if the array can be built without a board.
 */
export function dspArgsFor(values) {
  return [
    // The same recipe the resident worker is given. If the shell path carried a subset,
    // the duck's voice would depend on whether a helper process happens to be alive, and
    // no log line would say so.
    '--url', String(values['tts.url'] ?? 'http://tts-host-redacted:8080'),
    '--rate', String(values['tts.rate'] ?? 1),
    '--semitones', String(values['tts.semitones'] ?? 7),
    '--timing', String(values['tts.timing'] ?? 1),
    '--vibrato', String(values['tts.vibrato'] ?? 20),
    '--rasp', String(values['tts.rasp'] ?? 0.012),
    '--boost-db', String(values['tts.boostDb'] ?? 5),
    '--peak', String(values['audio.peak'] ?? 0.95),
  ]
}

export function makeBoardPlayer({ values, log, board, script, synth: synthOverride, daemon }) {
  if (!board) throw new Error('board player needs a board (transport pool)')
  // The seam exists for tests and for the resident worker: the push / verify / play
  // choreography below is the part worth testing, and it must not depend on reaching a
  // speech service.
  const synth = synthOverride ?? null
  if (!synth && !script) throw new Error('board player needs the run_donald.sh path')
  const vol = Number(values['audio.volume'])
  const synthTimeout = Math.round(Number(values['transport.ttsTimeout'] ?? 30) * 1000)
  const playTimeout = Math.round(Number(values['transport.playTimeout'] ?? 60) * 1000)
  const dspArgs = dspArgsFor(values)

  /** Synthesize only. The scripts own the voice; we only ask for the file. */
  const spawnSynth = (text) =>
    new Promise((resolve) => {
      const t0 = Date.now()
      const child = spawn('bash', [script, '-t', text, '--vol', String(vol), ...dspArgs, '--no-play'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: process.env,
      })
      let out = ''
      let err = ''
      child.stdout.on('data', (c) => {
        out = (out + c.toString()).slice(-1600)
      })
      child.stderr.on('data', (c) => {
        err = (err + c.toString()).slice(-700)
      })
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
      }, synthTimeout)
      child.on('error', (e) => {
        clearTimeout(timer)
        resolve({ ok: false, wav: '', ms: Date.now() - t0, reason: String(e?.message ?? e) })
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        const parsed = parseSynthOutput(out)
        const ok = code === 0 && parsed.ok
        if (!ok) log?.warn?.('tts.synth_failed', { exit: code ?? -1, stderr: err.slice(-240), stdout: (parsed.reason ?? '').slice(-160) })
        resolve({ ok, wav: parsed.wav, ms: Date.now() - t0, via: 'shell', reason: ok ? '' : parsed.reason || `synth exit ${code}` })
      })
    })

  const runSynth = synth ? (text) => Promise.resolve(synth(text)) : spawnSynth

  /**
   * Resident worker first, shell path on any refusal -- including a worker that never
   * started. Silence is the only unacceptable outcome here, so the fallback is
   * per-sentence and permanent switching-off is the worker's own decision (it counts
   * its failed starts), not something this file gets to forget about.
   */
  const synthesize = async (text) => {
    if (synth) return runSynth(text)
    if (!daemon) return runSynth(text)
    const d = await daemon.synth(text)
    if (d.ok) return { ok: true, wav: d.wav, ms: d.ms, seconds: d.seconds, via: 'daemon', reason: '' }
    log?.debug?.('tts.daemon_fallback', { reason: d.reason, status: daemon.status?.() })
    const s = await runSynth(text)
    return { ...s, via: 'shell-after-daemon', daemonReason: d.reason }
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

    /** What the resident worker did: requests served, fallbacks taken, noise lines. */
    daemonStatus() {
      return daemon ? (daemon.status?.() ?? { alive: false }) : null
    },
  }
}
