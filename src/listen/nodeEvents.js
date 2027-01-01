/**
 * PipeWire node events over the existing SSH stream.
 *
 * Why this exists: the microphone router used to notice "a headset appeared" by asking every
 * few seconds, so the best-case reaction to someone putting earbuds on was the poll interval.
 * PipeWire already pushes the fact -- `pw-dump -m` prints the current state and then keeps
 * printing one JSON array per change. Running it through `board.stream` is the same shape as
 * the audio capture: outbound SSH only, no port, no server for the board to call back to
 * (this sandbox has no LAN address, so nothing could reach us anyway).
 *
 * What this is NOT: a replacement for measuring. The event says a node exists. Whether the
 * microphone behind it hears anything is a different fact, and confusing the two is exactly
 * what made a session answer nothing (measured 2026-12-29: a connected-but-not-worn headset
 * arrives at rms 150 / voiced 0.19% next to a board mic at rms 1307 / voiced 24.8%). The
 * watcher only decides WHEN the router looks; `planSwitch` still decides whether to believe
 * the candidate.
 *
 * Observed protocol (board, PipeWire 0.3.65, 2026-12-29, `pw-record` started mid-stream):
 *   - the stream is a concatenation of pretty-printed JSON ARRAYS, not JSONL
 *   - the first array is the whole state dump
 *   - a removal is `[{"id": 93, "info": null}]` -- id only, no name
 *   - an addition/change is the whole object, with the name at info.props["node.name"]
 * So the watcher keeps its own id -> name map built from the dump, or a headset leaving would
 * be reported as "id 93 disappeared".
 */

const RTD = 'export XDG_RUNTIME_DIR=/run/user/1000; '
/** Continuous state dump: prints everything, then one array per change, until killed. */
export const PW_DUMP_MONITOR = RTD + 'exec pw-dump -m'

/** Input nodes we care about. Everything else (sinks, outputs, links, managers) is noise. */
export function isInputNodeName(name) {
  return /^(alsa_input|bluez_input)/.test(String(name || ''))
}

/** Name of a dumped object. Nodes carry it at info.props["node.name"]; other objects are not ours. */
export function objectName(obj) {
  return obj?.info?.props?.['node.name'] || ''
}

/**
 * Cut a chunk stream into top-level JSON arrays.
 *
 * Bracket counting, with strings and escapes tracked, because a pretty-printed payload has
 * `]` at every indentation level and splitting on lines would break on a nested array.
 *
 * The state lives IN THE OBJECT, deliberately. An earlier version was a generator that took a
 * chunk iterable, and the watcher called it once per arriving chunk -- which silently discarded
 * every array that spanned two chunks, including the opening dump (the biggest array on the
 * wire). The watcher then seeded its baseline from some later, smaller array, and reported
 * "no input nodes" on a board with a working microphone. A parser whose memory outlives one
 * call cannot be fed by a function call that forgets everything.
 */
export class ArrayScanner {
  constructor() {
    this.buf = ''
    this.depth = 0
    this.inStr = false
    this.esc = false
    this.dropped = 0
  }

  /** @returns {Array<object[]>} every top-level array completed by this chunk */
  push(chunk) {
    const s = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    const out = []
    for (let i = 0; i < s.length; i++) {
      const c = s[i]
      if (this.depth > 0) this.buf += c
      if (this.inStr) {
        if (this.esc) this.esc = false
        else if (c === '\\') this.esc = true
        else if (c === '"') this.inStr = false
        continue
      }
      if (c === '"') { this.inStr = true; continue }
      if (c === '[' || c === '{') {
        if (this.depth === 0 && c === '[') this.buf = '['
        this.depth++
        continue
      }
      if (c === ']' || c === '}') {
        this.depth--
        if (this.depth === 0 && c === ']') {
          const parsed = parseArray(this.buf)
          this.buf = ''
          if (parsed) out.push(parsed)
          else this.dropped++
        }
        if (this.depth < 0) { this.depth = 0; this.buf = '' } // stray "]", resynchronize
        continue
      }
    }
    return out
  }
}

/** Convenience wrapper for finite inputs (tests, replaying a captured file). */
export function* splitArrays(chunks) {
  const scanner = new ArrayScanner()
  for (const c of chunks) yield* scanner.push(c)
  if (scanner.dropped) yield* []
}

function parseArray(text) {
  try {
    const v = JSON.parse(text)
    return Array.isArray(v) ? v : null
  } catch {
    // One unparsable array must not end the event channel: a dropped change costs at most one
    // switch, a crashed watcher costs the rest of the session's fast reactions.
    return null
  }
}

/**
 * Watches input nodes on one board.
 *
 * `onNodes({ added, removed })` fires once per parsed array that actually changed the set of
 * input nodes. Property-only changes (a volume move, a state flip on a link) are dropped:
 * they do not change which microphone the plan would pick, and PipeWire emits them constantly.
 */
