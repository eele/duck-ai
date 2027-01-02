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
#   bash ssh.sh fwd  <local-sock> <remote-sock>  # forward a board Unix socket here, via the master (no process left)
#   bash ssh.sh unfwd <local-sock> <remote-sock>  # revoke that forward
#   bash ssh.sh tun  <local-sock> <remote-sock>   # same, as a foreground process, for when there is no master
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
  tun)
    # Fallback forward with no multiplexed master: a plain connection that stays in the
    # foreground until killed. Used by Board.tunnel() only when `fwd` is unavailable
    # (mux off, or no master could be made).
    #
    # ControlMaster=no on purpose: this process must never *become* the shared master. With
    # `auto` and no master present it would promote itself, and the tunnel's death would take
    # every other board command down with it.
    #
    # exec, not setsid -w: the caller must own ssh's pid. A wrapper in between means the kill
    # lands on the wrapper and the forward outlives it -- that is where stale sockets came
    # from. askpass needs no tty here: SSH_ASKPASS_REQUIRE=force takes care of it.
    [ $# -eq 2 ] || { echo "ssh.sh: tun needs <local-socket> <remote-socket>" >&2; exit 2; }
    rm -f "$1"
    SSH_ASKPASS="$DUCK_ASKPASS" SSH_ASKPASS_REQUIRE=force \
    # ControlPath=none: a genuine standalone connection. Inheriting the master's path would
    # make this a mux client, which requests the forward and exits -- the forward then belongs
    # to the master and outlives this process, which is exactly what this path must not do.
    # ControlPath=none must come BEFORE the shared options: OpenSSH keeps the FIRST value it
    # sees for an option, so appending it after the master's ControlPath would do nothing.
    exec ssh -o ControlPath=none $_DUCK_SSH_OPTS -o ControlMaster=no -o ExitOnForwardFailure=yes \
      -nN -L "$1:$2" "$DUCK_USER@$DUCK_HOST"
    ;;
  fwd|unfwd)
    # Forward / un-forward through the EXISTING master, with no process left behind.
    #
    # A forward requested by a multiplexed client (`ssh -N -L` with a live master) belongs to
    # the master: the client exits 0 at once and the listener lives on in the master until the
    # master does. Measured 2027-01-02: a second run then `rm -f`'d the socket file, asked for
    # the same forward, and got a path nothing could connect to. So with a master the forward
    # is requested and revoked explicitly (`-O forward` 7 ms, `-O cancel` exit 0), and the
    # socket file is removed by the caller in both cases -- the master leaves it behind.
    [ $# -eq 2 ] || { echo "ssh.sh: $cmd needs <local-socket> <remote-socket>" >&2; exit 2; }
    case "$cmd" in fwd) op=forward ;; unfwd) op=cancel ;; esac
    exec ssh $_DUCK_SSH_OPTS -o ControlMaster=no -O "$op" -L "$1:$2" "$DUCK_USER@$DUCK_HOST"
    ;;
  *) echo "ssh.sh: unknown subcommand '$cmd'" >&2; exit 2 ;;
esac
