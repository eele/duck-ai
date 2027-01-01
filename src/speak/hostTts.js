/**
 * TTS player that reuses speak/scripts/run_donald.sh.
 *
 * This is the M1 path, deliberately not a new synthesiser: the script already
 * handles the HTTP speech service, the Donald Duck DSP chain, the board-side tmpfs
 * handoff and
 * playback, and it has been exercised on this hardware for weeks. The price is a
 * cost. The measured breakdown of one sentence, corrected 2026-12-27 (the older
 * "3-6 s warm-up" note in B17 was wrong under current conditions): synthesis
 * is 0.81 s and 0.84 s on two consecutive cold processes, while the board side
 * spends roughly a second each on an un-reused SSH auth round trip for the
 * reachability check, the push, the md5 read-back and the playback command. That is
 * why tts.mode=board exists: the fix is connection reuse, not a resident synth.
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { pkgRoots } from '../transport/pkgroots.js'

export function findScript(explicitDir) {
  // Every root, not just the first: the package moved under duck-archive/ and an operator's shell
  // may still export the pre-move DUCK_PKG_DIR.
  const roots = pkgRoots(explicitDir)
  for (const dir of roots) {
    const script = path.join(dir, 'speak', 'scripts', 'run_donald.sh')
    if (fs.existsSync(script)) return { dir, script }
  }
  return { dir: roots[0] ?? '', script: '' }
}

/**
 * @param {{values: Record<string, any>, log?: any}} cfg
 * @param {{board?: import('../transport/pool.js').Board}} [deps]
 */
export function makeHostPlayer({ values, log }, deps = {}) {
  const found = findScript(values['transport.pkgDir'])
  if (!found.script) {
    log?.error?.('tts.script_missing', { hint: 'set DUCK_PKG_DIR to the duck package root', looked: found.dir })
  }
  const vol = Number(values['audio.volume'])
  // tts.mode is honoured here, not just documented in config: before this, `none`
  // still drove the real speaker.
  const mode = String(values['tts.mode'] || 'donald').toLowerCase()
  if (mode === 'none') {
    // Silence, to measure the model and the splitter without the speaker in the
    // loop. It reports success in zero time and says why: a stand-in that claimed
    // to have spoken would be worse than no player at all.
    log?.warn?.('tts.disabled', { mode, note: 'nothing will be heard on the board' })
    return {
      script: '',
      async play() {
        return { ok: true, ms: 0, reason: 'tts_disabled' }
      },
      async abort() {
        return { killed: false, reason: 'tts_disabled' }
      },
    }
  }
  // Synthesise without playing: same cost profile minus the speaker, for latency
  // runs and quiet rooms. The script owns the behaviour (--no-play).
  const extra = mode === 'synth-only' ? ['--no-play'] : []
  if (mode !== 'donald' && mode !== 'synth-only') log?.warn?.('tts.mode_unknown', { mode, using: 'donald' })
  /** In-flight child, so stopAll() can actually silence the duck. */
  let child = null

  return {
    script: found.script,
    /** @param {string} text @returns {Promise<{ok:boolean, ms:number, reason?:string, exit?:number}>} */
    play(text, hooks = {}) {
      const t0 = Date.now()
      if (!found.script) return Promise.resolve({ ok: false, ms: 0, reason: 'run_donald.sh not found' })
      return new Promise((resolve) => {
        // Called through `bash` because files on the C: mount have no executable
        // bit, and the script itself is pure ASCII for PowerShell 5.1's sake.
        child = spawn('bash', [found.script, '-t', text, '--vol', String(vol), ...extra], {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: process.env,
        })
        let tail = ''
        let err = ''
        let sawStart = false
        child.stdout.on('data', (c) => {
          const chunk = c.toString()
          tail = (tail + chunk).slice(-700)
          // duckplay now announces PLAY_STARTED before the blocking player runs, so
          // first audio is timed when the duck opens its beak, not when it shuts.
          if (!sawStart && /PLAY_STARTED|PLAY_DONE/.test(chunk)) {
            sawStart = true
            hooks.onStart?.({ basis: 'script_marker' })
          }
        })
        // stderr is where duckssh.sh writes the reason it gave up. The previous line
        // called a logger method that does not exist, so every explanation was
        // discarded and a failed playback showed up only as a mystery exit code.
        child.stderr.on('data', (c) => {
          err = (err + c.toString()).slice(-700)
        })
        child.on('error', (e) => {
          child = null
          resolve({ ok: false, ms: Date.now() - t0, reason: e.message })
        })
        child.on('close', (code) => {
          child = null
          // The exit code is the contract; PLAY_DONE is the script's own word that
          // audio reached the board. Success without that word is only possible with
          // an older copy of run_donald.sh, so it warns rather than fails -- and a
          // zero exit with no audio stays visible either way.
          const confirmed = tail.includes('PLAY_DONE') || tail.includes('NO_PLAY_DONE')
          const ok = code === 0
          const ms = Date.now() - t0
          if (ok && !confirmed) log?.warn?.('tts.no_completion_marker', { ms, tail: tail.slice(-90) })
          if (!ok) log?.warn?.('tts.play_failed', { exit: code ?? -1, ms, stderr: err.slice(-300), stdout: tail.slice(-200) })
          resolve({
            ok,
            ms,
            exit: code ?? -1,
            confirmed,
            reason: ok ? '' : err.trim() ? `stderr: ${err.slice(-220)}` : tail.slice(-160),
          })
        })
      })
    },
    /** Local stop, decision D3 step 2: kill the board-side player. */
    async abort() {
      if (child) {
        try {
          child.kill('SIGKILL')
        } catch {
          /* already gone */
        }
      }
      if (!deps.board) return { killed: false, reason: 'no board handle' }
      // Same bracket trick as boardPlayer: -f 'pw-play' also matches the remote shell
      // that runs the pkill, which takes the SSH session down with it.
      const r = await deps.board.exec("pkill -f '[p]w-play' ; echo DONE_$?", { label: 'tts.abort', timeout: 10 })
      return { killed: r.text.includes('PKILLED'), reason: r.text.slice(0, 60) }
    },
  }
}
