import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Guard for the sibling archive repo.
 *
 * `duck-archive/` (formerly `archive/`, formerly the duck root) holds the non-code payload:
 * the ASR/TTS pipelines, the model and dataset downloads, the ops-log, and `env/duck.env` --
 * board passwords included. It became a git repo on 2026-12-30 with two properties that are
 * the whole reason committing passwords is acceptable: it has no remote, and it excludes
 * nothing. Both properties degrade silently. A `git remote add` for "a quick backup" turns 2.5
 * GB of credentials into a leak, and one `.gitignore` anywhere in the tree starts hiding files
 * from a repo whose purpose is to forget nothing -- and in a repo with no CI, nothing else
 * would ever notice. So the checks live here, where `node --test` already runs.
 *
 * The repo is optional by design: duck-ai is the publishable half and may legitimately be
 * cloned somewhere with no archive beside it.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url))
const ARCHIVE = path.resolve(HERE, '..', '..', 'duck-archive')
const AGENTS = path.resolve(HERE, '..', '..', 'AGENTS.md')
const present = fs.existsSync(path.join(ARCHIVE, '.git'))

function git(...args) {
  return spawnSync('git', args, { cwd: ARCHIVE, encoding: 'utf-8' })
}

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '.git' || e.name === 'node_modules') continue
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else out.push(p)
  }
  return out
}

test('the archive repo has no remote: committing passwords is only safe while it is local', { skip: !present && 'duck-archive/ not beside duck-ai' }, () => {
  const remotes = git('remote', '-v')
  assert.equal(remotes.status, 0, remotes.stderr)
  assert.equal(remotes.stdout.trim(), '', 'a URL here turns 2.5 GB of board passwords, askpass and MACs into a leak; see AGENTS.md §0.2 rule 2')

  // `git config` can also smuggle a push target in without a named remote.
  const cfg = git('config', '--local', '--get-regexp', '(remote\\.|url\\.|push)')
  assert.equal(cfg.stdout.trim(), '', `no remote/push/url keys allowed in local config, found: ${cfg.stdout}`)
})

test('the archive repo ignores nothing, on purpose', { skip: !present && 'duck-archive/ not beside duck-ai' }, () => {
  const ignore = walk(ARCHIVE).filter((p) => /(^|[\\/])\.git(ignore|info)$/.test(p))
  assert.deepEqual(ignore, [], 'this repo is the record of everything that is not code; an ignored file here is an artifact nobody will find again')
  assert.equal(git('config', '--local', 'core.excludesFile').stdout.trim(), '', 'no global excludes file may be pointed at this repo either')
})

test('the archive repo is committed with duck-ai identity and the host-mount git settings', { skip: !present && 'duck-archive/ not beside duck-ai' }, () => {
  const head = git('log', '-1', '--format=%an <%ae>')
  assert.equal(head.status, 0, 'HEAD must exist: an uncommitted 2.5 GB tree is not a record')
  assert.equal(head.stdout.trim(), 'eele <eselectron@163.com>', 'same identity as duck-ai, so one history reads as one author')

  // These three are written against virtiofs, not taste. core.fsync=none because the mount
  // refuses fsync: the first `git add` here wrote 2.2 GB and then died at
  // `fsync error on .git/objects/pack/tmp_pack_*: Operation not permitted`, leaving an empty
  // index -- a failure that looks like "nothing was committed".
  assert.equal(git('config', '--local', 'core.fsync').stdout.trim(), 'none')
  assert.equal(git('config', '--local', 'core.fileMode').stdout.trim(), 'false')
  assert.equal(git('config', '--local', 'core.compression').stdout.trim(), '0')
  assert.equal(git('config', '--local', '--get-regexp', 'core.fsyncObjectFiles').stdout.trim(), '', 'deprecated key: it prints a warning on every git command')
})

test('the archive repo is clean: every change in it is committed', { skip: !present && 'duck-archive/ not beside duck-ai' }, () => {
  const dirty = git('status', '--porcelain').stdout.trim().split('\n').filter(Boolean)
  assert.deepEqual(dirty, [], 'AGENTS.md §0.2 rule 1: a change here is not finished until it is committed')
})

test('AGENTS.md still states the archive rules that the checks above enforce', { skip: !present && 'duck-archive/ not beside duck-ai' }, () => {
  const md = fs.readFileSync(AGENTS, 'utf-8')
  assert.match(md, /永远不许配 remote/)
  assert.match(md, /不许加 `\.gitignore`/)
  assert.match(md, /有改动就必须 commit/)
  assert.ok(!/^\| `README\.md` \|/m.test(md) || fs.existsSync(path.resolve(HERE, '..', '..', 'README.md')),
    'the root README was merged into AGENTS.md §0; do not re-add a row for a file that is gone')
})
