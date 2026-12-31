/**
 * Listening: the board's microphone pushed over SSH into the sandbox ASR worker.
 *
 * Division of labour (it stays this way on purpose):
 *
 *   board    capture only -- pw-record of one named PipeWire node, raw s16le mono
 *            16 kHz on stdout. Nothing is recognised up there, nothing is stored.
 *   sandbox  asr_live.py: Silero VAD, the streaming X-ASR engine for partials and
 *            SenseVoice for the final text. That is where the models live.
 *
 * The worker is spawned once and kept alive; per-utterance process starts would
 * reload 1.4 GB of models every time. Two line shapes come back out (asr_live.py
 * is the authority, these patterns mirror it):
 *
 *   \r[partial    1.2s] 已经识别的话     <- rewritten in place, no newline
 *   [FINAL vad_end] ... (1.83s / 精修 214ms) 完整一句话
 *
 * Half-duplex: while the duck is talking, and for the guard window after it, the
 * microphone is not fed at all. Without that gate the duck answers itself -- the
 * measured self-hearing problem, not a theoretical one.
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

/**
 * Locate asr_live.py. DUCK_PKG_DIR names the package root; the fallback is the
 * sibling of this repo, which is how the package is laid out.
 * @param {string} [pkgDir]
 */
export function findAsrScript(pkgDir) {
  return findAsrHelper('asr_live.py', pkgDir)
}

/**
 * Locate one of the scripts the package keeps in asr/scripts/ and that have to end up on
 * the board. One rule on purpose: `Keepalive` used to require `asr.keepaliveScript`, whose
 * default is empty, so the push path could never run unless an operator happened to know an
 * undocumented env var existed -- it reported "not on board" as if the package were broken.
 * The file name is the only input; everything else is this function's business.
 *
 * @param {string} name basename inside asr/scripts/
 * @param {string} [pkgDir] package root (the folder containing asr/)
 */
export function findAsrHelper(name, pkgDir) {
  const roots = [
    pkgDir,
    process.env.DUCK_PKG_DIR,
    process.cwd(),
    path.resolve(process.cwd(), '..'),
    process.env.HOME ? path.join(process.env.HOME, '.duck') : '',
  ]
    .filter(Boolean)
    .map((r) => path.resolve(String(r)))
  const tried = []
  for (const r of [...new Set(roots)]) {
    // The repo itself lives inside the package, so a root may already be duck-ai.
    for (const dir of [path.join(r, 'asr', 'scripts'), path.join(r, 'scripts')]) {
      const p = path.join(dir, name)
      tried.push(p)
      if (fs.existsSync(p)) return { script: p, dir, tried }
    }
  }
  return { script: '', dir: '', tried }
}

/** The SCO keepalive, the one thing that keeps a headset microphone from delivering zeros. */
export function findKeepaliveScript(pkgDir) {
  return findAsrHelper('bt_keepalive.sh', pkgDir)
}

/**
 * Headset microphone: pactl needs XDG_RUNTIME_DIR or it claims there is no server.
 *
 * ALL bluez input sources, with their pactl index, and NO `grep -m1`. The `-m1` version took
 * the first line, which is the LOWEST node index, which after a reconnect is the OLDEST node:
 * a reconnection re-creates the headset mic (and this board has been seen to name the same
 * headset's mic both `bluez_input.<mac>.0` and `bluez_input.<mac>.headset-head-unit-msbc`), so
 * a leftover node from the dead transport won every time and the session captured it forever.
 * Digital zero, forever, with a clean-looking log. The choice belongs in JS, where it can be
 * argued about and tested (`pickBluezSource`), not in a grep flag.
 */
export const BT_SOURCE_QUERY =
  "export XDG_RUNTIME_DIR=/run/user/1000; pactl list sources short | awk '$2 ~ /^bluez_input/ && $2 !~ /monitor/ {print $1 \"\\t\" $2}'"

/** The built-in mic node lookup, run on the board. By name, never by index (reboot changes it). */
export const SOURCE_QUERY = 'pw-dump | grep -o \'alsa_input[^"]*aic3104[^"]*\' | head -1'

