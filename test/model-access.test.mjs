import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import { ProxyServer } from '../dist/proxy/server.js'
import { DashboardServer } from '../dist/dashboard/server.js'
import { KeyManager } from '../dist/router/key-manager.js'
import { CircuitBreaker } from '../dist/router/circuit-breaker.js'
import { QuotaTracker } from '../dist/router/quota-tracker.js'
import { LogStream } from '../dist/logging/log-stream.js'
import { NtfyNotifier } from '../dist/notification/ntfy.js'
import { RoutingStrategy } from '../dist/router/types.js'

const quietLogger = { info() {}, warn() {}, error() {}, debug() {} }

let upstream
let hits
let denials
let catalogs
let catalogDelayMs

before(async () => {
  upstream = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      const key = String(req.headers.authorization ?? '').replace('Bearer ', '')
      hits.push({ url: req.url, key })
      const send = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(body))
      }
      if (req.url.endsWith('/models')) {
        const ids = catalogs[key]
        setTimeout(() => {
          if (!ids) return send(500, { error: 'catalog unavailable' })
          send(200, { object: 'list', data: ids.map((id) => ({ id, object: 'model' })) })
        }, catalogDelayMs)
        return
      }
      if (denials[key]) return send(403, { error: { message: denials[key] } })
      send(200, { id: 'c1', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: key } }] })
    })
  })
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
})

after(async () => {
  await new Promise((resolve) => upstream.close(resolve))
})

beforeEach(() => {
  hits = []
  denials = {}
  catalogs = { 'key-one': ['a', 'b'], 'key-two': ['b', 'c'] }
  catalogDelayMs = 0
})

function twoKeys() {
  const keyManager = new KeyManager()
  keyManager.addKey('key-one', 'One', { id: 'k0', priority: 1 })
  keyManager.addKey('key-two', 'Two', { id: 'k1', priority: 2 })
  return keyManager
}

async function withProxy(options, run) {
  const keyManager = twoKeys()
  const base = `http://127.0.0.1:${upstream.address().port}`
  const proxy = new ProxyServer(
    {
      port: 0,
      upstreamUrl: `${base}/zen/go/v1`,
      upstreamUrlZen: `${base}/zen/v1`,
      requestTimeoutMs: 0,
      upstreamHungTimeoutMs: 0,
      fallbackCooldownMs: 60_000,
      keepAliveTimeoutMs: 5_000,
      headersTimeoutMs: 5_000,
      ...options,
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
  try {
    await run(`http://127.0.0.1:${proxy.server.address().port}`, keyManager)
  } finally {
    await proxy.stop()
  }
}

const chat = (url) =>
  fetch(`${url}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'a', messages: [{ role: 'user', content: 'hi' }] }),
  })

async function modelIds(url, path = '/v1/models', headers = {}) {
  const response = await fetch(`${url}${path}`, { headers })
  assert.equal(response.status, 200)
  return (await response.json()).data.map((model) => model.id).sort()
}

test('a 403 model-access denial moves on to the next key', async () => {
  denials = { 'key-one': 'Model access is disabled for this workspace' }
  await withProxy({}, async (url) => {
    const response = await chat(url)
    assert.equal(response.status, 200)
    assert.equal((await response.json()).choices[0].message.content, 'key-two')
    assert.deepEqual(hits.map((hit) => hit.key), ['key-one', 'key-two'])
  })
})

test('when every key denies the model, the last denial is returned unchanged', async () => {
  denials = { 'key-one': 'Model access is disabled (one)', 'key-two': 'Model access is disabled (two)' }
  await withProxy({}, async (url) => {
    const response = await chat(url)
    assert.equal(response.status, 403)
    assert.deepEqual(await response.json(), { error: { message: 'Model access is disabled (two)' } })
  })
})

test('any other 403 is returned without trying another key', async () => {
  denials = { 'key-one': 'forbidden' }
  await withProxy({}, async (url) => {
    assert.equal((await chat(url)).status, 403)
    assert.equal(hits.length, 1)
  })
})

test('the model catalog is the union of every key and is reused within the TTL', async () => {
  await withProxy({}, async (url) => {
    assert.deepEqual(await modelIds(url), ['a', 'b', 'c'])
    assert.deepEqual(await modelIds(url), ['a', 'b', 'c'])
    assert.equal(hits.length, 2)
  })
})

test('the cached catalog expires', async () => {
  await withProxy({ modelsCacheTtlMs: 20 }, async (url) => {
    await modelIds(url)
    await sleep(60)
    catalogs['key-two'] = ['d']
    assert.deepEqual(await modelIds(url), ['a', 'b', 'd'])
  })
})

test('Cache-Control: no-cache refetches the catalog', async () => {
  await withProxy({}, async (url) => {
    await modelIds(url)
    await modelIds(url, '/v1/models', { 'cache-control': 'no-cache' })
    assert.equal(hits.length, 4)
  })
})

test('concurrent catalog requests share one upstream fetch', async () => {
  catalogDelayMs = 50
  await withProxy({}, async (url) => {
    await Promise.all([modelIds(url), modelIds(url), modelIds(url)])
    assert.equal(hits.length, 2)
  })
})

test('Go and Zen catalogs are cached separately', async () => {
  await withProxy({}, async (url) => {
    await modelIds(url)
    await modelIds(url, '/zen/v1/models')
    assert.deepEqual([...new Set(hits.map((hit) => hit.url))].sort(), ['/zen/go/v1/models', '/zen/v1/models'])
    assert.equal(hits.length, 4)
  })
})

test('a drained key leaves the cached catalog at once', async () => {
  await withProxy({}, async (url, keyManager) => {
    await modelIds(url)
    keyManager.setEnabled('k1', false)
    assert.deepEqual(await modelIds(url), ['a', 'b'])
  })
})

test('a catalog fetch that fails on every key is not cached', async () => {
  catalogs = {}
  await withProxy({}, async (url) => {
    assert.equal((await fetch(`${url}/v1/models`)).status, 500)
    catalogs = { 'key-one': ['a'], 'key-two': ['c'] }
    assert.deepEqual(await modelIds(url), ['a', 'c'])
  })
})

test('the dashboard key test asks the proxy to skip its catalog cache', async () => {
  let seen
  const proxy = http.createServer((req, res) => {
    seen = req.headers
    res.end('{}')
  })
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  const dashboard = new DashboardServer(
    0, proxy.address().port, twoKeys(), new CircuitBreaker(3), new QuotaTracker(100),
    new LogStream(), {}, {}, new NtfyNotifier(), { getUsage: () => null },
  )
  const server = await dashboard.start()
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/keys/k0/test`, { method: 'POST' })
    assert.equal((await response.json()).ok, true)
    assert.equal(seen['cache-control'], 'no-cache')
  } finally {
    await dashboard.stop()
    await new Promise((resolve) => proxy.close(resolve))
  }
})
