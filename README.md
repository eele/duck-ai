# duck-ai

The brain of a talking robot duck: it listens over the network, thinks with a
self-hosted LLM, and answers out loud through the duck's speaker. The duck itself
is a Radxa Zero 3W board reached over SSH; this process runs on a workstation and
drives the board with short commands.

Design document (Chinese, full latency budget and decision log):
[`../DUCK-AI-PLAN.md`](../DUCK-AI-PLAN.md). This README covers only what is
installed and usable.

## Requirements

- Node >= 22 (uses `node --test`, `fetch`, top-level `AbortSignal`), `npm install`.
- Nothing else on this machine: no python, no ffmpeg on `PATH`, no second checkout. The SSH
  transport, the WAV/FFT/DSP voice chain, the PNG encoder and the UYVY decoder are hand-rolled
  in `src/`; the shell helpers are in `scripts/` and `src/transport/`; the one model this
  program loads (2.3 MB Silero VAD) is in `models/`.
- Board reachable over SSH (address in `DUCK_HOST`), and the two services reachable: the LLM
  endpoint and the recognition service (`DUCK_ASR_API_URL`). Synthesis is a third HTTP call
  (`DUCK_TTS_URL`). All three addresses are installation facts, so they have no defaults.

The npm dependencies are few and each earns its place: `sherpa-onnx-node` (runs the VAD model;
`onnxruntime` and the `.node` binary are inside it), `@earendil-works/pi-agent-core` (the agent
loop), and `werift` (WebRTC, used only by the camera's streaming path).

## Quick start

```bash
cp .env.example .env          # required in practice: board/service addresses have no defaults
node src/index.js doctor      # fifteen read-only checks against the real board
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
| `start [耳机] [轮数]` | the continuous voice loop (hear -> think -> speak) until the turn budget or Ctrl-C. When the earbuds are the only allowed input and are not there yet, `start` starts deaf and waits for `listen.waitSourceS` instead of exiting (ops-log #37) | works and dispatches (verified 2026-12-29: mic -> vad/asr -> capture streaming); `start` is `listen` without a window, not a second loop. It shipped broken for a milestone: see ops-log #37. Startup now **does not connect the headset** (ops-log #55 added it, ops-log #36 made it opt-in via `DUCK_BT_ENSURE=1`): the event-driven mic router switches to the earbuds the moment their input node exists |
| `listen [秒] [耳机] [轮数] [--wav f.wav]` | one listening window: hear -> think -> answer out loud | works; `--wav` replays a recording through the live path, VAD and HTTP recogniser included |
| `chat <话>` | ask and have the answer spoken sentence by sentence while it is still being generated | works, first audio 1.2-1.4 s |
| `ask <话>` | one question to the LLM, console only, no voice | works |
| `say <话>` | speak text; each sentence goes through the play queue, same as a real turn | works |
| `look [问题]` | take a frame and describe what is in it | eyes are on by default (`camera.backend=grab`) |
| `sense` | read-only body check through the robotd tunnel: battery, fallen, odom, head pose, one ToF frame, push rate. Moves nothing, needs no servo power | works with the duck on a bench (`motion.enabled=false`) |
| `battery` | the sentence the duck would say about its battery, as money (「还剩七块七毛二，还够走。」), and the volts behind it in the log | works; percent is never spoken (it jumps both ways) |
| `doctor` | fifteen read-only checks with the reason behind each row: SSH, mux, mic, bt_ensure, SCO keepalive, sink, LLM endpoint, workers, rubberband, recogniser, speech backend, servo, camera, robotd tunnel, ToF | works; the `asr.http` row is the recogniser's health, `vad=` says which sentence-detector worker loaded its model |
| `status` | config dump (every value with its source, secrets masked) + mic selection + SSH mux | works |
| `metrics` / `trace` | dump this process's ring buffer as JSON | works, but a freshly started process has nothing in it: they are for reading a session that is still running |
| `reset` | stub | prints "the control port arrives with the service in M2" and exits 3 |

The ear selection is an **argument** to `start` / `listen` (`airpods` | `onboard` | `auto`),
not a command of its own.

Both commands bind the microphone name wherever it appears in the argument list, so
`start airpods 1` and `start 1 airpods` mean the same thing. They used to be read purely by
position, which meant `start airpods 1` was parsed as "input = 1, turns = NaN": the strict
headset plan silently degraded to `auto`, the board microphone took over, and the console
printed an ordinary startup line. A word that is not a mic name and not a number is now
reported instead of dropped (ops-log #55).

Anything the loop needs from `scripts/` is found by one rule — `findScript()` in
`src/transport/scripts.js`: this repository's `scripts/`, then `src/transport/` for the shell
library the SSH shim sources — and pushed to the board when the board does not have it. The
rule used to be a list of candidate roots (an env var, the cwd, the package parent, a sibling
checkout), whose failure mode was finding the *wrong* copy and working normally until the day
it was deleted. That includes the SCO keepalive:
`DUCK_KEEPALIVE_SCRIPT` is an override, not a requirement -- its default is empty, and an
early build gated the push on it being set, so a shipped script looked like a missing
dependency (`why="not on board and asr.keepaliveScript is unset"`, ops-log #57). When it
cannot find a file it now names the **file and the paths it searched**, never a config key.

### Listening

```bash
node src/index.js doctor               # first: says what is missing and where it looked
node src/index.js listen 30            # 30 s window, headset first
node src/index.js start 20             # keep talking until 20 turns are done
node src/index.js listen 0 --wav test/fixtures/audio/human_take_1455.wav
```

Nothing here needs a second checkout. The shell helpers live in `scripts/` and
`src/transport/`, the sentence-detection model in `models/`, and everything is found relative
to this repository; `DUCK_KEEPALIVE_SCRIPT` and friends are overrides for an operator who
means a different file, not settings required to boot.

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

### 会话中换麦（mic router）

耳机是共享设备：它会在鸭子已经开始听之后才连上，也会在半句话中间被手机抢走。
所以 `listen`/`start` 不再只在启动时选一次麦，而是每 `listen.inputPollS` 秒重跑一遍同一条
计划（`src/listen/micRouter.js`），**并且先量再切**：

| 打印 | 含义 |
|---|---|
| `🎧 耳机麦连上了 → 已切到耳机收音（保活已起）` + `mic.switch kind=bt why=probe_passed… keepalive=on` | 候选被量过（peak/rms/有声% 都在日志里），通过才切 |
| `🔇 耳机不在了 → 已切回板载麦收音` + `mic.switch kind=onboard why=headset_gone keepalive=off` | 回落不等量——没有候选可骗人，每多量一秒就是少听一秒 |
| `🎧 看到耳机麦 … 但没切过去：比现在这只麦哑得多…（rms=118 有声=0.2%，现在的板载麦：rms=1343 有声=42%）` + `mic.switch.refuse` | 存在≠在听。同一房间实测：戴没戴的耳机 rms=150/有声 0.19%，旁边板载麦 rms=1307/有声 24.8% |
| `mic.switch.defer reason=utterance_in_progress` | 有话正被听到，下一次 tick 再切 |
| `🎧 看到耳机麦了，正在量它听不听得见（2 秒）` | 量需要几秒；不说这句，插上耳机后的沉默看起来像“没发现” |
| `🔇 耳机麦在送数字零 —— 连着，但什么都没听见` + `mic.deaf` | **正在用**的那只麦哑了。连续 3 轮全是精确零才判：真麦永远有底噪，所以这是结论不是提示 |
| `mic.probe.cold why=digital_zero … next=SCO 保活起来再量一次` | 冷量不合格不直接定罪：不保活的 SCO 上行本来就退化成零 |
| `mic.keepalive.rollback` | 保活起来重量还是聋 → 把刚开的 SCO 链路关掉。为了“量一下”开的东西，答错了就要还回去 |

板载麦换名字（`platform-aic3104_analog` ↔ `platform-sound-aic3104`）**不算候选**：
路由器只管“耳机 vs 板子”，把改名当成候选会每 5 秒假告警一次关于一只根本没变的麦。

### “发现换麦”靠事件，不靠轮询

`pw-dump -m` 跑在同一条 SSH 连接上（不需要板子知道 server 在哪，沙箱本来也没有局域网地址），
PipeWire 一有节点增减就动。默认 `listen.inputEvents=true`；事件活着时轮询退成
`listen.eventPollS`（45 秒）的**守护节拍**——它存在的理由只有一个：事件子进程静默挂掉时没人发现。

> 事件只决定**什么时候去看**，不决定**要不要相信**。候选仍然要量过才用，
> 因为“蓝牙已连上”和“麦克风在听”是两件事（实测：没戴的耳机 rms=150/有声 0.19%，
> 旁边的板载麦 rms=1307/有声 24.8%）。

| 日志 | 意思 |
|---|---|
| `mic.watch.start trigger="pw-dump -m events + watchdog poll"` | 事件通道活着，轮询已是守护 |
| `mic.events.baseline inputs=[…]` | 开流时的第一份全量快照（里面就有板载麦） |
| `mic.events added=[bluez_input.A0_9D_XX_XX_XX_XX.headset…]` | 增减的是**输入节点**；MAC 已抹掉，日志不进身份事实 |
| `mic.events.closed` | 事件流死了 → 轮询回到快节拍 |
| `mic.events.unparsable dropped=N` | 解析不了某个数组（最多晚一次切换，有守护轮询兜底） |

### `start airpods` = 只走耳机，没有第二条路

`node src/index.js start airpods` 是**指令不是偏好**，四件事一起生效：

1. 路由只认耳机麦，永不退回板载麦（`mic.watch.exclusive` + `🔇 耳机麦不在了 —— …没切回板载麦`）；
2. 耳机麦哑了也**不拿板载麦救场**（`mic.deaf` 带 `exclusive`，终端告诉你去查佩戴/是否被手机抢链路）；
3. 板载麦在板上被**静音**（`mic.onboard.gated`，读回 `Mute: yes` 才算成功），所以别的进程也听不到它；
   会话结束（含 SIGINT）恢复（`mic.onboard.ungated`）。
   被 SIGKILL 的会话来不及收尾也没关系：**下一次非独占启动会先把锁打开并说明**。
   不想静音：`DUCK_LISTEN_EXCLUSIVE_GATE=false`（那就只是路由层面的独占）。
4. 启动阶段**不主动去连耳机**（`listen.btEnsure` 默认 `false`，2027-01-01 起）。耳机不在时
   不再立刻退出：会话**聋着开工**，板载麦保持静音，`listen.waitSourceS` 默认 `-1` = **等到节点
   出现为止**（正数 = 有界等待秒数，`0` = 恢复立即失败）。router 一看到耳机输入节点、量得过，
   就自己开第一条采集流——等待不消耗轮数/`--seconds` 预算，也不算退回板载麦。
   无限等待要变成立得住的东西，靠两样：每 `listen.waitBeatS` 秒**心跳一次并且分状态说话**，
   区分 `no_headset_node`（板子上根本没有耳机节点 = 没戴/没连，安静等着就行）与
   `node_present_unusable`（节点在、但量不过，router 的拒绝原因一起打出来；最常见是 profile
   卡在 `a2dp-sink`，即链路被别人抢着当输出）。后者每拍都报，因为“耳机在但只能听别人”是故障，
   不是等待中；只数 `cap.child` 是看不出这两者的区别的。另外这段等待是**借**板载静音门控的窗口，
   所以板载麦在整个等待期间保持静音（别的进程也听不到它）。
   让节点出现的办法是戴上耳机 / 在手机上断开这条链路（入向连接不需要 duck 出手）；要 duck
   自己 `connect`：`DUCK_BT_ENSURE=1`（唯一 router 做不到的情况：链路被手机抢着）。

判据只有两条硬的 + 一条相对的（`listen.deafPeak` 以下算数字零；`listen.deaderRatio`
倍于当前麦的哑算“没在听”；相对是因为**安静房间在健康麦上也很低**，绝对阈值会把好麦判死）。
参考电平来自当前采集的 2 秒滑动窗口（切完即清空：旧麦的电平不能拿来判新麦）。
同一只耳机的第二次拒绝有 `listen.refuseCooldownS` 静默期，不每 5 秒重复刷屏。
关掉整套：`DUCK_LISTEN_INPUT_WATCH=false`。

### 开机那一句：固定的"娃哦，刚睡醒"

会话一起来（默认等 2 秒让 ready 那行和蓝牙提示音先说完），鸭子自己说一句固定的「娃哦，刚睡醒」，
不用你先问。它是烤好的音频（`assets/cues/boot_wake.wav`），和蓝牙提示音走同一条路，不经过模型和摄像头。

这一句曾经是"让模型抓一帧描述房间"。真机上它做对了两次，第三次把人设里的内部指令复述了出来：
「[User attached one frame from your own eyes taken just now]」——模型把提示词里的示例句当成了要念的话，
而这些句子是在**没有人问**的情况下说的，没有任何上下文能把它拉回来。没人问的时候，鸭子只说固定的话。

三个不在表面的决定：
1. **是代码触发的，不是提示词许愿。** 提示词只在"已经有这一轮"时才送进模型，而这一轮过去只有一个制造者：
   `VoiceLoop.handleFinal`。往人设里写"开机时说点什么"是一封没有收件人的信。
2. **排在"等麦克风"之前**，不是之后。`listen.waitSourceS` 默认 -1，放到后面等于：耳机没戴的会话里这个功能不存在。
   有一条源码顺序测试盯这个先后。
3. **整套提示音关掉它也不响**（`speak.btCues=false`）；单独关是 `DUCK_SPEAK_BOOT_WAKE=false`。

### 蓝牙提示音：两条烤好的 wav，不是临时合成的话

耳机连上/断开时，鸭子用内置喇叭说一句固定的话（`蓝牙断开了` / `娃哦，蓝牙连上了`）。
四个不在表面的决定：

- **触发在测量的边沿上，不在蓝牙事件上**。只听 router 提交后的 `switch`/`gone`，不听 BlueZ 的
  “connected”——“蓝牙连上了”和“耳朵能用”是两回事，拿前者开嘴就是让鸭子撒谎。
- **声音是烤好的**（`assets/cues/*.wav` + `manifest.json`），不是事件发生时去求 TTS 服务：
  链路断掉那一秒恰好是服务最可能不在的一秒。文本写在 `src/speak/cues.js` 的 `CUES` 表里，
  重烤：`node tools/bake_cues.mjs`；试听：`node tools/cue_demo.mjs bt_arrived`。
- **输出设备写死为内置喇叭**（`pw-play --target=$N`，N 就是设音量用的那个 `wpctl` 编号）。
  不带 `--target` 的 `pw-play` 走默认 sink，而默认 sink 可能就是刚断的那条蓝牙链路——那句
  “蓝牙断开了”会被送到全世界唯一听不见的地方。`cue.spoken` 会打下 `sink_node=36`：这是证据，
  不是“我说了”这句话。
- **音色跟随配置，所以会落后**。烤出来的声音是烤那一刻配置的快照：改了音色不重烤，提示音就
  还是旧声，而且不会报错。所以 `doctor` 有一行 `speak.bt_cues` 专门报这件事（`音色已改但提示音
  未重烤：vibrato=8→45 …`），它只报不修——`doctor` 一旦为了修这个去调服务，它就依赖了它本该
  检查的那个服务。

去抖 `speak.cueDebounceS`（默认 5s，链路抢占时不要连珠炮）；鸭子正在说话时不插话，最多等
`speak.cueWaitS` 秒，**过了就丢**（一句三秒前的“连上了”不是信息，是干扰）。关掉：
`DUCK_SPEAK_BT_CUES=false`（事件本身仍会报在控制台）。为什么不用 `pw-dump` 解析 sink 编号：它的
awk 里有转义引号，经过第二层转义后失效，id 拿不到就变成 `--target=0`，pw-play 对 0 号节点的选择是
永远等下去（同一条命令、同一块板：wpctl 编号 1.7s 响完，pw-dump 版 20s 被超时挖掉）。

### Recogniser

One backend: the HTTP recognition service. `asr.backend` no longer exists — the only
alternative was a 1.4 GB local dual-engine pipeline (X-ASR streaming + SenseVoice refine) in a
python child process, and a second implementation that nobody runs is a second implementation
that is quietly wrong. The service also measured better on the same reference corpus:
**3.9 % CER against the local pipeline's 10.0 %**, while costing the duck's board no compute.

What that removes, said plainly rather than discovered later:

- **no recognition while the network is down.** There is no local model to fall back to, and
  no code path that pretends there is one.
- **no barge-in.** Interrupting the duck mid-sentence needs *partial* recognition results to
  act on; a one-shot HTTP call produces a final or nothing. The feature was removed together
  with its config keys, its latency harness and its `stats().barges` counter — leaving a
  switch that selected a mode no backend could perform is a way for an operator to change
  nothing and believe they changed something.

What you get instead, and what still runs locally: the Silero VAD worker
(`src/listen/vad.worker.mjs`, a 2.3 MB model in `models/`) decides **where a sentence ends**.
It has to stay on this side, because the service is stateless per request and is never told
anything about time. Everything after that decision is unchanged:

- **the audio is raw.** No gain, no denoise, no resample, no filter, no correction of the
  returned text. What leaves is the capture buffer sliced at the VAD's boundaries plus
  `asr.api.prerollMs` / `asr.api.tailMs`, wrapped in a 44-byte WAV header (the service
  answers HTTP 400 to headerless PCM).
- **the margins are load-bearing.** Measured on the reference corpus, the VAD reports
  6.27-8.93 s for a sentence that actually ran 5.67-9.53 s. Cutting at the VAD's own numbers
  loses the first and last syllable, so the defaults are 500 ms each side, and unit tests
  assert the padded bytes are in the request — not that the config key exists.
- **one utterance can arrive as several requests.** `asr.api.mergeMs` (default 700 ms) decides
  how far apart two VAD marks may be and still count as one sentence. Measured 1x over the
  reference corpus: 700 ms → 17 finals for 10 sentences, which stitches fine for prose but
  destroys a digit string; 2600 ms → 5 finals and the digit string arrives whole, at the cost
  of 2.7 s of endpoint waiting per turn. Prose: leave the default. Dictating numbers:
  `DUCK_ASR_MERGE=2600`.

```bash
node src/index.js listen --wav test/fixtures/audio/human_take_1455.wav   # recording -> ASR -> LLM -> duck voice
node src/index.js start                                                  # the live loop, same path
```

`node latency/http_asr_run.mjs <wav> [--truth f.json] [--limit 63.5] [--realtime|--fast]`
drives the whole recogniser path over a recording with no mocks (real VAD worker, real service)
and scores it. Two things it will tell you about itself: `--fast` is unpaced, which makes every
`mergeMs` look merged and every latency number optimistic, and the reference recording contains
a second take that the truth file does not annotate, so scoring everything against a 62 s truth
would score one transcription twice.

`node latency/turns.mjs [turns]` measures the thing the plan has targets for — hear → think →
first sound — over a directory of short utterances (`DUCK_TURNS_DIR`) through the real loop and
the real speaker.

### Half-duplex, and what you can interrupt

The microphone is not fed while the duck is talking; the refused bytes are counted
(`capture.dropped`) rather than hidden. So:

| you want to | does it work |
| --- | --- |
| stop the duck while it is still **generating** text | yes — say the stop word; it arrives as a final and the answer is aborted |
| stop it **after** it finished speaking | yes, same way |
| stop it **while audio is playing** | no. That was barge-in, and it needed partials |

The gate is the speaker's busy state, not a backend capability flag, so this table cannot be
changed by configuration any more. What the echo guard (`echo.windowMs` / `echo.threshold`) is
for is the opposite problem: the duck's own answer arriving back through its own microphone
after it stopped, which without a guard reads as a new question.

### Speech backend

Synthesis is HTTP; the Donald voice is local. Both halves are needed and neither substitutes
for the other.

```bash
node src/index.js doctor                 # speak.backend: FAIL if the service is unreachable
node src/index.js listen --wav /tmp/take.wav
DUCK_TTS_URL=http://127.0.0.1:8080 node src/index.js start
```

| Key | Default | Note |
|---|---|---|
| `tts.url` | set by `DUCK_TTS_URL` | only engine; no local fallback exists |
| `tts.rate` | `1.0` | larger = slower (service `speed` is its reciprocal) |
| `tts.semitones` | `7` | the character: rubberband pitch shift with formants |
| `tts.vibrato` | `20` cents | measured, was 45 - see below |
| `tts.rasp` | `0.012` | measured, was 0.022 |
| `tts.boostDb` | `5` | kept for taste: no measurable CER effect |
| `tts.httpTimeout` | `10` s | per sentence |

Measured on 2026-12-28 through the resident worker: `synth_ms` 149 and 150 for two
sentences of one answer, `tts: requests=3 ok=3 fallback=0 backend=http`, `first_audio`
784 ms end to end with the board playing the file. Synthesis cost per sentence is 161-276 ms
including the DSP and the gain stage, so the network round trip is inside the budget the
local pipeline used to consume - and the host CPU no longer does synthesis at all.

The intelligibility numbers and the reason the defaults moved are in
`speak/README.md` §0.5; the short version is that vibrato (a moving formant) measurably cost
understanding and the 2.5 kHz lift did not, which is the opposite of what the parameters
looked like on paper.

**Known limit that is not the duck's fault**: the service mis-articulates English words
inside Chinese sentences (`radxa` -> `Rex`, `volume` -> 闹钟). The un-shifted reference row
scores the same, so no DSP setting fixes it; the only levers are rewriting the text or a
separate English voice, and there is now only one voice.

### Eyes

The duck has one camera and two ways to get a picture out of it. They differ in what
they cost the rest of the house.

| backend | what it touches | cost |
| --- | --- | --- |
| `grab` (works today) | stops the vendor `mediad`, takes 4 frames, starts it again | the vendor web viewer blinks for about a second; ~2.2 s per frame |
| `webrtc` (built, unverified on the wire) | opens a media session to `mediad` on `:8443`, nothing is stopped | no side effect at all; needs a machine on the LAN |

`grab` is the default-off working path because it only needs SSH, which this project
already has. `webrtc` is the target: `mediad` offers, we answer, the H.264 depacketizer
(`src/camera/h264.js`) reassembles frames and ffmpeg decodes one to JPEG. Its signalling
and SDP are verified against the live `mediad`; the media plane has never completed a
DTLS handshake, because the sandbox this is developed in has no LAN address of its own
(only `172.17.0.1/31`) to advertise in its ICE candidates. It is not a code bug and it
needs ~10 minutes on a machine that holds a LAN address of its own to settle.

Manual run, from a shell in the repo:

```bash
cd /c/Users/ele/Tea/home/duck/duck-ai
# nothing to point at: scripts, the VAD model and the SSH library are all in this directory
# no need to set DUCK_CAMERA_BACKEND: eyes are on by default; set it to `off` to blind the duck

node src/index.js doctor                             # check SSH, LLM, camera
node src/index.js look                               # take one frame, describe it
node src/index.js look 我左手边是什么                   # same, with a question
node src/index.js ask 把音量调到六十                     # text only, no camera involved
node src/index.js start                              # the voice loop, eyes attached
```

In `start`, a question that asks about the surroundings (`看到`, `看看`, `what can you
see`, ...) takes a frame before the question is asked; everything else does not. That is
a keyword gate in front of a 2.2-second capture that restarts a vendor service, so it
errs toward not looking: a missed keyword costs a duck that says it did not look, a false
positive costs one wasted frame.

What it sees right now (verified against a real frame, not a fixture): a wardrobe, a
bed with heart-patterned bedding, a white box, purple curtains - answered in Chinese or
English to match the question, in duck voice when the speaker is on.

Three things the eye does that are easy to miss:

- **The frame is rotated.** The sensor sits a quarter turn off and `mediad` does not
  correct it; the vendor page fixes it in CSS, which corrects the picture for a human
  and leaves a vision model looking at a sideways room. `DUCK_CAMERA_ROTATE` (`90`)
  rotates on our side, in degrees (`0`/`90`/`180`/`270`) rather than ffmpeg's transpose
  indices. A missing ffmpeg costs the rotation, not the frame - and the log says so.
- **A failed look is announced as failed.** If no frame arrives, the model is told in
  as many words that its eyes are not working, so it says so. Without that line, a model
  that has been told it has eyes describes the room from the conversation and sounds
  completely sure of itself, which is worse than being blind.
- **The first frames off a cold sensor are under-exposed.** `scripts/board_grab.sh`
  takes 4 buffers (~130 ms) and keeps the last, because the auto-exposure loop needs
  those frames to converge. `num-buffers=1` gets a black picture that looks like a bug
  in the camera code.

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

### What the model was asked, and what it said

The console is the only log sink (D: F14), so both sides of every model call are printed there:

```
▶ llm.in   msgs=3 chars=560 img=1 answer_lang=zh
    │ system: [186B collapsed, llm.logSystem=1 prints it]
    │ system: [366B collapsed, llm.logSystem=1 prints it]
    │ user: 看看你眼前有什么 [image/jpeg ~29361B, not printed]
◀ llm.out  turn=1 chars=27 spoken=27 raw_chars=29 thinking_chars=0 stop=stop
    │ 我是靓仔，一只机器鸭。
    │ 你可以叫我 guy。
    │ 有啥想聊的？
```

Three rules, all of them there to keep it readable long enough to be used:

* **Images are never printed**, only counted and sized. A frame is ~29 KB of base64, and pasting
  it between the two lines anyone is trying to read is how logging gets switched off. The size
  stays because "the picture did not arrive" is a real failure mode.
* **The persona and the per-turn hints collapse to a byte count** (`DUCK_LLM_LOG_SYSTEM=1` prints
  them). They are re-sent every turn; identical walls of text every turn are noise.
* **Long text is clipped with the remainder counted** (`…+612chars`), never silently.

`llm.out` reports `chars` and `spoken` as **visible** characters (whitespace removed) precisely so
they can be compared: equal means nothing was lost, a gap means content did not reach the speaker.
The answer itself is printed in full -- `llm.logMaxChars` clips the *input* transcript only.

### Nothing is held back, and the one limit that stays is loud

By default the duck says the entire answer. Two limits used to prevent that and neither is
invisible any more:

* **`speak.maxSentences` defaults to 0 = no limit.** It used to be 3, which quietly swallowed the
  end of every answer; the reason it existed is real (the persona politely asks for three and the
  model ignores them -- one measured turn produced thirteen chunks, ~50 s of duck answering a
  two-character mis-hearing), so the mechanism stays and `DUCK_SPEAK_MAX_SENTENCES=3` still works.
  The persona's own 「一次不超过三句」 was removed with it: a limit that lives only in a prompt
  truncates answers without leaving a trace in any log.
* **`llm.maxTokens` is 1024, not removed.** Omitting the parameter does not mean unlimited: the
  endpoint applies *its* small default and nothing here can see it. 96 (the old value) was about
  sixty Chinese characters -- shorter than a normal answer. If the ceiling is ever hit, the stop
  reason is printed every turn (`stop=length`) and `brain.turn.length_capped` warns, because a
  truncation that looks like a finished answer becomes a bug report about the duck answering in
  fragments.

## Configuration

Precedence: process env > `DUCK_ENV_FILE` > `duck-ai/.env` > `~/.config/duck/duck.env` >
defaults. All keys and their env names are listed in [`.env.example`](.env.example). Nothing is
found by probing parent directories: where an operator keeps their secrets is an installation
fact, and encoding it in source meant this program could only run next to one particular folder.

**A key in `.env` is not automatically visible to the scripts we start.** `.env` is parsed into a
config object; `scripts/bt_ensure.sh` and the SSH library read the *environment*. The bridge is
`src/transport/childEnv.js` -- one mapping, used by every spawn site -- and a key that is missing
from it produces the worst kind of symptom: the value is in the file, and the program says it is
not set. That is how `start airpods` reported "no headset MAC address" on a machine where
`DUCK_BT_MAC` had been in `.env` for days, and `test/childEnv.test.js` is written so the two
directions of that mistake are mechanical failures, not discoveries: every variable a shipped
shell script reads must be supplied, and every variable supplied must be read by something.

The knobs that matter most:

- `DUCKVOL` (default `0.60`) - `0.40` is too quiet across the room, `0.70` makes
  the duck hear its own speaker and answer itself.
- `DUCK_CAMERA_BACKEND` (`grab` by default) - `off` refuses honestly, `grab`
  restarts the vendor `mediad` per frame, `webrtc` is the non-invasive target.
- `DUCK_SERVO_ENABLED` (`0`) - stays off until the operator confirms the battery
  swap; head movement is not enabled by any code path by default.
- `DUCK_LOG_LEVEL` (`info`) - `debug` adds per-command SSH timings.
- `DUCK_TTS_RESIDENT` (`true`) - keep the Donald DSP worker (pitch, formants, vibrato, gain,
  all Node now) alive between sentences: 1063 ms -> 113-276 ms per sentence, because the cost
  being saved is process startup, not synthesis. Synthesis itself is one HTTP round trip either
  way and nothing here holds a voice model.
- `DUCK_LISTEN_WAIT_SOURCE_S` (`90`) - how long an exclusive headset session may sit deaf
  waiting for the earbuds instead of failing at startup. Needs `listen.inputWatch`: with the
  router off nothing would ever open the capture, so the wait would be a guaranteed timeout.
  `0` = fail immediately.
- `DUCK_BT_MAC` - which earphones this duck owns. Hardware, so no default; `scripts/bt_ensure.sh`
  asks for it instead of containing it.
- `DUCK_BT_ENSURE` (`false`) - whether the *startup* phase pages the earbuds for up to
  `btBudgetMs(rounds, each)` before the session begins. Off, because that wait is dead air in
  front of a person who wants to talk, and the router already handles the case that matters:
  it switches to the headset when its input node appears. Turn it on for one situation the
  router cannot reach - buds that are awake but whose audio link is being held by a phone.
  With it off, nothing in this program will ever `connect` a headset that is switched off, and
  `start airpods` therefore exits rather than falling back to the onboard mic.
- `DUCK_TTS_URL` - the speech service, and the **only**
  speech engine. There is no local model behind it: unreachable service = every sentence
  fails with the service's own error, and `doctor` reports FAIL rather than WARN, because
  "degraded voice" would be a lie about a mute duck.
- `DUCK_TTS_RATE` (1.0) - **larger = slower**, the piper-era meaning kept on purpose. The
  service's `speed` means the opposite; the inversion lives in one function
  (`http_tts.rate_to_speed`) and its direction is asserted numerically in `test/tts.test.js`,
  because getting it backwards produces no error, only a duck that talks too fast forever.
- `DUCK_TTS_VIBRATO` (20), `DUCK_TTS_RASP` (0.012), `DUCK_TTS_BOOST_DB` (5) - the part of
  Donald's recipe that trades character against intelligibility. The defaults are what
  `speak/scripts/tts_clarity.py` measured (speak -> ASR -> CER over 39 sentences), not
  donald.py's argparse defaults, which predate that measurement: the old values scored
  3.0% CER against 2.0% now.
`DUCK_TTS_MODE` (`donald`) - `board` synthesises here and pushes one clip, playing
  on the board: measured first audio 8091 ms -> 1407 ms median. Not the default yet;
  it has to stay stable over many turns first.
- `DUCK_LISTEN_INPUT` (`auto`) - `auto` tries the headset then the built-in mic;
  `onboard` / `airpods` force one.
- `DUCK_CAMERA_BACKEND` (`grab`) - `grab` restarts the vendor `mediad` per frame,
  `webrtc` is the non-invasive target (see Eyes). `off` means the duck is told it cannot
  see, which is not the same as it having no opinion about what it sees.
- `DUCK_CAMERA_ROTATE` (`90`) - degrees, applied before the shrink to
  `DUCK_CAMERA_MAX_EDGE` (`640`). `0` keeps the sensor's sideways geometry on purpose.
- `DUCK_VISION` (`true`), `DUCK_VISION_AUTO` (`true`) - the first is the whole feature,
  the second only the "this question is about the room" keyword gate. `look` ignores both
  gates for the frame it asks for, and still refuses to send a frame over
  `DUCK_VISION_MAX_BYTES` (`400000`).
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
- **Nothing in the speech path may depend on the current directory.** The reason was
  concrete: piper resolved its Chinese g2pW model relative to the cwd and, when it was
  missing, started a 134 MB download - which is not an error message but 25-200 s of
  silence in the middle of a sentence. Moving synthesis to the service removed that
  hazard; the worker still chdirs to its own empty directory, not because something needs
  it now but so a re-added path dependency cannot come back unnoticed.
- **A protocol line is one JSON object, and stdout is reserved for it.** The workers'
  dependencies print progress on stdout (the python oracles still do; `sherpa-onnx-node`
  logs on stdout too), so a worker keeps stdout aside and forwards chatter to stderr.
  And the request id travels *inside* the request body - an id that only exists on the
  caller's side matches nothing and every request waits for its timeout.

## Tests

```bash
npm test        # = node --test (no path argument on a mounted directory), 275 tests,
                # no board and no network needed; one test skips when DUCK_ARCHIVE is unset
```

Three of these tests are worth naming because they check things that are otherwise easy to
lose. `test/vad.test.js` runs the shipped VAD worker over a recorded real conversation and
compares the segments against truth captured *before the Node worker existed* - a port that
agrees with itself but cuts sentences in new places is exactly what that test exists to
catch. `test/childEnv.test.js` runs the real `bt_ensure.sh` against a fake and asserts the
MAC arrives, because a config key that is parsed into an object is not the same thing as a
variable a spawned script can read. `test/cues.test.js` asserts that the words in the two
recorded Bluetooth prompts are the words the code believes it said, because a pre-baked clip
is the one part of the voice chain that can disagree with its own transcript in silence: the
text lives in a table, the sound lives in a file, and nothing at runtime compares them.

The voice-loop tests run against fakes, so half-duplex, stop words, truncation and "a dead
turn must show up in the numbers" are all checked without a board, a model or a person. The
HTTP recogniser tests pin the request/response shapes on both sides of the wire - the
sentence boundaries come from our VAD now, so the thing that can drift is the contract with
the service, not a line protocol we also control. The synthesis-worker tests script a
fake worker process, because the parts that matter - a worker that stops answering, one
that dies mid-sentence, one that never starts - cannot be produced on demand from the
real one, and each of them has to end with the duck still speaking.

The board-facing paths are covered with stubs; `test/transport.test.js` checks the
SSH shim by parsing it and reading back its `probe` output, so a typo that would
silently disable mux reuse is caught offline.

## English recognition

```bash
python3 latency/make_en_samples.py        # dev-only: service speech, resampled to 16 kHz mono
                                          # (the program itself needs no python; see Requirements)
DUCK_TURNS_DIR=/tmp/duck_en_samples DUCK_TTS_MODE=none node latency/turns.mjs 8
```

Measured 2026-12-27 on synthesised speech: 6 usable utterances, 6 recognised
(`what is the weather today` -> `What is the weatherer today?`, one artefact), TTFA
P50 537 ms. Synthesised audio covers framing, VAD, both engines and the answer loop;
it does not cover accent, disfluency or a room, so **human English audio is still
untested** and a clean run here must not be reported as "English works". The speech
service answers at 22050 Hz and there is no ffmpeg in this sandbox, so the resampling is linear
interpolation in the generator - it aliases a little above 8 kHz, which is a
deliberate, stated trade rather than an unknown.
