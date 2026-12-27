/**
 * UYVY -> RGB decoding and PNG encoding, dependency free.
 *
 * Why hand rolled: the board has no ffmpeg and must not do image work at all
 * (failure F2 was a CPU-load hard reset), while the sandbox python has no PIL /
 * cv2 / imagecodecs. A pure JS codec keeps the package installable with zero
 * native modules, and one 640x360 frame is trivial work.
 *
 * UYVY layout (4 bytes per 2 pixels): U0 Y0 V0 Y1.
 * BT.601 integer conversion, same coefficients ffmpeg uses for UYVY->RGB24.
 */

/**
 * @param {Buffer} raw   UYVY frame, width*height*2 bytes
 * @param {number} width
 * @param {height} height
 * @returns {Buffer} RGB24, width*height*3 bytes
 */
export function uyvyToRgb(raw, width, height) {
  const need = width * height * 2
  if (raw.length < need) throw new Error(`uyvy short: ${raw.length} < ${need}`)
  const out = Buffer.alloc(width * height * 3)
  let si = 0
  let di = 0
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x += 2) {
      const u = raw[si] - 128
      const y0 = raw[si + 1]
      const v = raw[si + 2] - 128
      const y1 = raw[si + 3]
      si += 4
      clampPair(out, di, y0, u, v)
      clampPair(out, di + 3, y1, u, v)
      di += 6
    }
  }
  return out
}

function clampPair(out, o, yy, u, v) {
  const c = yy - 16
  let r = (298 * c + 409 * v + 128) >> 8
  let g = (298 * c - 100 * u - 208 * v + 128) >> 8
  let b = (298 * c + 516 * u + 128) >> 8
  r = r < 0 ? 0 : r > 255 ? 255 : r
  g = g < 0 ? 0 : g > 255 ? 255 : g
  b = b < 0 ? 0 : b > 255 ? 255 : b
  out[o] = r
  out[o + 1] = g
  out[o + 2] = b
}

/**
 * Nearest-neighbour downscale plus optional centred crop, on already decoded RGB.
 * Shrinking before the model call is what keeps a vision turn cheap: tokens and
 * upload both follow pixel count, and the duck does not need 640px to say what
 * is in front of it.
 * @param {{cropZoom?: number, maxEdge?: number}} [opts] cropZoom 1..3, maxEdge in px
 */
export function resizeRgb(rgb, width, height, opts = {}) {
  const zoom = Math.min(3, Math.max(1, Number(opts.cropZoom ?? 1)))
  const maxEdge = Math.max(64, Number(opts.maxEdge ?? 640))
  let cw = Math.round(width / zoom)
  let ch = Math.round(height / zoom)
  let x0 = Math.round((width - cw) / 2)
  let y0 = Math.round((height - ch) / 2)
  const scale = Math.min(1, maxEdge / Math.max(cw, ch))
  const ow = Math.max(1, Math.round(cw * scale))
  const oh = Math.max(1, Math.round(ch * scale))
  const out = Buffer.alloc(ow * oh * 3)
  for (let oy = 0; oy < oh; oy++) {
    const sy = y0 + Math.min(ch - 1, Math.floor((oy * ch) / oh))
    for (let ox = 0; ox < ow; ox++) {
      const sx = x0 + Math.min(cw - 1, Math.floor((ox * cw) / ow))
      const s = (sy * width + sx) * 3
      const d = (oy * ow + ox) * 3
      out[d] = rgb[s]
      out[d + 1] = rgb[s + 1]
      out[d + 2] = rgb[s + 2]
    }
  }
  return { rgb: out, width: ow, height: oh }
}

const CRC_TABLE = (() => {
  const t = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c
  }
  return t
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}

/**
 * Encode RGB24 to a PNG (8-bit, no interlace). VLMs accept PNG, so we do not
 * need a JPEG encoder.
 * @param {import('node:zlib') } zlib injected for testability
 */
export function rgbToPng(zlib, rgb, width, height) {
  const raw = Buffer.alloc((width * 3 + 1) * height)
  let p = 0
  for (let y = 0; y < height; y++) {
    raw[p++] = 0 // filter type: none
    rgb.copy(raw, p, y * width * 3, (y + 1) * width * 3)
    p += width * 3
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // colour type: truecolour
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}
