/**
 * Speech recognition through the Qwen3-ASR HTTP service.
 *
 *   POST <url>  multipart/form-data: file=<wav>, language=auto|zh|en
 *
 * Two things about that service decide the shape of this file:
 *
 * 1. It is *stateless per request*. It is not told when a sentence started or ended,
 *    so something on this side has to cut the audio -- see VadWorker.
 * 2. It answers with plain text and nothing else that matters. So everything the
 *    local pipeline used to do for free (partial results while you talk, timestamps)
 *    is simply not available here, and this file does not pretend otherwise.
 *
 * What this file deliberately does NOT do: no gain, no denoise, no resample, no
 * filter of any kind. The bytes that go out are the bytes the microphone produced,
 * sliced at the ends by the VAD's own boundaries plus a margin. That margin is the
 * whole design: the VAD's own edges are *tight* (measured on the reference corpus:
 * VAD reported 6.27-8.93 s for a sentence that actually ran 5.67-9.53 s), and a tight
 * edge on a non-streaming recogniser is a front-truncated first syllable and a cut-off
 * final one. Padding is not tuning -- it is not making the audio nicer, it is making
 * sure the audio is *complete*.
 */

/** 44-byte RIFF/WAVE header. The service rejects headerless PCM with HTTP 400
 *  ("audio decode failed"), and our capture chain produces headerless PCM. */
export function pcmToWav(pcm, sampleRate = 16000, channels = 1) {
  const out = Buffer.alloc(44 + pcm.length)
  out.write('RIFF', 0)
  out.writeUInt32LE(36 + pcm.length, 4)
  out.write('WAVE', 8)
  out.write('fmt ', 12)
  out.writeUInt32LE(16, 16) // fmt chunk size
  out.writeUInt16LE(1, 20) // PCM
  out.writeUInt16LE(channels, 22)
  out.writeUInt32LE(sampleRate, 24)
  out.writeUInt32LE(sampleRate * channels * 2, 28) // byte rate
  out.writeUInt16LE(channels * 2, 32) // block align
  out.writeUInt16LE(16, 34) // bits
  out.write('data', 36)
  out.writeUInt32LE(pcm.length, 40)
  pcm.copy(out, 44)
  return out
}

/**
 * Merge VAD marks into request windows.
 *
 * The recogniser splits one spoken sentence into several VAD marks whenever the
 * speaker pauses for breath (the reference corpus's digit string splits into four),
 * and a request per mark means four requests, four partial answers, and a text that
 * has to be glued back together with the word boundaries already lost. So: widen each
 * mark by the margins, then merge windows that touch.
 *
 * @param {{t0:number,t1:number}[]} marks seconds of fed audio
 * @param {{prerollMs:number, tailMs:number, mergeMs:number, maxSeconds:number}} opts
 * @returns {{start:number,end:number,marks:number}[]} in ascending order
 */
export function planWindows(marks, { prerollMs = 500, tailMs = 500, mergeMs = 700, maxSeconds = 20 } = {}) {
  const pre = prerollMs / 1000
  const tail = tailMs / 1000
  const out = []
  for (const m of marks ?? []) {
    const start = Math.max(0, Number(m.t0) - pre)
    const end = Math.max(start + 0.2, Number(m.t1) + tail)
    const prev = out[out.length - 1]
    // Two marks belong to one sentence when the gap between the *windows* closes.
    // Comparing windows (not the raw marks) is the point: with a 0.5 s margin on each
    // side, marks 0.4 s apart overlap and are sent as one request, which is what the
    // ear would call one sentence.
    if (prev && start - prev.end <= mergeMs / 1000) {
      prev.end = Math.max(prev.end, end)
      prev.marks++
      // A merged window inherits the *later* mark's arrival time: the sentence is only
      // over once the last piece of it has stopped arriving.
      prev.wall = Math.max(prev.wall, Number(m.wall ?? prev.wall))
    } else {
      out.push({ start, end, marks: 1, wall: Number(m.wall ?? 0) })
    }
  }
  // A runaway mark (a fan surge the VAD believed for 40 s) must not turn into one
  // enormous request: long audio is also where the service starts repeating the first
  // sentences at the end. Cut at maxSeconds on a window boundary and say so upstream.
  return out.map((w) => {
    const len = w.end - w.start
    if (len <= maxSeconds) return w
    return { ...w, end: w.start + maxSeconds, clipped: true, full: len }
  })
}

