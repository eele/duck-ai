/**
 * The bridge between config (an object) and the scripts we spawn (which read the environment).
 *
 * `duck-ai/.env` is parsed into `cfg.values`; a shell script never sees that object. Every
 * variable a script is allowed to read therefore has to appear in `childEnv()`'s mapping, and
 * when it doesn't, the failure is not a crash -- it is a script printing "no headset MAC
 * address" on a machine where the MAC is in `.env`. That happened on 2026-12-31, on the first
 * real `start airpods` after the shell helpers moved into this repository: `Board` had the SSH
 * mapping, the Bluetooth helper did not, and the reason nobody noticed for a month is that the
 * MAC had been hardcoded inside the script until then.
 *
 * The schema-plumbing test below is written against the *scripts*, not against the config
 * schema: it asks each shell file which variables it reads, and requires us to actually supply
 * them. Enumerating the schema instead would have listed ~120 node-only keys and been quietly
 * turned into an allowlist the first time it annoyed someone.
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { childEnv } from '../src/transport/childEnv.js'
import { ensureHeadset } from '../src/audio/headset.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.join(HERE, '..')
const FAKE_BT = path.join(HERE, 'fixtures', 'fake_bt_ensure.sh')

const VALUES = {
  'board.host': '192.0.2.7',
  'board.user': 'ducktest',
  'board.port': '2202',
  'board.sudoPassword': 'not-a-real-password',
  'board.askpass': '/tmp/askpass.sh',
  'transport.mux': true,
  'transport.cmTtl': '30',
  'audio.volume': '0.60',
  'asr.api.url': 'http://192.0.2.9:8080/transcribe',
  'tts.url': 'http://192.0.2.9:8081',
  'asr.modelDir': '/models',
  'headset.mac': '02:11:22:33:44:55',
}

test('childEnv maps every configuration value a script could need', () => {
  const env = childEnv(VALUES)
  assert.equal(env.DUCK_HOST, '192.0.2.7')
  assert.equal(env.DUCK_USER, 'ducktest')
  assert.equal(env.DUCK_SSH_PORT, '2202')
  assert.equal(env.DUCK_SSH_MUX, '1')
  assert.equal(env.DUCK_CM_TTL, '30')
  assert.equal(env.DUCKVOL, '0.60')
  assert.equal(env.DUCK_SUDO_PASSWORD, 'not-a-real-password')
  assert.equal(env.DUCK_ASKPASS, '/tmp/askpass.sh')
  assert.equal(env.DUCK_ASR_API_URL, 'http://192.0.2.9:8080/transcribe')
  assert.equal(env.DUCK_TTS_URL, 'http://192.0.2.9:8081')
  assert.equal(env.DUCK_ASR_DIR, '/models')
  assert.equal(env.DUCK_BT_MAC, '02:11:22:33:44:55')
  // It must not mutate the ambient environment: two children in one process, different configs.
  assert.equal(process.env.DUCK_BT_MAC, undefined, 'childEnv returned a copy, not process.env')
})

test('an empty config key does not blank a variable the operator exported', () => {
  // `.env` speaks -> it wins. `.env` is silent -> the shell's own value survives. Blanket
  // `env.X = String(values[...])` would have written "" over a correct export, which reads as
  // "the board is unreachable" rather than "the last person to touch this file emptied a line".
  process.env.DUCK_HOST = '192.0.2.55'
  try {
    const env = childEnv({ 'board.host': '' })
    assert.equal(env.DUCK_HOST, '192.0.2.55')
  } finally {
    delete process.env.DUCK_HOST
  }
})

test('extra overrides win, so a caller can point one call at something else', () => {
  const env = childEnv(VALUES, { DUCK_HOST: '198.51.100.4' })
  assert.equal(env.DUCK_HOST, '198.51.100.4')
})

test('the headset helper actually receives the MAC and the board address from config', async () => {
  // The regression in its own words: config had the MAC, the script asked the environment for
  // it, and the environment had never been told. Asserting the mapping table is necessary but
  // not sufficient -- a correct childEnv() that the spawn does not use fails this and only this.
  const r = await ensureHeadset({ script: FAKE_BT, rounds: 1, each: 3, values: VALUES })
  assert.equal(r.ok, true, r.out)
  assert.match(r.out, /MAC from env=02:11:22:33:44:55/, r.out)
  assert.match(r.out, /BOARD from env=192\.0\.2\.7@2202/, r.out)
})

test('a helper still reports its own missing input instead of a transport error', async () => {
  const r = await ensureHeadset({ script: FAKE_BT, rounds: 1, each: 3, values: { 'board.host': '192.0.2.7' } })
  // unset MAC must be visible as <unset> rather than inherited from the ambient environment:
  // if a developer happens to export DUCK_BT_MAC, this test's fake would silently read it.
  const r2 = await ensureHeadset({
    script: FAKE_BT, rounds: 1, each: 3,
    values: {},
    env: { ...childEnv({}), DUCK_BT_MAC: '', DUCK_HOST: '' },
  })
  assert.match(r2.out, /MAC from env=<unset>/, r2.out)
  assert.equal(r.ok, true)
})

// ---- the rule, kept honest mechanically --------------------------------------------------

function shellFiles() {
  const out = []
  for (const dir of ['scripts', path.join('src', 'transport')]) {
    const abs = path.join(REPO, dir)
    let names = []
    try { names = readdirSync(abs) } catch { continue }
    for (const n of names) if (n.endsWith('.sh')) out.push(path.join(abs, n))
  }
  return out
}

/** Variables a script reads: $DUCK_X and ${DUCK_X...}. */
function readNames(src) {
  const found = new Set()
  for (const m of src.matchAll(/\$\{?(DUCK[A-Z0-9_]*)/g)) found.add(m[1])
  return [...found]
}

/** Variables a script sets itself (assignments, including `export`d and `local`). */
function writtenNames(src) {
  const found = new Set()
  for (const m of src.matchAll(/(?:^|\s|;)(?:export\s+|local\s+)?(DUCK[A-Z0-9_]*)=(?!~)/g)) found.add(m[1])
  for (const m of src.matchAll(/\bread\s+(?:-\w+\s+)*(DUCK[A-Z0-9_]*)\b/g)) found.add(m[1])
  return [...found]
}

/** Names childEnv() is known to supply, read out of its source. */
function suppliedNames() {
  const src = readFileSync(path.join(REPO, 'src', 'transport', 'childEnv.js'), 'utf8')
  const found = new Set()
  for (const m of src.matchAll(/set\('(DUCK[A-Z0-9_]*)'/g)) found.add(m[1])
  for (const m of src.matchAll(/env\.(DUCK[A-Z0-9_]*)\s*=/g)) found.add(m[1])
  return found
}

test('every variable a shipped shell script reads is one we actually hand it', () => {
  const files = shellFiles()
  assert.ok(files.length >= 4, `expected the shell helpers to be present, found ${files.length}`)
  const supplied = suppliedNames()
  assert.ok(supplied.size >= 8, `childEnv.js should be the one mapping, found ${supplied.size} names`)

  // Variables an operator sets in their own shell and that config deliberately does not own.
  // Adding a name here is a decision, not a workaround: it says "no config key feeds this, and
  // that is intentional", so the alternative -- letting scripts read anything -- stays closed.
  // DUCK_SSH_KEY: no key, because a key file is an auth choice, not a duck setting; duckssh.sh
  // falls back to the ssh defaults when it is empty.
  const OPERATOR_ONLY = new Set(['DUCK_SSH_KEY'])

  const written = new Set()
  const holes = []
  const bodies = new Map()
  for (const f of files) bodies.set(path.basename(f), readFileSync(f, 'utf8'))
  for (const [, body] of bodies) for (const n of writtenNames(body)) written.add(n)

  for (const [name, body] of bodies) {
    for (const n of readNames(body)) {
      if (supplied.has(n) || written.has(n) || OPERATOR_ONLY.has(n)) continue
      holes.push(`${name} reads $${n}, which nothing supplies (add it to src/transport/childEnv.js or stop reading it)`)
    }
  }
  assert.deepEqual(holes, [], holes.join('\n'))
})

test('childEnv supplies nothing that no script or worker reads', () => {
  // The other direction. A mapping nobody consumes is how an obsolete variable stays
  // "required" in the documentation forever: when a script stops reading DUCK_FOO, this test
  // asks for the line in childEnv.js to go with it.
  const consumers = []
  for (const f of shellFiles()) consumers.push([path.basename(f), readFileSync(f, 'utf8')])
  for (const dir of ['src', 'tools', 'latency', 'test']) {
    const walk = (d) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name)
        if (e.isDirectory()) walk(p)
        else if (/\.(js|mjs)$/.test(e.name)) consumers.push([p, readFileSync(p, 'utf8')])
      }
    }
    try { walk(path.join(REPO, dir)) } catch { /* absent */ }
  }
  const unused = []
  for (const name of suppliedNames()) {
    const re = new RegExp(`\\$\\{?${name}\\b|process\\.env\\.${name}\\b|['"]${name}['"]`)
    const used = consumers.some(([f, body]) => re.test(body) && !f.endsWith('childEnv.js'))
    if (!used) unused.push(name)
  }
  assert.deepEqual(unused, [], 'nothing reads these; drop them from childEnv.js')
})
