/**
 * Tool-name length limit of the upstream Responses API.
 *
 * The upstream rejects any function/tool `name` longer than 64 characters
 * (`400 name must be at most 64 characters, got 89`). Clients do not know about
 * the limit: Claude Code names MCP tools `mcp__<server>__<tool>`, which easily
 * passes 64. The translators shorten every name on the way upstream and map it
 * back on the way down, so the client only ever sees its own names.
 */
import { createHash } from 'node:crypto'

export const MAX_TOOL_NAME = 64

const HASH_LENGTH = 8
// prefix + '_' + hash fills the limit exactly.
const PREFIX_LENGTH = MAX_TOOL_NAME - 1 - HASH_LENGTH

type Json = Record<string, unknown>

function asRecord(value: unknown): Json | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : null
}

/**
 * Names of up to 64 characters come back unchanged. A longer name becomes its
 * first 55 characters, `_`, and the first 8 hex digits of its SHA-256: exactly
 * 64 characters, and the same name always gives the same result, so a tool
 * defined on one turn and replayed from history on the next still matches.
 *
 * A value that is not a string is returned as is, so an absent or malformed
 * name is forwarded exactly as before.
 */
export function shortenToolName(name: string): string
export function shortenToolName(name: unknown): unknown
export function shortenToolName(name: unknown): unknown {
  if (typeof name !== 'string' || name.length <= MAX_TOOL_NAME) return name
  const digest = createHash('sha256').update(name).digest('hex').slice(0, HASH_LENGTH)
  return `${name.slice(0, PREFIX_LENGTH)}_${digest}`
}

/** The client's original name for a name the upstream sent back; a miss passes through unchanged. */
export function restoreToolName(name: string, map: ReadonlyMap<string, string>): string
export function restoreToolName(name: unknown, map: ReadonlyMap<string, string>): unknown
export function restoreToolName(name: unknown, map: ReadonlyMap<string, string>): unknown {
  return typeof name === 'string' ? (map.get(name) ?? name) : name
}

/**
 * `{shortened -> original}` for every name over the limit that the PARSED
 * client request carries anywhere a client can put a tool name:
 *
 * - Anthropic Messages: `tools[].name`, `tool_choice` `{type:'tool', name}`,
 *   `tool_use` blocks in `messages[].content`.
 * - chat/completions: `tools[].function.name`, `tool_choice.function.name`,
 *   `tool_calls[].function.name` on assistant messages, and the `name` of a
 *   legacy `role: "function"` message.
 *
 * Never throws: input that does not look like a request gives an empty map.
 */
export function buildToolNameReverseMap(clientBody: unknown): Map<string, string> {
  const map = new Map<string, string>()
  const note = (name: unknown) => {
    if (typeof name !== 'string' || name.length <= MAX_TOOL_NAME) return
    map.set(shortenToolName(name), name)
  }

  try {
    const body = asRecord(clientBody)
    if (!body) return map

    if (Array.isArray(body.tools)) {
      for (const entry of body.tools) {
        const tool = asRecord(entry)
        if (!tool) continue
        note(tool.name)
        note(asRecord(tool.function)?.name)
      }
    }

    const choice = asRecord(body.tool_choice)
    if (choice) {
      if (choice.type === 'tool') note(choice.name)
      note(asRecord(choice.function)?.name)
    }

    if (Array.isArray(body.messages)) {
      for (const entry of body.messages) {
        const message = asRecord(entry)
        if (!message) continue
        if (message.role === 'function') note(message.name)
        if (Array.isArray(message.tool_calls)) {
          for (const call of message.tool_calls) note(asRecord(asRecord(call)?.function)?.name)
        }
        if (Array.isArray(message.content)) {
          for (const block of message.content) {
            const b = asRecord(block)
            if (b?.type === 'tool_use') note(b.name)
          }
        }
      }
    }
  } catch {
    // A body this malformed has nothing to restore; whatever was collected stands.
  }
  return map
}
