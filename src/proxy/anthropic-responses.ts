/**
 * Anthropic Messages (`POST /v1/messages`) <-> OpenAI Responses translation.
 *
 * Claude Code talks the Messages protocol. A reasoning model that lives on the
 * Responses API (muse-ember-1.1-free) needs the per-message `phase` tag on
 * replayed assistant turns: a preamble marked `commentary` tells it the turn is
 * not over. The Messages protocol has no such field and the upstream's own
 * conversion drops it, so every narration before a tool call is replayed
 * untagged and the model ends the turn without calling the tool. Translating in
 * the router lets it send the tag.
 *
 * Every function fails open: when a request cannot be represented, the caller
 * gets null and forwards the original request natively instead.
 */

import { restoreToolName, shortenToolName } from './tool-names.js'

const MESSAGES_SUFFIX = '/messages'

export function isMessagesPath(path: string): boolean {
  const stripped = path.replace(/\/+$/, '')
  return stripped === '/v1/messages' || stripped === '/messages'
}

/** Rewrite `/v1/messages` -> `/v1/responses`, query preserved. */
export function messagesToResponsesPath(url: string): string {
  const [path, ...rest] = url.split('?')
  const stripped = path.replace(/\/+$/, '')
  if (!stripped.endsWith(MESSAGES_SUFFIX)) return url
  const rewritten = stripped.slice(0, -MESSAGES_SUFFIX.length) + '/responses'
  return rest.length ? `${rewritten}?${rest.join('?')}` : rewritten
}

type Json = Record<string, unknown>

function asRecord(value: unknown): Json | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : null
}

/** Anthropic `system` (string or text blocks) -> one string. */
function systemText(system: unknown): string | null {
  if (typeof system === 'string') return system
  if (!Array.isArray(system)) return null
  const parts: string[] = []
  for (const block of system) {
    const b = asRecord(block)
    if (b && b.type === 'text' && typeof b.text === 'string') parts.push(b.text)
  }
  return parts.length ? parts.join('\n\n') : null
}

function imageUrl(block: Json): string | null {
  const source = asRecord(block.source)
  if (!source) return null
  if (source.type === 'base64' && typeof source.media_type === 'string' && typeof source.data === 'string') {
    return `data:${source.media_type};base64,${source.data}`
  }
  if (source.type === 'url' && typeof source.url === 'string') return source.url
  return null
}

/** `tool_result.content` (string or blocks) -> Responses `function_call_output.output`. */
function toolResultOutput(content: unknown): unknown | null {
  if (content === undefined || content === null) return ''
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return null
  const items: Json[] = []
  let hasImage = false
  for (const entry of content) {
    const b = asRecord(entry)
    if (!b) return null
    if (b.type === 'text' && typeof b.text === 'string') {
      items.push({ type: 'input_text', text: b.text })
    } else if (b.type === 'image') {
      const url = imageUrl(b)
      if (!url) return null
      hasImage = true
      items.push({ type: 'input_image', image_url: url })
    } else {
      return null
    }
  }
  if (!hasImage) return items.map((item) => item.text as string).join('\n')
  return items
}

function toolChoice(choice: unknown): unknown {
  const c = asRecord(choice)
  if (!c) return undefined
  if (c.type === 'auto') return 'auto'
  if (c.type === 'any') return 'required'
  if (c.type === 'none') return 'none'
  if (c.type === 'tool' && typeof c.name === 'string') return { type: 'function', name: shortenToolName(c.name) }
  return undefined
}

const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max'])

/**
 * Messages request body -> Responses request body, shaped like native OpenCode
 * (developer system message, typed items, store:false, encrypted reasoning).
 */
