#!/usr/bin/env bash
# Stands in for asr/scripts/bt_ensure.sh in tests: prints what it was asked for, exits on
# command. FAKE_BT_EXIT controls the exit code; FAKE_BT_LINES how many progress lines.
set -uo pipefail
echo "ARGS rounds=$1 each=$2"
n=${FAKE_BT_LINES:-3}
for i in $(seq 1 "$n"); do echo "  -- 第 $i 轮：connect A0:9D:22:62:0D:DD"; done
# `exec` so the test's SIGKILL actually reaches sleep: killing the bash that spawned it
# would leave sleep holding the stdout pipe open, and the 'close' event would not fire.
if [ "${FAKE_BT_SLOW:-0}" = 1 ]; then exec sleep 30; fi
if [ "${FAKE_BT_EXIT:-0}" = 0 ]; then
  echo "成功：输入节点 = bluez_input.A0_9D_22_62_0D_DD.headset-head-unit-msbc"
  exit 0
fi
echo "仍然没有输入节点。三种原因，按概率排："
echo "1. 被手机占住（最常见）"
exit "${FAKE_BT_EXIT:-2}"