/**
 * A byte ring with a sample clock, so "give me 6.2 s to 9.4 s of what the mic heard"
 * can be answered at any time without keeping the whole conversation in RAM.
 *
 * The clock counts *fed* samples, which is also what the VAD counts in its own input,
 * so t0/t1 line up by construction. Half-duplex gating drops bytes before they reach
 * either side, so the clock skips them identically -- if the buffer ever counted wall
 * time instead, gated audio would shift every window by the length of the duck's own
 * sentences.
 */
export class RawRing {
  /** @param {number} sampleRate @param {number} keepSeconds how far back slicing can reach */
  constructor(sampleRate = 16000, keepSeconds = 60) {
    this.sr = sampleRate
    this.cap = Math.max(1, Math.ceil(sampleRate * 2 * keepSeconds))
    this.buf = Buffer.allocUnsafe(this.cap)
    this.fedSamples = 0
    this.dropped = 0
  }

  push(chunk) {
    if (!chunk?.length) return
    // The clock counts samples of what was *fed*; the buffer holds only what still fits.
    // Advancing the clock by the copied amount instead would make every window land a
    // factor of two away from the audio it names -- and the recogniser would answer the
    // wrong half-second as a fluent sentence.
    const samples = Math.floor(chunk.length / 2)
    const kept = chunk.length > this.cap ? chunk.subarray(chunk.length - this.cap) : chunk
    const start = (this.fedSamples * 2) % this.cap
    const room = this.cap - start
    if (kept.length <= room) {
      kept.copy(this.buf, start, 0, Math.floor(kept.length / 2) * 2)
    } else {
      // wrap: head of the chunk at the end of the buffer, tail at the beginning
      kept.copy(this.buf, start, 0, room)
      kept.copy(this.buf, 0, room)
    }
    const capacity = Math.floor(this.cap / 2)
    const before = this.fedSamples
    // The clock keeps counting past the end of the ring -- that is what lets slice() say
    // "that audio is gone" instead of returning whatever bytes sit at those offsets.
    this.fedSamples += samples
    if (before + samples > capacity) this.dropped += (before + samples - capacity) * 2
  }

  get bytesKept() {
    return Math.min(this.fedSamples * 2, this.cap)
  }

  /**
   * @param {number} fromS @param {number} toS seconds on the fed clock
   * @returns {{pcm: Buffer|null, reason?: string, fromS: number, toS: number}}
   */
  slice(fromS, toS) {
    const endSamp = this.fedSamples
    const from = Math.max(0, Math.floor(fromS * this.sr))
    const to = Math.min(endSamp, Math.ceil(toS * this.sr))
    if (to <= from) {
      return { pcm: null, reason: `nothing to slice (${fromS.toFixed(2)}~${toS.toFixed(2)}, kept=${(endSamp / this.sr).toFixed(2)}s)`, fromS, toS }
    }
    const oldest = Math.max(0, endSamp - Math.floor(this.cap / 2))
    if (from < oldest) {
      // Requesting audio older than the ring is a bug somewhere upstream, and slicing it
      // anyway would return *some* bytes -- the tail of a later sentence -- which the
      // recogniser would happily transcribe into a plausible sentence. Fail loudly.
      return { pcm: null, reason: `window older than the ring (${((oldest - from) / this.sr).toFixed(2)}s lost)`, fromS, toS }
    }
    const a = (from * 2) % this.cap
    const len = (to - from) * 2
    const pcm = Buffer.allocUnsafe(len)
    if (a + len <= this.cap) {
      this.buf.copy(pcm, 0, a, a + len)
    } else {
      this.buf.copy(pcm, 0, a, this.cap)
      this.buf.copy(pcm, len - (a + len - this.cap), 0, a + len - this.cap)
    }
    return { pcm, fromS: from / this.sr, toS: to / this.sr }
  }

