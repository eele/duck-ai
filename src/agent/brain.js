/**
 * The brain: pi-agent-core wired to the local endpoint and to the speaker.
 *
 * Two decisions are enforced here rather than left to the caller:
 *
 *   - thinking is switched off on the wire. The endpoint is a reasoning-capable
 *     model and measured 0.54-0.82 s with thinking off against 4.3-18.8 s with it
 *     on (requirement F3), and a 4-second pause in the middle of a spoken answer
 *     is not a latency problem but a different product. pi-ai does not send the
 *     Qwen switch, so the payload hook below adds both `reasoning_effort: null`
 *     and `chat_template_kwargs.enable_thinking: false`.
 *   - context is trimmed by count and by characters (level L1 of §8). The endpoint
 *     has a small window and a spoken conversation never needs more than the last
 *     few exchanges; growing history also slows first token, which is the number
 *     we are actually optimising.
 */
import { Agent } from '@earendil-works/pi-agent-core'
import { createModels, createProvider } from '@earendil-works/pi-ai'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { PERSONA, duckify, isStopWord, detectLang, langDirective, visionDirective, wantsLook, sceneish, bodyDirective, HEAD_POSE } from './persona.js'
import { makeSenseTool, makeBatteryTool, makeMotionTools } from './tools.js'
import { halt } from '../robot/halt.js'
import { SentenceStream } from './textstream.js'

/**
 * Describe the self-hosted endpoint as a pi-ai provider.
 * The endpoint is plain internal HTTP with an empty key, so auth resolves to
 * "configured" without any credential (a keyless local server, pi-ai's own case).
 * @param {{values: Record<string, any>}} cfg
 */
