/**
 * mediad signalling client (plan decision D2': the duck's eyes are a WebRTC
 * consumer, because the snapshot socket the plan originally assumed does not
 * exist in daemon 0.23.2 and cannot be switched on by configuration).
 *
 * The protocol below was read off the vendor console page that mediad itself
 * serves on :8080 (a single file, no build step), then confirmed against a live
 * session on 2026-12-27. Facts worth keeping next to the code:
 *
 *   - it is plain `ws://<board>:8443`, NOT wss. Probing it with https yields
 *     `http_code=000` and leads to the wrong conclusion that the port is dead.
 *   - the producer offers, the consumer answers (webrtcsink's preference, and the
 *     console says so explicitly).
 *   - candidates are trickled as separate `peer{ice}` messages; the SDP itself
 *     contains none, so a parser that looks for `a=candidate` finds nothing and
 *     wrongly concludes "no ICE".
 *   - the offer advertises H264(96) + red(97) + ulpfec(98) + rtx(99,100). An
 *     answer may keep only 96 and drop redundancy/FEC; that is what M4 does.
 *   - mediad creates the datachannel itself and hands it over via ondatachannel;
 *     a client that opens its own gets a second, unrouted channel.
 *
 * This file implements the signalling only -- no ICE, no media. That split is
 * deliberate: the signalling layer needs no dependency (Node 22 ships a global
 * WebSocket) and can be unit tested, so `doctor` can keep verifying that the
 * path is alive long before M4 adds the media plane.
 */

export const DEFAULT_SIGNAL_PORT = 8443
export const DEFAULT_WEB_PORT = 8080

/** @param {string} host @param {number} [port] */
export function signallingUrl(host, port = DEFAULT_SIGNAL_PORT) {
  return `ws://${host}:${port}`
}

/**
 * `candidate:<foundation> <component> <transport> <priority> <address> <port> typ <type> [rest]`
 * Both the SDP form and the trickled form share this layout, so there is exactly
 * one parser. Getting the field order wrong is silent and fatal: the address lands
 * in the priority slot and the connection just never happens.
 * @param {string} raw
 */
export function parseCandidate(raw) {
  const body = String(raw).replace(/^a?candidate:/, '').trim()
  const p = body.split(/\s+/)
  const typIdx = p.indexOf('typ')
  return {
    foundation: p[0] ?? '',
    component: p[1] ?? '',
    protocol: p[2] ?? '',
    priority: p[3] ?? '',
    address: p[4] ?? '',
    port: p[5] ?? '',
    type: typIdx >= 0 ? p[typIdx + 1] ?? '' : '',
    rest: typIdx >= 0 ? p.slice(typIdx + 2).join(' ') : '',
    candidate: body,
  }
}

/**
 * Parse an offer/consumer SDP into the handful of fields this project cares
 * about. Deliberately small and lossy: a general SDP parser is not what M4 needs
 * and would only hide a malformed offer from us.
 * @param {string} sdp
 */
