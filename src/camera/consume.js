/**
 * The duck's eyes, media plane (milestone M4).
 *
 * mediad is the producer, we are the consumer: signalling over plain ws (signalling.js),
 * the board offers H.264, we answer recvonly, ICE picks a path, DTLS hands over keys,
 * SRTP carries the packets, `h264.js` rebuilds access units and ffmpeg turns one into a
 * JPEG. Each step was verified against the board on its own -- which matters because when
 * the picture is missing the only useful question is *which* step is missing, so every
 * step keeps a counter and `stats` is returned on both the success and the failure path.
 *
 * One-shot by design: `snapshot()` opens a session, waits for one decodable picture,
 * hangs up. A permanent consumer would be a few hundred ms quicker on the second look and
 * would also hold a mediad session open forever, pin the encoder at full frame rate, and
 * die mysteriously on a wifi hiccup. The vendor viewer is what should own a long session;
 * continuous video should be asked for explicitly, later.
 *
 * Nothing here touches the board: no service restarts, no writes. mediad serves several
 * consumers at once, so the person watching through the official page keeps watching.
 */
import { H264Assembler } from './h264.js'
import { decodeLastJpeg, findFfmpeg } from './decode.js'
import { SignallingClient } from './signalling.js'

const DEFAULT_WAIT_MS = 9000
/** ~0.4s at 30fps. Enough that "the newest frame" is genuinely now, small enough that the
 *  decode stays under a second and one lost packet cannot starve the snapshot. */
const DEFAULT_SETTLE_FRAMES = 12

/**
 * The H.264 fmtp our answer should carry.
 *
 * werift's built-in default is `packetization-mode=1;profile-level-id=42e01f` while
 * mediad advertises `42c028` -- those are different codec entries, and an answer that
 * names an entry the offer does not contain means "no video" while the session looks
 * perfectly healthy in every other log line. So mirror the offer.
 *
 * The return value is the wire string, not an object: werift `.split()`s it, and handing
 * it an object is a crash inside its SDP writer, far from my mistake.
 */
export function offerFmtp(parsed) {
  const mode = parsed?.h264Packetization ?? '1'
  const profile = parsed?.profileLevelId ?? '42e01f'
  return `packetization-mode=${mode};profile-level-id=${profile}`
}

export class Eyes {
  /**
   * @param {{host: string, port?: number, log?: object, ffmpeg?: string|null,
   *          python?: string|false, maxEdge?: number, quality?: number,
   *          timeoutMs?: number, settleFrames?: number, WebSocketImpl?: any,
   *          weriftImpl?: any}} opts
   */
  constructor(opts) {
    this.host = opts.host
    this.port = opts.port ?? 8443
    this.log = opts.log
    this.maxEdge = opts.maxEdge ?? 640
    this.quality = opts.quality ?? 4
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_WAIT_MS
    this.settleFrames = opts.settleFrames ?? DEFAULT_SETTLE_FRAMES
    this.WebSocketImpl = opts.WebSocketImpl
    this.weriftImpl = opts.weriftImpl
    /** ffmpeg discovery once: the pip-package case shells out to python. */
    this.ffmpeg =
      opts.ffmpeg === undefined ? findFfmpeg({ python: opts.python, log: opts.log })?.path ?? null : opts.ffmpeg
    this.assembler = new H264Assembler()
    this.closed = false
    /** @type {any} */
    this.pc = null
    /** @type {any} */
    this.session = null
    this.stats = { rtp: 0, bytes: 0, keyframes: 0, units: 0, iceRemote: 0, iceLocal: 0, state: '', ice: '', tracks: 0 }
  }

