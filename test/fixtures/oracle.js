/**
 * Where the *oracles* live, for the two tests that check Node against Python.
 *
 * duck-ai has no Python dependency and no runtime dependency on anything outside itself. What
 * it does have is two tests whose whole value is comparing the Node port against the original
 * implementation's output — a port that agrees with itself proves nothing, which is the exact
 * failure these exist to catch. The originals are documentation-grade artifacts of a finished
 * migration, kept in the project archive.
 *
 * So: this resolves an optional, development-only directory, and the tests that use it SKIP
 * (loudly, with the reason) when it is absent. That is the honest boundary — an installation
 * fact about one developer's disk, asked for by name, rather than a library that quietly
 * probes its parent directories. The risk being managed is the one already recorded in this
 * project: a skipped test can look like a passing one, so a missing oracle must be printed, and
 * `npm test` reports the skip count rather than hiding it.
 *
 * Set it with DUCK_ARCHIVE (or DUCK_DSP_ORACLE for the Python DSP scripts specifically).
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..', '..')

/**
 * @param {{sub: string[], envName?: string}} opts sub is the path *inside* the oracle root that
 *   must exist for the oracle to be usable, e.g. ['speak', 'scripts'] for donald.py.
 * @returns {{root: string, missing: string}} root is '' when the oracle is not available;
 *   `missing` says what would have to be there, for the skip message.
 */
function resolve({ sub, envName }) {
  const roots = []
  const explicit = String(process.env[envName] ?? '').trim()
  if (explicit) roots.push(explicit)
  // The sibling checkout is only a *default*, and only tried when the env var is silent. It is
  // not a search: there is one candidate, named in this file.
  roots.push(path.resolve(REPO, '..', 'duck-archive'))
  for (const r of roots) {
    const p = path.join(r, ...sub)
    if (fs.existsSync(p)) return { root: r, missing: p }
  }
  return { root: '', missing: path.join(roots[0] || roots[roots.length - 1], ...sub) }
}

/** Root holding `speak/scripts/donald.py` + `gain.py`, the numeric oracle for src/speak/dsp.js. */
export function dspOracle() {
  return resolve({ sub: ['speak', 'scripts'], envName: 'DUCK_DSP_ORACLE' })
}

/** Root holding `asr/scripts/vad_worker.py`, the oracle for src/listen/vad.worker.mjs. */
export function vadOracle() {
  return resolve({ sub: ['asr', 'scripts'], envName: 'DUCK_VAD_ORACLE' })
}

/** A skip reason that names the variable to set, so the gap is fixable and not mysterious. */
export function oracleSkip(what, info) {
  return `${what}: oracle not found at ${info.missing} — set DUCK_ARCHIVE (this is a development-only comparison, duck-ai itself needs neither python nor this directory)`
}