/** The capture command. Node name is resolved fresh every time; ids change on reboot. */
export function recordCommand(src, { latencyMs = 160, lifeS = 0 } = {}) {
  const rec = `pw-record --target '${src}' --rate 16000 --channels 1 --format s16 --latency ${latencyMs}ms -q 8 -`
  // A probe is a short-lived stream, and killing the LOCAL ssh does not kill the remote one:
  // measured on this board, two pw-records from a session's 2-second probes were still running
  // six minutes later, attached to a node whose transport had long since changed. The board
  // reaps them on its own clock, so a probe cannot age into a leak.
  return lifeS > 0 ? `timeout --kill-after=2 ${Math.ceil(lifeS)} ${rec}` : rec
}


/**
 * One line of asr_live.py output, classified. Pure so the protocol is testable
 * without models, a board or a microphone.
 * @param {string} line
 * @returns {{kind: 'final'|'partial'|'summary'|'other', text: string, raw: string, ms?: number}}
 */
export function parseAsrLine(line) {
  const raw = String(line ?? '')
  const trimmed = raw.replace(/^\r+/, '').trim()
  if (!trimmed) return { kind: 'other', text: '', raw }
  let m = /^\[FINAL([^\]]*)\]\s*(.*)$/.exec(trimmed)
  if (m) {
    // The real line carries two machine-only fields before the sentence:
    //   [FINAL vad_end] t=3.56~6.17 (2.61s / 精修 34ms) 请再说两次。
    // Strip both. Leaving `t=...` in the text is the kind of bug that looks fine:
    // the duck repeats a timestamp back at you and no assertion fails anywhere.
    const paren = /\(([\d.]+)s\s*\/\s*(?:精修\s*(\d+)ms|无精修)\)/.exec(trimmed)
    const span = /(?:^|\s)t=([\d.]+)~([\d.]+)/.exec(trimmed)
    const text = (m[2] ?? '')
      .replace(/(?:^|\s)t=[\d.]+~[\d.]+/g, ' ')
      .replace(/\((?:[\d.]+s\s*\/\s*(?:精修\s*\d+ms|无精修))\)/g, ' ')
      .trim()
    return {
      kind: 'final',
      text,
      raw: trimmed,
      audioS: paren ? Number(paren[1]) : -1,
      refineMs: paren && paren[2] ? Number(paren[2]) : -1,
      startS: span ? Number(span[1]) : -1,
      endS: span ? Number(span[2]) : -1,
      why: (m[1] ?? '').trim(),
    }
  }
  m = /^\[partial\s+([\d.]+)s\]\s*(.*)$/.exec(trimmed)
  if (m) return { kind: 'partial', text: (m[2] ?? '').trim(), raw: trimmed, atS: Number(m[1]) }
  if (/^\[TEXT\]/.test(trimmed)) return { kind: 'summary', text: trimmed.replace(/^\[TEXT\]\s*/, ''), raw: trimmed }
  return { kind: 'other', text: '', raw: trimmed }
}

/** Split a worker stdout chunk into lines, honouring the \r-rewritten partials. */
export function splitAsrChunks(buf, carry = '') {
  const text = carry + (Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf ?? ''))
  const parts = text.split(/[\r\n]/)
  return { lines: parts.slice(0, -1).filter((x) => x.trim()), carry: parts[parts.length - 1] ?? '' }
}

/**
 * Persistent ASR worker. Feed it PCM bytes, listen for finals.
 */
export class AsrWorker {
  constructor({ script, python = 'python3', chunkMs = 160, frameMs = 60, extraArgs = [], log, onFinal, onPartial } = {}) {
    if (!script) throw new Error('AsrWorker needs asr_live.py (set DUCK_PKG_DIR)')
    this.script = script
    this.python = python
    this.args = [script, '--pcm-stdin', '--chunk', String(chunkMs), '--frame-ms', String(frameMs), ...extraArgs]
    this.log = log
    this.onFinal = onFinal
    this.onPartial = onPartial
    this.child = null
    this.carry = ''
    this._finals = []
    this._partials = 0
    this.bytes = 0
    this.startedAt = 0
    this.droppedWhileSpeaking = 0
    /** Gate closed while the duck talks or the tail guard runs (half-duplex). */
    this.gateOpen = () => true
    /**
     * Capability flags the voice loop reads. `partials` is what decides whether barge-in can
     * act at all (see VoiceLoop.canBarge), so it has to be declared here rather than inferred
     * from whether onPartial happens to be assigned -- the loop assigns it unconditionally.
     */
    this.partials = true
    this.backend = 'local'
  }

