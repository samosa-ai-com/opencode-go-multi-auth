import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import http from 'node:http'
import net from 'node:net'
import { ProxyServer } from '../dist/proxy/server.js'
import { KeyManager } from '../dist/router/key-manager.js'
import { CircuitBreaker } from '../dist/router/circuit-breaker.js'
import { QuotaTracker } from '../dist/router/quota-tracker.js'
import { LogStream } from '../dist/logging/log-stream.js'
import { NtfyNotifier } from '../dist/notification/ntfy.js'
import { RoutingStrategy } from '../dist/router/types.js'

// End to end through the real proxy: a client with a tool name over the
// upstream's 64 character limit must reach the upstream with a short name and
// must still be handed its own name back.

const EMBER = 'muse-ember-1.1-free'
const quietLogger = { info() {}, warn() {}, error() {}, debug() {} }

// 89 characters, the length from the upstream's `got 89` rejection.
const LONG_NAME = 'mcp__plugin_atlassian_atlassian__search_confluence_pages_using_cql_across_all_spaces_v1_2'
// Computed here, not with the module under test, so a broken shortenToolName cannot make a test pass.
const SHORT_NAME = `${LONG_NAME.slice(0, 55)}_${createHash('sha256').update(LONG_NAME).digest('hex').slice(0, 8)}`

/** Every tool name in a Responses request body, wherever the router may have put one. */
function namesIn(body) {
  const names = []
  for (const tool of body.tools ?? []) names.push(tool.name)
  if (body.tool_choice && typeof body.tool_choice === 'object') names.push(body.tool_choice.name)
  for (const item of body.input ?? []) {
    if (item.type === 'function_call') names.push(item.name)
    if (item.role === 'function') names.push(item.name)
  }
  return names.filter((name) => name !== undefined)
}

let upstream
let requests

// A stand-in for the real upstream: it enforces the same 64 character limit
// with the same error, and answers with a function_call that carries the name
// of the first tool as it was received.
before(async () => {
  requests = []
  upstream = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      requests.push({ method: req.method, url: req.url, headers: req.headers, raw })
      if (!req.url.endsWith('/responses')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{"input_tokens":1}')
        return
      }
      const body = JSON.parse(raw)
      const tooLong = namesIn(body).find((name) => name.length > 64)
      if (tooLong !== undefined) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: `name must be at most 64 characters, got ${tooLong.length}` } }))
        return
      }
      const call = {
        id: 'fc_e2e',
        type: 'function_call',
        status: 'completed',
        name: body.tools[0].name,
        call_id: 'call_e2e',
        arguments: '{"q":"x"}',
      }
      const payload = {
        id: 'resp_e2e',
        object: 'response',
        model: EMBER,
        status: 'completed',
        output: [call],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      }
      if (!body.stream) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(payload))
        return
      }
      const events = [
        ['response.created', { response: { id: payload.id, model: payload.model } }],
        ['response.output_item.added', { output_index: 0, item: { ...call, arguments: '' } }],
        ['response.function_call_arguments.delta', { output_index: 0, delta: call.arguments }],
        ['response.output_item.done', { output_index: 0, item: call }],
        ['response.completed', { response: payload }],
      ]
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join(''))
    })
  })
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
})

after(async () => {
  await new Promise((resolve) => upstream.close(resolve))
})

async function freePort() {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

async function startProxy() {
  const port = await freePort()
  const keyManager = new KeyManager()
  keyManager.addKey('key-one', 'Key 0', { id: 'k0', priority: 1 })
  const proxy = new ProxyServer(
    {
      port,
      upstreamUrl: `http://127.0.0.1:${upstream.address().port}/zen/go/v1`,
      upstreamUrlZen: `http://127.0.0.1:${upstream.address().port}/zen/v1`,
      requestTimeoutMs: 0,
      upstreamHungTimeoutMs: 0,
      fallbackCooldownMs: 60_000,
      keepAliveTimeoutMs: 5_000,
      headersTimeoutMs: 5_000,
      goResponsesModels: [EMBER],
    },
    keyManager,
    new CircuitBreaker(3),
    new QuotaTracker(100),
    new LogStream(),
    quietLogger,
    () => RoutingStrategy.PRIORITY_FAILOVER,
    new NtfyNotifier(),
  )
  await proxy.start()
  return { port, stop: () => proxy.stop() }
}

async function post(port, path, body, headers = {}) {
  requests.length = 0
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
  return { status: response.status, text: await response.text() }
}

const messagesBody = (extra = {}) => ({
  model: EMBER,
  max_tokens: 100,
  system: 'sys',
  tools: [{ name: LONG_NAME, description: 'Search', input_schema: { type: 'object', properties: { q: { type: 'string' } } } }],
  tool_choice: { type: 'tool', name: LONG_NAME },
  messages: [
    { role: 'user', content: 'go' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: LONG_NAME, input: { q: 'a' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'found' }] },
  ],
  ...extra,
})