  /**
   * One look: connect → answer → collect → decode → hang up.
   * @returns {Promise<{ok: boolean, jpeg?: Buffer, ms: number, frames?: number, decoded?: number,
   *                    reason?: string, stats: object, bytes?: number}>}
   */
  async snapshot(opts = {}) {
    const t0 = Date.now()
    const timeoutMs = opts.timeoutMs ?? this.timeoutMs
    const log = this.log
    if (!this.ffmpeg) {
      return { ok: false, ms: 0, stats: this.stats, reason: 'no ffmpeg found (set DUCK_FFMPEG, or pip install imageio-ffmpeg)' }
    }
    let werift = this.weriftImpl
    if (!werift) {
      try {
        werift = await import('werift')
      } catch (e) {
        return { ok: false, ms: Date.now() - t0, stats: this.stats, reason: `werift is not importable: ${e?.message ?? e}` }
      }
    }
    const { RTCPeerConnection, RTCRtpCodecParameters } = werift

    const signal = new SignallingClient({
      url: `ws://${this.host}:${this.port}`,
      log,
      timeoutMs,
      WebSocketImpl: this.WebSocketImpl,
    })

    const assembler = this.assembler
    /** @type {Array<{candidate: string, sdpMLineIndex: number}>} */
    const pendingIce = []
    let pc = null
    let session = null
    let trackSeen = false
    let lastTs = -1
    let framesSeen = 0

    const addIce = (c) => {
      if (!pc) {
        pendingIce.push(c)
        return
      }
      pc.addIceCandidate({ candidate: c.candidate, sdpMLineIndex: c.sdpMLineIndex ?? 0 }).catch(() => {
        /* a candidate for an m-line we did not negotiate is not worth dying over */
      })
    }

    try {
      session = await signal.consumeSession({
        onIce: (c) => {
          this.stats.iceRemote++
          log?.debug?.('eyes.ice.remote', { n: this.stats.iceRemote, c: String(c.candidate).slice(0, 90), pc: Boolean(pc) })
          addIce(c)
        },
        onEnd: (info) => log?.debug?.('eyes.session.end', info),
      })
      this.session = session
      this.parsed = session.parsed
      log?.res?.('eyes.offer', {
        ms: session.ms,
        pt: session.parsed.preferredVideoPt,
        profile: session.parsed.profileLevelId,
        pktmode: session.parsed.h264Packetization,
        ssrc: session.parsed.ssrcCount,
        dc: session.parsed.hasDatachannel,
      })

      pc = new RTCPeerConnection({
        // No STUN/TURN: this is a LAN link and the path must work with no internet at all.
        iceServers: [],
        codecs: {
          video: [new RTCRtpCodecParameters({ mimeType: 'video/H264', clockRate: 90000, parameters: offerFmtp(session.parsed) })],
        },
      })
      this.pc = pc
      pc.addTransceiver('video', { direction: 'recvonly' })

      pc.ontrack = (ev) => {
        trackSeen = true
        this.stats.tracks++
        log?.debug?.('eyes.track', { kind: ev.track?.kind })
        const handler = (packet) => {
          if (this.closed || !packet) return
          const payload = packet.payload ?? packet.data
          if (!payload || payload.length === 0) return
          this.stats.rtp++
          this.stats.bytes += payload.length
          const header = packet.header ?? {}
          assembler.push({ payload, marker: Boolean(header.marker), timestamp: header.timestamp ?? 0 })
          if (header.timestamp !== lastTs) {
            lastTs = header.timestamp
            framesSeen++
          }
        }
        // werift exposes onReceiveRtp as an Event object; the plain-callback form is kept
        // because a silent "no packets" is otherwise indistinguishable from "no stream".
        if (ev.track?.onReceiveRtp?.handle) ev.track.onReceiveRtp.handle((p) => handler(p))
        else if (ev.track) ev.track.onReceiveRtp = handler
      }
      pc.onicecandidate = (ev) => {
        const c = ev?.candidate
        if (!c) return
        this.stats.iceLocal++
        const raw = typeof c === 'string' ? c : (c.candidate ?? '')
        session.sendIce(String(raw).replace(/^a=/, ''), c.sdpMLineIndex ?? 0)
        // Every candidate that goes out, with its address and type. A host candidate that
        // says 127.0.0.1, or a gathering that only ever yields `typ relay`, explains a
        // silent ICE failure in one line; without this the only symptom is "no frames".
        log?.debug?.('eyes.ice.local', { n: this.stats.iceLocal, c: String(raw).slice(0, 90) })
      }
      const reportState = () => {
        this.stats.state = String(pc.connectionState)
        this.stats.ice = String(pc.iceConnectionState ?? '')
        log?.debug?.('eyes.state', {
          state: pc.connectionState,
          ice: pc.iceConnectionState,
          gathering: pc.iceGatheringState,
          local: this.stats.iceLocal,
          remote: this.stats.iceRemote,
        })
      }
      pc.onconnectionstatechange = reportState
      pc.oniceconnectionstatechange = reportState

      for (const c of pendingIce.splice(0, pendingIce.length)) addIce(c)
      await pc.setRemoteDescription({ type: 'offer', sdp: session.offer })
      // createAnswer + setLocalDescription, then read localDescription: werift's
      // `localDescription` getter is the *settled* description and stays null until the
      // local side has been set, which is the browser contract. Reading it straight after
      // setRemoteDescription yields null and looks like "werift cannot answer".
      const answer = await pc.createAnswer()
      if (!answer?.sdp) throw new Error('werift produced no answer SDP')
      // Send first, await never. werift's setLocalDescription resolves only when ICE
      // gathering *completes*: measured here on a LAN with both host candidates ready at
      // 106 ms, the gathering itself took 5107 ms, and mediad's answer deadline does not
      // care how patient we are. Trickling candidates as they appear is the whole point of
      // the protocol, so the SDP goes out now and the promise is left running behind the
      // candidate stream (its rejection still surfaces, in the log).
      session.sendAnswer(answer.sdp)
      this.localSettled = pc
        .setLocalDescription(answer)
        .catch((e) => log?.warn?.('eyes.localdescription.failed', { err: String(e?.message ?? e) }))
      const local = answer
      log?.debug?.('eyes.answer', {
        sdpBytes: local.sdp.length,
        fmtp: offerFmtp(session.parsed),
        // The m-line directions are the fastest way to see a negotiation that silently
        // refused the video: `a=inactive` or a rejected port here means no frames ever.
        dirs: /a=(sendrecv|sendonly|recvonly|inactive)/g.exec(local.sdp)?.[0] ?? '',
      })
    } catch (e) {
      await this.close()
      return { ok: false, ms: Date.now() - t0, stats: this.stats, reason: `negotiation failed: ${e?.message ?? e}` }
    }

    // Wait for enough stream to decode a *recent* frame, not merely for one packet: one
    // RTP packet is usually a fragment, and the first decodable picture can be a few
    // hundred ms in if the encoder's GOP just started.
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline && !this.closed) {
      if (trackSeen && framesSeen >= this.settleFrames && assembler.stats.keyframes >= 1) break
      await new Promise((r) => setTimeout(r, 60))
    }
    assembler.flush()

