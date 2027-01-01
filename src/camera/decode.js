/**
 * Annex-B H.264 → JPEG, using ffmpeg as a subprocess.
 *
 * Why a subprocess and not a library: this sandbox (and any plain Debian box) has no
 * H.264 decoder Node can call -- no system ffmpeg, no gstreamer, no browser engine.
 * `pip install imageio-ffmpeg` puts a real static ffmpeg 9.x binary on disk, which is
 * the cheapest thing here that actually decodes video, and a decoder we cannot debug is
 * worse than a process we can strace. `camera.ffmpeg` (or $DUCK_FFMPEG) overrides the
 * path; nothing here assumes pip was used.
 *
 * Frames come out of the pipe as a concatenated JPEG stream, and the last one is the
 * snapshot. Taking the last rather than the first is the point: the accumulated stream
 * starts at a keyframe, so the newest frame is the one closest to "now" -- a snapshot of
 * the first frame would show the duck looking at whatever was in front of it a second
 * ago, which reads as a laggy camera rather than as the bug it is.
 */
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const SOI = Buffer.from([0xff, 0xd8])
const EOI = Buffer.from([0xff, 0xd9])

/**
 * Standalone ffmpeg binaries left behind by `pip install imageio-ffmpeg`, found by looking at
 * the directories rather than by asking python, which this program no longer has. Bounded and
 * cheap: a few known roots, one directory level, names that start with `ffmpeg-`.
 *
 * @returns {string[]} existing candidates, most recent python version first
 */
export function bundledFfmpegPaths() {
  const home = os.homedir()
  const roots = [
    path.join(home, '.local', 'lib'),
    '/usr/lib/python3',
    '/usr/local/lib/python3',
    ...(process.env.DUCK_PY_SITE ? process.env.DUCK_PY_SITE.split(path.delimiter).filter(Boolean) : []),
  ]
  const found = []
  for (const root of roots) {
    let versions = []
    try {
      versions = fs.readdirSync(root).filter((n) => /^python3(\.\d+)?$/.test(n))
    } catch {
      continue // that root does not exist on this machine
    }
    // Newest interpreter first: it is the one a `pip install --user` would have written to.
    versions.sort().reverse()
    for (const v of versions) {
      const dir = path.join(root, v, 'site-packages', 'imageio_ffmpeg', 'binaries')
      let names = []
      try {
        names = fs.readdirSync(dir).filter((n) => n.startsWith('ffmpeg-'))
      } catch {
        continue
      }
      for (const n of names.sort().reverse()) {
        const full = path.join(dir, n)
        try {
          if (fs.statSync(full).isFile()) found.push(full)
        } catch {
          /* unreadable entry; there may be another candidate */
        }
      }
    }
  }
  return found
}

/**
 * Locate a usable ffmpeg. Order matters: explicit config, then PATH, then the pip
 * package. Each candidate is *executed* (--version), not just stat'd, because a stale
 * path from an uninstalled venv is exactly as useless as a missing one and fails later
 * in a much more confusing place.
 *
 * @param {{ffmpegPath?: string, log?: object}} [opts]
 * @returns {{path: string, how: string}|null}
 */
export function findFfmpeg(opts = {}) {
  const tryRun = (cmd, args) => {
    try {
      const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 15_000 })
      return r.status === 0 && /ffmpeg version/.test((r.stdout ?? '') + (r.stderr ?? ''))
    } catch {
      return false
    }
  }
  const candidates = []
  if (opts.ffmpegPath) candidates.push({ path: opts.ffmpegPath, how: 'config', run: () => tryRun(opts.ffmpegPath, ['-version']) })
  candidates.push({ path: whichOrSelf('ffmpeg'), how: 'PATH', run: () => tryRun('ffmpeg', ['-version']) })
  // A pip-installed imageio-ffmpeg leaves a standalone ffmpeg binary in site-packages, and on
  // the machines this project runs on that is often the ONLY ffmpeg there is (there was no
  // system one when the camera path was built). duck-ai no longer has a python interpreter to
  // ask for its path, so the directory is globbed instead: this is a search for an executable,
  // not a python dependency, and the binary is run directly.
  for (const p of bundledFfmpegPaths()) {
    candidates.push({ path: p, how: 'site-packages', run: () => tryRun(p, ['-version']) })
  }
  for (const c of candidates) {
    // Every candidate is EXECUTED, not stat'd: a path left behind by an uninstalled venv looks
    // present and fails in a much more confusing place.
    if (c.path && c.run()) return { path: c.path, how: c.how }
  }
  return null
}

function whichOrSelf(name) {
  const r = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' })
  const p = (r.stdout ?? '').trim()
  return p || null
}

/** Split a concatenated JPEG stream into frames; a trailing partial frame is dropped. */
export function splitJpegs(buf) {
  const frames = []
  let from = 0
  for (;;) {
    const s = buf.indexOf(SOI, from)
    if (s < 0) break
    const e = buf.indexOf(EOI, s + 2)
    if (e < 0) break // partial frame at the end: the encoder is still writing, or the pipe died
    frames.push(buf.subarray(s, e + 2))
    from = e + 2
  }
  return frames
}

/**
 * @param {Buffer} annexb a complete Annex-B stream (start codes included)
 * @param {{ffmpeg: string, maxEdge?: number, quality?: number, timeoutMs?: number,
 *          rotate?: 90|180|270, log?: object}} opts quality is ffmpeg's -q:v (2 best … 31
 *   worst); `rotate` is ffmpeg's transpose filter (1 = 90° clockwise, 2 = 90° counter-
 *   clockwise, 3 = 180°) and is applied *before* scaling so maxEdge means the same thing
 *   either way; scale rounds to even because mjpeg demands it.
 * @returns {Promise<{ok: boolean, jpeg?: Buffer, frames?: number, ms: number,
 *                    reason?: string, stderr?: string, tail?: number}>}
 *   `tail` is how many frames were decoded, which is the only way to tell "no stream"
 *   from "stream, but no complete frame yet".
 */
