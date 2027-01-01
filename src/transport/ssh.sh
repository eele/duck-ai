#!/usr/bin/env bash
# Thin transport shim: the real logic is in ./duckssh.sh (same directory), and this file only
# *appends* control-master + keepalive options to _DUCK_SSH_OPTS.
#
# Why a shim at all: duckssh.sh already solves the things that repeatedly bit us by hand --
# askpass must live on native FS (never on a /c mount), scp prints only a Warning line on
# success (grep would make `set -e` scripts die silently), and duckssh() runs `tr -d '\r'` +
# `2>&1` which is fatal for binary streams. Binary goes through duckbin(), always.
#
# It used to be found outside this repository, and ssh.sh probed two possible locations for
# it. That is gone: the library is in this directory, so there is one place it can be and a
# missing file is a broken checkout, not a search-path problem.
#
# Usage (called by src/transport/pool.js, usable by hand):
#   bash ssh.sh probe                     # print resolved host + mux state
#   bash ssh.sh exec '<remote command>'   # text command (stdout normalized)
#   bash ssh.sh bin  '<remote command>'   # raw bytes on stdout, stderr untouched
#   bash ssh.sh put  <local-file>         # push to board /tmp
#   bash ssh.sh get  <name> <local-file>  # pull from board /tmp
#   bash ssh.sh ctl                       # ensure the multiplexed master exists
set -euo pipefail

# --- locate the transport library -----------------------------------------------------
DUCKSSH_LIB="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/duckssh.sh"
if [ ! -r "$DUCKSSH_LIB" ]; then
  echo "ssh.sh: cannot read $DUCKSSH_LIB -- the transport library belongs in src/transport/ next to this file" >&2
  exit 3
fi

# shellcheck disable=SC1090
source "$DUCKSSH_LIB"

# --- performance overrides (plan §10) ----------------------------------------
# ConnectTimeout 15 -> 5: a dead board must fail fast so the caller can degrade
# to an honest "I cannot hear you" instead of hanging (optimization A15).
_DUCK_PERF_OPTS="-o ConnectTimeout=${DUCK_CONNECT_TIMEOUT:-5} -o ServerAliveInterval=15 -o ServerAliveCountMax=3"
if [ "${DUCK_SSH_MUX:-1}" = "1" ]; then
  # Reusing one TCP+auth connection across a conversation turn is worth
  # 0.15-0.35s per command; a turn issues 3-6 of them (optimization A3).
  _DUCK_PERF_OPTS="$_DUCK_PERF_OPTS -o ControlMaster=auto -o ControlPersist=${DUCK_CM_TTL:-600} -o ControlPath=${TMPDIR:-/tmp}/duck-ai-cm-%r@%h:%p"
fi
_DUCK_SSH_OPTS="$_DUCK_SSH_OPTS $_DUCK_PERF_OPTS"
# scp takes the same -o options as ssh (only the port flag differs, -P vs -p).
# It matters: a pushed wav on its own fresh connection costs a full auth handshake
# (~1.0s measured), which is one of the four round trips the board player exists to
# remove. Sharing the master makes the push cost the bytes, not the login.
_DUCK_SCP_OPTS="$_DUCK_SCP_OPTS $_DUCK_PERF_OPTS"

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
    # Two traps, both hit for real:
    #   - `ssh -O check | tail -1` under set -e + pipefail aborts the script when no
    #     master exists yet, which is precisely the case that must establish one.
    #   - a bare `ssh -fN` cannot authenticate: this whole package logs in with an
    #     askpass helper, and without that wrapper the master silently never forms
    #     (0.28s later: mux=unavailable) while every command still works, just cold.
    mux_alive() { ssh $_DUCK_SSH_OPTS -O check "$DUCK_USER@$DUCK_HOST" >/dev/null 2>&1; }
    if mux_alive; then
      echo "mux=alive"
    else
      SSH_ASKPASS="$DUCK_ASKPASS" SSH_ASKPASS_REQUIRE=force setsid -w \
        ssh $_DUCK_SSH_OPTS -fN "$DUCK_USER@$DUCK_HOST" >/dev/null 2>&1 || true
      if mux_alive; then echo "mux=established"; else echo "mux=unavailable"; fi
    fi
    ;;
  exec) duckssh "$1" ;;
  bin)  duckbin "$1" ;;
  put)  duckscp "$1" ;;
  get)  duckget "$1" "$2" ;;
  *) echo "ssh.sh: unknown subcommand '$cmd'" >&2; exit 2 ;;
esac
