#!/usr/bin/env bash
# Keep a Bluetooth headset's *microphone* alive on the board: SCO upstream only keeps
# carrying audio while something is also playing downstream to the headset, so this feeds
# silence to the bluez output node and never stops.
#
#   bt_keepalive.sh start|stop|status        (runs ON THE BOARD)
#
# Measured basis (this board + AirPods, 2026-12-26): with profile=headset-head-unit-msbc and
# nothing playing downstream, the link delivers roughly 2-3 s of upstream and then 100% digital
# zeros -- even with a person wearing them and talking. With silence playing into
# bluez_output: 96.8% non-zero packets, 15.5 s continuous, RMS 0.057, peak 0.46 (no clipping).
# The mechanism is pipewire issue #2689. The silence goes to the headset, so a human does not
# hear it, and it does not stop us from recording the same headset's microphone.
#
# It used to build its silence file with `python3` on the board. That was one interpreter on
# the board for one job that bash can do: below is the same 60 s of zeros written as a RIFF
# header plus /dev/zero. The file is byte-identical to what the python wrote (44 + 480000
# bytes, 48000 Hz mono s16), so `pw-play` cannot tell the difference -- but the script now
# needs nothing but bash and coreutils on the board.
set -uo pipefail
export XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/1000}
PIDF=/tmp/duck_bt_keep.pid
SIL=/tmp/bt_sil60.wav

out_node() { pw-dump 2>/dev/null | grep -ao 'bluez_output\.[0-9A-Fa-f_.]*' | head -1; }

# Little-endian integer, n bytes, as raw bytes on stdout.
_le() { local v=$1 n=$2 i; for ((i = 0; i < n; i++)); do printf "\\$(printf '%03o' $(( (v >> (8 * i)) & 255 )))"; done; }

# 60 s at 48 kHz mono 16-bit = 480000 bytes of zeros. Long enough that the loop below rarely
# has to restart it, because each restart is a moment where nothing is playing downstream.
make_sil() {
  [ -s "$SIL" ] && return 0
  {
    printf RIFF; _le 480036 4          # RIFF chunk size = 36 + data
    printf WAVE; printf 'fmt '
    _le 16 4                           # fmt chunk size
    _le 1 2; _le 1 2                   # PCM, one channel
    _le 48000 4; _le 96000 4           # sample rate, byte rate
    _le 2 2; _le 16 2                  # block align, bits
    printf data; _le 480000 4
    head -c 480000 /dev/zero
  } > "$SIL" || { rm -f "$SIL"; echo "cannot write $SIL"; return 1; }
}

case "${1:-status}" in
  start)
    OUT=$(out_node)
    [ -n "$OUT" ] || { echo "no bluez_output node (headset not connected, or the profile has no output)"; exit 2; }
    # Do not start a second one: two downstream streams make SCO renegotiate repeatedly.
    if [ -f "$PIDF" ] && kill -0 "$(cat "$PIDF")" 2>/dev/null; then
      echo "keepalive already running pid=$(cat "$PIDF")"; exit 0
    fi
    make_sil || exit 1
    setsid nohup bash -c '
      while :; do
        pw-play --target "'"$OUT"'" '"$SIL"' >/dev/null 2>&1 || sleep 1
        sleep 0.2
      done' >/dev/null 2>&1 &
    echo $! > "$PIDF"
    sleep 2
    echo "keepalive started: target=$OUT pid=$(cat "$PIDF") silence=$(ls -l "$SIL" | awk '{print $5}')B"
    ;;
  stop)
    if [ -f "$PIDF" ]; then
      P=$(cat "$PIDF"); kill -- -"$P" 2>/dev/null || kill "$P" 2>/dev/null
      rm -f "$PIDF"; echo "keepalive stopped (pid $P)"
    else
      echo "no pidfile; looking for a leftover silence loop"
      # The bracket stops pkill from matching the pkill command line itself.
      pkill -f "bt_s""il60.wav" 2>/dev/null && echo "cleaned up" || echo "nothing left"
    fi
    ;;
  status)
    OUT=$(out_node)
    if [ -f "$PIDF" ] && kill -0 "$(cat "$PIDF")" 2>/dev/null; then echo "running pid=$(cat "$PIDF") target=${OUT:-none}"
    else echo "stopped (output node=${OUT:-none})"; fi
    ;;
  *) echo "usage: $0 start|stop|status"; exit 2 ;;
esac
