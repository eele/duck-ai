/**
 * The duck's eyes.
 *
 * Vendor findings on this board (daemon 0.23.2), all probed on 2026-12-27 -- they
 * invalidate the assumption the plan was written against, so they are recorded
 * next to the code that has to live with them:
 *
 *   - `robotctl frame` is only a *client*: its strings reference a snapshot
 *     protocol over /run/mediad/media.sock, but `strings` on the mediad binary
 *     contains no such socket and `mediad --help` has no socket/snapshot flag.
 *     `[media]` in /etc/robot/robotd.toml only has congestion_control/quality.
 *     => there is no "turn on the snapshot socket" switch to authorise. (D2)
 *   - mediad serves WebRTC on :8443 and an HTML console on :8080; neither has a
 *     still-image route (probed /snapshot, /snapshot.jpg, /api/snapshot, /frame,
 *     /jpg -> all 404). webd on :8090 is a WS console, also no JPEG route.
 *   - mediad holds /dev/video0 (rkisp_mainpath) exclusively while running, so a
 *     plain v4l2 grab fails with EBUSY while it is up.
 *
 * Consequence: the chosen path is a WebRTC consumer (backend `webrtc`, decision
 * D2', media plane in M4). `grab` stays as a manual emergency tool -- it stops
 * mediad, so it briefly drops the vendor remote view -- and no automatic path uses
 * it. The default is `off`: the duck says honestly that its eyes are not connected
 * instead of silently restarting a vendor service.
 */
import { uyvyToRgb, resizeRgb, rgbToPng } from './codec.js'
import { SignallingClient, signallingUrl } from './signalling.js'
import zlib from 'node:zlib'

const FRAME_W = 640
const FRAME_H = 360
const BOARD_FRAME = '/tmp/duck_frame.uyvy'

export class Camera {
  /**
   * @param {{values: Record<string, any>, log?: import('../log.js').Logger}} cfg
   * @param {import('../transport/pool.js').Board} board
   */
  constructor({ values, log }, board) {
    this.cfg = values
    this.log = log
    this.board = board
    this.backend = String(values['camera.backend'] || 'off')
    /** @type {{png: Buffer, at: number, backend: string}|null} */
    this.cache = null
    this.cacheTtlMs = 6000 // optimization A12: reuse a frame inside one topic
  }

  /**
   * @param {{direction?: string, cropZoom?: number, question?: string, force?: boolean}} [req]
   * @returns {Promise<{ok: boolean, png?: Buffer, width?: number, height?: number,
   *                    backend: string, ms: number, cached?: boolean, reason?: string}>}
   */
  async grab(req = {}) {
    const t0 = Date.now()
    if (this.cache && !req.force && Date.now() - this.cache.at < this.cacheTtlMs) {
      if (this.log) this.log.info('camera.hit', { backend: this.backend, age_ms: Date.now() - this.cache.at })
      return { ok: true, png: this.cache.png, backend: this.backend, ms: Date.now() - t0, cached: true }
    }
    if (this.backend === 'off') {
      return { ok: false, backend: 'off', ms: Date.now() - t0, reason: 'no capture backend enabled (DUCK_CAMERA_BACKEND=off)' }
    }
    if (this.backend === 'webrtc') {
      // Honest and specific: the signalling half works (doctor probes it), the media
      // half (ICE/DTLS/SRTP + H.264) is the M4 work item.
      return { ok: false, backend: 'webrtc', ms: Date.now() - t0, reason: 'signalling works, media plane (ICE/DTLS/SRTP + H.264 decode) lands in milestone M4' }
    }
    if (this.backend === 'grab') {
      const r = await this._grabByRestart(req)
      if (r.ok) {
        this.cache = { png: r.png, at: Date.now(), backend: this.backend }
        if (this.log) {
          // Never print base64: size and geometry only (F14 sanitisation rule).
          this.log.res('camera.frame', { backend: 'grab', bytes: r.png.length, w: r.width, h: r.height, ms: Date.now() - t0 })
        }
      }
      return r
    }
    return { ok: false, backend: this.backend, ms: Date.now() - t0, reason: `unknown backend ${this.backend}` }
  }