    // Prefer the run from the newest keyframe: an access-unit run that starts mid-GOP is
    // undecodable no matter how much of it you have, and handing ffmpeg a run that starts
    // with a P-slice produces a "decoded nothing" that reads like a broken decoder.
    let run = assembler.fromLastKeyframe()
    if (!run.units.length) {
      const all = assembler.drainAnnexB()
      if (all.units.length) run = all
    }
    this.stats.units = run.units.length
    this.stats.keyframes = assembler.stats.keyframes
    if (!run.units.length) {
      const why = !trackSeen
        ? `no media track (connection ${this.stats.state || 'never came up'}; ${this.stats.iceRemote} remote / ${this.stats.iceLocal} local candidates)`
        : `${this.stats.rtp} RTP packets arrived but no complete access unit was formed`
      await this.close()
      return { ok: false, ms: Date.now() - t0, stats: this.stats, reason: why }
    }

    const dec = await decodeLastJpeg(run.annexb, {
      ffmpeg: this.ffmpeg,
      maxEdge: this.maxEdge,
      quality: this.quality,
      timeoutMs: opts.decodeTimeoutMs ?? 6000,
      log,
    })
    await this.close()
    if (!dec.ok) {
      log?.error?.('eyes.decode.fail', { reason: dec.reason, stderr: dec.stderr, units: run.units.length, annexb: run.annexb.length })
      return { ok: false, ms: Date.now() - t0, stats: this.stats, reason: `decode failed: ${dec.reason}` }
    }
    log?.res?.('eyes.frame', {
      ms: Date.now() - t0,
      rtp: this.stats.rtp,
      units: run.units.length,
      decoded: dec.frames,
      jpeg: dec.jpeg.length,
      keyframes: assembler.stats.keyframes,
    })
    return { ok: true, jpeg: dec.jpeg, ms: Date.now() - t0, frames: framesSeen, decoded: dec.frames, stats: this.stats, bytes: dec.jpeg.length }
  }

  async close() {
    if (this.closed) return
    this.closed = true
    try {
      this.session?.close()
    } catch {
      /* gone */
    }
    try {
      await this.pc?.close()
    } catch {
      /* gone */
    }
    this.session = null
    this.pc = null
  }
}

/**
 * One-off look for CLI/tools, no config system involved.
 * @param {{host: string, port?: number, log?: object, ffmpeg?: string|null}} opts
 */
export async function lookOnce(opts) {
  const eyes = new Eyes(opts)
  try {
    return await eyes.snapshot(opts)
  } finally {
    await eyes.close()
  }
}
