# models

One model lives here: `vad/silero_vad.onnx` (2.3 MB, Silero VAD, BSD-licensed, from
snakers4/silero-vad). `src/listen/vad.worker.mjs` loads it, and it is the only model this
program loads at all.

It answers one question, and the answer cannot come from the recognition service: **where
does this sentence end?** The HTTP recogniser is stateless per request — it is handed a
slice of audio and returns text, and it is never told anything about time. Someone on this
side has to decide where to cut, and that someone is this model, running in a worker process
next to the microphone.

```
models/
└── vad/
    └── silero_vad.onnx    # 2.3 MB, committed; the path is <this dir>/vad/silero_vad.onnx
```

Set `DUCK_ASR_DIR` to keep the model somewhere else (a machine that already has a model
tree, or a read-only install). `duck-ai doctor` and `node --test` both check this file
exists before they will say the duck can hear.

## What used to be here

Recognition used to run locally too: a 1.4 GB dual-engine pipeline (X-ASR streaming zipformer
+ SenseVoice-Small int8 refine) driven by a python child process. It was replaced by the
HTTP recognition service, which measured better on the same reference corpus (3.9 % CER
against 10.0 %) and costs the duck's board no compute. Those model files are kept in the
project archive, not here, and nothing in this repository reads them at runtime.

The honest cost of that swap: no recognition while the network is down, and no barge-in (it
needs partial results, which a one-shot HTTP call cannot produce). Both are stated in
`src/listen/factory.js` and `src/listen/loop.js`, where the code used to be.