export function buildModels({ values }) {
  const base = String(values['llm.base']).replace(/\/$/, '')
  const model = {
    id: String(values['llm.model']),
    name: String(values['llm.model']),
    api: 'openai-completions',
    provider: 'duck-local',
    baseUrl: base,
    // Images are accepted by this exact model (decision D1), which is why the
    // vision path can reuse one endpoint instead of a second VLM service.
    reasoning: false,
    input: ['text', 'image'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: Number(values['llm.contextWindow'] || 32768),
    maxTokens: Number(values['llm.maxTokens']),
  }
  // The transport requires a *non-empty* key string even though this server
  // ignores the credential: an empty auth object fails with "No API key for
  // provider". Whatever llm.key holds ("EMPTY" is the convention for these
  // servers) is sent as a bearer token and discarded server-side.
  const key = String(values['llm.key'] || 'EMPTY')
  const provider = createProvider({
    id: 'duck-local',
    name: 'Duck local endpoint',
    baseUrl: base,
    auth: {
      apiKey: {
        name: 'Duck local endpoint',
        resolve: async () => ({
          auth: { apiKey: key },
          // Never invent a key: with no configured value this endpoint still needs
          // the placeholder, so resolution always succeeds by design.
          source: 'duck-ai config (llm.key)',
        }),
      },
    },
    models: [model],
    api: openAICompletionsApi(),
  })
  const models = createModels()
  models.setProvider(provider)
  return { models, model: models.getModel('duck-local', model.id) ?? model }
}

/**
 * Level L1 context trim: last N exchanges, and never more than `maxChars`.
 * Pure and cheap so it can run before every request (the plan budgets <5 ms).
 * @param {Array<{role: string, content: any}>} messages
 * @param {{keepTurns?: number, maxChars?: number}} [opts]
 */
export function trimContext(messages, opts = {}) {
  // A missing key reaches here as `undefined` -> `Number()` -> NaN, and `Math.max(1, NaN)`
  // is NaN, and `slice(NaN)` hands back the *whole* array: the trim silently stops
  // trimming, which looks exactly like a model with too much context and no shorter.
  const num = (v, d) => {
    const x = Number(v)
    return Number.isFinite(x) ? x : d
  }
  const keepTurns = Math.max(1, num(opts.keepTurns, 6))
  // Floor = persona (303) + a question + an answer. Below that the budget cannot hold
  // the identity and the exchange being answered at the same time, and the trim would
  // quietly always return "just the last pair".
  const maxChars = Math.max(600, num(opts.maxChars, 1200))
  const list = Array.isArray(messages) ? messages : []
  // One "turn" is a user message plus its answer.
  const kept = list.slice(-keepTurns * 2)
  const chars = (m) => {
    if (typeof m?.content === 'string') return m.content.length
    if (Array.isArray(m?.content)) return m.content.reduce((k, p) => k + String(p?.text ?? '').length, 0)
    return 0
  }
  // The persona is a `system` message at the front of state.messages (same fact that
  // bit `convertToLlm`), and trimming from the front walks straight into it: after a
  // few exchanges the duck stops being Donald and answers as a generic assistant, with
  // nothing in the log saying so. System messages are therefore never candidates.
  const system = kept.filter((m) => m?.role === 'system')
  const rest = kept.filter((m) => m?.role !== 'system')
  const sysChars = system.reduce((n, m) => n + chars(m), 0)
  // §5.5 budgets this at <= 50 ms and it runs before *every* request, so the total is
  // computed once and decremented. The obvious version -- `while (size(out) > maxChars)
  // out = out.slice(1)` -- rescans every kept message per dropped message, which is
  // invisible at the default 6 turns and quadratic at `ctx.window` 200.
  const sizes = rest.map(chars)
  let total = sizes.reduce((n, v) => n + v, 0)
  let from = 0
  // Drop from the front until inside the budget, but always keep the newest pair
  // even if it is oversized on its own -- cutting the message being answered
  // would make the answer meaningless rather than cheaper. The persona's own characters
  // count against the budget; if they alone exceed it, history just goes first.
  while (rest.length - from > 2 && sysChars + total > maxChars) {
    total -= sizes[from]
    from += 1
  }
  return [...system, ...rest.slice(from)]
}

/**
 * Which state messages are conversation. pi seeds the persona as a leading
 * `system` message inside state.messages, so that role has to survive here: dropping
 * it fails silently and looks, from outside, like the persona file was never read.
 * Everything else (UI-only notifications, status rows, custom types) is not
 * conversation and must not be sent.
 * @param {Array<{role?: string}>} messages
 */
export function toLlmMessages(messages, { image = null } = {}) {
  const KEEP = ['system', 'user', 'assistant', 'toolResult']
  let out = (Array.isArray(messages) ? messages : []).filter((m) => KEEP.includes(m?.role))
  if (!image?.data) return out
  // A frame the model asked for with duck_look has to arrive as a `user` message: an OpenAI
  // shape `tool` result is text-only, and vLLM reads an image in there as nothing at all --
  // the turn then answers "I see nothing" with a frame in the payload. So the tool result
  // stays text (it must, the tool_call_id needs answering) and the picture rides along on
  // the user turn that asked the question.
  //
  // The touched message is COPIED. Rewriting `content` in place would edit agent state, and
  // state is the history: the frame would then be re-sent for the rest of the session.
  for (let i = out.length - 1; i >= 0; i--) {
    if (out[i]?.role !== 'user') continue
    const m = out[i]
    const parts = typeof m.content === 'string'
      ? [{ type: 'text', text: m.content }]
      : (Array.isArray(m.content) ? [...m.content] : [])
    if (!parts.some((q) => q?.type === 'image')) {
      out = [...out]
      out[i] = { ...m, content: [...parts, { type: 'image', data: image.data, mimeType: image.mimeType ?? 'image/jpeg' }] }
    }
    break
  }
  return out
}

/**
 * The duck's own eyes, as a tool the model can pull.
 *
 * The keyword gate in wantsLook is a prefetch, not an understanding: it grabs when the
 * sentence contains a look word, a pointer-plus-question, or a follow-up within the topic
 * window. 「我穿的什么颜色」 matches none of those, and no keyword list closes the gap without
 * grabbing the camera for half of every conversation -- each grab restarts the vendor camera
 * service for about a second. This is the tier that decides by meaning instead of by wording.
 *
 * Cost, stated plainly: a turn that uses it pays one extra provider round trip plus ~2.2 s
 * of grab, so its time-to-first-audio lands around 4-5 s instead of 1.6 s. That is the price
 * of an answer that is not 「我看不到」.
 */
/** Allow-list the `where` values to poses in radians; the head comes back to zero after. */
const WHERE_ENUM = ['front', 'left', 'right', 'up', 'down']

export function makeLookTool(brain) {
  // The `where` parameter exists only when the head can actually be driven (camera.head.turns
  // AND motion enabled). A schema without it is how the model learns it cannot ask -- not a
  // sentence claiming the head cannot turn, which was false (it can; §8.1).
  const headTurns = brain.headTurns === true
  return {
    name: 'duck_look',
    label: '看一眼',
    description:
      "Take one fresh frame with the duck's own camera and show it to you. Use it whenever the "
      + 'answer depends on what is in front of the duck and no frame is attached to this message -- '
      + 'including questions that never say the word 看, e.g. 「我穿的什么颜色」「桌上有几个杯子」「这人手里拿的是什么」. '
      + 'Say 「我看一下」 in the same reply if it fits, then call this. One frame per call.'
      + (headTurns
        ? ' The head turns: `where` left/right looks about 35° to that side, up/down tilts; it returns to centre on its own. '
          + 'When asked about a direction (「那右边呢」), look there instead of guessing from the centre frame.'
        : ''),
    parameters: headTurns
      ? { type: 'object', properties: { where: { type: 'string', enum: WHERE_ENUM, description: 'Where to look. Default front.' } }, required: [] }
      : { type: 'object', properties: {}, required: [] },
    // vLLM sends `{}`; some models send a stray field, and a schema failure here is a turn
    // that answers nothing.
    prepareArguments: (a) => (headTurns ? { where: WHERE_ENUM.includes(a?.where) ? a.where : 'front' } : {}),
    execute: (toolCallId, params) => brain._runLookTool(toolCallId, headTurns ? params : {}),
  }
}

/** Cap a piece of text for the console, saying how much was left off. */
export function clip(s, n) {
  const t = String(s ?? '')
  return t.length <= n ? t : `${t.slice(0, n)} …+${t.length - n}chars`
}

/**
 * Render the messages going to the model as readable text (requirement: see what the duck
 * was actually asked, on the console, which is the only sink).
 *
 * Images are never printed, only counted and sized: a frame is ~39 KB of base64, and pasting
 * it between `llm.in` and `llm.out` would bury the two lines anyone is trying to read. The
 * size is kept because "the picture did not arrive" is a real failure mode.
 *
 * @param {Array<{role?: string, content?: any}>} messages
 * @param {{maxChars?: number, system?: boolean}} [opts]
 * @returns {{text: string, chars: number, images: number}}
 */
export function renderTranscript(messages, { maxChars = 600, system = false } = {}) {
  const lines = []
  let chars = 0
  let images = 0
  for (const m of Array.isArray(messages) ? messages : []) {
    const parts = typeof m?.content === 'string'
      ? [{ type: 'text', text: m.content }]
      : (Array.isArray(m?.content) ? m.content : [{ type: m?.type ?? 'unknown' }])
    const segs = []
    for (const p of parts) {
      if (p?.type === 'text') {
        const t = String(p.text ?? '')
        chars += t.length
        segs.push(clip(t, maxChars))
      } else if (p?.type === 'thinking') {
        const t = String(p.thinking ?? '')
        segs.push(`[thinking ${t.length}B: ${clip(t, maxChars)}]`)
      } else if (p?.type === 'image' || p?.type === 'image_url') {
        images++
        const b64 = p.type === 'image' ? String(p.data ?? '') : String(p.image_url?.url ?? '').split(',').pop() ?? ''
        // base64 -> bytes, and an exact byte count is not the point: is it there, and how big.
        const mime = p.mimeType ?? (p.type === 'image_url' ? 'image' : 'image')
        segs.push(`[${mime} ~${Math.round(b64.length * 0.75)}B, not printed]`)
      } else if (p?.type === 'toolCall' || p?.type === 'tool_use') {
        segs.push(`[tool_call ${p.name ?? '?'}]`)
      } else {
        segs.push(`[${p?.type ?? 'content'}]`)
      }
    }
    const body = segs.join(' ')
    if (m?.role === 'system' && !system) {
      // The persona and this turn's hints go out every turn; a per-turn wall of identical
      // text is why people turn logging off. The byte count still proves they were attached.
      lines.push(`system: [${body.length}B collapsed, llm.logSystem=1 prints it]`)
      continue
    }
    lines.push(`${m?.role ?? '?'}: ${body}`)
  }
  return { text: lines.join('\n'), chars, images }
}

/**
 * Outgoing payload fixups for this endpoint, as a pure function so the three
 * quirks below are testable without a server.
 * @param {Record<string, any>} values
 */
export function duckPayloadMutator(values) {
  const maxTokens = Number(values['llm.maxTokens'])
  return (payload) => {
    if (!payload || typeof payload !== 'object') return undefined
    const p = /** @type {Record<string, any>} */ (payload)
    // 1. The endpoint is not a real OpenAI server: it wants max_tokens and
    //    rejects max_completion_tokens.
    if (p.max_completion_tokens !== undefined) {
      p.max_tokens = p.max_tokens ?? p.max_completion_tokens
      delete p.max_completion_tokens
    }
    p.max_tokens = p.max_tokens ?? maxTokens
    // 2. Reasoning off, stated two ways because this server reads the Qwen-style
    //    flag and ignores nothing else: 0.54-0.82s vs 4.3-18.8s measured.
    p.reasoning_effort = null
    p.chat_template_kwargs = { ...(p.chat_template_kwargs ?? {}), enable_thinking: false }
    // 3. Streaming on: the whole point is to speak before the reply is finished.
    p.stream = true
    return p
  }
}

export class DuckBrain {
  /**
   * @param {{values: Record<string, any>, log?: any, speaker: import('../speak/speaker.js').Speaker,
   *          agent?: object, models?: any, model?: object}} deps
   */
  constructor({ values, log, speaker, agent, models, model, camera, robot }) {
    this.values = values
    this.log = log
    this.speaker = speaker
    /** @type {SentenceStream|null} */
    this.stream = null
    this.turnSeq = 0
    this.lastText = ''
    this.turns = 0
    /** Turns cut short by the sentence budget (see speak.maxSentences). */
    this.cappedTurns = 0
    /** Turns the endpoint itself stopped for running out of tokens (see llm.maxTokens). */
    this.lengthCapped = 0
    /** Why the last turn stopped: 'stop' | 'length' | 'aborted' | 'error' | ''. */
    this.stopReason = ''
    /** The endpoint's reason when stopReason is 'error'. */
    this.lastError = ''
    /** F5: the language of the question being answered, set per turn in say(). */
    this.answerLang = 'zh'
    /** Answers that came back in the wrong language. A count, not a fix. */
    this.langMismatch = 0
    /** @type {''|'seen'|'failed'} what the model is told about its eyes this turn */
    this.visionState = ''
    /** @type {boolean} true when this turn's frame is the previous turn's frame, unsent freshly */
    this.visionReused = false
    /** Verbatim text off the wire this turn, and its thinking block if the endpoint sent one. */
    this.rawOut = ''
    this.rawThink = ''
    /**
     * When a frame was last attached. Follow-ups (「那右边呢？」) carry no look word and are
     * still about the scene, and this is the only fact that says so; see wantsLook.
     */
    this.lastLookAt = 0
    /** @type {{grab: (req?: object) => Promise<any>}|null} the duck's eyes, when wired up */
    this.camera = camera ?? null
    /** A frame pulled by duck_look, waiting one request to be attached to the user turn. */
    this._pendingLook = null
    /** A grab in flight: two calls in one turn restart the camera once, not twice. Not a
     *  stale-frame cache -- both callers get the picture being taken right now. */
    this._lookFlight = null
    /** Turns where the model pulled its own frame, and the failures among them. */
    this.toolLooks = 0
    this.toolLookFailures = 0
    /** Whether this turn may promise a look at all; the persona says different things either way. */
    this.canLook = Boolean(camera) && values['vision.enabled'] !== false && values['vision.tool'] !== false
    /** @type {import('../robot/robot.js').Robot|null} the duck's body, when wired up. Null in
     *  tests and in any build that has not been given a board; every path below tolerates null. */
    this.robot = robot ?? null
    /** Head turns only when the head is drivable AND motion is on: a servo is a servo. */
    this.headTurns = Boolean(robot) && robot.motionEnabled === true && values['camera.head.turns'] === true
    this.tools = [
      ...(this.canLook ? [makeLookTool(this)] : []),
      // Read-only body tools exist without motion (D-10): 「还有多少钱」 must not need a
      // motion switch. Motion tools are absent unless motion is on (D-4).
      ...(robot ? [makeSenseTool(robot), makeBatteryTool(robot, values)] : []),
      ...makeMotionTools(robot, values),
    ]
    /** Tools whose call must not be preceded by spoken text; see _onEvent. */
    this._quietTools = new Set(this.tools.filter((t) => t.quietBefore === true).map((t) => t.name))
    /** True from a quietBefore tool call until the next message's text: sentences are dropped. */
    this._mutePreamble = false
    this.preamblesDropped = 0

    const built = models && model ? { models, model } : buildModels({ values })
    this.models = built.models
    this.model = built.model

    this.agent =
      agent ??
      new Agent({
        initialState: {
          systemPrompt: PERSONA,
          model: this.model,
          thinkingLevel: 'off',
          tools: this.tools,
        },
        sessionId: `duck-${Date.now()}`,
        // Keep the spoken window small (F11 config: ctx.window / ctx.chars). A method on
        // the brain rather than an inline closure, because the inline version could only
        // be exercised through a real Agent: with the fake agent in the unit tests the
        // hint was never even called, and "the directive reaches the model" was a claim
        // about code no test had run.
        transformContext: (messages) => this.transformContext(messages),
        // One-shot on purpose: the frame the model pulled belongs to the request that asked
        // for it. Left in place it would ride along on every later turn -- a five-turn-old
        // picture attached to a question that never asked to look.
        convertToLlm: (msgs) => toLlmMessages(msgs, { image: this._takePendingImage() }),
        streamFn: (model, context, options) =>
          this.models.streamSimple(model, context, {
            ...options,
            temperature: Number(this.values['llm.temperature']),
            maxTokens: Number(this.values['llm.maxTokens']),
            onPayload: duckPayloadMutator(this.values),
          }),
      })

    this.agent.subscribe?.((event) => this._onEvent(event))
  }

  /**
   * Everything that reshapes the conversation on the way to the model: the §5.5 trim,
   * then this turn's hints. Hints go in as `system` messages because trimContext never
   * drops system, and appending them to the user turn would leave them in the history
   * forever.
   */
  async transformContext(messages) {
    const values = this.values
    const kept = trimContext(messages, {
      keepTurns: Number(values['ctx.window']),
      maxChars: Number(values['ctx.chars']),
    })
    // `hintSpent` is decided in say(), not here: this hook only runs on the real Agent
    // path, and a fake-agent test would then never see the flag -- a field that is only
    // set by the integration path is a field nobody can test.
    const hints = []
    if (values['lang.directive'] !== false) {
      const h = langDirective(this.answerLang)
      if (h) hints.push({ role: 'system', content: h })
    }
    // `visionState` is set per turn in say(): 'seen' (a frame is attached), 'failed' (a
    // look was asked for and did not work) or 'not_asked' (nothing was asked). 'failed' and
    // 'not_asked' need to stay different states: told it has eyes and handed nothing, a
    // model describes the room from the conversation; told the eyes are broken, it confesses
    // to a broken camera it does not have. Both are wrong answers, and they need different
    // corrections.
    const vh = visionDirective(this.visionState, { canLook: this.canLook, headTurns: this.headTurns })
    if (vh) hints.push({ role: 'system', content: vh })
    // Body facts, from cache only: this hook runs on every turn and must not open a socket or
    // fetch a frame. Fallen comes from the subscribe stream, the battery sentence from the last
    // health read, the room from the last ToF summary -- and each is omitted when stale.
    if (this.robot) {
      const bh = bodyDirective(this.robot.bodyHint())
      if (bh) hints.push({ role: 'system', content: bh })
    }
    const sent = hints.length ? [...hints, ...kept] : kept
    // Logged here because this is the last point where the messages are still text, and it
    // is a method: the payload mutator runs inside streamFn, which no test calls (the fake
    // agent short-circuits it), so a transcript log hung on the mutator could not be tested
    // without a live server. Tests call transformContext directly, as below.
    if (this.values['llm.logInput'] !== false) {
      const t = renderTranscript(sent, {
        maxChars: Number(this.values['llm.logMaxChars'] ?? 600),
        system: this.values['llm.logSystem'] === true,
      })
      this.log?.req?.('llm.in', { msgs: sent.length, chars: t.chars, img: t.images, answer_lang: this.answerLang }, { raw: t.text })
    }
    return sent
  }

  /**
   * Hand the frame the model pulled to the request that asked for it, once.
   *
   * A method rather than three lines inside the Agent options, because those options are
   * built once at construction and the fake agent in the tests never calls them -- a
   * one-shot that can only be exercised through a live provider is a one-shot nobody has
   * watched fire, and its failure mode (the frame never attaches, or attaches forever)
   * reads as "the model is bad at vision".
   */
  _takePendingImage() {
    const img = this._pendingLook?.image ?? null
    if (img) this._pendingLook = null
    return img
  }

  /**
   * Body of duck_look. Kept on the brain (not inside the tool object) so the grab, the
   * cache window and the failure state are reachable from tests without an Agent.
   */
  async _runLookTool(toolCallId, params = {}) {
    const t = Date.now()
    if (!this.camera) {
      this.visionState = 'failed'
      this.toolLookFailures++
      return { content: [{ type: 'text', text: '这只鸭子没有接摄像头，抓不到任何画面。' }], details: { reason: 'no_camera' }, isError: true }
    }
    // Head first, when asked and when allowed. The head is a servo: it goes to the pose, the
    // camera settles, the frame is taken, and the head returns to zero in the finally below --
    // on success, on a failed grab, on a rejected frame, on an exception. A head left turned
    // is a duck looking at the ceiling until someone notices.
    const where = this.headTurns ? params?.where : undefined
    let turned = null
    if (where && where !== 'front') {
      turned = await this.robot.headTurn(HEAD_POSE[where]).catch((e) => ({ ok: false, why: String(e?.message ?? e) }))
      this.log?.info?.('brain.look.head', { where, ok: turned?.ok === true, why: turned?.why })
      if (turned?.ok) await new Promise((r) => setTimeout(r, Number(this.values['motion.settleMs']) || 300))
    }
    try {
    // No frame cache anywhere on this path: if the model asks to look, the camera fires. A
    // frame kept from an earlier call pictures a moment that may already be over, and a 「看看」
    // answered with it is a claim the duck cannot tell apart from the truth.
    //
    // Concurrent calls share the one grab that is happening -- restarting the vendor camera
    // service twice inside a turn buys nothing, and both callers are waiting for the SAME
    // picture, so nothing is being reused.
    const got = await (this._lookFlight ??= (async () => {
      try { return await this.camera.grab({ force: true }) } catch (e) { return { ok: false, reason: String(e?.message ?? e) } }
      finally { this._lookFlight = null }
    })())
    if (!got?.ok || !got.image) {
      this.visionState = 'failed'
      this.toolLookFailures++
      this.log?.warn?.('brain.look.tool.fail', { ms: Date.now() - t, reason: got?.reason ?? 'no frame', backend: got?.backend })
      return {
        content: [{ type: 'text', text: `抓帧失败：${got?.reason ?? 'no frame'}。这帧没有，不要编。` }],
        details: { reason: got?.reason ?? 'no frame' }, isError: true,
      }
    }
    const bytes = Number(got.image.bytes ?? 0)
    if (bytes > Number(this.values['vision.maxBytes'] ?? 400000)) {
      this.visionState = 'failed'
      this.toolLookFailures++
      this.log?.warn?.('brain.look.tool.too_big', { bytes, max: Number(this.values['vision.maxBytes'] ?? 400000) })
      return { content: [{ type: 'text', text: `抓到的帧太大（${bytes} 字节），被拒了。这帧没有，不要编。` }], details: { bytes }, isError: true }
    }
    this._pendingLook = { image: got.image, at: Date.now() }
    this.visionState = 'seen'
    this.visionReused = false
    this.lastLookAt = Date.now()
    this.toolLooks++
    this.log?.info?.('brain.look.tool', {
      ms: Date.now() - t, bytes, backend: got.backend, rotated: got.image.rotated ?? 0, cached: false,
      tool_call_id: String(toolCallId ?? '').slice(0, 24),
    })
    return {
      content: [{ type: 'text', text: `看一眼完成了，画面附在下面这条用户消息里，只有一帧${where && turned?.ok ? `，头${HEAD_POSE[where].text}看的时候拍的，现在已经回正` : ''}。` }],
      details: { ms: Date.now() - t, bytes, backend: got.backend ?? '', where: turned?.ok ? where : null },
    }
    } finally {
      if (turned?.ok) {
        const back = await this.robot.headTurn({}).catch((e) => ({ ok: false, why: String(e?.message ?? e) }))
        if (!back?.ok) this.log?.warn?.('brain.look.head_zero_failed', { why: back?.why })
      }
    }
  }

  _onEvent(event) {
    if (event?.type === 'message_update') {
      const inner = event.assistantMessageEvent
      // Verbatim wire text, kept separate from the sentences that got spoken: a turn cut by
      // the sentence budget has a `lastText` that is not what the model wrote, and the whole
      // reason to print the answer is to see what it wrote.
      if (inner?.type === 'text_delta') this.rawOut += inner.delta ?? ''
      if (inner?.type === 'thinking_delta') this.rawThink += inner.delta ?? ''
      // A quietBefore tool (duck_battery, duck_sense) is being called: whatever the model said
      // before the call is a preamble the user does not want to hear (「我瞅一眼电量」 doubles
      // the wait and says nothing). The prompt asks for silence first; this is the guarantee.
      // Sentences still queued are dropped, the half-sentence in the stream buffer is discarded
      // so it cannot merge into the answer, and text is muted until the NEXT message -- the one
      // that carries the tool result -- starts. The sentence already playing is left to finish:
      // cutting it mid-word sounds worse than a short preamble, and it is logged so the
      // residual is measurable.
      if (inner?.type === 'toolcall_start') {
        const tc = event.message?.content?.[inner.contentIndex]
        const name = tc?.type === 'toolCall' ? tc.name : null
        if (name && this._quietTools?.has(name) && !this._mutePreamble) {
          const droppedQ = this.speaker.dropQueued?.('preamble') ?? 0
          const droppedBuf = this.stream?.discard?.() ?? 0
          this._mutePreamble = true
          const inFlight = Boolean(this.speaker.playing)
          if (droppedQ || droppedBuf || inFlight) {
            this.preamblesDropped = (this.preamblesDropped ?? 0) + 1
            this.log?.warn?.('brain.preamble_dropped', {
              turn: this.turnSeq, tool: name, queued: droppedQ, buffered: droppedBuf,
              playing: inFlight, text: this.rawOut.slice(0, 60),
            })
          } else {
            // The prompt did its job: nothing was said before the call. Keep the trace at debug.
            this.log?.debug?.('brain.preamble_clean', { turn: this.turnSeq, tool: name })
          }
        }
      }
      if (inner?.type === 'text_delta' && this._mutePreamble) {
        const sameMessage = event.message?.content?.some((c) => c?.type === 'toolCall')
        if (sameMessage) return // still the preamble message
        this._mutePreamble = false // the answer message begins: speak again
      }
      if (inner?.type === 'text_delta' && this.stream) {
        this.stream.push(inner.delta ?? '')
        if (inner.delta?.length && this.turnTiming && this.turnTiming.firstDeltaMs < 0) {
          this.turnTiming.firstDeltaMs = Date.now() - this.turnTiming.t0
        }
      }
      return
    }
    if (event?.type === 'message_end') {
      // Nested here, not inside message_update above: an event that never arrives cannot
      // report anything, and this one arrives once per turn at the end.
      // The endpoint reports *why* it stopped. Without this, running into llm.maxTokens looks
      // exactly like a model that had finished talking, and the report that arrives is "the
      // duck answers in fragments".
      const sr = event.message?.stopReason
      if (sr) this.stopReason = sr
      if (sr === 'error') {
        // The endpoint says why it stopped; keep the why. `stop=error` with nothing else is
        // a dead end for whoever reads the log ten minutes later (measured: a tool that threw
        // produced exactly that, and the throw was invisible).
        this.lastError = String(event.message?.errorMessage ?? '')
        this.log?.warn?.('brain.turn.error', { turn: this.turnSeq, error: this.lastError, chars: this.rawOut.length })
      }
      if (sr === 'length') {
        this.lengthCapped++
        this.log?.warn?.('brain.turn.length_capped', {
          turn: this.turnSeq,
          chars: this.rawOut.length,
          max_tokens: Number(this.values['llm.maxTokens']),
          hint: 'answer was cut off by max_tokens; raise DUCK_LLM_MAX_TOKENS',
        })
      }
    }
    if (event?.type === 'turn_end' || event?.type === 'agent_end') {
      // Nothing to do: prompt() resolving is the completion signal, and the
      // sentence stream is flushed there, not here, so ordering stays sane.
    }
  }

  /**
   * Ask something and let the answer be spoken as it is produced.
   * @param {string} userText
   * @param {{speak?: boolean, onSentence?: (s: string) => void}} [opts]
   * @returns {Promise<{text: string, sentences: string[], ms: number, spoken: boolean}>}
   */
  async say(userText, opts = {}) {
    const speak = opts.speak !== false
    const t0 = Date.now()
    // Per-turn stopwatch. `first_delta` is when the model produced anything at all and
    // `first_sentence` is when we had something we could start saying: the gap between
    // them is the sentence-splitter's cost, the gap before `first_delta` is the model's.
    // Without these two, "the tail is the LLM" was a guess about 10 s turns that could
    // equally have been the splitter or the queue.
    this.turnTiming = { t0, firstDeltaMs: -1, firstSentenceMs: -1 }
    this.rawOut = ''
    this.rawThink = ''
    this.stopReason = ''
    this.lastError = ''
    this.turnSeq++
    this.turns++
    // A frame pulled by last turn's duck_look belongs to last turn's question.
    this._pendingLook = null
    // F5: which language the person used decides which language we answer in, and the
    // speaker's voice follows the same answer (a Chinese-only voice reading English text
    // voice -- a Chinese voice reading English is not an accent, it is unreadable).
    this.answerLang = detectLang(userText)
    this.hintSpent = this.values['lang.directive'] !== false && Boolean(langDirective(this.answerLang))
    /** @type {string[]} */
    const sentences = []
    this.stream = new SentenceStream({
      transform: duckify,
      hardMin: Number(this.values['speak.hardMin'] ?? 4),
      firstMin: Number(this.values['speak.firstMin'] ?? 8),
      commaMin: Number(this.values['speak.commaMin'] ?? 12),
      maxChars: Number(this.values['speak.maxChars'] ?? 40),
      log: this.log,
      onSentence: (s) => {
        // When a budget is configured, the over-budget sentence is dropped and generation is
        // aborted. With the default (0) nothing is dropped: the duck reads the whole answer.
        if (this._capped || this._halted) return
        sentences.push(s)
        if (this.turnTiming && this.turnTiming.firstSentenceMs < 0) {
          this.turnTiming.firstSentenceMs = Date.now() - this.turnTiming.t0
        }
        opts.onSentence?.(s)
        if (speak) {
          this.speaker.start() // overlap: play while the rest is still being thought
          this.speaker.enqueue(s)
        }
        if (speak && maxSentences > 0 && sentences.length >= maxSentences) {
          this._capped = true
          this.cappedTurns++
          this.log?.info?.('brain.turn.capped', { turn: this.turnSeq, cap: maxSentences })
          // Deliberately not awaited: the duck has to stop talking now, not after the child
          // process has been reaped. But an un-held promise that rejects becomes an
          // unhandledRejection, and that takes the process down mid-sentence -- so the
          // rejection is held and reported here.
          this.abort()?.catch?.((e) => this.log?.warn?.('brain.cap.abort_failed', {
            turn: this.turnSeq, err: String(e?.message ?? e),
          }))
        }
      },
    })
    const startedAt = Date.now()
    const maxSentences = Math.max(0, Number(this.values['speak.maxSentences'] ?? 0))
    this._capped = false
    this._mutePreamble = false
    // A halt belongs to the turn that was interrupted; the next turn starts clean, and
    // the speaker has to be told the same thing or it keeps refusing the new sentences.
    this._halted = false
    this.speaker.beginTurn?.()
    this.log?.req?.('brain.turn', {
      turn: this.turnSeq, chars: String(userText ?? '').length, speak,
      cap: maxSentences > 0 ? maxSentences : 'none',
    })
    try {
      // The look happens before the question is asked, because "what do you see?" has
      // exactly one honest answer and it is not in the text.
      let image = opts.image ?? null
      this.visionState = image ? 'seen' : (sceneish(userText) ? 'not_asked' : '')
      // Whether this turn's frame is a re-send of the previous one. The prompt has to know:
      // asked about a direction, a model holding the same static frame tends to conclude its
      // eyes failed rather than that it is being shown the centre view only.
      this.visionReused = false
      if (image) this.lastLookAt = Date.now()
      // An image the caller supplied still has to be size-checked, or a 2 MB frame from a
      // `look` command turns the request into an endpoint error and the duck answers from
      // memory while believing it saw something.
      const askedToLook = wantsLook(userText, {
        lastLookAt: this.lastLookAt,
        topicMs: Number(this.values['vision.topicMs'] ?? 45000),
      })
      if (!image && this.camera && this.values['vision.enabled'] !== false && this.values['vision.auto'] !== false && askedToLook) {
        const t = Date.now()
        // force: a look is an observation of right now. A frame from the cache would answer
        // 「看看眼前有什么」 with what stood there before the last sentence was spoken.
        const got = await this.camera.grab({ force: true }).catch((e) => ({ ok: false, reason: String(e?.message ?? e) }))
        if (got?.ok && got.image) {
          image = got.image
          this.visionState = 'seen'
          this.visionReused = !!got.cached
          this.lastLookAt = Date.now()
          this.log?.info?.('brain.look', { ms: Date.now() - t, bytes: image.bytes, backend: got.backend, rotated: image.rotated ?? 0, cached: !!got.cached })
        } else {
          this.visionState = 'failed'
          this.log?.warn?.('brain.look.fail', { ms: Date.now() - t, reason: got?.reason ?? 'no frame', backend: got?.backend })
        }
      } else if (!image && this.values['vision.enabled'] !== false && !this.camera && askedToLook) {
        // No camera wired at all (backend off): still tell the model not to invent,
        // otherwise the persona's "我的眼睛" turns into a confident hallucination.
        this.visionState = 'failed'
      } else if (!image && !askedToLook && this.camera && this.values['vision.enabled'] !== false) {
        // The gate declined. Logged, because "the duck answered 看不到" is otherwise a
        // three-file investigation: the frame, the grab and the prompt all look healthy from
        // where the other vision logs are, and the one fact that decided the answer -- that
        // the sentence matched no look word -- was in no line at all.
        this.log?.info?.('brain.look.skip', {
          reason: this.values['vision.auto'] === false ? 'vision.auto=off' : 'no_look_word',
          // Without this the line reads as a dead end. It is not: the model can still pull a
          // frame itself, and which of the two paths was available decided the answer.
          tool: this.canLook,
          sceneish: sceneish(userText),
          text: String(userText ?? '').slice(0, 40),
        })
      }
      if (image && image.bytes > Number(this.values['vision.maxBytes'] ?? 400000)) {
        this.log?.warn?.('brain.look.too_big', { bytes: image.bytes, max: Number(this.values['vision.maxBytes'] ?? 400000) })
        image = null
        this.visionState = 'failed'
      }
      // A rejected frame must be rejected before the prompt is assembled: building the
      // message first and dropping the picture afterwards leaves the image in the payload
      // and only the bookkeeping says it was refused.
      const prompt = image && this.values['vision.enabled'] !== false
        ? [{
            role: 'user',
            timestamp: Date.now(),
            // pi-ai's ImageContent: base64 in `data`, media type in `mimeType`.
            content: [
              { type: 'text', text: String(userText ?? '') },
              { type: 'image', data: image.data, mimeType: image.mimeType ?? 'image/jpeg' },
            ],
          }]
        : String(userText ?? '')
      await this.agent.prompt(prompt)
    } catch (e) {
      // Aborting our own generation is the plan working, not a fault. Anything else
      // still has to surface, or a broken turn looks like a short answer.
      if (!this._capped && !this._halted) throw e
      this.log?.debug?.(this._capped ? 'brain.turn.aborted_at_cap' : 'brain.turn.aborted_at_halt', {
        err: String(e?.message ?? e).slice(0, 120),
      })
    } finally {
      // A failed or aborted generation still has to flush what already streamed,
      // otherwise the duck stops mid-word and the operator hears a truncation.
      // end() reports the tail through onSentence like any other sentence, so the
      // return value must NOT be enqueued again -- that would say it twice.
      this.stream.end()
      this.stream = null
    }
    this.lastText = sentences.join('')
    const genMs = Date.now() - startedAt
    // What came back, before the sentence budget trimmed it. `spoken` shorter than `chars`
    // is the cap doing its job; them differing for another reason is a stream bug.
    if (this.values['llm.logOutput'] !== false) {
      const maxChars = Number(this.values['llm.logMaxChars'] ?? 600)
      const body = []
      // Not clipped. `llm.logMaxChars` exists to keep the *input* transcript (persona, hints,
      // stale turns) from flooding the console; the answer is the thing a person opens the
      // log to read, and cutting it at 600 chars is how you lose the end of every explanation.
      if (this.rawThink.trim()) body.push(`thinking: ${clip(this.rawThink, maxChars)}`)
      body.push(this.rawOut)
      // `chars` counts visible characters, not wire bytes: the answer arrives with newlines
      // between sentences and the speaker joins them away, so a raw comparison showed
      // "chars=152 spoken=145" on a turn where nothing was lost. A log field that looks like
      // truncation on a healthy turn is worse than no field.
      const visible = this.rawOut.replace(/\s+/g, '').length
      this.log?.res?.('llm.out', {
        turn: this.turnSeq,
        chars: visible,
        spoken: this.lastText.replace(/\s+/g, '').length,
        raw_chars: this.rawOut.length,
        thinking_chars: this.rawThink.length,
        stop: this.stopReason || '?',
      }, { raw: body.join('\n') })
    }
    let spokenMs = -1
    if (speak && sentences.length && !this._halted) {
      await this.speaker.idle()
      spokenMs = Date.now() - t0
    }
    this.log?.res?.('brain.turn', {
      turn: this.turnSeq,
      sentences: sentences.length,
      gen_ms: genMs,
      first_delta_ms: this.turnTiming?.firstDeltaMs ?? -1,
      first_sentence_ms: this.turnTiming?.firstSentenceMs ?? -1,
      total_ms: Date.now() - t0,
      speak_ms: spokenMs,
      capped: this._capped,
      // F5 in numbers: the persona says "answer in the user's language" and models are
      // known to ignore instructions they find inconvenient, so compliance is measured
      // per turn and counted, not assumed. `hint` records that the per-request directive
      // was actually spent on this turn.
      lang_in: this.answerLang,
      lang_out: detectLang(this.lastText),
      hint: this.hintSpent ? 1 : 0,
    })
    if (['zh', 'en'].includes(this.answerLang) && detectLang(this.lastText) !== this.answerLang) {
      this.langMismatch++
      this.log?.warn?.('brain.lang_mismatch', {
        turn: this.turnSeq,
        wanted: this.answerLang,
        got: detectLang(this.lastText),
        hint: this.hintSpent ? 1 : 0,
      })
    }
    return {
      text: this.lastText,
      sentences,
      ms: Date.now() - t0,
      // Generation only. Callers that log "gen_ms" from `ms` were including the wait
      // for the duck to finish speaking, which made a 10 s turn look like a slow model
      // when part of it was audio playing.
      gen_ms: genMs,
      first_delta_ms: this.turnTiming?.firstDeltaMs ?? -1,
      first_sentence_ms: this.turnTiming?.firstSentenceMs ?? -1,
      spoken: speak && sentences.length > 0,
      truncated: this._capped,
    }
  }

  /**
   * Steer + local stop (decision D3): silence the duck now, then hand the new
   * instruction to the agent. The stop word itself is never spoken about.
   *
   * Killing the audio is not enough on its own: the answer is still streaming while we
   * speak, so without the halt the remaining sentences keep arriving and get queued --
   * the duck goes silent for exactly as long as it takes to synthesise the next one and
   * then carries on. Generation is aborted and the turn is closed here.
   * @param {string} text
   */
  async interrupt(text, extraAliases) {
    const stop = isStopWord(text, extraAliases ?? (this.values['steer.aliases'] ?? []).filter(Boolean))
    this._halted = true
    // Body before voice: a stop word means stop everything, and the duck walking off a table
    // is worse than half a sentence. halt() is a no-op unless motion is on AND connected.
    const stopped = await halt(this, 'stop-word').catch((e) => ({ halted: false, why: String(e?.message ?? e) }))
    const dropped = await this.speaker.halt()
    try {
      await this.agent.abort?.()
    } catch (e) {
      this.log?.warn?.('brain.interrupt.abort', { err: String(e?.message ?? e) })
    }
    this.log?.info?.('brain.interrupt', { stop_word: stop, dropped: dropped.dropped, body: stopped, turn: this.turnSeq })
    return { stopWord: stop, dropped: dropped.dropped, body: stopped, halted: true }
  }

  async abort() {
    try {
      await this.agent.abort?.()
    } catch (e) {
      this.log?.warn?.('brain.abort.failed', { err: String(e?.message ?? e) })
    }
    return this.speaker.stopAll()
  }

  stats() {
    return { turns: this.turns, model: this.model?.id, ...this.speaker.stats() }
  }
}
