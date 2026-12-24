import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { ProxyServer } from '../dist/proxy/server.js'
import { KeyManager } from '../dist/router/key-manager.js'
import { CircuitBreaker } from '../dist/router/circuit-breaker.js'
import { QuotaTracker } from '../dist/router/quota-tracker.js'
import { LogStream } from '../dist/logging/log-stream.js'
import { NtfyNotifier } from '../dist/notification/ntfy.js'
import { RoutingStrategy } from '../dist/router/types.js'

const EMBER = 'muse-ember-1.1-free'
const quietLogger = { info() {}, warn() {}, error() {}, debug() {} }

const CHAT_PASSTHROUGH_SSE = 'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":null}]}\n\ndata: [DONE]\n\n'

function responsesPayload() {
  return {
    id: 'resp_t',
    object: 'response',
    model: EMBER,
    status: 'completed',
    output: [
      { id: 'rs_x', type: 'reasoning', status: 'completed', summary: [], encrypted_content: 'BLOB' },
      { id: 'msg_x', type: 'message', role: 'assistant', phase: 'commentary', status: 'completed', content: [{ type: 'output_text', text: 'Looking.' }] },
      { id: 'fc_x', type: 'function_call', status: 'completed', name: 'bash', call_id: 'call_x', arguments: '{"command":"ls"}' },
    ],
    usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
  }
}

function responsesSse(payload) {
  const [reasoning, message, call] = payload.output
  const events = [
    ['response.created', { response: { id: payload.id, model: payload.model } }],
    ['response.output_item.done', { output_index: 0, item: reasoning }],
    ['response.output_item.added', { output_index: 1, item: { ...message, content: [] } }],
    ['response.output_text.delta', { output_index: 1, delta: 'Looking.' }],
    ['response.output_item.done', { output_index: 1, item: message }],
    ['response.output_item.added', { output_index: 2, item: { ...call, arguments: '' } }],
    ['response.function_call_arguments.delta', { output_index: 2, delta: call.arguments }],
    ['response.output_item.done', { output_index: 2, item: call }],
    ['response.completed', { response: payload }],
  ]
  return events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join('')
}

let upstream
let requests
let exhaustedKeys

before(async () => {
  requests = []
  exhaustedKeys = new Set()
  upstream = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const record = { method: req.method, url: req.url, headers: req.headers, raw }
      requests.push(record)
      const key = String(req.headers.authorization ?? '').replace('Bearer ', '')
      if (exhaustedKeys.has(key)) {
        res.writeHead(429, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { type: 'FreeUsageLimitError', message: 'usage limit reached' } }))
        return
      }
      if (req.url.endsWith('/responses')) {
        const body = JSON.parse(raw)
        if (body.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.end(responsesSse(responsesPayload()))
        } else {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify(responsesPayload()))
        }
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(CHAT_PASSTHROUGH_SSE)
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

