# Remote control helper for the duck board -- a *library*, sourced, not executed.
#
#   source "$(dirname "$0")/../src/transport/duckssh.sh"
#   duckssh 'robotctl system info'      # run something on the board (text)
#   duckbin 'cat /tmp/now.jpg'          # raw bytes (images, PCM) -- see below
#   duckscp ./a.wav                     # push to the board's /tmp
#   duckget a.wav ./local.wav           # pull from the board's /tmp
#   DUCKVOL=0.30 duckplay a.wav         # set volume, play, read the volume back
#
# This file used to live outside this repository, and every board command duck-ai runs
# went through it. That made the program unable to reach its own hardware without a second
# checkout next to it, so it lives here now -- with the installation facts taken OUT of it.
#
# What was deliberately not carried over: the old copy defaulted DUCK_HOST to the duck's
# hostname and DUCK_USER to the login name. Those are facts about one physical machine and
# its account, and a repo that carries them cannot be handed to anyone. Both are required
# from the environment now, and the error says so.
#
# Dependencies: OpenSSH client, setsid (util-linux). No sshpass -- the password goes in
# through SSH_ASKPASS, which is what makes the credential stay in one file outside git.

_duck_self_dir() { cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd; }

# --- what must come from outside this file ---------------------------------------------
# Every expansion here is ${VAR:-} on purpose. This file is sourced by callers that run under
# `set -u` (scripts/bt_ensure.sh does), and under that option an unset variable is a hard error:
# the check meant to tell the operator "you forgot DUCK_HOST" died with `DUCK_HOST: unbound
# variable` from the shell instead -- same symptom, no advice, and only visible to whoever
# happened to have the option on.
_missing=""
[ -n "${DUCK_HOST:-}" ] || _missing="$_missing DUCK_HOST"
[ -n "${DUCK_USER:-}" ] || _missing="$_missing DUCK_USER"
if [ -n "$_missing" ]; then
  echo "duckssh.sh: unset:${_missing# } -- the board address and login are installation" >&2
  echo "facts and are not in this repository. Put them in .env (see .env.example)." >&2
  return 1 2>/dev/null || exit 1
fi
: "${DUCK_SSH_PORT:=22}"

# --- the password, through an askpass helper -------------------------------------------
# askpass must sit on a native filesystem for ssh to exec it. Measured trap: on a virtiofs
# + Windows-backed mount (/c/...) a file created by an editor keeps losing its execute bit
# even after chmod 700/755, while a `cp` in the same directory is fine. So don't gamble on
# the mount's permission behaviour: copy the helper to /tmp and exec that copy.
_askpass_src="$(_duck_self_dir)/askpass.sh"
if [ -z "${DUCK_ASKPASS:-}" ]; then
  DUCK_ASKPASS="/tmp/duck_askpass_$(id -u).sh"
  if [ ! -x "$DUCK_ASKPASS" ] || { [ -f "$_askpass_src" ] && [ "$_askpass_src" -nt "$DUCK_ASKPASS" ]; }; then
    [ -r "$_askpass_src" ] || { echo "duckssh.sh: cannot read $_askpass_src and DUCK_ASKPASS is unset -- set DUCK_ASKPASS to a program that prints the board password" >&2; return 1 2>/dev/null || exit 1; }
    cat "$_askpass_src" > "$DUCK_ASKPASS" || { echo "duckssh.sh: cannot write $DUCK_ASKPASS" >&2; return 1 2>/dev/null || exit 1; }
    chmod 700 "$DUCK_ASKPASS" 2>/dev/null || true
  fi
fi
if [ ! -x "$DUCK_ASKPASS" ]; then
  echo "duckssh.sh: $DUCK_ASKPASS is not executable -- never put the askpass helper on a Windows-mapped directory" >&2
  return 1 2>/dev/null || exit 1
fi
chmod 700 "$DUCK_ASKPASS" 2>/dev/null || true

# --- auth options, fixed on purpose ----------------------------------------------------
# UserKnownHostsFile=/dev/null + StrictHostKeyChecking=no: the board is reached through an
# address whose host key changes when the tunnel is rebuilt.
#
# Authentication must be pinned. Measured trap (2026-12-27): with three keys loaded in the
# caller's ssh-agent, ssh tries every publickey first and the board's MaxAuthTries (Debian
# default 4) is exhausted before the password is ever asked for -- "Too many authentication
# failures", while the password in askpass was correct. A multiplexed connection hides this
# because it never re-authenticates; it shows up on the first cold start. So: password only,
# unless DUCK_SSH_KEY says otherwise.
if [ -n "${DUCK_SSH_KEY:-}" ]; then
  _DUCK_AUTH_OPTS="-o PreferredAuthentications=publickey -o IdentitiesOnly=yes -i $DUCK_SSH_KEY"
