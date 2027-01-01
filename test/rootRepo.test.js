import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Guard for the repository at the duck root.
 *
 * The root directory is above both other repositories: `duck-ai/` is the publishable half,
 * `duck-archive/` is the half that must never get a URL. The file that states the rules for
 * both -- `AGENTS.md`, including the rule that artifacts must not be lost -- sat between them
 * tracked by nothing, which is the same failure as a backup script that is itself the one file
 * with no backup. It became a git repo on 2026-12-31 for that reason, and the same two
 * properties as the archive: no remote, and it tracks exactly the rulebook.
 *
 * "Exactly the rulebook" is the assertion doing real work here. The root directory also
 * contains two repositories, so `git add -A` at the root does not fail -- it records *gitlinks*
 * (mode 160000), which look like submodules in the history, are not configured as submodules,
 * and make `git status` at the root stop reporting the state of the two real repositories. The
 * root's `.git/info/exclude` names both subdirectories so the mistake is impossible, and this
 * file checks that the exclusion is still there -- local-only config, deliberately not a
 * tracked `.gitignore`, so this repo says what it tracks instead of what it hides.
 *
 * The repo is optional by design: `duck-ai` may be cloned somewhere with nothing beside it.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..')
const present = fs.existsSync(path.join(ROOT, '.git'))

function git(...args) {
  return spawnSync('git', args, { cwd: ROOT, encoding: 'utf-8' })
}

const skip = present ? false : 'no git repository at the duck root (duck-ai cloned standalone)'

test('the root repository has no remote', { skip }, () => {
  const remotes = git('remote', '-v')
  assert.equal(remotes.status, 0, remotes.stderr)
  assert.equal(remotes.stdout.trim(), '', 'the rulebook is the map to a board that exists; publishing it is a decision, not a backup')
  // `git remote -v` shows configured fetch/push remotes; a bare url key does not appear there.
  const cfg = git('config', '--local', '--get-regexp', 'remote\\..*|.*url|.*push.*')
  assert.equal(cfg.stdout.trim(), '', `remote-ish keys in local config, found: ${cfg.stdout}`)
})

test('the root repository tracks the rulebook and nothing else', { skip }, () => {
  const tracked = git('ls-files').stdout.trim().split('\n').filter(Boolean).sort()
  assert.deepEqual(tracked, ['AGENTS.md'], 'the root repo is the rulebook; anything else belongs in duck-ai/ or duck-archive/ -- and a new file here is a deliberate act, so change this list out loud')
})

test('the root repository does not record the two sub-repositories as gitlinks', { skip }, () => {
  // Mode 160000 is a submodule entry. Without a .gitmodules beside it, it is a broken one:
  // `git clone` gets empty directories and `git status` at the root goes blind to both repos.
  const entries = git('ls-files', '-s').stdout.split('\n').filter(Boolean).filter((l) => l.startsWith('160000'))
  assert.deepEqual(entries, [], 'a gitlink here is a submodule nobody configured; the two directories are repositories in their own right')
  const modules = fs.existsSync(path.join(ROOT, '.gitmodules'))
  assert.equal(modules, false, 'no submodule configuration at the root')
})

test('the sub-repositories are excluded locally, so git add -A at the root cannot reach them', { skip }, () => {
  const exclude = path.join(ROOT, '.git', 'info', 'exclude')
  const text = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf-8') : ''
  for (const dir of ['duck-ai/', 'duck-archive/']) {
    const uncommented = text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
    assert.ok(uncommented.includes(`/${dir}`), `${dir} must be listed in .git/info/exclude: untracked-but-excluded is a decision, untracked-and-unguarded is an accident one 'git add -A' away`)
  }
  assert.equal(fs.existsSync(path.join(ROOT, '.gitignore')), false, 'the root states what it tracks (see the test above), not what it hides')
})

test('the root repository commits as the same author as the other two', { skip }, () => {
  const head = git('log', '-1', '--format=%an <%ae>')
  assert.equal(head.status, 0, head.stderr)
  assert.equal(head.stdout.trim(), 'eele <eselectron@163.com>', 'one history should read as one author')
})

test('the rulebook is committed, not sitting in a dirty working tree', { skip }, () => {
  // The archive repo asserts the same thing, and for the same reason: AGENTS.md is a record,
  // and a rule change that lives only in the working tree is a rule the next reader will not
  // find. Editing AGENTS.md and not committing it is the mistake this test exists to catch.
  const dirty = git('status', '--porcelain').stdout.trim().split('\n').filter(Boolean)
  assert.deepEqual(dirty, [], 'AGENTS.md changed but not committed: see AGENTS.md §0.2 rule 1, which is about the archive and now about this repo too')
})