export function parseOffer(sdp) {
  const lines = String(sdp).split(/\r?\n/)
  const mLines = []
  /** @type {Array<{port:number|string,proto:string,fmt:string[]}>} */
  let current = null
  const rtpmap = new Map()
  const fb = new Map()
  const fmtp = new Map()
  /** @type {Array<{candidate:string,index:string,protocol:string,addr:string,port:string,type:string}>} */
  const candidates = []
  const attributes = { mid: [], ssrc: [], fingerprint: [], setup: [], direction: [], extra: [] }
  let bundle = ''
  let sctpPort = ''

  for (const line of lines) {
    if (line.startsWith('m=')) {
      const parts = line.slice(2).trim().split(/\s+/)
      current = { kind: parts[0], port: parts[1], proto: parts[2], fmt: parts.slice(3) }
      mLines.push(current)
      continue
    }
    if (line.startsWith('a=rtpmap:')) {
      const m = /^a=rtpmap:(\d+)\s+(\S+)/.exec(line)
      if (m) rtpmap.set(m[1], m[2])
      continue
    }
    if (line.startsWith('a=rtcp-fb:')) {
      const m = /^a=rtcp-fb:(\d+)\s+(.+)$/.exec(line)
      if (m) {
        if (!fb.has(m[1])) fb.set(m[1], [])
        fb.get(m[1]).push(m[2].trim())
      }
      continue
    }
    if (line.startsWith('a=fmtp:')) {
      const m = /^a=fmtp:(\d+)\s+(.+)$/.exec(line)
      if (m) fmtp.set(m[1], m[2].trim())
      continue
    }
    if (line.startsWith('a=candidate:')) {
      candidates.push(parseCandidate(line.slice(2)))
      continue
    }
    if (line.startsWith('a=group:BUNDLE')) { bundle = line.slice('a=group:BUNDLE'.length).trim(); continue }
    if (line.startsWith('a=sctp-port')) { sctpPort = line.split(':')[1] ?? ''; continue }
    if (line.startsWith('a=mid:')) { attributes.mid.push(line.slice(6)); continue }
    if (line.startsWith('a=fingerprint')) { attributes.fingerprint.push(line.trim()); continue }
    if (line.startsWith('a=setup:')) { attributes.setup.push(line.slice(8)); continue }
    if (line === 'a=sendonly' || line === 'a=recvonly' || line === 'a=sendrecv' || line === 'a=inactive') {
      attributes.direction.push(line.slice(2))
      continue
    }
    if (line.startsWith('a=ssrc')) { attributes.ssrc.push(line.trim()); continue }
  }

  const video = mLines.find((m) => m.kind === 'video')
  const application = mLines.find((m) => m.kind === 'application')
  const codecs = video ? video.fmt.map((pt) => ({ pt, encoding: rtpmap.get(pt) ?? 'unknown', fb: fb.get(pt) ?? [], fmtp: fmtp.get(pt) ?? '' })) : []
  const videoCodec = codecs.find((c) => /^(H264|H265|VP8|VP9|AV1)/i.test(c.encoding))

  return {
    bundle,
    sctpPort,
    mediaLines: mLines.map((m) => m.kind),
    hasVideo: Boolean(video),
    hasDatachannel: Boolean(application),
    videoDirection: attributes.direction[0] ?? '',
    setup: attributes.setup[0] ?? '',
    /** Only the codec-bearing payload types; `red`/`ulpfec`/`rtx` are listed too. */
    videoCodecs: codecs,
    /** The payload type M4 should keep in its answer, or null if none was found. */
    preferredVideoPt: videoCodec?.pt ?? null,
    preferredVideoEncoding: videoCodec?.encoding ?? null,
    /** Feedback mechanisms we can rely on for keyframe requests (PLI / FIR). */
    videoFeedback: videoCodec?.fb ?? [],
    h264Packetization: /packetization-mode=(\d)/.exec(videoCodec?.fmtp ?? '')?.[1] ?? null,
    profileLevelId: /profile-level-id=([0-9a-fA-F]+)/.exec(videoCodec?.fmtp ?? '')?.[1] ?? null,
    candidates,
    trickled: candidates.length === 0 && /a=ice-options:trickle/.test(sdp),
    fingerprints: attributes.fingerprint.length,
    ssrcCount: new Set(attributes.ssrc.map((l) => /a=ssrc:(\d+)/.exec(l)?.[1]).filter(Boolean)).size,
  }
}

/**
 * A trickle candidate arrives outside the SDP; fold it into a parsed offer so
 * callers have one view of the address set.
 * @param {string} candidate `candidate:4 1 UDP 2015363583 192.0.2.77 41504 typ host`
 */
export function foldCandidate(offer, candidate) {
  const entry = parseCandidate(candidate)
  if (!entry.address || !entry.port) return offer
  const candidates = offer.candidates.some((c) => c.address === entry.address && c.port === entry.port && c.protocol === entry.protocol)
    ? offer.candidates
    : [...offer.candidates, entry]
  return {
    ...offer,
    candidates,
    trickled: false,
    lanCandidate: candidates.some((c) => c.protocol === 'UDP' && c.type.startsWith('host') && !/^(127\.|::1)/.test(c.address)) ? true : Boolean(offer.lanCandidate),
    loopbackCandidate: candidates.some((c) => /^(127\.|::1)/.test(c.address)) ? true : Boolean(offer.loopbackCandidate),
  }
}

/**
 * The message sequence, run once. In probe mode we stop at the offer and never
 * answer it: no DTLS, no media, and the vendor viewer is untouched. That property
 * is asserted in the tests because it is the reason this probe is allowed to run
 * while somebody is watching the duck through the official page.
 */
