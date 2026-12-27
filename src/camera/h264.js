#!/usr/bin/env node
/**
 * RTP → Annex-B H.264 (RFC 6184).
 *
 * werift hands us RTP payloads; ffmpeg wants an Annex-B byte stream. The gap is
 * exactly the three aggregation modes mediad's encoder can use, plus the access-unit
 * boundary, and it is all pure arithmetic on bytes -- so it lives here, unhooked from
 * WebRTC, where a wrong shift can be caught by a table instead of by a black frame
 * fifteen minutes into a live session.
 *
 * What each branch is for:
 *   - type 1-5  a whole NAL unit in one packet (small slices, and every SPS/PPS/SEI)
 *   - type 24   STAP-A: several NALs glued into one packet; mediad uses this for
 *               SPS+PPS so a decoder can start on one packet
 *   - type 28   FU-A: one NAL split over packets, because an IDR slice is far bigger
 *               than the ~1200 byte MTU and H.264 has no other way to send it
 *
 * Access units are collected by RTP timestamp and closed by the marker bit, which is
 * the "last packet of this frame" flag. Emitting per packet instead would hand ffmpeg
 * half a slice and it would either error or -- worse, because it looks like success --
 * show a frame that never existed.
 */

const START = Buffer.from([0, 0, 0, 1])

export const NAL = {
  SLICE: 1,
  SLICE_DPA: 2,
  IDR: 5,
  SEI: 6,
  SPS: 7,
  PPS: 8,
  AUD: 9,
  STAP_A: 24,
  FU_A: 28,
}

/** NAL header, stripped of the forbidden fbi bits (`forbidden_zero_bit | nri`). */
export function nalType(payload) {
  return payload.length ? payload[0] & 0x1f : 0
}

/**
 * Classify one RTP payload.
 *
 * FU-A is *not* resolved here on purpose: a fragment is a piece of a NAL that spans
 * packets, so joining it needs the previous packets -- state the caller has and this
 * function does not. Returning each fragment as if it were a NAL is the classic way to
 * get a stream that "decodes" into green noise, so the parser reports fragments and the
 * assembler (which has the state) joins them.
 *
 * @param {Buffer} payload RTP payload data (no RTP header)
 * @returns {{kind: 'nal'|'stapA'|'fuA'|'empty', nalus: Buffer[],
 *            fragment?: {start: boolean, end: boolean, nalHeader: number, type: number, data: Buffer}}}
 */
export function parsePayload(payload) {
  if (!payload || payload.length < 2) return { kind: 'empty', nalus: [] }
  const type = nalType(payload)

  if (type === NAL.FU_A) {
    const fu = payload[1]
    return {
      kind: 'fuA',
      nalus: [],
      fragment: {
        start: (fu & 0x80) !== 0,
        end: (fu & 0x40) !== 0,
        // The FU indicator carries F and NRI of the reconstructed NAL; the FU *header*
        // carries its type. Mixing the two up is silent and produces a NAL that is
        // declared to be something it is not.
        nalHeader: payload[0] & 0xe0,
        type: fu & 0x1f,
        data: payload.subarray(2),
      },
    }
  }

  if (type === NAL.STAP_A) {
    const nalus = []
    let i = 1
    while (i + 2 <= payload.length) {
      const size = (payload[i] << 8) | payload[i + 1]
      i += 2
      if (size <= 0 || i + size > payload.length) break // truncated packet: keep what parsed
      nalus.push(payload.subarray(i, i + size))
      i += size
    }
    return { kind: 'stapA', nalus }
  }

  return { kind: 'nal', nalus: [payload] }
}

/** Join FU-A fragments into one NAL. Exported for tests; the assembler calls it. */
export function joinFragments(fragments, nalHeader, type) {
  return Buffer.concat([Buffer.from([nalHeader | type]), ...fragments])
}

/** True if this NAL can begin a decodable picture (IDR, or the SPS that opens a GOP). */
export function isKeyNal(nal) {
  const t = nalType(nal)
  return t === NAL.IDR || t === NAL.SPS
}

/** Annex-B: 4-byte start code before every NAL. ffmpeg's h264 demuxer accepts either
 *  3- or 4-byte codes; 4 costs nothing and keeps the search for a start code unambiguous. */
export function toAnnexB(nalus) {
  const parts = []
  for (const n of nalus) {
    parts.push(START)
    parts.push(n)
  }
  return Buffer.concat(parts)
}

/**
 * Streaming assembly: RTP packets in, complete access units out.
 *
 * `flush(timestamp)` is exposed because a live session has no end-of-stream marker: the
 * last frame of a session sits in the accumulator until the next frame's first packet
 * arrives, and if you stop the session at that moment you lose a frame you already
 * received. Callers that stop should flush.
 */
export class H264Assembler {
  /** @param {{maxUnits?: number}} [opts] maxUnits bounds memory when the network drops
   *  a marker bit -- a lost marker means the unit never closes and would otherwise grow. */
  constructor(opts = {}) {
    this.maxUnits = opts.maxUnits ?? 4096
    /** @type {{parts: Buffer[], nalHeader: number, type: number, timestamp: number}|null}
     *  the FU-A NAL being reassembled right now, if any */
    this.frag = null
    /** @type {Buffer[]} */
    this.nalus = []
    /** @type {{nalus: Buffer[], timestamp: number, key: boolean, packets: number}[]} */
    this.ready = []
    this.current = null
    this.stats = {
      packets: 0, bytes: 0, units: 0, droppedUnits: 0, keyframes: 0, resyncs: 0,
      // Fragments that arrived with no fragment-start in front of them, i.e. a NAL we
      // can never finish. These are the reason a session can look healthy and still
      // decode nothing: the packets are flowing, they are just incomplete.
      fuOrphan: 0, fuDropped: 0,
    }
    /** Parameter sets seen so far, so a keyframe arriving without its SPS/PPS can still
     *  be decoded. Kept per type because a mid-GOP PPS change is rare and wrong anyway. */
    this.sps = null
    this.pps = null
  }

