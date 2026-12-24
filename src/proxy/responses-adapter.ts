import {
  isChatCompletionsPath,
  toChatCompletion,
  toResponsesPath,
  toResponsesRequestBody,
  SseTranslator,
} from './zen-responses.js'
import {
  isMessagesPath,
  messagesToResponsesPath,
  messagesToResponsesRequestBody,
  toAnthropicMessage,
  MessagesSseTranslator,
} from './anthropic-responses.js'
import { buildToolNameReverseMap } from './tool-names.js'

/** Turns one Responses SSE event into the client protocol's frames. */
export interface StreamTranslator {
  translate(eventName: string, data: string): string
}

/**
 * One client protocol (chat/completions or Anthropic Messages) served from the
 * upstream Responses API. The router sends the translated request upstream and
 * translates the reply back, so the client never sees the difference.
 */
export interface ResponsesAdapter {
  readonly name: 'chat' | 'messages'
  /** Client request URL -> the upstream Responses URL, query preserved. */
  upstreamUrl(url: string): string
  /** Translated body, or null when the request has no Responses equivalent. */
  translateRequest(body: Buffer): Buffer | null
  /** Non-streaming Responses payload -> client payload. `clientBody` is the untranslated request. */
  translateJson(payload: string, clientBody: Buffer): string
  /** A fresh translator for one streamed response. `clientBody` is the untranslated request. */
  createStream(clientBody: Buffer): StreamTranslator
}

/** Whether the client asked for a usage chunk on a streamed chat response. */
export function requestsStreamUsage(body: Buffer): boolean {
  try {
    const json = JSON.parse(body.toString('utf8')) as Record<string, unknown>
    const options = json.stream_options
    return Boolean(options && typeof options === 'object' && (options as Record<string, unknown>).include_usage)
  } catch {
    return false
  }
}

/**
 * `{shortened -> original}` for the tool names the router shortened on the way
 * upstream, read from the untranslated client request. Empty when the body is
 * not parseable JSON.
 */
function toolNamesFor(clientBody: Buffer): Map<string, string> {
  try {
    return buildToolNameReverseMap(JSON.parse(clientBody.toString('utf8')))
  } catch {
    return new Map()
  }
}

export function chatAdapter(options: { native: boolean }): ResponsesAdapter {
  return {
    name: 'chat',
    upstreamUrl: toResponsesPath,
    translateRequest: (body) => toResponsesRequestBody(body, { native: options.native }),
    translateJson: (payload, clientBody) => toChatCompletion(payload, toolNamesFor(clientBody)),
    createStream: (clientBody) => new SseTranslator(requestsStreamUsage(clientBody), toolNamesFor(clientBody)),
  }
}

export function messagesAdapter(): ResponsesAdapter {
  return {
    name: 'messages',
    upstreamUrl: messagesToResponsesPath,
    translateRequest: messagesToResponsesRequestBody,
    translateJson: (payload, clientBody) => toAnthropicMessage(payload, toolNamesFor(clientBody)),
    createStream: (clientBody) => new MessagesSseTranslator(toolNamesFor(clientBody)),
  }
}

/** Adapter for a Go request path, or null when the path is not translatable. */
export function adapterForPath(path: string): ResponsesAdapter | null {
  if (isChatCompletionsPath(path)) return chatAdapter({ native: true })
  if (isMessagesPath(path)) return messagesAdapter()
  return null
}

/** Parse the `GO_RESPONSES_MODELS` setting: comma-separated model ids; empty or `off` disables. */
export function parseResponsesModels(value: string | undefined, fallback: string[]): string[] {
  if (value === undefined) return fallback
  const trimmed = value.trim()
  if (!trimmed || trimmed.toLowerCase() === 'off') return []
  return trimmed.split(',').map((entry) => entry.trim()).filter(Boolean)
}