export function messagesToResponsesRequestBody(body: Buffer): Buffer | null {
  let parsed: Json
  try {
    parsed = JSON.parse(body.toString('utf8'))
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.messages)) return null

  const input: unknown[] = []
  const system = systemText(parsed.system)
  if (system) input.push({ type: 'message', role: 'developer', content: system })

  for (const message of parsed.messages) {
    const m = asRecord(message)
    if (!m) return null
    const blocks: unknown[] | null = typeof m.content === 'string'
      ? [{ type: 'text', text: m.content }]
      : Array.isArray(m.content) ? m.content : null
    if (!blocks) return null

    // Claude Code injects hook output as a `system` message inside `messages`.
    if (m.role === 'system' || m.role === 'developer') {
      const parts: string[] = []
      for (const entry of blocks) {
        const b = asRecord(entry)
        if (!b || b.type !== 'text' || typeof b.text !== 'string') return null
        if (b.text) parts.push(b.text)
      }
      if (parts.length) input.push({ type: 'message', role: 'developer', content: parts.join('\n\n') })
      continue
    }

    if (m.role === 'user') {
      const results: Json[] = []
      const parts: Json[] = []
      for (const entry of blocks) {
        const b = asRecord(entry)
        if (!b) return null
        if (b.type === 'text' && typeof b.text === 'string') {
          if (b.text) parts.push({ type: 'input_text', text: b.text })
        } else if (b.type === 'image') {
          const url = imageUrl(b)
          if (!url) return null
          parts.push({ type: 'input_image', image_url: url })
        } else if (b.type === 'tool_result') {
          results.push(b)
        } else {
          return null
        }
      }
      // Anthropic requires tool_result blocks first in a user turn; the
      // Responses function_call_output items must follow their function_call.
      for (const result of results) {
        const output = toolResultOutput(result.content)
        if (output === null) return null
        input.push({ type: 'function_call_output', call_id: result.tool_use_id, output })
      }
      if (parts.length) input.push({ type: 'message', role: 'user', content: parts })
      continue
    }

    if (m.role === 'assistant') {
      const hasToolUse = blocks.some((entry) => asRecord(entry)?.type === 'tool_use')
      let pending = ''
      const flush = () => {
        if (!pending) return
        input.push({
          type: 'message',
          role: 'assistant',
          status: 'completed',
          // Narration that comes with a tool call is a preamble, not an answer.
          phase: hasToolUse ? 'commentary' : 'final_answer',
          content: [{ type: 'output_text', text: pending }],
        })
        pending = ''
      }
      for (const entry of blocks) {
        const b = asRecord(entry)
        if (!b) return null
        if (b.type === 'text' && typeof b.text === 'string') {
          pending += b.text
        } else if (b.type === 'tool_use' && typeof b.id === 'string' && typeof b.name === 'string') {
          flush()
          input.push({
            type: 'function_call',
            id: b.id.startsWith('call_') ? `fc_${b.id.slice(5)}` : b.id,
            call_id: b.id,
            name: shortenToolName(b.name),
            arguments: JSON.stringify(b.input ?? {}),
            status: 'completed',
          })
        } else if (b.type === 'thinking' || b.type === 'redacted_thinking') {
          // This router emits no thinking blocks, so any seen here came from
          // another model and cannot be replayed to this one.
          continue
        } else {
          return null
        }
      }
      flush()
      continue
    }

    return null
  }

  const translated: Json = { model: parsed.model, input, store: false, include: ['reasoning.encrypted_content'] }
  // Upstream (Ember) requires max_output_tokens >= 16; clamp tiny caller
  // budgets (e.g. /model validation pings) instead of failing. Budgets >= 16 pass verbatim.
  if (typeof parsed.max_tokens === 'number') translated.max_output_tokens = Math.max(16, parsed.max_tokens)
  for (const key of ['temperature', 'top_p', 'stream']) {
    if (parsed[key] !== undefined) translated[key] = parsed[key]
  }
  if (Array.isArray(parsed.tools)) {
    const tools = parsed.tools
      .map(asRecord)
      .filter((tool): tool is Json => !!tool && (tool.type === undefined || tool.type === 'custom') && typeof tool.name === 'string')
      .map((tool) => ({
        type: 'function',
        name: shortenToolName(tool.name),
        description: tool.description,
        parameters: tool.input_schema ?? { type: 'object', properties: {} },
        strict: false,
      }))
    if (tools.length) translated.tools = tools
  }
  const choice = toolChoice(parsed.tool_choice)
  if (choice !== undefined && translated.tools) translated.tool_choice = choice
  if (asRecord(parsed.tool_choice)?.disable_parallel_tool_use === true) translated.parallel_tool_calls = false
  const effort = asRecord(parsed.output_config)?.effort
  if (typeof effort === 'string' && EFFORTS.has(effort)) translated.reasoning = { effort }
  return Buffer.from(JSON.stringify(translated), 'utf8')
}

