// The rule this file enforces: a credential never enters this repository -- not in a source
// file, not in .env.example, not in a comment.
//
// It is a test rather than a line in a README because the temptation is situational: the next
// person who needs root on the board writes `echo password | sudo` because it works, and the
// file is pushed an hour later with nobody reading a document first. A credential that has been
// pushed is not a credential you can delete, it is a credential you have to change -- the
// history keeps it. So the check has to run before the commit, on every run of `npm test`.
//
// Where the values live instead: `env/duck.env` one directory above this repo (outside git,
// chmod 600) and the askpass program SSH is fed. src/config.js reads the first automatically.
//
// Both checks below degrade to a skip when the machine has nothing to compare against, so a
// clone on a fresh machine still passes for the right reason rather than a wrong one.

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseDotenv } from '../src/config.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..')

/** Files git knows about. Empty means "not a checkout", which skips the scan instead of lying. */
function trackedFiles() {
  try {
    return execFileSync('git', ['ls-files'], { cwd: REPO, encoding: 'utf8' })
      .split('\n').map((s) => s.trim()).filter(Boolean)
  } catch {
    return []
  }
}

// This file quotes the shapes it forbids (an example of the mistake is how you explain the
// rule), so it is excluded from its own text scan. Everything else in the repository is read.
const SELF = 'test/secrets.test.js'

/**
 * The real credential, read from where it is allowed to live. Three sources, all outside the
 * repository: the process environment, and the two paths the env file above the repo names. The
 * file is parsed rather than imported as config because a broken config module must not be able
 * to make this check quietly disappear.
 */
function realSecrets() {
  const out = []
  const above = existsSync(join(REPO, '..', 'env', 'duck.env'))
    ? parseDotenv(readFileSync(join(REPO, '..', 'env', 'duck.env'), 'utf8')) : {}
  const pick = (k) => String(process.env[k] ?? above[k] ?? '').trim()
  const envPass = pick('DUCK_SUDO_PASSWORD') || pick('DUCK_SSH_PASSWORD')
  if (envPass) out.push({ label: 'DUCK_SUDO_PASSWORD', value: envPass })
  const askpass = [pick('DUCK_ASKPASS'), pick('DUCK_PKG_DIR') && join(pick('DUCK_PKG_DIR'), 'speak', 'scripts', 'askpass.sh')]
    .filter(Boolean).find((p) => existsSync(p))
  if (askpass) {
    try {
      // run it rather than parse it: it is a program, and the way it produces the value is its
      // business, not this test's
      const v = execFileSync('bash', [askpass], { encoding: 'utf8' }).trim()
      if (v) out.push({ label: 'askpass', value: v })
    } catch { /* unreadable askpass is not a leak */ }
  }
  return out
}

test('no credential from this installation appears in a tracked file', (t) => {
  const files = trackedFiles()
  if (!files.length) return t.skip('not a git checkout: nothing to scan')
  const secrets = realSecrets()
  if (!secrets.length) return t.skip('no DUCK_SUDO_PASSWORD and no askpass program: nothing to compare against')

  const hits = []
  for (const f of files) {
    if (f === SELF) continue
    let body
    try { body = readFileSync(join(REPO, f), 'utf8') } catch { continue }
    for (const s of secrets) {
      const at = body.indexOf(s.value)
      if (at >= 0) hits.push(`${f}:${body.slice(0, at).split('\n').length} contains the ${s.label} value`)
    }
  }
  assert.deepEqual(hits, [], 'move the value to env/duck.env (above the repo) and read it from config')
})

test('nothing types a password into sudo from a tracked file', (t) => {
  const files = trackedFiles()
  if (!files.length) return t.skip('not a git checkout: nothing to scan')
  // The shape of the mistake, independent of the value: a literal token piped straight into
  // sudo. src/camera/capture.js pipes base64 through `base64 -d`, which is not this shape.
  const TYPED = /echo\s+['"]?[^\s'"]{3,}['"]?\s*\|\s*sudo\b/
  const hits = []
  for (const f of files) {
    if (f === SELF) continue // it quotes the shape below, which is what a forbidden shape looks like
    let body
    try { body = readFileSync(join(REPO, f), 'utf8') } catch { continue }
    body.split('\n').forEach((line, i) => {
      if (TYPED.test(line)) hits.push(`${f}:${i + 1}: ${line.trim().slice(0, 80)}`)
    })
  }
  assert.deepEqual(hits, [], 'a typed password in a pushed file is a password that must be rotated')
})

