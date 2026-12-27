#!/usr/bin/env bash
# Fake synthesis script for the board-player fallback test.
#
# It exists so the test can assert two things at once: that the caller falls back to the
# shell path when the resident worker refuses, and that the shell path is handed the
# Donald parameters from config (a voice that changes depending on which backend is live
# is the failure this whole feature has to avoid).
set -u
out=${DUCK_TEST_WAV:-./duck_test_synth.wav}
argsfile=${DUCK_TEST_ARGS:-}
[ -n "$argsfile" ] && printf '%s\n' "$@" > "$argsfile"
# a real file, because the caller md5s the bytes before pushing them
printf 'RIFF....WAVEfmt ' > "$out"
head -c 256 /dev/zero >> "$out"
echo "--no-play：文件在 $out"