  start() {
    if (this.child) return this
    const t0 = Date.now()
    // PYTHONUNBUFFERED is not a nicety: python block-buffers stdout when it is a
    // pipe, so a whole sentence of partials and the final sit in an 8 KB buffer and
    // the duck never answers. duck_asr.sh got away with it because its child was
    // attached to a terminal, where stdout is line-buffered.
    this.child = spawn(this.python, this.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONUNBUFFERED: '1' },
    })
    this.startedAt = t0
    this.log?.req?.('asr.spawn', { script: this.script, args: this.args.slice(1).join(' ') })
    let modelReady = false
    // Line handling is async (a final may take seconds: LLM plus speech), and data
    // events do not wait for each other. Serialise them through a promise chain --
    // otherwise two utterances answer each other out of order and the carry buffer
    // races, which is the sort of corruption that shows up once every fifty turns.
    let tail = Promise.resolve()
    this.child.stdout.on('data', (b) => {
      const { lines, carry } = splitAsrChunks(b, this.carry)
      this.carry = carry
      tail = tail.then(async () => {
        for (const line of lines) await this._line(line, (m) => (modelReady = m))
      })
    })
    this.child.stderr.on('data', (b) => {
      // Model loading and VAD warnings land here; only the last few lines matter.
      this.lastErr = ((this.lastErr ?? '') + b.toString()).slice(-500)
    })
    this.child.on('close', (code) => {
      this.log?.res?.('asr.worker', { exit: code ?? -1, ms: Date.now() - t0, finals: this._finals.length, partials: this._partials })
      this.child = null
      if (code !== 0 && this.lastErr) this.log?.warn?.('asr.worker_stderr', { tail: this.lastErr.slice(-240) })
    })
    this.child.on('error', (e) => this.log?.error?.('asr.spawn_failed', { err: String(e?.message ?? e) }))
    return this
  }

  async _line(line, markReady) {
    const p = parseAsrLine(line)
    if (p.kind === 'final') {
      this._finals.push(p)
      this.log?.res?.('asr.final', { chars: p.text.length, audio_s: p.audioS, refine_ms: p.refineMs, since_spawn_ms: Date.now() - this.startedAt })
      // The handler is awaited nowhere: nothing up the stack can see it throw, so an
      // error here would silently eat the turn -- the duck hears a sentence and says
      // nothing, and the log looks clean. Log it loudly instead.
      try {
        await this.onFinal?.(p)
      } catch (e) {
        this.log?.error?.('asr.final_handler', { err: String(e?.stack ?? e).slice(0, 400), text: p.text })
      }
      markReady(true)
    } else if (p.kind === 'partial') {
      this._partials++
      this.log?.debug?.('asr.partial', { chars: p.text.length, at_s: p.atS })
      try {
        await this.onPartial?.(p)
      } catch (e) {
        this.log?.warn?.('asr.partial_handler', { err: String(e?.message ?? e).slice(0, 200) })
      }
    } else if (p.kind === 'summary') {
      this.log?.info?.('asr.summary', { line: p.text })
    } else if (line) {
      this.log?.debug?.('asr.line', { line: line.slice(0, 120) })
    }
  }

  /**
   * Hand PCM bytes to the worker. Refuses while the gate is shut and says how much
   * was discarded: a duck that answers itself must be visible in the numbers.
   * @returns {boolean} whether the bytes went through
   */
  feed(chunk) {
    if (!this.child?.stdin?.writable) return false
    if (!this.gateOpen()) {
      this.droppedWhileSpeaking += chunk.length
      return false
    }
    this.bytes += chunk.length
    return this.child.stdin.write(chunk)
  }

  finals() {
    return this._finals.slice()
  }

  stats() {
    return {
      bytes_in: this.bytes,
      bytes_dropped: this.droppedWhileSpeaking,
      finals: this._finals.length,
      partials: this._partials,
      running: Boolean(this.child),
    }
  }

  async stop() {
    const child = this.child
    if (!child) return
    this.child = null
    try {
      child.stdin?.end()
    } catch {}
    child.kill('SIGTERM')
    // Model teardown on a 2 GB machine is not instant; give it a moment, then stop
    // waiting rather than hanging the CLI on exit.
    await new Promise((r) => {
      const t = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {}
        r()
      }, 2500)
      child.on('close', () => {
        clearTimeout(t)
        r()
      })
    })
  }
}

/**
 * Capture on the board, streamed into the worker. Uses the raw SSH channel: the
 * text channel pipes through `tr`, whose block buffering would deliver audio in
 * 4 KB lumps and add latency to the first words.
 */
