#!/usr/bin/env bash
# Stands in for scripts/bt_ensure.sh in tests: prints what it was asked for, exits on command.
# FAKE_BT_EXIT controls the exit code; FAKE_BT_LINES how many progress lines.
#
# It also prints the headset MAC it was handed, because that is the one input that arrived by
# environment rather than as an argument -- and the bug this fixture exists to keep dead is the
# one where `.env` holds DUCK_BT_MAC, config holds headset.mac, and the spawned script sees
# neither (src/transport/childEnv.js is the mapping).
#
# The address below is 02:..., a locally-administered address: no hardware on any network owns
# it. A fixture printed a real earbud's address until 2026-12-31, which test/secrets.test.js now
# rejects outright.
set -uo pipefail
echo "ARGS rounds=$1 each=$2"
echo "MAC from env=${DUCK_BT_MAC:-<unset>}"
echo "BOARD from env=${DUCK_HOST:-<unset>}@${DUCK_SSH_PORT:-<unset>}"
n=${FAKE_BT_LINES:-3}
for i in $(seq 1 "$n"); do echo "  -- 第 $i 轮：connect ${DUCK_BT_MAC:-02:11:22:33:44:55}"; done
# `exec` so the test's SIGKILL actually reaches sleep: killing the bash that spawned it
# would leave sleep holding the stdout pipe open, and the 'close' event would not fire.
if [ "${FAKE_BT_SLOW:-0}" = 1 ]; then exec sleep 30; fi
if [ "${FAKE_BT_EXIT:-0}" = 0 ]; then
  echo "成功：输入节点 = bluez_input.02_11_22_33_44_55.headset-head-unit-msbc"
  exit 0
fi
echo "仍然没有输入节点。三种原因，按概率排："
echo "1. 被手机占住（最常见）"
exit "${FAKE_BT_EXIT:-2}"