export class SignallingClient {
  /**
   * @param {{url?: string, host?: string, port?: number, log?: import('../log.js').Logger,
   *          WebSocketImpl?: any, timeoutMs?: number}} opts
   */
  constructor(opts = {}) {
    this.url = opts.url ?? signallingUrl(opts.host ?? '127.0.0.1', opts.port)
    this.log = opts.log
    this.WebSocketImpl = opts.WebSocketImpl ?? globalThis.WebSocket
    this.timeoutMs = opts.timeoutMs ?? 8000
    // Candidates are trickled *after* the offer, so finishing on the offer line
    // would always report "no LAN candidate" and lead M4 to the wrong conclusion
    // that a remote consumer is impossible. Measured on the board: the whole
    // candidate set arrives within ~1 ms of the offer; 300 ms is generous.
    this.offerGraceMs = opts.offerGraceMs ?? 300
    /** @type {any} */
    this.ws = null
    this.peerId = null
    this.sessionId = null
    /** @type {any[]} */
    this.sent = []
    /** @type {Record<string, any[]>} */
    this.received = {}
  }

  /** @param {object} msg */
  send(msg) {
    this.sent.push(msg)
    this.log?.req('webrtc.signal', { type: msg.type })
    this.ws.send(JSON.stringify(msg))
  }

