/**
 * Configuration resolution: process env > .env (repo) > config.json > defaults.
 *
 * Every value carries the source it came from, because `duck-ai start` must print
 * the effective config at boot (requirement F11 + F14) and a wrong SSH host or
 * volume is far easier to spot when the output also says where it was set.
 * Secrets are masked in that dump and in every log line (F14: only the console is
 * a sink, so anything printed can end up pasted into a bug report).
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))

/**
 * Key -> environment variable + default.
 * kind: int|float|bool controls string coercion.
 * env is the documented primary name (see .env.example); envAlias lists the
 * legacy names the shell scripts already use, so one export works for both.
 */
export const DEFAULTS = {
  // No default: this is a tunnel hostname that only resolves for this installation, and the
  // rule for this repository is that installation facts (addresses, hostnames, credentials)
  // live in `env/duck.env` one directory up. `doctor` and `validate` say so when it is empty.
  'board.host': { env: 'DUCK_HOST', def: '' },
  // No default on purpose. The login name is not a secret by itself, but on this board it
  // happens to be the same string as the sudo password, and the rule for this repository is
  // that credentials live outside it (see `env/duck.env`, one directory up). Empty means "set
  // DUCK_USER"; `doctor` says so rather than letting ssh fail on `ssh @host`.
  'board.user': { env: 'DUCK_USER', def: '' },
  'board.port': { env: 'DUCK_SSH_PORT', def: 22, kind: 'int' },
  'board.sshPassword': { env: 'DUCK_SSH_PASSWORD', def: '', kind: 'secret' },
  // The board needs a password for sudo (stopping the vendor camera service). It used to be
  // typed into src/camera/capture.js, which put it in a pushed file and in git history. It is
  // read from here or from the askpass program above; nothing in this repository carries it.
  'board.sudoPassword': { env: 'DUCK_SUDO_PASSWORD', def: '', kind: 'secret' },
  'board.askpass': { env: 'DUCK_ASKPASS', def: '' },

  'audio.volume': { env: 'DUCKVOL', def: 0.6, kind: 'float' },
  'audio.mic': { env: 'DUCK_MIC', def: 'auto' },
  'audio.boardDir': { env: 'DUCK_BOARD_TMPFS_DIR', def: '/run/user/1000/duck-ai' },
  'audio.guardS': { env: 'DUCK_GUARD_S', def: 0.5, kind: 'float' },
  // donald = synthesize and play; synth-only = synthesize only (--no-play, same
  // cost minus the speaker, for latency runs); none = do not touch the board at
  // all, which is how the model and the splitter get measured without audio.
  // (donald     = run_donald.sh did synth+push+play itself: one process, four un-reused
  //              SSH round trips, 8.1 s to first audio. Removed with the python chain it
  //              ran; an env that still says `donald` maps to `board` with a warning.)
  // board      = synthesise here, then push and play over the multiplexed pool
  //              (three fewer round trips, first audio timed at play start).
  // synth-only = synthesise, stay silent (same cost profile minus the speaker).
  // none       = do not touch the board at all: how the model and the splitter get
  //              measured without audio in the loop.
  // `board` is the default now: synthesise once here, push a single clip, play on the
  // board. Measured first audio 8091 ms -> 943 ms P50 across three regression runs
  // (~30 turns). It is now the only path there is, not merely the fastest one: the voice is
  // node code in this repo, so there is no second implementation left to fall back to.
  'tts.mode': { env: 'DUCK_TTS_MODE', def: 'board' },
  // Speech synthesis is the HTTP service, and there is no local engine behind it. The
  // worker asks it for every sentence; if the service is down the sentence fails and says
  // so. Keeping piper as a silent fallback was considered and rejected: the duck's voice
  // would change by itself whenever the network hiccuped, and "which voice said that"
  // stops being answerable from the log.
  // No default, same rule as board.host: the service address is an installation fact. The
  // voice has no local fallback (D12), so an empty URL here means a mute duck, and validate()
  // reports it as a problem instead of quietly substituting an address it no longer knows.
  'tts.url': { env: 'DUCK_TTS_URL', def: '' },
  // `rate` keeps its piper-era meaning: **larger = slower**. The service's `speed` means
  // the opposite, and the inversion lives in http_tts.rate_to_speed(). Getting this
  // backwards does not error, it just talks at the wrong tempo, which is why the direction
  // is asserted numerically in test/tts.test.js.
  'tts.rate': { env: 'DUCK_TTS_RATE', def: 1.0, kind: 'float' },
  'tts.httpTimeout': { env: 'DUCK_TTS_HTTP_TIMEOUT', def: 10, kind: 'float' },
  // Resident worker: the DSP chain and its numpy warm-up stay loaded between sentences.
  // Synthesis is remote now, but the worker is still what keeps the pitch shift, the gain
  // stage and its assertions off the critical path (measured 160-230 ms warm vs 1063 ms
  // through three fresh interpreters).
  'tts.resident': { env: 'DUCK_TTS_RESIDENT', def: true, kind: 'bool' },
  'tts.worker': { env: 'DUCK_TTS_WORKER', def: '' },
  'tts.node': { env: 'DUCK_TTS_NODE', def: '' },
  'tts.rubberband': { env: 'DUCK_TTS_RUBBERBAND', def: '' },
  'tts.daemonTimeout': { env: 'DUCK_TTS_DAEMON_TIMEOUT', def: 25, kind: 'float' },
  // Donald's recipe. vibrato and rasp are the two parameters that cost intelligibility
  // (a moving formant and added noise), so they are config rather than constants and the
  // defaults come from speak/scripts/tts_clarity.py, which scores the voice by running it
  // back through ASR. donald.py's own argparse defaults predate that measurement.
  'tts.semitones': { env: 'DUCK_TTS_SEMITONES', def: 7.0, kind: 'float' },
  'tts.timing': { env: 'DUCK_TTS_TIMING', def: 1.0, kind: 'float' },
  'tts.vibrato': { env: 'DUCK_TTS_VIBRATO', def: 20.0, kind: 'float' },
  'tts.rasp': { env: 'DUCK_TTS_RASP', def: 0.012, kind: 'float' },
  'tts.boostDb': { env: 'DUCK_TTS_BOOST_DB', def: 5.0, kind: 'float' },
  'audio.peak': { env: 'DUCK_AUDIO_PEAK', def: 0.95, kind: 'float' },
  'transport.playTimeout': { env: 'DUCK_PLAY_TIMEOUT', def: 60, kind: 'float' },

  // Listening. The board only ever captures; recognition happens in a service over HTTP, so
  // the only model this program touches is the 2 MB voice-activity detector that decides where
  // a sentence ends (the service is stateless per request and is never told about time).
  //
  // Removed with the local pipeline: asr.chunkMs, asr.frameMs, asr.python, asr.extraArgs,
  // asr.lang, asr.refine, asr.backend. A key that configures a program no longer started is not
  // a setting, it is a way for an operator to change nothing and believe they changed something.
  'asr.latencyMs': { env: 'DUCK_ASR_LATENCY', def: 160, kind: 'int' },
  // Interpreter for the VAD worker. Empty means "this process's own node".
  'asr.node': { env: 'DUCK_ASR_NODE', def: '' },
  // Where `vad/silero_vad.onnx` lives. Empty means this repository's own models/. The env name
  // is the one the local pipeline used, so one export serves both worlds.
  'asr.modelDir': { env: 'DUCK_ASR_DIR', def: '' },
  'listen.seconds': { env: 'DUCK_LISTEN_SECONDS', def: 8, kind: 'float' },
  // auto = headset first, built-in mic as fallback (sourcePlan carries the numbers)
  'listen.input': { env: 'DUCK_LISTEN_INPUT', def: 'auto' },
  // Connect the headset at startup instead of noticing that it is not connected. **Off by
  // default since 2027-01-01**: a startup that spends 135 s paging an earbud that is in a
  // pocket is a duck that answers to nobody, and the retries never produced anything the
  // event-driven mic router cannot do better -- the router switches to the headset the moment
  // its input node appears, which is the same moment a connect would have made it appear,
  // without blocking the session on it. What switching this on buys is the case the router
  // cannot reach: an earbud that is awake but still held by the phone. Explicit headset input
  // (`start airpods`) gets three rounds, `auto` gets one, budget = btBudgetMs(rounds, each).
  'listen.btEnsure': { env: 'DUCK_BT_ENSURE', def: false },
  // Which earphones this duck owns. A hardware fact, so it has no default and does not live in
  // a script: bt_ensure.sh used to contain the address, which is how "the repository describes
  // the protocol" quietly turns into "the repository describes one person's duck". Read from
  // .env and handed to the script through the environment (src/transport/childEnv.js) -- a
  // config value that is never exported is invisible to every script we spawn.
  'headset.mac': { env: 'DUCK_BT_MAC', def: '' },
  // Empty means "ask the mode", and it has to stay empty: these two used to default to 3/12,
  // which silently overrode `planBtEnsure`'s per-mode numbers -- a *configured* program always
  // has the keys, so `?? 1` never fired and `auto` paged the earbuds for the strict three
  // rounds (up to ~3 minutes of dead air) before falling back to the board mic it was
  // allowed to use in the first place.
  'listen.btRounds': { env: 'DUCK_BT_ROUNDS', def: '' },
  'listen.btEach': { env: 'DUCK_BT_EACH', def: '' },
  'listen.btScript': { env: 'DUCK_BT_ENSURE_SCRIPT', def: '' },
  'listen.keepalive': { env: 'DUCK_LISTEN_KEEPALIVE', def: true, kind: 'bool' },
  // Mid-session microphone routing. The headset is a shared device that connects and leaves
  // on its own, so picking once at startup is wrong in both directions; see micRouter.js.
  'listen.inputWatch': { env: 'DUCK_LISTEN_INPUT_WATCH', def: true, kind: 'bool' },
  // How long an exclusive headset session may sit, deaf, waiting for the earbuds to appear
  // instead of exiting the moment the startup probe finds nothing. Waiting is not falling
  // back: the onboard mic stays gated off and the router opens the capture the instant a
  // headset node shows up and measures well.
  //
  // Default is -1: WAIT FOREVER. The 90 s window that shipped first was still a program
  // quitting on its own, and the operator's constraint is the opposite one -- the duck is
  // standing in a room and is supposed to still be there when the earbuds come back. An
  // unbounded wait is only dangerous when it is also SILENT, so the bound was replaced by
  // a heartbeat (listen.waitBeatS) that says which of the two waiting states we are in:
  // no headset node at all, or a node that exists and cannot be measured through (a link
  // parked on a2dp-sink). The second one is the real fault in this area and it now waits
  // OUT LOUD. 0 restores the fast failure; a positive number bounds it.
  // Needs listen.inputWatch: with the router off nothing would ever open the capture, so
  // waiting would be a guaranteed nothing.
  'listen.waitSourceS': { env: 'DUCK_LISTEN_WAIT_SOURCE_S', def: -1, kind: 'float' },
  // How often the wait proves it is alive: one line naming the state, how long so far, and
  // that the onboard mic is still muted by us. Silence is what made the bounded version
  // feel safe, and silence is also what makes a live process indistinguishable from a dead
  // one on a console-only log (F14).
  'listen.waitBeatS': { env: 'DUCK_LISTEN_WAIT_BEAT_S', def: 30, kind: 'float' },
  'listen.inputPollS': { env: 'DUCK_LISTEN_INPUT_POLL_S', def: 5, kind: 'float' },
  'listen.switchProbeS': { env: 'DUCK_LISTEN_SWITCH_PROBE_S', def: 1.5, kind: 'float' },
  // Below this peak a probe window is digital zero, not a quiet room.
  'listen.deafPeak': { env: 'DUCK_LISTEN_DEAF_PEAK', def: 400, kind: 'int' },
  // A candidate is refused when it is this much deader than the mic already in use, on both
  // rms and voiced share. Relative because no absolute number survives a quiet room.
  'listen.deaderRatio': { env: 'DUCK_LISTEN_DEADER_RATIO', def: 0.3, kind: 'float' },
  'listen.refuseCooldownS': { env: 'DUCK_LISTEN_REFUSE_COOLDOWN_S', def: 20, kind: 'float' },
  // How many consecutive polls of pure digital zero on the microphone IN USE count as "that
  // route went deaf under us". A live analogue mic always has nonzero hiss, so exact zeros are
  // not a quiet room; they are a dead route. The windows come from the audio stream itself, so
  // the verdict lands ~3 s after the route dies regardless of how often we poll.
  'listen.deafStreak': { env: 'DUCK_LISTEN_DEAF_STREAK', def: 3, kind: 'int' },
  // Ask PipeWire to push node changes (`pw-dump -m` over the existing SSH stream) instead of
  // polling for a headset. The event only decides WHEN to look; the candidate is still measured
  // before it is trusted, because "蓝牙已连接" and "麦克风在听" are separate facts.
  'listen.inputEvents': { env: 'DUCK_LISTEN_INPUT_EVENTS', def: true, kind: 'bool' },
  // The poll becomes a watchdog once events are live: it exists to cover a silently hung event
  // stream, which nothing else can detect (an idle PipeWire is silent too).
  'listen.eventPollS': { env: 'DUCK_LISTEN_EVENT_POLL_S', def: 45, kind: 'float' },
  // SCO 保活刚起来时先等这么久再量耳机：HFP 上行要 1-3 秒才打开，立刻量会量到数字零。
  'listen.warmSettleMs': { env: 'DUCK_LISTEN_WARM_SETTLE_MS', def: 2500, kind: 'int' },
  // `start airpods` additionally mutes the onboard source on the board, so nothing else on the
  // machine can hear through it while the duck believes it is listening through the earbuds.
  'listen.exclusiveGate': { env: 'DUCK_LISTEN_EXCLUSIVE_GATE', def: true, kind: 'bool' },
  // Say out loud when the ears change. The cues are pre-baked clips (assets/cues, baked by
  // tools/bake_cues.mjs with the same Donald recipe), NOT live synthesis: a status cue that
  // depends on a network service cannot report the network, and a cue that takes 1.3 s to
  // start has already been noticed by the person. They fire on the router's COMMIT edges, not
  // on a raw BlueZ "connected" -- see src/speak/cues.js.
  'speak.btCues': { env: 'DUCK_SPEAK_BT_CUES', def: true, kind: 'bool' },
  // 开机固定那一句（烤好的"娃哦，刚睡醒"）。整套提示音关掉时它也不响。
  'speak.bootWake': { env: 'DUCK_SPEAK_BOOT_WAKE', def: true, kind: 'bool' },
  // 先等一会再开口：ready 那行和"耳机正好此刻连上"都想用喇叭，交给 cueWaitS 排队不如先让一让。
  'speak.bootWakeDelayS': { env: 'DUCK_SPEAK_BOOT_WAKE_DELAY_S', def: 2, kind: 'int' },
  // A link that flaps must not turn the duck into a broken record: one cue per id per window.
  'speak.cueDebounceS': { env: 'DUCK_SPEAK_CUE_DEBOUNCE_S', def: 5, kind: 'float' },
  // The duck does not talk over itself, but it also does not queue forever: a cue that lands
  // after this is dropped and logged, because a late "蓝牙连上了" is misinformation about now.
  'speak.cueWaitS': { env: 'DUCK_SPEAK_CUE_WAIT_S', def: 8, kind: 'float' },
  // Override only. Empty means "the bt_keepalive.sh shipped in this repository's scripts/",
  // which is what almost everyone wants; a required-but-undocumented path is how a shipped
  // script ends up looking like a missing dependency.
  'asr.keepaliveScript': { env: 'DUCK_KEEPALIVE_SCRIPT', def: '' },
  'asr.keepalivePath': { env: 'DUCK_KEEPALIVE_PATH', def: '/tmp/bt_keepalive.sh' },
  'audio.echoSim': { env: 'DUCK_ECHO_SIM', def: 0.75, kind: 'float' },

  'asr.minSilence': { env: 'DUCK_ASR_MIN_SILENCE', def: 0.35, kind: 'float' },
  'asr.maxSpeech': { env: 'DUCK_ASR_MAX_SPEECH', def: 15, kind: 'float' },
  // No default, and no way to run without it: the address of the speech-recognition service is
  // an installation fact, like board.host. There is deliberately no fallback to a local model --
  // see the note at the top of this file about what happens when a "just in case" second
  // implementation stops being tested.
  'asr.api.url': { env: 'DUCK_ASR_API_URL', def: '' },
  // auto is right for this duck (it hears both languages and the model is told to
  // decide); zh/en are there because a misdetected language brings the wrong script.
  'asr.api.language': { env: 'DUCK_ASR_API_LANG', def: 'auto', enum: ['auto', 'zh', 'en'] },
  'asr.api.timeoutMs': { env: 'DUCK_ASR_API_TIMEOUT', def: 15000, kind: 'int' },
  // Audio leaving this machine is sliced at the VAD's own boundaries plus these margins
  // and nothing else: no gain, no denoise, no resample, no correction of the returned
  // text. The margins are the anti-truncation contract. Measured on the reference corpus,
  // the VAD's edges sit ~0.4 s *inside* the real speech (it reported 6.27-8.93 s for a
  // sentence that ran 5.67-9.53 s), so a request cut at the VAD's own numbers loses the
  // first and the last syllable. 0.5 s each side is the margin the 3.9 % CER measurement
  // was taken with.
  'asr.api.prerollMs': { env: 'DUCK_ASR_PREROLL', def: 500, kind: 'int' },
  'asr.api.tailMs': { env: 'DUCK_ASR_TAIL', def: 500, kind: 'int' },
  // One spoken sentence arrives as several VAD marks whenever the speaker pauses for
  // breath (the corpus's digit string splits into four). Windows closer than this are
  // sent as one request; it must stay >= preroll + tail - 0.3 for the overlap to merge.
  'asr.api.mergeMs': { env: 'DUCK_ASR_MERGE', def: 700, kind: 'int' },
  // Long audio is where the service starts repeating its own opening sentences, so a
  // runaway mark is cut rather than sent whole.
  'asr.api.maxSeconds': { env: 'DUCK_ASR_MAXSEC', def: 20, kind: 'int' },
  // How far back the raw capture ring can reach for a slice. Must exceed
  // preroll + tail + maxSeconds, or windows fail to slice out of it (loudly -- see
  // asr.http.slice).
  'asr.api.keepSeconds': { env: 'DUCK_ASR_KEEPSEC', def: 90, kind: 'int' },
  'vad.threshold': { env: 'DUCK_VAD_THRESHOLD', def: 0.5, kind: 'float' },
  'vad.minSpeech': { env: 'DUCK_VAD_MINSPEECH', def: 0.1, kind: 'float' },
  'vad.frameMs': { env: 'DUCK_VAD_FRAME_MS', def: 60, kind: 'int' },

  // No default: an IP that only exists on this LAN is an installation fact, not a code default.
  'llm.base': { env: 'DUCK_LLM_BASE', def: '' },
  'llm.model': { env: 'DUCK_LLM_MODEL', def: 'qwen3.8-flash-next' },
  'llm.key': { env: 'DUCK_LLM_KEY', def: 'EMPTY', kind: 'secret' },
  // Cap on the model's own answer. Not removed, deliberately: with this parameter omitted the
  // endpoint applies *its* default, which is small and not visible from here -- an invisible
  // limit is worse than a visible one. 96 (the old default) was ~60 Chinese characters, which
  // cut ordinary answers off mid-sentence; 1024 is roughly 800 汉字, far past anything the duck
  // should say out loud. And if it is ever reached, `brain.turn.length_capped` says so: see
  // _onEvent.
  'llm.maxTokens': { env: 'DUCK_LLM_MAX_TOKENS', def: 1024, kind: 'int' },
  'llm.temperature': { env: 'DUCK_LLM_TEMPERATURE', def: 0.3, kind: 'float' },
  'llm.reasoning': { env: 'DUCK_LLM_REASONING', def: 'none' },
  'llm.timeout': { env: 'DUCK_LLM_TIMEOUT', def: 20, kind: 'float' },
  'llm.contextWindow': { env: 'DUCK_LLM_CONTEXT_WINDOW', def: 32768, kind: 'int' },
  // F14 says the console is the only sink, so what the model was handed and what it said back
  // has to be readable there: "the duck answered wrong" is undiagnosable without seeing the
  // prompt it actually answered. Images are always replaced by a size note -- a frame is 39 KB
  // of base64 and would push ten screens of noise between the two lines anybody is reading.
  'llm.logInput': { env: 'DUCK_LLM_LOG_INPUT', def: true, kind: 'bool' },
  'llm.logOutput': { env: 'DUCK_LLM_LOG_OUTPUT', def: true, kind: 'bool' },
  // The persona is re-sent every turn and is ~700 chars; collapsing it to a length keeps the
  // turn readable while still proving the hint went in. 1 to print it too.
  'llm.logSystem': { env: 'DUCK_LLM_LOG_SYSTEM', def: false, kind: 'bool' },
  'llm.logMaxChars': { env: 'DUCK_LLM_LOG_MAX_CHARS', def: 600, kind: 'int' },

  'ctx.window': { env: 'DUCK_CTX_WINDOW', def: 6, kind: 'int' },
  // Budget for the whole prompt history *including* the persona, because trimContext
  // counts the persona (it has to -- it sits at messages[0] and is never cut). The old
  // 300 was smaller than the persona alone (303 chars), so every request was trimmed
  // down to the single exchange being answered: a duck with no memory of the sentence
  // it is replying to, and no log line to show why. 1200 ≈ persona + 6 short turns.
  'ctx.chars': { env: 'DUCK_CTX_CHARS', def: 1200, kind: 'int' },
  'steer.mode': { env: 'DUCK_STEER_MODE', def: 'steer' },
  // F5: when the question is English, send one extra system line saying "answer in
  // English". The persona already asks for that and models drop such instructions when
  // they are inconvenient -- the three-sentence rule measured eleven -- so compliance is
  // both reinforced and measured. off = persona only, which is the control group in
  // latency/lang.mjs, not a recommendation.
  // Measured 2026-12-28 with latency/lang.mjs against the configured endpoint: the
  // persona alone follows the language 12/12, and adding this directive is also 12/12 --
  // it buys nothing here, so it is off by default rather than kept as unearned
  // insurance. Turn it on when a model swap makes brain.langMismatch nonzero.
  'lang.directive': { env: 'DUCK_LANG_DIRECTIVE', def: false, kind: 'bool' },
  // Extra stop words. The built-in ones are exact by design and are
  // not configurable, because CER is 10.5% and fuzzy interrupts make the duck
  // answer its own speaker.
  // (barge.* keys were removed with barge-in itself: a config key that selects a mode no
  // backend can perform is a switch with no wire behind it. See loop.js for the reason and
  // for what the duck can and cannot hear while it is talking.)
  // Echo guard on finals. A recognition request sent while the duck was still talking can
  // land after it stopped, and the speaker-busy gate cannot see it -- its content is the
  // duck's own answer. A final that replays this much of what the duck just said is the
  // microphone hearing the loudspeaker, not a person repeating a word. 0 is off.
  'echo.windowMs': { env: 'DUCK_ECHO_WINDOW_MS', def: 8000, kind: 'int' },
  'echo.threshold': { env: 'DUCK_ECHO_THRESHOLD', def: 0.75, kind: 'float' },
  'steer.aliases': { env: 'DUCK_STEER_ALIASES', def: [], kind: 'list' },

  // Sentence-level early release (section 5.3): first cut after a boundary at
  // >= firstMin chars, or after a comma once >= commaMin chars have arrived.
  // Two thresholds on purpose: a full stop releases at >=4 chars, a comma only
  // at >=8 (and only after >=12 have arrived) -- see textstream.js.
  'speak.hardMin': { env: 'DUCK_SPEAK_HARD_MIN', def: 4, kind: 'int' },
  'speak.firstMin': { env: 'DUCK_SPEAK_FIRST_MIN', def: 8, kind: 'int' },
  'speak.commaMin': { env: 'DUCK_SPEAK_COMMA_MIN', def: 12, kind: 'int' },
  'speak.maxChars': { env: 'DUCK_SPEAK_MAX_CHARS', def: 40, kind: 'int' },
  // Per-turn sentence budget. **0 (the default) = no limit**: the duck says everything the
  // model wrote, nothing is cut. The mechanism stays because the reason it was built is
  // measured fact -- the persona politely asked for <=3, the model ignored it, and one turn
  // produced eleven chunks (~50 s of duck answering a two-character mis-hearing). If that
  // starts hurting, set DUCK_SPEAK_MAX_SENTENCES again; it still works, it just no longer
  // defaults to swallowing two thirds of every answer.
  'speak.maxSentences': { env: 'DUCK_SPEAK_MAX_SENTENCES', def: 0, kind: 'int' },

  // Eyes on by default. `off` was the cautious default while the camera path was being
  // debugged, but it failed the wrong way: a session started without the variable is blind,
  // every look answers 「我看不到」, and the only trace is one line in the log -- so the
  // dangerous configuration was the quiet one. An unset variable now means a working duck;
  // DUCK_CAMERA_BACKEND=off is still the explicit way to take the eyes away, and an invalid
  // value still falls back to `off` (with a reported problem) because that is operator error,
  // not an absent default.
  'camera.backend': { env: 'DUCK_CAMERA_BACKEND', def: 'grab' },
  'camera.device': { env: 'DUCK_CAMERA_DEVICE', def: '/dev/video0' },
  'camera.jpegQuality': { env: 'DUCK_CAMERA_JPEG_Q', def: 80, kind: 'int' },
  // The sensor sits a quarter turn off and mediad does not correct it -- the vendor page
  // rotates in CSS. 0 keeps the raw geometry (and looks sideways).
  'camera.rotate': { env: 'DUCK_CAMERA_ROTATE', def: 90, kind: 'int' },
  'camera.width': { env: 'DUCK_CAMERA_WIDTH', def: 640, kind: 'int' },
  'camera.height': { env: 'DUCK_CAMERA_HEIGHT', def: 360, kind: 'int' },
  'camera.grabOut': { env: 'DUCK_CAMERA_GRAB_OUT', def: '/tmp/duck_snap.jpg' },
  // Auto-look: a question that asks about the surroundings grabs a frame first. The
  // persona tells the model it has eyes, and a model with no image to look at will
  // describe its memory of the room instead -- so this is a keyword gate, not a hint.
  'vision.enabled': { env: 'DUCK_VISION', def: true, kind: 'bool' },
  'vision.auto': { env: 'DUCK_VISION_AUTO', def: true, kind: 'bool' },
  // Let the model pull a frame itself. The keyword gate in wantsLook is a zero-latency
  // prefetch, not an understanding of the question: 「我穿的什么颜色」 has no look word and no
  // pointer, and no keyword list closes that gap without grabbing the camera for half of
  // every conversation. This switch adds `duck_look` to the request so the model decides.
  'vision.tool': { env: 'DUCK_VISION_TOOL', def: true, kind: 'bool' },
  'vision.maxBytes': { env: 'DUCK_VISION_MAX_BYTES', def: 400000, kind: 'int' },
  // How long a scene stays "the topic" after a frame. Follow-ups (「那右边呢？」) carry no look
  // word and are still about what the duck is looking at, but they must not justify restarting
  // the vendor camera service in an unrelated conversation, so they only count inside this
  // window. 45 s is one look-and-comment exchange, not a whole conversation.
  'vision.topicMs': { env: 'DUCK_VISION_TOPIC_MS', def: 45000, kind: 'int' },

  'camera.cropZoom': { env: 'DUCK_CAMERA_CROP', def: 1, kind: 'int' },
  // mediad's signalling is plain ws on 8443 (not wss): see src/camera/signalling.js.
  'camera.signalPort': { env: 'DUCK_CAMERA_SIGNAL_PORT', def: 8443, kind: 'int' },
  'camera.signalTimeout': { env: 'DUCK_CAMERA_SIGNAL_TIMEOUT', def: 8, kind: 'float' },
  // M4 media plane. The host defaults to the SSH host because the duck's camera is the
  // duck's camera; overriding it is for a board reached somewhere else.
  'camera.host': { env: 'DUCK_CAMERA_HOST', def: '' },
  'camera.ffmpeg': { env: 'DUCK_FFMPEG', def: '' },
  'camera.maxEdge': { env: 'DUCK_CAMERA_MAX_EDGE', def: 640, kind: 'int' },
  'camera.quality': { env: 'DUCK_CAMERA_JPEG_Q2', def: 4, kind: 'int' },
  // Frames collected before decoding: the newest frame is the answer to "what do you see
  // *now*", and one frame is also usually a fragment.
  'camera.settleFrames': { env: 'DUCK_CAMERA_SETTLE_FRAMES', def: 12, kind: 'int' },
  'camera.waitMs': { env: 'DUCK_CAMERA_WAIT_MS', def: 9000, kind: 'int' },
  'camera.decodeTimeoutMs': { env: 'DUCK_CAMERA_DECODE_TIMEOUT', def: 6000, kind: 'int' },

  // ---- body (src/robot/) ----
  // Motion is OFF until someone turns it on (D-4): a duck that can move is a duck that can
  // walk off a table, and every read-only path (health, battery, sense, tof) works without
  // it (D-10). servo.bus/neckId/turnId are gone (D-6): they described a direct servo-bus
  // mechanism duck-ai never had -- motion goes through robotd, not through a bus.
  'servo.enabled': { env: 'DUCK_SERVO_ENABLED', def: false, kind: 'bool' },
  'motion.enabled': { env: 'DUCK_MOTION', def: false, kind: 'bool' },
  'motion.tool': { env: 'DUCK_MOTION_TOOL', def: true, kind: 'bool' },
  'motion.backend': { env: 'DUCK_MOTION_BACKEND', def: 'tunnel' },
  'motion.sock': { env: 'DUCK_ROBOTD_SOCK', def: '/run/robotd.sock' },
  'motion.sockDir': { env: 'DUCK_MOTION_SOCK_DIR', def: '' },
  'motion.tofPort': { env: 'DUCK_TOF_PORT', def: 6091, kind: 'int' },
  'motion.subscribeHz': { env: 'DUCK_ROBOTD_HZ', def: 20, kind: 'int' },
  'motion.maxDurationMs': { env: 'DUCK_MOTION_MAX_MS', def: 4000, kind: 'int' },
  'motion.maxDistance': { env: 'DUCK_MOTION_MAX_M', def: 0.30, kind: 'float' },
  'motion.maxTurnRad': { env: 'DUCK_MOTION_MAX_RAD', def: 1.00, kind: 'float' },
  'motion.cooldownMs': { env: 'DUCK_MOTION_COOLDOWN_MS', def: 800, kind: 'int' },
  'motion.sessionBudgetM': { env: 'DUCK_MOTION_BUDGET_M', def: 1.20, kind: 'float' },
  'motion.battMinPct': { env: 'DUCK_MOTION_MIN_PCT', def: 25, kind: 'int' },
  'motion.battMinVolts': { env: 'DUCK_MOTION_MIN_VOLTS', def: 6.80, kind: 'float' },
  'motion.stopMarginMm': { env: 'DUCK_MOTION_STOP_MM', def: 250, kind: 'int' },
  'motion.settleMs': { env: 'DUCK_MOTION_SETTLE_MS', def: 300, kind: 'int' },
  'motion.watchSafeMs': { env: 'DUCK_MOTION_WATCH_MS', def: 2000, kind: 'int' },
  'battery.hysteresisV': { env: 'DUCK_BATTERY_HYST', def: 0.10, kind: 'float' },
  'battery.maxAgeS': { env: 'DUCK_BATTERY_MAX_AGE', def: 30, kind: 'int' },
  'battery.fullV': { env: 'DUCK_BATTERY_FULL_V', def: 8.20, kind: 'float' },
  'battery.enoughV': { env: 'DUCK_BATTERY_ENOUGH_V', def: 7.60, kind: 'float' },
  'battery.haltV': { env: 'DUCK_BATTERY_HALT_V', def: 7.20, kind: 'float' },
  'battery.moneySpeech': { env: 'DUCK_BATTERY_MONEY', def: true, kind: 'bool' },
  // Head turning is servo motion too: the `where` parameter only exists in duck_look's
  // schema when this is true AND motion is enabled. Default false -- the head has never
  // been driven from this program.
  'camera.head.turns': { env: 'DUCK_CAMERA_HEAD_TURNS', def: false, kind: 'bool' },

  // Root of the duck package (the directory that *contains* speak/scripts), not the
  // scripts directory itself -- findScript appends the rest. Same variable the
  // transport shim already uses.

  'transport.mux': { env: 'DUCK_SSH_MUX', def: true, kind: 'bool' },
  'transport.cmTtl': { env: 'DUCK_CM_TTL', def: 600, kind: 'int' },
  'transport.cmdTimeout': { env: 'DUCK_CMD_TIMEOUT', def: 8, kind: 'float' },

  'control.host': { env: 'DUCK_CONTROL_HOST', def: '127.0.0.1' },
  'control.port': { env: 'DUCK_CONTROL_PORT', def: 8788, kind: 'int' },

  'log.level': { env: 'DUCK_LOG_LEVEL', def: 'info' },
  'log.file': { env: 'DUCK_LOG_FILE', def: 'off' },
}

