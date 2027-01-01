/**
 * Where the shell scripts this program runs live.
 *
 * They used to be found by walking a list of candidate package roots, because they lived in a
 * second checkout next to this one. That search -- and `transport.pkgDir` / DUCK_PKG_DIR, the
 * config key that fed it -- is gone: a finder with several guesses can only ever report
 * "looked in these places, found nothing", and every one of those places was outside this
 * repository. The scripts are in `scripts/` now (and the one shell *library*, duckssh.sh, in
 * src/transport/ next to the shim that sources it), so the answer is a named path and the
 * interesting failure is a missing file, not a bad guess.
 *
 * @module
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
/** duck-ai/ (the repository root), from src/transport/. */
export const REPO_ROOT = path.resolve(HERE, '..', '..')
/** The directory helper scripts are shipped in. */
export const SCRIPTS_DIR = path.join(REPO_ROOT, 'scripts')
/**
 * The shell library that is not a helper script: duckssh.sh is sourced by ssh.sh on every board
 * command, so it belongs beside the shim rather than in the grab-bag. Listed here so one finder
 * answers for every shell file this program needs -- two finders is how one of them goes stale.
 */
export const TRANSPORT_DIR = HERE

/**
 * Locate a shipped script by base name.
 *
 * @param {string} name basename, e.g. 'bt_keepalive.sh'
 * @param {{dirs?: string[]}} [opts] extra directories to try after the shipped ones (an
 *   operator's override directory, typically)
 * @returns {{script: string, dir: string, tried: string[]}} `script` is '' when not found;
 *   `tried` is kept because every caller reports it, and "where did it look" is the only
 *   useful thing such a message can say.
 */
export function findScript(name, { dirs = [] } = {}) {
  const tried = []
  for (const dir of [SCRIPTS_DIR, TRANSPORT_DIR, ...dirs]) {
    const p = path.join(dir, name)
    tried.push(p)
    if (fs.existsSync(p)) return { script: p, dir, tried }
  }
  return { script: '', dir: '', tried }
}