  /**
   * @param {(msg: object) => void} [onMessage]
   * @returns {Promise<{ok: boolean, reason?: string, producer?: any, offer?: any, ms: number,
   *                    sessionId?: string, selfPeerId?: string, errorDetail?: string}>}
   */
  /**
   * Long-lived session for M4: stays open, hands the offer to a caller that answers it,
   * and relays ICE in both directions.
   *
   * The shape of every frame here was read off the vendor console page and confirmed
   * against a live session (see the file header): `{type:"peer", sessionId, sdp:{type,
   * sdp}}` and `{type:"peer", sessionId, ice:{candidate, sdpMLineIndex}}`. Both the
   * `sessionId` on every frame and the `producer`'s peerId on startSession are required;
   * a frame without the session id is ignored by mediad without any error back, which is
   * the single most confusing failure this file can produce.
   *
   * @param {{onOffer?: (sdp: string, parsed: object) => void, onIce?: (c: {candidate: string, sdpMLineIndex?: number}) => void,
   *          onEnd?: (info: {reason: string}) => void, onDc?: (ws: any) => void}} handlers
   * @returns {Promise<{sessionId: string, producerId: string, offer: string, parsed: object,
   *                    sendAnswer: (sdp: string) => void, sendIce: (c: string, index?: number) => void,
   *                    close: () => void, ms: number}>}
   */
  consumeSession(handlers = {}) {
    const t0 = Date.now()
    return new Promise((resolve, reject) => {
      let settled = false
      let sessionId = null
      let producerId = null
      let offer = null
      let parsed = null
      let ws = null
      const fail = (reason, detail) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        try { ws?.close() } catch { /* gone */ }
        reject(Object.assign(new Error(reason), { reason, detail, ms: Date.now() - t0 }))
      }
      const timer = setTimeout(() => fail(`no offer within ${this.timeoutMs}ms`), this.timeoutMs)

      const sendFrame = (msg) => {
        if (!ws || ws.readyState > 1) return
        ws.send(JSON.stringify(msg))
      }
      const controller = {
        get sessionId() {
          return sessionId
        },
        sendAnswer(sdp) {
          sendFrame({ type: 'peer', sessionId, sdp: { type: 'answer', sdp } })
        },
        sendIce(candidate, sdpMLineIndex = 0) {
          // The candidate goes out in the browser's own `a=candidate:...` form minus the
          // `a=`; mediad accepts the raw attribute string.
          sendFrame({ type: 'peer', sessionId, ice: { candidate, sdpMLineIndex } })
        },
        close() {
          if (sessionId) sendFrame({ type: 'endSession', sessionId })
          try { ws?.close() } catch { /* gone */ }
        },
      }

      try {
        ws = new this.WebSocketImpl(this.url)
      } catch (e) {
        fail(`cannot open websocket: ${e?.message ?? e}`)
        return
      }
      this.ws = ws

      ws.addEventListener?.('error', () => fail(`no answer from ${this.url} (plain ws, not wss)`))
      ws.addEventListener?.('close', (ev) => {
        handlers.onEnd?.({ reason: `signalling closed (code=${ev?.code ?? '?'})` })
        if (!settled) fail('signalling closed before the offer')
      })
      ws.addEventListener?.('message', (ev) => {
        let msg
        try {
          msg = JSON.parse(ev.data)
        } catch {
          return // a non-JSON frame is somebody else's problem, not a reason to die
        }
        switch (msg.type) {
          case 'welcome':
            this.selfPeerId = msg.peerId
            sendFrame({ type: 'list' })
            break
          case 'list': {
            const p = (msg.producers ?? [])[0]
            if (!p) return fail('no producers registered by mediad')
            producerId = p.id
            sendFrame({ type: 'startSession', peerId: p.id })
            break
          }
          case 'sessionStarted':
            sessionId = msg.sessionId
            break
          case 'peer':
            if (msg.sdp?.sdp && msg.sdp.type === 'offer' && !offer) {
              offer = msg.sdp.sdp
              parsed = parseOffer(offer)
              sessionId ??= msg.sessionId
              if (!sessionId) return fail('offer arrived without a sessionId')
              handlers.onOffer?.(offer, parsed)
              // The offer is enough to answer; ICE arrives after and is relayed live.
              if (!settled) {
                settled = true
                clearTimeout(timer)
                resolve({ ...controller, sessionId, producerId, offer, parsed, ms: Date.now() - t0 })
              }
            } else if (msg.ice?.candidate) {
              handlers.onIce?.({ candidate: msg.ice.candidate, sdpMLineIndex: msg.ice.sdpMLineIndex ?? 0 })
            }
            break
          case 'endSession':
            handlers.onEnd?.({ reason: 'ended by mediad' })
            if (!settled) fail('mediad ended the session before the offer')
            break
          case 'error':
            fail('server error', JSON.stringify(msg.details ?? msg).slice(0, 200))
            break
          default:
            break
        }
      })
    })
  }

  probe(onMessage) {
    const t0 = Date.now()
    return new Promise((resolve) => {
      let settled = false
      const finish = (r) => {
        // The grace timer, the deadline and a close event can all fire; only the
        // first one decides the outcome.
        if (settled) return
        settled = true
        clearTimeout(timer)
        try { this.ws?.close() } catch { /* already gone */ }
        resolve({ ...r, ms: Date.now() - t0 })
      }
      const record = (msg) => {
        ;(this.received[msg.type] ??= []).push(msg)
        onMessage?.(msg)
      }
      let offer = null
      let producer = null
      const timer = setTimeout(() => finish({ ok: false, reason: `signalling deadline after ${this.timeoutMs}ms`, producer }), this.timeoutMs)

      try {
        this.ws = new this.WebSocketImpl(this.url)
      } catch (e) {
        finish({ ok: false, reason: `cannot open websocket: ${e?.message ?? e}` })
        return
      }

      this.ws.addEventListener?.('error', () => {
        // A browser/undici error event deliberately carries no detail; the message
        // below is the vendor page's own diagnosis, kept because it is right.
        finish({ ok: false, reason: `no answer from ${this.url} (plain ws, not wss; mediad must be running)` })
      })
      this.ws.addEventListener?.('close', (ev) => {
        if (offer) return
        finish({ ok: false, reason: `closed before offer (code=${ev?.code ?? '?'})`, producer })
      })
      this.ws.addEventListener?.('open', () => this.log?.debug?.('webrtc.open', { url: this.url }))

      this.ws.addEventListener?.('message', (ev) => {
        let msg
        try {
          msg = JSON.parse(ev.data)
        } catch {
          finish({ ok: false, reason: 'non-JSON signalling frame' })
          return
        }
        record(msg)
        switch (msg.type) {
          case 'welcome':
            this.selfPeerId = msg.peerId
            this.send({ type: 'list' })
            break
          case 'list': {
            const producers = msg.producers ?? []
            producer = producers[0] ?? null
            if (!producer) {
              finish({ ok: false, reason: 'no producers: mediad registers one only when its pipeline reaches PLAYING' })
              return
            }
            this.send({ type: 'startSession', peerId: producer.id })
            break
          }
          case 'sessionStarted':
            this.sessionId = msg.sessionId
            break
          case 'peer':
            if (msg.sdp?.sdp) {
              offer = parseOffer(msg.sdp.sdp)
              // Stopping here is the safety property: we never answer, so the
              // producer never starts sending us a stream. The grace timer below
              // only collects the trickled candidates first.
              setTimeout(
                () => finish({ ok: true, producer, offer, sessionId: this.sessionId, selfPeerId: this.selfPeerId }),
                this.offerGraceMs,
              )
            } else if (msg.ice?.candidate) {
              if (offer) offer = foldCandidate(offer, msg.ice.candidate)
            }
            break
          case 'endSession':
            if (!offer) finish({ ok: false, reason: 'session ended by the robot before the offer', producer })
            break
          case 'error':
            finish({ ok: false, reason: 'server error', errorDetail: JSON.stringify(msg.details ?? msg).slice(0, 200), producer })
            break
          default:
            break
        }
      })
    })
  }
}
