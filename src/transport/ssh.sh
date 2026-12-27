#!/usr/bin/env bash
# Thin transport shim: reuse speak/scripts/duckssh.sh verbatim and only *append*
# control-master + keepalive options to _DUCK_SSH_OPTS.
#
# Why not reimplement: duckssh.sh already solves the three things that repeatedly
# bit us by hand -- askpass must live on native FS (never on a /c mount), scp
# prints only a Warning line on success (grep would make `set -e` scripts die
# silently), and duckssh() runs `tr -d '\r'` + `2>&1` which is fatal for binary
# streams. Binary goes through duckbin(), always.
#
# Usage (called by src/transport/pool.js, usable by hand):
#   bash ssh.sh probe                     # print resolved host + mux state
#   bash ssh.sh exec '<remote command>'   # text command (stdout normalized)
#   bash ssh.sh bin  '<remote command>'   # raw bytes on stdout, stderr untouched
#   bash ssh.sh put  <local-file>         # push to board /tmp
#   bash ssh.sh get  <name> <local-file>  # pull from board /tmp
#   bash ssh.sh ctl                       # ensure the multiplexed master exists
set -euo pipefail

# --- locate the duck package ------------------------------------------------
DUCK_PKG_DIR="${DUCK_PKG_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)}"
DUCKSSH_LIB="$DUCK_PKG_DIR/speak/scripts/duckssh.sh"
[ -r "$DUCKSSH_LIB" ] || { echo "ssh.sh: cannot read $DUCKSSH_LIB (set DUCK_PKG_DIR)" >&2; exit 3; }

# shellcheck disable=SC1090
source "$DUCKSSH_LIB"

# --- performance overrides (plan §10) ----------------------------------------
# ConnectTimeout 15 -> 5: a dead board must fail fast so the caller can degrade
# to an honest "I cannot hear you" instead of hanging (optimization A15).
_DUCK_SSH_OPTS="$_DUCK_SSH_OPTS -o ConnectTimeout=${DUCK_CONNECT_TIMEOUT:-5} -o ServerAliveInterval=15 -o ServerAliveCountMax=3"
if [ "${DUCK_SSH_MUX:-1}" = "1" ]; then
  # Reusing one TCP+auth connection across a conversation turn is worth
  # 0.15-0.35s per command; a turn issues 3-6 of them (optimization A3).
  _DUCK_SSH_OPTS="$_DUCK_SSH_OPTS -o ControlMaster=auto -o ControlPersist=${DUCK_CM_TTL:-600} -o ControlPath=${TMPDIR:-/tmp}/duck-ai-cm-%r@%h:%p"
fi

cmd="${1:-probe}"; shift || true
case "$cmd" in
  probe)
    # No command is run: this only reports what we would dial. Cheap and safe.
    echo "host=$DUCK_USER@$DUCK_HOST:$DUCK_SSH_PORT"
    echo "mux=$( [ "${DUCK_SSH_MUX:-1}" = "1" ] && echo on || echo off )"
    echo "opts=$_DUCK_SSH_OPTS"
    ;;
  ctl)
    # Open (or reuse) the shared master so later commands skip the handshake.
    ssh $_DUCK_SSH_OPTS -O forward-none "$DUCK_USER@$DUCK_HOST" 2>/dev/null || true
    ssh $_DUCK_SSH_OPTS -fN "$DUCK_USER@$DUCK_HOST" && echo "mux=established"
    ssh $_DUCK_SSH_OPTS -O check "$DUCK_USER@$DUCK_HOST" 2>&1 | tail -1
    ;;
  exec) duckssh "$1" ;;
  bin)  duckbin "$1" ;;
  put)  duckscp "$1" ;;
  get)  duckget "$1" "$2" ;;
  *) echo "ssh.sh: unknown subcommand '$cmd'" >&2; exit 2 ;;
esac