test('.env.example carries keys and defaults, never real values', () => {
  const p = join(REPO, '.env.example')
  const body = readFileSync(p, 'utf8')
  // the generator writes these from the schema, where the defaults are empty on purpose; a
  // filled-in line here means someone pasted their board into the template
  for (const key of ['DUCK_SSH_PASSWORD', 'DUCK_SUDO_PASSWORD', 'DUCK_LLM_KEY']) {
    const line = body.split('\n').find((l) => l.replace(/^#\s*/, '').startsWith(`${key}=`))
    if (!line) continue
    const value = line.replace(/^#\s*/, '').slice(key.length + 1).trim()
    // EMPTY is not a key: it is a sentinel this client needs because an absent apiKey is
    // rejected as a configuration error. Any other content on that line is a real key.
    if (key === 'DUCK_LLM_KEY' && value.split(/\s/)[0] === 'EMPTY') continue
    assert.ok(!value || value === '(required)', `${key} in .env.example must stay empty, found "${value}"`)
  }
})

test('installation facts -- addresses, hostnames, credentials -- are not in tracked files', (t) => {
  const files = trackedFiles()
  if (!files.length) return t.skip('not a git checkout: nothing to scan')
  // The rule is broader than passwords: the tunnel hostname is reachable from the internet and
  // the LAN addresses say which machine on the owner's network to attack once something else is
  // breached. None of it makes the code work better, so none of it belongs here. Tests use
  // RFC 5737 documentation addresses (192.0.2.0/24), which are reserved to be nobody's.
  const BANNED = [
    [/\b192\.168\.[0-9]+\.[0-9]+\b/, 'a LAN address'],
    [/\b\w+\.byte\.art\b/, 'a hostname of this installation'],
    [/\b10\.[0-9]+\.[0-9]+\.[0-9]+\b/, 'a private address'],
  ]
  const hits = []
  for (const f of files) {
    if (f === SELF) continue
    let body
    try { body = readFileSync(join(REPO, f), 'utf8') } catch { continue }
    body.split('\n').forEach((line, i) => {
      for (const [re, what] of BANNED) {
        if (re.test(line)) hits.push(`${f}:${i + 1}: ${what} -- ${line.trim().slice(0, 70)}`)
      }
    })
  }
  assert.deepEqual(hits, [], 'put it in duck-ai/.env (gitignored) or DUCK_ENV_FILE, and read it from config')
})

test('a real device address is not in the repository either', () => {
  // A MAC is not a secret in the way a password is, and that is exactly why it ends up in
  // fixtures: "what could anyone do with it". Two answers. (1) It identifies one person's
  // hardware, so a repository that is supposed to describe the protocol stops describing the
  // protocol -- which is the reason bt_ensure.sh's hardcoded address moved to DUCK_BT_MAC.
  // (2) It is a stable identifier for cross-device tracking. Either way it buys the code
  // nothing, so tests use locally-administered addresses (first octet & 0x02), which no
  // manufacturer ever assigned: 02:11:22:33:44:55 reads as fake because it IS fake.
  //
  // The negative lookarounds keep DTLS fingerprints out of this: those are colon-separated
  // hex too, 32 octets of them, and test/fixtures/mediad-offer.sdp needs to stay real-ish.
  const MAC = /(?<![0-9A-Fa-f::])([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}(?![0-9A-Fa-f:])/g
  const files = trackedFiles()
  if (!files.length) return this?.skip?.()
  const hits = []
  for (const f of files) {
    if (f === SELF) continue
    let body
    try { body = readFileSync(join(REPO, f), 'utf8') } catch { continue }
    body.split('\n').forEach((line, i) => {
      for (const m of line.matchAll(MAC)) {
        const first = parseInt(m[0].slice(0, 2), 16)
        if ((first & 0x02) === 0) hits.push(`${f}:${i + 1}: a hardware address -- ${m[0]} (use 02:...)`)
      }
    })
  }
  assert.deepEqual(hits, [], 'a MAC that some hardware actually owns does not belong in a pushed repo')
})

test('the board login name is not defaulted into the code either', () => {
  // On this board the login name and the sudo password are the same string, so a default here
  // would smuggle the secret back in through a field that looks like a username.
  const cfg = readFileSync(join(REPO, 'src', 'config.js'), 'utf8')
  const line = cfg.split('\n').find((l) => l.includes("'board.user'"))
  assert.ok(line, 'board.user must exist in the schema')
  assert.match(line, /def: ''/, 'board.user has no default: set DUCK_USER in env/duck.env')
})