async function startProxy({ models = [EMBER], keys = ['key-one'] } = {}) {
  const port = await freePort()
  const keyManager = new KeyManager()
  keys.forEach((key, index) => keyManager.addKey(key, `Key ${index}`, { id: `k${index}`, priority: index + 1 }))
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
      goResponsesModels: models,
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

const chatBody = (model, extra = {}) => ({
  model,
  stream: true,
  stream_options: { include_usage: true },
  tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
  messages: [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'go' },
    { role: 'assistant', content: 'Checking.', tool_calls: [{ id: 'call_a', type: 'function', function: { name: 'bash', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'call_a', content: 'ok' },
  ],
  ...extra,
})

test('Ember chat request reaches the upstream as a Responses request with phase, and replies as chat chunks', async () => {
  const proxy = await startProxy()
  try {
    const { status, text } = await post(proxy.port, '/v1/chat/completions', chatBody(EMBER))
    assert.equal(status, 200)
    assert.equal(requests.length, 1)
    assert.equal(requests[0].url, '/zen/go/v1/responses')
    assert.ok(requests[0].headers['x-opencode-session'], 'Go needs x-opencode-session')
    const sent = JSON.parse(requests[0].raw)
    assert.equal(sent.store, false)
    assert.equal('stream_options' in sent, false)
    assert.equal('messages' in sent, false)
    assert.equal(sent.input.find((item) => item.role === 'assistant').phase, 'commentary')

    const frames = text.split('\n\n').filter(Boolean)
    assert.equal(frames.at(-1), 'data: [DONE]')
    const chunks = frames.slice(0, -1).map((frame) => JSON.parse(frame.slice(6)))
    const finish = chunks.find((chunk) => chunk.choices[0]?.finish_reason)
    assert.equal(finish.choices[0].finish_reason, 'tool_calls')
    assert.equal(finish.choices[0].delta.reasoning_details[0].data, 'BLOB')
    assert.ok(chunks.at(-1).usage, 'usage chunk, because the client asked for it')
  } finally {
    await proxy.stop()
  }
})

test('Ember non-streaming chat request is translated both ways', async () => {
  const proxy = await startProxy()
  try {
    const { status, text } = await post(proxy.port, '/v1/chat/completions', chatBody(EMBER, { stream: false }))
    assert.equal(status, 200)
    assert.equal(requests[0].url, '/zen/go/v1/responses')
    const completion = JSON.parse(text)
    assert.equal(completion.object, 'chat.completion')
    assert.equal(completion.choices[0].finish_reason, 'tool_calls')
    assert.equal(completion.choices[0].message.reasoning_details[0].data, 'BLOB')
  } finally {
    await proxy.stop()
  }
})

test('another Go model is passed through unchanged, byte for byte', async () => {
  const proxy = await startProxy()
  try {
    const { status, text } = await post(proxy.port, '/v1/chat/completions', chatBody('glm-5'))
    assert.equal(status, 200)
    assert.equal(requests[0].url, '/zen/go/v1/chat/completions')
    const sent = JSON.parse(requests[0].raw)
    assert.equal(sent.messages.length, 4)
    assert.equal(sent.model, 'glm-5')
    assert.equal(text, CHAT_PASSTHROUGH_SSE)
  } finally {
    await proxy.stop()
  }
})

test('a `*` model list translates every model, and non-completion paths stay pass-through', async () => {
  const proxy = await startProxy({ models: ['*'] })
  try {
    await post(proxy.port, '/v1/chat/completions', chatBody('glm-5'))
    assert.equal(requests[0].url, '/zen/go/v1/responses')
    assert.equal(JSON.parse(requests[0].raw).model, 'glm-5')
    await post(proxy.port, '/v1/embeddings', { model: 'text-embedding-3-small', input: 'hi' })
    assert.equal(requests[0].url, '/zen/go/v1/embeddings')
  } finally {
    await proxy.stop()
  }
})

test('with the model list empty, Ember is passed through too', async () => {
  const proxy = await startProxy({ models: [] })
  try {
    const { text } = await post(proxy.port, '/v1/chat/completions', chatBody(EMBER))
    assert.equal(requests[0].url, '/zen/go/v1/chat/completions')
    assert.equal(text, CHAT_PASSTHROUGH_SSE)
  } finally {
    await proxy.stop()
  }
})

test('Ember Messages request is translated to Responses and answered as Messages events', async () => {
  const proxy = await startProxy()
  try {
    const { status, text } = await post(proxy.port, '/v1/messages', {
      model: EMBER,
      max_tokens: 100,
      stream: true,
      system: 'sys',
      tools: [{ name: 'bash', input_schema: { type: 'object' } }],
      messages: [{ role: 'user', content: 'go' }],
    }, { 'anthropic-version': '2023-06-01' })
    assert.equal(status, 200)
    assert.equal(requests[0].url, '/zen/go/v1/responses')
    const types = text.split('\n\n').filter(Boolean).map((frame) => JSON.parse(frame.split('\n')[1].slice(6)).type)
    assert.equal(types[0], 'message_start')
    assert.equal(types.at(-1), 'message_stop')
    assert.ok(types.includes('content_block_delta'))
  } finally {
    await proxy.stop()
  }
})

test('Ember count_tokens and other paths are not translated', async () => {
  const proxy = await startProxy()
  try {
    await post(proxy.port, '/v1/messages/count_tokens', { model: EMBER, messages: [{ role: 'user', content: 'x' }] })
    assert.equal(requests[0].url, '/zen/go/v1/messages/count_tokens')
  } finally {
    await proxy.stop()
  }
})

test('an untranslatable Ember request is forwarded natively instead of failing', async () => {
  const proxy = await startProxy()
  try {
    const body = chatBody(EMBER)
    body.messages[1].content = [{ type: 'image_url', image_url: {} }]
    await post(proxy.port, '/v1/chat/completions', body)
    assert.equal(requests[0].url, '/zen/go/v1/chat/completions')
  } finally {
    await proxy.stop()
  }
})

test('quota failover still works through the translated path', async () => {
  const proxy = await startProxy({ keys: ['key-one', 'key-two'] })
  exhaustedKeys.add('key-one')
  try {
    const { status } = await post(proxy.port, '/v1/chat/completions', chatBody(EMBER))
    assert.equal(status, 200)
    assert.deepEqual(requests.map((request) => request.headers.authorization), ['Bearer key-one', 'Bearer key-two'])
    assert.ok(requests.every((request) => request.url === '/zen/go/v1/responses'))
  } finally {
    exhaustedKeys.clear()
    await proxy.stop()
  }
})
