#!/usr/bin/env bash
# Take one JPEG off the duck's camera, on the board.
#
# Why this exists at all: mediad owns /dev/video0 exclusively (probed: a plain v4l2
# grab fails EBUSY while it runs) and daemon 0.23.2 has no snapshot service -- the
# socket the plan originally assumed is not in the binary and has no config switch
# (see src/camera/capture.js for the probe record). The WebRTC consumer path
# (src/camera/consume.js) is the non-invasive answer, but ICE needs an address on the
# same network as the board: a caller behind a point-to-point link (a container with
# only 172.17.0.1/31, a strict NAT) can reach mediad's signalling port and still never
# complete ICE, because mediad cannot send anything back to an address it was never
# told about. For those callers this script is the path that works, and it is honest
# about its one side effect: mediad is stopped for about a second, so the vendor
# viewer in another tab blinks.
#
# Run as root (the camera node and systemctl both need it).
#
#   board_grab.sh [out.jpg] [width] [height] [quality] [--no-restart]
#
# --no-restart refuses to touch mediad at all: it is the mode to use when something
# else has already released the device, and it fails loudly instead of restarting a
# service nobody asked it to.
set -uo pipefail

OUT=/tmp/duck_snap.jpg
W=640
H=360
Q=80
RESTART=1

pos=()
for a in "$@"; do
  case "$a" in
    --no-restart) RESTART=0 ;;
    --restart) RESTART=1 ;;
    -*) echo "unknown option: $a" >&2; exit 2 ;;
    *) pos+=("$a") ;;
  esac
done
[ ${#pos[@]} -ge 1 ] && OUT=${pos[0]}
[ ${#pos[@]} -ge 2 ] && W=${pos[1]}
[ ${#pos[@]} -ge 3 ] && H=${pos[2]}
[ ${#pos[@]} -ge 4 ] && Q=${pos[3]}

case "$OUT" in /tmp/*|/var/tmp/*) ;; *) echo "refusing to write outside /tmp: $OUT" >&2; exit 2 ;; esac

WAS_RUNNING=0
if systemctl is-active --quiet mediad; then
  WAS_RUNNING=1
fi

if [ "$WAS_RUNNING" = 1 ] && [ "$RESTART" = 0 ]; then
  echo "SNAP_FAIL mediad holds /dev/video0 and --no-restart was given" >&2
  exit 3
fi

cleanup() {
  # Every exit path restores the vendor service, including a killed script: leaving the
  # duck's camera service down because a snapshot script got SIGTERMed is a bad trade for
  # one frame.
  [ -f /tmp/.duck_snap_was_running ] && systemctl start mediad >/dev/null 2>&1
  rm -f /tmp/.duck_snap_was_running
}
trap cleanup EXIT INT TERM

rm -f "$OUT"
if [ "$WAS_RUNNING" = 1 ]; then
  touch /tmp/.duck_snap_was_running
  systemctl stop mediad
  sleep 0.4
fi

# This board's jpegenc (GStreamer 1.22 on Debian 12) has no `idct-quality` property --
# naming it kills the pipeline with "erroneous pipeline" before a frame is ever asked
# for, which is why the quality knob is the plain `quality` only.
#
# num-buffers=4 rather than num-buffers=1: the first frame off a
# cold rkisp is under-exposed because 3A (auto exposure/gain/white balance) has not
# converged yet, and a black JPEG looks like a broken cable. Four buffers at 30fps is
# ~130 ms, which is roughly when the ISP stops guessing.
PIPE="v4l2src device=/dev/video0 num-buffers=4 \
! video/x-raw,format=UYVY,width=${W},height=${H},framerate=30/1 \
! videoconvert \
! jpegenc quality=${Q} \
! multifilesink location=${OUT} max-files=1 post-messages=false"

ERR=$(gst-launch-1.0 -q $PIPE 2>&1 >/dev/null | tail -3)
RC=$?

if [ "$WAS_RUNNING" = 1 ]; then
  systemctl start mediad >/dev/null 2>&1
  rm -f /tmp/.duck_snap_was_running
fi

SIZE=$(stat -c %s "$OUT" 2>/dev/null || echo 0)
if [ "$RC" -ne 0 ] || [ "$SIZE" -lt 2000 ]; then
  # "jpegenc wrote 900 bytes" is a real failure mode (a sensor that returns all-zero
  # frames after a too-short restart) and looks like success unless size is checked.
  echo "SNAP_FAIL rc=$RC size=$SIZE ${ERR:0:200}" >&2
  exit 1
fi
echo "SNAP_OK $OUT $SIZE ${W}x${H}"