/** Legacy env names kept working because the shell scripts already use them. */
const ENV_ALIAS = {
  DUCK_ASKPASS: 'board.askpass',
  DUCK_CONNECT_TIMEOUT: 'transport.connectTimeout',
  HOST: 'board.host',

}

/** Extra keys that have no default but are still read from env. */
const EXTRA_ENV = {
  'transport.connectTimeout': { env: 'DUCK_CONNECT_TIMEOUT', def: 5, kind: 'int' },
}

const KEY_MAP = new Map()
for (const [key, spec] of Object.entries(DEFAULTS)) {
  KEY_MAP.set(key, spec)
  if (spec.env) KEY_MAP.set(spec.env, { ...spec, _key: key })
}
for (const [key, spec] of Object.entries(EXTRA_ENV)) {
  KEY_MAP.set(key, spec)
  if (spec.env) KEY_MAP.set(spec.env, { ...spec, _key: key })
}
for (const [envName, key] of Object.entries(ENV_ALIAS)) {
  const spec = KEY_MAP.get(key)
  if (spec) KEY_MAP.set(envName, { ...spec, _key: key })
}

export const SECRET_RE = /(password|passwd|secret|token|apikey|api_key|llm\.key|askpass)$/i

function coerce(spec, raw) {
  if (raw === undefined || raw === null || raw === '') return undefined
  const s = String(raw).trim()
  switch (spec.kind) {
    case 'int': {
      const n = parseInt(s, 10)
      return Number.isFinite(n) ? n : undefined
    }
    case 'float': {
      const n = parseFloat(s)
      return Number.isFinite(n) ? n : undefined
    }
    case 'list':
      // One env var holding several values: comma separated, empty means none.
      return s.split(/[,，]/).map((x) => x.trim()).filter(Boolean)
    case 'bool':
      return ['1', 'true', 'yes', 'on'].includes(s.toLowerCase())
    case 'secret':
      return s
    default:
      return s
  }
}