  stats() {
    return { fed_s: +(this.fedSamples / this.sr).toFixed(2), keep_s: +(this.cap / 2 / this.sr).toFixed(1), dropped_bytes: this.dropped }
  }
}

/**
 * The HTTP recogniser as a drop-in for AsrWorker: same feed()/start()/stats() and the
 * same onFinal callback shape.
 *
 * What is intentionally missing: onPartial. There is no streaming result from a
 * one-shot endpoint, and inventing a fake partial (an empty one, or last turn's text)
 * would make `loop.js`'s barge-in path believe it is seeing words. Barge-in is
 * therefore not available on this backend and the startup line says so.
 */
export class HttpAsr {
  /**
   * @param {{vad: object, url: string, language?: string, log?: object, onFinal?: Function,
   *   sampleRate?: number, prerollMs?: number, tailMs?: number, mergeMs?: number,
   *   maxSeconds?: number, timeoutMs?: number, sendDebounceMs?: number, keepSeconds?: number,
   *   fetchFn?: Function, pythonReadyTimeoutMs?: number}} opts
   */
  constructor(opts) {
    this.o = opts
    this.log = opts.log
    this.sr = opts.sampleRate ?? 16000
    this.onFinal = opts.onFinal
    /** @type {((p:object)=>boolean)|boolean} half-duplex gate, set by VoiceLoop */
    this.gateOpen = () => true
    this.ring = new RawRing(this.sr, opts.keepSeconds ?? 90)
    this.marks = []
    this.windows = []
    /** windows already handed to the recogniser, so each one is sent exactly once */
    this.sent = []
    /**
     * How far the recogniser has already been given audio, on the audio clock. Anything
     * before this line has been answered once and must never be asked about again.
     */
    this.sentUpTo = 0
    this.dupSeconds = 0
    this.vad = opts.vad
    this.bytes = 0
    /**
     * Capability flags the voice loop reads. This backend answers one request with one text
     * and nothing else, so there is no streaming result to interrupt on: `onPartial` is
     * never called here, and declaring `partials = false` is what stops the loop from buying
     * the cost of an open microphone (hearing the duck's own answer through the listener's
     * own earphones) while getting none of the barge-in benefit.
     */
    this.partials = false
    this.backend = 'http'
    /** @type {object[]} */
    this._finals = []
    this.droppedWhileSpeaking = 0
    this.requests = 0
    this.failures = 0
    this.empties = 0
    this.lastErr = ''
    this._timer = null
    this._inflight = 0
    this.startedAt = 0
    this._fetch = opts.fetchFn ?? ((u, init) => fetch(u, init))
  }

  start() {
    this.startedAt = Date.now()
    this.vad?.start?.()
    // `null` counts: the loop and the tests assign the callback after construction, and
    // a worker created with `onSeg: null` would otherwise never be wired and the duck
    // would hear itself out of a VAD that reports nothing.
    if (this.vad?.onSeg == null) {
      this.vad.onSeg = (m) => this.onMark(m)
    }
    this.log?.info?.('asr.http', {
      url: this.o.url, language: this.o.language ?? 'auto',
      margin_ms: [this.o.prerollMs ?? 500, this.o.tailMs ?? 500], merge_ms: this.o.mergeMs ?? 700,
      // Say the degraded thing out loud at startup rather than letting the operator
      // discover it during the first interruption.
      // Nothing on this side acts on hearing-while-the-duck-speaks any more: barge-in was
      // removed with the backend that could produce partials. The flag stays because loop.js
      // writes its microphone gate against it.
      partials: false,
    })
    return this
  }

