/**
 * Minimal OpenAI-compatible client for the self-hosted endpoint.
 *
 * Two things that bit us earlier are handled here rather than at call sites:
 *   - the parameter is `max_tokens`, NOT `max_completion_tokens` (the endpoint is
 *     not a real OpenAI server and rejects the newer name);
 *   - reasoning models are slow. qwen3.8-flash-next measured 0.54-0.82s with
 *     `reasoning_effort:"none"` vs 4.3-18.8s with it on (requirement F3 / B5), so
 *     the field is always sent -- including the explicit null that means "off".
 *
 * The endpoint is plain internal HTTP with an empty key; there is nothing to
 * rotate, so the api key is never logged (log.js sanitises the key names anyway).
 */

export class LlmClient {
  /** @param {{values: Record<string, any>, log?: import('../log.js').Logger}} cfg */
  constructor({ values, log }) {
    this.cfg = values
    this.log = log
    this.base = String(values['llm.base']).replace(/\/$/, '')
    this.model = String(values['llm.model'])
    this.key = String(values['llm.key'] || 'EMPTY')
  }

  /**
   * @param {Array<object>} messages
   * @param {{images?: string[], signal?: AbortSignal, maxTokens?: number, temperature?: number,
   *          reasoning?: string|null, model?: string}} [opts]
   * @returns {Promise<{text: string, ms: number, usage: object|null, model: string}>}
   */
  async chat(messages, opts = {}) {
    const t0 = Date.now()
    const model = opts.model ?? this.model
    const reasoning = opts.reasoning === undefined ? this.cfg['llm.reasoning'] : opts.reasoning
    const body = {
      model,
      messages,
      stream: Boolean(opts.stream),
      max_tokens: opts.maxTokens ?? Number(this.cfg['llm.maxTokens']),
      temperature: opts.temperature ?? Number(this.cfg['llm.temperature']),
      reasoning_effort: reasoning === 'none' ? null : reasoning || null,
      chat_template_kwargs: { enable_thinking: false },
    }
    if (opts.images?.length) {
      // Attach images to the last user turn; this endpoint takes OpenAI shape
      // (verified: a base64 image part is answered correctly).
      const last = messages[messages.length - 1]
      if (last && last.role === 'user' && typeof last.content === 'string') {
        last.content = [
          { type: 'text', text: last.content },
          ...opts.images.map((b64) => ({ type: 'image_url', image_url: { url: `data:image/png;base64,${b64}` } })),
        ]
      }
    }

    if (this.log) {
      this.log.req('llm.chat', {
        model,
        msgs: messages.length,
        images: opts.images?.length ?? 0,
        max_tokens: body.max_tokens,
        reasoning: body.reasoning_effort,
      })
    }

    const ctl = new AbortController()
    const timeout = setTimeout(() => ctl.abort(), Math.round(Number(this.cfg['llm.timeout']) * 1000))
    if (opts.signal) opts.signal.addEventListener('abort', () => ctl.abort(), { once: true })
    let res
    try {
      res = await fetch(`${this.base}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.key}` },
        body: JSON.stringify(body),
        signal: ctl.signal,
      })
    } finally {
      clearTimeout(timeout)
    }
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 300)
      if (this.log) this.log.error('llm.http', { status: res.status, detail })
      throw new Error(`LLM HTTP ${res.status}: ${detail}`)
    }
    const json = await res.json()
    const text = (json.choices?.[0]?.message?.content ?? '').toString().trim()
    const ms = Date.now() - t0
    // Token counts are flattened: the logger renders objects as [object Object],
    // which turns the one number we track for cost back into noise.
    if (this.log) {
      const u = json.usage ?? {}
      this.log.res('llm.chat', {
        ms,
        chars: text.length,
        tokens_in: u.prompt_tokens ?? -1,
        tokens_out: u.completion_tokens ?? -1,
        finish: json.choices?.[0]?.finish_reason,
      })
    }
    return { text, ms, usage: json.usage ?? null, model }
  }
}

/** Short-reply prompt shared by the voice loop and `look` (requirement F2: short
 *  replies are what keep time-to-first-audio inside the budget). */
export const SYSTEM_PROMPT =
  '你是一只电子鸭子机器人的语音助手，名字叫小鸭。回答要口语化、极短，一般一到两句话，' +
  '不要列表、不要 Markdown、不要表情符号，因为回答会被朗读出来。' +
  '对方说英文就用英文回答。看不到或听不到就直说，不要编造。'
