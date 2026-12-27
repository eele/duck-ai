/**
 * Minimal RTP packetizer / Annex-B parser for the camera tests.
 *
 * A separate file so a debugging script can import it: importing test/camera.test.js
 * from a script runs the whole suite in-process, which makes the thing you are trying to
 * look at impossible to see.
 */
import { NAL, nalType } from '../../src/camera/h264.js'

const MTU = 900

/**
 * Annex-B → NAL list (start codes of either length).
 *
 * The last NAL runs to end of stream, so the scan for the *next* start code must fall
 * back to `buf.length`: a lookahead loop that stops 3 bytes short silently amputates two
 * bytes from the final NAL, which looks exactly like a depacketizer bug.
 */
export function nalUnits(buf) {
  const out = []
  const startCodeAt = (i) =>
    buf[i] === 0 && buf[i + 1] === 0 && (buf[i + 2] === 1 ? 3 : buf[i + 2] === 0 && buf[i + 3] === 1 ? 4 : 0)
  let i = 0
  while (i < buf.length) {
    let j = i
    while (j < buf.length && !startCodeAt(j)) j++
    const sc = startCodeAt(j)
    if (!sc) break // no more start codes: whatever follows is trailing padding
    const start = j + sc
    let k = start
    while (k < buf.length && !startCodeAt(k)) k++
    if (k > start) out.push(buf.subarray(start, k))
    i = Math.min(k, buf.length)
  }
  return out
}

/**
 * NAL list → RTP payloads, the way a sender does it: SPS+PPS glued with STAP-A, big
 * slices split with FU-A. `ts` advances per access unit so the assembler's marker-bit
 * logic is exercised by something other than luck.
 */
export function packetize(nals) {
  /** @type {{payload: Buffer, marker: boolean, timestamp: number}[]} */
  const packets = []
  let ts = 0
  let i = 0
  while (i < nals.length) {
    const t = nalType(nals[i])
    if (t === NAL.SPS && i + 1 < nals.length && nalType(nals[i + 1]) === NAL.PPS) {
      const body = [nals[i], nals[i + 1]]
      const parts = [Buffer.from([(nalType(nals[i]) & 0xe0) | NAL.STAP_A])]
      for (const n of body) {
        const sz = Buffer.alloc(2)
        sz.writeUInt16BE(n.length)
        parts.push(sz, n)
      }
      packets.push({ payload: Buffer.concat(parts), marker: false, timestamp: ts })
      i += 2
      continue
    }
    const nal = nals[i]
    if (nal.length <= MTU) {
      packets.push({ payload: nal, marker: true, timestamp: ts })
      i++
      ts += 3000
      continue
    }
    const nalTypeBits = nalType(nal)
    const nri = nal[0] & 0x60
    const body = nal.subarray(1)
    let off = 0
    let first = true
    while (off < body.length) {
      const lastChunk = off + MTU >= body.length
      const chunk = body.subarray(off, off + MTU)
      // FU indicator = F/NRI of the original NAL + type 28. The forbidden bit must be 0:
      // a packet that sets it is malformed, and a decoder that tolerates it teaches the
      // test nothing about the real encoder.
      const fu = Buffer.from([(nal[0] & 0xe0) | NAL.FU_A, (first ? 0x80 : 0) | (lastChunk ? 0x40 : 0) | nalTypeBits])
      packets.push({ payload: Buffer.concat([fu, chunk]), marker: lastChunk, timestamp: ts })
      off += MTU
      first = false
    }
    i++
    ts += 3000
  }
  return packets
}
