/**
 * The M4 media plane: RTP → Annex-B → JPEG.
 *
 * The depacketizer is tested against a real encoder's output rather than hand-written
 * packets, because hand-written packets encode *my* idea of what libx264 emits. The
 * central assertion is byte identity: take a real H.264 file, split it into RTP packets
 * the way an encoder does, reassemble, and require the bytes to match the original.
 * Everything a decoder downstream does then follows from a stream that is provably the
 * same one.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { H264Assembler, parsePayload, joinFragments, toAnnexB, nalType, NAL, isKeyNal } from '../src/camera/h264.js'
import { splitJpegs, decodeLastJpeg, findFfmpeg } from '../src/camera/decode.js'
import { nalUnits, packetize } from './helpers/rtp.js'

const FIXTURE = fileURLToPath(new URL('./fixtures/bars.h264', import.meta.url))
const MTU = 900



test('reassembling a real encoder output reproduces the original bytes', () => {
  const original = readFileSync(FIXTURE)
  const nals = nalUnits(original)
  assert.ok(nals.length > 10, `fixture should carry many NALs, got ${nals.length}`)
  assert.ok(nals.some((n) => nalType(n) === NAL.IDR), 'fixture must contain IDR frames')

  const a = new H264Assembler()
  for (const p of packetize(nals)) a.push(p)
  a.flush()
  const { annexb, units } = a.drainAnnexB()
  assert.ok(units.length >= 10, `expected >=10 access units, got ${units.length}`)
  // Not a byte-count comparison: the encoder's start codes may be 3 bytes and Annex-B
  // output here is always 4, so sizes legitimately differ while the payloads must not.
  assert.ok(annexb.length >= original.length - 18, 'reassembled stream carries the same payload plus start codes')
  assert.deepEqual(
    nalUnits(annexb).map((n) => n.toString('hex')),
    nals.map((n) => n.toString('hex')),
    'NAL payloads must be bit-identical to the encoder output',
  )
  assert.ok(a.stats.keyframes >= 1)
  assert.equal(a.stats.resyncs, 0)
})

test('FU-A reassembly keeps the NRI bits and drops nothing at the tail', () => {
  const nal = Buffer.concat([Buffer.from([0x65]), Buffer.alloc(2000, 0xab)]) // IDR-ish
  const pkts = packetize([nal])
  assert.ok(pkts.length > 2, 'a 2KB NAL must be split at MTU 900')
  assert.equal(parsePayload(pkts[0].payload).kind, 'fuA')
  assert.equal((pkts[0].payload[0] & 0x80), 0, 'the forbidden_zero_bit must stay clear')
  const a = new H264Assembler()
  for (const p of pkts) a.push(p)
  const units = a.drainAnnexB().units
  assert.equal(units.length, 1, 'all FU-A packets belong to one access unit')
  const back = toAnnexB(units[0].nalus)
  assert.deepEqual(nalUnits(back)[0], nal, 'split-then-joined must be lossless, including the NAL header')
  assert.equal(a.stats.fuOrphan, 0)
})

test('a fragment whose start packet was lost is counted, never spliced into the next NAL', () => {
  const nal = Buffer.concat([Buffer.from([0x41]), Buffer.alloc(2500, 0xcd)])
  const pkts = packetize([nal])
  const a = new H264Assembler()
  // Drop the first packet: everything after it is continuation of a NAL that never began.
  for (const p of pkts.slice(1)) a.push(p)
  assert.ok(a.stats.fuOrphan >= 1, 'orphan fragments are reported')
  a.flush()
  assert.equal(a.ready.length, 0, 'and they produce no half-NAL pretending to be a frame')
})

test('an interrupted fragment is dropped and counted, not merged with the next one', () => {
  const a = new H264Assembler()
  // FU indicator: F=0, NRI=3, type=28 -> 0x7c. (0x41|28 would be 29, which is FU-B: a
  // hand-written packet can be wrong in a way a real encoder never is.)
  const mk = (first, last, byte) => Buffer.from([0x7c, (first ? 0x80 : 0) | (last ? 0x40 : 0) | 5, byte])
  a.push({ payload: mk(true, false, 1), marker: false, timestamp: 100 })
  a.push({ payload: mk(true, true, 2), marker: true, timestamp: 200 }) // new start, old one never ended
  assert.equal(a.stats.fuDropped, 1)
  a.flush()
  assert.equal(a.ready.length, 1)
  assert.deepEqual([...a.ready[0].nalus[0]], [0x65, 2], 'the surviving NAL holds only the new fragments')
})

test('joinFragments rebuilds the NAL header from indicator and type', () => {
  const joined = joinFragments([Buffer.from([9, 9]), Buffer.from([8])], 0x60, 5)
  assert.deepEqual([...joined], [0x65, 9, 9, 8])
})

test('STAP-A expands to its member NALs in order', () => {
  const sps = Buffer.from([0x67, 1, 2, 3])
  const pps = Buffer.from([0x68, 4, 5])
  const stap = Buffer.concat([
    Buffer.from([(0 << 7) | (3 << 5) | NAL.STAP_A]),
    Buffer.from([0, 4]), sps,
    Buffer.from([0, 3]), pps,
    // A truncated tail must not corrupt the two that parsed.
    Buffer.from([0, 99]),
  ])
  const parsed = parsePayload(stap)
  assert.equal(parsed.kind, 'stapA')
  const { nalus } = parsed
  assert.equal(nalus.length, 2)
  assert.deepEqual([...nalus[0]], [...sps])
  assert.deepEqual([...nalus[1]], [...pps])
})

test('a lost marker bit is counted and resynced, not accumulated forever', () => {
  const a = new H264Assembler({ maxUnits: 4 })
  const fake = { payload: Buffer.from([0x41, 1, 2, 3]), marker: false, timestamp: 7 } // SLICE, no marker ever
  for (let i = 0; i < 30; i++) a.push({ ...fake, payload: Buffer.from([0x41, i, 2, 3]) })
  assert.ok(a.stats.resyncs >= 1, 'the assembler gave up on the broken unit')
  assert.ok(a.stats.droppedUnits > 0)
  assert.ok(a.current === null || a.current.nalus.length <= 4, 'memory stays bounded')
})

test('keyframe lookup finds a decodable start, not an arbitrary unit', () => {
  const original = readFileSync(FIXTURE)
  const a = new H264Assembler()
  const pkts = packetize(nalUnits(original))
  for (const p of pkts) a.push(p)
  a.flush()
  const { annexb, units } = a.fromLastKeyframe()
  assert.ok(units.length >= 1)
  assert.ok(units[0].key, 'the returned run must begin at a keyframe')
  assert.ok(nalType(nalUnits(annexb)[0]) === NAL.SPS || nalType(nalUnits(annexb)[0]) === NAL.IDR)
})

test('splitJpegs drops the trailing partial frame', () => {
  const a = Buffer.from([0xff, 0xd8, 1, 2, 3, 0xff, 0xd9])
  const b = Buffer.from([0xff, 0xd8, 9, 9, 0xff, 0xd9])
  const partial = Buffer.from([0xff, 0xd8, 7, 7])
  const frames = splitJpegs(Buffer.concat([a, b, partial]))
  assert.equal(frames.length, 2, 'a JPEG without an EOI is not a frame')
  assert.deepEqual([...frames[1]], [...b])
})

const FFMPEG = findFfmpeg({})
test('decode: the reassembled stream becomes a real JPEG', { skip: !FFMPEG && 'no ffmpeg on this machine' }, async () => {
  const original = readFileSync(FIXTURE)
  const a = new H264Assembler()
  for (const p of packetize(nalUnits(original))) a.push(p)
  a.flush()
  const { annexb } = a.drainAnnexB()
  const r = await decodeLastJpeg(annexb, { ffmpeg: FFMPEG.path, maxEdge: 320, quality: 6 })
  assert.ok(r.ok, `decode failed: ${r.reason} ${r.stderr ?? ''}`)
  assert.ok(r.frames >= 5, `expected several decoded frames, got ${r.frames}`)
  assert.equal(r.jpeg[0], 0xff)
  assert.equal(r.jpeg[1], 0xd8)
  assert.deepEqual([...r.jpeg.slice(-2)], [0xff, 0xd9], 'the snapshot must be a complete JPEG')
  assert.ok(r.jpeg.length > 3000, `JPEG implausibly small: ${r.jpeg.length}`)
})

test('decode: an empty stream says so instead of returning a frame', { skip: !FFMPEG && 'no ffmpeg on this machine' }, async () => {
  const r = await decodeLastJpeg(Buffer.alloc(0), { ffmpeg: FFMPEG.path })
  assert.equal(r.ok, false)
  assert.match(r.reason, /too short/)
  const r2 = await decodeLastJpeg(Buffer.alloc(64, 3), { ffmpeg: FFMPEG.path, timeoutMs: 6000 })
  assert.equal(r2.ok, false, 'random bytes are not a video stream')
})

test('ffmpeg discovery either finds a runnable binary or reports nothing', () => {
  const found = findFfmpeg({})
  if (found) {
    assert.ok(existsSync(found.path), 'a reported path must exist')
    // 'site-packages' is the pip-bundled binary, located by globbing since duck-ai has no
    // python to ask. It was briefly deleted along with the python calls, and the only sign
    // was two camera tests going to SKIP on a machine where that binary is the only ffmpeg
    // there is -- which is the shape of a silent capability regression.
    assert.ok(['config', 'PATH', 'imageio_ffmpeg', 'site-packages'].includes(found.how))
  }
})

test('isKeyNal accepts the GOP openers and rejects ordinary slices', () => {
  assert.equal(isKeyNal(Buffer.from([0x65, 0])), true, 'IDR')
  assert.equal(isKeyNal(Buffer.from([0x67, 0])), true, 'SPS')
  assert.equal(isKeyNal(Buffer.from([0x41, 0])), false, 'a non-IDR slice cannot start decoding')
  assert.equal(isKeyNal(Buffer.from([0x68, 0])), false, 'a lone PPS cannot either')
})

test('a single-fragment FU-A (start and end in one packet) still becomes a frame', () => {
  // Legal per RFC 6184 and produced by senders for a NAL sitting just under the MTU.
  const a = new H264Assembler()
  a.push({ payload: Buffer.from([0x7c, 0xc0 | 5, 7, 7, 7]), marker: true, timestamp: 42 })
  a.flush()
  assert.equal(a.ready.length, 1, 'the NAL was not swallowed by the start branch')
  assert.deepEqual([...a.ready[0].nalus[0]], [0x7c & 0xe0 | 5, 7, 7, 7])
  assert.equal(a.stats.fuDropped, 0)
})
