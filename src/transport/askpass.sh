#!/bin/sh
# SSH_ASKPASS helper: prints the board password, which comes from the environment
# (DUCK_SUDO_PASSWORD — normally set from duck-ai/.env, which is gitignored).
#
# The file this replaces lived in a scripts/ directory and its entire contents were the
# plaintext password, mode 600, with a comment telling the reader not to commit it. A secret
# stored as a filename is one `git add -A` away from being public, and a password that has
# been pushed has to be *changed*, not deleted. Reading it from the environment is what lets
# this helper live in the repository at all: there is nothing here to leak.
#
# Why a helper at all: sshpass is not installed on this machine, so SSH_ASKPASS is the only
# way to answer a password prompt non-interactively. And it must be exec'd from a native
# filesystem — see the note about Windows-mapped directories in duckssh.sh.
[ -n "${DUCK_SUDO_PASSWORD:-}" ] || {
  echo "askpass.sh: DUCK_SUDO_PASSWORD is unset, so there is no password to print" >&2
  echo "askpass.sh: put it in duck-ai/.env (gitignored) or set DUCK_ASKPASS to your own helper" >&2
  exit 1
}
printf '%s\n' "$DUCK_SUDO_PASSWORD"
