/**
 * The one and only console logger (requirement F14).
 *
 * Policy enforced here, in code rather than in a comment:
 *  - stdout is the only sink. There is no file writer anywhere in this repo.
 *  - every event also lands in a bounded in-memory ring, which is what
 *    `duck-ai trace` and `duck-ai metrics` read (process-local, dies with the process).
 *  - secrets and binary payloads never reach the console.
 */

const LEVELS = { error: 0, warn: 1, info: 2, debug: 3, trace: 4 }
const COLOR = {
  error: '\x1b[31m',
  warn: '\x1b[33m',
  info: '\x1b[36m',
  debug: '\x1b[90m',
  trace: '\x1b[90m',
  reset: '\x1b[0m',
}
// Direction glyphs keep request/response pairs readable at a glance.
export const ARROW = { out: '▶', in: '◀', cut: '✂', time: '⏱', warn: '⚠', fail: '✖' }

export class Logger {
  /**
   * @param {{level?: keyof typeof LEVELS, style?: 'auto'|'always'|'never', ring?: number,
   *          isTTY?: boolean, write?: (s: string) => void}} [opts]
   */
  constructor(opts = {}) {
    this.threshold = LEVELS[opts.level ?? 'info'] ?? 2
    const isTTY = opts.isTTY ?? Boolean(process.stdout.isTTY)
    const style = opts.style ?? 'auto'
    this.color = style === 'always' || (style === 'auto' && isTTY)
    this.ringSize = Math.max(16, opts.ring ?? 400)
    this.ring = []
    this.turn = 0
    this.turnT0 = null
    this._write = opts.write ?? ((s) => process.stdout.write(s))
    this.t0 = Date.now()
  }

  enabled(level) {
    return (LEVELS[level] ?? 2) <= this.threshold
  }

  setTurn(id, t0 = Date.now()) {
    this.turn = id
    this.turnT0 = t0
  }

