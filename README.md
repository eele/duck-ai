# duck-ai

The brain of a talking robot duck: it listens over the network, thinks with a
self-hosted LLM, and answers out loud through the duck's speaker. The duck itself
is a Radxa Zero 3W board reached over SSH; this process runs on a workstation and
drives the board with short commands.

Design document (Chinese, full latency budget and decision log):
[`../DUCK-AI-PLAN.md`](../DUCK-AI-PLAN.md). This README covers only what is
installed and usable.

## Requirements

- Node >= 22 (uses `node --test`, `fetch`, top-level `AbortSignal`)
- The duck tool package next to this repo (`speak/scripts/duckssh.sh`,
  `speak/scripts/run_donald.sh`). Override with `DUCK_PKG_DIR` if it lives
  elsewhere.
- Board reachable over SSH (`board-host-redacted` by default), LLM endpoint reachable
  from this machine.

No npm dependencies: SSH transport, PNG encoding and UYVY decoding are all
hand-rolled so the package survives an offline sandbox restart.

## Quick start

```bash
cp .env.example .env          # optional; defaults already match a stock board
node src/index.js doctor      # eight read-only checks against the real board
node src/index.js ask "用一句话说你是谁"      # console only, no voice
node src/index.js say "你好，我是小鸭"
node src/index.js chat "用两句话说说你在做什么"  # answer spoken as it is generated
DUCK_TTS_MODE=board node src/index.js chat "..." # fast path: reuse one SSH connection
node src/index.js status      # effective config + mic + mux
```

Every state-changing command prints the effective configuration first, with the
source of each value (`env:DUCKVOL`, `config.json`, `default`) and secrets masked.

## Commands

| Command | What it does | Status |
| --- | --- | --- |
| `doctor` | 8 read-only checks: SSH, mic, SCO keepalive, sink node, LLM, workers, servo, camera | works |
| `ask` | one question to the LLM, console only, no voice | works |
| `say` | speak text; each sentence goes through the play queue, same as a real turn | works |
| `chat` | ask and have the answer spoken sentence by sentence while it is still being generated | works, first audio 1.2-1.4 s with `DUCK_TTS_MODE=board` |
| `look` | grab a frame and describe it | needs `DUCK_CAMERA_BACKEND=grab` |
| `status` | config dump + mic selection + SSH mux summary | works |
| `metrics` / `trace` | ring-buffer dump of the current process | works |
| `start` | the continuous voice loop (hear -> think -> speak) | **M2, not built** |

## Configuration

Precedence: process env > `.env` > `~/.config/duck-ai/config.json` > defaults.
All keys and their env names are listed in [`.env.example`](.env.example).

The knobs that matter most:

- `DUCKVOL` (default `0.60`) - `0.40` is too quiet across the room, `0.70` makes
  the duck hear its own speaker and answer itself.
- `DUCK_CAMERA_BACKEND` (`off` by default) - `off` refuses honestly, `grab`
  restarts the vendor `mediad` per frame, `webrtc` is the non-invasive target.
- `DUCK_SERVO_ENABLED` (`0`) - stays off until the operator confirms the battery
  swap; head movement is not enabled by any code path by default.
- `DUCK_LOG_LEVEL` (`info`) - `debug` adds per-command SSH timings.

## Things the code is strict about, and why

- **Console only, no log files.** There is no file sink anywhere in `src/log.js`,
  and `validate()` forces `log.file=off`. The board's `/tmp` is on the SD card and
  the SD card has already been worn out once.
- **Binary never travels the text path.** Text commands go through the SSH helper's
  text function, which strips `\r` and merges stderr; frames and audio use the
  binary function only.
- **Binary capture restarts a vendor service.** `camera.backend=grab` stops
  `mediad`, grabs one frame and starts it again - the vendor WebRTC viewer drops
  for a second. `mediad` is restarted even when the grab fails. The default is
  therefore `off`.
- **Concurrency to the board is capped at 2** and every command has a timeout: the
  WiFi driver is a suspected cause of a past hang, so the controller never floods
  the link.
- **SSH connections are multiplexed** (`ControlMaster=auto`): measured 2108 ms cold
  vs 46 ms warm per command.
- **PipeWire probes always set `XDG_RUNTIME_DIR=/run/user/1000`.** A plain SSH
  session has none, and without it `pactl` reports "no microphone" on a board that
  has one.

## Tests

```bash
npm test        # = node --test, 27 tests, no board / no network needed
```

The board-facing paths are covered with stubs; `test/transport.test.js` checks the
SSH shim by parsing it and reading back its `probe` output, so a typo that would
silently disable mux reuse is caught offline.