  /**
   * @param {{payload: Buffer, marker?: boolean, timestamp: number}} packet
   * @returns {object[]} access units completed by this packet (0, 1, or a few)
   */
  push(packet) {
    const payload = packet.payload
    if (!payload || payload.length === 0) return []
    this.stats.packets++
    this.stats.bytes += payload.length
    const closed = []
    const parsed = parsePayload(payload)

    if (parsed.kind === 'fuA') {
      const f = parsed.fragment
      if (f.start) {
        // A start bit while a previous fragment is still open means we missed its end
        // packet: the old NAL is unrecoverable, so it is dropped and counted rather than
        // quietly spliced into the new one (a spliced NAL decodes to garbage that gets
        // blamed on the encoder, not on us).
        if (this.frag) this.stats.fuDropped++
        this.frag = { parts: [f.data], nalHeader: f.nalHeader, type: f.type, timestamp: packet.timestamp }
        if (!f.end) return closed
        // start AND end in one packet: a whole NAL sent as one FU-A fragment. Legal per
        // RFC 6184, produced for a NAL just under the MTU, and easy to swallow here --
        // falling through to the continuation branch used to add its payload twice.
      } else {
        if (!this.frag) {
          // Continuation of a NAL whose start packet never arrived: unrecoverable, counted.
          this.stats.fuOrphan++
          return closed
        }
        this.frag.parts.push(f.data)
        if (!f.end) return closed
      }
      const nal = joinFragments(this.frag.parts, this.frag.nalHeader, this.frag.type)
      // The access unit belongs to the timestamp the NAL *started* on: a fragment that
      // straddles a frame boundary would otherwise be filed under the next frame.
      const ts = this.frag.timestamp
      this.frag = null
      return this._emit(this._addNal(nal, ts, packet.marker))
    }

    if (parsed.kind === 'empty') return closed

    // A marker bit on the last fragment belongs to that NAL, not to the STAP-A or
    // single-NAL packet that follows -- so `_addNal` closes on the AU boundary itself and
    // the marker is applied after the batch.
    for (const nal of parsed.nalus) closed.push(...this._addNal(nal, packet.timestamp, false))
    if (packet.marker && this.current) closed.push(this._close())
    return this._emit(closed)
  }

  /**
   * Hand completed units to the queue and to the caller. Doing this in one place is the
   * difference between "returns the frame" and "anyone can ever see the frame": the
   * first version returned them and left `ready` empty, so every drain came back with
   * nothing while the stats happily counted units.
   */
  _emit(closed) {
    for (const u of closed) this.ready.push(u)
    return closed
  }

  /**
   * Put one complete NAL into the access unit being built, starting a new unit when this
   * NAL opens a new picture.
   * @returns {object[]} units closed by this call
   */
  _addNal(nal, timestamp, marker) {
    const closed = []
    if (nal.length < 2) return closed
    const type = nalType(nal)
    if (type === NAL.SPS) this.sps = Buffer.from(nal)
    else if (type === NAL.PPS) this.pps = Buffer.from(nal)

    const opensPoc = type === NAL.SPS || type === NAL.IDR || type === NAL.AUD
    if (this.current && (this.current.timestamp !== timestamp || (opensPoc && this.current.nalus.length))) {
      closed.push(this._close())
    }
    if (!this.current) this.current = { nalus: [], timestamp, key: false, packets: 0 }
    this.current.nalus.push(nal)
    this.current.packets++
    if (isKeyNal(nal)) this.current.key = true
    if (this.current.nalus.length > this.maxUnits) {
      // A missing marker bit must not grow this forever; drop the partial unit and
      // resync on the next IDR. Counted, because "0 frames decoded" with a silent
      // counter here is indistinguishable from "the stream is broken upstream".
      this.stats.droppedUnits += this.current.nalus.length
      this.stats.resyncs++
      this.current = null
    }
    if (marker && this.current) closed.push(this._close())
    return closed
  }

  _close() {
    const unit = this.current
    this.current = null
    this.stats.units++
    if (unit.key) this.stats.keyframes++
    return unit
  }

  /** Close whatever is buffered (end of session, or "take the frame now"). */
  flush() {
    if (this.frag) {
      // Half a NAL is not a frame; dropping it here is the same decision the packet path
      // makes, just at a different moment, and it has to be visible either way.
      this.stats.fuDropped++
      this.frag = null
    }
    if (!this.current) return []
    const unit = this._close()
    this.ready.push(unit)
    return [unit]
  }

  /** @returns the oldest completed unit, or null */
  shift() {
    return this.ready.shift() ?? null
  }

  /** Everything completed since the last drain, as one Annex-B stream. */
  drainAnnexB() {
    const units = this.ready.splice(0, this.ready.length)
    return { annexb: toAnnexB(units.flatMap((u) => u.nalus)), units }
  }

  /**
   * The newest decodable picture: everything from the last keyframe onward. A stream
   * that starts mid-GOP is undecodable no matter how much of it you have, so a
   * snapshot asks for this rather than for "the last unit".
   */
  fromLastKeyframe() {
    const all = this.ready
    for (let i = all.length - 1; i >= 0; i--) {
      if (all[i].key) {
        const slice = all.slice(i)
        return { annexb: toAnnexB(slice.flatMap((u) => u.nalus)), units: slice }
      }
    }
    return { annexb: Buffer.alloc(0), units: [] }
  }
}
