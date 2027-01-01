/**
 * Spoken cues for microphone-route events: the duck says out loud what happened to its ears.
 *
 * Why these exist as recorded clips and not synthesis: see tools/bake_cues.mjs. Short version:
 * a status cue that depends on a network service cannot report the network, and a cue that
 * takes 1.3 s to start saying something arrives after the person already noticed.
 *
 * The rule that decides WHEN a cue is allowed to speak -- an event is not a measurement:
 *
 *   - The cue fires on the router's COMMIT edge (`switch`) and on the one edge where no commit
 *     can follow (`gone`, in exclusive mode, where there is nothing to switch to). It does not
 *     fire on a raw BlueZ "connected", and not on the router's `arrived` notice, which means
 *     "a headset appeared" and is also emitted when the headset is the source we are already
 *     on. Saying "蓝牙连上了" about a link that is parked on a2dp-sink would be a duck that
 *     lies about its own hearing -- the same distinction as "蓝牙已连接" vs "麦克风在听".
 *   - The first state is not a transition. A session that starts with the earbuds already in
 *     hears no "连上了" at startup, because nothing happened.
 *   - A flapping link must not turn the duck into a broken record, so one cue per id per
 *     debounce window.
 *   - The duck does not talk over itself: an open utterance or an in-progress listen gets the
 *     cue deferred, and if it is still busy after cueWaitS the cue is DROPPED and logged. A
 *     cue queued behind a long answer can land in the middle of someone else's sentence, and
 *     a late "蓝牙连上了" is misinformation about the present.
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))

/*
 * The cue timbre follows the configured voice, deliberately not pinned here.
 *
 * tools/bake_cues.mjs renders these lines through the same worker with the same recipe
 * (`dspRequestFor`) that speaks a normal sentence, so the prompts are in the duck's current
 * voice rather than in the voice somebody happened to have in `.env` on the day the files were
 * made. Change the voice, re-bake, and the cues move with it.
 *
 * The consequence of that choice is written down where it can be seen: the wavs on disk are a
 * snapshot of the config at bake time, so after a voice change they are the one part of the
 * voice chain that still speaks the old voice, silently. The doctor compares what the manifest
 * says was baked with what the config says now and reports the difference. It reports it, it
 * does not fix it - synthesising inside a health check would make `doctor` depend on a service
 * it exists to test.
 */

/**
 * The cue table. `text` is the promise and `file` is the payload; tools/bake_cues.mjs renders
 * exactly this list, and a test asserts the files exist and are non-trivial wavs -- a cue that
 * says one thing and plays another is only detectable by listening otherwise.
 */
export const CUES = [
  { id: 'bt_gone', text: '蓝牙断开了', file: 'bt_gone.wav' },
  { id: 'bt_arrived', text: '娃哦，蓝牙连上了', file: 'bt_arrived.wav' },
  // 开机那一句是烤好的固定音频，不是此刻让模型现写的房间描述：会话刚起来时模型还没说过话，
  // 让它在"没人问"的情况下自己发挥，实测会把内部指令复述出来念给人听（ops-log §42）。
  { id: 'boot_wake', text: '娃哦，刚睡醒', file: 'boot_wake.wav' },
]

export function defaultCueDir() {
  return path.resolve(HERE, '..', '..', 'assets', 'cues')
}

export function cueManifestPath(dir = defaultCueDir()) {
  return path.join(dir, 'manifest.json')
}

/**
 * Read assets/cues/manifest.json, or null when it is missing or unreadable. The bake tool writes
 * it; the doctor reads it. A cue directory with wavs but no manifest cannot be checked for
 * "baked with the pinned voice", which is the whole reason the manifest exists.
 */
export async function readCueManifest(dir = defaultCueDir()) {
  try {
    return JSON.parse(await fs.promises.readFile(cueManifestPath(dir), 'utf8'))
  } catch {
    return null
  }
}

/**
 * The recipe the manifest says produced the files on disk: `{ request }`, or null
 * when there is no manifest. Compared against `dspRequestFor(values)` by the doctor - not to
 * enforce equality, which is impossible for a baked asset and a live config, but to say out
 * loud that the prompts are still wearing the old voice.
 */