  /** Resolves when the VAD worker has loaded its model (the only thing we wait for). */
  ready(timeoutMs = 30000) {
    const started = Date.now()
    return new Promise((resolve, reject) => {
      const tick = () => {
        if (this.vad?.ready) return resolve(this)
        if (Date.now() - started > timeoutMs) return reject(new Error('VAD worker did not become ready'))
        if (!this.vad?.child) return reject(new Error(`VAD worker died: ${String(this.vad?.lastErr ?? '').slice(-240)}`))
        setTimeout(tick, 50)
      }
      tick()
    })
  }

  feed(chunk) {
    if (!chunk?.length) return false
    if (typeof this.gateOpen === 'function' && !this.gateOpen()) {
      this.droppedWhileSpeaking += chunk.length
      return false
    }
    this.bytes += chunk.length
    this.ring.push(chunk)
    return this.vad?.feed?.(chunk) ?? false
  }

  /**
   * A VAD boundary.
   *
   * The wall-clock arrival time travels with the mark. "Has the sentence ended?" is a
   * question about real time; "which audio belongs to it?" is a question about the audio
   * clock. Mixing the two is how a window waits forever for audio that never comes: the
   * audio clock stops whenever the microphone stops (the gate shuts while the duck
   * speaks, pw-record ends, the headset sleeps), and a deadline measured on a stopped
   * clock is a turn that never ships.
   */
  onMark(mark) {
    this.marks.push({ t0: Number(mark.t0), t1: Number(mark.t1), wall: Date.now() })
    // Marks are only about the last minute of audio; keep the list from growing across
    // a two-hour session while still leaving room to merge with the previous window.
    if (this.marks.length > 40) this.marks = this.marks.slice(-40)
    this._reschedule()
  }

  /** current position of the fed clock, in seconds */
  nowS() {
    return this.ring.fedSamples / this.sr
  }

  _debounceMs() {
    // A speaker who pauses for breath continues the same window; sending the first half
    // early is exactly how one sentence arrives as two half answers.
    return this.o.sendDebounceMs ?? (this.o.mergeMs ?? 700) + 100
  }

  /**
   * Arm the send timer for the earliest pending deadline.
   *
   * The deadline is wall-clock, so this terminates even when the microphone stops: a
   * deadline measured on the audio clock sits unreachable whenever the gate shuts or
   * pw-record ends, and the sentence is never asked about at all.
   */
  _reschedule() {
    if (this._timer) clearTimeout(this._timer)
    const debounce = this._debounceMs()
    const now = Date.now()
    let next = Infinity
    for (const w of planWindows(this.marks, this._planOpts())) {
      if (this._alreadySent(w)) continue
      next = Math.min(next, w.wall + debounce)
    }
    if (next === Infinity) return
    this._timer = setTimeout(() => { this._flushReady().catch(() => {}) }, Math.max(0, next - now))
    this._timer.unref?.()
  }
  _planOpts() {
    return {
      prerollMs: this.o.prerollMs ?? 500,
      tailMs: this.o.tailMs ?? 500,
      mergeMs: this.o.mergeMs ?? 700,
      maxSeconds: this.o.maxSeconds ?? 20,
    }
  }

  _alreadySent(w) {
    return this.sent.some((s) => Math.abs(s.start - w.start) < 0.05 && Math.abs(s.end - w.end) < 0.05)
  }

  async _flushReady() {
    const debounce = this._debounceMs()
    const now = Date.now()
    for (const w of planWindows(this.marks, this._planOpts())) {
      if (this._alreadySent(w)) continue
      if (w.wall + debounce > now) continue // the speaker may still be continuing it
      await this._send(w)
    }
    this._reschedule()
  }