/** Trivial .env reader (no dependency): KEY=value, # comments, optional export. */
export function parseDotenv(text) {
  const out = {}
  for (const lineRaw of text.split(/\r?\n/)) {
    const line = lineRaw.trim()
    if (!line || line.startsWith('#')) continue
    const m = /^(?:export\s+)?([A-Za-z0-9_.]+)[ \t]*=[ \t]*(.*)$/.exec(line)
    if (!m) continue
    let value = m[2]
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length > 1) ||
      (value.startsWith("'") && value.endsWith("'") && value.length > 1)
    ) {
      value = value.slice(1, -1)
    }
    out[m[1]] = value
  }
  return out
}

function configFilePath() {
  return process.env.DUCK_AI_CONFIG || path.join(os.homedir(), '.config', 'duck-ai', 'config.json')
}

/**
 * @param {{file?: Record<string,any>, env?: Record<string,string>, quiet?: boolean}} [opts]
 */
export function loadConfig(opts = {}) {
  const env = opts.env ?? process.env
  const values = {}
  /** @type {Record<string, 'env'|'.env'|'config.json'|'default'>} */
  const sources = {}

  for (const [key, spec] of Object.entries(DEFAULTS)) {
    values[key] = spec.def
    sources[key] = 'default'
  }
  for (const [key, spec] of Object.entries(EXTRA_ENV)) {
    if (!(key in values)) {
      values[key] = spec.def
      sources[key] = 'default'
    }
  }

  // Secrets live outside this repository, by rule: it is pushed to git, and a credential that
  // has been pushed has to be *changed*, not deleted. A search path rather than a required
  // export is deliberate -- the alternative is that every tool, test and doctor run in this tree
  // silently loses the board it was working against. The file used to be found by probing paths
  // one level up, which made this program able to run only as a sibling of one particular other
  // checkout -- an installation fact (where an operator keeps the secrets) encoded in source
  // instead of in the environment.
  // So: DUCK_ENV_FILE says where, or it is `duck-ai/.env` (gitignored), or the XDG path.
  const dotenvFiles = [
    ...(process.env.DUCK_ENV_FILE ? [process.env.DUCK_ENV_FILE] : []),
    path.join(HERE, '..', '.env'),
    path.join(os.homedir(), '.config', 'duck', 'duck.env'),
  ]
  const dotenv = {}
  const dotenvSource = {}
  for (const f of dotenvFiles) {
    if (!fs.existsSync(f)) continue
    const source = f === path.join(HERE, '..', '.env') ? '.env' : `.env:${path.basename(f)}`
    for (const [k, v] of Object.entries(parseDotenv(fs.readFileSync(f, 'utf8')))) {
      // earlier file wins; remember which one, because "where did this value come from" is the
      // question anybody asks when the board is talking to the wrong duck
      if (!(k in dotenv)) { dotenv[k] = v; dotenvSource[k] = source }
    }
  }

  let fileVals = opts.file
  if (!fileVals && fs.existsSync(configFilePath())) {
    try {
      fileVals = JSON.parse(fs.readFileSync(configFilePath(), 'utf8'))
    } catch (e) {
      if (!opts.quiet) process.stderr.write(`config: cannot parse ${configFilePath()}: ${e.message}\n`)
    }
  }

  const apply = (key, raw, source) => {
    const spec = KEY_MAP.get(key)
    if (!spec) return false
    const v = coerce(spec, raw)
    if (v === undefined) return false
    const real = spec._key ?? key
    values[real] = v
    // Keep the exact variable/file key, not just the layer: a wrong volume that
    // says "env:DUCKVOL" is fixable in one second, one that says "env" is not.
    if (source === 'env' || source.startsWith('.env')) sources[real] = `${source}:${key}`
    else sources[real] = source
    return true
  }

  if (fileVals) for (const [k, v] of Object.entries(fileVals)) apply(k, v, 'config.json')
  for (const [k, v] of Object.entries(dotenv)) apply(k, v, dotenvSource[k] ?? '.env')
  for (const [k, v] of Object.entries(env)) apply(k, v, 'env')

  const problems = validate({ values })
  return { values, sources, problems }
}