else
  _DUCK_AUTH_OPTS="-o PreferredAuthentications=password -o PubkeyAuthentication=no -o KbdInteractiveAuthentication=no"
fi
_DUCK_SSH_OPTS="-o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=15 -p $DUCK_SSH_PORT $_DUCK_AUTH_OPTS"
_DUCK_SCP_OPTS="-o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=15 -P $DUCK_SSH_PORT $_DUCK_AUTH_OPTS"

duckssh() {
  # ssh's "Warning: Permanently added ..." is folded into stdout here, and a caller taking
  # the first field would get the word "Warning:" as its data (measured: an md5 comparison
  # in the old synthesis script rejected every transfer for exactly this reason). It is
  # filtered; `{ ... || true; }` stops "no lines matched" from turning grep's exit 1 into a
  # silent death for `set -e` callers, and the function returns ssh's own status.
  #
  # NEVER use this for binary data. Use duckbin.
  SSH_ASKPASS="$DUCK_ASKPASS" SSH_ASKPASS_REQUIRE=force setsid -w \
    ssh $_DUCK_SSH_OPTS "$DUCK_USER@$DUCK_HOST" "$@" 2>&1 \
    | tr -d '\r' | { grep -av '^Warning: Permanently' || true; }
  return "${PIPESTATUS[0]}"
}

# Binary-safe channel. duckssh does two things that are fine for text and catastrophic for
# samples: `tr -d '\r'` deletes every 0x0D byte in the PCM (the whole stream shifts, which
# decodes as full-scale garbage -- observed as "clipping, independent of gain, VAD emits
# nothing"), and `2>&1` glues warning text onto the front of the stream. Here neither
# happens: stdout passes through untouched, stderr stays on the terminal where a human sees it.
duckbin() {
  SSH_ASKPASS="$DUCK_ASKPASS" SSH_ASKPASS_REQUIRE=force setsid -w \
    ssh $_DUCK_SSH_OPTS "$DUCK_USER@$DUCK_HOST" "$@"
}

# Push only; the destination is fixed to the board's /tmp (the board user cannot write /var).
duckscp() {
  # scp on success often prints *only* the "Warning: Permanently added" line. Once grep -v
  # removes it there is nothing left, so grep itself exits 1 -- which kills any caller with
  # set -e / pipefail after a completely successful push, with no error text at all. So the
  # filter's status is swallowed and scp's own is returned.
  SSH_ASKPASS="$DUCK_ASKPASS" SSH_ASKPASS_REQUIRE=force setsid -w \
    scp $_DUCK_SCP_OPTS "$@" "$DUCK_USER@$DUCK_HOST:/tmp/" 2>&1 \
    | { grep -viE "Warning: Permanently" || true; }
  return "${PIPESTATUS[0]}"
}

duckget() {
  SSH_ASKPASS="$DUCK_ASKPASS" SSH_ASKPASS_REQUIRE=force setsid -w \
    scp $_DUCK_SCP_OPTS "$DUCK_USER@$DUCK_HOST:/tmp/$1" "$2" 2>&1 \
    | { grep -viE "Warning: Permanently" || true; }
  return "${PIPESTATUS[0]}"
}

# Play on the board. Two traps are baked in rather than left to the command line:
#   1) the sink node number changes when wireplumber restarts, so it is looked up every
#      time. An earlier version grabbed the "Sinks:" section with sed, whose pattern did not
#      survive wpctl's box-drawing characters: the parse silently produced an empty string,
#      wpctl complained, pw-play played anyway -- i.e. the volume was never set, and the
#      symptom was "the duck is quiet", not "the volume command failed".
#   2) @DEFAULT_SINK@ occasionally points at the wrong node, so the number is used and the
#      volume is read back after being set.
duckplay() {
  local vol="${DUCKVOL:-0.60}"
  duckssh "export XDG_RUNTIME_DIR=/run/user/1000
N=\$(wpctl status | grep -oE '[0-9]+\. Built-in Audio Stereo' | grep -oE '^[0-9]+' | head -1)
[ -n \"\$N\" ] || { echo 'SINK_NOT_FOUND'; exit 3; }
wpctl set-volume \$N $vol && echo \"node=\$N set=$vol\"
wpctl get-volume \$N
echo PLAY_STARTED
pw-play /tmp/$1 && echo PLAY_DONE" | { grep -viE "Warning: Permanently|spurious|failed to open fd" || true; }
  return "${PIPESTATUS[0]}"
}