  async _send(w) {
    this.sent.push({ start: w.start, end: w.end })
    if (this.sent.length > 40) this.sent = this.sent.slice(-40)
    // A window can grow *after* it was sent: the tail margin reaches into the next
    // sentence, so the next mark merges into a window that has already been answered, and
    // the plan now says "0.3-12.5" where 0.3-9.4 has already been asked about. Sending
    // that whole window again hands the recogniser the previous sentence a second time,
    // and the duck answers with it twice. Send only what the recogniser has not heard.
    const start = Math.max(w.start, this.sentUpTo)
    if (w.end - start < 0.2) {
      this.log?.debug?.('asr.http.superseded', { t0: +w.start.toFixed(2), t1: +w.end.toFixed(2), sentUpTo: +this.sentUpTo.toFixed(2) })
      return
    }
    if (start > w.start + 0.02) {
      this.dupSeconds += start - w.start
      this.log?.debug?.('asr.http.truncated_overlap', {
        reused_s: +(start - w.start).toFixed(2), t0: +start.toFixed(2), t1: +w.end.toFixed(2),
        why: 'the previous request already covered this audio',
      })
    }
    if (w.clipped) this.log?.warn?.('asr.http.clipped', { window_s: +w.full.toFixed(1), cap_s: this.o.maxSeconds ?? 20, t0: +w.start.toFixed(2) })
    const cut = this.ring.slice(start, w.end)
    if (!cut.pcm) {
      // Loud, because the alternative is a duck that quietly answers nothing.
      this.failures++
      this.log?.error?.('asr.http.slice', { reason: cut.reason, t0: +w.start.toFixed(2), t1: +w.end.toFixed(2) })
      return
    }
    // The tail is the part that gets lost first and reported never. If the capture stopped
    // feeding right after the sentence, the ring has no last 0.5 s and the request goes
    // out with the final syllable shaved off -- precisely the truncation this file exists
    // to prevent, so the deficit is printed instead of absorbed as "worked, slightly worse".
    const missingTailS = w.end - cut.toS
    if (missingTailS > 0.05) {
      this.log?.warn?.('asr.http.short_tail', {
        ms_short: Math.round(missingTailS * 1000),
        t0: +w.start.toFixed(2), t1: +w.end.toFixed(2),
        hint: 'capture stopped or the gate shut before the tail margin was filled',
      })
    }
    // The cursor moves to what was actually on the wire, not to what was planned: if the
    // ring could not fill the tail, the next window should start where the last one really
    // stopped rather than repeat the missing piece.
    this.sentUpTo = Math.max(this.sentUpTo, cut.toS)
    const wav = pcmToWav(cut.pcm, this.sr)
    const audioS = (cut.toS - cut.fromS)
    const t0 = Date.now()
    this.requests++
    this._inflight++
    let text = ''
    let err = ''
    try {
      text = await this._post(wav)
    } catch (e) {
      err = String(e?.message ?? e)
      this.failures++
      this.lastErr = err.slice(0, 300)
      this.log?.error?.('asr.http.request', { ms: Date.now() - t0, err: err.slice(0, 200), audio_s: +audioS.toFixed(2) })
    } finally {
      this._inflight--
    }
    if (err) return
    if (!text) {
      // An empty transcript is the service saying "no speech", which is a real answer --
      // but it is also what a mislabelled sample rate looks like from here, so count it.
      this.empties++
      this.log?.warn?.('asr.http.empty', { ms: Date.now() - t0, audio_s: +audioS.toFixed(2), t0: +w.start.toFixed(2) })
      return
    }
    const p = {
      kind: 'final',
      text,
      startS: +cut.fromS.toFixed(2),
      endS: +cut.toS.toFixed(2),
      audioS: +audioS.toFixed(2),
      refineMs: -1,
      why: 'http',
      marks: w.marks,
      raw: `http ${cut.fromS.toFixed(2)}~${cut.toS.toFixed(2)} ${text}`,
    }
    this.log?.res?.('asr.http.final', {
      chars: text.length, audio_s: p.audioS, window_ms: Date.now() - t0,
      marks: w.marks, since_cut_ms: Math.round((now2s(this) - w.end) * 1000),
    })
    // `finals()` keeps the shape AsrWorker had, so the latency tooling still lines up.
    this._finals.push(p)
    try {
      await this.onFinal?.(p)
    } catch (e) {
      this.log?.error?.('asr.final_handler', { err: String(e?.stack ?? e).slice(0, 400), text })
    }
  }

