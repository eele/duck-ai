/**
 * Transport shim tests. No connection is made: `probe` only prints what would be
 * dialled, and `bash -n` proves the shim parses. This matters because the shim is
 * the only place allowed to touch SSH options, and a typo there would silently
 * disable control-master reuse (0.15-0.35s per command, optimization A3).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import os from 'node:os'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const TRANSPORT = path.join(HERE, '..', 'src', 'transport')
const SHIM = path.join(TRANSPORT, 'ssh.sh')
const LIB = path.join(TRANSPORT, 'duckssh.sh')
// The library is no longer found by searching: it sits next to the shim, so there is exactly
// one path it can be at and these tests can name it. What used to be here resolved a
// "package root" two directories above the repo and probed two layouts, because the library
// lived in the other checkout.
const BOARD_ENV = { DUCK_HOST: '192.0.2.7', DUCK_USER: 'ducktester', DUCK_SSH_PORT: '22' }

test('shim exists and parses', () => {
  assert.ok(fs.existsSync(SHIM), SHIM)
  execFileSync('bash', ['-n', SHIM], { stdio: 'pipe' })
})

test('the shim refuses to run when its library is missing', () => {
  // Copy the shim somewhere without duckssh.sh next to it. The old behaviour was to search
  // until something turned up, which meant a broken checkout silently used *another* checkout's
  // library -- and the difference between two ducks is not something you want to discover from
  // a command that worked.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duck-transport-'))
  try {
    fs.copyFileSync(SHIM, path.join(dir, 'ssh.sh'))
    assert.throws(() =>
      execFileSync('bash', [path.join(dir, 'ssh.sh'), 'probe'], {
        stdio: 'pipe',
        env: { ...process.env, ...BOARD_ENV },
      }),
    )
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('the library refuses to run without a board address, and says what is missing', () => {
  // This is the price of taking the hardcoded host out of the file: the failure has to be loud
  // and name the variable, or the operator hunts for an empty config key in the wrong repo.
  const env = { ...process.env }
  for (const k of ['DUCK_HOST', 'DUCK_USER', 'DUCK_SSH_PORT']) delete env[k]
  let err = ''
  try {
    execFileSync('bash', ['-c', `source '${LIB}'`], { stdio: 'pipe', env })
  } catch (e) {
    err = String(e.stderr || '') + String(e.stdout || '')
  }
  assert.match(err, /DUCK_HOST/, 'must name the variable that is missing: ' + err.slice(0, 200))
  assert.match(err, /DUCK_USER/)
})

test('the missing-address message survives a caller that runs under set -u', () => {
  // Real bug, found the way these are always found: scripts/bt_ensure.sh has `set -u`, and
  // duckssh.sh's check expanded a bare $DUCK_HOST inside its own "is it empty?" test. Under
  // nounset that is a fatal shell error, so the file that exists to tell the operator what is
  // missing died printing `DUCK_HOST: unbound variable` -- same symptom, no advice, and it only
  // happened for callers with the option on, which is exactly the set of callers nobody tests.
  const env = { ...process.env }
  for (const k of ['DUCK_HOST', 'DUCK_USER']) delete env[k]
  let err = ''
  let code = 0
  try {
    execFileSync('bash', ['-c', `set -u; source '${LIB}'`], { stdio: 'pipe', env })
  } catch (e) {
    err = String(e.stderr || '') + String(e.stdout || '')
    code = e.status ?? 1
  }
  assert.doesNotMatch(err, /unbound variable/, 'the shell must not beat the advice to the punch: ' + err.slice(0, 200))
  assert.match(err, /duckssh\.sh: unset:.*DUCK_HOST/)
  assert.notEqual(code, 0)
})

test('a script reports its own missing input, not the transport library\'s', () => {
  // Both bt_ensure.sh and duckssh.sh can complain about a missing environment variable, and the
  // useful complaint is the one naming the thing this script needs. Ordering is the whole test:
  // the MAC check has to run before the transport library is sourced.
  const env = { ...process.env }
  delete env.DUCK_BT_MAC
  delete env.MAC
  let out = ''
  try {
    out = execFileSync('bash', [path.join(TRANSPORT, '..', '..', 'scripts', 'bt_ensure.sh')], {
      stdio: 'pipe',
      env,
    }).toString()
  } catch (e) {
    out = String(e.stdout || '') + String(e.stderr || '')
  }
  assert.match(out, /bt_ensure\.sh: no headset MAC address/, out.slice(0, 200))
  assert.match(out, /DUCK_BT_MAC/)
})

test('the askpass helper carries no password', () => {
  // The archived copy of this file WAS the password. That is the whole reason the helper is
  // written from the environment now, and it is worth a test because the regression is
  // attractive: "just hardcode it, it only fails when the env is empty".
  const helper = fs.readFileSync(path.join(TRANSPORT, 'askpass.sh'), 'utf8')
  assert.match(helper, /DUCK_SUDO_PASSWORD/)
  assert.doesNotMatch(helper, /echo '[^']{4,}'/, 'a literal password in the helper is a committed password')
  // and it fails rather than printing an empty line, which ssh would accept as a wrong
  // password and burn three attempts on
  let code = 0
  const env = { ...process.env }
  delete env.DUCK_SUDO_PASSWORD
  try {
    execFileSync('sh', [path.join(TRANSPORT, 'askpass.sh')], { stdio: 'pipe', env })
  } catch (e) {
    code = e.status ?? 1
  }
  assert.notEqual(code, 0, 'unset password must exit non-zero, not print ""')
})

test('probe reports host, mux state and the added options', () => {
  const out = execFileSync('bash', [SHIM, 'probe'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...BOARD_ENV, DUCK_SSH_MUX: '1', DUCK_CONNECT_TIMEOUT: '5' },
    encoding: 'utf8',
  })
  assert.match(out, /^host=/m)
  assert.match(out, /^host=ducktester@192\.0\.2\.7:22$/m, 'the address must come from the environment')
  assert.match(out, /^mux=on$/m)
  assert.match(out, /ControlMaster=auto/, 'control-master reuse is the whole point of the shim')
  assert.match(out, /ControlPersist=/)
  assert.match(out, /ServerAliveInterval=15/)
  assert.match(out, /ConnectTimeout=5/, 'a dead board must fail fast (A15)')
})

test('mux can be switched off and the timeout is configurable', () => {
  const out = execFileSync('bash', [SHIM, 'probe'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...BOARD_ENV, DUCK_SSH_MUX: '0', DUCK_CONNECT_TIMEOUT: '9' },
    encoding: 'utf8',
  })
  assert.match(out, /^mux=off$/m)
  assert.doesNotMatch(out, /ControlMaster=/)
  assert.match(out, /ConnectTimeout=9/)
})

test('unknown subcommands fail instead of running nothing', () => {
  assert.throws(() =>
    execFileSync('bash', [SHIM, 'bogus'], {
      stdio: 'pipe',
      env: { ...process.env, ...BOARD_ENV },
    }),
  )
})

test('duckssh.sh stays the single source of SSH truth', () => {
  const lib = fs.readFileSync(LIB, 'utf8')
  // The shim must not reimplement askpass or scp handling; it sources the lib.
  const shim = fs.readFileSync(SHIM, 'utf8')
  assert.match(shim, /source "\$DUCKSSH_LIB"/)
  assert.doesNotMatch(shim, /sshpass/, 'SSH_ASKPASS is the working mechanism here, sshpass is not installed')
  assert.match(lib, /duckbin/, 'binary path must stay in the lib so binary payloads survive')
  // No installation facts: an address, a login name or a password in this file means the
  // repository describes one person's duck instead of describing the protocol.
  assert.doesNotMatch(lib, /radxa|byte\.art/i, 'a hostname is an installation fact')
  assert.match(lib, /DUCK_ASKPASS|SSH_ASKPASS/)
  // And nothing in the transport layer may go looking for the library outside this directory.
  // The assertion is the negative of the old one: there used to be an ordered probe of two
  // candidate layouts, whose failure mode was silent -- commands kept working against whichever
  // copy was found, until the day the found copy was deleted. A search cannot be pinned down;
  // the absence of a search can.
  assert.doesNotMatch(shim, /speak[\/]scripts[\/]duckssh\.sh/, 'no probing for the library')
  assert.doesNotMatch(shim, /DUCK_PKG_DIR/, 'no package-root environment variable in the transport layer')
})
