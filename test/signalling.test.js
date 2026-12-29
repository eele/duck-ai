/**
 * Signalling client tests, driven by a scripted fake WebSocket and the offer SDP
 * captured from the real board (test/fixtures/mediad-offer.sdp). No network.
 *
 * The most important test here is the boring one: probe() must not answer the
 * offer. Answering starts a media session, and this probe is meant to be safe to
 * run while somebody is watching the duck through the vendor page.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseOffer, foldCandidate, parseCandidate, signallingUrl, SignallingClient, DEFAULT_SIGNAL_PORT } from '../src/camera/signalling.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const OFFER = fs.readFileSync(path.join(HERE, 'fixtures', 'mediad-offer.sdp'), 'utf8')

const PRODUCER = { id: 'de308f20-f99f-4577-aa03-dcb73f3bee7a', meta: { api_version: '17', name: 'duck-a237', release: '0.23.2', serial: '21899528ee344219' } }

// RFC 5737 TEST-NET-1: a routable-looking LAN address that is nobody's machine.
const LAN_ICE = 'candidate:4 1 UDP 2015363583 192.0.2.77 41504 typ host'
const LOOP_ICE = 'candidate:1 1 UDP 2015363327 127.0.0.1 56384 typ host'

/** Minimal WebSocket double: server messages are queued, sent frames are recorded. */
class FakeSocket {
  static script = []
  constructor(url) {
    this.url = url
    this.sent = []
    this.listeners = {}
    this.closed = false
    FakeSocket.instance = this
    queueMicrotask(() => this.fire('open'))
    for (const msg of FakeSocket.script) {
      setTimeout(() => this.fire('message', { data: JSON.stringify(msg) }), 1)
    }
  }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn) }
  fire(type, ev = {}) { for (const fn of this.listeners[type] ?? []) fn(ev) }
  send(text) { this.sent.push(JSON.parse(text)) }
  close() { this.closed = true }
}

const clientWith = (script, opts = {}) => {
  FakeSocket.script = script
  return new SignallingClient({ host: '192.0.2.77', WebSocketImpl: FakeSocket, timeoutMs: 1500, ...opts })
}

test('url is plain ws on 8443, never wss', () => {
  assert.equal(DEFAULT_SIGNAL_PORT, 8443)
  assert.equal(signallingUrl('192.0.2.77'), 'ws://192.0.2.77:8443')
  assert.doesNotMatch(signallingUrl('board.test'), /^wss:/, 'wss yields no answer from mediad and reads like a dead port')
})

test('the offer parses: H264 on 96 with red/ulpfec/rtx alongside it', () => {
  const o = parseOffer(OFFER)
  assert.equal(o.hasVideo, true)
  assert.equal(o.hasDatachannel, true)
  assert.equal(o.preferredVideoPt, '96')
  assert.equal(o.preferredVideoEncoding, 'H264/90000')
  assert.deepEqual(o.videoCodecs.map((c) => c.encoding), ['H264/90000', 'red/90000', 'ulpfec/90000', 'rtx/90000', 'rtx/90000'])
  assert.equal(o.h264Packetization, '1')
  assert.equal(o.profileLevelId, '42c028')
  assert.deepEqual(o.videoCodecs.find((c) => c.pt === '96').fb, ['nack', 'nack pli', 'ccm fir', 'transport-cc'])
  assert.equal(o.setup, 'actpass')
  assert.equal(o.videoDirection, 'sendonly', 'the producer sends, we only receive')
  assert.equal(o.bundle, 'video0 application1')
  assert.equal(o.sctpPort, '5000')
  assert.equal(o.ssrcCount, 2, 'FID group: stream + rtx')
  assert.equal(o.fingerprints, 2)
})

test('keyframe requests are available: nack pli and fir are advertised', () => {
  const o = parseOffer(OFFER)
  assert.ok(o.videoFeedback.includes('nack pli'), 'without PLI the first frame waits for a whole GOP')
  assert.ok(o.videoFeedback.includes('ccm fir'))
})

test('the SDP itself has no candidates because they are trickled', () => {
  const o = parseOffer(OFFER)
  assert.equal(o.candidates.length, 0)
  assert.equal(o.trickled, true, 'a parser that only reads a=candidate lines concludes wrongly that ICE is missing')
})

test('trickled candidates are folded in and the LAN one is recognised', () => {
  let o = parseOffer(OFFER)
  o = foldCandidate(o, LOOP_ICE)
  o = foldCandidate(o, LAN_ICE)
  o = foldCandidate(o, LAN_ICE) // duplicates must not accumulate
  assert.equal(o.candidates.length, 2)
  assert.equal(o.loopbackCandidate, true)
  assert.equal(o.lanCandidate, true, 'without a non-loopback host candidate a remote consumer cannot connect')
  assert.equal(o.trickled, false)
  const lan = o.candidates.find((c) => c.address === '192.0.2.77')
  assert.equal(lan.port, '41504')
  assert.equal(lan.protocol, 'UDP')
})

test('candidate field order is foundation/component/transport/priority/address/port/typ', () => {
  const c = parseCandidate('candidate:4 1 UDP 2015363583 192.0.2.77 41504 typ host')
  assert.deepEqual(
    [c.foundation, c.component, c.protocol, c.priority, c.address, c.port, c.type],
    ['4', '1', 'UDP', '2015363583', '192.0.2.77', '41504', 'host'],
  )
  const tcp = parseCandidate('a=candidate:6 1 TCP 1010827775 192.0.2.77 59509 typ host tcptype passive')
  assert.equal(tcp.protocol, 'TCP')
  assert.equal(tcp.rest, 'tcptype passive')
})