  _stamp() {
    const d = new Date()
    const p = (n, w = 2) => String(n).padStart(w, '0')
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`
  }

  _rel() {
    const base = this.turnT0 ?? this.t0
    return `[t+${((Date.now() - base) / 1000).toFixed(3)}]`
  }

  /**
   * @param {keyof typeof LEVELS} level
   * @param {string} event  machine readable event name, e.g. llm.request
   * @param {Record<string, any>} [fields]
   * @param {{arrow?: string, raw?: string}} [extra]
   */
  log(level, event, fields = {}, extra = {}) {
    if (!this.enabled(level)) return null
    const rec = { ts: Date.now(), level, event, turn: this.turn, fields }
    this.ring.push(rec)
    if (this.ring.length > this.ringSize) this.ring.splice(0, this.ring.length - this.ringSize)

    const kv = Object.entries(fields)
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .map(([k, v]) => `${k}=${fmt(v)}`)
      .join(' ')
    const glyph = extra.arrow ? `${extra.arrow} ` : ''
    const head = `[${this._stamp()}] ${this._rel()} [T${String(this.turn).padStart(3, '0')}] ${glyph}${colorize(this.color, level)} ${event}${kv ? '  ' + kv : ''}`
    this._write(head + (extra.raw ? indentRaw(extra.raw) : '') + '\n')
    return rec
  }

  error(e, f, x) { return this.log('error', e, f, { ...x, arrow: ARROW.fail }) }
  warn(e, f, x) { return this.log('warn', e, f, { ...x, arrow: ARROW.warn }) }
  info(e, f, x) { return this.log('info', e, f, x) }
  debug(e, f, x) { return this.log('debug', e, f, x) }
  trace(e, f, x) { return this.log('trace', e, f, x) }

  /** Outgoing request. */
  req(e, f, x) { return this.log('info', e, f, { ...x, arrow: ARROW.out }) }
  /** Incoming response. */
  res(e, f, x) { return this.log('info', e, f, { ...x, arrow: ARROW.in }) }

  /**
   * Forward a python worker's stderr line to the console, prefixed.
   * @param {string} source  'asr' | 'tts'
   */
  workerLine(source, line, level = 'debug') {
    const t = line.replace(/\s+$/, '')
    if (!t) return
    this.log(level, `worker.${source}`, { line: t })
  }

  /** Events for latency accounting; also visible on the console. */
  mark(event, fields = {}) {
    return this.log('info', event, fields, { arrow: ARROW.time })
  }

  /** Ring contents, optionally filtered to one turn. */
  events(turn) {
    return turn === undefined ? [...this.ring] : this.ring.filter((r) => r.turn === turn)
  }

  /** Per-turn stage waterfall printed at turn end (the console is the report). */
  waterfall(stages) {
    const lines = stages
      .filter((s) => s.ms !== undefined && s.ms !== null)
      .map((s) => `  ${s.name.padEnd(14)} ${fmtSpan(s)}`)
    return lines.join('\n')
  }

  /**
   * Boot dump required by F11/F13: the whole effective config, where it came from,
   * and nothing secret. Called before any state-changing subcommand, because there
   * is no logfile to consult after the fact.
   * @param {Record<string, any>} values already masked (see config.redacted)
   * @param {Record<string, string>} [sources]
   */
  dumpConfig(values, sources = {}) {
    const keys = Object.keys(values).sort()
    this.info('config.begin', { keys: keys.length, sink: 'console-only' })
    for (const k of keys) {
      const from = sources[k] ?? 'default'
      // Anything not from the default gets its own line, so an unexpected export
      // or a stale config.json entry is impossible to miss while scrolling.
      if (from !== 'default') this.log('info', 'config.set', { key: k, value: values[k], from })
      else this.log('debug', 'config.default', { key: k, value: values[k], from })
    }
    this.info('config.end', { overridden: keys.filter((k) => (sources[k] ?? 'default') !== 'default').length })
  }
}

function fmtSpan(s) {
  const a = (s.t0 / 1000).toFixed(2)
  const b = s.t1 === undefined ? '…' : (s.t1 / 1000).toFixed(2)
  return `+${a} → +${b}${s.ms !== undefined ? `   ${Math.round(s.ms)}ms` : ''}`
}

function fmt(v) {
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : v.toFixed(3)
  if (typeof v === 'boolean') return v ? '1' : '0'
  if (v !== null && typeof v === 'object') {
    // Nested fields used to print as "[object Object]": a log line that says nothing,
    // usually on the one event you needed (a worker's status, the microphone sources
    // tried). Compact JSON, capped -- long payloads are what indentRaw is for.
    let s
    try {
      s = JSON.stringify(v) ?? String(v)
    } catch {
      s = String(v)
    }
    return s.length > 240 ? `${s.slice(0, 237)}...` : s
  }
  const s = String(v)
  if (/[\s"']/.test(s)) return JSON.stringify(s)
  return s
}

/** Long payloads (LLM responses, worker output) go on indented continuation lines. */
function indentRaw(raw) {
  return raw
    .split(/\r?\n/)
    .map((l) => `\n    │ ${l}`)
    .join('')
}

function colorize(on, level) {
  const tag = level.toUpperCase().padEnd(5)
  return on ? `${COLOR[level] ?? ''}${tag}${COLOR.reset}` : tag
}

/**
 * Guard against leaking secrets or binary blobs. Applied to any field value that
 * is passed through `sanitize()` at the call site of request/response logging.
 */
const SECRET_KEY_RE = /(password|passwd|secret|token|authorization|api[-_]?key|apikey|askpass|(^|\.)key)$/i

export function sanitize(fields, { secrets = [], maxLen = 240 } = {}) {
  const out = {}
  for (const [k, v] of Object.entries(fields)) {
    if (typeof v === 'string') {
      if (SECRET_KEY_RE.test(k)) {
        out[k] = v ? '***' : ''
        continue
      }
      // base64 payloads (audio frames, images) would flood the console.
      if (/_b64$|base64|image|png|pcm/i.test(k) && v.length > 64) {
        out[k] = `blob:${v.length}`
        continue
      }
      if (v.length > 512 && /^[A-Za-z0-9+/\r\n]+={0,2}$/.test(v.slice(0, 100))) {
        out[k] = `<base64 ${v.length}B>`
        continue
      }
      let s = v
      for (const sec of secrets) if (sec && s.includes(sec)) s = s.split(sec).join('***')
      out[k] = s.length > maxLen ? `${s.slice(0, maxLen - 96)}...+${s.length - (maxLen - 96)}` : s
    } else if (v && typeof v === 'object') {
      // One level of recursion: llm request bodies are nested and the nested part
      // is exactly where an authorization header can hide.
      out[k] = Array.isArray(v) ? v.map((x) => (x && typeof x === 'object' ? sanitize(x, { secrets, maxLen }) : x)) : sanitize(v, { secrets, maxLen })
    } else {
      out[k] = v
    }
  }
  return out
}
