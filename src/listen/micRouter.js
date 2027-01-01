import { resolveSource, probeSource, pcmLevel } from './audioSource.js'
import { reapStaleCapture } from '../audio/mic.js'

/**
 * Call something that may be synchronous, may return a promise, or may throw on the spot, and
 * always come back with a settled promise. Teardown paths need this on every step: the injected
 * capture/keepalive objects are sync in some implementations and async in others, and taking
 * `.catch` off undefined throws on the FIRST line of a cleanup, so nothing behind it runs
 * (ops-log 06 #87 -- and it came back in new code the same day, which is why it is a rule).
 */
const settled = (f) => {
  try { return Promise.resolve(f()).catch(() => {}) } catch { return Promise.resolve() }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * Mid-session microphone routing.
 *
 * `start` used to choose the microphone once and keep it for the rest of the session, which
 * makes every real-world event a wrong answer: the headset connects two seconds after the
 * duck started listening and is never noticed, or the headset walks off to a phone mid-
 * conversation and the duck goes deaf while still capturing a node that no longer exists.
 * Both were measured, both produce the same symptom (「听不到」), and neither is visible in
 * any log line that exists today.
 *
 * The shape is: notice (poll the same plan `start` used) → measure the candidate → commit
 * only if the measurement is not obviously deaf → and treat the SCO keepalive as part of the
 * switch, not as a startup step.
 *
 * Why measurement and not the connection event: a headset input node that exists but hears
 * nothing is the normal case, not the exception -- earbuds on a desk, in-ear detection
 * muting the microphone, SCO degraded for want of a downlink. Measured 2026-12-29 in one
 * room in the same minute: the bluez source arrived at rms 150 / voiced 0.19% while the
 * board mic next to it arrived at rms 1307 / voiced 24.8%. An event-driven switch would have
 * committed to the deaf one and reported success.
 */

/** Anything under this peak over the probe window is digital zero, not a quiet room. */
const DEAF_PEAK = 400
/**
 * A candidate is refused when it is dramatically deader than the microphone already in use,
 * on both rms and voiced share. Relative, because no absolute threshold works: a worn
 * headset in a quiet room is legitimately quiet, and the same 150 rms is fine next to a
 * silent room and damning next to a board mic at 1307.
 */
const DEADER_RATIO = 0.3
/** 2 s of s16le mono at 16k: what the reference level is measured over. */
const REF_WINDOW_BYTES = 2 * 16000 * 2
/** Half a second of pure zeros is enough to go look; the verdict still needs the full window. */
const DEAF_VERIFY_BYTES = Math.floor(0.5 * 16000) * 2

/** Exact digital zero? A live analogue microphone never produces this, which is why it counts. */
export function allZero(buf) {
  if (!buf || !buf.length) return false
  const n = buf.length - (buf.length % 2)
  for (let i = 0; i < n; i += 2) {
    if (buf[i] !== 0 || buf[i + 1] !== 0) return false
  }
  return n > 0
}

/**
 * The decision, with no board, no capture and no clock in it, so the rules above can be
 * argued about in a test file instead of over SSH.
 *
 * @param current  {{src: string, kind: string}} what is capturing right now
 * @param resolved what the plan prefers right now (resolveSource output)
 * @param probe    measurement of the candidate (probeSource output), or null
 * @param ref      measurement of the current source over the probe window, or null
 */
export function planSwitch({ current, resolved, probe, ref, deafPeak = DEAF_PEAK, deaderRatio = DEADER_RATIO, trustLink = false }) {
  const from = current?.src ?? ''
  const to = resolved?.src ?? ''
  if (!to) return { action: 'none', reason: 'no_source_at_all', from, to: '' }
  if (to === from) return { action: 'none', reason: 'same', from, to }

  // Same kind, different node name. PipeWire has called this board's microphone both
  // alsa_input.platform-aic3104_analog.* and alsa_input.platform-sound-aic3104.*, and the two
  // mic-name queries in this project tie-break differently, so a different name is not
  // evidence of a different microphone. The router decides headset-versus-board; a rename
  // treated as a candidate produced a refusal warning once per poll about a microphone that
  // had not changed at all -- which is precisely how a working router looks broken.
  if (current?.kind && current.kind === resolved.kind && resolved.kind !== 'bt') {
    return { action: 'none', reason: 'same_kind', from, to, kind: resolved.kind }
  }

  // The headset is gone and something else answered. Falling back is never gated: there is
  // no candidate to be fooled by, and every second of probing is a second of not hearing the
  // person who is still talking to the duck.
  if (current?.kind === 'bt' && resolved.kind !== 'bt') {
    return { action: 'switch', reason: 'headset_gone', from, to, kind: resolved.kind, needsKeepalive: false, probeRequired: false }
  }

  // Anything else means moving *to* a headset (or to a re-created node of one), which is
  // exactly the case that lies. Measure first.
  if (!probe || !probe.samples) return { action: 'refuse', reason: 'no_audio', from, to, kind: resolved.kind }
  if (probe.peak < deafPeak) {
    // Exclusive mode trusts the LINK over a 1.5 s window. The link is already a measurement:
    // the SCO is up because the keepalive started it, the HFP profile is the card's active one,
    // and the node is PipeWire's own. What the window measures is the person, not the headset -
    // a worn AirPods in a quiet room reads rms 2-3 / peak 15-28, the same numbers a dead one
    // reads, and a live run spent 2 minutes refusing a working headset because nobody happened
    // to be talking in any of the four windows. Exact zero is still refused: that is a link
    // that is not carrying audio at all, not a quiet room.
    if (trustLink && probe.peak > 0) {
      return { action: 'switch', reason: 'link_trusted_quiet', from, to, kind: resolved.kind, probeRequired: false, trust: 'link', probe_rms: probe.rms, probe_peak: probe.peak }
    }
    return { action: 'refuse', reason: 'digital_zero', from, to, kind: resolved.kind }
  }
  if (ref && ref.samples && probe.rms < ref.rms * deaderRatio && probe.voicedPct < ref.voicedPct * deaderRatio) {
    return { action: 'refuse', reason: 'deader_than_current', from, to, kind: resolved.kind }
  }
  return {
    action: 'switch',
    reason: probe.rms >= ref?.rms * deaderRatio && ref?.samples ? 'probe_passed_or_better_than_current' : 'probe_passed_no_reference',
    from,
    to,
    kind: resolved.kind,
    needsKeepalive: resolved.kind === 'bt',
    probeRequired: true,
  }
}

export class MicRouter {
  /**
   * @param capture      the running Capture; switched in place (stop, new src, start)
   * @param keepalive    the Keepalive instance `start` created, if any
   * @param makeKeepalive () => Keepalive, used when switching into a headset without one
   * @param current      {{src, kind}} what is capturing now
   * @param utteranceOpen () => boolean: defer the switch out of a live utterance
   * @param onEvent      ({kind, ...}) => void: the human-readable line is the caller's job
   */
  constructor({
    board,
    mode,
    log,
    capture,
    current,
    keepalive = null,
    makeKeepalive,
    intervalMs = 5000,
    probeSecs = 1.5,
    deafPeak = DEAF_PEAK,
    deaderRatio = DEADER_RATIO,
    refuseCooldownMs = 20000,
    deafStreak = 3,
    watchdogMs = 45000,
    eventsLive = false,
    exclusive = false,
    deafCheckMs = 400,
    rearmSettleMs = 700,
    warmSettleMs = 2500,
    recaptureGapMs = 30000,
    deafHoldMs = 60000,
    utteranceOpen = () => false,
    onEvent,
  }) {
    this.board = board
    this.mode = mode
    this.log = log
    this.capture = capture
    this.current = { src: current?.src ?? '', kind: current?.kind ?? '' }
    this.keepalive = keepalive
    this.makeKeepalive = makeKeepalive
    this.intervalMs = Math.max(1000, Number(intervalMs) || 5000)
    this.probeSecs = Math.max(0.4, Number(probeSecs) || 1.5)
    // How long a freshly-started SCO keepalive is given before the first probe trusts it.
    // The HFP uplink opens 1-3 s after the link is up; probing at once reads digital zero from a
    // headset that is on and working. A live run measured rms=3.3 twice, 60 s apart, and only
    // passed on the third poll 139 s in - not because anything was wrong, but because each
    // 1.5 s window happened to end before the uplink had opened.
    this.warmSettleMs = Math.max(0, Number(warmSettleMs) || 0)
    this.deafPeak = Number(deafPeak) || DEAF_PEAK
    this.deaderRatio = Number(deaderRatio) || DEADER_RATIO
    this.refuseCooldownMs = Math.max(0, Number(refuseCooldownMs) || 0)
    this._announcedSrc = ''
    this._deferredFor = ''
    this.deafStreakMax = Math.max(2, Number(deafStreak) || 3)
    this._deafStreak = 0
    // When the PipeWire event stream is up, the poll is only a watchdog: it exists to cover a
    // silently hung event child, which nothing else can detect (an idle PipeWire is also
    // silent, so a byte-timeout would fire in every session). Without events, the poll IS the
    // trigger and stays fast.
    this.watchdogMs = Math.max(5000, Number(watchdogMs) || 45000)
    this.eventsLive = !!eventsLive
    this.pollMs = this.eventsLive ? this.watchdogMs : this.intervalMs
    // `start airpods` means "only the headset hears you": in exclusive mode the router never
    // considers the onboard mic, not even as a rescue when the headset goes deaf. The user
    // chose the channel; a silent substitution back to the board mic would be the router
    // disagreeing with an instruction, and the session would sound broken in a way that is
    // much harder to notice than one loud line saying the headset disappeared.
    this.exclusive = !!exclusive
    this.deafCheckMs = Math.max(100, Number(deafCheckMs) || 400)
    this._zeroBytes = 0
    this._lastDeafCheck = 0
    this.utteranceOpen = utteranceOpen
    this.onEvent = onEvent
    // A re-appearing headset gets one SCO re-arm (see _ensureKeepalive/restart), counted here so
    // a burst of events for the same arrival cannot spend the budget twice.
    this.rearmSettleMs = Math.max(0, Number(rearmSettleMs) || 700)
    // Reopening the capture stream is the repair for a link that died under a live stream. It is
    // cheap (~0.5 s) but not free: it costs the audio of that half-second. Budget: once per
    // arrival (always right), plus self-heal attempts at most every recaptureGapMs.
    this.recaptureGapMs = Math.max(5000, Number(recaptureGapMs) || 30000)
    // How long one deaf episode owns the console. A stalling SCO link does not go silent
    // cleanly -- it sends mostly exact zeros with a blip in between -- and a flag that clears
    // on any nonzero sample turns one bad minute into 16 identical warnings (live 22:03).
    this.deafHoldMs = Math.max(5000, Number(deafHoldMs) || 60000)
    this.recaptures = 0
    this._lastRecapture = 0
    this._deafLadder = 0
    this._recaptured = 0
    this._deafAnnounced = false
    this._deafEpisodeAt = 0
    this._arrival = 0
    this._armed = 0
    this._liveInputs = null
    this._announcedGone = ''
    this.timer = null
    this._busy = false
    this._ref = []
    this._refBytes = 0
    this._refused = new Map()
    // See lastRefusal(): the reason for the most recent refusal, kept for the deaf wait.
    this._lastRefusal = null
    this._lastProbe = null
    this.switches = 0
    /**
     * resolveSource logs the node it picked, which is exactly what the startup line is for.
     * Polled every few seconds that becomes twelve identical lines a minute about a
     * microphone that did not change, and a session log where the interesting events are
     * buried in a heartbeat is worse than no log. The quiet logger drops only that event;
     * a change still prints, through mic.watch below, with the numbers attached.
     */
    this._quietLog = {
      info: (ev, f) => {
        if (ev === 'mic.source') return
        log?.info?.(ev, f)
      },
      warn: (ev, f) => log?.warn?.(ev, f),
      error: (ev, f) => log?.error?.(ev, f),
      debug: () => {},
    }
  }

  /** Tap of the live capture, used as the reference the candidate is compared against. */
  tap(buf) {
    this._ref.push(buf)
    this._refBytes += buf.length
    while (this._refBytes > REF_WINDOW_BYTES && this._ref.length > 1) {
      this._refBytes -= this._ref.shift().length
    }
    // The deaf verdict itself lives in refresh() (one place, testable), but nothing here should
    // wait for a timer to notice it: exact zeros are detectable in half a second of audio, so
    // a run of them schedules a check immediately instead of at the next poll tick. That is the
    // difference between "12 s of nothing then a verdict" and "about 3 s".
    if (allZero(buf)) this._zeroBytes += buf.length
    else this._zeroBytes = 0
    if (this._zeroBytes >= DEAF_VERIFY_BYTES) {
      const now = Date.now()
      if (now - this._lastDeafCheck >= this.deafCheckMs) {
        this._lastDeafCheck = now
        this._lastRefresh = this.refresh('deaf-check').catch(() => {})
      }
    }
  }

  /**
   * PipeWire told us something changed. Whether it matters is a small decision, and it is
   * made here rather than in the watcher so the rules stay next to the rest of the routing
   * logic. Anything that cannot change the plan (a sink appeared, someone moved a volume) is
   * dropped without costing an SSH round trip.
   */
  onNodes({ added = [], removed = [], known = null } = {}) {
    if (Array.isArray(known)) this._liveInputs = known
    const headsetIn = added.some((n) => String(n).startsWith('bluez_input'))
    const headsetOut = removed.some((n) => String(n).startsWith('bluez_input'))
    const currentGone = removed.includes(this.current.src)
    // In exclusive mode every added input is worth a look: the headset may have come back
    // under a different node name (profile switch re-creates it as .headset-head-unit-msbc).
    const matters = headsetIn || headsetOut || currentGone || (this.exclusive && added.length > 0)
    if (!matters) {
      this.log?.debug?.('mic.events.ignored', { added: added.length, removed: removed.length })
      return { action: 'none', reason: 'event_not_relevant' }
    }
    if (headsetIn) {
      this._arrival++
      // A reconnect is new evidence about a node we measured under the OLD transport, so the
      // 20 s silence we owe it is spent. Refusing to re-measure a headset that just woke up is
      // how the router sat on a dead node while printing 「数字零」 every few seconds.
      let cleared = 0
      for (const [key, v] of this._refused) {
        if (String(key).startsWith('bluez_input') && Date.now() - v.at < this.refuseCooldownMs) { cleared++; this._refused.delete(key) }
      }
      if (cleared) this.log?.info?.('mic.refusals.cleared', { cleared, why: 'headset_reappeared' })
    }
    const reason = headsetIn ? 'event:headset_appeared' : currentGone ? 'event:current_node_gone' : 'event:headset_gone'
    // Kept so a caller (and the test file) can await the reaction instead of sleeping on it.
    this._lastRefresh = this.refresh(reason).catch(() => {})
    return { action: 'refresh', reason }
  }

  /** The event stream died: go back to the fast poll, because now it is the only trigger. */
  onEventsClosed() {
    this.eventsLive = false
    this.pollMs = this.intervalMs
    if (!this.timer) return
    clearInterval(this.timer)
    this.timer = setInterval(() => this.refresh('poll').catch(() => {}), this.pollMs)
    this.timer.unref?.()
    this.log?.info?.('mic.watch.poll_only', { interval_ms: this.pollMs })
  }

  refLevel() {
    return pcmLevel(Buffer.concat(this._ref))
  }

  /**
   * One check. Public and awaited by the caller so a test (and the CLI, right after a
   * headset connects) can force it without waiting for the timer.
   */
  async refresh(reason = 'poll') {
    if (this._busy) return { action: 'none', reason: 'busy' }
    this._busy = true
    try {
      // The running microphone is also a claim, and until now nothing ever tested it: the
      // router measured candidates and never the source already in use, so a route that went
      // deaf after a healthy start stayed in place for the whole session -- no answers, no
      // log line, everything above the waveform still "working". Exact zeros are the one
      // thing a live analogue microphone cannot produce (hiss is always nonzero), so they are
      // a verdict rather than a hint, and this is the only case where the router acts on the
      // current source by itself.
      const live = this.refLevel()
      if (live.samples >= 16000 && live.peak === 0) this._deafStreak++
      else {
        this._deafStreak = 0
        // The episode clears on PROOF OF HEARING (a window that peaks like a working analogue
        // microphone), or once the hold has run out -- not on the absence of exact zeros.
        // Clearing on 「峰值不是 0，所以不算聋」 is what made the warning come back every few
        // seconds through one stalled link: a stalling link is precisely the case where exact
        // zero windows and 12-count windows alternate forever.
        if (live.peak >= this.deafPeak || Date.now() - this._deafEpisodeAt > this.deafHoldMs) {
          this._deafAnnounced = false
          this._deafLadder = 0
        }
      }
      // Zeros from a node that no longer EXISTS are not evidence about a microphone. Without
      // this split, a headset that walked off to a phone in exclusive mode (route deliberately
      // kept) read as 「耳机麦在送数字零」 forever -- an accusation against hardware that had
      // already left the room, and the real fact (the node is gone, waiting for it to come
      // back) never appeared in the log.
      const known = this._liveInputs
      const nodeGone = !!(known && known.length && this.current.src && !known.includes(this.current.src))
      if (nodeGone) {
        this._deafStreak = 0
        if (this._announcedGone !== this.current.src) {
          this._announcedGone = this.current.src
          this.log?.warn?.('mic.gone', {
            src: this.current.src, kind: this.current.kind, live_inputs: known.length,
            exclusive: this.exclusive,
            note: '正在收音的节点已经不在 PipeWire 里了（不是"聋"，是"不在了"）' +
              (this.exclusive ? '；独占模式保持这条路由，耳机回来会自动接上' : '；下一轮按计划书换麦'),
          })
          // The arrival latch is void too: the node leaving is what makes "it came back"
          // worth saying again next time.
          this._announcedSrc = ''
          this.onEvent?.({ kind: 'gone', current: { ...this.current }, exclusive: this.exclusive, live_inputs: known.length })
        }
      } else if (this._announcedGone && known?.length && this.current.src && known.includes(this.current.src)) {
        // The node reported missing is online again, so the latch that kept that message off every
        // tick must not outlive the fact it was about. It was `once per src, forever`: the second
        // disconnect produced no mic.gone, no console line and no prompt sound at all, which is how
        // 「只有第一次耳机连接和断开有提示音」 was reported. A latch keyed to a state is reset by
        // the state, not by a counter.
        this._announcedGone = ''
        this._announcedSrc = ''
      }
      let mode = this.mode
      let reopenForArrival = ''
      // A deaf verdict in exclusive mode is tried against the two cheap repairs, in order of
      // cost, before it is turned into an accusation about someone's earbuds:
      //   1. no SCO keepalive running  -> the link itself degrades to silence in 2-3 s, so arm it
      //   2. keepalive running         -> then it is very often a dead STREAM, not a dead mic:
      //      measured on this duck, a fresh pw-record on the node showed a live idle floor
      //      (rms 3 / peak 23) while the session's stream -- linked to the node object that the
      //      disconnect destroyed -- read exact zero. Same node name, so no switch is coming.
      //   3. both tried                -> say it, once.
      if (!nodeGone && this._deafStreak >= this.deafStreakMax) {
        const present = !known || !known.length ? true : known.includes(this.current.src)
        if (this.exclusive && present && this.current.src) {
          this._deafLadder++
          if (this._deafLadder === 1 && !this.keepalive) {
            const k = await this._ensureKeepalive()
            this.log?.warn?.('mic.keepalive.arm', {
              src: this.current.src, ok: k.ok, why: k.why || '',
              note: '耳机麦全零但保活根本没起：先喂 SCO 链路，再谈这只麦聋不聋',
            })
            this._deafStreak = 0
            return { action: 'none', reason: 'keepalive_armed' }
          }
          if (this._deafLadder === 2 && Date.now() - this._lastRecapture > this.recaptureGapMs) {
            await this._recapture('deaf_with_live_node')
            return { action: 'none', reason: 'recaptured' }
          }
        }
        // Exclusive mode has nowhere to switch to, so saying it twice adds nothing but noise --
        // and this is the line that makes the flag above mean something. It was set for a whole
        // commit without ever being read, which is how the 52-lines-in-4-minutes storm came back
        // as 16 lines in 5 minutes with a "one per episode" fix in place and green tests.
        if (this.exclusive && this._deafAnnounced && this._deafLadder >= 3) {
          // The ladder is exhausted: keepalive armed, stream recaptured, and the link still
          // carries nothing. Trusting the link (planSwitch trustLink) bought the person a
          // switch without having to talk into a 1.5 s window; it does not buy the session an
          // infinite wait on a headset that is not sending. Give the route back - the session is
          // deaf either way, but a route we no longer hold lets the next appearance, the next
          // poll, or the next word re-probe instead of sitting in `same`.
          this._deafStreak = 0
          this._deafAnnounced = false
          this._deafLadder = 0
          const abandoned = { ...this.current }
          this.current = { src: '', kind: '' }
          this._announcedSrc = ''
          this.log?.warn?.('mic.trust_released', {
            src: abandoned.src, kind: abandoned.kind,
            note: '链路在但一直收不到声，放弃这次切换；节点再出现/再说话会重新量',
          })
          this.onEvent?.({ kind: 'released', current: abandoned, live_inputs: known?.length ?? -1 })
          return { action: 'refuse', reason: 'link_trusted_but_deaf', to: abandoned.src, from: abandoned.src }
        }
        if (this.exclusive && this._deafAnnounced) {
          this._deafStreak = 0
          return { action: 'none', reason: 'deaf_exclusive_announced', to: this.current.src }
        }
        this._deafStreak = 0
        this._deafAnnounced = true
        this._deafEpisodeAt = Date.now()
        this.log?.warn?.('mic.deaf', {
          src: this.current.src,
          kind: this.current.kind,
          windows: this.deafStreakMax,
          exclusive: this.exclusive,
          node_present: known && known.length ? known.includes(this.current.src) : 'unknown',
          keepalive: this.keepalive ? 'on' : 'off',
          live_inputs: known?.length ?? -1,
          note: this.exclusive
            ? '独占模式：不换麦。这只麦连着但全是数字零，问题在链路/佩戴，不在选择'
            : '连续几轮全是数字零：这只麦连着但什么都没听到，去问计划里的另一只',
        })
        this.onEvent?.({
          kind: 'deaf',
          current: {
            ...this.current,
            node_present: known && known.length ? known.includes(this.current.src) : 'unknown',
            keepalive: this.keepalive ? 'on' : 'off',
          },
          exclusive: this.exclusive,
        })
        if (this.exclusive) return { action: 'none', reason: 'deaf_exclusive', to: this.current.src }
        // Ask for the other microphone explicitly. Passing the configured mode back would
        // resolve to the same deaf node and the loop would spin on it forever.
        mode = this.current.kind === 'bt' ? 'onboard' : 'bt'
      }
      const resolved = await resolveSource(this.board, mode, this._quietLog)
      // Nothing is capturing yet: an exclusive session can start deaf on purpose (no headset
      // node at startup, `listen.waitSourceS` > 0) and the router then owns the first open.
      // Every poll would otherwise log `no_source_at_all`, which is one fact repeated eighteen
      // times per 90 s -- so the wait introduces itself once and the arrival stays the
      // interesting line.
      if (!this.current.src && !resolved.src) {
        if (!this._waitingAnnounced) {
          this._waitingAnnounced = true
          this.log?.warn?.('mic.wait_source', {
            mode, exclusive: this.exclusive,
            note: '还没有任何麦克风在收音：等耳机麦出现，出现并量得过就自动开流（等待期间板载麦是静音的）',
          })
          this.onEvent?.({ kind: 'waiting', mode })
        }
        return { action: 'none', reason: 'waiting_for_source', to: '' }
      }      // "The headset is back" and "the SCO link from before it left is still good" are not the
      // same fact: the old keepalive loop is happily playing its silent stream into a transport
      // that died with the previous connection, and _ensureKeepalive answers `already_running`.
      // One re-arm per arrival, then a beat for the new link to carry audio at all.
      if (this._arrival > 0 && this._arrival !== this._armed && (resolved.kind === 'bt' || (this.exclusive && this.current.kind === 'bt'))) {
        this._armed = this._arrival
        const k = await this._ensureKeepalive({ restart: true })
        this.log?.info?.('mic.keepalive.rearm', {
          ok: k.ok, why: k.why || '', src: resolved.src || this.current.src,
          note: '耳机重新出现，旧保活可能对着已死的 SCO → 重开一条再量',
        })
        if (this.rearmSettleMs) await new Promise((r) => setTimeout(r, this.rearmSettleMs))
        // And reopen the stream. This is the part that actually fixes the reported symptom: the
        // capture was linked to the node that got destroyed, the node came back UNDER THE SAME
        // NAME, so there was no switch to make and no switch ever happened -- exact zeros until
        // the process was restarted.
        if (this._recaptured !== this._arrival && this.current.src) {
          this._recaptured = this._arrival
          reopenForArrival = this.current.src
        }
      }
      if (this.exclusive && !resolved.src && this.current.kind === 'bt') {
        // The case that actually happens in exclusive mode: the headset node disappears, the
        // plan (headset only) answers with nothing, and `no_source_at_all` is otherwise silent.
        // Silence here is indistinguishable from "it stopped liking me", so it gets one line,
        // and the route is deliberately kept: when the earbuds come back the node re-appears and
        // the event stream brings the session back by itself.
        const key = 'exclusive_gone:' + this.current.src
        if (this._announcedSrc !== key) {
          this._announcedSrc = key
          this.log?.warn?.('mic.watch.exclusive', {
            kept: this.current.src,
            note: '耳机麦节点没了；要求只走耳机，所以保持这条路由（现在是听不到的状态），耳机回来会自动接上',
          })
          this.onEvent?.({ kind: 'exclusive_conflict', wanted: 'bt', found: '' })
        }
        return { action: 'none', reason: 'exclusive_no_source', to: '' }
      }
      if (this.exclusive && resolved.src && this.current.kind && resolved.kind && resolved.kind !== this.current.kind) {
        // "Only the headset" is an instruction, not a preference. Say it out loud once instead
        // of quietly doing the sensible thing: a duck that answers from a microphone the user
        // deliberately turned off is worse than a duck that admits the headset walked away.
        const key = 'exclusive:' + resolved.kind
        if (this._announcedSrc !== key) {
          this._announcedSrc = key
          this.log?.warn?.('mic.watch.exclusive', {
            wanted: this.current.kind,
            found: resolved.kind,
            src: resolved.src,
            note: '要求只走耳机，所以不切回板载麦',
          })
          this.onEvent?.({ kind: 'exclusive_conflict', wanted: this.current.kind, found: resolved.kind })
        }
        return { action: 'none', reason: 'exclusive_mode', to: resolved.src }
      }
      this._announcedSrc = this._announcedSrc.startsWith('exclusive:') ? '' : this._announcedSrc
      const refused = this._refused.get(resolved.src)
      if (refused && Date.now() - refused.at < this.refuseCooldownMs) {
        // One loud refusal per candidate. Re-probing a deaf headset every five seconds spams
        // the log with the same fact and costs an extra capture stream each time.
        return { action: 'none', reason: 'in_refusal_cooldown', to: resolved.src, refused_reason: refused.reason }
      }
      const decision = await this._decide(resolved)
      this._logDecision(decision, reason)
      // The headset came back and the decision is to stay on it: then the capture STREAM is the
      // thing to fix, not the route. Done after the decision on purpose -- a switch starts a new
      // stream by itself, and doing both would start the capture twice.
      if (reopenForArrival && decision.action !== 'switch') {
        await this._recapture('headset_reappeared')
        if (decision.action === 'none') return { ...decision, recaptured: true }
      }
      if (decision.action === 'refuse') {
        this._refused.set(decision.to, { at: Date.now(), reason: decision.reason })
        // Remembered for the deaf wait's heartbeat: "a node is there and we cannot measure
        // through it" is only useful if we can also say why we refused. Nothing else keeps
        // this -- the per-target cooldown map holds the same string but no one can tell which
        // target is the live candidate.
        this._lastRefusal = { kind: 'refuse', reason: decision.reason, at: Date.now(), probe: this._lastProbe }
        this.onEvent?.({ kind: 'refuse', decision, probe: this._lastProbe, ref: this._lastRef })
        return decision
      }
      if (decision.action !== 'switch') {
        if (decision.action === 'none' && decision.reason === 'headset_arrived' && this._announcedSrc !== decision.to) {
          // One notice per headset, not one per poll: this branch is hit every five seconds
          // while a refused headset sits there, and a console that repeats itself stops being
          // read. It exists because measuring takes a few seconds, and silence after someone
          // puts earbuds on reads as "it didn't notice".
          this._announcedSrc = decision.to
          this.onEvent?.({ kind: 'arrived', to: decision.to, probe: this._lastProbe, ref: this._lastRef })
        }
        return decision
      }
      if (this.utteranceOpen()) {
        this.log?.info?.('mic.switch.defer', { from: decision.from, to: decision.to, reason: 'utterance_in_progress' })
        if (this._deferredFor !== decision.to) {
          this._deferredFor = decision.to
          this.onEvent?.({ kind: 'defer', to: decision.to })
        }
        return { ...decision, action: 'none', reason: 'deferred_utterance' }
      }
      this._deferredFor = ''
      await this._commit(decision)
      return decision
    } catch (e) {
      this.log?.warn?.('mic.watch.error', { err: String(e?.message ?? e).slice(0, 160) })
      return { action: 'none', reason: 'error' }
    } finally {
      this._busy = false
    }
  }

  /**
   * `resolved.all` holds every bluez input node pactl listed, newest-index first after the
   * picker. If the one we picked is digital zero, the others get a probe of their own before we
   * accuse the headset: on this board the same headset's mic has been seen under two names, and
   * after a reconnect the stale leftover can win any tie a shell `head -1` is able to make.
   * Mutates this._target so the decision (and the log) names the node that was actually measured.
   */
  async _trySiblingNodes(resolved, probe) {
    this._target = resolved
    if (!probe || probe.peak >= this.deafPeak) return probe
    const alts = (resolved.all ?? []).filter((n) => n !== resolved.src).slice(0, 2)
    let best = probe
    for (const alt of alts) {
      const p = await probeSource(this.board, alt, { secs: this.probeSecs, log: this.log })
      this.log?.info?.('mic.candidate.sibling', {
        from: resolved.src, to: alt, peak: p.peak, rms: +p.rms.toFixed(1),
        note: p.peak >= this.deafPeak ? '这只听得见，改用它' : '也是数字零',
      })
      if (p.peak > best.peak) { best = p; this._target = { ...resolved, src: alt } }
      if (p.peak >= this.deafPeak) break
    }
    return best
  }

  async _decide(resolved) {
    this._target = resolved
    const ref = this.refLevel()
    this._lastRef = ref
    let probe = null
    let probeKind = ''
    this.keepaliveStartedByUs = false
    if (resolved.src && resolved.src !== this.current.src && resolved.kind === 'bt') {
      // In exclusive mode the decision "use the headset" was already made by whoever typed
      // `start airpods`, so there is nothing to protect: bring the SCO keepalive up first and
      // measure once. That is what makes the fast path fast -- the cold/warm pair below costs
      // two probe windows, and it exists only to avoid opening an SCO link for a candidate we
      // might decline.
      if (this.exclusive) {
        const k = await this._ensureKeepalive()
        this.keepaliveStartedByUs = !!k.started
        // Let the link open before measuring it (see warmSettleMs). Only when the keepalive was
        // actually started here; one that was already running has had its settle long ago.
        if (k.started && this.warmSettleMs > 0) await sleep(this.warmSettleMs)
        probe = await probeSource(this.board, resolved.src, { secs: this.probeSecs, log: this.log })
        probeKind = 'exclusive_warm'
        probe = await this._trySiblingNodes(resolved, probe)
        this._lastProbe = probe
        this._lastProbeKind = probeKind
        return planSwitch({ current: this.current, resolved: this._target, probe, ref, deafPeak: this.deafPeak, deaderRatio: this.deaderRatio, trustLink: true })
      }
      // Measure cold first, without touching the SCO keepalive.
      //
      // Two facts pull in opposite directions. An SCO uplink with no downlink goes to digital
      // zero 2-3 s after the link comes up, so a healthy worn headset also measures as
      // silence -- refusing on a cold measurement would refuse every real headset. But
      // starting the keepalive is not free on this board: it opens an SCO/HFP link, and an
      // SCO link with the earbuds away from the duck is exactly the state that made a session
      // answer nothing while its own voice went out quietly. So: measure cold, and only
      // escalate to the keepalive when the cold numbers would otherwise refuse a headset that
      // might simply be an unmaintained link. If it is still deaf with the keepalive up, the
      // refusal rolls the keepalive back -- no SCO left running for a microphone we declined
      // to use.
      probe = await probeSource(this.board, resolved.src, { secs: this.probeSecs, log: this.log })
      probeKind = 'cold'
      probe = await this._trySiblingNodes(resolved, probe)
      const cold = planSwitch({ current: this.current, resolved: this._target, probe, ref, deafPeak: this.deafPeak, deaderRatio: this.deaderRatio })
      if (cold.action === 'refuse') {
        this.log?.info?.('mic.probe.cold', {
          to: resolved.src,
          why: cold.reason,
          rms: +probe.rms.toFixed(1),
          peak: probe.peak,
          voiced_pct: +probe.voicedPct.toFixed(2),
          ref_rms: ref.samples ? +ref.rms.toFixed(1) : -1,
          next: 'SCO 保活起来再量一次（不保活的 SCO 上行本来就会退化成数字零）',
        })
        const k = await this._ensureKeepalive()
        this.keepaliveStartedByUs = !!k.started
        probe = await probeSource(this.board, resolved.src, { secs: this.probeSecs, log: this.log })
        probeKind = 'warm'
      }
    }
    // The last-line-wins resolution above may have picked the leftover node; if it measured as
    // digital zero, ask the other bluez nodes before accusing the headset of being deaf. On a
    // reconnect this is the difference between "found the live one in 4 s" and "refused, 20 s of
    // silence, repeat".
    probe = await this._trySiblingNodes(this._target, probe)
    this._lastProbe = probe
    this._lastProbeKind = probeKind
    const d = planSwitch({
      current: this.current,
      resolved: this._target,
      probe,
      ref,
      deafPeak: this.deafPeak,
      deaderRatio: this.deaderRatio,
    })
    if (d.action === 'refuse' && this.keepaliveStartedByUs && !this.exclusive) {
      // We opened an SCO link to find out, and the answer was no. Put the board back.
      const k = this.keepalive
      this.keepalive = null
      this.keepaliveStartedByUs = false
      if (k) await k.stop().catch(() => {})
      d.keepalive_rolled_back = true
      this.log?.info?.('mic.keepalive.rollback', { to: d.to, why: d.reason, note: '没切成耳机麦，就不该留着 SCO 链路开着' })
    }
    return d
  }

  _logDecision(d, reason) {
    if (d.action === 'none' && d.reason === 'same') return
    const fields = {
      reason,
      from_kind: this.current.kind,
      to_kind: d.kind || '',
      from: d.from,
      to: d.to,
      why: d.reason,
      probe_rms: this._lastProbe ? +this._lastProbe.rms.toFixed(1) : -1,
      probe_kind: this._lastProbeKind || '',
      probe_peak: this._lastProbe?.peak ?? -1,
      probe_voiced_pct: this._lastProbe ? +this._lastProbe.voicedPct.toFixed(2) : -1,
      ref_rms: this._lastRef ? +this._lastRef.rms.toFixed(1) : -1,
      ref_voiced_pct: this._lastRef ? +this._lastRef.voicedPct.toFixed(2) : -1,
    }
    if (d.action === 'refuse') this.log?.warn?.('mic.switch.refuse', fields)
    else if (d.action === 'switch') this.log?.info?.('mic.watch.candidate', fields)
    else this.log?.info?.('mic.watch', fields)
  }

  /** Stop the board-side stream and start a fresh one on the SAME node. */
  async _recapture(reason) {
    const src = this.current.src
    const kind = this.current.kind
    const reap = await reapStaleCapture(this.board, src, { log: this.log, reason }).catch(() => ({ killed: 0 }))
    await settled(() => this.capture.stop())
    this.capture.src = src
    this.current = { src, kind }
    this._ref = []
    this._refBytes = 0
    this._deafStreak = 0
    this._deafAnnounced = false
    this._deafLadder = 0
    // Same reason as the deaf latches above: this node went away and came back, so everything the
    // router already told the operator about it is a statement about a node that no longer exists.
    this._announcedGone = ''
    this._announcedSrc = ''
    this.recaptures++
    this._lastRecapture = Date.now()
    settled(() => this.capture.start())
    this.log?.warn?.('mic.recapture', {
      src, kind, reason, reaped: reap.killed,
      note: '采集流挂在已销毁的节点上只会送数字零（同名重建不会触发切换）→ 重新开一条流',
    })
    this.onEvent?.({ kind: 'recaptured', current: { src, kind }, reason, reaped: reap.killed })
    return { action: 'none', reason: 'recaptured' }
  }

  async _ensureKeepalive({ restart = false } = {}) {
    if (this.keepalive && restart) {
      const old = this.keepalive
      this.keepalive = null
      await settled(() => old.stop())
    }
    if (this.keepalive) return { ok: true, started: false, why: 'already_running' }
    if (!this.makeKeepalive) return { ok: false, started: false, why: 'no_factory' }
    const k = this.makeKeepalive()
    const r = await k.start()
    if (r.ok) this.keepalive = k
    else await settled(() => k.stop())
    return { ...r, started: !!r.ok }
  }

  /**
   * Why the router last said no to a candidate, or null. Read by the deaf wait to report
   * WHY it is still waiting; cleared by a commit, because "there is a node we refused" while
   * already listening through a node is a stale sentence.
   */
  lastRefusal() {
    return this._lastRefusal || null
  }

  async _commit(d) {
    this._lastRefusal = null
    const toKind = d.kind
    // Order matters twice over. Leaving a headset has to stop the keepalive (an orphan keeps
    // playing its silent stream into a link that is gone), and entering one has to have the
    // keepalive up before the new capture is trusted -- _ensureKeepalive already ran in
    // _decide, this only covers the ungated fallback path.
    const keepR = toKind === 'bt' ? await this._ensureKeepalive() : null
    const oldKeepalive = this.keepalive
    await settled(() => this.capture.stop())
    this.capture.src = d.to
    this.current = { src: d.to, kind: toKind }
    this.switches++
    // Audio from the previous microphone would poison the next comparison.
    this._ref = []
    this._refBytes = 0
    settled(() => this.capture.start())
    if (toKind !== 'bt' && oldKeepalive) {
      this.keepalive = null
      await settled(() => oldKeepalive.stop())
    }
    this.log?.info?.('mic.switch', {
      from: d.from,
      to: d.to,
      kind: toKind,
      why: d.reason,
      switches: this.switches,
      keepalive: keepR ? `${keepR.ok ? 'on' : 'failed:' + (keepR.why || '')}` : oldKeepalive ? 'off' : 'none',
      probe_rms: this._lastProbe ? +this._lastProbe.rms.toFixed(1) : -1,
    })
    this.onEvent?.({ kind: 'switch', decision: d, keepalive: keepR })
  }

  start() {
    if (this.timer) return this
    this.timer = setInterval(() => {
      this.refresh('poll').catch(() => {})
    }, this.pollMs)
    this.timer.unref?.()
    this.log?.info?.('mic.watch.start', {
      mode: this.mode,
      interval_ms: this.pollMs,
      trigger: this.eventsLive ? 'pw-dump -m events + watchdog poll' : 'poll',
      exclusive: this.exclusive,
      probe_secs: this.probeSecs,
      current: this.current.src,
      kind: this.current.kind,
    })
    return this
  }

  /** A live event channel makes the poll a watchdog; switching to it mid-session is allowed. */
  setEventsLive(live) {
    this.eventsLive = !!live
    const next = this.eventsLive ? this.watchdogMs : this.intervalMs
    if (next === this.pollMs) return this.pollMs
    this.pollMs = next
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = setInterval(() => this.refresh('poll').catch(() => {}), this.pollMs)
      this.timer.unref?.()
    }
    return this.pollMs
  }

  async stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    const k = this.keepalive
    this.keepalive = null
    if (k) await k.stop().catch(() => {})
    return { switches: this.switches }
  }
}