const chatBody = (extra = {}) => ({
  model: EMBER,
  tools: [{ type: 'function', function: { name: LONG_NAME, description: 'Search', parameters: { type: 'object' } } }],
  tool_choice: { type: 'function', function: { name: LONG_NAME } },
  messages: [
    { role: 'user', content: 'go' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'call_a', type: 'function', function: { name: LONG_NAME, arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'call_a', content: 'found' },
  ],
  ...extra,
})

/** What the upstream saw: one Responses request whose every tool name is short and is the shortened client name. */
function assertUpstreamSawShortNames() {
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, '/zen/go/v1/responses')
  const sent = JSON.parse(requests[0].raw)
  const names = namesIn(sent)
  assert.equal(names.length, 3, 'tools, tool_choice and the function_call history item')
  for (const name of names) {
    assert.ok(name.length <= 64, `upstream got a ${name.length} character name`)
    assert.equal(name, SHORT_NAME)
  }
}

function sseEvents(text) {
  return text.split('\n\n').filter(Boolean).map((frame) => {
    const lines = frame.split('\n')
    return JSON.parse(lines.find((line) => line.startsWith('data: ')).slice(6))
  })
}

test('Messages, non-streaming: the upstream gets a short name and the client gets its own back', async () => {
  const proxy = await startProxy()
  try {
    const { status, text } = await post(proxy.port, '/v1/messages', messagesBody({ stream: false }), { 'anthropic-version': '2023-06-01' })
    assertUpstreamSawShortNames()
    assert.equal(status, 200)
    const message = JSON.parse(text)
    assert.equal(message.stop_reason, 'tool_use')
    const toolUse = message.content.find((block) => block.type === 'tool_use')
    assert.equal(toolUse.name, LONG_NAME)
    assert.equal(toolUse.id, 'call_e2e')
    assert.deepEqual(toolUse.input, { q: 'x' })
  } finally {
    await proxy.stop()
  }
})

test('Messages, streaming: the upstream gets a short name and the client gets its own back', async () => {
  const proxy = await startProxy()
  try {
    const { status, text } = await post(proxy.port, '/v1/messages', messagesBody({ stream: true }), { 'anthropic-version': '2023-06-01' })
    assertUpstreamSawShortNames()
    assert.equal(status, 200)
    const events = sseEvents(text)
    const starts = events.filter((event) => event.type === 'content_block_start' && event.content_block.type === 'tool_use')
    assert.equal(starts.length, 1)
    assert.equal(starts[0].content_block.name, LONG_NAME)
    assert.equal(events.find((event) => event.type === 'message_delta').delta.stop_reason, 'tool_use')
    assert.equal(events.filter((event) => event.delta?.type === 'input_json_delta').map((event) => event.delta.partial_json).join(''), '{"q":"x"}')
  } finally {
    await proxy.stop()
  }
})

test('chat/completions, non-streaming: the upstream gets a short name and the client gets its own back', async () => {
  const proxy = await startProxy()
  try {
    const { status, text } = await post(proxy.port, '/v1/chat/completions', chatBody({ stream: false }))
    assertUpstreamSawShortNames()
    assert.equal(status, 200)
    const completion = JSON.parse(text)
    assert.equal(completion.choices[0].finish_reason, 'tool_calls')
    assert.equal(completion.choices[0].message.tool_calls[0].function.name, LONG_NAME)
  } finally {
    await proxy.stop()
  }
})

test('chat/completions, streaming: the upstream gets a short name and the client gets its own back', async () => {
  const proxy = await startProxy()
  try {
    const { status, text } = await post(proxy.port, '/v1/chat/completions', chatBody({ stream: true }))
    assertUpstreamSawShortNames()
    assert.equal(status, 200)
    const frames = text.split('\n\n').filter(Boolean)
    assert.equal(frames.at(-1), 'data: [DONE]')
    const chunks = frames.slice(0, -1).map((frame) => JSON.parse(frame.slice(6)))
    const calls = chunks.flatMap((chunk) => chunk.choices[0]?.delta?.tool_calls ?? [])
    assert.deepEqual(calls.map((call) => call.function.name).filter((name) => name !== undefined), [LONG_NAME])
  } finally {
    await proxy.stop()
  }
})

test('count_tokens is not translated: the client name goes through as it is', async () => {
  const proxy = await startProxy()
  try {
    await post(proxy.port, '/v1/messages/count_tokens', messagesBody(), { 'anthropic-version': '2023-06-01' })
    assert.equal(requests.length, 1)
    assert.equal(requests[0].url, '/zen/go/v1/messages/count_tokens')
    const sent = JSON.parse(requests[0].raw)
    assert.equal(sent.tools[0].name, LONG_NAME)
    assert.equal(sent.tool_choice.name, LONG_NAME)
  } finally {
    await proxy.stop()
  }
})
