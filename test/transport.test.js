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

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SHIM = path.join(HERE, '..', 'src', 'transport', 'ssh.sh')
// The shim resolves the duck package root as three levels up from itself; in this
// checkout that is C:/Users/ele/Tea/home/duck, where speak/scripts/duckssh.sh lives.
// The package scripts (speak/, asr/) moved under duck-archive/ on 2026-12-30; duck-ai/ and
// AGENTS.md stayed. src/transport/ssh.sh probes both layouts, and this has to resolve the
// same way, or the test reads a file the shim would never source.
const PKG_ROOT = ['duck-archive', '']
  .map((sub) => path.resolve(HERE, '..', '..', sub))
  .find((r) => fs.existsSync(path.join(r, 'speak', 'scripts', 'duckssh.sh')))
  || path.resolve(HERE, '..', '..', 'duck-archive')

test('shim exists and parses', () => {
  assert.ok(fs.existsSync(SHIM), SHIM)
  execFileSync('bash', ['-n', SHIM], { stdio: 'pipe' })
})

test('shim refuses to run when the duck library is missing', () => {
  assert.throws(() =>
    execFileSync('bash', [SHIM, 'probe'], {
      stdio: 'pipe',
      env: { ...process.env, DUCK_PKG_DIR: '/nonexistent-duck-root' },
    }),
  )
})

test('probe reports host, mux state and the added options', () => {
  const out = execFileSync('bash', [SHIM, 'probe'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, DUCK_PKG_DIR: PKG_ROOT, DUCK_SSH_MUX: '1', DUCK_CONNECT_TIMEOUT: '5' },
    encoding: 'utf8',
  })
  assert.match(out, /^host=/m)
  assert.match(out, /^mux=on$/m)
  assert.match(out, /ControlMaster=auto/, 'control-master reuse is the whole point of the shim')
  assert.match(out, /ControlPersist=/)
  assert.match(out, /ServerAliveInterval=15/)
  assert.match(out, /ConnectTimeout=5/, 'a dead board must fail fast (A15)')
})

test('mux can be switched off and the timeout is configurable', () => {
  const out = execFileSync('bash', [SHIM, 'probe'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, DUCK_PKG_DIR: PKG_ROOT, DUCK_SSH_MUX: '0', DUCK_CONNECT_TIMEOUT: '9' },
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
      env: { ...process.env, DUCK_PKG_DIR: PKG_ROOT },
    }),
  )
})

test('duckssh.sh stays the single source of SSH truth', () => {
  const lib = fs.readFileSync(path.join(PKG_ROOT, 'speak', 'scripts', 'duckssh.sh'), 'utf8')
  // The shim must not reimplement askpass or scp handling; it sources the lib.
  const shim = fs.readFileSync(SHIM, 'utf8')
  assert.match(shim, /source "\$DUCKSSH_LIB"/)
  assert.doesNotMatch(shim, /sshpass/, 'SSH_ASKPASS is the working mechanism here, sshpass is not installed')
  assert.match(lib, /duckbin/, 'binary path must stay in the lib so binary payloads survive')
  // The moved layout is tried first; flip the two lines and every board command would still
  // "work" until someone deletes the old copy, then exit 3 on a machine that looks configured.
  const probe = shim.indexOf('/duck-archive/speak/scripts/duckssh.sh')
  const legacy = shim.indexOf('"$DUCK_PKG_DIR/speak/scripts/duckssh.sh"')
  assert.ok(probe >= 0 && legacy >= 0 && probe < legacy, 'duck-archive layout must win over the pre-move one')
})