export async function cueManifestBaked(dir = defaultCueDir()) {
  const m = await readCueManifest(dir)
  return m ? { request: m.request || null } : null
}

/** Every cue id the table knows. Used by the doctor and by the payload test. */
export function cueIds() {
  return CUES.map((c) => c.id)
}

/**
 * The board-side command for one recorded cue. Pure, so the ordering is testable: verify the
 * bytes, THEN make sound, and name the output the sound goes to.
 *
 * Naming the target is the point. `pw-play` without `--target` plays into the DEFAULT sink, and
 * a connected Bluetooth headset can be the default sink -- so "蓝牙断开了" would be delivered to
 * the link that just died, which is the one place nobody can hear it.
 *
 * The target is the same number the volume line already looked up: the id `wpctl status` prints
 * in front of "Built-in Audio Stereo" is the PipeWire node id, so one lookup serves both and the
 * clip cannot be aimed at a sink whose volume we did not set. It is resolved on every call,
 * never cached, because node ids move when Bluetooth comes and goes and a cached id plays into a
 * dead sink.
 *
 * It used to be resolved from `pw-dump` with an awk program instead. That awk needed escaped
 * quotes inside a command string that passes through a second layer of quoting on its way to the
 * board, and on that path the backslashes did not survive: the id-matching half stopped matching,
 * `id` stayed unset, and the command played into `--target=0`, which pw-play accepted by waiting
 * forever. Measured: 1.7s through the wpctl id, 20s of nothing through pw-dump, same board, same
 * clip. A 135KB JSON dump parsed by a quoting-fragile filter lost to a two-line grep, so the
 * grep stays and the dump is gone.
 */
export function cuePlayCommand(base, { vol, md5, timeoutS = 20 }) {
  const v = String(vol)
  const to = String(Math.max(5, Number(timeoutS) || 20))
  return [
    'export XDG_RUNTIME_DIR=/run/user/1000',
    md5 ? `h=$(md5sum "/tmp/${base}" | cut -c1-32); [ "$h" = "${md5}" ] || { echo "MD5_MISMATCH $h"; exit 4; }; echo MD5_OK` : 'echo MD5_SKIPPED',
    'N=$(wpctl status | grep -oE "[0-9]+\\. Built-in Audio Stereo" | grep -oE "^[0-9]+" | head -1)',
    '[ -n "$N" ] || { echo SINK_NOT_FOUND; exit 3; }',
    `wpctl set-volume "$N" ${v} > /dev/null && wpctl get-volume "$N"`,
    // Echoed so the console can name the sink it actually used. "played to the built-in output"
    // is a claim; `sink_node: 36` is the evidence for it.
    'echo "SINK_NODE $N"',
    'echo PLAY_STARTED',
    // The `timeout` bounds the play on the board's side. It is what turns "pw-play is waiting on
    // a sink that will never answer" into a returned 124 instead of an ssh channel held open for
    // the whole transport budget - killing the local ssh child does not help, because the remote
    // process still owns the stdout pipe, so nothing here would ever see the command finish.
    `timeout ${to} pw-play --target="$N" "/tmp/${base}" && echo PLAY_DONE`,
  ].join('\n')
}

/** sha256? No: the board compares md5, so the digest we carry must be the one it computes. */
function md5File(file) {
  try {
    return crypto.createHash('md5').update(fs.readFileSync(file)).digest('hex')
  } catch {
    return ''
  }
}

/**
 * @param {{
 *   board: object, log?: object, values: object, speaker?: {idle?: () => Promise<boolean>|boolean},
 *   dir?: string, now?: () => number, sleep?: (ms: number) => Promise<void>,
 * }} deps - `speaker`/`sleep`/`now` are the test seams. A cue never touches the synthesis
 * service, so no TTS seam is needed here at all.
 */