export function decodeLastJpeg(annexb, opts) {
  if (!annexb || annexb.length < 32) {
    return Promise.resolve({ ok: false, ms: 0, reason: `stream too short (${annexb?.length ?? 0}B)`, tail: 0 })
  }
  return ffmpegJpeg(
    annexb,
    // raw H.264 has no container timestamps; the demuxer guesses them and that is fine,
    // we only ever look at pixel data.
    ['-f', 'h264', '-i', 'pipe:0', '-frames:v', String(Math.max(1, opts.maxFrames ?? 120))],
    opts,
  )
}

/**
 * Rotate (and optionally shrink) a JPEG that is already a JPEG.
 *
 * Both camera ends up here: the WebRTC path decodes to JPEG inside the consumer, the
 * grab path gets JPEG straight off the board. Feeding either of them to decodeLastJpeg
 * instead is a confident-looking way to fail -- ffmpeg answers "Invalid data" on a
 * picture you handed it as a video stream, and the caller just sees exit 69.
 *
 * @param {Buffer} jpeg @param {{ffmpeg: string, maxEdge?: number, quality?: number,
 *   timeoutMs?: number, rotate?: 90|180|270}} opts
 */
export function rotateJpeg(jpeg, opts) {
  if (!jpeg || jpeg.length < 64) {
    return Promise.resolve({ ok: false, ms: 0, reason: `jpeg too short (${jpeg?.length ?? 0}B)`, frames: 0 })
  }
  if (!(jpeg[0] === 0xff && jpeg[1] === 0xd8)) {
    return Promise.resolve({ ok: false, ms: 0, reason: 'not a JPEG (missing SOI marker)', frames: 0 })
  }
  return ffmpegJpeg(jpeg, ['-f', 'image2pipe', '-c:v', 'mjpeg', '-i', 'pipe:0'], opts)
}

/** The one ffmpeg machine: bytes + input arguments in, newest JPEG out. */
function ffmpegJpeg(input, inputArgs, opts) {
  const t0 = Date.now()
  const maxEdge = opts.maxEdge ?? 640
  const quality = opts.quality ?? 4
  const timeoutMs = opts.timeoutMs ?? 8000
  // Rotation in degrees, not ffmpeg's transpose indices: transpose=1 is 90° clockwise,
  // transpose=2 is 90° *counter*-clockwise and there is no index for 180°, so a config
  // that looked plausible (180 -> 2) silently mirrored the world a quarter turn the wrong
  // way. Degrees make the config and the effect agree.
  const filters = []
  const deg = Number(opts.rotate ?? 0)
  if (deg === 90) filters.push('transpose=1')
  else if (deg === 270) filters.push('transpose=2')
  else if (deg === 180) filters.push('transpose=1', 'transpose=1')
  else if (deg !== 0) { /* unsupported angle: pass the frame through rather than guess */ }
  // Rotate first, then shrink: scaling 640x360 to maxEdge and *then* rotating sizes the
  // frame against the axis that is about to become the other one.
  filters.push(`scale=w='min(${maxEdge},iw)':h=-2:flags=fast_bilinear`)
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(
        opts.ffmpeg,
        [
          '-hide_banner',
          '-loglevel', 'error',
          ...inputArgs,
          // One -vf, comma-joined: passing -vf twice is a duplicate-option error.
          '-vf', filters.join(','),
          '-f', 'image2pipe',
          '-c:v', 'mjpeg',
          '-q:v', String(quality),
          'pipe:1',
        ],
        { stdio: ['pipe', 'pipe', 'pipe'] },
      )
    } catch (e) {
      resolve({ ok: false, ms: Date.now() - t0, reason: `cannot start ffmpeg: ${e?.message ?? e}` })
      return
    }

    const out = []
    let outLen = 0
    let err = ''
    let done = false
    const finish = (r) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try { child.stdin.destroy() } catch { /* gone */ }
      resolve({ ...r, ms: Date.now() - t0 })
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* gone */ }
      const frames = splitJpegs(Buffer.concat(out))
      finish({
        ok: frames.length > 0,
        jpeg: frames.at(-1),
        frames: frames.length,
        tail: frames.length,
        reason: frames.length ? 'ffmpeg deadline, keeping the frames already decoded' : `ffmpeg timeout after ${timeoutMs}ms`,
      })
    }, timeoutMs)

    child.stdout.on('data', (d) => {
      out.push(d)
      outLen += d.length
      // A long session decoded to memory needs a ceiling: 40 MB of JPEG is ~500 frames
      // nobody will look at, and the interesting frame is always the last one.
      if (outLen > 40e6) child.kill('SIGKILL')
    })
    child.stderr.on('data', (d) => {
      err += d.toString()
      if (err.length > 4000) err = err.slice(-4000)
    })
    child.on('error', (e) => finish({ ok: false, reason: `ffmpeg spawn failed: ${e?.message ?? e}` }))
    child.on('close', (code) => {
      const frames = splitJpegs(Buffer.concat(out))
      if (!frames.length) {
        finish({
          ok: false,
          tail: 0,
          frames: 0,
          reason: code === 0 ? 'ffmpeg produced no picture' : `ffmpeg exit ${code}`,
          stderr: err.slice(-300),
        })
        return
      }
      finish({ ok: true, jpeg: frames.at(-1), frames: frames.length, tail: frames.length, stderr: err.slice(-200) })
    })

    child.stdin.on('error', () => { /* EPIPE when ffmpeg bailed early; close handles it */ })
    child.stdin.end(input)
  })
}
