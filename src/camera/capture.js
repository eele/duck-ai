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
 * Consequence: two backends, and the honest reason each exists.
 *
 *   `webrtc`  a real consumer (signalling + ICE + DTLS + SRTP + H.264 + decode, see
 *             consume.js). Non-invasive: mediad is untouched and the vendor viewer keeps
 *             working. It needs an address on the duck's network -- and a caller behind a
 *             point-to-point link (this project's own container had only 172.17.0.1/31)
 *             can complete signalling and never complete ICE, because mediad cannot send
 *             back to an address it was never given. That failure is diagnosed by name in
 *             `health()` rather than reported as a timeout.
 *   `grab`    stops mediad for ~1s and takes a JPEG on the board (scripts/board_grab.sh).
 *             Works from anywhere that has SSH. Costs the vendor viewer for a second, so
 *             no automatic path uses it unless it was asked for.
 *
 * Default is `off`: the duck says honestly that its eyes are not connected rather than
 * silently restarting a vendor service.
 */
import { SignallingClient, signallingUrl } from './signalling.js'
import { Eyes } from './consume.js'
import { rotateJpeg, findFfmpeg } from './decode.js'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const REPO = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const GRAB_SCRIPT = join(REPO, 'scripts', 'board_grab.sh')

export class Camera {
  /**
   * @param {{values: Record<string, any>, log?: import('../log.js').Logger}} cfg
   * @param {import('../transport/pool.js').Board} board
   * @param {{eyes?: object}} [deps] test seam: `eyes` stands in for the WebRTC consumer,
   *   which otherwise opens a real websocket to the board the moment it is constructed.
   */
  constructor({ values, log }, board, deps = {}) {
    this.cfg = values
    this.log = log
    this.board = board
    this.backend = String(values['camera.backend'] || 'off')
    /** @type {{png: Buffer, at: number, backend: string}|null} */
    this.cache = null
    /** @type {any} */
    this._eyes = deps.eyes ?? null
    this.cacheTtlMs = 6000 // optimization A12: reuse a frame inside one topic
  }

  /**
   * @param {{direction?: string, cropZoom?: number, question?: string, force?: boolean}} [req]
   * @returns {Promise<{ok: boolean, png?: Buffer, width?: number, height?: number,
   *                    backend: string, ms: number, cached?: boolean, reason?: string}>}
   */
  async grab(req = {}) {
    const t0 = Date.now()
    // Stale frames are opt-in now. This cache used to be the default path with `force` as the
    // escape, which means the quiet default was "answer from a picture up to six seconds old"
    // -- and a frame the duck was asked to take is a claim about what is in front of it right
    // now, not a claim about six seconds ago. Callers that want a fresh view (every look, and
    // duck_look) get one; `allowStale` is for the latency harnesses that measure the grab path
    // and do not care about the room.
    if (this.cache && req.allowStale && !req.force && Date.now() - this.cache.at < this.cacheTtlMs) {
      if (this.log) this.log.info('camera.hit', { backend: this.backend, age_ms: Date.now() - this.cache.at })
      return { ok: true, image: this.cache.image, backend: this.backend, ms: Date.now() - t0, cached: true }
    }
    if (this.backend === 'off') {
      // Reachable only when someone asked for it: the default is grab now, so `off` means
      // "an operator took the eyes away on purpose", which is a different sentence than a
      // forgotten environment variable.
      return { ok: false, backend: 'off', ms: Date.now() - t0, reason: 'capture backend switched off explicitly (DUCK_CAMERA_BACKEND=off)' }
    }
    if (this.backend === 'webrtc') {
      const r = await this._grabByWebRtc(req)
      if (r.ok) this.cache = { image: r.image, at: Date.now(), backend: this.backend }
      return r
    }
    if (this.backend === 'grab') {
      const r = await this._grabByRestart(req)
      if (r.ok) this.cache = { image: r.image, at: Date.now(), backend: this.backend }
      return r
    }
    return { ok: false, backend: this.backend, ms: Date.now() - t0, reason: `unknown backend ${this.backend}` }
  }

  /**
   * Non-invasive capture: answer mediad's offer, take ~12 frames, decode the newest.
   */
  async _grabByWebRtc(req) {
    const t0 = Date.now()
    const host = String(this.cfg['camera.host'] || this.cfg['board.host'] || '')
    if (!this._eyes) {
      this._eyes = new Eyes({
        host,
        port: Number(this.cfg['camera.signalPort'] || 8443),
        log: this.log,
        ffmpeg: String(this.cfg['camera.ffmpeg'] || '') || undefined,
        python: String(this.cfg['camera.python'] || 'python3'),
        maxEdge: Number(this.cfg['camera.maxEdge'] || 640),
        quality: Math.max(2, Math.min(31, Math.round(33 - Number(this.cfg['camera.jpegQuality'] || 80) / 4))),
        timeoutMs: Number(this.cfg['camera.waitMs'] || 9000),
        settleFrames: Number(this.cfg['camera.settleFrames'] || 12),
      })
    }
    const r = await this._eyes.snapshot({ timeoutMs: req.waitMs, decodeTimeoutMs: Number(this.cfg['camera.decodeTimeoutMs'] || 6000) })
    if (!r.ok) {
      this.lastError = r.reason
      this.log?.error?.('camera.webrtc.fail', { reason: r.reason, stats: r.stats, ms: Date.now() - t0 })
      return { ok: false, backend: 'webrtc', ms: Date.now() - t0, reason: r.reason, stats: r.stats }
    }
    const image = await this._orient(r.jpeg, 'webrtc')
    this.log?.res?.('camera.frame', { backend: 'webrtc', bytes: image.bytes, frames: r.frames, decoded: r.decoded, ms: Date.now() - t0 })
    return { ok: true, image, backend: 'webrtc', ms: Date.now() - t0 }
  }

  /**
   * Invasive capture: run scripts/board_grab.sh on the board and cat the JPEG back.
   *
   * The script is pushed by content (base64 in one command) instead of scp because the
   * board transport here is exec/bin only, and because a script that exists only on the
   * board drifts silently the moment someone edits the repo copy.
   *
   * mediad is restarted by the script on every exit path, including a killed one.
   */
  /**
   * The board needs a password to stop the vendor camera service, and that password cannot be
   * written in this file: this package is a git repo that gets pushed, and a credential in a
   * pushed file is one you have to *change*, not one you can delete. Resolution order:
   *   1. board.sudoPassword           (DUCK_SUDO_PASSWORD, or the env file above the repo)
   *   2. the program at board.askpass (DUCK_ASKPASS) -- the same program SSH is fed the login
   *      password from, so the secret keeps exactly one home
   *   3. nothing: `sudo -n`, which fails with a readable error instead of typing a password an
   *      earlier author happened to have left in a source file
   * The value has to travel to the board inside the command (this ssh transport has no stdin),
   * so it is base64'd to survive quoting. That keeps it out of every log line and out of the
   * repository; it does not hide it from a process list on the board, which is a property of an
   * exec-only transport. The real answer, if that ever matters, is a board sudo password that
   * is not also somebody's login name.
   */
  _sudoPass() {
    if (this._sudoPassCached !== undefined) return this._sudoPassCached
    const direct = String(this.cfg['board.sudoPassword'] ?? '').trim()
    if (direct) { this._sudoPassCached = { value: direct, source: 'board.sudoPassword' }; return this._sudoPassCached }
    const prog = String(this.cfg['board.askpass'] ?? '').trim()
    if (prog) {
      // the askpass file is a shell script, and on a Windows-mounted directory the execute bit
      // is not trustworthy, so run it through bash rather than exec it directly
      try {
        const v = execFileSync('bash', [prog], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
        if (v) { this._sudoPassCached = { value: v, source: 'board.askpass' }; return this._sudoPassCached }
      } catch (e) {
        this._sudoPassCached = { value: '', source: `board.askpass failed: ${e?.message ?? e}` }
        return this._sudoPassCached
      }
    }
    this._sudoPassCached = { value: '', source: 'none' }
    return this._sudoPassCached
  }

  /** Wrap a command in sudo without this file ever naming the password. */
  _sudo(cmd) {
    const body = `bash -c '${String(cmd).replace(/'/g, "'\\''")}'`
    const p = this._sudoPass()
    if (!p.value) return { cmd: `sudo -n ${body}`, source: p.source }
    const b64 = Buffer.from(`${p.value}\n`, 'utf8').toString('base64')
    return { cmd: `echo ${b64} | base64 -d | sudo -S -p '' ${body}`, source: p.source }
  }

  async _grabByRestart(req) {
    const t0 = Date.now()
    const out = String(this.cfg['camera.grabOut'] || '/tmp/duck_snap.jpg')
    const w = Number(this.cfg['camera.width'] || 640)
    const h = Number(this.cfg['camera.height'] || 360)
    const q = Number(this.cfg['camera.jpegQuality'] || 80)
    // root is genuinely needed here: mediad runs as a vendor systemd service and nothing short
    // of root can stop it; see ops-log/04 for the same command by hand
    const sudo = (cmd) => this._sudo(cmd).cmd
    let script
    try {
      script = readFileSync(GRAB_SCRIPT, 'utf8')
    } catch (e) {
      return { ok: false, backend: 'grab', ms: Date.now() - t0, reason: `board_grab.sh missing at ${GRAB_SCRIPT}: ${e?.message ?? e}` }
    }
    const put = await this.board.exec(
      `echo ${Buffer.from(script).toString('base64')} | base64 -d > /tmp/board_grab.sh && wc -c < /tmp/board_grab.sh`,
      { label: 'camera.push', timeout: 30 },
    )
    if (put.code !== 0) {
      return { ok: false, backend: 'grab', ms: Date.now() - t0, reason: `cannot stage board_grab.sh: ${put.text.slice(0, 120)}` }
    }
    const r = await this.board.exec(sudo(`bash /tmp/board_grab.sh ${out} ${w} ${h} ${q}`), { label: 'camera.grab', timeout: 60 })
    if (!r.text.includes('SNAP_OK')) {
      this.lastError = r.text.slice(0, 160)
      // the password-less path fails in a way that looks like a permissions bug and is not one
      const hint = this._sudoPass().value ? '' : ' | no sudo password: set DUCK_SUDO_PASSWORD or DUCK_ASKPASS (see ../duck-archive/ENVIRONMENT.md)'
      this.log?.error?.('camera.grab.fail', { exit: r.code, out: r.text.slice(0, 200), ms: Date.now() - t0 })
      return { ok: false, backend: 'grab', ms: Date.now() - t0, reason: `grab failed: ${r.text.slice(0, 140) || 'no frame'}${hint}` }
    }
    const got = await this.board.bin(`cat ${out}`, { label: 'camera.fetch', timeout: 30 })
    void this.board.exec(sudo(`rm -f ${out}`), { label: 'camera.cleanup' })
    if (got.code !== 0 || got.buf.length < 2000) {
      return { ok: false, backend: 'grab', ms: Date.now() - t0, reason: `frame short: ${got.buf.length}B` }
    }
    const image = await this._orient(got.buf, 'grab')
    this.lastError = null
    this.log?.res?.('camera.frame', { backend: 'grab', bytes: image.bytes, rotated: image.rotated, ms: Date.now() - t0 })
    return { ok: true, image, backend: 'grab', ms: Date.now() - t0 }
  }

  /**
   * The sensor is mounted a quarter turn off, and mediad does not correct it -- the
   * vendor page does it in CSS (`transform: rotate(90deg)`), which is why the official
   * viewer looks upright and everything that consumes the stream raw does not.
   *
   * A vision model reads a rotated scene well enough to describe it, so this is not a
   * correctness requirement for the answer; it is a correctness requirement for the
   * saved JPEG anyone opens later, and for crop/point reasoning. When ffmpeg is absent
   * the frame is returned unrotated and says so, because "quietly shipped the wrong
   * geometry" is how this bug was originally found.
   */
  async _orient(jpeg, backend) {
    const deg = Number(this.cfg['camera.rotate'] ?? 90)
    const image = { data: jpeg.toString('base64'), mimeType: 'image/jpeg', bytes: jpeg.length }
    if (!deg) return { ...image, rotated: 0 }
    this._ff ??= findFfmpeg({ ffmpegPath: String(this.cfg['camera.ffmpeg'] || '') || undefined, python: String(this.cfg['camera.python'] || 'python3'), log: this.log })
    if (!this._ff) {
      this.log?.warn?.('camera.rotate.skipped', { deg, why: 'no ffmpeg found; frame stays in the sensor orientation' })
      return { ...image, rotated: 0 }
    }
    if (![90, 180, 270].includes(deg)) {
      this.log?.warn?.('camera.rotate.invalid', { deg, hint: 'use 0, 90, 180 or 270' })
      return { ...image, rotated: 0 }
    }
    // Both camera paths hand us a JPEG at this point -- the WebRTC consumer decodes the
    // stream itself -- so this rotates a picture rather than decoding a video.
    const r = await rotateJpeg(jpeg, {
      ffmpeg: this._ff.path,
      maxEdge: Number(this.cfg['camera.maxEdge'] || 640),
      quality: 4,
      rotate: deg,
      timeoutMs: Number(this.cfg['camera.decodeTimeoutMs'] || 6000),
      log: this.log,
    })
    if (!r.ok) {
      this.log?.warn?.('camera.rotate.failed', { deg, reason: r.reason })
      return { ...image, rotated: 0 }
    }
    return { data: r.jpeg.toString('base64'), mimeType: 'image/jpeg', bytes: r.jpeg.length, rotated: deg }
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
      summary: !lan
        ? 'signalling healthy but mediad advertises only loopback: check the board network'
        : this.backend === 'webrtc'
          ? 'signalling healthy; a consumer from this machine can attempt ICE'
          // On the grab path this line is information about a road not taken, and it read
          // like a warning about the one in use. Say which backend is running and what it
          // costs, and keep the ICE news as the aside it is.
          : 'each frame restarts mediad (~1s blink on the vendor viewer); webrtc is reachable from here but is not what is running',
      fields,
    }
  }
}