  async _post(wav) {
    const fd = new FormData()
    // The field name is `file` and the filename is what the server hands ffmpeg; a
    // .wav name is what makes it stop guessing at headerless bytes.
    fd.append('file', new Blob([wav], { type: 'audio/wav' }), 'turn.wav')
    fd.append('language', this.o.language ?? 'auto')
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), this.o.timeoutMs ?? 15000)
    timer.unref?.()
    try {
      const res = await this._fetch(this.o.url, { method: 'POST', body: fd, signal: ctl.signal })
      const body = await res.text()
      if (!res.ok) {
        // The service answers 400 with ffmpeg's own words in `detail`; that is the part
        // worth keeping, not a generic "bad request".
        throw new Error(`HTTP ${res.status} ${body.slice(0, 160)}`)
      }
      let j
      try {
        j = JSON.parse(body)
      } catch {
        throw new Error(`not JSON: ${body.slice(0, 120)}`)
      }
      if (!j?.ok) throw new Error(`service said ok=false: ${body.slice(0, 120)}`)
      const r = (j.results ?? [])[0] ?? {}
      // duration_s is checked, not ignored: it is the only signal that says whether the
      // service read the audio we think we sent. A wrong sample rate makes the header
      // claim twice the length, and the transcript still comes back as a plausible
      // sentence about something else.
      const claimed = Number(r.duration_s ?? -1)
      const actual = wav.length / 2 / this.sr
      if (claimed > 0 && Math.abs(claimed - actual) > Math.max(0.35, actual * 0.2)) {
        this.log?.warn?.('asr.http.duration_mismatch', { claimed, actual: +actual.toFixed(2), sr: this.sr })
      }
      this.lastServerRtf = Number(j?.timing?.rtf ?? -1)
      this.lastServerInferMs = Math.round(Number(j?.timing?.infer_s ?? -1) * 1000)
      return String(r.text ?? '').trim()
    } finally {
      clearTimeout(timer)
    }
  }

  finals() {
    return this._finals.slice()
  }

  stats() {
    return {
      backend: 'http',
      bytes_in: this.bytes,
      bytes_dropped_while_speaking: this.droppedWhileSpeaking,
      requests: this.requests,
      failures: this.failures,
      empties: this.empties,
      inflight: this._inflight,
      marks: this.marks.length,
      sent_up_to_s: +this.sentUpTo.toFixed(2),
      overlap_skipped_s: +this.dupSeconds.toFixed(2),
      server_rtf: this.lastServerRtf ?? null,
      server_infer_ms: this.lastServerInferMs ?? null,
      ring: this.ring.stats(),
      vad: this.vad?.stats?.() ?? {},
      last_err: this.lastErr || undefined,
    }
  }

  /**
   * Wait until everything the speaker said has been asked about and answered.
   *
   * Without this, shutdown races the network: the local backend finishes a segment inside
   * the worker before it prints its line, so stopping after the last chunk loses nothing;
   * here the last sentence can still be queued, or on the wire, when the process wants to
   * exit. It reports whether it settled -- a caller that ignores the answer gets a run
   * whose last turn vanished with nothing in the log to say so.
   */
  async settle({ timeoutMs = 20000, pollMs = 100 } = {}) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const pending = planWindows(this.marks, this._planOpts())
        .filter((w) => w.end > this.sentUpTo + 0.05 && !this._alreadySent(w))
      if (!pending.length && this._inflight === 0) return { settled: true, pending: 0 }
      if (Date.now() > deadline) {
        return { settled: false, pending: pending.length, inflight: this._inflight, timeout_ms: timeoutMs }
      }
      // Nudge the timer: a window whose deadline passed while its timer was armed for a
      // later one would otherwise sit there past the end of the run.
      this._reschedule()
      await new Promise((r) => setTimeout(r, pollMs))
    }
  }
  stop() {
    if (this._timer) clearTimeout(this._timer)
    this.vad?.stop?.()
  }
}

/** seconds on the fed clock, for the "how long after the last sample did we answer" gauge */
function now2s(asr) {
  return asr.ring.fedSamples / asr.sr
}