export function makeBtCues(deps) {
  const { board, log, values } = deps
  if (!board) throw new Error('cues need a board (transport pool)')
  const dir = deps.dir || defaultCueDir()
  const now = deps.now ?? (() => Date.now())
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
  const enabled = values['speak.btCues'] !== false && values['speak.btCues'] !== 'false'
  const debounceMs = Math.max(0, Number(values['speak.cueDebounceS']) || 0) * 1000
  const waitMs = Math.max(1, Number(values['speak.cueWaitS']) || 8) * 1000
  const vol = Number(values['audio.volume'])
  const last = new Map() // cue id -> when it last spoke
  const inflight = new Set()
  // One sentence per failure episode. The router re-plans every couple of seconds while it is
  // deaf, so `refuse` for the same unusable earbud node arrives over and over; the time-debounce
  // alone would turn one fault into a loop of 娃哦蓝牙连上了 every few seconds. Cleared when the
  // route itself changes (see onRouterEvent), so the next episode gets to speak again.
  const said = new Set()
  const stats = { played: 0, dropped: 0, suppressed: 0, deferred: 0, missing: 0 }

  /**
   * Whether the room is free to make sound.
   *
   * `speaker.busy()` is the one definition of "the duck is making sound" - playing, queued, or
   * inside the tail guard - and it has to be CALLED: the comment above it in speaker.js tells how
   * `speaker.busy` read as a property returned the method itself, was therefore always truthy, and
   * the microphone never opened.
   *
   * This function is where I made the mirror-image mistake: it used to call `speaker.idle()`,
   * which is a *wait until free* helper that resolves to undefined. `Boolean(await idle())` is
   * false forever, so every cue on the board was dropped with `reason="speaker busy"` after the
   * deadline - measured at 19:02:20 with the last sound played at 19:01:20, i.e. the duck was
   * standing in a silent room and still refused to speak. A helper that waits and a predicate
   * that answers are different objects, and the unit tests could not see it because the fake
   * speaker was a shape I invented (`{ idle: () => true }`) rather than the one that ships.
   */
  let warnedNoBusy = false
  const roomFree = () => {
    const s = deps.speaker
    if (!s) return true
    if (typeof s.busy === 'function') return !s.busy()
    if (!warnedNoBusy) {
      warnedNoBusy = true
      // Signpost, not silence: an object handed in as "the speaker" that cannot answer "are you
      // busy?" is a wiring bug, and guessing "free" (so cues play) must be visible when it happens.
      log?.warn?.('cue.no_busy_predicate', {
        has: Object.keys(s).join(','),
        note: '传进来的 speaker 没有 busy()（那是唯一的"在不在响"定义）；提示音当作空闲处理，去查接线',
      })
    }
    return true
  }

  const fileFor = (id) => path.join(dir, `${id}.wav`)

  /** One cue, start to finish. Returns why it did not speak, or '' when it did. */
  const play = async (id, why, onceKey = '') => {
    const cue = CUES.find((c) => c.id === id)
    if (!cue) return `unknown cue ${id}`
    if (inflight.has(id)) return 'already_speaking'
    const t = now()
    const prev = last.get(id)
    if (prev !== undefined && t - prev < debounceMs) {
      stats.suppressed += 1
      log?.debug?.('cue.suppressed', { cue: id, since_ms: t - prev, why })
      return 'debounced'
    }
    if (onceKey && said.has(onceKey)) {
      stats.suppressed += 1
      log?.debug?.('cue.suppressed', { cue: id, why, once: onceKey, reason: '这一轮已经说过一遍了' })
      return 'already_announced'
    }
    const file = fileFor(id)
    if (!fs.existsSync(file)) {
      stats.missing += 1
      log?.warn?.('cue.missing', { cue: id, file, hint: 'node tools/bake_cues.mjs' })
      return 'clip_missing'
    }
    inflight.add(id)
    try {
      // Half-duplex, with a deadline -- and polled, not raced: a single "are you busy?" raced
      // against the whole deadline would either give up at once or sleep the entire window.
      // Polling means the cue goes out the moment the duck finishes its sentence, and it is
      // only dropped once the sentence has outlasted cueWaitS. A cue that lands minutes late
      // describes a moment that has passed, and a late "蓝牙连上了" is misinformation about now.
      const deadline = now() + waitMs
      let deferredMs = 0
      for (;;) {
        if (roomFree()) break
        const left = deadline - now()
        if (left <= 0) {
          stats.dropped += 1
          log?.warn?.('cue.dropped', { cue: id, why, waited_ms: deferredMs, reason: 'speaker busy' })
          return 'busy'
        }
        await sleep(Math.min(250, left))
        deferredMs = waitMs - left
        stats.deferred += 1
      }
      const md5 = md5File(file)
      const base = path.basename(file)
      const put = await board.put(file, { label: 'cue.put' })
      if (put.code !== 0) {
        log?.warn?.('cue.put_failed', { cue: id, code: put.code })
        return 'put_failed'
      }
      const r = await board.exec(cuePlayCommand(base, { vol, md5 }), {
        timeoutMs: Math.round((Number(values['transport.playTimeout'] ?? 60)) * 1000),
        label: 'cue.play',
      })
      // `text`, not `out`: the exec channel's field is `text` (bin() returns `buf`). Reading a
      // field that does not exist yields '' , which reads as "the board never confirmed it",
      // and every cue - including ones that played - would be reported as a failure. Measured
      // on the board, where the clip was heard and the cue still logged play_failed.
      const out = String(r.text || '')
      const ok = r.code === 0 && out.includes('PLAY_DONE')
      if (!ok) {
        log?.warn?.('cue.play_failed', { cue: id, code: r.code, out: out.slice(-160) })
        return 'play_failed'
      }
      last.set(id, now())
      // Only a sentence that was actually said spends its episode: a cue dropped because the duck
      // was mid-sentence must leave the fault still allowed to speak later.
      if (onceKey) said.add(onceKey)
      stats.played += 1
      log?.info?.('cue.spoken', {
        cue: id, text: cue.text, why, ms: r.ms,
        // Parsed out of the board's own line rather than asserted by this file: the number is
        // the node the clip was aimed at, so "it played into the dead Bluetooth link" becomes a
        // thing you can see instead of a thing you suspect.
        sink_node: (out.match(/SINK_NODE (\d+)/) || [])[1] || '',
      })
      return ''
    } finally {
      inflight.delete(id)
    }
  }

  /**
   * Feed it the router's events. Only commit edges speak; see the header.
   * @param {{kind: string, decision?: object, current?: object}} evt
   */
  /**
   * Feed it the router's events. The mapping itself is `cueForRouterEvent`, a pure function, so
   * the judgement can be argued in a test instead of by listening for hours.
   *
   * A route change (a commit, or the node going away) ends every "already announced" claim: the
   * next refusal is a new episode and gets its sentence again even if it is the same node refusing
   * for the same reason.
   * @param {{kind: string, decision?: object, current?: object, prevKind?: string}} evt
   */
  const onRouterEvent = (evt) => {
    if (!enabled || !evt) return Promise.resolve('off')
    const id = cueForRouterEvent(evt)
    // One failure episode ends when the link goes away - by the node disappearing, or by the router
    // committing away from it. That is when the next appearance becomes a new fact.
    if (evt.kind === 'gone' || (evt.kind === 'switch' && id === 'bt_gone')) said.clear()
    if (!id) return Promise.resolve('ignored')
    // One sentence per appearance, from whichever edge reaches it first. A refusal and the commit
    // that follows it half a minute later are ONE event to the person wearing them; the log showed
    // two identical 娃哦，蓝牙连上了 26 s apart because the commit cleared the gate.
    const src = evt.decision?.to || evt.to || evt.current?.src || ''
    const once = id === 'bt_arrived' && src ? `bt:${src}` : ''
    return play(id, `${evt.kind}:${id}`, once)
  }

  return {
    onRouterEvent,
    /**
     * Speak one cue now, from a call site that already knows what happened (the console
     * branches in index.js). One fact, two renderings: the line a person reads and the sound
     * the duck makes are decided in the same place, so they cannot disagree.
     */
    fire: (id, why, onceKey = '') => (enabled ? play(id, why, onceKey) : Promise.resolve('off')),
    /**
     * The duck's words when the board under it reboots - 娃哦，刚睡醒. Called from the input
     * watcher's re-seed after a restart, never from server start (a server starting is not a
     * duck waking).
     *
     * A baked clip, deliberately: nothing here waits on the LLM or the camera, so a cold start
     * costs one upload and a couple of seconds on the board even when the endpoint is down. The
     * small delay exists because the ready line and a headset arriving at the same moment both
     * want the speaker, and the cue machinery already knows how to wait for it (cueWaitS).
     */
    wake: async () => {
      if (!enabled || values['speak.bootWake'] === false) return 'off'
      const hold = Math.max(0, Number(values['speak.bootWakeDelayS'] ?? 0)) * 1000
      if (hold > 0) await sleep(hold)
      return play('boot_wake', 'boot', '')
    },
    /** Forget which failures already spoke (the router path does this itself on a route change). */
    forget: (why = '') => { said.clear(); log?.debug?.('cue.forget', { why }) },
    play,
    stats,
    enabled,
    fileFor,
    debounceMs,
    waitMs,
  }
}

