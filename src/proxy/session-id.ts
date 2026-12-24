import crypto from 'node:crypto'

/**
 * OpenCode Go rejects requests that carry no `x-opencode-session`
 * ("MissingSessionID"). OpenCode's built-in provider sends one; generic
 * OpenAI-compatible clients do not. For those, derive an id from the first user
 * message: it is the same on every turn of one conversation, so the upstream can
 * keep routing it to the same place, and it differs between conversations.
 *
 * System prompts are left out on purpose. They can carry per-turn details
 * (dates, tool lists), and the id must not change while a conversation grows.
 */
export function deriveConversationId(body: string | Buffer | undefined): string {
  let seed = 'no-conversation'
  const text = typeof body === 'string' ? body : body?.toString('utf8')
  if (text) {
    try {
      const json = JSON.parse(text) as { messages?: Array<{ role?: unknown; content?: unknown }> }
      const first = Array.isArray(json.messages) ? json.messages.find((m) => m?.role === 'user') : undefined
      if (first) seed = JSON.stringify(first.content ?? null)
    } catch {
      // not JSON: fall through to the constant seed
    }
  }
  return `router-${crypto.createHash('sha256').update(seed).digest('hex').slice(0, 24)}`
}
