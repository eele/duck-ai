/**
 * Playback queue.
 *
 * Sentences arrive from the model as they are produced and are played in order by
 * a single worker, so a long answer starts sounding before it is finished being
 * thought. Two properties matter more than throughput:
 *
 *   - first audio is the number the user judges, so it gets its own mark;
 *   - the duck must not listen to itself. After each utterance the mic is held
 *     closed for `guardS` seconds (measured 0.5 s at volume 0.60); without that
 *     delay the duck answers its own voice, which is the single most annoying
 *     failure this project has produced.
 */

export class Speaker {
  /**
   * @param {{player: {play: (text: string) => Promise<{ok: boolean, ms?: number, reason?: string}>,
   *                 abort?: () => Promise<any>|any},
   *          log?: any, guardS?: number, maxQueue?: number, onIdle?: () => void}} opts
   */
  constructor({ player, log, guardS = 0.5, maxQueue = 24, onIdle }) {
    if (!player || typeof player.play !== 'function') throw new Error('Speaker needs a player with play()')
    this.player = player
    this.log = log
    this.guardS = Number(guardS)
    this.maxQueue = maxQueue
    this.onIdle = onIdle
    /** @type {string[]} */
    this.queue = []
    this.running = false
    this.current = null
    /** Timestamp (ms) before which the mic must stay closed. */
    this.guardUntil = 0
    this.played = 0
    this.dropped = 0
    this.firstAudioMs = null
    this.t0 = Date.now()
  }

  get queued() {
    return this.queue.length
  }

  get busy() {
    return this.running || this.queue.length > 0
  }

  /** @returns {boolean} accepted (false when the queue is full or nothing to say) */
  enqueue(sentence) {
    const text = String(sentence ?? '').trim()
    if (!text) return false
    if (this.queue.length >= this.maxQueue) {
      this.dropped++
      this.log?.warn?.('speaker.overflow', { dropped: this.dropped, queued: this.queue.length })
      return false
    }
    this.queue.push(text)
    this.log?.debug?.('speaker.enqueue', { n: this.queue.length, chars: text.length })
    // Kick the drain here as well as in start(): the loop exits whenever the queue
    // runs dry, so a caller that started early (the normal case -- the brain starts
    // playback before the first sentence exists) would otherwise leave these
    // sentences sitting in a queue nobody drains.
    this.start()
    return true
  }

  /**
   * Start the drain loop without awaiting it (overlap of thinking and speaking).
   * Idempotent while running. A fresh drain restarts the first-audio clock, so
   * `first_audio_ms` always describes the current turn rather than the process.
   */
  start() {
    if (this.running) return
    this.running = true
    this.t0 = Date.now()
    this.firstAudioMs = null
    this._loop().catch((e) => this.log?.error?.('speaker.loop', { err: String(e?.message ?? e) }))
  }

  async _loop() {
    while (this.queue.length) {
      const text = this.queue.shift()
      this.current = text
      const t0 = Date.now()
      this.log?.req?.('speaker.play', { chars: text.length, queued: this.queue.length })
      let r
      try {
        r = await this.player.play(text, { onStart: (info) => this._firstAudio(text, info?.basis ?? 'player_hook') })
      } catch (e) {
        r = { ok: false, reason: String(e?.message ?? e) }
      }
      const ms = Date.now() - t0
      this.played++
      // Fallback for players without a start marker: once play() has returned, sound
      // started somewhere at or before this instant. Honest, just late.
      this._firstAudio(text, 'play_returned')
      // Stage times: the queue is where a slow board shows up, and "play took 4 s"
      // is only actionable if it says how much of that was synthesis, push and play.
      this.log?.res?.('speaker.play', {
        ok: Boolean(r?.ok),
        ms,
        synth_ms: r?.synthMs ?? -1,
        put_ms: r?.putMs ?? -1,
        board_ms: r?.playMs ?? -1,
        reason: r?.reason ?? ''
      })
      // Semi-duplex guard: measured self-healing time at volume 0.60 (D9).
      this.guardUntil = Date.now() + Math.round(this.guardS * 1000)
      this.current = null
    }
    this.running = false
    this.onIdle?.()
  }

  /**
   * Record the moment sound began, once per drain. `basis` says how we know: a
   * marker from the board, a marker from the script, or merely the player having
   * returned. A latency number that cannot say which one it was is worthless a
   * week later, so the basis travels with it.
   */
  _firstAudio(text, basis) {
    if (this.firstAudioMs !== null) return
    this.firstAudioMs = Date.now() - this.t0
    this.log?.info?.('speaker.first_audio', { ms: this.firstAudioMs, basis, chars: String(text ?? '').length })
    // Hook for callers that need a different zero point. The speaker measures from
    // its own turn start; a voice loop needs the wait measured from when the sentence
    // was heard, which is a few hundred milliseconds earlier and is the number the
    // person is actually waiting for.
    this.onFirstAudio?.({ ms: this.firstAudioMs, basis, text })
  }

  /**
   * True while sound plays, is queued, or the tail guard still covers the room.
   * This closes the microphone gate: the measured self-hearing problem is not
   * hypothetical, and a duck answering its own voice should be impossible by
   * construction rather than by tuning a threshold.
   */
  busy() {
    return Boolean(this.playing || this.queue.length || Date.now() < this.guardUntil)
  }

  /** Wait until the queue is empty and the guard window has passed (M2 uses this). */
  async idle() {
    while (this.running || this.queue.length) await new Promise((r) => setTimeout(r, 40))
    const wait = this.guardUntil - Date.now()
    if (wait > 0) await new Promise((r) => setTimeout(r, wait))
  }

  /**
   * Local stop (decision D3): drop everything not yet started, kill the utterance
   * in flight, and leave the guard window alone -- after a stop the mic still needs
   * the same rest, otherwise the stop command echoes into a new turn.
   */
  async stopAll() {
    const dropped = this.queue.length
    this.queue = []
    if (this.player.abort) {
      try {
        await this.player.abort()
      } catch (e) {
        this.log?.warn?.('speaker.abort.failed', { err: String(e?.message ?? e) })
      }
    }
    this.guardUntil = Date.now() + Math.round(this.guardS * 1000)
    this.log?.info?.('speaker.stop', { dropped })
    return { dropped }
  }

  stats() {
    return { played: this.played, dropped: this.dropped, first_audio_ms: this.firstAudioMs ?? -1, queued: this.queue.length }
  }
}