  /**
   * Invasive capture. Requires root: stopping a system service and writing to the
   * camera node cannot be done as the login user. mediad is restarted on every
   * path, including failure, because leaving the vendor viewer down would be a
   * worse outcome than a blurry frame.
   */
  async _grabByRestart(req) {
    const t0 = Date.now()
    const sudo = (s) => `echo REDACTED-BOARD-LOGIN | sudo -S -p '' bash -c '${s.replace(/'/g, "'\\''")}'`
    const gst = `gst-launch-1.0 -q v4l2src device=/dev/video0 num-buffers=3 ` +
      `! video/x-raw,format=UYVY,width=${FRAME_W},height=${FRAME_H},framerate=30/1 ` +
      `! multifilesink location=${BOARD_FRAME} max-files=1`
    // num-buffers=3 then max-files=1: the first frames off a cold ISP are often
    // dark because 3A has not converged, so we take a late buffer instead.
    const script =
      `systemctl stop mediad; sleep 0.4; ` +
      `rm -f ${BOARD_FRAME}; ${gst} >/dev/null 2>&1; rc=$?; ` +
      `systemctl start mediad; sleep 0.3; ` +
      `test $rc -eq 0 -a -s ${BOARD_FRAME} && echo GRAB_OK || echo GRAB_FAIL`
    const r = await this.board.exec(sudo(script), { label: 'camera.grab', timeoutMs: 45_000 })
    if (!r.text.includes('GRAB_OK')) {
      if (this.log) this.log.error('camera.grab.fail', { exit: r.code, out: r.text.slice(0, 160), ms: Date.now() - t0 })
      return { ok: false, backend: 'grab', ms: Date.now() - t0, reason: `grab failed: ${r.text.slice(0, 120) || 'no frame'}` }
    }
    const raw = await this.board.bin(`cat ${BOARD_FRAME}`, { label: 'camera.fetch', timeoutMs: 30_000 })
    void this.board.exec(sudo(`rm -f ${BOARD_FRAME}`), { label: 'camera.cleanup' })
    if (raw.code !== 0 || raw.buf.length < FRAME_W * FRAME_H * 2) {
      return { ok: false, backend: 'grab', ms: Date.now() - t0, reason: `frame short: ${raw.buf.length}B` }
    }
    const rgb = uyvyToRgb(raw.buf.subarray(0, FRAME_W * FRAME_H * 2), FRAME_W, FRAME_H)
    const small = resizeRgb(rgb, FRAME_W, FRAME_H, { cropZoom: req.cropZoom ?? 1, maxEdge: 640 })
    const png = rgbToPng(zlib, small.rgb, small.width, small.height)
    this.lastError = null
    return { ok: true, png, width: small.width, height: small.height, backend: 'grab', ms: Date.now() - t0 }
  }

  /**
   * Read-only signalling handshake against mediad (decision D2'). It stops at the
   * offer and never answers, so it cannot disturb the vendor viewer -- which is the
   * whole reason the camera path may be probed at any moment, including while
   * somebody is watching the duck through the official page.
   * @returns {Promise<{ok: boolean, producer?: any, offer?: any, reason?: string, ms: number}>}
   */
  async probeSignalling({ reuse = true } = {}) {
    if (reuse && this.signalProbe) return this.signalProbe
    const host = String(this.cfg['board.host'] || '')
    const url = signallingUrl(host, Number(this.cfg['camera.signalPort'] || 8443))
    const client = new SignallingClient({ url, log: this.log, timeoutMs: Math.round(Number(this.cfg['camera.signalTimeout'] || 8) * 1000) })
    const r = await client.probe()
    this.signalProbe = r
    return r
  }

  /** Capability check for `doctor`; never fatal. */
  async health() {
    const p = await this.probeSignalling()
    if (!p.ok) {
      // `summary` stays for humans, `fields` for the console renderer: one long
      // string gets clipped, structured fields never do.
      return { ok: false, backend: this.backend, summary: `signalling: ${p.reason}`, fields: { reason: p.reason, detail: p.errorDetail ?? '', ms: p.ms } }
    }
    const meta = p.producer?.meta ?? {}
    const lan = (p.offer?.candidates ?? []).find((c) => c.protocol === 'UDP' && !/^127\./.test(c.address))
    const fields = {
      producer: meta.name ?? '?',
      release: meta.release ?? '?',
      api: `v${meta.api_version ?? '?'}`,
      codec: p.offer?.preferredVideoEncoding ?? 'none',
      pt: p.offer?.preferredVideoPt ?? '-',
      pli: (p.offer?.videoFeedback ?? []).includes('nack pli'),
      lan: lan ? `${lan.address}:${lan.port}` : 'NONE',
      dc: p.offer?.hasDatachannel ? 'yes' : 'no',
      ms: p.ms,
    }
    // A consumer that cannot reach a non-loopback candidate could never connect,
    // which is the one fact that decides whether M4 is worth building at all.
    return {
      ok: this.backend === 'webrtc',
      backend: this.backend,
      summary: lan ? 'signalling healthy, media plane pending (M4)' : 'signalling healthy but NO LAN candidate: remote consumer impossible',
      fields,
    }
  }
}
