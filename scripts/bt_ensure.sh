#!/usr/bin/env bash
# Make the headset microphone exist: look for the node -> reconnect if it is gone (with
# retries) -> switch the profile to msbc -> look again. Runs in the sandbox; every action
# happens on the board through the transport library next door.
#
#   ./bt_ensure.sh              3 rounds, 12 s each
#   ./bt_ensure.sh 5 20         5 rounds, 20 s each (when the headset sleeps deeply)
#   DUCK_BT_MAC=xx:xx:.. ./bt_ensure.sh
#
# Exit codes: 0 = a bluez_input node is usable; 2 = tried and still nothing (the reasons are
# classified at the end); 1 = SSH is not working, or no MAC was given.
#
# Why this is a script and not JS: each rule in it was paid for by an incident.
#   * A paired device only needs `bluetoothctl connect`. Never run the pairing script again --
#     it removes the device first, which clears the link key and forces a physical button
#     press.
#   * Connected is not usable: the profile often negotiates to a2dp-sink (output only). The
#     headset-head-unit-msbc profile is what makes a bluez_input node appear.
#   * When a phone holds the AirPods, connect fails immediately, and the retries need to be
#     slow enough to leave time for disconnecting on the phone.
#
# There is no MAC address in this file. It used to have one as a default, which meant the
# repository knew which physical headset this duck owns; DUCK_BT_MAC is required instead, and
# .env is where that value belongs.
set -uo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
MAC=${DUCK_BT_MAC:-${MAC:-}}
[ -n "$MAC" ] || { echo "bt_ensure.sh: no headset MAC address. Set DUCK_BT_MAC (an installation fact: it belongs in .env, not in this script)."; exit 1; }

# The transport library is part of this repository (src/transport/), so there is one place to
# look and no package root to guess.
DUCKSSH_LIB=${DUCKSSH_LIB:-"$HERE/../src/transport/duckssh.sh"}
[ -r "$DUCKSSH_LIB" ] || { echo "bt_ensure.sh: cannot read $DUCKSSH_LIB"; exit 1; }
# shellcheck source=/dev/null
. "$DUCKSSH_LIB"

CARD=bluez_card.$(printf '%s' "$MAC" | tr ':' '_')
ROUNDS=${1:-3}; EACH=${2:-12}

have_node(){ duckssh "export XDG_RUNTIME_DIR=/run/user/1000; pactl list sources short" \
               | grep -ao 'bluez_input\.[0-9A-Fa-f_.]*' | head -1; }
state(){ duckssh "bluetoothctl info $MAC" | grep -aoE '(Connected|Paired|Trusted): (yes|no)' | tr '\n' ' '; }

duckssh "echo ok" 2>&1 | grep -qa ok || { echo "SSH is not answering: check that the duck is on and reachable"; exit 1; }

N=$(have_node)
if [ -n "$N" ]; then echo "input node already present: $N (nothing to reconnect)"; exit 0; fi
ST=$(state)
echo "no bluez_input node on the board. Device $MAC: $ST"

# Distinguish "just not connected" from "the pairing is gone": retrying connect against the
# second one is pointless and burns the time the caller has. Measured: after someone ran the
# pairing script by mistake (it calls `bluetoothctl remove`), the board reported Paired: no.
if printf '%s' "$ST" | grep -qa 'Paired: no'; then
  cat <<MSG
The pairing is gone (Paired: no), so retrying connect cannot help -- it has to be paired
again, and that needs a hand:

1. put both buds back in the case, **lid open**;
2. hold the round button on the back for about 5 s, until the light inside **blinks white**
   (not solid);
3. then run the pairing script on the board while the white light is blinking. It is an
   operator-side script (bt_connect.sh, with RESCAN=1 so it keeps scanning), not something
   this repository ships or runs -- see ops-log / ENVIRONMENT notes on the headset.

The pairing window is short: the white blink has to land inside the script's pair attempts,
so start the script first, then press the button.
MSG
  exit 2
fi
echo "Put the headset **on**, or leave it **open next to the duck** -- ${ROUNDS} rounds of ${EACH}s,"
echo "each round tries connect; if a phone is still holding it, disconnect on the phone first."

for r in $(seq 1 "$ROUNDS"); do
  echo "-- round $r/$ROUNDS"
  duckssh "export XDG_RUNTIME_DIR=/run/user/1000
    bluetoothctl power on >/dev/null 2>&1
    bluetoothctl discoverable on >/dev/null 2>&1
    bluetoothctl --timeout 15 connect $MAC 2>&1 | tail -2" 2>&1 | grep -av '^Warning:' | sed 's/^/     /'
  # After connecting, the profile is usually a2dp-sink (output only): the msbc profile is what
  # makes an input node appear.
  for i in $(seq 1 "$EACH"); do
    sleep 1
    N=$(have_node); [ -n "$N" ] && break
    if [ "$i" = 3 ]; then
      duckssh "export XDG_RUNTIME_DIR=/run/user/1000
        pactl set-card-profile $CARD headset-head-unit-msbc 2>&1 | head -2" 2>&1 \
        | grep -av '^Warning:' | sed 's/^/     set-card-profile: /'
    fi
  done
  echo "   state: $(state)"
  if [ -n "$N" ]; then
    PROF=$(duckssh "export XDG_RUNTIME_DIR=/run/user/1000; pactl list cards" 2>/dev/null \
           | sed -n '/Name: .*bluez_card/,$p' | grep -a 'Active Profile' | head -1 | sed 's/.*Active Profile: *//')
    echo "ok: input node = $N, profile = ${PROF:-not read}"
    duckssh "bluetoothctl discoverable off >/dev/null 2>&1" 2>/dev/null
    [ "$PROF" = headset-head-unit-msbc ] || echo "  !! profile is not msbc: 16 kHz recognition degrades to 8 kHz, check the set-card-profile error above"
    exit 0
  fi
  echo "   nothing appeared this round, waiting 3 s (disconnect on the phone / put the buds in properly meanwhile)"
  sleep 3
done

cat <<MSG
Still no input node. Three causes, by likelihood:

1. **A phone is holding it** (most common). AirPods keep one active audio link: disconnect
   this device in the iPhone's Bluetooth settings, or turn off automatic ear-transfer
   temporarily, then run this script again.
2. **It fell asleep.** Back in the case, lid closed 10 s, then out, within a metre of the
   duck, and run again with longer rounds: ./bt_ensure.sh 5 20
3. **The link key is broken, or pairing never succeeded.** Only then re-pair (it clears the
   current key): the operator-side pairing script (bt_mode.sh on + bt_connect.sh) has to run
   on the board, and needs the buds put into pairing mode.

The duck also works with its built-in microphone: leave mic.input at the board default and no
headset is needed at all.
MSG
exit 2
