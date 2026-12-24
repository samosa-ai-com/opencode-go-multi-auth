import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DashboardServer } from '../dist/dashboard/server.js'
import { KeyManager } from '../dist/router/key-manager.js'
import { CircuitBreaker } from '../dist/router/circuit-breaker.js'
import { QuotaTracker } from '../dist/router/quota-tracker.js'
import { LogStream } from '../dist/logging/log-stream.js'
import { NtfyNotifier } from '../dist/notification/ntfy.js'

const PASSWORD = 'open-sesame'
const basic = { authorization: `Basic ${Buffer.from(`any:${PASSWORD}`).toString('base64')}` }

async function withDashboard(auth, run) {
  const keyManager = new KeyManager()
  keyManager.addKey('key-one', 'One')
  const dashboard = new DashboardServer(
    0, 0, keyManager, new CircuitBreaker(3), new QuotaTracker(100),
    new LogStream(), {}, {}, new NtfyNotifier(), { getUsage: () => null }, auth,
  )
  const server = await dashboard.start()
  try {
    await run(`http://127.0.0.1:${server.address().port}`)
  } finally {
    await dashboard.stop()
  }
}

test('with a password, /healthz answers an unauthenticated probe and everything else stays locked', async () => {
  await withDashboard({ dashboardPassword: PASSWORD }, async (url) => {
    const probe = await fetch(`${url}/healthz`)
    assert.equal(probe.status, 200)
    assert.deepEqual(await probe.json(), { ok: true })

    assert.equal((await fetch(`${url}/`)).status, 401)
    assert.equal((await fetch(`${url}/api/keys`)).status, 401)
    assert.equal((await fetch(`${url}/healthz`, { method: 'POST' })).status, 401)

    const authed = await fetch(`${url}/healthz`, { headers: basic })
    assert.deepEqual(await authed.json(), { ok: true, keys: 1, activeKeys: 1 })
  })
})

test('without a password, /healthz still reports key counts', async () => {
  await withDashboard({}, async (url) => {
    assert.deepEqual(await (await fetch(`${url}/healthz`)).json(), { ok: true, keys: 1, activeKeys: 1 })
  })
})
