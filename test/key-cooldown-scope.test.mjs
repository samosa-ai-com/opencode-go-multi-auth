import { test } from 'node:test'
import assert from 'node:assert/strict'
import { KeyManager } from '../dist/router/key-manager.js'
import { RoutingStrategy } from '../dist/router/types.js'

const HOUR = 60 * 60 * 1000
const FAILOVER = RoutingStrategy.PRIORITY_FAILOVER

function managerWithKeys(count = 1) {
  const manager = new KeyManager()
  const ids = []
  for (let i = 0; i < count; i++) {
    ids.push(manager.addKey(`test-key-${i}`, `Key ${i}`, { id: `k${i}`, priority: i + 1 }).id)
  }
  return { manager, ids }
}

const pick = (manager, upstream, context = {}) =>
  manager.getNextKey(FAILOVER, { ...context, upstream })?.key.id ?? null

const signal = () => ({
  statusCode: 429,
  occurredAt: Date.now(),
  cooldownMs: HOUR,
  resetAt: Date.now() + HOUR,
  message: 'FreeUsageLimitError',
})

test('a Zen quota cooldown leaves the key usable for Go and blocks Zen', () => {
  const { manager, ids } = managerWithKeys()
  manager.markExhausted(ids[0], 15 * HOUR, signal(), 'zen')

  assert.equal(pick(manager, 'go'), ids[0])
  assert.equal(pick(manager, 'zen'), null)
  // Go state is untouched: status/cooldownUntil keep meaning "Go cooldown".
  const key = manager.getKeyById(ids[0])
  assert.equal(key.status, 'active')
  assert.equal(key.cooldownUntil, null)
  assert.ok(key.zenCooldownUntil > Date.now())
  assert.equal(manager.getActiveKeys('go').length, 1)
  assert.equal(manager.getActiveKeys('zen').length, 0)
})

test('a Go quota cooldown leaves the key usable for Zen and blocks Go', () => {
  const { manager, ids } = managerWithKeys()
  manager.markExhausted(ids[0], 15 * HOUR, signal(), 'go')

  assert.equal(pick(manager, 'zen'), ids[0])
  assert.equal(pick(manager, 'go'), null)
  const key = manager.getKeyById(ids[0])
  assert.equal(key.status, 'cooldown')
  assert.ok(key.cooldownUntil > Date.now())
  assert.equal(key.zenCooldownUntil, null)
})

test('markExhausted without an upstream cools Go, as before', () => {
  const { manager, ids } = managerWithKeys()
  manager.markExhausted(ids[0], HOUR)

  assert.equal(pick(manager, 'go'), null)
  assert.equal(pick(manager, 'zen'), ids[0])
  // A selection with no upstream in its context is a Go selection.
  assert.equal(manager.getNextKey(FAILOVER), null)
  assert.equal(manager.getActiveKeys().length, 0)
})

test('a key cooled for both upstreams is selectable for neither', () => {
  const { manager, ids } = managerWithKeys()
  manager.markExhausted(ids[0], HOUR, undefined, 'go')
  manager.markExhausted(ids[0], HOUR, undefined, 'zen')

  assert.equal(pick(manager, 'go'), null)
  assert.equal(pick(manager, 'zen'), null)
})

test('resetCooldown clears both upstream cooldowns and the quota bookkeeping', () => {
  const { manager, ids } = managerWithKeys()
  manager.markExhausted(ids[0], HOUR, signal(), 'go')
  manager.markExhausted(ids[0], HOUR, signal(), 'zen')
  const key = manager.getKeyById(ids[0])
  assert.equal(key.quotaErrorCount, 2)

  manager.resetCooldown(ids[0])

  assert.equal(key.status, 'active')
  assert.equal(key.cooldownUntil, null)
  assert.equal(key.zenCooldownUntil, null)
  assert.equal(key.quotaErrorCount, 0)
  assert.equal(key.lastQuotaError, null)
  assert.equal(pick(manager, 'go'), ids[0])
  assert.equal(pick(manager, 'zen'), ids[0])
})

test('an expired cooldown clears itself for its own upstream', () => {
  for (const upstream of ['go', 'zen']) {
    const { manager, ids } = managerWithKeys()
    manager.markExhausted(ids[0], -1000, undefined, upstream)

    assert.equal(pick(manager, upstream), ids[0], `${upstream} cooldown in the past`)
    const key = manager.getKeyById(ids[0])
    assert.equal(key.status, 'active')
    assert.equal(key.cooldownUntil, null)
    assert.equal(key.zenCooldownUntil, null)
  }
})