test('probe walks welcome -> list -> startSession -> sessionStarted -> offer', async () => {
  const client = clientWith([
    { type: 'welcome', peerId: 'c6420340' },
    { type: 'list', producers: [PRODUCER] },
    { type: 'sessionStarted', peerId: PRODUCER.id, sessionId: 'sess-1' },
    { type: 'peer', sessionId: 'sess-1', sdp: { type: 'offer', sdp: OFFER } },
    { type: 'peer', sessionId: 'sess-1', ice: { candidate: LAN_ICE, sdpMLineIndex: 0 } },
  ])
  const r = await client.probe()
  assert.equal(r.ok, true)
  assert.equal(r.producer.meta.name, 'duck-a237')
  assert.equal(r.selfPeerId, 'c6420340')
  assert.equal(r.sessionId, 'sess-1')
  assert.equal(r.offer.preferredVideoEncoding, 'H264/90000')
  assert.deepEqual(client.sent.map((m) => m.type), ['list', 'startSession'])
  assert.equal(client.sent[1].peerId, PRODUCER.id)
})

test('probe never answers the offer and closes the socket', async () => {
  const client = clientWith([
    { type: 'welcome', peerId: 'p' },
    { type: 'list', producers: [PRODUCER] },
    { type: 'sessionStarted', sessionId: 's' },
    { type: 'peer', sessionId: 's', sdp: { type: 'offer', sdp: OFFER } },
  ])
  const r = await client.probe()
  assert.equal(r.ok, true)
  const answers = FakeSocket.instance.sent.filter((m) => m.sdp?.type === 'answer')
  assert.equal(answers.length, 0, 'answering would start a media session and touch the vendor viewer')
  assert.equal(FakeSocket.instance.closed, true)
})

test('probe waits a short grace so the trickled candidates are visible', async () => {
  const client = clientWith([
    { type: 'welcome', peerId: 'p' },
    { type: 'list', producers: [PRODUCER] },
    { type: 'sessionStarted', sessionId: 's' },
    { type: 'peer', sessionId: 's', sdp: { type: 'offer', sdp: OFFER } },
    { type: 'peer', sessionId: 's', ice: { candidate: LOOP_ICE, sdpMLineIndex: 0 } },
    { type: 'peer', sessionId: 's', ice: { candidate: LAN_ICE, sdpMLineIndex: 0 } },
  ])
  const r = await client.probe()
  assert.equal(r.ok, true)
  assert.equal(r.offer.loopbackCandidate, true)
  assert.equal(r.offer.lanCandidate, true, 'finishing on the offer line alone always reports lan=NONE')
  assert.equal(FakeSocket.instance.sent.filter((m) => m.sdp?.type === 'answer').length, 0)
})

test('a producer that trickles nothing still finishes, on the grace timer', async () => {
  const client = clientWith([
    { type: 'welcome', peerId: 'p' },
    { type: 'list', producers: [PRODUCER] },
    { type: 'sessionStarted', sessionId: 's' },
    { type: 'peer', sessionId: 's', sdp: { type: 'offer', sdp: OFFER } },
  ], { offerGraceMs: 40 })
  const r = await client.probe()
  assert.equal(r.ok, true)
  assert.equal(r.offer.lanCandidate, undefined)
  assert.ok(r.ms < 1400, 'the grace must not turn into the full timeout')
})

test('no producer is reported as a reason, not as an empty success', async () => {
  const client = clientWith([{ type: 'welcome', peerId: 'p' }, { type: 'list', producers: [] }])
  const r = await client.probe()
  assert.equal(r.ok, false)
  assert.match(r.reason, /no producers/)
})

test('server error frames surface the detail', async () => {
  const client = clientWith([
    { type: 'welcome', peerId: 'p' },
    { type: 'list', producers: [PRODUCER] },
    { type: 'error', details: 'producer not ready' },
  ])
  const r = await client.probe()
  assert.equal(r.ok, false)
  assert.match(r.errorDetail, /producer not ready/)
})

test('a socket that never answers hits the deadline instead of hanging forever', async () => {
  const client = clientWith([{ type: 'welcome', peerId: 'p' }])
  const r = await client.probe()
  assert.equal(r.ok, false)
  assert.match(r.reason, /deadline/)
})

test('an error event gets the vendor diagnosis in words, not "websocket error"', async () => {
  const client = clientWith([{ type: 'welcome', peerId: 'p' }, { type: 'list', producers: [PRODUCER] }])
  const p = client.probe()
  setTimeout(() => FakeSocket.instance.fire('error'), 20)
  const r = await p
  assert.equal(r.ok, false)
  assert.match(r.reason, /plain ws, not wss/)
})

test('a close before the offer is a failure with the close code', async () => {
  FakeSocket.script = [{ type: 'welcome', peerId: 'p' }]
  const client = new SignallingClient({ host: 'h', WebSocketImpl: FakeSocket, timeoutMs: 1500 })
  const p = client.probe()
  setTimeout(() => FakeSocket.instance.fire('close', { code: 1006 }), 20)
  const r = await p
  assert.equal(r.ok, false)
  assert.match(r.reason, /closed before offer \(code=1006\)/)
})

test('non-JSON frames fail instead of throwing inside the handler', async () => {
  FakeSocket.script = []
  const client = new SignallingClient({ host: 'h', WebSocketImpl: FakeSocket, timeoutMs: 1500 })
  const p = client.probe()
  setTimeout(() => FakeSocket.instance.fire('message', { data: 'not json at all' }), 10)
  const r = await p
  assert.equal(r.ok, false)
  assert.match(r.reason, /non-JSON/)
})