function messageText(output: unknown): string {
  if (!Array.isArray(output)) return ''
  let text = ''
  for (const entry of output) {
    const item = asRecord(entry)
    if (!item || item.type !== 'message' || !Array.isArray(item.content)) continue
    for (const part of item.content) {
      const p = asRecord(part)
      if (p?.type === 'output_text' && typeof p.text === 'string') text += p.text
      else if (p?.type === 'refusal' && typeof p.refusal === 'string') text += p.refusal
    }
  }
  return text
}

function parseArguments(raw: unknown): unknown {
  if (typeof raw !== 'string' || !raw) return {}
  try {
    return JSON.parse(raw)
  } catch {
    return {}
  }
}

function stopReason(status: unknown, hasToolUse: boolean): string {
  if (hasToolUse) return 'tool_use'
  return status === 'incomplete' ? 'max_tokens' : 'end_turn'
}

function messageUsage(usage: unknown): Json {
  const u = asRecord(usage) ?? {}
  const cached = typeof asRecord(u.input_tokens_details)?.cached_tokens === 'number'
    ? asRecord(u.input_tokens_details)!.cached_tokens as number
    : 0
  const input = typeof u.input_tokens === 'number' ? u.input_tokens : 0
  const mapped: Json = {
    input_tokens: Math.max(0, input - cached),
    output_tokens: typeof u.output_tokens === 'number' ? u.output_tokens : 0,
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: 0,
  }
  if (typeof u.cost === 'number') mapped.cost = u.cost
  if (u.opencode && typeof u.opencode === 'object') mapped.opencode = u.opencode
  return mapped
}

/**
 * Non-streaming Responses payload -> Anthropic Messages payload. `toolNames`
 * maps the shortened tool names the router sent upstream back to the client's own.
 */
export function toAnthropicMessage(payload: string, toolNames: ReadonlyMap<string, string> = new Map()): string {
  let parsed: Json
  try {
    parsed = JSON.parse(payload)
  } catch {
    return payload
  }
  if (!parsed || typeof parsed !== 'object' || parsed.error) return payload
  if (parsed.object !== 'response') return payload

  const content: Json[] = []
  const text = messageText(parsed.output)
  if (text) content.push({ type: 'text', text })
  let hasToolUse = false
  if (Array.isArray(parsed.output)) {
    for (const entry of parsed.output) {
      const item = asRecord(entry)
      if (item?.type !== 'function_call') continue
      hasToolUse = true
      content.push({ type: 'tool_use', id: item.call_id ?? item.id, name: restoreToolName(item.name, toolNames), input: parseArguments(item.arguments) })
    }
  }
  return JSON.stringify({
    id: typeof parsed.id === 'string' ? `msg_${parsed.id}` : 'msg_router',
    type: 'message',
    role: 'assistant',
    model: parsed.model,
    content,
    stop_reason: stopReason(parsed.status, hasToolUse),
    stop_sequence: null,
    usage: messageUsage(parsed.usage),
  })
}

interface OpenBlock {
  index: number
  kind: 'text' | 'tool_use'
  streamedArguments: boolean
}

/**
 * Responses SSE events -> Anthropic Messages SSE events. Fed in order by the
 * caller. Text blocks open lazily on the first text delta so an empty message
 * item produces no empty block.
 */
export class MessagesSseTranslator {
  private id = 'msg_router'
  private model = ''
  private started = false
  private finished = false
  private nextIndex = 0
  private sawToolUse = false
  private readonly open = new Map<string, OpenBlock>()
  // Shortened tool name the upstream returns -> the name the client sent.
  private readonly toolNames: ReadonlyMap<string, string>

  constructor(toolNames: ReadonlyMap<string, string> = new Map()) {
    this.toolNames = toolNames
  }

