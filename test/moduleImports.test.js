// A renamed module is a compile error in a language that compiles. This one does not: a dangling
// relative import sits quietly in a file until someone runs it - and the files that break are the
// verification tools, so the breakage is discovered exactly when something is already going wrong.
// mic_level.mjs pointed at src/listen/asr.js for weeks after that module became audioSource.js.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

function walk(dir, out = []) {
  for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.git') continue
    const rel = path.join(dir, e.name)
    if (e.isDirectory()) walk(rel, out)
    else if (/\.(js|mjs)$/.test(e.name)) out.push(rel)
  }
  return out
}

test('every relative import in src/, tools/ and test/ points at a file that exists', () => {
  const files = [...walk('src'), ...walk('tools'), ...walk('test')]
  const broken = []
  for (const rel of files) {
    const srcTxt = fs.readFileSync(path.join(root, rel), 'utf8')
    for (const m of srcTxt.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
      const spec = m[1]
      const target = path.resolve(root, path.dirname(rel), spec)
      // Node resolves a bare ./x to x.js or x.mjs (or a directory's index) - accept either.
      const ok = ['', '.js', '.mjs', '.json'].some((ext) => fs.existsSync(target + ext))
        || (fs.existsSync(target) && fs.statSync(target).isDirectory())
      if (!ok) broken.push(`${rel} -> ${spec}`)
    }
  }
  assert.deepEqual(broken, [], `dangling relative imports:\n  ${broken.join('\n  ')}`)
})
