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
| `listen [秒] [输入] [轮数]` | one listening window: hear -> think -> answer out loud | works; `--wav 文件` replays a recording instead of using the mic |
| `look` | grab a frame and describe it | needs `DUCK_CAMERA_BACKEND=grab` |
| `status` | config dump + mic selection + SSH mux summary | works |
| `metrics` / `trace` | ring-buffer dump of the current process | works |
| `start [轮数] [输入]` | the continuous voice loop (hear -> think -> speak) until the turn budget or Ctrl-C | works; `start` is `listen` without a window, not a second loop |

### Listening

```bash
export DUCK_PKG_DIR=/c/Users/ele/Tea/home/duck          # where asr/ lives
export DUCK_KEEPALIVE_SCRIPT=$DUCK_PKG_DIR/asr/scripts/bt_keepalive.sh
node src/index.js listen 30            # 30 s window, headset first
node src/index.js start 20             # keep talking until 20 turns are done
node src/index.js listen 0 --wav ../../asr/samples/human_take_1455.wav
```

`auto` input order is headset, then the board's own microphone, and it is a
measurement rather than a preference: worn AirPods give a 2229x dynamic range while
the built-in electret arrives clipped with a -30 dBFS floor (2.7x), which no VAD or
recogniser can read. Two conditions are not optional:

- **The earbuds must be in your ears.** AirPods mute their microphones when they are
  not worn: the SCO link says "connected", `pw-record` exits happily, and the uplink
  is digital zero. Every layer reports success while nothing is heard.
- **The downlink keepalive must run.** Without a silent stream to `bluez_output` the
  SCO uplink goes to zero 2-3 s after it comes up (pipewire #2689). `listen`/`start`
  refuse to start a headset capture without it instead of recording convincing
  silence.

### Latency regression

```bash
node latency/turns.mjs 20    # replays recorded utterances through the live loop
```

It prints two numbers per turn because they answer different questions:
`ttfa_final` (sentence handed to the program -> first sound, the plan's 1.6 s target)
and `ttfa_eos` (end of spoken audio -> first sound, which includes the VAD's
trailing-silence decision and is what a person actually waits for). Measured: P50
1630 ms / P95 2337 ms final, P50 4249 ms end-of-speech. It cycles the corpus to fill
the turn budget and says so, splits cold start from steady state, and invalidates a
turn's end-of-speech number rather than averaging in nonsense.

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
- `DUCK_TTS_RESIDENT` (`true`) - keep piper and the Donald DSP chain loaded between
  sentences: 1063 ms -> 113-230 ms per sentence. It is not a different voice: the worker
  calls donald.py's and gain.py's own `main()`, and the same dry wav through both paths
  gives byte-identical output. If the worker will not start, every sentence falls back
  to `run_donald.sh` and after three failed starts the resident path switches itself off.
- `DUCK_TTS_SEMITONES` (7), `DUCK_TTS_TIMING` (1), `DUCK_AUDIO_PEAK` (0.95) - Donald's
  recipe, handed to **both** synthesis paths. Config must not mean "the voice changes
  depending on whether a helper process happens to be alive".
- `DUCK_TTS_MODE` (`donald`) - `board` synthesises here and pushes one clip, playing
  on the board: measured first audio 8091 ms -> 1407 ms median. Not the default yet;
  it has to stay stable over many turns first.
- `DUCK_LISTEN_INPUT` (`auto`) - `auto` tries the headset then the built-in mic;
  `onboard` / `airpods` force one.
- `DUCK_SPEAK_MAX_SENTENCES` (`3`) - a hard per-turn sentence budget. The persona asks
  politely for at most three and the model ignores it; a person waiting for a reply
  needs a ceiling that holds regardless of what the model decides.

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
- **The microphone gate is the speaker's own busy state.** While the duck is playing,
  queued, or inside the tail guard, captured bytes are refused and *counted*
  (`bytes_dropped`). Self-hearing was measured, so answering itself is impossible by
  construction rather than by a tuned threshold - and an invisible drop would be worse
  than a visible one.
- **Content-free recognitions never reach the model.** With a measured CER of 10.5%
  fragments (`.`, `~~`) are constant; each one answered is eight seconds of duck
  replying to a click.
- **`pkill` patterns are bracket-escaped** (`[p]w-play`). An unescaped `-f 'pw-play
  /tmp/'` also matches the remote shell running the `pkill`, which takes down the SSH
  session answering us and surfaces as `exit=255` - indistinguishable from a network
  hiccup.
- **The synthesis worker pins its own cwd and its model directory.** piper resolves the
  Chinese g2pW model relative to the cwd and, when it is missing, tries to download
  134 MB - which with no network is not an error but 25-200 s of silence in the middle
  of a sentence. `download_dir` is passed absolutely and the worker chdirs to its own
  empty directory, because "which directory the program was started in" must not decide
  whether the duck can speak.
- **A protocol line is one JSON object, and stdout is reserved for it.** donald.py and
  gain.py print progress on stdout; the worker holds stdout aside and redirects their
  chatter to stderr. And the request id travels *inside* the request body - an id that
  only exists on the caller's side matches nothing and every request waits for its
  timeout.

## Tests

```bash
npm test        # = node --test, 92 tests, no board / no network needed
```

The listening tests pin the recogniser's line formats (finals with and without the
refine stage, CR-rewritten partials, the `t=` span prefix, a chunk boundary landing
inside a FINAL) and the voice loop's decisions - both are protocol surfaces that break
silently when the other side changes its output. The loop tests run against fakes, so
half-duplex, stop words, truncation and "a dead turn must show up in the numbers" are
all checked without a board, a model or a person. The synthesis-worker tests script a
fake worker process, because the parts that matter - a worker that stops answering, one
that dies mid-sentence, one that never starts - cannot be produced on demand from the
real one, and each of them has to end with the duck still speaking.

The board-facing paths are covered with stubs; `test/transport.test.js` checks the
SSH shim by parsing it and reading back its `probe` output, so a typo that would
silently disable mux reuse is caught offline.

## English recognition

```bash
python3 latency/make_en_samples.py        # piper speech, resampled to 16 kHz mono
DUCK_TURNS_DIR=/tmp/duck_en_samples DUCK_TTS_MODE=none node latency/turns.mjs 8
```

Measured 2026-12-27 on synthesised speech: 6 usable utterances, 6 recognised
(`what is the weather today` -> `What is the weatherer today?`, one artefact), TTFA
P50 537 ms. Synthesised audio covers framing, VAD, both engines and the answer loop;
it does not cover accent, disfluency or a room, so **human English audio is still
untested** and a clean run here must not be reported as "English works". piper speaks
at 22050 Hz and there is no ffmpeg in this sandbox, so the resampling is linear
interpolation in the generator - it aliases a little above 8 kHz, which is a
deliberate, stated trade rather than an unknown.