export class InputNodeWatcher {
  constructor({ board, log, onNodes, cmd = PW_DUMP_MONITOR, coalesceMs = 120, lifeS = 300, minLifeMs = 3000, restartBackoffMs = 200, maxQuickFailures = 3, onClosed = null, onRebooted = null }) {
    this.board = board
    this.log = log
    this.onNodes = onNodes
    this.onClosed = onClosed
    // The board came back. Called from the baseline re-seed that follows at least one restart -
    // never from the first baseline of a session, because a server starting is not a duck waking.
    this.onRebooted = onRebooted
    // The stream is bounded on purpose. Killing the local ssh process does not reliably kill
    // the remote command, and `pw-dump -m` writes only when something CHANGES -- so an orphan
    // it leaves behind can sit on the board for hours without ever noticing its stdout is gone.
    // That is the same family of bug as the keepalive loop that ran 72 minutes into a headset
    // that had disconnected: a stream nobody owns. A bounded lifetime means the board reaps it
    // even if this process is SIGKILLed; the restart below is what keeps a healthy session
    // covered, and each restart re-seeds the baseline, which recovers any delta that was lost.
    this.lifeS = Math.max(30, Number(lifeS) || 300)
    this.cmd = cmd === PW_DUMP_MONITOR
      ? cmd.replace('exec pw-dump -m', `exec timeout --kill-after=5 ${this.lifeS} pw-dump -m`)
      : cmd
    this.minLifeMs = Math.max(0, Number(minLifeMs) ?? 3000)
    this.restartBackoffMs = Math.max(0, Number(restartBackoffMs) || 200)
    this.maxQuickFailures = Math.max(1, Number(maxQuickFailures) || 3)
    this.coalesceMs = Math.max(0, Number(coalesceMs) || 0)
    this.restarts = 0
    // Set when a channel died under us (any code but the scheduled 124 expiry); answered by
    // the next re-seed, which is the moment the board is known to be back.
    this._diedUnderUs = false
    this._quickFails = 0
    this._startedAt = 0
    this._restartTimer = null
    this.child = null
    this.inputs = new Map() // node id -> node name
    this.baseline = false
    this._pending = { added: new Set(), removed: new Set() }
    this._timer = null
    this._scanner = new ArrayScanner()
    this.events = 0
    this.stopped = false
  }

  async start() {
    if (this.child) return { ok: true, why: 'already_running' }
    let child
    try {
      // Awaited on purpose. Board.stream happens to return its child synchronously, so an
      // unawaited `child` looked fine in production and was a Promise in every test double that
      // models a spawn honestly -- which meant the stdout/close handlers were attaching to a
      // Promise and dropping every event on the floor. The same class of mistake this project
      // keeps getting caught by: the fake is stricter than the real thing, and the real thing
      // papers over it.
      child = await this.board.stream(this.cmd, { label: 'mic.events' })
    } catch (e) {
      this.log?.warn?.('mic.events.failed', { err: String(e?.message ?? e).slice(0, 120) })
      return { ok: false, why: 'spawn_failed' }
    }
    if (!child) {
      this.log?.warn?.('mic.events.failed', { why: 'board.stream 没有返回子进程' })
      return { ok: false, why: 'no_child' }
    }
    this.child = child
    this._startedAt = Date.now()
    child.stdout?.on?.('data', (b) => this._feed(b))
    child.stderr?.on?.('data', () => {}) // pw-dump is chatty on stderr; the dump on stdout is the channel
    // The only liveness signal that is not a lie: PipeWire going quiet is normal (nothing
    // changes in an idle session), so a byte-timeout would fire in every session. An exit is
    // real -- and see _onClose, where a bounded lifetime turns that exit into a re-sync.
    child.on?.('close', (code) => this._onClose(code))
    this.log?.info?.('mic.events.start', { cmd: 'pw-dump -m' })
    return { ok: true, why: 'started' }
  }

  _onClose(code) {
    if (this.stopped) return
    const child = this.child
    this.child = null
    void child
    this._flush()
    const life = Date.now() - this._startedAt
    this._quickFails = life < this.minLifeMs ? this._quickFails + 1 : 0
    if (this._quickFails < this.maxQuickFailures) {
      // 124 is the bounded lifetime expiring: expected, and worth more than a debug line
      // because it is also the moment the baseline gets re-seeded.
      this.restarts++
      // 124 is the bounded lifetime expiring on schedule - every healthy session does this
      // every `lifeS` seconds, and it says nothing about the board. 255 is the channel dying
      // under us, which is what a reboot looks like from here. Only the latter can wake the duck.
      if (code !== 124) this._diedUnderUs = true
      this.log?.[(code === 124 ? 'debug' : 'info')]?.('mic.events.restart', {
        code, life_ms: life, restarts: this.restarts, events: this.events,
      })
      this.baseline = false
      this.inputs = new Map()
      this._restartTimer = setTimeout(() => {
        this._restartTimer = null
        if (!this.stopped) this.start()
      }, this.restartBackoffMs)
      this._restartTimer.unref?.()
      return
    }
    // A channel that dies on arrival three times is not a channel. Say so once and hand the
    // router back to polling, which is the only trigger left.
    this.log?.warn?.('mic.events.closed', {
      code, events: this.events, restarts: this.restarts, quick_fails: this._quickFails,
      hint: '事件通道起不来了 → 路由器退回轮询节奏',
    })
    this.onClosed?.(code)
  }

