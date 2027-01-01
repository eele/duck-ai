import path from 'node:path'

/**
 * Where the package scripts live: `asr/scripts` and `speak/scripts` are not in this repo.
 *
 * They used to sit next to duck-ai/, at the root of the package. On 2026-12-30 everything
 * except duck-ai/ and AGENTS.md moved under `duck-archive/`, so the folder containing asr/ and
 * speak/ is now `duck/duck-archive`. Both layouts are probed, new layout first, for two reasons:
 * an operator's shell may still export the old DUCK_PKG_DIR, and a finder that gives up
 * because a directory moved turns a tidying commit into "the duck cannot speak".
 *
 * Every finder in this repo resolves scripts through this list, so there is exactly one
 * place that knows what the package root means. Do not hand-roll a fallback root elsewhere;
 * that is how five modules ended up with five slightly different answers.
 *
 * @param {string} [pkgDir] explicit root, wins over everything else
 * @returns {string[]} absolute candidate roots, most specific first
 */
export function pkgRoots(pkgDir) {
  const raw = [
    pkgDir,
    process.env.DUCK_PKG_DIR,
    process.cwd(),
    path.resolve(process.cwd(), '..', 'duck-archive'),
    path.resolve(process.cwd(), '..'),
    process.env.HOME ? path.join(process.env.HOME, '.duck') : '',
  ]
    .filter(Boolean)
    .map((r) => path.resolve(String(r)))
  return [...new Set(raw)]
}
