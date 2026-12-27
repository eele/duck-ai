#!/usr/bin/env node
/**
 * F5 check: 中问中答 / 英问英答 -- does it actually happen, and is the per-request
 * directive worth its prefill?
 *
 * Answers come from the configured LLM endpoint; nothing is spoken (`speak: false`)
 * because the question is what text comes back. Voice routing per language is the TTS
 * daemon's own job (it splits by language and picks the English piper voice) and is not
 * measured here.
 *
 * The control run is `DUCK_LANG_DIRECTIVE=false`, i.e. the same code with one config
 * value moved -- not a monkeypatched module. "The persona already says to follow the
 * user's language" was true before this existed and proved nothing; the persona has been
 * measured ignoring the three-sentence rule, so instructions are assumed unreliable until
 * a run says otherwise.
 *
 * Usage: node latency/lang.mjs
 */
import { DuckBrain } from '../src/agent/brain.js'
import { loadConfig, redacted, CONFIG_SOURCES } from '../src/config.js'
import { detectLang, langDirective } from '../src/agent/persona.js'
import { makeSpeaker } from '../src/speak/player.js'
import { Board } from '../src/transport/pool.js'
import { Logger } from '../src/log.js'

const QUESTIONS = [
  ['en', 'What is the weather like today?'],
  ['en', 'Please describe what you can see.'],
  ['en', 'What time is it?'],
  ['en', 'Tell me a short joke about ducks.'],
  ['en', 'Can you turn your head to the left?'],
  ['en', 'How are you feeling right now?'],
  ['zh', '今天天气怎么样'],
  ['zh', '请描述一下你看到的东西'],
  ['zh', '现在几点了'],
  ['zh', '讲一个关于鸭子的短笑话'],
  ['zh', '你能把头转向左边吗'],
  ['zh', '你现在感觉怎么样'],
]

async function run(hint) {
  process.env.DUCK_LANG_DIRECTIVE = hint ? 'true' : 'false'
  const cfg = loadConfig()
  const log = new Logger({ level: 'warn' })
  const board = new Board({ values: cfg.values, log })
  // speak:false below, so the board is only here because the speaker wants the same
  // object graph the real CLI builds -- a probe against a different graph proves nothing.
  const speaker = makeSpeaker(cfg, board, log)
  const brain = new DuckBrain({ values: cfg.values, log, speaker })
  const rows = []
  for (const [want, q] of QUESTIONS) {
    const t0 = Date.now()
    let res
    try {
      res = await brain.say(q, { speak: false })
    } catch (e) {
      rows.push({ want, q, got: 'error', ms: Date.now() - t0, text: `⚠ ${String(e?.message ?? e).slice(0, 60)}` })
      continue
    }
    rows.push({
      want,
      q,
      got: detectLang(res.text),
      hintUsed: brain.hintSpent,
      ms: Date.now() - t0,
      text: String(res.text).replace(/\s+/g, ' ').slice(0, 44),
    })
  }
  await speaker.close?.()
  await board.close?.()
  const mismatch = brain.langMismatch
  return { rows, mismatch }
}

const p50 = (xs) => (xs.length ? xs.slice().sort((a, b) => a - b)[Math.floor(xs.length / 2)] : -1)
for (const hint of [false, true]) {
  const { rows, mismatch } = await run(hint)
  const hit = rows.filter((r) => r.want === r.got).length
  const enMs = rows.filter((r) => r.want === 'en').map((r) => r.ms)
  console.log(`\n### 回答语言跟随  lang.directive=${hint} (${hint ? '英文轮加一句指令' : '只靠 persona'})`)
  for (const r of rows) {
    console.log(`  ${r.want === r.got ? 'OK  ' : 'MISS'} 问=${r.want} 答=${r.got} ${String(r.ms).padStart(5)}ms  「${r.text}」`)
  }
  console.log(
    `  跟随率 ${hit}/${rows.length}  计错 ${mismatch} 轮  ` +
      `英文轮耗时 p50=${p50(enMs)}ms  指令长度=${langDirective('en').length} 字符`,
  )
}