export class Capture {
  constructor({ board, src, log, latencyMs = 160, onData }) {
    this.board = board
    this.src = src
    this.log = log
    this.latencyMs = latencyMs
    this.onData = onData
    this.child = null
    this.bytes = 0
  }

  start() {
    const cmd = recordCommand(this.src, { latencyMs: this.latencyMs })
    this.log?.req?.('capture.start', { src: this.src, cmd })
    this.child = this.board.stream(cmd, { label: 'capture' })
    this.child.stdout.on('data', (b) => {
      this.bytes += b.length
      this.onData?.(b)
    })
    this.child.stderr.on('data', () => {})
    this.child.on('close', (code) => this.log?.res?.('capture.stop', { exit: code ?? -1, bytes: this.bytes }))
    this.child.on('error', (e) => this.log?.error?.('capture.failed', { err: String(e?.message ?? e) }))
    return this
  }

  async stop() {
    const child = this.child
    this.child = null
    if (!child) return
    child.kill('SIGTERM')
    await new Promise((r) => {
      const t = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {}
        r()
      }, 2000)
      child.on('close', () => {
        clearTimeout(t)
        r()
      })
    })
  }
}

/**
 * Which microphone to listen with. `auto` prefers the headset and falls back to the
 * board's own mic, which is the right order for now: measured 2026-12-27, a worn
 * headset gives 2229x dynamic range while the built-in electret arrives clipped with
 * a -30 dBFS noise floor (2.7x) -- neither VAD nor the recogniser can work with that.
 * The fallback stays wired because a headset is a shared device: it walks off to a
 * phone without asking, and then the board's own mic is all there is.
 *
 * The ordering has one failure mode the plan cannot see, and it is the common one: a
 * headset node that exists but hears nothing. Existence is the only thing resolveSource
 * can test, and a muted-by-in-ear-detection or degraded-SCO source passes that test while
 * delivering numbers indistinguishable from silence. So the plan does not try to be smart
 * about it; probeSource measures whatever the plan picked, and mic_level --selftest puts a
 * known signal in the room. `start onboard` is the answer when the headset is not being
 * worn -- measured 2026-12-29, the board mic transcribed the duck's own sentence verbatim.
 */
export function sourcePlan(input) {
  const mode = String(input ?? 'auto').toLowerCase()
  if (['airpods', 'bt', 'headset', 'bluez'].includes(mode)) return ['bt']
  if (['onboard', 'builtin', 'mic', 'aic3104'].includes(mode)) return ['onboard']
  return ['bt', 'onboard']
}

export const SOURCE_COMMANDS = { bt: BT_SOURCE_QUERY, onboard: SOURCE_QUERY }

/**
 * Amplitude of captured s16le mono PCM. Pure, because "is the microphone alive" is the
 * single question this project has been unable to answer from its own logs, and the answer
 * must not depend on a board, an SSH session or a model being present.
 *
 * `voiced` counts samples over 1500 (about -36 dBFS), the same threshold tools/mic_level.mjs
 * has always used, so numbers stay comparable with the measurements in ops-log.
 */
export function pcmLevel(buf) {
  const n = Math.floor(buf.length / 2)
  if (!n) return { samples: 0, rms: 0, peak: 0, voiced: 0, voicedPct: 0, seconds: 0 }
  let sum = 0
  let peak = 0
  let voiced = 0
  for (let i = 0; i < n; i++) {
    const v = buf.readInt16LE(i * 2)
    const a = Math.abs(v)
    sum += v * v
    if (a > peak) peak = a
    if (a > 1500) voiced++
  }
  return {
    samples: n,
    seconds: n / 16000,
    rms: Math.sqrt(sum / n),
    peak,
    voiced,
    voicedPct: (100 * voiced) / n,
  }
}

/**
 * Capture a couple of seconds from a resolved source and measure it.
 *
 * This exists because `pw-record` exiting 0 says nothing about whether anything is being
 * heard. A headset link that has quietly gone deaf -- earbuds on a desk, in-ear detection
 * muted, SCO degraded -- keeps the PipeWire input node alive, so resolveSource is happy, the
 * loop is happy, and the duck answers 「听不到」 to everything. Measured on this duck, same
 * minute, same room: headset node rms 150 / voiced 0.19%, onboard while the duck spoke
 * rms 7814 / voiced 46%, and the recognizer returned the sentence verbatim off the latter.
 *
 * Deliberately no verdict here: two seconds of a quiet room is low on a healthy microphone
 * too. The numbers are what belongs in the log; the verdict needs a known signal in the
 * room, which is what --selftest supplies by having the duck say something.
 */