  _feed(chunk) {
    // One scanner for the life of the stream -- see the comment on ArrayScanner.
    for (const arr of this._scanner.push(chunk)) this._consume(arr)
    if (this._scanner.dropped && this._scanner.dropped !== this._droppedWarned) {
      this._droppedWarned = this._scanner.dropped
      this.log?.warn?.('mic.events.unparsable', { dropped: this._scanner.dropped, note: '丢一条改动最多晚一次切换；路由器还有守护轮询兜底' })
    }
  }

  _consume(arr) {
    if (!this.baseline) {
      // First array is the whole state: seed the map, report nothing. Reporting it would make
      // every session start with a storm of "microphones appeared".
      for (const o of arr) {
        const n = objectName(o)
        if (isInputNodeName(n)) this.inputs.set(o.id, n)
      }
      this.baseline = true
      this.log?.info?.('mic.events.baseline', { inputs: [...this.inputs.values()].map(shortName) })
      // Every stream death re-seeds here, and the restarts counter is the only thing that tells
      // "the board went away and came back" from "the session began". A reboot of the board is the
      // duck waking up, and this is the one place the server can see it happen: the streams died
      // (code 255, several times while sshd was down), and now a fresh array has arrived.
      if (this._diedUnderUs) {
        this._diedUnderUs = false
        this.reboots = (this.reboots || 0) + 1
        this.onRebooted?.({ restarts: this.restarts, reboots: this.reboots, inputs: [...this.inputs.values()] })
      }
      return
    }
    const added = []
    const removed = []
    for (const o of arr) {
      const gone = o.info === null
      const name = objectName(o)
      const known = this.inputs.has(o.id)
      const prev = this.inputs.get(o.id)
      if (!isInputNodeName(name) && !known) continue // a sink appeared, or a link changed: not our business
      if (gone) {
        this.inputs.delete(o.id)
        if (isInputNodeName(prev)) removed.push(prev)
        continue
      }
      if (!isInputNodeName(name)) {
        if (known) this.inputs.delete(o.id) // an object lost its name: treat as gone
        continue
      }
      if (prev === name) continue // property change on a node we already know
      this.inputs.set(o.id, name)
      if (prev) continue // renamed mid-flight: rare, and the plan re-resolves anyway on the next tick
      added.push(name)
    }
    if (!added.length && !removed.length) return
    this.events++
    for (const a of added) this._pending.added.add(a)
    for (const r of removed) this._pending.removed.add(r)
    this._schedule()
  }

  /**
   * The input node names online right now, read from the watcher's own map.
   *
   * This exists because the event payload is not a list of what is online: `onNodes` fires with
   * `{ added, removed, known }`, and only when the set *changes*. Using that payload as a list is
   * what ended the whole process on the board at 19:12:15 (`nodes(...).filter is not a function`),
   * and remembering only the last event is what made a heartbeat claim "0 inputs online" while the
   * built-in mic sat there. Ask the watcher, not the last event.
   */
  names() {
    return [...this.inputs.values()].map(shortName)
  }

  _schedule() {
    if (this.coalesceMs === 0) return this._flush()
    if (this._timer) return
    this._timer = setTimeout(() => {
      this._timer = null
      this._flush()
    }, this.coalesceMs)
    this._timer.unref?.()
  }

  _flush() {
    const { added, removed } = this._pending
    this._pending = { added: new Set(), removed: new Set() }
    if (!added.size && !removed.size) return
    // `known` rides along because "this node stopped hearing" and "this node no longer exists"
    // need different answers, and the router cannot tell them apart from an added/removed pair
    // alone when the removal arrives in a later burst than the silence.
    const payload = { added: [...added], removed: [...removed], known: [...this.inputs.values()] }
    this.log?.info?.('mic.events', { added: payload.added.map(shortName), removed: payload.removed.map(shortName) })
    this.onNodes?.(payload)
  }

  async stop() {
    this.stopped = true
    if (this._restartTimer) clearTimeout(this._restartTimer)
    this._restartTimer = null
    if (this._timer) clearTimeout(this._timer)
    this._timer = null
    const c = this.child
    this.child = null
    if (c?.kill) await Promise.resolve(c.kill('SIGTERM')).catch?.(() => {})
    return { events: this.events }
  }
}

/**
 * A bluez node name IS a headset's MAC address, which is an installation fact and belongs in
 * no log line (test/secrets.test.js can only scan files, not runtime output). Everything that
 * identifies the *kind* of node survives; the address does not.
 */
export function shortName(name) {
  const s = String(name || '')
  if (!s.startsWith('bluez_input.')) return s.slice(0, 64)
  const rest = s.slice('bluez_input.'.length).split('.')
  const addr = rest[0]
  const tail = addr.split(/[:_]/)
  const masked = tail.length > 2 ? `${tail[0]}_${tail[1]}_XX_XX_XX_XX` : 'XX'
  return `bluez_input.${masked}${rest.length > 1 ? '.' + rest.slice(1).join('.') : ''}`
}