/**
 * Which recorded prompt a mic-router event should say, or '' when it should say nothing.
 *
 * Extracted from the console handler because the mapping is the part with a judgement in it, and
 * a judgement that only exists inside a switch statement full of `process.stdout.write` cannot be
 * tested - which is how the case below first went unnoticed.
 *
 *  - `gone` (the node was removed from PipeWire) says 蓝牙断开了.
 *  - a committed switch to the earbuds says 娃哦，蓝牙连上了; a committed switch away from them
 *    says 蓝牙断开了 (`prevKind` is read before any branch rewrites the shared ref).
 *  - `refuse` with a Bluetooth target says 娃哦，蓝牙连上了 too. This is the correction: the line
 *    is a claim about the LINK, and a bluez input node existing - which is what `refuse` proves,
 *    since refusing means the router measured it - is the measurement of that link. Whether the
 *    ear is actually usable is a different fact with its own console line and its own numbers
 *    (rms/peak/voiced). Withholding every sound until the probe passed made "连上了" a statement
 *    about usability, and twice a person wearing the earbuds reported the disconnect/reconnect as
 *    "没有听到提示音" while the program was, by that narrower reading, behaving correctly.
 *  - `arrived` (a probe is starting) and `defer` stay silent: the former is not yet a fact, and
 *    the latter would repeat what the switch is about to say.
 */