export async function probeSource(board, src, { secs = 2, log } = {}) {
  const child = board.stream(recordCommand(src, { lifeS: secs + 3 }), { label: 'mic-probe' })
  const chunks = []
  child.stdout?.on?.('data', (b) => chunks.push(b))
  child.stderr?.on?.('data', () => {})
  await new Promise((r) => setTimeout(r, secs * 1000))
  // Measure from what arrived, then tear down: killing the local ssh does not guarantee the
  // remote pw-record notices, and awaiting close unconditionally is how this hung before.
  child.kill?.('SIGTERM')
  await Promise.race([
    // No `on` at all (a fake board) leaves this pending, which is fine: the timeout wins.
    new Promise((r) => child.on?.('close', r)),
    new Promise((r) => setTimeout(r, 2000)),
  ])
  const buf = Buffer.concat(chunks)
  const level = pcmLevel(buf)
  const out = { ok: level.samples > 0, bytes: buf.length, ...level }
  log?.info?.('mic.probe', { src, secs, bytes: out.bytes, rms: +out.rms.toFixed(1), peak: out.peak, voiced_pct: +out.voicedPct.toFixed(2) })
  return out
}

/**
 * Resolve a recording source on the board, trying the plan in order.
 * @returns {Promise<{src: string, kind: string, tried: Array<{kind: string, why: string}>}>}
 */
export async function resolveSource(board, input, log) {
  const tried = []
  for (const kind of sourcePlan(input)) {
    const r = await board.exec(SOURCE_COMMANDS[kind], { timeout: 15, label: 'mic-source:' + kind })
    const lines = String(r.text || '')
      .split('\n')
      .map((x) => x.trim())
      .filter(Boolean)
    if (kind === 'bt') {
      const picked = pickBluezSource(lines)
      if (picked.src) {
        log?.info?.('mic.source', {
          kind, src: picked.src, candidates: picked.all.length, by: picked.by,
          others: picked.all.filter((x) => x !== picked.src).length,
        })
        return { src: picked.src, kind, all: picked.all, by: picked.by, tried }
      }
      tried.push({ kind, why: lines.length ? 'no_usable_bluez_node' : 'exit=' + r.code })
      continue
    }
    // The onboard query has always been "the last line wins"; unchanged, and `all` is carried
    // for symmetry so the router can log what else was on the board.
    const src = lines.pop() ?? ''
    if (src) {
      log?.info?.('mic.source', { kind, src, candidates: lines.length + 1, by: 'last_line' })
      return { src, kind, all: [src, ...lines], by: 'last_line', tried }
    }
    tried.push({ kind, why: 'exit=' + r.code + ' out=' + String(r.text || '').slice(0, 60) })
  }
  return { src: '', kind: '', all: [], by: '', tried }
}

/**
 * Which bluez input node should the duck listen through, given everything pactl listed.
 *
 * Input lines are `<pactl index>\t<node name>` (the index matters: it is the only signal for
 * which node is newer). Two rules, both earned the hard way:
 *
 * 1. A name that says *headset microphone unit* beats a bare one. `head-unit`/`headset` and a
 *    codec suffix (msbc/cvsd/hsp/hfp/lc3) are PipeWire saying what this node is; a trailing
 *    `.0` says nothing about the profile it is actually carrying.
 * 2. Ties go to the HIGHEST index. Nodes are recreated on every reconnect and on every
 *    profile switch, so the newest one is the one attached to the live transport; the oldest
 *    is exactly the leftover that delivers digital zero.
 */
export function pickBluezSource(lines) {
  const cands = []
  for (const line of lines ?? []) {
    const [idxRaw, ...rest] = String(line).split(/\t/)
    const name = (rest.join('\t') || idxRaw).trim()
    if (!name.startsWith('bluez_input') || name.includes('monitor')) continue
    const idx = Number.parseInt(idxRaw, 10)
    const low = name.toLowerCase()
    let score = 0
    const by = []
    if (/head-unit|headset/.test(low)) { score += 4; by.push('head_unit') }
    if (/msbc|cvsd|lhdc|lc3|hsp|hfp|swb/.test(low)) { score += 2; by.push('codec_named') }
    cands.push({ name, idx: Number.isFinite(idx) ? idx : -1, score, by: by.join('+') || 'bare_name' })
  }
  cands.sort((a, b) => (b.score - a.score) || (b.idx - a.idx))
  const top = cands[0]
  return { src: top?.name ?? '', all: cands.map((c) => c.name), by: top?.by ?? '', index: top?.idx ?? -1 }
}