  translate(eventName: string, data: string): string {
    let parsed: Json
    try {
      parsed = JSON.parse(data)
    } catch {
      return ''
    }
    if (this.finished) return ''

    if (eventName === 'response.created' || eventName === 'response.in_progress') {
      const response = asRecord(parsed.response)
      if (response) {
        if (typeof response.id === 'string') this.id = `msg_${response.id}`
        if (typeof response.model === 'string') this.model = response.model
      }
      return this.start()
    }

    if (eventName === 'response.output_item.added') {
      const item = asRecord(parsed.item)
      if (item?.type !== 'function_call') return ''
      return this.start() + this.openToolUse(parsed.output_index, item)
    }

    if (eventName === 'response.output_text.delta') {
      const delta = typeof parsed.delta === 'string' ? parsed.delta : ''
      if (!delta) return ''
      let out = this.start()
      const key = this.keyFor(parsed.output_index)
      let block = this.open.get(key)
      if (!block) {
        block = { index: this.nextIndex++, kind: 'text', streamedArguments: false }
        this.open.set(key, block)
        out += this.event('content_block_start', { type: 'content_block_start', index: block.index, content_block: { type: 'text', text: '' } })
      }
      return out + this.event('content_block_delta', { type: 'content_block_delta', index: block.index, delta: { type: 'text_delta', text: delta } })
    }

    if (eventName === 'response.function_call_arguments.delta') {
      const delta = typeof parsed.delta === 'string' ? parsed.delta : ''
      const block = this.open.get(this.keyFor(parsed.output_index))
      if (!delta || !block || block.kind !== 'tool_use') return ''
      block.streamedArguments = true
      return this.event('content_block_delta', { type: 'content_block_delta', index: block.index, delta: { type: 'input_json_delta', partial_json: delta } })
    }

    if (eventName === 'response.output_item.done') {
      const item = asRecord(parsed.item)
      if (!item) return ''
      const key = this.keyFor(parsed.output_index)
      if (item.type === 'function_call') {
        let out = this.start()
        let block = this.open.get(key)
        if (!block) out += this.openToolUse(parsed.output_index, item)
        block = this.open.get(key)!
        if (!block.streamedArguments) {
          const args = typeof item.arguments === 'string' && item.arguments ? item.arguments : '{}'
          out += this.event('content_block_delta', { type: 'content_block_delta', index: block.index, delta: { type: 'input_json_delta', partial_json: args } })
        }
        return out + this.close(key)
      }
      if (item.type === 'message') return this.close(key)
      return ''
    }

    if (eventName === 'response.completed' || eventName === 'response.incomplete') {
      const response = asRecord(parsed.response)
      let out = this.start()
      for (const key of [...this.open.keys()]) out += this.close(key)
      this.finished = true
      out += this.event('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: stopReason(response?.status, this.sawToolUse), stop_sequence: null },
        usage: messageUsage(response?.usage),
      })
      return out + this.event('message_stop', { type: 'message_stop' })
    }

    if (eventName === 'response.failed' || eventName === 'error') {
      this.finished = true
      const error = asRecord(parsed.error) ?? asRecord(asRecord(parsed.response)?.error) ?? {}
      const message = typeof error.message === 'string' ? error.message : 'Upstream response failed'
      return this.event('error', { type: 'error', error: { type: 'api_error', message } })
    }

    return ''
  }

  private keyFor(outputIndex: unknown): string {
    return typeof outputIndex === 'number' ? `index:${outputIndex}` : 'index:unknown'
  }

  private start(): string {
    if (this.started) return ''
    this.started = true
    return this.event('message_start', {
      type: 'message_start',
      message: {
        id: this.id,
        type: 'message',
        role: 'assistant',
        model: this.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    })
  }

  private openToolUse(outputIndex: unknown, item: Json): string {
    const key = this.keyFor(outputIndex)
    if (this.open.has(key)) return ''
    this.sawToolUse = true
    const block: OpenBlock = { index: this.nextIndex++, kind: 'tool_use', streamedArguments: false }
    this.open.set(key, block)
    return this.event('content_block_start', {
      type: 'content_block_start',
      index: block.index,
      content_block: { type: 'tool_use', id: item.call_id ?? item.id, name: restoreToolName(item.name, this.toolNames), input: {} },
    })
  }

  private close(key: string): string {
    const block = this.open.get(key)
    if (!block) return ''
    this.open.delete(key)
    return this.event('content_block_stop', { type: 'content_block_stop', index: block.index })
  }

  private event(name: string, payload: Json): string {
    return `event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`
  }
}