test('a cooldown holds until its time passes, then the key returns (fake clock)', (t) => {
  const start = 1_800_000_000_000
  let now = start
  t.mock.method(Date, 'now', () => now)
  const { manager, ids } = managerWithKeys()
  manager.markExhausted(ids[0], HOUR, undefined, 'zen')
  manager.markExhausted(ids[0], 2 * HOUR, undefined, 'go')

  now = start + HOUR - 1
  assert.equal(pick(manager, 'zen'), null)
  assert.equal(pick(manager, 'go'), null)

  now = start + HOUR + 1
  assert.equal(pick(manager, 'zen'), ids[0], 'zen returns after its own 1h')
  assert.equal(pick(manager, 'go'), null, 'go is still cooling for 2h')

  now = start + 2 * HOUR + 1
  assert.equal(pick(manager, 'go'), ids[0])
})

test('failover works inside one upstream: only that upstream skips the cooled key', () => {
  const { manager, ids } = managerWithKeys(2)
  manager.markExhausted(ids[0], 15 * HOUR, signal(), 'zen')

  assert.equal(pick(manager, 'zen'), ids[1], 'zen skips the zen-cooled first key')
  assert.equal(pick(manager, 'go'), ids[0], 'go still prefers the first key')
  assert.equal(pick(manager, 'zen', { excludeKeyIds: new Set([ids[1]]) }), null, 'no zen key left once the second is tried')
  assert.equal(pick(manager, 'go', { excludeKeyIds: new Set([ids[0]]) }), ids[1])
})

test('disabled and exhausted keys stay unavailable for both upstreams', () => {
  const { manager, ids } = managerWithKeys(2)
  manager.setEnabled(ids[0], false)
  manager.getKeyById(ids[1]).status = 'exhausted'

  assert.equal(pick(manager, 'go'), null)
  assert.equal(pick(manager, 'zen'), null)
})

test('isAvailableFor answers per upstream (used for sticky-session reuse)', () => {
  const { manager, ids } = managerWithKeys()
  const key = manager.getKeyById(ids[0])
  manager.markExhausted(ids[0], HOUR, undefined, 'zen')

  assert.equal(manager.isAvailableFor(key, 'go'), true)
  assert.equal(manager.isAvailableFor(key, 'zen'), false)
})

test('runtime state without a Zen field still loads; the Go cooldown is kept', () => {
  const { manager, ids } = managerWithKeys()
  const until = Date.now() + 15 * HOUR
  // Shape written by versions before per-upstream cooldowns: no zenCooldownUntil.
  const legacy = {
    id: ids[0],
    status: 'cooldown',
    cooldownUntil: until,
    consecutiveErrors: 0,
    tokensUsed: 0,
    costAccumulated: 0,
    quotaErrorCount: 1,
    lastQuotaError: { statusCode: 429, occurredAt: Date.now(), cooldownMs: 15 * HOUR, resetAt: until, message: 'old' },
    requestCount: 3,
    successCount: 2,
    errorCount: 1,
    averageLatencyMs: 10,
    lastUsedAt: null,
    lastStatusCode: 429,
    lastModel: null,
    lastSessionId: null,
  }

  manager.loadRuntimeState([legacy])

  const key = manager.getKeyById(ids[0])
  assert.equal(key.zenCooldownUntil, null)
  assert.equal(key.cooldownUntil, until)
  assert.equal(key.requestCount, 3)
  assert.equal(pick(manager, 'go'), null)
  assert.equal(pick(manager, 'zen'), ids[0])
})

test('the Zen cooldown is exported and survives a reload', () => {
  const { manager, ids } = managerWithKeys()
  manager.markExhausted(ids[0], 15 * HOUR, undefined, 'zen')
  const exported = manager.exportRuntimeState()
  assert.equal(exported[0].zenCooldownUntil, manager.getKeyById(ids[0]).zenCooldownUntil)

  const restored = managerWithKeys()
  restored.manager.loadRuntimeState(JSON.parse(JSON.stringify(exported)))
  assert.equal(pick(restored.manager, 'zen'), null)
  assert.equal(pick(restored.manager, 'go'), restored.ids[0])
})