/** Hard guardrails. A violation is a bug in the config, not a tuning opinion. */
export function validate(cfg) {
  const problems = []
  const v = cfg.values
  // The speech backend has nothing behind it now, so a typo'd URL is not a degraded voice,
  // it is a mute duck. Catch the shape here where the message can say what was wrong.
  if (!/^https?:\/\/[\w.-]+(:\d+)?/.test(String(v['tts.url'] || ''))) {
    // There is no default to fall back to any more, and there must not be one: the whole point
    // of D12 is that the duck never changes voice by itself. Empty therefore stays empty and
    // becomes a loud problem, not a silent address someone else's LAN happens to answer.
    problems.push(v['tts.url']
      ? `tts.url ${JSON.stringify(v['tts.url'])} is not an http(s)://host[:port] URL; the duck will be mute`
      : `tts.url is empty: set DUCK_TTS_URL (put it in duck-ai/.env, which is gitignored, or in your shell environment; never in this repo). The duck will be mute.`)
    v['tts.url'] = ''
  }
  if (v['tts.rate'] <= 0) {
    problems.push(`tts.rate ${v['tts.rate']} must be > 0 (larger = slower); using 1.0`)
    v['tts.rate'] = 1.0
  }
  // An echo threshold of 0.3 would swallow anything the person says that shares a clause with
  // the duck's answer; 1.0 would never fire. Both are worse than a clamped value with a
  // printed complaint.
  if (v['echo.threshold'] < 0.3 || v['echo.threshold'] > 1) {
    problems.push(`echo.threshold ${v['echo.threshold']} outside 0.3..1; using 0.75`)
    v['echo.threshold'] = 0.75
  }
  // 0 is a real setting here: the echo guard off. Only a negative value is nonsense.
  if (v['echo.windowMs'] < 0) {
    problems.push(`echo.windowMs ${v['echo.windowMs']} negative; using 0 (guard off)`)
    v['echo.windowMs'] = 0
  }
  // 0 means "only explicit look words grant a frame", which is a choice; negative is not.
  if (v['vision.topicMs'] < 0) {
    problems.push(`vision.topicMs ${v['vision.topicMs']} negative; using 45000`)
    v['vision.topicMs'] = 45000
  }
  // A log line that prints nothing is worse than no log line, and one that prints a megabyte
  // hides everything else: both ends get a complaint. Applies to the llm.in transcript only --
  // llm.out prints the answer in full, since reading it is the reason it is logged.
  if (v['llm.logMaxChars'] < 40 || v['llm.logMaxChars'] > 20000) {
    problems.push(`llm.logMaxChars ${v['llm.logMaxChars']} outside 40..20000; using 600`)
    v['llm.logMaxChars'] = 600
  }
  // "no limit" is 0; a negative budget would stop the first sentence of every turn.
  if (v['speak.maxSentences'] < 0) {
    problems.push(`speak.maxSentences ${v['speak.maxSentences']} negative; using 0 (no limit)`)
    v['speak.maxSentences'] = 0
  }
  // 0/absurdly small here means "whatever the server feels like", which is the invisible
  // truncation this whole change is about removing.
  if (v['llm.maxTokens'] < 32) {
    problems.push(`llm.maxTokens ${v['llm.maxTokens']} is below 32 and would truncate answers invisibly; using 1024`)
    v['llm.maxTokens'] = 1024
  }
  if (v['tts.vibrato'] < 0 || v['tts.vibrato'] > 120) {
    problems.push(`tts.vibrato ${v['tts.vibrato']} cents outside 0..120; using 20`)
    v['tts.vibrato'] = 20
  }
  if (v['tts.rasp'] < 0 || v['tts.rasp'] > 0.2) {
    problems.push(`tts.rasp ${v['tts.rasp']} outside 0..0.2; using 0.012`)
    v['tts.rasp'] = 0.012
  }
  if (v['asr.minSilence'] < 0.35) {
    problems.push(`asr.minSilence ${v['asr.minSilence']} < 0.35 (decision D6: the tail point cannot go below this)`)
    v['asr.minSilence'] = 0.35
  }
  if (v['audio.volume'] <= 0 || v['audio.volume'] > 1) {
    problems.push(`audio.volume ${v['audio.volume']} out of (0,1]; using 0.6`)
    v['audio.volume'] = 0.6
  }
  if (!String(v['audio.boardDir']).startsWith('/run/')) {
    problems.push(`audio.boardDir ${v['audio.boardDir']} is not under /run -- that would write to the SD card`)
    v['audio.boardDir'] = '/run/user/1000/duck-ai'
  }
  if (!['off', 'grab', 'webrtc'].includes(String(v['camera.backend']))) {
    problems.push(`camera.backend ${v['camera.backend']} invalid; using off`)
    v['camera.backend'] = 'off'
  }
  // Motion limits are clamped to their hard ranges (plan §5.3 / §A.4: these are OUR safety
  // budget, not the board's capability). validate() only reports; gate.js limits() clamps.
  if (v['motion.enabled'] && v['motion.battMinVolts'] < 6.55) {
    problems.push(`motion.battMinVolts ${v['motion.battMinVolts']} is below the 6.55 V floor for a 2S pack; using 6.55`)
    v['motion.battMinVolts'] = 6.55
  }
  if (v['motion.enabled'] && v['motion.battMinPct'] < 13) {
    problems.push(`motion.battMinPct ${v['motion.battMinPct']} is below the 13 % floor; using 13`)
    v['motion.battMinPct'] = 13
  }
  if (v['motion.enabled'] && !['tunnel', 'pipe'].includes(String(v['motion.backend']))) {
    problems.push(`motion.backend ${v['motion.backend']} invalid; using tunnel`)
    v['motion.backend'] = 'tunnel'
  }
  if (v['motion.sockDir'] && !String(v['motion.sockDir']).startsWith('/run/')) {
    problems.push(`motion.sockDir ${v['motion.sockDir']} is not under /run; using the per-user runtime dir`)
    v['motion.sockDir'] = ''
  }
  const bd = Number(v['battery.enoughV']), hd = Number(v['battery.haltV']), fd = Number(v['battery.fullV'])
  if (!(fd > bd && bd > hd && hd > 0)) {
    problems.push(`battery bands must satisfy full > enough > halt > 0 (got ${fd}/${bd}/${hd}); using 8.20/7.60/7.20`)
    v['battery.fullV'] = 8.2; v['battery.enoughV'] = 7.6; v['battery.haltV'] = 7.2
  }
  if (!['auto', 'zh', 'en'].includes(String(v['asr.api.language']))) {
    // Sending a language the service does not know gets a 400 on every single turn, so
    // this is corrected before anything is asked of the network.
    problems.push(`asr.api.language ${v['asr.api.language']} invalid; using auto`)
    v['asr.api.language'] = 'auto'
  }
  // The ring is the only place the audio still exists when a window is ready. If it is
  // shorter than the deepest window it can be asked for, every request fails to slice
  // and the duck hears nothing it could answer with. Fails loudly, then fixes the number.
  const need = (v['asr.api.prerollMs'] + v['asr.api.tailMs']) / 1000 + v['asr.api.maxSeconds']
  if (v['asr.api.keepSeconds'] < need) {
    problems.push(`asr.api.keepSeconds ${v['asr.api.keepSeconds']} < preroll+tail+maxSeconds ${need.toFixed(1)}s: windows would fail to slice; using ${Math.ceil(need + 5)}`)
    v['asr.api.keepSeconds'] = Math.ceil(need + 5)
  }
  if (String(v['log.file']) !== 'off') {
    problems.push('log.file is forced off in this build (requirement F14: console only)')
    v['log.file'] = 'off'
  }
  if (!/^https?:\/\//.test(String(v['llm.base']))) {
    problems.push(String(v['llm.base'])
      ? `llm.base ${v['llm.base']} is not a URL`
      : 'llm.base is empty: set DUCK_LLM_BASE (put it in duck-ai/.env, which is gitignored, or in your shell environment; never in this repo). The duck cannot think.')
  }
  // The board address used to be a code default, which made "it works on my network" a property
  // of the source. Now it is an installation fact and an unconfigured tree says so here rather
  // than ssh failing later with `Could not resolve hostname ""`.
  if (!String(v['board.host']).trim()) {
    problems.push('board.host is empty: set DUCK_HOST (put it in duck-ai/.env, which is gitignored, or in your shell environment; never in this repo). Commands that touch the board will fail.')
  }
  // The HTTP recogniser is the default engine, so an empty address is not "ASR off", it is
  // "duck cannot hear" -- same class of failure as the voice, reported the same way.
  if (!String(v['asr.api.url']).trim()) {
    problems.push('asr.api.url is empty: set DUCK_ASR_API_URL (duck-ai/.env, gitignored, or the shell environment). The duck cannot hear — there is no local recogniser to fall back to.')
  }
  if (!String(v['board.user']).trim()) {
    problems.push('board.user is empty: set DUCK_USER (put it in duck-ai/.env, which is gitignored, or in your shell environment; never in this repo). Commands that touch the board will fail.')
  }
  return problems
}

/** Config with secrets masked, ready for the boot dump. */
export function redacted(cfg) {
  const out = {}
  for (const [k, val] of Object.entries(cfg.values)) {
    const spec = KEY_MAP.get(k)
    const isSecret = spec?.kind === 'secret' || SECRET_RE.test(k)
    out[k] = isSecret ? (val ? '***' : '') : val
  }
  return out
}

/** Which config keys came from somewhere other than their default. */
export const CONFIG_SOURCES = new Set(['env', '.env', 'config.json'])