/**
 * Headset keepalive. Without a downstream silent stream the SCO link drops to digital
 * zero 2-3 seconds after it comes up, even with a person speaking into a worn earbud
 * (measured on this board + AirPods; pipewire issue #2689). The silence goes to the
 * ear, is inaudible, and does not stop us recording the same link's microphone.
 *
 * This is not an optimisation. Capturing from a headset without it yields pristine
 * digital silence -- the worst class of failure, because pw-record, SSH, the VAD and
 * the logs all report success while nothing is being heard.
 */
export class Keepalive {
  constructor({ board, local, remote = '/tmp/bt_keepalive.sh', log, pkgDir }) {
    this.board = board
    this.local = local
    this.remote = remote
    this.log = log
    this.pkgDir = pkgDir
    this.started = false
  }

  async start() {
    const here = await this.board.exec('test -f ' + this.remote + ' && echo YES || echo NO', { timeout: 10, label: 'keepalive.check' })
    if (!String(here.text || '').includes('YES')) {
      // Nothing configured? Find it. The script ships in the package (asr/scripts/
      // bt_keepalive.sh) and the file name is already known from `remote`, so requiring an
      // explicit path bought an error message instead of a working microphone.
      if (!this.local) {
        const base = String(this.remote).split('/').pop()
        const found = findAsrHelper(base, this.pkgDir)
        if (!found.script) {
          return {
            ok: false,
            why: `板上没有 ${this.remote}，包里也找不到 ${base}（设 DUCK_KEEPALIVE_SCRIPT 或 DUCK_PKG_DIR）`,
            tried: found.tried,
          }
        }
        this.local = found.script
        this.log?.info?.('keepalive.locate', { local: found.script })
      }
      const put = await this.board.put(this.local, { label: 'keepalive.push' })
      if (put.code !== 0) return { ok: false, why: 'push failed exit=' + put.code }
      // scp lands wherever the transport's package directory is, which is not
      // necessarily where this class was told to look. Ask the board where it
      // actually went rather than duplicating that knowledge here -- a second copy
      // of a path rule is a second chance to be wrong about it.
      const base = String(this.local).split('/').pop()
      const locate = await this.board.exec(
        `find /tmp /home -maxdepth 3 -name ${base} 2>/dev/null | head -1`,
        { timeout: 15, label: 'keepalive.locate' },
      )
      const where = String(locate.text || '').trim().split('\n').filter(Boolean)[0]
      if (where) this.remote = where
      await this.board.exec('chmod +x ' + this.remote, { timeout: 10, label: 'keepalive.chmod' })
    }
    // Reap before starting. `start` only refuses a second loop while its own pidfile is
    // alive, so a loop whose pidfile is gone -- a session killed without its stop, a reboot
    // that cleared /run, an agent process that died mid-turn -- keeps feeding silence into
    // whatever sink it last remembered. One such loop ran for 72 minutes on this board into a
    // Bluetooth device that had already disconnected, and a keepalive nobody owns is not a
    // keepalive: it is an unattended SCO link held open against a card that may not exist.
    const reap = await this.board.exec('bash ' + this.remote + ' stop', { timeout: 15, label: 'keepalive.reap' })
    const reaped = String(reap.text || '').trim()
    // The script's own "nothing was running" answers are silent-normal; anything that says it
    // killed something is a leftover we did not know about, and that is worth one warn line.
    if (/保活已停|清掉了/.test(reaped)) this.log?.warn?.('keepalive.reap', { detail: reaped.slice(0, 120) })
    const r = await this.board.exec('bash ' + this.remote + ' start', { timeout: 20, label: 'keepalive.start' })
    this.started = true
    const detail = String(r.text || '').trim()
    this.log?.info?.('keepalive.start', { exit: r.code, detail: detail.slice(0, 160) })
    return { ok: r.code === 0 && !/失败|fail/i.test(detail), detail, exit: r.code }
  }

  async stop() {
    if (!this.started) return { ok: true, why: 'never started' }
    this.started = false
    const r = await this.board.exec('bash ' + this.remote + ' stop', { timeout: 15, label: 'keepalive.stop' })
    this.log?.info?.('keepalive.stop', { detail: String(r.text || '').trim().slice(0, 120) })
    return { ok: r.code === 0 }
  }
}