export function cueForRouterEvent({ kind, decision, to = '', current, prevKind = '' }) {
  if (kind === 'gone') return 'bt_gone'
  // `committed` is not a router event at all: it is the deaf wait's own first commit, reported by
  // the call site (see index.js). `switch` needs an existing route to change and `arrived` is
  // deliberately silent because a starting probe is not yet a fact - which left the one arrival a
  // `start airpods` session is guaranteed to produce (the earbuds showing up while the session was
  // waiting for them) with no row in this table. Two live runs agreed on the symptom: 断开 audible,
  // 连上了 never, until someone took the buds off and put them back and `recaptured` fired 73 s late.
  if (kind === 'committed') return current?.kind === 'bt' ? 'bt_arrived' : ''
  if (kind === 'switch') {
    if (decision?.kind === 'bt') return 'bt_arrived'
    // Leaving a headset: the caller's prevKind if it has one, otherwise the decision's own `from`
    // node name. Deriving it from `from` rather than trusting a `from_kind` field that does not
    // exist is deliberate - a missing field would otherwise read as "we left a non-headset", which
    // is exactly the case where a cue is owed.
    const left = prevKind === 'bt' || /^bluez/i.test(String(decision?.from_kind || decision?.from || ''))
    return left ? 'bt_gone' : ''
  }
  if (kind === 'refuse' && /^bluez/i.test(String(decision?.to || to))) return 'bt_arrived'
  // The capture stream was re-hung on an earbud node that had gone away and come back (same name,
  // destroyed and recreated underneath us). That is the link coming back, measured by reopening
  // the stream on it - and it is the path every reconnect after the first takes, because the route
  // never changed. Leaving it unmapped is what made 只有第一次有提示音.
  if (kind === 'recaptured' && /^bluez/i.test(String(current?.src || to))) return 'bt_arrived'
  // Emitted when the earbud route this session requires has no mic to route to - which is
  // what the operator needs to hear as: the link we depended on is not carrying us.
  if (kind === 'exclusive_conflict') return 'bt_gone'
  return ''
}
